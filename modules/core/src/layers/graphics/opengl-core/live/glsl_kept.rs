/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What a shader has besides its uniforms and textures, to write or too large to copy: storage
//! blocks and atomic counters in their buffers, and images. They are a pipeline's second group, and a draw with one has a pass of its
//! own, as WebGPU lets nothing else of a pass have what it writes.
use super::*;
use super::compute::{stored, COUNTER_TARGET, STORAGE_TARGET};
use shader_language::types::Dim;
use shader_language::wgsl::StageText;
use shader_language::wgsl_blocks::{COUNTER_BINDING, FAR_BINDING, IMAGE_BINDING, STORAGE_BINDING};

/// How many a pipeline has at the most (`shader.rs` SLOT_WORDS).
pub const MOST: usize = 16;

#[derive(Clone, Copy)]
pub enum Kept {
    /// A storage block by its place in the program, and what the stage does with it.
    Block { index: usize, access: u32 },
    /// A uniform block too large to copy for a draw, by its place, and the stages that read it.
    Far { index: usize, stages: u32 },
    /// The counters at a binding.
    Counters(u32),
    Image(Image),
}

/// An image by its place in the program, and how WebGPU has it.
#[derive(Clone, Copy)]
pub struct Image {
    index: usize,
    /// Its format's name in OpenGL.
    format: u32,
    access: u32,
    view: u32,
}

const READ: u32 = 0;
const WRITTEN: u32 = 1;
const BOTH: u32 = 2;
/// The views of an image, by their places among the page's names.
const FLAT: u32 = 1;
const LAYERS: u32 = 2;
const SOLID: u32 = 5;

/// The formats WebGPU stores into (`texel_format`).
const FORMATS: [(&str, u32); 16] = [
    ("rgba32f", 0x8814), ("rgba16f", 0x881a), ("rg32f", 0x8230), ("r32f", 0x822e),
    ("rgba8", 0x8058), ("rgba8_snorm", 0x8f97),
    ("rgba32i", 0x8d82), ("rgba16i", 0x8d88), ("rgba8i", 0x8d8e), ("rg32i", 0x823b),
    ("r32i", 0x8235),
    ("rgba32ui", 0x8d70), ("rgba16ui", 0x8d76), ("rgba8ui", 0x8d7c), ("rg32ui", 0x823c),
    ("r32ui", 0x8236),
];

/// A format's place among the page's names.
fn named(stored: u32) -> u32 {
    texels::named(stored) & 127
}

impl Kept {
    /// What a stage's text has of them.
    pub fn all(linked: &Program, text: &StageText) -> Result<Vec<Kept>, String> {
        let block = |&index: &usize| Kept::Block {
            index,
            access: if text.written.contains(&index) { WRITTEN } else { READ },
        };
        let mut all: Vec<Kept> = text.storage.iter().map(block)
            .chain(text.counters.iter().map(|&point| Kept::Counters(point))).collect();
        for used in &text.images {
            let image = &linked.images[used.image];
            let Some(&(name, format)) = FORMATS.iter().find(|one| one.0 == &*image.format) else {
                return Err(format!("an image is of format '{}'", image.format));
            };
            let access = match (used.reads, used.writes) {
                (true, true) => BOTH,
                (true, false) => READ,
                _ => WRITTEN,
            };
            if access == BOTH && !name.starts_with("r32") {
                return Err(format!("an image of {name} is both read and written"));
            }
            let view = match image.texture.dim {
                Dim::D3 => SOLID,
                Dim::Cube => LAYERS,
                _ if image.texture.array => LAYERS,
                _ => FLAT,
            };
            all.push(Kept::Image(Image { index: used.image, format, access, view }));
        }
        Ok(all)
    }

    /// The binding in the second group, what an image is from bit 8, and how the stage has it
    /// from 20.
    pub fn word(self) -> u32 {
        match self {
            Kept::Block { index, access } => (STORAGE_BINDING + index) as u32 | access << 20,
            Kept::Far { index, stages } => (FAR_BINDING + index) as u32 | stages << 24,
            Kept::Counters(point) => (COUNTER_BINDING as u32 + point) | WRITTEN << 20,
            Kept::Image(one) => (IMAGE_BINDING + one.index) as u32
                | named(texels::stored(one.format)) << 8 | one.view << 16 | one.access << 20,
        }
    }

    /// As the adapter binds it: the word, then a buffer, from where and how much of it; or an
    /// image, its level, and the first of its layers with their count above. One with nothing
    /// that fits is a thing nothing keeps.
    unsafe fn bound(self, s: &mut State, exe: &Executable) -> [u32; 4] {
        let word = self.word();
        match self {
            Kept::Block { index, .. } => {
                let least = exe.linked.storage_blocks[index].size;
                stored(s, word, STORAGE_TARGET, exe.storage[index], least)
            }
            Kept::Far { index, .. } => {
                let least = exe.linked.blocks[index].size.next_multiple_of(16);
                stored(s, word, 0x8a11, exe.blocks[index], least)
            }
            Kept::Counters(point) => {
                let least = exe.linked.counters.iter().filter(|one| one.binding == point)
                    .map(|one| one.offset + 4 * one.count).max().unwrap_or(0);
                stored(s, word, COUNTER_TARGET, point, least)
            }
            Kept::Image(one) => match one.place(s, exe) {
                Ok(Place { key, level, layer, layers, .. }) => {
                    [word, key, level, layer | layers << 16]
                }
                Err(why) => {
                    lose(&format!("a shader's image: {why}"));
                    [word, 0, 0, 0]
                }
            },
        }
    }
}

struct Place {
    id: usize,
    key: u32,
    level: u32,
    layer: u32,
    layers: u32,
}

impl Image {
    /// What its unit has, as the shader declared it, or why WebGPU cannot show it so.
    unsafe fn place(self, s: &State, exe: &Executable) -> Result<Place, &'static str> {
        let image = &exe.linked.images[self.index];
        let at = exe.linked.uniforms[image.uniform].offset + image.element;
        let Some((id, level, whole, layer, format)) =
            texture::image_unit(s, exe.values[at as usize] as usize)
        else {
            return Err("its unit has no texture");
        };
        let [w, h, depth, _] = texture::extent(s, id, level);
        if w == 0 || h == 0 {
            return Err("the texture lacks that level");
        }
        let (key, level) = texture::level_place(s, id, level);
        if format != self.format
            || named(framebuffer::kept_in(s, key)) != named(texels::stored(format))
        {
            return Err("the texture is kept in another format than it is stored into as");
        }
        let solid = texture::is_solid(s, id);
        if solid != (self.view == SOLID) || (!solid && whole != (self.view == LAYERS)) {
            return Err("one layer is bound where all are declared, or all for one");
        }
        let (layer, layers) = match self.view {
            SOLID => (0, 1),
            LAYERS => (0, depth),
            _ => (layer, 1),
        };
        if layer >= depth {
            return Err("the texture lacks that layer");
        }
        Ok(Place { id, key, level, layer, layers })
    }
}

/// The words of the buffers a pass of ours has in its second group, by the kind of its pipeline; the
/// vertices of a geometry shader's draw are for the vertex stage (bit 24).
pub fn words(kind: u32) -> &'static [u32] {
    const MADE: u32 = WRITTEN << 20;
    const OF_VERTICES: u32 = 1 << 24;
    const SEEN: [u32; 5] = [OF_VERTICES, 1 | OF_VERTICES, 2 | OF_VERTICES, 3 | OF_VERTICES,
        4 | OF_VERTICES];
    match kind & !(raster::COMPUTES | raster::COMPUTES - 1) {
        0 => &[],
        raster::THROUGH => &SEEN[..1],
        raster::THROUGH_TESSELLATED => &SEEN,
        raster::GEOMETRY => &[0, 1 | MADE, 2 | MADE, 3 | MADE],
        raster::GEOMETRY_TESSELLATED => &[0, 1 | MADE, 2 | MADE, 3 | MADE, 5],
        raster::SUMS => &[0, 1 | MADE, 2 | MADE],
        raster::LISTS => &[0, 1, 2, 3 | MADE],
        raster::CONTROL | raster::DIVIDED => &[0, 1 | MADE, 2 | MADE, 3 | MADE],
        raster::LEVELS => &[MADE, 1 | MADE],
        raster::DIVIDE => &[0, 1 | MADE, 2, 3 | MADE, 4 | MADE],
        raster::EVALUATION => &[0, 1, 2, 3, 4, 5 | MADE, 6],
        raster::KEEPS => &[0, 1, 2, 3 | MADE, 4],
        raster::KEEPS_TESSELLATED => &[0, 1, 2, 3 | MADE],
        raster::TOLD => &[0, 1 | MADE, 2 | MADE],
        raster::RECALLS => &[0, 1 | MADE],
        _ => &[MADE],
    }
}

/// What a draw of the program in use has in its second group, nothing for most.
pub fn kept(s: &State) -> &[Kept] {
    active(s).and_then(|exe| exe.layout.as_ref()).map_or(&[], |layout| &layout.kept)
}

/// The program in use, while the state is written: it lies on the heap.
fn held<'a>(s: &State) -> Option<&'a Executable> {
    active(s).map(|exe| unsafe { &*(exe as *const Executable) })
}

/// Before a draw binds its textures: its images are ones a shader may store into.
pub unsafe fn ready_kept(s: &mut State) {
    let Some(exe) = held(s) else { return };
    for one in exe.layout.iter().flat_map(|layout| &layout.kept) {
        let Kept::Image(image) = *one else { continue };
        if let Ok(Place { id, key, level, .. }) = image.place(s, exe) {
            encoder::store_into(s, key, level);
            if image.access != READ { encoder::draw_into(s, id); }
        }
    }
}

fn is_image(word: u32) -> bool {
    word >> 8 & 127 != 0
}

/// Whether a shader writes what a word is of.
pub fn writes(word: u32) -> bool {
    word >> 20 & 3 != READ
}

/// Whether two of a draw's are the same bytes, or texels, and one of them is written.
fn meet(a: &[u32; 4], b: &[u32; 4]) -> bool {
    if a[1] == 0 || a[1] != b[1] || is_image(a[0]) != is_image(b[0])
        || !(writes(a[0]) || writes(b[0]))
    {
        return false;
    }
    if !is_image(a[0]) {
        return a[2] < b[2] + b[3] && b[2] < a[2] + a[3];
    }
    let [from, other] = [a[3], b[3]].map(|one| (one & 0xffff, (one & 0xffff) + (one >> 16)));
    a[2] == b[2] && from.0 < other.1 && other.0 < from.1
}

/// Has the adapter bind them for the one draw that waits, of a pipeline.
pub unsafe fn bind_kept(s: &mut State, pipe: usize) {
    let Some(exe) = held(s) else { return };
    let mut packet: Vec<[u32; 4]> = Vec::new();
    for one in exe.layout.iter().flat_map(|layout| &layout.kept) {
        let mut entry = one.bound(s, exe);
        let [word, key, _, size] = entry;
        // WebGPU refuses the whole frame for any of these.
        let why = if packet.iter().any(|other| meet(other, &entry)) {
            Some("a shader writes the same part of a buffer or an image through two bindings")
        } else if is_image(word) && key != 0
            && ((s[PIPE + 7] & raster::COMPUTES == 0 && framebuffer::drawn_into(s, texture::owner(key)))
                || (writes(word) && s[SAMPLED..SAMPLED + shader::TEXTURES].contains(&key)))
        {
            Some("a shader stores into an image that is drawn into or sampled by the same draw")
        } else {
            None
        };
        if let Some(why) = why {
            lose(why);
            entry = [word, 0, 0, size];
        }
        packet.push(entry);
    }
    if s[PIPE + 7] & raster::THROUGH != 0 {
        packet.extend(words(s[PIPE + 7]).iter().zip(&exe.made)
            .map(|(&word, &[name, at, bytes])| [word, name, at, bytes]));
    }
    emit(97, packet.as_ptr().cast(), packet.len() as u32, pipe as u32);
}
