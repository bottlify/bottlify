/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The pipeline a draw's state asks for: which streams the vertex stage reads itself, how the two
//! stages are linked, and every field of the pipeline by Direct3D's own numbers. What a GPU's API
//! calls them is for who makes it.
use crate::dxbc::system;
use crate::fetch::Fetch;
use crate::link::{Attribute, Bias, Early, Linked, Linking, Load, Pass, Pull, Pulled, Stream, program};
use crate::shader::{storage_base, Shader};
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

/// An offset that is the end of the element before it.
const APPEND: u32 = u32::MAX;
const WIREFRAME: u32 = 2;
const BLEND_ONE: u32 = 2;
const COMPARE_ALWAYS: u32 = 8;
const READ_ONLY_DEPTH: u32 = 1;
const READ_ONLY_STENCIL: u32 = 2;

#[derive(Clone, Copy)]
pub struct Element<'a> {
    pub semantic: &'a [u8],
    pub index: u32,
    pub format: u32,
    pub slot: u32,
    pub offset: u32,
    pub instanced: bool,
    /// The instances an element serves.
    pub rate: u32,
}

#[derive(Clone, Copy)]
pub struct Raster {
    pub fill: u32,
    pub cull: u32,
    pub counter_clockwise: bool,
    pub bias: i32,
    /// Floats, by their bits.
    pub clamp: u32,
    pub slope: u32,
    pub clips_depth: bool,
}

/// A face's test, and what is done as it fails, as the depth's does and as both pass.
#[derive(Clone, Copy)]
pub struct Face {
    pub compare: u32,
    pub fail: u32,
    pub depth_fail: u32,
    pub pass: u32,
}

#[derive(Clone, Copy)]
pub struct Depth {
    pub enabled: bool,
    pub writes: bool,
    pub compare: u32,
    pub stencil: bool,
    pub read_mask: u32,
    pub write_mask: u32,
    pub faces: [Face; 2],
}

/// The operation, and the factors of what is drawn and of what is there.
pub type Part = [u32; 3];

#[derive(Clone, Copy)]
pub struct Blend {
    pub enabled: bool,
    pub colour: Part,
    pub alpha: Part,
    pub mask: u32,
}

pub struct Asked<'a> {
    pub elements: Vec<Element<'a>>,
    pub strides: Vec<u32>,
    pub indirect: bool,
    /// Each target's format, and the channels it has.
    pub targets: Vec<(Option<&'a str>, u32)>,
    pub depth_format: Option<&'a str>,
    pub depth_read_only: u32,
    pub samples: u32,
    pub layer: Option<Pass>,
    pub viewport: Option<Pass>,
    pub early: Option<Early<'a>>,
    pub raster: Raster,
    pub depth: Depth,
    pub alpha_to_coverage: bool,
    pub blends: Vec<Blend>,
    // What the GPU can do.
    pub dual_source: bool,
    pub clips: bool,
    pub blends_floats: bool,
    pub unclips: bool,
    pub numbers: bool,
}

pub struct Stepped {
    pub stride: u32,
    pub instanced: bool,
    /// The instances each step is for.
    pub rate: u32,
    /// Each element's location, offset and format.
    pub attributes: Vec<(u32, u32, &'static str)>,
}

pub struct Target {
    pub mask: u32,
    pub blend: Option<(Part, Part)>,
}

pub struct DepthState {
    pub writes: bool,
    pub compare: u32,
    pub stencil: Option<([Face; 2], u32, u32)>,
    pub bias: i32,
    pub slope: u32,
    pub clamp: u32,
}

pub struct Made<'a> {
    pub linked: Linked<'a>,
    /// The slots the vertex stage reads itself, and whether it is told the draw's first vertex.
    pub pulled: Vec<u32>,
    /// Which of those step by instance.
    pub instanced: Vec<bool>,
    pub based: bool,
    /// By slot, from the lowest.
    pub buffers: Vec<(u32, Stepped)>,
    pub targets: Vec<Option<Target>>,
    pub cull: u32,
    pub counter_clockwise: bool,
    pub unclipped: bool,
    pub depth: Option<DepthState>,
    pub alpha_to_coverage: bool,
}

/// Why there is no pipeline: the shaders' fault, or another's.
pub enum Refused {
    Shaders(String),
    Other(String),
}

/// A vertex format by its DXGI number. The last is one no vertex buffer is fetched by.
fn vertex_format(format: u32) -> Option<&'static str> {
    Some(match format {
        2 => "float32x4",
        3 => "uint32x4",
        4 => "sint32x4",
        6 => "float32x3",
        7 => "uint32x3",
        8 => "sint32x3",
        10 => "float16x4",
        11 => "unorm16x4",
        12 => "uint16x4",
        13 => "snorm16x4",
        14 => "sint16x4",
        16 => "float32x2",
        17 => "uint32x2",
        18 => "sint32x2",
        24 => "unorm10-10-10-2",
        26 => "rg11b10ufloat",
        28 => "unorm8x4",
        30 => "uint8x4",
        31 => "snorm8x4",
        32 => "sint8x4",
        34 => "float16x2",
        35 => "unorm16x2",
        36 => "uint16x2",
        37 => "snorm16x2",
        38 => "sint16x2",
        41 => "float32",
        42 => "uint32",
        43 => "sint32",
        49 => "unorm8x2",
        50 => "uint8x2",
        51 => "snorm8x2",
        52 => "sint8x2",
        54 => "float16",
        56 => "unorm16",
        57 => "uint16",
        58 => "snorm16",
        59 => "sint16",
        61 => "unorm8",
        62 => "uint8",
        63 => "snorm8",
        64 => "sint8",
        87 => "unorm8x4-bgra",
        _ => return None,
    })
}
/// R11G11B10_FLOAT, which the vertex stage reads itself.
const PULLED_FORMAT: u32 = 26;

struct Placed<'a> {
    element: Element<'a>,
    format: Option<&'static str>,
    bytes: u32,
    offset: u32,
    rate: u32,
}

/// Each element at its offset.
fn place<'a>(elements: &[Element<'a>]) -> Vec<Placed<'a>> {
    let mut ends: Vec<(u32, u32)> = Vec::new();
    elements.iter().map(|&element| {
        let format = vertex_format(element.format);
        let bytes = format.and_then(Fetch::of).map_or(0, |fetch| fetch.bytes());
        let end = ends.iter().position(|one| one.0 == element.slot).unwrap_or_else(|| {
            ends.push((element.slot, 0));
            ends.len() - 1
        });
        let offset = if element.offset == APPEND {
            ends[end].1.next_multiple_of(4)
        } else {
            element.offset
        };
        ends[end].1 = offset.wrapping_add(bytes);
        let rate = if element.instanced { element.rate } else { 1 };
        Placed { element, format, bytes, offset, rate }
    }).collect()
}

/// The streams the vertex stage reads from storage itself, by slot, and how: those a vertex buffer
/// cannot be - a stride or an offset not aligned (Direct3D steps a stream byte by byte), a step
/// once every several instances, or any by instance of an indirect draw, whose first instance only
/// the GPU knows. A shader that reads its vertex ID has the draw's first vertex beside them.
fn pulled<'a>(placed: &[Placed<'a>], asked: &Asked, vs: &Shader) -> Option<(Pull<'a>, Vec<u32>)> {
    let based = vs.inputs.iter().any(|one| one.system == system::VERTEX_ID);
    let mut slots: Vec<u32> = Vec::new();
    let known = placed.iter().filter(|one| one.format.is_some());
    for Placed { element, bytes, offset, rate, .. } in known {
        let stride = asked.strides.get(element.slot as usize).copied().unwrap_or(0);
        let apart = stride % 4 != 0 || offset % (*bytes).clamp(1, 4) != 0 || *rate > 1
            || (asked.indirect && element.instanced) || element.format == PULLED_FORMAT;
        if apart && !slots.contains(&element.slot) {
            slots.push(element.slot);
        }
    }
    if slots.is_empty() && !based {
        return None;
    }
    slots.sort_unstable();
    // A stream steps as its first element does.
    let streams = slots.iter().filter_map(|&slot| {
        placed.iter().find(|one| one.element.slot == slot)
            .map(|one| Stream { instanced: one.element.instanced, rate: one.rate })
    }).collect();
    let attributes = placed.iter().filter_map(|one| {
        let stream = slots.iter().position(|&slot| slot == one.element.slot)? as u32;
        Some(Pulled { semantic: one.element.semantic, index: one.element.index, stream,
            offset: one.offset, format: one.format.unwrap_or("undefined") })
    }).collect();
    Some((Pull { streams, attributes, based }, slots))
}

/// The vertex buffers of the rest, each element where the shader's attribute of its name is.
fn fetched(placed: &[Placed], strides: &[u32], attributes: &[Attribute], pulled: &[u32])
    -> Result<Vec<(u32, Stepped)>, String>
{
    let mut buffers: Vec<(u32, Stepped)> = Vec::new();
    for Placed { element, format, offset, rate, .. } in placed {
        let Some(format) = *format else {
            return Err(format!("input element format {} has no vertex spelling", element.format));
        };
        let slot = element.slot;
        let attribute = attributes.iter().find(|one| {
            one.index == element.index && one.semantic.eq_ignore_ascii_case(element.semantic)
        });
        // One the shader never reads still takes its place in the stream.
        let Some(attribute) = attribute.filter(|_| !pulled.contains(&slot)) else { continue };
        let at = buffers.iter().position(|one| one.0 == slot).unwrap_or_else(|| {
            // A rate of zero feeds every instance the same element, which a stride of zero does.
            // One of several instances is never here: its stream is read by the stage.
            let stride = strides.get(slot as usize).copied().filter(|_| *rate != 0).unwrap_or(0);
            buffers.push((slot, Stepped { stride, instanced: element.instanced, rate: *rate,
                attributes: Vec::new() }));
            buffers.len() - 1
        });
        buffers[at].1.attributes.push((attribute.location, *offset, format));
    }
    let bound = |location| buffers.iter()
        .any(|one| one.1.attributes.iter().any(|attribute| attribute.0 == location));
    if let Some(missing) = attributes.iter().find(|one| !bound(one.location)) {
        let name: String = missing.semantic.iter().map(|&byte| byte as char).collect();
        return Err(format!("the input layout has no element for {name}{}", missing.index));
    }
    buffers.sort_unstable_by_key(|one| one.0);
    Ok(buffers)
}

/// The streams a vertex shader run as a compute stage reads, by slot, each element where the
/// shader's attribute of its name is.
pub fn streams(elements: &[Element], strides: &[u32], attributes: &[Attribute])
    -> Result<Vec<(u32, Stepped)>, String>
{
    fetched(&place(elements), strides, attributes, &[])
}

/// Whether a factor is of the pixel shader's second output.
fn second(factor: u32) -> bool {
    (16..=19).contains(&factor)
}

/// A half of a blend. Direct3D's minimum and maximum take the two as they are; a GPU may refuse
/// one whose factors say otherwise.
fn part([operation, from, to]: Part, dual_source: bool) -> Result<Part, String> {
    if matches!(operation, 4 | 5) {
        return Ok([operation, BLEND_ONE, BLEND_ONE]);
    }
    for factor in [from, to] {
        if !matches!(factor, 1..=11 | 14..=19) || (second(factor) && !dual_source) {
            let without = if second(factor) { " without dual-source-blending" } else { "" };
            return Err(format!("blend factor {factor} has no counterpart{without}"));
        }
    }
    Ok([operation, from, to])
}

fn target(asked: &Asked, index: usize, written: bool, dual_source: bool, said: &mut Vec<String>)
    -> Result<Option<Target>, String>
{
    let (Some(format), channels) = asked.targets[index] else { return Ok(None) };
    let Some(blend) = asked.blends.get(index) else { return Ok(None) };
    let parts = if blend.enabled {
        Some((part(blend.colour, dual_source)?, part(blend.alpha, dual_source)?))
    } else {
        None
    };
    // Direct3D skips the blending of an integer target too.
    let whole = format.ends_with("int");
    let blends = !whole && (asked.blends_floats || !format.ends_with("32float"));
    if parts.is_some() && !blends && !whole {
        said.push(format!("a {format} target is drawn unblended: WebGPU blends one only with a \
            device feature"));
    }
    // One the shader does not write keeps what it holds.
    Ok(Some(Target { mask: if written { blend.mask & channels } else { 0 },
        blend: parts.filter(|_| blends) }))
}

/// A constant bias on a normalised depth is steps of 2^-bits in Direct3D and the implementation's
/// own elsewhere: the fragment stage adds the whole bias itself.
fn own_bias(asked: &Asked) -> Option<Bias> {
    let step = match asked.depth_format? {
        "depth16unorm" => 1.0 / 65536.0,
        "depth24plus" | "depth24plus-stencil8" => 1.0 / 16777216.0,
        _ => return None,
    };
    let Raster { bias, slope, clamp, .. } = asked.raster;
    (bias != 0).then(|| Bias { units: ((bias as f64 * step) as f32).to_bits(), slope, clamp })
}

fn depth_state(asked: &Asked, own_bias: bool) -> Option<DepthState> {
    let format = asked.depth_format?;
    let (depth, raster) = (&asked.depth, &asked.raster);
    let read_only = |aspect| asked.depth_read_only & aspect != 0;
    Some(DepthState {
        writes: depth.enabled && depth.writes && !read_only(READ_ONLY_DEPTH),
        compare: if depth.enabled { depth.compare } else { COMPARE_ALWAYS },
        // The test of a format with no stencil is none.
        stencil: (depth.stencil && format.contains("stencil")).then(|| {
            let write = if read_only(READ_ONLY_STENCIL) { 0 } else { depth.write_mask };
            (depth.faces, depth.read_mask, write)
        }),
        bias: if own_bias { 0 } else { raster.bias },
        slope: if own_bias { 0 } else { raster.slope },
        clamp: if own_bias { 0 } else { raster.clamp },
    })
}

/// The pipeline of a draw, whose vertices come from buffers or by a `load`. `said`: what is drawn
/// otherwise than asked, of one refused too.
pub fn describe<'a>(vs: &Shader<'a>, ps: &Shader<'a>, load: Option<&Load>, asked: &mut Asked<'a>,
    said: &mut Vec<String>) -> Result<Made<'a>, Refused>
{
    let (layer, viewport) = (asked.layer.take(), asked.viewport.take());
    let early = asked.early.take();
    let asked = &*asked;
    let placed = place(&asked.elements);
    let based = vs.inputs.iter().any(|one| one.system == system::VERTEX_ID);
    let (pull, slots) = pulled(&placed, asked, vs).map_or((None, Vec::new()),
        |(pull, slots)| (Some(pull), slots));
    let instanced = pull.as_ref().map_or(Vec::new(), |pull| {
        pull.streams.iter().map(|one| one.instanced).collect()
    });
    let dual_source = asked.dual_source && asked.blends.first().is_some_and(|one| {
        one.enabled && [one.colour, one.alpha].iter().any(|part| second(part[1]) || second(part[2]))
    });
    let bound = || asked.targets.iter().enumerate()
        .filter_map(|(at, one)| one.0.map(|format| (at as u32, format)));
    let bias = own_bias(asked);
    let biased = bias.is_some();
    let linked = program(vs, ps, &Linking {
        targets: Some(bound().map(|one| one.0).collect()),
        scalars: bound().map(|(at, format)| (at, storage_base(format))).collect(),
        bias,
        pull,
        layer,
        viewport,
        alpha_coverage: asked.alpha_to_coverage && asked.samples == 1,
        samples: asked.samples,
        early,
        dual_source,
        clips: asked.clips,
        numbers: asked.numbers,
    }, load);
    if !linked.unsupported.is_empty() {
        return Err(Refused::Shaders(format!("the shaders cannot be translated: {}",
            linked.unsupported.join("; "))));
    }
    for one in &linked.unwritten {
        said.push(format!("the pixel shader reads {one}, which no stage before it writes: it is \
            zero"));
    }
    let buffers = fetched(&placed, &asked.strides, &linked.attributes, &slots)
        .map_err(Refused::Other)?;
    if asked.raster.fill == WIREFRAME {
        said.push("wireframe fill is drawn solid: the backend has no line rasterisation of a \
            triangle".into());
    }
    // With clipping off Direct3D clamps depth to the viewport's range, as is done either way.
    let unclipped = !asked.raster.clips_depth && asked.unclips;
    if !asked.raster.clips_depth && !unclipped {
        said.push("depth clipping stays on: turning it off needs a GPU device made with \
            depth-clip-control, which this one was not".into());
    }
    let mut targets = Vec::new();
    for index in 0..asked.targets.len() {
        let written = linked.targets.contains(&(index as u32));
        targets.push(target(asked, index, written, dual_source, said).map_err(Refused::Other)?);
    }
    Ok(Made {
        linked,
        pulled: slots,
        instanced,
        based,
        buffers,
        targets,
        cull: asked.raster.cull,
        counter_clockwise: asked.raster.counter_clockwise,
        unclipped,
        depth: depth_state(asked, biased),
        alpha_to_coverage: asked.alpha_to_coverage && asked.samples > 1,
    })
}
