/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A set of spans where it lies (`lib.rs`), for every module that reads or takes from one.

use core::ptr::{copy as move_words, read, write};

pub const ROOM: u32 = 0;
pub const COUNT: u32 = 1;
const SPANS: u32 = 2;

#[inline(always)]
pub unsafe fn get(word: u32) -> i32 {
    read((word as usize * 4) as *const i32)
}
#[inline(always)]
pub unsafe fn set(word: u32, value: i32) {
    write((word as usize * 4) as *mut i32, value)
}

#[derive(Clone, Copy)]
pub struct Set(pub u32);

impl Set {
    #[inline(always)]
    pub unsafe fn count(self) -> u32 {
        get(self.0 + COUNT) as u32
    }
    #[inline(always)]
    pub unsafe fn start(self, k: u32) -> i32 {
        get(self.0 + SPANS + 2 * k)
    }
    #[inline(always)]
    pub unsafe fn end(self, k: u32) -> i32 {
        get(self.0 + SPANS + 2 * k + 1)
    }
    #[inline(always)]
    pub unsafe fn put(self, k: u32, start: i32, end: i32) {
        set(self.0 + SPANS + 2 * k, start);
        set(self.0 + SPANS + 2 * k + 1, end);
    }

    /// The first span that ends past `at`; as many as there are, with none.
    #[inline(always)]
    pub unsafe fn past(self, at: i32) -> u32 {
        let (mut low, mut high) = (0, self.count());
        while low < high {
            let middle = (low + high) / 2;
            if self.end(middle) > at {
                high = middle;
            } else {
                low = middle + 1;
            }
        }
        low
    }

    /// Spans `from` to `to` (exclusive) made `into` of them, those after moved: false with no room.
    #[inline(always)]
    unsafe fn splice(self, from: u32, to: u32, into: u32) -> bool {
        let count = self.count();
        let next = count - (to - from) + into;
        if next > get(self.0 + ROOM) as u32 {
            return false;
        }
        if next != count {
            let at = |k: u32| ((self.0 + SPANS + 2 * k) as usize * 4) as *mut i32;
            move_words(at(to), at(from + into), 2 * (count - to) as usize);
            set(self.0 + COUNT, next as i32);
        }
        true
    }

    pub unsafe fn add(self, mut from: i32, mut to: i32) -> bool {
        if from >= to {
            return true;
        }
        // One that ends where this begins joins it.
        let first = self.past(from - 1);
        let mut past = first;
        while past < self.count() && self.start(past) <= to {
            past += 1;
        }
        if past > first {
            from = from.min(self.start(first));
            to = to.max(self.end(past - 1));
        }
        if !self.splice(first, past, 1) {
            return false;
        }
        self.put(first, from, to);
        true
    }

    /// `[from, to)` taken out of it, `each` told what of that was in it, in order.
    #[inline(always)]
    pub unsafe fn take(self, from: i32, to: i32, mut each: impl FnMut(i32, i32)) -> bool {
        let first = self.past(from);
        let count = self.count();
        if from >= to || first == count || self.start(first) >= to {
            return true;
        }
        let mut past = first;
        while past < count && self.start(past) < to {
            past += 1;
        }
        let (start, end) = (self.start(first), self.end(past - 1));
        let (before, after) = (start < from, end > to);
        if past - first < before as u32 + after as u32 && count == get(self.0 + ROOM) as u32 {
            return false;
        }
        for k in first..past {
            each(self.start(k).max(from), self.end(k).min(to));
        }
        self.splice(first, past, before as u32 + after as u32);
        if before {
            self.put(first, start, from);
        }
        if after {
            self.put(first + before as u32, to, end);
        }
        true
    }

    /// `[from, to)` put in it with no span more: what lies between it and the next goes in too.
    pub unsafe fn add_loosely(self, from: i32, to: i32) {
        if !self.add(from, to) {
            let k = self.past(from);
            if k < self.count() {
                self.add(from, self.start(k));
            } else {
                self.add(self.end(k - 1), to);
            }
            self.add(from, to);
        }
    }

    /// What of `[from, to)` is in it moved to `into`: false where either has too little room for
    /// the worst, and nothing was moved.
    pub unsafe fn give(self, into: Set, from: i32, to: i32) -> bool {
        let first = self.past(from);
        let mut moved = 0;
        while first + moved < self.count() && self.start(first + moved) < to {
            moved += 1;
        }
        if moved == 0 || from >= to {
            return true;
        }
        let room = |set: Set| get(set.0 + ROOM) as u32 - set.count();
        if room(self) == 0 || room(into) < moved {
            return false;
        }
        self.take(from, to, |start, end| {
            into.add(start, end);
        })
    }
}
