/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The bytes of a depth texture as the program has them, which a GPU copies neither into most of its
//! formats nor out of them. In, a triangle over the level writes each texel's depth out of them, and
//! eight more a bit each of its stencil, cleared to zero first; out, a compute stage writes them.
use crate::bindings::Groups;
use crate::blits::{Blits, Level};
use crate::frame::{Grid, Frame, ALIGNED, CLEAR_STENCIL};
use crate::making::Pipelines;
use crate::objects::{Range, Target};
use crate::said::Said;
use crate::table::{self, *};
use crate::textures::{Image, Part};
use alloc::collections::BTreeMap;
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

const FRAGMENT: u32 = 2;
const COMPUTE: u32 = 4;
/// The words one group writes.
const GROUP: u32 = 64;
/// The depth, before the bits of the stencil.
const DEPTH: u32 = 8;

#[derive(Default)]
pub struct Depths {
    /// By the format, the bytes of the program's texel, and the bit.
    pipelines: BTreeMap<(u32, u32, u32), Number>,
    layout: Number,
    /// What reads one, by the format, the bytes and whether its rows are as far apart as a copy's,
    /// and its layout with a stencil and without.
    readers: BTreeMap<(u32, u32, bool), Number>,
    reads: [Number; 2],
    /// The words of the next: how wide the level is, and its texels.
    words: Vec<u8>,
}

/// The depth, or a bit of the stencil, out of the words of Direct3D's formats: thirty-two bits of a
/// float and a stencil after it, twenty-four and a stencil above, a float, or sixteen bits.
fn text(format: Format, bytes: u32, bit: u32) -> String {
    let stencil = Format::NAMES[format as usize].ends_with("stencil8");
    let (depth, over) = match (bytes, stencil) {
        (8, _) => ("bitcast<f32>(words[1u + 2u * i])", "words[2u + 2u * i] & 0xffu"),
        (4, true) => ("f32(words[1u + i] & 0xffffffu) / 16777215.0", "words[1u + i] >> 24u"),
        (4, false) => ("bitcast<f32>(words[1u + i])", ""),
        // A quotient may be off by more than the format has: its reciprocal in two parts is not.
        _ => ("fma(f32(extractBits(words[1u + i / 2u], (i & 1u) * 16u, 16u)), 0.0000152587890625, \
            f32(extractBits(words[1u + i / 2u], (i & 1u) * 16u, 16u)) * 2.3283419636754843e-10)", ""),
    };
    let head = include_str!("helpers/depthUpload.wgsl");
    if bit == DEPTH {
        format!("{head}@fragment fn depthMain(@builtin(position) position: vec4<f32>) -> \
            @builtin(frag_depth) f32 {{\n    let i = texelOf(position);\n    return {depth};\n}}\n")
    } else {
        format!("{head}@fragment fn stencilMain(@builtin(position) position: vec4<f32>) {{\n    \
            let i = texelOf(position);\n    if ((({over}) & {}u) == 0u) {{ discard; }}\n}}\n",
            1 << bit)
    }
}

/// What writes a level's texels as those words, a row after another or as far `apart` as a copy
/// has them: what is past a row's end is nobody's.
fn reading(bytes: u32, stencil: bool, apart: bool) -> String {
    let (bound, word) = match (bytes, stencil) {
        (8, _) => ("w / 2u", "words[w] = select(bitcast<u32>(depthAt(w / 2u)), stencilAt(w / 2u), \
            (w & 1u) == 1u);"),
        (4, true) => ("w", "words[w] = (u32(round(depthAt(w) * 16777215.0)) & 0xffffffu) | \
            (stencilAt(w) << 24u);"),
        (4, false) => ("w", "words[w] = bitcast<u32>(depthAt(w));"),
        _ => ("2u * w", include_str!("helpers/depthRead16.wgsl").trim_end()),
    };
    let (texture, at) = if stencil {
        ("@group(0) @binding(1) var stencilTexture: texture_2d<u32>;\n",
            include_str!("helpers/depthReadStencil.wgsl"))
    } else {
        ("", "")
    };
    let text = format!("@group(0) @binding(0) var depthTexture: texture_depth_2d;\n{texture}{}{at}{}    \
        let bound = {bound};\n    if (bound >= texels) {{ return; }}\n    {word}\n}}",
        include_str!("helpers/depthRead.wgsl"), include_str!("helpers/depthReadMain.wgsl"));
    if !apart {
        return text;
    }
    let past = ALIGNED as u32 / bytes - 1;
    text.replace("size.x", &format!("((size.x + {past}u) & ~{past}u)"))
}

impl Depths {
    fn pipeline(&mut self, format: Format, bytes: u32, bit: u32, pipelines: &mut Pipelines,
        frame: &mut Frame) -> Number
    {
        let layout = self.layout;
        *self.pipelines.entry((format as u32, bytes, bit)).or_insert_with(|| {
            let text = text(format, bytes, bit);
            let module = frame.numbers.make(Kind::Shader, &Words::shader(&text));
            let stencil = Format::NAMES[format as usize].ends_with("stencil8");
            let face = Face { compare: Compare::Always, fail: StencilOp::Keep,
                depth_fail: StencilOp::Keep,
                pass: if stencil { StencilOp::Replace } else { StencilOp::Keep } };
            let number = pipelines.ask(Kind::Pipeline, &Words::pipeline(&Pipeline {
                layouts: &[layout],
                vertex: module,
                fragment: module,
                streams: &[],
                targets: &[],
                topology: Topology::Triangles,
                strip: IndexFormat::None,
                cull: Cull::None,
                counter_clockwise: false,
                unclipped: false,
                depth: Some(DepthState { format, writes: bit == DEPTH, compare: Compare::Always,
                    faces: [face; 2], read_mask: 255, write_mask: if bit == DEPTH { 0 }
                        else { 1 << bit }, bias: 0, slope: 0.0, clamp: 0.0 }),
                samples: 1,
                sample_mask: u32::MAX,
                alpha_to_coverage: false,
            }), frame);
            frame.numbers.let_go(Kind::Shader, module);
            number
        })
    }

    /// A level of a layer, whole: rows so far apart.
    pub fn draw(&mut self, image: &Image, part: &Part, pitch: u32, texels: &[u8],
        (blits, pipelines, groups, frame): (&mut Blits, &mut Pipelines, &mut Groups, &mut Frame),
        said: &mut Said)
    {
        let bytes = image.kept.bytes;
        let [width, height, _] = part.size;
        if [width, height] != [image.side(part.level, 0), image.side(part.level, 1)] {
            said.lose("a part of a depth texture is not updated: Direct3D takes none of one");
            return;
        }
        let row = (width * bytes) as usize;
        self.words.clear();
        self.words.extend_from_slice(&width.to_le_bytes());
        for line in 0..height {
            let Some(from) = texels.get((line * pitch) as usize..)
                .and_then(|from| from.get(..row)) else
            {
                said.lose("UpdateSubresource of fewer bytes than its rows have");
                return;
            };
            self.words.extend_from_slice(from);
        }
        self.words.resize(self.words.len().next_multiple_of(4), 0);
        let size = self.words.len() as u32;
        let room = size.next_power_of_two();
        let buffer = frame.buffer(room);
        write_buffer(buffer, 0, &self.words);
        self.draw_words(image, part, (buffer, size), (blits, pipelines, groups, &mut *frame), said);
        frame.rest(buffer, room);
    }
    /// A level of a texture of colours, its texels the words of this one's format.
    pub fn copy(&mut self, from: (&Image, &Place), to: (&Image, &Part),
        (blits, pipelines, groups, frame): (&mut Blits, &mut Pipelines, &mut Groups, &mut Frame),
        said: &mut Said)
    {
        let ([width, height, _], bytes) = (to.1.size, to.0.kept.bytes);
        let row = (width * bytes).next_multiple_of(ALIGNED as u32);
        let size = 4 + row * height;
        let room = size.next_power_of_two();
        let buffer = frame.buffer(room);
        frame.settle(from.0.serial, said);
        frame.write_after(buffer, 0, &(row / bytes).to_le_bytes());
        frame.read_image(from.1, buffer, &Rows { offset: 4, bytes: row, rows: height },
            [width, height, 1]);
        self.draw_words(to.0, to.1, (buffer, size), (blits, pipelines, groups, &mut *frame), said);
        frame.rest(buffer, room);
    }
    /// The triangles that write a level out of the words in a buffer, the first of them how many
    /// texels a row has there.
    fn draw_words(&mut self, image: &Image, part: &Part, (buffer, size): (Number, u32),
        (blits, pipelines, groups, frame): (&mut Blits, &mut Pipelines, &mut Groups, &mut Frame),
        said: &mut Said)
    {
        let (format, bytes) = (image.kept.format, image.kept.bytes);
        let [width, height, _] = part.size;
        if self.layout == NONE {
            self.layout = groups.layout(Words::layout(&[LayoutEntry { binding: 0,
                visibility: FRAGMENT, kind: Binding::Buffer(BufferBinding::ReadOnly, 0, false) }]),
                &mut frame.numbers);
        }
        frame.settle(image.serial, said);
        let level = Level { level: part.level, layer: part.corner[2], format,
            aspect: Aspect::All };
        let target = Target { image: blits.level(image, level, frame), from: 0, format, width, height,
            samples: 1, mask: 0, read_only: 0, slice: None, of: Range { texture: image.serial, memory: image.serial,
                volume: false, levels: (part.level, 1), layers: (part.corner[2], 1) } };
        let bits = if target.has_stencil() { 8 } else { 0 };
        if bits > 0 {
            frame.clear_depth(target, CLEAR_STENCIL, 1.0, 0);
        }
        // A pass of its own: one going on has a viewport that is not this one's.
        frame.close();
        frame.pass(&[], Some(&target), NONE, said);
        let group = groups.group(Words::group(self.layout,
            &[(0, table::Bound::Buffer(buffer, 0, size))]), frame);
        for bit in [DEPTH].into_iter().chain(0..bits) {
            let pipeline = self.pipeline(format, bytes, bit, pipelines, frame);
            frame.pipeline(pipeline);
            frame.group(0, group, &[]);
            if bit == 0 {
                frame.stencil(255);
            }
            frame.draw(pipeline, |commands| commands.draw(3, 1, 0, 0));
        }
        frame.close();
    }
    /// A level of a layer as the program's words, one row after another or as far `apart` as a
    /// copy's: the buffer they are in, its room, and the bytes from a row to the next.
    pub fn read(&mut self, image: &Image, part: &Part, apart: bool,
        (blits, pipelines, groups, frame): (&mut Blits, &mut Pipelines, &mut Groups, &mut Frame),
        said: &mut Said) -> (Number, u32, u32)
    {
        let (format, bytes) = (image.kept.format, image.kept.bytes);
        let stencil = Format::NAMES[format as usize].ends_with("stencil8");
        let row = part.size[0] * bytes;
        let row = if apart { row.next_multiple_of(ALIGNED as u32) } else { row };
        let size = (row * part.size[1]).next_multiple_of(4);
        let room = size.max(16).next_power_of_two();
        frame.settle(image.serial, said);
        let buffer = frame.buffer(room);
        if self.reads[stencil as usize] == NONE {
            let texture = |binding, of| LayoutEntry { binding, visibility: COMPUTE,
                kind: Binding::Texture(of, ViewDimension::Two, false) };
            let words = LayoutEntry { binding: 2, visibility: COMPUTE,
                kind: Binding::Buffer(BufferBinding::Storage, 0, false) };
            let words = if stencil {
                Words::layout(&[texture(0, Sampled::Depth), texture(1, Sampled::Uint), words])
            } else {
                Words::layout(&[texture(0, Sampled::Depth), words])
            };
            self.reads[stencil as usize] = groups.layout(words, &mut frame.numbers);
        }
        let layout = self.reads[stencil as usize];
        let pipeline = *self.readers.entry((format as u32, bytes, apart)).or_insert_with(|| {
            let text = reading(bytes, stencil, apart);
            let module = frame.numbers.make(Kind::Shader, &Words::shader(&text));
            let number = pipelines.ask(Kind::Compute, &Words::compute(&[layout], module), frame);
            frame.numbers.let_go(Kind::Shader, module);
            number
        });
        let mut seen = |aspect| table::Bound::Object(blits.level(image, Level { level: part.level,
            layer: part.corner[2], format: Format::None, aspect }, frame));
        let depth = (0, seen(Aspect::Depth));
        let words = (2, table::Bound::Buffer(buffer, 0, size.max(16)));
        let words = if stencil {
            Words::group(layout, &[depth, (1, seen(Aspect::Stencil)), words])
        } else {
            Words::group(layout, &[depth, words])
        };
        let group = groups.group(words, frame);
        frame.compute(pipeline, &[(group, &[])], 
            Grid::Of([(size / 4).div_ceil(GROUP), 1, 1]));
        (buffer, room, row)
    }
}
