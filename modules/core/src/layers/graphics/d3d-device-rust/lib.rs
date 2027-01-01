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
use core::ptr::{copy_nonoverlapping, read, read_unaligned, write, write_bytes, write_unaligned};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

const OK: u32 = 0;
const INVALID: u32 = 0x8876_086c;
const OUT_OF_MEMORY: u32 = 0x8007_000e;
const UNSUPPORTED: u32 = 0x8000_4001;
const WRONG_LAYOUT: u32 = u32::MAX;
const NEED_BYTES: u32 = 0x4000_0000;

// Word offsets in one placement. The header precedes the device rows and then the block rows.
const LAYOUT: u32 = 0x4433_4405;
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
const MAX_PLANES: u32 = 5;
const POINT: u32 = 6;
const EX: u32 = 7;
const MIXED: u32 = 8;
const SOFTWARE: u32 = 9;
const VS_LIMIT: u32 = 10;
const STATUS: u32 = 11;
const VS_VERSION: u32 = 12;
const PS_VERSION: u32 = 13;
const LIVE: u32 = 14;
const LOST: u32 = 0x8876_0868;
const NOT_RESET: u32 = 0x8876_0869;
const REMOVED: u32 = 0x8876_0870;
const OWNER: u32 = 3;
const SAVED: u32 = 4;

// Sparse D3DRS, eight D3DTSS rows and compact sampler rows (16 pixel, DMAP, four vertex).
const STAGES: u32 = 210;
const STAGE_WIDTH: u32 = 33;
const SAMPLERS: u32 = STAGES + 8 * STAGE_WIDTH;
const SAMPLER_WIDTH: u32 = 14;
const VIEWPORT: u32 = SAMPLERS + 21 * SAMPLER_WIDTH;
const SCISSOR: u32 = VIEWPORT + 6;
const MATERIAL: u32 = SCISSOR + 4;
const PLANES: u32 = MATERIAL + 17;
const PLANE_LIMIT: u32 = 32;
const CLIP_STATUS: u32 = PLANES + 4 * PLANE_LIMIT;
const PATCH: u32 = CLIP_STATUS + 2;
const STREAMS: u32 = 16;
const FREQUENCY: u32 = PATCH + 1;
const OFFSETS: u32 = FREQUENCY + STREAMS;
const STRIDES: u32 = OFFSETS + STREAMS;
const VS_F: u32 = STRIDES + STREAMS;
const VS_I: u32 = VS_F + 2048 * 4;
const VS_B: u32 = VS_I + 16 * 4;
const PS_F: u32 = VS_B + 16;
const PS_I: u32 = PS_F + 224 * 4;
const PS_B: u32 = PS_I + 16 * 4;

// Keep object cells together. The same range moves holds for a device and for a block.
const DECL: u32 = PS_B + 16;
const VS: u32 = DECL + 1;
const PS: u32 = VS + 1;
const INDICES: u32 = PS + 1;
const SOURCES: u32 = INDICES + 1;
const TEXTURES: u32 = SOURCES + STREAMS;
const CELLS: u32 = TEXTURES + 21;
const MASK: u32 = CELLS.div_ceil(32);
const ALL_BINDINGS: u64 = (1u64 << (CELLS - DECL)) - 1;
const ALL_STREAMS: u64 = (1u64 << STREAMS) - 1;
const _: () = assert!(DECL % 32 + (CELLS - DECL) <= 64 && STREAMS <= 32);

// Each sparse table has a count and rows in insertion order. Every DWORD is a legal key.
// The keys in a block are its mask. An absent light value means LightEnable alone.
const TRANSFORMS: u32 = CELLS;
const MATRIX_ROW: u32 = 1 + 16;
const MATRIX_LIMIT: u32 = 512;
const LIGHTS: u32 = TRANSFORMS + 1 + MATRIX_ROW * MATRIX_LIMIT;
const ENABLED: u32 = 1;
const DEFINED: u32 = 2;
const LIGHT: u32 = 3;
const LIGHT_ROW: u32 = LIGHT + 26;
const LIGHT_LIMIT: u32 = 256;
const STATE: u32 = LIGHTS + 1 + LIGHT_ROW * LIGHT_LIMIT;
const RECORD: u32 = MASK + STATE;
const PENDING: u32 = LIVE + STATE;
const DEVICE_WORDS: u32 = PENDING + RECORD;
const BLOCK_WORDS: u32 = SAVED + RECORD;

// Object rows share NUMBER, REFS, ACTIVE and OWNER with blocks. Their payload pages
// contain declarations, shader tokens or resource metadata. Pages are arena-relative.
const OBJECT_BIT: u32 = 1 << 31;
const OBJECTS: u32 = 4096;
const KIND: u32 = 4;
const HELD: u32 = 5;
const POOL: u32 = 6;
const IMPLICIT: u32 = 7;
const FORMAT: u32 = 8;
const PAGE: u32 = 9;
const LENGTH: u32 = 10;
const OBJECT_WORDS: u32 = 11;
const PAGES: u32 = 4096;
const PAGE_WORDS: u32 = 32;
const PAGE_MAP: u32 = OBJECTS * OBJECT_WORDS;
const PAYLOAD: u32 = PAGE_MAP + PAGES;
const RANGES: u32 = PAYLOAD + PAGES * PAGE_WORDS;
const STORAGE: u32 = RANGES + 1 + OBJECTS * 4;
const DECLARATION: u32 = 86;
const VERTEX_SHADER: u32 = 91;
const PIXEL_SHADER: u32 = 106;
const VERTEX_BUFFER: u32 = 6;
const INDEX_BUFFER: u32 = 7;
const SHADER_LIMIT: u32 = 65536;

fn arena_bytes(devices: u32, blocks: u32) -> Option<u32> {
    if devices == 0 || blocks == 0 {
        return None;
    }
    (HEAD + STORAGE).checked_add(devices.checked_mul(DEVICE_WORDS)?)?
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
        && get(objects(head) + RANGES) <= OBJECTS
}

#[no_mangle]
pub extern "C" fn need_bytes() -> u32 {
    NEED_BYTES
}

fn address(lo: u32, hi: u32) -> u64 {
    (u64::from(hi) << 32) | u64::from(lo)
}

// Check the full range before reading even the first word. A short resident prefix is
// retryable only for a valid range outside the arena.
#[inline(always)]
unsafe fn check(head: u32, at: u64, ready: u32, words: u32) -> u32 {
    check_bytes(head, at, ready, words * 4)
}

unsafe fn check_bytes(head: u32, at: u64, ready: u32, length: u32) -> u32 {
    let Some(end) = at.checked_add(u64::from(length)) else { return INVALID };
    let first = u64::from(head) * 4;
    let past = first + u64::from(get(head + WORDS)) * 4;
    if at == 0 || end > memory_bytes() || (at < past && end > first)
        || !vacant(head, at, end) {
        return INVALID;
    }
    if ready < length { NEED_BYTES | length } else { OK }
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
    if get(row + NUMBER) != id || id >= OBJECT_BIT || get(row + ACTIVE) > 1
        || (!releasing && get(row + ACTIVE) == 0) {
        return None;
    }
    if !block && (get(row + VERSION) != 9 || get(row + RECORDING) > 1
        || get(row + MAX_PLANES) > PLANE_LIMIT || !matches!(get(row + VS_LIMIT), 256 | 2048)
        || get(row + SOFTWARE) > 1 || get(row + MIXED) > 1 || get(row + EX) > 1
        || get(row + VS_VERSION) > 0x300 || get(row + PS_VERSION) > 0x300
        || !matches!(get(row + STATUS), OK | LOST | NOT_RESET)
        || !valid_tables(row + LIVE)
        || (get(row + RECORDING) != 0 && !valid_record(row + PENDING))) {
        return None;
    }
    Some(row)
}

unsafe fn valid_tables(state: u32) -> bool {
    get(state + TRANSFORMS) <= MATRIX_LIMIT && get(state + LIGHTS) <= LIGHT_LIMIT
}

unsafe fn valid_record(record: u32) -> bool {
    valid_tables(record + MASK) && get(record + (MASK - 1)) <= (u32::MAX >> (MASK * 32 - CELLS))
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
            if id >= OBJECT_BIT {
                continue;
            }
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

unsafe fn objects(head: u32) -> u32 {
    // valid checked both capacities and the whole placement. Walk forward past the blocks
    // so optimized memory32 loads never need a negative displacement from the arena end.
    first(head, true) + get(head + BLOCKS) * BLOCK_WORDS
}

unsafe fn object_row(head: u32, number: u32) -> u32 {
    objects(head) + (number & (OBJECTS - 1)) * OBJECT_WORDS
}

unsafe fn body(head: u32, entry: u32) -> u32 {
    objects(head) + PAYLOAD + get(entry + PAGE) * PAGE_WORDS
}

fn valid_pool(kind: u32, pool: u32, ex: u32) -> bool {
    pool <= 3 && (pool != 1 || ex == 0) && (pool != 3 || kind < VERTEX_BUFFER)
}

unsafe fn object_valid(head: u32, row: u32, number: u32, releasing: bool) -> bool {
    if number < OBJECT_BIT {
        return false;
    }
    let entry = object_row(head, number);
    if get(entry + NUMBER) != number || get(entry + OWNER) != get(row + NUMBER) {
        return false;
    }
    if get(entry + ACTIVE) != 1 {
        return releasing && get(entry + ACTIVE) == 0 && get(entry + REFS) == 0;
    }
    let len = get(entry + LENGTH);
    let implicit = get(entry + IMPLICIT);
    let kind = get(entry + KIND);
    let shape = match kind {
        SURFACE | TEXTURE..=INDEX_BUFFER => ((len == 0 && kind != SURFACE)
            || (META..=MAX_META).contains(&len))
            && implicit == 0 && valid_pool(kind, get(entry + POOL), get(row + EX)),
        DECLARATION => (2..=130).contains(&len) && len % 2 == 0 && implicit <= 1,
        VERTEX_SHADER | PIXEL_SHADER => (2..=SHADER_LIMIT).contains(&len) && implicit == 0,
        _ => false,
    };
    if !shape || (implicit == 1 && (get(entry + HELD) != 0 || get(entry + FORMAT) == 0)) {
        return false;
    }
    let page = get(entry + PAGE);
    let pages = len.div_ceil(PAGE_WORDS);
    if page > PAGES - pages || get(entry + HELD) > (get(head + BLOCKS) + 2) * 21 {
        return false;
    }
    if pages == 0 {
        return page == 0 && get(entry + FORMAT) == 0 && get(objects(head) + PAGE_MAP) != number;
    }
    let table = objects(head);
    let map = table + PAGE_MAP;
    let end = page + pages;
    // Index the word preceding each boundary only for a nonzero boundary.
    let preceding = table + (PAGE_MAP - 1);
    get(map + page) == number && get(preceding + end) == number
        && (page == 0 || get(preceding + page) != number)
        && (end == PAGES || get(map + end) != number)
        && (kind > INDEX_BUFFER || valid_payload(head, row, entry))
}

// Find both rooms before consuming either. A failed create leaves even the generation alone.
unsafe fn reserve(
    head: u32, row: u32, kind: u32, pool: u32, len: u32, implicit: bool,
) -> u32 {
    let table = objects(head);
    let map = table + PAGE_MAP;
    let pages = len.div_ceil(PAGE_WORDS);
    let mut page = 0;
    let mut free = 0;
    while free < pages {
        if page + free >= PAGES {
            return 0;
        }
        if get(map + page + free) == 0 {
            free += 1;
        } else {
            page += free + 1;
            free = 0;
        }
    }
    for i in 0..OBJECTS {
        let entry = table + i * OBJECT_WORDS;
        if get(entry + ACTIVE) != 0 {
            continue;
        }
        let last = get(entry + NUMBER);
        if last != 0 && (last < OBJECT_BIT || object_row(head, last) != entry) {
            continue;
        }
        let number = if last == 0 {
            OBJECT_BIT + i
        } else if let Some(next) = last.checked_add(OBJECTS) {
            next
        } else {
            continue;
        };
        put(entry + NUMBER, number);
        put(entry + OWNER, get(row + NUMBER));
        put(entry + ACTIVE, 1);
        put(entry + REFS, u32::from(!implicit));
        put(entry + HELD, 0);
        put(entry + KIND, kind);
        put(entry + POOL, pool);
        put(entry + IMPLICIT, u32::from(implicit));
        put(entry + FORMAT, 0);
        put(entry + PAGE, page);
        put(entry + LENGTH, len);
        for index in 0..pages {
            put(map + page + index, number);
        }
        if !implicit {
            add_ref(row);
        }
        return entry;
    }
    0
}

unsafe fn retire(head: u32, entry: u32) {
    if get(entry + KIND) <= INDEX_BUFFER && get(entry + LENGTH) != 0 {
        remove_range(head, body(head, entry));
    }
    let map = objects(head) + PAGE_MAP;
    clear(map + get(entry + PAGE), get(entry + LENGTH).div_ceil(PAGE_WORDS));
    put(entry + ACTIVE, 0);
}

unsafe fn take(row: u32, entry: u32) -> u32 {
    if get(entry + REFS) == 0 {
        add_ref(row);
    }
    add_ref(entry)
}

unsafe fn suitable(head: u32, row: u32, cell: u32, number: u32, held: bool) -> bool {
    if number == 0 {
        return true;
    }
    if !object_valid(head, row, number, false) {
        return false;
    }
    let entry = object_row(head, number);
    if held && get(entry + IMPLICIT) == 0 && get(entry + HELD) == 0 {
        return false;
    }
    match get(entry + KIND) {
        VERTEX_SHADER => cell == VS,
        PIXEL_SHADER => cell == PS,
        DECLARATION => cell == DECL,
        INDEX_BUFFER => cell == INDICES,
        VERTEX_BUFFER => (SOURCES..TEXTURES).contains(&cell),
        3..=5 => (TEXTURES..CELLS).contains(&cell),
        _ => false,
    }
}

// Holds keep rows alive at public count zero. An implicit declaration lives with its device.
unsafe fn rebind(head: u32, was: u32, next: u32) {
    if was == next {
        return;
    }
    if next != 0 {
        let entry = object_row(head, next);
        if get(entry + IMPLICIT) == 0 {
            put(entry + HELD, get(entry + HELD) + 1);
        }
    }
    if was != 0 {
        let entry = object_row(head, was);
        if get(entry + IMPLICIT) == 0 {
            let held = get(entry + HELD) - 1;
            put(entry + HELD, held);
            if held == 0 && get(entry + REFS) == 0 {
                retire(head, entry);
            }
        }
    }
}

// Each selected range spans at most two mask words. Always address these from the record
// start, independently of the values that follow it. Live state has no preceding mask.
#[inline(always)]
unsafe fn selection(record: u32, first: u32, all: u64) -> u64 {
    let at = record + first / 32;
    let shift = first % 32;
    let mut bits = u64::from(get(at));
    if all >> (32 - shift) != 0 {
        bits |= u64::from(get(at + 1)) << 32;
    }
    (bits >> shift) & all
}

unsafe fn valid_live(head: u32, row: u32) -> bool {
    valid_bindings(head, row, row + LIVE, ALL_BINDINGS, ALL_STREAMS)
}

unsafe fn valid_saved(head: u32, row: u32, record: u32) -> bool {
    let bindings = selection(record, DECL, ALL_BINDINGS);
    let sources = (bindings >> (SOURCES - DECL)) & ALL_STREAMS;
    if selection(record, OFFSETS, ALL_STREAMS) != sources
        || selection(record, STRIDES, ALL_STREAMS) != sources {
        return false;
    }
    let frequencies = selection(record, FREQUENCY, ALL_STREAMS);
    valid_bindings(head, row, record + MASK, bindings, frequencies)
}

unsafe fn valid_bindings(
    head: u32, row: u32, state: u32, bindings: u64, frequencies: u64,
) -> bool {
    for cell in DECL..CELLS {
        if bindings & (1u64 << (cell - DECL)) == 0 {
            continue;
        }
        let number = get(state + cell);
        if !suitable(head, row, cell, number, true) {
            return false;
        }
        // A stream or a texture can occur more than once in the same record.
        if number != 0 && cell >= SOURCES {
            let first = if cell >= TEXTURES { TEXTURES } else { SOURCES };
            let mut used = 1;
            for other in first..cell {
                if bindings & (1u64 << (other - DECL)) != 0 && get(state + other) == number {
                    used += 1;
                }
            }
            if get(object_row(head, number) + HELD) < used {
                return false;
            }
        }
    }
    for i in 0..STREAMS {
        if frequencies & (1u64 << i) != 0 && !valid_frequency(i, get(state + FREQUENCY + i)) {
            return false;
        }
    }
    true
}

unsafe fn unbind(head: u32, state: u32, mut bindings: u64) {
    while bindings != 0 {
        let cell = DECL + bindings.trailing_zeros();
        rebind(head, get(state + cell), 0);
        bindings &= bindings - 1;
    }
}

unsafe fn unbind_saved(head: u32, record: u32) {
    unbind(head, record + MASK, selection(record, DECL, ALL_BINDINGS));
}

unsafe fn device_release(head: u32, row: u32) -> u32 {
    if get(row + REFS) == 1 {
        unbind(head, row + LIVE, ALL_BINDINGS);
        if get(row + RECORDING) != 0 {
            unbind_saved(head, row + PENDING);
        }
        for i in 0..OBJECTS {
            let entry = objects(head) + i * OBJECT_WORDS;
            if get(entry + OWNER) == get(row + NUMBER) && get(entry + ACTIVE) == 1
                && get(entry + IMPLICIT) == 1 {
                retire(head, entry);
            }
        }
    }
    release(row)
}

// Validate all references before a call that can release the last device reference.
unsafe fn can_release(head: u32, row: u32, ending_block: u32) -> bool {
    if get(row + REFS) != 1 {
        return true;
    }
    if !valid_live(head, row) || (get(row + RECORDING) != 0
        && !valid_saved(head, row, row + PENDING)) {
        return false;
    }
    // Each surviving block owns a device reference, even if the caller released its own.
    for i in 0..capacity(head, true) {
        let block = first(head, true) + i * BLOCK_WORDS;
        if block != ending_block && get(block + ACTIVE) != 0
            && get(block + OWNER) == get(row + NUMBER) {
            return false;
        }
    }
    for i in 0..OBJECTS {
        let entry = objects(head) + i * OBJECT_WORDS;
        if get(entry + OWNER) == get(row + NUMBER) && get(entry + ACTIVE) != 0
            && (object_row(head, get(entry + NUMBER)) != entry
                || !object_valid(head, row, get(entry + NUMBER), false)) {
            return false;
        }
    }
    true
}

/// # Safety
/// As for create. The resource creator takes its permanent ID and initial public reference
/// here. No backing storage is created by this call.
#[no_mangle]
pub unsafe extern "C" fn resource(
    head: u32, id: u32, kind: u32, pool: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    if !(TEXTURE..=INDEX_BUFFER).contains(&kind) || !valid_pool(kind, pool, get(row + EX)) {
        return INVALID;
    }
    let at = address(lo, hi);
    let result = check(head, at, ready, 1);
    if result != OK {
        return result;
    }
    let entry = reserve(head, row, kind, pool, 0, false);
    if entry == 0 {
        return OUT_OF_MEMORY;
    }
    write_unaligned(at as *mut u32, get(entry + NUMBER));
    OK
}

// Each record has a fixed mask followed by the same cells as a device. Capture and Apply walk
// only its set bits. A recording takes even a write equal to the current value.
unsafe fn include(record: u32, cell: u32) {
    let at = record + cell / 32;
    put(at, get(at) | (1 << (cell % 32)));
}

unsafe fn named(record: u32, cell: u32) -> bool {
    get(record + cell / 32) & (1 << (cell % 32)) != 0
}

const END: u32 = 0;
const INITIAL: u32 = 1;
const CAPTURE: u32 = 2;
const APPLY: u32 = 3;

unsafe fn transfer(head: u32, record: u32, from: u32, to: u32, action: u32) {
    for group in 0..MASK {
        let mut bits = get(record + group);
        while bits != 0 {
            let cell = group * 32 + bits.trailing_zeros();
            bits &= bits - 1;
            if action == CAPTURE && (OFFSETS..STRIDES).contains(&cell) {
                continue;
            }
            let value = get(from + cell);
            if cell >= DECL && action != END {
                if action == APPLY && cell == DECL && value == 0 {
                    continue;
                }
                rebind(head, if action == INITIAL { 0 } else { get(to + cell) }, value);
            }
            put(to + cell, value);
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

unsafe fn read_state(head: u32, device: u32, cell: u32, at: u64, ready: u32) -> u32 {
    // The device seam accepts a null getter output and skips the store.
    if at == 0 {
        return OK;
    }
    let result = check(head, at, ready, 1);
    if result == OK {
        write_unaligned(at as *mut u32, get(device + LIVE + cell));
    }
    result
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

fn sampler_row(sampler: u32) -> Option<u32> {
    match sampler {
        0..=15 => Some(sampler),
        256..=260 => Some(sampler - 256 + 16),
        _ => None,
    }
}

fn sampler9(sampler: u32, kind: u32) -> Option<u32> {
    if !(1..SAMPLER_WIDTH).contains(&kind) {
        return None;
    }
    Some(SAMPLERS + sampler_row(sampler)? * SAMPLER_WIDTH + kind)
}

unsafe fn defaults9(live: u32, depth: u32, max_point: f32, width: u32, height: u32) {
    clear(live, CELLS);
    for i in 0..STREAMS {
        put(live + FREQUENCY + i, 1);
    }
    put(live + TRANSFORMS, 0);
    put(live + LIGHTS, 0);
    put(live + VIEWPORT + 2, width);
    put(live + VIEWPORT + 3, height);
    put(live + VIEWPORT + 5, 1.0f32.to_bits());
    put(live + SCISSOR + 2, width);
    put(live + SCISSOR + 3, height);
    for channel in 0..8 {
        put(live + MATERIAL + channel, 1.0f32.to_bits());
    }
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

// Guest structures can be unaligned, including across the 4 GiB boundary.
unsafe fn input(at: u64, index: u32) -> u32 {
    read_unaligned((at as *const u32).add(index as usize))
}

unsafe fn answer(at: u64, from: u32, words: u32) {
    copy_nonoverlapping(word(from).cast::<u8>(), at as *mut u8, words as usize * 4);
}

// Material and light fields go through JS numbers, which quiet signalling NaNs.
// Viewport depth words, planes and matrices travel as bits.
fn nan(bits: u32) -> bool {
    (bits & 0x7fff_ffff) > 0x7f80_0000
}

unsafe fn load_fields(to: u32, at: u64, words: u32, skip: u32, quiet: bool, compare: bool) {
    if compare {
        let mut same = true;
        for i in 0..words {
            let a = get(to + i);
            let b = input(at, i);
            if a != b && !(i >= skip && nan(a) && nan(b)) {
                same = false;
                break;
            }
        }
        if same {
            return;
        }
    }
    for i in 0..words {
        let v = input(at, i);
        put(to + i, if quiet && i >= skip && nan(v) { v | 0x0040_0000 } else { v });
    }
}

unsafe fn structure9(
    head: u32, row: u32, slot: u32, cell: u32, words: u32, at: u64, ready: u32,
) -> u32 {
    let result = check(head, at, ready, words);
    if result != OK {
        return result;
    }
    if matches!(slot, 48 | 50 | 56 | 63 | 76 | 80) {
        answer(at, row + LIVE + cell, words);
        return OK;
    }
    if slot == 47 && (input(at, 2) == 0 || input(at, 3) == 0) {
        return INVALID;
    }
    // Clip status is immediate and never belongs to a block.
    let recording = cell != CLIP_STATUS && get(row + RECORDING) != 0;
    let dest = if recording {
        for i in 0..words {
            include(row + PENDING, cell + i);
        }
        row + PENDING + MASK
    } else {
        row + LIVE
    };
    load_fields(dest + cell, at, words, 0, slot == 49, !recording && matches!(slot, 49 | 55));
    OK
}

unsafe fn lookup(table: u32, width: u32, key: u32) -> u32 {
    for i in 0..get(table) {
        let entry = table + 1 + i * width;
        if get(entry) == key {
            return entry;
        }
    }
    0
}

// Called only after proving the table has room for this key.
unsafe fn append(table: u32, width: u32, key: u32) -> u32 {
    let count = get(table);
    let entry = table + 1 + count * width;
    put(entry, key);
    put(table, count + 1);
    entry
}

unsafe fn save_table(from: u32, to: u32, offset: u32, width: u32, included: bool) {
    if included {
        let size = 1 + get(from + offset) * width;
        copy_nonoverlapping(word(from + offset), word(to + offset), size as usize);
    } else {
        put(to + offset, 0);
    }
}

unsafe fn identity(at: u64) {
    for i in 0..16 {
        let value = if i % 5 == 0 { 1.0f32.to_bits() } else { 0 };
        write_unaligned((at as *mut u32).add(i), value);
    }
}

unsafe fn default_light(entry: u32) {
    put(entry + DEFINED, 1);
    let light = entry + LIGHT;
    clear(light, 26);
    put(light, 3);
    for channel in 1..=3 {
        put(light + channel, 1.0f32.to_bits());
    }
    put(light + 18, 1.0f32.to_bits());
}

unsafe fn capture_table(live: u32, saved: u32, offset: u32, width: u32) {
    let table = saved + offset;
    for i in 0..get(table) {
        let dest = table + 1 + i * width;
        let src = lookup(live + offset, width, get(dest));
        if src != 0 {
            copy_nonoverlapping(word(src), word(dest), width as usize);
        } else if offset == TRANSFORMS {
            identity(u64::from(dest + 1) * 4);
        } else {
            put(dest + ENABLED, 0);
            put(dest + DEFINED, 0);
        }
    }
}

// A recording can introduce keys absent on the device. Check both tables before Apply.
unsafe fn room(live: u32, saved: u32, offset: u32, width: u32, limit: u32) -> bool {
    let free = limit - get(live + offset);
    let table = saved + offset;
    if get(table) <= free {
        return true;
    }
    let mut needed = 0;
    for i in 0..get(table) {
        if lookup(live + offset, width, get(table + 1 + i * width)) == 0 {
            needed += 1;
            if needed > free {
                return false;
            }
        }
    }
    true
}

unsafe fn apply_table(live: u32, saved: u32, offset: u32, width: u32) {
    let table = saved + offset;
    for i in 0..get(table) {
        let src = table + 1 + i * width;
        let key = get(src);
        let held = lookup(live + offset, width, key);
        let dest = if held == 0 { append(live + offset, width, key) } else { held };
        if offset == LIGHTS && get(src + DEFINED) == 0 {
            if held == 0 {
                default_light(dest);
            }
            put(dest + ENABLED, get(src + ENABLED));
        } else {
            copy_nonoverlapping(word(src), word(dest), width as usize);
        }
    }
}

// Keep one column of the right operand in locals. JS rounds only the completed dot product.
unsafe fn multiply(left: u64, right: u32) {
    for col in 0..4 {
        let a = f32::from_bits(get(right + col)) as f64;
        let b = f32::from_bits(get(right + 4 + col)) as f64;
        let c = f32::from_bits(get(right + 8 + col)) as f64;
        let d = f32::from_bits(get(right + 12 + col)) as f64;
        for row in 0..4 {
            let i = row * 4;
            let mut sum = 0.0;
            sum += f32::from_bits(input(left, i)) as f64 * a;
            sum += f32::from_bits(input(left, i + 1)) as f64 * b;
            sum += f32::from_bits(input(left, i + 2)) as f64 * c;
            sum += f32::from_bits(input(left, i + 3)) as f64 * d;
            put(right + i + col, (sum as f32).to_bits());
        }
    }
}

unsafe fn transform9(head: u32, row: u32, slot: u32, key: u32, at: u64, ready: u32) -> u32 {
    let result = check(head, at, ready, 16);
    if result != OK {
        return result;
    }
    // MultiplyTransform always updates the live matrix, even during recording.
    let recording = slot == 44 && get(row + RECORDING) != 0;
    let table = row + if recording { PENDING + MASK } else { LIVE } + TRANSFORMS;
    let mut entry = lookup(table, MATRIX_ROW, key);
    if slot == 45 {
        if entry == 0 {
            identity(at);
        } else {
            answer(at, entry + 1, 16);
        }
        return OK;
    }
    if entry == 0 {
        if get(table) >= MATRIX_LIMIT {
            return OUT_OF_MEMORY;
        }
        entry = append(table, MATRIX_ROW, key);
        if slot == 46 {
            identity(u64::from(entry + 1) * 4);
        }
    }
    if slot == 46 {
        multiply(at, entry + 1);
    } else {
        copy_nonoverlapping(at as *const u8, word(entry + 1).cast::<u8>(), 64);
    }
    OK
}

unsafe fn light9(
    head: u32, row: u32, slot: u32, key: u32, enable: u32, at: u64, ready: u32,
) -> u32 {
    let reading = matches!(slot, 52 | 54);
    let recording = !reading && get(row + RECORDING) != 0;
    let table = row + if recording { PENDING + MASK } else { LIVE } + LIGHTS;
    let mut entry = lookup(table, LIGHT_ROW, key);
    if reading && entry == 0 {
        return INVALID;
    }
    if slot == 54 && at == 0 {
        return OK;
    }
    if slot != 53 {
        let result = check(head, at, ready, if slot == 54 { 1 } else { 26 });
        if result != OK {
            return result;
        }
    }
    if reading {
        if slot == 54 {
            write_unaligned(at as *mut u32, get(entry + ENABLED));
        } else {
            answer(at, entry + LIGHT, 26);
        }
        return OK;
    }
    let fresh = entry == 0;
    if fresh {
        if get(table) >= LIGHT_LIMIT {
            return OUT_OF_MEMORY;
        }
        entry = append(table, LIGHT_ROW, key);
        put(entry + ENABLED, 0);
        put(entry + DEFINED, 0);
    }
    if slot == 53 {
        if fresh && !recording {
            default_light(entry);
        }
        put(entry + ENABLED, if enable == 0 { 0 } else { 128 });
    } else {
        load_fields(entry + LIGHT, at, 26, 1, true, !fresh && !recording);
        put(entry + DEFINED, 1);
    }
    OK
}

// D3DVERTEXELEMENT9 is two words. The sentinel's stream alone terminates the input.
unsafe fn declaration_length(at: u64, words: u32) -> u32 {
    for i in 0..words / 2 {
        if input(at, i * 2) & 0xffff == 0xff {
            return (i + 1) * 2;
        }
    }
    0
}

unsafe fn validate_elements(at: u64, len: u32) -> u32 {
    for i in 0..len / 2 - 1 {
        let first = input(at, i * 2);
        let last = input(at, i * 2 + 1);
        if first & 0xffff >= STREAMS || (last >> 8) & 255 > 6 || (last >> 16) & 255 > 13 {
            return INVALID;
        }
        if first & 0x30000 != 0 || last & 255 >= 17 {
            return 0x8000_4005;
        }
        for earlier in 0..i {
            if input(at, earlier * 2 + 1) >> 16 == last >> 16 {
                return INVALID;
            }
        }
    }
    OK
}

unsafe fn declaration_end(dest: u32) {
    put(dest, 0xff);
    put(dest + 1, 17);
}

unsafe fn store_declaration(dest: u32, at: u64, len: u32) -> u32 {
    let words = len - 2;
    copy_nonoverlapping(at as *const u8, word(dest).cast(), words as usize * 4);
    declaration_end(dest + words);
    // GetFVF also recognizes a single XYZ or XYZRHW in an explicit declaration.
    if len == 4 && get(dest) == 0 {
        let element = get(dest + 1) & 0xffff_00ff;
        if element == 2 {
            return 2;
        }
        if element == 0x90003 {
            return 4;
        }
    }
    0
}

// The cursor carries the next byte offset above the output word index. At most fifteen
// elements and the sentinel fit in one page, even for XYZB5 and eight coordinate sets.
unsafe fn element(dest: u32, cursor: u32, ty: u32, usage: u32, index: u32) -> u32 {
    let at = dest + (cursor & 0xffff);
    put(at, cursor & 0xffff_0000);
    put(at + 1, ty | (usage << 16) | (index << 24));
    let bytes = if ty <= 3 { 4 * (ty + 1) } else { 4 };
    cursor + 2 + (bytes << 16)
}

unsafe fn expand_fvf(dest: u32, fvf: u32) -> u32 {
    let mut cursor = 0;
    let position = fvf & 14;
    if fvf & 0x4002 == 0x4002 {
        cursor = element(dest, cursor, 3, 0, 0);
    } else if position == 4 {
        cursor = element(dest, cursor, 3, 9, 0);
    } else if position != 0 {
        cursor = element(dest, cursor, 2, 0, 0);
        if position >= 6 {
            let indices = fvf & 0x9000 != 0;
            let weights = (position - 4) / 2 - u32::from(indices);
            if position == 8 && fvf & 0x8000 != 0 {
                cursor = element(dest, cursor, 4, 1, 0);
                cursor = element(dest, cursor, 5, 2, 0);
            } else {
                if weights > 0 {
                    cursor = element(dest, cursor, weights.min(4) - 1, 1, 0);
                }
                if weights == 5 {
                    cursor = element(dest, cursor, 0, 2, 0);
                } else if indices {
                    let ty = if fvf & 0x1000 != 0 { 5 } else { 4 };
                    cursor = element(dest, cursor, ty, 2, 0);
                }
            }
        }
    }
    if fvf & 16 != 0 {
        cursor = element(dest, cursor, 2, 3, 0);
    }
    if fvf & 32 != 0 {
        cursor = element(dest, cursor, 0, 4, 0);
    }
    if fvf & 64 != 0 {
        cursor = element(dest, cursor, 4, 10, 0);
    }
    if fvf & 128 != 0 {
        cursor = element(dest, cursor, 4, 10, 1);
    }
    for i in 0..((fvf >> 8) & 15) {
        let ty = ((fvf >> (16 + i * 2)) + 1) & 3;
        cursor = element(dest, cursor, ty, 5, i);
    }
    let used = cursor & 0xffff;
    declaration_end(dest + used);
    used + 2
}

unsafe fn set_fvf(head: u32, row: u32, fvf: u32) -> u32 {
    if fvf == 0 {
        return OK;
    }
    if (fvf >> 8) & 15 > 8 {
        return INVALID;
    }
    let live = get(row + LIVE + DECL);
    if !suitable(head, row, DECL, live, true) || (get(row + RECORDING) != 0
        && named(row + PENDING, DECL)
        && !suitable(head, row, DECL, get(row + PENDING + MASK + DECL), true)) {
        return INVALID;
    }
    if get(row + RECORDING) == 0 && live != 0 {
        let current = object_row(head, live);
        if get(current + IMPLICIT) != 0 && get(current + FORMAT) == fvf {
            return OK;
        }
    }
    for i in 0..OBJECTS {
        let entry = objects(head) + i * OBJECT_WORDS;
        if get(entry + OWNER) == get(row + NUMBER) && get(entry + ACTIVE) != 0
            && get(entry + IMPLICIT) != 0 && get(entry + FORMAT) == fvf {
            return bind(head, row, DECL, get(entry + NUMBER));
        }
    }
    let entry = reserve(head, row, DECLARATION, 1, PAGE_WORDS, true);
    if entry == 0 {
        return OUT_OF_MEMORY;
    }
    let len = expand_fvf(body(head, entry), fvf);
    put(entry + LENGTH, len);
    put(entry + FORMAT, fvf);
    bind(head, row, DECL, get(entry + NUMBER))
}

// Only an instruction boundary can terminate a function. A DEF literal can look like
// END or a comment. Model 1 counts parameter tokens except for bare definition literals.
unsafe fn function_length(at: u64, words: u32) -> u32 {
    let major = (input(at, 0) >> 8) & 255;
    let mut i = 1;
    while i < words {
        let token = input(at, i);
        if token == 0xffff {
            return i + 1;
        }
        i += 1;
        let op = token & 0xffff;
        if op == 0xfffe {
            i += (token >> 16) & 0x7fff;
        } else if major >= 2 {
            i += (token >> 24) & 15;
        } else if op == 47 {
            i += 2;
        } else if op == 48 || op == 81 {
            i += 5;
        } else {
            while i < words && input(at, i) >> 31 != 0 {
                i += 1;
            }
        }
    }
    0
}

fn legacy_sources(op: u32, tex14: bool) -> u32 {
    if op == 64 || op == 66 {
        return u32::from(tex14);
    }
    if matches!(op, 0 | 28..=29 | 39 | 42..=44 | 65 | 87) {
        return 0;
    }
    if matches!(op, 4 | 18 | 34 | 37 | 80 | 88 | 90) {
        return 3;
    }
    if op == 93 {
        return 4;
    }
    if matches!(op, 2..=3 | 5 | 8..=13 | 17 | 20..=24 | 26..=27 | 32..=33
        | 41 | 45 | 76 | 89 | 94..=95) {
        return 2;
    }
    1
}

fn register_type(token: u32) -> u32 {
    ((token >> 28) & 7) | ((token >> 8) & 24)
}

// Mirrors validateShader's operand walk. A relative operand consumes a second token
// from model 2 on and is exempt from the direct constant index limit.
unsafe fn valid_shader(row: u32, kind: u32, at: u64, len: u32) -> bool {
    let version = input(at, 0);
    let vs = kind == VERTEX_SHADER;
    let model = version & 0xffff;
    let major = model >> 8;
    let supported = get(row + if vs { VS_VERSION } else { PS_VERSION });
    if version >> 16 != (if vs { 0xfffe } else { 0xffff })
        || (if model == 0x201 { 0x200 } else { model }) > supported {
        return false;
    }
    let floats = if vs {
        if major >= 2 { get(row + VS_LIMIT) } else { 256 }
    } else if major < 2 { 8 } else if major == 2 { 32 } else { 224 };
    let other = if vs || major >= 3 || model == 0x201 { 16 } else { 0 };
    let mut i = 1;
    while i < len {
        let token = input(at, i);
        i += 1;
        if token == 0xffff {
            return true;
        }
        let op = token & 0xffff;
        if op == 0xfffe {
            i += (token >> 16) & 0x7fff;
            continue;
        }
        if op == 0xfffd {
            continue;
        }
        if !matches!(op, 0..=48 | 64..=74 | 76..=96) {
            return false;
        }
        let end = i + ((token >> 24) & 15);
        let special = matches!(op, 31 | 47 | 48 | 81);
        let dest = !matches!(op, 0 | 25..=30 | 38..=45 | 96);
        let predicate = !special && token & (1 << 28) != 0;
        let required = u32::from(dest) + u32::from(predicate);
        let params = if special || major >= 2 { required }
            else { required + legacy_sources(op, !vs && model & 255 >= 4) };
        let mut declaration = 0;
        if op == 31 {
            if i >= len {
                return false;
            }
            declaration = input(at, i);
            i += 1;
        }
        let mut seen = 0;
        while seen < params || (!special && major >= 2 && i < end) {
            if i >= len {
                return false;
            }
            let value = input(at, i);
            if value >> 31 == 0 {
                return false;
            }
            let relative = value & 0x2000 != 0;
            i += 1 + u32::from(major >= 2 && relative);
            if !(predicate && seen == u32::from(dest)) {
                let ty = register_type(value);
                let index = value & 0x7ff;
                if !relative && ((ty == 2 && index >= floats)
                    || ((ty == 7 || ty == 14) && index >= other)) {
                    return false;
                }
                if op == 31 && !vs && major >= 3 && ty == 1 && declaration & 0xf001f == 0 {
                    return false;
                }
            }
            seen += 1;
        }
        if op == 47 {
            i += 1;
        } else if op == 48 || op == 81 {
            i += 4;
        }
    }
    false
}

unsafe fn make_program(
    head: u32, row: u32, kind: u32, words: u32, at: u64, ready: u32, out: u64, resident: u32,
) -> u32 {
    let decl = kind == DECLARATION;
    if words == 0 || words > (if decl { 130 } else { SHADER_LIMIT })
        || (decl && words % 2 != 0) {
        return INVALID;
    }
    let source = check(head, at, ready, words);
    let target = check(head, out, resident, 1);
    if source == INVALID || target == INVALID || overlaps(at, words * 4, out, 4) {
        return INVALID;
    }
    if source != OK {
        return source;
    }
    if target != OK {
        return target;
    }
    let len = if decl { declaration_length(at, words) } else { function_length(at, words) };
    if decl {
        if len == 0 {
            return INVALID;
        }
        let result = validate_elements(at, len);
        if result != OK {
            return result;
        }
    } else if len == 0 || !valid_shader(row, kind, at, len) {
        // The shader seam clears an output on malformed code. Declaration failures leave it.
        write_unaligned(out as *mut u32, 0);
        return INVALID;
    }
    let entry = reserve(head, row, kind, 1, len, false);
    if entry == 0 {
        return OUT_OF_MEMORY;
    }
    let dest = body(head, entry);
    if decl {
        put(entry + FORMAT, store_declaration(dest, at, len));
    } else {
        copy_nonoverlapping(at as *const u8, word(dest).cast(), len as usize * 4);
    }
    write_unaligned(out as *mut u32, get(entry + NUMBER));
    OK
}

unsafe fn constants9(
    head: u32, row: u32, slot: u32, start: u32, count: u32, at: u64, ready: u32,
) -> u32 {
    let vertex = slot < 109;
    let op = slot - if vertex { 94 } else { 109 };
    let width = if op < 4 { 4 } else { 1 };
    let limit = if op >= 2 { 16 } else if vertex { get(row + VS_LIMIT) } else { 224 };
    if start > limit || count > limit - start {
        return INVALID;
    }
    let size = count * width;
    let result = check(head, at, ready, size);
    if result != OK || size == 0 {
        return result;
    }
    let base = if op < 2 {
        if vertex { VS_F } else { PS_F }
    } else if op < 4 {
        if vertex { VS_I } else { PS_I }
    } else if vertex { VS_B } else { PS_B };
    let cell = base + start * width;
    if op & 1 != 0 {
        answer(at, row + LIVE + cell, size);
    } else if get(row + RECORDING) == 0 {
        copy_nonoverlapping(at as *const u8, word(row + LIVE + cell).cast(), size as usize * 4);
    } else {
        for i in 0..size {
            include(row + PENDING, cell + i);
            let value = input(at, i);
            // recordConstants normalizes BOOL. Live writes and Capture keep all 32 bits.
            put(row + PENDING + MASK + cell + i, if op == 4 { u32::from(value != 0) }
                else { value });
        }
    }
    OK
}

unsafe fn bind(head: u32, row: u32, cell: u32, number: u32) -> u32 {
    let recording = get(row + RECORDING) != 0;
    let old = if !recording {
        get(row + LIVE + cell)
    } else if named(row + PENDING, cell) {
        get(row + PENDING + MASK + cell)
    } else {
        0
    };
    if !suitable(head, row, cell, number, false) || !suitable(head, row, cell, old, true) {
        return INVALID;
    }
    rebind(head, old, number);
    set(row, cell, number)
}

unsafe fn hand_out(head: u32, row: u32, cell: u32, at: u64, ready: u32) -> u32 {
    let number = get(row + LIVE + cell);
    if !suitable(head, row, cell, number, true) {
        return INVALID;
    }
    let result = check(head, at, ready, 1);
    if result != OK {
        return result;
    }
    if number != 0 {
        take(row, object_row(head, number));
    }
    write_unaligned(at as *mut u32, number);
    OK
}

fn valid_frequency(index: u32, value: u32) -> bool {
    let flags = value >> 30;
    index < STREAMS && value != 0 && flags != 3 && !(index == 0 && flags == 2)
}

unsafe fn stream9(
    head: u32, row: u32, index: u32, number: u32, offset: u32, stride: u32,
) -> u32 {
    if index >= STREAMS {
        return INVALID;
    }
    let cell = SOURCES + index;
    let pending = get(row + RECORDING) != 0 && named(row + PENDING, cell);
    let held = row + if pending { PENDING + MASK } else { LIVE };
    let result = bind(head, row, cell, number);
    if result != OK {
        return result;
    }
    // A null buffer changes neither scalar, even when it replaces a pending source.
    set(row, OFFSETS + index, if number == 0 { get(held + OFFSETS + index) } else { offset });
    set(row, STRIDES + index, if number == 0 { get(held + STRIDES + index) } else { stride })
}

fn overlaps(a: u64, bytes: u32, b: u64, length: u32) -> bool {
    a < b.saturating_add(u64::from(length)) && b < a.saturating_add(u64::from(bytes))
}

// The short prefix covers the non-null outputs in argument order, four bytes each.
unsafe fn read_stream(
    head: u32, row: u32, index: u32, at: u64, offset: u64, stride: u64, ready: u32,
) -> u32 {
    if index >= STREAMS || check(head, at, 4, 1) != OK
        || (offset != 0 && (check(head, offset, 4, 1) != OK || overlaps(at, 4, offset, 4)))
        || (stride != 0 && (check(head, stride, 4, 1) != OK || overlaps(at, 4, stride, 4)
            || (offset != 0 && overlaps(offset, 4, stride, 4)))) {
        return INVALID;
    }
    if !suitable(head, row, SOURCES + index, get(row + LIVE + SOURCES + index), true) {
        return INVALID;
    }
    let size = 4 * (1 + u32::from(offset != 0) + u32::from(stride != 0));
    if ready < size {
        return NEED_BYTES + size;
    }
    let result = hand_out(head, row, SOURCES + index, at, 4);
    if result == OK {
        if offset != 0 {
            write_unaligned(offset as *mut u32, get(row + LIVE + OFFSETS + index));
        }
        if stride != 0 {
            write_unaligned(stride as *mut u32, get(row + LIVE + STRIDES + index));
        }
    }
    result
}

/// # Safety
/// As for device. The optional offset and stride outputs may be anywhere outside the arena.
#[no_mangle]
pub unsafe extern "C" fn get_stream(
    head: u32, id: u32, index: u32, lo: u32, hi: u32, off_lo: u32, off_hi: u32,
    stride_lo: u32, stride_hi: u32, ready: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    read_stream(head, row, index, address(lo, hi), address(off_lo, off_hi),
        address(stride_lo, stride_hi), ready)
}

unsafe fn reset9(
    head: u32, row: u32, width: u32, height: u32, refused: u32, at: u64, ready: u32,
) -> u32 {
    let ex = get(row + EX) != 0;
    // The aligned HWND adds two words on memory64. Window measurement and mode selection
    // are the caller's. No reset writes the window back.
    let tail = if cfg!(target_pointer_width = "64") { 10 } else { 8 };
    let result = check(head, at, ready, tail + 6);
    if result != OK {
        return result;
    }
    if refused > 1 {
        return INVALID;
    }
    // The seam rejects null and unmatched fullscreen modes before calling Device.Reset.
    let lost = get(row + STATUS) == LOST;
    if refused == 1 {
        if !ex && !lost {
            put(row + STATUS, NOT_RESET);
        }
        return INVALID;
    }
    if lost {
        return if ex { REMOVED } else { LOST };
    }
    let w = if input(at, 0) == 0 { width } else { input(at, 0) };
    let h = if input(at, 1) == 0 { height } else { input(at, 1) };
    let limit = match input(at, 6) {
        3 => 1,
        1 | 2 => if ex { 30 } else { 3 },
        5 if ex => 30,
        _ => return INVALID,
    };
    if w == 0 || h == 0 || input(at, 3) > limit
        || (input(at, tail + 3) & 1 != 0 && input(at, 4) != 0)
        || !matches!(input(at, tail + 5), 0 | 1 | 0x8000_0000) {
        return INVALID;
    }
    let recording = get(row + RECORDING) != 0;
    let live = row + LIVE;
    if !valid_live(head, row) || (recording && !valid_saved(head, row, row + PENDING)) {
        return INVALID;
    }
    if !ex {
        for i in 0..OBJECTS {
            let entry = objects(head) + i * OBJECT_WORDS;
            if get(entry + OWNER) == get(row + NUMBER) && get(entry + ACTIVE) != 0
                && get(entry + POOL) == 0 && get(entry + REFS) != 0 {
                put(row + STATUS, NOT_RESET);
                return INVALID;
            }
        }
    }
    if recording {
        unbind_saved(head, row + PENDING);
        put(row + RECORDING, 0);
    }
    if ex {
        clear(live + VIEWPORT, 4);
        put(live + VIEWPORT + 2, w);
        put(live + VIEWPORT + 3, h);
        clear(live + SCISSOR, 2);
        put(live + SCISSOR + 2, w);
        put(live + SCISSOR + 3, h);
    } else {
        unbind(head, live, ALL_BINDINGS);
        let union = get(live + CLIP_STATUS);
        let intersection = get(live + CLIP_STATUS + 1);
        defaults9(live, input(at, tail + 1), f32::from_bits(get(row + POINT)), w, h);
        put(live + CLIP_STATUS, union);
        put(live + CLIP_STATUS + 1, intersection);
    }
    put(row + STATUS, OK);
    write_unaligned(at as *mut u32, w);
    write_unaligned((at as *mut u32).add(1), h);
    if input(at, 2) == 0 {
        write_unaligned((at as *mut u32).add(2), 22);
    }
    if input(at, 3) == 0 {
        write_unaligned((at as *mut u32).add(3), 1);
    }
    OK
}

/// # Safety
/// As for device. Backend loss enters the same state machine as a refused Reset.
#[no_mangle]
pub unsafe extern "C" fn loss(head: u32, id: u32, restorable: u32) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    if restorable > 1 {
        return INVALID;
    }
    put(row + STATUS, if restorable == 0 { LOST } else { NOT_RESET });
    OK
}

unsafe fn predefined9(record: u32, kind: u32, device: u32) {
    let pixel = kind != 3;
    let vertex = kind != 2;
    clear(record, MASK);
    if kind == 1 {
        include(record, INDICES);
        for cell in FREQUENCY..VS_F {
            include(record, cell);
        }
        for cell in SOURCES..TEXTURES + 8 {
            include(record, cell);
        }
        for cell in VIEWPORT..PLANES + get(device + MAX_PLANES) * 4 {
            include(record, cell);
        }
    }
    let live = device + LIVE;
    let saved = record + MASK;
    save_table(live, saved, TRANSFORMS, MATRIX_ROW, kind == 1);
    save_table(live, saved, LIGHTS, LIGHT_ROW, vertex);
    for state in 0..STAGES {
        if (pixel && pixel9(state)) || (vertex && vertex9(state)) {
            include(record, state);
        }
    }
    if pixel {
        include(record, PS);
        for cell in PS_F..DECL {
            include(record, cell);
        }
        for stage in 0..8 {
            for state in 1..STAGE_WIDTH {
                if stage_type9(state) {
                    include(record, STAGES + stage * STAGE_WIDTH + state);
                }
            }
        }
    }
    if vertex {
        include(record, VS);
        include(record, DECL);
        include(record, PATCH);
        for cell in VS_F..VS_F + get(device + VS_LIMIT) * 4 {
            include(record, cell);
        }
        for cell in VS_I..PS_F {
            include(record, cell);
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
    create_sized(head, version, depth, max_point, lo, hi, 640, 480, 6, 4)
}

/// # Safety
/// As for create. Width and height are the resolved back buffer extent.
#[no_mangle]
pub unsafe extern "C" fn create_sized(
    head: u32, version: u32, depth: u32, max_point: f32, lo: u32, hi: u32,
    width: u32, height: u32, planes: u32, ready: u32,
) -> u32 {
    create_configured(head, version, depth, max_point, lo, hi, width, height, planes, ready,
        0, 0, 0, 0x300, 0x300)
}

/// # Safety
/// As for create_sized. Versions are major and minor bytes, major first.
#[no_mangle]
pub unsafe extern "C" fn create_configured(
    head: u32, version: u32, depth: u32, max_point: f32, lo: u32, hi: u32,
    width: u32, height: u32, planes: u32, ready: u32, flags: u32, ex: u32,
    extended: u32, vertex: u32, pixel: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    if version != 9 {
        return UNSUPPORTED;
    }
    if width == 0 || height == 0 || planes > PLANE_LIMIT || ex > 1 || extended > 1
        || vertex > 0x300 || pixel > 0x300 {
        return INVALID;
    }
    let at = address(lo, hi);
    let result = check(head, at, ready, 1);
    if result != OK {
        return result;
    }
    let Some(row) = claim(head, false) else { return OUT_OF_MEMORY };
    put(row + VERSION, version);
    put(row + RECORDING, 0);
    put(row + MAX_PLANES, planes);
    put(row + POINT, max_point.to_bits());
    put(row + SOFTWARE, u32::from(flags & 0x20 != 0));
    put(row + MIXED, u32::from(flags & 0x80 != 0));
    put(row + EX, ex);
    put(row + STATUS, OK);
    put(row + VS_VERSION, vertex);
    put(row + PS_VERSION, pixel);
    put(row + VS_LIMIT, if extended != 0 && flags & 0xa0 != 0 { 2048 } else { 256 });
    defaults9(row + LIVE, depth, max_point, width, height);
    write_unaligned(at as *mut u32, get(row + NUMBER));
    OK
}

unsafe fn begin(row: u32) -> u32 {
    if get(row + RECORDING) != 0 {
        return INVALID;
    }
    clear(row + PENDING, MASK);
    put(row + PENDING + MASK + TRANSFORMS, 0);
    put(row + PENDING + MASK + LIGHTS, 0);
    put(row + RECORDING, 1);
    OK
}

// Kind zero ends a recording. An invalid output or a full pool leaves the recording intact.
unsafe fn finish9(head: u32, row: u32, kind: u32, at: u64, ready: u32) -> u32 {
    if (get(row + RECORDING) != 0) != (kind == 0) {
        return INVALID;
    }
    let result = check(head, at, ready, 1);
    if result != OK {
        return result;
    }
    let valid_source = if kind == 0 {
        valid_saved(head, row, row + PENDING)
    } else {
        valid_live(head, row)
    };
    if !valid_source {
        return INVALID;
    }
    let Some(block) = claim(head, true) else { return OUT_OF_MEMORY };
    let record = block + SAVED;
    put(block + OWNER, get(row + NUMBER));
    add_ref(row);
    if kind == 0 {
        let pending = row + PENDING;
        copy_nonoverlapping(word(pending), word(record), MASK as usize);
        transfer(head, record, pending + MASK, record + MASK, END);
        save_table(pending + MASK, record + MASK, TRANSFORMS, MATRIX_ROW, true);
        save_table(pending + MASK, record + MASK, LIGHTS, LIGHT_ROW, true);
        put(row + RECORDING, 0);
    } else {
        predefined9(record, kind, row);
        transfer(head, record, row + LIVE, record + MASK, INITIAL);
    }
    write_unaligned(at as *mut u32, get(block + NUMBER));
    OK
}

/// # Safety
/// As for create. Slot numbers include the three IUnknown methods.
#[no_mangle]
pub unsafe extern "C" fn device(
    head: u32, id: u32, slot: u32, a: u32, b: u32, c: u32, lo: u32, hi: u32,
) -> u32 {
    device_span(head, id, slot, a, b, c, lo, hi, u32::MAX)
}

/// # Safety
/// As for device. The caller guarantees a resident prefix of ready bytes at the argument.
#[no_mangle]
pub unsafe extern "C" fn device_span(
    head: u32, id: u32, slot: u32, a: u32, b: u32, c: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    device_args(head, id, slot, a, b, c, lo, hi, ready, 4)
}

/// # Safety
/// As for device_span. The second prefix is for the number returned by an object creation.
#[no_mangle]
pub unsafe extern "C" fn device_args(
    head: u32, id: u32, slot: u32, a: u32, b: u32, c: u32, lo: u32, hi: u32,
    ready: u32, out_ready: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, slot == 2) else { return INVALID };
    match slot {
        1 => return add_ref(row),
        2 => return if can_release(head, row, 0) { device_release(head, row) } else { INVALID },
        _ => {}
    }
    let at = address(lo, hi);
    match slot {
        3 => if get(row + EX) != 0 { OK } else { get(row + STATUS) },
        4 => available_texture_mem(head, row),
        16 => reset9(head, row, a, b, c, at, ready),
        44..=46 => transform9(head, row, slot, a, at, ready),
        47 | 48 => structure9(head, row, slot, VIEWPORT, 6, at, ready),
        49 | 50 => structure9(head, row, slot, MATERIAL, 17, at, ready),
        51..=54 => light9(head, row, slot, a, b, at, ready),
        55 | 56 => {
            let Some(last) = get(row + MAX_PLANES).checked_sub(1) else { return INVALID };
            structure9(head, row, slot, PLANES + a.min(last) * 4, 4, at, ready)
        }
        57 | 58 => {
            if a != 165 && !pixel9(a) && !vertex9(a) {
                return INVALID;
            }
            if slot == 57 { set(row, a, b) } else { read_state(head, row, a, at, ready) }
        }
        59 => {
            if !(1..=3).contains(&a) {
                return INVALID;
            }
            finish9(head, row, a, at, ready)
        }
        60 => begin(row),
        61 => finish9(head, row, 0, at, ready),
        62 | 63 => structure9(head, row, slot, CLIP_STATUS, 2, at, ready),
        64 | 65 => {
            let Some(index) = sampler_row(a) else { return INVALID };
            if slot == 65 { bind(head, row, TEXTURES + index, b) }
            else { hand_out(head, row, TEXTURES + index, at, ready) }
        }
        66 | 67 => {
            if a >= 8 {
                return INVALID;
            }
            if !stage_type9(b) {
                return OK;
            }
            let cell = STAGES + a * STAGE_WIDTH + b;
            if slot == 67 { set(row, cell, c) } else { read_state(head, row, cell, at, ready) }
        }
        68 | 69 => {
            let Some(cell) = sampler9(a, b) else { return INVALID };
            if slot == 69 { set(row, cell, c) } else { read_state(head, row, cell, at, ready) }
        }
        75 | 76 => structure9(head, row, slot, SCISSOR, 4, at, ready),
        77 => {
            let enabled = u32::from(a != 0);
            if get(row + MIXED) == 0 && enabled != get(row + SOFTWARE) {
                return INVALID;
            }
            put(row + SOFTWARE, enabled);
            OK
        }
        78 => get(row + SOFTWARE),
        79 => set(row, PATCH, a),
        80 => structure9(head, row, slot, PATCH, 1, at, ready),
        DECLARATION | VERTEX_SHADER | PIXEL_SHADER =>
            make_program(head, row, slot, a, at, ready, address(b, c), out_ready),
        87 => bind(head, row, DECL, a),
        88 => hand_out(head, row, DECL, at, ready),
        89 => set_fvf(head, row, a),
        90 => {
            let number = get(row + LIVE + DECL);
            if !suitable(head, row, DECL, number, true) {
                return INVALID;
            }
            let result = check(head, at, ready, 1);
            if result == OK {
                let fvf = if number == 0 { 0 } else { get(object_row(head, number) + FORMAT) };
                write_unaligned(at as *mut u32, fvf);
            }
            result
        }
        92 => bind(head, row, VS, a),
        93 => hand_out(head, row, VS, at, ready),
        94..=99 | 109..=114 => constants9(head, row, slot, a, b, at, ready),
        100 => stream9(head, row, a, b, c, lo),
        101 => read_stream(head, row, a, at, at.saturating_add(4), at.saturating_add(8), ready),
        102 => {
            if !valid_frequency(a, b) {
                return INVALID;
            }
            set(row, FREQUENCY + a, b)
        }
        103 => {
            if a >= STREAMS || at == 0 || !valid_frequency(a, get(row + LIVE + FREQUENCY + a)) {
                return INVALID;
            }
            read_state(head, row, FREQUENCY + a, at, ready)
        }
        104 => bind(head, row, INDICES, a),
        105 => hand_out(head, row, INDICES, at, ready),
        107 => bind(head, row, PS, a),
        108 => hand_out(head, row, PS, at, ready),
        _ => UNSUPPORTED,
    }
}

/// # Safety
/// A shader or declaration has a mandatory size and an optional independent data range.
/// The size is in bytes for GetFunction and in elements for GetDeclaration.
#[no_mangle]
pub unsafe extern "C" fn object(
    head: u32, id: u32, number: u32, slot: u32, lo: u32, hi: u32, ready: u32,
    data_lo: u32, data_hi: u32, data_ready: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, slot == 2) else { return INVALID };
    if !object_valid(head, row, number, slot == 2) {
        return INVALID;
    }
    let entry = object_row(head, number);
    let at = address(lo, hi);
    match slot {
        1 => take(row, entry),
        2 => {
            let refs = get(entry + REFS);
            if refs == 0 {
                return 0;
            }
            if refs == 1 && !can_release(head, row, 0) {
                return INVALID;
            }
            put(entry + REFS, refs - 1);
            if refs == 1 {
                if get(entry + HELD) == 0 && get(entry + IMPLICIT) == 0 {
                    retire(head, entry);
                }
                device_release(head, row);
            }
            refs - 1
        }
        3 => {
            let result = check(head, at, ready, 1);
            if result == OK {
                add_ref(row);
                write_unaligned(at as *mut u32, id);
            }
            result
        }
        4 if get(entry + KIND) >= DECLARATION => {
            let data = address(data_lo, data_hi);
            let len = get(entry + LENGTH);
            let decl = get(entry + KIND) == DECLARATION;
            let size = if decl { len / 2 } else { len * 4 };
            let count = check(head, at, ready, 1);
            let dest = if data != 0 { check(head, data, data_ready, len) } else { OK };
            if count == INVALID || dest == INVALID
                || (data != 0 && overlaps(at, 4, data, len * 4)) {
                return INVALID;
            }
            if count != OK {
                return count;
            }
            if !decl && data != 0 && input(at, 0) < size {
                write_unaligned(at as *mut u32, size);
                return INVALID;
            }
            if dest != OK {
                return dest;
            }
            write_unaligned(at as *mut u32, size);
            if data != 0 {
                answer(data, body(head, entry), len);
            }
            OK
        }
        10 if get(entry + KIND) <= INDEX_BUFFER => get(entry + KIND),
        _ => UNSUPPORTED,
    }
}

/// # Safety
/// As for create. The backing store owner can observe the last hold without taking a ref.
#[no_mangle]
pub unsafe extern "C" fn counts(
    head: u32, id: u32, number: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    if !object_valid(head, row, number, false) {
        return INVALID;
    }
    let entry = object_row(head, number);
    let at = address(lo, hi);
    let result = check(head, at, ready, 2);
    if result == OK {
        write_unaligned(at as *mut u32, get(entry + REFS));
        write_unaligned((at as *mut u32).add(1), get(entry + HELD));
    }
    result
}

/// # Safety
/// As for create. A live block holds one reference to its device.
#[no_mangle]
pub unsafe extern "C" fn block(
    head: u32, id: u32, number: u32, slot: u32, lo: u32, hi: u32,
) -> u32 {
    block_span(head, id, number, slot, lo, hi, 4)
}

/// # Safety
/// As for block, with a resident byte count for GetDevice.
#[no_mangle]
pub unsafe extern "C" fn block_span(
    head: u32, id: u32, number: u32, slot: u32, lo: u32, hi: u32, ready: u32,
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
    if !valid_record(record) {
        return INVALID;
    }
    match slot {
        1 => {
            if get(block + REFS) == 0 {
                add_ref(row);
            }
            add_ref(block)
        }
        2 => {
            if get(block + REFS) == 1 {
                if !valid_saved(head, row, record) || !can_release(head, row, block) {
                    return INVALID;
                }
                unbind_saved(head, record);
                device_release(head, row);
            }
            release(block)
        }
        3 => {
            let at = address(lo, hi);
            let result = check(head, at, ready, 1);
            if result != OK {
                return result;
            }
            add_ref(row);
            write_unaligned(at as *mut u32, id);
            OK
        }
        4 | 5 => {
            if get(row + RECORDING) != 0 {
                return INVALID;
            }
            let live = row + LIVE;
            let saved = record + MASK;
            if !valid_live(head, row) || !valid_saved(head, row, record) {
                return INVALID;
            }
            if slot == 4 {
                transfer(head, record, live, saved, CAPTURE);
                capture_table(live, saved, TRANSFORMS, MATRIX_ROW);
                capture_table(live, saved, LIGHTS, LIGHT_ROW);
            } else {
                if !room(live, saved, TRANSFORMS, MATRIX_ROW, MATRIX_LIMIT)
                    || !room(live, saved, LIGHTS, LIGHT_ROW, LIGHT_LIMIT) {
                    return OUT_OF_MEMORY;
                }
                transfer(head, record, saved, live, APPLY);
                apply_table(live, saved, TRANSFORMS, MATRIX_ROW);
                apply_table(live, saved, LIGHTS, LIGHT_ROW);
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

// Resource metadata occupies pages for exactly the faces and levels that exist. The guest
// bytes stay in their own placement until the last public reference and binding have gone.
const SURFACE: u32 = 1;
const TEXTURE: u32 = 3;
const VOLUME: u32 = 4;
const CUBE: u32 = 5;
const DYNAMIC: u32 = 0x200;
const AUTOGEN: u32 = 0x400;
const READ_ONLY: u32 = 0x10;
const NO_DIRTY: u32 = 0x8000;
const NO_OVERWRITE: u32 = 0x1000;
const DISCARD: u32 = 0x2000;
const DXT1: u32 = 0x3154_5844;
const ATI1: u32 = 0x3149_5441;
const ATI2: u32 = 0x3249_5441;
const INTZ: u32 = 0x5a54_4e49;
const NULL_FORMAT: u32 = 0x4c4c_554e;
const TIGHT: u32 = 1;
const LOCKABLE: u32 = 2;
const BUFFER8: u32 = 4;
const MAX_SPAN: u32 = NEED_BYTES - 1;
const POINTER: u32 = core::mem::size_of::<usize>() as u32;

const BASE: u32 = 0;
const SPAN: u32 = 2;
const CREATE_SLOT: u32 = 3;
const WIDTH: u32 = 4;
const HEIGHT: u32 = 5;
const DEPTH: u32 = 6;
const LEVELS: u32 = 7;
const USAGE: u32 = 8;
const OPTIONS: u32 = 9;
const PRIORITY: u32 = 10;
const LOD: u32 = 11;
const FILTER: u32 = 12;
const CURRENT: u32 = 13;
const NESTING: u32 = 14;
const FROM: u32 = 15;
const UNTIL: u32 = 16;
const FLAGS: u32 = 17;
const META: u32 = 18;
const REGION: u32 = 6;
const LOCK_WORDS: u32 = 2 + REGION;
const MAX_META: u32 = META + 6 * (REGION + 32 * LOCK_WORDS);

unsafe fn pair(at: u32) -> u64 {
    address(get(at), get(at + 1))
}

unsafe fn output(at: u64, index: u32, value: u32) {
    write_unaligned((at as *mut u32).add(index as usize), value);
}

unsafe fn pointer(at: u64, value: u64) {
    write_unaligned(at as *mut usize, value as usize);
}

// Sorted by first byte. Even an old device getter must never overwrite a live resource.
unsafe fn lower_bound(index: u32, at: u64) -> u32 {
    let mut low = 0;
    let mut high = get(index);
    while low < high {
        let middle = (low + high) / 2;
        if pair(index + 1 + middle * 4) < at {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    index + 1 + low * 4
}

unsafe fn vacant(head: u32, at: u64, end: u64) -> bool {
    let index = objects(head) + RANGES;
    let next = lower_bound(index, at);
    (next == index + 1 || pair(next - 4).saturating_add(u64::from(get(next - 2))) <= at)
        && (next == index + 1 + get(index) * 4 || pair(next) >= end)
}

unsafe fn insert_range(head: u32, meta: u32, number: u32) {
    let index = objects(head) + RANGES;
    let count = get(index);
    let at = lower_bound(index, pair(meta));
    let end = index + 1 + count * 4;
    core::ptr::copy(word(at), word(at + 4), (end - at) as usize);
    copy_nonoverlapping(word(meta), word(at), 3);
    put(at + 3, number);
    put(index, count + 1);
}

unsafe fn remove_range(head: u32, meta: u32) {
    let index = objects(head) + RANGES;
    let count = get(index);
    let at = lower_bound(index, pair(meta));
    let last = index + 1 + (count - 1) * 4;
    core::ptr::copy(word(at + 4), word(at), (last - at) as usize);
    clear(last, 4);
    put(index, count - 1);
}

fn ati(format: u32) -> bool {
    matches!(format, ATI1 | ATI2)
}

fn compressed(format: u32) -> bool {
    ati(format) || (format & 0x00ff_ffff == 0x545844 && (49..=53).contains(&(format >> 24)))
}

fn depth_format(format: u32) -> bool {
    matches!(format, 75 | 77 | 80 | INTZ)
}

fn signed_format(format: u32) -> bool {
    matches!(format, 60 | 61 | 63)
}

// Bytes of one unit, a texel or a 4 by 4 block. Keep the four-character codes separate.
fn unit(format: u32) -> u32 {
    if compressed(format) {
        return if matches!(format, DXT1 | ATI1) { 8 } else { 16 };
    }
    if matches!(format, 0x3259_5559 | 0x5956_5955) {
        return 2;
    }
    if matches!(format, 111..=116) {
        let n = format - 111;
        return (2 << (n % 3)) << (n / 3);
    }
    if matches!(format, 28 | 50 | 52) {
        1
    } else if matches!(format, 23..=26 | 30 | 51 | 60 | 61 | 80 | 81) {
        2
    } else if matches!(format, 21 | 22 | 34 | 35 | 63 | 75 | 77 | INTZ | NULL_FORMAT) {
        4
    } else if format == 36 {
        8
    } else {
        0
    }
}

fn extent(size: u32, level: u32) -> u32 {
    (size >> level).max(1)
}

fn units(format: u32, size: u32) -> u32 {
    if compressed(format) { size.div_ceil(4) } else { size }
}

fn pitch(format: u32, width: u32, options: u32) -> u32 {
    let row = units(format, width) * unit(format);
    if options & TIGHT != 0 { row } else { (row + 3) & !3 }
}

// Tight ATI locks use the block pitch for every pixel row, even the last.
fn lock_pitch(format: u32, width: u32, options: u32, volume: bool) -> u32 {
    if !volume && ati(format) && options & TIGHT == 0 { width }
    else { pitch(format, width, options) }
}

fn faces(kind: u32) -> u32 {
    if kind == CUBE { 6 } else { 1 }
}

fn meta_words(kind: u32, levels: u32) -> u32 {
    if kind >= VERTEX_BUFFER { META } else { META + faces(kind) * (REGION + levels * LOCK_WORDS) }
}

fn resource_kind(slot: u32) -> u32 {
    if (23..=27).contains(&slot) { slot - 20 } else { SURFACE }
}

fn valid_spec(
    slot: u32, w: u32, h: u32, d: u32, levels: u32, usage: u32, format: u32, pool: u32,
    options: u32, ex: u32,
) -> bool {
    let kind = resource_kind(slot);
    if w == 0 || !valid_pool(kind, pool, ex) || !(1..=32).contains(&levels) {
        return false;
    }
    if kind >= VERTEX_BUFFER {
        // High nibble specifies up to two contiguous spare storages.
        return h == 1 && d == 1 && levels == 1 && usage & 3 == 0
            && options & !(BUFFER8 | 0x30) == 0 && options >> 4 <= 2
            && (options >> 4 == 0 || usage & DYNAMIC != 0);
    }
    if h == 0 || d == 0 || w > MAX_SPAN / 16 || h > MAX_SPAN || unit(format) == 0
        || (kind != VOLUME && d != 1) || (kind == CUBE && w != h)
        || (compressed(format) && (!ati(format) || kind == VOLUME) && (w | h) & 3 != 0) {
        return false;
    }
    let video = matches!(format, 0x3259_5559 | 0x5956_5955);
    let depth = depth_format(format);
    let dynamic = usage & DYNAMIC != 0;
    if kind == SURFACE {
        if levels != 1 {
            return false;
        }
        return match slot {
            28 => pool == 0 && usage & 1 != 0 && !depth && !signed_format(format)
                && !compressed(format) && options & !LOCKABLE == 0,
            29 => pool == 0 && usage & 2 != 0 && depth && format != INTZ && options == 0,
            36 => pool != 1 && !depth && format != NULL_FORMAT
                && (!(video || ati(format)) || pool == 3)
                && (options == 0 || (options == TIGHT && pool == 2)),
            _ => false,
        };
    }
    if kind == VOLUME {
        return w.max(h).max(d) <= 256 && levels <= 32 - w.max(h).max(d).leading_zeros()
            && usage & (AUTOGEN | 11) == 0 && (!dynamic || matches!(pool, 0 | 2))
            && !depth && (!(video || compressed(format)) || pool == 3) && options == 0;
    }
    if options != 0 && !(options == TIGHT && kind == TEXTURE && pool == 2 && levels == 1) {
        return false;
    }
    if video {
        return pool == 3 && usage == 0;
    }
    if matches!(format, INTZ | NULL_FORMAT)
        && (kind == CUBE || usage & AUTOGEN != 0 || usage & (if depth { 2 } else { 1 }) == 0) {
        return false;
    }
    let target_usage = if depth { 2 } else { 1 };
    usage & 8 == 0 && (!depth || (pool == 0 && kind == TEXTURE))
        && (usage & 3 == 0 || (!dynamic && pool == 0 && !compressed(format)
            && !signed_format(format) && usage & 3 == target_usage))
        && (usage & AUTOGEN == 0 || (pool != 2 && levels == 1))
}

// ATI locks address pixel rows. Also reserve the end of every block row, even when a
// non-square mip extends farther than the final one. The next level still starts as in JS.
fn storage_size(
    kind: u32, w: u32, h: u32, d: u32, levels: u32, format: u32, options: u32,
) -> u32 {
    if kind >= VERTEX_BUFFER {
        return if w <= MAX_SPAN / (1 + (options >> 4)) { w * (1 + (options >> 4)) } else { 0 };
    }
    let mut size = 0u64;
    let mut past = 0u64;
    for level in 0..levels {
        let width = extent(w, level);
        let height = extent(h, level);
        let row = pitch(format, width, options);
        let plane = u64::from(row) * u64::from(units(format, height));
        if plane > u64::from(MAX_SPAN) {
            return 0;
        }
        past = past.max(size + plane * u64::from(extent(d, level)));
        size += if ati(format) && kind != VOLUME {
            u64::from(lock_pitch(format, width, options, false)) * u64::from(height)
        } else {
            plane * u64::from(extent(d, level))
        };
        if size.max(past) > u64::from(MAX_SPAN) {
            return 0;
        }
    }
    if kind == CUBE {
        size = (size + 15) & !15;
    }
    let total = size * u64::from(faces(kind) - 1) + size.max(past);
    if total > u64::from(MAX_SPAN) { 0 } else { total as u32 }
}

unsafe fn offset(meta: u32, kind: u32, format: u32, levels: u32) -> u32 {
    let mut size = 0;
    for level in 0..levels {
        let w = extent(get(meta + WIDTH), level);
        let h = extent(get(meta + HEIGHT), level);
        size += if ati(format) && kind != VOLUME {
            w * h
        } else {
            pitch(format, w, get(meta + OPTIONS)) * units(format, h)
                * extent(get(meta + DEPTH), level)
        };
    }
    size
}

unsafe fn level_base(meta: u32, kind: u32, format: u32, face: u32, level: u32) -> u64 {
    let mut start = pair(meta + BASE);
    if kind >= VERTEX_BUFFER {
        return start + u64::from(get(meta + CURRENT) * get(meta + WIDTH));
    }
    if face != 0 {
        let stride = (offset(meta, kind, format, get(meta + LEVELS)) + 15) & !15;
        start += u64::from(face * stride);
    }
    start + u64::from(offset(meta, kind, format, level))
}

unsafe fn dirty(meta: u32, face: u32) -> u32 {
    meta + META + face * (REGION + get(meta + LEVELS) * LOCK_WORDS)
}

unsafe fn lock_row(meta: u32, face: u32, level: u32) -> u32 {
    dirty(meta, face) + REGION + level * LOCK_WORDS
}

unsafe fn contained(region: u32, w: u32, h: u32, d: u32) -> bool {
    get(region) < get(region + 2) && get(region + 2) <= w
        && get(region + 1) < get(region + 3) && get(region + 3) <= h
        && get(region + 4) < get(region + 5) && get(region + 5) <= d
}

unsafe fn empty_region(at: u32) -> bool {
    get(at) | get(at + 1) | get(at + 2) | get(at + 3) | get(at + 4) | get(at + 5) == 0
}

unsafe fn valid_payload(head: u32, row: u32, entry: u32) -> bool {
    let meta = body(head, entry);
    let kind = get(entry + KIND);
    let format = get(entry + FORMAT);
    let pool = get(entry + POOL);
    let slot = get(meta + CREATE_SLOT);
    let w = get(meta + WIDTH);
    let h = get(meta + HEIGHT);
    let d = get(meta + DEPTH);
    let levels = get(meta + LEVELS);
    let options = get(meta + OPTIONS);
    let length = get(entry + LENGTH);
    if resource_kind(slot) != kind || !valid_spec(slot, w, h, d, levels, get(meta + USAGE),
        format, pool, options, get(row + EX)) || length != meta_words(kind, levels)
        || get(meta + LOD) >= levels || get(meta + FILTER) == 0
        || (pool != 1 && (get(meta + PRIORITY) | get(meta + LOD)) != 0) {
        return false;
    }
    let map = objects(head) + PAGE_MAP + get(entry + PAGE);
    for page in 1..length.div_ceil(PAGE_WORDS) {
        if get(map + page) != get(entry + NUMBER) {
            return false;
        }
    }
    let at = pair(meta);
    let span = get(meta + SPAN);
    let index = objects(head) + RANGES;
    let range = lower_bound(index, at);
    let Some(end) = at.checked_add(u64::from(span)) else { return false };
    if span == 0 || span != storage_size(kind, w, h, d, levels, format, options)
        || at == 0 || end > memory_bytes()
        || overlaps(at, span, u64::from(head) * 4, get(head + WORDS) * 4)
        || range == index + 1 + get(index) * 4 || pair(range) != at
        || get(range + 2) != span || get(range + 3) != get(entry + NUMBER)
        || (range > index + 1 && pair(range - 4).saturating_add(u64::from(get(range - 2))) > at)
        || (range + 4 < index + 1 + get(index) * 4 && pair(range + 4) < end) {
        return false;
    }
    if kind >= VERTEX_BUFFER {
        return get(meta + CURRENT) <= options >> 4 && (get(meta + NESTING) == 0
            || (get(meta + FROM) < get(meta + UNTIL) && get(meta + UNTIL) <= w));
    }
    for face in 0..faces(kind) {
        let area = dirty(meta, face);
        if get(area + 2) == 0 {
            if !empty_region(area) {
                return false;
            }
        } else if !contained(area, w, h, d) {
            return false;
        }
        for level in 0..levels {
            let lock = lock_row(meta, face, level);
            let held = get(lock);
            if held == 0 {
                continue;
            }
            if held > 2 || !lockable(entry, meta) {
                return false;
            }
            if held == 1 {
                if !empty_region(lock + 2) {
                    return false;
                }
                continue;
            }
            let width = extent(w, level);
            let height = extent(h, level);
            let blocks = compressed(format) && (kind == VOLUME || (pool == 0 && !ati(format)));
            if !contained(lock + 2, width, height, extent(d, level))
                || (blocks && (!aligned(get(lock + 2), get(lock + 4), width)
                    || !aligned(get(lock + 3), get(lock + 5), height))) {
                return false;
            }
        }
    }
    true
}

// On shortage the caller can bring a new placement and repeat without spending a generation.
#[no_mangle]
pub unsafe extern "C" fn make_resource(
    head: u32, id: u32, slot: u32, w: u32, h: u32, d: u32, asked: u32, usage: u32,
    format: u32, pool: u32, options: u32, lo: u32, hi: u32, capacity: u32,
    out_lo: u32, out_hi: u32, ready: u32, resident: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let kind = resource_kind(slot);
    let usage = usage | u32::from(slot == 28) | (u32::from(slot == 29) << 1);
    let levels = if asked != 0 { asked } else if usage & AUTOGEN != 0 {
        1
    } else {
        32 - w.max(h).max(d).leading_zeros()
    };
    if (options == TIGHT && kind < VERTEX_BUFFER && asked != 1)
        || !valid_spec(slot, w, h, d, levels, usage, format, pool, options, get(row + EX)) {
        return INVALID;
    }
    let size = storage_size(kind, w, h, d, levels, format, options);
    if size == 0 || get(objects(head) + RANGES) == OBJECTS {
        return OUT_OF_MEMORY;
    }
    let base = address(lo, hi);
    let out = address(out_lo, out_hi);
    let result = check(head, out, ready, 1);
    if result == INVALID || (base == 0 && capacity != 0)
        || (base != 0 && (check_bytes(head, base, size, size) != OK
            || overlaps(base, size, out, 4))) {
        return INVALID;
    }
    if result != OK {
        return result;
    }
    if capacity < size || resident < size {
        return NEED_BYTES | size;
    }
    let len = meta_words(kind, levels);
    let entry = reserve(head, row, kind, pool, len, false);
    if entry == 0 {
        return OUT_OF_MEMORY;
    }
    let meta = body(head, entry);
    clear(meta, len);
    put(entry + FORMAT, format);
    put(meta, lo);
    put(meta + 1, hi);
    put(meta + SPAN, size);
    put(meta + CREATE_SLOT, slot);
    put(meta + WIDTH, w);
    put(meta + HEIGHT, h);
    put(meta + DEPTH, d);
    put(meta + LEVELS, levels);
    put(meta + USAGE, usage);
    put(meta + OPTIONS, options);
    put(meta + FILTER, 2);
    if (TEXTURE..=CUBE).contains(&kind) {
        for face in 0..faces(kind) {
            let at = dirty(meta, face);
            put(at + 2, w);
            put(at + 3, h);
            put(at + 5, d);
        }
    }
    if options & TIGHT == 0 {
        write_bytes(base as *mut u8, 0, size as usize);
    }
    let number = get(entry + NUMBER);
    insert_range(head, meta, number);
    output(out, 0, number);
    OK
}

unsafe fn resource_entry(head: u32, row: u32, number: u32) -> u32 {
    if !object_valid(head, row, number, false) {
        return 0;
    }
    let entry = object_row(head, number);
    if get(entry + KIND) > INDEX_BUFFER || get(entry + LENGTH) == 0 { 0 } else { entry }
}

unsafe fn present(meta: u32, kind: u32, face: u32, level: u32) -> bool {
    face < faces(kind) && level < get(meta + LEVELS)
}

unsafe fn describe(
    head: u32, entry: u32, meta: u32, level: u32, out: u64, ready: u32,
) -> u32 {
    let kind = get(entry + KIND);
    let buffer = kind >= VERTEX_BUFFER;
    let words = if buffer { 5 + u32::from(kind == VERTEX_BUFFER) } else {
        8 - u32::from(kind == VOLUME)
    };
    if out == 0 {
        return OK;
    }
    let status = check(head, out, ready, words);
    if status != OK {
        return status;
    }
    let format = get(entry + FORMAT);
    let ty = if buffer { kind } else { 1 + u32::from(kind == VOLUME) };
    output(out, 0, if kind == VERTEX_BUFFER {
        100 * u32::from(get(meta + OPTIONS) & BUFFER8 != 0)
    } else { format });
    output(out, 1, ty);
    output(out, 2, get(meta + USAGE));
    output(out, 3, get(entry + POOL));
    let w = extent(get(meta + WIDTH), level);
    let h = extent(get(meta + HEIGHT), level);
    if buffer {
        output(out, 4, w);
        if kind == VERTEX_BUFFER {
            output(out, 5, format);
        }
    } else if kind == VOLUME {
        output(out, 4, w);
        output(out, 5, h);
        output(out, 6, extent(get(meta + DEPTH), level));
    } else {
        output(out, 4, 0);
        output(out, 5, 0);
        output(out, 6, w);
        output(out, 7, h);
    }
    OK
}

unsafe fn lockable(entry: u32, meta: u32) -> bool {
    match get(meta + CREATE_SLOT) {
        36 => true,
        28 => get(meta + OPTIONS) & LOCKABLE != 0,
        29 => false,
        _ => get(entry + POOL) != 0 || get(meta + USAGE) & DYNAMIC != 0
            || ati(get(entry + FORMAT)),
    }
}

fn inside(left: u32, right: u32, width: u32) -> bool {
    left < right && right <= width
}

fn aligned(left: u32, right: u32, width: u32) -> bool {
    left & 3 == 0 && (right & 3 == 0 || right == width)
}

unsafe fn bounds(area: u64, w: u32, h: u32, d: u32, volume: bool) -> bool {
    area == 0 || (inside(input(area, 0), input(area, 2), w)
        && inside(input(area, 1), input(area, 3), h)
        && (!volume || inside(input(area, 4), input(area, 5), d)))
}

// The absent rectangle denotes the whole top level even on an odd-sized lower mip.
unsafe fn merge(meta: u32, face: u32, level: u32, area: u64, volume: bool) {
    let target = dirty(meta, face);
    let empty = get(target + 2) == 0;
    for axis in 0..3 {
        let start = if axis == 2 { 4 } else { axis };
        let end = if axis == 2 { 5 } else { axis + 2 };
        let size = get(meta + WIDTH + axis);
        let given = area != 0 && (axis < 2 || volume);
        let low = if given { input(area, start) << level } else { 0 };
        let high = if given { (input(area, end) << level).min(size) } else { size };
        put(target + start, if empty { low } else { get(target + start).min(low) });
        put(target + end, if empty { high } else { get(target + end).max(high) });
    }
}

unsafe fn unlock_image(entry: u32, meta: u32, face: u32, level: u32, view: bool) -> u32 {
    let kind = get(entry + KIND);
    let lock = lock_row(meta, face, level);
    let held = get(lock);
    if held == 0 {
        return if (kind == TEXTURE && lockable(entry, meta)) || (kind == CUBE && !view) {
            OK
        } else { INVALID };
    }
    if kind != SURFACE && get(lock + 1) & (READ_ONLY | NO_DIRTY) == 0 {
        let area = if held == 2 { u64::from(lock + 2) * 4 } else { 0 };
        merge(meta, face, level, area, kind == VOLUME);
    }
    put(lock, 0);
    OK
}

unsafe fn lock_image(
    head: u32, entry: u32, meta: u32, face: u32, level: u32, flags: u32, out: u64,
    ready: u32, area: u64, available: u32, resident: u32,
) -> u32 {
    let kind = get(entry + KIND);
    let volume = kind == VOLUME;
    let n = if volume { 6 } else { 4 };
    let skip = if volume { 8 } else { POINTER };
    let size = skip + POINTER;
    let dest = check_bytes(head, out, ready, size);
    let src = if area == 0 { OK } else { check(head, area, available, n) };
    if dest == INVALID || src == INVALID || (area != 0 && overlaps(area, n * 4, out, size)) {
        return INVALID;
    }
    if dest != OK {
        return dest;
    }
    if src != OK {
        return src;
    }
    let bits = out + u64::from(skip);
    if !present(meta, kind, face, level) {
        if volume {
            pointer(bits, 0);
        }
        return INVALID;
    }
    let format = get(entry + FORMAT);
    let w = extent(get(meta + WIDTH), level);
    let h = extent(get(meta + HEIGHT), level);
    let d = extent(get(meta + DEPTH), level);
    let lock = lock_row(meta, face, level);
    let blocks = compressed(format) && (volume || !ati(format));
    let strict = volume || get(entry + POOL) == 0;
    let within = bounds(area, w, h, d, volume);
    if get(lock) != 0 || !lockable(entry, meta) || (strict && (!within
        || (area != 0 && blocks && (!aligned(input(area, 0), input(area, 2), w)
            || !aligned(input(area, 1), input(area, 3), h))))) {
        // The D3D9 seam clears only pBits for a refused box. A refused RECT writes nothing.
        if volume {
            pointer(bits, 0);
        }
        return INVALID;
    }
    let pixel_rows = !volume && ati(format);
    let row = lock_pitch(format, w, get(meta + OPTIONS), volume);
    let slice = pitch(format, w, get(meta + OPTIONS)) * units(format, h);
    let base = level_base(meta, kind, format, face, level);
    let mut displacement = 0i64;
    if area != 0 {
        let shift = if blocks { 2 } else { 0 };
        let bytes = if pixel_rows { 1 } else { unit(format) };
        let left = i64::from(input(area, 0) as i32) >> shift;
        let top = i64::from(input(area, 1) as i32) >> shift;
        displacement = top * i64::from(row) + left * i64::from(bytes);
        if volume {
            displacement += i64::from(input(area, 4)) * i64::from(slice);
        }
    }
    // Non-default RECT locks accept malformed edges, but never publish an escaping pointer.
    let length = if pixel_rows { row * h } else { slice * d };
    if displacement < 0 || displacement >= i64::from(length) {
        return INVALID;
    }
    if resident < get(meta + SPAN) {
        return NEED_BYTES | get(meta + SPAN);
    }
    let partial = area != 0 && within;
    if partial {
        for k in 0..n {
            put(lock + 2 + k, input(area, k));
        }
        if !volume {
            put(lock + 6, 0);
            put(lock + 7, 1);
        }
    } else {
        clear(lock + 2, REGION);
    }
    put(lock + 1, flags);
    put(lock, if partial { 2 } else { 1 });
    output(out, 0, row);
    if volume {
        output(out, 1, slice);
    }
    pointer(bits, base + displacement as u64);
    OK
}

// A nested write extends the renderer's span. DISCARD alone does not move bytes.
// A caller with a retired spare can select it on the outermost writable DISCARD.
unsafe fn buffer_lock(
    head: u32, meta: u32, start: u32, size: u32, flags: u32, out: u64, ready: u32,
    resident: u32, rename: u32,
) -> u32 {
    let status = check_bytes(head, out, ready, POINTER);
    if status != OK {
        return status;
    }
    let length = get(meta + WIDTH);
    let count = get(meta + NESTING);
    let writing = flags & READ_ONLY == 0;
    if start >= length || size > length - start || count == u32::MAX
        || (rename != 0 && (!writing || count != 0 || flags & DISCARD == 0
            || get(meta + USAGE) & DYNAMIC == 0 || rename - 1 > get(meta + OPTIONS) >> 4)) {
        if get(meta + OPTIONS) & BUFFER8 == 0 {
            pointer(out, 0);
        }
        return INVALID;
    }
    let end = if size == 0 { length } else { start + size };
    let storage = if rename == 0 { get(meta + CURRENT) } else { rename - 1 };
    let needed = storage * length + end;
    if resident < needed {
        return NEED_BYTES | needed;
    }
    if count == 0 || (writing && get(meta + FLAGS) & READ_ONLY != 0) {
        put(meta + FROM, start);
        put(meta + UNTIL, end);
        put(meta + FLAGS, flags);
    } else if writing && (start < get(meta + FROM) || end > get(meta + UNTIL)) {
        put(meta + FROM, start.min(get(meta + FROM)));
        put(meta + UNTIL, end.max(get(meta + UNTIL)));
        put(meta + FLAGS, NO_OVERWRITE);
    }
    put(meta + CURRENT, storage);
    put(meta + NESTING, count + 1);
    pointer(out, pair(meta) + u64::from(storage * length + start));
    OK
}

// For a texture level the identity is (number, face, level). The view uses the same
// reference count, bytes and lock as the texture, even before its first GetSurfaceLevel.
#[no_mangle]
pub unsafe extern "C" fn payload(
    head: u32, id: u32, number: u32, slot: u32, a: u32, b: u32, c: u32,
    lo: u32, hi: u32, ready: u32, area_lo: u32, area_hi: u32, available: u32,
    resident: u32, view: u32, rename: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let entry = resource_entry(head, row, number);
    if entry == 0 || view > 1 {
        return INVALID;
    }
    let kind = get(entry + KIND);
    let meta = body(head, entry);
    let buffer = kind >= VERTEX_BUFFER;
    let texture = (TEXTURE..=CUBE).contains(&kind);
    let volume = kind == VOLUME;
    let out = address(lo, hi);
    let area = address(area_lo, area_hi);
    if (view != 0 && (!texture || !present(meta, kind, a, b)))
        || (rename != 0 && (!buffer || slot != 11)) {
        return INVALID;
    }
    if view != 0 && !volume && (7..=9).contains(&slot) {
        return OK;
    }
    if view == 0 {
        if matches!(slot, 7 | 8 | 9 | 10) {
            if slot == 10 {
                return kind;
            }
            // The renderer replaces PreLoad on textures outside system memory.
            if slot == 9 && texture && get(entry + POOL) != 2 {
                return UNSUPPORTED;
            }
            if slot == 9 || kind == SURFACE {
                return OK;
            }
            let was = get(meta + PRIORITY);
            if slot == 7 && get(entry + POOL) == 1 {
                put(meta + PRIORITY, a);
            }
            return was;
        }
        if buffer {
            return match slot {
                11 => buffer_lock(head, meta, a, b, c, out, ready, resident, rename),
                12 if get(meta + NESTING) == 0 => INVALID,
                12 => {
                    put(meta + NESTING, get(meta + NESTING) - 1);
                    OK
                }
                13 => describe(head, entry, meta, 0, out, ready),
                _ => UNSUPPORTED,
            };
        }
        if texture && slot < 17 {
            return match slot {
                11 | 12 => {
                    let was = get(meta + LOD);
                    if slot == 11 && get(entry + POOL) == 1 {
                        put(meta + LOD, a.min(get(meta + LEVELS) - 1));
                    }
                    was
                }
                13 => get(meta + LEVELS),
                14 if a == 0 => INVALID,
                14 => {
                    put(meta + FILTER, a);
                    OK
                }
                15 => get(meta + FILTER),
                // Only a hidden chain needs the renderer's GenerateMipSubLevels hook.
                16 if get(meta + USAGE) & AUTOGEN != 0 && largest(meta) > 1
                    && !compressed(get(entry + FORMAT)) && !depth_format(get(entry + FORMAT))
                    && !signed_format(get(entry + FORMAT)) => UNSUPPORTED,
                16 => OK,
                _ => UNSUPPORTED,
            };
        }
    }
    let surface = view != 0 || kind == SURFACE;
    let desc = if !surface { 17 } else if volume { 8 } else { 12 };
    let lock = if surface { desc + 1 } else { 19 };
    if slot == lock {
        return lock_image(head, entry, meta, a, b, c, out, ready, area, available, resident);
    }
    if !present(meta, kind, a, b) {
        return INVALID;
    }
    if surface && !volume && slot == 10 {
        return SURFACE;
    }
    if slot == desc {
        return describe(head, entry, meta, b, out, ready);
    }
    if (!surface && slot == 18) || (view != 0 && slot == desc - 1) {
        let status = check(head, out, ready, 1);
        if status == OK {
            take(row, entry);
            output(out, 0, number);
        }
        return status;
    }
    if slot == lock + 1 {
        return unlock_image(entry, meta, a, b, view != 0);
    }
    if !surface && slot == 21 {
        if b != 0 {
            return INVALID;
        }
        if area != 0 {
            let status = check(head, area, available, if volume { 6 } else { 4 });
            if status != OK {
                return status;
            }
        }
        if !bounds(area, get(meta + WIDTH), get(meta + HEIGHT), get(meta + DEPTH), volume) {
            return INVALID;
        }
        merge(meta, a, 0, area, volume);
        return OK;
    }
    UNSUPPORTED
}

#[no_mangle]
pub unsafe extern "C" fn resource_info(
    head: u32, id: u32, number: u32, face: u32, level: u32, what: u32,
    lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let entry = resource_entry(head, row, number);
    if entry == 0 {
        return INVALID;
    }
    let meta = body(head, entry);
    let kind = get(entry + KIND);
    if !present(meta, kind, face, level) {
        return INVALID;
    }
    let buffer = kind >= VERTEX_BUFFER;
    let words = match what {
        0 => 6,
        1 if level == 0 && (TEXTURE..=CUBE).contains(&kind) => REGION,
        2 if buffer => 6,
        2 => LOCK_WORDS,
        _ => return INVALID,
    };
    let out = address(lo, hi);
    let status = check(head, out, ready, words);
    if status != OK {
        return status;
    }
    if what == 0 {
        let format = get(entry + FORMAT);
        let at = level_base(meta, kind, format, face, level);
        let w = extent(get(meta + WIDTH), level);
        let h = extent(get(meta + HEIGHT), level);
        let row = if buffer { w } else { pitch(format, w, get(meta + OPTIONS)) };
        let plane = if buffer { w } else { row * units(format, h) };
        output(out, 0, at as u32);
        output(out, 1, (at >> 32) as u32);
        output(out, 2, row);
        output(out, 3, plane);
        output(out, 4, plane * extent(get(meta + DEPTH), level));
        output(out, 5, get(meta + SPAN));
    } else if what == 1 {
        let at = dirty(meta, face);
        answer(out, at, REGION);
        clear(at, REGION);
    } else if buffer {
        let sending = get(meta + NESTING) == 1 && get(meta + FLAGS) & READ_ONLY == 0;
        answer(out, meta + NESTING, 4);
        output(out, 4, if sending { get(meta + FROM) } else { 0 });
        output(out, 5, if sending { get(meta + UNTIL) } else { 0 });
    } else {
        answer(out, lock_row(meta, face, level), LOCK_WORDS);
    }
    OK
}

// Copy only complete units, preserving row padding. Both independent placements have
// already been checked, including the final slice of the last level of the last face.
unsafe fn copy_region(
    source: u32, dest: u32, kind: u32, format: u32, face: u32, from: u32,
    dest_kind: u32, dest_face: u32, to: u32,
    left: u32, top: u32, right: u32, bottom: u32, front: u32, back: u32, x: u32, y: u32,
) {
    let shift = if compressed(format) { 2 } else { 0 };
    let bytes = unit(format);
    let src_pitch = pitch(format, extent(get(source + WIDTH), from), get(source + OPTIONS));
    let dst_pitch = pitch(format, extent(get(dest + WIDTH), to), get(dest + OPTIONS));
    let src_plane = src_pitch * units(format, extent(get(source + HEIGHT), from));
    let dst_plane = dst_pitch * units(format, extent(get(dest + HEIGHT), to));
    let src = level_base(source, kind, format, face, from)
        + u64::from((top >> shift) * src_pitch + (left >> shift) * bytes);
    let dst = level_base(dest, dest_kind, format, dest_face, to)
        + u64::from((y >> shift) * dst_pitch + (x >> shift) * bytes);
    let length = (units(format, right) - (left >> shift)) * bytes;
    let rows = units(format, bottom) - (top >> shift);
    for slice in front..back {
        for line in 0..rows {
            let a = src + u64::from(src_plane * slice + src_pitch * line);
            let b = dst + u64::from(dst_plane * slice + dst_pitch * line);
            copy_nonoverlapping(a as *const u8, b as *mut u8, length as usize);
        }
    }
}

fn fits_block(start: u32, end: u32, size: u32, at: u32, limit: u32) -> bool {
    (start | at) & 3 == 0 && (end & 3 == 0 || (end == size && at + (end - start) == limit))
}

unsafe fn resident_pair(source: u32, dest: u32, read: u32, write: u32) -> u32 {
    if overlaps(pair(source), get(source + SPAN), pair(dest), get(dest + SPAN)) {
        INVALID
    } else if read < get(source + SPAN) {
        NEED_BYTES | get(source + SPAN)
    } else if write < get(dest + SPAN) {
        NEED_BYTES | get(dest + SPAN)
    } else {
        OK
    }
}

#[no_mangle]
pub unsafe extern "C" fn update_surface(
    head: u32, id: u32, src: u32, sf: u32, sl: u32, dst: u32, df: u32, dl: u32,
    rect_lo: u32, rect_hi: u32, point_lo: u32, point_hi: u32, ready: u32,
    read: u32, write: u32,
) -> u32 {
    move_surface(head, id, src, sf, sl, dst, df, dl, address(rect_lo, rect_hi),
        address(point_lo, point_hi), ready, read, write, false)
}

#[no_mangle]
pub unsafe extern "C" fn target_data(
    head: u32, id: u32, src: u32, sf: u32, sl: u32, dst: u32, df: u32, dl: u32,
    read: u32, write: u32,
) -> u32 {
    move_surface(head, id, src, sf, sl, dst, df, dl, 0, 0, 0, read, write, true)
}

unsafe fn move_surface(
    head: u32, id: u32, src: u32, sf: u32, sl: u32, dst: u32, df: u32, dl: u32,
    rect: u64, point: u64, ready: u32, read: u32, write: u32, target: bool,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let one = resource_entry(head, row, src);
    let other = resource_entry(head, row, dst);
    if one == 0 || other == 0 || src == dst {
        return INVALID;
    }
    let source = body(head, one);
    let dest = body(head, other);
    let from = get(one + KIND);
    let to = get(other + KIND);
    let format = get(one + FORMAT);
    if !matches!(from, SURFACE | TEXTURE | CUBE) || !matches!(to, SURFACE | TEXTURE | CUBE)
        || !present(source, from, sf, sl) || !present(dest, to, df, dl)
        || format != get(other + FORMAT) || depth_format(format) {
        return INVALID;
    }
    if target {
        if get(source + USAGE) & 1 == 0 || get(other + POOL) != 2
            || extent(get(source + WIDTH), sl) != extent(get(dest + WIDTH), dl)
            || extent(get(source + HEIGHT), sl) != extent(get(dest + HEIGHT), dl) {
            return INVALID;
        }
    } else if get(one + POOL) != 2 || get(other + POOL) != 0
        || get(lock_row(source, sf, sl)) != 0 {
        return INVALID;
    }
    let wanted = u32::from(rect != 0) * 16 + u32::from(point != 0) * 8;
    if (rect != 0 && check(head, rect, 16, 4) != OK)
        || (point != 0 && check(head, point, 8, 2) != OK)
        || (rect != 0 && point != 0 && overlaps(rect, 16, point, 8)) {
        return INVALID;
    }
    if ready < wanted {
        return NEED_BYTES | wanted;
    }
    let sw = extent(get(source + WIDTH), sl);
    let sh = extent(get(source + HEIGHT), sl);
    let dw = extent(get(dest + WIDTH), dl);
    let dh = extent(get(dest + HEIGHT), dl);
    if !bounds(rect, sw, sh, 1, false) {
        return INVALID;
    }
    let left = if rect == 0 { 0 } else { input(rect, 0) };
    let top = if rect == 0 { 0 } else { input(rect, 1) };
    let right = if rect == 0 { sw } else { input(rect, 2) };
    let bottom = if rect == 0 { sh } else { input(rect, 3) };
    let x = if point == 0 { 0 } else { input(point, 0) };
    let y = if point == 0 { 0 } else { input(point, 1) };
    if x >= dw || y >= dh || right - left > dw - x || bottom - top > dh - y
        || (compressed(format) && (!fits_block(left, right, sw, x, dw)
            || !fits_block(top, bottom, sh, y, dh))) {
        return INVALID;
    }
    let status = resident_pair(source, dest, read, write);
    if status != OK {
        return status;
    }
    copy_region(source, dest, from, format, sf, sl, to, df, dl,
        left, top, right, bottom, 0, 1, x, y);
    OK
}

unsafe fn largest(meta: u32) -> u32 {
    get(meta + WIDTH).max(get(meta + HEIGHT)).max(get(meta + DEPTH))
}

unsafe fn intersection(a: u32, b: u32, axis: u32, from: u32, to: u32) -> u32 {
    extent(get(a + axis), from).min(extent(get(b + axis), to))
}

fn outward(edge: u32, level: u32, limit: u32) -> u32 {
    ((edge - 1) >> level).min(limit - 1) + 1
}

#[no_mangle]
pub unsafe extern "C" fn update_texture(
    head: u32, id: u32, src: u32, dst: u32, read: u32, write: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let one = resource_entry(head, row, src);
    let other = resource_entry(head, row, dst);
    if one == 0 || other == 0 || get(one + POOL) != 2 || get(other + POOL) != 0 {
        return INVALID;
    }
    let kind = get(one + KIND);
    let format = get(one + FORMAT);
    let target = get(other + FORMAT);
    if !(TEXTURE..=CUBE).contains(&kind) || get(other + KIND) != kind
        || (format != target && (compressed(format) || compressed(target))) {
        return INVALID;
    }
    let source = body(head, one);
    let dest = body(head, other);
    let mut skipped = 0;
    let levels = get(source + LEVELS);
    if get(dest + USAGE) & AUTOGEN == 0 {
        let side = largest(dest);
        while skipped + 1 < levels && extent(largest(source), skipped) > side {
            skipped += 1;
        }
        if kind != VOLUME && extent(largest(source), skipped) != side {
            return INVALID;
        }
    }
    let count = (levels - skipped).min(get(dest + LEVELS));
    let same = unit(format) == unit(target);
    let status = resident_pair(source, dest, read, write);
    if status != OK {
        return status;
    }
    for face in 0..faces(kind) {
        let area = dirty(source, face);
        if get(area + 2) == 0 {
            continue;
        }
        // The reference accepts unequal texel widths, consumes dirt and carries no bytes.
        if same {
            for to in 0..count {
                let from = to + skipped;
                let w = intersection(source, dest, WIDTH, from, to);
                let h = intersection(source, dest, HEIGHT, from, to);
                let d = intersection(source, dest, DEPTH, from, to);
                let left = (get(area) >> from).min(w - 1);
                let top = (get(area + 1) >> from).min(h - 1);
                let right = outward(get(area + 2), from, w);
                let bottom = outward(get(area + 3), from, h);
                let front = (get(area + 4) >> from).min(d - 1);
                let back = outward(get(area + 5), from, d);
                copy_region(source, dest, kind, format, face, from, kind, face, to,
                    left, top, right, bottom, front, back, left, top);
            }
        }
        clear(area, REGION);
    }
    OK
}

fn packed(format: u32, c: u32) -> u32 {
    match format {
        23 => ((c >> 8) & 0xf800) | ((c >> 5) & 0x7e0) | ((c >> 3) & 31),
        24 | 25 => ((c >> 16) & 0x8000) | ((c >> 9) & 0x7c00)
            | ((c >> 6) & 0x3e0) | ((c >> 3) & 31),
        26 | 30 => ((c >> 16) & 0xf000) | ((c >> 12) & 0xf00)
            | ((c >> 8) & 0xf0) | ((c >> 4) & 15),
        28 => c >> 24,
        50 | 51 => c >> 16,
        52 => ((c >> 24) & 0xf0) | ((c >> 20) & 15),
        _ => c,
    }
}

fn fraction(format: u32) -> bool {
    matches!(format, 34 | 36 | 81)
}

fn wide(format: u32) -> bool {
    fraction(format) || (111..=116).contains(&format)
}

// A nonzero colour byte divided by 255 is always a normal half. Round ties to even.
fn half_colour(value: f32) -> u16 {
    if value == 0.0 {
        return 0;
    }
    let bits = value.to_bits();
    ((bits - 0x3800_0000 + 0xfff + ((bits >> 13) & 1)) >> 13) as u16
}

fn half_value(bits: u16) -> f32 {
    let sign = (u32::from(bits) & 0x8000) << 16;
    let magnitude = u32::from(bits) & 0x7fff;
    if magnitude >= 0x7c00 {
        return if magnitude == 0x7c00 { f32::from_bits(sign | 0x7f80_0000) } else { f32::NAN };
    }
    if magnitude < 1024 {
        let value = magnitude as f32 * (1.0 / 16777216.0);
        return f32::from_bits(value.to_bits() | sign);
    }
    f32::from_bits(sign | (0x3800_0000 + (magnitude << 13)))
}

unsafe fn store_pixel(at: u64, format: u32, colour: u32) {
    let bytes = unit(format);
    if compressed(format) {
        let alpha = u64::from(colour >> 24);
        if bytes == 16 {
            let a = if format >> 24 <= 51 {
                (alpha >> 4) * 0x1111_1111_1111_1111
            } else {
                alpha * 257
            };
            write_unaligned(at as *mut u64, a);
        }
        let rgb = u64::from(packed(23, colour)) * 65537;
        write_unaligned((at + u64::from(bytes - 8)) as *mut u64, rgb);
    } else if wide(format) {
        let step = if format >= 114 { 4 } else { 2 };
        for channel in 0..bytes / step {
            let shift = (2u32.wrapping_sub(channel) & 3) * 8;
            let byte = (colour >> shift) & 255;
            let value = byte as f32 / 255.0;
            let to = at + u64::from(step * channel);
            if step == 4 {
                write_unaligned(to as *mut f32, value);
            } else {
                let half = if fraction(format) { (byte * 257) as u16 } else { half_colour(value) };
                write_unaligned(to as *mut u16, half);
            }
        }
    } else {
        let bits = packed(format, colour);
        if bytes == 4 {
            write_unaligned(at as *mut u32, bits);
        } else if bytes == 2 {
            write_unaligned(at as *mut u16, bits as u16);
        } else {
            write(at as *mut u8, bits as u8);
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn color_fill(
    head: u32, id: u32, number: u32, face: u32, level: u32, colour: u32,
    lo: u32, hi: u32, ready: u32, resident: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let entry = resource_entry(head, row, number);
    if entry == 0 || get(entry + POOL) != 0 {
        return INVALID;
    }
    let meta = body(head, entry);
    let kind = get(entry + KIND);
    let format = get(entry + FORMAT);
    if !matches!(kind, SURFACE | TEXTURE | CUBE) || !present(meta, kind, face, level)
        || depth_format(format) || format == NULL_FORMAT || ati(format)
        || (get(meta + CREATE_SLOT) != 36 && get(meta + USAGE) & 1 == 0) {
        return INVALID;
    }
    let area = address(lo, hi);
    let w = extent(get(meta + WIDTH), level);
    let h = extent(get(meta + HEIGHT), level);
    if area != 0 {
        let status = check(head, area, ready, 4);
        if status != OK {
            return status;
        }
        if !bounds(area, w, h, 1, false) {
            return INVALID;
        }
    }
    let left = if area == 0 { 0 } else { input(area, 0) };
    let top = if area == 0 { 0 } else { input(area, 1) };
    let right = if area == 0 { w } else { input(area, 2) };
    let bottom = if area == 0 { h } else { input(area, 3) };
    if compressed(format) && (!aligned(left, right, w) || !aligned(top, bottom, h)) {
        return INVALID;
    }
    if resident < get(meta + SPAN) {
        return NEED_BYTES | get(meta + SPAN);
    }
    let base = level_base(meta, kind, format, face, level);
    let stride = pitch(format, w, 0);
    let bytes = unit(format);
    let start = units(format, left) * bytes;
    let length = units(format, right) * bytes - start;
    for y in units(format, top)..units(format, bottom) {
        let at = base + u64::from(y * stride + start);
        store_pixel(at, format, colour);
        let mut done = bytes;
        while done < length {
            let count = done.min(length - done);
            copy_nonoverlapping(at as *const u8, (at + u64::from(done)) as *mut u8, count as usize);
            done += count;
        }
    }
    OK
}

// Readback source rows are tight. L16 is the red channel of a four-channel half texel.
#[no_mangle]
pub unsafe extern "C" fn write_pixels(
    head: u32, id: u32, number: u32, face: u32, level: u32, lo: u32, hi: u32,
    length: u32, ready: u32, resident: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let entry = resource_entry(head, row, number);
    if entry == 0 {
        return INVALID;
    }
    let meta = body(head, entry);
    let kind = get(entry + KIND);
    let format = get(entry + FORMAT);
    if !matches!(kind, SURFACE | TEXTURE | CUBE) || !present(meta, kind, face, level)
        || compressed(format) || depth_format(format) || format == NULL_FORMAT {
        return INVALID;
    }
    let w = extent(get(meta + WIDTH), level);
    let h = extent(get(meta + HEIGHT), level);
    let bytes = unit(format);
    let step = if format == 81 { 8 } else if !wide(format) { 4 }
        else if format >= 114 && length != w * h * bytes { bytes / 2 } else { bytes };
    if u64::from(w) * u64::from(h) * u64::from(step) != u64::from(length) || length > MAX_SPAN {
        return INVALID;
    }
    let src = address(lo, hi);
    let status = check_bytes(head, src, ready, length);
    if status != OK {
        return status;
    }
    if resident < get(meta + SPAN) {
        return NEED_BYTES | get(meta + SPAN);
    }
    let dest = level_base(meta, kind, format, face, level);
    let stride = pitch(format, w, get(meta + OPTIONS));
    for y in 0..h {
        let from = src + u64::from(y * w * step);
        let to = dest + u64::from(y * stride);
        if fraction(format) || (format >= 114 && step != bytes && wide(format)) {
            let size = if fraction(format) { 2 } else { 4 };
            let advance = if format == 81 { 8 } else { 2 };
            for i in 0..w * bytes / size {
                let at = from + u64::from(i * advance);
                let value = half_value(read_unaligned(at as *const u16));
                if size == 4 {
                    output(to, i, value.to_bits());
                } else {
                    let fixed = (f64::from(value) * 65535.0 + 0.5) as u16;
                    write_unaligned((to + u64::from(i * 2)) as *mut u16, fixed);
                }
            }
        } else if wide(format) || bytes == 4 {
            copy_nonoverlapping(from as *const u8, to as *mut u8, (w * bytes) as usize);
        } else {
            for x in 0..w {
                store_pixel(to + u64::from(x * bytes), format, input(from, x));
            }
        }
        write_bytes((to + u64::from(w * bytes)) as *mut u8, 0, (stride - w * bytes) as usize);
    }
    OK
}

// Only needed for a scalar answer that could also signal a broken arena or unknown method.
#[no_mangle]
pub unsafe extern "C" fn payload_result(
    head: u32, id: u32, number: u32, slot: u32, view: u32,
) -> u32 {
    if !valid(head) || view != 0 {
        return 0;
    }
    let Some(row) = find(head, id, false, false) else { return 0 };
    let entry = resource_entry(head, row, number);
    u32::from(entry != 0 && (matches!(slot, 7 | 8)
        || (slot == 15 && (TEXTURE..=CUBE).contains(&get(entry + KIND)))))
}

// The charge is for logical levels, independent of cube alignment and dynamic spares.
unsafe fn available_texture_mem(head: u32, row: u32) -> u32 {
    let mut left = 256 << 20;
    if get(row + EX) != 0 {
        return left;
    }
    let index = objects(head) + RANGES;
    for i in 0..get(index) {
        let number = get(index + 4 + i * 4);
        let entry = object_row(head, number);
        if get(entry + OWNER) != get(row + NUMBER) || get(entry + POOL) != 0 {
            continue;
        }
        if resource_entry(head, row, number) == 0 {
            return INVALID;
        }
        let meta = body(head, entry);
        let kind = get(entry + KIND);
        let format = get(entry + FORMAT);
        if kind >= VERTEX_BUFFER {
            left = left.saturating_sub(get(meta + WIDTH));
        } else if format != NULL_FORMAT {
            for level in 0..get(meta + LEVELS) {
                let w = extent(get(meta + WIDTH), level);
                let h = extent(get(meta + HEIGHT), level);
                let d = extent(get(meta + DEPTH), level);
                let bytes = pitch(format, w, 0) * units(format, h) * d;
                left = left.saturating_sub(bytes.saturating_mul(faces(kind)));
            }
        }
    }
    left & !0xfffff
}

fn converted_rgb(format: u32) -> bool {
    matches!(format, 21..=26 | 30 | 35)
}

#[no_mangle]
pub unsafe extern "C" fn format_conversion(head: u32, from: u32, to: u32) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    if from == to || (converted_rgb(to)
        && (converted_rgb(from) || matches!(from, 0x3259_5559 | 0x5956_5955))) {
        OK
    } else {
        0x8876_086a
    }
}

// The image is the completed front-buffer read, or no image before the first present.
#[no_mangle]
pub unsafe extern "C" fn front_pixels(
    head: u32, id: u32, number: u32, face: u32, level: u32, lo: u32, hi: u32,
    width: u32, height: u32, ready: u32, resident: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let entry = resource_entry(head, row, number);
    if entry == 0 || get(entry + POOL) != 2 || get(entry + FORMAT) != 21 {
        return INVALID;
    }
    let meta = body(head, entry);
    let kind = get(entry + KIND);
    let src = address(lo, hi);
    if !matches!(kind, SURFACE | TEXTURE | CUBE) || !present(meta, kind, face, level)
        || (src == 0 && (width | height) != 0) {
        return INVALID;
    }
    if src != 0 {
        let pixels = u64::from(width) * u64::from(height);
        if pixels == 0 || pixels > u64::from(MAX_SPAN / 4) {
            return INVALID;
        }
        let status = check_bytes(head, src, ready, pixels as u32 * 4);
        if status != OK {
            return status;
        }
    }
    if resident < get(meta + SPAN) {
        return NEED_BYTES | get(meta + SPAN);
    }
    let dest = level_base(meta, kind, 21, face, level);
    let w = extent(get(meta + WIDTH), level);
    let h = extent(get(meta + HEIGHT), level);
    for y in 0..h {
        for x in 0..w {
            let pixel = if x < width && y < height { input(src, y * width + x) } else { 0 };
            output(dest, y * w + x, pixel | 0xff00_0000);
        }
    }
    if kind != SURFACE {
        merge(meta, face, level, 0, false);
    }
    OK
}
