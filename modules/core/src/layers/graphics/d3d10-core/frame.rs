/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The frame being put together: its commands, the pass open in it, the clears that wait for one,
//! and the bytes its draws read; and those before it that are whole and wait, for a pipeline or for
//! bytes on their way back. Nothing of one reaches the GPU before `run`, and each goes in its turn.
use crate::objects::{Target, READ_ONLY_DEPTH, READ_ONLY_STENCIL};
use crate::said::Said;
use crate::held::room;
use crate::staged::Lines;
use crate::table::*;
use crate::texels::Made;
use alloc::collections::VecDeque;
use alloc::vec::Vec;

const COPY_SRC: u32 = 4;
const COPY_DST: u32 = 8;
const INDEX: u32 = 0x10;
const VERTEX: u32 = 0x20;
const UNIFORM: u32 = 0x40;
const STORAGE: u32 = 0x80;
const INDIRECT: u32 = 0x100;

/// D3D10_CLEAR_FLAG.
const CLEAR_DEPTH: u32 = 1;
pub const CLEAR_STENCIL: u32 = 2;

/// A page of uniforms, as large as the largest constant buffer, and where in one a buffer may begin.
const PAGE: usize = 65536;
/// The least room of a buffer that bytes go through, and the most of them held for the next call.
const STAGING: u32 = 1 << 18;
const HELD: usize = 1 << 16;
const ALIGNED: usize = 256;
/// The frames a buffer waits to be used again before it is let go of.
const RESTS: u32 = 60;

/// The numbers the core gives: each again once its object is gone.
#[derive(Default)]
pub struct Numbers {
    last: Number,
    free: Vec<Number>,
}
impl Numbers {
    pub fn take(&mut self) -> Number {
        self.free.pop().unwrap_or_else(|| {
            self.last += 1;
            self.last
        })
    }
    pub fn give(&mut self, number: Number) {
        self.free.push(number);
    }
    pub fn make(&mut self, kind: Kind, words: &Words) -> Number {
        let number = self.take();
        make_object(kind, number, words);
        number
    }
    pub fn let_go(&mut self, kind: Kind, number: Number) {
        drop_object(kind, number);
        // One made outside has its maker's number, which is not the core's to give again.
        if number & MADE_OUTSIDE == 0 {
            self.give(number);
        }
    }
}

/// The groups of a compute stage.
#[derive(Clone, Copy)]
pub enum Grid {
    Of(Size),
    /// As many as a buffer says at a byte of it.
    At(Number, u32),
}

pub struct Clear {
    target: Target,
    /// Or of a depth image, by its flags.
    colour: Option<[f32; 4]>,
    flags: u32,
    depth: f32,
    stencil: u32,
}

struct Open {
    /// By slot, the subresource drawn into.
    colours: [Option<[u32; 3]>; 8],
    slots: usize,
    /// The view, and not what it is of: two may differ in what they keep read only.
    depth: Number,
    /// The set its draws may count in.
    counts: Number,
    /// The views its draws write through: one pass has no other, as no resource is both written and
    /// read in it.
    writes: Vec<u32>,
    /// Its draws by index so far.
    indexed: u32,
}

/// The most draws by index of a pass with a stencil reference: Safari 26 begins one anew by itself
/// at its 511th, and forgets the reference (`webgpu/internal/long-pass.js`). In every browser: one
/// pass more in so many draws costs little, and there is one way to draw.
const SHORT_PASS: u32 = 480;

/// What the pass has been told, which is not told again.
#[derive(Default)]
struct Told {
    pipeline: Number,
    groups: [(Number, Vec<u32>); 3],
    vertices: [(Number, u32); 8],
    indices: Option<(Number, IndexFormat, u32)>,
    viewport: Option<[u32; 6]>,
    scissor: Option<[u32; 4]>,
    stencil: u32,
    blend: [u32; 4],
}
impl Told {
    /// As a pass begins. What its lists took is kept.
    fn clear(&mut self) {
        let mut groups = core::mem::take(&mut self.groups);
        groups.iter_mut().for_each(|group| group.0 = NONE);
        *self = Self { groups, ..Self::default() };
    }
}

/// The words a pipeline is named in, to be taken out where it is refused.
struct Mark {
    pipeline: Number,
    from: usize,
    to: usize,
}

struct Page {
    number: Number,
    bytes: Vec<u8>,
}

/// A buffer nothing names any more, from the next frame on any buffer's of its room.
struct Spare {
    room: u32,
    number: Number,
    frame: u32,
}

/// The buffer that bytes which follow a draw go through, and those of it not sent yet, which are
/// few: one after another from `from` on.
#[derive(Default)]
struct Staging {
    number: Number,
    room: u32,
    /// Where the next begin.
    end: u32,
    from: u32,
    held: Vec<u8>,
}
impl Staging {
    fn put(&mut self, at: u32, bytes: &[u8]) {
        let next = self.from + self.held.len() as u32;
        // Between two there is less than a row's alignment of nobody's bytes, or room to be filled.
        if self.held.is_empty() || self.held.len() + bytes.len() > HELD
            || at - next >= ALIGNED as u32
        {
            self.send();
            self.from = at;
        } else {
            self.held.resize(self.held.len() + (at - next) as usize, 0);
        }
        self.held.extend_from_slice(bytes);
        self.held.resize(self.held.len().next_multiple_of(4), 0);
        if self.held.len() > HELD {
            self.send();
        }
    }
    fn send(&mut self) {
        if !self.held.is_empty() {
            write_buffer(self.number, self.from, &self.held);
            self.held.clear();
        }
    }
}

/// Bytes of the program's memory that are not there yet, and where in a buffer they go: rows
/// `apart`, of texels kept so.
struct Fill {
    from: Lines,
    made: Made,
    to: Number,
    at: u32,
    apart: usize,
}

/// What a frame is once it is whole. One that has gone is filled again, and so makes nothing.
#[derive(Default)]
struct Whole {
    number: u32,
    commands: Commands,
    marks: Vec<Mark>,
    pages: Vec<Page>,
    page: usize,
    fills: Vec<Fill>,
    leaving: Vec<(Kind, Number)>,
    /// The texture to be seen of it, or none.
    show: Number,
}

#[derive(Default)]
pub struct Frame {
    /// From one: zero is a frame that never was.
    pub number: u32,
    /// How often constants changed.
    pub changes: u32,
    pub numbers: Numbers,
    now: Whole,
    /// Those that wait, the first first, and those to be filled again.
    line: VecDeque<Whole>,
    gone: Vec<Whole>,
    open: Option<Open>,
    told: Told,
    /// Copies out of what the pass draws into, made as it ends.
    owed: Vec<(Place, Place, Size)>,
    clears: Vec<Clear>,
    spares: Vec<Spare>,
    /// Zeros a slot with nothing bound is read from, and how many.
    zeros: (Number, u32),
    staging: Staging,
}

impl Frame {
    pub fn new() -> Self {
        Self { number: 1, ..Self::default() }
    }

    // Those that wait.

    /// The first frame that has not gone.
    pub fn first(&self) -> u32 {
        self.line.front().map_or(self.number, |one| one.number)
    }
    /// Whether what a frame touched is in use yet: by that one, or by another that has not gone.
    pub fn holds(&self, touched: u32) -> bool {
        touched >= self.first()
    }
    pub fn waits(&self) -> bool {
        !self.line.is_empty()
    }
    /// The first that reads bytes on their way back to the program.
    pub fn first_to_read(&self) -> Option<u32> {
        self.line.iter().find(|one| !one.fills.is_empty()).map(|one| one.number)
    }
    /// The frame is whole: what comes is of the next.
    pub fn stand(&mut self, show: Number) {
        self.leave_staging();
        let next = self.gone.pop().unwrap_or_default();
        let mut whole = core::mem::replace(&mut self.now, next);
        (whole.number, whole.show) = (self.number, show);
        self.line.push_back(whole);
        self.number += 1;
    }
    /// Whether the first has what it waits for: its pipelines, none `asked` for, and what it reads,
    /// with nothing `coming` for a frame before it.
    pub fn ready(&self, asked: impl Fn(Number) -> bool, coming: impl Fn(u32) -> bool) -> bool {
        self.line.front().is_some_and(|one| !one.marks.iter().any(|mark| asked(mark.pipeline))
            && (one.fills.is_empty() || !coming(one.number)))
    }

    /// The bytes the frames' commands take, those of their uniforms, and the GPU's that rest.
    pub fn held(&self) -> (usize, usize, usize) {
        let frames = || self.line.iter().chain(&self.gone).chain([&self.now]);
        (frames().map(|one| room(&one.commands.0 .0) + room(&one.marks)).sum(),
            frames().flat_map(|one| &one.pages).map(|page| room(&page.bytes)).sum::<usize>()
                + room(&self.staging.held),
            self.spares.iter().map(|one| one.room as usize).sum::<usize>()
                + self.staging.room as usize)
    }

    // What its draws read.

    /// `bytes` among the frame's uniforms, and zeros to as many as `declared`: the page, and where.
    pub fn lay(&mut self, bytes: &[u8], declared: usize) -> (Number, u32) {
        let fits = |page: &Page| page.bytes.len().next_multiple_of(ALIGNED) + declared <= PAGE;
        while self.now.pages.get(self.now.page).is_some_and(|page| !fits(page)) {
            self.now.page += 1;
        }
        if self.now.page == self.now.pages.len() {
            let words = Words::buffer(PAGE as u32, UNIFORM | COPY_DST);
            let number = self.numbers.make(Kind::Buffer, &words);
            self.now.pages.push(Page { number, bytes: Vec::with_capacity(PAGE) });
        }
        let page = &mut self.now.pages[self.now.page];
        let at = page.bytes.len().next_multiple_of(ALIGNED);
        page.bytes.resize(at, 0);
        page.bytes.extend_from_slice(&bytes[..bytes.len().min(declared)]);
        page.bytes.resize(at + declared, 0);
        (page.number, at as u32)
    }

    /// A buffer of `room` bytes, which holds anything.
    pub fn buffer(&mut self, room: u32) -> Number {
        let first = self.first();
        let rested = |one: &Spare| one.room == room && one.frame < first;
        if let Some(at) = self.spares.iter().position(rested) {
            return self.spares.swap_remove(at).number;
        }
        self.numbers.make(Kind::Buffer, &Words::buffer(room, any_usage()))
    }
    /// At least `bytes` of zeros: a buffer is made zeroed, and nothing writes this one.
    pub fn zeros(&mut self, bytes: u32) -> Number {
        if self.zeros.1 < bytes {
            if self.zeros.0 != NONE {
                self.leave(Kind::Buffer, self.zeros.0);
            }
            let room = bytes.next_power_of_two().max(4096);
            let number = self.numbers.make(Kind::Buffer, &Words::buffer(room, any_usage()));
            self.zeros = (number, room);
        }
        self.zeros.0
    }
    /// A few words a shader reads, which never change.
    pub fn told(&mut self, words: &[u32]) -> Number {
        // Words are bytes one after another.
        let bytes = unsafe {
            core::slice::from_raw_parts(words.as_ptr().cast(), words.len() * 4)
        };
        let number = self.numbers.make(Kind::Buffer,
            &Words::buffer(bytes.len() as u32, UNIFORM | COPY_DST));
        write_buffer(number, 0, bytes);
        number
    }
    /// A buffer no draw to come names.
    pub fn rest(&mut self, number: Number, room: u32) {
        self.spares.push(Spare { room, number, frame: self.number });
    }
    /// An object no draw to come names.
    pub fn leave(&mut self, kind: Kind, number: Number) {
        self.now.leaving.push((kind, number));
    }

    /// One buffer's bytes into another, after what was drawn.
    pub fn copy_part(&mut self, from: (Number, u32), to: (Number, u32), bytes: u32) {
        self.close();
        self.now.commands.copy_buffer(from, to, bytes);
    }
    /// Zeros in a buffer, after what was drawn.
    pub fn clear_buffer(&mut self, buffer: Number, offset: u32, bytes: u32) {
        self.close();
        self.now.commands.clear_buffer(buffer, offset, bytes);
    }
    /// A part of a texture into another's, after what was drawn.
    pub fn copy_image(&mut self, from: &Place, to: &Place, size: Size) {
        self.close();
        self.now.commands.image_to_image(from, to, size);
    }
    /// A part of a texture into a buffer, after what was drawn.
    pub fn read_image(&mut self, from: &Place, buffer: Number, rows: &Rows, size: Size) {
        self.close();
        self.now.commands.image_to_buffer(from, buffer, rows, size);
    }
    /// A part of a buffer into a texture, after what was drawn.
    pub fn write_image(&mut self, from: Number, rows: &Rows, to: &Place, size: Size) {
        self.close();
        self.now.commands.buffer_to_image(from, rows, to, size);
    }
    /// A compute stage run over so many groups, after what was drawn.
    /// `bound`: each of its groups, and the offsets in it.
    pub fn compute(&mut self, pipeline: Number, bound: &[(Number, &[u32])], grid: Grid) {
        self.close();
        self.of_pipeline(pipeline, |commands| {
            commands.compute_pass();
            commands.pipeline(pipeline);
            for (slot, (group, offsets)) in bound.iter().enumerate() {
                commands.group(slot as u32, *group, offsets);
            }
            match grid {
                Grid::Of(size) => commands.dispatch(size),
                Grid::At(buffer, offset) => commands.dispatch_indirect(buffer, offset),
            }
            commands.end();
        });
    }
    /// The same of texels a GPU does not copy as each other: as bytes, by way of a buffer.
    /// `line`: the bytes of a row, and how many rows; `sizes`: what they are on either side.
    pub fn copy_bytes(&mut self, from: &Place, to: &Place, line: (u32, u32), sizes: [Size; 2]) {
        self.close();
        let bytes = line.0.next_multiple_of(ALIGNED as u32);
        let rows = Rows { offset: 0, bytes, rows: line.1 };
        let room = (bytes * line.1 * sizes[0][2]).next_power_of_two();
        let buffer = self.buffer(room);
        self.now.commands.image_to_buffer(from, buffer, &rows, sizes[0]);
        self.now.commands.buffer_to_image(buffer, &rows, to, sizes[1]);
        self.rest(buffer, room);
    }
    /// A part of what the pass open draws into, copied as it ends.
    pub fn owe(&mut self, copies: &[Option<(Place, Place, Size)>]) {
        if !self.owes(copies) {
            self.owed.extend(copies.iter().flatten());
        }
    }
    /// Whether those owed are these: the pass that owes them is open.
    pub fn owes(&self, copies: &[Option<(Place, Place, Size)>]) -> bool {
        self.open.is_some() && copies.iter().flatten().eq(&self.owed)
    }
    /// The counts of a set into a buffer.
    pub fn resolve_counts(&mut self, set: Number, count: u32, to: (Number, u32)) {
        self.close();
        self.now.commands.resolve_counts(set, 0, count, to);
    }
    /// Bytes into a buffer, after what was drawn. Whole words of them, at a whole word.
    pub fn write_after(&mut self, to: Number, offset: u32, bytes: &[u8]) {
        let staged = self.stage(bytes);
        self.now.commands.copy_buffer(staged, (to, offset), bytes.len() as u32);
    }
    /// Bytes where what follows what was drawn may read them.
    pub fn stage(&mut self, bytes: &[u8]) -> (Number, u32) {
        let (staging, at) = self.room_for(bytes.len() as u32);
        self.staging.put(at, bytes);
        (staging, at)
    }
    /// Room in a buffer for bytes that follow what was drawn: which, and where. Each is written
    /// once, before the frame goes, and is another frame's as this one has gone.
    fn room_for(&mut self, bytes: u32) -> (Number, u32) {
        self.close();
        let at = self.staging.end.next_multiple_of(ALIGNED as u32);
        if at + bytes <= self.staging.room {
            self.staging.end = at + bytes;
            return (self.staging.number, at);
        }
        self.leave_staging();
        let room = bytes.next_power_of_two().max(STAGING);
        self.staging = Staging { number: self.buffer(room), room, end: bytes,
            ..core::mem::take(&mut self.staging) };
        (self.staging.number, 0)
    }
    fn leave_staging(&mut self) {
        self.staging.send();
        if self.staging.room > 0 {
            self.rest(self.staging.number, self.staging.room);
            self.staging.room = 0;
        }
    }

    /// The same for what is not there yet, its rows so far apart.
    fn room_to_fill(&mut self, from: Lines, made: Made, apart: usize) -> (Number, u32) {
        let (to, at) = self.room_for(apart as u32 * from.rows * from.slices);
        self.now.fills.push(Fill { from, made, to, at, apart });
        (to, at)
    }
    /// The same of bytes on their way back to the program, once they are there.
    pub fn fill(&mut self, from: Lines) -> (Number, u32) {
        let bytes = (from.bytes() as u32).next_multiple_of(4);
        self.room_to_fill(from, Made::AsTheyAre, bytes as usize)
    }
    /// The same of texels into a part of a texture, each row of `row` bytes there.
    pub fn fill_image(&mut self, from: Lines, made: Made, row: u32, to: &Place, size: Size) {
        let apart = (row as usize).next_multiple_of(ALIGNED);
        let (staging, offset) = self.room_to_fill(from, made, apart);
        let rows = Rows { offset, bytes: apart as u32, rows: from.rows };
        self.now.commands.buffer_to_image(staging, &rows, to, size);
    }

    /// Texels into a part of a texture, after what was drawn: rows a pitch apart.
    pub fn write_texels_after(&mut self, to: &Place, size: Size, block: (u32, u32), rows: &Rows,
        texels: &[u8])
    {
        let (bytes, edge) = block;
        let row = (size[0] / edge * bytes) as usize;
        let lines = size[1] / edge;
        // A copy's rows are so far apart.
        let apart = row.next_multiple_of(ALIGNED) as u32;
        let (staging, offset) = self.room_for(apart * lines);
        for line in 0..lines {
            let from = &texels[(line * rows.bytes) as usize..][..row];
            self.staging.put(offset + line * apart, from);
        }
        let rows = Rows { offset, bytes: apart, rows: lines };
        self.now.commands.buffer_to_image(staging, &rows, to, size);
    }

    // Its passes.

    pub fn clear_colour(&mut self, target: Target, mut colour: [f32; 4]) {
        // A format whose view has no alpha of its own is kept opaque.
        if target.mask & 8 == 0 && target.mask != 0 {
            colour[3] = 1.0;
        }
        // One of alpha alone is read as black.
        if target.mask == 8 {
            colour[..3].fill(0.0);
        }
        self.close();
        let clear = Clear { target, colour: Some(colour), flags: 0, depth: 1.0, stencil: 0 };
        match self.waiting(target.key()) {
            Some(at) => self.clears[at] = clear,
            None => self.clears.push(clear),
        }
    }
    /// Two of one half each add up.
    pub fn clear_depth(&mut self, target: Target, flags: u32, depth: f32, stencil: u32) {
        self.close();
        let at = self.waiting(target.key()).unwrap_or_else(|| {
            self.clears.push(Clear { target, colour: None, flags: 0, depth: 1.0, stencil: 0 });
            self.clears.len() - 1
        });
        let clear = &mut self.clears[at];
        clear.target = target;
        clear.flags |= flags;
        if flags & CLEAR_DEPTH != 0 {
            clear.depth = depth;
        }
        if flags & CLEAR_STENCIL != 0 {
            clear.stencil = stencil;
        }
    }
    fn waiting(&self, key: [u32; 3]) -> Option<usize> {
        self.clears.iter().position(|one| one.target.key() == key)
    }

    /// Whether a clear waits on a texture.
    pub fn clears(&self, texture: u32) -> bool {
        self.clears.iter().any(|one| one.target.of.texture == texture)
    }
    /// A clear that waits on a texture about to be read is made first, in a pass of its own.
    pub fn settle(&mut self, texture: u32, said: &mut Said) {
        let of = |one: &Clear| one.target.of.texture == texture;
        while let Some(clear) = self.clears.iter().find(|one| of(one)) {
            let (target, colour) = (clear.target, clear.colour.is_some());
            self.close();
            if colour {
                self.pass(&[Some(target)], None, NONE, said);
            } else {
                self.pass(&[], Some(&target), NONE, said);
            }
            self.close();
        }
    }

    pub fn close(&mut self) {
        if self.open.take().is_some() {
            self.now.commands.end();
        }
        for (from, to, size) in self.owed.drain(..) {
            self.now.commands.image_to_image(&from, &to, size);
        }
    }

    /// A draw by index against a stencil reference is next: the pass ends here where it has as many
    /// as it may, and goes on in another, which is told all anew. A reference of 0 is what one begun
    /// anew has, so nothing of it is lost.
    pub fn no_longer(&mut self, reference: u32) {
        if reference != 0 && self.open.as_ref().is_some_and(|open| open.indexed >= SHORT_PASS) {
            self.close();
        }
    }

    /// The pass over these targets: the one open where it is the same, or another, which makes the
    /// clears that wait on them as it begins.
    /// `counts`: the set its draws count in, or none where they do not.
    pub fn pass(&mut self, colours: &[Option<Target>], depth: Option<&Target>, counts: Number,
        said: &mut Said)
    {
        self.writing_pass(colours, depth, counts, &[], said);
    }
    /// The same of draws that write through views.
    pub fn writing_pass(&mut self, colours: &[Option<Target>], depth: Option<&Target>,
        counts: Number, writes: &[u32], said: &mut Said)
    {
        let mut keys = [None; 8];
        for (key, one) in keys.iter_mut().zip(colours) {
            *key = one.as_ref().map(Target::key);
        }
        let over = depth.map_or(NONE, |one| one.image);
        if self.open.as_ref().is_some_and(|open| {
            open.slots == colours.len() && open.depth == over && open.colours == keys
                && (counts == NONE || open.counts == counts) && open.writes == writes
        }) {
            return;
        }
        // A clear that waits on a depth image attached read only is made before, by itself.
        if let Some(depth) = depth.filter(|one| one.read_only != 0) {
            let first = self.waiting(depth.key()).map(|at| &self.clears[at])
                .filter(|one| one.colour.is_none() && one.target.read_only == 0)
                .map(|one| one.target);
            if let Some(target) = first {
                self.close();
                self.pass(&[], Some(&target), NONE, said);
            }
        }
        self.close();
        let mut images: [Option<Colour>; 8] = [const { None }; 8];
        for (image, target) in images.iter_mut().zip(colours) {
            let Some(target) = target else { continue };
            let clear = self.waiting(target.key())
                .and_then(|at| Some((at, self.clears[at].colour?)));
            if let Some((at, _)) = clear {
                self.clears.remove(at);
            }
            *image = Some(Colour {
                view: target.image,
                resolve: NONE,
                begin: if clear.is_some() { Begin::Clear } else { Begin::Load },
                keep: Keep::Store,
                clear: clear.map_or([0.0; 4], |one| one.1),
                slice: target.slice,
            });
        }
        let image = depth.map(|target| self.depth_image(target, said));
        self.now.commands.pass(&images[..colours.len()], image.as_ref(), counts);
        self.told.clear();
        self.open = Some(Open { colours: keys, slots: colours.len(), depth: over,
            counts, writes: writes.into(), indexed: 0 });
    }

    fn depth_image(&mut self, target: &Target, said: &mut Said) -> DepthImage {
        let clear = self.waiting(target.key()).map(|at| self.clears.remove(at));
        let flags = clear.as_ref().map_or(0, |one| one.flags);
        let read_only = |aspect| target.read_only & aspect != 0;
        if (read_only(READ_ONLY_DEPTH) && flags & CLEAR_DEPTH != 0)
            || (read_only(READ_ONLY_STENCIL) && flags & CLEAR_STENCIL != 0)
        {
            said.lose("a clear of a depth buffer drawn through a read-only view is not made");
        }
        let begin = |flag| if flags & flag != 0 { Begin::Clear } else { Begin::Load };
        let has_stencil = target.has_stencil();
        DepthImage {
            view: target.image,
            depth: (!read_only(READ_ONLY_DEPTH)).then(|| (begin(CLEAR_DEPTH), Keep::Store,
                clear.as_ref().map_or(1.0, |one| one.depth))),
            stencil: (has_stencil && !read_only(READ_ONLY_STENCIL)).then(|| {
                (begin(CLEAR_STENCIL), Keep::Store, clear.as_ref().map_or(0, |one| one.stencil))
            }),
            has_depth: true,
            has_stencil,
        }
    }

    // What its draws are told.

    /// Words of a draw that are left out where its pipeline is refused.
    fn of_pipeline(&mut self, pipeline: Number, write: impl FnOnce(&mut Commands)) {
        let from = self.now.commands.0 .0.len();
        write(&mut self.now.commands);
        self.now.marks.push(Mark { pipeline, from, to: self.now.commands.0 .0.len() });
    }
    pub fn pipeline(&mut self, pipeline: Number) {
        if core::mem::replace(&mut self.told.pipeline, pipeline) != pipeline {
            self.of_pipeline(pipeline, |commands| commands.pipeline(pipeline));
        }
    }
    pub fn group(&mut self, slot: usize, group: Number, offsets: &[u32]) {
        let told = &mut self.told.groups[slot];
        if told.0 != group || told.1 != offsets {
            told.0 = group;
            told.1.clear();
            told.1.extend_from_slice(offsets);
            self.now.commands.group(slot as u32, group, offsets);
        }
    }
    pub fn vertices(&mut self, slot: usize, buffer: Number, offset: u32, bytes: u32) {
        if core::mem::replace(&mut self.told.vertices[slot], (buffer, offset)) != (buffer, offset) {
            self.now.commands.vertices(slot as u32, buffer, offset, bytes);
        }
    }
    /// What a draw by index reads them from, which is one more of the pass's.
    pub fn indices(&mut self, buffer: Number, format: IndexFormat, offset: u32, bytes: u32) {
        if let Some(open) = &mut self.open {
            open.indexed += 1;
        }
        let of = Some((buffer, format, offset));
        if core::mem::replace(&mut self.told.indices, of) != of {
            self.now.commands.indices(buffer, format, offset, bytes);
        }
    }
    pub fn viewport(&mut self, viewport: &[f32; 6]) {
        let bits = Some(viewport.map(f32::to_bits));
        if core::mem::replace(&mut self.told.viewport, bits) != bits {
            self.now.commands.viewport(viewport);
        }
    }
    pub fn scissor(&mut self, rectangle: &[u32; 4]) {
        if self.told.scissor.replace(*rectangle) != Some(*rectangle) {
            self.now.commands.scissor(rectangle);
        }
    }
    pub fn stencil(&mut self, reference: u32) {
        if core::mem::replace(&mut self.told.stencil, reference) != reference {
            self.now.commands.stencil(reference);
        }
    }
    pub fn blend(&mut self, constant: &[f32; 4]) {
        let bits = constant.map(f32::to_bits);
        if core::mem::replace(&mut self.told.blend, bits) != bits {
            self.now.commands.blend(constant);
        }
    }
    pub fn draw(&mut self, pipeline: Number, draw: impl FnOnce(&mut Commands)) {
        self.of_pipeline(pipeline, draw);
    }

    // Its end.

    /// No draw follows: what was cleared and never drawn into is cleared too. A depth image's clear
    /// waits for the frame that draws over it.
    pub fn end(&mut self, said: &mut Said) {
        while let Some(clear) = self.clears.iter().find(|one| one.colour.is_some()) {
            let target = clear.target;
            self.close();
            self.pass(&[Some(target)], None, NONE, said);
        }
        self.close();
    }

    /// The first that waits to the GPU, but what is drawn by a pipeline `refused`. Answers its
    /// number, what is to be seen of it, and the objects let go of, which a group may still name.
    pub fn run(&mut self, refused: impl Fn(Number) -> bool) -> Option<(u32, Number, Vec<Number>)> {
        let mut one = self.line.pop_front()?;
        for mark in one.marks.drain(..).rev().filter(|mark| refused(mark.pipeline)) {
            one.commands.0 .0.drain(mark.from..mark.to);
        }
        for page in one.pages.iter_mut().filter(|page| !page.bytes.is_empty()) {
            write_buffer(page.number, 0, &page.bytes);
            page.bytes.clear();
        }
        one.page = 0;
        one.fill();
        one.commands.run();
        let first = self.first();
        for at in (0..self.spares.len()).rev() {
            let rested = self.spares[at].frame;
            if rested < first && self.number - rested > RESTS {
                let spare = self.spares.swap_remove(at);
                one.leaving.push((Kind::Buffer, spare.number));
            }
        }
        let gone = one.leaving.iter().map(|one| one.1).collect();
        for (kind, number) in one.leaving.drain(..) {
            self.numbers.let_go(kind, number);
        }
        let said = (one.number, one.show, gone);
        self.gone.push(one);
        Some(said)
    }
}

impl Whole {
    /// What was on its way is there, and goes where its copies read it.
    fn fill(&mut self) {
        let mut row = Vec::new();
        for Fill { from, made, to, at, apart } in self.fills.drain(..) {
            row.clear();
            for texels in from.read().chunks(from.row as usize) {
                let end = row.len() + apart;
                made.keep(texels, &mut row);
                row.resize(end, 0);
            }
            write_buffer(to, at, &row);
        }
    }
}

/// What every buffer but a constant one may be: a draw reads a stream as storage too.
pub fn any_usage() -> u32 {
    VERTEX | INDEX | UNIFORM | STORAGE | COPY_SRC | COPY_DST
}
/// The same, and the counts of a draw the GPU makes itself.
pub fn counts_usage() -> u32 {
    any_usage() | INDIRECT
}
