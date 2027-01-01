/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A device: the objects of a program, what it has bound, and its draws made into a frame's
//! commands. This is the one owner of that state; nobody outside keeps a second.
use crate::bindings::{Bound, Groups, Pulls};
use crate::blits::{Blits, Level, Way};
use crate::counts::Counts;
use crate::frame::{any_usage, Frame};
use crate::link::Pass;
use crate::making::{Can, Pipelines, State, DEFAULT_DEPTH};
use crate::objects::{self, Object, Program, Range, Target, READ_ONLY_DEPTH, READ_ONLY_STENCIL};
use crate::said::{cannot, Said};
use crate::standins::StandIns;
use crate::table::*;
use crate::textures;
use crate::wire::Request;
use alloc::format;
use alloc::vec::Vec;

/// An object, and a number no other object had: two that were one number in turn are not one.
pub struct Held {
    pub serial: u32,
    pub object: Object,
}

#[derive(Clone, Copy, Default)]
pub struct Stream {
    pub buffer: u32,
    pub stride: u32,
    pub offset: u32,
}

#[derive(Clone, Copy)]
pub struct Draw {
    pub indexed: bool,
    /// Vertices or indices, and the first.
    pub count: u32,
    pub first: u32,
    pub base: i32,
    pub instances: u32,
    pub first_instance: u32,
}

/// DXGI_FORMAT_R32_UINT and DXGI_FORMAT_R16_UINT.
const WIDE_INDICES: u32 = 42;
const SHORT_INDICES: u32 = 57;
/// The bytes past its elements an unbound stream is read as zeros through: a stride, and an element.
const PAST: u32 = 2048 + 16;
/// The streams a GPU takes, and the rectangles Direct3D does.
pub const STREAMS: usize = 8;
const RECTANGLES: usize = 16;
const SLOTS: usize = 32;
const TARGETS: usize = 8;
const FIRST_PATCH_LIST: u32 = 33;
/// D3D10_MAP_WRITE_NO_OVERWRITE.
const WRITE_NO_OVERWRITE: u32 = 5;
/// The most spans of a buffer's writes told apart: more are told as fewer.
const SPANS: usize = 16;

#[link(wasm_import_module = "host")]
extern "C" {
    /// The program's writes at `place` since the last look, each byte where it lies in the buffer:
    /// how many spans, whole words, from and to. The first look is of all of it.
    fn guest_writes(place: u32, bytes: u32, into: *mut u8, spans: *mut u32, most: u32) -> u32;
}

#[derive(Clone, Copy)]
struct Viewport {
    corner: [f32; 2],
    size: [f32; 2],
    depths: [f32; 2],
}

pub struct Device {
    objects: Vec<Held>,
    serials: u32,
    vertex: Bound,
    pixel: Bound,
    geometry: u32,
    layout: u32,
    blending: u32,
    depth: u32,
    raster: u32,
    topology: u32,
    streams: [Stream; SLOTS],
    indices: u32,
    index_format: u32,
    index_offset: u32,
    targets: [u32; TARGETS],
    target_count: usize,
    depth_target: u32,
    factor: [f32; 4],
    sample_mask: u32,
    stencil: u32,
    viewports: Vec<Viewport>,
    scissors: Vec<[i32; 4]>,
    can: Can,
    pipelines: Pipelines,
    groups: Groups,
    frame: Frame,
    blits: Blits,
    pub counts: Counts,
    stand_ins: StandIns,
    said: Said,
    /// What was last read of the program's memory.
    taken: Vec<u8>,
    /// What a frame that waits for its pipelines is to show.
    ending: Option<Number>,
    /// Whether that frame has counts to be read.
    asks: bool,
}

impl Device {
    pub fn new(can: Can) -> Self {
        Self {
            objects: [Held { serial: 0, object: Object::None }].into(),
            serials: 0,
            vertex: Bound::default(),
            pixel: Bound::default(),
            geometry: 0,
            layout: 0,
            blending: 0,
            depth: 0,
            raster: 0,
            topology: 0,
            streams: [Stream::default(); SLOTS],
            indices: 0,
            index_format: 0,
            index_offset: 0,
            targets: [0; TARGETS],
            target_count: 0,
            depth_target: 0,
            factor: [1.0; 4],
            sample_mask: u32::MAX,
            stencil: 0,
            viewports: Vec::new(),
            scissors: Vec::new(),
            can,
            pipelines: Pipelines::default(),
            groups: Groups::default(),
            frame: Frame::new(),
            blits: Blits::default(),
            counts: Counts::default(),
            stand_ins: StandIns::default(),
            said: Said::default(),
            taken: Vec::new(),
            ending: None,
            asks: false,
        }
    }

    // Its objects.

    /// Whether the description was one.
    pub fn make(&mut self, kind: u32, number: u32, request: &mut Request) -> bool {
        let object = match kind {
            objects::TEXTURE | objects::TEXTURE_VIEW | objects::TEXTURE_TARGET => {
                self.read_texture(kind, request)
            }
            _ => objects::read(kind, request),
        };
        let Some(mut object) = object else { return false };
        if let Object::Buffer(buffer) = &mut object {
            if !buffer.constant {
                buffer.gpu = self.frame.numbers.make(Kind::Buffer,
                    &Words::buffer(buffer.room, any_usage()));
            }
        }
        let at = number as usize;
        while self.objects.len() <= at {
            self.objects.push(Held { serial: 0, object: Object::None });
        }
        self.let_go(number);
        self.serials += 1;
        self.objects[at] = Held { serial: self.serials, object };
        true
    }

    /// A texture, or what is seen of one.
    fn read_texture(&mut self, kind: u32, request: &mut Request) -> Option<Object> {
        let numbers = &mut self.frame.numbers;
        if kind == objects::TEXTURE {
            // Apart from the numbers a texture made outside has.
            let serial = (self.serials + 1) | 1 << 31;
            return Some(Object::Image(textures::image(request, serial, &self.can, numbers)));
        }
        let number = request.word();
        let Object::Image(image) = &self.objects.get(number as usize)?.object else {
            return None;
        };
        if kind == objects::TEXTURE_VIEW {
            return Some(Object::View(textures::view(number, image, request, &self.can, numbers)));
        }
        Some(match textures::target(number, image, request, &self.can, numbers) {
            Ok((target, rest)) => Object::Target(target, rest),
            Err(format) => {
                self.said.lose(&format!("a draw into a {format} target: this GPU draws into none \
                    (texture-formats-tier1 or rg11b10ufloat-renderable missing)"));
                Object::None
            }
        })
    }

    /// An object nothing is bound to any more. What the GPU has of it goes with the frame.
    pub fn let_go(&mut self, number: u32) {
        let held = core::mem::replace(&mut self.objects[number as usize].object, Object::None);
        let serial = self.objects[number as usize].serial;
        match held {
            Object::Buffer(buffer) if buffer.gpu != NONE => {
                self.frame.leave(Kind::Buffer, buffer.gpu);
            }
            Object::Sampler(state) => {
                for made in state.made.into_iter().filter(|&made| made != NONE) {
                    self.frame.leave(Kind::Sampler, made);
                }
            }
            Object::View(view) if view.own => self.frame.leave(Kind::View, view.image),
            Object::View(view) => self.groups.leave(view.image),
            Object::Target(target, rest) if target.own => {
                for image in rest.into_iter().chain([target.image]) {
                    self.frame.leave(Kind::View, image);
                }
            }
            Object::Image(image) => {
                self.blits.forget(image.serial, &mut self.frame);
                self.frame.leave(Kind::Texture, image.gpu);
                self.stand_ins.forget(image.serial, &mut self.frame);
            }
            Object::BufferView(view) if view.told != NONE => {
                self.frame.leave(Kind::Buffer, view.told);
            }
            Object::Program(_) | Object::Layout(_) | Object::Blending(_) | Object::Depth(_)
                | Object::Raster(..) => self.pipelines.forget(serial, &mut self.frame),
            _ => (),
        }
    }

    /// A buffer the program wrote into in its own memory, at `place`: what it wrote there since it
    /// was last asked.
    fn unmap(&mut self, number: u32, place: u32, how: u32) {
        let Some(Held { object: Object::Buffer(buffer), .. }) =
            self.objects.get(number as usize) else { return };
        // One that overwrites nothing in use needs no turn among the draws. A DISCARD of a part keeps
        // the rest, as one of the whole has none (decision A52).
        let ahead = how == WRITE_NO_OVERWRITE;
        let size = buffer.size as usize;
        let mut taken = core::mem::take(&mut self.taken);
        taken.resize(taken.len().max(size.next_multiple_of(4)), 0);
        let mut spans = [[0; 2]; SPANS];
        let count = unsafe { guest_writes(place, buffer.size, taken.as_mut_ptr(),
            spans.as_mut_ptr().cast(), SPANS as u32) };
        for &[from, to] in spans.iter().take(count as usize) {
            self.put(number, from, &taken[from as usize..to as usize], ahead);
        }
        self.taken = taken;
    }

    /// A program's bytes into a buffer, in their turn among its draws.
    pub fn update(&mut self, number: u32, offset: u32, bytes: &[u8]) {
        self.put(number, offset, bytes, false);
    }
    fn put(&mut self, number: u32, offset: u32, bytes: &[u8], ahead: bool) {
        let Object::Buffer(buffer) = &mut self.objects[number as usize].object else { return };
        let bytes = &bytes[..bytes.len().min(buffer.size.saturating_sub(offset) as usize)];
        if bytes.is_empty() {
            return;
        }
        if buffer.constant {
            buffer.kept[offset as usize..][..bytes.len()].copy_from_slice(bytes);
            buffer.laid.frame = 0;
            return;
        }
        // A queue takes whole words. Past a buffer's end there is nobody's byte.
        let ends = offset + bytes.len() as u32 == buffer.size;
        let mut padded = Vec::new();
        let whole = if bytes.len() % 4 == 0 {
            bytes
        } else if ends {
            padded.extend_from_slice(bytes);
            padded.resize(bytes.len().next_multiple_of(4), 0);
            &padded
        } else {
            cannot("a write into a buffer that ends inside a word");
        };
        if offset % 4 != 0 {
            cannot("a write into a buffer that begins inside a word");
        }
        let frame = &mut self.frame;
        if ahead || buffer.touched != frame.number {
            write_buffer(buffer.gpu, offset, whole);
            return;
        }
        // A draw of the frame reads it as it was.
        if offset == 0 && ends {
            frame.rest(buffer.gpu, buffer.room);
            buffer.gpu = frame.buffer(buffer.room);
            buffer.touched = 0;
            write_buffer(buffer.gpu, 0, whole);
            return;
        }
        self.rename_indices(number);
        if let Object::Buffer(buffer) = &self.objects[number as usize].object {
            self.frame.write_after(buffer.gpu, offset, whole);
        }
    }

    /// A program's texels into a subresource of a texture, or a box of it, in their turn among its
    /// draws. `pitches`: the bytes from a row to the next, and from a slice.
    pub fn update_texture(&mut self, number: u32, subresource: u32, area: Option<[u32; 6]>,
        [pitch, slice]: [u32; 2], bytes: &[u8])
    {
        let Object::Image(image) = &mut self.objects[number as usize].object else { return };
        let Some(part) = textures::part(image, subresource, area) else { return };
        if image.kept.depth() {
            cannot("bytes written into a depth texture");
        }
        let (block, edge) = (image.kept.bytes, image.kept.edge);
        let row = part.size[0] / edge * block;
        let lines = part.size[1] / edge;
        let frame = &mut self.frame;
        if frame.clears(image.serial) {
            frame.settle(image.serial, &mut self.said);
            image.touched = frame.number;
        }
        let mut packed = Vec::new();
        for z in 0..part.size[2] {
            // Bytes the program did not give are nobody's: what would read them is not sent.
            let Some(from) = bytes.get((z * slice) as usize..) else { return };
            let reach = pitch as usize * (lines as usize - 1) + row as usize;
            if from.len() < reach {
                self.said.lose("UpdateSubresource of fewer bytes than its rows have");
                return;
            }
            // Rows closer than they are long, or apart by no whole block, a queue takes only
            // gathered.
            let (from, pitch) = if pitch < row || pitch % block != 0 {
                packed.clear();
                for line in 0..lines {
                    packed.extend_from_slice(&from[(line * pitch) as usize..][..row as usize]);
                }
                (&packed[..], row)
            } else {
                (from, pitch)
            };
            let to = Place { texture: image.gpu, level: part.level, x: part.corner[0],
                y: part.corner[1], z: part.corner[2] + z, aspect: Aspect::All };
            let size = [part.size[0], part.size[1], 1];
            let rows = Rows { offset: 0, bytes: pitch, rows: lines };
            if image.touched == frame.number {
                frame.write_texels_after(&to, size, (block, edge), &rows, from);
            } else {
                let end = pitch as usize * (lines as usize - 1) + row as usize;
                write_texels(&to, &rows, size, &from[..end]);
            }
        }
    }
    /// Safari loses the draws of a buffer whose indices are written in their own submit: what was
    /// drawn with goes on as another, its bytes carried over.
    fn rename_indices(&mut self, number: u32) {
        let Object::Buffer(buffer) = &mut self.objects[number as usize].object else { return };
        let frame = &mut self.frame;
        if buffer.indices && buffer.touched == frame.number {
            let other = frame.buffer(buffer.room);
            frame.copy_part((buffer.gpu, 0), (other, 0), buffer.room);
            frame.rest(buffer.gpu, buffer.room);
            buffer.gpu = other;
        }
    }

    /// A texture or a buffer a command of the frame names.
    fn touch(&mut self, number: u32) {
        match &mut self.objects[number as usize].object {
            Object::Image(image) => image.touched = self.frame.number,
            Object::Buffer(buffer) => buffer.touched = self.frame.number,
            _ => (),
        }
    }

    /// A part of a subresource into another, in its turn among the draws.
    pub fn copy(&mut self, from: (u32, u32, Option<[u32; 6]>), to: (u32, u32, [u32; 3])) {
        if matches!(self.objects[from.0 as usize].object, Object::Buffer(_)) {
            let (left, right) = from.2.map_or((0, u32::MAX), |area| (area[0], area[3]));
            self.copy_bytes(from.0, left, right, to.0, to.2[0]);
            return;
        }
        let (Object::Image(source), Object::Image(image)) = (&self.objects[from.0 as usize].object,
            &self.objects[to.0 as usize].object) else { return };
        let Some(copied) = textures::copied((source, from.1, from.2), (image, to.1, to.2)) else {
            return;
        };
        let place = |image: &textures::Image, part: &textures::Part| Place { texture: image.gpu,
            level: part.level, x: part.corner[0], y: part.corner[1], z: part.corner[2],
            aspect: Aspect::All };
        let (source_place, place) = (place(source, &copied.from), place(image, &copied.to));
        let [width, height, _] = copied.from.size;
        let kept = source.kept;
        for serial in [source.serial, image.serial] {
            self.frame.settle(serial, &mut self.said);
        }
        if copied.alike {
            self.frame.copy_image(&source_place, &place, copied.from.size);
        } else {
            self.frame.copy_bytes(&source_place, &place,
                (width / kept.edge * kept.bytes, height / kept.edge),
                [copied.from.size, copied.to.size]);
        }
        self.touch(from.0);
        self.touch(to.0);
    }
    pub fn copy_all(&mut self, to: u32, from: u32) {
        let count = match &self.objects[from as usize].object {
            Object::Image(image) if image.volume => image.levels,
            Object::Image(image) => image.levels * image.size[2],
            _ => 1,
        };
        for at in 0..count {
            self.copy((from, at, None), (to, at, [0; 3]));
        }
    }
    /// A buffer's bytes from one place to another into a buffer, as far as both have them.
    fn copy_bytes(&mut self, from: u32, left: u32, right: u32, to: u32, offset: u32) {
        let (Object::Buffer(source), Object::Buffer(buffer)) =
            (&self.objects[from as usize].object, &self.objects[to as usize].object) else { return };
        let bytes = right.min(source.size).saturating_sub(left)
            .min(buffer.size.saturating_sub(offset));
        if bytes == 0 {
            return;
        }
        if source.constant {
            let held = source.kept[left as usize..][..bytes as usize].to_vec();
            self.update(to, offset, &held);
            return;
        }
        if buffer.constant {
            cannot("constants copied from what only the GPU has");
        }
        // A copy is of whole words. Past both ends there is nobody's byte.
        let ends = left + bytes == source.size && offset + bytes == buffer.size;
        if (left | offset) % 4 != 0 || (bytes % 4 != 0 && !ends) {
            cannot("a copy between buffers that begins or ends inside a word");
        }
        let source = (source.gpu, left);
        self.touch(from);
        self.rename_indices(to);
        let Object::Buffer(buffer) = &mut self.objects[to as usize].object else { return };
        buffer.touched = self.frame.number;
        self.frame.copy_part(source, (buffer.gpu, offset), bytes.next_multiple_of(4));
    }

    /// The levels below a view's first, each out of the one above.
    pub fn make_levels(&mut self, view: u32) {
        let Object::View(view) = self.objects[view as usize].object else { return };
        let Object::Image(image) = &self.objects[view.from as usize].object else {
            cannot("levels of a texture made outside");
        };
        let format = image.kept.format;
        if !textures::filtered(format) || image.samples > 1 {
            self.said.diverge(&format!("GenerateMips on a {} texture is not generated: only \
                eight-bit four-channel formats are filtered", Format::NAMES[format as usize]));
            return;
        }
        if !image.drawn {
            cannot("levels made of a texture that is no target");
        }
        self.frame.settle(image.serial, &mut self.said);
        let way = if image.volume { Way::MipOfVolume } else { Way::Mip };
        let (first, count) = view.of.layers;
        for layer in first..first + count {
            for level in view.of.levels.0 + 1..view.of.levels.0 + view.of.levels.1 {
                self.blits.draw(way, (image, Level { level: level - 1, layer, format }),
                    (image, Level { level, layer, format }),
                    (&mut self.pipelines, &mut self.groups, &mut self.frame), &mut self.said);
            }
        }
        self.touch(view.from);
    }
    /// The samples of each pixel made one, as the format given.
    pub fn resolve(&mut self, from: (u32, u32), to: (u32, u32), format: u32) {
        let (Object::Image(source), Object::Image(image)) = (&self.objects[from.0 as usize].object,
            &self.objects[to.0 as usize].object) else { return };
        let format = textures::seen(source, format).0;
        if format == Format::None || textures::whole(format) || !image.drawn {
            self.said.lose(&format!("a resolve as {} is not made", Format::NAMES[format as usize]));
            return;
        }
        for serial in [source.serial, image.serial] {
            self.frame.settle(serial, &mut self.said);
        }
        self.blits.draw(Way::Resolve, (source, Level { level: 0, layer: from.1 / source.levels,
            format }), (image, Level { level: to.1 % image.levels, layer: to.1 / image.levels,
            format }), (&mut self.pipelines, &mut self.groups, &mut self.frame), &mut self.said);
        self.touch(from.0);
        self.touch(to.0);
    }

    // Its records.

    /// Calls of a command ring, in order, the objects in them by number. Whether each was whole.
    pub fn play(&mut self, mut records: &[u32]) -> bool {
        if self.ending.is_some() {
            cannot("calls given while a frame waits for its pipelines");
        }
        while let [slot, bytes, ..] = *records {
            let length = bytes as usize / 4;
            if length < 2 || length > records.len() {
                return false;
            }
            let (record, rest) = records.split_at(length);
            if !self.call(slot, &record[2..]) {
                return false;
            }
            records = rest;
        }
        records.is_empty()
    }

    fn call(&mut self, slot: u32, w: &[u32]) -> bool {
        // A record shorter than its call is no record.
        let least = match slot {
            call::CLEAR_COLOUR | call::DRAW_INDEXED_INSTANCED => 5,
            call::DRAW_INSTANCED | call::CLEAR_DEPTH | call::UPDATE => 4,
            call::DRAW_INDEXED | call::BLENDING | call::INDICES | call::UNMAP => 3,
            call::DRAW | call::DEPTH | call::TARGETS | call::STREAMS
                | call::VERTEX_CONSTANTS..=call::PIXEL_VIEWS | call::PIXEL_SAMPLERS
                | call::PIXEL_CONSTANTS | call::VERTEX_VIEWS | call::VERTEX_SAMPLERS => 2,
            _ => 1,
        };
        if w.len() < least {
            return false;
        }
        let draw = Draw { indexed: false, count: w[0], first: 0, base: 0, instances: 1,
            first_instance: 0 };
        match slot {
            call::DRAW => self.draw(Draw { first: w[1], ..draw }),
            call::DRAW_INDEXED => self.draw(Draw { indexed: true, first: w[1], base: w[2] as i32,
                ..draw }),
            call::DRAW_INSTANCED => self.draw(Draw { instances: w[1], first: w[2],
                first_instance: w[3], ..draw }),
            call::DRAW_INDEXED_INSTANCED => self.draw(Draw { indexed: true, instances: w[1],
                first: w[2], base: w[3] as i32, first_instance: w[4], ..draw }),
            call::VERTEX_PROGRAM => self.vertex.program = w[0],
            call::PIXEL_PROGRAM => self.pixel.program = w[0],
            call::GEOMETRY_PROGRAM => self.geometry = w[0],
            call::LAYOUT => self.layout = w[0],
            call::RASTER => self.raster = w[0],
            call::TOPOLOGY => self.topology = w[0],
            call::DEPTH => (self.depth, self.stencil) = (w[0], w[1]),
            call::VERTEX_CONSTANTS => set(&mut self.vertex.constants, w),
            call::PIXEL_CONSTANTS => set(&mut self.pixel.constants, w),
            call::VERTEX_SAMPLERS => set(&mut self.vertex.samplers, w),
            call::PIXEL_SAMPLERS => set(&mut self.pixel.samplers, w),
            call::VERTEX_VIEWS | call::PIXEL_VIEWS => self.set_views(slot == call::PIXEL_VIEWS, w),
            // What a geometry shader reads matters to none till one is drawn with.
            call::GEOMETRY_CONSTANTS | call::GEOMETRY_VIEWS | call::GEOMETRY_SAMPLERS => (),
            call::STREAMS => self.set_streams(w),
            call::INDICES => {
                (self.indices, self.index_format, self.index_offset) = (w[0], w[1], w[2]);
            }
            call::TARGETS => self.set_targets(w),
            call::BLENDING => {
                self.blending = w[0];
                self.sample_mask = w[1];
                self.factor = match w.get(3..7) {
                    Some(factor) if w[2] != 0 => floats(factor),
                    _ => [1.0; 4],
                };
            }
            call::VIEWPORTS | call::FLOAT_VIEWPORTS => {
                let whole = slot == call::VIEWPORTS;
                let of = |w: &[u32]| {
                    let [x, y, width, height, near, far] = floats(w);
                    Viewport {
                        corner: if whole { [w[0] as i32 as f32, w[1] as i32 as f32] }
                            else { [x, y] },
                        size: if whole { [w[2] as f32, w[3] as f32] } else { [width, height] },
                        depths: [near, far],
                    }
                };
                rectangles(&mut self.viewports, w, 6, of);
            }
            call::SCISSORS => rectangles(&mut self.scissors, w, 4, |w| {
                core::array::from_fn(|at| w[at] as i32)
            }),
            // Of every layer a view has.
            call::CLEAR_COLOUR => {
                for layer in 0.. {
                    let Some(target) = self.layer(w[0], layer) else { break };
                    self.frame.clear_colour(target, floats(&w[1..]));
                    self.touch(target.from);
                }
            }
            call::CLEAR_DEPTH => {
                for layer in 0.. {
                    let Some(target) = self.layer(w[0], layer) else { break };
                    self.frame.clear_depth(target, w[1], f32::from_bits(w[2]), w[3] & 255);
                    self.touch(target.from);
                }
            }
            // Of a buffer, whole.
            call::UPDATE => {
                // Words are bytes one after another.
                let bytes = unsafe {
                    core::slice::from_raw_parts(w[4..].as_ptr().cast(), (w.len() - 4) * 4)
                };
                self.update(w[0], 0, &bytes[..bytes.len().min(w[3] as usize)]);
            }
            call::UNMAP => self.unmap(w[0], w[1], w[2]),
            _ => return false,
        }
        true
    }

    fn target(&self, number: u32) -> Option<Target> {
        match self.objects.get(number as usize)?.object {
            Object::Target(target, _) => Some(target),
            _ => None,
        }
    }
    /// The one of its layers, or none past them.
    fn layer(&self, number: u32, layer: u32) -> Option<Target> {
        let Object::Target(mut target, rest) = &self.objects.get(number as usize)?.object else {
            return None;
        };
        if layer >= target.of.layers.1 {
            return None;
        }
        if layer > 0 && !target.of.volume {
            target.image = *rest.get(layer as usize - 1)?;
        }
        target.slice = target.slice.map(|slice| slice + layer);
        target.of.layers = (target.of.layers.0 + layer, 1);
        Some(target)
    }

    fn set_streams(&mut self, w: &[u32]) {
        let (first, count) = (w[0] as usize, w[1] as usize);
        let Some(of) = w.get(2..2 + 3 * count) else { return };
        if first + count > SLOTS {
            self.said.diverge("IASetVertexBuffers past its slots is ignored");
            return;
        }
        for at in 0..count {
            self.streams[first + at] = Stream { buffer: of[at], stride: of[count + at],
                offset: of[2 * count + at] };
        }
    }

    /// A subresource is not read by a shader while it is drawn into: Direct3D sets a view of one as
    /// none, and takes it from the stages as its target is bound.
    fn set_targets(&mut self, w: &[u32]) {
        let count = (w[0] as usize).min(TARGETS);
        self.depth_target = w[1];
        self.targets = [0; TARGETS];
        for (target, &number) in self.targets.iter_mut().zip(&w[2..]).take(count) {
            *target = number;
        }
        self.target_count = count;
        for pixel in [false, true] {
            for slot in 0..128 {
                let bound = if pixel { &self.pixel } else { &self.vertex };
                if bound.views[slot] != 0 && self.drawn_into(bound.views[slot]) {
                    let bound = if pixel { &mut self.pixel } else { &mut self.vertex };
                    bound.views[slot] = 0;
                    self.said.diverge("a shader resource bound as a target is unbound from the \
                        shader stages, as the runtime does");
                }
            }
        }
    }
    fn set_views(&mut self, pixel: bool, w: &[u32]) {
        for (at, &view) in w[2..].iter().take(w[1] as usize).enumerate() {
            let hidden = view != 0 && self.drawn_into(view);
            if hidden {
                self.said.diverge("a shader resource of a resource bound as a target is set as \
                    none, as the runtime forces it to");
            }
            let bound = if pixel { &mut self.pixel } else { &mut self.vertex };
            if let Some(slot) = bound.views.get_mut(w[0] as usize + at) {
                *slot = if hidden { 0 } else { view };
            }
        }
    }
    fn drawn_into(&self, view: u32) -> bool {
        let Some(Held { object: Object::View(view), .. }) = self.objects.get(view as usize) else {
            return false;
        };
        let meets = |of: &Range| view.of.meets(of);
        let kept = if view.stencil { READ_ONLY_STENCIL } else { READ_ONLY_DEPTH };
        self.targets.iter().filter_map(|&one| self.target(one)).any(|one| meets(&one.of))
            || self.target(self.depth_target)
                .is_some_and(|one| one.read_only & kept == 0 && meets(&one.of))
    }

    // Its draws.

    fn program(&self, number: u32) -> Option<&Program> {
        match &self.objects[number as usize].object {
            Object::Program(program) => Some(program),
            _ => None,
        }
    }

    fn draw(&mut self, draw: Draw) {
        let format = match self.index_format {
            WIDE_INDICES => IndexFormat::Uint32,
            SHORT_INDICES => IndexFormat::Uint16,
            _ => IndexFormat::None,
        };
        let width = if format == IndexFormat::Uint32 { 4 } else { 2 };
        if draw.indexed && self.index_offset % width != 0 {
            self.said.lose(&format!("a draw's indices begin at byte {}, inside an index of {}",
                self.index_offset, if width == 4 { "uint32" } else { "uint16" }));
            return;
        }
        if self.geometry != 0 {
            cannot("a draw through a geometry shader");
        }
        if self.topology >= FIRST_PATCH_LIST {
            cannot("a draw through the tessellator");
        }
        // The stage before the rasterizer may send its primitives to a layer and a viewport: it is
        // drawn once for each, each keeping its own.
        let (mut positioned, mut layered, mut routed) = (true, false, false);
        if let Some(program) = self.program(self.vertex.program) {
            (positioned, layered, routed) = (program.positioned, program.layered, program.routed);
        }
        if !positioned {
            if self.pixel.program != 0 {
                self.said.diverge("a draw whose vertices carry no SV_Position is not rasterized, \
                    its pixel shader bound or not");
            }
            return;
        }
        let layers = if layered {
            self.targets.iter().chain([&self.depth_target])
                .filter_map(|&one| Some(self.target(one)?.of.layers.1)).max().unwrap_or(1)
        } else {
            1
        };
        let viewports = if routed { self.viewports.len().max(1) as u32 } else { 1 };
        for layer in 0..layers {
            for index in 0..viewports {
                self.rasterize(&draw, format, (layers > 1).then_some((layer, layers)),
                    routed.then_some((index, viewports)));
            }
        }
    }

    /// What the draw samples: the clears that wait on it are made, and a write to come has its turn.
    fn ready_textures(&mut self) {
        for pixel in [false, true] {
            for at in 0.. {
                let bound = if pixel { &self.pixel } else { &self.vertex };
                let Object::Program(program) = &self.objects[bound.program as usize].object else {
                    break;
                };
                let Some(texture) = program.textures.get(at) else { break };
                let view = bound.views.get(texture.slot as usize).copied().unwrap_or(0);
                if let Object::View(view) = self.objects[view as usize].object {
                    self.frame.settle(view.of.texture, &mut self.said);
                    self.touch(view.from);
                }
            }
        }
    }

    fn rasterize(&mut self, draw: &Draw, format: IndexFormat, layer: Option<(u32, u32)>,
        route: Option<(u32, u32)>)
    {
        let at = layer.map_or(0, |one| one.0);
        let mut colours = [None; TARGETS];
        for (colour, &number) in colours.iter_mut().zip(&self.targets[..self.target_count]) {
            *colour = self.layer(number, at);
        }
        let mut depth = self.layer(self.depth_target, at);
        // The first of them sizes the pass: a draw with no colour writes depth alone.
        let Some(sizing) = colours.iter().flatten().next().copied().or(depth) else { return };
        let size = |one: &Target| (one.width, one.height);
        let mut count = 0;
        for (slot, colour) in colours.iter_mut().enumerate() {
            match colour {
                Some(one) if size(one) != size(&sizing) => {
                    self.said.lose("a render target of another size than the first is not drawn \
                        into: the targets of a pass are one size");
                    *colour = None;
                }
                Some(_) => count = slot + 1,
                None => (),
            }
        }
        let colours = &colours[..count];
        let mut stands = false;
        let first = colours.iter().flatten().next();
        let tests = match &self.objects[self.depth as usize].object {
            Object::Depth(depth) => depth,
            _ => &DEFAULT_DEPTH,
        };
        // A depth image of another size that is neither tested nor written is left out.
        if let (Some(over), Some(first)) = (&depth, first) {
            if size(over) != size(first) {
                if !tests.enabled && !tests.stencil {
                    depth = None;
                } else if first.samples > 1 {
                    self.said.lose("a multisampled draw with a depth buffer of another size than \
                        its targets is skipped");
                    return;
                } else {
                    stands = true;
                }
            }
        }
        let index = route.map_or(0, |one| one.0) as usize;
        let Some(viewport) = self.viewports.get(index).copied()
            .filter(|one| one.size[0] > 0.0 && one.size[1] > 0.0) else { return };
        if self.program(self.vertex.program).is_none() {
            return;
        }
        let Some(topology) = self.topology.checked_sub(1).and_then(Topology::at) else {
            self.said.diverge(&format!("primitive topology {} cannot be drawn", self.topology));
            return;
        };
        let scissors = match &self.objects[self.raster as usize].object {
            Object::Raster(_, scissors) => *scissors,
            _ => false,
        };
        let scissor = self.scissors.get(index).copied();
        // A viewport past the rectangles set has an empty one.
        if scissors && route.is_some() && scissor.is_none() {
            return;
        }
        let scissor = scissor.filter(|_| scissors);

        self.ready_textures();
        for target in colours.iter().flatten().chain(&depth) {
            self.touch(target.from);
        }
        let pipeline = self.pipelines.of(&State {
            objects: &self.objects,
            vertex: &self.vertex,
            pixel: &self.pixel,
            layout: self.layout,
            blending: self.blending,
            depth: self.depth,
            raster: self.raster,
            topology,
            strip: if draw.indexed { format } else { IndexFormat::None },
            streams: &self.streams,
            colours,
            over: depth.as_ref(),
            samples: sizing.samples,
            sample_mask: self.sample_mask,
            layer: layer.map(|(index, count)| Pass { index, count }),
            viewport: route.map(|(index, count)| Pass { index, count }),
        }, &self.can, &mut self.groups, &mut self.frame, &mut self.said);
        let pipeline = match pipeline {
            Ok(pipeline) => pipeline,
            Err(why) => {
                self.said.lose(&format!("a draw was skipped: {why}"));
                return;
            }
        };
        // What is drawn into may be as large as the depth image, and only their overlap a target's.
        let (standing, back);
        let (colours, over) = match &depth {
            Some(depth) if stands => {
                (standing, back) = self.stand_ins.enter(&self.objects, colours, depth,
                    &mut self.frame, &mut self.said);
                let size = [sizing.width.min(depth.width), sizing.height.min(depth.height)];
                (&standing[..colours.len()], Some((size, &back)))
            }
            _ => (colours, None),
        };
        let counts = self.counts.set(&mut self.frame.numbers);
        self.frame.pass(colours, depth.as_ref(), counts, &mut self.said);
        if let Some((_, back)) = over {
            self.frame.owe(back);
        }
        self.frame.pipeline(pipeline.number);

        let corner = viewport.corner.map(|one| {
            if self.can.floors && one < 0.0 { floor(one) } else { one }
        });
        let [near, far] = viewport.depths.map(|one| one.clamp(0.0, 1.0));
        let [width, height] = viewport.size;
        self.frame.viewport(&[corner[0], corner[1], width, height, near, far]);
        let cut = match scissor {
            Some([left, top, right, bottom]) => [left as f32, top as f32, right as f32,
                bottom as f32],
            None => [corner[0], corner[1], corner[0] + width, corner[1] + height],
        };
        // Nothing is drawn past the overlap, which is what is copied back.
        let cut = match over {
            Some(([right, bottom], _)) => match scissor {
                Some(_) => [cut[0], cut[1], cut[2].min(right as f32), cut[3].min(bottom as f32)],
                None => [0.0, 0.0, right as f32, bottom as f32],
            },
            None => cut,
        };
        let drawn_into = colours.iter().flatten().next().copied().or(depth).unwrap_or(sizing);
        self.frame.scissor(&within(cut, size(&drawn_into)));
        self.frame.stencil(self.stencil);
        self.frame.blend(&self.factor);

        // The streams the stage reads itself, each whole, and where its elements begin.
        let mut words = [0u32; 4 * (SLOTS + 1)];
        let mut buffers = [NONE; SLOTS];
        for (at, &slot) in pipeline.pulled.iter().enumerate() {
            let stream = self.streams[slot as usize];
            if let Object::Buffer(buffer) = &mut self.objects[stream.buffer as usize].object {
                buffer.touched = self.frame.number;
                buffers[at] = buffer.gpu;
                words[at * 4..][..4].copy_from_slice(&[stream.offset, stream.stride, buffer.size,
                    draw.first_instance]);
            }
        }
        let pulled = pipeline.pulled.len();
        if pipeline.based {
            words[pulled * 4] = if draw.indexed { draw.base as u32 } else { draw.first };
        }
        let all = (pulled + pipeline.based as usize).max(1) * 4;
        let pulls = Pulls { words: &words[..all], buffers: &buffers[..pulled] };
        for (slot, bound) in [&self.vertex, &self.pixel].into_iter().enumerate() {
            self.groups.bind(slot, &pipeline.bindings[slot], bound, &pulls, &mut self.objects,
                &mut self.frame, &mut self.said);
        }

        for (at, of) in pipeline.streams.iter().enumerate() {
            let stream = self.streams[of.slot as usize];
            match &mut self.objects[stream.buffer as usize].object {
                Object::Buffer(buffer) if buffer.gpu != NONE => {
                    buffer.touched = self.frame.number;
                    // SV_InstanceID counts from zero whatever the first instance, where a GPU's
                    // counts from it: a stream by instance begins there instead.
                    let skipped = if of.instanced {
                        draw.first_instance.saturating_mul(stream.stride)
                    } else {
                        0
                    };
                    let offset = stream.offset.saturating_add(skipped).min(buffer.room);
                    self.frame.vertices(at, buffer.gpu, offset, buffer.room - offset);
                }
                _ => {
                    let elements = if of.instanced {
                        draw.instances
                    } else if draw.indexed {
                        0
                    } else {
                        draw.first + draw.count
                    };
                    let bytes = of.stride.saturating_mul(elements).saturating_add(PAST);
                    let zeros = self.frame.zeros(bytes);
                    self.frame.vertices(at, zeros, 0, bytes.next_multiple_of(4));
                }
            }
        }
        if draw.indexed {
            let Object::Buffer(buffer) = &mut self.objects[self.indices as usize].object else {
                self.said.lose("an indexed draw with no index buffer is skipped");
                return;
            };
            if format == IndexFormat::None || buffer.gpu == NONE {
                self.said.lose("an indexed draw with no index buffer is skipped");
                return;
            }
            buffer.touched = self.frame.number;
            let offset = self.index_offset.min(buffer.room);
            self.frame.indices(buffer.gpu, format, offset, buffer.room - offset);
        }
        let number = pipeline.number;
        let counted = (counts != NONE).then(|| {
            let [x, y, right, bottom] = [corner[0], corner[1], corner[0] + width,
                corner[1] + height];
            let all = if scissor.is_some() || over.is_some() {
                [x.max(cut[0]), y.max(cut[1]), right.min(cut[2]), bottom.min(cut[3])]
            } else {
                [x, y, right, bottom]
            };
            let side = |from: f32, to: f32| floor(to - from + 0.5).max(0.0) as u32;
            self.counts.place(number, side(all[0], all[2]).saturating_mul(side(all[1], all[3])))
        });
        self.frame.draw(number, |commands| {
            if let Some(place) = counted {
                commands.count(place);
            }
            if draw.indexed {
                commands.draw_indexed(draw.count, draw.instances, draw.first, draw.base, 0);
            } else {
                commands.draw(draw.count, draw.instances, draw.first, 0);
            }
            if counted.is_some() {
                commands.count_end();
            }
        });
    }

    // Its frames.

    /// The frame is whole, and `show` of it is to be seen, or none. It goes to the GPU now, or as
    /// the last pipeline it waits for is there; no call is given till then.
    pub fn finish(&mut self, show: Number) {
        self.frame.end(&mut self.said);
        self.asks = self.counts.resolve(&mut self.frame);
        self.ending = Some(show);
        self.go();
    }
    pub fn waits(&self) -> bool {
        self.ending.is_some()
    }
    /// The bytes of a buffer asked for are there, or never will be.
    pub fn read(&mut self, buffer: Number, whether: bool) {
        self.counts.answered(buffer, whether, &mut self.said);
    }
    /// A pipeline asked for is there, or never will be.
    pub fn compiled(&mut self, number: Number, made: bool) {
        self.pipelines.compiled(number, made, &mut self.frame);
        self.go();
    }
    fn go(&mut self) {
        let Some(show) = self.ending.filter(|_| !self.pipelines.waits()) else { return };
        self.ending = None;
        let gone = self.frame.run(|number| self.pipelines.refused(number));
        self.groups.forget(&gone, &mut self.frame);
        if core::mem::take(&mut self.asks) {
            self.counts.ask(|number| self.pipelines.refused(number));
        }
        if show != NONE {
            show_image(show);
        }
    }
}

/// The calls, by their slots in the ring: `commandSlot` of `d3d10/commands.js`, which a test holds
/// these to.
pub mod call {
    pub const VERTEX_CONSTANTS: u32 = 3;
    pub const PIXEL_VIEWS: u32 = 4;
    pub const PIXEL_PROGRAM: u32 = 5;
    pub const PIXEL_SAMPLERS: u32 = 6;
    pub const VERTEX_PROGRAM: u32 = 7;
    pub const DRAW_INDEXED: u32 = 8;
    pub const DRAW: u32 = 9;
    pub const PIXEL_CONSTANTS: u32 = 10;
    pub const LAYOUT: u32 = 11;
    pub const STREAMS: u32 = 12;
    pub const INDICES: u32 = 13;
    pub const DRAW_INDEXED_INSTANCED: u32 = 14;
    pub const DRAW_INSTANCED: u32 = 15;
    pub const GEOMETRY_CONSTANTS: u32 = 16;
    pub const GEOMETRY_PROGRAM: u32 = 17;
    pub const TOPOLOGY: u32 = 18;
    pub const VERTEX_VIEWS: u32 = 19;
    pub const VERTEX_SAMPLERS: u32 = 20;
    pub const GEOMETRY_VIEWS: u32 = 22;
    pub const GEOMETRY_SAMPLERS: u32 = 23;
    pub const TARGETS: u32 = 24;
    pub const BLENDING: u32 = 25;
    pub const DEPTH: u32 = 26;
    pub const RASTER: u32 = 29;
    pub const VIEWPORTS: u32 = 30;
    pub const SCISSORS: u32 = 31;
    pub const UPDATE: u32 = 34;
    pub const CLEAR_COLOUR: u32 = 35;
    pub const CLEAR_DEPTH: u32 = 36;
    pub const UNMAP: u32 = 98;
    pub const FLOAT_VIEWPORTS: u32 = 99;
}

fn floats<const N: usize>(words: &[u32]) -> [f32; N] {
    core::array::from_fn(|at| f32::from_bits(words.get(at).copied().unwrap_or(0)))
}

/// A call's numbers into the slots from its first on: one that would go past them does nothing.
fn set(slots: &mut [u32], w: &[u32]) {
    let (first, count) = (w[0] as usize, w[1] as usize);
    let of = w.get(2..2 + count).zip(slots.get_mut(first..first + count));
    if let Some((numbers, slots)) = of {
        slots.copy_from_slice(numbers);
    }
}

/// A call's rectangles, in place of those before.
fn rectangles<T>(all: &mut Vec<T>, w: &[u32], words: usize, of: impl Fn(&[u32]) -> T) {
    let count = w[0] as usize;
    if count <= RECTANGLES && w.len() > count * words {
        all.clear();
        all.extend(w[1..].chunks_exact(words).take(count).map(of));
    }
}

fn floor(value: f32) -> f32 {
    let whole = value as i32 as f32;
    if whole > value { whole - 1.0 } else { whole }
}

/// A rectangle's whole pixels within an image: a GPU refuses a frame over one past it.
fn within([left, top, right, bottom]: [f32; 4], (width, height): (u32, u32)) -> [u32; 4] {
    let from = |value: f32, most: u32| (floor(value).max(0.0) as u32).min(most);
    let to = |value: f32, least: u32, most: u32| {
        ((-floor(-value)).max(0.0) as u32).max(least).min(most)
    };
    let (x, y) = (from(left, width), from(top, height));
    [x, y, to(right, x, width) - x, to(bottom, y, height) - y]
}

