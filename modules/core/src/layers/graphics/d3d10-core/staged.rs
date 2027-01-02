/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Resources the program maps and nothing draws with. Their bytes are the program's, where it has
//! them in its own memory, and are kept nowhere else.
use crate::texels::Made;
use crate::textures::{Kept, Part, Shape};
use alloc::vec::Vec;

#[link(wasm_import_module = "host")]
extern "C" {
    // A place is an address of the program's, past 4 GiB in a process of 64 bits: a double holds it.
    fn guest_read(place: f64, into: *mut u8, bytes: u32);
    /// Of what the host was given by the call being made, from a byte on.
    fn given_read(from: u32, into: *mut u8, bytes: u32);
    fn guest_store(place: f64, from: *const u8, bytes: u32);
}

/// Bytes of the program's, by where they lie: what takes them takes a piece at a time.
#[derive(Clone, Copy)]
pub enum Bytes<'a> {
    Here(&'a [u8]),
    /// What the call being made was given.
    Given,
    /// A place in the program's memory.
    Memory(u64),
    /// The same few, again and again.
    Again(&'a [u8]),
}
impl Bytes<'_> {
    pub fn read(&self, from: u32, into: &mut [u8]) {
        let (at, bytes) = (into.as_mut_ptr(), into.len() as u32);
        match *self {
            Self::Here(all) => into.copy_from_slice(&all[from as usize..][..bytes as usize]),
            Self::Given => unsafe { given_read(from, at, bytes) },
            Self::Again(few) => into.iter_mut().zip(from as usize..).for_each(|(to, at)| {
                *to = few[at % few.len()];
            }),
            Self::Memory(place) => unsafe { guest_read((place + from as u64) as f64, at, bytes) },
        }
    }
}

pub struct Staged {
    pub shape: Shape,
    /// Where its bytes lie, its rows one after another.
    pub place: u64,
    /// What is on its way into it, and the frame the last of that is of.
    pub waits: u32,
    pub frame: u32,
    /// The last frame that reads it once it is there.
    pub read: u32,
}

/// Rows of bytes in the program's memory.
#[derive(Clone, Copy)]
pub struct Lines {
    pub place: u64,
    /// The bytes of a row, from one to the next, and from a slice to the next.
    pub row: u32,
    pub pitch: u32,
    pub slice: u32,
    pub rows: u32,
    pub slices: u32,
}
impl Lines {
    /// Each run of bytes that lie together: where, how many, and where among all they begin.
    fn each(&self, mut run: impl FnMut(u64, u32, usize)) {
        let whole = self.row == self.pitch;
        for z in 0..self.slices {
            let place = self.place + (z * self.slice) as u64;
            let first = (z * self.rows * self.row) as usize;
            if whole {
                run(place, self.row * self.rows, first);
                continue;
            }
            for y in 0..self.rows {
                run(place + (y * self.pitch) as u64, self.row, first + (y * self.row) as usize);
            }
        }
    }
    /// The bytes from its first to its last, and those between its rows.
    pub fn reach(&self) -> u32 {
        self.slice * (self.slices - 1) + self.pitch * (self.rows - 1) + self.row
    }
    pub fn bytes(&self) -> usize {
        (self.row * self.rows * self.slices) as usize
    }
    /// The bytes there now, packed.
    pub fn read(&self) -> Vec<u8> {
        let mut all = alloc::vec![0u8; self.bytes()];
        self.each(|place, bytes, at| {
            let into = &mut all[at..at + bytes as usize];
            unsafe { guest_read(place as f64, into.as_mut_ptr(), bytes) };
        });
        all
    }
    /// Packed bytes put there.
    pub fn store(&self, all: &[u8]) {
        self.each(|place, bytes, at| {
            let from = &all[at..at + bytes as usize];
            unsafe { guest_store(place as f64, from.as_ptr(), bytes) };
        });
    }
}

impl Staged {
    /// Where a part of it lies.
    pub fn lines(&self, part: &Part) -> Lines {
        let shape = &self.shape;
        let Kept { bytes, edge, .. } = shape.kept;
        let [x, y, z] = part.corner;
        let (pitch, rows) = shape.rows(part.level);
        let slice = pitch * rows;
        let before = |levels: u32| -> u32 {
            (0..levels).map(|level| {
                let (pitch, rows) = shape.rows(level);
                pitch * rows * shape.depth(level)
            }).sum()
        };
        let apart = if shape.volume { slice } else { before(shape.levels) };
        let at = z * apart + before(part.level) + y / edge * pitch + x / edge * bytes;
        Lines { place: self.place + at as u64, row: part.size[0] / edge * bytes, pitch, slice,
            rows: part.size[1] / edge, slices: part.size[2] }
    }
}

/// Where bytes on their way go.
pub struct Landing {
    /// The resource, and the object it then was.
    pub number: u32,
    pub serial: u32,
    pub to: Lines,
    pub from: From,
}
pub enum From {
    /// Rows so far apart in the bytes, the first `skip` in, of texels kept so.
    Bytes { skip: u32, pitch: u32, made: Made },
    /// Another place in the program's memory, read when it is this one's turn.
    Memory(Lines),
}
impl Landing {
    pub fn land(&self, bytes: &mut Vec<u8>) {
        match self.from {
            From::Memory(from) => self.to.store(&from.read()),
            From::Bytes { skip, pitch, made } => {
                let row = self.to.row as usize;
                for line in 0..(self.to.rows * self.to.slices) as usize {
                    let at = skip as usize + line * pitch as usize;
                    made.give_back(bytes, at, line * row, row);
                }
                self.to.store(&bytes[..self.to.bytes()]);
            }
        }
    }
}
