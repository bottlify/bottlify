/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A device: the objects of a program, what it has bound, and its draws made into a frame's
//! commands. This is the one owner of that state; nobody outside keeps a second.
use crate::bindings::{Bound, Groups, Pulls, WHOLE};
use crate::blits::Blits;
use crate::counts::Counts;
use crate::depths::Depths;
use crate::frame::{any_usage, Frame};
use crate::geometry::{Made, Rooms, STREAMED};
use crate::indirect::{self, Indirect, Unknown};
use crate::link::Pass;
use crate::making::{Can, Pipelines, State, DEFAULT_DEPTH};
use crate::objects::{self, Object, Program, Range, Target, READ_ONLY_DEPTH, READ_ONLY_STENCIL};
use crate::said::{lacks, Said};
use crate::returns::{Returned, Returns, What};
use crate::setting::{Setting, Stream, Viewport, SLOTS, TARGETS};
use crate::shown::Shown;
use crate::staged::Bytes;
use crate::standins::StandIns;
use crate::table::*;
use crate::tessellation::{Patches, Tessellation, DOMAIN_STAGE};
use crate::textures;
use crate::wire::Request;
use crate::writes::PIXEL;
use alloc::collections::BTreeMap;
use alloc::format;
use alloc::vec::Vec;

/// An object, and a number no other object had: two that were one number in turn are not one.
#[derive(Default)]
pub struct Held {
    pub serial: u32,
    pub object: Object,
    /// The views of it there are.
    pub seen: u32,
    /// Whether the core gave its number.
    named: bool,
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

/// Where a draw's vertices come from: the program's streams, as many as it says or as the GPU has
/// counted; or what a geometry shader made.
#[derive(Clone, Copy)]
pub enum Source<'a> {
    Streams,
    Counted(Number),
    /// As many as the GPU alone knows.
    Indirect(Unknown),
    Made(&'a Made),
}

/// DXGI_FORMAT_R32_UINT and DXGI_FORMAT_R16_UINT.
const WIDE_INDICES: u32 = 42;
const SHORT_INDICES: u32 = 57;
/// The bytes past its elements an unbound stream is read as zeros through: a stride, and an element.
const PAST: u32 = 2048 + 16;
/// The streams a GPU takes, and the rectangles Direct3D does.
pub const STREAMS: usize = 8;
const RECTANGLES: usize = 16;
/// D3D10_USAGE_DEFAULT.
const DEFAULT: u32 = 0;
/// The vertex, the pixel, the geometry, the compute, the hull and the domain stage.
pub const STAGES: usize = 6;

pub struct Device {
    pub objects: Vec<Held>,
    pub serials: u32,
    /// What is bound and set, and what was put aside, by its place from one on.
    pub now: Setting,
    aside: Vec<Option<Setting>>,
    /// Let go of by the program, and bound or seen through a view yet.
    going: Vec<u32>,
    /// Places of objects that are gone, to be given again.
    free: Vec<u32>,
    pub can: Can,
    pub pipelines: Pipelines,
    pub groups: Groups,
    pub frame: Frame,
    pub blits: Blits,
    pub depths: Depths,
    /// The compute passes, and what lies between those of a geometry shader.
    pub passes: crate::passes::Made,
    pub geometry: Rooms,
    pub tessellation: Tessellation,
    pub indirect: Indirect,
    /// What the streams had counted, by the host's number; none of what was lost.
    pub streamed: BTreeMap<u32, Option<[u32; STREAMED as usize]>>,
    pub counts: Counts,
    pub returns: Returns,
    stand_ins: StandIns,
    /// What samples are made one in for a texture that cannot be drawn into, by its serial.
    pub resolved: BTreeMap<u32, textures::Image>,
    shown: Shown,
    /// What a draw with no target is drawn into, and the sides it has had.
    blind: Option<Target>,
    blind_sides: (u32, u32),
    /// The bytes of what was let go of since a frame was sent.
    leaving: u64,
    pub said: Said,
    /// What was last read of the program's memory.
    pub taken: Vec<u8>,
    /// The spans of a place the program wrote, kept to be filled again.
    pub spans: Vec<[u32; 2]>,
}

/// The most bytes let go of that wait for a frame to be sent.
const LEAVING: u64 = 64 << 20;

impl Device {
    pub fn new(can: Can) -> Self {
        Self {
            objects: [Held::default()].into(),
            serials: 0,
            now: Setting::default(),
            aside: Vec::new(),
            going: Vec::new(),
            free: Vec::new(),
            can,
            pipelines: Pipelines::default(),
            groups: Groups::default(),
            frame: Frame::new(),
            blits: Blits::default(),
            depths: Depths::default(),
            passes: Default::default(),
            geometry: Rooms::default(),
            tessellation: Tessellation::default(),
            indirect: Indirect::default(),
            streamed: BTreeMap::new(),
            counts: Counts::default(),
            returns: Returns::default(),
            stand_ins: StandIns::default(),
            resolved: BTreeMap::new(),
            shown: Shown::default(),
            blind: None,
            blind_sides: (0, 0),
            leaving: 0,
            said: Said::default(),
            taken: Vec::new(),
            spans: Vec::new(),
        }
    }

    // Its objects.

    /// Whether the description was one.
    pub fn make(&mut self, kind: u32, number: u32, request: &mut Request) -> bool {
        let object = match kind {
            objects::TEXTURE | objects::GIVEN | objects::TEXTURE_VIEW | objects::TEXTURE_TARGET => {
                self.read_texture(kind, request)
            }
            objects::STAGED => Some(Object::Staged(textures::staged(request, &self.can))),
            objects::WRITTEN => self.read_written(request),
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
            self.objects.push(Held::default());
        }
        self.end(number);
        self.serials += 1;
        if let Some(seen) = seen_by(&object) {
            self.objects[seen as usize].seen += 1;
        }
        let held = &mut self.objects[at];
        (held.serial, held.object) = (self.serials, object);
        true
    }
    /// A number no object has, for one to be made.
    pub fn name(&mut self) -> u32 {
        let number = self.free.pop().unwrap_or_else(|| {
            self.objects.push(Held::default());
            self.objects.len() as u32 - 1
        });
        self.objects[number as usize].named = true;
        number
    }
    /// What is bound and set put aside, and another that was taken in its place, or a fresh one of
    /// zero: where the first is.
    pub fn exchange(&mut self, next: u32) -> u32 {
        let next = next.checked_sub(1).and_then(|at| self.aside[at as usize].take());
        let before = core::mem::replace(&mut self.now, next.unwrap_or_default());
        let at = self.aside.iter().position(Option::is_none).unwrap_or_else(|| {
            self.aside.push(None);
            self.aside.len() - 1
        });
        self.aside[at] = Some(before);
        at as u32 + 1
    }
    /// What was put aside is not asked for again; or, of zero, all that is bound and set is undone.
    pub fn forget(&mut self, at: u32) {
        match at.checked_sub(1) {
            Some(at) => self.aside[at as usize] = None,
            None => self.now = Setting::default(),
        }
    }

    /// A texture, or what is seen of one.
    fn read_texture(&mut self, kind: u32, request: &mut Request) -> Option<Object> {
        if kind == objects::TEXTURE || kind == objects::GIVEN {
            let given = (kind == objects::GIVEN).then(|| request.word());
            let numbers = &mut self.frame.numbers;
            let serial = (self.serials + 1) | textures::OF_PROGRAM;
            return Some(textures::image(request, serial, given, &self.can, numbers, &mut self.said)
                .map_or(Object::Unmade, Object::Image));
        }
        let number = request.word();
        let number = self.seen_as(number, request.peek()).unwrap_or(number);
        let numbers = &mut self.frame.numbers;
        let image = match &mut self.objects.get_mut(number as usize)?.object {
            Object::Image(image) => image,
            Object::Unmade => return Some(Object::Unmade),
            _ => return None,
        };
        image.kin.settled = true;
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

    pub fn texture_of(&self, number: u32) -> Number {
        match &self.objects[number as usize].object {
            Object::Image(image) => image.gpu,
            _ => NONE,
        }
    }

    /// The program has no reference to it any more. It is there while a view sees it, and while it is
    /// bound where that is kept: everything by Direct3D 11, and a rasterizer state by both.
    pub fn let_go(&mut self, number: u32) {
        self.leaving += match &self.objects[number as usize].object {
            Object::Buffer(buffer) => buffer.room as u64,
            Object::Image(image) => image.room(),
            _ => 0,
        };
        if self.is_held(number) {
            self.going.push(number);
        } else {
            self.end(number);
        }
        // The GPU has it until the frame that may name it is sent. A program that unloads and loads
        // with no frame between would have both.
        if self.leaving > LEAVING {
            self.finish(NONE);
        }
    }
    pub fn take_back(&mut self, number: u32) {
        self.going.retain(|&one| one != number);
    }
    fn is_held(&mut self, number: u32) -> bool {
        let held = &self.objects[number as usize];
        // One a copy of a frame to come reads is there until its bytes have come.
        if let Object::Staged(staged) = &held.object {
            if staged.waits > 0 && self.frame.holds(staged.read) {
                return true;
            }
        }
        held.seen > 0 || self.is_kin_seen(number) || ((self.can.keeps || matches!(held.object, Object::Raster(..)))
            && (self.now.binds(number)
                || self.aside.iter_mut().flatten().any(|one| one.binds(number))))
    }
    /// Those let go of that nothing holds any more.
    fn sweep(&mut self) {
        let mut at = 0;
        while at < self.going.len() {
            let number = self.going[at];
            if self.is_held(number) {
                at += 1;
            } else {
                self.going.swap_remove(at);
                self.end(number);
                // It may have seen one before it in the list.
                at = 0;
            }
        }
    }
    /// An object is gone. What the GPU has of it goes with the frame.
    fn end(&mut self, number: u32) {
        if matches!(self.objects[number as usize].object, Object::None) {
            return;
        }
        self.now.unbind(number);
        self.aside.iter_mut().flatten().for_each(|one| one.unbind(number));
        if let Some(seen) = seen_by(&self.objects[number as usize].object) {
            let seen = &mut self.objects[seen as usize].seen;
            *seen = seen.saturating_sub(1);
        }
        if core::mem::take(&mut self.objects[number as usize].named) {
            self.free.push(number);
        }
        let held = core::mem::replace(&mut self.objects[number as usize].object, Object::None);
        let serial = self.objects[number as usize].serial;
        match held {
            Object::Buffer(buffer) if buffer.gpu != NONE => {
                self.frame.leave(Kind::Buffer, buffer.gpu);
            }
            Object::Staged(staged) if staged.waits > 0 && self.frame.holds(staged.read) => {
                self.said.lose("a copy out of a staging resource let go of before its bytes came");
            }
            Object::Sampler(state) => {
                for made in state.made.into_iter().filter(|&made| made != NONE) {
                    self.frame.leave(Kind::Sampler, made);
                }
            }
            Object::View(view) => self.frame.leave(Kind::View, view.image),
            Object::Written(one) => one.leave(&mut self.frame),
            Object::Target(target, rest) => {
                for image in rest.into_iter().chain([target.image]) {
                    self.frame.leave(Kind::View, image);
                }
            }
            Object::Image(image) => {
                image.kin.all.iter().filter(|&&one| one != number).for_each(|&one| self.end(one));
                self.blits.forget(image.serial, &mut self.frame);
                self.frame.leave(Kind::Texture, image.gpu);
                self.stand_ins.forget(image.serial, &mut self.frame);
                if let Some(one) = self.resolved.remove(&image.serial) {
                    self.blits.forget(one.serial, &mut self.frame);
                    self.frame.leave(Kind::Texture, one.gpu);
                }
                self.shown.forget(image.serial, &mut self.blits, &mut self.frame);
            }
            Object::BufferView(view) if view.told != NONE => {
                self.frame.leave(Kind::Buffer, view.told);
            }
            Object::Program(_) | Object::Layout(_) | Object::Blending(_) | Object::Depth(_)
                | Object::Raster(..) => {
                self.pipelines.forget(serial, &mut self.frame);
                self.forget_passes(serial);
            }
            _ => (),
        }
    }

    // Its records.

    /// Calls of a command ring, in order, the objects in them by number. Whether each was whole.
    pub fn play(&mut self, mut records: &[u32]) -> bool {
        while let [slot, bytes, ..] = *records {
            let length = bytes as usize / 4;
            let whole = length >= 2 && length <= records.len();
            if !whole || !self.call(slot, &records[2..length]) {
                self.said.lose(&format!("a record of slot {slot} and {bytes} bytes, {} on from it \
                    to the run's end: {:x?}", records.len() * 4, &records[..records.len().min(12)]));
                return false;
            }
            records = &records[length..];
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
                | call::PIXEL_CONSTANTS | call::VERTEX_VIEWS | call::VERTEX_SAMPLERS
                | call::GEOMETRY_CONSTANTS | call::GEOMETRY_VIEWS | call::GEOMETRY_SAMPLERS => 2,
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
            call::VERTEX_PROGRAM => self.now.vertex.program = w[0],
            call::PIXEL_PROGRAM => self.now.pixel.program = w[0],
            call::GEOMETRY_PROGRAM => self.now.geometry.program = w[0],
            call::LAYOUT => self.now.layout = w[0],
            call::RASTER => self.now.raster = w[0],
            call::TOPOLOGY => self.now.topology = w[0],
            call::DEPTH => (self.now.depth, self.now.stencil) = (w[0], w[1]),
            call::VERTEX_CONSTANTS => set_constants(&mut self.now.vertex, w),
            call::PIXEL_CONSTANTS => set_constants(&mut self.now.pixel, w),
            call::VERTEX_SAMPLERS => set(&mut self.now.vertex.samplers, w),
            call::PIXEL_SAMPLERS => set(&mut self.now.pixel.samplers, w),
            call::VERTEX_VIEWS => self.set_views(0, w),
            call::PIXEL_VIEWS => self.set_views(1, w),
            call::GEOMETRY_VIEWS => self.set_views(2, w),
            call::GEOMETRY_CONSTANTS => set_constants(&mut self.now.geometry, w),
            call::GEOMETRY_SAMPLERS => set(&mut self.now.geometry.samplers, w),
            call::STREAMS => self.set_streams(w),
            call::INDICES => {
                (self.now.indices, self.now.index_format, self.now.index_offset) = (w[0], w[1], w[2]);
            }
            call::TARGETS => self.set_targets(w),
            call::BLENDING => {
                self.now.blending = w[0];
                self.now.sample_mask = w[1];
                self.now.factor = match w.get(3..7) {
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
                rectangles(&mut self.now.viewports, w, 6, of);
            }
            call::SCISSORS => rectangles(&mut self.now.scissors, w, 4, |w| {
                core::array::from_fn(|at| w[at] as i32)
            }),
            // Of every layer a view has.
            call::CLEAR_COLOUR => {
                for layer in 0.. {
                    let Some(target) = self.layer(w[0], layer) else { break };
                    self.reach(target.from, &target.of, true, !target.of.volume);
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
                if matches!(&self.objects[w[0] as usize].object,
                    Object::Buffer(buffer) if buffer.usage != DEFAULT)
                {
                    self.said.diverge("UpdateSubresource on anything but a default-usage resource \
                        is ignored");
                    return true;
                }
                self.update(w[0], 0, Bytes::Here(bytes), (bytes.len() as u32).min(w[3]));
            }
            call::UNMAP => self.unmap(w[0], w[1] as u64, w[2]),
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
            self.now.streams[first + at] = Stream { buffer: of[at], stride: of[count + at],
                offset: of[2 * count + at] };
        }
    }

    /// A subresource is not read by a shader while it is drawn into: Direct3D sets a view of one as
    /// none, and takes it from the stages as its target is bound.
    fn set_targets(&mut self, w: &[u32]) {
        let count = (w[0] as usize).min(TARGETS);
        self.now.depth_target = w[1];
        self.now.targets = [0; TARGETS];
        for (target, &number) in self.now.targets.iter_mut().zip(&w[2..]).take(count) {
            *target = number;
        }
        self.now.target_count = count;
        for stage in 0..STAGES {
            for slot in 0..128 {
                let view = self.now.stage(stage).views[slot];
                if view != 0 && self.drawn_into(view) {
                    self.now.stage(stage).views[slot] = 0;
                    self.said.diverge("a shader resource bound as a target is unbound from the \
                        shader stages, as the runtime does");
                }
            }
        }
    }
    /// What a stage is bound that no record names: its shader, its constants, views or samplers, as
    /// a record has them.
    pub fn set_stage(&mut self, stage: usize, what: u32, w: &[u32]) {
        match what {
            0 => self.now.stage(stage).program = w[2],
            1 => set_constants(self.now.stage(stage), w),
            2 => self.set_views(stage, w),
            4 => {
                let (slots, all) = (w[1] as usize / 3, &w[2..]);
                let windows = all.get(slots..).unwrap_or(&[]);
                // One that is no whole sixteens, or told by half, drops the call.
                if all.len() != slots * 3 || windows.iter().any(|one| one % 16 != 0)
                    || windows[slots..].iter().any(|&count| count > WHOLE[1])
                {
                    return;
                }
                let bound = self.now.stage(stage);
                let place = w[0] as usize;
                let Some(buffers) = bound.constants.get_mut(place..place + slots) else { return };
                buffers.copy_from_slice(&all[..slots]);
                let (firsts, counts) = windows.split_at(slots);
                let parts = firsts.iter().zip(counts).map(|(&first, &count)| [first, count]);
                bound.windows[place..].iter_mut().zip(parts)
                    .for_each(|(one, part)| *one = part);
            }
            _ => set(&mut self.now.stage(stage).samplers, w),
        }
    }
    fn set_views(&mut self, stage: usize, w: &[u32]) {
        for (at, &view) in w[2..].iter().take(w[1] as usize).enumerate() {
            let hidden = view != 0 && (self.drawn_into(view) || self.is_written(stage, view));
            if hidden {
                self.said.diverge("a shader resource of a resource bound as a target is set as \
                    none, as the runtime forces it to");
            }
            if let Some(slot) = self.now.stage(stage).views.get_mut(w[0] as usize + at) {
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
        self.now.targets.iter().filter_map(|&one| self.target(one)).any(|one| meets(&one.of))
            || self.target(self.now.depth_target)
                .is_some_and(|one| one.read_only & kept == 0 && meets(&one.of))
    }

    // Its draws.

    fn program(&self, number: u32) -> Option<&Program> {
        match &self.objects[number as usize].object {
            Object::Program(program) => Some(program),
            _ => None,
        }
    }

    pub fn draw(&mut self, draw: Draw) {
        self.draw_from(draw, Source::Streams);
    }
    /// A draw of the program's streams, as many as it or the GPU knows.
    pub fn draw_from(&mut self, draw: Draw, source: Source) {
        let format = match self.now.index_format {
            WIDE_INDICES => IndexFormat::Uint32,
            SHORT_INDICES => IndexFormat::Uint16,
            _ => IndexFormat::None,
        };
        let width = if format == IndexFormat::Uint32 { 4 } else { 2 };
        if draw.indexed && self.now.index_offset % width != 0 {
            self.said.lose(&format!("a draw's indices begin at byte {}, inside an index of {}",
                self.now.index_offset, if width == 4 { "uint32" } else { "uint16" }));
            return;
        }
        let divides = self.divides();
        let last = if divides { self.now.domain.program } else { self.now.vertex.program };
        let Some(program) = self.program(self.now.geometry.program) else {
            self.draw_stage(&draw, format, last, source);
            return;
        };
        let own = program.geometry.is_ok();
        let dropped = program.out.as_ref().is_some_and(|out| out.drawn == u32::MAX);
        if !program.writes.is_empty() {
            lacks("a geometry shader that writes through views");
            return;
        }
        // It runs, and streams out, whether or not anything is drawn then. One that only streams
        // out what the vertex shader wrote is drawn as if there were none.
        let limit = if let Source::Indirect(counts) = &source { Some(counts) } else { None };
        let mut patches = None;
        let mut runs = true;
        if divides {
            let Some(of) = self.divisible(&draw, limit.map(|one| one.from)) else { return };
            runs = limit.is_none();
            if runs {
                patches = Some(self.divide(of, &draw, format, None));
            } else {
                self.said.lose("an indirect draw of patches through a geometry shader is not drawn: \
                    how many primitives it draws is on the GPU, and the passes before it are sized \
                    by it");
            }
        }
        if runs {
            self.through(&draw, format, limit, patches.as_ref(), &mut |device, draw, made| {
                if let (true, Some(made)) = (own, made) {
                    device.draw_stage(draw, format, made.drawn.program, Source::Made(made));
                }
            });
        }
        if !own && !dropped {
            self.draw_stage(&draw, format, last, source);
        }
    }
    /// A draw of what was last streamed into the first stream's buffer, as many as it has.
    pub fn draw_auto(&mut self) {
        let Some(counts) = self.streamed_counts() else { return };
        let draw = Draw { indexed: false, count: 0, first: 0, base: 0, instances: 1,
            first_instance: 0 };
        if let Some(program) = self.program(self.now.geometry.program) {
            let (own, drawn) = (program.geometry.is_ok(), program.out.as_ref().map(|out| out.drawn));
            self.said.lose("DrawAuto through a geometry shader is not drawn: how many primitives it \
                draws is on the GPU, and the passes before it are sized by it");
            if own || drawn == Some(u32::MAX) {
                return;
            }
        }
        let last = if self.divides() { self.now.domain.program } else { self.now.vertex.program };
        self.draw_stage(&draw, IndexFormat::None, last, Source::Counted(counts));
    }
    /// What the streams have counted until here, for a query of the host's.
    pub fn stream_counts(&mut self, number: u32) {
        let to = self.returns.buffer(STREAMED * 4, What::Streams(number), &mut self.frame);
        self.streams_read(to);
    }

    /// A draw of what one shader, the last before the rasterizer, writes of its source.
    fn draw_stage(&mut self, draw: &Draw, format: IndexFormat, last: u32, source: Source) {
        // That shader may send its primitives to a layer and a viewport: it is drawn once for each,
        // each keeping its own.
        let (mut positioned, mut layered, mut routed) = (true, false, false);
        if let Some(program) = self.program(last) {
            (positioned, layered, routed) = (program.positioned, program.layered, program.routed);
        }
        if !positioned {
            if self.now.pixel.program != 0 {
                self.said.diverge("a draw whose vertices carry no SV_Position is not rasterized, \
                    its pixel shader bound or not");
            }
            return;
        }
        let layers = if layered {
            self.now.targets.iter().chain([&self.now.depth_target])
                .filter_map(|&one| Some(self.target(one)?.of.layers.1)).max().unwrap_or(1)
        } else {
            1
        };
        let viewports = if routed { self.now.viewports.len().max(1) as u32 } else { 1 };
        for layer in 0..layers {
            for index in 0..viewports {
                self.rasterize(draw, format, source, (layers > 1).then_some((layer, layers)),
                    routed.then_some((index, viewports)));
            }
        }
    }

    /// What the draw samples: the clears that wait on it are made, and a write to come has its turn.
    pub fn ready_textures(&mut self, stages: &[usize]) {
        for &stage in stages {
            for at in 0.. {
                let program = self.now.stage(stage).program;
                let Object::Program(program) = &self.objects[program as usize].object else {
                    break;
                };
                let Some(texture) = program.textures.get(at) else { break };
                let slot = texture.slot as usize;
                let view = self.now.stage(stage).views.get(slot).copied().unwrap_or(0);
                if let Object::View(view) = self.objects[view as usize].object {
                    self.reach(view.from, &view.of, false, false);
                    self.frame.settle(view.of.texture, &mut self.said);
                    self.touch(view.from);
                }
            }
        }
    }

    fn rasterize(&mut self, draw: &Draw, format: IndexFormat, source: Source,
        layer: Option<(u32, u32)>, route: Option<(u32, u32)>)
    {
        let at = layer.map_or(0, |one| one.0);
        let mut colours = [None; TARGETS];
        for (colour, &number) in colours.iter_mut().zip(&self.now.targets[..self.now.target_count]) {
            *colour = self.layer(number, at);
        }
        let mut depth = self.layer(self.now.depth_target, at);
        if depth.is_none() && colours.iter().flatten().next().is_none() {
            colours[0] = self.blind_target();
        }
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
        let tests = match &self.objects[self.now.depth as usize].object {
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
        let Some(viewport) = self.now.viewports.get(index).copied()
            .filter(|one| one.size[0] > 0.0 && one.size[1] > 0.0) else { return };
        if self.program(self.now.vertex.program).is_none() {
            return;
        }
        let mut patches: Option<Patches> = None;
        if self.divides() && !matches!(source, Source::Made(_)) {
            let from = match source {
                Source::Indirect(counts) => Some(counts.from),
                Source::Counted(counts) => Some((counts, 0)),
                _ => None,
            };
            let Some(of) = self.divisible(draw, from) else { return };
            patches = Some(self.divide(of, draw, format, from));
        }
        let topology = match (&patches, source) {
            (Some(patches), _) => Some(patches.topology),
            (_, Source::Made(made)) => Some(made.topology),
            _ => self.now.topology.checked_sub(1).and_then(Topology::at),
        };
        let Some(topology) = topology else {
            self.said.lose(&format!("primitive topology {} cannot be drawn", self.now.topology));
            return;
        };
        let scissors = match &self.objects[self.now.raster as usize].object {
            Object::Raster(_, scissors) => *scissors,
            _ => false,
        };
        let scissor = self.now.scissors.get(index).copied();
        // A viewport past the rectangles set has an empty one.
        if scissors && route.is_some() && scissor.is_none() {
            return;
        }
        let scissor = scissor.filter(|_| scissors);

        let made = if let Source::Made(made) = source { Some(made) } else { None };
        // What a hull shader and the one before it read was ready ahead of their passes.
        self.ready_textures(match (&patches, made) {
            (Some(_), _) => &[DOMAIN_STAGE, 1],
            (_, Some(_)) => &[1],
            _ => &[0, 1],
        });
        self.ready_written(PIXEL);
        let early = self.early_depth(&mut depth);
        let writes = self.written_by(PIXEL);
        for target in colours.iter().flatten().chain(&depth) {
            self.reach(target.from, &target.of, true, false);
            self.touch(target.from);
        }
        // What the vertices are read by that a pass made, and where its words begin.
        let made_group = match (&patches, made) {
            (Some(patches), _) => Some((self.divided_group(patches), Some(patches.told.1))),
            (_, Some(made)) => Some((self.made_group(made.vertices), None)),
            _ => None,
        };
        let divided = patches.as_ref().map(|one| one.divided);
        let streamed = made.is_none() && patches.is_none();
        let pipeline = self.pipelines.of(&State {
            objects: &self.objects,
            vertex: if divided.is_some() { &self.now.domain } else { &self.now.vertex },
            pixel: &self.now.pixel,
            layout: self.now.layout,
            blending: self.now.blending,
            depth: self.now.depth,
            raster: self.now.raster,
            topology,
            strip: if draw.indexed && streamed { format } else { IndexFormat::None },
            streams: &self.now.streams,
            colours,
            over: depth.as_ref(),
            samples: sizing.samples,
            sample_mask: self.now.sample_mask,
            layer: layer.map(|(index, count)| Pass { index, count }),
            viewport: route.map(|(index, count)| Pass { index, count }),
            drawn: made.map(|made| made.drawn),
            divided,
            early: early.as_ref().map(|one| (one.0, one.1)),
            indirect: streamed && matches!(source, Source::Indirect(_)),
        }, &self.can, &mut self.groups, &mut self.frame, &mut self.said);
        let pipeline = match pipeline {
            Ok(pipeline) => pipeline,
            Err(why) => {
                self.said.lose(&format!("a draw was skipped: {why}"));
                return;
            }
        };
        // The streams the stage reads itself, each whole, and where its elements begin.
        let mut words = [0u32; 4 * (SLOTS + 1)];
        let mut buffers = [NONE; SLOTS];
        for (at, &slot) in pipeline.pulled.iter().enumerate() {
            let stream = self.now.streams[slot as usize];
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
        // What the GPU knows is brought where it reads it before the pass.
        let (mut laid, mut indirect) = (None, NONE);
        if let (true, Source::Indirect(counts)) = (streamed, &source) {
            indirect = self.indirect.take(counts, &mut self.frame);
            laid = (pulled > 0 || pipeline.based).then(|| indirect::tell(counts, &words[..all],
                &pipeline.instanced, pipeline.based, &mut self.frame));
        }
        if draw.indexed || made.is_some() {
            self.frame.no_longer(self.now.stencil);
        }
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
        self.frame.writing_pass(colours, depth.as_ref(), counts, &writes, &mut self.said);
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
        self.frame.stencil(self.now.stencil);
        self.frame.blend(&self.now.factor);

        let pulls = Pulls { words: &words[..all], buffers: &buffers[..pulled], laid,
            early: early.map_or(NONE, |one| one.2) };
        let first = if divided.is_some() { &self.now.domain } else { &self.now.vertex };
        for (slot, bound) in [first, &self.now.pixel].into_iter().enumerate() {
            self.groups.bind(slot, &pipeline.bindings[slot], bound, &pulls, &mut self.objects,
                &mut self.frame, &mut self.said);
        }
        if let Some((group, words)) = made_group {
            self.frame.group(2, group, words.as_slice());
        }

        for (at, of) in pipeline.streams.iter().enumerate() {
            let stream = self.now.streams[of.slot as usize];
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
        if let Some(made) = made {
            self.frame.indices(made.indices, IndexFormat::Uint32, 0, made.room);
        } else if draw.indexed && streamed {
            let Object::Buffer(buffer) = &mut self.objects[self.now.indices as usize].object else {
                self.said.lose("an indexed draw with no index buffer is skipped");
                return;
            };
            if format == IndexFormat::None || buffer.gpu == NONE {
                self.said.lose("an indexed draw with no index buffer is skipped");
                return;
            }
            buffer.touched = self.frame.number;
            let offset = self.now.index_offset.min(buffer.room);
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
            match source {
                _ if divided.is_some() => {
                    let counts = patches.as_ref().map_or(NONE, |one| one.counts);
                    commands.draw_indirect(false, counts, 0);
                }
                Source::Made(made) => commands.draw_indirect(true, made.counts.0, made.counts.1),
                Source::Counted(counts) => commands.draw_indirect(false, counts, 0),
                Source::Indirect(of) => commands.draw_indirect(of.indexed, indirect, 0),
                Source::Streams if draw.indexed => {
                    commands.draw_indexed(draw.count, draw.instances, draw.first, draw.base, 0);
                }
                Source::Streams => commands.draw(draw.count, draw.instances, draw.first, 0),
            }
            if counted.is_some() {
                commands.count_end();
            }
        });
        self.give_written(PIXEL);
    }

    /// A target for a draw that has none: Direct3D rasterizes it over the viewport for what its
    /// pixel shader writes through views, and a GPU draws into an image at the least, here into one
    /// by no channel.
    fn blind_target(&mut self) -> Option<Target> {
        let of = self.now.viewports.first().filter(|of| of.size[0] > 0.0 && of.size[1] > 0.0)?;
        let side = |at: usize| (-floor(-(of.corner[at] + of.size[at]))).clamp(1.0, 16384.0) as u32;
        let (width, height) = (side(0), side(1));
        if self.now.pixel.writes.iter().all(|&one| one == 0) {
            return None;
        }
        let blind = self.blind.take().filter(|one| one.width >= width && one.height >= height);
        let target = blind.unwrap_or_else(|| {
            let (numbers, before) = (&mut self.frame.numbers, self.blind_sides);
            let size = [width.max(before.0), height.max(before.1), 1];
            self.blind_sides = (size[0], size[1]);
            let texture = numbers.make(Kind::Texture, &Words::texture(&Texture {
                format: Format::R8Unorm, volume: false, size, levels: 1, samples: 1, usage: 16,
                views: &[] }));
            let image = numbers.make(Kind::View, &Words::view(&View { texture, format: Format::None,
                shape: ViewDimension::Two, levels: (0, 1), layers: (0, 1), aspect: Aspect::All }));
            Target { image, from: 0, format: Format::R8Unorm, width: size[0], height: size[1],
                samples: 1, slice: None, mask: 0, read_only: 0, of: Range { texture, memory: texture,
                    volume: false, levels: (0, 1), layers: (0, 1) } }
        });
        self.blind = Some(target);
        Some(target)
    }
    /// The test a pixel shader makes ahead of what it writes through views, where it asks for that:
    /// a GPU has none to ask for and may test after it, so the shader tests itself against the depth
    /// image, which is read only then. Its comparison, the samples, and the image as it is read.
    fn early_depth(&mut self, depth: &mut Option<Target>) -> Option<(&'static str, u32, Number)> {
        if !self.program(self.now.pixel.program)?.early {
            return None;
        }
        let over = depth.as_mut()?;
        let tests = match &self.objects[self.now.depth as usize].object {
            Object::Depth(depth) => depth,
            _ => &DEFAULT_DEPTH,
        };
        const COMPARES: [&str; 9] = ["", "", "<", "==", "<=", ">", "!=", ">=", ""];
        let compare = COMPARES.get(tests.compare as usize).filter(|one| !one.is_empty())?;
        if !tests.enabled {
            return None;
        }
        if tests.writes && over.read_only & READ_ONLY_DEPTH == 0 {
            self.said.diverge("a pixel shader that asks for early depth tests is tested after it runs: \
                what it writes through views is written by fragments the test rejects");
            return None;
        }
        let Object::Image(image) = &self.objects[over.from as usize].object else { return None };
        over.read_only |= READ_ONLY_DEPTH;
        let view = self.blits.level(image, crate::blits::Level { level: over.of.levels.0,
            layer: over.of.layers.0, format: Format::None, aspect: Aspect::Depth }, &mut self.frame);
        Some((compare, over.samples, view))
    }

    // Its frames.

    /// The frame is whole, and `show` of it is to be seen, or none. It goes to the GPU now, or as
    /// the last of what it waits for is there; what is called till then is of the next.
    pub fn finish(&mut self, show: Number) {
        self.leaving = 0;
        self.frame.end(&mut self.said);
        self.sweep();
        self.counts.resolve(&mut self.returns, &mut self.frame);
        self.frame.stand(show);
        self.go();
    }
    /// The same, and a back buffer is to be seen of it.
    pub fn present(&mut self, number: u32) {
        self.reach(number, &Range::one(0, 0), false, false);
        let show = match &self.objects[number as usize].object {
            Object::Image(image) => self.shown.of(image, (&mut self.blits, &mut self.pipelines,
                &mut self.groups, &mut self.frame), &mut self.said),
            _ => NONE,
        };
        self.finish(show);
    }
    /// The bytes of a buffer asked for are there, or never will be.
    pub fn read(&mut self, buffer: Number, whether: bool) {
        self.returns.came(buffer, whether);
        self.go();
    }
    /// A pipeline asked for is there, or never will be.
    pub fn compiled(&mut self, number: Number, made: bool) {
        self.pipelines.compiled(number, made, &mut self.frame);
        self.go();
    }
    /// The frames whose turn it is, and what came back between them, each in the order of the calls.
    fn go(&mut self) {
        loop {
            while self.frame.ready(|number| self.pipelines.asked(number),
                |frame| self.returns.comes_before(frame))
            {
                self.run();
            }
            let Some(one) = self.returns.next(self.frame.first_to_read()) else { return };
            self.give(one);
        }
    }
    fn run(&mut self) {
        let refused = |number| self.pipelines.refused(number);
        let Some((number, show, gone)) = self.frame.run(refused) else { return };
        for one in self.returns.of_frame(number) {
            if let What::Counts(draws) = &mut one.what {
                self.counts.drop_refused(draws, refused);
            }
        }
        self.returns.ask(number);
        self.groups.forget(&gone, &mut self.frame);
        if show != NONE {
            show_image(show);
        }
    }
    /// What came back, to who asked for it.
    fn give(&mut self, mut one: Returned) {
        let came = one.came == Some(true);
        match &one.what {
            What::Counts(draws) => self.counts.answered(draws, &one.bytes, came, &mut self.said),
            What::Divided(had) => {
                let had = *had;
                if came {
                    self.divided(had, &one.bytes);
                }
            }
            What::Streams(number) => {
                let words = core::array::from_fn(|at| {
                    u32::from_le_bytes(core::array::from_fn(|byte| one.bytes[at * 4 + byte]))
                });
                self.streamed.insert(*number, came.then_some(words));
            }
            What::Landing(landing) => {
                let held = &mut self.objects[landing.number as usize];
                // Where one let go of lay is somebody else's.
                if let (true, Object::Staged(staged)) = (held.serial == landing.serial,
                    &mut held.object)
                {
                    staged.waits -= 1;
                    if came {
                        landing.land(&mut one.bytes);
                    } else {
                        self.said.lose("a read back that did not arrive leaves the staging \
                            resource as it was");
                    }
                }
            }
        }
        self.returns.spare(one);
    }
}

/// What an object is a view of.
fn seen_by(object: &Object) -> Option<u32> {
    match object {
        Object::View(view) => Some(view.from),
        Object::Target(target, _) => Some(target.from),
        Object::BufferView(view) => Some(view.buffer),
        Object::Written(one) => Some(one.from),
        _ => None,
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

/// Where a call's arguments name objects, and where more of them follow, as many as it says; none for
/// a slot no call has.
fn names_at(slot: u32, w: &[u32]) -> Option<[core::ops::Range<usize>; 2]> {
    let word = |at: usize| w.get(at).copied().unwrap_or(0) as usize;
    Some(match slot {
        call::VERTEX_PROGRAM | call::PIXEL_PROGRAM | call::GEOMETRY_PROGRAM | call::LAYOUT
            | call::RASTER | call::INDICES | call::BLENDING | call::DEPTH | call::CLEAR_COLOUR
            | call::CLEAR_DEPTH | call::UPDATE | call::UNMAP => [0..1, 0..0],
        call::VERTEX_CONSTANTS | call::PIXEL_CONSTANTS | call::GEOMETRY_CONSTANTS
            | call::VERTEX_VIEWS | call::PIXEL_VIEWS | call::GEOMETRY_VIEWS
            | call::VERTEX_SAMPLERS | call::PIXEL_SAMPLERS | call::GEOMETRY_SAMPLERS
            | call::STREAMS => [0..0, 2..2 + word(1)],
        call::TARGETS => [1..2, 2..2 + word(0)],
        call::DRAW | call::DRAW_INDEXED | call::DRAW_INSTANCED | call::DRAW_INDEXED_INSTANCED
            | call::TOPOLOGY | call::VIEWPORTS | call::SCISSORS | call::FLOAT_VIEWPORTS => {
            [0..0, 0..0]
        }
        _ => return None,
    })
}
/// A ring's records given the numbers of the objects they name, in the order they name them; each
/// call is counted by its slot. How many there were to the end, or to what is no record.
pub fn name_objects(mut records: &mut [u32], objects: &[u32], calls: &mut [u32; 128]) -> u32 {
    let (mut next, mut count) = (objects.iter(), 0);
    while let [slot, bytes, ..] = *records {
        let length = (bytes as usize / 4).min(records.len());
        if length < 2 {
            break;
        }
        let (record, rest) = records.split_at_mut(length);
        let Some(names) = names_at(slot, &record[2..]) else { break };
        for at in names.into_iter().flatten() {
            let number = next.next().copied().unwrap_or(0);
            if let Some(word) = record.get_mut(2 + at) {
                *word = number;
            }
        }
        calls[slot as usize] += 1;
        count += 1;
        records = rest;
    }
    count
}

fn floats<const N: usize>(words: &[u32]) -> [f32; N] {
    core::array::from_fn(|at| f32::from_bits(words.get(at).copied().unwrap_or(0)))
}

/// Constant buffers, each seen whole until it is said otherwise.
fn set_constants(bound: &mut Bound, w: &[u32]) {
    set(&mut bound.constants, w);
    bound.windows.iter_mut().skip(w[0] as usize).take(w[1] as usize).for_each(|one| *one = WHOLE);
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

