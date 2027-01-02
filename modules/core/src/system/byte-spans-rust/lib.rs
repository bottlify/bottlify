/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Sets of bytes of one buffer, as spans: what of it was written and not sent yet, what its watch
//! was asked of. A set is a word of how many spans it may hold, one of how many it does, then a
//! start and an end (exclusive) each, in order, apart by a byte at least. Every place is the
//! number of a 32-bit word of the memory. Nothing is allocated: a call a set has no room for says
//! so (`NO_ROOM`), having changed nothing, and its caller makes it anew in a longer one (`copy`),
//! or asks again `loosely` where the run has no room: more may be in the set then, never less.

#![no_std]

use core::ptr::{copy as move_words, read, write};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

const ROOM: u32 = 0;
const COUNT: u32 = 1;
const SPANS: u32 = 2;
const NO_ROOM: i32 = -1;

#[inline(always)]
unsafe fn get(word: u32) -> i32 {
    read((word as usize * 4) as *const i32)
}
#[inline(always)]
unsafe fn set(word: u32, value: i32) {
    write((word as usize * 4) as *mut i32, value)
}

#[derive(Clone, Copy)]
struct Set(u32);

impl Set {
    #[inline(always)]
    unsafe fn count(self) -> u32 {
        get(self.0 + COUNT) as u32
    }
    #[inline(always)]
    unsafe fn start(self, k: u32) -> i32 {
        get(self.0 + SPANS + 2 * k)
    }
    #[inline(always)]
    unsafe fn end(self, k: u32) -> i32 {
        get(self.0 + SPANS + 2 * k + 1)
    }
    #[inline(always)]
    unsafe fn put(self, k: u32, start: i32, end: i32) {
        set(self.0 + SPANS + 2 * k, start);
        set(self.0 + SPANS + 2 * k + 1, end);
    }

    /// The first span that ends past `at`; as many as there are, with none.
    #[inline(always)]
    unsafe fn past(self, at: i32) -> u32 {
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

    unsafe fn add(self, mut from: i32, mut to: i32) -> bool {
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
    unsafe fn take(self, from: i32, to: i32, mut each: impl FnMut(i32, i32)) -> bool {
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
    unsafe fn add_loosely(self, from: i32, to: i32) {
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
}

/// An empty set of at most `room` spans.
#[no_mangle]
pub unsafe extern "C" fn begin(at: u32, room: i32) {
    set(at + ROOM, room);
    set(at + COUNT, 0);
}

/// The set at `from` copied into the longer one at `to`.
#[no_mangle]
pub unsafe extern "C" fn copy(from: u32, to: u32) {
    let count = Set(from).count();
    set(to + COUNT, count as i32);
    for k in 0..count {
        Set(to).put(k, Set(from).start(k), Set(from).end(k));
    }
}

/// All of `[from, to)` put in it: 1, or `NO_ROOM`.
#[no_mangle]
pub unsafe extern "C" fn add(at: u32, from: i32, to: i32, loosely: i32) -> i32 {
    if loosely != 0 {
        Set(at).add_loosely(from, to);
        return 1;
    }
    if Set(at).add(from, to) { 1 } else { NO_ROOM }
}

/// The set is `[from, to)` alone, or nothing.
#[no_mangle]
pub unsafe extern "C" fn reset(at: u32, from: i32, to: i32) {
    set(at + COUNT, (from < to) as i32);
    Set(at).put(0, from, to);
}

/// What of `[from, to)` is in it, out of it and into the words at `out`, a start and an end each,
/// as many as the set had at the most: how many words, or `NO_ROOM`. Loosely, it stays in it.
#[no_mangle]
pub unsafe extern "C" fn take(at: u32, from: i32, to: i32, out: u32, loosely: i32) -> i32 {
    let mut words = 0;
    let done = Set(at).take(from, to, |start, end| {
        set(out + words, start);
        set(out + words + 1, end);
        words += 2;
    });
    if !done && loosely != 0 {
        // One span reaches past both ends: all that was asked of is in it.
        set(out, from);
        set(out + 1, to);
        return 2;
    }
    if done { words as i32 } else { NO_ROOM }
}

/// What of `[from, to)` is in the set at `at` moved to the one at `into`: 1, or `NO_ROOM`, where
/// either has too little for the worst: nothing was moved.
#[no_mangle]
pub unsafe extern "C" fn give(at: u32, into: u32, from: i32, to: i32, loosely: i32) -> i32 {
    if loosely != 0 {
        if !Set(at).take(from, to, |start, end| Set(into).add_loosely(start, end)) {
            Set(into).add_loosely(from, to);
        }
        return 1;
    }
    let room = |set: Set| get(set.0 + ROOM) as u32 - set.count();
    if room(Set(at)) == 0 || room(Set(into)) < Set(at).count() {
        return NO_ROOM;
    }
    Set(at).take(from, to, |start, end| {
        Set(into).add(start, end);
    });
    1
}

/// The first byte from `from` on, below `to`, that is not in it where `inside` is 0, or is: `to`
/// with none.
#[no_mangle]
pub unsafe extern "C" fn find(at: u32, from: i32, to: i32, inside: i32) -> i32 {
    let its = Set(at);
    let k = its.past(from);
    let found = if k == its.count() {
        if inside != 0 { to } else { from }
    } else if inside != 0 {
        its.start(k).max(from)
    } else if its.start(k) > from {
        from
    } else {
        its.end(k)
    };
    found.min(to)
}

/// Where what is not in it around byte `from` begins; `from` where that is in it.
#[no_mangle]
pub unsafe extern "C" fn clear_from(at: u32, from: i32) -> i32 {
    let its = Set(at);
    let k = its.past(from);
    if k < its.count() && its.start(k) <= from {
        from
    } else if k == 0 {
        0
    } else {
        its.end(k - 1)
    }
}
