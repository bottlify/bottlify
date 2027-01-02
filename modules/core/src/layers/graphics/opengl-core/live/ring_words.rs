/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What the command ring's block says of a context (seam/block.js): the words its routines check
//! and keep, given by the context after a call of the host's, and taken back where a run of the
//! ring was played without the calls that made them so.

use super::*;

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

#[no_mangle]
pub extern "C" fn leaves(s: &mut State, table: u32) {
    s[LEAVES] = table;
}

/// What a run leaves of this call to the context that draws, by the table of commands it was told
/// (`PASSED`): 0 where it is made, `UNDONE` where the next of its kind undoes it.
pub unsafe fn left(s: &State, op: u32) -> u8 {
    if s[LEAVES] == 0 { 0 } else { *((s[LEAVES] + op) as *const u8) }
}

pub const UNDONE: u8 = 2;

/// A draw is checked here all the same: its error is the program's.
pub fn checked(op: u32) -> bool {
    matches!(op, glDrawArrays | glDrawElements | glDrawRangeElements | glDrawRangeElementsEXT
        | glDrawElementsCopied)
}
