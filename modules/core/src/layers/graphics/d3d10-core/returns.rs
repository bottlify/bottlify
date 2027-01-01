/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Bytes of the GPU's on their way back: what a frame copies where it can be read is asked for as
//! the frame has gone, and given out in the order it was asked in, whenever it comes.
use crate::counts::Counted;
use crate::frame::Frame;
use crate::staged::Landing;
use crate::table::*;
use alloc::collections::VecDeque;
use alloc::vec::Vec;

const MAP_READ: u32 = 1;
const COPY_DST: u32 = 8;

/// What the bytes are for.
pub enum What {
    Counts(Vec<Counted>),
    Landing(Landing),
}

pub struct Returned {
    /// None of bytes that are the program's own, which wait their turn alone.
    buffer: Number,
    room: u32,
    pub bytes: Vec<u8>,
    pub what: What,
    asked: bool,
    /// Whether they came, once that is known.
    pub came: Option<bool>,
}

#[derive(Default)]
pub struct Returns {
    all: VecDeque<Returned>,
    /// What was read and is to be read into again.
    spares: Vec<(Number, u32, Vec<u8>)>,
}

impl Returns {
    /// A buffer of this frame's for so many bytes, which are `what`.
    pub fn buffer(&mut self, bytes: u32, what: What, frame: &mut Frame) -> Number {
        let room = bytes.next_multiple_of(4).next_power_of_two();
        let found = self.spares.iter().position(|one| one.1 == room);
        let (buffer, _, mut held) = match found {
            Some(at) => self.spares.swap_remove(at),
            None => (frame.numbers.make(Kind::Buffer, &Words::buffer(room, MAP_READ | COPY_DST)),
                room, Vec::new()),
        };
        held.clear();
        held.resize(bytes.next_multiple_of(4) as usize, 0);
        self.all.push_back(Returned { buffer, room, bytes: held, what, asked: false, came: None });
        buffer
    }
    /// The program's own bytes, behind those that are on their way.
    pub fn behind(&mut self, bytes: Vec<u8>, what: What) {
        self.all.push_back(Returned { buffer: NONE, room: 0, bytes, what, asked: true,
            came: Some(true) });
    }
    /// What the frame being made is to have back.
    pub fn of_frame(&mut self) -> impl Iterator<Item = &mut Returned> {
        self.all.iter_mut().filter(|one| !one.asked)
    }
    /// The frame has gone: its bytes are asked for.
    pub fn ask(&mut self) {
        for one in self.of_frame() {
            one.asked = true;
            let bytes = one.bytes.len() as u32;
            // They lie still till the answer: the list may move, and what it names does not.
            unsafe { read_buffer(one.buffer, 0, one.bytes.as_mut_ptr(), bytes) };
        }
    }
    /// A buffer's bytes are there, or never will be.
    pub fn came(&mut self, buffer: Number, whether: bool) {
        if let Some(one) = self.all.iter_mut().find(|one| one.asked && one.buffer == buffer) {
            one.came = Some(whether);
        }
    }
    /// The next whose turn it is, if its bytes are there.
    pub fn next(&mut self) -> Option<Returned> {
        self.all.front()?.came?;
        self.all.pop_front()
    }
    pub fn spare(&mut self, one: Returned) {
        if one.buffer != NONE {
            self.spares.push((one.buffer, one.room, one.bytes));
        }
    }
}
