/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Bytes and texels into a program's resources and from one into another, each in its turn among
//! the draws: by the GPU, out of the program's memory and back into it.
use crate::blits::{Level, Way};
use crate::device::{Device, Held};
use crate::objects::{Object, Range};
use crate::returns::What;
use crate::said::{cannot, lacks};
use crate::passes::{Given, BYTES};
use crate::staged::{Bytes, From, Landing, Lines, Staged};
use crate::table::*;
use crate::texels::Made;
use crate::textures::{self, Kept, Part};
use alloc::format;
use alloc::vec::Vec;

/// D3D10_MAP_WRITE_NO_OVERWRITE.
const WRITE_NO_OVERWRITE: u32 = 5;
/// The most spans of a resource's writes told apart: more are told as fewer.
const SPANS: usize = 16;

#[link(wasm_import_module = "host")]
extern "C" {
    /// The program's writes at `place` since the last look: how many spans, whole grains of so many
    /// bytes, from and to. The first look is of all of it. From the span `first` on, of the last
    /// look where that is none of the first.
    fn guest_writes(place: f64, bytes: u32, first: u32, spans: *mut u32, most: u32, grain: u32)
        -> u32;
}
/// The bytes taken at a time: no more of what a program gives is ever held here.
const PIECE: u32 = 1 << 20;

/// The registers a constant buffer has at the most, in bytes.
const MOST_CONSTANTS: u32 = 4096 * 16;

impl Device {
    /// A buffer the program wrote into in its own memory, at `place`: what it wrote there since it
    /// was last asked.
    /// Of zero, where it was last.
    pub fn unmap(&mut self, number: u32, place: u64, how: u32) {
        let Some(Held { object: Object::Buffer(buffer), .. }) =
            self.objects.get_mut(number as usize) else { return };
        if place != 0 {
            buffer.place = place;
        }
        let (place, size) = (buffer.place, buffer.size);
        // One that overwrites nothing in use needs no turn among the draws. A DISCARD of a part keeps
        // the rest, as one of the whole has none (decision A52).
        let ahead = how == WRITE_NO_OVERWRITE;
        self.written(place, size, 4, |device, from, bytes, count| {
            device.put(number, from, bytes, count, ahead);
        });
    }
    /// The same of a subresource of a texture, whose first and last rows it may have written some
    /// blocks of: the rest of a row may be on a page that is not here.
    pub fn unmap_texture(&mut self, number: u32, subresource: u32, place: u64) {
        let Some(Held { object: Object::Image(image), .. }) =
            self.objects.get(number as usize) else { return };
        let Some(all) = textures::part(image, subresource, None) else { return };
        let (pitch, rows) = image.rows(all.level);
        let (edge, block) = (image.kept.edge, image.kept.bytes);
        self.written(place, pitch * rows * all.size[2], block, |device, mut from, _, count| {
            let end = from + count;
            while from < end {
                let (row, x) = (from / pitch, from % pitch);
                let (z, y) = (row / rows, row % rows);
                let (lines, bytes) = if x == 0 && end - from >= pitch {
                    ((rows - y).min((end - from) / pitch), pitch)
                } else {
                    (1, (pitch - x).min(end - from))
                };
                let left = x / block * edge;
                let wide = if x + bytes == pitch { all.size[0] - left } else {
                    bytes / block * edge
                };
                let part = Part { level: all.level, corner: [left, y * edge, all.corner[2] + z],
                    size: [wide, lines * edge, 1] };
                device.put_texels(number, &part, [pitch, 0], Bytes::Memory(place + from as u64),
                    (lines - 1) * pitch + bytes);
                from += (lines - 1) * pitch + bytes;
            }
        });
    }
    /// Each span of what the program wrote at a place, where it begins among the bytes there.
    fn written(&mut self, place: u64, bytes: u32, grain: u32,
        mut put: impl FnMut(&mut Self, u32, Bytes, u32))
    {
        // All of them before the first is put: nothing between two is the program's to read, as its
        // pages may be on a disk.
        let mut spans = core::mem::take(&mut self.spans);
        spans.clear();
        loop {
            let (first, mut some) = (spans.len(), [[0; 2]; SPANS]);
            let count = unsafe { guest_writes(place as f64, bytes, first as u32,
                some.as_mut_ptr().cast(), SPANS as u32, grain) } as usize;
            spans.extend_from_slice(&some[..count]);
            if count < SPANS {
                break;
            }
        }
        for &[from, to] in &spans {
            put(self, from, Bytes::Memory(place + from as u64), to - from);
        }
        self.spans = spans;
    }

    /// A program's bytes into a buffer, in their turn among its draws.
    pub fn update(&mut self, number: u32, offset: u32, bytes: Bytes, count: u32) {
        self.put(number, offset, bytes, count, false);
    }
    fn put(&mut self, number: u32, offset: u32, bytes: Bytes, count: u32, ahead: bool) {
        let Object::Buffer(buffer) = &mut self.objects[number as usize].object else { return };
        let count = count.min(buffer.size.saturating_sub(offset));
        if count == 0 {
            return;
        }
        if buffer.constant && offset == 0 && count == buffer.size && buffer.gpu != NONE {
            // All of it is the program's again.
            self.frame.rest(core::mem::replace(&mut buffer.gpu, NONE), buffer.room);
        }
        if buffer.is_laid() {
            bytes.read(0, &mut buffer.kept[offset as usize..][..count as usize]);
            buffer.laid.frame = 0;
            self.frame.changes = self.frame.changes.wrapping_add(1);
            buffer.change = self.frame.changes;
            return;
        }
        buffer.counted.retain(|&(at, _)| at + 4 <= offset || at >= offset + count);
        if !buffer.kept.is_empty() {
            bytes.read(0, &mut buffer.kept[offset as usize..][..count as usize]);
        }
        // A queue takes whole words. Past a buffer's end there is nobody's byte.
        let ends = offset + count == buffer.size;
        let whole = offset % 4 == 0 && (count % 4 == 0 || ends);
        // A draw of the frame reads it as it was.
        // What draws use none of may go ahead of them, but not of what their frame writes there.
        let after = !whole || self.frame.holds(if ahead { buffer.written } else { buffer.touched });
        let anew = after && offset == 0 && ends;
        if anew {
            self.frame.rest(buffer.gpu, buffer.room);
            buffer.gpu = self.frame.buffer(buffer.room);
            (buffer.touched, buffer.written) = (0, 0);
        } else if after {
            self.rename_indices(number);
        }
        if after && !anew {
            self.write(number);
        }
        let Object::Buffer(buffer) = &self.objects[number as usize].object else { return };
        let gpu = buffer.gpu;
        for at in (0..count).step_by(PIECE as usize) {
            let part = PIECE.min(count - at);
            self.taken.clear();
            self.taken.resize(part.next_multiple_of(4) as usize, 0);
            bytes.read(at, &mut self.taken[..part as usize]);
            if !whole {
                let staged = self.frame.stage(&self.taken);
                self.merge(staged, (gpu, offset + at), part);
            } else if after && !anew {
                self.frame.write_after(gpu, offset + at, &self.taken);
            } else {
                write_buffer(gpu, offset + at, &self.taken);
            }
        }
    }

    /// The same few bytes again and again over a part of a buffer, in their turn.
    pub fn fill(&mut self, number: u32, offset: u32, few: &[u8], count: u32) {
        let Object::Buffer(buffer) = &mut self.objects[number as usize].object else { return };
        let count = count.min(buffer.size.saturating_sub(offset));
        if few.iter().any(|&one| one != 0) || (offset | count) % 4 != 0 || buffer.gpu == NONE {
            self.put(number, offset, Bytes::Again(few), count, false);
            return;
        }
        let gpu = buffer.gpu;
        self.write_unknown(number);
        self.frame.clear_buffer(gpu, offset, count);
    }

    /// A program's texels into a subresource of a texture, or a box of it, in their turn among its
    /// draws. `pitches`: the bytes from a row to the next, and from a slice.
    pub fn update_texture(&mut self, number: u32, subresource: u32, area: Option<[u32; 6]>,
        pitches: [u32; 2], bytes: Bytes, count: u32)
    {
        let Object::Image(image) = &self.objects[number as usize].object else { return };
        if let Some(part) = textures::part(image, subresource, area) {
            self.put_texels(number, &part, pitches, bytes, count);
        }
    }
    pub fn put_texels(&mut self, number: u32, part: &Part, [pitch, slice]: [u32; 2], bytes: Bytes,
        count: u32)
    {
        self.reach_part(number, part, true);
        let Object::Image(image) = &mut self.objects[number as usize].object else { return };
        if image.samples > 1 {
            self.said.lose("bytes a program gives a multisampled texture are not uploaded: a GPU \
                writes one only by drawing");
            return;
        }
        if image.kept.depth() {
            let mut all = alloc::vec![0; count as usize];
            bytes.read(0, &mut all);
            self.depths.draw(image, part, pitch, &all, (&mut self.blits, &mut self.pipelines,
                &mut self.groups, &mut self.frame), &mut self.said);
            self.touch(number);
            return;
        }
        let Kept { bytes: block, held, edge, made, .. } = image.kept;
        let row = part.size[0] / edge * block;
        // A row of blocks kept as texels is four of them.
        let tall = made.rows();
        let own = part.size[0] / (edge / tall) * held;
        let lines = part.size[1] / edge;
        let all = image.own_size(part);
        let frame = &mut self.frame;
        if frame.clears(image.serial) {
            frame.settle(image.serial, &mut self.said);
            image.touched = frame.number;
        }
        // In its turn, it is of this frame from here on, and not of the one that had it in use.
        let after = frame.holds(image.touched);
        if after {
            image.touched = frame.number;
        }
        // Rows closer than they are long, or apart by no whole block, a queue takes only gathered,
        // and so are those kept as something else.
        let gathered = pitch < row || pitch % block != 0 || made != Made::AsTheyAre;
        let run = (PIECE / pitch.max(row).max(own * tall)).max(1);
        let mut packed = Vec::new();
        for z in 0..part.size[2] {
            // Bytes the program did not give are nobody's: what would read them is not sent.
            let Some(left) = count.checked_sub(z * slice) else { return };
            if left < pitch * (lines - 1) + row {
                self.said.lose("UpdateSubresource of fewer bytes than its rows have");
                return;
            }
            for line in (0..lines).step_by(run as usize) {
                let lines = run.min(lines - line);
                self.taken.clear();
                self.taken.resize((pitch * (lines - 1) + row) as usize, 0);
                bytes.read(z * slice + line * pitch, &mut self.taken);
                let (from, pitch) = if gathered {
                    packed.clear();
                    for line in 0..lines {
                        made.keep(&self.taken[(line * pitch) as usize..][..row as usize], &mut packed);
                    }
                    (&packed[..], own)
                } else {
                    (&self.taken[..], pitch)
                };
                let to = Place { texture: image.gpu, level: part.level, x: part.corner[0],
                    y: part.corner[1] + line * edge, z: part.corner[2] + z, aspect: Aspect::All };
                let size = [all[0], (lines * edge).min(all[1] - line * edge), 1];
                let rows = Rows { offset: 0, bytes: pitch, rows: size[1].div_ceil(edge / tall) };
                if after {
                    frame.write_texels_after(&to, size, (held, edge / tall), &rows, from);
                } else {
                    write_texels(&to, &rows, size, from);
                }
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

    /// Constants the GPU is to write have a buffer of theirs there, with room past their end for as
    /// many as a shader may declare: zeros.
    fn lay_on_gpu(&mut self, number: u32) {
        let Object::Buffer(buffer) = &mut self.objects[number as usize].object else { return };
        if !buffer.is_laid() {
            return;
        }
        buffer.room = buffer.size.next_multiple_of(16) + MOST_CONSTANTS;
        buffer.gpu = self.frame.buffer(buffer.room);
        self.frame.clear_buffer(buffer.gpu, 0, buffer.room);
        self.taken.clear();
        self.taken.extend_from_slice(&buffer.kept);
        self.taken.resize(buffer.kept.len().next_multiple_of(4), 0);
        self.frame.write_after(buffer.gpu, 0, &self.taken);
    }

    /// The GPU alone knows what a buffer holds from here on.
    pub fn write_unknown(&mut self, number: u32) {
        if let Object::Buffer(buffer) = &mut self.objects[number as usize].object {
            buffer.write_unknown(self.frame.number);
        }
    }
    /// A buffer a command of the frame writes into.
    pub fn write(&mut self, number: u32) {
        if let Object::Buffer(buffer) = &mut self.objects[number as usize].object {
            (buffer.touched, buffer.written) = (self.frame.number, self.frame.number);
        }
    }
    /// A texture or a buffer a command of the frame names.
    pub fn touch(&mut self, number: u32) {
        match &mut self.objects[number as usize].object {
            Object::Image(image) => image.touched = self.frame.number,
            Object::Buffer(buffer) => buffer.touched = self.frame.number,
            _ => (),
        }
    }

    /// A part of a subresource into another, in its turn among the draws.
    pub fn copy(&mut self, from: (u32, u32, Option<[u32; 6]>), to: (u32, u32, [u32; 3])) {
        if let (Object::Image(source), Object::Image(image)) = (&self.objects[from.0 as usize].object,
            &self.objects[to.0 as usize].object)
        {
            // What a depth of sixteen bits is copied into is read as R16_UNORM, as the depth is.
            if source.kept.format == Format::Depth16 && image.asked == 53 && !image.kept.depth() {
                self.seen_as(to.0, 56);
            }
        }
        let (source, image) = match (&self.objects[from.0 as usize].object,
            &self.objects[to.0 as usize].object)
        {
            (Object::Buffer(_), _) | (_, Object::Buffer(_)) => {
                let (left, right) = from.2.map_or((0, u32::MAX), |area| (area[0], area[3]));
                self.copy_bytes(from.0, left, right, to.0, to.2[0]);
                return;
            }
            (Object::Staged(source), Object::Staged(staged)) => {
                if let Some(copied) = textures::copied((&source.shape, from.1, from.2),
                    (&staged.shape, to.1, to.2))
                {
                    self.stage_staged((from.0, &copied.from), (to.0, &copied.to));
                }
                return;
            }
            (Object::Image(source), Object::Staged(staged)) => {
                if let Some(copied) = textures::copied((source, from.1, from.2),
                    (&staged.shape, to.1, to.2))
                {
                    self.bring((from.0, &copied.from), (to.0, &copied.to));
                }
                return;
            }
            (Object::Staged(source), Object::Image(image)) => {
                if let Some(copied) = textures::copied((&source.shape, from.1, from.2),
                    (image, to.1, to.2))
                {
                    let lines = source.lines(&copied.from);
                    if source.waits > 0 {
                        self.fill_texels(from.0, lines, to.0, &copied.to);
                        return;
                    }
                    self.put_texels(to.0, &copied.to, [lines.pitch, lines.slice],
                        Bytes::Memory(lines.place), lines.reach());
                }
                return;
            }
            (Object::Image(source), Object::Image(image)) => (source, image),
            _ => return,
        };
        let Some(copied) = textures::copied((source, from.1, from.2), (image, to.1, to.2)) else {
            return;
        };
        self.reach_part(from.0, &copied.from, false);
        self.reach_part(to.0, &copied.to, true);
        let (Object::Image(source), Object::Image(image)) = (&self.objects[from.0 as usize].object,
            &self.objects[to.0 as usize].object) else { return };
        let place = |image: &textures::Image, part: &textures::Part| Place { texture: image.gpu,
            level: part.level, x: part.corner[0], y: part.corner[1], z: part.corner[2],
            aspect: Aspect::All };
        let (source_place, place) = (place(source, &copied.from), place(image, &copied.to));
        let [width, height, _] = copied.from.size;
        // Of blocks kept as texels, as many as both levels have.
        let (kept, one, other) = (source.kept, source.own_size(&copied.from),
            image.own_size(&copied.to));
        let size = [one[0].min(other[0]), one[1].min(other[1]), one[2]];
        for serial in [source.serial, image.serial] {
            self.frame.settle(serial, &mut self.said);
        }
        let (from_number, to_number) = (from.0, to.0);
        if kept.depth() && !image.kept.depth() && !image.carried() {
            // Kept as wider floats, it is given the depth as one.
            let level = |part: &Part, format, aspect| Level { level: part.level,
                layer: part.corner[2], format, aspect };
            let from = (source, level(&copied.from, kept.format, Aspect::Depth));
            let to = (image, level(&copied.to, image.kept.format, Aspect::All));
            self.blits.draw_apart(Way::Copy, from, to, &mut self.resolved,
                (&mut self.pipelines, &mut self.groups, &mut self.frame), &mut self.said);
            self.touch(from_number);
            self.touch(to_number);
            return;
        }
        if kept.made != image.kept.made {
            lacks(&format!("a copy between textures whose texels are kept in other ways: from {} to \
                {}; {} to {}", source.shape, image.shape, source.sides(), image.sides()));
            return;
        }
        if kept.depth() != image.kept.depth() {
            let tools = (&mut self.blits, &mut self.pipelines, &mut self.groups, &mut self.frame);
            if kept.depth() {
                let (words, room, row) = self.depths.read(source, &copied.from, true, tools,
                    &mut self.said);
                let rows = Rows { offset: 0, bytes: row, rows: height };
                self.frame.write_image(words, &rows, &place, size);
                self.frame.rest(words, room);
            } else {
                self.depths.copy((source, &source_place), (image, &copied.to), tools,
                    &mut self.said);
            }
        } else if copied.alike {
            self.frame.copy_image(&source_place, &place, size);
        } else {
            self.frame.copy_bytes(&source_place, &place,
                (width / kept.edge * kept.held, height / kept.edge),
                [copied.from.size, copied.to.size]);
        }
        self.touch(from.0);
        self.touch(to.0);
    }
    /// The same of a part of a texture, as `reach`.
    fn reach_part(&mut self, number: u32, part: &Part, writes: bool) {
        let Object::Image(image) = &self.objects[number as usize].object else { return };
        let all = [image.side(part.level, 0), image.side(part.level, 1), image.depth(part.level)];
        let whole = (0..3).all(|at| part.size[at] >= all[at]);
        self.reach(number, &Range::one(part.level, part.corner[2]), writes, writes && whole);
    }
    pub fn copy_all(&mut self, to: u32, from: u32) {
        let count = match &self.objects[from as usize].object {
            Object::Image(image) => image.subresources(),
            Object::Staged(staged) => staged.shape.subresources(),
            _ => 1,
        };
        for at in 0..count {
            self.copy((from, at, None), (to, at, [0; 3]));
        }
    }
    /// A buffer's bytes from one place to another into a buffer, as far as both have them.
    fn copy_bytes(&mut self, from: u32, left: u32, right: u32, to: u32, offset: u32) {
        let (source, buffer) = (&self.objects[from as usize].object,
            &self.objects[to as usize].object);
        let (Some(all), Some(room)) = (size_of(source), size_of(buffer)) else { return };
        let bytes = right.min(all).saturating_sub(left).min(room.saturating_sub(offset));
        if bytes == 0 {
            return;
        }
        let at = |at: u32| Part { level: 0, corner: [at, 0, 0], size: [bytes, 1, 1] };
        let (source, buffer) = match (source, buffer) {
            (Object::Staged(_), Object::Staged(_)) => {
                self.stage_staged((from, &at(left)), (to, &at(offset)));
                return;
            }
            (Object::Staged(source), _) if source.waits > 0 => {
                let lines = source.lines(&at(left));
                self.fill_bytes(from, lines, to, offset);
                return;
            }
            (Object::Staged(source), _) => {
                let lines = source.lines(&at(left));
                self.put(to, offset, Bytes::Memory(lines.place), lines.row, false);
                return;
            }
            (Object::Buffer(source), Object::Staged(_)) if !source.is_laid() => {
                // A copy is of whole words, and there are some past the buffer's end.
                let skip = left % 4;
                let gpu = source.gpu;
                let from_bytes = From::Bytes { skip, pitch: bytes, made: Made::AsTheyAre };
                let words = (skip + bytes).next_multiple_of(4);
                let buffer = self.landing(to, &at(offset), words, from_bytes);
                self.frame.copy_part((gpu, left - skip), (buffer, 0), words);
                self.touch(from);
                return;
            }
            (Object::Buffer(source), Object::Staged(_)) => {
                let held = source.kept[left as usize..][..bytes as usize].to_vec();
                self.stage(to, &at(offset), held);
                return;
            }
            (Object::Buffer(source), Object::Buffer(buffer)) => (source, buffer),
            _ => return,
        };
        if source.is_laid() {
            let held = source.kept[left as usize..][..bytes as usize].to_vec();
            self.update(to, offset, Bytes::Here(&held), bytes);
            return;
        }
        // Past a buffer's end there is nobody's byte.
        let ends = offset + bytes == buffer.size;
        let whole = (left | offset) % 4 == 0 && (bytes % 4 == 0 || ends);
        let source = (source.gpu, left);
        self.touch(from);
        self.rename_indices(to);
        self.lay_on_gpu(to);
        let Object::Buffer(buffer) = &mut self.objects[to as usize].object else { return };
        buffer.write_unknown(self.frame.number);
        let into = (buffer.gpu, offset);
        if whole {
            self.frame.copy_part(source, into, bytes.next_multiple_of(4));
        } else {
            self.merge(source, into, bytes);
        }
    }
    /// A count the GPU has, `most` at the most, into a buffer or a staged one, as far as that has
    /// room.
    pub fn copy_word(&mut self, from: Number, to: u32, offset: u32, most: u32) {
        let Some(room) = size_of(&self.objects[to as usize].object) else { return };
        let bytes = room.saturating_sub(offset).min(4);
        if bytes == 0 {
            return;
        }
        if let Object::Staged(_) = &self.objects[to as usize].object {
            let part = Part { level: 0, corner: [offset, 0, 0], size: [bytes, 1, 1] };
            let buffer = self.landing(to, &part, 4, From::Bytes { skip: 0, pitch: bytes,
                made: Made::AsTheyAre });
            self.frame.copy_part((from, 0), (buffer, 0), 4);
            return;
        }
        self.rename_indices(to);
        self.lay_on_gpu(to);
        let Object::Buffer(buffer) = &mut self.objects[to as usize].object else { return };
        let into = (buffer.gpu, offset);
        (buffer.touched, buffer.written) = (self.frame.number, self.frame.number);
        buffer.known = false;
        buffer.counted.retain(|one| one.0 != offset);
        buffer.counted.push((offset, most));
        if offset % 4 == 0 {
            self.frame.copy_part((from, 0), into, 4);
        } else {
            self.merge((from, 0), into, bytes);
        }
    }
    /// Any bytes of one buffer into another, after what was drawn, and none beside them: a GPU
    /// copies whole words alone.
    fn merge(&mut self, from: (Number, u32), to: (Number, u32), bytes: u32) {
        const RUN: u32 = 65535 * 64;
        let key = self.fixed_pass(&[BYTES], &[Given::Read, Given::Written, Given::Words], || {
            include_str!("helpers/copyBytes.wgsl").into()
        });
        let words = (to.1 % 4 + bytes).div_ceil(4);
        for first in (0..words).step_by(RUN as usize) {
            self.pass(&key, 0, &[from.0, to.0], &[from.1, to.1, bytes, first],
                RUN.min(words - first).div_ceil(64));
        }
    }

    /// The levels below a view's first, each out of the one above.
    pub fn make_levels(&mut self, view: u32) {
        let Object::View(view) = self.objects[view as usize].object else { return };
        let Object::Image(image) = &self.objects[view.from as usize].object else {
            return;
        };
        let format = image.kept.format;
        let filtered = textures::filtered(format);
        if textures::whole(format) || image.kept.depth() || (image.volume && !filtered) {
            self.said.lose(&format!("GenerateMips on a {} texture{} makes none",
                Format::NAMES[format as usize], if image.volume { " of a volume" } else { "" }));
            return;
        }
        if !image.drawn {
            lacks(&format!("levels made of a texture that is no target, {}; {}", image.shape,
                image.sides()));
            return;
        }
        let (first, count) = view.of.layers;
        let (top, levels) = view.of.levels;
        self.reach(view.from, &Range { levels: (top, 1), ..view.of }, false, false);
        self.reach(view.from, &Range { levels: (top + 1, levels - 1), ..view.of }, true, true);
        let Object::Image(image) = &self.objects[view.from as usize].object else { return };
        self.frame.settle(image.serial, &mut self.said);
        let way = if image.volume { Way::MipOfVolume } else if filtered { Way::Mip }
            else { Way::MipOfTexels };
        for layer in first..first + count {
            for level in top + 1..top + levels {
                self.blits.draw(way, (image, Level { level: level - 1, layer, format,
                        aspect: Aspect::All }),
                    (image, Level { level, layer, format, aspect: Aspect::All }),
                    (&mut self.pipelines, &mut self.groups, &mut self.frame), &mut self.said);
            }
        }
        self.touch(view.from);
    }
    /// The samples of each pixel made one, as the format given.
    pub fn resolve(&mut self, from: (u32, u32), to: (u32, u32), format: u32) {
        let (Object::Image(source), Object::Image(image)) = (&self.objects[from.0 as usize].object,
            &self.objects[to.0 as usize].object) else { return };
        let format = textures::seen(source, format, &self.can).0;
        if format == Format::None || textures::whole(format)
            || !textures::drawn_into(image.kept.format, &self.can)
        {
            self.said.lose(&format!("a resolve as {} is not made", Format::NAMES[format as usize]));
            return;
        }
        let [level, layer] = [to.1 % image.levels, to.1 / image.levels];
        self.reach(to.0, &Range::one(level, layer), true, true);
        let (Object::Image(source), Object::Image(image)) = (&self.objects[from.0 as usize].object,
            &self.objects[to.0 as usize].object) else { return };
        for serial in [source.serial, image.serial] {
            self.frame.settle(serial, &mut self.said);
        }
        self.blits.draw_apart(Way::Resolve, (source, Level { level: 0, layer: from.1 / source.levels,
            format, aspect: Aspect::All }), (image, Level { level, layer, format,
            aspect: Aspect::All }), &mut self.resolved,
            (&mut self.pipelines, &mut self.groups, &mut self.frame), &mut self.said);
        self.touch(from.0);
        self.touch(to.0);
    }

    // What the program reads.

    /// Bytes of this frame's to come into a part of a staged resource: the buffer they go by way
    /// of.
    fn landing(&mut self, number: u32, part: &Part, bytes: u32, from: From) -> Number {
        let landing = self.turn(number, part, from);
        self.returns.buffer(bytes, What::Landing(landing), &mut self.frame)
    }
    /// A part of a staged resource that has bytes on their way from here on.
    fn turn(&mut self, number: u32, part: &Part, from: From) -> Landing {
        let held = &mut self.objects[number as usize];
        let Object::Staged(staged) = &mut held.object else { cannot("a landing in no memory") };
        staged.waits += 1;
        staged.frame = self.frame.number;
        Landing { number, serial: held.serial, to: staged.lines(part), from }
    }
    /// Packed bytes into a part of a staged resource, after what is on its way there.
    fn stage(&mut self, number: u32, part: &Part, bytes: Vec<u8>) {
        let Object::Staged(staged) = &self.objects[number as usize].object else { return };
        let to = staged.lines(part);
        if staged.waits == 0 {
            to.store(&bytes);
            return;
        }
        let landing = self.turn(number, part, From::Bytes { skip: 0, pitch: to.row, made: Made::AsTheyAre });
        self.returns.behind(bytes, What::Landing(landing), self.frame.number);
    }
    fn stage_staged(&mut self, from: (u32, &Part), to: (u32, &Part)) {
        let Object::Staged(source) = &self.objects[from.0 as usize].object else { return };
        let lines = source.lines(from.1);
        if source.waits == 0 {
            self.stage(to.0, to.1, lines.read());
            return;
        }
        // The program writes nothing there before what is on its way has come.
        let landing = self.turn(to.0, to.1, From::Memory(lines));
        self.returns.behind(Vec::new(), What::Landing(landing), self.frame.number);
    }
    /// A part of a texture into the program's memory, once the frame is drawn.
    fn bring(&mut self, from: (u32, &Part), to: (u32, &Part)) {
        self.reach_part(from.0, from.1, false);
        let Object::Image(image) = &self.objects[from.0 as usize].object else { return };
        let Kept { held, edge, made, .. } = image.kept;
        if let Made::Blocks { .. } = made {
            lacks(&format!("blocks this GPU keeps as texels read back, of {}; {}", image.shape,
                image.sides()));
            return;
        }
        let Part { level, corner: [x, y, z], size } = *from.1;
        if image.kept.depth() {
            let (words, room, pitch) = self.depths.read(image, from.1, false, (&mut self.blits,
                &mut self.pipelines, &mut self.groups, &mut self.frame), &mut self.said);
            let bytes = (pitch * size[1]).next_multiple_of(4);
            let buffer = self.landing(to.0, to.1, bytes, From::Bytes { skip: 0, pitch, made });
            self.frame.copy_part((words, 0), (buffer, 0), bytes);
            self.frame.rest(words, room);
            self.touch(from.0);
            return;
        }
        let place = Place { texture: image.gpu, level, x, y, z, aspect: Aspect::All };
        self.frame.settle(image.serial, &mut self.said);
        let pitch = (size[0] / edge * held).next_multiple_of(256);
        let rows = Rows { offset: 0, bytes: pitch, rows: size[1] / edge };
        let buffer = self.landing(to.0, to.1, pitch * rows.rows * size[2],
            From::Bytes { skip: 0, pitch, made });
        self.frame.read_image(&place, buffer, &rows, size);
        self.touch(from.0);
    }
    /// What is on its way into a staged resource is of the frames before this one from here on, and
    /// this one reads it as it is then.
    fn read_late(&mut self, number: u32) {
        self.finish(NONE);
        let frame = self.frame.number;
        if let Object::Staged(staged) = &mut self.objects[number as usize].object {
            staged.read = frame;
        }
    }
    /// Bytes still on their way back to the program into a buffer.
    fn fill_bytes(&mut self, from: u32, lines: Lines, to: u32, offset: u32) {
        self.read_late(from);
        self.rename_indices(to);
        self.lay_on_gpu(to);
        let Object::Buffer(buffer) = &mut self.objects[to as usize].object else { return };
        let (into, ends) = ((buffer.gpu, offset), offset + lines.row == buffer.size);
        buffer.write_unknown(self.frame.number);
        let staged = self.frame.fill(lines);
        if offset % 4 == 0 && (lines.row % 4 == 0 || ends) {
            self.frame.copy_part(staged, into, lines.row.next_multiple_of(4));
        } else {
            self.merge(staged, into, lines.row);
        }
    }
    /// The same of texels into a part of a texture.
    fn fill_texels(&mut self, from: u32, lines: Lines, to: u32, part: &Part) {
        self.read_late(from);
        self.reach_part(to, part, true);
        let Object::Image(image) = &self.objects[to as usize].object else { return };
        if image.kept.depth() {
            lacks(&format!("bytes on their way back written into a depth texture of {}; {}",
                image.shape, image.sides()));
            return;
        }
        let Kept { held, edge, made, .. } = image.kept;
        if let Made::Blocks { .. } = made {
            lacks(&format!("bytes on their way back written into blocks kept as texels, of {}; {}",
                image.shape, image.sides()));
            return;
        }
        let Part { level, corner: [x, y, z], size } = *part;
        let place = Place { texture: image.gpu, level, x, y, z, aspect: Aspect::All };
        self.frame.fill_image(lines, made, size[0] / edge * held, &place, size);
        self.touch(to);
    }
    fn waiting(&self, number: u32) -> Option<&Staged> {
        match &self.objects[number as usize].object {
            Object::Staged(staged) if staged.waits > 0 || self.frame.holds(staged.read) => {
                Some(staged)
            }
            _ => None,
        }
    }
    /// Whether bytes are on their way into a resource the program maps, or a frame is yet to read
    /// what is there. Those the frame being made is to bring are not before it goes.
    pub fn lands(&mut self, number: u32, others: bool) -> bool {
        // Only a staged one has bytes to wait for: a map of another that did would be made after
        // its own unmap, and what the program wrote there lost.
        if !matches!(self.objects[number as usize].object, Object::Staged(_)) {
            return false;
        }
        let of_frame = self.waiting(number).is_some_and(|one| one.frame == self.frame.number
            || one.read == self.frame.number);
        if of_frame {
            self.finish(NONE);
        }
        self.waiting(number).is_some() || others
    }
}

fn size_of(object: &Object) -> Option<u32> {
    match object {
        Object::Buffer(buffer) => Some(buffer.size),
        Object::Staged(staged) => Some(staged.shape.size[0]),
        _ => None,
    }
}
