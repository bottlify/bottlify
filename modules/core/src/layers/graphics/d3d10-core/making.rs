/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The pipeline of a draw, found by what it is made of or made aside: `pipeline.rs` says what it
//! is by Direct3D's numbers, and here they become the table's.
use crate::bindings::{Bindings, Bound, Groups};
use crate::declare::{self, Kind as Asks};
use crate::device::{Held, STREAMS};
use crate::setting::Stream as BoundStream;
use crate::dxbc;
use crate::frame::Frame;
use crate::ir::Statement;
use crate::link::{Early, Pass};
use crate::objects::{translated, Blending, Object, Program, Target};
use crate::pipeline::{self, describe, Asked, Blend, Depth, Made, Raster, Refused};
use crate::said::{lacks, Said};
use crate::shader::{dimension, returned, Options, Shader};
use crate::stages::{self, Patch};
use crate::table::{self, *};
use crate::tessellation::divided_layout;
use crate::writes;
use alloc::collections::BTreeMap;
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

/// What the GPU can do.
pub struct Can {
    pub dual_source: bool,
    pub clips: bool,
    pub blends_floats: bool,
    pub unclips: bool,
    pub numbers: bool,
    /// A viewport's corner past the edge is a whole pixel's, as at feature level 11.
    pub floors: bool,
    /// What is bound is kept by that alone, as by Direct3D 11.
    pub keeps: bool,
    /// The formats it has: compressed blocks, a deeper depth with stencil, and those of sixteen bits
    /// and the signed ones to draw into; whether it draws into small floats and filters large ones.
    pub compressed: bool,
    pub compressed_volumes: bool,
    pub depth32_stencil: bool,
    pub tier1: bool,
    pub draws_rg11b10: bool,
    pub filters_floats: bool,
    /// The textures a stage is bound.
    pub textures: u32,
    /// The most texels a texture has a side, a volume has a side, and the most layers.
    pub side: u32,
    pub volume_side: u32,
    pub layers: u32,
}

const KEPT: pipeline::Face = pipeline::Face { compare: 8, fail: 1, depth_fail: 1, pass: 1 };
/// What no state bound stands for.
pub static DEFAULT_DEPTH: Depth = Depth { enabled: true, writes: true, compare: 2, stencil: false,
    read_mask: 255, write_mask: 255, faces: [KEPT; 2] };
static DEFAULT_RASTER: Raster = Raster { fill: 3, cull: 3, counter_clockwise: false, bias: 0,
    clamp: 0, slope: 0, clips_depth: true };
static DEFAULT_BLENDING: Blending = Blending { alpha_to_coverage: false,
    targets: [Blend { enabled: false, colour: [1, 2, 1], alpha: [1, 2, 1], mask: 15 }; 8] };

/// What a pipeline hangs on.
pub struct State<'a> {
    pub objects: &'a [Held],
    pub vertex: &'a Bound,
    pub pixel: &'a Bound,
    pub layout: u32,
    pub blending: u32,
    pub depth: u32,
    pub raster: u32,
    pub topology: Topology,
    /// The format of its indices, by which a strip is cut.
    pub strip: IndexFormat,
    pub streams: &'a [BoundStream],
    pub colours: &'a [Option<Target>],
    pub over: Option<&'a Target>,
    pub samples: u32,
    pub sample_mask: u32,
    /// The one of several layers, or of several viewports, this drawing of the draw is to.
    pub layer: Option<Pass>,
    pub viewport: Option<Pass>,
    /// What a geometry shader made is drawn, and not what the streams have.
    pub drawn: Option<Drawn>,
    /// The patches are drawn that the tessellator divided, by the domain shader as `vertex`.
    pub divided: Option<Divided>,
    /// The test a pixel shader makes itself ahead of what it writes through views, and the samples of
    /// the depth it reads for it.
    pub early: Option<(&'static str, u32)>,
    /// Its counts are the GPU's alone.
    pub indirect: bool,
}
/// A geometry shader's stream, and the registers of a vertex.
#[derive(Clone, Copy)]
pub struct Drawn {
    pub program: u32,
    pub stream: u32,
    pub registers: u32,
}

/// A hull shader, and what it makes of each patch.
#[derive(Clone, Copy)]
pub struct Divided {
    pub hull: u32,
    pub patch: Patch,
}

/// A stream a pipeline fetches.
pub struct Stream {
    pub slot: u32,
    pub stride: u32,
    pub instanced: bool,
}

pub struct Pipeline {
    pub number: Number,
    pub bindings: [Bindings; 2],
    pub streams: Vec<Stream>,
    /// The slots the vertex stage reads itself, and whether it is told the draw's first vertex.
    pub pulled: Vec<u32>,
    pub instanced: Vec<bool>,
    pub based: bool,
}

/// How far a pipeline is, by its number.
enum Stand {
    /// What of, and whether what it is of is gone meanwhile.
    Asked(Kind, bool),
    Refused,
}

#[derive(Default)]
pub struct Pipelines {
    made: BTreeMap<Vec<u32>, Result<Pipeline, String>>,
    /// Those not ready: most never are here for long.
    stands: BTreeMap<Number, Stand>,
    key: Vec<u32>,
}

/// What the views and samplers bound make of a shader: a word of what, and its value.
#[derive(Clone, Copy)]
enum Varies {
    Multisampled,
    Depth,
    Stencil,
    Bias,
    Reach,
    /// The format a texture it writes is declared in.
    Stored,
}

impl State<'_> {
    fn object(&self, number: u32) -> &Object {
        &self.objects[number as usize].object
    }
    fn program(&self, number: u32) -> Option<&Program> {
        match self.object(number) {
            Object::Program(program) => Some(program),
            _ => None,
        }
    }

    fn key(&self, key: &mut Vec<u32>) {
        key.clear();
        // One drawn through a geometry shader is the same whatever made its vertices.
        let (first, layout) = match self.drawn {
            Some(drawn) => (drawn.program, 0),
            // A hull shader in the place of the layout, which divided patches have none of.
            None => (self.vertex.program, self.divided.map_or(self.layout, |one| one.hull)),
        };
        key.push(self.drawn.is_some() as u32 | (self.indirect as u32) << 1
            | (self.divided.is_some() as u32) << 2);
        for number in [first, self.pixel.program, layout, self.blending, self.depth, self.raster] {
            key.push(self.objects[number as usize].serial);
        }
        let of = |one: &Option<Pass>| one.as_ref().map_or(0, |one| one.index << 16 | one.count);
        let strip = if strips(self.topology) { self.strip } else { IndexFormat::None };
        key.extend([self.topology as u32, strip as u32, self.samples, self.sample_mask,
            of(&self.viewport), of(&self.layer),
            // One tested early is read only, and by the depth state's own comparison.
            self.over.map_or(0, |one| one.format as u32 | one.read_only << 16),
            self.colours.len() as u32]);
        key.extend(self.colours.iter().map(|one| {
            one.as_ref().map_or(0, |one| one.format as u32 | one.mask << 16)
        }));
        if let Object::Layout(layout) = self.object(layout) {
            key.extend(layout.slots.iter().map(|&slot| self.stride(slot)));
        }
        for bound in [self.vertex, self.pixel].into_iter().skip(self.drawn.is_some() as usize) {
            varied(self.objects, bound, key);
            key.push(u32::MAX);
        }
    }
    fn stride(&self, slot: u32) -> u32 {
        self.streams.get(slot as usize).map_or(0, |one| one.stride)
    }
}

/// Each way a stage's shader is made otherwise for what is bound to it.
fn vary(objects: &[Held], bound: &Bound, mut each: impl FnMut(Varies, u32, u32)) {
    let object = |number: u32| &objects[number as usize].object;
    let Object::Program(program) = object(bound.program) else { return };
    for one in &program.textures {
        let number = bound.views.get(one.slot as usize).copied().unwrap_or(0);
        let Object::View(view) = object(number) else { continue };
        let whole = matches!(one.returned, returned::SINT | returned::UINT);
        let layered = matches!(one.dimension, dimension::TEXTURE2D | dimension::TEXTURE2DARRAY
            | dimension::TEXTURECUBE | dimension::TEXTURECUBEARRAY);
        if one.dimension == dimension::TEXTURE2DMS && view.multisampled {
            each(Varies::Multisampled, one.slot, 0);
        } else if view.sampled == Sampled::Depth && !view.multisampled && !whole && layered {
            each(Varies::Depth, one.slot, 0);
        } else if view.stencil {
            each(Varies::Stencil, one.slot, 0);
        }
    }
    writes::formats(program, bound, objects, |slot, format| {
        each(Varies::Stored, slot, format as u32);
    });
    for one in &program.samplers {
        let number = bound.samplers.get(one.slot as usize).copied().unwrap_or(0);
        if let Object::Sampler(state) = object(number) {
            // Zero of either sign adds nothing.
            if state.bias() << 1 != 0 {
                each(Varies::Bias, one.slot, state.bias());
            }
        }
    }
    // One read at a register the shader computes reaches as far as the buffer bound.
    for one in program.buffers.iter().filter(|one| one.indexed) {
        let number = bound.constants.get(one.slot as usize).copied().unwrap_or(0);
        if let Object::Buffer(buffer) = object(number) {
            let registers = buffer.size.div_ceil(16).min(4096);
            if registers > one.size {
                each(Varies::Reach, one.slot, registers);
            }
        }
    }
}
/// What a shader made is found by beside its program: a pipeline's, or a pass's.
pub fn varied(objects: &[Held], bound: &Bound, key: &mut Vec<u32>) {
    vary(objects, bound, |what, slot, value| key.extend([(what as u32) << 16 | slot, value]));
}
/// What a stage's shader is translated with, for what is bound to it.
pub fn options(objects: &[Held], bound: &Bound) -> Options<'static> {
    let mut options = Options::default();
    vary(objects, bound, |what, slot, value| match what {
        Varies::Multisampled => options.multisampled.push(slot),
        Varies::Depth => options.depth.push(slot),
        Varies::Stencil => options.stencil.push(slot),
        Varies::Bias => options.biases.push((slot, value)),
        Varies::Reach => options.sizes.push((slot, value)),
        Varies::Stored => options.formats.push((slot, Format::NAMES[value as usize])),
    });
    options
}

fn leave(stands: &mut BTreeMap<Number, Stand>, kind: Kind, number: Number, frame: &mut Frame) {
    // One still being made is let go of as it is there.
    match stands.get_mut(&number) {
        Some(Stand::Asked(_, gone)) => *gone = true,
        _ => frame.leave(kind, number),
    }
}

/// The third group of a draw of what a geometry shader made: its vertices.
pub fn made_layout() -> Words {
    Words::layout(&[LayoutEntry { binding: 0, visibility: declare::VERTEX,
        kind: Binding::Buffer(BufferBinding::ReadOnly, 0, false) }])
}

fn strips(topology: Topology) -> bool {
    matches!(topology, Topology::LineStrip | Topology::TriangleStrip)
}

/// A factor by Direct3D's number, which `pipeline.rs` has looked at.
fn factor(number: u32) -> BlendFactor {
    use BlendFactor::*;
    const ALL: [BlendFactor; 19] = [Zero, One, Src, OneMinusSrc, SrcAlpha, OneMinusSrcAlpha,
        DstAlpha, OneMinusDstAlpha, Dst, OneMinusDst, SrcAlphaSaturated, Zero, Zero, Constant,
        OneMinusConstant, Src1, OneMinusSrc1, Src1Alpha, OneMinusSrc1Alpha];
    ALL[(number as usize - 1).min(18)]
}
fn part([operation, from, to]: pipeline::Part) -> Part {
    (BlendOp::at(operation.wrapping_sub(1)).unwrap_or(BlendOp::Add), factor(from), factor(to))
}
fn face(of: &pipeline::Face) -> Face {
    let done = |number: u32| StencilOp::at(number.wrapping_sub(1)).unwrap_or(StencilOp::Keep);
    Face { compare: Compare::at(of.compare).unwrap_or(Compare::Always), fail: done(of.fail),
        depth_fail: done(of.depth_fail), pass: done(of.pass) }
}

impl Pipelines {
    /// The pipeline of a draw, asked for where there is none like it yet; or why there is none.
    pub fn of(&mut self, state: &State, can: &Can, groups: &mut Groups, frame: &mut Frame,
        said: &mut Said) -> Result<&Pipeline, &str>
    {
        let mut key = core::mem::take(&mut self.key);
        state.key(&mut key);
        if !self.made.contains_key(&key) {
            let made = self.make(state, can, groups, frame, said);
            self.made.insert(key.clone(), made);
        }
        self.key = key;
        self.made[&self.key].as_ref().map_err(String::as_str)
    }

    /// A pipeline of a description, asked for. No draw by it reaches the GPU before it is there.
    pub fn ask(&mut self, kind: Kind, words: &Words, frame: &mut Frame) -> Number {
        let number = frame.numbers.take();
        compile_pipeline(kind, number, words);
        self.stands.insert(number, Stand::Asked(kind, false));
        number
    }
    /// Whether one is not there yet.
    pub fn asked(&self, number: Number) -> bool {
        matches!(self.stands.get(&number), Some(Stand::Asked(..)))
    }
    pub fn refused(&self, number: Number) -> bool {
        matches!(self.stands.get(&number), Some(Stand::Refused))
    }
    pub fn compiled(&mut self, number: Number, made: bool, frame: &mut Frame) {
        match self.stands.remove(&number) {
            Some(Stand::Asked(kind, true)) => frame.leave(kind, number),
            _ if !made => {
                self.stands.insert(number, Stand::Refused);
            }
            _ => (),
        }
    }
    /// The pipelines of an object that is gone.
    pub fn forget(&mut self, serial: u32, frame: &mut Frame) {
        let stands = &mut self.stands;
        self.made.retain(|key, made| {
            if !key[1..7].contains(&serial) {
                return true;
            }
            if let Ok(Pipeline { number, .. }) = made {
                leave(stands, Kind::Pipeline, *number, frame);
            }
            false
        });
    }
    /// One nothing is drawn by any more.
    pub fn leave(&mut self, kind: Kind, number: Number, frame: &mut Frame) {
        leave(&mut self.stands, kind, number, frame);
    }

    fn make(&mut self, state: &State, can: &Can, groups: &mut Groups, frame: &mut Frame,
        said: &mut Said) -> Result<Pipeline, String>
    {
        let bytes = |bound: &Bound| state.program(bound.program).map(|program| &program.bytes[..]);
        let first = match state.drawn {
            Some(drawn) => state.program(drawn.program).map(|program| &program.bytes[..]),
            None => bytes(state.vertex),
        };
        let (Some(vertex), pixel) = (first, bytes(state.pixel)) else {
            return Err("it has no vertex shader".into());
        };
        let damaged = || String::from("a shader whose program is damaged");
        let read = |bytes| dxbc::read(bytes).ok_or_else(damaged);
        let vertex = read(vertex)?;
        // What a geometry shader made is drawn by none of its own code.
        let with = if state.drawn.is_some() { Options::default() } else {
            options(state.objects, state.vertex)
        };
        let vs = translated(&vertex, &with).ok_or_else(damaged)?;
        let hull = state.divided.map(|one| bytes_of(state, one.hull)).transpose()?;
        let (vs, load) = match state.drawn {
            _ if hull.is_some() => {
                let (divided, hull) = (state.divided.ok_or_else(damaged)?, hull.ok_or_else(damaged)?);
                let load = stages::domain_load(&vs, &vertex, &read(hull)?, &divided.patch, 2);
                (vs, Some(load))
            }
            Some(drawn) => {
                let (vs, load) = stages::drawn(&vs, drawn.stream, drawn.registers);
                (vs, Some(load))
            }
            None => (vs, None),
        };
        let pixel = pixel.map(read).transpose()?;
        let ps = match &pixel {
            Some(pixel) => translated(pixel, &options(state.objects, state.pixel))
                .ok_or_else(damaged)?,
            // A draw with none writes its depth all the same.
            None => {
                let shader = Shader::empty();
                shader.ir.emit(Statement::Return);
                shader
            }
        };
        if !vs.uavs.is_empty() {
            lacks("a vertex shader that writes through views");
            return Err("its vertex shader writes through views".into());
        }

        let mut asked = ask(state, can);
        let mut departures = Vec::new();
        let made = describe(&vs, &ps, load.as_ref(), &mut asked, &mut departures);
        departures.iter().for_each(|one| said.diverge(one));
        let made = made.map_err(|why| match why {
            Refused::Shaders(why) | Refused::Other(why) => why,
        })?;
        for (entries, stage) in made.linked.groups.iter().zip(["vertex", "pixel"]) {
            let count = entries.iter().filter(|one| matches!(one.kind, Asks::Texture(..))).count();
            if count > can.textures as usize {
                return Err(format!("its {stage} shader reads {count} textures, past the {} this GPU \
                    binds to one stage", can.textures));
            }
        }
        if made.buffers.len() > STREAMS {
            return Err(format!("it reads {} vertex streams, past the {STREAMS} a GPU takes",
                made.buffers.len()));
        }
        let pulls = (made.pulled.len() + made.based as usize).max(1) as u32 * 16;
        let numbers = &mut frame.numbers;
        let bindings = [0, 1].map(|at| {
            Bindings::of(&made.linked.groups[at], pulls, groups, numbers)
        });
        let mut layouts: Vec<Number> = bindings.iter().map(|one| one.layout).collect();
        if state.drawn.is_some() {
            layouts.push(groups.layout(made_layout(), &mut frame.numbers));
        } else if state.divided.is_some() {
            layouts.push(groups.layout(divided_layout(), &mut frame.numbers));
        }
        let number = compile(state, &made, &layouts, self, frame);
        Ok(Pipeline {
            number,
            bindings,
            streams: made.buffers.iter().map(|(slot, of)| Stream { slot: *slot, stride: of.stride,
                instanced: of.instanced }).collect(),
            based: made.based,
            pulled: made.pulled,
            instanced: made.instanced,
        })
    }
}

fn bytes_of<'a>(state: &State<'a>, number: u32) -> Result<&'a [u8], String> {
    match &state.objects[number as usize].object {
        Object::Program(program) => Ok(&program.bytes),
        _ => Err("a shader that is gone".into()),
    }
}
fn one_of(pass: &Pass) -> Pass {
    Pass { index: pass.index, count: pass.count }
}

fn ask<'a>(state: &State<'a>, can: &Can) -> Asked<'a> {
    let objects = state.objects;
    let object = |number: u32| &objects[number as usize].object;
    let blending = match object(state.blending) {
        Object::Blending(blending) => blending,
        _ => &DEFAULT_BLENDING,
    };
    let elements = match object(state.layout) {
        Object::Layout(layout) if state.drawn.is_none() && state.divided.is_none() => layout.named(),
        _ => Vec::new(),
    };
    let named = |format: Format| Format::NAMES[format as usize];
    Asked {
        elements,
        strides: state.streams.iter().map(|one| one.stride).collect(),
        indirect: state.indirect,
        targets: state.colours.iter().map(|one| {
            one.as_ref().map_or((None, 0), |one| (Some(named(one.format)), one.mask))
        }).collect(),
        depth_format: state.over.map(|one| named(one.format)),
        depth_read_only: state.over.map_or(0, |one| one.read_only),
        samples: state.samples,
        layer: state.layer.as_ref().map(one_of),
        viewport: state.viewport.as_ref().map(one_of),
        early: state.early.map(|(compare, samples)| Early { compare, multisampled: samples > 1 }),
        raster: match object(state.raster) {
            Object::Raster(raster, _) => *raster,
            _ => DEFAULT_RASTER,
        },
        depth: match object(state.depth) {
            Object::Depth(depth) => *depth,
            _ => DEFAULT_DEPTH,
        },
        alpha_to_coverage: blending.alpha_to_coverage,
        blends: blending.targets.to_vec(),
        dual_source: can.dual_source,
        clips: can.clips,
        blends_floats: can.blends_floats,
        unclips: can.unclips,
        numbers: can.numbers,
    }
}

/// Has the GPU make it, aside: many at once, and none in the way of a draw.
fn compile(state: &State, made: &Made, layouts: &[Number], pipelines: &mut Pipelines,
    frame: &mut Frame) -> Number
{
    let texts = [&made.linked.vertex, &made.linked.fragment];
    let modules = texts.map(|text| {
        frame.numbers.make(Kind::Shader, &Words::shader(text.as_str()))
    });
    let attributes: Vec<Vec<Attribute>> = made.buffers.iter().map(|(_, of)| {
        of.attributes.iter().filter_map(|&(location, offset, format)| {
            Some(Attribute { location, offset, format: VertexFormat::named(format)? })
        }).collect()
    }).collect();
    let streams: Vec<table::Stream> = made.buffers.iter().zip(&attributes)
        .map(|((_, of), attributes)| {
            table::Stream { stride: of.stride, instanced: of.instanced, attributes }
        }).collect();
    let targets: Vec<Option<table::Target>> = made.targets.iter().zip(state.colours)
        .map(|(one, colour)| {
            let (one, colour) = (one.as_ref()?, colour.as_ref()?);
            Some(table::Target { format: colour.format, mask: one.mask,
                blend: one.blend.map(|(colour, alpha)| (part(colour), part(alpha))) })
        }).collect();
    const UNTESTED: Face = Face { compare: Compare::Always, fail: StencilOp::Keep,
        depth_fail: StencilOp::Keep, pass: StencilOp::Keep };
    let depth = made.depth.as_ref().zip(state.over).map(|(one, over)| {
        let (faces, read_mask, write_mask) = one.stencil.map_or(([UNTESTED; 2], 255, 255),
            |(faces, read, write)| ([face(&faces[0]), face(&faces[1])], read, write));
        DepthState { format: over.format, writes: one.writes,
            compare: Compare::at(one.compare).unwrap_or(Compare::Always), faces, read_mask,
            write_mask, bias: one.bias, slope: f32::from_bits(one.slope),
            clamp: f32::from_bits(one.clamp) }
    });
    let number = pipelines.ask(Kind::Pipeline, &Words::pipeline(&table::Pipeline {
        layouts,
        vertex: modules[0],
        fragment: modules[1],
        streams: &streams,
        targets: &targets,
        topology: state.topology,
        strip: if strips(state.topology) { state.strip } else { IndexFormat::None },
        cull: Cull::at(made.cull.wrapping_sub(1)).unwrap_or(Cull::None),
        counter_clockwise: made.counter_clockwise,
        unclipped: made.unclipped,
        depth,
        samples: state.samples,
        sample_mask: state.sample_mask,
        alpha_to_coverage: made.alpha_to_coverage,
    }), frame);
    // What a pipeline is being made of the GPU holds for itself.
    modules.iter().for_each(|&module| frame.numbers.let_go(Kind::Shader, module));
    number
}
