/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Calls as WGSL: of the shader's functions, and of the language's (section 8), lookups aside.

use super::prelude::*;
use super::shader::*;
use super::tree::Direction;
use super::types::*;
use super::versions::Stage;
use super::wgsl::{base_of, joined, note, Lines, UsedImage, Writer, Written, LANES};
use super::wgsl_blocks::{BlockRef, Named};

/// Whether a function changes a storage block's member or a shared variable in one step.
pub fn atomic(name: &str) -> bool {
    matches!(
        name,
        "atomicAdd" | "atomicMin" | "atomicMax" | "atomicAnd" | "atomicOr" | "atomicXor"
            | "atomicExchange" | "atomicCompSwap"
    )
}

/// The functions WGSL has too, by its name for each.
fn direct(name: &str) -> Option<&str> {
    Some(match name {
        "radians" | "degrees" | "sin" | "cos" | "tan" | "asin" | "acos" | "exp" | "log"
        | "exp2" | "log2" | "sqrt" | "abs" | "sign" | "floor" | "ceil" | "fract" | "pow"
        | "length" | "distance" | "cross" | "transpose" | "any" | "all" | "fwidth" | "sinh"
        | "cosh" | "tanh" | "asinh" | "acosh" | "atanh" | "trunc" | "round" | "determinant"
        | "fma" | "fwidthCoarse" | "fwidthFine" => name,
        "inversesqrt" => "inverseSqrt",
        "dFdx" => "dpdx",
        "dFdxCoarse" => "dpdxCoarse",
        "dFdxFine" => "dpdxFine",
        "roundEven" => "round",
        "bitfieldReverse" => "reverseBits",
        "packUnorm2x16" => "pack2x16unorm",
        "packSnorm2x16" => "pack2x16snorm",
        "packUnorm4x8" => "pack4x8unorm",
        "packSnorm4x8" => "pack4x8snorm",
        "packHalf2x16" => "pack2x16float",
        "unpackUnorm2x16" => "unpack2x16unorm",
        "unpackSnorm2x16" => "unpack2x16snorm",
        "unpackUnorm4x8" => "unpack4x8unorm",
        "unpackSnorm4x8" => "unpack4x8snorm",
        "unpackHalf2x16" => "unpack2x16float",
        _ => return None,
    })
}

/// The type of as many unsigned words as a value has components.
fn words_type(ty: &Type) -> String {
    match ty.components() {
        0 | 1 => "u32".into(),
        size => format!("vec{size}u"),
    }
}

impl Writer<'_> {
    pub fn call(
        &mut self,
        name: &str,
        callee: Callee,
        args: &[Expr],
        ty: &Type,
        out: &mut Lines,
    ) -> Written<String> {
        match callee {
            Callee::Builtin => self.builtin_call(name, args, ty, out),
            Callee::User(id) => {
                let function = &self.shader.functions[id];
                self.user_call(function, args, ty, out)
            }
            Callee::Subroutine(id) => self.subroutine_call(id, args, ty, out),
        }
    }

    /// A call of the function a subroutine uniform names for this draw, or of the first of its
    /// type where none was chosen, as the language leaves that undefined.
    fn subroutine_call(
        &mut self,
        id: SymbolId,
        args: &[Expr],
        ty: &Type,
        out: &mut Lines,
    ) -> Written<String> {
        let name = &self.symbol(id).name;
        let table = &self.program.subroutines[self.linked.stage as usize];
        let first = table.uniforms.iter().find(|one| one.name == *name)
            .and_then(|one| one.compatible.first())
            .and_then(|index| table.functions.iter().find(|one| one.2 == *index))
            .map(|one| one.1.clone());
        let chosen = (self.options.subroutine)(name).or(first);
        let linked = self.linked;
        let function = linked.functions.iter().map(|&at| linked.function(at))
            .find(|one| Some(&one.key) == chosen.as_ref());
        if let Some(function) = function {
            return self.user_call(function, args, ty, out);
        }
        for arg in args {
            let value = self.expr(arg, out)?;
            self.drop_value(&value, out);
        }
        let void = *ty == Type::Void;
        Ok(if void { String::new() } else { format!("{}()", self.type_of(ty)) })
    }

    fn user_call(
        &mut self,
        function: &Function,
        given: &[Expr],
        ty: &Type,
        out: &mut Lines,
    ) -> Written<String> {
        let mut args = Vec::new();
        let mut back = Vec::new();
        for (param, arg) in function.params.iter().zip(given) {
            if matches!(param.ty, Type::Sampler(_)) {
                let pair = self.sampler_pair(arg)?;
                args.push(format!("{}, {}", pair.texture, pair.sampler));
                continue;
            }
            if param.direction == Direction::In {
                args.push(self.expr(arg, out)?);
                continue;
            }
            // Written through a variable of its own, and from there when the call is over.
            let name = self.temp_name();
            let kept = self.type_of(&param.ty);
            let first = if param.direction == Direction::InOut {
                format!(" = {}", self.expr(arg, out)?)
            } else {
                String::new()
            };
            out.push(format!("var {name}: {kept}{first};"));
            args.push(format!("&{name}"));
            back.push((arg, name));
        }
        let Some(name) = self.function_name(&function.key) else {
            return Err(format!("'{}' is not defined", function.key));
        };
        let call = format!("{name}({})", joined(&args));
        if back.is_empty() {
            return Ok(call);
        }
        let mut result = String::new();
        if *ty == Type::Void {
            out.push(format!("{call};"));
        } else {
            let ty = self.type_of(ty);
            result = self.temp(out, &call, &ty);
        }
        for (arg, from) in back {
            self.store(arg, from, out)?;
        }
        Ok(result)
    }

    /// Arguments of one length: a scalar beside vectors is made one.
    fn splatted(&mut self, args: &[Expr], ty: &Type, out: &mut Lines) -> Written<Vec<String>> {
        let long = |ty: &Type| if let Type::Vector(_, size) = ty { *size } else { 1 };
        let most = args.iter().map(|arg| long(&arg.ty)).max().unwrap_or(1);
        let size = if long(ty) > 1 { long(ty) } else { most };
        args.iter()
            .map(|arg| {
                let value = self.expr(arg, out)?;
                Ok(match &arg.ty {
                    Type::Scalar(base) if size > 1 && *base != Base::Bool => {
                        format!("{}({value})", self.type_of(&vector(*base, size)))
                    }
                    _ => value,
                })
            })
            .collect()
    }

    fn builtin_call(
        &mut self,
        name: &str,
        args: &[Expr],
        ty: &Type,
        out: &mut Lines,
    ) -> Written<String> {
        if ["texture", "shadow", "texelFetch"].iter().any(|one| name.starts_with(one)) {
            return self.texture_call(name, args, ty, out);
        }
        if atomic(name) {
            return self.atomic_call(name, args, out);
        }
        if matches!(name, "imageLoad" | "imageStore" | "imageSize") {
            return self.image_call(name, args, out);
        }
        if name.starts_with("atomicCounter") {
            return self.counter_call(name, args, out);
        }
        if let Some(wgsl) = direct(name) {
            return Ok(format!("{wgsl}({})", joined(&self.exprs(args, out)?)));
        }
        let p = self.p;
        let made = self.type_of(ty);
        let scalar = matches!(ty, Type::Scalar(_));
        match name {
            "mod" => {
                let all = self.splatted(args, ty, out)?;
                let [x, y] = [all[0].clone(), all[1].clone()];
                let a = self.once(out, x, ty);
                let b = self.once(out, y, ty);
                return Ok(format!("({a} - {b} * floor({a} / {b}))"));
            }
            "mix" if args[2].ty.base() == Some(Base::Bool) => {
                let all = self.exprs(args, out)?;
                return Ok(format!("select({})", joined(&all)));
            }
            "mix" | "min" | "max" | "clamp" | "step" | "smoothstep" => {
                return Ok(format!("{name}({})", joined(&self.splatted(args, ty, out)?)));
            }
            "matrixCompMult" | "outerProduct" => {
                let a = self.expr(&args[0], out)?;
                let a = self.once(out, a, &args[0].ty);
                let b = self.expr(&args[1], out)?;
                let b = self.once(out, b, &args[1].ty);
                let Type::Matrix { cols, .. } = ty else { return Err("no matrix".into()) };
                let columns: Vec<String> = (0..*cols as usize)
                    .map(|c| match name {
                        "outerProduct" => format!("{a} * {b}.{}", LANES[c]),
                        _ => format!("{a}[{c}] * {b}[{c}]"),
                    })
                    .collect();
                return Ok(format!("{made}({})", joined(&columns)));
            }
            "modf" | "frexp" => {
                // WGSL's result has a type no declaration may name.
                let parts = self.temp_name();
                let value = self.expr(&args[0], out)?;
                out.push(format!("let {parts} = {name}({value});"));
                let other = if name == "modf" { "whole" } else { "exp" };
                self.store(&args[1], format!("{parts}.{other}"), out)?;
                return Ok(format!("{parts}.fract"));
            }
            "uaddCarry" | "usubBorrow" => return self.carried(name, args, ty, out),
            "umulExtended" | "imulExtended" => return self.multiplied(name, args, out),
            "interpolateAtCentroid" | "interpolateAtSample" => {
                // With one sample a pixel its centroid and its samples are its centre.
                if let Some(other) = args.get(1) {
                    let value = self.expr(other, out)?;
                    self.drop_value(&value, out);
                }
                return self.expr(&args[0], out);
            }
            "interpolateAtOffset" => {
                let v = self.expr(&args[0], out)?;
                let v = self.once(out, v, ty);
                let at = self.expr(&args[1], out)?;
                let at = self.once(out, at, &args[1].ty);
                return Ok(format!(
                    "({v} + dpdx({v}) * {at}.x + dpdy({v}) * ({at}.y * -uniforms.misc.z))"
                ));
            }
            "packDouble2x32" => {
                self.used.doubles = true;
                let words = self.expr(&args[0], out)?;
                let words = self.once(out, words, &args[0].ty);
                return Ok(format!("{p}doubleToFloat({words}.x, {words}.y)"));
            }
            _ => (),
        }
        let all = self.exprs(args, out)?;
        let first = all.first().cloned().unwrap_or_default();
        let compared = |op: &str| Ok(format!("({first} {op} {})", all[1]));
        Ok(match name {
            "atan" if all.len() == 2 => format!("atan2({})", joined(&all)),
            "atan" => format!("atan({first})"),
            // GL's rows run up.
            "dFdy" => format!("(dpdy({first}) * -uniforms.misc.z)"),
            "dFdyCoarse" => format!("(dpdyCoarse({first}) * -uniforms.misc.z)"),
            "dFdyFine" => format!("(dpdyFine({first}) * -uniforms.misc.z)"),
            "bitCount" => format!("{made}(countOneBits({first}))"),
            "floatBitsToInt" | "floatBitsToUint" | "intBitsToFloat" | "uintBitsToFloat" => {
                format!("bitcast<{made}>({first})")
            }
            // By the bits: a WGSL compiler may assume that no value is either.
            "isnan" | "isinf" => {
                let u = words_type(&args[0].ty);
                let op = if name == "isnan" { ">" } else { "==" };
                let bits = format!("(bitcast<{u}>({first}) & {u}(0x7fffffffu))");
                format!("({bits} {op} {u}(0x7f800000u))")
            }
            "inverse" => {
                let Type::Matrix { cols, .. } = ty else { return Err("no matrix".into()) };
                note(&mut self.used.inverses, *cols);
                format!("{p}inverse{cols}({first})")
            }
            "findLSB" | "findMSB" => {
                let wgsl = if name == "findLSB" { "firstTrailingBit" } else { "firstLeadingBit" };
                let found = format!("{wgsl}({first})");
                if base_of(&args[0].ty) == Base::Uint { format!("{made}({found})") } else { found }
            }
            "normalize" if scalar => format!("sign({first})"),
            "normalize" => format!("normalize({first})"),
            "dot" if matches!(args[0].ty, Type::Scalar(_)) => format!("({first} * {})", all[1]),
            "dot" => format!("dot({})", joined(&all)),
            "faceforward" | "reflect" | "refract" => {
                let wgsl = if name == "faceforward" { "faceForward" } else { name };
                if !scalar {
                    return Ok(format!("{wgsl}({})", joined(&all)));
                }
                // WGSL takes these of vectors only.
                let lifted: Vec<String> = all.iter().enumerate()
                    .map(|(k, value)| {
                        let angle = name == "refract" && k == 2;
                        if angle { value.clone() } else { format!("vec2f({value}, 0.0f)") }
                    })
                    .collect();
                format!("{wgsl}({}).x", joined(&lifted))
            }
            "lessThan" => return compared("<"),
            "lessThanEqual" => return compared("<="),
            "greaterThan" => return compared(">"),
            "greaterThanEqual" => return compared(">="),
            "equal" => return compared("=="),
            // The opposite of equal, which a number that is none is to nothing: on Vulkan a browser's
            // `!=` says the opposite.
            "notEqual" => format!("(!({first} == {}))", all[1]),
            "not" => format!("(!{first})"),
            "noise1" | "noise2" | "noise3" | "noise4" => {
                self.drop_value(&first, out);
                if scalar { "0.0f".into() } else { format!("{made}()") }
            }
            "ftransform" => format!("(uniforms.modelViewProjection * {p}gl_Vertex)"),
            "bitfieldExtract" => format!("extractBits({first}, u32({}), u32({}))", all[1], all[2]),
            "bitfieldInsert" => {
                format!("insertBits({first}, {}, u32({}), u32({}))", all[1], all[2], all[3])
            }
            "ldexp" => format!("ldexp({})", joined(&all)),
            "unpackDouble2x32" => {
                self.used.doubles = true;
                format!("{p}floatToDouble({first})")
            }
            // A group of one invocation, which is the implementation's to choose.
            "anyInvocation" | "allInvocations" => first,
            "allInvocationsEqual" => {
                self.drop_value(&first, out);
                "true".into()
            }
            _ => return Err(format!("the built-in '{name}' has no translation")),
        })
    }

    fn carried(
        &mut self,
        name: &str,
        args: &[Expr],
        ty: &Type,
        out: &mut Lines,
    ) -> Written<String> {
        let made = self.type_of(ty);
        let a = self.expr(&args[0], out)?;
        let a = self.once(out, a, ty);
        let b = self.expr(&args[1], out)?;
        let b = self.once(out, b, ty);
        let add = name == "uaddCarry";
        let op = if add { "+" } else { "-" };
        let result = self.temp(out, &format!("{a} {op} {b}"), &made);
        // A sum that wrapped is below either operand; a difference had the larger taken off.
        let wrapped = if add { format!("{result} < {a}") } else { format!("{a} < {b}") };
        self.store(&args[2], format!("select({made}(0u), {made}(1u), {wrapped})"), out)?;
        Ok(result)
    }

    fn multiplied(&mut self, name: &str, args: &[Expr], out: &mut Lines) -> Written<String> {
        let ty = &args[0].ty;
        let made = self.type_of(ty);
        let u = words_type(ty);
        note(&mut self.used.wide, u.clone());
        let a = self.expr(&args[0], out)?;
        let a = self.once(out, a, ty);
        let b = self.expr(&args[1], out)?;
        let b = self.once(out, b, ty);
        let signed = name == "imulExtended";
        let (mut ua, mut ub) = (a.clone(), b.clone());
        if signed {
            ua = self.temp(out, &format!("bitcast<{u}>({a})"), &u);
            ub = self.temp(out, &format!("bitcast<{u}>({b})"), &u);
        }
        let mut high = format!("{}mulHigh_{u}({ua}, {ub})", self.p);
        if signed {
            // Each negative operand took the other 2^32 times too many into the unsigned word.
            let zero = format!("{made}(0)");
            high = format!(
                "bitcast<{made}>(({high} - select({u}(0u), {ub}, {a} < {zero}) - \
                 select({u}(0u), {ua}, {b} < {zero})))"
            );
        }
        self.store(&args[2], high, out)?;
        self.store(&args[3], format!("{a} * {b}"), out)?;
        Ok(String::new())
    }

    /// An atomic function of 4.30. A storage block's words are unsigned, so a signed least or
    /// greatest there is a loop, as is the strong exchange of GLSL over WGSL's weak one.
    fn atomic_call(&mut self, name: &str, args: &[Expr], out: &mut Lines) -> Written<String> {
        let memory = &args[0];
        let signed = base_of(&memory.ty) == Base::Int;
        let kind = if signed { "i32" } else { "u32" };
        let storage = memory.root().map(|id| self.symbol(id).storage);
        let words = storage == Some(Storage::Buffer);
        let target = if words {
            match self.named(memory, out)? {
                Some(Named::Spot(spot)) => {
                    let BlockRef::Storage(index) = spot.block else {
                        return Err(format!("'{name}' changes a uniform block"));
                    };
                    self.buffer(index)?;
                    note(&mut self.used.written, index);
                    self.storage_word(index, spot.at, spot.plus.as_deref())
                }
                _ => return Err(format!("'{name}' changes no member")),
            }
        } else if storage == Some(Storage::Shared) {
            self.reference(memory, out)?
        } else {
            return Err(format!(
                "'{name}' changes neither a storage block's member nor a shared variable"
            ));
        };
        let cast = |code: &str, to: &str| {
            if words && signed { format!("bitcast<{to}>({code})") } else { code.into() }
        };
        let mut values = Vec::new();
        for arg in &args[1..] {
            let value = self.expr(arg, out)?;
            values.push(self.temp(out, &value, kind));
        }
        let given: Vec<String> = values.iter().map(|value| cast(value, "u32")).collect();
        let kept = if words { "u32" } else { kind };
        if name == "atomicCompSwap" {
            let r = self.swapped(&target, &given[0], &given[1], kept, out);
            return Ok(cast(&r, "i32"));
        }
        if words && signed && matches!(name, "atomicMin" | "atomicMax") {
            let r = self.temp_name();
            let least = if name == "atomicMin" { "min" } else { "max" };
            out.push(format!("var {r}: u32;"));
            out.push(self.retries(&r));
            out.push(format!("    let {r}o = atomicLoad(&{target});"));
            out.push(format!(
                "    let {r}r = atomicCompareExchangeWeak(&{target}, {r}o, \
                 bitcast<u32>({least}(bitcast<i32>({r}o), {})));",
                values[0]
            ));
            out.push(format!("    if ({r}r.exchanged) {{ {r} = {r}o; break; }}"));
            out.push("}".into());
            return Ok(format!("bitcast<i32>({r})"));
        }
        let code = format!("{name}(&{target}, {})", given[0]);
        let made = self.temp(out, &code, kept);
        Ok(cast(&made, "i32"))
    }

    /// What was there as `value` was put in the place of `old`, or was not.
    fn swapped(
        &mut self,
        target: &str,
        old: &str,
        value: &str,
        kind: &str,
        out: &mut Lines,
    ) -> String {
        let r = self.temp_name();
        out.push(format!("var {r}: {kind};"));
        out.push(self.retries(&r));
        out.push(format!("    let {r}r = atomicCompareExchangeWeak(&{target}, {old}, {value});"));
        out.push(format!(
            "    if ({r}r.exchanged || {r}r.old_value != {old}) {{ {r} = {r}r.old_value; break; }}"
        ));
        out.push("}".into());
        r
    }

    /// The loop an exchange is asked again in. A fragment's helper invocations write nothing, so
    /// theirs never succeeds: without an end they hold the GPU for good.
    fn retries(&self, name: &str) -> String {
        if self.linked.stage != Stage::Fragment { return "loop {".into(); }
        format!("for (var {name}n = 0u; {name}n < 4096u; {name}n++) {{")
    }

    /// An atomic counter's function: an atomic on its word of the buffer at its binding.
    fn counter_call(&mut self, name: &str, args: &[Expr], out: &mut Lines) -> Written<String> {
        let root = args[0].root().map(|id| &self.symbol(id).name);
        let known = self.program.counters.iter().find(|one| Some(&one.name) == root);
        let Some(known) = known else {
            return Err(format!("'{name}' names no active atomic counter"));
        };
        let word = known.offset >> 2;
        let index = match &args[0].kind {
            ExprKind::Index(_, index) => match &index.constant {
                Some(k) => format!("{}u", word + k[0] as u32),
                None => format!("({word}u + u32({}))", self.expr(index, out)?),
            },
            _ => format!("{word}u"),
        };
        note(&mut self.used.counters, known.binding);
        let target = format!("gac{}[{index}]", known.binding);
        let code = match name {
            "atomicCounterIncrement" => format!("atomicAdd(&{target}, 1u)"),
            "atomicCounterDecrement" => format!("atomicSub(&{target}, 1u) - 1u"),
            "atomicCounter" => format!("atomicLoad(&{target})"),
            // Those of 4.60.
            _ => {
                let mut values = Vec::new();
                for arg in &args[1..] {
                    let value = self.expr(arg, out)?;
                    values.push(self.temp(out, &value, "u32"));
                }
                let what = name.trim_start_matches("atomicCounter");
                if let (Some(value), "CompSwap") = (values.get(1), what) {
                    return Ok(self.swapped(&target, &values[0], value, "u32", out));
                }
                let what = if what == "Subtract" { "Sub" } else { what };
                format!("atomic{what}(&{target}, {})", values[0])
            }
        };
        Ok(self.temp(out, &code, "u32"))
    }

    /// An image's load, store or size on the storage texture its unit binds. WGSL has no
    /// atomics on them.
    fn image_call(&mut self, name: &str, args: &[Expr], out: &mut Lines) -> Written<String> {
        let (object, element) = match &args[0].kind {
            ExprKind::Index(object, index) => match &index.constant {
                Some(k) => (&**object, k[0] as u32),
                None => return Err("an image is indexed by a constant only".into()),
            },
            _ => (&args[0], 0),
        };
        let named = match object.kind {
            ExprKind::Name(id) => Some(&self.symbol(id).name),
            _ => None,
        };
        let uniforms = &self.program.uniforms;
        let found = self.program.images.iter().position(|one| {
            Some(&uniforms[one.uniform].root) == named && one.element == element
        });
        let Some(image) = found else {
            return Err("an image must be named by a uniform or an array element with a constant \
                        index"
                .into());
        };
        let Texture { dim, array, ms, .. } = self.program.images[image].texture;
        if ms || matches!(dim, Dim::Rect | Dim::Buffer) {
            return Err(format!("a {} has no WebGPU storage texture", args[0].ty));
        }
        if !self.used.images.iter().any(|one| one.image == image) {
            self.used.images.push(UsedImage { image, reads: false, writes: false });
        }
        let layered = array || dim == Dim::Cube;
        let size = format!("textureDimensions(gim{image})");
        // A texel high, where the caller holds them so.
        let high = dim == Dim::D1 && self.options.apart;
        if name == "imageSize" {
            return Ok(match dim {
                Dim::D1 if high && layered => {
                    format!("vec2i(i32({size}.x), i32(textureNumLayers(gim{image})))")
                }
                Dim::D1 if high => format!("i32({size}.x)"),
                _ if layered => format!("vec3i(vec3u({size}, textureNumLayers(gim{image})))"),
                Dim::D1 => format!("i32({size})"),
                Dim::D3 => format!("vec3i({size})"),
                _ => format!("vec2i({size})"),
            });
        }
        let at = self.expr(&args[1], out)?;
        let at = self.once(out, at, &args[1].ty);
        let place = match dim {
            Dim::D1 if high && layered => format!("vec2i({at}.x, 0), {at}.y"),
            Dim::D1 if high => format!("vec2i({at}, 0)"),
            _ if !layered => at,
            Dim::D1 => format!("{at}.x, {at}.y"),
            _ => format!("{at}.xy, {at}.z"),
        };
        let load = name == "imageLoad";
        for one in self.used.images.iter_mut().filter(|one| one.image == image) {
            one.reads |= load;
            one.writes |= !load;
        }
        if load {
            return Ok(format!("textureLoad(gim{image}, {place})"));
        }
        let value = self.expr(&args[2], out)?;
        out.push(format!("textureStore(gim{image}, {place}, {value});"));
        Ok(String::new())
    }
}
