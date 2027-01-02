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

#[path = "../../../../system/byte-spans-rust/set.rs"]
#[allow(dead_code)]
mod set;
use set::Set;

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
/// nothing is known of; with bytes that wait and that this side cannot tell of.
const CHANGED: u32 = 16;
const READ: u32 = 17;
const UNKNOWN: u32 = 18;
const WAITING: u32 = 19;
/// And one that is not.
const NOTHING: u32 = 0;
/// Of the draws passed over, those of a buffer known for this run alone.
const PASSED_BRIEF: u32 = 20;
/// Where the list of what was told of is: how many, and then each its storage's number, from, to.
const TOLD: u32 = 21;
/// Where the table of what ranges of index buffers name is.
const RANGES: u32 = 22;
const HEAD: u32 = 23;
const TOLD_MOST: u32 = 1024;
/// One that goes on from the last is joined to it up to so many bytes.
const JOINED_MOST: i32 = 64 << 10;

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

/// An entry of the table, by a pointer. Of a buffer, whether a strip may be drawn by it; of one the
/// program writes, where what was written of it and not sent is, where what its storage holds and
/// the worker's copy does not (0: nothing), its length, where in a page it begins, and its number
/// in the list told of. Of a declaration, the streams it reads. It stands while its stamp does.
const KEY: u32 = 0;
const STAMP: u32 = 1;
const READS: u32 = 2;
const MAY: u32 = 4;
const UNSENT: u32 = 5;
const STALE: u32 = 6;
const LENGTH: u32 = 7;
const OFFSET: u32 = 8;
const NUMBER: u32 = 9;
const ENTRY: u32 = 10;
const ENTRY_BITS: u32 = 9;
const PROBES: u32 = 8;

/// A range of an index buffer the recording side read: by the buffer's pointer, its first index and how
/// many, the lowest and the highest vertex they name. It stands while its stamp does.
const RANGE_FIRST: u32 = 2;
const RANGE_COUNT: u32 = 3;
const LOWEST: u32 = 4;
const HIGHEST: u32 = 5;
const RANGE: u32 = 6;
const RANGE_BITS: u32 = 10;
const RANGE_PROBES: u32 = 4;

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
/// Played, and what is known of the buffer it names stands no more: it has other storage.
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

/// How many vertices or indices so many primitives take.
#[inline(always)]
fn corners(kind: u32, primitives: i64) -> i64 {
    match kind {
        2 => primitives * 2,
        3 => primitives + 1,
        4 => primitives * 3,
        _ => primitives + 2,
    }
}

/// Whether nothing of a buffer waits: none of its bytes written since, or none it may be written.
#[inline(always)]
unsafe fn quiet(entry: u32) -> bool {
    word(entry + UNSENT) == 0
        || Set(word(entry + UNSENT)).count() == 0
            && (word(entry + STALE) == 0 || Set(word(entry + STALE)).count() == 0)
}

/// What a draw reads of a buffer and was not sent is told of: what of its storage the worker's copy
/// does not hold by whole pages, as it may be written there. False with no room for it.
unsafe fn tell(room: u32, entry: u32, from: i64, to: i64) -> bool {
    if quiet(entry) {
        return true;
    }
    let length = word(entry + LENGTH) as i64;
    let (from, to) = (from.max(0), to.min(length));
    if to <= from {
        return true;
    }
    let unsent = Set(word(entry + UNSENT));
    if word(entry + STALE) != 0 {
        let offset = word(entry + OFFSET) as i64;
        let first = ((offset + from) >> 12 << 12) - offset;
        let last = (((offset + to - 1) >> 12) + 1 << 12) - offset;
        if !Set(word(entry + STALE)).give(unsent, first.max(0) as i32, last.min(length) as i32) {
            return false;
        }
    }
    let list = room + word(room + TOLD);
    if word(list) + unsent.count() > TOLD_MOST {
        return false;
    }
    let number = word(entry + NUMBER);
    unsent.take(from as i32, to as i32, |start, end| {
        let count = word(list);
        let last = list + 1 + 3 * count;
        if count > 0
            && word(last - 3) == number
            && word(last - 1) == start as u32
            && end - word(last - 2) as i32 <= JOINED_MOST
        {
            put(last - 1, end as u32);
            return;
        }
        put(last, number);
        put(last + 1, start as u32);
        put(last + 2, end as u32);
        put(list, count + 1);
    })
}

/// Index bytes a draw has for each byte of vertices it declares, at the least: with fewer the indices
/// are read for those they name (`drawn.js`, `SCAN_RATIO`), on the recording side.
const SCAN_RATIO: i64 = 4;

/// What a range of an index buffer names, by its entry, or 0 where nobody read it since it was written.
#[inline(always)]
unsafe fn named(room: u32, pointer: u32, first: u32, count: u32) -> u32 {
    let from = (pointer ^ first).wrapping_mul(0x9E37_79B1) >> (32 - RANGE_BITS);
    for probe in 0..RANGE_PROBES {
        let entry = room + word(room + RANGES) + (from + probe & ((1 << RANGE_BITS) - 1)) * RANGE;
        if word(entry + KEY) == pointer
            && word(entry + RANGE_FIRST) == first
            && word(entry + RANGE_COUNT) == count
        {
            let stamp = word(entry + STAMP);
            return if stamp == word(room + RUN) || stamp == word(room + KEPT) { entry } else { 0 };
        }
    }
    0
}

/// NOTHING where the recording device has nothing to do for a draw: every buffer it reads is known, and
/// what of them waits to be sent is told of here; else why not. Its last argument is how many primitives,
/// the one before its first vertex or index; of one by indices, before that the vertices it declares.
#[inline(always)]
unsafe fn nothing_new(room: u32, how: u32, args: u32, length: u32) -> u32 {
    let kind = word(args);
    if word(room + FIT) == 0 {
        return CHANGED;
    }
    if length < if how == INDEXED { 5 } else { 3 } || kind > 31 || (LISTS | STRIPS) >> kind & 1 == 0 {
        return READ;
    }
    let first = word(args + length - 2) as i64;
    let count = corners(kind, word(args + length - 1) as i64);
    let places = room + word(room + PLACES);
    let run = word(room + RUN);
    let mut brief = false;
    let mut waits = false;
    let mut declared = 0;
    let (mut from, mut vertices, mut size, mut indices, mut base) = (first, count, 0, 0, 0);
    if how == INDEXED {
        let place = places + INDICES_AT * PLACE;
        indices = known(room, word(place + POINTER));
        if indices == 0 {
            return UNKNOWN;
        }
        brief = word(indices + STAMP) == run;
        // Twice the size of an index and, in its lowest bit, whether strips may be.
        let may = word(indices + MAY);
        size = (may >> 1) as i64;
        if may & 1 == 0 && STRIPS >> kind & 1 == 1 {
            return READ;
        }
        // Direct3D 9 has the first vertex among the arguments, 8 where the indices are bound.
        base = word(if length == 5 { place + BESIDE_1 } else { args + 1 }) as i32 as i64;
        from = base + word(args + length - 4) as i64;
        vertices = word(args + length - 3) as i64;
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
        if word(entry + UNSENT) != 0 {
            declared += vertices * stride as i64;
            waits |= !quiet(entry);
        }
    }
    if waits && how == INDEXED && declared >= count * size * SCAN_RATIO {
        let pointer = word(places + INDICES_AT * PLACE + POINTER);
        let range = named(room, pointer, first as u32, count as u32);
        if range == 0 {
            return WAITING;
        }
        from = base + word(range + LOWEST) as i64;
        vertices = word(range + HIGHEST) as i64 - word(range + LOWEST) as i64 + 1;
    }
    if how == INDEXED && !tell(room, indices, first * size, (first + count) * size) {
        return WAITING;
    }
    mask = if waits { word(room + MASK) } else { 0 };
    while mask != 0 {
        let place = places + mask.trailing_zeros() * PLACE;
        mask &= mask - 1;
        let (offset, stride) = (word(place + BESIDE_1) as i64, word(place + BESIDE_2) as i64);
        let at = offset + from * stride;
        if !tell(room, known(room, word(place + POINTER)), at, at + vertices * stride) {
            return WAITING;
        }
    }
    put(room + PASSED_BRIEF, word(room + PASSED_BRIEF).wrapping_add(brief as u32));
    NOTHING
}

/// A pointer is not known until it is told of again.
#[inline(always)]
unsafe fn forget(room: u32, pointer: u32, written_alone: bool) {
    let entry = known(room, pointer);
    if entry != 0 && (!written_alone || word(entry + UNSENT) != 0) {
        put(entry + STAMP, 0);
    }
}

/// The recording device makes a draw: what waits of the buffers it reads is its to take, and the places
/// of their sets may be others after.
unsafe fn forget_bound(room: u32) {
    let mut mask = word(room + MASK) & ((1 << STREAMS) - 1) | 1 << INDICES_AT;
    while mask != 0 {
        let at = room + word(room + PLACES) + mask.trailing_zeros() * PLACE;
        mask &= mask - 1;
        forget(room, word(at + POINTER), true);
    }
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
                    put(room + MASK, word(entry + READS));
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
                // The buffer's pointer is its first argument.
                if rest > 0 {
                    forget(room, word(args), false);
                }
                return at;
            }
            STATE if rest > 1 && beside(room, room + (code >> 8), word(args)) => return at,
            DRAW | INDEXED => {
                let why = nothing_new(room, how, args, rest);
                if why != NOTHING {
                    put(room + why, word(room + why).wrapping_add(1));
                    forget_bound(room);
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
