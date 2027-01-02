/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What the command ring's block says of a context (seam/block.js): the words its routines check
//! and keep, given by the context after a call of the host's, and taken back where a run of the
//! ring was played without the calls that made them so.

use super::*;
use core::sync::atomic::Ordering::Relaxed;

const BOUND: usize = MIRROR + 9;
const ROW: usize = 8;
pub const POINTED_WORDS: usize = 18 * ROW;
/// The bit of what no routine draws by itself (`GL_ARRAY_BIT.HOST`).
const HOST: u32 = 31;
/// Dense texture slots: each one's place among `GL_TEXTURE_SLOTS`, and its target.
const SLOTS: [(usize, u32); texture::TARGET_COUNT] = [(0, 0xde1), (1, 0x8513), (3, 0xde0),
    (2, 0x806f), (5, 0x8c1a), (7, 0x9009), (8, 0x8c2a), (9, 0x9100), (10, 0x9102), (4, 0x84f5),
    (6, 0x8c18)];
/// Which call a row of pointers is of (`GL_POINTERS.KIND`).
const OF_VERTICES: u32 = 1;
const OF_NORMALS: u32 = 2;
const OF_COLOURS: u32 = 3;
const OF_COORDINATES: u32 = 4;
const OF_ATTRIBUTES: u32 = 5;

#[no_mangle]
pub unsafe extern "C" fn mirror_sources(state: *mut State) {
    let s = &mut *state;
    s.copy_within(ARRAY..ELEMENT+1, MIRROR);
    s[MIRROR+2] = s[CLIENT];
    s[MIRROR+8] = (s[immediate::ACTIVE]!=0) as u32;
    // An element for so many instances is read apart from the vertices a draw names.
    let apart = ((0..16).any(|k| s[ARRAYS + 8*k + 7] != 0) as u32) << HOST;
    s[MIRROR+3] = s[VERTEX_MASK] | s[GENERIC_MASK] | s[vao::EXTRA] | apart;
    let mut clients = apart;
    for k in 0..16 {
        if s[ARRAYS + 8*k] == 0 { clients |= 1<<k; }
    }
    if s[vao::EDGE]==0 { clients |= 1<<16; }
    if s[vao::INDEX]==0 { clients |= 1<<17; }
    s[MIRROR+4] = clients;
    s[MIRROR+6] = framebuffer::query(s,0x8ca6);
    s[MIRROR+7] = framebuffer::query(s,0x8caa);
    s[MIRROR+5] = s[glsl::CURRENT];
}

#[no_mangle]
pub unsafe extern "C" fn mirror(state: *mut State) {
    mirror_sources(state);
    let s = &mut *state;
    s[BOUND] = s[UNIT];
    s[BOUND+1] = s[VP];
    s[BOUND+2] = s[FP];
    s[BOUND+3] = s[MATRIX];
    // GL_BOUND counts saved matrices, unlike the one-based GL queries.
    // The word after the modelview's and the projection's: whether arrays are locked.
    s[BOUND + 6] = vao::locked(s) as u32;
    // And how pixels are unpacked: the rows' alignment and length, and whether there is more.
    let unpack = buffer::pixels::unpacking(s);
    s[BOUND + 7..BOUND + 10].copy_from_slice(&unpack);
    for stack in 0..18 {
        s[BOUND + 4 + stack + 4 * (stack > 1) as usize] = matrix::depth(s, stack) as u32;
    }
    for unit in 0..16 {
        for (slot, &(word, _)) in SLOTS.iter().enumerate() {
            s[BOUND + 26 + 16 * unit + word] = texture::bound_name(s, unit, slot);
        }
    }
}

/// The call that would set an array as it is, as its routine leaves it in the block: nothing where
/// no such call does, which the block takes for not known.
fn pointed(s: &State, slot: usize) -> Option<[u32; ROW]> {
    let a = &s[ARRAYS + 8 * slot..ARRAYS + 8 * slot + 8];
    let (size, ty, norm, stride, at) = (a[3], a[4], a[5], a[6], a[1]);
    let point = &s[ARRAYS + 128 + 8 * slot..ARRAYS + 136 + 8 * slot];
    // Its own binding, its numbers made floats, its address in the first 4 GiB.
    if point[4] != slot as u32 || point[5] != 0 || point[6] != 0 || point[7] != 0 {
        return None;
    }
    if matches!(slot, 1 | 6 | 7) {
        return Some([OF_ATTRIBUTES, slot as u32, size, ty, norm, stride, at, 0]);
    }
    let long = matches!(ty, 0x1402 | 0x1404 | 0x1406 | 0x140a);
    match slot {
        0 if norm == 0 && size >= 2 && long => Some([OF_VERTICES, size, ty, stride, at, 0, 0, 0]),
        2 if norm != 0 && size == 3 && (long || ty == 0x1400) =>
            Some([OF_NORMALS, ty, stride, at, 0, 0, 0, 0]),
        3 if norm != 0 && size >= 3 && (long || matches!(ty, 0x1400..=0x1405)) =>
            Some([OF_COLOURS, size, ty, stride, at, 0, 0, 0]),
        8..=15 if norm == 0 && long => Some([OF_COORDINATES, size, ty, stride, at, 0, 0, 0]),
        _ => None,
    }
}

#[no_mangle]
pub extern "C" fn pointed_at(s: &State) -> u32 {
    &s[POINTED] as *const u32 as u32
}

#[no_mangle]
pub unsafe extern "C" fn mirror_pointers(s: &mut State) {
    mirror_sources(s);
    let read = s[MIRROR + 3] & s[MIRROR + 4];
    for slot in 0..POINTED_WORDS / ROW {
        let row = if slot < 16 && read >> slot & 1 != 0 { pointed(s, slot) } else { None };
        let to = POINTED + ROW * slot;
        s[to..to + ROW].copy_from_slice(&row.unwrap_or_default());
    }
}

/// What is bound and where the arrays are, taken from a block whose routines made those calls:
/// each as its own call does it, which was without an error. `block` is its words from
/// `GL_BLOCK.ARRAY_BUFFER` on, `bound` and `pointers` the places of theirs among them.
#[no_mangle]
pub unsafe extern "C" fn take_bound(s: &mut State, block: *const u32, bound: usize, pointers: usize) {
    mirror(s);
    // A pointer is set between glBegin and glEnd too.
    let active = core::mem::take(&mut s[immediate::ACTIVE]);
    let word = |k: usize| *block.add(k);
    for slot in 0..POINTED_WORDS / ROW {
        let on = word(3) >> slot & 1 != 0;
        if (s[MIRROR + 3] >> slot & 1 != 0) != on {
            if slot < 16 { vao::enable(s, slot, on); } else { toggle(s, vao::EXTRA, 1 << slot, on); }
        }
        let row = core::slice::from_raw_parts(block.add(pointers + ROW * slot), ROW);
        // The array is of the buffer bound then, a texture's of its own client unit.
        s[ARRAY] = row[7];
        s[CLIENT] = slot.saturating_sub(8) as u32 & 7;
        match row[0] {
            OF_VERTICES => apply_call(s, glVertexPointer, &row[1..5], 0),
            OF_NORMALS => apply_call(s, glNormalPointer, &row[1..4], 0),
            OF_COLOURS => apply_call(s, glColorPointer, &row[1..5], 0),
            OF_COORDINATES => apply_call(s, glTexCoordPointer, &row[1..5], 0),
            OF_ATTRIBUTES => vao::attrib_pointer(s, row[1] as usize, row[2], row[3],
                row[4] & 255, row[5], row[6], 0),
            _ => true,
        };
    }
    buffer::bind(s, 0x8892, word(0));
    buffer::bind(s, 0x8893, word(1));
    s[CLIENT] = word(2);
    for (k, target) in [0x8620, 0x8804].into_iter().enumerate() {
        let name = word(bound + 1 + k);
        if name != s[BOUND + 1 + k] { assembly::bind(s, target, name); }
    }
    for unit in 0..16 {
        for (at, target) in SLOTS {
            let at = 26 + 16 * unit + at;
            let name = word(bound + at);
            if name != s[BOUND + at] {
                s[UNIT] = unit as u32;
                texture::bind(s, target, name);
            }
        }
    }
    s[UNIT] = word(bound);
    s[immediate::ACTIVE] = active;
}

/// How the runs played from here on are to be (`play_ring`): `table` has a byte a call of `slots`,
/// what is left of it to the context that draws and, above, what it is (`RING_WALK`, commands.js);
/// a table more, each `step` bytes on, for each mix of kinds a run has written into. 0 for one that
/// is told what the run's lists are. A record of `least` words or more has its list looked at.
#[no_mangle]
pub extern "C" fn leaves(s: &mut State, table: u32, slots: u32, step: u32, least: u32) {
    s[LEAVES..LEAVES + 4].copy_from_slice(&[table, slots, step, least]);
}

/// Left where the next of its kind undoes it: made before a call that is made.
const UNDONE: u8 = 2;
/// What is left of a call, the kinds it writes into, and where the count of a draw by indices is.
const LEFT: u8 = 3;
const WRITES: u8 = 3;
const COUNT: u8 = 3;
/// The most lists a run marks: those of the longest ring.
const MARKS: usize = 1024;
/// Whether a list's bytes are the program's still, and both sides have it (1), or the record's are
/// to be handed on (2); 0 for a draw by its record.
const STILL: u32 = 102;

/// Plays a run of the ring. `marks`: how many lists are named by the program's address, and a pair
/// each, its record's first word and how: told of, or found and written where this context answers
/// for one that draws (`leaves`), in the one pass it makes. `from`: where it goes on after a call
/// that stopped the core (`played`), in words.
#[no_mangle]
pub unsafe extern "C" fn play_ring(state: *mut State, data: *const u32, words: u32, marks: *mut u32,
    from: u32) -> i32 {
    let input = core::slice::from_raw_parts(data, words as usize);
    let (table, slots, step, least) = {
        let s = &*state;
        (s[LEAVES], s[LEAVES + 1], s[LEAVES + 2], s[LEAVES + 3] as usize)
    };
    let of = |op: u32, woken: u32| if table == 0 || op >= slots { 0 }
        else { *((table + woken * step + op) as *const u8) };
    let told = if table == 0 { *marks as usize } else { 0 };
    let pairs = marks.add(1);
    let from = from as usize;
    let (mut at, mut calls, mut mark, mut woken) = (from, 0, 0, 0);
    if from != 0 {
        mark = *marks as usize;
        if table == 0 { mark = (0..told).find(|&k| *pairs.add(2 * k) as usize >= from).unwrap_or(told); }
    }
    let mut waiting = None;
    let unit = (*state)[UNIT];
    while at < input.len() {
        if at + 2 > input.len() { return -1; }
        let length = input[at + 1] as usize;
        let next = at + length / 4;
        if length < 8 || length & 3 != 0 || next > input.len() { return -1; }
        PLAYED.store((next - from) as u32, Relaxed);
        let op = input[at];
        let kind = of(op, woken);
        let writes = (kind >> 2 & WRITES) as u32;
        if step != 0 && writes & !woken != 0 {
            // What it writes into is bound by calls left until now.
            let before = woken;
            woken |= writes;
            // From the unit the run began at, as its choices of one are made again.
            (*state)[UNIT] = unit;
            waiting = catch_up(&mut *state, &input[..at], |op| of(op, before), |op| of(op, woken));
        }
        let p = &input[at + 2..next];
        let mut mode = 0;
        if table == 0 {
            if mark < told && *pairs.add(2 * mark) as usize == at {
                mode = *pairs.add(2 * mark + 1);
                mark += 1;
            }
        } else if kind >> 4 & COUNT != 0 && next - at >= least && mark < MARKS {
            mode = still(p, (kind >> 4 & COUNT) as usize);
            if mode != 0 {
                *pairs.add(2 * mark) = at as u32;
                *pairs.add(2 * mark + 1) = mode;
                mark += 1;
                *marks = mark as u32;
            }
        }
        let left = kind & LEFT;
        if left == UNDONE { waiting = Some(at); }
        if left == 0 {
            if let Some(before) = waiting.take() {
                // Lost alone, if it stops the core: this one is still to be made.
                if at > from { PLAYED.store((at - from) as u32, Relaxed); }
                make(&mut *state, input, before);
                PLAYED.store((next - from) as u32, Relaxed);
            }
        }
        if (left == 0 || checked(op)) && !apply(&mut *state, op, p, mode) {
            left_out(&mut *state, op);
        }
        at = next;
        calls += 1;
    }
    if table != 0 { *marks = mark as u32; }
    if (*state)[DEFER] == 0 { drain(&mut *state); }
    PLAYED.store(0, Relaxed);
    calls
}

unsafe fn make(s: &mut State, input: &[u32], at: usize) {
    apply(s, input[at], &input[at + 2..at + input[at + 1] as usize / 4], 0);
}

/// Makes the calls of a run's records that were left by `was` and are not by `now`, and answers the
/// last of those the next one undoes, which is to be made before any other.
unsafe fn catch_up(s: &mut State, input: &[u32], was: impl Fn(u32) -> u8, now: impl Fn(u32) -> u8)
    -> Option<usize> {
    let (mut at, mut waiting, mut last) = (0, None, None);
    while at < input.len() {
        let op = input[at];
        let left = was(op) & LEFT;
        if left == UNDONE {
            waiting = Some(at);
            last = waiting;
        } else if left != 0 && now(op) & LEFT == 0 {
            if let Some(from) = waiting.take() { make(s, input, from); }
            make(s, input, at);
        }
        at += input[at + 1] as usize / 4;
    }
    last
}

/// `STILL` asked of a draw by 16- or 32-bit indices that go to the device as they lie, all of them
/// in its record: `count` is where their count is among its arguments, their type and address after.
unsafe fn still(p: &[u32], count: usize) -> u32 {
    let args = count + 3;
    if p.len() < args { return 0; }
    let width = match p[count + 1] { 0x1403 => 2, 0x1405 => 4, _ => return 0 };
    let many = p[count] as i32;
    let bytes = many as i64 * width as i64;
    if many <= 0 || p[count + 2] % width != 0 || !matches!(p[0], 0 | 1 | 4)
        || bytes > ((p.len() - args) * 4) as i64 { return 0; }
    emit(STILL, p.as_ptr().add(count), bytes as u32, 0)
}

/// A draw is checked here all the same: its error is the program's.
pub fn checked(op: u32) -> bool {
    matches!(op, glDrawArrays | glDrawElements | glDrawRangeElements | glDrawRangeElementsEXT
        | glDrawElementsCopied)
}
