/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Engine-side Direct3D state. Only the engine thread touches these words. A version translates
//! its method slots and state numbers to cells, shared by live state, recordings and blocks.

#![no_std]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::ptr::{copy_nonoverlapping, read, write, write_bytes, write_unaligned};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

const OK: u32 = 0;
const INVALID: u32 = 0x8876_086c;
const OUT_OF_MEMORY: u32 = 0x8007_000e;
const UNSUPPORTED: u32 = 0x8000_4001;
const WRONG_LAYOUT: u32 = u32::MAX;

// Word offsets in one placement. The header precedes the device rows and then the block rows.
const LAYOUT: u32 = 0x4433_4402;
const DEVICES: u32 = 1;
const BLOCKS: u32 = 2;
const WORDS: u32 = 3;
const HEAD: u32 = 4;

// The count alone cannot identify a free row. A ULONG can wrap to zero on AddRef.
// Both kinds retain their number and owner across a final Release.
const NUMBER: u32 = 0;
const REFS: u32 = 1;
const ACTIVE: u32 = 2;
const VERSION: u32 = 3;
const RECORDING: u32 = 4;
const LIVE: u32 = 5;
const OWNER: u32 = 3;
const SAVED: u32 = 4;

// Sparse D3DRS, eight D3DTSS rows and compact sampler rows (16 pixel, DMAP, four vertex).
const STAGES: u32 = 210;
const STAGE_WIDTH: u32 = 33;
const SAMPLERS: u32 = STAGES + 8 * STAGE_WIDTH;
const SAMPLER_WIDTH: u32 = 14;
const CELLS: u32 = SAMPLERS + 21 * SAMPLER_WIDTH;
const MASK: u32 = CELLS.div_ceil(32);
const RECORD: u32 = MASK + CELLS;
const PENDING: u32 = LIVE + CELLS;
const DEVICE_WORDS: u32 = PENDING + RECORD;
const BLOCK_WORDS: u32 = SAVED + RECORD;

fn arena_bytes(devices: u32, blocks: u32) -> Option<u32> {
    if devices == 0 || blocks == 0 {
        return None;
    }
    HEAD.checked_add(devices.checked_mul(DEVICE_WORDS)?)?
        .checked_add(blocks.checked_mul(BLOCK_WORDS)?)?
        .checked_mul(4)
        .filter(|&length| length <= i32::MAX as u32)
}

#[no_mangle]
pub extern "C" fn bytes(devices: u32, blocks: u32) -> u32 {
    arena_bytes(devices, blocks).unwrap_or(0)
}

fn memory_bytes() -> u64 {
    (wasm::memory_size::<0>() as u64) << 16
}

fn fits(head: u32, words: u32) -> bool {
    head != 0 && head.checked_add(words).is_some_and(|end| u64::from(end) * 4 <= memory_bytes())
}

fn word(at: u32) -> *mut u32 {
    (at as usize * 4) as *mut u32
}

unsafe fn get(at: u32) -> u32 {
    read(word(at))
}

unsafe fn put(at: u32, value: u32) {
    write(word(at), value)
}

unsafe fn clear(at: u32, count: u32) {
    write_bytes(word(at), 0, count as usize)
}

/// # Safety
/// The caller owns a fresh placement of length bytes from head (a word index).
#[no_mangle]
pub unsafe extern "C" fn open(head: u32, length: u32, devices: u32, blocks: u32) -> u32 {
    if length == 0 || bytes(devices, blocks) != length || !fits(head, length / 4) {
        return WRONG_LAYOUT;
    }
    clear(head, length / 4);
    put(head, LAYOUT);
    put(head + DEVICES, devices);
    put(head + BLOCKS, blocks);
    put(head + WORDS, length / 4);
    OK
}

unsafe fn valid(head: u32) -> bool {
    if !fits(head, HEAD) || get(head) != LAYOUT {
        return false;
    }
    let size = bytes(get(head + DEVICES), get(head + BLOCKS));
    size != 0 && get(head + WORDS) == size / 4 && fits(head, size / 4)
}

// A guest output is a byte address, possibly unaligned. Check the entire DWORD and reject
// overlaps with any device or block in this arena, including partial ones at either end.
#[inline(always)]
unsafe fn output(head: u32, lo: u32, hi: u32) -> Option<*mut u32> {
    let at = (u64::from(hi) << 32) | u64::from(lo);
    let end = at.checked_add(4)?;
    let first = u64::from(head) * 4;
    let past = first + u64::from(get(head + WORDS)) * 4;
    if at == 0 || end > memory_bytes() || (at < past && end > first) {
        return None;
    }
    Some(at as *mut u32)
}

unsafe fn first(head: u32, block: bool) -> u32 {
    head + HEAD + if block { get(head + DEVICES) * DEVICE_WORDS } else { 0 }
}

unsafe fn capacity(head: u32, block: bool) -> u32 {
    get(head + if block { BLOCKS } else { DEVICES })
}

fn stride(block: bool) -> u32 {
    if block { BLOCK_WORDS } else { DEVICE_WORDS }
}

// Numbers start at one, devices before blocks. Spend only as many low bits on the index as
// this placement needs, so a busy slot can be reused for the lifetime of a run.
unsafe fn generation(head: u32) -> u32 {
    (get(head + DEVICES) + get(head + BLOCKS)).next_power_of_two()
}

#[inline(always)]
unsafe fn find(head: u32, id: u32, block: bool, releasing: bool) -> Option<u32> {
    let slot = id.checked_sub(1)? & (generation(head) - 1);
    let index = if block { slot.checked_sub(get(head + DEVICES))? } else { slot };
    if index >= capacity(head, block) {
        return None;
    }
    let row = first(head, block) + index * stride(block);
    (get(row + NUMBER) == id && (releasing || get(row + ACTIVE) != 0)).then_some(row)
}

// Called only after the operation can no longer fail. Retire a row on generation exhaustion.
#[inline(always)]
unsafe fn claim(head: u32, block: bool) -> Option<u32> {
    let start = first(head, block);
    for index in 0..capacity(head, block) {
        let row = start + index * stride(block);
        if get(row + ACTIVE) == 0 {
            let last = get(row + NUMBER);
            let id = if last == 0 {
                index + 1 + if block { get(head + DEVICES) } else { 0 }
            } else if let Some(next) = last.checked_add(generation(head)) {
                next
            } else {
                continue;
            };
            put(row + NUMBER, id);
            put(row + REFS, 1);
            put(row + ACTIVE, 1);
            return Some(row);
        }
    }
    None
}

// Only consulted for an ambiguous result. Every bit pattern is a legal count, even -1
// and E_NOTIMPL. A bad arena must still fail before it can return any count.
#[no_mangle]
pub unsafe extern "C" fn count_result(head: u32, slot: u32) -> u32 {
    u32::from(matches!(slot, 1 | 2) && valid(head))
}

unsafe fn add_ref(row: u32) -> u32 {
    let refs = get(row + REFS).wrapping_add(1);
    put(row + REFS, refs);
    refs
}

unsafe fn release(row: u32) -> u32 {
    let Some(refs) = get(row + REFS).checked_sub(1) else { return 0 };
    put(row + REFS, refs);
    if refs == 0 {
        put(row + ACTIVE, 0);
    }
    refs
}

// Each record has a fixed mask followed by the same cells as a device. Capture and Apply walk
// only its set bits. A recording takes even a write equal to the current value.
unsafe fn include(record: u32, cell: u32) {
    let at = record + cell / 32;
    put(at, get(at) | (1 << (cell % 32)));
}

unsafe fn transfer(record: u32, from: u32, to: u32) {
    for group in 0..MASK {
        let mut bits = get(record + group);
        while bits != 0 {
            let cell = group * 32 + bits.trailing_zeros();
            put(to + cell, get(from + cell));
            bits &= bits - 1;
        }
    }
}

unsafe fn set(device: u32, cell: u32, value: u32) -> u32 {
    if get(device + RECORDING) != 0 {
        include(device + PENDING, cell);
        put(device + PENDING + MASK + cell, value);
    } else if get(device + LIVE + cell) != value {
        put(device + LIVE + cell, value);
    }
    OK
}

unsafe fn read_state(head: u32, device: u32, cell: u32, lo: u32, hi: u32) -> u32 {
    // The device seam accepts a null getter output and skips the store.
    if lo | hi == 0 {
        return OK;
    }
    let Some(out) = output(head, lo, hi) else { return INVALID };
    write_unaligned(out, get(device + LIVE + cell));
    OK
}

// D3D9. Shade mode and fog distances occur in both halves. DEBUGMONITORTOKEN (165) is
// addressable and recordable but belongs to neither, even in D3DSBT_ALL.
fn pixel9(state: u32) -> bool {
    matches!(state, 7..=9 | 14..=16 | 19..=20 | 23..=27 | 36..=38 | 52..=60
        | 128..=135 | 168 | 171 | 174..=176 | 185..=195 | 198..=209)
}

fn vertex9(state: u32) -> bool {
    matches!(state, 9 | 22 | 28..=29 | 34..=38 | 48 | 136..=137 | 139..=143
        | 145..=148 | 151..=152 | 154..=163 | 166..=167 | 170 | 172..=173 | 178..=184)
}

fn stage_type9(kind: u32) -> bool {
    matches!(kind, 1..=11 | 22..=24 | 26..=28 | 32)
}

fn sampler9(sampler: u32, kind: u32) -> Option<u32> {
    if !(1..SAMPLER_WIDTH).contains(&kind) {
        return None;
    }
    let row = match sampler {
        0..=15 => sampler,
        256..=260 => sampler - 256 + 16,
        _ => return None,
    };
    Some(SAMPLERS + row * SAMPLER_WIDTH + kind)
}

unsafe fn defaults9(live: u32, depth: u32, max_point: f32) {
    clear(live, CELLS);
    put(live + 7, u32::from(depth != 0));
    put(live + 166, max_point.to_bits());
    for state in 0..STAGES {
        let value = match state {
            14 | 16 | 20 | 53..=55 | 136 | 137 | 141 | 142 | 145 | 161 | 171 | 173
                | 186..=188 | 208 | 209 => 1,
            9 | 19 | 146 | 207 => 2,
            8 | 22 | 172 => 3,
            23 => 4,
            25 | 56 | 189 => 8,
            168 | 190..=192 => 15,
            37 | 38 | 154 | 155 | 158 | 178 | 179 | 182 => 1.0f32.to_bits(),
            58..=60 | 162 | 193 => u32::MAX,
            _ => continue,
        };
        put(live + state, value);
    }
    for stage in 0..8 {
        let row = live + STAGES + stage * STAGE_WIDTH;
        put(row + 1, if stage == 0 { 4 } else { 1 });
        put(row + 2, 2);
        put(row + 3, 1);
        put(row + 4, if stage == 0 { 2 } else { 1 });
        put(row + 5, 2);
        put(row + 6, 1);
        put(row + 11, stage);
        put(row + 26, 1);
        put(row + 27, 1);
        put(row + 28, 1);
    }
    for sampler in 0..21 {
        let row = live + SAMPLERS + sampler * SAMPLER_WIDTH;
        put(row + 1, 1);
        put(row + 2, 1);
        put(row + 3, 1);
        put(row + 5, 1);
        put(row + 6, 1);
        put(row + 10, 1);
    }
}

unsafe fn predefined9(record: u32, kind: u32) {
    let pixel = kind != 3;
    let vertex = kind != 2;
    clear(record, MASK);
    for state in 0..STAGES {
        if (pixel && pixel9(state)) || (vertex && vertex9(state)) {
            include(record, state);
        }
    }
    if pixel {
        for stage in 0..8 {
            for state in 1..STAGE_WIDTH {
                if stage_type9(state) {
                    include(record, STAGES + stage * STAGE_WIDTH + state);
                }
            }
        }
    }
    // Row 16 is the displacement map sampler. Only explicit recording names it.
    for row in 0..21 {
        if (pixel && row < 16) || (vertex && row > 16) {
            for state in 1..SAMPLER_WIDTH {
                include(record, SAMPLERS + row * SAMPLER_WIDTH + state);
            }
        }
    }
}

/// # Safety
/// The arena and any non-null output belong to this caller for the duration of a call.
/// Object outputs are always one DWORD, including on memory64.
#[no_mangle]
pub unsafe extern "C" fn create(
    head: u32, version: u32, depth: u32, max_point: f32, lo: u32, hi: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    if version != 9 {
        return UNSUPPORTED;
    }
    let Some(out) = output(head, lo, hi) else { return INVALID };
    let Some(row) = claim(head, false) else { return OUT_OF_MEMORY };
    put(row + VERSION, version);
    put(row + RECORDING, 0);
    defaults9(row + LIVE, depth, max_point);
    write_unaligned(out, get(row + NUMBER));
    OK
}

unsafe fn begin(row: u32) -> u32 {
    if get(row + RECORDING) != 0 {
        return INVALID;
    }
    clear(row + PENDING, MASK);
    put(row + RECORDING, 1);
    OK
}

// Kind zero ends a recording. An invalid output or a full pool leaves the recording intact.
unsafe fn finish9(head: u32, row: u32, kind: u32, lo: u32, hi: u32) -> u32 {
    if (get(row + RECORDING) != 0) != (kind == 0) {
        return INVALID;
    }
    let Some(out) = output(head, lo, hi) else { return INVALID };
    let Some(block) = claim(head, true) else { return OUT_OF_MEMORY };
    let record = block + SAVED;
    put(block + OWNER, get(row + NUMBER));
    add_ref(row);
    if kind == 0 {
        copy_nonoverlapping(word(row + PENDING), word(record), RECORD as usize);
        put(row + RECORDING, 0);
    } else {
        predefined9(record, kind);
        transfer(record, row + LIVE, record + MASK);
    }
    write_unaligned(out, get(block + NUMBER));
    OK
}

/// # Safety
/// As for create. Slot numbers include the three IUnknown methods.
#[no_mangle]
pub unsafe extern "C" fn device(
    head: u32, id: u32, slot: u32, a: u32, b: u32, c: u32, lo: u32, hi: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, slot == 2) else { return INVALID };
    match slot {
        1 => return add_ref(row),
        2 => return release(row),
        _ => {}
    }
    match get(row + VERSION) {
        9 => device9(head, row, slot, a, b, c, lo, hi),
        _ => UNSUPPORTED,
    }
}

unsafe fn device9(
    head: u32, row: u32, slot: u32, a: u32, b: u32, c: u32, lo: u32, hi: u32,
) -> u32 {
    match slot {
        57 | 58 => {
            if a != 165 && !pixel9(a) && !vertex9(a) {
                return INVALID;
            }
            if slot == 57 { set(row, a, b) } else { read_state(head, row, a, lo, hi) }
        }
        59 => {
            if !(1..=3).contains(&a) {
                return INVALID;
            }
            finish9(head, row, a, lo, hi)
        }
        60 => begin(row),
        61 => finish9(head, row, 0, lo, hi),
        66 | 67 => {
            if a >= 8 {
                return INVALID;
            }
            if !stage_type9(b) {
                return OK;
            }
            let cell = STAGES + a * STAGE_WIDTH + b;
            if slot == 67 { set(row, cell, c) } else { read_state(head, row, cell, lo, hi) }
        }
        68 | 69 => {
            let Some(cell) = sampler9(a, b) else { return INVALID };
            if slot == 69 { set(row, cell, c) } else { read_state(head, row, cell, lo, hi) }
        }
        _ => UNSUPPORTED,
    }
}

/// # Safety
/// As for create. A live block holds one reference to its device.
#[no_mangle]
pub unsafe extern "C" fn block(
    head: u32, id: u32, number: u32, slot: u32, lo: u32, hi: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, slot == 2) else { return INVALID };
    let Some(block) = find(head, number, true, slot == 2) else { return INVALID };
    if get(block + OWNER) != id {
        return INVALID;
    }
    let record = block + SAVED;
    match slot {
        1 => {
            if get(block + REFS) == 0 {
                add_ref(row);
            }
            add_ref(block)
        }
        2 => {
            if get(block + REFS) == 1 {
                release(row);
            }
            release(block)
        }
        3 => {
            let Some(out) = output(head, lo, hi) else { return INVALID };
            add_ref(row);
            write_unaligned(out, id);
            OK
        }
        4 | 5 => {
            if get(row + RECORDING) != 0 {
                return INVALID;
            }
            if slot == 4 {
                transfer(record, row + LIVE, record + MASK);
            } else {
                transfer(record, record + MASK, row + LIVE);
            }
            OK
        }
        _ => UNSUPPORTED,
    }
}

/// # Safety
/// As for create. Returns 0 or 1 for a live device.
#[no_mangle]
pub unsafe extern "C" fn recording(head: u32, id: u32) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    get(row + RECORDING)
}
