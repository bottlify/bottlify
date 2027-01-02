/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The objects a program makes, by the numbers it knows them by. A state is Direct3D's own
//! structure, read as the program wrote it.
use crate::pipeline::{Blend, Depth, Element, Face, Raster};
use crate::shader::{ConstantBuffer, Sampler, Shader, Texture};
use crate::table::{Address, Compare, Filter, Format, Number, Sampled, ViewDimension, Words, NONE};
use crate::dxbc::{system, Container, Stage};
use crate::staged::Staged;
use crate::textures::Image;
use crate::stages::{self, Geometry};
use crate::wire::Request;
use crate::writes::{Writes, Written};
use crate::{dxbc, table, translate};
use alloc::boxed::Box;
use alloc::vec::Vec;

/// A program, and what of it a draw looks at. Its text is made where a pipeline is, and is not
/// kept.
pub struct Program {
    pub bytes: Box<[u8]>,
    pub textures: Vec<Texture>,
    pub samplers: Vec<Sampler>,
    pub buffers: Vec<ConstantBuffer>,
    pub writes: Vec<Writes>,
    /// A pixel shader that is to run after the depth test, as it writes through views.
    pub early: bool,
    /// What a stage before the rasterizer writes: a position, a layer, a viewport.
    pub positioned: bool,
    pub layered: bool,
    pub routed: bool,
    /// What it takes and makes as a geometry shader; or, of another stage's made into one to stream
    /// out, the registers each vertex it passes on has.
    pub geometry: Result<Geometry, u32>,
    /// What it streams out, where it does.
    pub out: Option<StreamOut>,
}

/// A slot's part of a vertex: each word of it is a component of a register the shader writes.
pub struct Write {
    pub slot: u32,
    pub stream: u32,
    /// The register, the component, and the word of the element.
    pub words: Vec<[u32; 3]>,
}
/// What a geometry shader streams out, and the stream that is drawn, or none of them.
pub struct StreamOut {
    pub drawn: u32,
    pub writes: Vec<Write>,
    pub strides: [u32; SLOTS_OUT],
}
pub const SLOTS_OUT: usize = 4;
impl StreamOut {
    /// By its declaration: each entry's stream, name, index, first component, components and slot,
    /// one without a name a gap. No stride given is as long as what is written.
    pub fn of(program: &Program, request: &mut Request) -> Option<Self> {
        let outputs = dxbc::read(&program.bytes)?.outputs;
        let drawn = request.word();
        let given: [u32; SLOTS_OUT] = request.some();
        let mut writes: Vec<Write> = Vec::new();
        let mut ends = [0; SLOTS_OUT];
        for _ in 0..request.word() {
            let name = request.bytes();
            let [stream, index, first, count, slot] = request.some();
            let end = ends.get_mut(slot as usize)?;
            let at = writes.iter().position(|one| one.slot == slot).unwrap_or_else(|| {
                writes.push(Write { slot, stream, words: Vec::new() });
                writes.len() - 1
            });
            let element = outputs.iter().find(|one| !name.is_empty() && one.index == index
                && one.stream == stream && one.name.eq_ignore_ascii_case(name));
            if let Some(element) = element {
                let from = element.mask.trailing_zeros().min(3) + first;
                writes[at].words.extend((0..count).map(|at| {
                    [element.register, (from + at).min(3), *end + at]
                }));
            }
            *end += count;
        }
        let strides = core::array::from_fn(|at| {
            if given[at] == 0 { ends[at] * 4 } else { given[at] }
        });
        Some(Self { drawn, writes, strides })
    }
}

pub struct OwnElement {
    pub semantic: Box<[u8]>,
    /// Of an empty name.
    pub element: Element<'static>,
}
pub struct Layout {
    pub elements: Vec<OwnElement>,
    /// The slots they are in, each once.
    pub slots: Vec<u32>,
}
impl Layout {
    pub fn named(&self) -> Vec<Element<'_>> {
        self.elements.iter().map(|one| Element { semantic: &one.semantic, ..one.element }).collect()
    }
}

pub struct Blending {
    pub alpha_to_coverage: bool,
    pub targets: [Blend; 8],
}

pub struct SamplerState {
    pub words: [u32; 13],
    /// Made as first bound: as it says, and at the nearest texel.
    pub made: [Number; 2],
}

impl Buffer {
    /// A command of a frame writes it, and the GPU alone knows what it holds from then on.
    /// Constants whose bytes are the core's own, laid at each draw.
    pub fn is_laid(&self) -> bool {
        self.constant && self.gpu == NONE
    }
    pub fn write_unknown(&mut self, frame: u32) {
        (self.touched, self.written, self.known, self.shaded) = (frame, frame, false, true);
        self.counted.clear();
    }
}

/// Where in the frame's uniforms a constant buffer's bytes were last laid.
#[derive(Clone, Copy, Default)]
pub struct Laid {
    /// None is zero.
    pub frame: u32,
    pub bytes: u32,
    pub page: Number,
    pub offset: u32,
}

pub struct Buffer {
    pub size: u32,
    pub usage: u32,
    /// Where the program has its bytes, if it maps it.
    pub place: u64,
    pub indices: bool,
    /// None of a constant buffer, whose bytes are laid at each draw from `kept`, until the GPU
    /// writes into it.
    pub gpu: Number,
    /// The bytes the GPU's has.
    pub room: u32,
    pub kept: Vec<u8>,
    pub constant: bool,
    /// Whether `kept` has all its bytes: of one that holds counts too, till the GPU writes there.
    pub known: bool,
    /// Whether the GPU may have written any of it, past the words in `counted`.
    pub shaded: bool,
    /// Words that hold how much is in a buffer: where, and the most each may be.
    pub counted: Vec<(u32, u32)>,
    pub laid: Laid,
    /// The last change of its bytes, of all there were of any buffer's.
    pub change: u32,
    /// Where the bytes streamed into it are counted, from one.
    pub counter: u32,
    /// The last frame whose commands read it or wrote into it, and the last whose commands wrote: what
    /// goes ahead of a frame is there before those.
    pub touched: u32,
    pub written: u32,
}

/// Subresources of a texture: the first and how many, of its levels and of its layers.
#[derive(Clone, Copy)]
pub struct Range {
    pub texture: u32,
    /// The same of all that are one memory seen in several formats.
    pub memory: u32,
    /// Its slices are no layers: any of them is all there is of a level.
    pub volume: bool,
    pub levels: (u32, u32),
    pub layers: (u32, u32),
}
impl Range {
    /// One level, of one layer or of a volume.
    pub fn one(level: u32, layer: u32) -> Self {
        Self { texture: 0, memory: 0, volume: false, levels: (level, 1), layers: (layer, 1) }
    }
    pub fn meets(&self, other: &Self) -> bool {
        let meet = |a: (u32, u32), b: (u32, u32)| a.0 < b.0 + b.1 && b.0 < a.0 + a.1;
        self.memory == other.memory && meet(self.levels, other.levels)
            && (self.volume || meet(self.layers, other.layers))
    }
}

#[derive(Clone, Copy)]
pub struct View {
    pub image: Number,
    /// The texture it is of.
    pub from: u32,
    pub sampled: Sampled,
    pub shape: ViewDimension,
    pub multisampled: bool,
    pub stencil: bool,
    pub of: Range,
}

/// A buffer's elements as a shader reads them.
pub struct BufferView {
    pub buffer: u32,
    /// The format, the first element, how many, and the bytes of one: what the shader is told.
    pub elements: [u32; 4],
    /// Them on the GPU, as first bound.
    pub told: Number,
}
impl BufferView {
    /// Whether the shader knows the format. One of words or of structures is read as its program
    /// says, whatever it is.
    pub fn is_read(&self) -> bool {
        matches!(self.elements[0], 0 | 2..=4 | 6..=8 | 10..=14 | 16..=18 | 24..=26 | 28 | 30..=32
            | 34..=39 | 41..=43 | 49..=52 | 54 | 56..=59 | 61..=65 | 67 | 87 | 88)
    }
}

pub const READ_ONLY_DEPTH: u32 = 1;
pub const READ_ONLY_STENCIL: u32 = 2;

#[derive(Clone, Copy)]
pub struct Target {
    pub image: Number,
    pub from: u32,
    pub format: Format,
    pub width: u32,
    pub height: u32,
    pub samples: u32,
    /// Of a volume, the slice drawn into.
    pub slice: Option<u32>,
    /// The channels it has.
    pub mask: u32,
    pub of: Range,
    pub read_only: u32,
}
impl Target {
    /// The subresource drawn into. Two views of one agree by it.
    pub fn key(&self) -> [u32; 3] {
        [self.of.texture, self.of.levels.0, self.of.layers.0]
    }
    pub fn has_stencil(&self) -> bool {
        Format::NAMES[self.format as usize].ends_with("stencil8")
    }
}

#[derive(Default)]
pub enum Object {
    #[default]
    None,
    /// A texture no GPU has room for, and what is seen of it: nothing is drawn into it or read.
    Unmade,
    Program(Program),
    Layout(Layout),
    Blending(Blending),
    Depth(Depth),
    Raster(Raster, bool),
    Sampler(SamplerState),
    Buffer(Buffer),
    View(View),
    BufferView(BufferView),
    /// The first of its layers, and the images of the rest.
    Target(Target, Vec<Number>),
    Image(Image),
    Staged(Staged),
    Written(Written),
}

/// What `make` is asked for, by its place: `OBJECT` of `drawing.mjs`.
const PROGRAM: u32 = 1;
const LAYOUT: u32 = 2;
const BLENDING: u32 = 3;
const DEPTH: u32 = 4;
const RASTER: u32 = 5;
const SAMPLER: u32 = 6;
const BUFFER: u32 = 7;
const BUFFER_VIEW: u32 = 10;
/// These a device reads, as they are of its GPU's making.
pub const TEXTURE: u32 = 11;
pub const TEXTURE_VIEW: u32 = 12;
pub const TEXTURE_TARGET: u32 = 13;
pub const STAGED: u32 = 14;
pub const WRITTEN: u32 = 15;
/// A texture another device made: its number on the GPU, and then as one of its own.
pub const GIVEN: u32 = 16;

/// D3D10_BIND_FLAG.
const BIND_INDEX: u32 = 2;
const BIND_CONSTANT: u32 = 4;
const BIND_STREAMED: u32 = 0x10;
const BIND_WRITTEN: u32 = 0x80;
/// No flag of Direct3D's: the buffer was made to hold counts.
const BIND_COUNTS: u32 = 1 << 31;
/// D3D10_FILTER: linear between two levels, as enlarged and as reduced; anisotropic; a comparison.
const LINEAR_MIP: u32 = 1;
const LINEAR_MAG: u32 = 4;
const LINEAR_MIN: u32 = 0x10;
const ANISOTROPIC: u32 = 0x40;
const COMPARISON: u32 = 0x80;
const TEXT_1BIT: u32 = 0x8000_0000;

fn program(bytes: &[u8]) -> Option<Program> {
    let container = dxbc::read(bytes)?;
    let shader = translated(&container, &crate::shader::Options::default())?;
    let writes = |value| container.outputs.iter().any(|one| one.system == value);
    Some(Program {
        textures: shader.textures.clone(),
        samplers: shader.samplers.clone(),
        buffers: shader.buffers.clone(),
        writes: shader.uavs.iter().map(Writes::of).collect(),
        early: shader.early_depth && !shader.uavs.is_empty(),
        positioned: container.stage == Stage::Pixel || writes(system::POSITION),
        layered: writes(system::TARGET_LAYER),
        routed: writes(system::VIEWPORT),
        geometry: if container.stage == Stage::Geometry {
            Ok(stages::geometry_facts(&container, shader.input_registers, shader.output_registers))
        } else {
            Err(shader.output_registers)
        },
        out: None,
        bytes: bytes.into(),
    })
}
pub fn translated<'a>(container: &Container<'a>, options: &crate::shader::Options<'a>)
    -> Option<Shader<'a>>
{
    translate::translate(container, &container.tokens, options).ok()
}

fn blending(request: &mut Request) -> Blending {
    let alpha_to_coverage = request.flag();
    let independent = request.flag();
    let mut targets = core::array::from_fn(|_| {
        let enabled = request.flag();
        let [from, to, operation] = request.some();
        let [from_alpha, to_alpha, operation_alpha] = request.some();
        Blend { enabled, colour: [operation, from, to],
            alpha: [operation_alpha, from_alpha, to_alpha], mask: request.word() & 15 }
    });
    if !independent {
        targets = [targets[0]; 8];
    }
    Blending { alpha_to_coverage, targets }
}

fn depth(request: &mut Request) -> Depth {
    let [enabled, writes, compare, stencil, masks] = request.some();
    let mut face = || {
        let [fail, depth_fail, pass, compare] = request.some();
        Face { compare, fail, depth_fail, pass }
    };
    Depth { enabled: enabled != 0, writes: writes != 0, compare, stencil: stencil != 0,
        read_mask: masks & 255, write_mask: masks >> 8 & 255, faces: [face(), face()] }
}

fn raster(request: &mut Request) -> Object {
    let [fill, cull, counter_clockwise, bias, clamp, slope, clips, scissors] = request.some();
    Object::Raster(Raster { fill, cull, counter_clockwise: counter_clockwise != 0,
        bias: bias as i32, clamp, slope, clips_depth: clips != 0 }, scissors != 0)
}

fn layout(request: &mut Request) -> Layout {
    let elements = request.list(|request| {
        let semantic = request.bytes().into();
        let [index, format, slot, offset, instanced, rate] = request.some();
        OwnElement { semantic, element: Element { semantic: b"", index, format, slot, offset,
            instanced: instanced != 0, rate } }
    });
    let mut slots: Vec<u32> = elements.iter().map(|one| one.element.slot).collect();
    slots.sort_unstable();
    slots.dedup();
    Layout { elements, slots }
}

/// An object of a description, or none of a program that is damaged or a word no side writes.
pub fn read(kind: u32, request: &mut Request) -> Option<Object> {
    Some(match kind {
        PROGRAM => Object::Program(program(request.bytes())?),
        LAYOUT => Object::Layout(layout(request)),
        BLENDING => Object::Blending(blending(request)),
        DEPTH => Object::Depth(depth(request)),
        RASTER => raster(request),
        SAMPLER => Object::Sampler(SamplerState { words: request.some(), made: [NONE; 2] }),
        BUFFER => {
            let [size, usage, bind] = request.some();
            let place = request.place();
            let constant = bind & BIND_CONSTANT != 0;
            let (counts, known) = (bind & BIND_COUNTS != 0, bind & (BIND_STREAMED | BIND_WRITTEN) == 0);
            let held = constant || counts;
            let room = size.next_multiple_of(4).max(4);
            Object::Buffer(Buffer { size, usage, place, indices: bind & BIND_INDEX != 0, gpu: NONE, room,
                kept: if held { alloc::vec![0; size as usize] } else { Vec::new() }, constant,
                known: constant || (counts && known), shaded: false, counted: Vec::new(),
                laid: Laid::default(), change: 0, counter: 0, touched: 0, written: 0 })
        }
        BUFFER_VIEW => Object::BufferView(BufferView { buffer: request.word(),
            elements: request.some(), told: NONE }),
        _ => return None,
    })
}

impl SamplerState {
    pub fn compares(&self) -> bool {
        self.words[0] & COMPARISON != 0
    }
    /// The level it adds to every one sampled: a float's bits.
    pub fn bias(&self) -> u32 {
        self.words[4]
    }
    /// What it is drawn otherwise than asked as, if anything.
    pub fn departure(&self, nearest: bool) -> Option<&'static str> {
        let filters = self.words[0] & (LINEAR_MIP | LINEAR_MAG | LINEAR_MIN | ANISOTROPIC) != 0;
        if self.words[0] == TEXT_1BIT {
            Some("a text-filtering sampler is used as a point sampler")
        } else if nearest && filters {
            Some("a depth texture read through a filtering sampler is read at its nearest texel: \
                WebGPU filters depth only when it compares it")
        } else {
            None
        }
    }
    pub fn describe(&self, nearest: bool) -> Words {
        let [filter, u, v, w, _, anisotropy, compare, _, _, _, _, least, most] = self.words;
        let anisotropic = filter & ANISOTROPIC != 0;
        let of = |bit| {
            if !nearest && (anisotropic || filter & bit != 0) {
                Filter::Linear
            } else {
                Filter::Nearest
            }
        };
        // Border and mirror-once have no counterpart: the nearest is clamping.
        let address = |mode| match mode {
            1 => Address::Repeat,
            2 => Address::Mirror,
            _ => Address::Clamp,
        };
        let least = f32::from_bits(least).clamp(0.0, 32.0);
        Words::sampler(&table::Sampler {
            address: [address(u), address(v), address(w)],
            magnify: of(LINEAR_MAG),
            minify: of(LINEAR_MIN),
            between: of(LINEAR_MIP),
            least,
            // Direct3D takes a most under the least; WebGPU refuses it.
            most: f32::from_bits(most).min(32.0).max(least),
            compare: if self.compares() {
                Compare::at(compare).unwrap_or(Compare::Never)
            } else {
                Compare::None
            },
            anisotropy: if anisotropic && !nearest { anisotropy.max(1) } else { 1 },
        })
    }
}
