/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Texture lookups as WGSL, 1.10's names and 1.30's alike: what a name says it does -
//! projected, at a level, with gradients, at an offset - over the texture its sampler is kept
//! as. WGSL only loads an integer texture: the texel its coordinates fall in.

use super::prelude::*;
use super::shader::*;
use super::types::*;
use super::versions::Stage;
use super::wgsl::{indented, lanes, note, scalar_name, Lines, Writer, Written, LANES};

/// The texels of a buffer texture lie in rows of this many.
pub const BUFFER_ROW: u32 = 8192;

/// A sampler as WGSL has it: a texture and a sampler, a uniform's or a parameter's.
#[derive(Clone)]
pub struct Pair {
    pub texture: String,
    pub sampler: String,
    /// Its place in the program, where it is a uniform's.
    index: Option<usize>,
}

/// The name of a uniform's leaf, as the program asks for it, without a last index.
fn path_of(node: &Expr, w: &Writer) -> Option<String> {
    match &node.kind {
        ExprKind::Name(id) => Some(format!("{}", w.symbol(*id).name)),
        ExprKind::Field(object, name) => Some(format!("{}.{name}", path_of(object, w)?)),
        ExprKind::Index(object, index) => {
            let k = index.constant.as_ref()?[0];
            Some(format!("{}[{k}]", path_of(object, w)?))
        }
        _ => None,
    }
}

impl Writer<'_> {
    fn pair_at(&mut self, index: usize) -> Pair {
        note(&mut self.used.samplers, index);
        Pair {
            texture: format!("glt{index}"),
            sampler: format!("gls{index}"),
            index: Some(index),
        }
    }

    /// The sampler an argument names.
    pub fn sampler_pair(&mut self, node: &Expr) -> Written<Pair> {
        if let ExprKind::Name(id) = node.kind {
            let symbol = self.symbol(id);
            if symbol.storage == Storage::Param {
                let name = format!("{}_{}", symbol.id, symbol.name);
                let (texture, sampler) = (format!("pt{name}"), format!("ps{name}"));
                return Ok(Pair { texture, sampler, index: None });
            }
        }
        // An element of an array is its array's leaf; one of an array of structures a leaf.
        let (object, element) = match &node.kind {
            ExprKind::Index(object, index) => {
                (&**object, index.constant.as_ref().map(|k| k[0] as usize))
            }
            _ => (node, Some(0)),
        };
        let uniforms = &self.program.uniforms;
        let found = path_of(object, self).zip(element).and_then(|(path, element)| {
            let leaf = uniforms.iter().find(|one| one.base == path)?;
            (element < leaf.size as usize).then_some(leaf.sampler as usize + element)
        });
        match found {
            Some(index) => Ok(self.pair_at(index)),
            None => Err("a sampler must be named by a uniform, a parameter, or an array element \
                         with a constant index"
                .into()),
        }
    }

    pub fn texture_call(
        &mut self,
        name: &str,
        args: &[Expr],
        ty: &Type,
        out: &mut Lines,
    ) -> Written<String> {
        if let ExprKind::Index(object, index) = &args[0].kind {
            if index.constant.is_none() {
                return self.chosen(name, object, index, args, ty, out);
            }
        }
        let pair = self.sampler_pair(&args[0])?;
        self.looked_up(&pair, name, args, ty, out)
    }

    /// A lookup through an element of an array an expression picks (4.00): each is a binding of
    /// its own, so a switch looks through the one named, the last for one out of range.
    fn chosen(
        &mut self,
        name: &str,
        object: &Expr,
        index: &Expr,
        args: &[Expr],
        ty: &Type,
        out: &mut Lines,
    ) -> Written<String> {
        let uniforms = &self.program.uniforms;
        let leaf = path_of(object, self)
            .and_then(|path| uniforms.iter().find(|one| one.base == path))
            .ok_or("an array of samplers is indexed that is no uniform")?;
        self.switched(index, leaf.size, ty, out, &mut |w, k, inner| {
            let pair = w.pair_at((leaf.sampler + k) as usize);
            w.looked_up(&pair, name, args, ty, inner)
        })
    }

    /// The value `read` has of the element an index picks out of `count`, each of which is another
    /// thing to WGSL: the last one's for an index out of range.
    pub(super) fn switched(
        &mut self,
        index: &Expr,
        count: u32,
        ty: &Type,
        out: &mut Lines,
        read: &mut dyn FnMut(&mut Self, u32, &mut Lines) -> Written<String>,
    ) -> Written<String> {
        let index = format!("i32({})", self.expr(index, out)?);
        let index = self.temp(out, &index, "i32");
        let result = self.temp_name();
        out.push(format!("var {result}: {};", self.type_of(ty)));
        out.push(format!("switch ({index}) {{"));
        for k in 0..count {
            let mut inner = Vec::new();
            let value = read(self, k, &mut inner)?;
            let label = if k == count - 1 { "default".into() } else { format!("case {k}") };
            out.push(format!("    {label}: {{"));
            out.extend(indented(inner).map(|line| format!("    {line}")));
            out.push(format!("        {result} = {value};"));
            out.push("    }".into());
        }
        out.push("}".into());
        Ok(result)
    }

    /// A lookup with the texture's swizzle over what it answers; a comparison and a size are no
    /// texel's components.
    fn looked_up(
        &mut self,
        pair: &Pair,
        name: &str,
        args: &[Expr],
        ty: &Type,
        out: &mut Lines,
    ) -> Written<String> {
        let Type::Sampler(texture) = args[0].ty else {
            return Err(format!("'{name}' looks up no sampler"));
        };
        let value = self.lookup(pair, &texture, name, args, ty, out)?;
        let swizzle = pair.index.and_then(|index| (self.options.swizzle)(index));
        let Some(swizzle) = swizzle else { return Ok(value) };
        if texture.shadow || name == "textureSize" || ty.components() != 4 {
            return Ok(value);
        }
        let scalar = scalar_name(texture.sampled);
        let value = self.temp(out, &value, &format!("vec4<{scalar}>"));
        let parts = swizzle.map(|lane| match lane {
            b'0' | b'1' => format!("{scalar}({})", lane as char),
            _ => format!("{value}.{}", lane as char),
        });
        Ok(format!("vec4<{scalar}>({})", parts.join(", ")))
    }

    fn lookup(
        &mut self,
        Pair { texture: tex, sampler: smp, .. }: &Pair,
        texture: &Texture,
        name: &str,
        args: &[Expr],
        ty: &Type,
        out: &mut Lines,
    ) -> Written<String> {
        let dim = texture.dim;
        let rest = &args[1..];
        let line = dim == Dim::D1;
        let count = match dim {
            Dim::D1 => 1,
            Dim::D3 | Dim::Cube => 3,
            _ => 2,
        };
        if dim == Dim::Buffer {
            if name == "textureSize" {
                let size = self.temp(out, &format!("textureDimensions({tex})"), "vec2u");
                return Ok(format!("i32({size}.x * {size}.y)"));
            }
            if name != "texelFetch" {
                return Err(format!("the built-in '{name}' takes no buffer texture"));
            }
            let at = self.expr(&rest[0], out)?;
            let at = self.temp(out, &at, "i32");
            return Ok(format!(
                "textureLoad({tex}, vec2i({at} % {BUFFER_ROW}, {at} / {BUFFER_ROW}), 0)"
            ));
        }
        match name {
            "textureSize" => return self.texture_size(tex, texture, rest, out),
            "textureQueryLevels" => return Ok(format!("i32(textureNumLevels({tex}))")),
            // A multisample texture is kept with one sample a texel.
            "textureSamples" => return Ok("1i".into()),
            "textureQueryLod" => return self.query_level(tex, dim, &rest[0], out),
            _ if name.starts_with("textureGather") => {
                return self.gather(tex, smp, texture, name, rest, out);
            }
            _ => (),
        }
        let point = self.expr(&rest[0], out)?;
        let point = self.once(out, point, &rest[0].ty);
        let long = rest[0].ty.components();
        let part = |k: usize| {
            if long == 1 { point.clone() } else { format!("{point}.{}", LANES[k]) }
        };
        let first = || {
            if long == count { point.clone() } else { format!("{point}.{}", lanes(count)) }
        };
        if name.starts_with("texelFetch") {
            let offset = match name {
                "texelFetchOffset" => {
                    let at = if dim == Dim::Rect { 1 } else { 2 };
                    Some(self.expr(&rest[at], out)?)
                }
                _ => None,
            };
            let moved = |at: String| match &offset {
                Some(offset) => format!("({at} + {offset})"),
                None => at,
            };
            let at = if line { format!("vec2i({}, 0)", moved(part(0))) } else { moved(first()) };
            let layer = if texture.array { format!(", {}", part(count)) } else { String::new() };
            if texture.ms {
                let sample = self.expr(&rest[1], out)?;
                self.drop_value(&sample, out);
            }
            let level = if dim == Dim::Rect || texture.ms {
                "0".into()
            } else {
                self.expr(&rest[1], out)?
            };
            return Ok(format!("textureLoad({tex}, {at}{layer}, {level})"));
        }
        let projected = name.contains("Proj");
        let mut more = rest[1..].iter();
        let mut next = |on: bool, w: &mut Self, out: &mut Lines| match more.next() {
            Some(arg) if on => w.expr(arg, out).map(Some),
            _ => Ok(None),
        };
        let graded = name.contains("Grad");
        let level = if name.contains("Lod") { next(true, self, out)? } else { None };
        let gradients = if graded {
            next(true, self, out)?.zip(next(true, self, out)?)
        } else {
            None
        };
        let offset = if name.ends_with("Offset") { next(true, self, out)? } else { None };
        let bias = next(true, self, out)?;
        // Divided by the last component where it is projected.
        let divisor = projected.then(|| part(long - 1));
        let coordinate = |k: usize| match &divisor {
            Some(q) => format!("({} / {q})", part(k)),
            None => part(k),
        };
        let mut at = match &divisor {
            _ if count == 1 => coordinate(0),
            Some(q) => format!("({point}.{} / {q})", lanes(count)),
            None => first(),
        };
        if line {
            at = format!("vec2f({at}, 0.5f)");
        } else if dim == Dim::Rect {
            at = format!("({at} / vec2f(textureDimensions({tex})))");
        }
        let layer = if texture.array {
            format!(", i32(floor({} + 0.5f))", part(count))
        } else {
            String::new()
        };
        let offset = offset.map(|one| if line { format!("vec2i({one}, 0)") } else { one });
        if texture.sampled != Base::Float {
            return self.nearest(tex, dim, &at, &layer, level, offset, out);
        }
        let tail = offset.map_or(String::new(), |one| format!(", {one}"));
        let fragment = self.linked.stage == Stage::Fragment;
        let head = format!("{tex}, {smp}, {at}{layer}");
        if texture.shadow {
            // The reference follows the coordinates and the layer; a 1D one's is the third.
            // WGSL compares at a level of its own choice in the fragment stage only, else at
            // the base.
            let k = if line && !texture.array { 2 } else { count + texture.array as usize };
            // A cube array's has no room among the coordinates.
            let reference = match (k < 4, bias) {
                (false, Some(reference)) => reference,
                _ => coordinate(k.min(3)),
            };
            let way =
                if fragment && level.is_none() && gradients.is_none() { "" } else { "Level" };
            let compared = format!("textureSampleCompare{way}({head}, {reference}{tail})");
            // 1.10's answer a luminance.
            return Ok(match ty {
                Type::Scalar(_) => compared,
                _ => format!("vec4f(vec3f({compared}), 1.0f)"),
            });
        }
        Ok(if let Some((dx, dy)) = gradients {
            let wide = |g: String| if line { format!("vec2f({g}, 0.0f)") } else { g };
            format!("textureSampleGrad({head}, {}, {}{tail})", wide(dx), wide(dy))
        } else if let Some(level) = level {
            format!("textureSampleLevel({head}, {level}{tail})")
        } else if !fragment {
            format!("textureSampleLevel({head}, 0.0f{tail})")
        } else if let Some(bias) = bias {
            format!("textureSampleBias({head}, {bias}{tail})")
        } else {
            format!("textureSample({head}{tail})")
        })
    }

    /// An integer texture's texel at coordinates of 0 to 1.
    #[allow(clippy::too_many_arguments)]
    fn nearest(
        &mut self,
        tex: &str,
        dim: Dim,
        at: &str,
        layer: &str,
        level: Option<String>,
        offset: Option<String>,
        out: &mut Lines,
    ) -> Written<String> {
        if dim == Dim::Cube {
            return Err("an integer cube map is sampled, which this implementation does not do"
                .into());
        }
        let level = level.map_or("0".into(), |level| format!("i32({level})"));
        let n = if dim == Dim::D3 { 3 } else { 2 };
        let code = format!("vec{n}i(textureDimensions({tex}, {level}))");
        let size = self.temp(out, &code, &format!("vec{n}i"));
        let offset = offset.map_or(String::new(), |one| format!(" + {one}"));
        Ok(format!(
            "textureLoad({tex}, clamp(vec{n}i(floor({at} * vec{n}f({size}))){offset}, \
             vec{n}i(0), {size} - vec{n}i(1)){layer}, {level})"
        ))
    }

    fn texture_size(
        &mut self,
        tex: &str,
        texture: &Texture,
        rest: &[Expr],
        out: &mut Lines,
    ) -> Written<String> {
        let level = match rest.first() {
            Some(level) => format!(", u32({})", self.expr(level, out)?),
            None => String::new(),
        };
        let kind = if texture.dim == Dim::D3 { "vec3u" } else { "vec2u" };
        let size = self.temp(out, &format!("textureDimensions({tex}{level})"), kind);
        let layers = format!("i32(textureNumLayers({tex}))");
        Ok(match (texture.dim, texture.array) {
            (Dim::D1, true) => format!("vec2i(i32({size}.x), {layers})"),
            (Dim::D1, false) => format!("i32({size}.x)"),
            (Dim::D3, _) => format!("vec3i({size})"),
            (_, true) => format!("vec3i(vec2i({size}), {layers})"),
            _ => format!("vec2i({size})"),
        })
    }

    /// The level a lookup's derivatives choose, first within the texture's and then as it is:
    /// worked out as the specification's lambda, WGSL having no such question.
    fn query_level(
        &mut self,
        tex: &str,
        dim: Dim,
        coordinate: &Expr,
        out: &mut Lines,
    ) -> Written<String> {
        let point = self.expr(coordinate, out)?;
        let point = self.once(out, point, &coordinate.ty);
        let size = format!("vec2f(textureDimensions({tex}))");
        let sides = ["dpdx", "dpdy"];
        let [du, dv] = match dim {
            Dim::Cube => {
                let at = self.temp(out, &format!("{point}.xyz"), "vec3f");
                let most = format!("max(abs({at}.x), max(abs({at}.y), abs({at}.z)))");
                let major = self.temp(out, &most, "f32");
                let scale = self.temp(out, &format!("{size}.x * 0.5f / {major}"), "f32");
                sides.map(|d| format!("({d}({at}) * {scale})"))
            }
            Dim::D3 => {
                sides.map(|d| format!("({d}({point}.xyz) * vec3f(textureDimensions({tex})))"))
            }
            Dim::D1 => {
                let scalar = matches!(coordinate.ty, Type::Scalar(_));
                let at = if scalar { point } else { format!("{point}.x") };
                sides.map(|d| format!("vec2f({d}({at}) * {size}.x, 0.0f)"))
            }
            _ => sides.map(|d| format!("({d}({point}.xy) * {size})")),
        };
        let code =
            format!("0.5f * log2(max(max(dot({du}, {du}), dot({dv}, {dv})), 1e-30f))");
        let lambda = self.temp(out, &code, "f32");
        let most = format!("f32(textureNumLevels({tex}) - 1u)");
        Ok(format!("vec2f(clamp({lambda}, 0.0f, {most}), {lambda})"))
    }

    /// textureGather and its forms with offsets (4.00 section 8.9.4); textureGatherOffsets
    /// gathers once an offset and keeps each footprint's i0j0.
    fn gather(
        &mut self,
        tex: &str,
        smp: &str,
        texture: &Texture,
        name: &str,
        rest: &[Expr],
        out: &mut Lines,
    ) -> Written<String> {
        let point = self.expr(&rest[0], out)?;
        let point = self.once(out, point, &rest[0].ty);
        let count = if texture.dim == Dim::Cube { 3 } else { 2 };
        let long = rest[0].ty.components();
        let mut at =
            if long == count { point.clone() } else { format!("{point}.{}", lanes(count)) };
        if texture.dim == Dim::Rect {
            at = format!("({at} / vec2f(textureDimensions({tex})))");
        }
        let layer = if texture.array {
            format!(", i32(floor({point}.{} + 0.5f))", LANES[count])
        } else {
            String::new()
        };
        let mut more = rest[1..].iter();
        let reference = match more.next().filter(|_| texture.shadow) {
            Some(reference) => Some(self.expr(reference, out)?),
            None => None,
        };
        if !texture.shadow {
            more = rest[1..].iter();
        }
        let offsets = if name == "textureGather" { None } else { more.next() };
        let component = match more.next() {
            Some(component) if !texture.shadow => self.expr(component, out)?,
            _ => "0".into(),
        };
        let once = |offset: Option<String>| {
            let tail = offset.map_or(String::new(), |one| format!(", {one}"));
            match &reference {
                Some(reference) => {
                    format!("textureGatherCompare({tex}, {smp}, {at}{layer}, {reference}{tail})")
                }
                None => format!("textureGather({component}, {tex}, {smp}, {at}{layer}{tail})"),
            }
        };
        let Some(offsets) = offsets else { return Ok(once(None)) };
        let offsets = self.expr(offsets, out)?;
        if name == "textureGatherOffset" {
            return Ok(once(Some(offsets)));
        }
        let all = [0, 1, 2, 3].map(|k| format!("{}.w", once(Some(format!("{offsets}[{k}]")))));
        Ok(format!("vec4<{}>({})", scalar_name(texture.sampled), all.join(", ")))
    }
}
