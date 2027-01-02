/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Draws and runs whose counts are in a buffer. Counts the program wrote are known here, and it is
//! an ordinary draw. Those the GPU wrote it reads itself, out of a copy: its first instance is none,
//! as a GPU may refuse one, and goes to the streams instead, which the vertex stage then reads
//! itself.
use crate::device::{Device, Draw, Source};
use crate::frame::{counts_usage, Frame, Grid};
use crate::objects::{Buffer, Object};
use crate::table::*;
use alloc::{format, vec::Vec};

/// The bytes of a draw's counts, and of an indexed one's.
const COUNTS: u32 = 16;
const INDEXED: u32 = 20;
/// And of a compute shader's groups.
const GRID: u32 = 12;

/// The most primitives an instance is sized for whose count may be any.
const MOST_PRIMITIVES: u32 = 16384;

/// Counts only the GPU knows.
#[derive(Clone, Copy)]
pub struct Unknown {
    /// The buffer of the program's.
    number: u32,
    pub from: (Number, u32),
    pub indexed: bool,
}

impl Buffer {
    /// Its words from a byte on, where only the program has written there.
    fn counts<const N: usize>(&self, offset: u32) -> Option<[u32; N]> {
        let bytes = self.kept.get(offset as usize..)?.get(..N * 4).filter(|_| self.known)?;
        Some(core::array::from_fn(|at| {
            u32::from_le_bytes(core::array::from_fn(|byte| bytes[at * 4 + byte]))
        }))
    }
    /// A word of the program's as it last wrote it.
    fn word(&self, at: u32) -> u32 {
        let bytes = self.kept.get(at as usize..).and_then(|rest| rest.first_chunk());
        bytes.map_or(0, |&bytes| u32::from_le_bytes(bytes))
    }
    /// The most a word may be: what is counted there has room for no more, and where no shader
    /// wrote it is the program's.
    fn most(&self, at: u32) -> Option<u32> {
        match self.counted.iter().find(|one| one.0 == at) {
            Some(&(_, most)) => Some(most),
            None => (!self.shaded && !self.kept.is_empty()).then(|| self.word(at)),
        }
    }
}

impl Device {
    /// A draw of as many as counts only the GPU has may be, for what has to be sized before it.
    pub fn most_of(&mut self, counts: &Unknown, taken: u32) -> Draw {
        let (indexed, at) = (counts.indexed, counts.from.1);
        let Object::Buffer(buffer) = &self.objects[counts.number as usize].object else {
            unreachable!("a draw by the counts of no buffer");
        };
        let rest = if indexed { [8, 12, 16] } else { [8, NONE, 12] };
        let [first, base, first_instance] = rest.map(|word| {
            if word == NONE { 0 } else { buffer.word(at + word) }
        });
        let count = buffer.most(at);
        let instances = buffer.most(at + 4).unwrap_or_else(|| buffer.word(at + 4)).max(1);
        if count.is_none() {
            self.said.diverge(&format!("an indirect draw through a geometry shader whose counts a \
                shader wrote draws at most {MOST_PRIMITIVES} primitives an instance, and begins and \
                has as many instances as the program last wrote"));
        }
        Draw { indexed, count: count.unwrap_or(MOST_PRIMITIVES * taken), instances, first,
            base: base as i32, first_instance }
    }
    /// A draw of the counts at a byte of a buffer.
    pub fn draw_indirect(&mut self, indexed: bool, number: u32, offset: u32) {
        let Object::Buffer(buffer) = &self.objects[number as usize].object else { return };
        let known = if indexed {
            buffer.counts(offset).map(|[count, instances, first, base, first_instance]: [u32; 5]| {
                Draw { indexed, count, instances, first, base: base as i32, first_instance }
            })
        } else {
            buffer.counts(offset).map(|[count, instances, first, first_instance]: [u32; 4]| {
                Draw { indexed, count, instances, first, base: 0, first_instance }
            })
        };
        if let Some(draw) = known {
            self.draw(draw);
            return;
        }
        let from = (buffer.gpu, offset);
        self.touch(number);
        let none = Draw { indexed, count: 0, first: 0, base: 0, instances: 0, first_instance: 0 };
        self.draw_from(none, Source::Indirect(Unknown { number, from, indexed }));
    }
    /// The compute shader over as many groups as a byte of a buffer says.
    pub fn dispatch_indirect(&mut self, number: u32, offset: u32) {
        let Object::Buffer(buffer) = &self.objects[number as usize].object else { return };
        let grid = match buffer.counts(offset) {
            Some([x, y, z]) if x == 0 || y == 0 || z == 0 => return,
            Some(size) => Grid::Of(size),
            None => {
                let from = (buffer.gpu, offset);
                self.indirect.take_grid(from, &mut self.frame)
            }
        };
        self.touch(number);
        self.dispatch(grid);
    }
}

/// Where the counts of a draw or a run are as the GPU takes them, and whether any was made.
#[derive(Default)]
pub struct Indirect(Number);
impl Indirect {
    fn buffer(&mut self, frame: &mut Frame) -> Number {
        if self.0 == NONE {
            self.0 = frame.numbers.make(Kind::Buffer, &Words::buffer(256, counts_usage()));
        }
        self.0
    }
    /// A draw's: with no first instance.
    pub fn take(&mut self, counts: &Unknown, frame: &mut Frame) -> Number {
        let to = self.buffer(frame);
        let bytes = if counts.indexed { INDEXED } else { COUNTS };
        frame.copy_part(counts.from, (to, 0), bytes);
        frame.clear_buffer(to, bytes - 4, 4);
        to
    }
    /// A run's.
    fn take_grid(&mut self, from: (Number, u32), frame: &mut Frame) -> Grid {
        let to = self.buffer(frame);
        frame.copy_part(from, (to, 0), GRID);
        Grid::At(to, 0)
    }
}
/// The words a stage is told of the streams it reads itself, with what the counts say among them:
/// the first instance of those by instance, and the draw's first vertex. Where they lie.
pub fn tell(counts: &Unknown, words: &[u32], instanced: &[bool], based: bool, frame: &mut Frame)
    -> (Number, u32)
{
    let bytes: Vec<u8> = words.iter().flat_map(|word| word.to_le_bytes()).collect();
    let (page, place) = frame.lay(&bytes, bytes.len());
    let (first_instance, first) = if counts.indexed { (16, 12) } else { (12, 8) };
    let (from, at) = counts.from;
    for (stream, _) in instanced.iter().enumerate().filter(|one| *one.1) {
        frame.copy_part((from, at + first_instance), (page, place + stream as u32 * 16 + 12), 4);
    }
    if based {
        frame.copy_part((from, at + first), (page, place + instanced.len() as u32 * 16), 4);
    }
    (page, place)
}
