/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The samples that pass, counted between two calls of a program: a place in a set of counts for
//! each draw, resolved as the frame ends and read back whenever it comes.
use crate::frame::{Frame, Numbers};
use crate::said::Said;
use crate::table::*;
use alloc::collections::BTreeMap;
use alloc::vec::Vec;

const MAP_READ: u32 = 1;
const COPY_SRC: u32 = 4;
const COPY_DST: u32 = 8;
const QUERY_RESOLVE: u32 = 0x200;
/// The places of one set, and the bytes their answers take: what a resolve may begin at.
const PLACES: u32 = 256;
const SET_BYTES: u32 = PLACES * 8;

/// What `counted` answers for one whose draws have not all come back, and for one that lost some.
pub const WAITS: f64 = -1.0;
pub const LOST: f64 = -2.0;

#[derive(Default)]
struct Query {
    samples: u64,
    /// The draws not answered for.
    waits: u32,
    lost: bool,
}

/// A draw that counted: its pipeline, the pixels it could reach, and the queries that were open.
struct Counted {
    pipeline: Number,
    area: u32,
    queries: Vec<u32>,
}

/// Answers on their way back into `bytes`, in the order of the draws.
struct Asked {
    buffer: Number,
    room: u32,
    bytes: Vec<u8>,
    draws: Vec<Counted>,
}

#[derive(Default)]
pub struct Counts {
    /// A query begun, by the program's number: a number of its own, as one begun again is another.
    begun: BTreeMap<u32, u32>,
    last: u32,
    queries: BTreeMap<u32, Query>,
    open: Vec<u32>,
    sets: Vec<Number>,
    /// Those of the frame being made, by their places from the first set's first on.
    draws: Vec<Counted>,
    resolved: (Number, u32),
    asked: Vec<Asked>,
    /// Buffers read and to be read into again, by their room.
    spares: Vec<(Number, u32)>,
}

impl Counts {
    pub fn begin(&mut self, query: u32) {
        self.end(query);
        self.last += 1;
        if let Some(before) = self.begun.insert(query, self.last) {
            self.queries.remove(&before);
        }
        self.queries.insert(self.last, Query::default());
        self.open.push(self.last);
    }
    pub fn end(&mut self, query: u32) {
        if let Some(begun) = self.begun.get(&query) {
            self.open.retain(|one| one != begun);
        }
    }
    pub fn forget(&mut self, query: u32) {
        self.end(query);
        if let Some(begun) = self.begun.remove(&query) {
            self.queries.remove(&begun);
        }
    }
    /// The samples counted so far of one that ended, or why there is no number.
    pub fn counted(&self, query: u32) -> f64 {
        match self.begun.get(&query).and_then(|begun| self.queries.get(begun)) {
            Some(Query { lost: true, .. }) | None => LOST,
            Some(Query { waits: 0, samples, .. }) => *samples as f64,
            Some(_) => WAITS,
        }
    }

    /// The set the next draw counts in, or none where nothing is counted.
    pub fn set(&mut self, numbers: &mut Numbers) -> Number {
        if self.open.is_empty() {
            return NONE;
        }
        let at = self.draws.len() / PLACES as usize;
        if at == self.sets.len() {
            self.sets.push(numbers.make(Kind::Counts, &Words::counts(PLACES)));
        }
        self.sets[at]
    }
    /// The next draw's place in its set. `area`: the pixels it can reach.
    pub fn place(&mut self, pipeline: Number, area: u32) -> u32 {
        for query in &self.open {
            if let Some(query) = self.queries.get_mut(query) {
                query.waits += 1;
            }
        }
        self.draws.push(Counted { pipeline, area, queries: self.open.clone() });
        (self.draws.len() as u32 - 1) % PLACES
    }

    /// The frame's counts put where they can be read, as its last commands. Whether it has any.
    pub fn resolve(&mut self, frame: &mut Frame) -> bool {
        let count = self.draws.len() as u32;
        if count == 0 {
            return false;
        }
        let room = count.div_ceil(PLACES) * SET_BYTES;
        if self.resolved.1 < room {
            if self.resolved.0 != NONE {
                frame.leave(Kind::Buffer, self.resolved.0);
            }
            let words = Words::buffer(room, QUERY_RESOLVE | COPY_SRC);
            self.resolved = (frame.numbers.make(Kind::Buffer, &words), room);
        }
        for (at, &set) in self.sets.iter().enumerate().take(count.div_ceil(PLACES) as usize) {
            let first = at as u32 * PLACES;
            frame.resolve_counts(set, (count - first).min(PLACES),
                (self.resolved.0, first * 8));
        }
        let buffer = match self.spares.iter().position(|one| one.1 == room) {
            Some(at) => self.spares.swap_remove(at).0,
            None => frame.numbers.make(Kind::Buffer, &Words::buffer(room, MAP_READ | COPY_DST)),
        };
        frame.copy_part((self.resolved.0, 0), (buffer, 0), count * 8);
        self.asked.push(Asked { buffer, room, bytes: alloc::vec![0; count as usize * 8],
            draws: core::mem::take(&mut self.draws) });
        true
    }
    /// After the frame's run: its answers are asked for. A draw by a pipeline that was `refused` was
    /// not made, and what its place answers is nobody's.
    pub fn ask(&mut self, refused: impl Fn(Number) -> bool) {
        if let Some(asked) = self.asked.last_mut() {
            for draw in asked.draws.iter_mut().filter(|draw| refused(draw.pipeline)) {
                for query in draw.queries.drain(..) {
                    if let Some(query) = self.queries.get_mut(&query) {
                        query.waits -= 1;
                    }
                }
            }
            let bytes = asked.bytes.len() as u32;
            // They lie still till the answer: the list may move, and what it names does not.
            unsafe { read_buffer(asked.buffer, 0, asked.bytes.as_mut_ptr(), bytes) };
        }
    }
    /// A buffer's bytes are there, or never will be.
    pub fn answered(&mut self, buffer: Number, whether: bool, said: &mut Said) {
        let Some(at) = self.asked.iter().position(|one| one.buffer == buffer) else { return };
        let asked = self.asked.remove(at);
        for (draw, answer) in asked.draws.iter().zip(asked.bytes.chunks(8)) {
            let passed = answer.iter().rev().fold(0, |all: u64, &byte| all << 8 | byte as u64);
            // A GPU that says only that some passed says one: then it is every pixel there is.
            let passed = if passed == 1 && draw.area > 1 {
                said.diverge("an occlusion query counts every pixel its draws could cover: the GPU \
                    said only that some sample passed, not how many");
                draw.area as u64
            } else {
                passed
            };
            for query in &draw.queries {
                if let Some(query) = self.queries.get_mut(query) {
                    query.waits -= 1;
                    query.samples += passed;
                    query.lost |= !whether;
                }
            }
        }
        self.spares.push((asked.buffer, asked.room));
    }
}
