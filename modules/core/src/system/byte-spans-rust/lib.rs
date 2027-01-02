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

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

#[path = "set.rs"]
mod set;
use set::{set, Set, COUNT, ROOM};

const NO_ROOM: i32 = -1;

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
    if Set(at).give(Set(into), from, to) { 1 } else { NO_ROOM }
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
