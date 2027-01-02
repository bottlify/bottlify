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
use super::wgsl::{
    indented, lanes, note, scalar_name, Compared, Lines, Look, Turn, Writer, Written, LANES,
};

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

/// A texel's place, each coordinate past the edge of a level turned as its sampler has it.
fn turned_texel(texel: &str, size: &str, turns: &[Turn]) -> String {
    let lanes: Vec<String> = turns.iter().zip(LANES).map(|(turn, lane)| {
        let (t, s) = (format!("{texel}.{lane}"), format!("{size}.{lane}"));
        match turn {
            Turn::Repeats => format!("(({t} % {s}) + {s}) % {s}"),
            // Of two textures' length, the second one the other way.
            Turn::Mirrors => {
                let on = format!("(({t} % (2i * {s})) + 2i * {s}) % (2i * {s})");
                format!("min({on}, 2i * {s} - 1i - {on})")
            }
            Turn::Stays => format!("clamp({t}, 0i, {s} - 1i)"),
        }
    }).collect();
    format!("vec{}i({})", turns.len(), lanes.join(", "))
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
        let Some(swizzle) = self.look(pair).swizzle else { return Ok(value) };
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

    fn look(&self, pair: &Pair) -> Look {
        pair.index.map_or(Look::default(), |index| (self.options.look)(index))
    }

    fn lookup(
        &mut self,
        pair @ Pair { texture: tex, sampler: smp, .. }: &Pair,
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
            if dim == Dim::Cube {
                let coarse = !level.as_ref().is_some_and(|level| level == "0.0f");
                if let Some(index) = pair.index.filter(|_| coarse) {
                    note(&mut self.used.coarse, index);
                }
                return Ok(self.face_texel(pair, scalar_name(texture.sampled), &at, &layer, out));
            }
            let Some((turns, mips)) = self.look(pair).whole else {
                return self.nearest(tex, dim, &at, &layer, level, offset, out);
            };
            let most = format!("i32(textureNumLevels({tex})) - 1i");
            let level = match self.chosen_level(tex, dim, &at, [level, bias], gradients, out) {
                Some(level) if mips => {
                    // The nearest, the larger of two as near (4.6 section 8.14.3).
                    format!("clamp(i32(ceil({level} - 0.5f)), 0i, {most})")
                }
                _ => "0i".into(),
            };
            let level = self.temp(out, &level, "i32");
            return self.turned(tex, dim, &at, &layer, &level, turns, offset, out);
        }
        let tail = offset.as_ref().map_or(String::new(), |one| format!(", {one}"));
        let fragment = self.linked.stage == Stage::Fragment;
        let head = format!("{tex}, {smp}, {at}{layer}");
        if texture.shadow {
            // The reference follows the coordinates and the layer; a 1D one's is the third.
            // WGSL compares at a level of its own choice in the fragment stage only, else at
            // the base.
            let k = if line && !texture.array { 2 } else { count + texture.array as usize };
            // A cube array's has no room among the coordinates.
            let coarse = gradients.is_some() || (k < 4 && bias.is_some())
                || level.as_ref().is_some_and(|level| level != "0.0f");
            if let Some(index) = pair.index.filter(|_| coarse) {
                note(&mut self.used.coarse, index);
            }
            let (reference, shift) = match (k < 4, bias) {
                (false, Some(reference)) => (reference, None),
                (_, bias) => (coordinate(k.min(3)), bias),
            };
            let chosen = self.look(pair).compared.filter(|_| coarse && dim != Dim::Cube);
            if let Some(how) = chosen {
                let largest = format!("textureSampleCompareLevel({head}, {reference}{tail})");
                let lambda = self.chosen_level(tex, dim, &at, [level, shift], gradients, out)
                    .unwrap_or("0.0f".into());
                let value = self.compared_at(
                    tex, &at, &layer, &lambda, &reference, offset.as_deref(), &largest, how, out,
                );
                return Ok(match ty {
                    Type::Scalar(_) => value,
                    _ => format!("vec4f(vec3f({value}), 1.0f)"),
                });
            }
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

    /// The level a lookup at coordinates of 0 to 1 is at, None for the largest: the one named, or
    /// by how far the coordinates go from a pixel to the next (4.6 section 8.14.1).
    fn chosen_level(
        &mut self,
        tex: &str,
        dim: Dim,
        at: &str,
        [level, bias]: [Option<String>; 2],
        gradients: Option<(String, String)>,
        out: &mut Lines,
    ) -> Option<String> {
        if level.is_some() { return level; }
        let (dx, dy) = match gradients {
            Some((dx, dy)) if dim == Dim::D1 => {
                (format!("vec2f({dx}, 0.0f)"), format!("vec2f({dy}, 0.0f)"))
            }
            Some(all) => all,
            None if self.linked.stage == Stage::Fragment => {
                (format!("dpdx({at})"), format!("dpdy({at})"))
            }
            None => return None,
        };
        let n = if dim == Dim::D3 { 3 } else { 2 };
        let size = format!("vec{n}f(textureDimensions({tex}))");
        let [du, dv] = [dx, dy].map(|d| self.temp(out, &format!("{d} * {size}"), &format!("vec{n}f")));
        let far = format!("max(max(dot({du}, {du}), dot({dv}, {dv})), 1e-30f)");
        let bias = bias.map_or(String::new(), |bias| format!(" + {bias}"));
        Some(format!("(0.5f * log2({far}){bias})"))
    }

    /// An integer texture's texel at a level, where its sampler goes past the edges by `turns`.
    #[allow(clippy::too_many_arguments)]
    fn turned(
        &mut self,
        tex: &str,
        dim: Dim,
        at: &str,
        layer: &str,
        level: &str,
        turns: [Turn; 3],
        offset: Option<String>,
        out: &mut Lines,
    ) -> Written<String> {
        let n = if dim == Dim::D3 { 3 } else { 2 };
        let ty = format!("vec{n}i");
        let size = self.temp(out, &format!("{ty}(textureDimensions({tex}, {level}))"), &ty);
        let offset = offset.map_or(String::new(), |one| format!(" + {one}"));
        let code = format!("{ty}(floor({at} * vec{n}f({size}))){offset}");
        let texel = self.temp(out, &code, &ty);
        let texel = turned_texel(&texel, &size, &turns[..n]);
        Ok(format!("textureLoad({tex}, {texel}{layer}, {level})"))
    }

    /// The texel of a cube of whole numbers a direction goes through, of its largest level: WGSL
    /// gathers the four about it, and it is the nearest of them on its face (4.6 table 8.19).
    fn face_texel(
        &mut self,
        pair: &Pair,
        scalar: &str,
        at: &str,
        layer: &str,
        out: &mut Lines,
    ) -> String {
        let Pair { texture: tex, sampler: smp, .. } = pair;
        let to = self.temp(out, at, "vec3f");
        let far = self.temp(out, &format!("abs({to})"), "vec3f");
        let side = self.temp_name();
        out.push(format!("var {side}: vec3f = vec3f({to}.x * sign({to}.z), -{to}.y, {far}.z);"));
        out.push(format!("if ({far}.x >= max({far}.y, {far}.z)) {{"));
        out.push(format!("    {side} = vec3f(-{to}.z * sign({to}.x), -{to}.y, {far}.x);"));
        out.push(format!("}} else if ({far}.y >= {far}.z) {{"));
        out.push(format!("    {side} = vec3f({to}.x, {to}.z * sign({to}.y), {far}.y);"));
        out.push("}".into());
        let code = format!(
            "fract(({side}.xy / {side}.z * 0.5f + 0.5f) * f32(textureDimensions({tex}).x) - 0.5f)"
        );
        let part = self.temp(out, &code, "vec2f");
        let code = format!(
            "select(select(3, 2, {part}.x >= 0.5f), select(0, 1, {part}.x >= 0.5f), {part}.y >= 0.5f)"
        );
        let which = self.temp(out, &code, "i32");
        let lanes = [0, 1, 2, 3].map(|k| format!("textureGather({k}, {tex}, {smp}, {to}{layer})[{which}]"));
        format!("vec4<{scalar}>({})", lanes.join(", "))
    }

    /// The comparison of a depth's levels past the largest: each texel the filter takes with the
    /// reference, and what came of them by its weights.
    #[allow(clippy::too_many_arguments)]
    fn compared_at(
        &mut self,
        tex: &str,
        at: &str,
        layer: &str,
        lambda: &str,
        reference: &str,
        offset: Option<&str>,
        largest: &str,
        how: Compared,
        out: &mut Lines,
    ) -> String {
        let lambda = self.temp(out, lambda, "f32");
        let result = self.temp_name();
        let (at, offset) = (format!("({at})"), offset.unwrap_or("vec2i(0)"));
        let (back, texels) = if how.linear { (" - 0.5f", 4) } else { ("", 1) };
        let (levels, first) =
            if how.between { (2, "floor(near)") } else { (1, "ceil(near - 0.5f)") };
        let share = if how.between { "select(1.0f - fract(near), fract(near), j == 1)" } else { "1.0f" };
        let weight = if how.linear {
            "select(1.0f - part.x, part.x, (k & 1) == 1) * select(1.0f - part.y, part.y, k > 1)"
        } else {
            "1.0f"
        };
        let passes = match how.with {
            "true" | "false" => how.with.into(),
            with => format!("reference {with} depth"),
        };
        let texel = turned_texel("texel", "size", &how.turns[..2]);
        out.push(format!("var {result}: f32;"));
        out.push(format!("if ({lambda} <= 0.0f) {{"));
        out.push(format!("    {result} = {largest};"));
        out.push("} else {".into());
        for line in [
            format!("let most = f32(textureNumLevels({tex}) - 1u);"),
            format!("let near = min({lambda}, most);"),
            format!("let reference = {reference};"),
            format!("for (var j = 0; j < {levels}; j++) {{"),
            format!("    let level = min(i32({first}) + j, i32(most));"),
            format!("    let size = vec2i(textureDimensions({tex}, level));"),
            format!("    let place = {at} * vec2f(size){back};"),
            "    let part = fract(place);".into(),
            format!("    for (var k = 0; k < {texels}; k++) {{"),
            format!("        let texel = vec2i(floor(place)) + vec2i(k & 1, k >> 1) + {offset};"),
            format!("        let depth = textureLoad({tex}, {texel}{layer}, level);"),
            format!("        {result} += {share} * {weight} * select(0.0f, 1.0f, {passes});"),
            "    }".into(),
            "}".into(),
        ] {
            out.push(format!("    {line}"));
        }
        out.push("}".into());
        result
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
