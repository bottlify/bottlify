/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The values a shader reads: glUniform's writes into a program's store, and a draw's gathering
//! of them, of the context's state a shader names, and of its uniform blocks.
//!
//! A draw's uniforms are one structure: each stage's own (`wgsl::Plan`), the uniform blocks,
//! then the vec4s the renderer's own code reads. What is before those is filled here (`fill`).
use super::*;
use super::kept::{self, Kept};
use shader_language::wgsl_blocks::STORAGE_BINDING;
use shader_language::types::{Base, Type};
use shader_language::wgsl::{self, Memory, Options, Passed, Plan, StageText};
use shader_language::wgsl_passes::GeometryPass;

/// Where a draw's uniforms lie, in words.
pub struct Layout {
    stages: [Option<Placed>; 6],
    blocks: Vec<Copied>,
    words: u32,
    /// What the fragment or the compute stage has as it is, where it must: then no storage block of it is copied.
    pub kept: Vec<Kept>,
    /// Whether the fragment stage has its storage blocks in their buffers.
    bound: bool,
    /// What the first draw's text is made of.
    pub texts: [Option<StageText>; 6],
}

/// A block a draw has a copy of: a uniform one, or a storage one nothing writes.
struct Copied {
    storage: bool,
    /// Its place among the program's of its kind, and its bytes.
    block: usize,
    bytes: u32,
    /// Its first word, and how many it takes.
    at: u32,
    words: u32,
    /// Where it is now, 0 for no buffer that holds it.
    source: u32,
}

struct Placed {
    at: u32,
    plan: Plan,
    state: Vec<(Variable, u32)>,
}

impl Layout {
    /// The words a stage's own uniforms take, if it has any.
    pub fn room(&self, stage: usize) -> Option<u32> {
        self.stages[stage].as_ref().map(|one| one.plan.words)
    }

    pub fn vectors(&self) -> u32 {
        self.words / 4
    }

    /// Whether a stage's text has its storage blocks in their buffers.
    pub fn bound(&self, stage: Stage) -> bool {
        stage == Stage::Compute || (stage == Stage::Fragment && self.bound)
    }

    fn is_far(&self, block: usize) -> bool {
        self.kept.iter().any(|one| matches!(one, Kept::Far { index, .. } if *index == block))
    }

    /// The blocks: what each is named with, its place and the vec4s it takes.
    pub fn blocks(&self) -> impl Iterator<Item = (&'static str, usize, u32)> + '_ {
        self.blocks.iter()
            .map(|one| (if one.storage { "s" } else { "b" }, one.block, one.words / 4))
    }
}

/// The stages whose text a pipeline has, and what of the draw's structure is each one's.
pub const WRITTEN: [(Stage, &str, &str); 6] = [(Stage::Vertex, "u.v", "VertexBlock"),
    (Stage::Fragment, "u.f", "FragmentBlock"), (Stage::Compute, "u.c", "ComputeBlock"),
    (Stage::Geometry, "u.g", "GeometryBlock"),
    (Stage::TessControl, "u.t", "ControlBlock"), (Stage::TessEvaluation, "u.e", "EvaluationBlock")];

impl Executable {
    /// Writes the program's text once, which says what it reads; what WGSL cannot say loses the
    /// draw, and that is told.
    pub(super) unsafe fn prepare(&mut self, s: &mut State) -> bool {
        if self.layout.is_none() {
            match deeply(|| self.laid()) {
                Ok(layout) => self.layout = Some(layout),
                Err(why) => {
                    lose(&format!("{} with a program of GLSL: {why}",
                        if self.has(Stage::Compute) { "a dispatch" } else { "a draw" }));
                    return false;
                }
            }
        }
        let Some(layout) = &mut self.layout else { return false };
        for one in &mut layout.blocks {
            let points = if one.storage { &self.storage } else { &self.blocks };
            let point = points[one.block] as usize;
            let Some(at) = buffer::shader_block(s, point, one.bytes, one.storage) else {
                return false;
            };
            one.source = at;
        }
        true
    }

    pub(super) fn laid(&self) -> Result<Layout, String> {
        let mut layout = Layout {
            stages: Default::default(),
            blocks: Vec::new(),
            words: 0,
            texts: Default::default(),
            kept: Vec::new(),
            bound: false,
        };
        let mut blocks: Vec<(bool, usize)> = Vec::new();
        let mut samplers: Vec<usize> = Vec::new();
        for (k, (stage, ..)) in WRITTEN.into_iter().enumerate() {
            if !self.has(stage) {
                continue;
            }
            // A compute stage has its blocks as they are, a fragment stage where it must.
            let mut bound = stage == Stage::Compute;
            let mut text = self.text(stage, &|_| None, bound);
            if stage == Stage::Fragment && text.as_ref().map_or(true, |text| self.stores(text)) {
                bound = true;
                text = self.text(stage, &|_| None, bound);
            }
            let mut text = text?;
            if bound {
                layout.kept = Kept::all(&self.linked, &text)?;
                layout.bound = true;
            }
            let read = text.blocks.iter().map(|&one| (false, one));
            let copied: &[usize] = if bound { &[] } else { &text.storage };
            for one in read.chain(copied.iter().map(|&one| (true, one))) {
                if !blocks.contains(&one) {
                    blocks.push(one);
                }
            }
            if let Some(plan) = text.plan.take() {
                let state = plan.state.iter().map(|(name, at)| Ok((Variable::named(name)?, *at)));
                let state = state.collect::<Result<_, String>>()?;
                let at = layout.words;
                layout.words += plan.words;
                layout.stages[k] = Some(Placed { at, plan, state });
            }
            for &one in &text.samplers {
                if !samplers.contains(&one) {
                    samplers.push(one);
                }
            }
            layout.texts[k] = Some(text);
        }
        // What a uniform binding holds, less what the renderer adds (at most 128 vec4s): past that the
        // largest blocks are read where they lie. A pass of another stage has no room for them.
        let passes = self.linked.feedback.is_some()
            || WRITTEN[3..].iter().any(|one| self.has(one.0));
        let size = |block: usize| self.linked.blocks[block].size.div_ceil(16) * 4;
        let mut words = layout.words + blocks.iter()
            .map(|&(storage, k)| if storage {
                self.linked.storage_blocks[k].size.div_ceil(16) * 4
            } else {
                size(k)
            }).sum::<u32>();
        while words > UNIFORM_WORDS && !passes {
            let Some(&one) = blocks.iter().filter(|one| !one.0).max_by_key(|one| size(one.1)) else {
                break;
            };
            blocks.retain(|other| *other != one);
            words -= size(one.1);
            let read = |(_, text): (_, &Option<StageText>)| {
                text.as_ref().is_some_and(|text| text.blocks.contains(&one.1))
            };
            // As WebGPU has the stages: a vertex's 1, a fragment's 2, a compute's 4.
            let stages = (0..3).filter(|&k| read((k, &layout.texts[k]))).map(|k| 1 << k).sum();
            layout.kept.push(Kept::Far { index: one.1, stages });
        }
        if layout.kept.len() > kept::MOST {
            return Err(format!("it has {} blocks, counters and images", layout.kept.len()));
        }
        if samplers.len() > shader::TEXTURES {
            return Err(format!("it reads {} textures, more than {}", samplers.len(),
                shader::TEXTURES));
        }
        for (storage, block) in blocks {
            let all = if storage { &self.linked.storage_blocks } else { &self.linked.blocks };
            if all[block].open_stride() != 0 {
                return Err(format!("'{}' ends where its buffer does", all[block].name));
            }
            let bytes = all[block].size;
            let (at, words) = (layout.words, bytes.div_ceil(16) * 4);
            layout.blocks.push(Copied { storage, block, bytes, at, words, source: 0 });
            layout.words += words;
        }
        if layout.words > UNIFORM_WORDS {
            return Err(format!("its uniforms take {} bytes", 4 * layout.words));
        }
        Ok(layout)
    }

    /// A stage's text, with the channels of each sampler's texture over what it reads; `bound`
    /// where its storage blocks are in their buffers, not in copies among the uniforms.
    pub fn text(
        &self, stage: Stage, swizzle: &dyn Fn(usize) -> Option<[u8; 4]>, bound: bool,
    ) -> Result<StageText, String> {
        self.text_passing(stage, swizzle, bound, &[], false)
    }

    /// The same of a geometry stage with what each of its vertices is passed on with; `limited`
    /// where only the device knows how many it takes.
    pub fn text_passing(
        &self, stage: Stage, swizzle: &dyn Fn(usize) -> Option<[u8; 4]>, bound: bool,
        fields: &[Passed], limited: bool,
    ) -> Result<StageText, String> {
        wgsl::write(&self.linked, stage, &Options {
            uniforms: WRITTEN.iter().find(|one| one.0 == stage).map_or("u.v", |one| one.1),
            blocks: "u.b",
            far: &|block| self.layout.as_ref().is_some_and(|one| one.is_far(block)),
            storage: if bound { Memory::Bound(STORAGE_BINDING) } else { Memory::Copied("u.s") },
            apart: true,
            tessellates: true,
            swizzle,
            geometry: (stage == Stage::Geometry).then_some(GeometryPass {
                fields,
                limited,
                params: Some("gsGiven()"),
            }),
            subroutine: &|name| self.implementation(stage, name),
        })
    }

    /// Whether a text that writes no block has a second group all the same: for counters or images,
    /// or for a block that ends where its buffer does, or is too large to copy for each draw.
    fn stores(&self, text: &StageText) -> bool {
        !text.counters.is_empty() || !text.images.is_empty()
            || text.storage.iter().map(|&k| &self.linked.storage_blocks[k])
                .any(|one| one.open_stride() != 0 || one.size > COPIED_BYTES)
    }
}

/// The most of a storage block that is copied among a draw's uniforms.
const COPIED_BYTES: u32 = 16384;

/// 64 KB, what every device binds, less the renderer's vec4s.
const UNIFORM_WORDS: u32 = 16384 - 4 * 128;

/// A thing of the program's that is not drawn, as the journal says it.
pub fn lose(what: &str) {
    unsafe { emit(96, what.as_ptr().cast(), what.len() as u32, 0) };
}

/// The same of a call refused before it is recorded: the side that draws never hears of it.
pub fn refuse(what: &str) {
    unsafe { emit(96, what.as_ptr().cast(), what.len() as u32, 1) };
}

/// The vec4s a draw's uniforms start with that are the shader's.
pub fn lead(s: &State) -> u32 {
    active(s).and_then(|exe| exe.layout.as_ref()).map_or(0, Layout::vectors)
}

/// Writes them.
pub unsafe fn fill(s: &State, out: *mut u32) {
    let Some(exe) = active(s) else { return };
    let Some(layout) = &exe.layout else { return };
    let out = core::slice::from_raw_parts_mut(out, layout.words as usize);
    for placed in layout.stages.iter().flatten() {
        let own = &mut out[placed.at as usize..][..placed.plan.words as usize];
        // What lies between the values is kept as zeros: equal draws share one record.
        own.fill(0);
        for one in &placed.plan.copies {
            let words = one.words as usize;
            own[one.to as usize..][..words]
                .copy_from_slice(&exe.values[one.from as usize..][..words]);
        }
        for (state, at) in &placed.state {
            state.write(s, &mut own[*at as usize..]);
        }
        if let Some(at) = placed.plan.draw {
            own[at as usize..][..4].copy_from_slice(&s[instances::IDS..instances::IDS + 4]);
        }
    }
    for one in &layout.blocks {
        let to = &mut out[one.at as usize..][..one.words as usize];
        to.fill(0);
        if one.source != 0 {
            // By bytes: where a store lies need not be a word's place.
            let (from, bytes) = (one.source as *const u8, one.bytes as usize);
            core::ptr::copy_nonoverlapping(from, to.as_mut_ptr().cast(), bytes);
        }
    }
}

#[derive(Clone, Copy)]
enum Modifier {
    None,
    Inverse,
    Transpose,
    InverseTranspose,
}

/// A variable of the context's state (the language's section 7.5), each scalar and vector of it
/// a vec4, a matrix one a column.
#[derive(Clone, Copy)]
enum Variable {
    ModelView(Modifier),
    Projection(Modifier),
    Product(Modifier),
    Texture(Modifier),
    Normal,
    NormalScale,
    DepthRange,
    ClipPlanes,
    Point,
    Material { back: bool },
    Lights,
    LightModel,
    ModelProduct { back: bool },
    LightProducts { back: bool },
    EnvironmentColours,
    Fog,
    Planes { eye: bool, coordinate: usize },
}

/// Vec4s written one after another.
struct Slots<'a> {
    out: &'a mut [u32],
    at: usize,
}

impl Slots<'_> {
    fn put(&mut self, values: &[u32]) {
        let to = &mut self.out[self.at..self.at + 4];
        to.fill(0);
        to[..values.len()].copy_from_slice(values);
        self.at += 4;
    }

    fn floats(&mut self, values: &[f64]) {
        let mut bits = [0; 4];
        for (to, &value) in bits.iter_mut().zip(values) {
            *to = (value as f32).to_bits();
        }
        self.put(&bits[..values.len()]);
    }

    fn matrix(&mut self, m: &[f64; 16], modifier: Modifier) {
        use Modifier::*;
        let m = if matches!(modifier, Inverse | InverseTranspose) { inverse(m) } else { *m };
        let across = matches!(modifier, Transpose | InverseTranspose);
        for c in 0..4 {
            self.floats(&core::array::from_fn::<_, 4, _>(|r| {
                m[if across { 4 * r + c } else { 4 * c + r }]
            }));
        }
    }
}

/// Zeros for one that has none.
fn inverse(m: &[f64; 16]) -> [f64; 16] {
    let others = |k: usize| [(k == 0) as usize, 1 + (k <= 1) as usize, 2 + (k <= 2) as usize];
    let cofactor = |row: usize, column: usize| {
        let ([r, s, t], [x, y, z]) = (others(row), others(column));
        let at = |row: usize, column: usize| m[4 * column + row];
        let minor = at(r, x) * (at(s, y) * at(t, z) - at(s, z) * at(t, y))
            - at(r, y) * (at(s, x) * at(t, z) - at(s, z) * at(t, x))
            + at(r, z) * (at(s, x) * at(t, y) - at(s, y) * at(t, x));
        if (row + column) % 2 == 0 { minor } else { -minor }
    };
    let out: [f64; 16] = core::array::from_fn(|k| cofactor(k / 4, k % 4));
    let determinant: f64 = (0..4).map(|row| m[row] * out[4 * row]).sum();
    if determinant == 0. || !determinant.is_finite() {
        return [0.; 16];
    }
    out.map(|one| one / determinant)
}

/// A light's or a material's value as the program gave it.
fn light(s: &State, at: usize) -> f64 {
    matrix::double(&s[lighting::WIDE..], at - lighting::GLOBAL)
}

fn light4(s: &State, at: usize) -> [f64; 4] {
    core::array::from_fn(|k| light(s, at + k))
}

impl Variable {
    fn named(name: &str) -> Result<Variable, String> {
        use Modifier::*;
        let plain = name.strip_prefix("gl_").unwrap_or(name);
        for (end, modifier) in [
            ("InverseTranspose", InverseTranspose),
            ("Transpose", Transpose),
            ("Inverse", Inverse),
            ("", None),
        ] {
            return Ok(match plain.strip_suffix(end) {
                Some("ModelViewMatrix") => Variable::ModelView(modifier),
                Some("ProjectionMatrix") => Variable::Projection(modifier),
                Some("ModelViewProjectionMatrix") => Variable::Product(modifier),
                Some("TextureMatrix") => Variable::Texture(modifier),
                _ => continue,
            });
        }
        let back = plain.starts_with("Back");
        Ok(match plain {
            "NormalMatrix" => Variable::Normal,
            "NormalScale" => Variable::NormalScale,
            "DepthRange" => Variable::DepthRange,
            "ClipPlane" => Variable::ClipPlanes,
            "Point" => Variable::Point,
            "FrontMaterial" | "BackMaterial" => Variable::Material { back },
            "LightSource" => Variable::Lights,
            "LightModel" => Variable::LightModel,
            "FrontLightModelProduct" | "BackLightModelProduct" => Variable::ModelProduct { back },
            "FrontLightProduct" | "BackLightProduct" => Variable::LightProducts { back },
            "TextureEnvColor" => Variable::EnvironmentColours,
            "Fog" => Variable::Fog,
            _ => {
                let eye = plain.starts_with("EyePlane");
                let last = plain.strip_prefix(if eye { "EyePlane" } else { "ObjectPlane" });
                match last.and_then(|one| "STRQ".find(one)) {
                    Some(coordinate) => Variable::Planes { eye, coordinate },
                    _ => return Err(format!("it reads {name}, which is not kept")),
                }
            }
        })
    }

    fn write(self, s: &State, out: &mut [u32]) {
        let mut out = Slots { out, at: 0 };
        let material = |back: bool| if back { lighting::BACK_MAT } else { lighting::FRONT_MAT };
        match self {
            Variable::ModelView(modifier) => out.matrix(&matrix::current(s, 0), modifier),
            Variable::Projection(modifier) => out.matrix(&matrix::current(s, 1), modifier),
            // As the fixed stage has it: what both draw is at one place.
            Variable::Product(Modifier::None) => {
                (0..4).for_each(|c| out.put(&s[MVP + 4 * c..MVP + 4 * c + 4]));
            }
            Variable::Product(modifier) => {
                let product = matrix::multiply(&matrix::current(s, 1), &matrix::current(s, 0));
                out.matrix(&product, modifier);
            }
            Variable::Texture(modifier) => {
                (0..8).for_each(|unit| out.matrix(&matrix::current(s, 2 + unit), modifier));
            }
            Variable::Normal => {
                let all = lighting::normal_matrix(s);
                all.chunks(3).for_each(|column| out.floats(column));
            }
            Variable::NormalScale => out.floats(&[1.]),
            Variable::DepthRange => {
                let range = [0, 1].map(|k| matrix::double(&s[raster::RANGE..], k));
                out.floats(&range[..1]);
                out.floats(&range[1..]);
                out.floats(&[range[1] - range[0]]);
            }
            Variable::ClipPlanes => {
                let all = &s[generation::CLIP..generation::CLIP + 24];
                all.chunks(4).for_each(|plane| out.put(plane));
            }
            Variable::Point => {
                let kept = |k| matrix::double(&s[raster::PARAM..], k);
                out.put(&s[raster::SIZE..raster::SIZE + 1]);
                (0..6).for_each(|k| out.floats(&[kept(k)]));
            }
            Variable::Material { back } => {
                let at = material(back);
                for field in [12, 0, 4, 8] {
                    out.floats(&light4(s, at + field));
                }
                out.floats(&[light(s, at + 16)]);
            }
            Variable::Lights => {
                (0..8).for_each(|k| one_light(s, lighting::LIGHTS + 24 * k, &mut out));
            }
            Variable::LightModel => out.floats(&light4(s, lighting::GLOBAL)),
            Variable::ModelProduct { back } => {
                let at = material(back);
                let (scene, ambient) = (light4(s, lighting::GLOBAL), light4(s, at));
                let emission = light4(s, at + 12);
                let sum = |k: usize| emission[k] + scene[k] * ambient[k];
                out.floats(&[sum(0), sum(1), sum(2), light(s, at + 7)]);
            }
            Variable::LightProducts { back } => {
                let at = material(back);
                for k in 0..8 {
                    for field in [0, 4, 8] {
                        let (a, b) =
                            (light4(s, lighting::LIGHTS + 24 * k + field), light4(s, at + field));
                        out.floats(&core::array::from_fn::<_, 4, _>(|k| a[k] * b[k]));
                    }
                }
            }
            Variable::EnvironmentColours => {
                (0..4).for_each(|unit| out.put(&s[unit_at(unit) + 20..unit_at(unit) + 24]));
            }
            Variable::Fog => {
                out.put(&s[fog::COLOUR..fog::COLOUR + 4]);
                let [density, start, end] =
                    [0, 1, 2].map(|k| f32::from_bits(s[fog::PARAM + k]) as f64);
                let scale = if end == start { 0. } else { 1. / (end - start) };
                [density, start, end, scale].iter().for_each(|&one| out.floats(&[one]));
            }
            Variable::Planes { eye, coordinate } => {
                let at = if eye { generation::EYE } else { PLANES };
                for unit in 0..8 {
                    let at = at + 16 * unit + 4 * coordinate;
                    out.put(&s[at..at + 4]);
                }
            }
        }
    }
}

/// What an ARB program reads of the state computed, by the numbers its gather list has of it.
pub mod state {
    /// Each matrix four times: as it is, transposed, inverted and both.
    pub const MODEL_VIEW: u32 = 0;
    pub const PROJECTION: u32 = 4;
    pub const PRODUCT: u32 = 8;
    pub const TEXTURE: u32 = 12;
    pub const DEPTH_RANGE: u32 = 16;
    pub const POINT: u32 = 17;
    /// Of each side.
    pub const MATERIAL: u32 = 18;
    pub const LIGHTS: u32 = 20;
    pub const LIGHT_MODEL: u32 = 21;
    pub const SCENE: u32 = 22;
    pub const PRODUCTS: u32 = 24;
    pub const FOG: u32 = 26;
    /// The objects' four coordinates, then the eye's.
    pub const PLANES: u32 = 27;
    /// Those set by a number or by a name.
    pub const ATTRIBUTES: u32 = 35;
}

fn numbered(n: u32) -> Variable {
    use Modifier::*;
    let modifier = [None, Transpose, Inverse, InverseTranspose][n as usize % 4];
    match n {
        0..=3 => Variable::ModelView(modifier),
        4..=7 => Variable::Projection(modifier),
        8..=11 => Variable::Product(modifier),
        12..=15 => Variable::Texture(modifier),
        state::DEPTH_RANGE => Variable::DepthRange,
        state::POINT => Variable::Point,
        18 | 19 => Variable::Material { back: n == 19 },
        state::LIGHTS => Variable::Lights,
        state::LIGHT_MODEL => Variable::LightModel,
        22 | 23 => Variable::ModelProduct { back: n == 23 },
        24 | 25 => Variable::LightProducts { back: n == 25 },
        state::FOG => Variable::Fog,
        _ => {
            let k = n - state::PLANES;
            Variable::Planes { eye: k >= 4, coordinate: k as usize % 4 }
        }
    }
}

/// A component of an attribute's current value by its number; past the sixteen, 1 where one was
/// given so and no array stands in its place.
fn attribute(s: &State, at: usize) -> u32 {
    let one = 1f32.to_bits();
    let own = |at: usize| unsafe { vao::word(s, at) };
    if at < 64 {
        return own(at);
    }
    let k = at - 64;
    let given = (0..4).any(|c| own(4 * k + c) != if c == 3 { one } else { 0 });
    if given && s[GENERIC_MASK] >> k & 1 == 0 { one } else { 0 }
}

/// The values a gather list computes, a variable's kept while the next are of it too.
pub struct Derived {
    of: u32,
    all: [u32; 4 * 96],
}

impl Derived {
    pub fn new() -> Derived {
        Derived { of: u32::MAX, all: [0; 4 * 96] }
    }

    pub fn word(&mut self, s: &State, variable: u32, at: u32) -> u32 {
        match at {
            super::shader::NOUGHT => return 0,
            super::shader::UNIT => return 1f32.to_bits(),
            _ => {}
        }
        if variable == state::ATTRIBUTES {
            return attribute(s, at as usize);
        }
        if self.of != variable {
            self.of = variable;
            numbered(variable).write(s, &mut self.all);
        }
        self.all[at as usize]
    }
}

/// gl_LightSource's element, its half vector and cosine the specification's: as for a viewer
/// far away, and of the angle, -1 for no cone.
fn one_light(s: &State, at: usize, out: &mut Slots) {
    for field in [0, 4, 8, 12] {
        out.floats(&light4(s, at + field));
    }
    let [x, y, z, w] = light4(s, at + 12);
    let away = if w == 0. { 1. } else { -1. };
    let [x, y, z] = matrix::normalized(x * away, y * away, z * away);
    out.floats(&matrix::normalized(x, y, z + 1.));
    out.floats(&light4(s, at + 16)[..3]);
    let cutoff = light(s, at + 20);
    let cosine = if cutoff == 180. { -1. } else { matrix::sin_cos(cutoff).1 };
    let rest = [light(s, at + 19), cutoff, cosine, light(s, at + 21), light(s, at + 22),
        light(s, at + 23)];
    rest.iter().for_each(|&one| out.floats(&[one]));
}

/// The kinds of value glUniform gives.
#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Float,
    Int,
    Uint,
    Double,
}

/// A call's element: what it is made of, a vector's columns 1.
#[derive(Clone, Copy)]
struct Shape {
    kind: Kind,
    cols: u8,
    rows: u8,
    transposed: bool,
}

/// Where a location is: its uniform and the element.
fn located(program: &Program, location: u32) -> Option<(&link::Uniform, u32)> {
    // Locations count up with the uniforms.
    let at = program.uniforms.partition_point(|one| one.location <= location).checked_sub(1)?;
    let one = &program.uniforms[at];
    (location - one.location < one.size).then_some((one, location - one.location))
}

fn takes(ty: &Type, shape: &Shape) -> bool {
    use Kind::*;
    let kind = shape.kind;
    match *ty {
        Type::Sampler(_) | Type::Image(_) => kind == Int && (shape.cols, shape.rows) == (1, 1),
        Type::Matrix { base, cols, rows } => {
            (shape.cols, shape.rows) == (cols, rows) && (base == Base::Double) == (kind == Double)
        }
        Type::Scalar(base) | Type::Vector(base, _) => {
            shape.cols == 1
                && shape.rows as usize == ty.components()
                && match base {
                    Base::Float => kind == Float,
                    Base::Int => kind == Int,
                    Base::Uint => kind == Uint,
                    Base::Double => kind == Double,
                    Base::Bool => kind != Double,
                }
        }
        _ => false,
    }
}

/// Writes `count` elements from a location on; false for a record without its words.
fn write(s: &mut State, exe: Option<&mut Executable>, location: i32, count: i32, shape: Shape,
         data: &[u32]) -> bool {
    if !enter(s) {
        return true;
    }
    if count < 0 {
        return fail(s, VALUE);
    }
    let Some(exe) = exe else { return fail(s, OP) };
    if location == -1 {
        return true;
    }
    let Some((one, element)) = located(&exe.linked, location as u32) else { return fail(s, OP) };
    if !takes(&one.ty, &shape) || count > 1 && one.size == 1 {
        return fail(s, OP);
    }
    let opaque = one.ty.holds_opaque();
    let (cols, rows) = (shape.cols as usize, shape.rows as usize);
    let parts = cols * rows;
    let n = (count as u32).min(one.size - element) as usize;
    let words = if shape.kind == Kind::Double { 2 } else { 1 };
    if data.len() < n * parts * words {
        return false;
    }
    if opaque && data.iter().take(count as usize).any(|&unit| unit >= 16) {
        return fail(s, VALUE);
    }
    let truth = one.ty.base() == Some(Base::Bool);
    let from = (one.offset + element * one.words) as usize;
    let to = &mut exe.values[from..from + n * parts];
    if words == 1 && !shape.transposed && !truth {
        to.copy_from_slice(&data[..n * parts]);
        return true;
    }
    for (k, to) in to.iter_mut().enumerate() {
        let (element, part) = (k / parts, k % parts);
        let part = if shape.transposed { part % rows * cols + part / rows } else { part };
        let at = element * parts + part;
        let bits = if words == 2 {
            // Carried as the float the shader has of it.
            (matrix::double(data, at) as f32).to_bits()
        } else {
            data[at]
        };
        *to = match truth {
            false => bits,
            true if shape.kind == Kind::Float => (f32::from_bits(bits) != 0.) as u32,
            true => (bits != 0) as u32,
        };
    }
    true
}

/// Whose uniforms glUniform writes: the program's in use, else the active one's of the pipeline.
fn target(s: &State) -> Option<&mut Executable> {
    match current(s) {
        Some(one) => one.exe(),
        None => bound(s)?.active.as_ref()?.exe(),
    }
}

#[no_mangle]
pub unsafe extern "C" fn glsl_write(
    s: &mut State, named: bool, id: u32, location: i32, count: i32, kind: u8, cols: u8, rows: u8,
    transposed: bool, at: *const u32, len: usize,
) {
    let shape = [location as u32, count as u32, kind as u32, cols as u32, rows as u32, transposed as u32];
    if !named && listed::keep(s, Listed::Uniform, &shape, at.cast(), 4 * len) { return; }
    let kind = match kind {
        0 => Kind::Float,
        1 => Kind::Int,
        2 => Kind::Uint,
        _ => Kind::Double,
    };
    let exe = if named {
        let Some(exe) = linked(s, id) else { return };
        Some(exe)
    } else {
        target(s).map(|exe| &mut *(exe as *mut Executable))
    };
    let shape = Shape { kind, cols, rows, transposed };
    if !write(s, exe, location, count, shape, core::slice::from_raw_parts(at, len)) {
        fail(s, VALUE);
    }
}

/// An element's values, and how many with their kind in the second byte: 0 floats, 1 integers,
/// 2 unsigned ones.
#[no_mangle]
pub unsafe extern "C" fn glsl_read(s: &mut State, id: u32, location: u32, out: *mut u32) -> u32 {
    let Some(exe) = linked(s, id) else { return 0 };
    let Some((one, element)) = located(&exe.linked, location) else {
        fail(s, OP);
        return 0;
    };
    let from = (one.offset + element * one.words) as usize;
    let values = &exe.values[from..from + one.words as usize];
    core::ptr::copy_nonoverlapping(values.as_ptr(), out, values.len());
    let kind = match one.ty.base() {
        Some(Base::Float | Base::Double) => 0,
        Some(Base::Uint) => 2,
        _ => 1,
    };
    one.words | kind << 8
}

/// A record of glUseProgram or of a glUniform call.
pub unsafe fn command(s: &mut State, op: u32, p: &[u32]) -> bool {
    if p.is_empty() {
        return false;
    }
    if matches!(op, glUseProgram | glUseProgramObjectARB) {
        use_program(s, p[0]);
        return true;
    }
    use Kind::{Float, Int};
    // Where the values start: after the location, a count and the address they were at, or a
    // count, whether transposed and the address.
    let (kind, cols, rows, first) = match op {
        glUniform1f | glUniform1fARB => (Float, 1, 1, 1),
        glUniform1fv | glUniform1fvARB => (Float, 1, 1, 3),
        glUniform1i | glUniform1iARB => (Int, 1, 1, 1),
        glUniform1iv | glUniform1ivARB => (Int, 1, 1, 3),
        glUniform2f | glUniform2fARB => (Float, 1, 2, 1),
        glUniform2fv | glUniform2fvARB => (Float, 1, 2, 3),
        glUniform2i | glUniform2iARB => (Int, 1, 2, 1),
        glUniform2iv | glUniform2ivARB => (Int, 1, 2, 3),
        glUniform3f | glUniform3fARB => (Float, 1, 3, 1),
        glUniform3fv | glUniform3fvARB => (Float, 1, 3, 3),
        glUniform3i | glUniform3iARB => (Int, 1, 3, 1),
        glUniform3iv | glUniform3ivARB => (Int, 1, 3, 3),
        glUniform4f | glUniform4fARB => (Float, 1, 4, 1),
        glUniform4fv | glUniform4fvARB => (Float, 1, 4, 3),
        glUniform4i | glUniform4iARB => (Int, 1, 4, 1),
        glUniform4iv | glUniform4ivARB => (Int, 1, 4, 3),
        glUniformMatrix2fv | glUniformMatrix2fvARB => (Float, 2, 2, 4),
        glUniformMatrix2x3fv => (Float, 2, 3, 4),
        glUniformMatrix2x4fv => (Float, 2, 4, 4),
        glUniformMatrix3x2fv => (Float, 3, 2, 4),
        glUniformMatrix3fv | glUniformMatrix3fvARB => (Float, 3, 3, 4),
        glUniformMatrix3x4fv => (Float, 3, 4, 4),
        glUniformMatrix4x2fv => (Float, 4, 2, 4),
        glUniformMatrix4x3fv => (Float, 4, 3, 4),
        glUniformMatrix4fv | glUniformMatrix4fvARB => (Float, 4, 4, 4),
        _ => return false,
    };
    if p.len() < first {
        return false;
    }
    let count = if first == 1 { 1 } else { p[1] as i32 };
    let values = &p[first..];
    if count > 0 && count as usize > values.len() / (cols as usize * rows as usize) {
        return false;
    }
    let exe = target(s).map(|exe| &mut *(exe as *mut Executable));
    let transposed = first == 4 && p[2] & 255 != 0;
    write(s, exe, p[0] as i32, count, Shape { kind, cols, rows, transposed }, values)
}
