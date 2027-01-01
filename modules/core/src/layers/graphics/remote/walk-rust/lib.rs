/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The walk of a Direct3D 8 or 9 device's command ring on the thread that records it. A state is
//! laid over the last of its kind, a draw that tells the recording device nothing new is passed
//! over, and the first record it has to play is told. `d3d8/owed-states.js` makes the room this
//! works in, lays a state alike where the ring does not lie together, and is the reference.
//! Places are the numbers of 32-bit words in the run's memory, which may be of 64-bit addresses.

#![no_std]

use core::ptr::{copy_nonoverlapping, read, write};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

/// The room's head. FIT: the primitives, a bit a D3DPT, of which the next draw reads what the last
/// one played did, with nothing of it written since, where its vertices are within LOW up to HIGH;
/// INDEXED, the same of one by indices within INDEX_LOW up to INDEX_HIGH. TAKEN: records not to be
/// played, PASSED: the draws of them. OWING: a state is owed. Then where the marks begin and the
/// values, and how many slots have a word.
const FIT: u32 = 0;
const TAKEN: u32 = 1;
const PASSED: u32 = 2;
const OWING: u32 = 3;
const MARKS: u32 = 4;
const VALUES: u32 = 5;
const SLOTS: u32 = 6;
const FIT_INDEXED: u32 = 8;
/// Each with its HIGH after it.
const LOW_VERTEX: u32 = 9;
const LOW_INDEX: u32 = 11;
const HEAD: u32 = 16;

/// An area's words: how many first and second arguments it is laid for, the words of a state,
/// where its first value and its first mark are, and the states owed, from LOW up to HIGH.
const FIRST: u32 = 0;
const SECOND: u32 = 1;
const WORDS: u32 = 2;
const FROM: u32 = 3;
const UNIT: u32 = 4;
const LOW: u32 = 5;
const HIGH: u32 = 6;

/// What a slot's word says in its low byte; the rest is its area's place in the room.
const PLAYED: u32 = 0;
const STATE: u32 = 1;
const PAIR: u32 = 2;
const TRANSFORM: u32 = 3;
const CONSTANTS: u32 = 4;
/// Played, and the next draw is as fit as before it.
const BESIDE: u32 = 5;
/// A draw: of vertices, and by indices.
const DRAW: u32 = 6;
const INDEXED: u32 = 7;

/// A mark: owed, or a state never laid, as a draw here reads it.
const OWED: u8 = 1;
const AT_ONCE: u8 = 2;

const TRANSFORMS: u32 = 32;
const WORLD: u32 = 256;
const WORLDS: u32 = 4;
/// A record's slot and its length in bytes, before its arguments.
const ARGS: u32 = 2;

#[inline(always)]
unsafe fn word(at: u32) -> u32 {
    read((at as usize * 4) as *const u32)
}

#[inline(always)]
unsafe fn put(at: u32, value: u32) {
    write((at as usize * 4) as *mut u32, value)
}

/// Lays the states a record sets; false for one that is to be played.
#[inline(always)]
unsafe fn lay(room: u32, area: u32, how: u32, args: u32, length: u32) -> bool {
    let (first, words) = (word(area + FIRST), word(area + WORDS));
    let mut state = word(args);
    let mut count = 1;
    let source;
    match how {
        STATE => {
            if state >= first {
                return false;
            }
            source = args + 1;
        }
        PAIR => {
            let second = word(area + SECOND);
            let of = word(args + 1);
            if state >= first || of >= second {
                return false;
            }
            state = state * second + of;
            source = args + 2;
        }
        TRANSFORM => {
            if state.wrapping_sub(WORLD) < WORLDS {
                state -= WORLD - TRANSFORMS;
            } else if state >= TRANSFORMS {
                return false;
            }
            // Past the type and the pointer it was copied from.
            source = args + 2;
        }
        _ => {
            count = word(args + 2);
            if state > first || count > first - state {
                return false;
            }
            source = args + 3;
        }
    }
    let marks = (word(room + MARKS) as usize * 4 + (word(area + UNIT) + state) as usize) as *mut u8;
    if how == STATE && read(marks) == AT_ONCE {
        return false;
    }
    let size = count * words;
    if source + size > args + length {
        return false;
    }
    let into = word(room + VALUES) + word(area + FROM) + state * words;
    copy_nonoverlapping((source as usize * 4) as *const u32, (into as usize * 4) as *mut u32,
        size as usize);
    for k in 0..count as usize {
        write(marks.add(k), OWED);
    }
    if state < word(area + LOW) {
        put(area + LOW, state);
    }
    if state + count > word(area + HIGH) {
        put(area + HIGH, state + count);
    }
    put(room + OWING, 1);
    true
}

/// A word of the room or a record as the signed number it is, wide enough to add up.
#[inline(always)]
unsafe fn signed(at: u32) -> i64 {
    word(at) as i32 as i64
}

/// Whether a draw tells the recording device nothing the last one it played did not. Its last
/// argument is how many primitives, the one before the first vertex or index; the vertices a draw
/// by indices says it names are no bound of those it does.
#[inline(always)]
unsafe fn alike(room: u32, how: u32, args: u32, length: u32) -> bool {
    let (fit, low) = if how == DRAW { (FIT, LOW_VERTEX) } else { (FIT_INDEXED, LOW_INDEX) };
    let fit = word(room + fit);
    let kind = word(args);
    if fit == 0 || length < 3 || kind > 31 || fit >> kind & 1 == 0 {
        return false;
    }
    let primitives = word(args + length - 1) as i64;
    let corners = match kind {
        2 => primitives * 2,
        3 => primitives + 1,
        4 => primitives * 3,
        _ => primitives + 2,
    };
    let first = word(args + length - 2) as i64;
    first >= signed(room + low) && first + corners <= signed(room + low + 1)
}

/// The place of the first record from `at` the device has to play, or `end`. One that is no whole
/// record is told too: who plays it says so.
///
/// # Safety
/// The room is as `owed-states.js` makes it, and every word up to `end` is the ring's.
#[no_mangle]
pub unsafe extern "C" fn next(room: u32, mut at: u32, end: u32) -> u32 {
    let slots = word(room + SLOTS);
    while at < end {
        let slot = word(at);
        let length = word(at + 1) >> 2;
        if slot >= slots || length < ARGS || length > end - at {
            return at;
        }
        let code = word(room + HEAD + slot);
        let how = code & 0xff;
        let taken = match how {
            PLAYED => false,
            BESIDE => return at,
            DRAW | INDEXED => {
                if !alike(room, how, at + ARGS, length - ARGS) {
                    return at;
                }
                put(room + PASSED, word(room + PASSED).wrapping_add(1));
                true
            }
            STATE..=CONSTANTS => lay(room, room + (code >> 8), how, at + ARGS, length - ARGS),
            _ => false,
        };
        if !taken {
            put(room + FIT, 0);
            put(room + FIT_INDEXED, 0);
            return at;
        }
        put(room + TAKEN, word(room + TAKEN).wrapping_add(1));
        at += length;
    }
    end
}
