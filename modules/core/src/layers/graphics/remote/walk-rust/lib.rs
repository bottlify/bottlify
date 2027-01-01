/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The walk of a Direct3D 8 or 9 device's command ring on the thread that records it. A state and
//! a binding are laid over the last of their kind, a draw that tells the recording device nothing
//! new is passed over, and the first record it has to play is told. `d3d8/owed-states.js` makes
//! the room this works in and what is owed there, and lays the states alike where the ring does
//! not lie together. Places are the numbers of 32-bit words in the run's memory, which may be of
//! 64-bit addresses; within the room, from its first.

#![no_std]

use core::ptr::{copy_nonoverlapping, read, write};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

/// The room's head. FIT: the last draw played drew, with the states, the target and what it reads
/// of a declaration (MASK, a bit a stream) as they are now. TAKEN: records not to be played, PASSED:
/// the draws of them. OWING: a state is owed, BOUND: the
/// places a binding is owed at, a bit each in two words. Where the marks, the values, the
/// places and the table begin, and how many slots have a word. RUN and KEPT: the stamps of an entry
/// that stands. OBJECTS: of those the run's records name, the next.
const FIT: u32 = 0;
const TAKEN: u32 = 1;
const PASSED: u32 = 2;
const OWING: u32 = 3;
const MARKS: u32 = 4;
const VALUES: u32 = 5;
const SLOTS: u32 = 6;
const MASK: u32 = 8;
const RUN: u32 = 9;
const KEPT: u32 = 10;
const OBJECTS: u32 = 11;
const BOUND: u32 = 12;
const TABLE: u32 = 13;
const PLACES: u32 = 14;
const BOUND_MORE: u32 = 15;
/// Draws that were to be played, by why: something had changed since the last that drew, or that
/// one was not asked about; of a kind, or with a layout, the processor may read; over a buffer
/// nothing is known of; with bytes that wait to be sent.
const CHANGED: u32 = 16;
const READ: u32 = 17;
const UNKNOWN: u32 = 18;
const WAITING: u32 = 19;
/// And one that is not.
const NOTHING: u32 = 0;
/// Of the draws passed over, those of a buffer known for this run alone.
const PASSED_BRIEF: u32 = 20;
const HEAD: u32 = 21;

/// A place a program binds at: OWED, the object's number in the run and 1, or FORMAT for a vertex
/// format; its pointer; and the arguments beside. The streams are first, and then these.
const OWED_AT: u32 = 0;
const POINTER: u32 = 1;
const BESIDE_1: u32 = 2;
const BESIDE_2: u32 = 3;
const PLACE: u32 = 4;
const STREAMS: u32 = 16;
const INDICES_AT: u32 = 16;
const DECLARATION_AT: u32 = 17;
const TEXTURES_AT: u32 = 20;
const TEXTURES: u32 = 16;
const FORMAT_OWED: u32 = u32::MAX;

/// An entry of the table, by a pointer: of a buffer, the bytes from LOW up to HIGH of which none
/// waits to be sent, and whether a strip may be drawn by them; of a declaration, the streams it
/// reads. It stands while its stamp does.
const KEY: u32 = 0;
const STAMP: u32 = 1;
const LOW_BYTE: u32 = 2;
const HIGH_BYTE: u32 = 3;
const MAY: u32 = 4;
const ENTRY: u32 = 8;
const ENTRY_BITS: u32 = 9;
const PROBES: u32 = 8;

/// An area's words: how many first and second arguments it is laid for, the words of a state,
/// where its first value and its first mark are, and the states owed, from LOW up to HIGH.
const FIRST: u32 = 0;
const SECOND: u32 = 1;
const WORDS: u32 = 2;
const FROM: u32 = 3;
const UNIT: u32 = 4;
const LOW: u32 = 5;
const HIGH: u32 = 6;

/// What a slot's word says in its low byte; the rest is its area's place in the room, a binding's
/// place, or 1 where a stream has an offset and the indices a base vertex. PLAYED: it may write a
/// buffer and bind another, so what is known of either stands no more.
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
/// Played, and the next draw has to be.
const UNFIT: u32 = 8;
const STREAM: u32 = 9;
const INDICES: u32 = 10;
const TEXTURE: u32 = 11;
const BIND: u32 = 12;
const FORMAT: u32 = 13;
/// Played, and what is known of a buffer for this run alone stands no more: one has other storage.
const MOVED: u32 = 14;

/// D3DPT_LINELIST and D3DPT_TRIANGLELIST, and the strips of both, a bit each: a fan and points
/// may have the processor read a buffer.
const LISTS: u32 = 1 << 2 | 1 << 4;
const STRIPS: u32 = 1 << 3 | 1 << 5;

/// A mark: owed, or a state never laid, as a draw here reads it.
const OWED: u8 = 1;
const AT_ONCE: u8 = 2;
/// And one that is played so, after which a draw reads what it read before.
const AT_ONCE_BESIDE: u8 = 3;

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
    if how == STATE && read(marks) >= AT_ONCE {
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

/// The table's entry of a pointer that stands, or 0.
#[inline(always)]
unsafe fn known(room: u32, pointer: u32) -> u32 {
    if pointer == 0 {
        return 0;
    }
    let from = pointer.wrapping_mul(0x9E37_79B1) >> (32 - ENTRY_BITS);
    for probe in 0..PROBES {
        let entry = room + word(room + TABLE) + (from + probe & ((1 << ENTRY_BITS) - 1)) * ENTRY;
        if word(entry + KEY) == pointer {
            let stamp = word(entry + STAMP);
            return if stamp == word(room + RUN) || stamp == word(room + KEPT) { entry } else { 0 };
        }
    }
    0
}

/// Whether bytes `from` up to `to` of an entry's buffer were all sent.
#[inline(always)]
unsafe fn sent(entry: u32, from: i64, to: i64) -> bool {
    let (low, high) = (signed(entry + LOW_BYTE), signed(entry + HIGH_BYTE));
    (low == i32::MIN as i64 || from >= low) && (high == i32::MAX as i64 || to <= high)
}

/// NOTHING where a draw tells the recording device nothing: every buffer it reads is known, with none of
/// what it may read of it waiting to be sent; else why not. Its last argument is how many primitives, the one
/// before its first vertex or index. A draw by indices may name any vertex, whatever it says.
#[inline(always)]
unsafe fn nothing_new(room: u32, how: u32, args: u32, length: u32) -> u32 {
    let kind = word(args);
    if word(room + FIT) == 0 {
        return CHANGED;
    }
    if length < 3 || kind > 31 || (LISTS | STRIPS) >> kind & 1 == 0 {
        return READ;
    }
    let primitives = word(args + length - 1) as i64;
    let first = word(args + length - 2) as i64;
    let corners = match kind {
        2 => primitives * 2,
        3 => primitives + 1,
        4 => primitives * 3,
        _ => primitives + 2,
    };
    let places = room + word(room + PLACES);
    let run = word(room + RUN);
    let mut brief = false;
    if how == INDEXED {
        let entry = known(room, word(places + INDICES_AT * PLACE + POINTER));
        if entry == 0 {
            return UNKNOWN;
        }
        brief = word(entry + STAMP) == run;
        // Twice the size of an index and, in its lowest bit, whether strips may be.
        let may = word(entry + MAY);
        let size = (may >> 1) as i64;
        if may & 1 == 0 && STRIPS >> kind & 1 == 1 {
            return READ;
        }
        if !sent(entry, first * size, (first + corners) * size) {
            return WAITING;
        }
    }
    let mut mask = word(room + MASK);
    while mask != 0 {
        let place = places + mask.trailing_zeros() * PLACE;
        mask &= mask - 1;
        let entry = known(room, word(place + POINTER));
        let (offset, stride) = (word(place + BESIDE_1), word(place + BESIDE_2));
        if entry == 0 {
            return UNKNOWN;
        }
        brief |= word(entry + STAMP) == run;
        // A stride of whole words and an offset of them is one any draw can be folded into.
        if stride == 0 || (offset | stride) & 3 != 0 {
            return READ;
        }
        let whole = signed(entry + LOW_BYTE) == i32::MIN as i64
            && signed(entry + HIGH_BYTE) == i32::MAX as i64;
        if !whole {
            let from = offset as i64 + first * stride as i64;
            if how == INDEXED || !sent(entry, from, from + corners * stride as i64) {
                return WAITING;
            }
        }
    }
    put(room + PASSED_BRIEF, word(room + PASSED_BRIEF).wrapping_add(brief as u32));
    NOTHING
}

/// Whether a state is one played at once that leaves the next draw as fit as it was.
#[inline(always)]
unsafe fn beside(room: u32, area: u32, state: u32) -> bool {
    let marks = word(room + MARKS) as usize * 4 + (word(area + UNIT) + state) as usize;
    state < word(area + FIRST) && read(marks as *const u8) == AT_ONCE_BESIDE
}

/// Marks a place as owed.
#[inline(always)]
unsafe fn owe(room: u32, place: u32) {
    let bits = room + if place < 32 { BOUND } else { BOUND_MORE };
    put(bits, word(bits) | 1 << (place & 31));
}

/// A binding laid at its place.
#[inline(always)]
unsafe fn bind(room: u32, place: u32, pointer: u32, one: u32, two: u32) {
    let at = room + word(room + PLACES) + place * PLACE;
    let object = word(room + OBJECTS) + 1;
    put(room + OBJECTS, object);
    put(at + OWED_AT, object);
    put(at + POINTER, pointer);
    put(at + BESIDE_1, one);
    put(at + BESIDE_2, two);
    owe(room, place);
}

/// Lays what a record binds; false for one that is to be played.
#[inline(always)]
unsafe fn lay_binding(room: u32, how: u32, of: u32, args: u32, length: u32) -> bool {
    match how {
        STREAM => {
            let at = word(args);
            let pointer = word(args + 1);
            // None leaves the offset and the stride of the last, and no draw reads what was there.
            if at >= STREAMS || pointer == 0 || length < 3 + of {
                return false;
            }
            bind(room, at, pointer, if of == 1 { word(args + 2) } else { 0 }, word(args + 2 + of));
            if of == 0 {
                // Direct3D 8 tells of every stream there is.
                put(room + MASK, word(room + MASK) | 1 << at);
            }
        }
        INDICES => bind(room, INDICES_AT, word(args), if of == 1 { word(args + 1) } else { 0 }, 0),
        TEXTURE => {
            if word(args) >= TEXTURES {
                return false;
            }
            bind(room, TEXTURES_AT + word(args), word(args + 1), 0, 0);
        }
        BIND => {
            if of == DECLARATION_AT {
                let pointer = word(args);
                if pointer == 0 {
                    return false;
                }
                let entry = known(room, pointer);
                if entry == 0 {
                    // Which streams it reads is told by the draw after it: until then, any.
                    put(room + FIT, 0);
                    put(room + MASK, (1 << STREAMS) - 1);
                } else {
                    put(room + MASK, word(entry + LOW_BYTE));
                }
            }
            bind(room, of, word(args), 0, 0);
        }
        _ => {
            let format = word(args);
            // None changes nothing, and one with no position is refused.
            if format & 0xe == 0 {
                return false;
            }
            let at = room + word(room + PLACES) + DECLARATION_AT * PLACE;
            put(at + OWED_AT, FORMAT_OWED);
            put(at + POINTER, 0);
            put(at + BESIDE_1, format);
            owe(room, DECLARATION_AT);
            put(room + MASK, 1);
        }
    }
    true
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
        let (args, rest) = (at + ARGS, length - ARGS);
        let taken = match how {
            BESIDE => return at,
            UNFIT => false,
            MOVED => {
                put(room + RUN, word(room + RUN).wrapping_add(1) & 0x7fff_ffff);
                return at;
            }
            STATE if rest > 1 && beside(room, room + (code >> 8), word(args)) => return at,
            DRAW | INDEXED => {
                let why = nothing_new(room, how, args, rest);
                if why != NOTHING {
                    put(room + why, word(room + why).wrapping_add(1));
                    return at;
                }
                put(room + PASSED, word(room + PASSED).wrapping_add(1));
                true
            }
            STATE..=CONSTANTS => lay(room, room + (code >> 8), how, args, rest),
            STREAM..=FORMAT => lay_binding(room, how, code >> 8, args, rest),
            _ => {
                debug_assert!(how == PLAYED);
                put(room + RUN, word(room + RUN).wrapping_add(1) & 0x7fff_ffff);
                for place in 0..=INDICES_AT {
                    put(room + word(room + PLACES) + place * PLACE + POINTER, 0);
                }
                false
            }
        };
        if !taken {
            put(room + FIT, 0);
            return at;
        }
        put(room + TAKEN, word(room + TAKEN).wrapping_add(1));
        at += length;
    }
    end
}

/// The room `names` works in, by word: how many it found, them, and the pointers an object is
/// known by, each at the place that is its number.
const COUNT: u32 = 0;
const FOUND: u32 = 1;
const MOST_FOUND: u32 = 1023;
const POINTERS: u32 = FOUND + MOST_FOUND;
const POINTER_BITS: u32 = 13;

/// The objects the records from `at` name, by number and 1, 0 for none. Answers the place of the
/// record it stops at, none of whose objects are told: no whole one, one that names a pointer not
/// known, or the first there is no room for. `which` has a word a slot, a bit an argument that is
/// an object.
///
/// # Safety
/// The room is as `ring-names.js` makes it, and every word up to `end` is the ring's.
#[no_mangle]
pub unsafe extern "C" fn names(room: u32, which: u32, slots: u32, mut at: u32, end: u32) -> u32 {
    let mut told = 0;
    'records: while at < end {
        let slot = word(at);
        let length = word(at + 1) >> 2;
        if slot >= slots || length < ARGS || length > end - at {
            break;
        }
        let mut left = word(which + slot);
        if told + left.count_ones() > MOST_FOUND || length - ARGS < 32 - left.leading_zeros() {
            break;
        }
        let mut count = told;
        while left != 0 {
            let pointer = word(at + ARGS + left.trailing_zeros());
            left &= left - 1;
            let mut found = 0;
            if pointer != 0 {
                let from = pointer.wrapping_mul(0x9E37_79B1) >> (32 - POINTER_BITS);
                for probe in 0..PROBES {
                    let number = from + probe & ((1 << POINTER_BITS) - 1);
                    if word(room + POINTERS + number) == pointer {
                        found = number + 1;
                        break;
                    }
                }
                if found == 0 {
                    break 'records;
                }
            }
            put(room + FOUND + count, found);
            count += 1;
        }
        told = count;
        at += length;
    }
    put(room + COUNT, told);
    at
}
