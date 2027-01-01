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
const LAYOUT: u32 = 0x4433_4408;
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
// Four targets and depth hold bindings. The cursor remembers a view without retaining it.
const TARGETS: u32 = PENDING + RECORD;
const Z_BUFFER: u32 = TARGETS + 12;
const CURSOR: u32 = Z_BUFFER + 3;
const HOT_X: u32 = CURSOR + 3;
const HOT_Y: u32 = HOT_X + 1;
const SHOWN: u32 = HOT_Y + 1;
const SCENE: u32 = SHOWN + 1;
const DIALOG: u32 = SCENE + 1;
const OCCLUDED: u32 = DIALOG + 1;
const CURSOR_WIDTH: u32 = OCCLUDED + 1;
const CURSOR_HEIGHT: u32 = CURSOR_WIDTH + 1;
const GPU_PRIORITY: u32 = CURSOR_HEIGHT + 1;
const LATENCY: u32 = GPU_PRIORITY + 1;
const BEHAVIOUR: u32 = LATENCY + 1;
const DEVICE_TYPE: u32 = BEHAVIOUR + 1;
const FOCUS: u32 = DEVICE_TYPE + 1;
const SCREEN: u32 = FOCUS + 1;
const FEATURES: u32 = SCREEN + 3;
const BUDGET: u32 = FEATURES + 1;
const CHAIN: u32 = BUDGET + 1;
const BACK: u32 = CHAIN + 1;
const AUTO_Z: u32 = BACK + 30;
const PARAMETERS: u32 = AUTO_Z + 1;
const GAMMA_SET: u32 = PARAMETERS + 14;
const RAMP: u32 = GAMMA_SET + 1;
const CURRENT_PALETTE: u32 = RAMP + 384;
const PALETTE_COUNT: u32 = CURRENT_PALETTE + 1;
const PALETTES: u32 = PALETTE_COUNT + 1;
const PALETTE_LIMIT: u32 = 64;
const NEXT_BLOCK8: u32 = PALETTES + PALETTE_LIMIT * 257;
const NEXT_SHADER8: u32 = NEXT_BLOCK8 + 1;
const ADAPTER8: u32 = NEXT_SHADER8 + 1;
const PLANES8: u32 = ADAPTER8 + 1;
const DEVICE_WORDS: u32 = PLANES8 + 1;

// A D3D8 sampler lives in its stage. These scalar cells never hold object numbers.
const VERTEX8: u32 = SAMPLERS;
const PIXEL8: u32 = SAMPLERS + 1;
const BASE8: u32 = SAMPLERS + 2;
const VS8: u32 = 75;
const PS8: u32 = 87;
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
// Inline implicit surface shape or query measurement. Neither spends shader pages.
const DETAIL: u32 = 11;
const OBJECT_WORDS: u32 = DETAIL + 4;
const QUERY: u32 = 118;
const CHAIN8: u32 = 13;
const SWAP_CHAIN: u32 = 14;
const NOT_FOUND: u32 = 0x8876_0866;
const UNAVAILABLE: u32 = 0x8876_086a;
const PAGES: u32 = 4096;
const PAGE_WORDS: u32 = 32;
const PAGE_MAP: u32 = OBJECTS * OBJECT_WORDS;
const PAYLOAD: u32 = PAGE_MAP + PAGES;
const RANGES: u32 = PAYLOAD + PAGES * PAGE_WORDS;
const MODES: u32 = RANGES + 1 + OBJECTS * 4;
const MODE_LIMIT: u32 = 256;
const CARD: u32 = MODES + 1 + MODE_LIMIT * 3;
const FORMATS: u32 = CARD + 6;
const ROOT_VS: u32 = FORMATS + 1;
const ROOT_PS: u32 = ROOT_VS + 1;
const ROOT_PLANES: u32 = ROOT_PS + 1;
const ROOT_POINT: u32 = ROOT_PLANES + 1;
const ROOT_VOLUME: u32 = ROOT_POINT + 1;
const ROOT_BUDGET: u32 = ROOT_VOLUME + 1;
const DEVICE_WINDOW: u32 = ROOT_BUDGET + 1;
const STORAGE: u32 = DEVICE_WINDOW + 1;
const HAS_INTZ: u32 = 1;
const HAS_NULL: u32 = 2;
const DEPTH_2D: u32 = 4;
const DEPTH_CUBE: u32 = 8;
const DEPTH_PLAIN: u32 = 16;
const FULLSCREEN_GAMMA: u32 = 32;
const EXTENDED_FLOATS: u32 = 64;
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
    let root = objects(head);
    put(root + CARD + 1, 0x10000); // Browser card, driver 1.0.0.0.
    put(root + FORMATS, HAS_INTZ | HAS_NULL | DEPTH_2D);
    put(root + ROOT_VS, 0x300);
    put(root + ROOT_PS, 0x300);
    put(root + ROOT_PLANES, 6);
    put(root + ROOT_POINT, 64f32.to_bits());
    put(root + ROOT_VOLUME, 256);
    put(root + ROOT_BUDGET, 256 << 20);
    OK
}

unsafe fn valid(head: u32) -> bool {
    if !fits(head, HEAD) || get(head) != LAYOUT {
        return false;
    }
    let size = bytes(get(head + DEVICES), get(head + BLOCKS));
    size != 0 && get(head + WORDS) == size / 4 && fits(head, size / 4)
        && get(objects(head) + RANGES) <= OBJECTS && get(objects(head) + MODES) <= MODE_LIMIT
        && get(objects(head) + FORMATS) < 128 && get(objects(head) + ROOT_PLANES) <= PLANE_LIMIT
        && get(objects(head) + ROOT_VS) <= 0x300 && get(objects(head) + ROOT_PS) <= 0x300
        && get(objects(head) + ROOT_VOLUME) != 0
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
    if !block && (!matches!(get(row + VERSION), 8 | 9)
        || (get(row + VERSION) == 8 && (get(row + EX) != 0 || get(row + VS_LIMIT) != 256
            || get(row + VS_VERSION) > 0x101 || get(row + PS_VERSION) > 0x104
            || get(row + NEXT_SHADER8) & 1 == 0)) || get(row + RECORDING) > 1
        || get(row + MAX_PLANES) > PLANE_LIMIT || !matches!(get(row + VS_LIMIT), 256 | 2048)
        || get(row + SOFTWARE) > 1 || get(row + MIXED) > 1 || get(row + EX) > 1
        || get(row + VS_VERSION) > 0x300 || get(row + PS_VERSION) > 0x300
        || !matches!(get(row + STATUS), OK | LOST | NOT_RESET)
        || !valid_tables(row + LIVE) || !valid_device_state(row)
        || (get(row + RECORDING) != 0 && !valid_record(row + PENDING))) {
        return None;
    }
    if !block && get(row + VERSION) == 8 && get(row + ACTIVE) != 0
        && (!valid_live(head, row) || !valid_surfaces(head, row)
            || (get(row + RECORDING) != 0 && !valid_saved(head, row, row + PENDING))) {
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
        SURFACE if len == 0 => implicit <= 1 && get(entry + POOL) == 0
            && get(entry + DETAIL) != 0 && get(entry + DETAIL + 1) != 0
            && matches!(get(entry + DETAIL + 2), 1 | 2) && get(entry + DETAIL + 3) <= 1,
        CHAIN8 => get(row + VERSION) == 8 && implicit == 0 && len == 0
            && get(entry + POOL) == 0 && get(entry + HELD) == 0
            && (1..=3).contains(&get(entry + DETAIL)),
        SWAP_CHAIN => implicit == 1 && len == 0 && get(row + CHAIN) == number,
        QUERY => implicit == 0 && len == 0 && matches!(get(entry + FORMAT), 8 | 9)
            && get(entry + HELD) == 0 && get(entry + DETAIL) <= 4
            && (get(entry + FORMAT) == 9 || matches!(get(entry + DETAIL), 0 | 2)),
        SURFACE | TEXTURE..=INDEX_BUFFER => ((len == 0 && kind != SURFACE)
            || (META..=MAX_META).contains(&len))
            && (implicit == 0 || (implicit == 1 && kind == SURFACE))
            && valid_pool(kind, get(entry + POOL), get(row + EX)),
        VS8 | PS8 => get(row + VERSION) == 8 && implicit == 1 && get(entry + REFS) == 0
            && get(entry + FORMAT) & 1 != 0 && len <= SHADER_LIMIT + 4096
            && get(entry + DETAIL) <= len && get(entry + DETAIL) <= 4096
            && (get(entry + DETAIL) != 0) == (kind == VS8)
            && (len == get(entry + DETAIL) && kind == VS8
                || (2..=SHADER_LIMIT).contains(&(len - get(entry + DETAIL)))),
        DECLARATION => (2..=130).contains(&len) && len % 2 == 0 && implicit <= 1,
        VERTEX_SHADER | PIXEL_SHADER => (2..=SHADER_LIMIT).contains(&len) && implicit == 0,
        _ => false,
    };
    if !shape || (implicit == 1 && (get(entry + HELD) != 0
        || (kind == DECLARATION && get(entry + FORMAT) == 0))) {
        return false;
    }
    let page = get(entry + PAGE);
    let pages = len.div_ceil(PAGE_WORDS);
    if page > PAGES - pages || get(entry + HELD) > (get(head + BLOCKS) + 2) * 21 + 5 {
        return false;
    }
    if pages == 0 {
        return page == 0 && (kind == SURFACE || kind >= SWAP_CHAIN || get(entry + FORMAT) == 0)
            && get(objects(head) + PAGE_MAP) != number;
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
        clear(entry + DETAIL, 4);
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
    if get(row + VERSION) == 8 {
        if !valid_keys8(row + LIVE, true) { return false; }
        let ps = get(row + LIVE + PIXEL8);
        if ps != 0 && ps & 1 == 0 { return false; }
        for cell in DECL..INDICES {
            if get(row + LIVE + cell) != 0 { return false; }
        }
        for cell in TEXTURES + 8..CELLS {
            if get(row + LIVE + cell) != 0 { return false; }
        }
    }
    valid_bindings(head, row, row + LIVE, ALL_BINDINGS, ALL_STREAMS)
}

unsafe fn valid_saved(head: u32, row: u32, record: u32) -> bool {
    if get(row + VERSION) == 8 && (!valid_mask8(record)
        || named(record, BASE8) != named(record, INDICES)
        || selection(record, DECL, 7) != 0
        || selection(record, TEXTURES, (1 << 21) - 1) > 255) {
        return false;
    }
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
        if get(row + VERSION) == 8 {
            for i in 0..capacity(head, true) {
                let block = first(head, true) + i * BLOCK_WORDS;
                if get(block + ACTIVE) != 0 && get(block + OWNER) == get(row) {
                    unbind_saved(head, block + SAVED);
                    put(block + ACTIVE, 0);
                }
            }
        }
        drop_views(head, row);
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
    if !valid_surfaces(head, row) || !valid_live(head, row) || (get(row + RECORDING) != 0
        && !valid_saved(head, row, row + PENDING)) {
        return false;
    }
    // D3D8 blocks die with the device. D3D9 blocks own a public reference.
    for i in 0..capacity(head, true) {
        let block = first(head, true) + i * BLOCK_WORDS;
        if block != ending_block && get(block + ACTIVE) != 0
            && get(block + OWNER) == get(row + NUMBER)
            && (get(row + VERSION) != 8 || !valid_record(block + SAVED)
                || !valid_saved(head, row, block + SAVED)) {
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
    if get(row + VERSION) != 9 { return INVALID; }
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
    if slot == 47 && get(row + VERSION) == 8 {
        if !valid_surfaces(head, row) {
            return INVALID;
        }
        let target = object_row(head, get(row + TARGETS));
        for axis in 0..2 {
            let size = view_size(head, target, get(row + TARGETS + 2), axis);
            if input(at, axis) > size || input(at, axis + 2) > size - input(at, axis) {
                return INVALID;
            }
        }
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

unsafe fn capture_table(live: u32, saved: u32, offset: u32, width: u32, eight: bool) {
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
            put(dest + DEFINED, if eight { 3 } else { 0 });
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
        let entry = table + 1 + i * width;
        if offset == LIGHTS && get(entry + DEFINED) == 3 { continue; }
        if lookup(live + offset, width, get(entry)) == 0 {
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
        if offset == LIGHTS && get(src + DEFINED) == 3 {
            continue;
        }
        let key = get(src);
        let held = lookup(live + offset, width, key);
        let dest = if held == 0 { append(live + offset, width, key) } else { held };
        if offset == LIGHTS && get(src + DEFINED) == 0 {
            if held == 0 {
                default_light(dest);
            }
            put(dest + ENABLED, get(src + ENABLED));
        } else if offset == LIGHTS && get(src + DEFINED) == 2 {
            if held == 0 {
                put(dest + ENABLED, 0);
            }
            put(dest + DEFINED, 1);
            copy_nonoverlapping(word(src + LIGHT), word(dest + LIGHT), 26);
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
        if recording && get(entry + DEFINED) == 2 {
            put(entry + DEFINED, 1);
        }
        put(entry + ENABLED, if enable == 0 { 0 } else { 128 });
    } else {
        load_fields(entry + LIGHT, at, 26, 1, true, !fresh && !recording);
        let partial = recording && get(row + VERSION) == 8
            && (fresh || get(entry + DEFINED) == 2);
        put(entry + DEFINED, if partial { 2 } else { 1 });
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
unsafe fn element(dest: u64, cursor: u32, ty: u32, usage: u32, index: u32) -> u32 {
    if dest != 0 {
        let i = cursor & 0xffff;
        output(dest, i, cursor & 0xffff_0000);
        output(dest, i + 1, ty | (usage << 16) | (index << 24));
    }
    let bytes = if ty <= 3 { 4 * (ty + 1) } else { 4 };
    cursor + 2 + (bytes << 16)
}

unsafe fn expand_fvf(dest: u64, fvf: u32, eight: bool) -> u32 {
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
            if !eight && position == 8 && fvf & 0x8000 != 0 {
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
    if dest != 0 {
        output(dest, used, 0xff);
        output(dest, used + 1, 17);
    }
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
            && get(entry + KIND) == DECLARATION && get(entry + IMPLICIT) != 0
            && get(entry + FORMAT) == fvf {
            return bind(head, row, DECL, get(entry + NUMBER));
        }
    }
    let entry = reserve(head, row, DECLARATION, 1, PAGE_WORDS, true);
    if entry == 0 {
        return OUT_OF_MEMORY;
    }
    let len = expand_fvf(u64::from(body(head, entry)) * 4, fvf, false);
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
unsafe fn valid_shader(row: u32, kind: u32, at: u64, len: u32, inputs: u32) -> bool {
    let version = input(at, 0);
    let vs = kind == VERTEX_SHADER;
    let model = version & 0xffff;
    let major = model >> 8;
    let supported = get(row + if vs { VS_VERSION } else { PS_VERSION });
    let eight = get(row + VERSION) == 8;
    if (eight && major != 1) || version >> 16 != (if vs { 0xfffe } else { 0xffff })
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
                if eight {
                    if (ty == 2 && index >= floats) || (vs && ty == 1 && !relative
                        && seen >= required && (index >= 17 || inputs & (1 << index) == 0)) {
                        return false;
                    }
                } else if !relative && ((ty == 2 && index >= floats)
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
    } else if len == 0 || !valid_shader(row, kind, at, len, 0) {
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
    if get(row + VERSION) == 8 && slot >= 109 && (start > 8 || count > 8 - start) {
        return INVALID;
    }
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
    let empty = !pending && get(row + VERSION) == 8 && get(row + RECORDING) != 0;
    let stride = if empty && number == 0 { 0 } else { stride };
    let result = bind(head, row, cell, number);
    if result != OK {
        return result;
    }
    // A null buffer changes neither scalar, even when it replaces a pending source.
    set(row, OFFSETS + index, if number == 0 { get(held + OFFSETS + index) } else { offset });
    let value = if number == 0 && !empty { get(held + STRIDES + index) } else { stride };
    set(row, STRIDES + index, value)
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
    if get(row + VERSION) != 9 { return INVALID; }
    read_stream(head, row, index, address(lo, hi), address(off_lo, off_hi),
        address(stride_lo, stride_hi), ready)
}

unsafe fn reset9(
    head: u32, row: u32, width: u32, height: u32, refused: u32, at: u64, ready: u32,
) -> u32 {
    let ex = get(row + EX) != 0;
    // The aligned HWND adds two words on memory64. Window measurement and mode selection
    // are the caller's. No reset writes the window back.
    let tail = PP_TAIL;
    let result = check(head, at, ready, tail + 6);
    if result != OK {
        return result;
    }
    if refused > 1 {
        return INVALID;
    }
    let recording = get(row + RECORDING) != 0;
    let live = row + LIVE;
    if !valid_surfaces(head, row) || !valid_live(head, row)
        || (recording && !valid_saved(head, row, row + PENDING)) {
        return INVALID;
    }
    // The seam rejects null and unmatched fullscreen modes before calling Device.Reset.
    let lost = get(row + STATUS) == LOST;
    if refused == 1 || unlisted(head, at, PP_TAIL) {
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
    if !valid_parameters(at, ex, w, h) {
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
    if !free_objects(head, surface_count(at)) {
        put(row + STATUS, NOT_RESET);
        return OUT_OF_MEMORY;
    }
    drop_views(head, row);
    detach_surfaces(head, row);
    if recording {
        unbind_saved(head, row + PENDING);
        put(row + RECORDING, 0);
    }
    if ex {
        whole_target(row, w, h, true);
    } else {
        put(row + SCENE, 0);
        unbind(head, live, ALL_BINDINGS);
        let union = get(live + CLIP_STATUS);
        let intersection = get(live + CLIP_STATUS + 1);
        defaults9(live, input(at, tail + 1), f32::from_bits(get(row + POINT)), w, h);
        put(live + CLIP_STATUS, union);
        put(live + CLIP_STATUS + 1, intersection);
    }
    put(row + STATUS, OK);
    adopt_surfaces(head, row, at, w, h, 0);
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
    if !free_objects(head, 2 + u32::from(depth != 0)) {
        return OUT_OF_MEMORY;
    }
    let Some(row) = claim(head, false) else { return OUT_OF_MEMORY };
    init_device(head, row, depth, max_point, width, height, planes, flags, ex, extended,
        vertex, pixel);
    adopt_surfaces(head, row, 0, width, height, depth);
    output(at, 0, get(row + NUMBER));
    OK
}

unsafe fn init_device(
    head: u32, row: u32, depth: u32, max_point: f32, width: u32, height: u32,
    planes: u32, flags: u32, ex: u32, extended: u32, vertex: u32, pixel: u32,
) {
    clear(row + TARGETS, PALETTES - TARGETS);
    put(row + VERSION, 9);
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
    put(row + BEHAVIOUR, flags);
    put(row + DEVICE_TYPE, 1);
    put(row + SCREEN, width);
    put(row + SCREEN + 1, height);
    put(row + SCREEN + 2, 60);
    put(row + FEATURES, 1 | ((get(objects(head) + FORMATS) & FULLSCREEN_GAMMA) >> 4));
    put(row + BUDGET, get(objects(head) + ROOT_BUDGET));
    put(row + LATENCY, 3);
    let chain = reserve(head, row, SWAP_CHAIN, 1, 0, true);
    put(row + CHAIN, get(chain));
    for i in 0..384 {
        let low = (i * 2 & 255) * 257;
        put(row + RAMP + i, low | ((low + 257) << 16));
    }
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
    let eight = get(row + VERSION) == 8;
    let result = if eight && kind == 0 && at == 0 { OK } else { check(head, at, ready, 1) };
    if result != OK {
        return result;
    }
    if eight && get(row + NEXT_BLOCK8) == 0 {
        return OUT_OF_MEMORY;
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
    if eight {
        let handle = get(row + NEXT_BLOCK8);
        put(block + REFS, handle);
        put(row + NEXT_BLOCK8, handle.wrapping_add(1));
    } else {
        add_ref(row);
    }
    if kind == 0 {
        let pending = row + PENDING;
        copy_nonoverlapping(word(pending), word(record), MASK as usize);
        transfer(head, record, pending + MASK, record + MASK, END);
        save_table(pending + MASK, record + MASK, TRANSFORMS, MATRIX_ROW, true);
        save_table(pending + MASK, record + MASK, LIGHTS, LIGHT_ROW, true);
        put(row + RECORDING, 0);
    } else {
        if eight {
            predefined8(record, kind, row);
        } else {
            predefined9(record, kind, row);
        }
        transfer(head, record, row + LIVE, record + MASK, INITIAL);
    }
    if at != 0 {
        output(at, 0, get(block + if eight { REFS } else { NUMBER }));
    }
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
    if get(row + VERSION) != 9 { return INVALID; }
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
    let chain = get(entry + KIND) == CHAIN8;
    if matches!(get(entry + KIND), VS8 | PS8)
        || (chain && (slot > 2 || (get(entry + ACTIVE) == 1 && !children8(head, row, entry)))) {
        return INVALID;
    }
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
            if chain && refs == 1 {
                for i in 0..get(entry + DETAIL) {
                    rebind(head, get(entry + DETAIL + 1 + i), 0);
                }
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
        4 if matches!(get(entry + KIND), DECLARATION | VERTEX_SHADER | PIXEL_SHADER) => {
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
    if get(row + VERSION) != 9 { return INVALID; }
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
        4 | 5 => replay_block(head, row, record, slot == 4),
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
const DIRT8: u32 = 5;
const MAX_META: u32 = META + 6 * (REGION + 32 * (LOCK_WORDS + DIRT8));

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

unsafe fn valid_spec(
    head: u32, slot: u32, w: u32, h: u32, d: u32, levels: u32, usage: u32, format: u32,
    pool: u32, options: u32, row: u32,
) -> bool {
    let ex = get(row + EX);
    let eight = get(row + VERSION) == 8;
    let kind = resource_kind(slot);
    if w == 0 || !valid_pool(kind, pool, ex) || !(1..=32).contains(&levels) {
        return false;
    }
    if kind >= VERTEX_BUFFER {
        // High nibble specifies up to two contiguous spare storages.
        return (!eight || options & BUFFER8 != 0)
            && h == 1 && d == 1 && levels == 1 && usage & 3 == 0
            && options & !(BUFFER8 | 0x30) == 0 && options >> 4 <= 2
            && (options >> 4 == 0 || usage & DYNAMIC != 0);
    }
    if h == 0 || d == 0 || w > MAX_SPAN / 16 || h > MAX_SPAN || unit(format) == 0
        || (kind != VOLUME && d != 1) || (kind == CUBE && w != h)
        || (compressed(format) && (!ati(format) || kind == VOLUME) && (w | h) & 3 != 0) {
        return false;
    }
    if eight {
        if !supports8(head, kind, format, usage, pool) { return false; }
        return match slot {
            23 | 25 => options == 0,
            24 => options == 0 && w.max(h).max(d) <= get(objects(head) + ROOT_VOLUME)
                && levels <= 32 - w.max(h).max(d).leading_zeros(),
            28 => usage == 1 && levels == 1 && options & !LOCKABLE == 0,
            29 => usage == 2 && levels == 1 && options == 0,
            36 => usage == 0 && pool == 2 && levels == 1 && options == 0,
            _ => false,
        };
    }
    let video = matches!(format, 0x3259_5559 | 0x5956_5955);
    let depth = depth_format(format);
    let dynamic = usage & DYNAMIC != 0;
    let formats = get(objects(head) + FORMATS);
    if kind == SURFACE {
        if levels != 1 {
            return false;
        }
        return match slot {
            28 => pool == 0 && usage & 1 != 0 && !depth && !signed_format(format)
                && (format != NULL_FORMAT || formats & HAS_NULL != 0)
                && !compressed(format) && options & !LOCKABLE == 0,
            29 => pool == 0 && usage & 2 != 0 && depth && format != INTZ && options == 0,
            36 => pool != 1 && (!depth || formats & DEPTH_PLAIN != 0)
                && !matches!(format, INTZ | NULL_FORMAT)
                && (!(video || ati(format)) || pool == 3)
                && (options == 0 || (options == TIGHT && pool == 2)),
            _ => false,
        };
    }
    if kind == VOLUME {
        return w.max(h).max(d) <= get(objects(head) + ROOT_VOLUME)
            && levels <= 32 - w.max(h).max(d).leading_zeros()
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
        && (kind == CUBE || usage & AUTOGEN != 0 || usage & (if depth { 2 } else { 1 }) == 0
            || formats & (if depth { HAS_INTZ } else { HAS_NULL }) == 0) {
        return false;
    }
    let target_usage = if depth { 2 } else { 1 };
    let depth_bit = if kind == TEXTURE { DEPTH_2D } else { DEPTH_CUBE };
    usage & 8 == 0 && (!depth || (pool == 0 && formats & depth_bit != 0))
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
    if kind == SURFACE && (get(entry + IMPLICIT) != 0 || get(entry + DETAIL) != 0)
        && (get(entry + DETAIL) != w || get(entry + DETAIL + 1) != h
            || get(entry + DETAIL + 2) != get(meta + USAGE)
            || get(entry + DETAIL + 3) > 1 || get(entry + DETAIL + 3) * 2 != options) {
        return false;
    }
    if resource_kind(slot) != kind || !valid_spec(head, slot, w, h, d, levels, get(meta + USAGE),
        format, pool, options, row)
        || length != descriptor_size(row, kind, levels)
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
            if get(row + VERSION) == 8 && kind != SURFACE
                && !valid_dirt8(meta, kind, face, level) {
                return false;
            }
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
    let eight = get(row + VERSION) == 8;
    let slot = if eight {
        match slot {
            20..=26 => slot + 3,
            27 => 36,
            _ => return UNSUPPORTED,
        }
    } else { slot };
    let options = if eight && matches!(slot, 26 | 27) { options | BUFFER8 } else { options };
    let ex_surface = (129..=131).contains(&slot);
    // Only the target and depth handlers pass usage to the seam's early check.
    // The plain surface passes it to the device, whose refusal clears the output.
    let bad_usage = ex_surface && usage & !0x3800 != 0;
    let slot = if ex_surface {
        if get(row + EX) == 0 || (bad_usage && slot != 130) {
            return INVALID;
        }
        if slot == 129 { 28 } else if slot == 130 { 36 } else { 29 }
    } else { slot };
    let kind = resource_kind(slot);
    let usage = usage | u32::from(slot == 28) | (u32::from(slot == 29) << 1);
    let levels = if asked != 0 { asked } else if !eight && usage & AUTOGEN != 0 {
        1
    } else {
        32 - w.max(h).max(d).leading_zeros()
    };
    if bad_usage || (options == TIGHT && kind < VERTEX_BUFFER && asked != 1)
        || !valid_spec(head, slot, w, h, d, levels, usage, format, pool, options, row) {
        let surface_options = options == 0 || (options == LOCKABLE && slot == 28)
            || (options == TIGHT && slot == 36 && pool == 2);
        let clear8 = eight && (format != 0 || matches!(slot, 26 | 27 | 36));
        if clear8 || (ex_surface && d == 1 && asked == 1 && surface_options) {
            let out = address(out_lo, out_hi);
            let base = address(lo, hi);
            if (base == 0 && capacity != 0) || (base != 0
                && (check_bytes(head, base, capacity, capacity) != OK
                    || overlaps(base, capacity, out, 4))) {
                return INVALID;
            }
            let status = scalar_out(head, out, ready, 0);
            if status != OK {
                return status;
            }
        }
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
    let len = descriptor_size(row, kind, levels);
    let entry = reserve(head, row, kind, pool, len, false);
    if entry == 0 {
        return OUT_OF_MEMORY;
    }
    put(entry + FORMAT, format);
    attach_payload(head, entry, lo, hi, size, slot, w, h, d, levels, usage, options);
    if eight && (TEXTURE..=CUBE).contains(&kind) && usage & 3 == 0 && !depth_format(format) {
        for place in 0..levels * faces(kind) {
            put(body(head, entry) + meta_words(kind, levels) + place * DIRT8, 7);
        }
    }
    output(out, 0, get(entry + NUMBER));
    OK
}

// Both explicit creation and late implicit storage publish the same W4 descriptor.
unsafe fn attach_payload(
    head: u32, entry: u32, lo: u32, hi: u32, size: u32, slot: u32, w: u32, h: u32,
    d: u32, levels: u32, usage: u32, options: u32,
) {
    let meta = body(head, entry);
    let kind = get(entry + KIND);
    clear(meta, get(entry + LENGTH));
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
        write_bytes(address(lo, hi) as *mut u8, 0, size as usize);
    }
    insert_range(head, meta, get(entry + NUMBER));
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

unsafe fn unlock_image(
    entry: u32, meta: u32, face: u32, level: u32, view: bool, eight: bool,
) -> u32 {
    let kind = get(entry + KIND);
    let lock = lock_row(meta, face, level);
    let held = get(lock);
    if held == 0 && !(kind == TEXTURE && lockable(entry, meta))
        && !(kind == CUBE && !view && !eight) {
        return INVALID;
    }
    let area = if held == 2 { u64::from(lock + 2) * 4 } else { 0 };
    let written = get(lock + 1) & (READ_ONLY | NO_DIRTY) == 0;
    if held != 0 && kind != SURFACE && written {
        merge(meta, face, level, area, kind == VOLUME);
    }
    if eight && kind != SURFACE && (written || get(entry + POOL) != 1) {
        soil8(meta, kind, face, level, area, 0);
    }
    put(lock, 0);
    OK
}

unsafe fn lock_image(
    head: u32, entry: u32, meta: u32, face: u32, level: u32, flags: u32, out: u64,
    ready: u32, area: u64, available: u32, resident: u32, eight: bool, packed: bool,
) -> u32 {
    let kind = get(entry + KIND);
    let volume = kind == VOLUME;
    let n = if volume { 6 } else { 4 };
    let ptr = if packed { 4 } else { POINTER };
    let skip = if volume { 8 } else { ptr };
    let size = skip + ptr;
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
            if packed { output(bits, 0, 0); } else { pointer(bits, 0); }
        }
        return INVALID;
    }
    let format = get(entry + FORMAT);
    let w = extent(get(meta + WIDTH), level);
    let h = extent(get(meta + HEIGHT), level);
    let d = extent(get(meta + DEPTH), level);
    let lock = lock_row(meta, face, level);
    let blocks = compressed(format) && (volume || !ati(format));
    let clears = eight && (kind == CUBE || get(meta + CREATE_SLOT) == 36);
    let strict = volume || get(entry + POOL) == 0;
    let within = bounds(area, w, h, d, volume);
    if get(lock) != 0 || !lockable(entry, meta) || (clears && !within) || (strict && (!within
        || (area != 0 && blocks && (!aligned(input(area, 0), input(area, 2), w)
            || !aligned(input(area, 1), input(area, 3), h))))) {
        if clears {
            output(out, 0, 0);
            if packed { output(bits, 0, 0); } else { pointer(bits, 0); }
        }
        if volume {
            if packed { output(bits, 0, 0); } else { pointer(bits, 0); }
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
    if packed && base + displacement as u64 > u64::from(u32::MAX) {
        return INVALID;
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
    if packed {
        output(bits, 0, (base + displacement as u64) as u32);
    } else {
        pointer(bits, base + displacement as u64);
    }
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
    let eight = get(row + VERSION) == 8;
    let packed = eight && view & 2 != 0;
    let view = if packed { view ^ 2 } else { view };
    let surface = object_row(head, number);
    let ty = get(surface + KIND);
    let slot = if eight && (ty == SURFACE || view == 1) {
        if !(7..=10).contains(&slot) { return UNSUPPORTED; }
        if ty == VOLUME { slot } else { slot + 4 }
    } else if eight && (TEXTURE..=CUBE).contains(&ty) && slot >= 14 {
        if slot > 18 { return UNSUPPORTED; }
        slot + 3
    } else { slot };
    if packed && !matches!(slot, 9 | 13 | 19) { return INVALID; }
    if get(surface + KIND) == SURFACE && (get(surface + LENGTH) == 0 || slot == 11) {
        if !object_valid(head, row, number, false) || view != 0 || rename != 0
            || a != 0 || b != 0 {
            return INVALID;
        }
        if eight && slot == 12 {
            return desc8(head, surface, 0, 0, address(lo, hi), ready);
        }
        return surface_call(head, row, surface, slot, address(lo, hi), ready);
    }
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
        return lock_image(head, entry, meta, a, b, c, out, ready, area, available, resident,
            eight, packed);
    }
    if !present(meta, kind, a, b) {
        return INVALID;
    }
    if surface && !volume && slot == 10 {
        return SURFACE;
    }
    if slot == desc {
        if eight { return desc8(head, entry, meta, b, out, ready); }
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
        return unlock_image(entry, meta, a, b, view != 0, eight);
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
        if eight {
            for level in 0..get(meta + LEVELS) {
                soil8(meta, kind, a, level, area, level);
            }
        }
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
    if get(row + VERSION) != 9 { return INVALID; }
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
    let eight = get(row + VERSION) == 8;
    if !(TEXTURE..=CUBE).contains(&kind) || get(other + KIND) != kind
        || (!eight && format != target && (compressed(format) || compressed(target))) {
        return INVALID;
    }
    let source = body(head, one);
    let dest = body(head, other);
    let mut skipped = 0;
    let levels = get(source + LEVELS);
    if eight && kind != VOLUME && (get(source + WIDTH) < get(dest + WIDTH)
        || get(source + HEIGHT) < get(dest + HEIGHT)) {
        return INVALID;
    }
    if eight || get(dest + USAGE) & AUTOGEN == 0 {
        let side = largest(dest);
        while skipped + 1 < levels && extent(largest(source), skipped) > side {
            skipped += 1;
        }
        if !eight && kind != VOLUME && extent(largest(source), skipped) != side {
            return INVALID;
        }
    }
    let count = (levels - skipped).min(get(dest + LEVELS));
    let same = format == target || (unit(format) == unit(target)
        && !compressed(format) && !compressed(target));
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
                if eight {
                    part8(dest, kind, face, to, left, top, right, bottom);
                }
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
    if get(row + VERSION) != 9 { return INVALID; }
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
    let mut left = get(row + BUDGET);
    if get(row + EX) != 0 {
        return left & !0xfffff;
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
        if kind == SURFACE && get(entry + DETAIL) != 0 {
            continue;
        }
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

// The implicit chain owns its surfaces independently of the current render bindings.
// The presentation parameters here use one word for HWND even on a wide guest.
const PP_TAIL: u32 = if POINTER == 8 { 10 } else { 8 };
const PP_BYTES: u32 = 4 * (PP_TAIL + 6);

unsafe fn valid_device_state(row: u32) -> bool {
    let count = get(row + PARAMETERS + 3);
    let effect = get(row + PARAMETERS + 6);
    let eight = get(row + VERSION) == 8;
    let limit = if matches!(effect, 3 | 4) { 1 } else if get(row + EX) == 0 { 3 } else { 30 };
    (1..=limit).contains(&count)
        && (matches!(effect, 1..=3) || (eight && effect == 4)
            || (effect == 5 && get(row + EX) == 1))
        && get(row + PARAMETERS) != 0 && get(row + PARAMETERS + 1) != 0
        && matches!(get(row + PARAMETERS + 13), 0 | 1 | 0x8000_0000)
        && get(row + PARAMETERS + 9) <= 1 && get(row + PARAMETERS + 8) <= 1
        && get(row + SCENE) <= 1 && get(row + DIALOG) <= 1 && get(row + SHOWN) <= 1
        && get(row + OCCLUDED) <= 1 && get(row + GAMMA_SET) <= 1
        && get(row + PALETTE_COUNT) <= PALETTE_LIMIT && valid_features(get(row + FEATURES))
        && (1..=30).contains(&get(row + LATENCY))
        && (-7..=7).contains(&(get(row + GPU_PRIORITY) as i32))
        && (eight || (1..=4).contains(&get(row + DEVICE_TYPE)))
        && get(row + SCREEN) != 0 && get(row + SCREEN + 1) != 0 && get(row + SCREEN + 2) != 0
}

unsafe fn valid_parameters(at: u64, ex: bool, w: u32, h: u32) -> bool {
    let limit = match input(at, 6) {
        3 => 1,
        1 | 2 => if ex { 30 } else { 3 },
        5 if ex => 30,
        _ => return false,
    };
    w != 0 && h != 0 && input(at, 3) <= limit
        && (input(at, PP_TAIL + 3) & 1 == 0 || input(at, 4) == 0)
        && matches!(input(at, PP_TAIL + 5), 0 | 1 | 0x8000_0000)
}

unsafe fn surface_count(at: u64) -> u32 {
    input(at, 3).max(1) + u32::from(input(at, PP_TAIL + 1) != 0)
}

// Exactly the zero-page rows reserve can use. Nothing claims them between check and commit.
unsafe fn free_objects(head: u32, mut need: u32) -> bool {
    for i in 0..OBJECTS {
        let entry = objects(head) + i * OBJECT_WORDS;
        let last = get(entry);
        if get(entry + ACTIVE) == 0 && (last == 0 || (last >= OBJECT_BIT
            && object_row(head, last) == entry && last <= u32::MAX - OBJECTS)) {
            need -= 1;
            if need == 0 {
                return true;
            }
        }
    }
    false
}

unsafe fn adopt_surfaces(head: u32, row: u32, at: u64, w: u32, h: u32, depth: u32) {
    let p = row + PARAMETERS;
    put(p, w);
    put(p + 1, h);
    if at == 0 {
        put(p + 2, 22);
        put(p + 3, 1);
        put(p + 6, 1);
        put(p + 8, 1);
        put(p + 9, u32::from(depth != 0));
        put(p + 10, 75);
    } else if get(row + VERSION) == 8 {
        put(p + 2, input(at, 2));
        put(p + 3, input(at, 3).max(1));
        put(p + 6, input(at, 5));
        put(p + 7, input(at, 6));
        put(p + 8, u32::from(input(at, 7) != 0));
        put(p + 9, u32::from(input(at, 8) != 0));
        put(p + 10, input(at, 9));
        put(p + 11, input(at, 10));
        put(p + 13, input(at, 12));
        output(at, 3, get(p + 3));
    } else {
        put(p + 2, if input(at, 2) == 0 { 22 } else { input(at, 2) });
        put(p + 3, input(at, 3).max(1));
        put(p + 6, input(at, 6));
        let window = input(at, PP_TAIL - POINTER / 4);
        // The seam remembers the window of the last creation for later Reset calls.
        put(p + 7, if window == 0 { get(objects(head) + DEVICE_WINDOW) } else { window });
        put(p + 8, u32::from(input(at, PP_TAIL) != 0));
        put(p + 9, u32::from(input(at, PP_TAIL + 1) != 0));
        put(p + 10, input(at, PP_TAIL + 2));
        put(p + 11, input(at, PP_TAIL + 3));
        put(p + 13, input(at, PP_TAIL + 5));
        answer(at, p, 4);
    }
    let count = get(p + 3);
    for i in 0..count + get(p + 9) {
        let z = i == count;
        let entry = reserve(head, row, SURFACE, 0, 0, true);
        put(entry + FORMAT, get(p + if z { 10 } else { 2 }));
        put(entry + DETAIL, w);
        put(entry + DETAIL + 1, h);
        put(entry + DETAIL + 2, if z { 2 } else { 1 });
        put(entry + DETAIL + 3, if z { 0 } else { get(p + 11) & 1 });
        put(row + if z { AUTO_Z } else { BACK + i }, get(entry));
    }
    put(row + TARGETS, get(row + BACK));
    put(row + Z_BUFFER, get(row + AUTO_Z));
}

unsafe fn detach_surfaces(head: u32, row: u32) {
    for i in BACK..=AUTO_Z {
        let number = get(row + i);
        if number == 0 {
            continue;
        }
        let entry = object_row(head, number);
        // An Ex caller may keep an old back buffer across Reset. It is now independent.
        put(entry + IMPLICIT, 0);
        if get(entry + REFS) == 0 {
            retire(head, entry);
        }
        put(row + i, 0);
    }
}

unsafe fn whole_target(row: u32, width: u32, height: u32, keep_depth: bool) {
    let v = row + LIVE + VIEWPORT;
    let s = row + LIVE + SCISSOR;
    clear(v, 2);
    put(v + 2, width);
    put(v + 3, height);
    if !keep_depth {
        put(v + 4, 0);
        put(v + 5, 1.0f32.to_bits());
    }
    clear(s, 2);
    put(s + 2, width);
    put(s + 3, height);
}

unsafe fn drop_views(head: u32, row: u32) {
    for i in 0..5 {
        let binding = row + TARGETS + i * 3;
        rebind(head, get(binding), 0);
        clear(binding, 3);
    }
}

unsafe fn view_size(head: u32, entry: u32, level: u32, axis: u32) -> u32 {
    if get(entry + LENGTH) == 0 {
        get(entry + DETAIL + axis)
    } else {
        extent(get(body(head, entry) + WIDTH + axis), level)
    }
}

unsafe fn view_fits(
    head: u32, row: u32, role: u32, number: u32, face: u32, level: u32,
) -> bool {
    if number == 0 {
        return role != 0 && face == 0 && level == 0;
    }
    if !object_valid(head, row, number, false) {
        return false;
    }
    let entry = object_row(head, number);
    let kind = get(entry + KIND);
    if !matches!(kind, SURFACE | TEXTURE | CUBE) {
        return false;
    }
    let usage = if get(entry + LENGTH) == 0 {
        if kind != SURFACE || face != 0 || level != 0 {
            return false;
        }
        get(entry + DETAIL + 2)
    } else {
        let meta = body(head, entry);
        if !present(meta, kind, face, level) {
            return false;
        }
        get(meta + USAGE)
    };
    if role < 5 {
        return usage & (1 << u32::from(role == 4)) != 0;
    }
    let w = view_size(head, entry, level, 0);
    let h = view_size(head, entry, level, 1);
    get(entry + FORMAT) == 21 && w.is_power_of_two() && h.is_power_of_two()
}

unsafe fn valid_surfaces(head: u32, row: u32) -> bool {
    let chain = get(row + CHAIN);
    if !object_valid(head, row, chain, false) || get(object_row(head, chain) + KIND) != SWAP_CHAIN {
        return false;
    }
    let p = row + PARAMETERS;
    for i in BACK..=AUTO_Z {
        let number = get(row + i);
        let z = i == AUTO_Z;
        let empty = if z { get(p + 9) == 0 } else { i - BACK >= get(p + 3) };
        if empty {
            if number != 0 {
                return false;
            }
            continue;
        }
        let entry = object_row(head, number);
        if !object_valid(head, row, number, false) || get(entry + KIND) != SURFACE
            || get(entry + IMPLICIT) != 1 || get(entry + DETAIL) != get(p)
            || get(entry + DETAIL + 1) != get(p + 1)
            || get(entry + DETAIL + 2) != 1 + u32::from(z)
            || get(entry + DETAIL + 3) != (if z { 0 } else { get(p + 11) & 1 })
            || get(entry + FORMAT) != get(p + if z { 10 } else { 2 }) {
            return false;
        }
        for earlier in BACK..i {
            if get(row + earlier) == number {
                return false;
            }
        }
    }
    for i in 0..5 {
        let at = row + TARGETS + 3 * i;
        let number = get(at);
        if !view_fits(head, row, i, number, get(at + 1), get(at + 2)) {
            return false;
        }
        if number == 0 {
            continue;
        }
        let entry = object_row(head, number);
        if get(entry + IMPLICIT) != 0 {
            let mut k = BACK;
            while k <= AUTO_Z && get(row + k) != number {
                k += 1;
            }
            if k > AUTO_Z {
                return false;
            }
        } else {
            let mut used = 1;
            for k in 0..i {
                used += u32::from(get(row + TARGETS + 3 * k) == number);
            }
            if matches!(get(entry + KIND), TEXTURE | CUBE) {
                for k in 0..21 {
                    used += u32::from(get(row + LIVE + TEXTURES + k) == number);
                }
            }
            if get(entry + HELD) < used {
                return false;
            }
        }
    }
    // The object can be retired and its row reused. Validate the saved shape
    // independently, without looking up storage or reevaluating today's display size.
    let width = get(row + CURSOR_WIDTH);
    let height = get(row + CURSOR_HEIGHT);
    let cursor = get(row + CURSOR);
    if cursor == 0 {
        return width | height | get(row + CURSOR + 1) | get(row + CURSOR + 2)
            | get(row + HOT_X) | get(row + HOT_Y) | get(row + SHOWN) == 0;
    }
    cursor >= OBJECT_BIT && get(row + CURSOR + 1) < 6 && get(row + CURSOR + 2) < 32
        && width.is_power_of_two() && height.is_power_of_two()
        && get(row + HOT_X) < width && get(row + HOT_Y) < height
}

unsafe fn set_view(
    head: u32, row: u32, role: u32, number: u32, face: u32, level: u32, x: u32, y: u32,
) -> u32 {
    if role > 5 || !valid_surfaces(head, row)
        || !view_fits(head, row, role, number, face, level) {
        return INVALID;
    }
    let at = row + TARGETS + role * 3;
    if role == 0 || role == 5 {
        if number == 0 {
            return INVALID;
        }
        let entry = object_row(head, number);
        let w = view_size(head, entry, level, 0);
        let h = view_size(head, entry, level, 1);
        if role == 0 {
            whole_target(row, w, h, false);
        } else {
            if get(row + FEATURES) & 1 == 0 || w > get(row + SCREEN)
                || h > get(row + SCREEN + 1) || x >= w || y >= h {
                return INVALID;
            }
            put(row + HOT_X, x);
            put(row + HOT_Y, y);
            put(row + CURSOR_WIDTH, w);
            put(row + CURSOR_HEIGHT, h);
        }
    }
    if role != 5 {
        rebind(head, get(at), number);
    }
    put(at, number);
    put(at + 1, face);
    put(at + 2, level);
    OK
}

// A view is an object number followed by face and level. Failed getters clear only
// the number, just as the seam clears the pointer. An invalid target index writes nothing.
unsafe fn get_view(
    head: u32, row: u32, slot: u32, a: u32, b: u32, at: u64, ready: u32,
) -> u32 {
    if !valid_surfaces(head, row) || (slot == 38 && a >= 4) {
        return INVALID;
    }
    let binding = row + if slot == 38 { TARGETS + a * 3 } else { Z_BUFFER };
    let number = if slot == 18 {
        if a == 0 && b < get(row + PARAMETERS + 3) { get(row + BACK + b) } else { 0 }
    } else if slot == 14 {
        if a == 0 { get(row + CHAIN) } else { 0 }
    } else {
        get(binding)
    };
    let words = if number != 0 && matches!(slot, 38 | 40) { 3 } else { 1 };
    if at != 0 || (slot != 18 && get(row + VERSION) != 8) {
        let status = check(head, at, ready, words);
        if status != OK {
            return status;
        }
        if words == 3 {
            answer(at, binding, 3);
        } else {
            output(at, 0, number);
        }
    }
    if number == 0 {
        return if matches!(slot, 14 | 18) { INVALID } else { NOT_FOUND };
    }
    take(row, object_row(head, number));
    OK
}

// D3DCAPS9 in header order. Version limits are common to shader creation and both
// capability getters. Write fields directly so the module needs no constant data segment.
unsafe fn caps(head: u32, row: u32, ty: u32, at: u64, ready: u32, eight: bool) -> u32 {
    let status = check(head, at, ready, if eight { 53 } else { 76 });
    if status != OK {
        return status;
    }
    let root = objects(head);
    let vs = if row == 0 { get(root + ROOT_VS) } else { get(row + VS_VERSION) };
    let ps = if row == 0 { get(root + ROOT_PS) } else { get(row + PS_VERSION) };
    let gamma = if row == 0 { get(root + FORMATS) & FULLSCREEN_GAMMA != 0 }
        else { get(row + FEATURES) & 2 != 0 };
    let planes = if row == 0 { get(root + ROOT_PLANES) } else { get(row + MAX_PLANES) };
    let point = if row == 0 { get(root + ROOT_POINT) } else { get(row + POINT) };
    let vs = if eight { vs.min(0x101) } else { vs };
    let ps = if eight { ps.min(0x104) } else { ps };
    output(at, 0, ty);
    output(at, 1, 0);
    output(at, 2, 0x20000);
    let caps2 = if eight { 0x80000 } else { 0x6000_0000 };
    output(at, 3, caps2 | (u32::from(gamma) << 17));
    output(at, 4, if eight { 0 } else { 0x20 });
    output(at, 5, 0x8000_0001);
    output(at, 6, 3);
    output(at, 7, if eight { 0x9_be10 } else { 0x001b_bff0 });
    output(at, 8, if eight { 0xef2 } else { 0x000e_cef2 });
    output(at, 9, if eight { 0x33_6191 } else { 0x0733_2191 });
    output(at, 10, 255);
    output(at, 11, if eight { 0x1fff } else { 0x3fff });
    output(at, 12, if eight { 0x1fff } else { 0x3fff });
    output(at, 13, 255);
    output(at, 14, 0x84208);
    output(at, 15, if eight { 0x1_ec05 } else { 0x1e805 });
    for i in 16..=18 {
        output(at, i, 0x0703_0700);
    }
    output(at, 19, 63);
    output(at, 20, 63);
    output(at, 21, 31);
    output(at, 22, 4096);
    output(at, 23, 4096);
    output(at, 24, get(root + ROOT_VOLUME));
    output(at, 25, 8192);
    output(at, 26, 4096);
    output(at, 27, 16);
    output(at, 28, 1e10f32.to_bits());
    output(at, 29, (-1e9f32).to_bits());
    output(at, 30, (-1e9f32).to_bits());
    output(at, 31, 1e9f32.to_bits());
    output(at, 32, 1e9f32.to_bits());
    output(at, 33, 0);
    output(at, 34, if eight { 255 } else { 0x1ff });
    output(at, 35, 0x10_0008);
    output(at, 36, OP_CAPS);
    output(at, 37, 8);
    output(at, 38, 8);
    output(at, 39, 0x3b);
    output(at, 40, 8);
    output(at, 41, planes);
    output(at, 42, 0);
    output(at, 43, 0);
    output(at, 44, point);
    output(at, 45, 0xffff);
    output(at, 46, if eight { 0xffff } else { 0xff_ffff });
    output(at, 47, 16);
    output(at, 48, 256);
    output(at, 49, 0xfffe_0000 | vs);
    output(at, 50, u32::from(vs >= 0x100) * 256);
    output(at, 51, 0xffff_0000 | ps);
    output(at, 52, u32::from(ps >= 0x100) * 1f32.to_bits());
    if eight { return OK; }
    output(at, 53, 17);
    for i in 54..=57 {
        output(at, i, 0);
    }
    output(at, 58, 1);
    output(at, 59, 0x33f);
    output(at, 60, 4);
    output(at, 61, 0x0300_0300);
    let v2 = u32::from(vs >= 0x200);
    let p2 = u32::from(ps >= 0x200);
    let v3 = u32::from(vs >= 0x300);
    let p3 = u32::from(ps >= 0x300);
    output(at, 62, v3);
    output(at, 63, v3 * 24);
    output(at, 64, v2 * 12 + v3 * 20);
    output(at, 65, v2 + v3 * 3);
    output(at, 66, p3 * 31);
    output(at, 67, p3 * 24);
    output(at, 68, p2 * 12 + p3 * 20);
    output(at, 69, p3 * 4);
    output(at, 70, p2 * 96 + p3 * 416);
    output(at, 71, v3 * 0x0300_0300);
    output(at, 72, v2 * 65535);
    output(at, 73, p2 * 65535);
    output(at, 74, v3 * 512);
    output(at, 75, p3 * 512);
    OK
}

fn display_format(format: u32) -> bool {
    matches!(format, 22..=24 | 35)
}

fn check_format(formats: u32, display: u32, usage: u32, kind: u32, format: u32) -> u32 {
    if display == 0 {
        return INVALID;
    }
    if !display_format(display) {
        return UNAVAILABLE;
    }
    if matches!(kind, VERTEX_BUFFER | INDEX_BUFFER) {
        return INVALID;
    }
    if unit(format) == 0 || matches!(format, 0x3259_5559 | 0x5956_5955) {
        return UNAVAILABLE;
    }
    if matches!(format, INTZ | NULL_FORMAT) {
        return if (format == INTZ && kind == TEXTURE && usage == 2 && formats & HAS_INTZ != 0)
            || (format == NULL_FORMAT && matches!(kind, TEXTURE | SURFACE) && usage == 1
                && formats & HAS_NULL != 0) {
            OK
        } else { UNAVAILABLE };
    }
    let z = depth_format(format);
    let target = usage & 1 != 0;
    let depth = usage & 2 != 0;
    let blocks = compressed(format);
    let signed = signed_format(format);
    // ATI blocks are decoded to BGRA. Only DXT keeps a compressed GPU format.
    // All non-depth formats here can be filtered, including signed normals.
    if (usage & 0x50000 != 0 && (z || signed || wide(format)))
        || (usage & 0x40000 != 0 && kind == SURFACE && !target)
        || (usage & 0x80000 != 0 && (z || signed || (blocks && !ati(format))))
        || (usage & AUTOGEN != 0 && (usage & DYNAMIC != 0 || !matches!(kind, TEXTURE | CUBE)))
        || ((blocks || signed) && (target || depth)) {
        return UNAVAILABLE;
    }
    let supported = match kind {
        TEXTURE => if z { !target && formats & DEPTH_2D != 0 } else { !depth },
        CUBE => if z { !target && formats & DEPTH_CUBE != 0 } else { !depth },
        VOLUME => !z && !blocks && !target && !depth,
        SURFACE if target => !z,
        SURFACE if depth => z,
        SURFACE => (!z || formats & DEPTH_PLAIN != 0) && !ati(format),
        _ => false,
    };
    if !supported { UNAVAILABLE }
    else if usage & AUTOGEN != 0 && (blocks || signed || z) { 0x0876_086f }
    else { OK }
}

unsafe fn scalar_out(head: u32, at: u64, ready: u32, value: u32) -> u32 {
    let result = check(head, at, ready, 1);
    if result == OK {
        output(at, 0, value);
    }
    result
}

// One adapter profile per placement. Live descriptors must keep their creation rules.
#[no_mangle]
pub unsafe extern "C" fn limits9(
    head: u32, formats: u32, vs: u32, ps: u32, planes: u32, point: f32, volume: u32, budget: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    if formats >= 128 || vs > 0x300 || ps > 0x300 || planes > PLANE_LIMIT
        || !point.is_finite() || point <= 0.0 || volume == 0 {
        return INVALID;
    }
    for i in 0..capacity(head, false) {
        if get(first(head, false) + i * DEVICE_WORDS + ACTIVE) != 0 {
            return INVALID;
        }
    }
    let root = objects(head);
    put(root + FORMATS, formats);
    put(root + ROOT_VS, vs);
    put(root + ROOT_PS, ps);
    put(root + ROOT_PLANES, planes);
    put(root + ROOT_POINT, point.to_bits());
    put(root + ROOT_VOLUME, volume);
    put(root + ROOT_BUDGET, budget);
    OK
}

// The display owner can supply the six card words of seam/adapter.js at setup.
#[no_mangle]
pub unsafe extern "C" fn card9(
    head: u32, low: u32, high: u32, vendor: u32, device: u32, subsystem: u32, revision: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let card = objects(head) + CARD;
    put(card, low);
    put(card + 1, high);
    put(card + 2, vendor);
    put(card + 3, device);
    put(card + 4, subsystem);
    put(card + 5, revision);
    OK
}

unsafe fn identifier(head: u32, flags: u32, at: u64, ready: u32, eight: bool) -> u32 {
    // The final four bytes of structure padding belong to the caller.
    let status = check(head, at, ready, if eight { 267 } else { 275 });
    if status != OK {
        return status;
    }
    write_bytes(at as *mut u8, 0, 0x420);
    // Compile the names into immediates, without a string segment in shared memory.
    output(at, 0, const { u32::from_le_bytes(*b"bott") });
    output(at, 1, const { u32::from_le_bytes(*b"lify") });
    output(at, 2, const { u32::from_le_bytes(*b"umd.") });
    output(at, 3, const { u32::from_le_bytes(*b"dll\0") });
    output(at, 128, const { u32::from_le_bytes(*b"Bott") });
    output(at, 129, const { u32::from_le_bytes(*b"lify") });
    output(at, 130, const { u32::from_le_bytes(*b" Web") });
    output(at, 131, const { u32::from_le_bytes(*b"GPU ") });
    output(at, 132, const { u32::from_le_bytes(*b"Vide") });
    output(at, 133, const { u32::from_le_bytes(*b"o Ad") });
    output(at, 134, const { u32::from_le_bytes(*b"apte") });
    output(at, 135, b'r' as u32);
    if !eight {
        output(at, 256, 0x5c2e_5c5c);
        output(at, 257, const { u32::from_le_bytes(*b"DISP") });
        output(at, 258, const { u32::from_le_bytes(*b"LAY1") });
    }
    let card = at + if eight { 0x400 } else { 0x420 };
    answer(card, objects(head) + CARD, 6);
    output(card, 6, 0x0d6c_1b7a);
    output(card, 7, 0x1140_9f3e);
    output(card, 8, 0x6d5c_2b8a);
    output(card, 9, 0xa190_8f7e);
    output(card, 10, u32::from(flags & 2 == 0));
    OK
}

// id zero selects the root's default profile before any device exists.
#[no_mangle]
pub unsafe extern "C" fn adapter9(
    head: u32, id: u32, slot: u32, adapter: u32, a: u32, b: u32, c: u32, d: u32,
    lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let row = if id == 0 { 0 } else {
        let Some(row) = find(head, id, false, false) else { return INVALID };
        if get(row + VERSION) != 9 { return INVALID; }
        row
    };
    if adapter != 0 && matches!(slot, 6 | 17) {
        return 0;
    }
    if adapter != 0 && slot != 15 {
        return INVALID;
    }
    let formats = get(objects(head) + FORMATS);
    let at = address(lo, hi);
    match slot {
        3 => OK,
        4 => 1,
        5 => identifier(head, a, at, ready, false),
        6 | 7 | 17 | 18 => {
            let ex = slot >= 17;
            let modes = objects(head) + MODES;
            let count = if matches!(a, 22 | 23) && (!ex || c != 2) { get(modes) } else { 0 };
            if matches!(slot, 6 | 17) {
                return count;
            }
            if b >= count {
                return INVALID;
            }
            let status = check(head, at, ready, if ex { 6 } else { 4 });
            if status != OK {
                return status;
            }
            let src = modes + 1 + b * 3;
            if get(src) == 0 || get(src + 1) == 0 || get(src + 2) == 0 {
                return INVALID;
            }
            if ex {
                output(at, 0, 24);
                output(at, 5, 1);
            }
            answer(at + if ex { 4 } else { 0 }, src, 3);
            output(at, 3 + u32::from(ex), a);
            OK
        }
        8 | 19 if row == 0 => INVALID,
        8 => display9(head, row, false, at, ready, 0, 0),
        19 => display9(head, row, true, at, ready, address(a, b), c),
        9 => {
            let back = if b == 0 { a } else { b };
            let allowed = if c != 0 {
                display_format(a) && a != 35 && check_format(formats, 22, 1, SURFACE, back) == OK
                    && format_conversion(head, back, a) == OK
            } else {
                matches!(a, 22 | 23) && (a == b || (a == 22 && b == 21))
            };
            if allowed { OK } else { UNAVAILABLE }
        }
        10 => check_format(formats, a, b, c, d),
        11 if a != 0 => UNAVAILABLE,
        11 if at == 0 => OK,
        11 => scalar_out(head, at, ready, 1),
        12 => if unit(a) != 0 && !depth_format(a) && depth_format(b) { OK } else { UNAVAILABLE },
        13 => format_conversion(head, a, b),
        14 => caps(head, row, a, at, ready, false),
        15 => if adapter == 0 { 0x10001 } else { 0 },
        21 => {
            let status = check(head, at, ready, 2);
            if status == OK {
                output(at, 0, 1);
                output(at, 1, 0);
            }
            status
        }
        _ => UNSUPPORTED,
    }
}

// D3DTOP 1..26 except PREMODULATE. D3DTA's three low bits select the source.
const OP_CAPS: u32 = ((1 << 26) - 1) ^ (1 << 16);

unsafe fn validate9(head: u32, row: u32, at: u64, ready: u32) -> u32 {
    let live = row + LIVE;
    let eight = get(row + VERSION) == 8;
    let shader = get(live + if eight { PIXEL8 } else { PS });
    let last = if eight { 5 } else { 6 };
    if !eight && !suitable(head, row, PS, shader, true) {
        return INVALID;
    }
    if shader == 0 {
        for stage in 0..8 {
            let s = live + STAGES + stage * STAGE_WIDTH;
            if get(s + 1) == 1 {
                break;
            }
            for alpha in 0..2 {
                let base = s + alpha * 3;
                let op = get(base + 1);
                let error = 0x8876_0819 + alpha * 2;
                if !(1..=26).contains(&op) || OP_CAPS & (1 << (op - 1)) == 0
                    || (alpha != 0 && matches!(op, 22 | 23)) {
                    return error;
                }
                if op != 1 && ((op != 3 && get(base + 2) & 7 > last)
                    || (op != 2 && get(base + 3) & 7 > last)
                    || (op >= 25 && get(s + 26 + alpha) & 7 > last)) {
                    return error + 1;
                }
            }
        }
        if eight {
            return if at == 0 { OK } else { scalar_out(head, at, ready, 1) };
        }
        // Filters are checked even on stages beyond the disabled colour operation.
        for stage in 0..8 {
            let sampler = live + SAMPLERS + stage * SAMPLER_WIDTH;
            if !(1..=3).contains(&get(sampler + 5)) || !(1..=3).contains(&get(sampler + 6))
                || get(sampler + 7) > 2 {
                return 0x8876_0822;
            }
        }
    }
    if at == 0 { OK } else { scalar_out(head, at, ready, 1) }
}

unsafe fn palette9(
    head: u32, row: u32, slot: u32, key: u32, at: u64, ready: u32,
) -> u32 {
    let count = get(row + PALETTE_COUNT);
    let mut index = 0;
    while index < count && get(row + PALETTES + index * 257) != key {
        index += 1;
    }
    if index == count && slot == 72 {
        return INVALID;
    }
    let status = check(head, at, ready, 256);
    if status != OK {
        return status;
    }
    let place = row + PALETTES + index * 257;
    if slot == 72 {
        answer(at, place + 1, 256);
        return OK;
    }
    for i in 0..256 {
        if input(at, i) >> 24 != 255 {
            return INVALID;
        }
    }
    if index == count {
        if count == PALETTE_LIMIT {
            return OUT_OF_MEMORY;
        }
        put(row + PALETTE_COUNT, count + 1);
        put(place, key);
    }
    copy_nonoverlapping(at as *const u8, word(place + 1).cast::<u8>(), 1024);
    OK
}

unsafe fn create_query(head: u32, row: u32, ty: u32, at: u64, ready: u32) -> u32 {
    if !matches!(ty, 8 | 9) {
        return UNAVAILABLE;
    }
    if at == 0 {
        return OK;
    }
    let status = check(head, at, ready, 1);
    if status != OK {
        return status;
    }
    let entry = reserve(head, row, QUERY, 1, 0, false);
    if entry == 0 {
        return OUT_OF_MEMORY;
    }
    put(entry + FORMAT, ty);
    output(at, 0, get(entry));
    OK
}

const BUILDING: u32 = 1;
const ENDED: u32 = 2;
const WAITING: u32 = 3;
const COUNTED: u32 = 4;
const NEED_COUNT: u32 = 0x3000_0000;

// Only the engine consumes a result. Both object generation and measurement must match.
#[no_mangle]
pub unsafe extern "C" fn counted9(
    head: u32, id: u32, number: u32, measurement: u32, low: u32, high: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let entry = object_row(head, number);
    if !object_valid(head, row, number, false) || get(entry + KIND) != QUERY
        || get(entry + FORMAT) != 9 || get(entry + DETAIL) != WAITING
        || get(entry + DETAIL + 1) != measurement {
        return INVALID;
    }
    put(entry + DETAIL + 2, if high == 0 { low } else { u32::MAX });
    put(entry + DETAIL, COUNTED);
    OK
}

#[no_mangle]
pub unsafe extern "C" fn query9(
    head: u32, id: u32, number: u32, slot: u32, a: u32, flags: u32,
    lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, slot == 2) else { return INVALID };
    let entry = object_row(head, number);
    if !object_valid(head, row, number, slot == 2) || get(entry + KIND) != QUERY {
        return INVALID;
    }
    let ty = get(entry + FORMAT);
    let at = address(lo, hi);
    let state = get(entry + DETAIL);
    let sequence = get(entry + DETAIL + 1);
    match slot {
        1..=3 => object(head, id, number, slot, lo, hi, ready, 0, 0, 0),
        4 => ty,
        5 => 4,
        6 => {
            let begin = a & 2 != 0;
            if begin && ty == 8 {
                return INVALID;
            }
            let next = if begin { BUILDING }
                else if ty == 9 && get(row + FEATURES) & 8 != 0 { WAITING }
                else { ENDED };
            put(entry + DETAIL, next);
            put(entry + DETAIL + 1, sequence.wrapping_add(1));
            put(entry + DETAIL + 2, 0);
            OK
        }
        7 => {
            if ty == 8 && a != 0 && a < 4 {
                return INVALID;
            }
            if state == BUILDING || (state == WAITING && flags & 1 == 0) {
                return 1;
            }
            let bytes = if at == 0 { 0 } else { a.min(if ty == 9 { 8 } else { 4 }) };
            if bytes != 0 {
                let status = check_bytes(head, at, ready, bytes);
                if status != OK {
                    return status;
                }
            }
            if state == WAITING {
                return NEED_COUNT;
            }
            if bytes == 0 {
                return OK;
            }
            let result = if ty == 8 { 1 }
                else if state == 0 { 0xdddd_dddd }
                else if state == COUNTED { get(entry + DETAIL + 2) }
                else if get(row + FEATURES) & 4 == 0 { 0 }
                else {
                    if !valid_surfaces(head, row) {
                        return INVALID;
                    }
                    let target = object_row(head, get(row + TARGETS));
                    let level = get(row + TARGETS + 2);
                    view_size(head, target, level, 0)
                        .saturating_mul(view_size(head, target, level, 1))
                };
            // The seam zero-extends the saturated count, even for a partial high word.
            for i in 0..bytes {
                write((at + u64::from(i)) as *mut u8, (u64::from(result) >> (8 * i)) as u8);
            }
            OK
        }
        _ => UNSUPPORTED,
    }
}

fn valid_features(features: u32) -> bool {
    matches!(features, 0..=11 | 16..=23)
}

// A display observation and the services offered to this device. The two occlusion
// policies are mutually exclusive. No callback or host object enters the device.
#[no_mangle]
pub unsafe extern "C" fn profile9(
    head: u32, id: u32, w: u32, h: u32, rate: u32, features: u32, budget: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    if w == 0 || h == 0 || rate == 0 || !valid_features(features) {
        return INVALID;
    }
    put(row + SCREEN, w);
    put(row + SCREEN + 1, h);
    put(row + SCREEN + 2, rate);
    put(row + FEATURES, features);
    put(row + BUDGET, budget);
    OK
}

#[no_mangle]
pub unsafe extern "C" fn occlude9(head: u32, id: u32, covered: u32) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    if covered > 1 {
        return INVALID;
    }
    put(row + OCCLUDED, covered);
    OK
}

// A snapshot for the engine, with no transfer of references. For queries return the
// measurement, its phase and the completed count, to identify an asynchronous request.
#[no_mangle]
pub unsafe extern "C" fn inspect9(
    head: u32, id: u32, number: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let at = address(lo, hi);
    if number != 0 {
        let entry = object_row(head, number);
        if !object_valid(head, row, number, false) || get(entry + KIND) != QUERY {
            return INVALID;
        }
        let status = check(head, at, ready, 3);
        if status == OK {
            output(at, 0, get(entry + DETAIL + 1));
            output(at, 1, get(entry + DETAIL));
            output(at, 2, get(entry + DETAIL + 2));
        }
        return status;
    }
    if !valid_surfaces(head, row) {
        return INVALID;
    }
    let status = check(head, at, ready, 12);
    if status == OK {
        answer(at, row + CURSOR, 9);
        output(at, 9, get(row + STATUS));
        output(at, 10, get(row + REFS));
        output(at, 11, u32::from(get(row + GAMMA_SET) != 0 && get(row + FEATURES) & 2 != 0
            && get(row + PARAMETERS + 8) == 0));
    }
    status
}

unsafe fn creation_parameters(head: u32, row: u32, at: u64, ready: u32) -> u32 {
    let status = check_bytes(head, at, ready, 8 + POINTER * 2);
    if status == OK {
        output(at, 0, 0);
        output(at, 1, get(row + DEVICE_TYPE));
        pointer(at + 8, get(row + FOCUS) as i32 as i64 as u64);
        output(at, 2 + POINTER / 4, get(row + BEHAVIOUR));
    }
    status
}

unsafe fn display9(
    head: u32, row: u32, ex: bool, at: u64, ready: u32, rotation: u64, available: u32,
) -> u32 {
    let status = check(head, at, ready, if ex { 6 } else { 4 });
    let second = if rotation == 0 { OK } else { check(head, rotation, available, 1) };
    if status == INVALID || second == INVALID || (rotation != 0 && overlaps(at, 24, rotation, 4)) {
        return INVALID;
    }
    if status != OK {
        return status;
    }
    if ex && input(at, 0) != 24 {
        return INVALID;
    }
    if second != OK {
        return second;
    }
    let first = u32::from(ex);
    for i in 0..3 {
        output(at, first + i, get(row + SCREEN + i));
    }
    output(at, first + 3, 22);
    if ex {
        output(at, 5, 1);
        if rotation != 0 {
            output(rotation, 0, 1);
        }
    }
    OK
}

unsafe fn mode_fits(at: u64, mode: u64) -> bool {
    if input(at, PP_TAIL) != 0 {
        return mode == 0;
    }
    mode != 0 && input(mode, 1) != 0 && input(mode, 2) != 0
        && input(mode, 1) == input(at, 0) && input(mode, 2) == input(at, 1)
}

unsafe fn check_present(
    head: u32, at: u64, ready: u32, mode: u64, available: u32,
) -> u32 {
    let first = check_bytes(head, at, ready, PP_BYTES);
    let second = if mode == 0 { OK } else { check(head, mode, available, 6) };
    if first == INVALID || second == INVALID || (mode != 0 && overlaps(at, PP_BYTES, mode, 24)) {
        return INVALID;
    }
    if first != OK { first } else { second }
}

// Root CreateDevice or CreateDeviceEx. The width and height are already measured by
// the display owner. The mode refusal flag is the result of its fullscreen size lookup.
#[no_mangle]
pub unsafe extern "C" fn create9(
    head: u32, slot: u32, ex: u32, adapter: u32, ty: u32, focus: u32, flags: u32,
    width: u32, height: u32, refused: u32, lo: u32, hi: u32, ready: u32,
    mode_lo: u32, mode_hi: u32, available: u32, out_lo: u32, out_hi: u32, writable: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let at = address(lo, hi);
    let out = address(out_lo, out_hi);
    let mode = address(mode_lo, mode_hi);
    if ex > 1 || refused > 1 || !matches!(slot, 16 | 20) || (slot == 20 && ex == 0)
        || (slot == 16 && mode != 0) {
        return INVALID;
    }
    let dest = check(head, out, writable, 1);
    let params = if at == 0 { OK } else { check_present(head, at, ready, mode, available) };
    if dest == INVALID || params == INVALID || (at != 0 && overlaps(at, PP_BYTES, out, 4))
        || (mode != 0 && overlaps(mode, 24, out, 4)) {
        return INVALID;
    }
    if dest != OK {
        return dest;
    }
    if params != OK {
        return params;
    }
    if at == 0 || adapter != 0 || !(1..=4).contains(&ty) || !(flags & 0xe0).is_power_of_two()
        || refused != 0 || (slot == 20 && !mode_fits(at, mode)) || unlisted(head, at, PP_TAIL) {
        output(out, 0, 0);
        return INVALID;
    }
    let w = if input(at, 0) == 0 { width } else { input(at, 0) };
    let h = if input(at, 1) == 0 { height } else { input(at, 1) };
    if !valid_parameters(at, ex != 0, w, h) {
        output(out, 0, 0);
        return INVALID;
    }
    if !free_objects(head, 1 + surface_count(at)) {
        output(out, 0, 0);
        return OUT_OF_MEMORY;
    }
    let Some(row) = claim(head, false) else {
        output(out, 0, 0);
        return OUT_OF_MEMORY;
    };
    let root = objects(head);
    let extended = u32::from(get(root + FORMATS) & EXTENDED_FLOATS != 0);
    init_device(head, row, input(at, PP_TAIL + 1), f32::from_bits(get(root + ROOT_POINT)),
        w, h, get(root + ROOT_PLANES), flags, ex, extended, get(root + ROOT_VS),
        get(root + ROOT_PS));
    put(row + DEVICE_TYPE, ty);
    put(row + FOCUS, focus);
    put(root + DEVICE_WINDOW, focus);
    adopt_surfaces(head, row, at, w, h, 0);
    put(root + DEVICE_WINDOW, get(row + PARAMETERS + 7));
    output(out, 0, get(row));
    OK
}

// Only an explicitly headless chain can present without contacting a renderer.
unsafe fn present9(head: u32, row: u32) -> u32 {
    if get(row + STATUS) != OK {
        return if get(row + EX) != 0 { REMOVED } else { LOST };
    }
    if get(row + FEATURES) & 16 == 0 {
        return UNSUPPORTED;
    }
    if !valid_surfaces(head, row) {
        return INVALID;
    }
    let count = object_row(head, get(row + CHAIN)) + DETAIL;
    put(count, get(count).wrapping_add(1));
    if get(row + EX) != 0 && get(row + OCCLUDED) != 0 { 0x0876_0878 } else { OK }
}

// Extended numeric entry. A second span is used only for the Ex mode or rotation,
// or by an existing creation slot. Size and alias checks precede either write.
#[no_mangle]
pub unsafe extern "C" fn state9(
    head: u32, id: u32, slot: u32, a: u32, b: u32, c: u32, d: u32, e: u32,
    lo: u32, hi: u32, ready: u32, other_lo: u32, other_hi: u32, available: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, slot == 2) else { return INVALID };
    if get(row + VERSION) != 9 { return INVALID; }
    if (119..=133).contains(&slot) && get(row + EX) == 0 {
        return INVALID;
    }
    state_slots(head, id, row, slot, a, b, c, d, e, lo, hi, ready, other_lo, other_hi, available)
}

unsafe fn state_slots(
    head: u32, id: u32, row: u32, slot: u32, a: u32, b: u32, c: u32, d: u32, e: u32,
    lo: u32, hi: u32, ready: u32, other_lo: u32, other_hi: u32, available: u32,
) -> u32 {
    let at = address(lo, hi);
    let other = address(other_lo, other_hi);
    match slot {
        5 => OK,
        7 => caps(head, row, get(row + DEVICE_TYPE), at, ready, false),
        8 | 133 if a != 0 => INVALID,
        8 => display9(head, row, false, at, ready, 0, 0),
        9 => creation_parameters(head, row, at, ready),
        10 => set_view(head, row, 5, c, d, e, a, b),
        11 => {
            // Emit a move only when the system cursor has to move. The optional
            // observation is (known, x, y). The destination is a caller-owned POINT.
            if c > 1 || !valid_surfaces(head, row) {
                return INVALID;
            }
            if get(row + CURSOR) == 0 || (c != 0 && a == d && b == e) || at == 0 {
                return OK;
            }
            let status = check(head, at, ready, 2);
            if status == OK {
                output(at, 0, a);
                output(at, 1, b);
            }
            status
        }
        12 => {
            if !valid_surfaces(head, row) {
                return INVALID;
            }
            let old = get(row + SHOWN);
            put(row + SHOWN, u32::from(a != 0 && get(row + CURSOR) != 0));
            old
        }
        14 | 18 | 38 | 40 => get_view(head, row, slot, a, b, at, ready),
        15 => 1,
        17 | 121 => present9(head, row),
        20 => {
            put(row + DIALOG, u32::from(a != 0));
            OK
        }
        21 | 22 => {
            if at == 0 {
                return OK;
            }
            let status = check(head, at, ready, 384);
            if status != OK {
                return status;
            }
            if slot == 21 {
                copy_nonoverlapping(at as *const u8, word(row + RAMP).cast::<u8>(), 1536);
                put(row + GAMMA_SET, 1);
            } else {
                answer(at, row + RAMP, 384);
            }
            OK
        }
        37 if a >= 4 => INVALID,
        37 => set_view(head, row, a, b, c, d, 0, 0),
        39 => set_view(head, row, 4, a, b, c, 0, 0),
        41 | 42 => {
            let enter = u32::from(slot == 41);
            if get(row + SCENE) == enter {
                return INVALID;
            }
            put(row + SCENE, enter);
            OK
        }
        70 => validate9(head, row, at, ready),
        71 | 72 => palette9(head, row, slot, a, at, ready),
        73 => {
            put(row + CURRENT_PALETTE, a);
            OK
        }
        74 => scalar_out(head, at, ready, get(row + CURRENT_PALETTE)),
        QUERY => create_query(head, row, a, at, ready),
        122 => scalar_out(head, at, ready, get(row + GPU_PRIORITY)),
        123 => {
            if !(-7..=7).contains(&(a as i32)) {
                return INVALID;
            }
            put(row + GPU_PRIORITY, a);
            OK
        }
        124 => if a == 0 { OK } else { INVALID },
        125 => if a <= 65535 { OK } else { INVALID },
        126 => {
            if a > 30 {
                return INVALID;
            }
            put(row + LATENCY, if a == 0 { 3 } else { a });
            OK
        }
        127 => scalar_out(head, at, ready, get(row + LATENCY)),
        128 => if get(row + STATUS) != OK { REMOVED }
            else if get(row + OCCLUDED) != 0 && a != 0 { 0x0876_0878 }
            else { OK },
        132 => {
            let status = check_present(head, at, ready, other, available);
            if status != OK {
                return status;
            }
            if !mode_fits(at, other) {
                return INVALID;
            }
            reset9(head, row, a, b, c, at, ready)
        }
        133 => display9(head, row, true, at, ready, other, available),
        _ => device_args(head, id, slot, a, b, c, lo, hi, ready, available),
    }
}

// Reduce by exact binary multiples of a period. A rounded quotient times the period
// loses the low bits near a scan-line boundary. No host remainder function is needed.
#[no_mangle]
pub unsafe extern "C" fn raster9(
    head: u32, id: u32, chain: u32, now: f64, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let rate = get(row + SCREEN + 2);
    if chain != 0 || !now.is_finite() || rate == 0 {
        return INVALID;
    }
    let period = 1000.0 / f64::from(rate);
    if !period.is_finite() || period <= 0.0 {
        return INVALID;
    }
    let at = address(lo, hi);
    let status = check(head, at, ready, 2);
    if status != OK {
        return status;
    }
    let visible = f64::from(get(row + SCREEN + 1));
    // Both conversions truncate nonnegative values bounded by the scan height.
    let rounded = (visible / (480.0 / 525.0) + 0.5) as u64 as f64;
    let total = rounded.max(visible + 1.0);
    let mut time = now.abs();
    let mut step = period;
    while step <= time * 0.5 {
        step *= 2.0;
    }
    while step >= period {
        if time >= step {
            time -= step;
        }
        step *= 0.5;
    }
    if now < 0.0 && time != 0.0 {
        time = period - time;
    }
    let line = (time / period * total).min(total - 1.0) as u64 as f64;
    output(at, 0, u32::from(line >= visible));
    output(at, 1, if line >= visible { 0 } else { line as u32 });
    OK
}

#[no_mangle]
pub unsafe extern "C" fn chain9(
    head: u32, id: u32, number: u32, slot: u32, index: u32, lo: u32, hi: u32, ready: u32,
    other_lo: u32, other_hi: u32, available: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    if get(row + VERSION) != 9 { return INVALID; }
    if number != get(row + CHAIN) || !valid_surfaces(head, row)
        || (slot >= 10 && get(row + EX) == 0) {
        return INVALID;
    }
    let at = address(lo, hi);
    match slot {
        1 | 2 | 8 => object(head, id, number, if slot == 8 { 3 } else { slot },
            lo, hi, ready, 0, 0, 0),
        3 => present9(head, row),
        5 if index >= get(row + PARAMETERS + 3) || at == 0 => INVALID,
        5 => get_view(head, row, 18, 0, index, at, ready),
        7 => display9(head, row, false, at, ready, 0, 0),
        9 => {
            let status = check_bytes(head, at, ready, PP_BYTES);
            if status == OK {
                let p = row + PARAMETERS;
                answer(at, p, 7);
                pointer(at + u64::from(PP_TAIL * 4 - POINTER), get(p + 7) as i32 as i64 as u64);
                answer(at + u64::from(PP_TAIL * 4), p + 8, 6);
            }
            status
        }
        10 => scalar_out(head, at, ready, get(object_row(head, number) + DETAIL)),
        11 => INVALID,
        12 => display9(head, row, true, at, ready, address(other_lo, other_hi), available),
        _ => UNSUPPORTED,
    }
}

// All standalone surfaces answer GetContainer. Only implicit surfaces can also
// reach the descriptor path here before their storage is attached.
unsafe fn surface_call(
    head: u32, row: u32, entry: u32, slot: u32, at: u64, ready: u32,
) -> u32 {
    if !valid_surfaces(head, row) {
        return INVALID;
    }
    match slot {
        7..=9 => OK,
        10 => SURFACE,
        11 => {
            let status = check(head, at, ready, 1);
            if status != OK {
                return status;
            }
            if get(row + VERSION) != 8 && get(entry + IMPLICIT) != 0
                && get(entry + DETAIL + 2) == 1 {
                let chain = get(row + CHAIN);
                take(row, object_row(head, chain));
                output(at, 0, chain);
            } else {
                add_ref(row);
                output(at, 0, get(row));
            }
            OK
        }
        12 if at == 0 => OK,
        12 => {
            let status = check(head, at, ready, 8);
            if status == OK {
                output(at, 0, get(entry + FORMAT));
                output(at, 1, SURFACE);
                output(at, 2, get(entry + DETAIL + 2));
                output(at, 3, 0);
                output(at, 4, 0);
                output(at, 5, 0);
                output(at, 6, get(entry + DETAIL));
                output(at, 7, get(entry + DETAIL + 1));
            }
            status
        }
        13 if get(entry + DETAIL + 3) == 0 => INVALID,
        14 => INVALID,
        _ => UNSUPPORTED,
    }
}

// Storage for implicit surfaces can arrive after their identity has been published.
// Attach it to that same number. The descriptor and one lock fit exactly one page.
#[no_mangle]
pub unsafe extern "C" fn backing9(
    head: u32, id: u32, number: u32, lo: u32, hi: u32, capacity: u32, resident: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let entry = object_row(head, number);
    if !object_valid(head, row, number, false) || get(entry + KIND) != SURFACE
        || get(entry + LENGTH) != 0 || !valid_surfaces(head, row) {
        return INVALID;
    }
    let w = get(entry + DETAIL);
    let h = get(entry + DETAIL + 1);
    let usage = get(entry + DETAIL + 2);
    let options = get(entry + DETAIL + 3) * LOCKABLE;
    let format = get(entry + FORMAT);
    let slot = 27 + usage;
    if !valid_spec(head, slot, w, h, 1, 1, usage, format, 0, options, row) {
        return INVALID;
    }
    let size = storage_size(SURFACE, w, h, 1, 1, format, options);
    if size == 0 || get(objects(head) + RANGES) == OBJECTS {
        return OUT_OF_MEMORY;
    }
    let at = address(lo, hi);
    if (at == 0 && capacity != 0) || (at != 0 && check_bytes(head, at, size, size) != OK) {
        return INVALID;
    }
    if capacity < size || resident < size {
        return NEED_BYTES | size;
    }
    let map = objects(head) + PAGE_MAP;
    let mut page = 0;
    while page < PAGES && get(map + page) != 0 {
        page += 1;
    }
    if page == PAGES {
        return OUT_OF_MEMORY;
    }
    put(map + page, number);
    put(entry + PAGE, page);
    put(entry + LENGTH, PAGE_WORDS);
    attach_payload(head, entry, lo, hi, size, slot, w, h, 1, 1, usage, options);
    OK
}

const _: () = assert!(META + REGION + LOCK_WORDS == PAGE_WORDS);

// The display owner supplies its ordered (width, height, refresh) triples. The
// empty initial table leaves fullscreen refusal to the original reset argument.
#[no_mangle]
pub unsafe extern "C" fn modes9(
    head: u32, lo: u32, hi: u32, count: u32, ready: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    if count == 0 || count > MODE_LIMIT {
        return INVALID;
    }
    let at = address(lo, hi);
    let status = check(head, at, ready, count * 3);
    if status != OK {
        return status;
    }
    for i in 0..count * 3 {
        if input(at, i) == 0 {
            return INVALID;
        }
    }
    let modes = objects(head) + MODES;
    copy_nonoverlapping(at as *const u8, word(modes + 1).cast::<u8>(), count as usize * 12);
    put(modes, count);
    OK
}

unsafe fn unlisted(head: u32, at: u64, tail: u32) -> bool {
    let modes = objects(head) + MODES;
    if input(at, tail) != 0 || get(modes) == 0 {
        return false;
    }
    for i in 0..get(modes) {
        let mode = modes + 1 + i * 3;
        if input(at, 0) == get(mode) && input(at, 1) == get(mode + 1) {
            return false;
        }
    }
    true
}

// D3D8 has a separate token space per device. The block row's public count is
// unused in this version and holds the token. Its internal generation still advances.
fn render8(state: u32) -> bool {
    state <= 173 && (pixel9(state) || vertex9(state)
        || matches!(state, 10 | 30 | 40 | 47 | 153 | 164 | 165))
}

fn transform_type8(key: u32) -> bool {
    matches!(key, 2 | 3 | 16..=23 | 256..=511)
}

unsafe fn valid_keys8(state: u32, live: bool) -> bool {
    for k in 0..get(state + TRANSFORMS) {
        if !transform_type8(get(state + TRANSFORMS + 1 + k * MATRIX_ROW)) {
            return false;
        }
    }
    for k in 0..get(state + LIGHTS) {
        let light = state + LIGHTS + 1 + k * LIGHT_ROW;
        let defined = get(light + DEFINED);
        if defined > 3 || (live && defined != 1) || !matches!(get(light + ENABLED), 0 | 128) {
            return false;
        }
    }
    true
}

unsafe fn valid_mask8(record: u32) -> bool {
    let saved = record + MASK;
    if !valid_keys8(saved, false) { return false; }
    if named(record, PIXEL8) {
        let ps = get(saved + PIXEL8);
        if ps != 0 && ps & 1 == 0 { return false; }
    }
    for group in 0..MASK {
        let mut bits = get(record + group);
        while bits != 0 {
            let cell = group * 32 + bits.trailing_zeros();
            bits &= bits - 1;
            let known = if cell < STAGES {
                render8(cell)
            } else if cell < SAMPLERS {
                stage8((cell - STAGES) % STAGE_WIDTH)
            } else {
                (VERTEX8..=BASE8).contains(&cell) || (VIEWPORT..SCISSOR).contains(&cell)
                    || (MATERIAL..CLIP_STATUS).contains(&cell)
                    || (OFFSETS..VS_F + 256 * 4).contains(&cell)
                    || (PS_F..PS_F + 32).contains(&cell) || (INDICES..TEXTURES + 8).contains(&cell)
            };
            if !known { return false; }
        }
    }
    true
}

fn stage8(state: u32) -> bool {
    matches!(state, 1..=11 | 13..=28)
}

unsafe fn defaults8(row: u32) {
    let live = row + LIVE;
    put(row + PLANES8, 0);
    put(live + 153, get(row + SOFTWARE));
    put(live + 164, 1f32.to_bits());
    clear(live + VERTEX8, 3);
    for stage in 0..8 {
        let s = live + STAGES + stage * STAGE_WIDTH;
        put(s + 13, 1);
        put(s + 14, 1);
        put(s + 16, 1);
        put(s + 17, 1);
        put(s + 21, 1);
        put(s + 25, 1);
    }
}

unsafe fn predefined8(record: u32, kind: u32, row: u32) {
    let pixel = kind != 3;
    let vertex = kind != 2;
    let all = kind == 1;
    clear(record, MASK);
    for state in 0..=173 {
        if state != 165 && ((all && render8(state))
            || (pixel && (pixel9(state) || matches!(state, 10 | 40 | 47)))
            || (vertex && (vertex9(state) || state == 164))) {
            include(record, state);
        }
    }
    let live = row + LIVE;
    save_table(live, record + MASK, TRANSFORMS, MATRIX_ROW, all);
    save_table(live, record + MASK, LIGHTS, LIGHT_ROW, vertex);
    if pixel {
        include(record, PIXEL8);
        for cell in PS_F..PS_F + 8 * 4 {
            include(record, cell);
        }
        for stage in 0..8 {
            for state in 1..=28 {
                if stage8(state) {
                    include(record, STAGES + stage * STAGE_WIDTH + state);
                }
            }
        }
    }
    if vertex {
        include(record, VERTEX8);
        for cell in VS_F..VS_F + get(row + VS_LIMIT) * 4 {
            include(record, cell);
        }
        for cell in MATERIAL..PLANES {
            include(record, cell);
        }
    }
    if all {
        include(record, BASE8);
        for cell in INDICES..TEXTURES + 8 {
            include(record, cell);
        }
        for cell in OFFSETS..VS_F {
            include(record, cell);
        }
        for cell in VIEWPORT..SCISSOR {
            include(record, cell);
        }
        for index in 0..32 {
            if get(row + PLANES8) & (1 << index) != 0 {
                for i in 0..4 {
                    include(record, PLANES + index * 4 + i);
                }
            }
        }
    }
}

unsafe fn replay_block(head: u32, row: u32, record: u32, capture: bool) -> u32 {
    let live = row + LIVE;
    let saved = record + MASK;
    let eight = get(row + VERSION) == 8;
    if get(row + RECORDING) != 0 || !valid_live(head, row) || !valid_saved(head, row, record) {
        return INVALID;
    }
    if capture {
        transfer(head, record, live, saved, CAPTURE);
        capture_table(live, saved, TRANSFORMS, MATRIX_ROW, eight);
        capture_table(live, saved, LIGHTS, LIGHT_ROW, eight);
    } else {
        if !room(live, saved, TRANSFORMS, MATRIX_ROW, MATRIX_LIMIT)
            || !room(live, saved, LIGHTS, LIGHT_ROW, LIGHT_LIMIT) {
            return OUT_OF_MEMORY;
        }
        transfer(head, record, saved, live, APPLY);
        apply_table(live, saved, TRANSFORMS, MATRIX_ROW);
        apply_table(live, saved, LIGHTS, LIGHT_ROW);
        if eight {
            let mut planes = get(row + PLANES8);
            for index in 0..32 {
                if named(record, PLANES + index * 4) {
                    planes |= 1 << index;
                }
            }
            put(row + PLANES8, planes);
        }
    }
    OK
}

unsafe fn block8(head: u32, row: u32, slot: u32, handle: u32) -> u32 {
    if handle == 0 {
        return if slot == 54 && get(row + RECORDING) == 0 { OK } else { INVALID };
    }
    for i in 0..capacity(head, true) {
        let block = first(head, true) + i * BLOCK_WORDS;
        if get(block + ACTIVE) != 1 || get(block + OWNER) != get(row)
            || get(block + REFS) != handle {
            continue;
        }
        let record = block + SAVED;
        if !valid_record(record) || find(head, get(block), true, false) != Some(block) {
            return INVALID;
        }
        if slot != 56 {
            return replay_block(head, row, record, slot == 55);
        }
        if !valid_saved(head, row, record) {
            return INVALID;
        }
        unbind_saved(head, record);
        put(block + ACTIVE, 0);
        return OK;
    }
    INVALID
}

unsafe fn parameters8(at: u64) -> bool {
    let effect = input(at, 5);
    (1..=4).contains(&effect) && input(at, 3) <= (if effect >= 3 { 1 } else { 3 })
        && matches!(input(at, 12), 0 | 1 | 0x8000_0000)
}

// Fixed 13-word structure at both widths in the D3D8 seam. Only count is written back.
#[no_mangle]
pub unsafe extern "C" fn create8(
    head: u32, adapter: u32, ty: u32, focus: u32, flags: u32, width: u32, height: u32,
    lo: u32, hi: u32, ready: u32, out_lo: u32, out_hi: u32, available: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let at = address(lo, hi);
    let out = address(out_lo, out_hi);
    let p = check(head, at, ready, 13);
    let dest = check(head, out, available, 1);
    if p == INVALID || dest == INVALID || overlaps(at, 52, out, 4) {
        return INVALID;
    }
    if p != OK { return p; }
    if dest != OK { return dest; }
    let w = if input(at, 0) == 0 { width } else { input(at, 0) };
    let h = if input(at, 1) == 0 { height } else { input(at, 1) };
    if w == 0 || h == 0 || !parameters8(at) {
        output(out, 0, 0);
        return INVALID;
    }
    let depth = input(at, 8);
    if !free_objects(head, 1 + input(at, 3).max(1) + u32::from(depth != 0)) {
        return OUT_OF_MEMORY;
    }
    let Some(row) = claim(head, false) else { return OUT_OF_MEMORY };
    let root = objects(head);
    init_device(head, row, depth, f32::from_bits(get(root + ROOT_POINT)), w, h,
        get(root + ROOT_PLANES), flags, 0, 0, get(root + ROOT_VS).min(0x101),
        get(root + ROOT_PS).min(0x104));
    put(row + VERSION, 8);
    put(row + ADAPTER8, adapter);
    put(row + DEVICE_TYPE, ty);
    put(row + FOCUS, focus);
    put(row + NEXT_SHADER8, 3);
    put(row + NEXT_BLOCK8, 1);
    defaults8(row);
    adopt_surfaces(head, row, at, w, h, 0);
    output(out, 0, get(row));
    OK
}

unsafe fn reset8(
    head: u32, row: u32, width: u32, height: u32, refused: u32, at: u64, ready: u32,
) -> u32 {
    let status = check(head, at, ready, 13);
    if status != OK { return status; }
    if refused > 1 || !valid_live(head, row) || !valid_surfaces(head, row)
        || (get(row + RECORDING) != 0 && !valid_saved(head, row, row + PENDING)) {
        return INVALID;
    }
    let lost = get(row + STATUS) == LOST;
    if refused != 0 || unlisted(head, at, 7) {
        if !lost { put(row + STATUS, NOT_RESET); }
        return INVALID;
    }
    if lost { return LOST; }
    let w = if input(at, 0) == 0 { width } else { input(at, 0) };
    let h = if input(at, 1) == 0 { height } else { input(at, 1) };
    if w == 0 || h == 0 || !parameters8(at) {
        return INVALID;
    }
    let mut held = false;
    for i in 0..OBJECTS {
        let entry = objects(head) + i * OBJECT_WORDS;
        if get(entry + OWNER) == get(row) && get(entry + ACTIVE) != 0 {
            if !object_valid(head, row, get(entry), false)
                || object_row(head, get(entry)) != entry {
                return INVALID;
            }
            held |= get(entry + POOL) == 0 && get(entry + REFS) != 0;
        }
    }
    if held {
        put(row + STATUS, NOT_RESET);
        return LOST;
    }
    if !free_objects(head, input(at, 3).max(1) + u32::from(input(at, 8) != 0)) {
        put(row + STATUS, NOT_RESET);
        return OUT_OF_MEMORY;
    }
    drop_views(head, row);
    detach_surfaces(head, row);
    unbind(head, row + LIVE, ALL_BINDINGS);
    defaults9(row + LIVE, input(at, 8), f32::from_bits(get(row + POINT)), w, h);
    defaults8(row);
    put(row + SCENE, 0);
    put(row + STATUS, OK);
    adopt_surfaces(head, row, at, w, h, 0);
    OK
}

// Only the three usage bits in the D3D8 validity table select a row. In
// particular, bit 0x400 does not request the D3D9 hidden mip chain.
unsafe fn supports8(head: u32, kind: u32, format: u32, usage: u32, pool: u32) -> bool {
    if !matches!(kind, SURFACE | TEXTURE | VOLUME | CUBE) || pool > 3 || unit(format) == 0
        || usage & 8 != 0 {
        return false;
    }
    let video = matches!(format, 0x3259_5559 | 0x5956_5955);
    let z = depth_format(format);
    let dynamic = usage & DYNAMIC != 0;
    let target = usage & 3;
    if kind == VOLUME {
        return !z && (pool == 3 || (!video && !compressed(format)))
            && usage & (AUTOGEN | 3) == 0 && (!dynamic || matches!(pool, 0 | 2));
    }
    if video {
        return usage == 0 && (pool == 3 || (pool == 2 && kind == SURFACE));
    }
    if matches!(format, INTZ | NULL_FORMAT) || target == 3
        || (dynamic && !matches!(pool, 0 | 2)) {
        return false;
    }
    let formats = get(objects(head) + FORMATS);
    if kind == SURFACE {
        if target == 0 {
            return pool != 1 && (!z || formats & DEPTH_PLAIN != 0);
        }
        return pool == 0 && !compressed(format) && !signed_format(format) && z == (target == 2);
    }
    let bit = if kind == TEXTURE { DEPTH_2D } else { DEPTH_CUBE };
    (!z || (pool == 0 && formats & bit != 0))
        && (target == 0 || (pool == 0 && !dynamic && z == (target == 2)))
}

#[no_mangle]
pub unsafe extern "C" fn adapter8(
    head: u32, id: u32, slot: u32, adapter: u32, a: u32, b: u32, c: u32, d: u32,
    lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let row = if id == 0 { 0 } else {
        let Some(row) = find(head, id, false, false) else { return INVALID };
        if get(row + VERSION) != 8 { return INVALID; }
        row
    };
    let at = address(lo, hi);
    let count = get(objects(head) + MODES);
    match slot {
        3 => OK,
        4 => 1,
        5 if adapter != 0 => INVALID,
        5 => identifier(head, a, at, ready, true),
        6 => 2 * count,
        7 if a >= 2 * count => INVALID,
        7 => {
            let second = a >= count;
            adapter9(head, 0, 7, 0, if second { 23 } else { 22 },
                if second { a - count } else { a }, 0, 0, lo, hi, ready)
        }
        8 if row == 0 => INVALID,
        8 => display9(head, row, false, at, ready, 0, 0),
        9 => {
            if (matches!(a, 22 | 23) || (a == 24 && c != 0))
                && (a == b || (a == 22 && b == 21) || (a == 24 && b == 25)) {
                OK
            } else { UNAVAILABLE }
        }
        10 if a == 0 => INVALID,
        10 if !(22..=24).contains(&a) => UNAVAILABLE,
        10 if matches!(c, VERTEX_BUFFER | INDEX_BUFFER) => INVALID,
        10 => if supports8(head, c, d, b, 0) { OK } else { UNAVAILABLE },
        11 => if a == 0 { OK } else { UNAVAILABLE },
        12 => if unit(a) != 0 && a != NULL_FORMAT && !depth_format(a)
            && depth_format(b) && b != INTZ { OK } else { UNAVAILABLE },
        13 => caps(head, row, 1, at, ready, true),
        14 => if adapter == 0 { 0x10001 } else { 0 },
        _ => UNSUPPORTED,
    }
}

// Both views must survive validation before either old hold is released.
unsafe fn targets8(
    head: u32, row: u32, colour: u32, face: u32, level: u32, depth: u32, df: u32, dl: u32,
) -> u32 {
    if !valid_surfaces(head, row) || !view_fits(head, row, 4, depth, df, dl)
        || (colour == 0 && face | level != 0)
        || (colour != 0 && !view_fits(head, row, 0, colour, face, level)) {
        return INVALID;
    }
    let at = row + TARGETS;
    let target = if colour == 0 { get(at) } else { colour };
    let mip = if colour == 0 { get(at + 2) } else { level };
    let entry = object_row(head, target);
    let w = view_size(head, entry, mip, 0);
    let h = view_size(head, entry, mip, 1);
    if depth != 0 {
        let z = object_row(head, depth);
        if view_size(head, z, dl, 0) < w || view_size(head, z, dl, 1) < h {
            return INVALID;
        }
    }
    if colour != 0 {
        rebind(head, get(at), colour);
        put(at, colour);
        put(at + 1, face);
        put(at + 2, level);
    }
    rebind(head, get(row + Z_BUFFER), depth);
    put(row + Z_BUFFER, depth);
    put(row + Z_BUFFER + 1, df);
    put(row + Z_BUFFER + 2, dl);
    whole_target(row, w, h, false);
    OK
}

unsafe fn source8(
    head: u32, row: u32, cell: u32, scalar: u32, at: u64, ready: u32, other: u64, available: u32,
) -> u32 {
    let first = check(head, at, ready, 1);
    let second = if other == 0 { OK } else { check(head, other, available, 1) };
    if first == INVALID || second == INVALID || (other != 0 && overlaps(at, 4, other, 4)) {
        return INVALID;
    }
    if first != OK { return first; }
    if second != OK { return second; }
    let status = hand_out(head, row, cell, at, ready);
    if status == OK && other != 0 {
        output(other, 0, get(row + LIVE + scalar));
    }
    status
}

#[no_mangle]
pub unsafe extern "C" fn state8(
    head: u32, id: u32, slot: u32, a: u32, b: u32, c: u32, d: u32, e: u32, f: u32,
    lo: u32, hi: u32, ready: u32, other_lo: u32, other_hi: u32, available: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, slot == 2) else { return INVALID };
    if get(row + VERSION) != 8 { return INVALID; }
    let at = address(lo, hi);
    let other = address(other_lo, other_hi);
    match slot {
        1 => add_ref(row),
        2 => if can_release(head, row, 0) { device_release(head, row) } else { INVALID },
        3 => get(row + STATUS),
        4 => available_texture_mem(head, row),
        7 => caps(head, row, 1, at, ready, true),
        8 => display9(head, row, false, at, ready, 0, 0),
        9 => {
            let status = check(head, at, ready, 4);
            if status == OK {
                output(at, 0, get(row + ADAPTER8));
                output(at, 1, get(row + DEVICE_TYPE));
                output(at, 2, get(row + FOCUS));
                output(at, 3, get(row + BEHAVIOUR));
            }
            status
        }
        13 => additional8(head, row, a, b, at, ready, other, available),
        14 => reset8(head, row, a, b, c, at, ready),
        15 => present9(head, row),
        16 => get_view(head, row, 18, 0, a, at, ready),
        29 => update_texture(head, id, a, b, ready, available),
        30 if get(row + FEATURES) & 16 != 0 => INVALID,
        31 => targets8(head, row, a, b, c, d, e, f),
        32 | 33 => get_view(head, row, if slot == 32 { 38 } else { 40 }, 0, 0, at, ready),
        36 => clear8(head, row, a, b, c, d, e, at, ready, other, available),
        37..=39 if !transform_type8(a) => INVALID,
        37..=39 => transform9(head, row, slot + 7, a, at, ready),
        40 | 41 => structure9(head, row, slot + 7, VIEWPORT, 6, at, ready),
        42 | 43 => structure9(head, row, slot + 7, MATERIAL, 17, at, ready),
        44..=47 => light9(head, row, slot + 7, a, b, at, ready),
        48 | 49 => {
            if a >= 32 { return INVALID; }
            let status = structure9(head, row, slot + 7, PLANES + a * 4, 4, at, ready);
            if status == OK && slot == 48 && get(row + RECORDING) == 0 {
                put(row + PLANES8, get(row + PLANES8) | (1 << a));
            }
            status
        }
        50 | 51 if !render8(a) => INVALID,
        50 => set(row, a, b),
        51 => read_state(head, row, a, at, ready),
        52 => begin(row),
        53 => finish9(head, row, 0, at, ready),
        54..=56 => block8(head, row, slot, a),
        57 if !(1..=3).contains(&a) => INVALID,
        57 => finish9(head, row, a, at, ready),
        58 | 59 => structure9(head, row, slot + 4, CLIP_STATUS, 2, at, ready),
        60..=63 if a >= 8 => INVALID,
        60 => hand_out(head, row, TEXTURES + a, at, ready),
        61 => bind(head, row, TEXTURES + a, b),
        62 | 63 if !stage8(b) => INVALID,
        62 => read_state(head, row, STAGES + a * STAGE_WIDTH + b, at, ready),
        63 => set(row, STAGES + a * STAGE_WIDTH + b, c),
        64 => validate9(head, row, at, ready),
        65 => if a < 4 { 0x8000_4005 } else { 1 },
        74 => process8(head, row, a, b, c, d, e, ready, available),
        76..=78 | 88..=90 => shader_state8(head, row, slot, a, at, ready),
        79 | 80 => constants9(head, row, slot + 15, a, b, at, ready),
        91 | 92 => constants9(head, row, slot + 18, a, b, at, ready),
        81 | 82 | 93 => shader_bytes8(head, row, slot, a, at, ready, other, available),
        83 => stream9(head, row, a, b, 0, c),
        84 if a >= STREAMS => INVALID,
        84 => source8(head, row, SOURCES + a, STRIDES + a, at, ready, other, available),
        85 => {
            let status = bind(head, row, INDICES, a);
            if status != OK { return status; }
            set(row, BASE8, b)
        }
        86 => source8(head, row, INDICES, BASE8, at, ready, other, available),
        5 if get(row + FEATURES) & 16 == 0 => UNSUPPORTED,
        5 | 10..=12 | 18 | 19 | 34 | 35 | 66..=69 => {
            let shared = if slot <= 12 { slot } else if slot <= 19 { slot + 3 }
                else if slot <= 35 { slot + 7 } else { slot + 5 };
            state_slots(head, id, row, shared, a, b, c, d, e, lo, hi, ready, 0, 0, 0)
        }
        _ => UNSUPPORTED,
    }
}

// The low 17 bits select loaded input registers. Bit 17 marks a layout the
// fixed stage can read. The high word counts tokens through END, including payloads.
unsafe fn declaration8(
    at: u64, words: u32, fixed: bool, dest: u64, constants: u32, wanted: u32,
) -> u64 {
    let mut stream = STREAMS;
    let mut offset = 0;
    let mut loaded = 0u32;
    let mut layout = true;
    let mut i = 0;
    while i < words {
        let token = input(at, i);
        i += 1;
        if token == u32::MAX {
            if wanted < 17 { return 0; }
            let coords = (loaded >> 7) & 255;
            layout &= loaded & 1 != 0 && coords & (coords + 1) == 0;
            if dest != 0 {
                let end = loaded.count_ones() * 2;
                output(dest, end, 0xff);
                output(dest, end + 1, 17);
            }
            return (u64::from(i) << 32) | u64::from(loaded | (u32::from(layout) << 17));
        }
        let skip = token & 0x1000_0000 != 0;
        match token >> 29 {
            0 => {}
            1 if !skip => {
                stream = token & 15;
                offset = 0;
            }
            2 if stream < STREAMS => {
                let ty = (token >> 16) & 15;
                if skip {
                    offset += ty * 4;
                    continue;
                }
                let register = token & 31;
                if ty > 7 || register > 16 || loaded & (1 << register) != 0
                    || (fixed && register == 3 && ty != 2) {
                    return 0;
                }
                layout &= match register {
                    0 => matches!(ty, 2 | 3),
                    3 => ty == 2,
                    4 => ty == 0,
                    5 | 6 => ty <= 4,
                    7..=14 => ty <= 3,
                    _ => false,
                };
                if offset > 65535 { return 0; }
                if wanted == register {
                    let width = if ty <= 3 && register != 5 && register != 6 { ty + 1 } else { 1 };
                    return u64::from((offset << 16) | (stream << 8) | width);
                }
                if dest != 0 {
                    let usage = if register <= 4 { register } else if register <= 6 { 10 }
                        else if register <= 14 { 5 } else { (register - 15) * 3 };
                    let index = if register <= 4 { 0 } else if register <= 6 { register - 5 }
                        else if register <= 14 { register - 7 } else { 1 };
                    let k = loaded.count_ones() * 2;
                    output(dest, k, stream | (offset << 16));
                    output(dest, k + 1, ty | (usage << 16) | (index << 24));
                }
                loaded |= 1 << register;
                offset += if ty <= 3 { (ty + 1) * 4 } else if ty == 7 { 8 } else { 4 };
            }
            4 => {
                let count = ((token >> 25) & 15) * 4;
                if count >= words - i { return 0; }
                if constants != 0 {
                    let start = (token & 127) * 4;
                    for k in 0..count {
                        put(constants + start + k, input(at, i + k));
                    }
                }
                i += count;
            }
            5 => i += (token >> 24) & 31,
            _ => return 0,
        }
    }
    0
}

// Handle payloads use the device's page pool and die at Delete, independently
// of recordings. A saved handle can outlive the declaration it used to name.
unsafe fn shader8(head: u32, row: u32, kind: u32, handle: u32) -> u32 {
    if handle & 1 == 0 { return 0; }
    let table = objects(head);
    for i in 0..OBJECTS {
        let entry = table + i * OBJECT_WORDS;
        if get(entry + ACTIVE) != 1 || get(entry + OWNER) != get(row)
            || get(entry + KIND) != kind || get(entry + FORMAT) != handle {
            continue;
        }
        if object_row(head, get(entry)) != entry || !object_valid(head, row, get(entry), false) {
            return 0;
        }
        for page in 0..get(entry + LENGTH).div_ceil(PAGE_WORDS) {
            if get(table + PAGE_MAP + get(entry + PAGE) + page) != get(entry) {
                return 0;
            }
        }
        let at = u64::from(body(head, entry)) * 4;
        let decl = get(entry + DETAIL);
        let len = get(entry + LENGTH) - decl;
        let parsed = declaration8(at, decl, len == 0, 0, 0, 17);
        let code = at + u64::from(decl) * 4;
        let ty = if kind == VS8 { VERTEX_SHADER } else { PIXEL_SHADER };
        if (parsed >> 32) as u32 != decl || parsed as u32 != get(entry + DETAIL + 1)
            || (len != 0 && (function_length(code, len) != len
                || !valid_shader(row, ty, code, len, parsed as u32))) {
            return 0;
        }
        return entry;
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn program8(
    head: u32, id: u32, slot: u32, words: u32, lo: u32, hi: u32, ready: u32,
    tokens: u32, code_lo: u32, code_hi: u32, available: u32,
    out_lo: u32, out_hi: u32, writable: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    if get(row + VERSION) != 8 { return INVALID; }
    if !matches!(slot, VS8 | PS8) { return UNSUPPORTED; }
    let at = address(lo, hi);
    let code = address(code_lo, code_hi);
    let out = address(out_lo, out_hi);
    if words > 4096 || tokens > SHADER_LIMIT || (words == 0) != (at == 0)
        || (tokens == 0) != (code == 0) || (slot == VS8) != (words != 0)
        || (slot == PS8 && tokens == 0) {
        return INVALID;
    }
    let one = if words == 0 { OK } else { check(head, at, ready, words) };
    let two = if tokens == 0 { OK } else { check(head, code, available, tokens) };
    let three = check(head, out, writable, 1);
    if one == INVALID || two == INVALID || three == INVALID
        || overlaps(at, words * 4, code, tokens * 4)
        || overlaps(at, words * 4, out, 4) || overlaps(code, tokens * 4, out, 4) {
        return INVALID;
    }
    if one != OK { return one; }
    if two != OK { return two; }
    if three != OK { return three; }
    let parsed = declaration8(at, words, tokens == 0, 0, 0, 17);
    let decl = (parsed >> 32) as u32;
    let len = if tokens == 0 { 0 } else { function_length(code, tokens) };
    let kind = if slot == VS8 { VERTEX_SHADER } else { PIXEL_SHADER };
    if (words != 0 && decl == 0) || (tokens != 0
        && (len == 0 || !valid_shader(row, kind, code, len, parsed as u32))) {
        return INVALID;
    }
    let handle = get(row + NEXT_SHADER8);
    if handle == 1 { return OUT_OF_MEMORY; }
    let entry = reserve(head, row, slot, 1, decl + len, true);
    if entry == 0 { return OUT_OF_MEMORY; }
    let dst = body(head, entry);
    if decl != 0 {
        copy_nonoverlapping(at as *const u8, word(dst).cast(), decl as usize * 4);
    }
    if len != 0 {
        copy_nonoverlapping(code as *const u8, word(dst + decl).cast(), len as usize * 4);
    }
    put(entry + DETAIL, decl);
    put(entry + DETAIL + 1, parsed as u32);
    put(entry + FORMAT, handle);
    put(row + NEXT_SHADER8, handle.wrapping_add(2));
    output(out, 0, handle);
    OK
}

unsafe fn shader_state8(
    head: u32, row: u32, slot: u32, handle: u32, at: u64, ready: u32,
) -> u32 {
    let vertex = slot < PS8;
    let cell = if vertex { VERTEX8 } else { PIXEL8 };
    if matches!(slot, 77 | 89) {
        return scalar_out(head, at, ready, get(row + LIVE + cell));
    }
    let deleting = matches!(slot, 78 | 90);
    if !deleting && (handle == 0 || (vertex && handle & 1 == 0)) {
        return set(row, cell, handle);
    }
    let entry = shader8(head, row, if vertex { VS8 } else { PS8 }, handle);
    if entry == 0 { return INVALID; }
    if deleting {
        retire(head, entry);
        if get(row + LIVE + cell) == handle {
            put(row + LIVE + cell, 0);
        }
        return OK;
    }
    if vertex && get(row + RECORDING) == 0 {
        declaration8(u64::from(body(head, entry)) * 4, get(entry + DETAIL),
            false, 0, row + LIVE + VS_F, 17);
    }
    set(row, cell, handle)
}

unsafe fn shader_bytes8(
    head: u32, row: u32, slot: u32, handle: u32, at: u64, ready: u32, data: u64, available: u32,
) -> u32 {
    let entry = shader8(head, row, if slot == 93 { PS8 } else { VS8 }, handle);
    if entry == 0 { return INVALID; }
    let decl = get(entry + DETAIL);
    let skip = if slot == 81 { 0 } else { decl };
    let words = if slot == 81 { decl } else { get(entry + LENGTH) - skip };
    let count = check(head, at, ready, 1);
    let bytes = if data == 0 { OK } else { check(head, data, available, words) };
    if count == INVALID || bytes == INVALID || (data != 0 && overlaps(at, 4, data, words * 4)) {
        return INVALID;
    }
    if count != OK { return count; }
    if data != 0 && input(at, 0) < words * 4 { return INVALID; }
    if bytes != OK { return bytes; }
    output(at, 0, words * 4);
    if data != 0 && words != 0 {
        answer(data, body(head, entry) + skip, words);
    }
    OK
}

// D3DVERTEXELEMENT9 records for the stage translator, followed by D3DDECL_END.
#[no_mangle]
pub unsafe extern "C" fn elements8(
    head: u32, id: u32, handle: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    if get(row + VERSION) != 8 { return INVALID; }
    let at = address(lo, hi);
    if handle & 1 == 0 {
        if handle & 14 == 0 || (handle >> 8) & 15 > 8 { return INVALID; }
        let words = expand_fvf(0, handle, true);
        let status = check(head, at, ready, words);
        if status == OK { expand_fvf(at, handle, true); }
        return status;
    }
    let entry = shader8(head, row, VS8, handle);
    if entry == 0 { return INVALID; }
    let inputs = get(entry + DETAIL + 1) & 0x1ffff;
    let status = check(head, at, ready, (inputs.count_ones() + 1) * 2);
    if status == OK {
        declaration8(u64::from(body(head, entry)) * 4, get(entry + DETAIL), false, at, 0, 17);
    }
    status
}

// A successful call prepares a record for the caller. It neither submits a
// draw nor lends its bytes. Zero-count UP calls don't touch bindings or output.
#[no_mangle]
pub unsafe extern "C" fn prepare8(
    head: u32, id: u32, slot: u32, ty: u32, count: u32, start: u32, min: u32, vertices: u32,
    stride: u32, format: u32, current: u32, lo: u32, hi: u32, ready: u32,
    il: u32, ih: u32, available: u32, out_lo: u32, out_hi: u32, writable: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    if get(row + VERSION) != 8 || current > 1 { return INVALID; }
    if !(70..=73).contains(&slot) { return UNSUPPORTED; }
    let up = slot >= 72;
    let indexed = slot & 1 != 0;
    if up && count == 0 { return OK; }
    let live = row + LIVE;
    let vertex = get(live + VERTEX8);
    let pixel = get(live + PIXEL8);
    if count == 0 || get(row + SCENE) == 0 || vertex & 15 == 0
        || !valid_surfaces(head, row) || !valid_live(head, row) {
        return INVALID;
    }
    let n = u64::from(count);
    let total = match ty {
        1 => n,
        2 => n * 2,
        3 => n + 1,
        4 => n * 3,
        5 | 6 => n + 2,
        _ => return INVALID,
    };
    if total > u64::from(u32::MAX) { return INVALID; }
    let stream = get(live + SOURCES);
    let indices = get(live + INDICES);
    if slot == 70 && stream == 0 { return INVALID; }
    let vs = shader8(head, row, VS8, vertex);
    let ps = shader8(head, row, PS8, pixel);
    if (vertex & 1 != 0 && vs == 0) || (pixel != 0 && ps == 0) {
        return INVALID;
    }
    let programmed = vs != 0 && get(vs + LENGTH) > get(vs + DETAIL);
    let fixed = vs != 0 && !programmed && get(vs + DETAIL + 1) & (1 << 17) != 0;
    let ignore = current == 0 && vs == 0 && ps != 0 && get(body(head, ps)) & 255 <= 3;
    let v = address(lo, hi);
    let i = address(il, ih);
    let out = address(out_lo, out_hi);
    let dest = check(head, out, writable, 24);
    if dest == INVALID { return INVALID; }
    let mut vb = 0;
    let mut ib = 0;
    if up {
        let reach = if indexed { u64::from(min) + u64::from(vertices) } else { total };
        if stride == 0 || reach == 0 || reach > u64::from(MAX_SPAN / stride) {
            return INVALID;
        }
        let length = if indexed { total * if format == 102 { 4 } else { 2 } } else { 0 };
        if length > u64::from(MAX_SPAN) { return INVALID; }
        vb = reach as u32 * stride;
        ib = length as u32;
        let one = check_bytes(head, v, ready, vb);
        let two = if indexed { check_bytes(head, i, available, ib) } else { OK };
        if one == INVALID || two == INVALID || overlaps(v, vb, out, 96)
            || (indexed && (overlaps(i, ib, out, 96) || overlaps(v, vb, i, ib))) {
            return INVALID;
        }
        if one != OK { return one; }
        if two != OK { return two; }
    }
    if dest != OK { return dest; }
    output(out, 0, slot);
    output(out, 1, ty);
    output(out, 2, total as u32);
    output(out, 3, start);
    output(out, 4, min);
    output(out, 5, vertices);
    output(out, 6, if up { 0 } else { stream });
    output(out, 7, if up { stride } else { get(live + STRIDES) });
    output(out, 8, if up || !indexed { 0 } else { indices });
    output(out, 9, if up || !indexed { 0 } else { get(live + BASE8) });
    output(out, 10, if !indexed { 0 } else if up { format } else if indices != 0 {
        get(object_row(head, indices) + FORMAT)
    } else { 0 });
    output(out, 11, if vs == 0 { vertex } else { 0 });
    output(out, 12, if programmed { vertex } else { 0 });
    output(out, 13, if ignore { 0 } else { pixel });
    output(out, 14, if fixed { vertex } else { 0 });
    output(out, 15, u32::from(up || (stream != 0 && (!indexed || indices != 0))));
    output(out, 16, if up { lo } else { 0 });
    output(out, 17, if up { hi } else { 0 });
    output(out, 18, vb);
    output(out, 19, if ib == 0 { 0 } else { il });
    output(out, 20, if ib == 0 { 0 } else { ih });
    output(out, 21, ib);
    output(out, 22, vertex);
    output(out, 23, u32::from(!programmed));
    if up {
        rebind(head, stream, 0);
        put(live + SOURCES, 0);
        put(live + STRIDES, 0);
        if indexed {
            rebind(head, indices, 0);
            put(live + INDICES, 0);
            put(live + BASE8, 0);
        }
    }
    OK
}

unsafe fn desc8(
    head: u32, entry: u32, meta: u32, level: u32, out: u64, ready: u32,
) -> u32 {
    if out == 0 { return OK; }
    let status = check(head, out, ready, 8);
    if status != OK { return status; }
    let volume = get(entry + KIND) == VOLUME;
    let format = get(entry + FORMAT);
    let at = if meta == 0 { entry + DETAIL } else { meta + WIDTH };
    let w = extent(get(at), level);
    let h = extent(get(at + 1), level);
    let d = if volume { extent(get(at + 2), level) } else { 1 };
    let usage = if meta == 0 { get(entry + DETAIL + 2) } else { get(meta + USAGE) };
    if w > MAX_SPAN / 16 || h > MAX_SPAN || unit(format) == 0 { return INVALID; }
    let size = u64::from(pitch(format, w, 0)) * u64::from(units(format, h));
    if size > u64::from(MAX_SPAN / d) { return INVALID; }
    output(out, 0, format);
    output(out, 1, 1 + u32::from(volume));
    output(out, 2, usage);
    output(out, 3, get(entry + POOL));
    output(out, 4, size as u32 * d);
    output(out, 5, if volume { w } else { 0 });
    output(out, 6, if volume { h } else { w });
    output(out, 7, if volume { d } else { h });
    OK
}

// Dirt for UpdateTexture belongs to the top of a face. Dirt for uploads belongs
// to one level, independently of whether that face has been copied.
unsafe fn descriptor_size(row: u32, kind: u32, levels: u32) -> u32 {
    let extra = get(row + VERSION) == 8 && (TEXTURE..=CUBE).contains(&kind);
    meta_words(kind, levels) + if extra { faces(kind) * levels * DIRT8 } else { 0 }
}

unsafe fn upload8(meta: u32, kind: u32, face: u32, level: u32) -> u32 {
    let levels = get(meta + LEVELS);
    meta + meta_words(kind, levels) + (face * levels + level) * DIRT8
}

unsafe fn valid_dirt8(meta: u32, kind: u32, face: u32, level: u32) -> bool {
    let at = upload8(meta, kind, face, level);
    let flags = get(at);
    if flags & 3 != 1 {
        return matches!(flags, 0 | 2 | 3 | 6 | 7);
    }
    // A scaled edge on the last texel of an odd side may meet the right edge.
    flags == 1 && kind != VOLUME && get(at + 1) <= get(at + 3)
        && get(at + 2) <= get(at + 4)
        && get(at + 3) <= extent(get(meta + WIDTH), level)
        && get(at + 4) <= extent(get(meta + HEIGHT), level)
}

unsafe fn part8(
    meta: u32, kind: u32, face: u32, level: u32, left: u32, top: u32, right: u32, bottom: u32,
) {
    let at = upload8(meta, kind, face, level);
    let old = get(at);
    if kind == VOLUME || old & 3 >= 2 {
        put(at, 2 | (old & 4));
    } else {
        put(at, 1);
        put(at + 1, if old == 0 { left } else { left.min(get(at + 1)) });
        put(at + 2, if old == 0 { top } else { top.min(get(at + 2)) });
        put(at + 3, if old == 0 { right } else { right.max(get(at + 3)) });
        put(at + 4, if old == 0 { bottom } else { bottom.max(get(at + 4)) });
    }
}

unsafe fn soil8(meta: u32, kind: u32, face: u32, level: u32, area: u64, shift: u32) {
    let at = upload8(meta, kind, face, level);
    if area == 0 || kind == VOLUME {
        put(at, 2 | (get(at) & 4));
        return;
    }
    let w = extent(get(meta + WIDTH), level);
    let h = extent(get(meta + HEIGHT), level);
    part8(meta, kind, face, level, input(area, 0) >> shift, input(area, 1) >> shift,
        outward(input(area, 2), shift, w), outward(input(area, 3), shift, h));
}

// The owner acknowledges an early send separately from consumption by a draw.
#[no_mangle]
pub unsafe extern "C" fn dirty8(
    head: u32, id: u32, number: u32, face: u32, level: u32, action: u32,
    lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    if get(row + VERSION) != 8 { return INVALID; }
    let entry = resource_entry(head, row, number);
    if entry == 0 { return INVALID; }
    let kind = get(entry + KIND);
    let meta = body(head, entry);
    if !(TEXTURE..=CUBE).contains(&kind) || !present(meta, kind, face, level) {
        return INVALID;
    }
    let first = upload8(meta, kind, 0, 0);
    let places = get(meta + LEVELS) * faces(kind);
    let at = upload8(meta, kind, face, level);
    match action {
        0 => {
            let out = address(lo, hi);
            let status = check(head, out, ready, 7);
            if status != OK { return status; }
            let mut size = 0;
            let mut next = u32::MAX;
            for place in 0..places {
                let item = first + place * DIRT8;
                if get(item) & 3 != 0 {
                    size += 1;
                    if item >= at { next = next.min(place); }
                }
            }
            output(out, 0, size);
            output(out, 1, next);
            output(out, 2, get(at));
            for k in 0..4 {
                output(out, 3 + k, if get(at) == 1 { get(at + 1 + k) } else { 0 });
            }
        }
        1 => put(at, get(at) & 3),
        2 => put(at, 0),
        3 | 4 => {
            for place in 0..places {
                let item = first + place * DIRT8;
                let old = get(item);
                put(item, if action == 3 { 0 } else if old & 3 == 3 { old }
                    else { 2 | (old & 4) });
            }
        }
        _ => return UNSUPPORTED,
    }
    OK
}

#[no_mangle]
pub unsafe extern "C" fn copy_rects8(
    head: u32, id: u32, src: u32, sf: u32, sl: u32, dst: u32, df: u32, dl: u32, count: u32,
    lo: u32, hi: u32, ready: u32, pl: u32, ph: u32, available: u32, read: u32, write: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    if get(row + VERSION) != 8 || count > MAX_SPAN / 16 { return INVALID; }
    let one = resource_entry(head, row, src);
    let other = if src == dst { one } else { resource_entry(head, row, dst) };
    if one == 0 || other == 0 { return INVALID; }
    let source = body(head, one);
    let dest = body(head, other);
    let from = get(one + KIND);
    let to = get(other + KIND);
    let format = get(one + FORMAT);
    if !matches!(from, SURFACE | TEXTURE | CUBE) || !matches!(to, SURFACE | TEXTURE | CUBE)
        || get(other + FORMAT) != format || !present(source, from, sf, sl)
        || !present(dest, to, df, dl) || get(lock_row(source, sf, sl)) != 0
        || (get(source + USAGE) | get(dest + USAGE)) & 2 != 0 {
        return INVALID;
    }
    let w = extent(get(source + WIDTH), sl);
    let h = extent(get(source + HEIGHT), sl);
    let dw = extent(get(dest + WIDTH), dl);
    let dh = extent(get(dest + HEIGHT), dl);
    let rects = address(lo, hi);
    let points = address(pl, ph);
    if count == 0 {
        if w != dw || h != dh { return INVALID; }
    } else {
        let a = check(head, rects, ready, count * 4);
        let b = check(head, points, available, count * 2);
        if a == INVALID || b == INVALID || overlaps(rects, count * 16, points, count * 8) {
            return INVALID;
        }
        if a != OK { return a; }
        if b != OK { return b; }
        for index in 0..count {
            let r = rects + u64::from(index) * 16;
            let p = points + u64::from(index) * 8;
            let x = input(p, 0);
            let y = input(p, 1);
            if !bounds(r, w, h, 1, false) || x >= dw || y >= dh
                || input(r, 2) - input(r, 0) > dw - x || input(r, 3) - input(r, 1) > dh - y {
                return INVALID;
            }
        }
    }
    // The JS path addresses compressed copies in pixel rows. It can leave the level.
    if compressed(format) { return UNSUPPORTED; }
    if src == dst {
        let span = get(source + SPAN);
        if read.min(write) < span { return NEED_BYTES | span; }
    } else {
        let status = resident_pair(source, dest, read, write);
        if status != OK { return status; }
    }
    let src_base = level_base(source, from, format, sf, sl);
    let dst_base = level_base(dest, to, format, df, dl);
    let src_pitch = pitch(format, w, get(source + OPTIONS));
    let dst_pitch = pitch(format, dw, get(dest + OPTIONS));
    let bytes = unit(format);
    for index in 0..count.max(1) {
        let r = rects + u64::from(index) * 16;
        let p = points + u64::from(index) * 8;
        let left = if count == 0 { 0 } else { input(r, 0) };
        let top = if count == 0 { 0 } else { input(r, 1) };
        let right = if count == 0 { w } else { input(r, 2) };
        let bottom = if count == 0 { h } else { input(r, 3) };
        let x = if count == 0 { 0 } else { input(p, 0) };
        let y = if count == 0 { 0 } else { input(p, 1) };
        let a = src_base + u64::from(top * src_pitch + left * bytes);
        let b = dst_base + u64::from(y * dst_pitch + x * bytes);
        let length = if count == 0 { src_pitch } else { (right - left) * bytes };
        let rows = bottom - top;
        // The seam moves a contiguous run once. For narrower rectangles each row
        // sees any writes by earlier rows, even when both views name one surface.
        if length == src_pitch && length == dst_pitch {
            core::ptr::copy(a as *const u8, b as *mut u8, (length * rows) as usize);
        } else {
            for line in 0..rows {
                let start = a + u64::from(line * src_pitch);
                let target = b + u64::from(line * dst_pitch);
                core::ptr::copy(start as *const u8, target as *mut u8, length as usize);
            }
        }
        if to != SURFACE {
            let end_x = x + right - left;
            let end_y = y + bottom - top;
            part8(dest, to, df, dl, x, y, end_x, end_y);
            let region = dirty(dest, df);
            let empty = get(region + 2) == 0;
            for axis in 0..2 {
                let low = (if axis == 0 { x } else { y }) << dl;
                let high = ((if axis == 0 { end_x } else { end_y }) << dl)
                    .min(get(dest + WIDTH + axis));
                put(region + axis, if empty { low } else { get(region + axis).min(low) });
                put(region + axis + 2, if empty { high } else { get(region + axis + 2).max(high) });
            }
            put(region + 5, 1);
        }
    }
    OK
}

// An additional chain holds its buffers independently of their public counts.
// Outstanding references and a target binding may outlive that hold.
unsafe fn children8(head: u32, row: u32, chain: u32) -> bool {
    for i in 0..get(chain + DETAIL) {
        let n = get(chain + DETAIL + 1 + i);
        let entry = object_row(head, n);
        if !object_valid(head, row, n, false) || get(entry + KIND) != SURFACE
            || get(entry + DETAIL + 2) != 1 || get(entry + IMPLICIT) != 0
            || get(entry + HELD) != 1 + u32::from(get(row + TARGETS) == n) {
            return false;
        }
        for earlier in 0..i {
            if get(chain + DETAIL + 1 + earlier) == n { return false; }
        }
    }
    true
}

unsafe fn additional8(
    head: u32, row: u32, width: u32, height: u32, at: u64, ready: u32, out: u64, size: u32,
) -> u32 {
    let source = check(head, at, ready, 13);
    let target = check(head, out, size, 1);
    if source == INVALID || target == INVALID || overlaps(at, 52, out, 4) {
        return INVALID;
    }
    if source != OK { return source; }
    if target != OK { return target; }
    let w = if input(at, 0) == 0 { width } else { input(at, 0) };
    let h = if input(at, 1) == 0 { height } else { input(at, 1) };
    if w == 0 || h == 0 || !parameters8(at) || input(at, 7) == 0
        || get(row + PARAMETERS + 8) == 0 {
        output(out, 0, 0);
        return INVALID;
    }
    let count = input(at, 3).max(1);
    if !free_objects(head, count + 1) { return OUT_OF_MEMORY; }
    let chain = reserve(head, row, CHAIN8, 0, 0, false);
    put(chain + DETAIL, count);
    for i in 0..count {
        let surface = reserve(head, row, SURFACE, 0, 0, true);
        put(surface + IMPLICIT, 0);
        put(surface + HELD, 1);
        put(surface + FORMAT, input(at, 2));
        put(surface + DETAIL, w);
        put(surface + DETAIL + 1, h);
        put(surface + DETAIL + 2, 1);
        put(surface + DETAIL + 3, input(at, 10) & 1);
        put(chain + DETAIL + 1 + i, get(surface));
    }
    output(at, 3, count);
    output(out, 0, get(chain));
    OK
}

#[no_mangle]
pub unsafe extern "C" fn chain8(
    head: u32, id: u32, number: u32, slot: u32, index: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let chain = object_row(head, number);
    if get(row + VERSION) != 8 || !object_valid(head, row, number, false)
        || get(chain + KIND) != CHAIN8 || !children8(head, row, chain) {
        return INVALID;
    }
    match slot {
        1 | 2 => object(head, id, number, slot, 0, 0, 0, 0, 0, 0),
        3 if get(row + STATUS) != OK => LOST,
        3 if get(row + FEATURES) & 16 != 0 => OK,
        4 if index >= get(chain + DETAIL) => INVALID,
        4 => {
            let buffer = get(chain + DETAIL + 1 + index);
            let status = scalar_out(head, address(lo, hi), ready, buffer);
            if status == OK { take(row, object_row(head, buffer)); }
            status
        }
        _ => UNSUPPORTED,
    }
}

// One value record containing both views, the viewport and copies of all rectangles.
// Nothing in it borrows mutable state from this device.
unsafe fn clear8(
    head: u32, row: u32, count: u32, flags: u32, colour: u32, z: u32, stencil: u32,
    rects: u64, ready: u32, out: u64, available: u32,
) -> u32 {
    let depth = get(row + Z_BUFFER);
    if flags & 7 == 0 || (flags & 6 != 0 && depth == 0)
        || (flags & 4 != 0 && get(object_row(head, depth) + FORMAT) != 75) {
        return INVALID;
    }
    if rects != 0 && count == 0 { return OK; }
    let n = if rects == 0 { 0 } else { count };
    if n > (MAX_SPAN - 68) / 16 { return INVALID; }
    let bytes = n * 16;
    let input = if n == 0 { OK } else { check_bytes(head, rects, ready, bytes) };
    let target = check_bytes(head, out, available, 68 + bytes);
    if input == INVALID || target == INVALID || overlaps(rects, bytes, out, 68 + bytes) {
        return INVALID;
    }
    if input != OK { return input; }
    if target != OK { return target; }
    output(out, 0, n);
    output(out, 1, flags);
    output(out, 2, colour);
    output(out, 3, z);
    output(out, 4, stencil);
    answer(out + 20, row + TARGETS, 3);
    answer(out + 32, row + Z_BUFFER, 3);
    answer(out + 44, row + LIVE + VIEWPORT, 6);
    if n != 0 {
        copy_nonoverlapping(rects as *const u8, (out + 68) as *mut u8, bytes as usize);
    }
    OK
}

// Byte offset, stream and component count. Register 15 asks for the vertex stride.
// The caller has already checked the declaration or bounded the FVF coordinate count.
fn member8(fvf: u32, wanted: u32) -> u32 {
    let pos = fvf & 14;
    let fourth = pos == 4 || (pos == 2 && fvf & 0x4000 != 0);
    if wanted == 0 { return if fourth { 4 } else { 3 }; }
    let mut offset = 12 + 4 * u32::from(fourth) + pos.saturating_sub(4) * 2;
    for reg in 3..7 {
        if fvf & (2 << reg) != 0 {
            let width = if reg == 3 { 3 } else { 1 };
            if reg == wanted { return (offset << 16) | width; }
            offset += width * 4;
        }
    }
    for i in 0..((fvf >> 8) & 15) {
        let width = (((fvf >> (16 + 2 * i)) + 1) & 3) + 1;
        if i + 7 == wanted { return (offset << 16) | width; }
        offset += width * 4;
    }
    if wanted == 15 { offset } else { 0 }
}

unsafe fn source_member8(head: u32, live: u32, shader: u32, reg: u32) -> u32 {
    if shader == 0 { return member8(get(live + VERTEX8), reg); }
    declaration8(u64::from(body(head, shader)) * 4, get(shader + DETAIL),
        false, 0, 0, reg) as u32
}

unsafe fn attribute8(head: u32, live: u32, field: u32, index: u32) -> u64 {
    if field == 0 { return 0; }
    let stream = (field >> 8) & 15;
    let meta = body(head, object_row(head, get(live + SOURCES + stream)));
    pair(meta) + u64::from(get(meta + CURRENT) * get(meta + WIDTH)
        + index * get(live + STRIDES + stream) + (field >> 16))
}

fn real8(bits: u32) -> f64 {
    f64::from(f32::from_bits(bits))
}

unsafe fn component8(matrix: u32, i: u32) -> f64 {
    if matrix == 0 {
        if i % 5 == 0 { 1.0 } else { 0.0 }
    } else {
        real8(get(matrix + 1 + i))
    }
}

unsafe fn product8(world: u32, view: u32, i: u32) -> f64 {
    let mut sum = 0.0;
    for k in 0..4 {
        sum += component8(world, (i & 12) + k) * component8(view, k * 4 + (i & 3));
    }
    sum
}

unsafe fn camera8(world: u32, view: u32, i: u32, x: f64, y: f64, z: f64) -> f64 {
    0.0 + (x * product8(world, view, i) + y * product8(world, view, i + 4)
        + z * product8(world, view, i + 8) + product8(world, view, i + 12))
}

unsafe fn project8(matrix: u32, i: u32, x: f64, y: f64, z: f64, w: f64) -> f64 {
    x * component8(matrix, i) + y * component8(matrix, i + 4)
        + z * component8(matrix, i + 8) + w * component8(matrix, i + 12)
}

fn channel8(value: u32, channel: u32) -> f64 {
    let shift = if channel == 3 { 24 } else { 16 - 8 * channel };
    f64::from((value >> shift) & 255) / 255.0
}

unsafe fn colour8(live: u32, field: u32, channel: u32, first: u64, second: u64) -> f64 {
    if get(live + 141) != 0 {
        let source = get(live + 145 + field);
        let addr = if source == 1 { first } else if source == 2 { second } else { 0 };
        if addr != 0 { return channel8(input(addr, 0), channel); }
    }
    let entry = if field == 1 { 2 } else if field == 2 { 1 } else { field };
    real8(get(live + MATERIAL + entry * 4 + channel))
}

fn quantize8(value: f64) -> u32 {
    if value >= 1.0 { 255 } else { (value * 255.0 + 0.5) as u32 }
}

// Components originate as f32. Squaring any finite component fits a normal f64.
// Newton iteration keeps the no_std kernel independent of a host math library.
fn magnitude8(x: f64, y: f64, z: f64) -> f64 {
    let square = x * x + y * y + z * z;
    if square <= 1e-16 { return 1e-8; }
    if !square.is_finite() { return square; }
    let mut length = f64::from_bits((square.to_bits() >> 1) + 0x1ff8_0000_0000_0000);
    for _ in 0..6 {
        length = 0.5 * (length + square / length);
    }
    length
}

// The common directional case. Visit the enabled lights in ascending key order,
// including UINT_MAX. The light table itself stays in insertion order.
unsafe fn illuminate8(live: u32, k: u32, one: u64, two: u64, normal: u64) -> f64 {
    let x = if normal == 0 { 0.0 } else { real8(input(normal, 0)) };
    let y = if normal == 0 { 0.0 } else { real8(input(normal, 1)) };
    let z = if normal == 0 { 0.0 } else { real8(input(normal, 2)) };
    let n = if get(live + 143) == 0 { 1.0 } else { magnitude8(x, y, z) };
    let mut previous = 0;
    let mut ambient = 0.0;
    let mut diffuse = 0.0;
    let lights = live + LIGHTS;
    for step in 0..get(lights) {
        let mut next = 0;
        for i in 0..get(lights) {
            let at = lights + 1 + i * LIGHT_ROW;
            if get(at + ENABLED) != 0 && (step == 0 || get(at) > previous)
                && (next == 0 || get(at) < get(next)) {
                next = at;
            }
        }
        if next == 0 { break; }
        previous = get(next);
        let light = next + LIGHT;
        let a = real8(get(light + 16));
        let b = real8(get(light + 17));
        let c = real8(get(light + 18));
        let d = magnitude8(a, b, c);
        let dot = x / n * -(a / d) + y / n * -(b / d) + z / n * -(c / d);
        ambient += real8(get(light + 9 + k));
        diffuse += real8(get(light + 1 + k)) * if dot < 0.0 { 0.0 } else { dot };
    }
    colour8(live, 3, k, one, two)
        + colour8(live, 2, k, one, two) * (channel8(get(live + 139), k) + ambient)
        + colour8(live, 0, k, one, two) * diffuse
}

// D3D8 ProcessVertices over guest buffers. Resolve and check every member before
// touching the destination, including members skipped by DONOTCOPYDATA.
unsafe fn process8(
    head: u32, row: u32, start: u32, index: u32, count: u32, number: u32, flags: u32,
    read: u32, write: u32,
) -> u32 {
    let live = row + LIVE;
    let to = resource_entry(head, row, number);
    if to == 0 || get(to + KIND) != VERTEX_BUFFER { return INVALID; }
    let target = get(to + FORMAT);
    let source = get(live + VERTEX8);
    let shader = shader8(head, row, VS8, source);
    if target & 14 == 0 || (target >> 8) & 15 > 8 { return INVALID; }
    if source & 1 != 0 {
        if shader == 0 || get(shader + DETAIL) != get(shader + LENGTH)
            || get(shader + DETAIL + 1) & (1 << 17) == 0 {
            return INVALID;
        }
    } else if matches!(source & 14, 0 | 4) || (source >> 8) & 15 > 8 {
        return INVALID;
    }
    let dest = body(head, to);
    let stride = member8(target, 15);
    let total = get(dest + WIDTH) / stride;
    if index > total || count > total - index { return INVALID; }
    let mut required = 0;
    for reg in 0..15 {
        if reg == 1 || reg == 2 { continue; }
        let field = source_member8(head, live, shader, reg);
        if field == 0 { continue; }
        let stream = (field >> 8) & 15;
        let bound = get(live + SOURCES + stream);
        let entry = resource_entry(head, row, bound);
        let step = get(live + STRIDES + stream);
        if bound == number || entry == 0 || step == 0 || get(entry + KIND) != VERTEX_BUFFER {
            return INVALID;
        }
        let data = body(head, entry);
        let vertices = get(data + WIDTH) / step;
        if start > vertices || count > vertices - start
            || (field >> 16) + (field & 255) * 4 > step {
            return INVALID;
        }
        required = required.max(get(data + SPAN));
    }
    if count == 0 { return OK; }
    let world = lookup(live + TRANSFORMS, MATRIX_ROW, 256);
    let view = lookup(live + TRANSFORMS, MATRIX_ROW, 2);
    let lighting = get(live + 137) != 0 && target & 192 != 0;
    if (1..=3).contains(&get(live + 151)) { return UNSUPPORTED; }
    if lighting {
        if target & 128 != 0 && get(live + 29) != 0 && get(live + 28) != 0
            && (1..=3).contains(&get(live + 140)) {
            return UNSUPPORTED;
        }
        for i in 0..get(live + LIGHTS) {
            let light = live + LIGHTS + 1 + i * LIGHT_ROW;
            if get(light + ENABLED) == 0 { continue; }
            if get(light + LIGHT) != 3 || (target & 128 != 0 && get(live + 29) != 0) {
                return UNSUPPORTED;
            }
            for k in 0..12 {
                if component8(world, k) != component8(0, k)
                    || component8(view, k) != component8(0, k) {
                    return UNSUPPORTED;
                }
            }
        }
    }
    if read < required { return NEED_BYTES | required; }
    if write < get(dest + SPAN) { return NEED_BYTES | get(dest + SPAN); }
    let normal = source_member8(head, live, shader, 3);
    let projection = lookup(live + TRANSFORMS, MATRIX_ROW, 3);
    let vp = live + VIEWPORT;
    let min = real8(get(vp + 4));
    let max = real8(get(vp + 5));
    let range = if max > min { max - min } else { 0.001 };
    let position = source_member8(head, live, shader, 0);
    let first = source_member8(head, live, shader, 5);
    let second = source_member8(head, live, shader, 6);
    let diffuse = member8(target, 5);
    let specular = member8(target, 6);
    let base = pair(dest) + u64::from(get(dest + CURRENT) * get(dest + WIDTH) + index * stride);
    let mut last = 0;
    for i in 0..count {
        let addr = attribute8(head, live, position, start + i);
        let x = real8(input(addr, 0));
        let y = real8(input(addr, 1));
        let z = real8(input(addr, 2));
        let a = camera8(world, view, 0, x, y, z);
        let b = camera8(world, view, 1, x, y, z);
        let c = camera8(world, view, 2, x, y, z);
        let d = camera8(world, view, 3, x, y, z);
        let rhw = 1.0 / project8(projection, 3, a, b, c, d);
        let out = base + u64::from(i * stride);
        for axis in 0..3 {
            let clip = project8(projection, axis, a, b, c, d) * rhw;
            let value = if axis == 2 { min + clip * range } else {
                let fraction = if axis == 0 { 1.0 + clip } else { 1.0 - clip };
                f64::from(get(vp + axis)) + fraction * f64::from(get(vp + axis + 2)) / 2.0
            };
            output(out, axis, (value as f32).to_bits());
        }
        last = (rhw as f32).to_bits();
        if target & 14 == 4 { output(out, 3, last); }
        if lighting {
            let one = attribute8(head, live, first, start + i);
            let two = attribute8(head, live, second, start + i);
            if diffuse != 0 {
                let mut value = quantize8(colour8(live, 0, 3, one, two));
                let vector = attribute8(head, live, normal, start + i);
                for k in 0..3 {
                    let lit = illuminate8(live, k, one, two, vector);
                    value = (value << 8) | quantize8(lit);
                }
                output(out, diffuse >> 18, value);
            }
            if specular != 0 {
                let alpha = if get(live + 29) == 0 { 0 }
                    else { quantize8(colour8(live, 1, 3, one, two)) };
                output(out, specular >> 18, alpha << 24);
            }
        }
    }
    if flags & 1 == 0 {
        for reg in 3..15 {
            if reg == 4 || (lighting && matches!(reg, 5 | 6)) { continue; }
            let member = member8(target, reg);
            if member == 0 { continue; }
            let field = source_member8(head, live, shader, reg);
            if field == 0 && !matches!(reg, 5 | 6) { continue; }
            for i in 0..count {
                let from = attribute8(head, live, field, start + i);
                let out = base + u64::from(i * stride + (member >> 16));
                if from == 0 {
                    output(out, 0, if reg == 5 { u32::MAX } else { 0 });
                } else {
                    let bytes = (member & 255).min(field & 255) * 4;
                    copy_nonoverlapping(from as *const u8, out as *mut u8, bytes as usize);
                }
            }
        }
    }
    if target & 14 != 4 && index + count < total {
        output(base + u64::from(count * stride), 0, last);
    }
    OK
}
