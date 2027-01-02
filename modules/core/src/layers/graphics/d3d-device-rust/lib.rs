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
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};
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
const LAYOUT: u32 = 0x4433_440e;
const DEVICES: u32 = 1;
const BLOCKS: u32 = 2;
const WORDS: u32 = 3;
const HEAD: u32 = 4;

// The count alone cannot identify a free row. A ULONG can wrap to zero on AddRef.
// Both kinds retain their number and owner across a final Release.
const NUMBER: u32 = 0;
const REFS: u32 = 1;
const ACTIVE: u32 = 2;
/// The word the program's AddRef and Release move, where a row's count is there and not in REFS.
const COUNT: u32 = 3;
const VERSION: u32 = 4;
const RECORDING: u32 = 5;
const MAX_PLANES: u32 = 6;
const POINT: u32 = 7;
const EX: u32 = 8;
const MIXED: u32 = 9;
const SOFTWARE: u32 = 10;
const VS_LIMIT: u32 = 11;
const STATUS: u32 = 12;
const VS_VERSION: u32 = 13;
const PS_VERSION: u32 = 14;
const LIVE: u32 = 15;
const LOST: u32 = 0x8876_0868;
const NOT_RESET: u32 = 0x8876_0869;
const REMOVED: u32 = 0x8876_0870;
const OWNER: u32 = 4;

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
const ROOT_ID: u32 = PLANES8 + 1;
const MIXED_REFUSED: u32 = ROOT_ID + 1;
const DEVICE_WORDS: u32 = MIXED_REFUSED + 1;

// A D3D8 sampler lives in its stage. These scalar cells never hold object numbers.
const VERTEX8: u32 = SAMPLERS;
const PIXEL8: u32 = SAMPLERS + 1;
const BASE8: u32 = SAMPLERS + 2;
const VS8: u32 = 75;
const PS8: u32 = 87;
/// A block's record is as long as what it holds: where its pages begin, and its words in them.
const BLOCK_PAGE: u32 = 5;
const BLOCK_LENGTH: u32 = 6;
const BLOCK_WORDS: u32 = 7;

// Object rows share NUMBER, REFS, ACTIVE and OWNER with blocks. Their payload pages
// contain declarations, shader tokens or resource metadata. Pages are arena-relative.
const OBJECT_BIT: u32 = 1 << 31;
/// Rows at first, of objects and of their storages' ranges; and the slots a number has room for.
const OBJECTS: u32 = 4096;
const SLOT_BITS: u32 = 16;
const SLOTS: u32 = 1 << SLOT_BITS;
const KIND: u32 = 5;
const HELD: u32 = 6;
const POOL: u32 = 7;
const IMPLICIT: u32 = 8;
const FORMAT: u32 = 9;
const PAGE: u32 = 10;
const LENGTH: u32 = 11;
// Inline implicit surface shape or query measurement. Neither spends shader pages.
const DETAIL: u32 = 12;
const REVISION: u32 = DETAIL + 4;
const SENT: u32 = REVISION + 1;
const CONTAINER: u32 = SENT + 1;
const DC_HANDLE: u32 = CONTAINER + 1;
const DC_PLACE: u32 = DC_HANDLE + 1;
const PRIVATE_COUNT: u32 = DC_PLACE + 1;
const SHARE: u32 = PRIVATE_COUNT + 1;
const SHARE_OPEN: u32 = SHARE + 1;
const OBJECT_WORDS: u32 = SHARE_OPEN + 1;
const PRIVATE: u32 = 134;
const QUERY: u32 = 118;
const CHAIN8: u32 = 13;
const SWAP_CHAIN: u32 = 14;
const NOT_FOUND: u32 = 0x8876_0866;
const UNAVAILABLE: u32 = 0x8876_086a;
const PAGES: u32 = 4096;
const PAGES_MOST: u32 = 1 << 20;
const NO_PAGE: u32 = u32::MAX;
const PAGE_WORDS: u32 = 32;
/// The tables that grow: how many words from here they lie, as the arena holds no place of its own,
/// and the rows and pages they have. They are at its end until `grow` gives them another place.
const TABLES: u32 = 0;
const ROW_COUNT: u32 = 1;
const PAGE_COUNT: u32 = 2;
/// The lowest row with no object in it, the count of them where there is none.
const FREE_ROW: u32 = 3;
/// The words of their own place, 0 while they lie in the arena.
const TABLE_WORDS: u32 = 4;
/// What the records of Direct3D 7, 8 and 9 are made of (`record`), by version and method: looked up
/// at every one, which a tree of compares costs more.
const SHAPES: u32 = 5;
const SHAPED: u32 = 128;
const MODES: u32 = SHAPES + 3 * SHAPED;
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
// The process owns the matrix and material maps, including gaps between devices.
const SHARED7: u32 = DEVICE_WINDOW + 1;
const SERIALS7: u32 = SHARED7 + 2;
const GUEST_WIDTH: u32 = SERIALS7 + 2;
const HOST_START: u32 = GUEST_WIDTH + 1;
const GUEST_START: u32 = HOST_START + 2;
const GUEST_LENGTH: u32 = GUEST_START + 2;
const DRAW_LINK: u32 = GUEST_LENGTH + 2;
const CPU_ROW: u32 = DRAW_LINK + 1;
const CPU_LIGHTS: u32 = CPU_ROW + LIVE + BY_HANDLE7 + 1;
const ROOTS: u32 = CPU_LIGHTS + LIGHT_LIMIT;
const ROOT_LIMIT: u32 = 64;
const SHARE_NEXT: u32 = ROOTS + ROOT_LIMIT * 4;
const RECEIPTS: u32 = SHARE_NEXT + 255;
const STORAGE: u32 = RECEIPTS + QUEUE_WORDS;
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

/// Rows, the page each payload's page belongs to, the pages, and the ranges with their count.
fn table_words(rows: u32, pages: u32) -> Option<u32> {
    rows.checked_mul(OBJECT_WORDS + 4)?.checked_add(pages.checked_mul(1 + PAGE_WORDS)?)?
        .checked_add(1)
}

fn arena_bytes(devices: u32, blocks: u32) -> Option<u32> {
    if devices == 0 || blocks == 0 {
        return None;
    }
    (HEAD + STORAGE + table_words(OBJECTS, PAGES)? + RECORD)
        .checked_add(devices.checked_mul(DEVICE_WORDS)?)?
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
    // Historical callers use matched pairs. Only this compatibility entry selects a default.
    let default = if cfg!(target_arch = "wasm64") { 8 } else { 4 };
    open_guest(head, length, devices, blocks, default, 0, 0, 0, 0, 0, 0)
}

fn guest_fits(width: u32, base: u64, size: u64) -> bool {
    base != 0 && size != 0 && base.checked_add(size - 1)
        .is_some_and(|last| width == 8 || last <= u64::from(u32::MAX))
}

fn valid_guest(
    head: u32, length: u32, width: u32, host: u64, guest: u64, size: u64,
) -> bool {
    if !matches!(width, 4 | 8) { return false; }
    if size == 0 { return host == 0 && guest == 0; }
    let first = u64::from(head) * 4;
    host != 0 && guest_fits(width, guest, size) && host.checked_add(size).is_some_and(|end|
        end <= memory_bytes() && (end <= first || host >= first + u64::from(length)))
}

/// # Safety
/// As for open. A nonempty range describes contiguous guest backing owned by this process.
#[no_mangle]
pub unsafe extern "C" fn open_guest(
    head: u32, length: u32, devices: u32, blocks: u32, width: u32,
    host_lo: u32, host_hi: u32, guest_lo: u32, guest_hi: u32, size_lo: u32, size_hi: u32,
) -> u32 {
    if length == 0 || bytes(devices, blocks) != length || !fits(head, length / 4)
        || !valid_guest(head, length, width, address(host_lo, host_hi), address(guest_lo, guest_hi),
            address(size_lo, size_hi)) {
        return WRONG_LAYOUT;
    }
    clear(head, length / 4);
    put(head, LAYOUT);
    put(head + DEVICES, devices);
    put(head + BLOCKS, blocks);
    put(head + WORDS, length / 4);
    let root = objects(head);
    put(root + TABLES, STORAGE);
    put(root + ROW_COUNT, OBJECTS);
    put(root + PAGE_COUNT, PAGES);
    for version in 7..=9 {
        for slot in 0..SHAPED {
            put(root + SHAPES + (version - 7) * SHAPED + slot, record(version, slot));
        }
    }
    put(root + CARD + 1, 0x10000); // Browser card, driver 1.0.0.0.
    put(root + FORMATS, HAS_INTZ | HAS_NULL | DEPTH_2D);
    put(root + ROOT_VS, 0x300);
    put(root + ROOT_PS, 0x300);
    put(root + ROOT_PLANES, 6);
    put(root + ROOT_POINT, 64f32.to_bits());
    put(root + ROOT_VOLUME, 256);
    put(root + ROOT_BUDGET, 256 << 20);
    put(root + SERIALS7, 1);
    put(root + SERIALS7 + 1, 1);
    put(root + GUEST_WIDTH, width);
    put(root + HOST_START, host_lo);
    put(root + HOST_START + 1, host_hi);
    put(root + GUEST_START, guest_lo);
    put(root + GUEST_START + 1, guest_hi);
    put(root + GUEST_LENGTH, size_lo);
    put(root + GUEST_LENGTH + 1, size_hi);
    OK
}

unsafe fn valid(head: u32) -> bool {
    if !local_device(head) { return false; }
    let h = get(objects(head) + DRAW_LINK);
    h == 0 || direct_draw::paired(head, h)
}

unsafe fn local_device(head: u32) -> bool {
    if !fits(head, HEAD) || get(head) != LAYOUT {
        return false;
    }
    let size = bytes(get(head + DEVICES), get(head + BLOCKS));
    size != 0 && get(head + WORDS) == size / 4 && fits(head, size / 4)
        && get(ranges(head)) <= row_count(head) && get(objects(head) + MODES) <= MODE_LIMIT
        && get(objects(head) + FORMATS) < 128 && get(objects(head) + ROOT_PLANES) <= PLANE_LIMIT
        && get(objects(head) + ROOT_VS) <= 0x300 && get(objects(head) + ROOT_PS) <= 0x300
        && get(objects(head) + ROOT_VOLUME) != 0 && queue_valid(head)
        && valid_guest(head, size, guest_width(head), pair(objects(head) + HOST_START),
            pair(objects(head) + GUEST_START), pair(objects(head) + GUEST_LENGTH))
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
        || get(row + MIXED_REFUSED) > 1
        || get(row + VS_VERSION) > 0x300 || get(row + PS_VERSION) > 0x300
        || !matches!(get(row + STATUS), OK | LOST | NOT_RESET)
        || !valid_tables(row + LIVE) || !valid_device_state(row)
        || (get(row + RECORDING) != 0 && !valid_record(row + PENDING))) {
        return None;
    }
    if !block && get(row + ACTIVE) != 0 && get(row + ROOT_ID) != 0 {
        let root = root_entry(head, get(row + ROOT_ID));
        if root == 0 || get(root + 1) != get(row + VERSION) + 10 * get(row + EX)
            || get(root + 3) == 0 || get(root + 3) > get(head + DEVICES)
            || get(root + 2).saturating_add(get(root + 3)) >= OBJECT_BIT {
            return None;
        }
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
        if get(row + ACTIVE) == 0 && (block || !in_flight(head, get(row), true)) {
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
            put(row + COUNT, 0);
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

/// A row's count, where it is kept: guest code may have moved it since.
unsafe fn refs(row: u32) -> u32 {
    match get(row + COUNT) {
        0 => get(row + REFS),
        at => AtomicU32::from_ptr(word(at)).load(SeqCst),
    }
}

/// Moves it by one, answering what it was. The program's routines move a placed one meanwhile by
/// compare and exchange (`bridge/internal/vtable.js`), and a store would lose theirs.
unsafe fn step(row: u32, up: bool) -> u32 {
    let at = get(row + COUNT);
    loop {
        let was = refs(row);
        if was == 0 && !up {
            return 0;
        }
        let now = if up { was.wrapping_add(1) } else { was - 1 };
        if at == 0 {
            put(row + REFS, now);
            return was;
        }
        if AtomicU32::from_ptr(word(at)).compare_exchange(was, now, SeqCst, SeqCst).is_ok() {
            return was;
        }
    }
}

unsafe fn add_ref(row: u32) -> u32 {
    step(row, true).wrapping_add(1)
}

unsafe fn release(row: u32) -> u32 {
    let was = step(row, false);
    if was == 1 {
        put(row + ACTIVE, 0);
    }
    was.saturating_sub(1)
}

/// Keeps the count of a device, or of its object `number`, in the word of the program's at an
/// address, which then has what it is; or here again, for none.
///
/// # Safety
/// The word is the program's, held in memory until it is taken back.
#[no_mangle]
pub unsafe extern "C" fn count_at(head: u32, id: u32, number: u32, lo: u32, hi: u32) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let Some(device) = find(head, id, false, false) else { return INVALID };
    if number != 0 && !object_valid(head, device, number, false) {
        return INVALID;
    }
    let row = if number == 0 { device } else { object_row(head, number) };
    let (at, now) = (address(lo, hi), refs(row));
    if at == 0 {
        put(row + REFS, now);
        put(row + COUNT, 0);
        return OK;
    }
    if at & 3 != 0 || check(head, at, 4, 1) != OK {
        return INVALID;
    }
    AtomicU32::from_ptr(at as usize as *mut u32).store(now, SeqCst);
    put(row + COUNT, (at / 4) as u32);
    OK
}

unsafe fn objects(head: u32) -> u32 {
    // valid checked both capacities and the whole placement. Walk forward past the blocks
    // so optimized memory32 loads never need a negative displacement from the arena end.
    first(head, true) + get(head + BLOCKS) * BLOCK_WORDS
}

unsafe fn rows(head: u32) -> u32 {
    let root = objects(head);
    root.wrapping_add(get(root + TABLES))
}
unsafe fn row_count(head: u32) -> u32 { get(objects(head) + ROW_COUNT) }
unsafe fn page_count(head: u32) -> u32 { get(objects(head) + PAGE_COUNT) }
unsafe fn page_map(head: u32) -> u32 { rows(head) + row_count(head) * OBJECT_WORDS }
unsafe fn payload_pages(head: u32) -> u32 { page_map(head) + page_count(head) }
unsafe fn ranges(head: u32) -> u32 { payload_pages(head) + page_count(head) * PAGE_WORDS }

/// The bytes of tables twice as large in what is short, 0 where they are as large as they go.
#[no_mangle]
pub unsafe extern "C" fn larger(head: u32) -> u32 {
    // The queue of receipts has a bit for each row there is at first.
    if !valid(head) || get(inbox(head) + Q_COUNT) != 0 { return 0; }
    let (rows, pages) = (more_rows(head), more_pages(head));
    if rows == row_count(head) && pages == page_count(head) { return 0; }
    table_words(rows, pages).and_then(|words| words.checked_mul(4)).unwrap_or(0)
}

/// How many of what there are `count` of there are to be, as `free` of them are: twice as many
/// where less than a quarter is.
fn more(count: u32, free: u32, most: u32) -> u32 {
    if free < count / 4 { (count * 2).min(most) } else { count }
}
unsafe fn more_rows(head: u32) -> u32 {
    let mut free = 0;
    for i in 0..row_count(head) {
        free += u32::from(get(rows(head) + i * OBJECT_WORDS + ACTIVE) == 0);
    }
    more(row_count(head), free, SLOTS)
}
/// Short of pages too where no run of them is left for the longest shader.
unsafe fn more_pages(head: u32) -> u32 {
    let (mut free, mut beside, mut longest) = (0, 0, 0);
    for i in 0..page_count(head) {
        beside = if get(page_map(head) + i) == 0 { beside + 1 } else { 0 };
        free += u32::from(beside != 0);
        longest = beside.max(longest);
    }
    let most = SHADER_LIMIT.div_ceil(PAGE_WORDS);
    more(page_count(head), if longest < most { 0 } else { free }, PAGES_MOST)
}

/// Lays the tables out anew in `length` bytes from `at`, a word's number, as `larger` said. No
/// number, page or range changes. Answers the place they had, a word's number, 0 for the arena's.
///
/// # Safety
/// As for open: the caller owns a fresh placement, and gives the one answered back.
#[no_mangle]
pub unsafe extern "C" fn grow(head: u32, at: u32, length: u32) -> u32 {
    if length == 0 || larger(head) != length || !fits(at, length / 4)
        || !vacant(head, u64::from(at) * 4, u64::from(at) * 4 + u64::from(length)) {
        return WRONG_LAYOUT;
    }
    let (count, pages) = (more_rows(head), more_pages(head));
    let root = objects(head);
    let (had_rows, had_pages) = (row_count(head), page_count(head));
    let (from, map, store, index) = (rows(head), page_map(head), payload_pages(head), ranges(head));
    clear(at, length / 4);
    let to = at + count * OBJECT_WORDS;
    copy_nonoverlapping(word(from), word(at), (had_rows * OBJECT_WORDS) as usize);
    copy_nonoverlapping(word(map), word(to), had_pages as usize);
    copy_nonoverlapping(word(store), word(to + pages), (had_pages * PAGE_WORDS) as usize);
    copy_nonoverlapping(word(index), word(to + pages + pages * PAGE_WORDS),
        (1 + get(index) * 4) as usize);
    let old = if get(root + TABLE_WORDS) == 0 { 0 } else { from };
    put(root + TABLES, at.wrapping_sub(root));
    put(root + ROW_COUNT, count);
    put(root + PAGE_COUNT, pages);
    put(root + TABLE_WORDS, length / 4);
    // Rows were added past the last, so what was free before is the lowest still.
    old
}

unsafe fn object_row(head: u32, number: u32) -> u32 {
    rows(head) + (number & (SLOTS - 1)).min(row_count(head) - 1) * OBJECT_WORDS
}

unsafe fn body(head: u32, entry: u32) -> u32 {
    payload_pages(head) + get(entry + PAGE) * PAGE_WORDS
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
        return releasing && get(entry + ACTIVE) == 0 && refs(entry) == 0;
    }
    let len = get(entry + LENGTH);
    let implicit = get(entry + IMPLICIT);
    let kind = get(entry + KIND);
    if kind <= INDEX_BUFFER {
        let handle = get(entry + SHARE);
        if get(entry + REVISION) == 0 || get(entry + SHARE_OPEN) > 1
            || (get(entry + SHARE_OPEN) != 0 && (handle == 0 || refs(entry) == 0))
            || (handle != 0 && (get(row + VERSION) != 9 || get(entry + POOL) != 0
                || handle < 0xc000_0100 || handle & 3 != 0 || implicit != 0 || len == 0)) {
            return false;
        }
        if get(entry + PRIVATE_COUNT) != 0 && !private_valid(head, row, entry) { return false; }
    }
    let shape = match kind {
        SURFACE if len == 0 => implicit <= 1 && get(entry + POOL) == 0
            && get(entry + DETAIL) != 0 && get(entry + DETAIL + 1) != 0
            && matches!(get(entry + DETAIL + 2), 1 | 2) && get(entry + DETAIL + 3) <= 1,
        CHAIN8 => implicit == 0 && get(entry + POOL) == 0 && get(entry + HELD) == 0
            && if get(row + VERSION) == 8 {
                len == 14 + get(entry + DETAIL) && (1..=3).contains(&get(entry + DETAIL))
            } else {
                (1..=30).contains(&get(entry + DETAIL)) && len == 14 + get(entry + DETAIL)
            },
        SWAP_CHAIN => implicit == 1 && len == 0 && get(row + CHAIN) == number,
        PRIVATE => implicit == 1 && get(entry + POOL) == 1 && refs(entry) == 0
            && get(entry + DETAIL + 3) <= PRIVATE_LIMIT
            && len == 4 + get(entry + DETAIL + 3).div_ceil(4),
        QUERY => implicit == 0 && len == 0 && matches!(get(entry + FORMAT), 8 | 9)
            && get(entry + HELD) == 0 && get(entry + DETAIL) <= 4
            && (get(entry + FORMAT) == 9 || matches!(get(entry + DETAIL), 0 | 2)),
        SURFACE | TEXTURE..=INDEX_BUFFER => ((len == 0 && kind != SURFACE)
            || (META..=MAX_META).contains(&len))
            && (implicit == 0 || (implicit == 1 && kind == SURFACE))
            && valid_pool(kind, get(entry + POOL), get(row + EX)),
        VS8 | PS8 => get(row + VERSION) == 8 && implicit == 1 && refs(entry) == 0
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
    if page > page_count(head) - pages || get(entry + HELD) > (get(head + BLOCKS) + 2) * 21 + 5 {
        return false;
    }
    if pages == 0 {
        return page == 0 && (kind == SURFACE || kind >= SWAP_CHAIN || get(entry + FORMAT) == 0)
            && get(page_map(head)) != number;
    }
    let map = page_map(head);
    let end = page + pages;
    // Index the word preceding each boundary only for a nonzero boundary.
    let preceding = map - 1;
    get(map + page) == number && get(preceding + end) == number
        && (page == 0 || get(preceding + page) != number)
        && (end == page_count(head) || get(map + end) != number)
        && (kind > INDEX_BUFFER || valid_payload(head, row, entry))
}

/// Free pages one after another for so many words, or NO_PAGE.
unsafe fn free_pages(head: u32, len: u32) -> u32 {
    let map = page_map(head);
    let pages = len.div_ceil(PAGE_WORDS);
    let mut page = 0;
    let mut free = 0;
    while free < pages {
        if page + free >= page_count(head) {
            return NO_PAGE;
        }
        if get(map + page + free) == 0 {
            free += 1;
        } else {
            page += free + 1;
            free = 0;
        }
    }
    page
}

/// Has the pages of so many words be a number's, or nobody's with 0.
unsafe fn give_pages(head: u32, page: u32, len: u32, number: u32) {
    for index in 0..len.div_ceil(PAGE_WORDS) {
        put(page_map(head) + page + index, number);
    }
}

/// The words a record takes packed: the groups of its mask that name anything, each with its
/// number; the values of the cells named; and Direct3D 7's matrices, or the rows of both tables.
unsafe fn packed_words(record: u32, seven: bool) -> u32 {
    let mut words = 1;
    for group in 0..MASK {
        let bits = get(record + group);
        if bits != 0 {
            words += 2 + bits.count_ones();
        }
    }
    let saved = record + MASK;
    words + if seven { 1 + get(saved + KEYS7).count_ones() * 16 } else {
        2 + get(saved + TRANSFORMS) * MATRIX_ROW + get(saved + LIGHTS) * LIGHT_ROW
    }
}

/// Moves a record between its packed words and where it lies whole.
#[inline(always)]
unsafe fn packing(record: u32, at: u32, seven: bool, out: bool) {
    let saved = record + MASK;
    let mut groups = 0;
    if out {
        clear(record, MASK);
        groups = get(at);
    } else {
        for group in 0..MASK {
            let bits = get(record + group);
            if bits != 0 {
                put(at + 1 + groups * 2, group);
                put(at + 2 + groups * 2, bits);
                groups += 1;
            }
        }
        put(at, groups);
    }
    let mut next = at + 1 + groups * 2;
    for k in 0..groups {
        let group = get(at + 1 + k * 2);
        let mut bits = get(at + 2 + k * 2);
        if out {
            put(record + group, bits);
        }
        while bits != 0 {
            let cell = saved + group * 32 + bits.trailing_zeros();
            bits &= bits - 1;
            if out { put(cell, get(next)) } else { put(next, get(cell)) }
            next += 1;
        }
    }
    if seven {
        if out { put(saved + KEYS7, get(next)) } else { put(next, get(saved + KEYS7)) }
        let keys = get(next);
        next += 1;
        for key in 1..24 {
            if keys & (1 << key) != 0 {
                let matrix = map7(saved, key);
                let (from, to) = if out { (next, matrix) } else { (matrix, next) };
                copy_nonoverlapping(word(from), word(to), 16);
                next += 16;
            }
        }
        return;
    }
    let mut offset = TRANSFORMS;
    while offset != 0 {
        let table = saved + offset;
        let size = 1 + get(if out { next } else { table })
            * if offset == LIGHTS { LIGHT_ROW } else { MATRIX_ROW };
        let (from, to) = if out { (next, table) } else { (table, next) };
        copy_nonoverlapping(word(from), word(to), size as usize);
        next += size;
        offset = if offset == TRANSFORMS { LIGHTS } else { 0 };
    }
}

/// Where a block's record lies whole while it is made, captured or applied: last in the arena, and
/// nothing between two calls.
unsafe fn work(head: u32) -> u32 { head + get(head + WORDS) - RECORD }

/// The bytes at the arena's end that say nothing between two calls.
#[no_mangle]
pub extern "C" fn working_bytes() -> u32 { RECORD * 4 }

/// A block's record laid out whole, till another's is; 0 for one whose pages are not its own.
unsafe fn open_block(head: u32, block: u32, seven: bool) -> u32 {
    let (page, len) = (get(block + BLOCK_PAGE), get(block + BLOCK_LENGTH));
    let pages = len.div_ceil(PAGE_WORDS);
    if len < 2 || pages > page_count(head) || page > page_count(head) - pages {
        return 0;
    }
    for k in 0..pages {
        if get(page_map(head) + page + k) != get(block + NUMBER) {
            return 0;
        }
    }
    let at = payload_pages(head) + page * PAGE_WORDS;
    if !well_packed(at, len, seven) {
        return 0;
    }
    packing(work(head), at, seven, true);
    work(head)
}

/// Whether so many words are a record as `packing` writes one.
unsafe fn well_packed(at: u32, len: u32, seven: bool) -> bool {
    let groups = get(at);
    if groups > MASK || 1 + groups * 2 >= len {
        return false;
    }
    let mut next = 1 + groups * 2;
    for k in 0..groups {
        if get(at + 1 + k * 2) >= MASK || (k > 0 && get(at + 1 + k * 2) <= get(at - 1 + k * 2)) {
            return false;
        }
        next += get(at + 2 + k * 2).count_ones();
    }
    if next >= len {
        return false;
    }
    if seven {
        return get(at + next) & !0xff007e == 0
            && next + 1 + get(at + next).count_ones() * 16 == len;
    }
    let matrices = get(at + next);
    if matrices > MATRIX_LIMIT {
        return false;
    }
    next += 1 + matrices * MATRIX_ROW;
    next < len && get(at + next) <= LIGHT_LIMIT
        && next + 1 + get(at + next) * LIGHT_ROW == len
}

/// Writes the record laid out whole back to its block: what it holds is what it held.
unsafe fn close_block(head: u32, block: u32, seven: bool) {
    packing(work(head), payload_pages(head) + get(block + BLOCK_PAGE) * PAGE_WORDS, seven, false);
}

/// A new block of a device whose record will be as long as another: 0 where there is no row or no
/// pages for it, and nothing is changed.
unsafe fn claim_block(head: u32, row: u32, like: u32, seven: bool) -> u32 {
    let len = packed_words(like, seven);
    let page = free_pages(head, len);
    if page == NO_PAGE { return 0; }
    let Some(block) = claim(head, true) else { return 0 };
    put(block + OWNER, get(row + NUMBER));
    put(block + BLOCK_PAGE, page);
    put(block + BLOCK_LENGTH, len);
    give_pages(head, page, len, get(block + NUMBER));
    block
}

/// A block that is no more gives its pages back.
unsafe fn vacate_block(head: u32, block: u32) {
    give_pages(head, get(block + BLOCK_PAGE), get(block + BLOCK_LENGTH), 0);
    put(block + BLOCK_LENGTH, 0);
    put(block + ACTIVE, 0);
}

// Find both rooms before consuming either. A failed create leaves even the generation alone.
unsafe fn reserve(
    head: u32, row: u32, kind: u32, pool: u32, len: u32, implicit: bool,
) -> u32 {
    let root = objects(head);
    let page = free_pages(head, len);
    if page == NO_PAGE { return 0; }
    let count = row_count(head);
    for i in get(root + FREE_ROW)..count {
        let entry = rows(head) + i * OBJECT_WORDS;
        if get(entry + ACTIVE) != 0 || in_flight(head, get(entry), false) {
            continue;
        }
        let last = get(entry + NUMBER);
        if last != 0 && (last < OBJECT_BIT || object_row(head, last) != entry) {
            continue;
        }
        let number = if last == 0 {
            OBJECT_BIT + i
        } else if let Some(next) = last.checked_add(SLOTS) {
            next
        } else {
            continue;
        };
        put(entry + NUMBER, number);
        put(entry + OWNER, if row == 0 { 0 } else { get(row + NUMBER) });
        put(entry + ACTIVE, 1);
        put(entry + REFS, u32::from(!implicit));
        put(entry + COUNT, 0);
        put(entry + HELD, 0);
        put(entry + KIND, kind);
        put(entry + POOL, pool);
        put(entry + IMPLICIT, u32::from(implicit));
        put(entry + FORMAT, 0);
        put(entry + PAGE, page);
        put(entry + LENGTH, len);
        clear(entry + DETAIL, OBJECT_WORDS - DETAIL);
        put(entry + REVISION, 1);
        give_pages(head, page, len, number);
        // A free row passed over, its number spent or still named by the queue, stays the lowest.
        if get(root + FREE_ROW) == i {
            let mut next = i + 1;
            while next < count && get(rows(head) + next * OBJECT_WORDS + ACTIVE) != 0 {
                next += 1;
            }
            put(root + FREE_ROW, next);
        }
        if !implicit && row != 0 {
            add_ref(row);
        }
        return entry;
    }
    0
}

unsafe fn vacate(head: u32, entry: u32) {
    put(entry + ACTIVE, 0);
    let lowest = objects(head) + FREE_ROW;
    put(lowest, get(lowest).min((entry - rows(head)) / OBJECT_WORDS));
}

unsafe fn retire(head: u32, entry: u32) {
    if get(entry + KIND) <= INDEX_BUFFER && get(entry + PRIVATE_COUNT) != 0 {
        for i in 0..row_count(head) {
            let item = rows(head) + i * OBJECT_WORDS;
            if get(item + ACTIVE) != 0 && get(item + KIND) == PRIVATE
                && get(item + DETAIL) == get(entry) {
                clear(page_map(head) + get(item + PAGE),
                    get(item + LENGTH).div_ceil(PAGE_WORDS));
                vacate(head, item);
            }
        }
    }
    if get(entry + KIND) <= INDEX_BUFFER && get(entry + LENGTH) != 0 {
        remove_range(head, body(head, entry));
    }
    let map = page_map(head);
    clear(map + get(entry + PAGE), get(entry + LENGTH).div_ceil(PAGE_WORDS));
    vacate(head, entry);
}

unsafe fn take(row: u32, entry: u32) -> u32 {
    if refs(entry) == 0 {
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
            if held == 0 && refs(entry) == 0 {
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
    if refs(row) == 1 {
        let root = root_entry(head, get(row + ROOT_ID));
        if root != 0 { put(root + 3, get(root + 3).saturating_sub(1)); }
        if get(row + VERSION) == 8 {
            for i in 0..capacity(head, true) {
                let block = first(head, true) + i * BLOCK_WORDS;
                if get(block + ACTIVE) != 0 && get(block + OWNER) == get(row) {
                    let record = open_block(head, block, false);
                    if record != 0 {
                        unbind_saved(head, record);
                    }
                    vacate_block(head, block);
                }
            }
        }
        drop_views(head, row);
        unbind(head, row + LIVE, ALL_BINDINGS);
        if get(row + RECORDING) != 0 {
            unbind_saved(head, row + PENDING);
        }
        for i in 0..row_count(head) {
            let entry = rows(head) + i * OBJECT_WORDS;
            if get(entry + OWNER) == get(row + NUMBER) && get(entry + ACTIVE) == 1
                && get(entry + IMPLICIT) == 1 && get(entry + KIND) != PRIVATE {
                retire(head, entry);
            }
        }
    }
    release(row)
}

// Validate all references before a call that can release the last device reference.
unsafe fn can_release(head: u32, row: u32, ending_block: u32) -> bool {
    if refs(row) != 1 {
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
            && get(block + OWNER) == get(row + NUMBER) {
            if get(row + VERSION) != 8 {
                return false;
            }
            let record = open_block(head, block, false);
            if record == 0 || !valid_record(record) || !valid_saved(head, row, record) {
                return false;
            }
        }
    }
    for i in 0..row_count(head) {
        let entry = rows(head) + i * OBJECT_WORDS;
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
    for i in 0..row_count(head) {
        let entry = rows(head) + i * OBJECT_WORDS;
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
        if major >= 2 && (eight || inputs == 0) { get(row + VS_LIMIT) } else { 256 }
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
        if kind == VERTEX_SHADER && get(row + MIXED) != 0 && get(row + VS_LIMIT) > 256 {
            put(entry + DETAIL, u32::from(!valid_shader(row, kind, at, len, 1)));
        }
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
    eager: bool, base: u64, resident: u32,
) -> u32 {
    let ex = get(row + EX) != 0;
    // The aligned HWND adds two words on x64. Window measurement and mode selection
    // are the caller's. No reset writes the window back.
    let tail = pp_tail(head);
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
    if managed(head, row, false) != OK { return INVALID; }
    if refused == 1 || unlisted(head, at, tail) {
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
    if !valid_parameters(at, tail, ex, w, h) {
        return INVALID;
    }
    if !ex {
        for i in 0..row_count(head) {
            let entry = rows(head) + i * OBJECT_WORDS;
            if get(entry + OWNER) == get(row + NUMBER) && get(entry + ACTIVE) != 0
                && get(entry + POOL) == 0 && refs(entry) != 0 {
                put(row + STATUS, NOT_RESET);
                return INVALID;
            }
        }
    }
    if !free_objects(head, surface_count(at, tail)) {
        put(row + STATUS, NOT_RESET);
        return OUT_OF_MEMORY;
    }
    if eager {
        let hr = reset_space(head, row, at, tail, w, h, base, resident);
        if hr != OK { return hr; }
    }
    if !ex { managed(head, row, true); }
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
    if eager { reset_attach(head, row, base); }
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
    clear(row + ROOT_ID, 2);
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
    let record = work(head);
    let pending = row + PENDING;
    if kind != 0 {
        if eight {
            predefined8(record, kind, row);
        } else {
            predefined9(record, kind, row);
        }
    }
    let like = if kind == 0 { pending } else { record };
    let block = claim_block(head, row, like, false);
    if block == 0 { return OUT_OF_MEMORY; }
    if eight {
        let handle = get(row + NEXT_BLOCK8);
        put(block + REFS, handle);
        put(row + NEXT_BLOCK8, handle.wrapping_add(1));
    } else {
        add_ref(row);
    }
    if kind == 0 {
        copy_nonoverlapping(word(pending), word(record), MASK as usize);
        transfer(head, record, pending + MASK, record + MASK, END);
        save_table(pending + MASK, record + MASK, TRANSFORMS, MATRIX_ROW, true);
        save_table(pending + MASK, record + MASK, LIGHTS, LIGHT_ROW, true);
        put(row + RECORDING, 0);
    } else {
        transfer(head, record, row + LIVE, record + MASK, INITIAL);
    }
    close_block(head, block, false);
    if at != 0 {
        output(at, 0, get(block + if eight { REFS } else { NUMBER }));
    }
    OK
}

/// A Direct3D 9 device of which only what it is set to is kept here (`d3d9/values-in-crate.js`),
/// its surfaces and its Reset being another's.
unsafe fn valued(head: u32, id: u32) -> u32 {
    if !valid(head) { return 0; }
    let Some(row) = find(head, id, false, false) else { return 0 };
    if get(row + VERSION) == 9 { row } else { 0 }
}

/// A block being recorded is let go of.
#[no_mangle]
pub unsafe extern "C" fn cancel_block(head: u32, id: u32) -> u32 {
    let row = valued(head, id);
    if row == 0 { return INVALID; }
    if get(row + RECORDING) != 0 {
        unbind_saved(head, row + PENDING);
        put(row + RECORDING, 0);
    }
    OK
}

/// What it is set to put back to what a new device has; `whole_view` is called after.
#[no_mangle]
pub unsafe extern "C" fn reset_values(head: u32, id: u32, depth: u32) -> u32 {
    let row = valued(head, id);
    if row == 0 || get(row + RECORDING) != 0 || !valid_live(head, row) { return INVALID; }
    unbind(head, row + LIVE, ALL_BINDINGS);
    defaults9(row + LIVE, depth, f32::from_bits(get(row + POINT)), 1, 1);
    OK
}

/// The viewport and the scissor are all of a target, the depth range what it was or a new one's.
#[no_mangle]
pub unsafe extern "C" fn whole_view(
    head: u32, id: u32, width: u32, height: u32, keeps_depth: u32,
) -> u32 {
    let row = valued(head, id);
    if row == 0 { return INVALID; }
    whole_target(row, width, height, keeps_depth != 0);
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

/// A run's answer, by word: how many draws were passed over, how many calls were refused, and the
/// last of those, its slot and its result.
const PASSED: u32 = 0;
const REFUSED: u32 = 1;
const REFUSED_SLOT: u32 = 2;
const REFUSED_BY: u32 = 3;
const PLAYED: u32 = 4;
/// The places of the program's pointers (`remote/walk-rust/lib.rs`, `names`), a power of two, and
/// how many of them a pointer may be at.
const POINTER_BITS: u32 = 13;
const POINTER_PROBES: u32 = 8;

/// The number of what a pointer names, from the table of pointers and the numbers beside it.
#[inline(always)]
unsafe fn numbered(pointers: u32, pointer: u32) -> Option<u32> {
    if pointer == 0 {
        return Some(0);
    }
    let from = pointer.wrapping_mul(0x9E37_79B1) >> (32 - POINTER_BITS);
    for probe in 0..POINTER_PROBES {
        let place = from + probe & ((1 << POINTER_BITS) - 1);
        if get(pointers + place) == pointer {
            return match get(pointers + (1 << POINTER_BITS) + place) {
                0 => None,
                number => Some(number),
            };
        }
    }
    None
}

// What a record of the ring is made of, in one word, as a structure would ask for a stack: its
// form; the words it has at the least; where among them a copy of what it pointed at begins; and
// which of them names an object, `NO_OBJECT` for none.
const WORDS_SHIFT: u32 = 4;
const DATA_SHIFT: u32 = 12;
const OBJECT_SHIFT: u32 = 16;
const NO_OBJECT: u32 = 15;
/// The record is the host's.
const HOSTS: u32 = 0;
/// Its words as they are, one an object's number.
const CALL: u32 = 1;
/// A structure of one size.
const COPIED: u32 = 2;
/// As many registers as it says, of four words or of one.
const REGISTERS: u32 = 3;
const BOOLEANS: u32 = 4;
/// A draw or a clear: the graphics thread's to make.
const DRAWN: u32 = 5;
/// One by pointer, which leaves no first stream, or no indices either.
const DRAWN_UP: u32 = 6;
const DRAWN_INDEXED_UP: u32 = 7;
/// A state block captured or applied by its pointer.
const BY_BLOCK: u32 = 8;
/// Direct3D 9's scene begun or ended, which its other states' way has not.
const SCENES: u32 = 9;

const fn shape(form: u32, words: u32, data: u32, object: u32) -> u32 {
    form | words << WORDS_SHIFT | data << DATA_SHIFT | object << OBJECT_SHIFT
}
const fn call(words: u32) -> u32 {
    shape(CALL, words, 0, NO_OBJECT)
}
const fn naming(words: u32, object: u32) -> u32 {
    shape(CALL, words, 0, object)
}
const fn copied(data: u32, more: u32) -> u32 {
    shape(COPIED, data + more, data, NO_OBJECT)
}
const fn drawn(words: u32) -> u32 {
    shape(DRAWN, words, 0, NO_OBJECT)
}

/// The records a run may hold, by the version's own numbers of methods.
fn record(version: u32, slot: u32) -> u32 {
    match (version, slot) {
        (9, 41 | 42) => shape(SCENES, 0, 0, NO_OBJECT),
        (8, 34 | 35) | (7, 5 | 6) => call(0),
        (9, 44) | (8, 37) | (7, 11) => copied(2, 16),
        (9, 47) | (8, 40) | (7, 13) => copied(1, 6),
        (9, 49) | (8, 42) | (7, 16) => copied(1, 17),
        (9, 51) | (8, 44) | (7, 18) => copied(2, 26),
        (9, 53) | (8, 46) | (7, 44) => call(2),
        (9, 55) | (8, 48) | (7, 46) => copied(2, 4),
        (9, 57) | (8, 50) | (7, 20) => call(2),
        (9, 67) | (8, 63) | (7, 37) => call(3),
        (9, 65) | (8, 61) | (7, 35) => naming(2, 1),
        (9, 43) | (8, 36) | (7, 10) => drawn(6),
        (9, 81) | (8, 70) => drawn(3),
        (9, 82) => drawn(6),
        (8, 71) | (7, 25 | 31) => drawn(5),
        (7, 32) => drawn(7),
        (9, 83) | (8, 72) => shape(DRAWN_UP, 4, 0, NO_OBJECT),
        (9, 84) | (8, 73) => shape(DRAWN_INDEXED_UP, 8, 0, NO_OBJECT),
        (9, 94 | 96 | 109 | 111) | (8, 79 | 91) => shape(REGISTERS, 3, 3, NO_OBJECT),
        (9, 98 | 113) => shape(BOOLEANS, 3, 3, NO_OBJECT),
        (9, 69) => call(3),
        (9, 75) => copied(1, 4),
        (9, 77 | 89) | (8, 54 | 55 | 76 | 88) | (7, 39 | 40) => call(1),
        (9, 102) => call(2),
        (9, 87 | 92 | 104 | 107) => naming(1, 0),
        (9, 100) => naming(4, 1),
        (8, 83) => naming(3, 1),
        (8, 85) => naming(2, 0),
        (9, 119 | 120) => shape(BY_BLOCK, 1, 0, 0),
        _ => HOSTS,
    }
}

/// Plays a run of the command ring of a Direct3D 7, 8 or 9 device, `words` of it from `run`:
/// states, bindings, scenes and blocks. A draw changes nothing here but what one by pointer
/// unbinds, and is the graphics thread's to make. Answers the place of the first record that is the
/// host's - no whole one, one that names an object `pointers` has no number for, or one of another
/// method - or the run's end. `told` is four words that take what was met on the way (`PASSED`).
///
/// # Safety
/// The run, the 2 x 8192 words of pointers and numbers, and `told` are whole, held in memory, and
/// outside the placement.
#[no_mangle]
pub unsafe extern "C" fn play(
    head: u32, id: u32, pointers: u32, run: u32, words: u32, told: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    let row = match device7(head, id) {
        0 => find(head, id, false, false).unwrap_or(0),
        seven => seven,
    };
    let (Some(end), Some(names)) = (run.checked_add(words), pointers.checked_add(2 << POINTER_BITS))
        else { return run };
    let version = if row == 0 { 0 } else { get(row + VERSION) };
    // An interface before Direct3D 7's has a ring of other methods.
    if row == 0 || (version == 7 && get(row + BEHAVIOUR) != 7) || !fits(names, 0)
        || !fits(end, 4) || !fits(told, PLAYED) {
        return run;
    }
    clear(told, PLAYED);
    match version {
        9 => walk::<9>(head, id, row, pointers, run, end, told),
        8 => walk::<8>(head, id, row, pointers, run, end, told),
        _ => walk::<7>(head, id, row, pointers, run, end, told),
    }
}

/// `play` for one version, made for each: what a record is asked at every one is then known.
#[inline(always)]
unsafe fn walk<const VERSION: u32>(
    head: u32, id: u32, row: u32, pointers: u32, run: u32, end: u32, told: u32,
) -> u32 {
    let shapes = objects(head) + SHAPES + (VERSION - 7) * SHAPED;
    let mut at = run;
    while at < end {
        let slot = get(at);
        let length = get(at + 1) >> 2;
        if length < 2 || length > end - at {
            break;
        }
        let args = at + 2;
        // What a record names first, all of it in the record.
        let of = if slot < SHAPED { get(shapes + slot) } else { HOSTS };
        let form = of & 15;
        let need = of >> WORDS_SHIFT & 255;
        let data = of >> DATA_SHIFT & 15;
        let object = of >> OBJECT_SHIFT;
        if form == HOSTS || length - 2 < need {
            break;
        }
        // Its first words, those past its own among them, which its method does not read.
        let mut a = get(args);
        let mut b = get(args + 1);
        if object != NO_OBJECT {
            let Some(number) = numbered(pointers, if object == 0 { a } else { b }) else { break };
            if object == 0 { a = number } else { b = number }
        }
        let status = match form {
            CALL | COPIED | REGISTERS | BOOLEANS => {
                // One call of each version's methods, which are made in place here.
                let from = if data == 0 { 0 } else { u64::from(args + data) * 4 };
                if data == 1 {
                    a = 0;
                }
                if form == REGISTERS || form == BOOLEANS {
                    b = get(args + 2);
                    let words = if form == BOOLEANS { u64::from(b) } else { u64::from(b) * 4 };
                    if words > u64::from(length - 2 - need) {
                        break;
                    }
                } else if data != 0 {
                    b = 0;
                }
                let c = get(args + 2);
                let d = get(args + 3);
                match VERSION {
                    9 => device_slots(head, row, slot, a, b, c, from, d, u32::MAX, 4),
                    8 => slots8(head, id, row, slot, a, b, c, d, 0, 0, from as u32,
                        (from >> 32) as u32, u32::MAX, 0, 0, 0),
                    _ => slots7(head, row, slot, a, b, c, from, u32::MAX),
                }
            }
            DRAWN => {
                put(told + PASSED, get(told + PASSED) + 1);
                OK
            }
            SCENES => state_slots(head, id, row, slot, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
            DRAWN_UP | DRAWN_INDEXED_UP => {
                put(told + PASSED, get(told + PASSED) + 1);
                let live = row + LIVE;
                rebind(head, get(live + SOURCES), 0);
                put(live + SOURCES, 0);
                put(live + OFFSETS, 0);
                put(live + STRIDES, 0);
                if form == DRAWN_INDEXED_UP {
                    rebind(head, get(live + INDICES), 0);
                    put(live + INDICES, 0);
                    if VERSION == 8 {
                        put(live + BASE8, 0);
                    }
                }
                OK
            }
            _ => {
                let Some(block) = find(head, a, true, false) else { break };
                if get(block + OWNER) != id {
                    INVALID
                } else {
                    replay_block(head, row, block, slot == 119)
                }
            }
        };
        if status != OK {
            put(told + REFUSED, get(told + REFUSED) + 1);
            put(told + REFUSED_SLOT, slot);
            put(told + REFUSED_BY, status);
        }
        at += length;
    }
    at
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
    device_slots(head, row, slot, a, b, c, address(lo, hi), lo, ready, out_ready)
}

/// A method of a Direct3D 9 device that was found.
#[inline(always)]
unsafe fn device_slots(
    head: u32, row: u32, slot: u32, a: u32, b: u32, c: u32, at: u64, lo: u32,
    ready: u32, out_ready: u32,
) -> u32 {
    match slot {
        3 => if get(row + EX) != 0 { OK } else { get(row + STATUS) },
        4 => available_texture_mem(head, row),
        16 => reset9(head, row, a, b, c, at, ready, false, 0, 0),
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
    if matches!(get(entry + KIND), VS8 | PS8 | PRIVATE)
        || (chain && (slot > if get(row + VERSION) == 8 { 2 } else { 3 }
            || (get(entry + ACTIVE) == 1 && !children8(head, row, entry)))) {
        return INVALID;
    }
    let at = address(lo, hi);
    match slot {
        1 => take(row, entry),
        2 => {
            let last = refs(entry) == 1;
            if last && !can_release(head, row, 0) {
                return INVALID;
            }
            if chain && last {
                for i in 0..get(entry + DETAIL) {
                    let child = get(chain_buffers(head, entry) + i);
                    put(object_row(head, child) + CONTAINER, 0);
                    rebind(head, child, 0);
                }
            }
            let was = step(entry, false);
            if was == 1 {
                put(entry + SHARE_OPEN, 0);
                if get(entry + HELD) == 0 && get(entry + IMPLICIT) == 0 {
                    retire(head, entry);
                }
                device_release(head, row);
            }
            was.saturating_sub(1)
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
        write_unaligned(at as *mut u32, refs(entry));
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
    match slot {
        1 => {
            if get(block + REFS) == 0 {
                add_ref(row);
            }
            add_ref(block)
        }
        2 => {
            if get(block + REFS) == 1 {
                let record = open_block(head, block, false);
                if record == 0 || !valid_record(record) || !valid_saved(head, row, record)
                    || !can_release(head, row, block) {
                    return INVALID;
                }
                unbind_saved(head, record);
                give_pages(head, get(block + BLOCK_PAGE), get(block + BLOCK_LENGTH), 0);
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
        4 | 5 => replay_block(head, row, block, slot == 4),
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

unsafe fn guest_width(head: u32) -> u32 {
    get(objects(head) + GUEST_WIDTH)
}

// Translate only at Lock publication. All internal addressing stays in the run.
unsafe fn guest_bits(head: u32, width: u32, host: u64, size: u32) -> u64 {
    let root = objects(head);
    let length = pair(root + GUEST_LENGTH);
    let guest = if length == 0 { host } else {
        let Some(offset) = host.checked_sub(pair(root + HOST_START)) else { return 0 };
        if offset >= length || u64::from(size) > length - offset { return 0; }
        pair(root + GUEST_START) + offset
    };
    if guest_fits(width, guest, u64::from(size)) { guest } else { 0 }
}

unsafe fn pointer(at: u64, value: u64, width: u32) {
    output(at, 0, value as u32);
    if width == 8 { output(at, 1, (value >> 32) as u32); }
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
    let h = get(objects(head) + DRAW_LINK);
    (h == 0 || direct_draw::free(h, at, end)) && local_free(head, at, end)
}

unsafe fn local_free(head: u32, at: u64, end: u64) -> bool {
    let index = ranges(head);
    let next = lower_bound(index, at);
    (next == index + 1 || pair(next - 4).saturating_add(u64::from(get(next - 2))) <= at)
        && (next == index + 1 + get(index) * 4 || pair(next) >= end)
}

unsafe fn insert_range(head: u32, meta: u32, number: u32) {
    let index = ranges(head);
    let count = get(index);
    let at = lower_bound(index, pair(meta));
    let end = index + 1 + count * 4;
    core::ptr::copy(word(at), word(at + 4), (end - at) as usize);
    copy_nonoverlapping(word(meta), word(at), 3);
    put(at + 3, number);
    put(index, count + 1);
}

unsafe fn remove_range(head: u32, meta: u32) {
    let index = ranges(head);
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
    let map = page_map(head) + get(entry + PAGE);
    for page in 1..length.div_ceil(PAGE_WORDS) {
        if get(map + page) != get(entry + NUMBER) {
            return false;
        }
    }
    let at = pair(meta);
    let span = get(meta + SPAN);
    let index = ranges(head);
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
    let dc = get(entry + DC_HANDLE);
    if dc != 0 && (get(row + VERSION) != 9 || !matches!(kind, SURFACE | TEXTURE | CUBE)
        || get(entry + DC_PLACE) >= faces(kind) * levels || !matches!(format, 21..=25)
        || !lockable(entry, meta)) { return false; }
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
            if kind != SURFACE && !valid_dirt8(meta, kind, face, level) {
                return false;
            }
            let lock = lock_row(meta, face, level);
            let held = get(lock);
            if held == 0 {
                continue;
            }
            if dc != 0 || held > 2 || !lockable(entry, meta) {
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
    if size == 0 || get(ranges(head)) == row_count(head) {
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
    if (TEXTURE..=CUBE).contains(&kind) && usage & 3 == 0 && !depth_format(format) {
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
    if get(entry + DC_HANDLE) != 0 { return INVALID; }
    if held == 0 && !(kind == TEXTURE && lockable(entry, meta))
        && !(kind == CUBE && !view && !eight) {
        return INVALID;
    }
    let area = if held == 2 { u64::from(lock + 2) * 4 } else { 0 };
    let written = get(lock + 1) & (READ_ONLY | NO_DIRTY) == 0;
    if held != 0 && kind != SURFACE && written {
        merge(meta, face, level, area, kind == VOLUME);
    }
    if written || get(entry + POOL) != 1 {
        // A forgiven second unlock repeats the whole-level upload notice. It cannot
        // change bytes again or invalidate an already pending whole-level grant.
        if held == 0 && get(upload8(meta, kind, face, level)) & 3 == 2 { return OK; }
        revised(entry);
        if kind != SURFACE { soil8(meta, kind, face, level, area, 0); }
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
    let ptr = if packed { 4 } else { guest_width(head) };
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
            pointer(bits, 0, ptr);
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
    if get(entry + DC_HANDLE) != 0 || get(lock) != 0 || !lockable(entry, meta)
        || (clears && !within) || (strict && (!within
        || (area != 0 && blocks && (!aligned(input(area, 0), input(area, 2), w)
            || !aligned(input(area, 1), input(area, 3), h))))) {
        if clears {
            output(out, 0, 0);
            pointer(bits, 0, ptr);
        }
        if volume {
            pointer(bits, 0, ptr);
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
    let guest = guest_bits(head, ptr, base, length);
    if guest == 0 { return INVALID; }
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
    pointer(bits, guest + displacement as u64, ptr);
    OK
}

// A nested write extends the renderer's span. DISCARD alone does not move bytes.
// A caller with a retired spare can select it on the outermost writable DISCARD.
unsafe fn buffer_lock(
    head: u32, meta: u32, start: u32, size: u32, flags: u32, out: u64, ready: u32,
    resident: u32, rename: u32,
) -> u32 {
    let ptr = guest_width(head);
    let status = check_bytes(head, out, ready, ptr);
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
            pointer(out, 0, ptr);
        }
        return INVALID;
    }
    let end = if size == 0 { length } else { start + size };
    let storage = if rename == 0 { get(meta + CURRENT) } else { rename - 1 };
    let needed = storage * length + end;
    if resident < needed {
        return NEED_BYTES | needed;
    }
    let guest = guest_bits(head, ptr, pair(meta) + u64::from(storage * length + start),
        end - start);
    if guest == 0 { return INVALID; }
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
    pointer(out, guest, ptr);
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
                    if get(meta + NESTING) == 1 && get(meta + FLAGS) & READ_ONLY == 0 {
                        revised(entry);
                    }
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
        revised(entry);
        for level in 0..get(meta + LEVELS) {
            soil8(meta, kind, a, level, area, level);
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
    revised(other);
    if to != SURFACE { part8(dest, to, df, dl, x, y, x + (right - left), y + (bottom - top)); }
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
                revised(other);
                part8(dest, kind, face, to, left, top, right, bottom);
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
    revised(entry);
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
    revised(entry);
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
    let index = ranges(head);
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
    revised(entry);
    OK
}

// The implicit chain owns its surfaces independently of the current render bindings.
// The presentation parameters here use one word for HWND even on a wide guest.
unsafe fn pp_tail(head: u32) -> u32 {
    if guest_width(head) == 8 { 10 } else { 8 }
}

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

unsafe fn valid_parameters(at: u64, tail: u32, ex: bool, w: u32, h: u32) -> bool {
    let limit = match input(at, 6) {
        3 => 1,
        1 | 2 => if ex { 30 } else { 3 },
        5 if ex => 30,
        _ => return false,
    };
    w != 0 && h != 0 && input(at, 3) <= limit
        && (input(at, tail + 3) & 1 == 0 || input(at, 4) == 0)
        && matches!(input(at, tail + 5), 0 | 1 | 0x8000_0000)
}

unsafe fn surface_count(at: u64, tail: u32) -> u32 {
    input(at, 3).max(1) + u32::from(input(at, tail + 1) != 0)
}

// Exactly the zero-page rows reserve can use. Nothing claims them between check and commit.
unsafe fn free_objects(head: u32, mut need: u32) -> bool {
    for i in 0..row_count(head) {
        let entry = rows(head) + i * OBJECT_WORDS;
        let last = get(entry);
        if get(entry + ACTIVE) == 0 && !in_flight(head, last, false)
            && (last == 0 || (last >= OBJECT_BIT
            && object_row(head, last) == entry && last <= u32::MAX - SLOTS)) {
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
        let tail = pp_tail(head);
        let window = input(at, tail - guest_width(head) / 4);
        // The seam remembers the window of the last creation for later Reset calls.
        put(p + 7, if window == 0 { get(objects(head) + DEVICE_WINDOW) } else { window });
        put(p + 8, u32::from(input(at, tail) != 0));
        put(p + 9, u32::from(input(at, tail + 1) != 0));
        put(p + 10, input(at, tail + 2));
        put(p + 11, input(at, tail + 3));
        put(p + 13, input(at, tail + 5));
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
        if refs(entry) == 0 {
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
    let seven = get(row + VERSION) == 7;
    let shader = if seven { 0 } else { get(live + if eight { PIXEL8 } else { PS }) };
    let last = if seven { 4 } else if eight { 5 } else { 6 };
    if !eight && !seven && !suitable(head, row, PS, shader, true) {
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
            let sampler = if seven { live + STAGES + stage * STAGE_WIDTH + 11 }
                else { live + SAMPLERS + stage * SAMPLER_WIDTH };
            if !(1..=3).contains(&get(sampler + 5)) || !(1..=3).contains(&get(sampler + 6))
                || get(sampler + 7) > 2 {
                return 0x8876_0822;
            }
        }
    }
    if seven { return scalar7(head, at, ready, 1); }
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
        output(at, 10, refs(row));
        output(at, 11, u32::from(get(row + GAMMA_SET) != 0 && get(row + FEATURES) & 2 != 0
            && get(row + PARAMETERS + 8) == 0));
    }
    status
}

unsafe fn creation_parameters(head: u32, row: u32, at: u64, ready: u32) -> u32 {
    let ptr = guest_width(head);
    let status = check_bytes(head, at, ready, 8 + ptr * 2);
    if status == OK {
        output(at, 0, 0);
        output(at, 1, get(row + DEVICE_TYPE));
        pointer(at + 8, get(row + FOCUS) as i32 as i64 as u64, ptr);
        output(at, 2 + ptr / 4, get(row + BEHAVIOUR));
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

unsafe fn mode_fits(at: u64, tail: u32, mode: u64) -> bool {
    if input(at, tail) != 0 {
        return mode == 0;
    }
    mode != 0 && input(mode, 1) != 0 && input(mode, 2) != 0
        && input(mode, 1) == input(at, 0) && input(mode, 2) == input(at, 1)
}

unsafe fn check_present(
    head: u32, at: u64, ready: u32, mode: u64, available: u32,
) -> u32 {
    let size = (pp_tail(head) + 6) * 4;
    let first = check_bytes(head, at, ready, size);
    let second = if mode == 0 { OK } else { check(head, mode, available, 6) };
    if first == INVALID || second == INVALID || (mode != 0 && overlaps(at, size, mode, 24)) {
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
    let tail = pp_tail(head);
    if dest == INVALID || params == INVALID || (at != 0 && overlaps(at, (tail + 6) * 4, out, 4))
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
        || refused != 0 || (slot == 20 && !mode_fits(at, tail, mode)) || unlisted(head, at, tail) {
        output(out, 0, 0);
        return INVALID;
    }
    let w = if input(at, 0) == 0 { width } else { input(at, 0) };
    let h = if input(at, 1) == 0 { height } else { input(at, 1) };
    if !valid_parameters(at, tail, ex != 0, w, h) {
        output(out, 0, 0);
        return INVALID;
    }
    if !free_objects(head, 1 + surface_count(at, tail)) {
        output(out, 0, 0);
        return OUT_OF_MEMORY;
    }
    let Some(row) = claim(head, false) else {
        output(out, 0, 0);
        return OUT_OF_MEMORY;
    };
    let root = objects(head);
    let extended = u32::from(get(root + FORMATS) & EXTENDED_FLOATS != 0);
    init_device(head, row, input(at, tail + 1), f32::from_bits(get(root + ROOT_POINT)),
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
        5 => evict(head, row),
        6 => parent_root(head, row, at, ready),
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
        13 => additional9(head, row, a, b, at, ready, other, available),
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
        85 => process_vertices(head, id, a, b, c, d, e, lo, ready, available, 0, 0, 0),
        115..=117 => INVALID,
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
            if !mode_fits(at, pp_tail(head), other) {
                return INVALID;
            }
            reset9(head, row, a, b, c, at, ready, false, 0, 0)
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
    if !valid_surfaces(head, row) || (slot >= 10 && get(row + EX) == 0) { return INVALID; }
    let extra = number != get(row + CHAIN);
    let entry = object_row(head, number);
    if extra && (!object_valid(head, row, number, false) || get(entry + KIND) != CHAIN8
        || !children8(head, row, entry)) { return INVALID; }
    let at = address(lo, hi);
    match slot {
        1 | 2 | 8 => object(head, id, number, if slot == 8 { 3 } else { slot },
            lo, hi, ready, 0, 0, 0),
        3 if extra => {
            if get(row + STATUS) != OK { return if get(row + EX) != 0 { REMOVED } else { LOST }; }
            if get(row + FEATURES) & 16 == 0 { return UNSUPPORTED; }
            if get(row + EX) != 0 && get(row + OCCLUDED) != 0 { return 0x0876_0878; }
            put(entry + DETAIL + 1, get(entry + DETAIL + 1).wrapping_add(1));
            OK
        }
        3 => present9(head, row),
        5 if extra => {
            if index >= get(entry + DETAIL) { return INVALID; }
            let n = get(chain_buffers(head, entry) + index);
            let hr = scalar_out(head, at, ready, n);
            if hr == OK { take(row, object_row(head, n)); }
            hr
        }
        5 if index >= get(row + PARAMETERS + 3) || at == 0 => INVALID,
        5 => get_view(head, row, 18, 0, index, at, ready),
        7 => display9(head, row, false, at, ready, 0, 0),
        9 => {
            let tail = pp_tail(head);
            let ptr = guest_width(head);
            let status = check_bytes(head, at, ready, 4 * (tail + 6));
            if status == OK {
                let p = if extra { body(head, entry) } else { row + PARAMETERS };
                answer(at, p, 7);
                pointer(at + u64::from(tail * 4 - ptr), get(p + 7) as i32 as i64 as u64, ptr);
                answer(at + u64::from(tail * 4), p + 8, 6);
            }
            status
        }
        10 => scalar_out(head, at, ready, get(entry + DETAIL + u32::from(extra))),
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
            let parent = get(entry + CONTAINER);
            if get(row + VERSION) != 8 && (parent != 0 || (get(entry + IMPLICIT) != 0
                && get(entry + DETAIL + 2) == 1)) {
                let chain = if parent != 0 { parent } else { get(row + CHAIN) };
                let owner = object_row(head, chain);
                if parent != 0 && (!object_valid(head, row, parent, false)
                    || get(owner + KIND) != CHAIN8 || !children8(head, row, owner)) {
                    return INVALID;
                }
                take(row, owner);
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
    if size == 0 || get(ranges(head)) == row_count(head) {
        return OUT_OF_MEMORY;
    }
    let at = address(lo, hi);
    if (at == 0 && capacity != 0) || (at != 0 && check_bytes(head, at, size, size) != OK) {
        return INVALID;
    }
    if capacity < size || resident < size {
        return NEED_BYTES | size;
    }
    let map = page_map(head);
    let mut page = 0;
    while page < page_count(head) && get(map + page) != 0 {
        page += 1;
    }
    if page == page_count(head) {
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

unsafe fn replay_block(head: u32, row: u32, block: u32, capture: bool) -> u32 {
    let record = open_block(head, block, false);
    if record == 0 || !valid_record(record) {
        return INVALID;
    }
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
        close_block(head, block, false);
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
        if find(head, get(block), true, false) != Some(block) {
            return INVALID;
        }
        if slot != 56 {
            return replay_block(head, row, block, slot == 55);
        }
        let record = open_block(head, block, false);
        if record == 0 || !valid_record(record) || !valid_saved(head, row, record) {
            return INVALID;
        }
        unbind_saved(head, record);
        vacate_block(head, block);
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
    eager: bool, base: u64, resident: u32,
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
    for i in 0..row_count(head) {
        let entry = rows(head) + i * OBJECT_WORDS;
        if get(entry + OWNER) == get(row) && get(entry + ACTIVE) != 0 {
            if !object_valid(head, row, get(entry), false)
                || object_row(head, get(entry)) != entry {
                return INVALID;
            }
            held |= get(entry + POOL) == 0 && refs(entry) != 0;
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
    if eager {
        let hr = reset_space(head, row, at, 7, w, h, base, resident);
        if hr != OK { return hr; }
    }
    managed(head, row, true);
    drop_views(head, row);
    detach_surfaces(head, row);
    unbind(head, row + LIVE, ALL_BINDINGS);
    defaults9(row + LIVE, input(at, 8), f32::from_bits(get(row + POINT)), w, h);
    defaults8(row);
    put(row + SCENE, 0);
    put(row + STATUS, OK);
    adopt_surfaces(head, row, at, w, h, 0);
    if eager { reset_attach(head, row, base); }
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
    slots8(head, id, row, slot, a, b, c, d, e, f, lo, hi, ready, other_lo, other_hi, available)
}

/// A method of a Direct3D 8 device that was found.
#[inline(always)]
unsafe fn slots8(
    head: u32, id: u32, row: u32, slot: u32, a: u32, b: u32, c: u32, d: u32, e: u32, f: u32,
    lo: u32, hi: u32, ready: u32, other_lo: u32, other_hi: u32, available: u32,
) -> u32 {
    let at = address(lo, hi);
    let other = address(other_lo, other_hi);
    match slot {
        1 => add_ref(row),
        2 => if can_release(head, row, 0) { device_release(head, row) } else { INVALID },
        3 => get(row + STATUS),
        4 => available_texture_mem(head, row),
        6 => parent_root(head, row, at, ready),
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
        14 => reset8(head, row, a, b, c, at, ready, false, 0, 0),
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
        74 => process_vertices(head, id, a, b, c, d, 0, e, ready, available, lo, hi, f),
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
        5 if get(row + FEATURES) & 16 != 0 => OK,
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
    for i in 0..row_count(head) {
        let entry = rows(head) + i * OBJECT_WORDS;
        if get(entry + ACTIVE) != 1 || get(entry + OWNER) != get(row)
            || get(entry + KIND) != kind || get(entry + FORMAT) != handle {
            continue;
        }
        if object_row(head, get(entry)) != entry || !object_valid(head, row, get(entry), false) {
            return 0;
        }
        for page in 0..get(entry + LENGTH).div_ceil(PAGE_WORDS) {
            if get(page_map(head) + get(entry + PAGE) + page) != get(entry) {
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
    let extra = matches!(get(row + VERSION), 8 | 9) && (TEXTURE..=CUBE).contains(&kind);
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
    rects8(head, id, src, sf, sl, dst, df, dl, count, lo, hi, ready, pl, ph, available,
        read, write, false)
}

#[no_mangle]
pub unsafe extern "C" fn copy_blocks8(
    head: u32, id: u32, src: u32, sf: u32, sl: u32, dst: u32, df: u32, dl: u32, count: u32,
    lo: u32, hi: u32, ready: u32, pl: u32, ph: u32, available: u32, read: u32, write: u32,
) -> u32 {
    rects8(head, id, src, sf, sl, dst, df, dl, count, lo, hi, ready, pl, ph, available,
        read, write, true)
}

unsafe fn rects8(
    head: u32, id: u32, src: u32, sf: u32, sl: u32, dst: u32, df: u32, dl: u32, count: u32,
    lo: u32, hi: u32, ready: u32, pl: u32, ph: u32, available: u32, read: u32, write: u32,
    blocks: bool,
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
            if blocks && compressed(format) {
                let left = input(r, 0);
                let top = input(r, 1);
                let right = input(r, 2);
                let bottom = input(r, 3);
                if !aligned(left, right, w) || !aligned(top, bottom, h)
                    || !aligned(x, x + (right - left), dw)
                    || !aligned(y, y + (bottom - top), dh) { return INVALID; }
            }
        }
    }
    // The JS path addresses compressed copies in pixel rows. It can leave the level.
    if compressed(format) && !blocks { return UNSUPPORTED; }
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
        let a = src_base + u64::from(units(format, top) * src_pitch + units(format, left) * bytes);
        let b = dst_base + u64::from(units(format, y) * dst_pitch + units(format, x) * bytes);
        let length = if count == 0 { src_pitch } else { units(format, right - left) * bytes };
        let rows = units(format, bottom - top);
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
        revised(other);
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
unsafe fn chain_buffers(head: u32, chain: u32) -> u32 {
    if get(chain + LENGTH) == 0 { chain + DETAIL + 1 } else { body(head, chain) + 14 }
}

unsafe fn children8(head: u32, row: u32, chain: u32) -> bool {
    let list = chain_buffers(head, chain);
    for i in 0..get(chain + DETAIL) {
        let n = get(list + i);
        let entry = object_row(head, n);
        let mut holds = 1;
        for k in 0..4 { holds += u32::from(get(row + TARGETS + 3 * k) == n); }
        if !object_valid(head, row, n, false) || get(entry + KIND) != SURFACE
            || get(entry + DETAIL + 2) != 1 || get(entry + IMPLICIT) != 0
            || (get(row + VERSION) == 9 && get(entry + CONTAINER) != get(chain))
            || get(entry + HELD) != holds {
            return false;
        }
        for earlier in 0..i {
            if get(list + earlier) == n { return false; }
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
    let chain = reserve(head, row, CHAIN8, 0, 14 + count, false);
    if chain == 0 { return OUT_OF_MEMORY; }
    put(chain + DETAIL, count);
    let params = body(head, chain);
    clear(params, 14);
    put(params, w);
    put(params + 1, h);
    put(params + 2, input(at, 2));
    put(params + 3, count);
    put(params + 4, input(at, 4));
    for k in 5..13 { put(params + k + 1, input(at, k)); }
    for i in 0..count {
        let surface = reserve(head, row, SURFACE, 0, 0, true);
        put(surface + IMPLICIT, 0);
        put(surface + HELD, 1);
        put(surface + FORMAT, input(at, 2));
        put(surface + DETAIL, w);
        put(surface + DETAIL + 1, h);
        put(surface + DETAIL + 2, 1);
        put(surface + DETAIL + 3, input(at, 10) & 1);
        put(params + 14 + i, get(surface));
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
        3 if get(row + FEATURES) & 16 != 0 => {
            put(chain + DETAIL + 1, get(chain + DETAIL + 1).wrapping_add(1));
            OK
        }
        4 if index >= get(chain + DETAIL) => INVALID,
        4 => {
            let buffer = get(chain_buffers(head, chain) + index);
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
// Source fields carry byte offset, stream and component count. A fixed declaration
// may reorder them or split them across several streams.
unsafe fn cpu_field(head: u32, layout: u32, fvf: u32, field: u32) -> u32 {
    if layout == 0 {
        let value = field7(fvf, field);
        return (value & 0xffff_0000) | ((value & 65535) / 4);
    }
    let at = body(head, layout);
    if get(layout + KIND) == VS8 {
        let reg = if field == 0 { 0 } else if field == 1 { 3 } else { field + 3 };
        return declaration8(u64::from(at) * 4, get(layout + DETAIL), false, 0, 0, reg) as u32;
    }
    for i in 0..get(layout + LENGTH) / 2 - 1 {
        let pos = get(at + i * 2);
        let desc = get(at + i * 2 + 1);
        let ty = desc & 255;
        let index = desc >> 24;
        let usage = (desc >> 16) & 255;
        if matches!(usage, 6..=8 | 11..=13) { continue; }
        if desc & 0xff00 != 0 || pos & 65535 >= STREAMS { return u32::MAX; }
        let member = match usage {
            0 if index == 0 && matches!(ty, 2 | 3) => 0,
            1 if index == 0 && ty < 4 => 12,
            2 if index == 0 && matches!(ty, 4 | 5) => 13,
            3 if index == 0 && ty == 2 => 1,
            4 if ty == 0 => 14,
            5 if index < 8 && ty <= 3 => 4 + index,
            10 if index <= 1 && matches!(ty, 0..=4 | 8..=12 | 15 | 16) => 2 + index,
            _ => return u32::MAX,
        };
        if field == member {
            let width = if matches!(member, 2 | 3 | 13) { 1 } else { ty + 1 };
            return (pos & 0xffff_0000) | ((pos & 15) << 8) | width;
        }
    }
    0
}

unsafe fn cpu_format(head: u32, layout: u32, destination: bool) -> u32 {
    let at = body(head, layout);
    let mut format = 0;
    let mut sets = 0u32;
    for i in 0..get(layout + LENGTH) / 2 - 1 {
        let pos = get(at + 2 * i);
        let desc = get(at + 2 * i + 1);
        let ty = desc & 255;
        let index = desc >> 24;
        let usage = (desc >> 16) & 255;
        if destination && (pos & 65535 != 0 || desc & 0xff00 != 0) { return 0; }
        match usage {
            0 if ty == 2 || ty == 3 => format |= if ty == 3 { 0x4002 } else { 2 },
            9 if ty == 3 && destination => format |= 4,
            1 if ty <= 3 => format = (format & !0x400e) | (6 + ty * 2),
            2 if matches!(ty, 4 | 5) => {
                let position = (format & 14) + 2;
                format = (format & !14) | position.min(14) | if ty == 5 { 4096 } else { 32768 };
            }
            3 if ty == 2 => format |= 16,
            4 if ty == 0 => format |= 32,
            10 if index < 2 => format |= 64 << index,
            5 if index < 8 && ty <= 3 => {
                sets |= 1 << index;
                format |= ((ty + 3) & 3) << (16 + 2 * index);
            }
            6..=8 | 11..=13 if !destination => {}
            _ => return 0,
        }
    }
    if sets & (sets + 1) != 0 { return 0; }
    format |= sets.count_ones() << 8;
    if destination {
        if expand_fvf(0, format, false) != get(layout + LENGTH) { return 0; }
        let mut offset = 0;
        for i in 0..get(layout + LENGTH) / 2 - 1 {
            let ty = get(at + 2 * i + 1) & 255;
            if get(at + 2 * i) != offset << 16 { return 0; }
            offset += if ty < 4 { (ty + 1) * 4 } else { 4 };
        }
    }
    format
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

// The common arithmetic reads the D3D7 matrix slots. Populate only its inputs, in
// process scratch, after every grant has been checked. Shader constants stay intact.
unsafe fn cpu_state(head: u32, live: u32) -> u32 {
    let row = objects(head) + CPU_ROW;
    let state = row + LIVE;
    copy_nonoverlapping(word(live), word(state), VS_F as usize);
    put(state + POWER7, get(live + MATERIAL + 16));
    for key in 1..=6 {
        let source = if key == 1 { 256 } else if key < 4 { key } else { 253 + key };
        let m = lookup(live + TRANSFORMS, MATRIX_ROW, source);
        let to = map7(state, key);
        if m == 0 { identity(u64::from(to) * 4); }
        else { copy_nonoverlapping(word(m + 1), word(to), 16); }
    }
    let sorted = objects(head) + CPU_LIGHTS;
    let mut n = 0;
    for i in 0..get(live + LIGHTS) {
        let light = live + LIGHTS + 1 + i * LIGHT_ROW;
        if get(light + ENABLED) == 0 { continue; }
        let mut j = n;
        while j > 0 && get(get(sorted + j - 1)) > get(light) {
            put(sorted + j, get(sorted + j - 1));
            j -= 1;
        }
        put(sorted + j, light);
        n += 1;
    }
    put(state + LIST7, n);
    row
}

#[no_mangle]
pub unsafe extern "C" fn process_vertices(
    head: u32, id: u32, start: u32, index: u32, count: u32, number: u32, declaration: u32,
    flags: u32, read: u32, write: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let live = row + LIVE;
    if !valid_live(head, row) { return INVALID; }
    let to = resource_entry(head, row, number);
    if to == 0 || get(to + KIND) != VERTEX_BUFFER { return INVALID; }
    let eight = get(row + VERSION) == 8;
    let mut target = get(to + FORMAT);
    if declaration != 0 {
        if eight || !object_valid(head, row, declaration, false) { return INVALID; }
        let d = object_row(head, declaration);
        if get(d + KIND) != DECLARATION { return INVALID; }
        target = if get(d + FORMAT) != 0 { get(d + FORMAT) } else { cpu_format(head, d, true) };
    }
    if target & 14 == 0 || (target >> 8) & 15 > 8 { return INVALID; }
    let mut layout = 0;
    let mut source = get(live + VERTEX8);
    if eight {
        if source & 1 != 0 {
            layout = shader8(head, row, VS8, source);
            if layout == 0 || get(layout + DETAIL) != get(layout + LENGTH)
                || get(layout + DETAIL + 1) & (1 << 17) == 0 { return INVALID; }
            source = 2;
            for k in 0..8 {
                let f = cpu_field(head, layout, 0, k + 4);
                if f == 0 { break; }
                source += 256;
                source |= ((f + 2) & 3) << (16 + 2 * k);
            }
            if cpu_field(head, layout, 0, 1) != 0 { source |= 16; }
        }
    } else {
        if get(live + VS) != 0 || get(live + DECL) == 0 { return INVALID; }
        layout = object_row(head, get(live + DECL));
        source = get(layout + FORMAT);
        if source == 0 { source = cpu_format(head, layout, false); }
        else { layout = 0; }
    }
    if matches!(source & 14, 0 | 4) || (source >> 8) & 15 > 8 { return INVALID; }
    let dest = body(head, to);
    let stride = field7(target, 19);
    if stride < 12 { return INVALID; }
    let total = get(dest + WIDTH) / stride;
    if index > total || count > total - index { return INVALID; }
    let mut required = 0;
    let mut alias = false;
    let blend = blend7(source, get(live + 151));
    let separate = layout != 0 && !eight && cpu_field(head, layout, source, 12) != 0;
    for k in 0..if layout != 0 && !eight { 15 } else { 12 } {
        let field = cpu_field(head, layout, source, k);
        if field == u32::MAX || (field == 0 && k == 0) { return INVALID; }
        if field == 0 { continue; }
        let stream = (field >> 8) & 15;
        let bound = get(live + SOURCES + stream);
        let entry = resource_entry(head, row, bound);
        let step = get(live + STRIDES + stream);
        if entry == 0 || step == 0 || get(entry + KIND) != VERTEX_BUFFER { return INVALID; }
        let data = body(head, entry);
        let offset = get(live + OFFSETS + stream);
        if offset > get(data + WIDTH) { return INVALID; }
        let vertices = (get(data + WIDTH) - offset) / step;
        let width = if k == 0 && !separate { (field & 255).max(3 + blend) } else { field & 255 };
        if start > vertices || count > vertices - start || (field >> 16) + width * 4 > step
            || (k == 12 && width < blend) { return INVALID; }
        required = required.max(get(data + SPAN));
        alias |= bound == number;
    }
    if count == 0 { return OK; }
    let trailing = target & 14 != 4 && index + count < total;
    let bytes = count * stride + if trailing { 4 } else { 0 };
    let scratch = address(lo, hi);
    if alias && scratch != 0 && check_bytes(head, scratch, ready, bytes) == INVALID {
        return INVALID;
    }
    if read < required { return NEED_BYTES | required; }
    if write < get(dest + SPAN) { return NEED_BYTES | get(dest + SPAN); }
    if alias && (scratch == 0 || ready < bytes) { return NEED_BYTES | bytes; }
    let temp = cpu_state(head, live);
    let state = temp + LIVE;
    clear(state + STREAM7, 19 * 3);
    for k in 0..if separate { 13 } else { 12 } {
        let field = cpu_field(head, layout, source, k);
        if field == 0 { continue; }
        let stream = (field >> 8) & 15;
        let p = body(head, object_row(head, get(live + SOURCES + stream)));
        let step = get(live + STRIDES + stream);
        let at = pair(p) + u64::from(get(p + CURRENT) * get(p + WIDTH)
            + get(live + OFFSETS + stream) + start * step + (field >> 16));
        let cell = state + STREAM7 + 3 * k;
        put(cell, at as u32);
        put(cell + 1, (at >> 32) as u32);
        put(cell + 2, step);
    }
    let base = pair(dest) + u64::from(get(dest + CURRENT) * get(dest + WIDTH) + index * stride);
    if alias { copy_nonoverlapping(base as *const u8, scratch as *mut u8, bytes as usize); }
    project7(head, temp, source, 0, 0, if alias { scratch } else { base }, target,
        count, 0x400, flags, trailing, false);
    if alias { copy_nonoverlapping(scratch as *const u8, base as *mut u8, bytes as usize); }
    revised(to);
    OK
}

// Direct3D 7 uses the same generations and storage as 8 and 9. Its fixed function state
// occupies the otherwise unused shader banks. No earlier version dispatch accepts this row.
const BAD7: u32 = 0x8007_0057;
const DD7: u32 = 0x8876_0000;
const ONE7: u32 = 0x3f80_0000;
const VB7: u32 = 701;
const EXEC7: u32 = 702;
const IMAGE7: u32 = 703;
const LAMP7: u32 = 704;
const MATRIX7: u32 = 705;
const MAT7: u32 = 706;
const PORT7: u32 = 707;
const LINK7: u32 = 31;
// Multiple GetHandle calls for one material share the first handle's data page.
const SOURCE_MAT7: u32 = 20;
const REQUESTER7: u32 = 21;
const MATERIAL_OWNER7: u32 = 22;
const KEYS7: u32 = VS_F;
const MAP7: u32 = KEYS7 + 1;
const BOUND7: u32 = MAP7 + 24 * 16;
const POWER7: u32 = BOUND7 + 24;
const LS7: u32 = POWER7 + 1;
const STATS7: u32 = LS7 + 9;
const LIST7: u32 = STATS7 + 5;
const NEXT7: u32 = LIST7 + 4;
const PORT_ID7: u32 = NEXT7 + 4;
const PROJ7: u32 = PORT_ID7 + 1;
const TMP7: u32 = PROJ7 + 16;
const WV7: u32 = TMP7 + 32;
const NORMAL7: u32 = WV7 + 4 * 32;
const INVERT7: u32 = NORMAL7 + 4 * 32;
const TERMS7: u32 = INVERT7 + 64;
const STREAM7: u32 = TERMS7 + 18;
const WEAK7: u32 = STREAM7 + 19 * 3;
const BLEND7: u32 = WEAK7 + 1;
const BUILD7: u32 = BLEND7 + 1;
const BY_HANDLE7: u32 = BUILD7 + 9;
const _: () = assert!(BY_HANDLE7 < VS_I);
const HANDLE7: u32 = 16;
const SERIAL7: u32 = 708;
const PALETTED7: u32 = 0x1828;

fn key7(key: u32) -> bool {
    matches!(key, 1..=6 | 16..=23)
}

fn render7(key: u32, legacy: bool) -> bool {
    key <= 152 && (render8(key) || matches!(key, 2..=6 | 11..=13 | 17..=18 | 31..=33
        | 39 | 41 | 43..=46 | 49..=51 | 64..=95 | 138 | 144)
        || (legacy && matches!(key, 1 | 21)))
}

fn map7(live: u32, key: u32) -> u32 {
    live + MAP7 + key * 16
}

fn short7(size: u64) -> u32 {
    if size <= u64::from(MAX_SPAN) { NEED_BYTES + size as u32 } else { NEED_BYTES }
}

unsafe fn range7(head: u32, at: u64, length: u64) -> bool {
    let Some(end) = at.checked_add(length) else { return false };
    let start = u64::from(head) * 4;
    at != 0 && end <= memory_bytes()
        && (end <= start || at >= start + u64::from(get(head + WORDS)) * 4)
        && vacant(head, at, end)
}

unsafe fn span7(head: u32, at: u64, ready: u32, length: u32) -> u32 {
    if !range7(head, at, u64::from(length)) { return BAD7; }
    if ready < length { short7(u64::from(length)) } else { OK }
}

unsafe fn scalar7(head: u32, at: u64, ready: u32, value: u32) -> u32 {
    if at == 0 { return OK; }
    let hr = span7(head, at, ready, 4);
    if hr == OK { output(at, 0, value); }
    hr
}

// One page per object. A link is a generation-checked number, never a guest address.
unsafe fn page7(head: u32, owner: u32, number: u32, kind: u32) -> u32 {
    let entry = object_row(head, number);
    let page = get(entry + PAGE);
    if number < OBJECT_BIT || get(entry) != number || get(entry + OWNER) != owner
        || get(entry + KIND) != kind || get(entry + ACTIVE) != 1
        || get(entry + LENGTH) != PAGE_WORDS || page >= page_count(head)
        || get(page_map(head) + page) != number {
        return 0;
    }
    body(head, entry)
}

fn shared7(kind: u32) -> bool {
    kind == MATRIX7 || kind == MAT7
}

unsafe fn list7(head: u32, live: u32, kind: u32) -> u32 {
    if shared7(kind) { objects(head) + SHARED7 + (kind - MATRIX7) }
    else { live + LIST7 + (kind - LAMP7) }
}

unsafe fn locate7(head: u32, row: u32, kind: u32, key: u32) -> u32 {
    let mut n = get(list7(head, row + LIVE, kind));
    let owner = if shared7(kind) { 0 } else { get(row) };
    let mut left = row_count(head);
    while n != 0 {
        let p = page7(head, owner, n, kind);
        if p == 0 || left == 0 { return 0; }
        left -= 1;
        if get(p) == key {
            if kind == MAT7 { return page7(head, 0, get(p + SOURCE_MAT7), MAT7); }
            return p;
        }
        n = get(p + LINK7);
    }
    0
}

unsafe fn push7(head: u32, row: u32, kind: u32, key: u32) -> u32 {
    let entry = reserve(head, row, kind, 0, PAGE_WORDS, true);
    if entry == 0 { return 0; }
    if shared7(kind) { put(entry + OWNER, 0); }
    let p = body(head, entry);
    clear(p, PAGE_WORDS);
    put(p, key);
    if kind == MAT7 {
        put(p + SOURCE_MAT7, get(entry));
        put(p + REQUESTER7, get(row));
    }
    let mut tail = list7(head, row + LIVE, kind);
    while get(tail) != 0 {
        tail = body(head, object_row(head, get(tail))) + LINK7;
    }
    put(tail, get(entry));
    p
}

unsafe fn erase7(head: u32, row: u32, kind: u32, key: u32) -> bool {
    let mut link = list7(head, row + LIVE, kind);
    while get(link) != 0 {
        let entry = object_row(head, get(link));
        let p = body(head, entry);
        if get(p) == key {
            put(link, get(p + LINK7));
            retire(head, entry);
            return true;
        }
        link = p + LINK7;
    }
    false
}

unsafe fn release_material7(head: u32, row: u32, source: u32) {
    let mut link = list7(head, row + LIVE, MAT7);
    while get(link) != 0 {
        let entry = object_row(head, get(link));
        let p = body(head, entry);
        if get(p + SOURCE_MAT7) == source {
            put(link, get(p + LINK7));
            retire(head, entry);
        } else {
            link = p + LINK7;
        }
    }
}

unsafe fn linked7(head: u32) -> u32 { get(objects(head) + DRAW_LINK) }

unsafe fn shape7(head: u32, number: u32, field: u32) -> u32 {
    if number < OBJECT_BIT { direct_draw::shape(linked7(head), number, field) }
    else { get(image7(head, number) + field) }
}

unsafe fn handle_cell7(head: u32, number: u32) -> u32 {
    if number < OBJECT_BIT { direct_draw::handle(linked7(head), number) }
    else { image7(head, number) + HANDLE7 }
}

unsafe fn image7(head: u32, number: u32) -> u32 {
    if number < OBJECT_BIT { return direct_draw::image(linked7(head), number); }
    let p = page7(head, 0, number, IMAGE7);
    if p == 0 || get(p) == 0 || get(p + 1) == 0 || get(p + 4) > 3
        || refs(object_row(head, number)) == 0 {
        return 0;
    }
    p
}

unsafe fn drop_image7(head: u32, number: u32) -> u32 {
    let entry = object_row(head, number);
    let n = release(entry);
    if n == 0 {
        let p = body(head, entry);
        if get(p + PIXELS7 + SPAN) != 0 { release_ranges7(head, p + PIXELS7, level_size7(p)); }
        retire(head, entry);
    }
    n
}

// The handle namespace lasts for the run, even across a gap without any surfaces.
unsafe fn handle7(head: u32, cell: u32, out: u64) -> u32 {
    if get(cell) == 0 {
        let mut serial = 0;
        for i in 0..row_count(head) {
            let entry = rows(head) + i * OBJECT_WORDS;
            if get(entry + ACTIVE) != 0 && get(entry + KIND) == SERIAL7 {
                serial = page7(head, 0, get(entry), SERIAL7);
                if serial == 0 { return BAD7; }
                break;
            }
        }
        if serial == 0 {
            let entry = reserve(head, head, SERIAL7, 0, PAGE_WORDS, true);
            if entry == 0 { return OUT_OF_MEMORY; }
            put(entry + OWNER, 0);
            serial = body(head, entry);
            put(serial, 1);
        }
        let next = get(serial);
        if next == 0 { return OUT_OF_MEMORY; }
        put(cell, next);
        put(serial, next.wrapping_add(1));
    }
    output(out, 0, get(cell));
    OK
}

unsafe fn resolve7(head: u32, key: u32) -> u32 {
    if key == 0 { return 0; }
    let dd = direct_draw::resolve(linked7(head), key);
    if dd != 0 { return dd; }
    for i in 0..row_count(head) {
        let entry = rows(head) + i * OBJECT_WORDS;
        if get(entry + ACTIVE) == 1 && get(entry + KIND) == IMAGE7 {
            let number = get(entry);
            let p = image7(head, number);
            if p != 0 && get(p + HANDLE7) == key { return number; }
        }
    }
    0
}

// A surface identity and the shape used by target and texture checks, shared across devices.
#[no_mangle]
pub unsafe extern "C" fn surface7(
    head: u32, number: u32, slot: u32, width: u32, height: u32, caps: u32,
    format: u32, flags: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    if (1..=4).contains(&slot) {
        if !valid_image7(head, number) { return BAD7; }
        let entry = object_row(head, number);
        if slot == 3 {
            let out = address(lo, hi);
            let hr = span7(head, out, ready, 4);
            if hr != OK { return hr; }
            return handle7(head, handle_cell7(head, number), out);
        }
        if slot == 4 {
            if !valid_image7(head, width) { return BAD7; }
            let a = handle_cell7(head, number);
            let b = handle_cell7(head, width);
            let first = get(a);
            if first == 0 || get(b) == 0 { return BAD7; }
            put(a, get(b));
            put(b, first);
            return OK;
        }
        if number < OBJECT_BIT {
            return direct_draw::dd_ref(linked7(head), number, slot, 7);
        }
        if slot == 2 {
            if refs(entry) <= get(entry + HELD) { return BAD7; }
            return drop_image7(head, number);
        }
        return add_ref(entry);
    }
    if number != 0 || slot != 0 || width == 0 || height == 0 || flags > 3 { return BAD7; }
    let out = address(lo, hi);
    let hr = span7(head, out, ready, 4);
    if hr != OK { return hr; }
    let entry = reserve(head, head, IMAGE7, 0, PAGE_WORDS, true);
    if entry == 0 { return OUT_OF_MEMORY; }
    put(entry + OWNER, 0);
    put(entry + REFS, 1);
    put(entry + COUNT, 0);
    let p = body(head, entry);
    clear(p, PAGE_WORDS);
    put(p, width);
    put(p + 1, height);
    put(p + 2, caps);
    put(p + 3, format);
    put(p + 4, flags);
    output(out, 0, get(entry));
    OK
}

unsafe fn bind_image7(head: u32, cell: u32, number: u32) {
    let old = get(cell);
    if old == number { return; }
    if number != 0 && number < OBJECT_BIT {
        direct_draw::pin(linked7(head), number, true);
    } else if number != 0 {
        let entry = object_row(head, number);
        add_ref(entry);
        put(entry + HELD, get(entry + HELD) + 1);
    }
    if old != 0 && old < OBJECT_BIT {
        direct_draw::pin(linked7(head), old, false);
    } else if old != 0 {
        let entry = object_row(head, old);
        put(entry + HELD, get(entry + HELD) - 1);
        drop_image7(head, old);
    }
    put(cell, number);
}

unsafe fn device7(head: u32, id: u32) -> u32 {
    if id == 0 || id >= OBJECT_BIT { return 0; }
    let slot = (id - 1) & (generation(head) - 1);
    if slot >= get(head + DEVICES) { return 0; }
    let row = first(head, false) + slot * DEVICE_WORDS;
    let live = row + LIVE;
    if get(row) != id || get(row + VERSION) != 7 || get(row + ACTIVE) != 1
        || !matches!(get(row + BEHAVIOUR), 1..=3 | 7) || get(row + SCENE) > 1
        || refs(row) == 0 || get(row + CHAIN) > refs(row)
        || get(row + CHAIN) > row_count(head) || get(live + BLEND7) > 1
        || get(live + BY_HANDLE7) > u32::from(get(row + BEHAVIOUR) != 7)
        || (get(live + BY_HANDLE7) == 0 && get(live + WEAK7) != 0)
        || (get(live + BY_HANDLE7) != 0 && get(row + TARGETS + 1) != 0)
        || (get(row + BEHAVIOUR) != 7 && get(row + RECORDING) != 0)
        || get(row + RECORDING) > 1 || !(1..=3).contains(&get(row + DEVICE_TYPE))
        || get(live + KEYS7) & !0xff007e != 0 || get(live + VIEWPORT + 2) == 0
        || get(live + VIEWPORT + 3) == 0 || get(row + TARGETS) == 0
        || (get(row + RECORDING) != 0 && !mask7(row + PENDING)) {
        return 0;
    }
    if get(row + ROOT_ID) != 0 && !direct_draw::root_pinned(linked7(head), get(row + ROOT_ID)) {
        return 0;
    }
    for i in 0..9 {
        let n = get(row + TARGETS + i);
        if n == 0 { continue; }
        let entry = object_row(head, n);
        let holds = if n < OBJECT_BIT { direct_draw::pins(linked7(head), n) }
            else { get(entry + HELD) };
        if !valid_image7(head, n) || holds == 0
            || (n >= OBJECT_BIT && holds > refs(entry)) { return 0; }
        if i != 0 {
            let mut used = 1;
            for k in 0..i {
                used += u32::from(get(row + TARGETS + k) == n);
            }
            if used > holds { return 0; }
        }
    }
    for kind in LAMP7..=PORT7 {
        let shared = shared7(kind);
        let owner = if shared { 0 } else { id };
        let next = if shared { get(objects(head) + SERIALS7 + (kind - MATRIX7)) } else { 0 };
        let mut last = 0;
        let mut n = get(list7(head, live, kind));
        let mut remaining = row_count(head);
        while n != 0 {
            let p = page7(head, owner, n, kind);
            if p == 0 || remaining == 0 || (kind == LAMP7 && get(p + ENABLED) > 1)
                || (kind == PORT7 && (get(p + 1) > 1 || (get(p) >= OBJECT_BIT
                    && (old_entry(head, n, PORT7) == 0 || get(p) != n
                        || !old_list(head, object_row(head, n)))))) { return 0; }
            if shared && (get(p) <= last || (next != 0 && get(p) >= next)) { return 0; }
            if kind == MAT7 {
                let source = get(p + SOURCE_MAT7);
                let data = page7(head, 0, source, MAT7);
                if data == 0 || get(data + SOURCE_MAT7) != source || get(data) > get(p)
                    || get(p + REQUESTER7) == 0 { return 0; }
            }
            last = get(p);
            remaining -= 1;
            n = get(p + LINK7);
        }
    }
    if !valid_build7(head, row) { return 0; }
    let port = get(live + PORT_ID7);
    if port != 0 && locate7(head, row, PORT7, port) == 0 { return 0; }
    row
}

unsafe fn release7(head: u32, row: u32) -> u32 {
    if refs(row) == 1 {
        let builder = row + LIVE + BUILD7;
        if get(builder + SPAN) != 0 { release_ranges7(head, builder, built7(builder)); }
        let mut next = get(list7(head, row + LIVE, PORT7));
        while next != 0 {
            let entry = object_row(head, next);
            next = get(body(head, entry) + LINK7);
            if get(entry + FORMAT) == PORT7 { attach_port(head, row, entry, false); }
        }
        for i in 0..9 { bind_image7(head, row + TARGETS + i, 0); }
        let root = get(row + ROOT_ID);
        if root != 0 { direct_draw::pin_root(linked7(head), root, false); }
        for kind in LAMP7..=PORT7 {
            if shared7(kind) { continue; }
            let mut n = get(list7(head, row + LIVE, kind));
            while n != 0 {
                let entry = object_row(head, n);
                n = get(body(head, entry) + LINK7);
                retire(head, entry);
            }
        }
        for i in 0..get(head + BLOCKS) {
            let b = first(head, true) + i * BLOCK_WORDS;
            if get(b + ACTIVE) != 0 && get(b + OWNER) == get(row) { vacate_block(head, b); }
        }
    }
    release(row)
}

unsafe fn guid7(at: u64) -> u32 {
    let a = input(at, 0);
    let b = input(at, 1);
    let c = input(at, 2);
    let d = input(at, 3);
    if a == 0xa4665c60 && b == 0x11cf2673 && c == 0xaa001aa3 && d == 0x5633b900 {
        1
    } else if a == 0x84e63de0 && b == 0x11cf46aa && c == 0x00006f81 && d == 0x6e1520c0 {
        2
    } else if a == 0xf5049e78 && b == 0x11d24861 && c == 0xa00007a4 && d == 0xa82906c9 {
        3
    } else { 0 }
}

#[no_mangle]
pub unsafe extern "C" fn create7(
    head: u32, version: u32, target: u32, lo: u32, hi: u32, ready: u32,
    out_lo: u32, out_hi: u32, writable: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let at = address(lo, hi);
    let out = address(out_lo, out_hi);
    let hr = span7(head, at, ready, 16);
    let result = span7(head, out, writable, 4);
    if !matches!(version, 1..=3 | 7) || hr == BAD7 || result == BAD7
        || overlaps(at, 16, out, 4) { return BAD7; }
    if hr != OK { return hr; }
    let ty = guid7(at);
    if ty == 0 || (version != 7 && ty == 3) { return DD7 + 255; }
    let p = image7(head, target);
    if !valid_image7(head, target) { return BAD7; }
    if !direct_draw::can_pin(linked7(head), target) { return OUT_OF_MEMORY; }
    let caps = shape7(head, target, 2);
    let indexed = shape7(head, target, 3) & PALETTED7 != 0;
    if caps & 0x22000 != 0x2000 { return DD7 + 100; }
    if indexed && shape7(head, target, 4) & 1 == 0 { return DD7 + 572; }
    if ty != 1 && caps & 0x800 != 0 { return DD7 + 747; }
    if indexed && (ty != 1 || version == 7) {
        return if caps & 0x800 != 0 { 0x8000_4005 } else { DD7 + 145 };
    }
    if result != OK { return result; }
    let root = direct_draw::root_of(linked7(head), target);
    if root != 0 && direct_draw::dd_ref(linked7(head), root, 4, 0) >= 0x7fff_ffff {
        return OUT_OF_MEMORY;
    }
    let Some(row) = claim(head, false) else { return OUT_OF_MEMORY };
    clear(row + VERSION, DEVICE_WORDS - VERSION);
    put(row + VERSION, 7);
    if root != 0 {
        direct_draw::pin_root(linked7(head), root, true);
        put(row + ROOT_ID, root);
    }
    put(row + BEHAVIOUR, version);
    put(row + DEVICE_TYPE, ty);
    put(row + NEXT_BLOCK8, 1);
    bind_image7(head, row + TARGETS, target);
    let live = row + LIVE;
    defaults9(live, shape7(head, target, 4) & 2, 1.0, get(p), get(p + 1));
    defaults8(row);
    clear(live + MATERIAL, 17);
    clear(live + CLIP_STATUS, 8);
    for key in 1..24 { identity(u64::from(map7(live, key)) * 4); }
    identity(u64::from(live + PROJ7) * 4);
    put(live + NEXT7 + (PORT7 - LAMP7), 1);
    if version != 7 {
        put(live + BLEND7, 1);
        put(live + 143, 1);
        put(live + 29, u32::from(version < 3));
        put(live + 41, u32::from(version == 1));
        put(live + 21, 2);
        for key in 1..=49 {
            if matches!(key, 3 | 17 | 18 | 44 | 45 | 49) { put(live + key, 1); }
        }
        put(live + LS7 + 3, 2);
        put(live + LS7 + 6, ONE7);
        put(live + LS7 + 7, ONE7);
        put(live + LS7 + 8, 1);
    }
    output(out, 0, get(row));
    OK
}

unsafe fn caps7(at: u64, ty: u32) {
    write_bytes(at as *mut u8, 0, 236);
    let common = 0x2ff1;
    let hardware = if ty == 1 { 0 } else { 0x88000 };
    output(at, 0, common | hardware | (u32::from(ty == 3) << 16));
    primitive_caps7(at + 4, false);
    output(at, 29, 0x500);
    output(at, 30, 0x500);
    output(at, 31, 1);
    output(at, 32, 1);
    output(at, 33, 2048);
    output(at, 34, 2048);
    output(at, 35, 8192);
    output(at, 37, 1);
    output(at, 43, 255);
    output(at, 44, 8);
    output(at, 45, 0x2ff);
    output(at, 46, 0x80008);
    output(at, 47, 8);
    output(at, 48, 1e10f32.to_bits());
    if ty == 1 {
        output(at, 49, 0xa4665c60);
        output(at, 50, 0x11cf2673);
        output(at, 51, 0xaa001aa3);
        output(at, 52, 0x5633b900);
    } else if ty == 2 {
        output(at, 49, 0x84e63de0);
        output(at, 50, 0x11cf46aa);
        output(at, 51, 0x00006f81);
        output(at, 52, 0x6e1520c0);
    } else {
        output(at, 49, 0xf5049e78);
        output(at, 50, 0x11d24861);
        output(at, 51, 0xa00007a4);
        output(at, 52, 0xa82906c9);
    }
}

// Matrices have one selection bit per transform. An unwritten identity is absent in a
// predefined block, but captured as identity by a recording naming that transform.
unsafe fn mask7(record: u32) -> bool {
    if get(record + MASK + KEYS7) & !0xff007e != 0 { return false; }
    for i in 0..MASK {
        let mut bits = get(record + i);
        while bits != 0 {
            let k = i * 32 + bits.trailing_zeros();
            bits &= bits - 1;
            if k >= SAMPLERS || (k < STAGES && !render7(k, true))
                || (k >= STAGES && !matches!((k - STAGES) % STAGE_WIDTH, 1..=11 | 13..=24)) {
                return false;
            }
        }
    }
    true
}

unsafe fn copy_block7(record: u32, from: u32, to: u32) {
    for group in 0..SAMPLERS.div_ceil(32) {
        let mut bits = get(record + group);
        while bits != 0 {
            let k = group * 32 + bits.trailing_zeros();
            bits &= bits - 1;
            put(to + k, get(from + k));
        }
    }
    let keys = get(record + MASK + KEYS7);
    for key in 1..24 {
        if keys & (1 << key) != 0 {
            copy_nonoverlapping(word(map7(from, key)), word(map7(to, key)), 16);
        }
    }
    put(to + KEYS7, get(to + KEYS7) | keys);
}

unsafe fn block7(head: u32, row: u32, slot: u32, a: u32, at: u64, ready: u32) -> u32 {
    let live = row + LIVE;
    let pending = row + PENDING;
    let writing = get(row + RECORDING) != 0;
    if writing && !matches!(slot, 23 | 41) { return DD7 + 2101; }
    if slot == 22 {
        begin(row);
        put(pending + MASK + KEYS7, 0);
        return OK;
    }
    if slot == 23 || slot == 42 {
        if slot == 23 && !writing { return DD7 + 2102; }
        if slot == 42 && !(1..=3).contains(&a) { return BAD7; }
        if at != 0 || slot == 42 {
            let hr = span7(head, at, ready, 4);
            if hr != OK { return hr; }
        }
        let handle = get(row + NEXT_BLOCK8);
        if handle == 0 { return OUT_OF_MEMORY; }
        let record = work(head);
        let saved = record + MASK;
        if slot == 23 {
            copy_nonoverlapping(word(pending), word(record), MASK as usize);
            put(saved + KEYS7, get(pending + MASK + KEYS7));
            copy_block7(record, pending + MASK, saved);
        } else {
            clear(record, MASK);
            if a != 3 {
                for k in 0..=152 {
                    if render7(k, true) { include(record, k); }
                }
                for i in 0..8 {
                    for k in 1..=24 {
                        if k != 12 { include(record, STAGES + i * STAGE_WIDTH + k); }
                    }
                }
            }
            put(saved + KEYS7, if a == 2 { 0 } else { get(live + KEYS7) });
            copy_block7(record, live, saved);
        }
        let block = claim_block(head, row, record, true);
        if block == 0 { return OUT_OF_MEMORY; }
        put(block + REFS, handle);
        put(row + NEXT_BLOCK8, handle.wrapping_add(1));
        close_block(head, block, true);
        if slot == 23 { put(row + RECORDING, 0); }
        if at != 0 { output(at, 0, handle); }
        return OK;
    }
    for i in 0..get(head + BLOCKS) {
        let block = first(head, true) + i * BLOCK_WORDS;
        if get(block + ACTIVE) != 1 || get(block + OWNER) != get(row)
            || get(block + REFS) != a { continue; }
        let record = open_block(head, block, true);
        if record == 0 || !mask7(record) { return BAD7; }
        if slot == 41 {
            vacate_block(head, block);
        } else if slot == 40 {
            copy_block7(record, live, record + MASK);
            close_block(head, block, true);
        } else {
            copy_block7(record, record + MASK, live);
        }
        return OK;
    }
    DD7 + 2100
}

fn filter7(key: u32, value: u32, reading: bool) -> u32 {
    if key == 18 {
        return if reading { value.wrapping_add(1) } else { value.wrapping_sub(1) };
    }
    if key != 16 || !(3..=5).contains(&value) { return value; }
    if reading {
        if value == 3 { 5 } else { value - 1 }
    } else if value == 5 { 3 } else { value + 1 }
}

unsafe fn stage7(row: u32, stage: u32, key: u32, value: u32) -> u32 {
    let s = STAGES + stage * STAGE_WIDTH;
    if key == 12 {
        set(row, s + 13, value);
        return set(row, s + 14, value);
    }
    set(row, s + key, filter7(key, value, false))
}

unsafe fn fix_alpha7(head: u32, row: u32, number: u32) {
    let live = row + LIVE;
    if get(live + BLEND7) == 0 || !matches!(get(live + 21), 2 | 6) { return; }
    let p = image7(head, number);
    if p != 0 { stage7(row, 0, 4, if shape7(head, number, 3) & 1 != 0 { 2 } else { 3 }); }
}

unsafe fn refresh7(head: u32, row: u32) {
    let live = row + LIVE;
    let handle = get(live + 1);
    let mut n = get(live + WEAK7);
    let p = image7(head, n);
    if p == 0 || get(handle_cell7(head, n)) != handle {
        n = resolve7(head, handle);
        put(live + WEAK7, n);
    }
    fix_alpha7(head, row, n);
}

unsafe fn legacy_render7(head: u32, row: u32, k: u32, v: u32) {
    if !render7(k, true) || k == 142 { return; }
    let previous = get(row + LIVE + k);
    set(row, k, v);
    if k == 1 {
        bind_image7(head, row + TARGETS + 1, 0);
        put(row + LIVE + BY_HANDLE7, 1);
        refresh7(head, row);
    } else if k == 21 && previous != v {
        put(row + LIVE + BLEND7, 1);
        let decal = matches!(v, 1 | 5 | 7);
        let alpha = matches!(v, 3 | 8);
        let op = if decal { 2 } else if v == 3 { 13 } else if v == 8 { 7 } else { 4 };
        stage7(row, 0, 1, op);
        stage7(row, 0, 2, 2);
        if !decal { stage7(row, 0, 3, 1); }
        stage7(row, 0, 4, if alpha { 3 } else if v == 4 { 4 } else { 2 });
        if !alpha { stage7(row, 0, 5, 2); }
        if !decal { stage7(row, 0, 6, 1); }
        fix_alpha7(head, row, get(row + TARGETS + 1).max(get(row + LIVE + WEAK7)));
    } else if k == 17 || k == 18 {
        stage7(row, 0, k - 1, if matches!(v, 2 | 4 | 6) { 2 } else { 1 });
        if k == 18 {
            stage7(row, 0, 18, if (1..=6).contains(&v) { (v + 1) / 2 } else { 1 });
        }
    } else if k == 5 || k == 6 {
        let old = get(row + LIVE + 128);
        let bit = 1 << (k - 5);
        set(row, 128, if v == 0 { old & !bit } else { old | bit });
    } else if matches!(k, 3 | 43..=46 | 49) {
        let key = if k == 3 { 12 } else if k == 43 { 15 } else if k == 46 { 19 }
            else if k == 49 { 21 } else { k - 31 };
        stage7(row, 0, key, v);
    }
}

unsafe fn light_state7(row: u32, k: u32, v: u32) {
    if !(1..=8).contains(&k) { return; }
    put(row + LIVE + LS7 + k, v);
    if k == 2 { set(row, 139, v); }
    if k == 4 { set(row, 140, v); }
    if (5..=7).contains(&k) { set(row, 31 + k, v); }
    if k == 8 { set(row, 141, v); }
}

unsafe fn lamp7(
    head: u32, row: u32, slot: u32, key: u32, value: u32, at: u64, ready: u32,
) -> u32 {
    let mut p = locate7(head, row, LAMP7, key);
    if p == 0 && matches!(slot, 19 | 45) { return BAD7; }
    if slot == 45 { return scalar7(head, at, ready, get(p + ENABLED)); }
    if slot != 44 {
        let hr = span7(head, at, ready, 104);
        if hr != OK { return hr; }
        if slot == 19 {
            answer(at, p + LIGHT, 26);
            return OK;
        }
        if get(row + BEHAVIOUR) == 7 {
            let ty = input(at, 0);
            if !(1..=3).contains(&ty) || (ty != 3 && real8(input(at, 21)) < 0.0) {
                return BAD7;
            }
        }
    }
    if p == 0 {
        p = push7(head, row, LAMP7, key);
        if p == 0 { return OUT_OF_MEMORY; }
        default_light(p);
    }
    if slot == 44 {
        put(p + ENABLED, u32::from(value != 0));
    } else {
        load_fields(p + LIGHT, at, 26, 1, true, false);
    }
    OK
}

unsafe fn material7(live: u32, at: u64, legacy: bool) {
    load_fields(live + MATERIAL, at, 17, 0, true, false);
    let power = get(live + MATERIAL + 16);
    if real8(power) != 0.0 { put(live + POWER7, power); }
    if legacy {
        if !(real8(power) > 0.0) { clear(live + MATERIAL + 8, 3); }
        put(live + MATERIAL + 11, 0);
    }
}

unsafe fn product7(out: u32, left: u32, right: u32) {
    for i in 0..16 {
        put(out + i, (product8(left - 1, right - 1, i) as f32).to_bits());
    }
}

unsafe fn viewport7(head: u32, row: u32) {
    let live = row + LIVE;
    let key = get(live + PORT_ID7);
    let p = if key == 0 { 0 } else { locate7(head, row, PORT7, key) };
    let projection = map7(live, 3);
    if p == 0 || get(p + 1) == 0 {
        copy_nonoverlapping(word(live + PROJ7), word(projection), 16);
        return;
    }
    let target = image7(head, get(row + TARGETS));
    for axis in 0..2 {
        let bound = get(target + axis);
        let origin = get(p + 2 + axis).min(bound - 1);
        put(live + VIEWPORT + axis, origin);
        put(live + VIEWPORT + axis + 2, get(p + 4 + axis).min(bound - origin).max(1));
    }
    put(live + VIEWPORT + 4, 0);
    put(live + VIEWPORT + 5, ONE7);
    let clip = live + TMP7;
    clip_volume7(p, clip);
    product7(projection, live + PROJ7, clip);
}

unsafe fn clip_volume7(p: u32, clip: u32) {
    identity(u64::from(clip) * 4);
    for axis in 0..2 {
        let width = double7(p + 13, 2 + axis);
        if width != 0.0 {
            let scale = 2.0 / width;
            let offset = double7(p + 13, axis) * scale;
            let delta = if axis == 0 { -offset - 1.0 } else { 1.0 - offset };
            put(clip + 5 * axis, (scale as f32).to_bits());
            put(clip + 12 + axis, (delta as f32).to_bits());
        }
    }
    let min = real8(get(p + 10));
    let depth = real8(get(p + 11)) - min;
    if depth != 0.0 {
        let scale = 1.0 / depth;
        put(clip + 10, (scale as f32).to_bits());
        put(clip + 14, ((-min * scale) as f32).to_bits());
    }
}

unsafe fn install7(head: u32, row: u32, key: u32, at: u64, handle: u32) {
    let live = row + LIVE;
    let writing = get(row + RECORDING) != 0;
    let dest = if writing { row + PENDING + MASK } else { live };
    put(dest + KEYS7, get(dest + KEYS7) | (1 << key));
    if key == 3 && get(row + BEHAVIOUR) != 7 {
        load_fields(live + PROJ7, at, 16, 0, false, false);
        viewport7(head, row);
    } else {
        load_fields(map7(dest, key), at, 16, 0, false, false);
    }
    put(live + BOUND7 + key, handle);
}

unsafe fn update_matrix7(head: u32, row: u32, p: u32) {
    for key in 1..24 {
        if key7(key) && get(row + LIVE + BOUND7 + key) == get(p) {
            install7(head, row, key, u64::from(p + 1) * 4, get(p));
        }
    }
}

unsafe fn fits_port7(target: u32, x: u32, y: u32, w: u32, h: u32) -> bool {
    x <= get(target) && y <= get(target + 1) && w <= get(target) - x
        && h <= get(target + 1) - y
}

unsafe fn get_image7(
    head: u32, row: u32, target: bool, stage: u32, via: u32, at: u64, ready: u32,
) -> u32 {
    let hr = span7(head, at, ready, 4);
    if hr != OK { return hr; }
    let weak = get(row + LIVE + WEAK7);
    let n = if target { get(row + TARGETS) }
        else if stage == 0 && weak != 0 && image7(head, weak) != 0 { weak }
        else if stage < 8 { get(row + TARGETS + 1 + stage) } else { 0 };
    if n != 0 && n < OBJECT_BIT {
        if !direct_draw::can_pin(linked7(head), n) { return OUT_OF_MEMORY; }
        let count = direct_draw::dd_ref(linked7(head), n, 1, via);
        if count >= OBJECT_BIT { return count; }
    } else if n != 0 { add_ref(object_row(head, n)); }
    output(at, 0, n);
    OK
}

#[no_mangle]
pub unsafe extern "C" fn state7(
    head: u32, id: u32, slot: u32, a: u32, b: u32, c: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let row = device7(head, id);
    if row == 0 { return BAD7; }
    slots7(head, row, slot, a, b, c, address(lo, hi), ready)
}

/// A method of a Direct3D 7 device, or an older one's, that was found.
#[inline(always)]
unsafe fn slots7(
    head: u32, row: u32, slot: u32, a: u32, b: u32, c: u32, at: u64, ready: u32,
) -> u32 {
    let live = row + LIVE;
    let legacy = get(row + BEHAVIOUR) != 7;
    let target = image7(head, get(row + TARGETS));
    match slot {
        1 => return add_ref(row),
        2 => {
            if refs(row) <= get(row + CHAIN) { return BAD7; }
            return release7(head, row);
        }
        5 | 6 => {
            let on = u32::from(slot == 5);
            if get(row + SCENE) == on { return DD7 + 761 - on; }
            put(row + SCENE, on);
            return OK;
        }
        7 if get(row + ROOT_ID) != 0 => {
            let hr = span7(head, at, ready, 4);
            if hr != OK { return hr; }
            let n = get(row + ROOT_ID);
            let count = direct_draw::dd_ref(linked7(head), n, 1, 7);
            if count > 0x7fff_ffff { return count; }
            output(at, 0, n);
            return OK;
        }
        8 => {
            if !valid_image7(head, a) { return BAD7; }
            let caps = shape7(head, a, 2);
            if caps & 0x2000 == 0 || shape7(head, a, 3) & PALETTED7 != 0 { return DD7 + 100; }
            if !direct_draw::can_pin(linked7(head), a) { return OUT_OF_MEMORY; }
            let depth = caps & 0x20000 != 0;
            if depth && get(row + BEHAVIOUR) == 2 && get(row + TARGETS) != a {
                // Device2 consumes a caller reference on replacement, without AddRef.
                if a < OBJECT_BIT {
                    if !direct_draw::borrow_depth(linked7(head), a) { return BAD7; }
                } else {
                    let entry = object_row(head, a);
                    if refs(entry) <= get(entry + HELD) { return BAD7; }
                    put(entry + HELD, get(entry + HELD) + 1);
                }
                bind_image7(head, row + TARGETS, 0);
                put(row + TARGETS, a);
            } else {
                bind_image7(head, row + TARGETS, a);
            }
            return if depth { DD7 + 145 } else { OK };
        }
        9 | 34 => return get_image7(head, row, slot == 9, a, 7, at, ready),
        18 | 19 | 44 | 45 => return lamp7(head, row, slot, a, b, at, ready),
        20 | 21 => {
            if !render7(a, legacy) { return BAD7; }
            if slot == 21 { return scalar7(head, at, ready, get(live + a)); }
            if legacy { legacy_render7(head, row, a, b); } else { set(row, a, b); }
            return OK;
        }
        22 | 23 | 39..=42 => {
            if legacy { return BAD7; }
            return block7(head, row, slot, a, at, ready);
        }
        24 => return OK,
        35 => {
            if a >= 8 || (b != 0 && !valid_image7(head, b)) { return BAD7; }
            if !direct_draw::can_pin(linked7(head), b) { return OUT_OF_MEMORY; }
            let unbind = !legacy && b != 0 && shape7(head, b, 2) & 0x1000 == 0;
            bind_image7(head, row + TARGETS + 1 + a, if unbind { 0 } else { b });
            if legacy && a == 0 {
                put(live + BY_HANDLE7, 0);
                put(live + WEAK7, 0);
                fix_alpha7(head, row, b);
            }
            return OK;
        }
        36 | 37 => {
            if a >= 8 || !(1..=24).contains(&b) { return BAD7; }
            if slot == 37 {
                if legacy && a == 0 && b <= 6 && get(live + STAGES + b) != c {
                    let mode = get(live + 21);
                    let set = if matches!(mode, 1 | 5 | 7) { b != 3 && b != 6 }
                        else { b != 5 || !matches!(mode, 3 | 8) };
                    if set { put(live + BLEND7, 0); }
                }
                return stage7(row, a, b, c);
            }
            let key = if b == 12 { 13 } else { b };
            let stored = get(live + STAGES + a * STAGE_WIDTH + key);
            return scalar7(head, at, ready, filter7(key, stored, true));
        }
        38 => return validate9(head, row, at, ready),
        48 => return 1,
        _ => {}
    }
    let words = if slot == 3 { 59 } else if matches!(slot, 11 | 12 | 14) {
        if !key7(a) { return BAD7; }
        16
    } else if matches!(slot, 13 | 15) { 6 }
    else if matches!(slot, 16 | 17) { 17 }
    else if matches!(slot, 27 | 28) { 8 }
    else if matches!(slot, 46 | 47) {
        if a >= 32 { return BAD7; }
        4
    } else { return UNSUPPORTED };
    let hr = span7(head, at, ready, words * 4);
    if hr != OK { return hr; }
    match slot {
        3 => caps7(at, get(row + DEVICE_TYPE)),
        11 => install7(head, row, a, at, 0),
        12 => answer(at, if legacy && a == 3 { live + PROJ7 } else { map7(live, a) }, 16),
        13 => {
            let w = input(at, 2);
            let h = input(at, 3);
            if w == 0 || h == 0 || !fits_port7(target, input(at, 0), input(at, 1), w, h) {
                return BAD7;
            }
            load_fields(live + VIEWPORT, at, 6, 4, true, false);
        }
        14 => {
            if legacy && a == 3 {
                load_fields(live + TMP7, at, 16, 0, false, false);
                product7(live + TMP7 + 16, live + PROJ7, live + TMP7);
                copy_nonoverlapping(word(live + TMP7 + 16), word(live + PROJ7), 16);
                viewport7(head, row);
            } else {
                multiply(at, map7(live, a));
            }
            put(live + KEYS7, get(live + KEYS7) | (1 << a));
        }
        15 => answer(at, live + VIEWPORT, 6),
        16 => material7(live, at, false),
        17 => answer(at, live + MATERIAL, 17),
        27 => load_fields(live + CLIP_STATUS, at, 8, 2, true, false),
        28 => answer(at, live + CLIP_STATUS, 8),
        46 => load_fields(live + PLANES + 4 * a, at, 4, 0, true, false),
        _ => answer(at, live + PLANES + 4 * a, 4),
    }
    OK
}

// First-generation handle methods grouped by namespace. A viewport here already belongs
// to this device. While executing, its projection replaces the current one's temporarily.
#[no_mangle]
pub unsafe extern "C" fn legacy7(
    head: u32, id: u32, op: u32, key: u32, value: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let row = device7(head, id);
    if row == 0 || get(row + BEHAVIOUR) == 7 { return BAD7; }
    let at = address(lo, hi);
    let live = row + LIVE;
    if op == 1 || op == 2 {
        if !(1..=8).contains(&key) { return BAD7; }
        if op == 2 { return scalar7(head, at, ready, get(live + LS7 + key)); }
        light_state7(row, key, value);
        return OK;
    }
    if op == 3 {
        let hr = span7(head, at, ready, 24);
        if hr != OK { return hr; }
        if input(at, 0) != 24 { return BAD7; }
        answer(at + 4, live + STATS7, 5);
        return OK;
    }
    if op == 34 || op == 45 {
        let lamps = op == 45;
        if lamps && locate7(head, row, PORT7, key) == 0 { return BAD7; }
        let hr = span7(head, at, ready, 4);
        if hr != OK { return hr; }
        let from = if lamps && value == 1 { input(at, 0) } else { key };
        let mut take = value == 2;
        let mut result = 0;
        let mut n = get(list7(head, live, if lamps { LAMP7 } else { PORT7 }));
        while n != 0 {
            let p = body(head, object_row(head, n));
            n = get(p + LINK7);
            if lamps && get(p + 29) != key { continue; }
            if take || value == 4 { result = p; }
            if take { break; }
            take = value == 1 && get(p) == from;
        }
        if result == 0 { return BAD7; }
        output(at, 0, get(result));
        return OK;
    }
    if op == 35 {
        if key == 0 || locate7(head, row, PORT7, key) == 0 { return BAD7; }
        select_port(head, row, key);
        viewport7(head, row);
        return OK;
    }
    if op == 36 {
        let current = get(live + PORT_ID7);
        if current == 0 { return DD7 + 775; }
        return scalar7(head, at, ready, current);
    }
    if matches!(op, 37..=39) {
        if key == 0 || locate7(head, row, PORT7, key) == 0 { return BAD7; }
        let mut lamp = locate7(head, row, LAMP7, value);
        if lamp != 0 && get(lamp) >= OBJECT_BIT
            && get(object_row(head, get(lamp)) + FORMAT) == LAMP7 { return BAD7; }
        if op == 39 {
            if lamp == 0 || get(lamp + 29) != key { return DD7 + 752; }
            erase7(head, row, LAMP7, value);
            return OK;
        }
        if op == 37 && lamp != 0 { return DD7 + 751; }
        if op == 38 && (lamp == 0 || get(lamp + 29) != key) { return DD7 + 752; }
        let hr = span7(head, at, ready, 4);
        if hr != OK { return hr; }
        let size = input(at, 0);
        if !matches!(size, 76 | 80) { return BAD7; }
        let hr = span7(head, at, ready, size);
        if hr != OK { return hr; }
        let ty = input(at, 1);
        if !(1..=5).contains(&ty) { return BAD7; }
        if lamp == 0 {
            lamp = push7(head, row, LAMP7, value);
            if lamp == 0 { return OUT_OF_MEMORY; }
        }
        write_lamp7(lamp, key, at, size, ty);
        return OK;
    }
    return legacy_data7(head, row, id, op, key, value, at, ready);
}

unsafe fn write_lamp7(lamp: u32, key: u32, at: u64, size: u32, ty: u32) {
    let flags = if size == 80 { input(at, 19) } else { 1 };
    put(lamp + ENABLED, flags & 1);
    put(lamp + 29, key);
    let light = lamp + LIGHT;
    put(light, if ty == 4 { 3 } else if ty == 5 { 2 } else { ty });
    load_fields(light + 1, at + 8, 4, 0, true, false);
    clear(light + 5, 8);
    if flags & 2 == 0 { copy_nonoverlapping(word(light + 1), word(light + 5), 4); }
    load_fields(light + 13, at + 24, 13, 0, true, false);
    if ty == 4 {
        for k in 0..3 { put(light + 16 + k, get(light + 13 + k) ^ OBJECT_BIT); }
    }
}

unsafe fn legacy_data7(
    head: u32, row: u32, id: u32, op: u32, key: u32, value: u32, at: u64, ready: u32,
) -> u32 {
    let live = row + LIVE;
    if !matches!(op, 10..=14 | 20..=24 | 30..=33 | 40..=44) { return UNSUPPORTED; }
    let kind = (LAMP7 + op / 10).min(PORT7);
    if matches!(op, 10 | 20 | 24 | 30) {
        let hr = span7(head, at, ready, 4);
        if hr != OK { return hr; }
        let mut source = 0;
        if op == 24 {
            let material = locate7(head, row, MAT7, key);
            if material == 0 { return BAD7; }
            source = get(material + SOURCE_MAT7);
            let mut n = get(list7(head, live, MAT7));
            while n != 0 {
                let p = body(head, object_row(head, n));
                if get(p + SOURCE_MAT7) == source && get(p + REQUESTER7) == id {
                    output(at, 0, get(p));
                    return OK;
                }
                n = get(p + LINK7);
            }
        }
        let next = if shared7(kind) { objects(head) + SERIALS7 + (kind - MATRIX7) }
            else { live + NEXT7 + (kind - LAMP7) };
        let token = get(next);
        if token == 0 { return OUT_OF_MEMORY; }
        let p = push7(head, row, kind, token);
        if p == 0 { return OUT_OF_MEMORY; }
        if kind == MATRIX7 { identity(u64::from(p + 1) * 4); }
        if op == 24 { put(p + SOURCE_MAT7, source); }
        put(next, token.wrapping_add(1));
        output(at, 0, token);
        return OK;
    }
    let p = locate7(head, row, kind, key);
    if p == 0 {
        if op == 11 { return DD7 + 732; }
        if op == 12 { return DD7 + 733; }
        if op == 13 { return DD7 + 731; }
        return BAD7;
    }
    if matches!(op, 43 | 44) {
        return legacy_data7_port(head, p, op - 35, value, at, ready);
    }
    if op == 42 {
        if get(p + 1) == 0 { return DD7 + 773; }
        let hr = span7(head, at, ready, 64);
        if hr != OK { return hr; }
        transform_matrix7(live, p);
        let tmp = live + TMP7;
        answer(at, tmp, 16);
        return OK;
    }
    if op % 10 == 3 {
        if kind == MAT7 {
            if get(p + MATERIAL_OWNER7) != 0 { return BAD7; }
            release_material7(head, row, get(p + SOURCE_MAT7));
            return OK;
        }
        if kind == PORT7 && key >= OBJECT_BIT { return BAD7; }
        if kind == PORT7 && get(live + PORT_ID7) == key {
            put(live + PORT_ID7, 0);
        }
        if kind == PORT7 {
            let mut n = get(list7(head, live, LAMP7));
            while n != 0 {
                let lamp = body(head, object_row(head, n));
                n = get(lamp + LINK7);
                if get(lamp + 29) == key { erase7(head, row, LAMP7, get(lamp)); }
            }
        }
        erase7(head, row, kind, key);
        return OK;
    }
    if op == 14 {
        if !key7(value) { return BAD7; }
        install7(head, row, value, u64::from(p + 1) * 4, key);
        return OK;
    }
    let words = if kind == MATRIX7 { 16 } else if kind == MAT7 { 19 } else { 11 };
    let hr = span7(head, at, ready, words * 4);
    if hr != OK { return hr; }
    if op == 31 || op == 40 {
        let target = image7(head, get(row + TARGETS));
        if get(row + BEHAVIOUR) >= 2 && !fits_port7(target, input(at, 1), input(at, 2),
            input(at, 3), input(at, 4)) { return BAD7; }
        put(p + 1, 1);
        load_fields(p + 2, at + 4, 10, 4, true, false);
        for axis in 0..2 {
            let mut extent = real8(get(p + 8 + axis));
            let mut origin = real8(get(p + 6 + axis));
            if op == 40 {
                extent = if origin == 0.0 { 0.0 } else { f64::from(get(p + 4 + axis)) / origin };
                origin = if axis == 0 { 0.0 - extent / 2.0 } else { extent / 2.0 };
                put(p + 6 + axis, (origin as f32).to_bits());
                put(p + 8 + axis, (extent as f32).to_bits());
            }
            store7(p + 13, axis, origin);
            store7(p + 13, axis + 2, extent);
        }
        if op == 40 {
            put(p + 10, 0);
            put(p + 11, ONE7);
        }
        if get(live + PORT_ID7) == key { viewport7(head, row); }
    } else if op == 32 || op == 41 {
        return read_port7(p, at, op == 41);
    } else if op % 10 == 2 {
        answer(at, p + 1, words);
    } else {
        load_fields(p + 1, at, words, 0, false, false);
        if kind == MATRIX7 { update_matrix7(head, row, p); }
    }
    OK
}

unsafe fn read_port7(p: u32, at: u64, scaled: bool) -> u32 {
    if get(p + 1) == 0 { return DD7 + 773; }
    output(at, 0, 44);
    answer(at + 4, p + 2, 10);
    if scaled {
        for axis in 0..2 {
            let scale = f64::from(get(p + 4 + axis)) / double7(p + 13, 2 + axis);
            output(at, 5 + axis, (scale as f32).to_bits());
        }
        let right = double7(p + 13, 0) + double7(p + 13, 2);
        output(at, 7, (right as f32).to_bits());
        output(at, 8, get(p + 7));
        output(at, 9, 0);
        output(at, 10, ONE7);
    }
    OK
}

// Vertex and execute buffers occupy the same interval index as 8/9 resources.
const CAPS7: u32 = 3;
const FVF7: u32 = 4;
const COUNT7: u32 = 5;
const LOCK7: u32 = 6;
const CLIP7: u32 = 7;
const DATA7: u32 = 8;

fn weights7(fvf: u32) -> u32 {
    (fvf & 14).saturating_sub(4) >> 1
}

// JavaScript masks the shift count, even for the nonstandard ninth to fifteenth set.
fn field7(fvf: u32, index: u32) -> u32 {
    let pos = fvf & 14;
    let fourth = pos == 4 || (pos == 2 && fvf & 0x4000 != 0);
    let mut offset = 12 + 4 * (u32::from(fourth) + weights7(fvf));
    if index == 0 { return offset; }
    for k in 1..=3 {
        if k == 2 && fvf & 32 != 0 { offset += 4; }
        if fvf & (8 << (k + u32::from(k != 1))) != 0 {
            let bytes = if k == 1 { 12 } else { 4 };
            if index == k { return (offset << 16) | bytes; }
            offset += bytes;
        }
    }
    for k in 0..((fvf >> 8) & 15) {
        let size = (fvf.wrapping_shr(16 + 2 * k).wrapping_add(1) & 3) * 4 + 4;
        if index == 4 + k { return (offset << 16) | size; }
        offset += size;
    }
    if index == 19 { offset } else { 0 }
}

unsafe fn buffer_page7(head: u32, row: u32, number: u32, kind: u32) -> u32 {
    if kind != VB7 && kind != EXEC7 { return 0; }
    let entry = object_row(head, number);
    let owner = get(entry + OWNER);
    let p = page7(head, owner, number, kind);
    if p == 0 || refs(entry) == 0
        || get(p + LOCK7) > 1 || get(p + CLIP7) > 1 { return 0; }
    if owner == 0 {
        let root = get(entry + DETAIL);
        if kind != VB7 || !direct_draw::root_pinned(linked7(head), root)
            || (row != 0 && get(row + ROOT_ID) == 0) { return 0; }
    } else if row == 0 || owner != get(row) || get(row + CHAIN) == 0
        || get(entry + DETAIL) != 0 { return 0; }
    let span = get(p + SPAN);
    let base = pair(p);
    if base == 0 || span == 0 || base.saturating_add(u64::from(span)) > memory_bytes()
        || overlaps(base, span, u64::from(head) * 4, get(head + WORDS) * 4) { return 0; }
    let table = ranges(head);
    let at = lower_bound(table, base);
    if at == table + 1 + get(table) * 4 || pair(at) != base || get(at + 2) != span
        || get(at + 3) != number { return 0; }
    if kind == VB7 {
        let count = get(p + COUNT7);
        let fvf = get(p + FVF7);
        if !(1..=65536).contains(&count) || fvf & 14 == 0 || count * field7(fvf, 19) != span {
            return 0;
        }
    } else if get(p + DATA7) != 48 { return 0; }
    p
}

#[no_mangle]
pub unsafe extern "C" fn make_buffer7(
    head: u32, id: u32, execute: u32, caps: u32, fvf: u32, count: u32,
    low: u32, high: u32, capacity: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let row = device7(head, id);
    if row == 0 || execute > 1 || (execute != 0 && fvf != 0) { return BAD7; }
    let root = if execute == 0 { get(row + ROOT_ID) } else { 0 };
    allocate_buffer7(head, row, root, execute, caps, fvf, count, low, high, capacity, lo, hi, ready)
}

#[no_mangle]
pub unsafe extern "C" fn make_root_buffer7(
    head: u32, root: u32, caps: u32, fvf: u32, count: u32,
    low: u32, high: u32, capacity: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    if root == 0 { return BAD7; }
    allocate_buffer7(head, 0, root, 0, caps, fvf, count, low, high, capacity, lo, hi, ready)
}

unsafe fn allocate_buffer7(
    head: u32, row: u32, root: u32, execute: u32, caps: u32, fvf: u32, count: u32,
    low: u32, high: u32, capacity: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if root != 0 && !direct_draw::can_pin_root(linked7(head), root) { return BAD7; }
    if execute == 0 && fvf & 14 == 0 { return DD7 + 2048; }
    if count == 0 { return BAD7; }
    if execute == 0 && count > 65536 { return DD7 + 2085; }
    let bytes = if execute == 0 { count * field7(fvf, 19) } else { count };
    let out = address(lo, hi);
    let base = address(low, high);
    let hr = span7(head, out, ready, 4);
    if hr == BAD7 || get(ranges(head)) >= row_count(head) || (base != 0
        && (!range7(head, base, u64::from(bytes)) || overlaps(out, 4, base, bytes))) {
        return BAD7;
    }
    if hr != OK { return hr; }
    if base == 0 || capacity < bytes { return short7(u64::from(bytes)); }
    let kind = if execute != 0 { EXEC7 } else { VB7 };
    let owner = if root == 0 { row } else { 0 };
    let entry = reserve(head, owner, kind, 0, PAGE_WORDS, false);
    if entry == 0 { return OUT_OF_MEMORY; }
    let p = body(head, entry);
    clear(p, PAGE_WORDS);
    put(p, low);
    put(p + 1, high);
    put(p + SPAN, bytes);
    put(p + CAPS7, caps);
    put(p + FVF7, fvf);
    put(p + COUNT7, count);
    if execute != 0 { put(p + DATA7, 48); }
    if root == 0 {
        put(row + CHAIN, get(row + CHAIN) + 1);
    } else {
        direct_draw::pin_root(linked7(head), root, true);
        put(entry + DETAIL, root);
    }
    insert_range(head, p, get(entry));
    output(out, 0, get(entry));
    OK
}

#[no_mangle]
pub unsafe extern "C" fn buffer7(
    head: u32, id: u32, number: u32, slot: u32, flags: u32,
    lo: u32, hi: u32, ready: u32, size_lo: u32, size_hi: u32, available: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let row = device7(head, id);
    if row == 0 && id != 0 { return BAD7; }
    let entry = object_row(head, number);
    let kind = get(entry + KIND);
    let p = buffer_page7(head, row, number, kind);
    if p == 0 { return BAD7; }
    let at = address(lo, hi);
    if slot == 1 {
        if refs(entry) == u32::MAX { return BAD7; }
        return add_ref(entry);
    }
    if slot == 2 {
        let refs = release(entry);
        if refs == 0 {
            let root = get(entry + DETAIL);
            remove_range(head, p);
            retire(head, entry);
            if root == 0 {
                put(row + CHAIN, get(row + CHAIN) - 1);
                release7(head, row);
            } else {
                direct_draw::pin_root(linked7(head), root, false);
            }
        }
        return refs;
    }
    let locked = get(p + LOCK7) != 0;
    let ptr = guest_width(head);
    if kind == EXEC7 {
        if slot == 3 { return DD7 + 5; }
        if slot == 5 {
            if !locked { return DD7 + 715; }
            put(p + LOCK7, 0);
            return OK;
        }
        if !matches!(slot, 4 | 6 | 7) { return UNSUPPORTED; }
        let hr = span7(head, at, ready, if slot == 4 { 16 + ptr } else { 48 });
        if hr != OK { return hr; }
        if slot == 4 {
            if locked { return DD7 + 714; }
            let guest = guest_bits(head, ptr, pair(p), get(p + SPAN));
            if guest == 0 { return BAD7; }
            output(at, 1, 7);
            output(at, 2, get(p + CAPS7));
            output(at, 3, get(p + SPAN));
            pointer(at + 16, guest, ptr);
            put(p + LOCK7, 1);
        } else if slot == 6 {
            if input(at, 0) != 48 { return BAD7; }
            load_fields(p + DATA7, at, 12, 0, false, false);
        } else {
            answer(at, p + DATA7, 12);
        }
        return OK;
    }
    match slot {
        3 => {
            let size = address(size_lo, size_hi);
            let hr = span7(head, at, ready, ptr);
            let result = if size == 0 { OK } else { span7(head, size, available, 4) };
            if result == BAD7 || (size != 0 && overlaps(at, ptr, size, 4)) { return BAD7; }
            if hr != OK { return hr; }
            if result != OK { return result; }
            let guest = guest_bits(head, ptr, pair(p), get(p + SPAN));
            if guest == 0 { return BAD7; }
            pointer(at, guest, ptr);
            if size != 0 { output(size, 0, get(p + SPAN)); }
            if !locked {
                put(p + LOCK7, 1);
                let discard = flags & (NO_OVERWRITE | DISCARD) == DISCARD;
                put(p + DATA7, (flags & (NO_OVERWRITE | 16)) | (u32::from(discard) << 13));
            }
        }
        4 => put(p + LOCK7, 0),
        6 => {
            let hr = span7(head, at, ready, 16);
            if hr != OK { return hr; }
            answer(at + 4, p + CAPS7, 3);
        }
        7 => put(p + CAPS7, get(p + CAPS7) | OBJECT_BIT),
        9 => {
            let hr = span7(head, at, ready, 12);
            if hr != OK { return hr; }
            output(at, 0, get(p + LOCK7));
            output(at, 1, get(p + CLIP7));
            output(at, 2, get(p + DATA7));
        }
        _ => return UNSUPPORTED,
    }
    OK
}

// ProcessVertices accumulates doubles, including the world-view products. Only the
// projection result written to the vertex and the final packed colours lose precision.
#[target_feature(enable = "simd128")]
unsafe fn root7(value: f64) -> f64 {
    wasm::f64x2_extract_lane::<0>(wasm::f64x2_sqrt(wasm::f64x2_splat(value)))
}

unsafe fn length7(x: f64, y: f64, z: f64) -> f64 {
    root7(x * x + y * y + z * z)
}

unsafe fn unit7(x: f64, y: f64, z: f64) -> f64 {
    let n = length7(x, y, z);
    if n < 1e-8 { 1e-8 } else { n }
}

unsafe fn hypot7(x: f64, y: f64, z: f64) -> f64 {
    let scale = x.abs().max(y.abs()).max(z.abs());
    if scale == 0.0 || !scale.is_finite() { return scale; }
    let a = x / scale;
    let b = y / scale;
    let c = z / scale;
    let sum = a * a + b * b;
    scale * root7(sum + (c * c - ((sum - a * a) - b * b)))
}

// Reduce to half a binary exponent. Splitting ln(2) keeps the low bits of the remainder.
fn exp7(x: f64) -> f64 {
    if x > 709.782712893384 { return f64::INFINITY; }
    if x < -745.1332191019411 { return 0.0; }
    let k = (x * core::f64::consts::LOG2_E + if x < 0.0 { -0.5 } else { 0.5 }) as i32;
    let n = f64::from(k);
    let r = (x - n * 0.6931471803691238) - n * 1.9082149292705877e-10;
    let mut value = 1.0;
    for i in (1..=15).rev() { value = 1.0 + value * r / f64::from(i); }
    let power = k.clamp(-1022, 1023);
    value * f64::from_bits(((power + 1023) as u64) << 52)
        * f64::from_bits(((k - power + 1023) as u64) << 52)
}

fn pow7(mut x: f64, y: f64) -> f64 {
    if y == 0.0 { return 1.0; }
    if x.is_nan() || y.is_nan() { return f64::NAN; }
    if y == 1.0 { return x; }
    if y == 2.0 { return x * x; }
    if x == 0.0 || x == f64::INFINITY {
        return if y > 0.0 { x } else { 1.0 / x };
    }
    if x < 0.0 { return f64::NAN; }
    let mut exponent = 0;
    if x < f64::MIN_POSITIVE {
        x *= 18014398509481984.0;
        exponent = -54;
    }
    exponent += (x.to_bits() >> 52) as i32 - 1023;
    let mut m = f64::from_bits((x.to_bits() & ((1u64 << 52) - 1)) | (1023u64 << 52));
    if m > core::f64::consts::SQRT_2 { m *= 0.5; exponent += 1; }
    let t = (m - 1.0) / (m + 1.0);
    let mut sum = 0.0;
    for i in (0..=11).rev() { sum = 1.0 / f64::from(2 * i + 1) + t * t * sum; }
    exp7(y * (2.0 * t * sum + f64::from(exponent) * core::f64::consts::LN_2))
}

// The angle comes from one float. For large angles retain the fractional turns by
// multiplying its 24-bit significand by successive words of 1/(4*pi).
fn cone_cos7(bits: u32) -> f64 {
    let angle = real8(bits).abs() * 0.5;
    if !angle.is_finite() { return f64::NAN; }
    let mut x = angle;
    if angle > core::f64::consts::PI {
        let exponent = ((bits >> 23) & 255) as i32 - 127;
        let m = u64::from((bits & 0x7fffff) | 0x800000);
        // 2/pi in base 2^32, with an extra shift of three for the half angle in turns.
        let mut carry = 0;
        let mut fraction = 0u64;
        macro_rules! digit {
            ($i:literal, $value:literal) => {{
                let product = m * $value + carry;
                carry = product >> 32;
                let shift = 64 + exponent - 26 - 32 * $i;
                let low = product & 0xffffffff;
                if (0..64).contains(&shift) { fraction |= low << shift; }
                if (-32..0).contains(&shift) { fraction |= low >> -shift; }
            }};
        }
        digit!(7, 0xfe5163ab);
        digit!(6, 0x3c439041);
        digit!(5, 0xdb629599);
        digit!(4, 0xf534ddc0);
        digit!(3, 0xfc2757d1);
        digit!(2, 0x4e441529);
        digit!(1, 0xa2f9836e);
        let shift = 64 + exponent - 26;
        if shift < 64 { fraction |= carry << shift; }
        x = (fraction as i64 as f64).abs() * (core::f64::consts::TAU / 18446744073709551616.0);
    }
    let negative = x > core::f64::consts::FRAC_PI_2;
    if negative { x = (core::f64::consts::PI - x) + 1.2246467991473532e-16; }
    let mut sum = 1.0;
    for i in (1..=13).rev() {
        sum = 1.0 - x * x * sum / f64::from(2 * i * (2 * i - 1));
    }
    if negative { -sum } else { sum }
}

unsafe fn double7(p: u32, i: u32) -> f64 {
    read_unaligned(word(p + i * 2).cast::<f64>())
}

unsafe fn store7(p: u32, i: u32, value: f64) {
    write_unaligned(word(p + i * 2).cast::<f64>(), value);
}

unsafe fn inverse7(live: u32, matrix: u32, out: u32, legacy: bool) -> bool {
    let p = live + INVERT7;
    for i in 0..16 {
        let row = i / 4;
        let col = i % 4;
        if legacy {
            store7(out, i, double7(matrix, col * 4 + row));
        } else {
            store7(p, row * 8 + col, double7(matrix, i));
            store7(p, row * 8 + col + 4, if col == row { 1.0 } else { 0.0 });
        }
    }
    if legacy { return true; }
    for col in 0..4 {
        let base = col * 8;
        let mut pivot = base;
        for row in col + 1..4 {
            if double7(p, row * 8 + col).abs() > double7(p, pivot + col).abs() {
                pivot = row * 8;
            }
        }
        let divisor = double7(p, pivot + col);
        if divisor.abs() < 1e-12 { return false; }
        for i in 0..8 {
            let value = double7(p, pivot + i);
            store7(p, pivot + i, double7(p, base + i));
            store7(p, base + i, value / divisor);
        }
        for row in 0..4 {
            if row == col { continue; }
            let factor = double7(p, row * 8 + col);
            for i in 0..8 {
                let v = double7(p, row * 8 + i) - factor * double7(p, base + i);
                store7(p, row * 8 + i, v);
            }
        }
    }
    for i in 0..16 { store7(out, i, double7(p, i / 4 * 8 + 4 + i % 4)); }
    true
}

unsafe fn view_light7(live: u32, p: u32, axis: u32, w: f64) -> f64 {
    project8(map7(live, 2) - 1, axis, real8(get(p)), real8(get(p + 1)), real8(get(p + 2)), w)
}

unsafe fn illuminate7(
    live: u32, light: u32, legacy: bool, px: f64, py: f64, pz: f64,
    nx: f64, ny: f64, nz: f64, ex: f64, ey: f64, ez: f64,
) {
    let ty = get(light);
    let dx = view_light7(live, light + 16, 0, 0.0);
    let dy = view_light7(live, light + 16, 1, 0.0);
    let dz = view_light7(live, light + 16, 2, 0.0);
    let len = unit7(dx, dy, dz);
    let mut x = -dx / len;
    let mut y = -dy / len;
    let mut z = -dz / len;
    let mut scale = 1.0;
    if ty != 3 {
        x = view_light7(live, light + 13, 0, 1.0) - px;
        y = view_light7(live, light + 13, 1, 1.0) - py;
        z = view_light7(live, light + 13, 2, 1.0) - pz;
        let distance = length7(x, y, z);
        let divisor = if distance < 1e-8 { 1e-8 } else { distance };
        x /= divisor;
        y /= divisor;
        z /= divisor;
        let range = real8(get(light + 19));
        scale = 0.0;
        if distance <= range {
            let t = if legacy { (range - distance) / range } else { distance };
            let d = real8(get(light + 21)) + real8(get(light + 22)) * t
                + real8(get(light + 23)) * t * t;
            scale = if legacy { d } else if d <= 0.0 { 1.0 } else { 1.0 / d };
        }
        if ty == 2 {
            let rho = -(dx / len * x + dy / len * y + dz / len * z);
            let inner = cone_cos7(get(light + 24));
            let outer = cone_cos7(get(light + 25));
            scale *= if rho > inner { 1.0 } else if rho <= outer { 0.0 }
                else { pow7((rho - outer) / (inner - outer), real8(get(light + 20))) };
        }
    }
    let dot = nx * x + ny * y + nz * z;
    let lambert = (if dot < 0.0 { 0.0 } else { dot }) * scale;
    let mut specular = 0.0;
    if get(live + 29) != 0 {
        let half = unit7(x + ex, y + ey, z + ez);
        let cosine = nx * ((x + ex) / half) + ny * ((y + ey) / half) + nz * ((z + ez) / half);
        specular = pow7(if cosine < 0.0 { 0.0 } else { cosine }, real8(get(live + POWER7))) * scale;
    }
    let sums = live + TERMS7;
    for k in 0..3 {
        store7(sums, k, double7(sums, k) + real8(get(light + 9 + k)) * scale);
        store7(sums, k + 3, double7(sums, k + 3) + real8(get(light + 1 + k)) * lambert);
        store7(sums, k + 6, double7(sums, k + 6) + real8(get(light + 5 + k)) * specular);
    }
}

unsafe fn fog7(live: u32, x: f64, y: f64, z: f64, alpha: f64) -> f64 {
    let mode = get(live + 140);
    if get(live + 28) == 0 || !(1..=3).contains(&mode) { return alpha; }
    let d = if get(live + 48) != 0 { hypot7(x, y, z) } else { z };
    let start = real8(get(live + 36));
    let end = real8(get(live + 37));
    let t = real8(get(live + 38)) * d;
    if mode == 1 { exp7(-t) } else if mode == 2 { exp7(-(t * t)) }
    else if end != start { (end - d) / (end - start) }
    else if d < end { 1.0 } else { 0.0 }
}

fn byte7(value: f64) -> u32 {
    if value >= 1.0 { return 255; }
    let scaled = value * 255.0;
    let whole = scaled as u32;
    whole + u32::from(scaled - f64::from(whole) >= 0.5)
}

unsafe fn lit7(
    head: u32, live: u32, legacy: bool, first: u64, second: u64,
    x: f64, y: f64, z: f64, w: f64, nx: f64, ny: f64, nz: f64,
) -> u64 {
    let norm = if get(live + 143) != 0 { unit7(nx, ny, nz) } else { 1.0 };
    let divisor = if w == 0.0 { 1.0 } else { w };
    let px = x / divisor;
    let py = y / divisor;
    let pz = z / divisor;
    let local = get(live + 142) != 0;
    let eye = unit7(px, py, pz);
    let sums = live + TERMS7;
    clear(sums, 18);
    let modern = live == objects(head) + CPU_ROW + LIVE;
    let mut n = get(list7(head, live, LAMP7));
    let mut used = 0;
    let mut i = 0;
    while n != 0 {
        let p = if modern {
            let at = get(objects(head) + CPU_LIGHTS + i);
            i += 1;
            n -= 1;
            at
        } else {
            let at = body(head, object_row(head, n));
            n = get(at + LINK7);
            at
        };
        if get(p + ENABLED) == 0 { continue; }
        if legacy {
            if get(p + 29) != 0 && get(p + 29) != get(live + PORT_ID7) { continue; }
            if used == 8 { break; }
            if (get(p + LIGHT + 1) | get(p + LIGHT + 2) | get(p + LIGHT + 3)) & 0x7fffffff == 0 {
                continue;
            }
            used += 1;
        }
        illuminate7(live, p + LIGHT, legacy, px, py, pz, nx / norm, ny / norm, nz / norm,
            if local { -px / eye } else { 0.0 }, if local { -py / eye } else { 0.0 },
            if local { -pz / eye } else { -1.0 });
    }
    let mut diffuse = byte7(colour8(live, 0, 3, first, second)) << 24;
    let mut specular = byte7(fog7(live, x, y, z, colour8(live, 1, 3, first, second))) << 24;
    for k in 0..3 {
        let ambient = channel8(get(live + 139), k) + double7(sums, k);
        let colour = colour8(live, 3, k, first, second)
            + colour8(live, 2, k, first, second) * ambient
            + colour8(live, 0, k, first, second) * double7(sums, k + 3);
        diffuse |= byte7(colour) << (16 - k * 8);
        let high = colour8(live, 1, k, first, second) * double7(sums, k + 6);
        specular |= byte7(high) << (16 - k * 8);
    }
    address(diffuse, if get(live + 29) != 0 { specular } else { 0 })
}

unsafe fn blend7(fvf: u32, blend: u32) -> u32 {
    if !(1..=3).contains(&blend) { return 0; }
    let carried = weights7(fvf);
    if carried == 0 { blend } else { blend.min(carried) }
}

unsafe fn source7(live: u32, index: u32, vertex: u32) -> u64 {
    let p = live + STREAM7 + 3 * index;
    pair(p) + u64::from(get(p + 2)) * u64::from(vertex)
}

unsafe fn streams7(live: u32, fvf: u32, base: u64, table: u64) {
    for index in 0..19 {
        let p = live + STREAM7 + 3 * index;
        let field = field7(fvf, index);
        if field == 0 {
            clear(p, 3);
        } else if table != 0 {
            load_fields(p, table + u64::from(index * 16), 3, 0, false, false);
        } else {
            let at = base + u64::from(field >> 16);
            put(p, at as u32);
            put(p + 1, (at >> 32) as u32);
            put(p + 2, field7(fvf, 19));
        }
    }
}

unsafe fn carried7(m: u32, i: u32, x: f64, y: f64, z: f64) -> f64 {
    x * double7(m, i) + y * double7(m, i + 4) + z * double7(m, i + 8) + double7(m, i + 12)
}

unsafe fn normal7(m: u32, i: u32, x: f64, y: f64, z: f64) -> f64 {
    x * double7(m, i) + y * double7(m, i + 1) + z * double7(m, i + 2)
}

unsafe fn project7(
    head: u32, row: u32, fvf: u32, base: u64, table: u64, dest: u64, format: u32,
    count: u32, op: u32, flags: u32, trailing: bool, reverse: bool,
) {
    let live = row + LIVE;
    // The D3D8/9 scratch row ends at BY_HANDLE7, before the device's BEHAVIOUR.
    let modern = row == objects(head) + CPU_ROW;
    let legacy = !modern && get(row + BEHAVIOUR) != 7;
    let material = if legacy { locate7(head, row, MAT7, get(live + LS7 + 1)) } else { 0 };
    if material != 0 { material7(live, u64::from(material + 1) * 4, true); }
    let lighting = op & 0x400 != 0
        && if legacy { material != 0 } else { get(live + 137) != 0 };
    let copying = flags & 1 == 0;
    let weights = blend7(fvf, get(live + 151));
    let view = map7(live, 2) - 1;
    let projection = map7(live, 3) - 1;
    let mut normals = 0;
    for k in 0..=weights {
        let m = live + WV7 + 32 * k;
        let world = map7(live, if k == 0 { 1 } else { 3 + k }) - 1;
        for i in 0..16 { store7(m, i, product8(world, view, i)); }
        if lighting && inverse7(live, m, live + NORMAL7 + 32 * k, legacy) {
            normals |= 1 << k;
        }
    }
    let vp = live + VIEWPORT;
    let near = real8(get(vp + 4));
    let far = real8(get(vp + 5));
    let range = if far > near { far - near } else { 0.001 };
    let stride = field7(format, 19);
    let diffuse = field7(format, 2);
    let specular = field7(format, 3);
    if !modern { streams7(live, fvf, base, table); }
    let mut last = 0;
    for step in 0..count {
        let k = if reverse { count - step - 1 } else { step };
        let at = source7(live, 0, k);
        let x = real8(input(at, 0));
        let y = real8(input(at, 1));
        let z = real8(input(at, 2));
        let normal = source7(live, 1, k);
        let a = if lighting && normal != 0 { real8(input(normal, 0)) } else { 0.0 };
        let b = if lighting && normal != 0 { real8(input(normal, 1)) } else { 0.0 };
        let c = if lighting && normal != 0 { real8(input(normal, 2)) } else { 0.0 };
        let mut cx = 0.0;
        let mut cy = 0.0;
        let mut cz = 0.0;
        let mut cw = 0.0;
        let mut nx = 0.0;
        let mut ny = 0.0;
        let mut nz = 0.0;
        let mut sum = 0.0;
        for i in 0..=weights {
            let share = if i == weights { 1.0 - sum }
                else if modern && source7(live, 12, k) != 0 {
                    real8(input(source7(live, 12, k), i))
                } else { real8(input(at, 3 + i)) };
            sum += share;
            let m = live + WV7 + 32 * i;
            cx += share * carried7(m, 0, x, y, z);
            cy += share * carried7(m, 1, x, y, z);
            cz += share * carried7(m, 2, x, y, z);
            cw += share * carried7(m, 3, x, y, z);
            if normals & (1 << i) != 0 {
                let inv = live + NORMAL7 + 32 * i;
                nx += share * normal7(inv, 0, a, b, c);
                ny += share * normal7(inv, 4, a, b, c);
                nz += share * normal7(inv, 8, a, b, c);
            }
        }
        let rhw = 1.0 / project8(projection, 3, cx, cy, cz, cw);
        let dx = f64::from(get(vp)) + (1.0 + project8(projection, 0, cx, cy, cz, cw) * rhw)
            * f64::from(get(vp + 2)) / 2.0;
        let dy = f64::from(get(vp + 1)) + (1.0 - project8(projection, 1, cx, cy, cz, cw) * rhw)
            * f64::from(get(vp + 3)) / 2.0;
        let dz = near + project8(projection, 2, cx, cy, cz, cw) * rhw * range;
        let first = source7(live, 2, k);
        let second = source7(live, 3, k);
        let colours = if lighting {
            lit7(head, live, legacy, first, second, cx, cy, cz, cw, nx, ny, nz)
        } else {
            address(if first == 0 { u32::MAX } else { input(first, 0) },
                if second == 0 { 0 } else { input(second, 0) })
        };
        let out = dest + u64::from(k * stride);
        output(out, 0, (dx as f32).to_bits());
        output(out, 1, (dy as f32).to_bits());
        output(out, 2, (dz as f32).to_bits());
        if format & 14 == 4 { output(out, 3, (rhw as f32).to_bits()); }
        if k + 1 == count { last = (rhw as f32).to_bits(); }
        if lighting || copying {
            if diffuse != 0 { output(out + u64::from(diffuse >> 16), 0, colours as u32); }
            if specular != 0 {
                output(out + u64::from(specular >> 16), 0, (colours >> 32) as u32);
            }
        }
        if copying {
            for j in 1..4 + ((format >> 8) & 15) {
                if j == 2 || j == 3 { continue; }
                let target = field7(format, j);
                let bytes = (target & 65535).min(field7(fvf, j) & 65535);
                if bytes != 0 {
                    let from = source7(live, j, k);
                    let to = out + u64::from(target >> 16);
                    core::ptr::copy(from as *const u8, to as *mut u8, bytes as usize);
                }
            }
        }
    }
    if trailing && count != 0 { output(dest + u64::from(count * stride), 0, last); }
}

// Stream descriptors are split address, byte stride and resident prefix. Shared read-only
// streams may interleave. The table, outputs and every live storage remain exclusive.
unsafe fn check_streams7(
    head: u32, table: u64, ready: u32, fvf: u32, count: u32, weights: u32,
    format: u32, flags: u32, lighting: bool, draw: bool, out: u64, length: u64,
) -> u32 {
    let fields = 4 + ((fvf >> 8) & 15);
    let size = fields * 16;
    let hr = span7(head, table, ready, size);
    if hr != OK { return hr; }
    let mut shortage = OK;
    for i in 0..fields {
        let mut bytes = field7(fvf, i) & 65535;
        if i == 0 {
            if !draw { bytes = 12 + weights * 4; }
        } else if !draw && (i == 1 || i >= 4) && !(lighting && i == 1) {
            bytes = if flags & 1 != 0 { 0 } else { bytes.min(field7(format, i) & 65535) };
        }
        if bytes == 0 || count == 0 { continue; }
        let p = table + u64::from(i * 16);
        let base = address(input(p, 0), input(p, 1));
        let span = u64::from(count - 1) * u64::from(input(p, 2)) + u64::from(bytes);
        if !range7(head, base, span) || (base < table + u64::from(size) && base + span > table)
            || (base < out + length && base + span > out) { return BAD7; }
        if short_prefix7(input(p, 3), span) && shortage == OK { shortage = short7(span); }
    }
    shortage
}

#[no_mangle]
pub unsafe extern "C" fn process7(
    head: u32, id: u32, number: u32, op: u32, index: u32, count: u32, src: u32,
    start: u32, flags: u32, lo: u32, hi: u32, ready: u32, writable: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let row = device7(head, id);
    if row == 0 || op & 1 == 0 { return BAD7; }
    let dest = buffer_page7(head, row, number, VB7);
    if dest == 0 || index > get(dest + COUNT7) || count > get(dest + COUNT7) - index {
        return BAD7;
    }
    let format = get(dest + FVF7);
    let stride = field7(format, 19);
    let trailing = count != 0 && format & 14 != 4 && index + count < get(dest + COUNT7);
    let end = if count == 0 { 0 } else { (index + count) * stride + 4 * u32::from(trailing) };
    let table = address(lo, hi);
    let source = if src == 0 { 0 } else { buffer_page7(head, row, src, VB7) };
    if src != 0 && (source == 0 || table != 0 || start > get(source + COUNT7)
        || count > get(source + COUNT7) - start) { return BAD7; }
    let fvf = if src == 0 { start } else { get(source + FVF7) };
    if matches!(fvf & 14, 0 | 4) { return BAD7; }
    let live = row + LIVE;
    let weights = blend7(fvf, get(live + 151));
    let mut base = 0;
    if src == 0 {
        let hr = check_streams7(head, table, ready, fvf, count, weights, format, flags,
            op & 0x400 != 0 && (get(row + BEHAVIOUR) != 7 || get(live + 137) != 0),
            false, 0, 0);
        if hr != OK { return hr; }
    } else {
        let step = field7(fvf, 19);
        let limit = if count == 0 { 0 } else {
            (start + count - 1) * step + step.max(12 + weights * 4)
        };
        if limit > get(source + SPAN) { return BAD7; }
        if ready < limit { return short7(u64::from(limit)); }
        base = pair(source) + u64::from(start * step);
    }
    if writable < end { return short7(u64::from(end)); }
    project7(head, row, fvf, base, table, pair(dest) + u64::from(index * stride), format,
        count, op, flags, trailing, src == number && index > start);
    put(dest + CLIP7, u32::from(op & 4 != 0 && get(dest + CAPS7) & 1 == 0));
    OK
}

unsafe fn draw_header7(
    head: u32, row: u32, at: u64, ty: u32, fvf: u32, vertices: u32, indices: u32, clipped: bool,
) {
    let live = row + LIVE;
    if get(live + BY_HANDLE7) != 0 { refresh7(head, row); }
    output(at, 0, ty);
    output(at, 1, fvf);
    output(at, 2, vertices);
    output(at, 3, indices);
    output(at, 4, u32::from(clipped));
    let elements = if indices != 0 { indices } else { vertices };
    let primitives = if ty == 1 { elements } else if ty == 2 { elements / 2 }
        else if ty == 3 { elements.saturating_sub(1) } else if ty == 4 { elements / 3 }
        else { elements.saturating_sub(2) };
    let k = if ty == 1 { 2 } else if ty <= 3 { 1 } else { 0 };
    let stats = live + STATS7;
    put(stats + k, get(stats + k).wrapping_add(primitives));
    put(stats + 4, get(stats + 4).wrapping_add(vertices));
}

unsafe fn execute_matrix7(head: u32, row: u32, op: u32, at: u64) {
    let dst = input(at, 0);
    let source = locate7(head, row, MATRIX7, input(at, 1));
    if source == 0 { return; }
    if op == 6 {
        if key7(dst) { install7(head, row, dst, u64::from(source + 1) * 4, get(source)); }
        return;
    }
    let p = locate7(head, row, MATRIX7, dst);
    if p == 0 { return; }
    if op == 4 {
        core::ptr::copy(word(source + 1), word(p + 1), 16);
    } else {
        let other = locate7(head, row, MATRIX7, input(at, 2));
        if other == 0 { return; }
        let tmp = row + LIVE + TMP7;
        product7(tmp, source + 1, other + 1);
        copy_nonoverlapping(word(tmp), word(p + 1), 16);
    }
    update_matrix7(head, row, p);
}

unsafe fn index7(at: u64) -> u32 {
    u32::from(read_unaligned(at as *const u16))
}

fn operand7(op: u32) -> u32 {
    // Minimum bytes actually read, in pairs, from POINT through SETSTATUS.
    if op > 14 { return 0; }
    ((0x0c08_0464_4464_3220u64 >> (op * 4)) as u32 & 15) * 2
}

// First visit follows status and branch changes in locals. Only a second visit may write.
// The caller keeps all input stable through both visits, as for the other device methods.
#[no_mangle]
pub unsafe extern "C" fn execute7(
    head: u32, id: u32, number: u32, viewport: u32, resident: u32, measure: u32,
    lo: u32, hi: u32, ready_lo: u32, ready_hi: u32,
) -> u32 {
    run_execute7(head, id, number, viewport, resident, measure, lo, hi, ready_lo, ready_hi,
        false, 0)
}

unsafe fn run_execute7(
    head: u32, id: u32, number: u32, viewport: u32, resident: u32, measure: u32,
    lo: u32, hi: u32, ready_lo: u32, ready_hi: u32, full: bool, pixels: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let row = device7(head, id);
    if row == 0 || get(row + BEHAVIOUR) == 7 || measure > 1 { return BAD7; }
    let p = buffer_page7(head, row, number, EXEC7);
    let port = locate7(head, row, PORT7, viewport);
    if p == 0 || port == 0 { return BAD7; }
    if get(p + LOCK7) != 0 { return DD7 + 714; }
    let out = address(lo, hi);
    let ready = address(ready_lo, ready_hi);
    if !range7(head, out, if measure != 0 { 8 } else { 16 }) { return BAD7; }
    let base = pair(p);
    let size = u64::from(get(p + SPAN));
    if u64::from(resident) < size { return short7(size); }
    let data = p + DATA7;
    let live = row + LIVE;
    let saved = get(live + PORT_ID7);
    let drawing = get(port + 1) != 0 && fits_port7(image7(head, get(row + TARGETS)),
        get(port + 2), get(port + 3), get(port + 4), get(port + 5));
    let start = u64::from(get(data + 3));
    let stop = size.min(start + u64::from(get(data + 4)));
    let mut held = 0;
    let mut hr = OK;
    for pass in 0..2 {
        let commit = pass != 0;
        let mut next = start;
        let mut vertices = get(data + 2).min(65536);
        let mut status = get(data + 7);
        let mut blend = get(live + 151);
        let mut texture = if full { stage_zero7(head, row) } else { 0 };
        let mut high = 0;
        let mut cursor = 16 + u64::from(held) * 32;
        let mut draws = 0u32;
        if commit {
            put(live + PORT_ID7, viewport);
            viewport7(head, row);
            if held != 0 { write_bytes((out + 16) as *mut u8, 0, held as usize * 32); }
        }
        while next + 4 <= stop {
            let at = next;
            let header = input(base + at, 0);
            let op = header & 255;
            let step = (header >> 8) & 255;
            let count = header >> 16;
            let args = base + at + 4;
            next = at + 4 + u64::from(step * count);
            // JS bounds the header by the instruction length and the operands by the buffer.
            if op == 11 || next > size { break; }
            if (count != 0 && step < operand7(op)) || (op == 12 && count == 0) {
                return BAD7;
            }
            if op == 12 {
                if ((status & input(args, 0)) == input(args, 1)) != (input(args, 2) != 0) {
                    let distance = input(args, 3);
                    if distance == 0 { break; }
                    next = at + u64::from(distance);
                }
                continue;
            }
            if count == 0 || operand7(op) == 0 { continue; }
            if op == 14 {
                status = input(args, 1);
                if commit { load_fields(data + 6, args, 6, 0, false, false); }
                continue;
            }
            if op == 2 || op == 3 {
                if !drawing { continue; }
                let mut reach = 0;
                for k in 0..count {
                    for j in 0..op {
                        reach = reach.max(1 + index7(args + u64::from(k * step + j * 2)));
                    }
                }
                if reach > vertices {
                    hr = BAD7;
                    continue;
                }
                high = high.max(reach);
                let bytes = u64::from(reach * 32);
                if full {
                    let packet = if commit { out + cursor } else { 0 };
                    let size = 20 + bytes + u64::from(count * op * 2);
                    let prefix = execute_prefix7(head, row, viewport, texture,
                        pixels, packet, size);
                    if prefix > MAX_SPAN { return prefix; }
                    cursor += u64::from(prefix);
                }
                if commit {
                    let command = out + cursor;
                    draw_header7(head, row, command, if op == 2 { 2 } else { 4 }, 0x1c4,
                        reach, count * op, false);
                    copy_nonoverlapping((out + 16) as *const u8, (command + 20) as *mut u8,
                        bytes as usize);
                    for k in 0..count {
                        copy_nonoverlapping((args + u64::from(k * step)) as *const u8,
                            (command + 20 + bytes + u64::from(k * op * 2)) as *mut u8,
                            (op * 2) as usize);
                    }
                }
                cursor += 20 + bytes + u64::from(count * op * 2);
                draws = draws.wrapping_add(1);
                continue;
            }
            for k in 0..count {
                let arg = args + u64::from(k * step);
                let key = input(arg, 0);
                if op == 1 {
                    let first = key >> 16;
                    let points = key & 65535;
                    if !drawing || points == 0 { continue; }
                    if first + points > vertices {
                        hr = BAD7;
                        break;
                    }
                    high = high.max(first + points);
                    if full {
                        let packet = if commit { out + cursor } else { 0 };
                        let size = 20 + u64::from(points * 32);
                        let prefix = execute_prefix7(head, row, viewport, texture, pixels,
                            packet, size);
                        if prefix > MAX_SPAN { return prefix; }
                        cursor += u64::from(prefix);
                    }
                    if commit {
                        draw_header7(head, row, out + cursor, 1, 0x1c4, points, 0, false);
                        copy_nonoverlapping((out + 16 + u64::from(first * 32)) as *const u8,
                            (out + cursor + 20) as *mut u8, points as usize * 32);
                    }
                    cursor += 20 + u64::from(points * 32);
                    draws = draws.wrapping_add(1);
                } else if op == 9 {
                    let start_dest = input(arg, 1);
                    let dest = start_dest >> 16;
                    let n = input(arg, 2).min(65536 - dest);
                    let from = u64::from(get(data + 1)) + u64::from(start_dest & 65535) * 32;
                    high = high.max(dest + n);
                    vertices = vertices.max(dest + n);
                    if n == 0 || from + u64::from(n * 32) > size { continue; }
                    let operation = key & 7;
                    let fvf = if operation == 0 { 0x112 } else { 0x1e2 };
                    if operation != 2 && from + u64::from((n - 1) * 32 + 12
                        + blend7(fvf, blend) * 4) > size { return BAD7; }
                    if commit {
                        let to = out + 16 + u64::from(dest * 32);
                        if operation == 2 {
                            copy_nonoverlapping((base + from) as *const u8, to as *mut u8,
                                n as usize * 32);
                        } else {
                            project7(head, row, fvf, base + from, 0, to, 0x1c4, n,
                                if operation == 0 { 0x401 } else { 1 }, 0, false, false);
                        }
                    }
                } else if op == 10 {
                    let dst = resolve7(head, key);
                    let src = resolve7(head, input(arg, 1));
                    let result = texture7(head, dst, src, 0, 0, true, false);
                    if result == UNSUPPORTED { return result; }
                    if full && !commit && result == OK {
                        let a = frozen_chain7(head, src, pixels, 0, 0);
                        let b = frozen_chain7(head, dst, pixels, 0, 0);
                        if a > MAX_SPAN { return a; }
                        if b > MAX_SPAN { return b; }
                    }
                    if commit && result == OK {
                        texture7(head, dst, src, 0, 0, true, true);
                    }
                } else if op == 8 {
                    if key == 151 { blend = input(arg, 1); }
                    if full && key == 1 {
                        texture = resolve7(head, input(arg, 1));
                        // An explicit binding can be the last owner of a whole mip tree.
                        // Execute normally starts with the weak handle binding.
                        let old = get(row + TARGETS + 1);
                        if !commit && old != 0 {
                            let refs = if old < OBJECT_BIT {
                                direct_draw::dd_ref(linked7(head), old, 4, 0)
                            } else { refs(object_row(head, old)) };
                            if refs <= 1 { return BAD7; }
                        }
                    }
                    if commit { legacy_render7(head, row, key, input(arg, 1)); }
                } else if commit && op == 7 {
                    light_state7(row, key, input(arg, 1));
                } else if commit {
                    execute_matrix7(head, row, op, arg);
                }
            }
        }
        if commit {
            put(live + PORT_ID7, saved);
            viewport7(head, row);
        } else {
            held = high;
            let total = cursor + u64::from(high) * 32;
            if full && total > u64::from(MAX_SPAN) { return OUT_OF_MEMORY; }
            let required = if measure != 0 { 8 } else { total };
            if !range7(head, out, required) { return BAD7; }
            if ready < required { return short7(required); }
            output(out, 0, total as u32);
            output(out, 1, (total >> 32) as u32);
            if measure != 0 { return OK; }
            output(out, 2, draws);
            output(out, 3, high);
        }
    }
    if full && hr == BAD7 { PARTIAL7 } else { hr }
}

fn short_prefix7(ready: u32, length: u64) -> bool {
    ready != u32::MAX && u64::from(ready) < length
}

fn alias7(a: u64, bytes: u64, b: u64, length: u64) -> bool {
    bytes != 0 && length != 0 && a < b.saturating_add(length) && b < a.saturating_add(bytes)
}

#[no_mangle]
pub unsafe extern "C" fn prepare7(
    head: u32, id: u32, slot: u32, ty: u32, source: u32, start: u32, vertices: u32,
    indices: u32, flags: u32, lo: u32, hi: u32, ready: u32, il: u32, ih: u32, available: u32,
    ol: u32, oh: u32, writable: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let row = device7(head, id);
    if row == 0 { return BAD7; }
    if !matches!(slot, 25 | 26 | 29..=32) { return UNSUPPORTED; }
    let indexed = slot & 1 == 0;
    let strided = matches!(slot, 29 | 30);
    let vb = slot >= 31;
    let p = if vb { buffer_page7(head, row, source, VB7) } else { 0 };
    if vb && p == 0 { return BAD7; }
    let elements = if indexed { indices } else { vertices };
    if !primitive7(ty, elements) { return BAD7; }
    let fvf = if vb { get(p + FVF7) } else { source };
    if fvf & 14 == 0 { return DD7 + 2048; }
    if elements == 0 || (!vb && vertices == 0) { return OK; }
    if vb && (get(p + LOCK7) != 0 || start > get(p + COUNT7)
        || vertices > get(p + COUNT7) - start) { return BAD7; }
    if strided && vertices > 65535 { return BAD7; }
    let stride = field7(fvf, 19);
    let bytes = u64::from(vertices) * u64::from(stride);
    let ib = if indexed { u64::from(indices) * 2 } else { 0 };
    let length = 20 + bytes + ib;
    let at = address(lo, hi);
    let idx = address(il, ih);
    let out = address(ol, oh);
    let size = if strided { u64::from(4 + ((fvf >> 8) & 15)) * 16 } else { bytes };
    if !range7(head, out, length) || (indexed && (!range7(head, idx, ib)
        || alias7(out, length, idx, ib))) || (!vb && (!range7(head, at, size)
        || alias7(out, length, at, size) || alias7(at, size, idx, ib))) { return BAD7; }
    let read = if vb { u64::from(start * stride) + bytes } else { size };
    if short_prefix7(ready, read) { return short7(read); }
    if short_prefix7(available, ib) { return short7(ib); }
    if strided {
        let hr = check_streams7(head, at, ready, fvf, vertices, 0, fvf, 0, false, true,
            out, length);
        if hr != OK { return hr; }
    }
    if short_prefix7(writable, length) { return short7(length); }
    let live = row + LIVE;
    let clipped = vb && get(p + CLIP7) != 0 && flags & 4 == 0 && get(live + 136) != 0;
    draw_header7(head, row, out, ty, fvf, vertices, if indexed { indices } else { 0 }, clipped);
    if strided {
        write_bytes((out + 20) as *mut u8, 0, bytes as usize);
        for i in 0..4 + ((fvf >> 8) & 15) {
            let field = field7(fvf, i);
            if field == 0 { continue; }
            let stream = at + u64::from(i * 16);
            let base = address(input(stream, 0), input(stream, 1));
            let step = u64::from(input(stream, 2));
            for k in 0..u64::from(vertices) {
                let to = out + 20 + k * u64::from(stride) + u64::from(field >> 16);
                copy_nonoverlapping((base + k * step) as *const u8, to as *mut u8,
                    (field & 65535) as usize);
            }
        }
    } else if bytes != 0 {
        let from = if vb { pair(p) + u64::from(start * stride) } else { at };
        copy_nonoverlapping(from as *const u8, (out + 20) as *mut u8, bytes as usize);
    }
    if indexed {
        copy_nonoverlapping(idx as *const u8, (out + 20 + bytes) as *mut u8, ib as usize);
    }
    OK
}

#[no_mangle]
pub unsafe extern "C" fn clear7(
    head: u32, id: u32, count: u32, flags: u32, colour: u32, z: u32, stencil: u32,
    lo: u32, hi: u32, ready: u32, ol: u32, oh: u32, writable: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let row = device7(head, id);
    if row == 0 || flags & 7 == 0 { return BAD7; }
    let target = get(row + TARGETS);
    if flags & 6 != 0 && shape7(head, target, 4) & 2 == 0 { return BAD7; }
    let at = address(lo, hi);
    let out = address(ol, oh);
    let n = if at == 0 { 0 } else { count };
    let size = u64::from(n) * 16;
    if !range7(head, out, 48 + size) || (size != 0 && (!range7(head, at, size)
        || alias7(at, size, out, size + 48))) { return BAD7; }
    if short_prefix7(ready, size) { return short7(size); }
    if short_prefix7(writable, size + 48) { return short7(size + 48); }
    output(out, 0, target);
    output(out, 1, n);
    output(out, 2, flags);
    output(out, 3, colour);
    output(out, 4, z);
    output(out, 5, stencil);
    answer(out + 24, row + LIVE + VIEWPORT, 6);
    if n != 0 { copy_nonoverlapping(at as *const u8, (out + 48) as *mut u8, size as usize); }
    OK
}

unsafe fn plane7(live: u32, bit: u32, row: u32) -> f64 {
    if bit >= 6 {
        let plane = live + PLANES + (bit - 6) * 4;
        let m = map7(live, 1) + row * 4;
        return real8(get(m)) * real8(get(plane)) + real8(get(m + 1)) * real8(get(plane + 1))
            + real8(get(m + 2)) * real8(get(plane + 2))
            + real8(get(m + 3)) * real8(get(plane + 3));
    }
    let m = live + TMP7 + 16 + row * 4;
    let v = real8(get(m + bit / 2));
    if bit == 4 { return v; }
    real8(get(m + 3)) + if bit == 0 || bit == 3 { v } else { -v }
}

#[no_mangle]
pub unsafe extern "C" fn spheres7(
    head: u32, id: u32, count: u32, visibility: u32,
    xl: u32, xh: u32, points: u32, rl: u32, rh: u32, radii: u32,
    ol: u32, oh: u32, writable: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let row = device7(head, id);
    if row == 0 || visibility > 1 { return BAD7; }
    let live = row + LIVE;
    let centers = address(xl, xh);
    let radius = address(rl, rh);
    let out = address(ol, oh);
    let bytes = u64::from(count) * 4;
    if !range7(head, centers, bytes * 3) || !range7(head, radius, bytes)
        || !range7(head, out, bytes) || alias7(centers, bytes * 3, radius, bytes)
        || alias7(centers, bytes * 3, out, bytes) || alias7(radius, bytes, out, bytes) {
        return BAD7;
    }
    if short_prefix7(points, bytes * 3) { return short7(bytes * 3); }
    if short_prefix7(radii, bytes) || short_prefix7(writable, bytes) { return short7(bytes); }
    product7(live + TMP7, map7(live, 1), map7(live, 2));
    product7(live + TMP7 + 16, live + TMP7, map7(live, 3));
    for bit in 0..12 {
        if bit >= 6 && get(live + 152) & (1 << (bit - 6)) == 0 { continue; }
        let x = plane7(live, bit, 0);
        let y = plane7(live, bit, 1);
        let z = plane7(live, bit, 2);
        let w = plane7(live, bit, 3);
        let len = hypot7(x, y, z);
        let divisor = if len == 0.0 || len.is_nan() { 1.0 } else { len };
        for i in 0..count {
            let c = centers + u64::from(i) * 12;
            let d = (x * real8(input(c, 0)) + y * real8(input(c, 1))
                + z * real8(input(c, 2)) + w) / divisor;
            let r = real8(input(radius, i));
            let mut value = if bit == 0 { 0 } else { input(out, i) };
            if visibility != 0 {
                let side = if d.abs() <= r { 1 } else if d <= -r { 2 } else { 0 };
                if bit < 6 { value = (value & !3) | (value & 3).max(side) | side << (2 + 2 * bit); }
            } else if d < -r {
                value |= 0x1001 << bit;
            } else if d < r {
                value |= 1 << bit;
            }
            output(out, i, value);
        }
    }
    OK
}

// A texture level has CPU rows, optional palette DWORDs directly after them and a
// weak link to the next level. The sorted range table protects both parts together.
const PIXELS7: u32 = 5;
const PITCH7: u32 = 8;
const BPP7: u32 = 9;
const MIP7: u32 = 10;
const ENTRIES7: u32 = 11;
const KEY7: u32 = 12;
const CHANGE7: u32 = 15;

unsafe fn level_size7(p: u32) -> u64 {
    u64::from(get(p + PITCH7)) * u64::from(get(p + 1)) + u64::from(get(p + ENTRIES7)) * 4
}

unsafe fn valid_image7(head: u32, number: u32) -> bool {
    let p = image7(head, number);
    if number < OBJECT_BIT { return p != 0; }
    if p == 0 { return false; }
    let size = get(p + PIXELS7 + SPAN);
    if size == 0 {
        return pair(p + PIXELS7) == 0 && get(p + BPP7) == 0 && get(p + PITCH7) == 0
            && get(p + ENTRIES7) == 0 && get(p + MIP7) == 0 && get(p + KEY7) <= 1;
    }
    let pitch = get(p + PITCH7);
    let unit = get(p + BPP7);
    let entries = get(p + ENTRIES7);
    unit != 0 && u64::from(get(p)) * u64::from(unit) <= u64::from(pitch)
        && entries <= 256 && get(p + KEY7) <= 1
        && valid_ranges7(head, p + PIXELS7, number, level_size7(p))
}

#[no_mangle]
pub unsafe extern "C" fn pixels7(
    head: u32, number: u32, pitch: u32, unit: u32, next: u32, entries: u32,
    lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let p = image7(head, number);
    if number < OBJECT_BIT || (next != 0 && next < OBJECT_BIT)
        || !valid_image7(head, number) || get(p + PIXELS7 + SPAN) != 0 || unit == 0
        || entries > 256
        || u64::from(unit) * u64::from(get(p)) > u64::from(pitch)
        || get(ranges(head)) >= row_count(head) { return BAD7; }
    if next != 0 {
        let q = image7(head, next);
        if !valid_image7(head, next) || get(q + BPP7) != unit
            || get(q) != (get(p) / 2).max(1) || get(q + 1) != (get(p + 1) / 2).max(1)
            || (get(p) == 1 && get(p + 1) == 1) { return BAD7; }
    }
    let size = u64::from(pitch) * u64::from(get(p + 1)) + u64::from(entries * 4);
    let base = address(lo, hi);
    if !range7(head, base, size) { return BAD7; }
    if size.div_ceil(SLICE7) > u64::from(row_count(head) - get(ranges(head))) {
        return OUT_OF_MEMORY;
    }
    if short_prefix7(ready, size) { return short7(size); }
    put(p + PITCH7, pitch);
    put(p + BPP7, unit);
    put(p + MIP7, next);
    put(p + ENTRIES7, entries);
    register_ranges7(head, p + PIXELS7, number, base, size);
    OK
}

#[no_mangle]
pub unsafe extern "C" fn colour_key7(
    head: u32, number: u32, set_key: u32, enabled: u32, low: u32, high: u32,
    lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    if !valid_image7(head, number) || set_key > 1 || enabled > 1 { return BAD7; }
    if number < OBJECT_BIT {
        return direct_draw::key7(linked7(head), number, set_key, enabled, low, high,
            address(lo, hi), ready);
    }
    let p = image7(head, number);
    if set_key == 0 {
        let at = address(lo, hi);
        let hr = span7(head, at, ready, 16);
        if hr != OK { return hr; }
        answer(at, p + KEY7, 4);
    } else {
        put(p + KEY7, enabled);
        put(p + KEY7 + 1, if enabled == 0 { 0 } else { low });
        put(p + KEY7 + 2, if enabled == 0 { 0 } else { high });
    }
    OK
}

unsafe fn chain7(head: u32, number: u32) -> bool {
    let mut n = number;
    let mut previous = 0;
    while n != 0 {
        if !valid_image7(head, n) { return false; }
        let p = image7(head, n);
        if previous != 0 && (get(p + BPP7) != get(previous + BPP7)
            || get(p) != (get(previous) / 2).max(1)
            || get(p + 1) != (get(previous + 1) / 2).max(1)
            || (get(previous) == 1 && get(previous + 1) == 1)) { return false; }
        previous = p;
        n = get(p + MIP7);
    }
    true
}

unsafe fn texture7(
    head: u32, dest: u32, source: u32, point: u64, rect: u64, keep: bool, commit: bool,
) -> u32 {
    if source < OBJECT_BIT || dest < OBJECT_BIT {
        if source >= OBJECT_BIT || dest >= OBJECT_BIT { return BAD7; }
        return direct_draw::load(linked7(head), dest, source, point, rect, keep, commit);
    }
    let src = image7(head, source);
    let dst = image7(head, dest);
    if src == 0 || dst == 0 { return BAD7; }
    if !chain7(head, source) || !chain7(head, dest) || get(src + BPP7) == 0
        || get(dst + BPP7) == 0 { return UNSUPPORTED; }
    let unit = get(src + BPP7);
    if unit != get(dst + BPP7) { return BAD7; }
    let mut left = if rect == 0 { 0 } else { input(rect, 0) };
    let mut top = if rect == 0 { 0 } else { input(rect, 1) };
    let mut right = if rect == 0 { get(src) } else { input(rect, 2) };
    let mut bottom = if rect == 0 { get(src + 1) } else { input(rect, 3) };
    let mut x = if point == 0 { 0 } else { input(point, 0) };
    let mut y = if point == 0 { 0 } else { input(point, 1) };
    if left >= right || top >= bottom || right > get(src) || bottom > get(src + 1)
        || (x | y | right | bottom) >= OBJECT_BIT { return BAD7; }
    let mut a = src;
    let mut b = dst;
    let mut copying = false;
    loop {
        if a == 0 { return BAD7; }
        if !copying && get(a) <= get(b) {
            if get(a) != get(b) || get(a + 1) != get(b + 1)
                || x + (right - left) > get(b) || y + (bottom - top) > get(b + 1) { return BAD7; }
            copying = true;
        }
        if copying {
            if commit {
                let w = right.min(get(a)).saturating_sub(left).min(get(b).saturating_sub(x));
                let h = bottom.min(get(a + 1)).saturating_sub(top)
                    .min(get(b + 1).saturating_sub(y));
                if w != 0 {
                    for i in 0..h {
                        let from = pair(a + PIXELS7) + u64::from(top + i)
                            * u64::from(get(a + PITCH7)) + u64::from(left * unit);
                        let to = pair(b + PIXELS7) + u64::from(y + i)
                            * u64::from(get(b + PITCH7)) + u64::from(x * unit);
                        core::ptr::copy(from as *const u8, to as *mut u8, (w * unit) as usize);
                    }
                }
                put(b + CHANGE7, get(b + CHANGE7).wrapping_add(1));
            }
            b = image7(head, get(b + MIP7));
            if b == 0 { break; }
        }
        a = image7(head, get(a + MIP7));
        left >>= 1;
        top >>= 1;
        right = right.div_ceil(2);
        bottom = bottom.div_ceil(2);
        x >>= 1;
        y >>= 1;
    }
    if commit {
        let entries = get(src + ENTRIES7).min(get(dst + ENTRIES7));
        if entries != 0 {
            let from = pair(src + PIXELS7) + u64::from(get(src + PITCH7)) * u64::from(get(src + 1));
            let to = pair(dst + PIXELS7) + u64::from(get(dst + PITCH7)) * u64::from(get(dst + 1));
            core::ptr::copy(from as *const u8, to as *mut u8, entries as usize * 4);
        }
        if !keep || get(src + KEY7) != 0 {
            core::ptr::copy(word(src + KEY7), word(dst + KEY7), 3);
        }
    }
    OK
}

#[no_mangle]
pub unsafe extern "C" fn load7(
    head: u32, id: u32, dst: u32, src: u32, keep: u32,
    pl: u32, ph: u32, pr: u32, rl: u32, rh: u32, rr: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    if device7(head, id) == 0 || keep > 1 { return BAD7; }
    let point = address(pl, ph);
    let rect = address(rl, rh);
    let a = if point != 0 { span7(head, point, pr, 8) } else { OK };
    let b = if rect != 0 { span7(head, rect, rr, 16) } else { OK };
    if a == BAD7 || b == BAD7 || (point != 0 && rect != 0 && overlaps(point, 8, rect, 16)) {
        return BAD7;
    }
    if a != OK { return a; }
    if b != OK { return b; }
    let hr = texture7(head, dst, src, point, rect, keep != 0, false);
    if hr != OK { return hr; }
    texture7(head, dst, src, point, rect, keep != 0, true)
}

#[no_mangle]
pub unsafe extern "C" fn depth7(
    head: u32, pack: u32, width: u32, height: u32, pitch: u32, unit: u32,
    bits: u32, green: u32, blue: u32, pl: u32, ph: u32, pixels: u32,
    dl: u32, dh: u32, depths: u32, sl: u32, sh: u32, stencils: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    if pack > 1 || !(1..=4).contains(&unit) || width == 0 || height == 0
        || u64::from(width) * u64::from(unit) > u64::from(pitch) { return BAD7; }
    let at = address(pl, ph);
    let z = address(dl, dh);
    let s = address(sl, sh);
    let span = u64::from(height - 1) * u64::from(pitch) + u64::from(width * unit);
    let count = u64::from(width) * u64::from(height);
    let Some(length) = count.checked_mul(4) else { return BAD7 };
    let stencil = if pack == 1 { count } else { length };
    if !range7(head, at, span) || !range7(head, z, length) || alias7(at, span, z, length)
        || (s != 0 && (!range7(head, s, stencil) || alias7(z, length, s, stencil)
            || alias7(at, span, s, stencil))) { return BAD7; }
    if short_prefix7(pixels, span) { return short7(span); }
    if short_prefix7(depths, length) { return short7(length); }
    if s != 0 && short_prefix7(stencils, stencil) { return short7(stencil); }
    let mask = if green != 0 { green } else { u32::MAX >> (32 - bits.clamp(1, 32)) };
    let shift = mask.trailing_zeros();
    let range = mask >> shift;
    let ss = if blue == 0 { 0 } else { blue.trailing_zeros() };
    let sr = blue >> ss;
    for y in 0..height {
        for x in 0..width {
            let index = u64::from(y) * u64::from(width) + u64::from(x);
            let p = at + u64::from(y) * u64::from(pitch) + u64::from(x * unit);
            let d = z + index * 4;
            if pack != 0 {
                let v = real8(input(d, 0)).max(0.0).min(1.0) * f64::from(range);
                let mut value = ((v + 0.5) as u32) << shift;
                if s != 0 {
                    let k = u32::from(read((s + index) as *const u8));
                    value = value.wrapping_add((k & sr) << ss);
                }
                for j in 0..unit {
                    write((p + u64::from(j)) as *mut u8, (value >> (8 * j)) as u8);
                }
            } else {
                let mut v = 0;
                for j in 0..unit {
                    v |= u32::from(read((p + u64::from(j)) as *const u8)) << (8 * j);
                }
                let depth = u64::from(v >> shift) % (u64::from(range) + 1);
                output(d, 0, ((depth as f64 / f64::from(range)) as f32).to_bits());
                if s != 0 {
                    let k = u64::from(v >> ss) % (u64::from(sr) + 1);
                    output(s + index * 4, 0, k as u32 & 255);
                }
            }
        }
    }
    OK
}

// An immediate primitive owns exactly the prefix built so far, including its future
// draw header. The caller can move it on the next append by supplying a new span.
fn primitive7(ty: u32, elements: u32) -> bool {
    elements == 0 || ty == 1 || (ty == 2 && elements % 2 == 0)
        || (ty == 3 && elements >= 2) || (ty == 4 && elements % 3 == 0)
        || (matches!(ty, 5 | 6) && elements >= 3)
}

// A reservation can cover more than one DWORD of bytes in memory64. Consecutive
// slices let earlier versions keep using their interval lookup without any ABI change.
const SLICE7: u64 = u32::MAX as u64;

unsafe fn built7(p: u32) -> u64 {
    if get(p + SPAN) == 0 { return 0; }
    20 + u64::from(get(p + 7)) * u64::from(field7(get(p + 5), 19)) + u64::from(get(p + 8)) * 2
}

unsafe fn release_ranges7(head: u32, p: u32, mut size: u64) {
    let base = pair(p);
    while size > 0 {
        size = (size - 1) / SLICE7 * SLICE7;
        let at = base + size;
        put(p, at as u32);
        put(p + 1, (at >> 32) as u32);
        remove_range(head, p);
    }
}

unsafe fn valid_build7(head: u32, row: u32) -> bool {
    let p = row + LIVE + BUILD7;
    let size = built7(p);
    if size == 0 { return pair(p) == 0 && get(p + 7) == 0 && get(p + 8) == 0; }
    let kind = get(p + 3);
    let format = get(p + 5);
    let indices = get(p + 8);
    get(row + BEHAVIOUR) != 7 && (1..=2).contains(&kind)
        && format & 14 != 0 && (kind == 2 || indices == 0)
        && valid_ranges7(head, p, get(row), size)
}

unsafe fn valid_ranges7(head: u32, p: u32, number: u32, size: u64) -> bool {
    let base = pair(p);
    let index = ranges(head);
    let mut pos = lower_bound(index, base);
    if base == 0 || size == 0
        || get(p + SPAN) != size.min(SLICE7) as u32 || base.saturating_add(size) > memory_bytes()
        || alias7(base, size, u64::from(head) * 4, u64::from(get(head + WORDS)) * 4) {
        return false;
    }
    let mut offset = 0;
    while offset < size {
        if pos >= index + 1 + get(index) * 4 || pair(pos) != base + offset
            || get(pos + 2) != (size - offset).min(SLICE7) as u32
            || get(pos + 3) != number { return false; }
        offset += SLICE7;
        pos += 4;
    }
    true
}

#[no_mangle]
pub unsafe extern "C" fn immediate7(
    head: u32, id: u32, op: u32, arg: u32, fvf: u32, flags: u32, count: u32,
    lo: u32, hi: u32, ready: u32, ol: u32, oh: u32, writable: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let row = device7(head, id);
    if row == 0 || get(row + BEHAVIOUR) == 7 { return BAD7; }
    if !(1..=5).contains(&op) { return UNSUPPORTED; }
    let p = row + LIVE + BUILD7;
    let used = built7(p);
    let start = op <= 2;
    let input = address(lo, hi);
    let out = address(ol, oh);
    if op == 2 && input == 0 { return BAD7; }
    if start {
        if used != 0 { return DD7 + 770; }
        if fvf & 14 == 0 { return DD7 + 737; }
        if get(ranges(head)) == row_count(head) { return OUT_OF_MEMORY; }
    } else if used == 0 || (op < 5 && get(p + 3) != op - 2) { return DD7 + 771; }
    let format = if start { fvf } else { get(p + 5) };
    let stride = field7(format, 19);
    let given = if op == 2 { count } else { u32::from(op == 3) };
    if (op == 3 && get(p + 7) == u32::MAX) || (op == 4 && get(p + 8) == u32::MAX) {
        return OUT_OF_MEMORY;
    }
    let bytes = u64::from(given) * u64::from(stride);
    let extra = if op == 4 { 2 } else { bytes };
    let size = used.max(20) + extra;
    let needed = size.div_ceil(SLICE7) - used.div_ceil(SLICE7);
    if needed > u64::from(row_count(head) - get(ranges(head))) { return OUT_OF_MEMORY; }
    let base = pair(p);
    if used == 0 || out != base {
        if !range7(head, out, size) { return BAD7; }
    } else if extra != 0 && !range7(head, out + used, extra) {
        return BAD7;
    }
    if bytes != 0 {
        if alias7(out, size, input, bytes) || !range7(head, input, bytes) { return BAD7; }
        if short_prefix7(ready, bytes) { return short7(bytes); }
    }
    if short_prefix7(writable, size) { return short7(size); }
    if used != 0 {
        release_ranges7(head, p, used);
        if op == 5 {
            let vertices = get(p + 7);
            let elements = if get(p + 3) == 2 { get(p + 8) } else { vertices };
            let valid = primitive7(get(p + 4), elements);
            if !valid || vertices == 0 || elements == 0 {
                // End consumes the builder even when the draw produces no record.
                clear(p, 9);
                return if valid { OK } else { BAD7 };
            }
        }
        if base != out && used > 20 {
            copy_nonoverlapping((base + 20) as *const u8, (out + 20) as *mut u8,
                (used - 20) as usize);
        }
    }
    if op == 5 {
        let vertices = get(p + 7);
        let indices = get(p + 8);
        let ty = get(p + 4);
        clear(p, 9);
        draw_header7(head, row, out, ty, format, vertices, indices, false);
        return OK;
    }
    if start {
        put(p + 3, op);
        put(p + 4, arg);
        put(p + 5, format);
        put(p + 6, flags);
    }
    if op == 4 {
        write_unaligned((out + used) as *mut u16, arg as u16);
        put(p + 8, get(p + 8) + 1);
    } else if bytes != 0 {
        copy_nonoverlapping(input as *const u8, (out + used.max(20)) as *mut u8,
            bytes as usize);
        put(p + 7, get(p + 7) + given);
    }
    register_ranges7(head, p, id, out, size);
    OK
}

unsafe fn register_ranges7(head: u32, p: u32, number: u32, out: u64, size: u64) {
    let mut end = size;
    while end != 0 {
        let offset = (end - 1) / SLICE7 * SLICE7;
        let at = out + offset;
        put(p, at as u32);
        put(p + 1, (at >> 32) as u32);
        put(p + SPAN, (end - offset) as u32);
        insert_range(head, p, number);
        end = offset;
    }
}

// The host drives guest callbacks. Each successful query produces a complete record.
#[no_mangle]
pub unsafe extern "C" fn enumerate7(
    head: u32, id: u32, slot: u32, index: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    if slot == 4 {
        if device7(head, id) == 0 { return BAD7; }
    } else if id != 0 { return BAD7; }
    if slot == 7 { return OK; }
    let count = if slot == 3 { 3 } else if slot == 4 { 11 }
        else if slot == 6 { 2 } else { return UNSUPPORTED };
    if index >= count { return 1; }
    let at = address(lo, hi);
    let hr = span7(head, at, ready, if slot == 3 { 236 } else { 32 });
    if hr != OK { return hr; }
    if slot == 3 {
        caps7(at, index + 1);
        return OK;
    }
    write_bytes(at as *mut u8, 0, 32);
    output(at, 0, 32);
    if slot == 6 {
        output(at, 1, 0x400 | index << 14);
        output(at, 3, 16 + index * 16);
        output(at, 4, index * 8);
        output(at, 5, if index == 0 { 65535 } else { 0xffffff });
        output(at, 6, index * 0xff000000);
    } else if index >= 6 {
        output(at, 1, 4);
        output(at, 2, 0x31545844 + ((index - 6) << 24));
    } else {
        let alpha = u32::from(index == 1) * 0xff000000
            | u32::from(index == 4) * 0x8000 | u32::from(index == 5) * 0xf000;
        let blue = if index < 2 { 255 } else if index == 5 { 15 } else { 31 };
        let green = if index == 2 { 63 } else { blue };
        output(at, 1, 64 + u32::from(alpha != 0));
        output(at, 3, if index < 2 { 32 } else { 16 });
        output(at, 4, blue * (blue + 1) * (green + 1));
        output(at, 5, green * (blue + 1));
        output(at, 6, blue);
        output(at, 7, alpha);
    }
    OK
}

#[no_mangle]
pub unsafe extern "C" fn format7(
    head: u32, lo: u32, hi: u32, ready: u32, ol: u32, oh: u32, writable: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let at = address(lo, hi);
    let out = address(ol, oh);
    let a = span7(head, at, ready, 32);
    let b = span7(head, out, writable, 4);
    if b == BAD7 || overlaps(at, 32, out, 4) { return BAD7; }
    if a != OK { return a; }
    if b != OK { return b; }
    let flags = input(at, 1);
    let bits = input(at, 3);
    let alpha = flags & 1 != 0;
    let format = if flags & 0x400 != 0 {
        if bits == 16 { 80 } else if input(at, 4) == 8 { 75 }
        else if bits > 16 { 77 } else { 80 }
    } else if flags & 4 != 0 {
        let code = input(at, 2);
        if code & 0xffffff == 0x545844 && (0x31..=0x35).contains(&(code >> 24)) {
            code
        } else { 0 }
    } else if flags & PALETTED7 != 0 { 0 }
    else if bits == 32 { if alpha { 21 } else { 22 } }
    else if bits == 16 {
        if input(at, 5) == 0x7e0 { 23 } else if !alpha { 24 }
        else if input(at, 7) == 0xf000 { 26 } else { 25 }
    } else if bits == 8 && alpha { 28 } else { 0 };
    output(out, 0, format);
    OK
}

// DirectDraw owns its surface graph in one placement per process. Links are word offsets
// inside this placement. Only generation-tagged numbers cross its boundary.
mod direct_draw {
    use super::{address, answer, clear, fits, get, guest_fits, input, memory_bytes, output,
        overlaps, pair, pointer, put, valid_guest, word, BAD7 as BAD, DD7 as DD, MAX_SPAN,
        NEED_BYTES, OK, OUT_OF_MEMORY as FULL, PALETTED7, UNSUPPORTED, WRONG_LAYOUT};
    use core::ptr::{copy, copy_nonoverlapping, read_unaligned, write_unaligned};

    const MAGIC: u32 = 0x4444_0004;
    const PINS: u32 = 8; // Surface count groups start at one.
    const MAX_ID: u32 = super::OBJECT_BIT - 1;
    const COUNT: u32 = 1;
    const USED: u32 = 2;
    const SERIAL: u32 = 3;
    const WIDTH: u32 = 4;
    const HOST: u32 = 5;
    const GUEST: u32 = 7;
    const RANGE: u32 = 9;
    const SIZE: u32 = 11;
    /// Where each piece of the table lies, by word, and the device joined to it (`join7`).
    const PIECES: u32 = 12;
    const FOOT: u32 = PIECES + LIMIT / PIECE;
    /// Whether surfaces lie by the program's own addresses, which the crate does not follow: who
    /// calls says where the pixels are (`dd_place`), and gives each its memory and takes it back.
    const APART: u32 = FOOT + 1;
    /// Objects gone that the caller has not heard of (`dd_left`), by word, in the order they went.
    const LEFT_FIRST: u32 = APART + 1;
    const LEFT_LAST: u32 = APART + 2;
    const HEADER: u32 = APART + 3;
    const ROW: u32 = 537;
    const LIMIT: u32 = 16384;
    /// A table joined to a device has no more: the device marks its rows by bits (`dd_queued`).
    const JOINED: u32 = super::OBJECTS;
    /// Rows come by so many, and after them three words of each that outlive what it holds: two for
    /// the device joined, and how often it was taken. A row never moves, as others name it by its
    /// place.
    const PIECE: u32 = 64;
    const PIECE_WORDS: u32 = PIECE * (ROW + 3);
    const KIND: u32 = 1;
    const ROOT: u32 = 1;
    const SURFACE: u32 = 2;
    const PALETTE: u32 = 3;
    const CLIP: u32 = 4;
    const LEFT: u32 = 5; // gone, and kept until the caller has heard
    const MORE: u32 = 6; // rectangles of a clip list past the clipper's own row
    const REFS: u32 = 2;
    const OWNER: u32 = 3;
    const VERSION: u32 = 4;
    const CAPS: u32 = 5;
    const W: u32 = 6;
    const H: u32 = 7;
    const COUNTS: u32 = 8; // indexed by the interface's count group, 1..7
    const LEVEL: u32 = 16;
    const EXCLUSIVE: u32 = 17;
    const INACTIVE: u32 = 18;
    const MODE: u32 = 19;
    const NATIVE_W: u32 = 20;
    const NATIVE_H: u32 = 21;
    const CHILDREN: u32 = 22;
    const OPTIONS: u32 = 23;
    const SIGNED_PITCH: u32 = 2;
    const ENTRIES: u32 = 16;
    const PIXELS: u32 = ENTRIES + 256;
    const LISTED: u32 = 6;
    const RECT_COUNT: u32 = 7;
    const CHANGED: u32 = 8;
    const WINDOW: u32 = 9;
    const WINDOW_SET: u32 = 10;
    const WINDOW_AREA: u32 = 11;
    const IN_ROW: u32 = 128; // rectangles a row holds, the next row in its word ABOVE

    const CAPS2: u32 = 16;
    const PF: u32 = 17;
    const FLAGS: u32 = PF + 1;
    const CODE: u32 = PF + 2;
    const BITS: u32 = PF + 3;
    const RED: u32 = PF + 4;
    const GREEN: u32 = PF + 5;
    const BLUE: u32 = PF + 6;
    const PITCH: u32 = 25;
    const BASE: u32 = 26;
    const LENGTH: u32 = 28;
    const USER: u32 = 29;
    const IMPLICIT: u32 = 30;
    const LEVELS: u32 = 31;
    const BACKS: u32 = 32;
    const MODE_BITS: u32 = 33;
    const LOST: u32 = 34;
    const UNIQUE: u32 = 35;
    const SHOWS: u32 = 36;
    const DIRTY: u32 = 37;
    const PAL: u32 = 38;
    const CLIPPER: u32 = 39;
    const DC: u32 = 40;
    const PRIORITY: u32 = 41;
    const MIP: u32 = 42;
    const FACE: u32 = 43;
    const SIBLING: u32 = 44;
    const DEPTH: u32 = 45;
    const DEPTH_VIA: u32 = 46;
    const DEPTH_HELD: u32 = 47;
    const PREV: u32 = 48;
    const NEXT: u32 = 49;
    const VIA: u32 = 50;
    const HELD: u32 = 51;
    const LINK: u32 = 52; // 1 implicit, 2 reversed
    const GIVEN: u32 = 53;
    const KEYS: u32 = 54;
    const LAST: u32 = 55;
    const VALUES: u32 = 56;
    const HISTORY: u32 = 60;
    const LOCKS: u32 = 64;
    const AREAS: u32 = 65;
    const GAMMA_SET: u32 = 145;
    const GAMMA: u32 = 146;
    const PAST: u32 = GAMMA + 384;
    const PLACE: u32 = PAST + 2; // where the pixels lie, by the memory's own address
    const ABOVE: u32 = PLACE + 2; // the level it is the next smaller of
    const AFTER: u32 = ABOVE + 1; // the next of those gone
    const ORDER: u32 = AFTER + 1; // which creation made it, as they are counted
    const _: () = assert!(ORDER + 1 == ROW);
    /// No rows for what is asked: one more piece is wanted (`dd_grow`).
    const NEED_ROWS: u32 = NEED_BYTES;

    const BACK: u32 = 4;
    const COMPLEX: u32 = 8;
    const FLIP: u32 = 16;
    const FRONT: u32 = 32;
    const PRIMARY: u32 = 0x200;
    const SYSTEM: u32 = 0x800;
    const TEXTURE: u32 = 0x1000;
    const VIDEO: u32 = 0x4000;
    const VISIBLE: u32 = 0x8000;
    const Z: u32 = 0x20000;
    const MIPMAP: u32 = 0x400000;
    const MANAGED: u32 = 0x20010;
    const CUBE: u32 = 0x200;
    const FACES: u32 = 0xfc00;
    const SUB: u32 = 0x10000;
    const INVALID_CAPS: u32 = DD + 100;
    const FORMAT: u32 = DD + 145;
    const RECT: u32 = DD + 150;
    const BUSY: u32 = DD + 430;
    const GONE: u32 = DD + 450;
    const WRONG_MODE: u32 = DD + 587;
    const AGGREGATE: u32 = 0x8004_0110;

    #[no_mangle]
    pub extern "C" fn dd_bytes(count: u32) -> u32 {
        if count == 0 || count > LIMIT { 0 }
        else { (HEADER + count.div_ceil(PIECE) * PIECE_WORDS) * 4 }
    }

    /// What one more piece of the table takes, in bytes.
    #[no_mangle]
    pub extern "C" fn dd_piece() -> u32 { PIECE_WORDS * 4 }

    /// Takes the piece at word `at` into the table: room for `PIECE` objects more.
    #[no_mangle]
    pub unsafe extern "C" fn dd_grow(h: u32, at: u32) -> u32 {
        if !valid(h) { return WRONG_LAYOUT; }
        if !fits(at, PIECE_WORDS) || span(h, at as u64 * 4, u32::MAX, PIECE_WORDS * 4, false) != OK {
            return BAD;
        }
        let have = get(h + COUNT);
        if have == if get(h + FOOT) == 0 { LIMIT } else { JOINED } { return FULL; }
        clear(at, PIECE_WORDS);
        put(h + PIECES + have / PIECE, at);
        put(h + COUNT, have + PIECE);
        OK
    }

    #[no_mangle]
    pub unsafe extern "C" fn dd_open(
        h: u32, bytes: u32, count: u32, width: u32, hl: u32, hh: u32, gl: u32, gh: u32,
        sl: u32, sh: u32,
    ) -> u32 {
        let (apart, width) = (width >> 8, width & 255);
        if bytes == 0 || bytes != dd_bytes(count) || !fits(h, bytes / 4) || apart > 1
            || (apart != 0 && sl | sh != 0)
            || !valid_guest(h, bytes, width, address(hl, hh), address(gl, gh), address(sl, sh)) {
            return WRONG_LAYOUT;
        }
        clear(h, bytes / 4);
        put(h, MAGIC);
        for i in 0..count.div_ceil(PIECE) { put(h + PIECES + i, h + HEADER + i * PIECE_WORDS); }
        put(h + COUNT, count.div_ceil(PIECE) * PIECE);
        put(h + WIDTH, width);
        put(h + HOST, hl);
        put(h + HOST + 1, hh);
        put(h + GUEST, gl);
        put(h + GUEST + 1, gh);
        put(h + RANGE, sl);
        put(h + RANGE + 1, sh);
        put(h + SIZE, bytes);
        put(h + APART, apart);
        OK
    }

    fn version(v: u32) -> bool { matches!(v, 1 | 2 | 4 | 7) }

    fn surface_version(v: u32) -> bool { v == 3 || version(v) }

    unsafe fn row(h: u32, index: u32) -> u32 {
        get(h + PIECES + index / PIECE) + index % PIECE * ROW
    }

    unsafe fn link(h: u32, p: u32, kind: u32) -> bool {
        for i in 0..get(h + COUNT) / PIECE {
            let at = p.wrapping_sub(row(h, i * PIECE));
            if at < PIECE * ROW {
                return at % ROW == 0 && i * PIECE + at / ROW < get(h + USED)
                    && get(p + KIND) == kind;
            }
        }
        false
    }

    /// Whether `size` bytes at `at` lie in none of the table's pieces.
    unsafe fn apart(h: u32, at: u64, size: u32) -> bool {
        if overlaps(at, size, h as u64 * 4, get(h + SIZE)) { return false; }
        for i in 0..get(h + COUNT) / PIECE {
            if overlaps(at, size, row(h, i * PIECE) as u64 * 4, PIECE_WORDS * 4) { return false; }
        }
        true
    }

    unsafe fn find(h: u32, id: u32, kind: u32) -> u32 {
        let i = id % LIMIT;
        if id == 0 || i >= get(h + USED) { return 0; }
        let p = row(h, i);
        if get(p) == id && (get(p + KIND) == kind || (kind == 0 && get(p + KIND) != LEFT)) { p }
        else { 0 }
    }

    unsafe fn number(p: u32) -> u32 { if p == 0 { 0 } else { get(p) } }

    unsafe fn room(h: u32, n: u32) -> bool {
        if n > get(h + COUNT) { return false; }
        let mut free = get(h + COUNT) - get(h + USED);
        for i in 0..get(h + USED) {
            free += (get(row(h, i)) == 0
                && !super::dd_queued(get(footer(h)), i)) as u32;
        }
        free >= n
    }

    /// What is said where `room` is not: whether more of the table would be.
    unsafe fn short(h: u32, n: u32) -> u32 {
        let most = if get(h + FOOT) == 0 { LIMIT } else { JOINED };
        if get(h + COUNT) < most && n <= most { NEED_ROWS } else { FULL }
    }

    unsafe fn make(h: u32, kind: u32, owner: u32, v: u32) -> u32 {
        let mut i = 0;
        while i < get(h + USED) && (get(row(h, i)) != 0
            || super::dd_queued(get(footer(h)), i)) { i += 1; }
        let p = row(h, i);
        clear(p, ROW);
        clear(extra_at(h, i), 2);
        put(h + SERIAL, get(h + SERIAL).wrapping_add(1));
        put(p + ORDER, get(h + SERIAL));
        put(h + USED, get(h + USED).max(i + 1));
        // The row's own count of its uses, before its place: a number comes again after 131,071.
        let uses = get(h + PIECES + i / PIECE) + PIECE * (ROW + 2) + i % PIECE;
        put(uses, get(uses) % (MAX_ID / LIMIT) + 1);
        put(p, get(uses) * LIMIT + i);
        put(p + KIND, kind);
        put(p + OWNER, owner);
        put(p + VERSION, v);
        put(p + REFS, 1);
        if kind == ROOT || kind == SURFACE {
            put(p + COUNTS + if kind == SURFACE && v == 2 { 1 } else { v }, 1);
        }
        p
    }

    unsafe fn outside(h: u32, at: u64, size: u32) -> bool {
        at != 0 && at.checked_add(size as u64).is_some_and(|past| past <= memory_bytes())
            && apart(h, at, size)
            && device_free(get(footer(h)), at, size)
    }

    // Only two program-owned pixel allocations may overlap. Control structures, scratch
    // and granted runtime buffers must stay outside every live surface.
    unsafe fn span(h: u32, at: u64, ready: u32, size: u32, user: bool) -> u32 {
        if get(h + APART) != 0 {
            return if at == 0 || at + size as u64 > memory_bytes() { BAD }
                else if ready < size { NEED_BYTES | size } else { OK };
        }
        if !outside(h, at, size) { return BAD; }
        for i in 0..get(h + USED) {
            let p = row(h, i);
            if get(p + KIND) == SURFACE && (!user || get(p + USER) == 0)
                && overlaps(at, size, pair(p + BASE), get(p + LENGTH)) { return BAD; }
        }
        if ready < size { NEED_BYTES | size } else { OK }
    }

    unsafe fn guest(h: u32, at: u64, size: u32) -> u64 {
        let len = pair(h + RANGE);
        if get(h + APART) != 0 { return at; }
        let value = if len == 0 { at } else {
            let Some(off) = at.checked_sub(pair(h + HOST)) else { return 0 };
            if off >= len || len - off < size as u64 { return 0; }
            pair(h + GUEST) + off
        };
        if guest_fits(get(h + WIDTH), value, size as u64) { value } else { 0 }
    }

    fn block(flags: u32, code: u32) -> u32 {
        if flags & 4 == 0 { return 0; }
        if code & 0xffffff != 0x545844 || !(49..=53).contains(&(code >> 24)) { return 1; }
        if code >> 24 == 49 { 8 } else { 16 }
    }

    unsafe fn blocks(p: u32) -> u32 { block(get(p + FLAGS), get(p + CODE)) }

    fn line(w: u32, bits: u32, block: u32) -> u32 {
        if block != 0 { w.div_ceil(4) * block }
        else if bits == 0 { w }
        else if bits < 8 { (w * bits).div_ceil(8) }
        else { w * bits.div_ceil(8) }
    }

    fn dimensions(w: u32, height: u32) -> bool {
        w != 0 && w <= MAX_SPAN / 8 && height != 0 && height <= MAX_SPAN
    }

    unsafe fn pitch_allowed(root: u32, pitch: i32) -> bool {
        pitch >= 0 || get(root + OPTIONS) & SIGNED_PITCH != 0
    }

    unsafe fn geometry(h: u32, p: u32) -> bool {
        let w = get(p + W);
        let height = get(p + H);
        let bits = get(p + BITS);
        let b = blocks(p);
        let stride = get(p + PITCH) as i32;
        let pitch = stride.unsigned_abs();
        let size = get(p + LENGTH);
        let rows = if b == 0 { height } else { height.div_ceil(4) };
        dimensions(w, height) && bits <= 32 && b != 1 && get(p + USER) <= 1
            && pitch_allowed(get(p + OWNER), stride)
            && size <= MAX_SPAN && (get(h + APART) != 0 || (pitch >= line(w, bits, b)
                && (b == 0 || get(p + PITCH) == line(w, bits, b))))
            && pitch as u64 * rows as u64 <= size as u64
            && (get(h + APART) != 0 || outside(h, pair(p + BASE), size))
            && pair(p + BASE) + size as u64 == pair(p + PAST)
    }

    unsafe fn surface(h: u32, n: u32) -> u32 {
        if h == 0 { 0 } else { find(h, n, SURFACE) }
    }

    pub(super) unsafe fn generation_held(h: u32, n: u32) -> bool {
        if h == 0 || n < LIMIT || n % LIMIT >= get(h + USED) { return false; }
        let current = get(row(h, n % LIMIT));
        current == n || current == 0
    }

    pub(super) unsafe fn root_of(h: u32, n: u32) -> u32 {
        let p = surface(h, n);
        if p == 0 { 0 } else { number(get(p + OWNER)) }
    }

    pub(super) unsafe fn can_pin_root(h: u32, n: u32) -> bool {
        if h == 0 { return false; }
        let p = find(h, n, ROOT);
        p != 0 && get(p + REFS) < 0x7fff_ffff
    }

    pub(super) unsafe fn root_pinned(h: u32, n: u32) -> bool {
        if h == 0 { return false; }
        let p = find(h, n, ROOT);
        p != 0 && get(p + PINS) != 0
    }

    pub(super) unsafe fn pin_root(h: u32, n: u32, add: bool) {
        let p = find(h, n, ROOT);
        if add {
            retain(p, 7);
            put(p + PINS, get(p + PINS) + 1);
        } else {
            put(p + PINS, get(p + PINS) - 1);
            release(p, 7);
            if get(p + REFS) == 0 { collect(h); }
        }
    }

    pub(super) unsafe fn image(h: u32, n: u32) -> u32 {
        let p = surface(h, n);
        if p == 0 { 0 } else { p + W }
    }

    pub(super) unsafe fn shape(h: u32, n: u32, field: u32) -> u32 {
        let p = surface(h, n);
        match field {
            2 => get(p + CAPS),
            3 => get(p + FLAGS),
            _ => u32::from(get(p + PAL) != 0) | (u32::from(get(p + DEPTH) != 0) << 1),
        }
    }

    pub(super) unsafe fn handle(h: u32, n: u32) -> u32 { extra(h, surface(h, n)) }

    pub(super) unsafe fn resolve(h: u32, key: u32) -> u32 {
        if h == 0 { return 0; }
        for i in 0..get(h + USED) {
            let p = row(h, i);
            if get(p + KIND) == SURFACE && get(extra(h, p)) == key { return get(p); }
        }
        0
    }

    pub(super) unsafe fn can_pin(h: u32, n: u32) -> bool {
        if n == 0 || n > MAX_ID { return true; }
        let p = surface(h, n);
        p != 0 && get(p + REFS) < 0x7fff_ffff
    }

    pub(super) unsafe fn borrow_depth(h: u32, n: u32) -> bool {
        let p = surface(h, n);
        if p == 0 || get(pin_cell(p)) <= get(p + PINS) { return false; }
        put(p + PINS, get(p + PINS) + 1);
        true
    }

    pub(super) unsafe fn pins(h: u32, n: u32) -> u32 {
        let p = surface(h, n);
        if p == 0 { 0 } else { get(p + PINS) }
    }

    // Device bindings use the surface's creation interface. Only the getter's
    // extra reference is handed to the caller as IDirectDrawSurface7.
    pub(super) unsafe fn pin(h: u32, n: u32, add: bool) {
        let p = surface(h, n);
        if add {
            retain(p, 0);
            put(p + PINS, get(p + PINS) + 1);
        } else {
            put(p + PINS, get(p + PINS) - 1);
            release(p, 0);
            if get(p + REFS) == 0 { collect(h); }
        }
    }

    pub(super) unsafe fn key7(
        h: u32, n: u32, set: u32, enabled: u32, low: u32, high: u32, at: u64, ready: u32,
    ) -> u32 {
        let p = surface(h, n);
        if set != 0 {
            if enabled != 0 && low != high { return DD + 220; }
            return key(p, 8, enabled == 0, low, high);
        }
        let hr = span(h, at, ready, 16, false);
        if hr != OK { return hr; }
        let on = get(p + KEYS) & 4 != 0;
        let value = if on { get(p + VALUES + 2) } else { 0 };
        output(at, 0, on as u32);
        output(at, 1, value);
        output(at, 2, value);
        output(at, 3, get(p + UNIQUE));
        OK
    }

    unsafe fn storage_changed(h: u32, p: u32) {
        let epoch = extra(h, p) + 1;
        put(epoch, get(epoch).wrapping_add(1));
    }

    // A grant belongs to this generation of storage. Copy the current palette at use time.
    #[no_mangle]
    pub unsafe extern "C" fn image_record7(
        d: u32, id: u32, n: u32, epoch: u32, low: u32, high: u32, resident: u32,
        lo: u32, hi: u32, ready: u32,
    ) -> u32 {
        if !super::valid(d) { return WRONG_LAYOUT; }
        let h = super::linked7(d);
        let p = surface(h, n);
        if p == 0 || super::device7(d, id) == 0 { return BAD; }
        if get(p + LOST) != 0 { return GONE; }
        let at = address(lo, hi);
        let probe = address(low, high) == 0;
        let pal = get(p + PAL);
        let count = if pal == 0 { 0 } else { palette_size(get(pal + CAPS)) };
        let len = get(p + LENGTH);
        let size = if probe { 96 } else { 96 + count * 4 + len };
        if size > MAX_SPAN { return FULL; }
        let generation = get(extra(h, p) + 1);
        if !probe && (epoch != generation || address(low, high) != pair(p + BASE)) {
            return BAD;
        }
        let hr = span(h, at, ready, size, false);
        if hr != OK { return hr; }
        if !probe {
            if get(p + LOCKS) != 0 || get(p + DC) != 0 { return BUSY; }
            if resident < len { return NEED_BYTES | len; }
        }
        write_image(h, p, at, probe);
        OK
    }

    unsafe fn write_image(h: u32, p: u32, at: u64, probe: bool) {
        let pal = get(p + PAL);
        let count = if pal == 0 { 0 } else { palette_size(get(pal + CAPS)) };
        let len = get(p + LENGTH);
        output(at, 0, get(p));
        output(at, 1, get(extra(h, p) + 1));
        answer(at + 8, p + BASE, 3);
        answer(at + 20, p + W, 2);
        output(at, 7, get(p + PITCH));
        answer(at + 32, p + PF, 8);
        output(at, 16, number(pal));
        output(at, 17, count);
        output(at, 18, number(get(p + MIP)));
        output(at, 19, number(get(p + DEPTH)));
        output(at, 20, get(p + KEYS) & 4);
        output(at, 21, get(p + VALUES + 2));
        output(at, 22, get(p + UNIQUE));
        output(at, 23, get(p + CAPS));
        if !probe {
            if count != 0 { answer(at + 96, pal + ENTRIES, count); }
            copy_nonoverlapping(pair(p + BASE) as *const u8,
                (at + 96 + count as u64 * 4) as *mut u8, len as usize);
        }
    }

    pub(super) unsafe fn image_epoch(h: u32, n: u32) -> u32 {
        get(extra(h, surface(h, n)) + 1)
    }

    pub(super) unsafe fn depth_id(h: u32, n: u32) -> u32 {
        let p = surface(h, n);
        if p == 0 { 0 } else { number(get(p + DEPTH)) }
    }

    pub(super) unsafe fn mip_id(h: u32, n: u32) -> u32 {
        number(get(surface(h, n) + MIP))
    }

    pub(super) unsafe fn frozen_image(
        h: u32, n: u32, resident: u32, packet: u64, cursor: u32,
    ) -> u32 {
        let p = surface(h, n);
        if p == 0 { return BAD; }
        if get(p + LOST) != 0 { return GONE; }
        if get(p + LOCKS) != 0 || get(p + DC) != 0 { return BUSY; }
        let pal = get(p + PAL);
        let count = if pal == 0 { 0 } else { palette_size(get(pal + CAPS)) };
        let len = get(p + LENGTH);
        let offset = cursor + 96 + count * 4;
        if offset + len > MAX_SPAN { return FULL; }
        if resident < len { return NEED_BYTES | len; }
        if packet != 0 {
            let at = packet + u64::from(cursor);
            write_image(h, p, at, false);
            output(at, 2, offset);
            output(at, 3, 0);
        }
        offset + len
    }

    pub(super) unsafe fn background_copy(
        h: u32, src: u32, dst: u32, port: u32, rect: u64, count: u32, commit: bool,
    ) -> u32 {
        let a = surface(h, src);
        let b = surface(h, dst);
        if a == 0 || b == 0 || blocks(a) != 0 || blocks(b) != 0 || unit(a) == 0
            || unit(a) != unit(b) || get(a + BITS) < 8 || get(b + BITS) < 8
            || (a != b && overlaps(pair(a + BASE), get(a + LENGTH),
                pair(b + BASE), get(b + LENGTH))) { return BAD; }
        if !commit { return OK; }
        let w = get(a + W).min(get(b + W));
        let height = get(a + H).min(get(b + H));
        let set = get(port + 1) != 0;
        let x = if set { get(port + 2) } else { 0 };
        let y = if set { get(port + 3) } else { 0 };
        let r = if set { w.min(x.saturating_add(get(port + 4))) } else { w };
        let end = if set { height.min(y.saturating_add(get(port + 5))) } else { height };
        for i in 0..count {
            let at = rect + u64::from(i * 16);
            let left = x.max((input(at, 0) as i32).max(0) as u32);
            let top = y.max((input(at, 1) as i32).max(0) as u32);
            let right = r.min((input(at, 2) as i32).max(0) as u32);
            let bottom = end.min((input(at, 3) as i32).max(0) as u32);
            if left >= right || top >= bottom { continue; }
            for j in top..bottom {
                copy(pixel_address(a, left, j, unit(a)) as *const u8,
                    pixel_address(b, left, j, unit(b)) as *mut u8,
                    ((right - left) * unit(a)) as usize);
            }
            change(b, false);
        }
        OK
    }

    unsafe fn active_image(h: u32, row: u32, index: u32) -> u32 {
        if index == 9 {
            let top = surface(h, get(row + super::TARGETS));
            return if top == 0 { 0 } else { get(top + DEPTH) };
        }
        surface(h, get(row + super::TARGETS + index))
    }

    // A caller can get a complete list of required storage grants without reading state.
    // The full call rewalks the bindings and matches each grant before any draw side effect.
    #[no_mangle]
    pub unsafe extern "C" fn record7(
        d: u32, id: u32, slot: u32, a: u32, b: u32, c: u32, x: u32, y: u32, z: u32,
        vl: u32, vh: u32, vr: u32, il: u32, ih: u32, ir: u32, gl: u32, gh: u32, gr: u32,
        lo: u32, hi: u32, ready: u32,
    ) -> u32 {
        if !super::valid(d) { return WRONG_LAYOUT; }
        let row = super::device7(d, id);
        let h = super::linked7(d);
        if h == 0 || row == 0 || get(row + super::BEHAVIOUR) != 7 { return BAD; }
        let draw = slot != 10;
        if draw && !matches!(slot, 25 | 26 | 29..=32) { return UNSUPPORTED; }
        let mut images = 0;
        let mut pixels = 0u64;
        for index in 0..10 {
            if !draw && index != 0 && index != 9 { continue; }
            let mut p = active_image(h, row, index);
            if p == 0 && index < 9 && get(row + super::TARGETS + index) != 0 {
                return UNSUPPORTED;
            }
            while p != 0 {
                if get(p + LOST) != 0 { return GONE; }
                if get(p + LOCKS) != 0 || get(p + DC) != 0 { return BUSY; }
                let pal = get(p + PAL);
                if pal != 0 { pixels += u64::from(palette_size(get(pal + CAPS)) * 4); }
                pixels += 96 + u64::from(get(p + LENGTH));
                images += 1;
                p = get(p + MIP);
            }
        }
        let request = address(gl, gh);
        let out = address(lo, hi);
        let probe = request == 0;
        let size = images * 20;
        let hr = span(h, if probe { out } else { request }, if probe { ready } else { gr },
            size, false);
        if hr != OK { return hr; }
        let mut at = if probe { out } else { request };
        for index in 0..10 {
            if !draw && index != 0 && index != 9 { continue; }
            let mut p = active_image(h, row, index);
            if p == 0 { continue; }
            if !probe {
                let hr = grants(h, get(p), at, gr - (at - request) as u32);
                if hr != OK { return hr; }
            }
            while p != 0 {
                if probe {
                    output(at, 0, get(p));
                    output(at, 1, get(extra(h, p) + 1));
                    answer(at + 8, p + BASE, 3);
                }
                at += 20;
                p = get(p + MIP);
            }
        }
        if probe { return OK; }
        let live = row + super::LIVE;
        let mut count = 0;
        let mut light = get(live + super::LIST7);
        while light != 0 {
            let p = super::body(d, super::object_row(d, light));
            if get(p + super::ENABLED) != 0 { count += 1; }
            light = get(p + super::LINK7);
        }
        let words = super::POWER7 + 1;
        let offset = u64::from(17 + words + count * super::LIGHT_ROW) * 4 + pixels;
        let input = address(vl, vh);
        let index = address(il, ih);
        let mut data = if input == 0 { 0 } else { u64::from(a) * 16 };
        let mut ib = 0;
        let stream = slot == 29 || slot == 30;
        let command = if draw {
            let vb = slot >= 31;
            let fvf = if vb {
                let p = super::buffer_page7(d, row, b, super::VB7);
                if p == 0 || input != pair(p) { return BAD; }
                get(p + super::FVF7)
            } else { b };
            let n = if slot & 1 == 0 { y } else { x };
            if !super::primitive7(a, n) { return BAD; }
            if n == 0 || (!vb && x == 0) { return OK; }
            let bytes = u64::from(x) * u64::from(super::field7(fvf, 19));
            if slot & 1 == 0 { ib = u64::from(y) * 2; }
            data = if vb { 0 } else if stream { u64::from(4 + ((b >> 8) & 15)) * 16 }
                else { bytes };
            20 + bytes + ib
        } else { 48 + data };
        let bytes = offset + command;
        if bytes > MAX_SPAN as u64 { return FULL; }
        let hr = span(h, out, ready, bytes as u32, false);
        if hr == BAD || super::alias7(out, bytes, request, size as u64)
            || super::alias7(out, bytes, input, data) || super::alias7(out, bytes, index, ib)
            || super::alias7(request, size as u64, input, data)
            || super::alias7(request, size as u64, index, ib) {
            return BAD;
        }
        if hr != OK { return hr; }
        if stream {
            let hr = super::check_streams7(d, input, vr, b, x, 0, b, 0, false, true, out, bytes);
            if hr != OK { return hr; }
        }
        let tail = out + offset;
        let hr = if draw {
            super::prepare7(d, id, slot, a, b, c, x, y, z, vl, vh, vr, il, ih, ir,
                tail as u32, (tail >> 32) as u32, command as u32)
        } else {
            super::clear7(d, id, a, b, c, x, y, vl, vh, vr,
                tail as u32, (tail >> 32) as u32, command as u32)
        };
        if hr != OK { return hr; }
        output(out, 0, 0x4437_0001);
        output(out, 1, bytes as u32);
        output(out, 2, id);
        output(out, 3, slot);
        output(out, 4, offset as u32);
        output(out, 5, words);
        output(out, 6, count);
        output(out, 7, images);
        answer(out + 32, row + super::TARGETS, 9);
        answer(out + 68, live, words);
        at = out + 68 + u64::from(words * 4);
        light = get(live + super::LIST7);
        while light != 0 {
            let p = super::body(d, super::object_row(d, light));
            if get(p + super::ENABLED) != 0 {
                answer(at, p, super::LIGHT_ROW);
                at += u64::from(super::LIGHT_ROW * 4);
            }
            light = get(p + super::LINK7);
        }
        for i in 0..images {
            let p = surface(h, super::input(request, i * 5));
            write_image(h, p, at, false);
            let start = at + 96 + u64::from(super::input(at, 17) * 4);
            output(at, 2, (start - out) as u32);
            output(at, 3, 0);
            at = start + u64::from(get(p + LENGTH));
        }
        OK
    }

    // One five-word grant for each level, in attachment order. A mip may have
    // replaced its storage independently since the caller observed the top.
    unsafe fn grants(h: u32, n: u32, at: u64, ready: u32) -> u32 {
        let first = surface(h, n);
        if first == 0 { return BAD; }
        let mut p = first;
        let mut bytes = 0;
        while p != 0 {
            if get(p + LOST) != 0 { return GONE; }
            bytes += 20;
            p = get(p + MIP);
        }
        let hr = span(h, at, ready, bytes, false);
        if hr != OK { return hr; }
        let mut grant = at;
        p = first;
        let mut needed = OK;
        while p != 0 {
            if input(grant, 0) != get(p) || input(grant, 1) != get(extra(h, p) + 1)
                || address(input(grant, 2), input(grant, 3)) != pair(p + BASE) { return BAD; }
            if input(grant, 4) < get(p + LENGTH) && needed == OK {
                needed = NEED_BYTES | get(p + LENGTH);
            }
            grant += 20;
            p = get(p + MIP);
        }
        needed
    }

    #[no_mangle]
    pub unsafe extern "C" fn load_granted7(
        d: u32, id: u32, dst: u32, src: u32, keep: u32,
        pl: u32, ph: u32, pr: u32, rl: u32, rh: u32, rr: u32,
        sl: u32, sh: u32, sr: u32, dl: u32, dh: u32, dr: u32,
    ) -> u32 {
        if !super::valid(d) { return WRONG_LAYOUT; }
        let h = super::linked7(d);
        if h == 0 || super::device7(d, id) == 0 { return BAD; }
        let a = grants(h, src, address(sl, sh), sr);
        let b = grants(h, dst, address(dl, dh), dr);
        if a == BAD || b == BAD { return BAD; }
        if a != OK { return a; }
        if b != OK { return b; }
        super::load7(d, id, dst, src, keep, pl, ph, pr, rl, rh, rr)
    }

    pub(super) unsafe fn load(
        h: u32, dst: u32, src: u32, point: u64, rect: u64, keep: bool, commit: bool,
    ) -> u32 {
        let first = surface(h, src);
        let top = surface(h, dst);
        if first == 0 || top == 0 { return BAD; }
        let mut a = first;
        let mut b = top;
        let mut left = if rect == 0 { 0 } else { input(rect, 0) };
        let mut y0 = if rect == 0 { 0 } else { input(rect, 1) };
        let mut right = if rect == 0 { get(a + W) } else { input(rect, 2) };
        let mut bottom = if rect == 0 { get(a + H) } else { input(rect, 3) };
        let mut x = if point == 0 { 0 } else { input(point, 0) };
        let mut y = if point == 0 { 0 } else { input(point, 1) };
        if left >= right || right > get(a + W) || y0 >= bottom || bottom > get(a + H)
            || (x | y) > MAX_ID
            || get(a + BITS).div_ceil(8) != get(b + BITS).div_ceil(8) { return BAD; }
        let mut started = false;
        while b != 0 {
            if a == 0 { return BAD; }
            if !started && get(a + W) <= get(b + W) {
                if get(a + W) != get(b + W) || get(a + H) != get(b + H)
                    || x + (right - left) > get(b + W) || y + (bottom - y0) > get(b + H) {
                    return BAD;
                }
                started = true;
            }
            if started {
                if get(a + LOST) | get(b + LOST) != 0 { return GONE; }
                if get(a + LOCKS) | get(b + LOCKS) | get(a + DC) | get(b + DC) != 0 {
                    return BUSY;
                }
                // Load uses ceil(bitCount / 8), including zero for FourCC. A zero-byte
                // copy still changes uniqueness. Never run a packed row past its pitch.
                let bytes = get(a + BITS).div_ceil(8);
                if bytes != get(b + BITS).div_ceil(8) || (bytes != 0 &&
                    (blocks(a) != 0 || blocks(b) != 0
                        || right.min(get(a + W)) * bytes > (get(a + PITCH) as i32).unsigned_abs()
                        || x.saturating_add(right - left).min(get(b + W)) * bytes
                            > (get(b + PITCH) as i32).unsigned_abs())) { return BAD; }
                if a != b && overlaps(pair(a + BASE), get(a + LENGTH),
                    pair(b + BASE), get(b + LENGTH)) { return BAD; }
                if commit {
                    let cols = right.min(get(a + W)).saturating_sub(left)
                        .min(get(b + W).saturating_sub(x));
                    let rows = bottom.min(get(a + H)).saturating_sub(y0)
                        .min(get(b + H).saturating_sub(y));
                    if cols != 0 && bytes != 0 {
                        for i in 0..rows {
                            copy(pixel_address(a, left, y0 + i, bytes) as *const u8,
                                pixel_address(b, x, y + i, bytes) as *mut u8,
                                (cols * bytes) as usize);
                        }
                    }
                    change(b, false);
                }
                b = get(b + MIP);
            }
            a = get(a + MIP);
            left >>= 1;
            y0 >>= 1;
            right = right.div_ceil(2);
            bottom = bottom.div_ceil(2);
            x >>= 1;
            y >>= 1;
        }
        if commit {
            let from = get(first + PAL);
            let to = get(top + PAL);
            if from != 0 && to != 0 {
                let n = palette_size(get(from + CAPS)).min(palette_size(get(to + CAPS)));
                for i in 0..n { entry(to, i, get(from + ENTRIES + i)); }
            }
            let missing = get(first + KEYS) & 4 == 0;
            if !keep || !missing { key(top, 8, missing, get(first + VALUES + 2), 0); }
        }
        OK
    }

    unsafe fn footer(h: u32) -> u32 { h + FOOT }

    unsafe fn extra_at(h: u32, index: u32) -> u32 {
        get(h + PIECES + index / PIECE) + PIECE * ROW + index % PIECE * 2
    }

    unsafe fn extra(h: u32, p: u32) -> u32 { extra_at(h, get(p) % LIMIT) }

    unsafe fn device_free(d: u32, at: u64, size: u32) -> bool {
        d == 0 || (!overlaps(at, size, d as u64 * 4, get(d + super::WORDS) * 4)
            && super::local_free(d, at, at + size as u64))
    }

    pub(super) unsafe fn free(h: u32, at: u64, past: u64) -> bool {
        if !apart(h, at, (past - at).min(u32::MAX as u64) as u32) { return false; }
        for i in 0..get(h + USED) {
            let p = row(h, i);
            if get(p + KIND) == SURFACE && at < pair(p + PAST) && past > pair(p + BASE) {
                return false;
            }
        }
        true
    }

    pub(super) unsafe fn paired(d: u32, h: u32) -> bool {
        valid(h) && get(footer(h)) == d
    }

    unsafe fn same_mapping(d: u32, h: u32) -> bool {
        if get(h + WIDTH) != super::guest_width(d) { return false; }
        let root = super::objects(d);
        for i in 0..6 {
            if get(h + HOST + i) != get(root + super::HOST_START + i) { return false; }
        }
        true
    }

    // Both placements remain live until the process closes. Neither copies the other's rows.
    #[no_mangle]
    pub unsafe extern "C" fn join7(d: u32, h: u32) -> u32 {
        if !super::local_device(d) || !valid(h) { return WRONG_LAYOUT; }
        let root = super::objects(d);
        if get(root + super::DRAW_LINK) != 0 || get(footer(h)) != 0
            || get(h + COUNT) > JOINED || !same_mapping(d, h)
            || !device_free(d, h as u64 * 4, get(h + SIZE)) { return BAD; }
        for i in 0..get(h + USED) {
            let p = row(h, i);
            if get(p + KIND) == SURFACE && !device_free(d, pair(p + BASE), get(p + LENGTH)) {
                return BAD;
            }
        }
        put(root + super::DRAW_LINK, h);
        put(footer(h), d);
        OK
    }

    unsafe fn valid(h: u32) -> bool { fits(h, HEADER) && get(h) == MAGIC }

    /// Whether the table is as its own calls leave it: every row, count and link. A test's, as it
    /// goes over each object for each.
    #[no_mangle]
    pub unsafe extern "C" fn dd_whole(h: u32) -> u32 { whole(h) as u32 }

    unsafe fn whole(h: u32) -> bool {
        if !valid(h) { return false; }
        let (size, count) = (get(h + SIZE), get(h + COUNT));
        if count == 0 || count % PIECE != 0 || count > LIMIT || !fits(h, size / 4)
            || (0..count / PIECE).any(|i| !fits(row(h, i * PIECE), PIECE_WORDS))
            || get(h + USED) > count
            || !valid_guest(h, size, get(h + WIDTH), pair(h + HOST), pair(h + GUEST),
                pair(h + RANGE)) { return false; }
        let d = get(footer(h));
        if d != 0 && (!super::local_device(d) || get(super::objects(d) + super::DRAW_LINK) != h
            || get(h + COUNT) > JOINED || !same_mapping(d, h)
            || !device_free(d, h as u64 * 4, size)) {
            return false;
        }
        let mut chains = 0;
        let mut surfaces = 0u32;
        for i in 0..get(h + USED) {
            let p = row(h, i);
            let kind = get(p + KIND);
            if kind == 0 {
                if get(p) != 0 { return false; }
                continue;
            }
            if kind == LEFT || kind == MORE { continue; }
            if get(p) < LIMIT || get(p) % LIMIT != i || get(p) / LIMIT > MAX_ID / LIMIT
                || (kind != ROOT && get(p + REFS) == 0) || get(p + REFS) > 0x7fff_ffff
                || !version(get(p + VERSION)) { return false; }
            if kind == SURFACE || kind == ROOT {
                let mut refs = 0u64;
                if get(p + PINS) > get(pin_cell(p)) { return false; }
                for g in 1..=7 { refs += get(p + COUNTS + g) as u64; }
                if refs != get(p + REFS) as u64 { return false; }
            }
            if kind == ROOT {
                if !dimensions(get(p + W), get(p + H)) || !matches!(get(p + MODE), 8 | 16 | 32)
                    || get(p + CHILDREN) > get(h + USED) || get(p + LEVEL) > 1
                    || get(p + INACTIVE) > 1 || get(p + EXCLUSIVE) > 1 || get(p + OPTIONS) > 3
                    || !dimensions(get(p + NATIVE_W), get(p + NATIVE_H)) { return false; }
                let mut children = 0;
                for j in 0..get(h + USED) {
                    let q = row(h, j);
                    if get(q + OWNER) == p && matches!(get(q + KIND), SURFACE | PALETTE) {
                        children += 1;
                    }
                }
                if children != get(p + CHILDREN) { return false; }
                continue;
            }
            if kind == CLIP {
                if get(p + LISTED) > 1 || get(p + CHANGED) > 1
                    || get(p + WINDOW_SET) > 1
                    || (get(p + LISTED) == 0 && get(p + RECT_COUNT) != 0) { return false; }
                continue;
            }
            if !link(h, get(p + OWNER), ROOT) { return false; }
            if kind == PALETTE { continue; }
            if kind != SURFACE || !geometry(h, p) || get(p + LOCKS) > 16 || get(p + LOST) > 1
                || get(p + LINK) > 2 || get(p + KEYS) > 15 || get(p + LAST) > 15
                || get(p + VIA) > 7 || get(p + HELD) > 7 || get(p + DEPTH_VIA) > 7
                || get(p + DEPTH_HELD) > 7 || get(p + IMPLICIT) > 1 || get(p + PF) != 32
                || get(p + LEVELS) > 32 || get(p + GAMMA_SET) > 1
                || get(p + KEYS) & !get(p + LAST) != 0 { return false; }
            for field in PAL..=CLIPPER {
                let q = get(p + field);
                if q != 0 && !link(h, q, PALETTE + field - PAL) { return false; }
            }
            for field in MIP..=NEXT {
                if field == DEPTH_VIA || field == DEPTH_HELD { continue; }
                let q = get(p + field);
                if q == 0 { continue; }
                if !link(h, q, SURFACE) || q == p || get(q + OWNER) != get(p + OWNER)
                    || (field == NEXT && get(q + PREV) != p)
                    || (field == PREV && get(q + NEXT) != p)
                    || (field <= SIBLING && (get(q + ORDER) <= get(p + ORDER) || get(q + IMPLICIT) != 1)) {
                    return false;
                }
            }
            // Reciprocal links make chains disjoint. A cycle has no head to count it from.
            surfaces += 1;
            if get(p + PREV) == 0 {
                let mut q = p;
                while q != 0 {
                    chains += 1;
                    if chains > get(h + USED) || !link(h, q, SURFACE) { return false; }
                    q = get(q + NEXT);
                }
            }
        }
        chains == surfaces
    }

    unsafe fn present(p: u32) {
        if get(p + CAPS) & (PRIMARY | VISIBLE) == PRIMARY | VISIBLE {
            put(p + SHOWS, get(p + SHOWS).wrapping_add(1));
        }
    }

    unsafe fn change(p: u32, written: bool) {
        put(p + UNIQUE, get(p + UNIQUE).wrapping_add(1));
        if written { put(p + DIRTY, get(p + DIRTY).wrapping_add(1)); }
    }

    unsafe fn owner_full(root: u32, v: u32) -> bool {
        v >= 4 && get(root + REFS) == 0x7fff_ffff
    }

    unsafe fn child(root: u32, v: u32) {
        put(root + CHILDREN, get(root + CHILDREN) + 1);
        if v >= 4 {
            put(root + COUNTS + v, get(root + COUNTS + v) + 1);
            put(root + REFS, get(root + REFS) + 1);
        }
    }

    unsafe fn inactive(root: u32) -> bool {
        get(root + EXCLUSIVE) != 0 && get(root + INACTIVE) != 0
    }

    unsafe fn can_lose(p: u32) -> bool {
        get(p + CAPS) & SYSTEM == 0 && get(p + CAPS2) & MANAGED == 0
    }

    unsafe fn restore(p: u32) -> u32 {
        if !can_lose(p) { return OK; }
        let root = get(p + OWNER);
        if inactive(root) || (get(p + MODE_BITS) != 0 && (get(p + W) != get(root + W)
            || get(p + H) != get(root + H) || get(p + MODE_BITS) != get(root + MODE))) {
            return WRONG_MODE;
        }
        put(p + LOST, 0);
        OK
    }

    #[no_mangle]
    pub unsafe extern "C" fn dd_root(
        h: u32, id: u32, op: u32, a: u32, b: u32, c: u32, d: u32, lo: u32, hi: u32, ready: u32,
    ) -> u32 {
        if !valid(h) { return WRONG_LAYOUT; }
        let out = address(lo, hi);
        if op == 0 {
            if id != 0 || !version(a) || !dimensions(b, c) || d > 3 { return BAD; }
            let hr = span(h, out, ready, 4, false);
            if hr != OK { return hr; }
            if !room(h, 1) { return short(h, 1); }
            let root = make(h, ROOT, 0, a);
            put(root + W, b);
            put(root + H, c);
            put(root + NATIVE_W, b);
            put(root + NATIVE_H, c);
            put(root + MODE, 32);
            put(root + OPTIONS, d);
            output(out, 0, get(root));
            return OK;
        }
        let r = find(h, id, ROOT);
        if r == 0 { return BAD; }
        let lose;
        match op {
            1 => {
                let exclusive = (a >> 4) & 1;
                lose = (exclusive == 1 && get(r + EXCLUSIVE) == 0)
                    || (a & 17 == 0 && get(r + EXCLUSIVE) == 1 && b != 0);
                if exclusive == 0 || get(r + EXCLUSIVE) == 0 { put(r + INACTIVE, 0); }
                put(r + EXCLUSIVE, exclusive);
                put(r + LEVEL, 1);
            }
            2 | 3 => {
                let w = if op == 2 { a } else { get(r + NATIVE_W) };
                let height = if op == 2 { b } else { get(r + NATIVE_H) };
                let bits = if op == 2 { c } else { 32 };
                if w == 0 || height == 0 { return OK; }
                if !matches!(bits, 8 | 16 | 32) { return DD + 120; }
                if !dimensions(w, height) { return BAD; }
                lose = w != get(r + W) || height != get(r + H) || bits != get(r + MODE);
                put(r + W, w);
                put(r + H, height);
                put(r + MODE, bits);
            }
            4 => {
                if a > 1 { return BAD; }
                put(r + INACTIVE, a);
                lose = b == 0 && inactive(r);
            }
            5 => {
                if inactive(r) { return WRONG_MODE; }
                lose = false;
            }
            6 | 7 => {
                let hr = span(h, out, ready, if op == 6 { 32 } else { 4 }, false);
                if hr != OK { return hr; }
                let after = if op == 7 { find(h, a, SURFACE) } else { 0 };
                let order = if after == 0 { 0 } else { get(after + ORDER) };
                let mut count = 0;
                let mut primary = 0;
                let mut bytes = 0u64;
                let mut found = 0;
                for i in 0..get(h + USED) {
                    let p = row(h, i);
                    if get(p + KIND) != SURFACE || get(p + OWNER) != r { continue; }
                    count += 1;
                    if get(p + CAPS) & PRIMARY != 0 && (primary == 0 || get(p + ORDER) < get(primary + ORDER)) {
                        primary = p;
                    }
                    if get(p + CAPS) & VIDEO != 0 {
                        bytes += (get(p + PITCH) as i32).unsigned_abs() as u64 * get(p + H) as u64;
                    }
                    if get(p + ORDER) > order && (found == 0 || get(p + ORDER) < get(found + ORDER)) {
                        found = p;
                    }
                }
                if op == 7 {
                    if found == 0 { return DD + 255; }
                    output(out, 0, get(found));
                } else {
                    output(out, 0, count);
                    output(out, 1, number(primary));
                    pointer(out + 8, bytes, 8);
                    output(out, 4, get(r + W));
                    output(out, 5, get(r + H));
                    output(out, 6, get(r + MODE));
                    output(out, 7, get(r + REFS));
                }
                return OK;
            }
            _ => return UNSUPPORTED,
        }
        let mut hr = OK;
        if lose || op == 5 {
            for i in 0..get(h + USED) {
                let p = row(h, i);
                if get(p + KIND) == SURFACE && get(p + OWNER) == r && can_lose(p) {
                    if lose {
                        storage_changed(h, p);
                        put(p + LOST, 1);
                    } else { hr |= restore(p); }
                }
            }
        }
        hr
    }

    fn caps_ok(c: u32, c2: u32, flags: u32, backs: u32, v: u32, exclusive: bool) -> u32 {
        if c & (SYSTEM | VIDEO) == SYSTEM | VIDEO || (c & 0x10000 != 0 && c2 & 16 == 0)
            || (c2 & MANAGED != 0 && c & (SYSTEM | VIDEO | TEXTURE) != TEXTURE) {
            return INVALID_CAPS;
        }
        if (c2 & CUBE != 0) != (c2 & FACES != 0) {
            return if c2 & CUBE != 0 { BAD } else { INVALID_CAPS };
        }
        if c & FLIP != 0 || flags & 32 != 0 {
            if c & (FLIP | COMPLEX | FRONT | BACK) != FLIP | COMPLEX || flags & 32 == 0
                || backs == 0 { return INVALID_CAPS; }
        } else if c & (COMPLEX | MIPMAP) == COMPLEX && c2 & CUBE == 0 {
            return INVALID_CAPS;
        }
        if c & MIPMAP != 0 && (c & TEXTURE == 0 || (flags & 0x20000 != 0 && c & COMPLEX == 0)) {
            return INVALID_CAPS;
        }
        if c & PRIMARY != 0 {
            if c & (TEXTURE | BACK) != 0 || (v != 1 && c & FRONT != 0) { return INVALID_CAPS; }
            if c & FLIP != 0 && !exclusive { return DD + 225; }
        } else if c & BACK != 0 && v != 1 { return INVALID_CAPS; }
        if c & 128 != 0 { DD + 260 } else { OK }
    }

    fn desc_size(width: u32, newer: bool) -> u32 {
        108 + (width - 4) * 3 + if newer { 16 } else { 0 }
    }

    fn format_offset(width: u32) -> u32 { 18 + (width - 4) / 2 }

    unsafe fn default_format(p: u32, bits: u32, depth: bool) {
        clear(p, 8);
        put(p, 32);
        put(p + 3, if depth && bits == 24 { 32 } else { bits });
        if depth {
            put(p + 1, 0x400);
            put(p + 5, u32::MAX >> (32 - bits));
        } else {
            put(p + 1, if bits == 8 { 0x60 } else { 0x40 });
            if bits != 8 {
                put(p + 4, if bits == 16 { 0xf800 } else { 0xff0000 });
                put(p + 5, if bits == 16 { 0x7e0 } else { 0xff00 });
                put(p + 6, if bits == 16 { 31 } else { 255 });
            }
        }
    }

    unsafe fn load_format(p: u32, at: u64, f: u32) {
        put(p + PF, 32);
        for j in 1..8 { put(p + PF + j, input(at, f + j)); }
    }

    unsafe fn user_pointer(at: u64, width: u32) -> u64 {
        if width == 4 { input(at, 9) as u64 } else { address(input(at, 10), input(at, 11)) }
    }

    unsafe fn assign(p: u32, base: u64, length: u32, user: u32) {
        let past = base + length as u64;
        put(p + BASE, base as u32);
        put(p + BASE + 1, (base >> 32) as u32);
        put(p + PAST, past as u32);
        put(p + PAST + 1, (past >> 32) as u32);
        put(p + LENGTH, length);
        put(p + USER, user);
        place(p, base);
    }

    unsafe fn place(p: u32, at: u64) {
        put(p + PLACE, at as u32);
        put(p + PLACE + 1, (at >> 32) as u32);
    }

    unsafe fn origin(p: u32) -> u64 { pair(p + BASE) + first_row(p) }

    /// Where the first row is from the lowest byte: at the other end where the pitch is negative.
    unsafe fn first_row(p: u32) -> u64 {
        let pitch = get(p + PITCH) as i32;
        if pitch < 0 { (get(p + H) - 1) as u64 * pitch.unsigned_abs() as u64 } else { 0 }
    }

    unsafe fn key(p: u32, which: u32, remove: bool, low: u32, high: u32) -> u32 {
        if get(p + VERSION) == 7 && get(p + CAPS2) & SUB != 0 { return DD + 603; }
        let bit = which & !1;
        if !matches!(bit, 2 | 4 | 8 | 16) { return BAD; }
        let index = bit.trailing_zeros() - 1;
        let mask = bit >> 1;
        if remove {
            put(p + KEYS, get(p + KEYS) & !mask);
        } else {
            // The older destination-key path remembers even a refused colour space.
            put(p + LAST, get(p + LAST) | mask);
            put(p + HISTORY + index, low);
            if which & 1 != 0 && low != high { return DD + 220; }
            put(p + KEYS, get(p + KEYS) | mask);
            put(p + VALUES + index, low);
        }
        OK
    }

    #[no_mangle]
    pub unsafe extern "C" fn dd_create(
        h: u32, owner: u32, v: u32, outer: u32, unsupported_format: u32,
        dl: u32, dh: u32, readable: u32, bl: u32, bh: u32, resident: u32,
        ol: u32, oh: u32, writable: u32,
    ) -> u32 {
        if !valid(h) { return WRONG_LAYOUT; }
        let root = find(h, owner, ROOT);
        if root == 0 || !version(v) || unsupported_format > 1 { return BAD; }
        if outer != 0 { return AGGREGATE; }
        if get(root + LEVEL) == 0 { return DD + 212; }
        let at = address(dl, dh);
        let out = address(ol, oh);
        let base = address(bl, bh);
        let width = get(h + WIDTH);
        let size = desc_size(width, v >= 4);
        let a = span(h, at, readable, size, false);
        let b = span(h, out, writable, 4, false);
        if a == BAD || b == BAD || overlaps(at, size, out, 4) { return BAD; }
        if a != OK { return a; }
        if input(at, 0) != size { return BAD; }
        let f = format_offset(width);
        let flags = input(at, 1);
        let mut c = input(at, f + 8);
        let c2 = if v >= 4 { input(at, f + 9) } else { 0 };
        let count = input(at, 5);
        let m = input(at, 6);
        let named = flags & 0x1000 != 0;
        if get(root + OPTIONS) & 1 != 0 {
            if c & Z != 0 && (flags & 64 != 0 || (named && input(at, f + 1) & 0x400 != 0)) {
                let z = if flags & 64 != 0 { m } else { input(at, f + 3) };
                if !matches!(z, 16 | 32) { return FORMAT; }
            }
            if c & (SYSTEM | VIDEO | PRIMARY) == 0 { c |= SYSTEM; }
        }
        if unsupported_format != 0 && named && c & TEXTURE != 0 {
            if c & VIDEO != 0 { return FORMAT; }
            if c2 & MANAGED == 0 { c |= SYSTEM; }
        }
        let hr = caps_ok(c, c2, flags, count, v, get(root + EXCLUSIVE) != 0);
        if hr != OK { return hr; }
        let primary = c & PRIMARY != 0;
        let w = if primary { get(root + W) } else { input(at, 3) };
        let height = if primary { get(root + H) } else { input(at, 2) };
        if (!primary && flags & 6 != 6) || !dimensions(w, height) { return BAD; }
        if (flags & 0x4000 != 0 && input(at, f - 6) != input(at, f - 5))
            || (flags & 0x10000 != 0 && input(at, f - 2) != input(at, f - 1)) {
            return DD + 220;
        }
        let depth = c & Z != 0 && flags & 0x1040 == 64;
        if depth && !matches!(m, 16 | 24 | 32) { return if m == 0 { BAD } else { FORMAT }; }
        let given = named && !primary;
        let bits = if depth { if m == 24 { 32 } else { m } }
            else if given { input(at, f + 3) } else { get(root + MODE) };
        let block = if given { block(input(at, f + 1), input(at, f + 2)) } else { 0 };
        let mut levels = 0;
        if c & MIPMAP != 0 {
            let side = if v == 7 { w.max(height) } else { w.min(height) };
            let full = 32 - side.leading_zeros();
            levels = if c & COMPLEX == 0 { 1 } else if flags & 0x20000 == 0 { full } else { m };
            if levels == 0 || levels > full { return BAD; }
        }
        if block == 1 || bits > 32 { return FORMAT; }
        if block != 0 && (w | height) & 3 != 0 { return BAD; }
        if c & 0x4000000 != 0 && c & TEXTURE == 0 { return INVALID_CAPS; }
        let user = flags & 0x800 != 0;
        let given_pitch = input(at, 4);
        let pitch = given_pitch as i32;
        let row_bytes = line(w, bits, block);
        if user {
            if c & (VIDEO | COMPLEX) != 0 { return INVALID_CAPS; }
            if v < 4 || user_pointer(at, width) == 0 { return BAD; }
            if block != 0 {
                let sized = flags & 0x80000 != 0
                    && given_pitch as u64 >= row_bytes as u64 * height.div_ceil(4) as u64;
                if if v == 7 { flags & 8 != 0 || !sized } else { flags & 8 == 0 && !sized } {
                    return BAD;
                }
            } else if flags & 8 == 0 || given_pitch & 3 != 0 || pitch.unsigned_abs() < row_bytes
                || !pitch_allowed(root, pitch) { return BAD; }
        }
        if width == 8 && v == 7 && c & TEXTURE != 0 { return 0x8000_4002; }
        if c2 & MANAGED != 0 { c |= SYSTEM; }
        if c & SYSTEM == 0 { c |= VIDEO | 0x1000_0000; }
        if primary { c |= VISIBLE; }
        if c & FLIP != 0 { c |= FRONT; }
        let backs = if c & FLIP == 0 { 0 } else { count };
        let faces = (c2 & FACES).count_ones().max(1);
        let chain = levels.max(1);
        let tops = faces * chain;
        if backs > LIMIT || owner_full(root, v) { return FULL; }
        if !room(h, tops + backs) { return short(h, tops + backs); }
        let align = if width == 8 && c & SYSTEM != 0 { 3 } else { 7 };
        let apart = get(h + APART) != 0;
        let mut front = 0;
        let mut previous = 0;
        let mut face_tail = 0;
        // The first pass prices the entire creation. Only the second takes numbers or links.
        for pass in 0..2 {
            let mut total = 0u64;
            let mut mask = c2 & FACES;
            for i in 0..tops + backs {
                let back = i >= tops;
                let level = if back { 0 } else { i % chain };
                let x = (w >> level).max(1);
                let y = (height >> level).max(1);
                let row = line(x, bits, block);
                let provided = user && i == 0;
                let stride = if block != 0 { row } else if provided { given_pitch }
                    else { (row + align) & !align };
                let rows = if provided && block != 0 { y.div_ceil(4) } else { y };
                let len = (stride as i32).unsigned_abs() as u64 * rows as u64;
                if pass != 0 {
                    let p = make(h, SURFACE, root, v);
                    let from = if !apart { base + total }
                        else if provided { user_pointer(at, width) } else { 0 };
                    assign(p, from, len as u32, provided as u32);
                    put(p + W, x);
                    put(p + H, y);
                    put(p + PITCH, stride);
                    put(p + IMPLICIT, (i != 0) as u32);
                    put(p + UNIQUE, 1);
                    if given { load_format(p, at, f); }
                    else { default_format(p + PF, if depth { m } else { bits }, depth); }
                    if primary && (i == 0 || back) { put(p + MODE_BITS, bits); }
                    if back {
                        let caps = c & !(PRIMARY | VISIBLE | FRONT);
                        put(p + CAPS, if i == tops { caps | BACK } else { caps });
                        put(p + CAPS2, c2);
                        if i == tops { previous = front; }
                        put(previous + NEXT, p);
                        put(previous + LINK, 1);
                        put(p + PREV, previous);
                    } else {
                        put(p + CAPS, c);
                        put(p + CAPS2, (c2 & !FACES) | (mask & mask.wrapping_neg())
                            | if level > 0 { SUB } else { 0 });
                        put(p + LEVELS, levels - level);
                        if i == 0 {
                            front = p;
                            face_tail = p + FACE;
                            put(p + BACKS, backs);
                        } else if level == 0 {
                            put(face_tail, p);
                            face_tail = p + SIBLING;
                        } else {
                            put(previous + MIP, p);
                            put(p + ABOVE, previous);
                        }
                        if level + 1 == chain { mask &= mask.wrapping_sub(1); }
                    }
                    previous = p;
                }
                total += len;
                if total > MAX_SPAN as u64 { return FULL; }
            }
            if pass == 0 {
                let length = total as u32;
                if b != OK { return b; }
                // The program's memory is where its descriptor says, and the rest is not given yet.
                if apart { continue; }
                if base == 0 { return NEED_BYTES | length; }
                let hr = span(h, base, resident, length, user && tops == 1);
                if hr == BAD || overlaps(at, size, base, length) || overlaps(out, 4, base, length) {
                    return BAD;
                }
                if user {
                    let ptr = guest(h, base, length);
                    let offset = if block == 0 && pitch < 0 {
                        (height - 1) as u64 * pitch.unsigned_abs() as u64
                    } else { 0 };
                    if ptr == 0 || user_pointer(at, width) != ptr + offset { return BAD; }
                }
                if hr != OK { return hr; }
            }
        }
        child(root, v);
        put(root + CHILDREN, get(root + CHILDREN) + tops + backs - 1);
        if flags & 0x4000 != 0 { key(front, 2, false, input(at, f - 6), 0); }
        if flags & 0x10000 != 0 { key(front, 8, false, input(at, f - 2), 0); }
        output(out, 0, get(front));
        OK
    }

    unsafe fn group(p: u32, via: u32) -> u32 {
        if via != 0 { return via; }
        let v = get(p + VERSION);
        if v == 2 && get(p + KIND) == SURFACE { 1 } else { v }
    }

    unsafe fn ref_cell(p: u32, via: u32) -> u32 {
        if get(p + KIND) <= SURFACE { p + COUNTS + group(p, via) } else { p + REFS }
    }

    unsafe fn pin_cell(p: u32) -> u32 {
        ref_cell(p, if get(p + KIND) == ROOT { 7 } else { 0 })
    }

    unsafe fn retain(p: u32, via: u32) -> u32 {
        let cell = ref_cell(p, via);
        let count = get(cell) + 1;
        if cell != p + REFS { put(p + REFS, get(p + REFS) + 1); }
        put(cell, count);
        count
    }

    unsafe fn release(p: u32, via: u32) -> u32 {
        if p == 0 || get(p + REFS) == 0 { return 0; }
        let cell = ref_cell(p, via);
        if get(cell) == 0 { return 0; }
        if get(p + KIND) <= SURFACE && cell == pin_cell(p)
            && get(cell) <= get(p + PINS) { return get(cell); }
        let count = get(cell) - 1;
        if cell != p + REFS { put(p + REFS, get(p + REFS) - 1); }
        put(cell, count);
        count
    }

    unsafe fn head(mut p: u32) -> u32 {
        while get(p + PREV) != 0 { p = get(p + PREV); }
        p
    }

    unsafe fn back_count(p: u32) -> u32 {
        if get(p + BACKS) == 0 || get(p + PREV) != 0 { return get(p + BACKS); }
        let mut count = 0;
        let mut q = get(p + NEXT);
        while q != 0 {
            count += 1;
            q = get(q + NEXT);
        }
        count
    }

    unsafe fn successor(p: u32, q: u32, via: u32, held: u32, link: u32) {
        put(p + NEXT, q);
        put(p + VIA, via);
        put(p + HELD, held);
        put(p + LINK, link);
        if q != 0 { put(q + PREV, p); }
    }

    unsafe fn leave(p: u32) {
        if get(p + NEXT) == 0 && get(p + PREV) == 0 {
            put(p + CAPS, get(p + CAPS) & !(get(p + GIVEN) | FRONT | FLIP));
            put(p + GIVEN, 0);
        }
    }

    unsafe fn restyle(p: u32) {
        let mut q = head(p);
        if get(q + NEXT) == 0 { leave(q); return; }
        let front = get(q + CAPS) & !get(q + GIVEN) & BACK == 0;
        let mut i = 0;
        while q != 0 {
            let mine = get(q + CAPS) & !get(q + GIVEN);
            let add = FLIP | if front && i == 0 { FRONT } else if front && i == 1 { BACK }
                else { 0 };
            put(q + GIVEN, add & !mine);
            put(q + CAPS, mine | add);
            q = get(q + NEXT);
            i += 1;
        }
    }

    unsafe fn drop_binding(p: u32, field: u32) {
        let old = get(p + field);
        if old != 0 {
            if field == PAL && get(p + CAPS) & PRIMARY != 0 {
                put(old + CAPS, get(old + CAPS) & !16);
            }
            put(p + field, 0);
            release(old, 0);
        }
    }

    // Drain zero-count rows iteratively. A face or mip dies with its top even if enumeration
    // left a count on it. A back buffer with a separate reference survives.
    unsafe fn orphan(p: u32) {
        let pins = get(p + PINS);
        clear(p + COUNTS + 1, 7);
        put(pin_cell(p), pins);
        put(p + REFS, pins);
    }

    unsafe fn collect(h: u32) {
        loop {
            let mut changed = false;
            for i in 0..get(h + USED) {
                let p = row(h, i);
                let kind = get(p + KIND);
                if kind == 0 || kind == LEFT || kind == MORE || get(p + REFS) != 0 || (kind == ROOT && get(p + CHILDREN) != 0) {
                    continue;
                }
                if kind == SURFACE {
                    drop_binding(p, PAL);
                    drop_binding(p, CLIPPER);
                    let next = get(p + NEXT);
                    if next != 0 {
                        put(next + PREV, 0);
                        if get(p + LINK) != 2 { release(next, get(p + HELD)); }
                    }
                    let prev = get(p + PREV);
                    if prev != 0 {
                        let reverse = get(prev + LINK) == 2;
                        let held = get(prev + HELD);
                        successor(prev, 0, 0, 0, 0);
                        if reverse { release(prev, held); leave(prev); }
                    }
                    release(get(p + DEPTH), get(p + DEPTH_HELD));
                    let level = get(p + MIP);
                    if level != 0 { orphan(level); }
                    let mut q = get(p + FACE);
                    while q != 0 {
                        orphan(q);
                        q = get(q + SIBLING);
                    }
                }
                if kind == CLIP { shorten(p); }
                if kind == SURFACE || kind == PALETTE {
                    let root = get(p + OWNER);
                    let v = get(p + VERSION);
                    if v >= 4 && (kind == PALETTE || get(p + IMPLICIT) == 0) {
                        release(root, v);
                    }
                    put(root + CHILDREN, get(root + CHILDREN).saturating_sub(1));
                }
                // Extra Releases can consume an association's last reference.
                for j in 0..get(h + USED) {
                    let q = row(h, j);
                    if get(q + KIND) != SURFACE { continue; }
                    if kind == SURFACE {
                        if get(q + DEPTH) == p { put(q + DEPTH, 0); }
                        if get(q + MIP) == p { put(q + MIP, 0); }
                        if get(q + FACE) == p { put(q + FACE, get(p + SIBLING)); }
                        if get(q + SIBLING) == p { put(q + SIBLING, get(p + SIBLING)); }
                    } else if kind == PALETTE && get(q + PAL) == p { put(q + PAL, 0); }
                    else if kind == CLIP && get(q + CLIPPER) == p { put(q + CLIPPER, 0); }
                }
                if get(h + APART) != 0 {
                    let last = get(h + LEFT_LAST);
                    put(if last == 0 { h + LEFT_FIRST } else { last + AFTER }, p);
                    put(h + LEFT_LAST, p);
                    put(p + KIND, LEFT);
                } else { clear(p, ROW); }
                changed = true;
            }
            if !changed { break; }
        }
    }

    /// The number of what has gone and is not spoken of yet, its row as it was; with `heard`, the
    /// first of them is forgotten before. 0 where there is none.
    #[no_mangle]
    pub unsafe extern "C" fn dd_left(h: u32, heard: u32) -> u32 {
        let p = get(h + LEFT_FIRST);
        if heard == 0 || p == 0 { return number(p); }
        let next = get(p + AFTER);
        put(h + LEFT_FIRST, next);
        if next == 0 { put(h + LEFT_LAST, 0); }
        clear(p, ROW);
        number(next)
    }

    /// The number of the object a surface's row names by its field: a chain's next, a palette.
    #[no_mangle]
    pub unsafe extern "C" fn dd_named(h: u32, id: u32, field: u32) -> u32 {
        let p = find(h, id, SURFACE);
        if p == 0 || !(matches!(field, PAL | CLIPPER | ABOVE) || (MIP..=NEXT).contains(&field)) {
            return 0;
        }
        number(get(p + field))
    }

    /// Gives a surface its memory, `what` 0, by the program's address; or says where its pixels
    /// lie while a blit is made, `what` 1. For a table whose surfaces lie apart.
    #[no_mangle]
    pub unsafe extern "C" fn dd_place(h: u32, id: u32, what: u32, lo: u32, hi: u32) -> u32 {
        let p = find(h, id, SURFACE);
        if p == 0 || get(h + APART) == 0 { return BAD; }
        if what == 0 { assign(p, address(lo, hi), get(p + LENGTH), get(p + USER)); }
        else { place(p, address(lo, hi)); }
        OK
    }

    #[no_mangle]
    pub unsafe extern "C" fn dd_ref(h: u32, id: u32, op: u32, via: u32) -> u32 {
        if !valid(h) { return WRONG_LAYOUT; }
        let p = find(h, id, 0);
        if p == 0 || via > 7 || (get(p + KIND) == ROOT && via != 0 && !version(via)) {
            return BAD;
        }
        match op {
            0 => get(ref_cell(p, via)),
            1 => if get(p + REFS) == 0x7fff_ffff { FULL } else { retain(p, via) },
            2 => {
                let left = release(p, via);
                if get(p + REFS) == 0 { collect(h); }
                left
            }
            3 if get(p + KIND) == SURFACE => {
                if get(ref_cell(p, 0)) > get(p + PINS) {
                    release(p, 0);
                    retain(p, via);
                }
                OK
            }
            4 => get(p + REFS),
            _ => BAD,
        }
    }

    fn palette_size(caps: u32) -> u32 {
        if caps & 256 != 0 { 2 } else if caps & 512 != 0 { 4 }
        else if caps & 1 != 0 { 16 } else { 256 }
    }

    unsafe fn entry(p: u32, i: u32, mut value: u32) {
        let caps = get(p + CAPS);
        if palette_size(caps) == 256 && caps & 64 == 0 {
            if i == 0 { value = 0; }
            if i == 255 { value = 0xffffff; }
        }
        put(p + ENTRIES + i, value);
        put(p + PIXELS + i, (value & 255) << 16 | (value & 0xff00) | ((value >> 16) & 255));
    }

    #[no_mangle]
    pub unsafe extern "C" fn dd_palette(
        h: u32, id: u32, op: u32, a: u32, count: u32, v: u32, outer: u32,
        lo: u32, hi: u32, ready: u32, ol: u32, oh: u32, writable: u32,
    ) -> u32 {
        if !valid(h) { return WRONG_LAYOUT; }
        let at = address(lo, hi);
        let out = address(ol, oh);
        if op == 0 {
            if outer != 0 { return AGGREGATE; }
            let root = find(h, id, ROOT);
            if root == 0 || !version(v) { return BAD; }
            if get(root + LEVEL) == 0 { return DD + 212; }
            let n = palette_size(a);
            let bytes = count.min(n) * 4;
            let src = if bytes == 0 { OK } else { span(h, at, ready, bytes, false) };
            let dst = span(h, out, writable, 4, false);
            if dst == BAD || (bytes != 0 && overlaps(at, bytes, out, 4)) { return BAD; }
            if src != OK { return src; }
            if dst != OK { return dst; }
            if owner_full(root, v) { return FULL; }
            if !room(h, 1) { return short(h, 1); }
            let p = make(h, PALETTE, root, v);
            put(p + CAPS, a);
            for i in 0..n { entry(p, i, if i < count { input(at, i) } else { 0 }); }
            child(root, v);
            output(out, 0, get(p));
            return OK;
        }
        let p = find(h, id, PALETTE);
        if p == 0 || op > 4 { return BAD; }
        let size = palette_size(get(p + CAPS));
        if op != 4 && (a > size || count > size - a) { return BAD; }
        let hr = span(h, at, ready, if op == 4 { 4 } else { count * 4 }, false);
        if hr != OK { return hr; }
        if op == 4 { output(at, 0, get(p + CAPS)); }
        else if op == 1 {
            for i in 0..count { entry(p, a + i, input(at, i)); }
            if get(p + CAPS) & 16 != 0 {
                for i in 0..get(h + USED) {
                    let q = row(h, i);
                    if get(q + KIND) == SURFACE && get(q + PAL) == p { present(q); }
                }
            }
        } else if count != 0 {
            answer(at, p + if op == 2 { ENTRIES } else { PIXELS } + a, count);
        }
        OK
    }

    /// Where a clip list's rectangle is, by word.
    unsafe fn clip_rect(clip: u32, i: u32) -> u32 {
        let mut p = clip;
        for _ in 0..i / IN_ROW { p = get(p + ABOVE); }
        p + ENTRIES + i % IN_ROW * 4
    }

    /// Gives back the rows a list had past its clipper's own.
    unsafe fn shorten(clip: u32) {
        let mut p = get(clip + ABOVE);
        put(clip + ABOVE, 0);
        while p != 0 {
            let next = get(p + ABOVE);
            clear(p, ROW);
            p = next;
        }
    }

    #[no_mangle]
    pub unsafe extern "C" fn dd_clip(
        h: u32, id: u32, op: u32, a: u32, lo: u32, hi: u32, ready: u32,
    ) -> u32 {
        if !valid(h) { return WRONG_LAYOUT; }
        let at = address(lo, hi);
        if op == 0 {
            if a != 0 { return AGGREGATE; }
            let hr = span(h, at, ready, 4, false);
            if hr != OK { return hr; }
            if !room(h, 1) { return short(h, 1); }
            output(at, 0, get(make(h, CLIP, 0, 7)));
            return OK;
        }
        let p = find(h, id, CLIP);
        if p == 0 { return BAD; }
        if op == 1 || op == 5 {
            if op == 1 && get(p + WINDOW) != 0 { return DD + 567; }
            if op == 5 && (get(p + WINDOW) == 0 || a > 1) { return BAD; }
            if a > LIMIT * IN_ROW { return FULL; }
            if a != 0 {
                let hr = span(h, at, ready, a * 16, false);
                if hr != OK { return hr; }
            }
            if op == 5 {
                if a != 0 {
                    copy_nonoverlapping(at as *const u8, word(p + WINDOW_AREA).cast(), 16);
                }
                put(p + WINDOW_SET, a);
            } else {
                let more = a.div_ceil(IN_ROW).saturating_sub(1);
                if !room(h, more) { return short(h, more); }
                shorten(p);
                let mut last = p;
                for _ in 0..more {
                    let next = make(h, MORE, 0, 7);
                    put(last + ABOVE, next);
                    last = next;
                }
                for i in (0..a).step_by(IN_ROW as usize) {
                    copy_nonoverlapping((at + i as u64 * 16) as *const u8,
                        word(clip_rect(p, i)).cast(), ((a - i).min(IN_ROW) * 16) as usize);
                }
                put(p + LISTED, (at != 0) as u32);
                put(p + RECT_COUNT, a);
                put(p + CHANGED, 1);
            }
        } else if op == 2 {
            let n = get(p + RECT_COUNT);
            let hr = span(h, at, ready, 8 + n * 16, false);
            if hr != OK { return hr; }
            output(at, 0, get(p + LISTED));
            output(at, 1, n);
            for i in 0..n { answer(at + 8 + i as u64 * 16, clip_rect(p, i), 4); }
        } else if op == 3 {
            let value = get(p + CHANGED);
            put(p + CHANGED, 0);
            return value;
        } else if op == 4 {
            put(p + WINDOW, a);
            put(p + WINDOW_SET, 0);
            put(p + CHANGED, 1);
        } else { return UNSUPPORTED; }
        OK
    }

    unsafe fn bind(h: u32, p: u32, id: u32, field: u32) -> u32 {
        let q = find(h, id, if field == PAL { PALETTE } else { CLIP });
        if id != 0 && q == 0 { return BAD; }
        if field == PAL {
            if get(p + VERSION) == 7 && get(p + CAPS2) & SUB != 0 { return DD + 603; }
            if q != 0 {
                if get(q + OWNER) != get(p + OWNER) { return BAD; }
                if get(q + CAPS) & 1024 != 0 && get(p + CAPS) & TEXTURE == 0 { return DD + 592; }
                if get(p + FLAGS) & PALETTED7 == 0 { return FORMAT; }
            }
        }
        if q != 0 && get(q + REFS) == 0x7fff_ffff { return FULL; }
        if q != 0 { retain(q, 0); }
        drop_binding(p, field);
        put(p + field, q);
        if field == PAL && q != 0 {
            if get(p + CAPS) & PRIMARY != 0 { put(q + CAPS, get(q + CAPS) | 16); }
            present(p);
        }
        collect(h);
        OK
    }

    unsafe fn attach(p: u32, q: u32, via: u32, held: u32) -> u32 {
        let depth = get(q + CAPS) & Z != 0;
        let unequal = get(q + W) != get(p + W) || get(q + H) != get(p + H);
        if p == q || (via == 7 && !depth) || (via != 0 && depth && unequal)
            || (get(p + DEPTH) == q && group(p, get(p + DEPTH_VIA)) != group(p, via)) {
            return DD + 10;
        }
        if get(p + NEXT) == q || get(p + DEPTH) == q
            || (get(q + NEXT) == p && get(p + NEXT) == 0 && get(q + PREV) == 0) {
            return DD + 410;
        }
        if get(q + REFS) == 0x7fff_ffff { return FULL; }
        if depth {
            if get(p + DEPTH) != 0 { return DD + 10; }
            put(p + DEPTH, q);
            put(p + DEPTH_VIA, via);
            put(p + DEPTH_HELD, held);
        } else {
            if get(p + CAPS) & (PRIMARY | SYSTEM) == PRIMARY
                && get(get(p + OWNER) + EXCLUSIVE) == 0 { return DD + 225; }
            if get(q + PREV) != 0 || get(q + NEXT) != 0 || unequal { return DD + 10; }
            let after = get(p + NEXT);
            if get(q + CAPS) & FRONT != 0 && after == 0 && get(p + PREV) == 0 {
                successor(q, p, via, held, 2);
            } else {
                if after != 0 {
                    successor(q, after, get(p + VIA), get(p + HELD), get(p + LINK));
                }
                successor(p, q, via, held, 0);
            }
            restyle(p);
        }
        retain(q, held);
        OK
    }

    unsafe fn detach(p: u32, q: u32, via: u32) -> u32 {
        if get(p + DEPTH) == q {
            let made = get(p + DEPTH_VIA);
            if via != 0 && made != 0 && via != made { return DD + 460; }
            put(p + DEPTH, 0);
            release(q, get(p + DEPTH_HELD));
            return OK;
        }
        if get(p + MIP) == q { return DD + 20; }
        if get(q + NEXT) == p && get(q + LINK) == 2 {
            let held = get(q + HELD);
            successor(q, 0, 0, 0, 0);
            put(p + PREV, 0);
            release(q, held);
            leave(q);
            leave(p);
            return OK;
        }
        if get(p + NEXT) != q {
            if (get(q + NEXT) == p && get(q + LINK) != 1)
                || (get(p + PREV) != 0 && head(p) == q) { return DD + 20; }
            return DD + 460;
        }
        if get(p + LINK) != 0 { return DD + 20; }
        if via != 0 && get(p + VIA) != 0 && get(p + VIA) != via { return DD + 460; }
        let held = get(p + HELD);
        successor(p, get(q + NEXT), get(q + VIA), get(q + HELD), get(q + LINK));
        successor(q, 0, 0, 0, 0);
        put(q + PREV, 0);
        release(q, held);
        leave(q);
        restyle(p);
        OK
    }

    unsafe fn wanted(q: u32, caps: u32, caps2: u32) -> bool {
        q != 0 && get(q + CAPS) & caps == caps && get(q + CAPS2) & caps2 == caps2
    }

    unsafe fn attached(p: u32, caps: u32, caps2: u32) -> u32 {
        let mut q = get(p + MIP);
        if wanted(q, caps, caps2) { return q; }
        q = get(p + NEXT);
        if q == 0 && get(p + PREV) != 0 { q = head(p); }
        if wanted(q, caps, caps2) { return q; }
        q = get(p + DEPTH);
        if wanted(q, caps, caps2) { return q; }
        q = get(p + FACE);
        while q != 0 && !wanted(q, caps, caps2) { q = get(q + SIBLING); }
        q
    }

    unsafe fn enumerated(p: u32, mut index: u32) -> u32 {
        let mut n = 0;
        let mut q = get(p + FACE);
        while q != 0 {
            n += 1;
            q = get(q + SIBLING);
        }
        if index < n {
            q = get(p + FACE);
            for _ in 0..n - index - 1 { q = get(q + SIBLING); }
            return q;
        }
        index -= n;
        for i in 0..3 {
            let field = if i == 0 { MIP } else if i == 1 { NEXT } else { DEPTH };
            let q = get(p + field);
            if q != 0 {
                if index == 0 { return q; }
                index -= 1;
            }
        }
        0
    }

    unsafe fn flip(h: u32, p: u32, target: u32) -> u32 {
        if get(p + CAPS) & FLIP == 0 || get(p + NEXT) == 0 || get(p + PREV) != 0
            || p == target || (target != 0 && head(target) != p) { return DD + 582; }
        if get(p + LOST) != 0 { return GONE; }
        if get(p + CAPS) & (PRIMARY | SYSTEM) == PRIMARY
            && get(get(p + OWNER) + EXCLUSIVE) == 0 { return DD + 225; }
        // A flip transfers ownership with the allocation. A member must have room for the
        // incoming rows at its own pitch, including when a manual attachment differs.
        let mut q = p;
        loop {
            let next = if target == 0 { get(q + NEXT) } else if q == p { target } else { 0 };
            let from = if next == 0 { p } else { next };
            let rows = if blocks(q) != 0 { get(q + H).div_ceil(4) } else { get(q + H) };
            if (get(q + PITCH) as i32).unsigned_abs() as u64 * rows as u64
                > get(from + LENGTH) as u64 { return BAD; }
            if next == 0 { break; }
            q = next;
        }
        let first = pair(p + BASE);
        let length = get(p + LENGTH);
        let user = get(p + USER);
        q = p;
        loop {
            let next = if target == 0 { get(q + NEXT) } else if q == p { target } else { 0 };
            storage_changed(h, q);
            if next == 0 {
                assign(q, first, length, user);
                break;
            }
            assign(q, pair(next + BASE), get(next + LENGTH), get(next + USER));
            q = next;
        }
        present(p);
        OK
    }

    unsafe fn describe(p: u32, at: u64, width: u32, newer: bool, ptr: u64, lock: bool) {
        let f = format_offset(width);
        let root = get(p + OWNER);
        let backs = back_count(p);
        let levels = get(p + LEVELS);
        let keys = get(p + KEYS);
        let compressed = blocks(p) != 0;
        let mode = !lock && get(p + CAPS) & PRIMARY != 0 && get(p + BITS) != get(root + MODE);
        let depth = !newer && !mode && get(p + FLAGS) & 0x400 != 0 && get(p + BITS) != 0;
        let mut flags = 7 | if compressed { 0x80000 } else { 8 };
        flags |= if depth { 64 } else { 0x1000 };
        if backs != 0 { flags |= 32; }
        if levels != 0 { flags |= 0x20000; }
        if keys & 1 != 0 { flags |= 0x4000; }
        if keys & 4 != 0 { flags |= 0x10000; }
        let pitch = if !compressed { get(p + PITCH) } else if get(p + USER) != 0 { u32::MAX }
            else { get(p + PITCH) * get(p + H).div_ceil(4) };
        output(at, 1, flags);
        output(at, 2, get(p + H));
        output(at, 3, get(p + W));
        output(at, 4, pitch);
        output(at, 5, backs);
        output(at, 6, if depth { get(p + BITS) } else { levels });
        pointer(at + 32 + width as u64, ptr, width);
        for i in 0..2 {
            output(at, f - 6 + i, if keys & 1 == 0 { 0 } else { get(p + VALUES) });
            output(at, f - 2 + i, if keys & 4 == 0 { 0 } else { get(p + VALUES + 2) });
        }
        let pf = at + f as u64 * 4;
        if mode {
            let bits = get(root + MODE);
            output(pf, 0, 32);
            output(pf, 1, if bits == 8 { 0x60 } else { 0x40 });
            output(pf, 2, 0);
            output(pf, 3, bits);
            output(pf, 4, if bits == 16 { 0xf800 } else if bits == 32 { 0xff0000 } else { 0 });
            output(pf, 5, if bits == 16 { 0x7e0 } else if bits == 32 { 0xff00 } else { 0 });
            output(pf, 6, if bits == 16 { 31 } else if bits == 32 { 255 } else { 0 });
            output(pf, 7, 0);
        } else { answer(pf, p + PF, 8); }
        output(at, f + 8, get(p + CAPS));
        if newer {
            output(at, f + 9, get(p + CAPS2));
            output(at, f + 12, 0);
        }
    }

    unsafe fn replace(
        h: u32, p: u32, at: u64, size: u32, base: u64, resident: u32,
    ) -> u32 {
        let width = get(h + WIDTH);
        let f = format_offset(width);
        let flags = input(at, 1);
        let ptr = user_pointer(at, width);
        let apart = get(h + APART) != 0;
        if flags & !0x180f != 0 || flags & 0x800 == 0 || ptr == 0 { return BAD; }
        if flags & 1 != 0 && input(at, f + 8) != 0 { return INVALID_CAPS; }
        let w = if flags & 4 != 0 { input(at, 3) } else { get(p + W) };
        let height = if flags & 2 != 0 { input(at, 2) } else { get(p + H) };
        let pitch = if flags & 8 != 0 { input(at, 4) } else { get(p + PITCH) } as i32;
        let named = flags & 0x1000 != 0;
        let bits = if named { input(at, f + 3) } else { get(p + BITS) };
        let b = if named { block(input(at, f + 1), input(at, f + 2)) } else { blocks(p) };
        if !dimensions(w, height) || bits > 32 || b == 1 || (flags & 4 == 0) != (flags & 8 == 0)
            || pitch & 3 != 0 || (flags & 8 != 0 && pitch == 0)
            || !pitch_allowed(get(p + OWNER), pitch)
            || (!apart && (pitch.unsigned_abs() < line(w, bits, b)
                || (b != 0 && pitch as u32 != line(w, bits, b)))) { return BAD; }
        let rows = if b == 0 { height } else { height.div_ceil(4) };
        // The pitch is the program's word, and the last row is whole all the same.
        let length = pitch.unsigned_abs() as u64 * (rows - 1) as u64
            + pitch.unsigned_abs().max(line(w, bits, b)) as u64;
        if length > MAX_SPAN as u64 { return FULL; }
        let size_needed = length as u32;
        let base = if apart { ptr } else { base };
        if base == 0 { return NEED_BYTES | size_needed; }
        let hr = if apart { OK } else { span(h, base, resident, size_needed, true) };
        let first = guest(h, base, size_needed);
        let off = if pitch < 0 { (height - 1) as u64 * pitch.unsigned_abs() as u64 } else { 0 };
        if first == 0 || first + off != ptr
            || (!apart && overlaps(base, size_needed, at, size)) { return BAD; }
        if hr != OK { return hr; }
        storage_changed(h, p);
        assign(p, base, size_needed, 1);
        put(p + W, w);
        put(p + H, height);
        put(p + PITCH, pitch as u32);
        if named { load_format(p, at, f); }
        change(p, false);
        OK
    }

    unsafe fn coord(rect: u64, p: u32, i: u32) -> i32 {
        if rect != 0 { input(rect, i) as i32 }
        else if i < 2 { 0 } else { get(p + W + i - 2) as i32 }
    }

    unsafe fn lock_index(p: u32, rect: u64) -> u32 {
        for i in 0..get(p + LOCKS) {
            let mut j = 0;
            while j < 4 && coord(rect, p, j) as u32 == get(p + AREAS + i * 5 + j) { j += 1; }
            if j == 4 { return i; }
        }
        get(p + LOCKS)
    }

    #[no_mangle]
    pub unsafe extern "C" fn dd_desc(
        h: u32, id: u32, op: u32, v: u32, flags: u32,
        dl: u32, dh: u32, ready: u32, rl: u32, rh: u32, available: u32, resident: u32,
    ) -> u32 {
        if !valid(h) { return WRONG_LAYOUT; }
        let p = find(h, id, SURFACE);
        if p == 0 || !surface_version(v) || op > 3 { return BAD; }
        let at = address(dl, dh);
        let rect = address(rl, rh);
        let width = get(h + WIDTH);
        let n = get(p + LOCKS);
        if op == 3 {
            if flags != 0 { return BAD; }
            if get(p + CAPS) & (SYSTEM | PRIMARY) != SYSTEM || get(p + CAPS2) & MANAGED != 0 {
                return DD + 592;
            }
        }
        if (op == 1 || op == 2) && rect != 0 {
            let hr = span(h, rect, available, 16, false);
            if hr != OK { return hr; }
        }
        if op == 2 {
            if n == 0 { return DD + 584; }
            let index = if rect == 0 { n - 1 } else { lock_index(p, rect) };
            if index == n { return DD + 584; }
            let slot = p + AREAS + index * 5;
            change(p, get(slot + 4) == 0);
            copy(word(slot + 5), word(slot), ((n - index - 1) * 5) as usize);
            clear(p + AREAS + (n - 1) * 5, 5);
            put(p + LOCKS, n - 1);
            present(p);
            return OK;
        }
        let small = desc_size(width, false);
        let large = desc_size(width, true);
        let mut size = if v >= 4 { large } else { small };
        if op == 1 {
            let hr = span(h, at, ready, 4, false);
            if hr != OK { return hr; }
            let given = input(at, 0);
            if given != small && given != large && !(get(p + VERSION) == 7
                && get(p + CAPS) & (TEXTURE | VIDEO) == TEXTURE) { return BAD; }
            size = if given >= large { large } else { small };
            if rect != 0 && overlaps(at, size, rect, 16) { return BAD; }
        }
        let hr = span(h, at, ready, size, false);
        if hr != OK { return hr; }
        if op != 1 && input(at, 0) != size { return BAD; }
        if op == 3 { return replace(h, p, at, size, rect, available); }
        if op == 0 {
            describe(p, at, width, size == large, 0, false);
            return OK;
        }
        if get(p + LOST) != 0 { return GONE; }
        let x = coord(rect, p, 0);
        let y = coord(rect, p, 1);
        let right = coord(rect, p, 2);
        let bottom = coord(rect, p, 3);
        let malformed = x < 0 || y < 0 || right > get(p + W) as i32 || bottom > get(p + H) as i32
            || right < x || bottom < y;
        let busy = get(p + DC) != 0 || lock_index(p, rect) < n;
        let forgiving = get(p + VERSION) == 7
            && get(p + CAPS) & (SYSTEM | TEXTURE) == SYSTEM | TEXTURE;
        if busy || (malformed && !forgiving) {
            pointer(at + 32 + width as u64, 0, width);
            return if busy { BUSY } else { BAD };
        }
        if n == 16 { return FULL; }
        let len = get(p + LENGTH);
        let first = guest(h, pair(p + BASE), len);
        let offset = (origin(p) - pair(p + BASE)) as i64
            + y as i64 * get(p + PITCH) as i32 as i64 + x as i64 * get(p + BITS).div_ceil(8) as i64;
        if get(h + APART) == 0 && (first == 0 || offset < 0 || offset >= len as i64) { return BAD; }
        if resident < len { return NEED_BYTES | len; }
        let slot = p + AREAS + n * 5;
        for i in 0..4 { put(slot + i, coord(rect, p, i) as u32); }
        put(slot + 4, flags & 16);
        put(p + LOCKS, n + 1);
        describe(p, at, width, size == large, first + offset as u64, true);
        OK
    }

    // A held DC keeps this snapshot even as the palette changes or goes away.
    unsafe fn dc_palette(h: u32, p: u32, out: u64) {
        let mut palette = 0;
        if get(p + BITS).div_ceil(8) == 1 {
            palette = get(p + PAL);
            if palette == 0 {
                let mut first = 0;
                for i in 0..get(h + USED) {
                    let q = row(h, i);
                    if get(q + KIND) == SURFACE && get(q + OWNER) == get(p + OWNER)
                        && get(q + CAPS) & PRIMARY != 0 && get(q + PAL) != 0
                        && (first == 0 || get(q + ORDER) < first) {
                        palette = get(q + PAL);
                        first = get(q + ORDER);
                    }
                }
            }
        }
        if palette == 0 { output(out, 0, 0); } else {
            let count = palette_size(get(palette + CAPS));
            output(out, 0, count);
            answer(out + 4, palette + PIXELS, count);
        }
    }

    unsafe fn inspect(p: u32, out: u64) {
        output(out, 0, get(p + REFS));
        output(out, 1, get(p + CAPS));
        output(out, 2, get(p + CAPS2));
        output(out, 3, get(p + W));
        output(out, 4, get(p + H));
        output(out, 5, get(p + PITCH));
        pointer(out + 24, origin(p), 8);
        output(out, 8, get(p + LENGTH));
        output(out, 9, get(p + USER));
        output(out, 10, get(p + IMPLICIT));
        output(out, 11, get(p + LEVELS));
        output(out, 12, back_count(p));
        output(out, 13, get(p + LOCKS));
        output(out, 14, get(p + DC));
        output(out, 15, get(p + LOST));
        output(out, 16, get(p + UNIQUE));
        output(out, 17, get(p + DIRTY));
        output(out, 18, get(p + SHOWS));
        output(out, 19, number(get(p + PAL)));
        output(out, 20, number(get(p + CLIPPER)));
        output(out, 21, number(get(p + MIP)));
        output(out, 22, number(get(p + NEXT)));
        output(out, 23, number(get(p + PREV)));
        output(out, 24, number(get(p + DEPTH)));
        output(out, 25, get(p + VERSION));
        output(out, 26, number(get(p + OWNER)));
        output(out, 27, get(p + LINK));
    }

    #[no_mangle]
    pub unsafe extern "C" fn dd_surface(
        h: u32, id: u32, op: u32, a: u32, b: u32, c: u32, d: u32, lo: u32, hi: u32, ready: u32,
    ) -> u32 {
        if !valid(h) { return WRONG_LAYOUT; }
        let p = find(h, id, SURFACE);
        if p == 0 { return BAD; }
        let at = address(lo, hi);
        let size = if op == 0 { 112 } else if op == 10 || op == 11 { 8 }
            else if op == 19 || op == 20 { 1536 } else if op == 22 { 32 } else { 4 };
        if matches!(op, 0 | 3 | 4 | 6 | 8 | 10 | 11 | 17 | 19 | 20 | 22) {
            let hr = span(h, at, ready, size, false);
            if hr != OK { return hr; }
        }
        match op {
            0 => inspect(p, at),
            1 | 2 | 12 => {
                let q = find(h, a, SURFACE);
                if (q == 0 && (a != 0 || op == 1)) || (q != 0 && get(q + OWNER) != get(p + OWNER)) {
                    return BAD;
                }
                if op == 12 { return flip(h, p, q); }
                if b > 7 || c > 7 { return BAD; }
                if op == 1 { return attach(p, q, b, c); }
                if q != 0 {
                    let hr = detach(p, q, b);
                    if hr != OK { return hr; }
                } else {
                    if get(p + DEPTH) != 0 { detach(p, get(p + DEPTH), 0); }
                    while get(p + NEXT) != 0 && detach(p, get(p + NEXT), 0) == OK {}
                }
                collect(h);
            }
            3 | 4 | 6 | 8 => {
                if op == 3 && get(p + LOST) != 0 { return GONE; }
                let q = if op == 3 { attached(p, a, b) } else if op == 4 { enumerated(p, a) }
                    else if op == 6 { get(p + PAL) } else { get(p + CLIPPER) };
                if q == 0 {
                    return if op == 6 { DD + 572 } else if op == 8 { DD + 568 } else { DD + 255 };
                }
                if op != 4 {
                    if get(q + REFS) == 0x7fff_ffff { return FULL; }
                    retain(q, 0);
                }
                output(at, 0, get(q));
            }
            5 | 7 => return bind(h, p, a, if op == 5 { PAL } else { CLIPPER }),
            9 => {
                if b > 1 { return BAD; }
                return key(p, a, b == 0, c, d);
            }
            10 | 11 => {
                let mask = if op == 10 { KEYS } else { LAST };
                if !matches!(a, 2 | 4 | 8 | 16) || get(p + mask) & (a >> 1) == 0 {
                    return DD + 215;
                }
                let index = a.trailing_zeros() - 1;
                let value = get(p + (if op == 10 { VALUES } else { HISTORY }) + index);
                output(at, 0, value);
                output(at, 1, value);
            }
            13 => return if get(p + LOST) != 0 { GONE } else { OK },
            14 => {
                let hr = restore(p);
                if hr != OK || !can_lose(p) { return hr; }
                let mut member = p;
                loop {
                    let mut q = get(member + MIP);
                    while q != 0 {
                        restore(q);
                        q = get(q + MIP);
                    }
                    if get(member + LINK) != 1 || get(member + NEXT) == 0 { break; }
                    member = get(member + NEXT);
                    if restore(member) != OK { break; }
                }
            }
            15 => {
                if get(p + DC) != 0 { return DD + 620; }
                if get(p + LOST) != 0 { return GONE; }
                // With a place for the palette and no handle: what a DC would be made of.
                if get(p + FLAGS) & 0x60 == 0 || (a == 0 && at == 0) { return DD + 587; }
                if at != 0 {
                    let hr = span(h, at, ready, 1028, false);
                    if hr != OK { return hr; }
                }
                if b < get(p + LENGTH) { return NEED_BYTES | get(p + LENGTH); }
                if at != 0 { dc_palette(h, p, at); }
                put(p + DC, a);
            }
            16 => {
                if get(p + DC) == 0 { return DD + 586; }
                put(p + DC, 0);
                change(p, true);
                present(p);
            }
            17 | 18 => {
                if get(p + CAPS) & TEXTURE == 0 { return DD + 130; }
                if get(p + CAPS2) & MANAGED == 0 || get(p + CAPS2) & SUB != 0
                    || (get(p + CAPS2) & CUBE != 0 && get(p + IMPLICIT) != 0) { return BAD; }
                if op == 17 { output(at, 0, get(p + PRIORITY)); } else { put(p + PRIORITY, a); }
            }
            19 => {
                if get(p + GAMMA_SET) != 0 { answer(at, p + GAMMA, 384); }
                else {
                    for i in 0..768 {
                        write_unaligned((at as *mut u16).add(i), ((i % 256) * 257) as u16);
                    }
                }
            }
            20 => {
                copy_nonoverlapping(at as *const u8, word(p + GAMMA).cast(), 1536);
                put(p + GAMMA_SET, 1);
            }
            21 => change(p, true),
            22 => {
                if input(at, 0) != 32 { return BAD; }
                answer(at, p + PF, 8);
            }
            23 => {
                storage_changed(h, p);
                put(p + LOST, 1);
            }
            _ => return UNSUPPORTED,
        }
        OK
    }

    // S3TC uses the same integer rounding and endpoint order as media/internal/s3tc.js.
    // The encoder reuses sixteen RGBA words of the caller's scratch for each touched block.
    fn channel(c0: u32, c1: u32, i: u32, four: bool, shift: u32, max: u32) -> u32 {
        let a = (c0 >> shift) & max;
        let b = (c1 >> shift) & max;
        let den = if i < 2 { max } else if four { 3 * max } else { 2 * max };
        let level = if i == 0 { a } else if i == 1 { b } else if !four { a + b }
            else if i == 2 { 2 * a + b } else { a + 2 * b };
        (level * 255 + den / 2) / den
    }

    fn colour(c0: u32, c1: u32, i: u32, four: bool) -> u32 {
        if i == 3 && !four { return 0; }
        channel(c0, c1, i, four, 11, 31) | channel(c0, c1, i, four, 5, 63) << 8
            | channel(c0, c1, i, four, 0, 31) << 16 | 0xff00_0000
    }

    fn alpha(a: u32, b: u32, i: u32) -> u32 {
        if i == 0 { return a; }
        if i == 1 { return b; }
        if a <= b && i >= 6 { return if i == 6 { 0 } else { 255 }; }
        let n = if a > b { 7 } else { 5 };
        ((n + 1 - i) * a + (i - 1) * b + n / 2) / n
    }

    unsafe fn decode(at: u64, kind: u32, k: u32) -> u32 {
        let offset = if kind == 1 { at } else { at + 8 };
        let ends = input(offset, 0);
        let c0 = ends & 65535;
        let c1 = ends >> 16;
        let index = input(offset, 1) >> (2 * k) & 3;
        let value = colour(c0, c1, index, kind != 1 || c0 > c1);
        if kind == 1 { return value; }
        let bits = read_unaligned(at as *const u64);
        let a = if kind <= 3 { (bits >> (k * 4) as u64) as u32 & 15 }
            else { return (value & 0xffffff) | alpha(bits as u32 & 255,
                (bits >> 8) as u32 & 255, (bits >> (16 + 3 * k)) as u32 & 7) << 24 };
        (value & 0xffffff) | ((a * 17) << 24)
    }

    fn red(v: u32) -> i32 { (v & 255) as i32 }
    fn green(v: u32) -> i32 { ((v >> 8) & 255) as i32 }
    fn blue(v: u32) -> i32 { ((v >> 16) & 255) as i32 }

    fn packed(r: i32, g: i32, b: i32) -> u32 {
        let r = r.clamp(0, 255) as u32;
        let g = g.clamp(0, 255) as u32;
        let b = b.clamp(0, 255) as u32;
        ((r * 31 + 127) / 255) << 11 | ((g * 63 + 127) / 255) << 5 | (b * 31 + 127) / 255
    }

    fn endpoint(v: u32) -> u32 { packed(red(v), green(v), blue(v)) }

    unsafe fn endpoints(tile: u64, punch: bool) -> u32 {
        let mut n = 0;
        let mut r = 0;
        let mut g = 0;
        let mut b = 0;
        for i in 0..16 {
            let v = input(tile, i);
            if punch && v >> 31 == 0 { continue; }
            n += 1;
            r += red(v);
            g += green(v);
            b += blue(v);
        }
        // A fully transparent DXT1 block has no colour samples.
        if n <= 0 { return 0; }
        r /= n;
        g /= n;
        b /= n;
        let mut rr = 0i32;
        let mut gg = 0i32;
        let mut bb = 0i32;
        let mut rg = 0i32;
        let mut rb = 0i32;
        let mut gb = 0i32;
        for i in 0..16 {
            let v = input(tile, i);
            if punch && v >> 31 == 0 { continue; }
            let dr = red(v) - r;
            let dg = green(v) - g;
            let db = blue(v) - b;
            rr += dr * dr;
            gg += dg * dg;
            bb += db * db;
            rg += dr * dg;
            rb += dr * db;
            gb += dg * db;
        }
        let first = rr >= gg && rr >= bb;
        let mut x = if first { rr } else if gg >= bb { rg } else { rb };
        let mut y = if first { rg } else if gg >= bb { gg } else { gb };
        let mut z = if first { rb } else if gg >= bb { gb } else { bb };
        for i in 0..4 {
            let largest = x.unsigned_abs().max(y.unsigned_abs()).max(z.unsigned_abs());
            let scale = ((largest / 256 + 1) as i32).max(1);
            x /= scale;
            y /= scale;
            z /= scale;
            if i != 3 {
                let xx = x * rr + y * rg + z * rb;
                let yy = x * rg + y * gg + z * gb;
                z = x * rb + y * gb + z * bb;
                x = xx;
                y = yy;
            }
        }
        let mut least = i32::MAX;
        let mut most = i32::MIN;
        let mut low = 0;
        let mut high = 0;
        for i in 0..16 {
            let v = input(tile, i);
            if punch && v >> 31 == 0 { continue; }
            let along = red(v) * x + green(v) * y + blue(v) * z;
            if along < least { least = along; low = v; }
            if along > most { most = along; high = v; }
        }
        endpoint(high) << 16 | endpoint(low)
    }

    unsafe fn matched(tile: u64, ends: u32, four: bool, punch: bool) -> u64 {
        let mut indices = 0u32;
        let mut error = 0;
        for k in 0..16 {
            let v = input(tile, k);
            if punch && v >> 31 == 0 {
                indices |= 3 << (k * 2);
                continue;
            }
            let mut best = 0;
            let mut least = i32::MAX;
            for i in 0..(if four { 4 } else { 3 }) {
                let entry = colour(ends >> 16, ends & 65535, i, four);
                let r = red(v) - red(entry);
                let g = green(v) - green(entry);
                let b = blue(v) - blue(entry);
                let d = r * r + g * g + b * b;
                if d < least { least = d; best = i; }
            }
            indices |= best << (k * 2);
            error += least;
        }
        address(indices, error as u32)
    }

    unsafe fn refine(tile: u64, ends: u32, indices: u32) -> u32 {
        let mut aa = 0;
        let mut ab = 0;
        let mut bb = 0;
        let mut r0 = 0;
        let mut r1 = 0;
        let mut g0 = 0;
        let mut g1 = 0;
        let mut b0 = 0;
        let mut b1 = 0;
        for k in 0..16 {
            let v = input(tile, k);
            let i = (indices >> (2 * k)) & 3;
            let a = if i == 0 { 3 } else if i == 1 { 0 } else { 4 - i as i32 };
            let b = 3 - a;
            aa += a * a;
            ab += a * b;
            bb += b * b;
            r0 += a * red(v);
            r1 += b * red(v);
            g0 += a * green(v);
            g1 += b * green(v);
            b0 += a * blue(v);
            b1 += b * blue(v);
        }
        let den = aa * bb - ab * ab;
        // Only a positive determinant gives two independent endpoint weights.
        if den <= 0 { return ends; }
        let first = packed((r0 * bb - r1 * ab) * 3 / den, (g0 * bb - g1 * ab) * 3 / den,
            (b0 * bb - b1 * ab) * 3 / den);
        let last = packed((r1 * aa - r0 * ab) * 3 / den, (g1 * aa - g0 * ab) * 3 / den,
            (b1 * aa - b0 * ab) * 3 / den);
        first.max(last) << 16 | first.min(last)
    }

    unsafe fn encode(at: u64, tile: u64, kind: u32) {
        let mut high = 0;
        let mut low = 255;
        let mut alphas = 0u64;
        for i in 0..16 {
            let a = input(tile, i) >> 24;
            high = high.max(a);
            low = low.min(a);
            alphas |= (((a * 15 + 127) / 255) as u64) << (4 * i);
        }
        let punch = kind == 1 && low < 128;
        let mut ends = endpoints(tile, punch);
        if ((ends >> 16) < (ends & 65535)) != punch { ends = ends.rotate_left(16); }
        let four = !punch && (kind != 1 || ends >> 16 > ends & 65535);
        let m = matched(tile, ends, four, punch);
        let mut indices = m as u32;
        if four && m >> 32 != 0 {
            let better = refine(tile, ends, indices);
            if better >> 16 != better & 65535 {
                let next = matched(tile, better, true, false);
                if (next >> 32) < (m >> 32) { ends = better; indices = next as u32; }
            }
        }
        let offset = if kind == 1 { at } else { at + 8 };
        output(offset, 0, ends.rotate_left(16));
        output(offset, 1, indices);
        if kind == 1 { return; }
        if kind > 3 {
            alphas = (high | low << 8) as u64;
            if high != low {
                for k in 0..16 {
                    let a = input(tile, k) >> 24;
                    let mut best = 0;
                    let mut least = 256;
                    for i in 0..8 {
                        let distance = a.abs_diff(alpha(high, low, i));
                        if distance < least { least = distance; best = i; }
                    }
                    alphas |= (best as u64) << (16 + k * 3);
                }
            }
        }
        write_unaligned(at as *mut u64, alphas);
    }

    unsafe fn rgb(p: u32) -> u32 {
        if blocks(p) != 0 { return 0xffffff; }
        if get(p + FLAGS) & 64 == 0 { return 0; }
        get(p + RED) | get(p + GREEN) | get(p + BLUE)
    }

    unsafe fn mask(p: u32, i: u32) -> u32 {
        if blocks(p) != 0 { return 255 << (i * 8); }
        if i == 3 && get(p + FLAGS) & 1 == 0 { return 0; }
        get(p + RED + i)
    }

    unsafe fn key_mask(p: u32) -> u32 {
        let m = rgb(p);
        if m == 0 || blocks(p) != 0 { u32::MAX } else { m }
    }

    unsafe fn unit(p: u32) -> u32 {
        if blocks(p) != 0 { 4 } else { get(p + BITS).div_ceil(8) }
    }

    unsafe fn converts(src: u32, dst: u32) -> bool {
        if blocks(src) != 0 { return true; }
        if rgb(src) == 0 || rgb(dst) == 0 { return false; }
        unit(src) != unit(dst) || mask(src, 0) != mask(dst, 0) || mask(src, 1) != mask(dst, 1)
            || mask(src, 2) != mask(dst, 2)
            || (mask(src, 3) != 0 && mask(src, 3) != mask(dst, 3))
    }

    fn max_field(mask: u32) -> u32 {
        u32::MAX >> (mask.leading_zeros() + mask.trailing_zeros())
    }

    unsafe fn convert(value: u32, src: u32, dst: u32) -> u32 {
        let mut out = 0u32;
        for i in 0..4 {
            let mut to = mask(dst, i);
            if i == 3 && to == 0 && blocks(src) != 0 {
                let spare = (u32::MAX >> (32 - unit(dst) * 8)) & !rgb(dst);
                if spare != 0 && spare >> spare.trailing_zeros() == max_field(spare) { to = spare; }
            }
            if to == 0 { continue; }
            let from = mask(src, i);
            let full = max_field(to);
            let level = if from == 0 { full } else {
                let n = max_field(from);
                let part = (value >> from.trailing_zeros()) & n;
                ((part as u64 * full as u64 + (n / 2) as u64) / n as u64) as u32
            };
            out = out.wrapping_add(level << to.trailing_zeros());
        }
        out
    }

    unsafe fn read_pixel(at: u64, bpp: u32) -> u32 {
        if bpp == 4 { return input(at, 0); }
        if bpp == 1 { return *(at as *const u8) as u32; }
        let value = read_unaligned(at as *const u16) as u32;
        if bpp == 2 { value } else { value | (*((at + 2) as *const u8) as u32) << 16 }
    }

    unsafe fn write_pixel(at: u64, bpp: u32, value: u32) {
        if bpp == 4 { output(at, 0, value); }
        else if bpp == 2 { write_unaligned(at as *mut u16, value as u16); }
        else { *(at as *mut u8) = value as u8; }
    }

    unsafe fn clip_count(clip: u32) -> u32 {
        if clip == 0 { 0 } else if get(clip + WINDOW) != 0 { get(clip + WINDOW_SET) }
        else { get(clip + RECT_COUNT) }
    }

    unsafe fn visible(clip: u32, x: u32, y: u32) -> bool {
        let count = clip_count(clip);
        if count == 0 { return true; }
        for i in 0..count {
            let at = if get(clip + WINDOW) != 0 { clip + WINDOW_AREA } else { clip_rect(clip, i) };
            if x as i32 >= get(at) as i32 && y as i32 >= get(at + 1) as i32
                && (x as i32) < get(at + 2) as i32 && (y as i32) < get(at + 3) as i32 {
                return true;
            }
        }
        false
    }

    fn keyed(value: u32, range: u64, mask: u32) -> bool {
        let v = value & mask;
        v >= (range as u32 & mask) && v <= ((range >> 32) as u32 & mask)
    }

    unsafe fn ready_for_blit(p: u32, copies: bool) -> u32 {
        if get(p + LOST) != 0 { return GONE; }
        if get(p + DC) != 0 || get(p + LOCKS) != 0 { return BUSY; }
        if get(p + BITS) < 8 && (blocks(p) == 0 || !copies || get(p + BITS) != 0) {
            return UNSUPPORTED;
        }
        OK
    }

    // cutSource multiplies by a binary64 quotient before flooring each cut separately.
    fn cut(distance: i64, whole: i64, asked: i64) -> i64 {
        let value = distance as f64 * (whole as f64 / asked as f64);
        let truncated = value as i64;
        truncated - ((truncated as f64) > value) as i64
    }

    fn sample(i: u32, from: u32, to: u32, mirror: bool) -> u32 {
        let at = if from == to { i } else { (i as u64 * from as u64 / to.max(1) as u64) as u32 };
        if mirror { from - 1 - at } else { at }
    }

    unsafe fn pixel_address(p: u32, x: u32, y: u32, bpp: u32) -> u64 {
        (pair(p + PLACE) + first_row(p)).wrapping_add_signed(y as i64 * get(p + PITCH) as i32 as i64)
            + (x * bpp) as u64
    }

    unsafe fn texel(p: u32, x: u32, y: u32, bpp: u32) -> u32 {
        let block = blocks(p);
        if block == 0 { return read_pixel(pixel_address(p, x, y, bpp), bpp); }
        let at = pair(p + PLACE) + ((y / 4) * get(p + PITCH) + (x / 4) * block) as u64;
        decode(at, (get(p + CODE) >> 24) - 48, (y % 4) * 4 + x % 4)
    }

    /// Rows as they lie. Of two that overlap, a row is read before one written lies over it.
    unsafe fn move_rows(from: u64, from_pitch: i32, to: u64, to_pitch: i32, bytes: u32, rows: u32) {
        let last_first = (to > from) == (to_pitch > 0);
        for i in 0..rows {
            let y = if last_first { rows - 1 - i } else { i } as i64;
            core::ptr::copy(from.wrapping_add_signed(y * from_pitch as i64) as *const u8,
                to.wrapping_add_signed(y * to_pitch as i64) as *mut u8, bytes as usize);
        }
    }

    /// A pixel as it lies, of one, two or four bytes.
    trait Pixel: Copy {
        fn of(value: u32) -> Self;
        fn value(self) -> u32;
    }
    impl Pixel for u8 {
        fn of(value: u32) -> u8 { value as u8 }
        fn value(self) -> u32 { self as u32 }
    }
    impl Pixel for u16 {
        fn of(value: u32) -> u16 { value as u16 }
        fn value(self) -> u32 { self as u32 }
    }
    impl Pixel for u32 {
        fn of(value: u32) -> u32 { value }
        fn value(self) -> u32 { self }
    }

    /// A fill or a copy in one format with no more to it than a source key: `scratch` the source
    /// as it was, a dword a pixel, or 0 where it is read as it lies. What takes one is inlined: the
    /// module has no stack for it to lie on.
    struct Job {
        dst: u32, src: u32, dx: u32, dy: u32, dw: u32, dh: u32, sx: u32, sy: u32, sw: u32, sh: u32,
        mirror: u32, fill: u32, source_key: bool, sk: u64, sm: u32, scratch: u64,
    }

    /// The job over each rectangle of the clip list, or over the whole of it. Where two of them
    /// overlap the same pixels are written twice.
    #[inline(always)]
    unsafe fn landed<P: Pixel>(job: &Job, clip: u32) {
        let count = clip_count(clip);
        if count == 0 {
            return area::<P>(job, 0, 0, job.dw, job.dh);
        }
        for i in 0..count {
            let at = if get(clip + WINDOW) != 0 { clip + WINDOW_AREA } else { clip_rect(clip, i) };
            let edge = |k: u32, from: u32, most: u32| {
                (get(at + k) as i32 as i64 - from as i64).clamp(0, most as i64) as u32
            };
            area::<P>(job, edge(0, job.dx, job.dw), edge(1, job.dy, job.dh),
                edge(2, job.dx, job.dw), edge(3, job.dy, job.dh));
        }
    }

    #[inline(always)]
    unsafe fn area<P: Pixel>(job: &Job, left: u32, top: u32, right: u32, bottom: u32) {
        if left >= right || top >= bottom { return; }
        let size = core::mem::size_of::<P>() as u32;
        let bytes = ((right - left) * size) as usize;
        let row = |y: u32| pixel_address(job.dst, job.dx + left, job.dy + y, size);
        let mut above = u32::MAX;
        for y in top..bottom {
            let to = row(y);
            let v = if job.src == 0 { 0 } else { sample(y, job.sh, job.dh, job.mirror & 4 != 0) };
            // The same row of the source once more: what was made of it is copied.
            if v == above && !job.source_key {
                copy_nonoverlapping(row(y - 1) as *const u8, to as *mut u8, bytes);
                continue;
            }
            above = v;
            if job.src == 0 {
                for x in 0..right - left { write_unaligned((to as *mut P).add(x as usize),
                    P::of(job.fill)); }
            } else if job.scratch != 0 {
                let from = job.scratch + v as u64 * job.sw as u64 * 4;
                sampled::<u32, P>(job, from, to, left, right);
            } else {
                sampled::<P, P>(job, pixel_address(job.src, job.sx, job.sy + v, size), to, left, right);
            }
        }
    }

    /// A row: each of its pixels from the source's `i * sw / dw`, told without a division.
    #[inline(always)]
    unsafe fn sampled<S: Pixel, P: Pixel>(job: &Job, from: u64, to: u64, left: u32, right: u32) {
        let (sw, dw) = (job.sw as u64, job.dw as u64);
        let (step, more) = ((sw / dw) as usize, sw % dw);
        let first = left as u64 * sw;
        let (mut u, mut part) = ((first / dw) as usize, first % dw);
        let across = job.mirror & 2 != 0;
        for x in 0..(right - left) as usize {
            let at = if across { job.sw as usize - 1 - u } else { u };
            let pixel = read_unaligned((from as *const S).add(at));
            if !job.source_key || !keyed(pixel.value(), job.sk, job.sm) {
                write_unaligned((to as *mut P).add(x), P::of(pixel.value()));
            }
            u += step;
            part += more;
            if part >= dw {
                part -= dw;
                u += 1;
            }
        }
    }

    unsafe fn transfer(
        dst: u32, src: u32, clip: u32, dx: u32, dy: u32, dw: u32, dh: u32,
        sx: u32, sy: u32, sw: u32, sh: u32, mirror: u32, fill: u32, depth: bool,
        source_key: bool, sk: u64, dest_key: bool, dk: u64, convert_rgb: bool,
        scratch: u64, snapshot: u32,
    ) {
        let bpp = unit(dst);
        let source_unit = if src == 0 { 0 } else { unit(src) };
        let plain = !depth && !dest_key && !convert_rgb && blocks(dst) == 0
            && (src == 0 || blocks(src) == 0);
        let same = sw == dw && sh == dh && mirror == 0 && !source_key;
        if plain && src != 0 && same && clip_count(clip) == 0
            && (snapshot == 0 || get(src + PITCH) == get(dst + PITCH)) {
            move_rows(pixel_address(src, sx, sy, bpp), get(src + PITCH) as i32,
                pixel_address(dst, dx, dy, bpp), get(dst + PITCH) as i32, dw * bpp, dh);
            return;
        }
        let sm = if source_key { key_mask(src) } else { 0 };
        let dm = key_mask(dst);
        let z = if depth && get(dst + FLAGS) & 0x400 != 0 && get(dst + GREEN) != 0 {
            get(dst + GREEN)
        } else { u32::MAX };
        if snapshot != 0 {
            for y in 0..sh {
                for x in 0..sw {
                    output(scratch, y * sw + x, texel(src, sx + x, sy + y, source_unit));
                }
            }
        }
        if plain {
            let job = Job { dst, src, dx, dy, dw, dh, sx, sy, sw, sh, mirror, fill, source_key, sk, sm,
                scratch: if snapshot != 0 { scratch } else { 0 } };
            match bpp {
                1 => landed::<u8>(&job, clip),
                2 => landed::<u16>(&job, clip),
                _ => landed::<u32>(&job, clip),
            }
            return;
        }
        let tile = scratch + snapshot as u64;
        let block = blocks(dst);
        let kind = if block == 0 { 0 } else { (get(dst + CODE) >> 24) - 48 };
        let step = if block == 0 { 1 } else { 4 };
        let mut top = dy / step * step;
        while top < dy + dh {
            let mut left = dx / step * step;
            while left < dx + dw {
                let at = if block == 0 { pixel_address(dst, left, top, bpp) }
                    else {
                        pair(dst + PLACE) + (top / 4 * get(dst + PITCH) + left / 4 * block) as u64
                    };
                for k in 0..step * step {
                    let x = (left + k % step).min(get(dst + W) - 1);
                    let y = (top + k / step).min(get(dst + H) - 1);
                    let old = if block != 0 { decode(at, kind, (y - top) * 4 + x - left) }
                        else if dest_key || depth { read_pixel(at, bpp) } else { 0 };
                    if block != 0 { output(tile, k, old); }
                    if x < dx || y < dy || x >= dx + dw || y >= dy + dh || !visible(clip, x, y)
                        || (dest_key && !keyed(old, dk, dm)) { continue; }
                    let mut value = fill;
                    if src != 0 {
                        let u = sample(x - dx, sw, dw, mirror & 2 != 0);
                        let v = sample(y - dy, sh, dh, mirror & 4 != 0);
                        value = if snapshot != 0 { input(scratch, v * sw + u) }
                            else { texel(src, sx + u, sy + v, source_unit) };
                        if source_key && keyed(value, sk, sm) { continue; }
                        if convert_rgb { value = convert(value, src, dst); }
                    }
                    if depth { value = (old & !z) | (value & z); }
                    if block == 0 { write_pixel(at, bpp, value); } else { output(tile, k, value); }
                }
                if block != 0 { encode(at, tile, kind); }
                left += step;
            }
            top += step;
        }
    }

    const FILL: u32 = 0x400;
    const ZFILL: u32 = 0x2000000;
    const ROP: u32 = 0x20000;
    const SOURCE_KEY: u32 = 0x8000;
    const DEST_KEY: u32 = 0x2000;
    const SOURCE_FX: u32 = 0x10000;
    const DEST_FX: u32 = 0x4000;

    #[no_mangle]
    pub unsafe extern "C" fn dd_blt(
        h: u32, destination: u32, source: u32, v: u32, fast: u32, flags: u32, x: i32, y: i32,
        dl: u32, dh: u32, dr: u32, sl: u32, sh: u32, sr: u32, fl: u32, fh: u32, fr: u32,
        readable: u32, writable: u32, wl: u32, wh: u32, available: u32,
    ) -> u32 {
        if !valid(h) { return WRONG_LAYOUT; }
        let dst = find(h, destination, SURFACE);
        let src = find(h, source, SURFACE);
        if dst == 0 || !surface_version(v) || fast > 1 || (src == 0 && (source != 0 || fast != 0)) {
            return BAD;
        }
        let clip = get(dst + CLIPPER);
        if fast != 0 && clip != 0 { return DD + 574; }
        let flags = if fast != 0 { (flags & 1) << 15 | (flags & 2) << 12 } else { flags };
        let fills = flags & (FILL | ZFILL);
        if fills == ZFILL && get(dst + CAPS) & Z == 0 { return BAD; }
        let hr = ready_for_blit(dst, src != 0);
        if hr != OK { return hr; }
        if src != 0 {
            let hr = ready_for_blit(src, true);
            if hr != OK { return hr; }
        }
        if clip != 0 && get(clip + LISTED) == 0 && get(clip + WINDOW) == 0 { return DD + 205; }
        if fast == 0 && src != 0 && get(src + OWNER) != get(dst + OWNER) {
            for j in 1..8 {
                if get(src + PF + j) != get(dst + PF + j) { return UNSUPPORTED; }
            }
        }
        let dest_rect = if fast == 0 { address(dl, dh) } else { 0 };
        let src_rect = address(sl, sh);
        let fx = if fast == 0 { address(fl, fh) } else { 0 };
        let stored_src = src != 0 && get(src + KEYS) & 4 != 0;
        let stored_dst = get(dst + KEYS) & 1 != 0;
        if fast == 0 && ((flags & SOURCE_KEY != 0 && (!stored_src || flags & SOURCE_FX != 0))
            || (flags & DEST_KEY != 0 && (!stored_dst || flags & DEST_FX != 0))
            || (flags & (SOURCE_FX | DEST_FX) != 0 && fx == 0)) { return BAD; }
        if unit(dst) == 3 { return UNSUPPORTED; }
        if ((fills != 0 || flags & ROP != 0) && fx == 0) || (fills != 0 && src != 0)
            || (flags & FILL != 0 && flags & ROP != 0)
            || (fills == 0 && flags & ROP == 0 && src == 0) { return BAD; }
        let a = if dest_rect == 0 { OK } else { span(h, dest_rect, dr, 16, false) };
        let b = if src_rect == 0 { OK } else { span(h, src_rect, sr, 16, false) };
        let c = if fx == 0 { OK } else { span(h, fx, fr, 28, false) };
        if a == BAD || b == BAD || c == BAD { return BAD; }
        if a != OK { return a; }
        if b != OK { return b; }
        if c != OK { return c; }
        let mut sx = if src == 0 { 0 } else { coord(src_rect, src, 0) as i64 };
        let mut sy = if src == 0 { 0 } else { coord(src_rect, src, 1) as i64 };
        let mut ex = if src == 0 { 0 } else { coord(src_rect, src, 2) as i64 };
        let mut ey = if src == 0 { 0 } else { coord(src_rect, src, 3) as i64 };
        let left = if fast != 0 { x as i64 } else { coord(dest_rect, dst, 0) as i64 };
        let top = if fast != 0 { y as i64 } else { coord(dest_rect, dst, 1) as i64 };
        let right = if fast != 0 { left + ex - sx } else { coord(dest_rect, dst, 2) as i64 };
        let bottom = if fast != 0 { top + ey - sy } else { coord(dest_rect, dst, 3) as i64 };
        let dx = left.max(0);
        let dy = top.max(0);
        let end_x = right.min(get(dst + W) as i64);
        let end_y = bottom.min(get(dst + H) as i64);
        let empty = dx >= end_x || dy >= end_y;
        let clipped = dx != left || dy != top || end_x != right || end_y != bottom;
        if fast == 0 {
            if left > right || top > bottom || ((clipped || empty) && clip_count(clip) == 0) {
                return RECT;
            }
            if empty {
                change(dst, true);
                present(dst);
                return OK;
            }
        }
        let rop = if flags & ROP != 0 && fills == 0 { input(fx, 1) } else { 0xcc0020 };
        let solid = rop == 0x42 || rop == 0xff0062;
        if !solid && rop != 0xcc0020 { return DD + 280; }
        let mirror = if flags & 0x800 != 0 && fx != 0 && !solid { input(fx, 2) } else { 0 };
        if mirror & !6 != 0 { return UNSUPPORTED; }
        if (flags & FILL != 0 && get(dst + CAPS) & Z != 0)
            || (fills == 0 && !solid && src == 0) { return BAD; }
        let copy = !solid && fills == 0;
        let depth = fills == ZFILL;
        let fill = if solid { if rop == 0x42 { 0 } else { u32::MAX } }
            else if fills != 0 { input(fx, 0) } else { 0 };
        let source_key = copy
            && (flags & SOURCE_FX != 0 || (flags & SOURCE_KEY != 0 && stored_src));
        let sk = if !source_key { 0 } else if flags & SOURCE_FX != 0 {
            address(input(fx, 3), input(fx, 4))
        } else {
            let value = get(src + VALUES + 2);
            address(value, value)
        };
        let older = fast == 0 && v < 4;
        let has_dest = if older { src != 0 && get(src + LAST) & 1 != 0 } else { stored_dst };
        let dest_key = !depth && (flags & DEST_FX != 0 || (flags & DEST_KEY != 0 && has_dest));
        let dk = if !dest_key { 0 } else if flags & DEST_FX != 0 {
            address(input(fx, 5), input(fx, 6))
        } else {
            let value = if older { get(src + HISTORY) } else { get(dst + VALUES) };
            address(value, value)
        };
        // BltFast has no decoder in the reference. Two zero-byte formats copy empty rows.
        let empty_rows = fast != 0 && get(src + BITS) == 0 && get(dst + BITS) == 0;
        let convert_rgb = copy && !empty_rows && converts(src, dst);
        if copy && !empty_rows {
            if fast != 0 && (blocks(src) != 0 || blocks(dst) != 0) { return UNSUPPORTED; }
            if (blocks(src) != 0 && rgb(dst) == 0)
                || (convert_rgb && (source_key || (fast != 0 && flags & SOURCE_KEY != 0)))
                || (!convert_rgb && (unit(src) != unit(dst) || unit(src) == 3)) {
                return UNSUPPORTED;
            }
            if clipped && fast == 0 {
                let sw = ex - sx;
                let sh = ey - sy;
                sx += cut(dx - left, sw, right - left);
                sy += cut(dy - top, sh, bottom - top);
                ex -= cut(right - end_x, sw, right - left);
                ey -= cut(bottom - end_y, sh, bottom - top);
            }
        }
        if (fast != 0 && (clipped || empty)) || (src != 0 && (sx < 0 || sy < 0 || sx >= ex
            || sy >= ey || ex > get(src + W) as i64 || ey > get(src + H) as i64)) { return RECT; }
        if empty_rows {
            change(dst, true);
            present(dst);
            return OK;
        }
        let sw = (ex - sx) as u32;
        let sh = (ey - sy) as u32;
        let alias = copy && overlaps(pair(src + BASE), get(src + LENGTH),
            pair(dst + BASE), get(dst + LENGTH));
        let snapshot = if alias { sw as u64 * sh as u64 * 4 } else { 0 };
        let needed = snapshot + if blocks(dst) != 0 { 64 } else { 0 };
        if needed > MAX_SPAN as u64 { return FULL; }
        let work = address(wl, wh);
        let mut hr = OK;
        if needed != 0 && work != 0 {
            let bytes = needed as u32;
            hr = span(h, work, available, bytes, false);
            if hr == BAD || (dest_rect != 0 && overlaps(work, bytes, dest_rect, 16))
                || (src_rect != 0 && overlaps(work, bytes, src_rect, 16))
                || (fx != 0 && overlaps(work, bytes, fx, 28)) { return BAD; }
        }
        if copy && readable < get(src + LENGTH) { return NEED_BYTES | get(src + LENGTH); }
        if writable < get(dst + LENGTH) { return NEED_BYTES | get(dst + LENGTH); }
        if needed != 0 && work == 0 { return NEED_BYTES | needed as u32; }
        if hr != OK { return hr; }
        transfer(dst, if copy { src } else { 0 }, clip, dx as u32, dy as u32,
            (end_x - dx) as u32, (end_y - dy) as u32, sx as u32, sy as u32, sw, sh, mirror,
            fill, depth, source_key, sk, dest_key, dk, convert_rgb, work, snapshot as u32);
        change(dst, true);
        present(dst);
        OK
    }
}

// Roots use the creator's number, independent of the device and object namespaces.
// Each child adds one non-public reference until its own last release.
unsafe fn root_entry(head: u32, n: u32) -> u32 {
    if n == 0 { return 0; }
    for i in 0..ROOT_LIMIT {
        let p = objects(head) + ROOTS + i * 4;
        if get(p) == n { return p; }
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn root89(head: u32, n: u32, op: u32, value: u32) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let p = root_entry(head, n);
    if op == 0 {
        if n == 0 || p != 0 || !matches!(value, 8 | 9 | 19) { return INVALID; }
        for i in 0..ROOT_LIMIT {
            let at = objects(head) + ROOTS + i * 4;
            if get(at) == 0 || (get(at + 2) == 0 && get(at + 3) == 0
                && !root_queued(head, get(at))) {
                put(at, n);
                put(at + 1, value);
                put(at + 2, 1);
                put(at + 3, 0);
                return OK;
            }
        }
        return OUT_OF_MEMORY;
    }
    if p == 0 { return INVALID; }
    let refs = get(p + 2);
    let held = get(p + 3);
    let total = refs.saturating_add(held);
    if total == 0 || total >= OBJECT_BIT { return INVALID; }
    if op == 2 {
        if refs == 0 { return INVALID; }
        put(p + 2, refs - 1);
        return total - 1;
    }
    if total == OBJECT_BIT - 1 { return OUT_OF_MEMORY; }
    if op == 1 {
        put(p + 2, refs + 1);
        return total + 1;
    }
    if op != 3 { return INVALID; }
    let Some(row) = find(head, value, false, false) else { return INVALID };
    if get(row + ROOT_ID) != 0 || get(row + VERSION) + 10 * get(row + EX) != get(p + 1) {
        return INVALID;
    }
    put(row + ROOT_ID, n);
    put(p + 3, held + 1);
    OK
}

unsafe fn parent_root(head: u32, row: u32, at: u64, ready: u32) -> u32 {
    let n = get(row + ROOT_ID);
    if n == 0 { return UNSUPPORTED; }
    let p = root_entry(head, n);
    if p == 0 || get(p + 3) == 0 || get(p + 1) != get(row + VERSION) + get(row + EX) * 10 {
        return INVALID;
    }
    let hr = check(head, at, ready, 1);
    if hr != OK { return hr; }
    let refs = root89(head, n, 1, 0);
    if refs >= OBJECT_BIT { return refs; }
    output(at, 0, n);
    OK
}

unsafe fn additional9(
    head: u32, row: u32, width: u32, height: u32, at: u64, ready: u32, out: u64, size: u32,
) -> u32 {
    let tail = pp_tail(head);
    let source = check(head, at, ready, tail + 6);
    let target = check(head, out, size, 1);
    if source == INVALID || target == INVALID || overlaps(at, 4 * (tail + 6), out, 4)
        || !valid_surfaces(head, row) { return INVALID; }
    if source != OK { return source; }
    if target != OK { return target; }
    let w = if input(at, 0) == 0 { width } else { input(at, 0) };
    let h = if input(at, 1) == 0 { height } else { input(at, 1) };
    if input(at, tail) == 0 || get(row + PARAMETERS + 8) == 0
        || !valid_parameters(at, tail, get(row + EX) != 0, w, h) {
        output(out, 0, 0);
        return INVALID;
    }
    let count = input(at, 3).max(1);
    if !free_objects(head, count + 1) { return OUT_OF_MEMORY; }
    let chain = reserve(head, row, CHAIN8, 0, 14 + count, false);
    if chain == 0 { return OUT_OF_MEMORY; }
    put(chain + DETAIL, count);
    let p = body(head, chain);
    clear(p, 14);
    put(p, w);
    put(p + 1, h);
    put(p + 2, if input(at, 2) == 0 { 22 } else { input(at, 2) });
    put(p + 3, count);
    put(p + 6, input(at, 6));
    let window = input(at, tail - guest_width(head) / 4);
    put(p + 7, if window == 0 { get(objects(head) + DEVICE_WINDOW) } else { window });
    put(p + 8, 1);
    put(p + 9, u32::from(input(at, tail + 1) != 0));
    put(p + 10, input(at, tail + 2));
    put(p + 11, input(at, tail + 3));
    put(p + 13, input(at, tail + 5));
    for i in 0..count {
        let surface = reserve(head, row, SURFACE, 0, 0, true);
        put(surface + IMPLICIT, 0);
        put(surface + HELD, 1);
        put(surface + CONTAINER, get(chain));
        put(surface + FORMAT, get(p + 2));
        put(surface + DETAIL, w);
        put(surface + DETAIL + 1, h);
        put(surface + DETAIL + 2, 1);
        put(surface + DETAIL + 3, get(p + 11) & 1);
        put(p + 14 + i, get(surface));
    }
    answer(at, p, 4);
    output(out, 0, get(chain));
    OK
}

unsafe fn revised(entry: u32) {
    let rev = get(entry + REVISION).wrapping_add(1).max(1);
    put(entry + REVISION, rev);
    if rev == get(entry + SENT) { put(entry + SENT, 0); }
}

unsafe fn managed(head: u32, row: u32, commit: bool) -> u32 {
    for i in 0..row_count(head) {
        let entry = rows(head) + i * OBJECT_WORDS;
        if get(entry + ACTIVE) == 0 || get(entry + OWNER) != get(row) || get(entry + POOL) != 1
            || get(entry + KIND) > INDEX_BUFFER || get(entry + LENGTH) == 0 { continue; }
        if !commit {
            if object_row(head, get(entry)) != entry
                || !object_valid(head, row, get(entry), false) {
                return INVALID;
            }
            continue;
        }
        revised(entry);
        let kind = get(entry + KIND);
        if (TEXTURE..=CUBE).contains(&kind) {
            let meta = body(head, entry);
            for f in 0..faces(kind) {
                for l in 0..get(meta + LEVELS) {
                    let at = upload8(meta, kind, f, l);
                    if get(at) & 3 != 3 { put(at, 2 | (get(at) & 4)); }
                }
            }
        }
    }
    OK
}

unsafe fn evict(head: u32, row: u32) -> u32 {
    let hr = managed(head, row, false);
    if hr == OK { managed(head, row, true) } else { hr }
}

// Value records carry no arena pointers. Packet byte lengths include the header.
// Copied resource metadata uses a packet-relative offset in place of its live base.
const ITEM_HEADER: u32 = 15;
const PACKET_HEADER: u32 = 24;
const PACKET_MAGIC: u32 = 0x4439_0001;

unsafe fn hidden_chain(entry: u32, meta: u32) -> bool {
    let format = get(entry + FORMAT);
    get(meta + USAGE) & AUTOGEN != 0 && largest(meta) > 1
        && !compressed(format) && !depth_format(format) && !signed_format(format)
}

unsafe fn item_bytes(head: u32, entry: u32) -> u64 {
    let words = get(entry + LENGTH);
    let kind = get(entry + KIND);
    let mut bytes = u64::from(ITEM_HEADER + words) * 4;
    if words != 0 && kind <= INDEX_BUFFER {
        let p = body(head, entry);
        bytes += u64::from(if kind >= VERTEX_BUFFER { get(p + WIDTH) } else { get(p + SPAN) });
    }
    bytes
}

unsafe fn item_ready(head: u32, entry: u32, resident: u32) -> u32 {
    let kind = get(entry + KIND);
    if kind > INDEX_BUFFER { return OK; }
    if get(entry + DC_HANDLE) != 0 { return INVALID; }
    if get(entry + LENGTH) == 0 { return if kind == SURFACE { OK } else { INVALID }; }
    let p = body(head, entry);
    if kind >= VERTEX_BUFFER {
        if get(p + NESTING) != 0 { return INVALID; }
    } else {
        for face in 0..faces(kind) {
            for level in 0..get(p + LEVELS) {
                if get(lock_row(p, face, level)) != 0 { return INVALID; }
            }
        }
    }
    if resident < get(p + SPAN) { NEED_BYTES | get(p + SPAN) } else { OK }
}

unsafe fn write_item(head: u32, row: u32, entry: u32, packet: u64, cursor: u32) -> u32 {
    let at = packet + u64::from(cursor);
    let kind = get(entry + KIND);
    let words = get(entry + LENGTH);
    let size = item_bytes(head, entry) as u32;
    let data = (ITEM_HEADER + words) * 4;
    output(at, 0, size);
    output(at, 1, get(entry));
    output(at, 2, kind);
    output(at, 3, get(entry + FORMAT));
    output(at, 4, get(entry + POOL));
    output(at, 5, get(entry + REVISION));
    output(at, 6, get(entry + SENT));
    output(at, 7, words);
    output(at, 8, size - data);
    answer(at + 36, entry + DETAIL, 4);
    let body_at = at + u64::from(ITEM_HEADER * 4);
    let p = body(head, entry);
    let mut levels = 0;
    if words != 0 {
        answer(body_at, p, words);
        if kind <= INDEX_BUFFER {
            let buffer = kind >= VERTEX_BUFFER;
            let source = if buffer { level_base(p, kind, 0, 0, 0) } else { pair(p) };
            output(body_at, BASE, cursor + data);
            output(body_at, BASE + 1, 0);
            output(body_at, SPAN, size - data);
            if buffer { output(body_at, CURRENT, 0); }
            copy_nonoverlapping(source as *const u8, (at + u64::from(data)) as *mut u8,
                (size - data) as usize);
            if (TEXTURE..=CUBE).contains(&kind) && get(row + VERSION) == 9
                && hidden_chain(entry, p) {
                levels = 32 - largest(p).leading_zeros();
            }
        }
    }
    output(at, 13, levels);
    output(at, 14, get(entry + SHARE));
    cursor + size
}

unsafe fn sent(head: u32, entry: u32) {
    put(entry + SENT, get(entry + REVISION));
    let kind = get(entry + KIND);
    if (TEXTURE..=CUBE).contains(&kind) {
        let p = body(head, entry);
        for f in 0..faces(kind) {
            for l in 0..get(p + LEVELS) { put(upload8(p, kind, f, l), 0); }
        }
    }
}

unsafe fn packet_space(head: u32, out: u64, ready: u32, bytes: u64) -> u32 {
    if bytes > u64::from(MAX_SPAN) { return OUT_OF_MEMORY; }
    if out == 0 { return if ready == 0 { NEED_BYTES | bytes as u32 } else { INVALID }; }
    check_bytes(head, out, ready, bytes as u32)
}

// Probe revision and storage before asking for pages. A completion for an older
// unlock cannot consume a newer revision, even on a rename back to the same base.
#[no_mangle]
pub unsafe extern "C" fn upload89(
    head: u32, id: u32, number: u32, op: u32, revision: u32, resident: u32,
    lo: u32, hi: u32, ready: u32,
) -> u32 {
    queue_upload89(head, id, number, op, revision, resident, lo, hi, ready, false)
}

unsafe fn queue_upload89(
    head: u32, id: u32, number: u32, op: u32, revision: u32, resident: u32,
    lo: u32, hi: u32, ready: u32, queued: bool,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let entry = resource_entry(head, row, number);
    if entry == 0 { return INVALID; }
    let out = address(lo, hi);
    let p = body(head, entry);
    let kind = get(entry + KIND);
    if op == 0 {
        let hr = check(head, out, ready, 6);
        if hr != OK { return hr; }
        output(out, 0, get(entry + REVISION));
        output(out, 1, get(entry + SENT));
        answer(out + 8, p, 3);
        output(out, 5, get(p + CURRENT));
        return OK;
    }
    if revision == 0 || revision != get(entry + REVISION) { return INVALID; }
    let texture = (TEXTURE..=CUBE).contains(&kind);
    if op == 9 && (!texture || get(entry + POOL) == 2) {
        return if queued { NO_PACKET } else { OK };
    }
    if op == 16 {
        if !texture || get(row + VERSION) != 9 { return INVALID; }
        if !hidden_chain(entry, p) { return if queued { NO_PACKET } else { OK }; }
    } else if op != 1 && op != 9 { return INVALID; }
    let bytes = 24 + item_bytes(head, entry);
    let space = packet_space(head, out, ready, bytes);
    if space == INVALID { return INVALID; }
    let hr = item_ready(head, entry, resident);
    if hr != OK { return hr; }
    if space != OK { return space; }
    output(out, 0, PACKET_MAGIC);
    output(out, 1, bytes as u32);
    output(out, 2, id);
    output(out, 3, get(row + VERSION));
    output(out, 4, op);
    output(out, 5, get(row + CURRENT_PALETTE));
    write_item(head, row, entry, out, 24);
    sent(head, entry);
    OK
}

unsafe fn packet_entry(
    head: u32, row: u32, index: u32, draw: bool, up: bool, indexed: bool, back: u32,
) -> u32 {
    if back != 0 { return if index == 0 { object_row(head, back) } else { 0 }; }
    let live = row + LIVE;
    if index < 5 {
        let n = get(row + TARGETS + 3 * index);
        return if n == 0 { 0 } else { object_row(head, n) };
    }
    if !draw { return 0; }
    let cell = DECL + index - 5;
    if cell >= CELLS {
        if get(row + VERSION) != 8 { return 0; }
        return if cell == CELLS { shader8(head, row, VS8, get(live + VERTEX8)) }
            else { shader8(head, row, PS8, get(live + PIXEL8)) };
    }
    if (cell == INDICES && (up || !indexed)) || (up && cell == SOURCES) { return 0; }
    let n = get(live + cell);
    if n == 0 { return 0; }
    for k in DECL..cell {
        if !(up && k == SOURCES) && get(live + k) == n { return 0; }
    }
    object_row(head, n)
}

unsafe fn release_up(head: u32, live: u32, indexed: bool, eight: bool, failed: bool) {
    if !failed || !indexed {
        rebind(head, get(live + SOURCES), 0);
        put(live + SOURCES, 0);
        if !failed {
            put(live + OFFSETS, 0);
            put(live + STRIDES, 0);
        }
    }
    if indexed {
        rebind(head, get(live + INDICES), 0);
        put(live + INDICES, 0);
        if eight { put(live + BASE8, 0); }
    }
}

// One call validates, measures, copies and only then commits the draw's side effects.
// Never publish a pointer to a vertex, a shader, a mutable palette or a live state block.
#[no_mangle]
pub unsafe extern "C" fn record89(
    head: u32, id: u32, slot: u32, ty: u32, count: u32, start: u32, min: u32,
    vertices: u32, base: u32, stride: u32, format: u32, current: u32,
    vl: u32, vh: u32, vr: u32, il: u32, ih: u32, ir: u32, resident: u32,
    lo: u32, hi: u32, ready: u32,
) -> u32 {
    queue_record89(head, id, slot, ty, count, start, min, vertices, base, stride, format,
        current, vl, vh, vr, il, ih, ir, resident, lo, hi, ready, false)
}

unsafe fn queue_record89(
    head: u32, id: u32, slot: u32, ty: u32, count: u32, start: u32, min: u32,
    vertices: u32, base: u32, stride: u32, format: u32, current: u32,
    vl: u32, vh: u32, vr: u32, il: u32, ih: u32, ir: u32, resident: u32,
    lo: u32, hi: u32, ready: u32, queued: bool,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    if !valid_live(head, row) || !valid_surfaces(head, row) || current > 1 { return INVALID; }
    let eight = get(row + VERSION) == 8;
    let first = if eight { 70 } else { 81 };
    let draw = slot >= first && slot < first + 4;
    let up = draw && slot >= first + 2;
    let indexed = draw && (slot - first) & 1 != 0;
    let clear = slot == if eight { 36 } else { 43 };
    let present = slot == 3 || if eight { slot == 15 } else {
        slot == 17 || (slot == 121 && get(row + EX) != 0)
    };
    let mut back = 0;
    let mut chain = object_row(head, get(row + CHAIN));
    let mut params = row + PARAMETERS;
    if !draw && !clear && !present { return UNSUPPORTED; }
    let live = row + LIVE;
    let v = address(vl, vh);
    let i = address(il, ih);
    let out = address(lo, hi);
    let mut vb = 0;
    let mut ib = 0;
    let mut total = 0;
    let mut drawable = true;
    let mut mixed = false;
    let mut pixel = get(live + PS);
    if clear {
        let depth = get(row + Z_BUFFER);
        if ty & 7 == 0 || (ty & 6 != 0 && depth == 0) { return INVALID; }
        if ty & 4 != 0 {
            let f = get(object_row(head, depth) + FORMAT);
            if f != 75 && (eight || f != INTZ) { return INVALID; }
        }
        if v != 0 {
            if count == 0 { return if queued { NO_PACKET } else { OK }; }
            if count > MAX_SPAN / 16 { return INVALID; }
            vb = count * 16;
        }
    } else if present {
        if get(row + STATUS) != OK { return if get(row + EX) != 0 { REMOVED } else { LOST }; }
        if slot == 3 && ty != get(row + CHAIN) {
            chain = object_row(head, ty);
            if !object_valid(head, row, ty, false) || get(chain + KIND) != CHAIN8
                || !children8(head, row, chain) { return INVALID; }
            back = get(chain_buffers(head, chain));
            params = body(head, chain);
        } else { back = get(row + BACK); }
        if v != 0 { vb = 16; }
        if i != 0 { ib = 16; }
    } else {
        if eight && up && count == 0 { return if queued { NO_PACKET } else { OK }; }
        let n = u64::from(count);
        let elements = match ty {
            1 => n,
            2 => n * 2,
            3 => n + 1,
            4 => n * 3,
            5 | 6 => n + 2,
            _ => 0,
        };
        let mut bad = count == 0 || elements == 0 || elements > u64::from(u32::MAX);
        total = elements as u32;
        let mut reads_zero = true;
        if eight {
            let vertex = get(live + VERTEX8);
            pixel = get(live + PIXEL8);
            let ps = shader8(head, row, PS8, pixel);
            if get(row + SCENE) == 0 || vertex & 15 == 0
                || (vertex & 1 != 0 && shader8(head, row, VS8, vertex) == 0)
                || (pixel != 0 && ps == 0) { return INVALID; }
            if current == 0 && vertex & 1 == 0 && ps != 0 && get(body(head, ps)) & 255 <= 3 {
                pixel = 0;
            }
        } else {
            let decl = get(live + DECL);
            bad |= decl == 0;
            if decl != 0 {
                let d = object_row(head, decl);
                let fvf = get(d + FORMAT);
                bad |= fvf != 0 && fvf & 14 == 0;
                reads_zero = fvf != 0;
                let mut transformed = fvf & 14 == 4;
                for k in 0..get(d + LENGTH) / 2 - 1 {
                    let element = body(head, d) + 2 * k;
                    reads_zero |= get(element) & 65535 == 0;
                    transformed |= (get(element + 1) >> 16) & 255 == 9;
                }
                let vs = get(live + VS);
                mixed = vs != 0 && get(row + SOFTWARE) == 0 && get(row + MIXED_REFUSED) == 0
                    && get(object_row(head, vs) + DETAIL) != 0 && !transformed;
            }
        }
        if up {
            let reach = if indexed { u64::from(min) + u64::from(vertices) } else { elements };
            bad |= stride == 0 || reach == 0 || v == 0 || (indexed && i == 0);
            if !bad {
                if reach > u64::from(MAX_SPAN / stride.max(1)) { return INVALID; }
                vb = reach as u32 * stride;
                if indexed {
                    let bytes = elements * if format == 102 { 4 } else { 2 };
                    if bytes > u64::from(MAX_SPAN) { return INVALID; }
                    ib = bytes as u32;
                }
            }
        } else {
            if reads_zero && get(live + SOURCES) == 0 {
                if eight && !indexed { return INVALID; }
                drawable = false;
            } else if !eight && reads_zero && get(live + STRIDES) == 0 { return INVALID; }
            if indexed && get(live + INDICES) == 0 { drawable = false; }
        }
        if bad {
            if up && !eight { release_up(head, live, indexed, false, true); }
            return INVALID;
        }
    }
    let a = if vb == 0 { OK } else { check_bytes(head, v, vr, vb) };
    let b = if ib == 0 { OK } else { check_bytes(head, i, ir, ib) };
    if a == INVALID || b == INVALID || (vb != 0 && ib != 0 && overlaps(v, vb, i, ib)) {
        return INVALID;
    }
    let mut palette = 0;
    for k in 0..get(row + PALETTE_COUNT) {
        let p = row + PALETTES + k * 257;
        if get(p) == get(row + CURRENT_PALETTE) { palette = p + 1; }
    }
    let state_words = LIGHTS + 1 + get(live + LIGHTS) * LIGHT_ROW;
    let display = if present { 14 + 385 } else { 0 };
    let fixed = (PACKET_HEADER + 15 + state_words + display + 256 * u32::from(palette != 0)) * 4;
    let mut bytes = u64::from(fixed) + u64::from(vb) + u64::from(ib);
    let mut items = 0;
    let mut shortage = OK;
    for k in 0..7 + CELLS - DECL {
        let entry = packet_entry(head, row, k, draw, up, indexed, back);
        if entry == 0 { continue; }
        let hr = item_ready(head, entry, resident);
        if hr == INVALID { return INVALID; }
        if shortage == OK { shortage = hr; }
        bytes += item_bytes(head, entry);
        items += 1;
    }
    let space = packet_space(head, out, ready, bytes);
    if space == INVALID || (out != 0 && ((vb != 0 && overlaps(v, vb, out, bytes as u32))
        || (ib != 0 && overlaps(i, ib, out, bytes as u32)))) { return INVALID; }
    if a != OK { return a; }
    if b != OK { return b; }
    if shortage != OK { return shortage; }
    if space != OK { return space; }
    if mixed {
        put(row + MIXED_REFUSED, 1);
        if up { release_up(head, live, indexed, false, true); }
        return INVALID;
    }
    output(out, 0, PACKET_MAGIC);
    output(out, 1, bytes as u32);
    output(out, 2, id);
    output(out, 3, get(row + VERSION));
    output(out, 4, slot);
    output(out, 5, ty);
    output(out, 6, if clear { vb / 16 } else { count });
    output(out, 7, start);
    output(out, 8, min);
    output(out, 9, vertices);
    output(out, 10, if eight { get(live + BASE8) } else { base });
    output(out, 11, stride);
    output(out, 12, format);
    output(out, 13, total);
    output(out, 14, drawable as u32);
    output(out, 15, pixel);
    output(out, 16, get(row + SOFTWARE));
    output(out, 17, state_words);
    output(out, 18, get(row + CURRENT_PALETTE));
    output(out, 19, u32::from(palette != 0));
    output(out, 20, items);
    output(out, 21, fixed);
    output(out, 22, vb);
    output(out, 23, ib);
    let targets = out + u64::from(PACKET_HEADER * 4);
    if present {
        output(targets, 0, back);
        write_bytes((targets + 4) as *mut u8, 0, 56);
    } else { answer(targets, row + TARGETS, 15); }
    let states = out + u64::from((PACKET_HEADER + 15) * 4);
    answer(states, live, state_words);
    let extra = states + u64::from(state_words * 4);
    if present {
        answer(extra, params, 14);
        answer(extra + 56, row + GAMMA_SET, 385);
    }
    if palette != 0 { answer(extra + u64::from(display * 4), palette, 256); }
    let mut cursor = fixed;
    if vb != 0 {
        copy_nonoverlapping(v as *const u8, (out + u64::from(cursor)) as *mut u8, vb as usize);
        cursor += vb;
    }
    if ib != 0 {
        copy_nonoverlapping(i as *const u8, (out + u64::from(cursor)) as *mut u8, ib as usize);
        cursor += ib;
    }
    for k in 0..7 + CELLS - DECL {
        let entry = packet_entry(head, row, k, draw, up, indexed, back);
        if entry != 0 { cursor = write_item(head, row, entry, out, cursor); }
    }
    if draw && drawable {
        for k in 5..5 + CELLS - DECL {
            let entry = packet_entry(head, row, k, true, up, indexed, 0);
            if entry != 0 && get(entry + KIND) <= INDEX_BUFFER { sent(head, entry); }
        }
    }
    if up { release_up(head, live, indexed, eight, false); }
    if present {
        let extra = get(chain + KIND) == CHAIN8;
        let cell = chain + DETAIL + u32::from(extra);
        let covered = get(row + EX) != 0 && get(row + OCCLUDED) != 0;
        // The implicit chain counts the attempt. An additional chain counts D3D_OK.
        if !extra || !covered { put(cell, get(cell).wrapping_add(1)); }
        if covered { return 0x0876_0878; }
    }
    OK
}

// GDI creates the handle. The lock and the face/level that owns it belong here.
#[no_mangle]
pub unsafe extern "C" fn dc9(
    head: u32, id: u32, number: u32, face: u32, level: u32, slot: u32, handle: u32,
    resident: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let entry = resource_entry(head, row, number);
    if entry == 0 || get(row + VERSION) != 9 || !matches!(get(entry + FORMAT), 21..=25) {
        return INVALID;
    }
    let p = body(head, entry);
    let kind = get(entry + KIND);
    if !matches!(kind, SURFACE | TEXTURE | CUBE) || !present(p, kind, face, level)
        || !lockable(entry, p) || handle == 0 { return INVALID; }
    let place = face * get(p + LEVELS) + level;
    if slot == 16 {
        if get(entry + DC_HANDLE) != handle || get(entry + DC_PLACE) != place { return INVALID; }
        put(entry + DC_HANDLE, 0);
        put(entry + DC_PLACE, 0);
        let lock = lock_row(p, face, level);
        put(lock, 1);
        put(lock + 1, 0);
        return unlock_image(entry, p, face, level, true, false);
    }
    if slot != 15 { return INVALID; }
    let at = address(lo, hi);
    let ptr = guest_width(head);
    let hr = check_bytes(head, at, ready, ptr);
    if hr != OK { return hr; }
    let hr = item_ready(head, entry, resident);
    if hr != OK { return hr; }
    put(entry + DC_HANDLE, handle);
    put(entry + DC_PLACE, place);
    pointer(at, handle as i32 as i64 as u64, ptr);
    OK
}

const PRIVATE_LIMIT: u32 = (PAGES * PAGE_WORDS - 4) * 4;

unsafe fn private_valid(head: u32, row: u32, entry: u32) -> bool {
    let mut count = 0;
    for i in 0..row_count(head) {
        let p = rows(head) + i * OBJECT_WORDS;
        if get(p + ACTIVE) != 0 && get(p + KIND) == PRIVATE && get(p + DETAIL) == get(entry) {
            if object_row(head, get(p)) != p || !object_valid(head, row, get(p), false) {
                return false;
            }
            for page in 0..get(p + LENGTH).div_ceil(PAGE_WORDS) {
                if get(page_map(head) + get(p + PAGE) + page) != get(p) { return false; }
            }
            count += 1;
        }
    }
    get(entry + PRIVATE_COUNT) == count
}

#[no_mangle]
pub unsafe extern "C" fn private89(
    head: u32, id: u32, number: u32, view: u32, face: u32, level: u32, slot: u32,
    flags: u32, length: u32, gl: u32, gh: u32, gr: u32, dl: u32, dh: u32, dr: u32,
    sl: u32, sh: u32, sr: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    if !object_valid(head, row, number, false) || !(4..=6).contains(&slot) { return INVALID; }
    let entry = object_row(head, number);
    let kind = get(entry + KIND);
    if kind > INDEX_BUFFER || view > 1 || (view == 0 && (face | level) != 0)
        || (view != 0 && (!(TEXTURE..=CUBE).contains(&kind) || get(entry + LENGTH) == 0
            || !present(body(head, entry), kind, face, level))) { return INVALID; }
    let guid = address(gl, gh);
    let data = address(dl, dh);
    let size = address(sl, sh);
    let hr = check(head, guid, gr, 4);
    if hr != OK { return hr; }
    let place = view * (1 + face * 32 + level);
    let mut found = 0;
    if !private_valid(head, row, entry) { return INVALID; }
    for i in 0..row_count(head) {
        let item = rows(head) + i * OBJECT_WORDS;
        if get(item + ACTIVE) == 0 || get(item + KIND) != PRIVATE
            || get(item + DETAIL) != number || get(item + DETAIL + 1) != place { continue; }
        let mut same = true;
        for k in 0..4 { same &= get(body(head, item) + k) == input(guid, k); }
        if same { found = item; break; }
    }
    if slot == 4 {
        if flags & 1 != 0 { return UNSUPPORTED; }
        if length > PRIVATE_LIMIT { return OUT_OF_MEMORY; }
        let hr = check_bytes(head, data, dr, length);
        if overlaps(guid, 16, data, length) { return INVALID; }
        if hr != OK { return hr; }
        let item = reserve(head, row, PRIVATE, 1, 4 + length.div_ceil(4), true);
        if item == 0 { return OUT_OF_MEMORY; }
        put(item + DETAIL, number);
        put(item + DETAIL + 1, place);
        put(item + DETAIL + 3, length);
        let p = body(head, item);
        copy_nonoverlapping(guid as *const u8, word(p).cast(), 16);
        if length != 0 {
            copy_nonoverlapping(data as *const u8, word(p + 4).cast(), length as usize);
        }
        if found != 0 { retire(head, found); }
        else { put(entry + PRIVATE_COUNT, get(entry + PRIVATE_COUNT) + 1); }
        return OK;
    }
    if found == 0 { return NOT_FOUND; }
    if slot == 6 {
        retire(head, found);
        put(entry + PRIVATE_COUNT, get(entry + PRIVATE_COUNT) - 1);
        return OK;
    }
    let hr = check(head, size, sr, 1);
    if overlaps(size, 4, guid, 16) { return INVALID; }
    if hr != OK { return hr; }
    let n = get(found + DETAIL + 3);
    if data != 0 {
        if overlaps(data, n, size, 4) || overlaps(data, n, guid, 16) { return INVALID; }
        if input(size, 0) < n {
            output(size, 0, n);
            return NOT_FOUND + 1;
        }
        let hr = check_bytes(head, data, dr, n);
        if hr != OK { return hr; }
        if n != 0 {
            copy_nonoverlapping(word(body(head, found) + 4).cast::<u8>(), data as *mut u8,
                n as usize);
        }
    }
    output(size, 0, n);
    OK
}

fn expand_channel(v: u32, bits: u32) -> u32 {
    let c = v & ((1 << bits) - 1);
    (c << (8 - bits)) | (c >> (bits * 2 - 8))
}

unsafe fn colour9(at: u64, format: u32) -> u32 {
    if format <= 22 { return input(at, 0) | if format == 22 { 0xff00_0000 } else { 0 }; }
    let v = u32::from(read_unaligned(at as *const u16));
    let alpha = if format == 25 && v & 32768 == 0 { 0 }
        else if format == 26 { expand_channel(v >> 12, 4) } else { 255 };
    let bits = if format >= 26 { 4 } else { 5 };
    let green = if format == 23 { 6 } else { bits };
    (alpha << 24) | (expand_channel(v >> (bits + green), bits) << 16)
        | (expand_channel(v >> bits, green) << 8) | expand_channel(v, bits)
}

unsafe fn image_view(head: u32, row: u32, n: u32, face: u32, level: u32) -> u32 {
    if !object_valid(head, row, n, false) { return 0; }
    let entry = object_row(head, n);
    let kind = get(entry + KIND);
    if !matches!(kind, SURFACE | TEXTURE | CUBE) || get(entry + POOL) != 0
        || get(entry + FORMAT) == NULL_FORMAT { return 0; }
    if get(entry + LENGTH) == 0 {
        if kind != SURFACE || face != 0 || level != 0 { return 0; }
    } else if !present(body(head, entry), kind, face, level) { return 0; }
    entry
}

unsafe fn image_usage(head: u32, entry: u32) -> u32 {
    if get(entry + LENGTH) == 0 { get(entry + DETAIL + 2) }
    else { get(body(head, entry) + USAGE) }
}

// Equal extents in RAM follow the JS byte moves. Filtered copies and depth
// carry both image descriptions to the renderer and never invent readback pixels.
#[no_mangle]
pub unsafe extern "C" fn stretch9(
    head: u32, id: u32, src: u32, sf: u32, sl: u32, dst: u32, df: u32, dl: u32, filter: u32,
    rl: u32, rh: u32, rr: u32, tl: u32, th: u32, tr: u32, read: u32, write: u32,
    lo: u32, hi: u32, ready: u32,
) -> u32 {
    queue_stretch9(head, id, src, sf, sl, dst, df, dl, filter, rl, rh, rr, tl, th, tr,
        read, write, lo, hi, ready, false)
}

unsafe fn queue_stretch9(
    head: u32, id: u32, src: u32, sf: u32, sl: u32, dst: u32, df: u32, dl: u32, filter: u32,
    rl: u32, rh: u32, rr: u32, tl: u32, th: u32, tr: u32, read: u32, write: u32,
    lo: u32, hi: u32, ready: u32, queued: bool,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    if filter > 2 || get(row + VERSION) != 9 { return INVALID; }
    let a = image_view(head, row, src, sf, sl);
    let b = image_view(head, row, dst, df, dl);
    if a == 0 || b == 0 { return INVALID; }
    let f = get(a + FORMAT);
    let g = get(b + FORMAT);
    let depth = depth_format(f);
    let target = image_usage(head, b) & 1 != 0;
    if depth != depth_format(g) || (depth && f != g)
        || (!depth && !target && (get(b + KIND) != SURFACE || get(a + KIND) != SURFACE
            || image_usage(head, a) & 1 != 0)) { return INVALID; }
    let rect = address(rl, rh);
    let to = address(tl, th);
    let r = if rect == 0 { OK } else { check(head, rect, rr, 4) };
    let t = if to == 0 { OK } else { check(head, to, tr, 4) };
    if r == INVALID || t == INVALID || (rect != 0 && to != 0 && overlaps(rect, 16, to, 16)) {
        return INVALID;
    }
    if r != OK { return r; }
    if t != OK { return t; }
    let sw = view_size(head, a, sl, 0);
    let sh = view_size(head, a, sl, 1);
    let dw = view_size(head, b, dl, 0);
    let dh = view_size(head, b, dl, 1);
    if !bounds(rect, sw, sh, 1, false) || !bounds(to, dw, dh, 1, false) { return INVALID; }
    let x = if rect == 0 { 0 } else { input(rect, 0) };
    let y = if rect == 0 { 0 } else { input(rect, 1) };
    let w = if rect == 0 { sw } else { input(rect, 2) - x };
    let h = if rect == 0 { sh } else { input(rect, 3) - y };
    let dx = if to == 0 { 0 } else { input(to, 0) };
    let dy = if to == 0 { 0 } else { input(to, 1) };
    let width = if to == 0 { dw } else { input(to, 2) - dx };
    let height = if to == 0 { dh } else { input(to, 3) - dy };
    let scale = w != width || h != height;
    let same = src == dst && sf == df && sl == dl;
    if (depth && (scale || w != sw || h != sh || width != dw || height != dh))
        || (scale && (!target || same)) { return INVALID; }
    let left = item_ready(head, a, read);
    let right = item_ready(head, b, write);
    if left == INVALID || right == INVALID { return INVALID; }
    if left != OK { return left; }
    if right != OK { return right; }
    let twins = matches!((f, g), (21, 22) | (22, 21) | (24, 25) | (25, 24) | (26, 30) | (30, 26));
    let raw = f == g || twins;
    let external = depth || scale || get(a + LENGTH) == 0 || get(b + LENGTH) == 0
        || (target && !same && f != g && (image_usage(head, a) & 1 != 0
            || get(row + FEATURES) & 16 != 0));
    if !external && ((!raw && (!matches!(f, 21..=26 | 30) || !matches!(g, 21..=26 | 30)))
        || (compressed(f) && (!fits_block(x, x + w, sw, dx, dw)
            || !fits_block(y, y + h, sh, dy, dh)))) { return INVALID; }
    if queued || external {
        let bytes = 80 + item_bytes(head, a) + item_bytes(head, b);
        let out = address(lo, hi);
        let hr = packet_space(head, out, ready, bytes);
        if out != 0 && ((rect != 0 && overlaps(rect, 16, out, bytes as u32))
            || (to != 0 && overlaps(to, 16, out, bytes as u32))) { return INVALID; }
        if hr != OK { return hr; }
        output(out, 0, PACKET_MAGIC);
        output(out, 1, bytes as u32);
        output(out, 2, id);
        output(out, 3, 9);
        output(out, 4, 34);
        output(out, 5, filter);
        output(out, 6, src);
        output(out, 7, sf);
        output(out, 8, sl);
        output(out, 9, dst);
        output(out, 10, df);
        output(out, 11, dl);
        output(out, 12, x);
        output(out, 13, y);
        output(out, 14, x + w);
        output(out, 15, y + h);
        output(out, 16, dx);
        output(out, 17, dy);
        output(out, 18, dx + width);
        output(out, 19, dy + height);
        let cursor = write_item(head, row, a, out, 80);
        write_item(head, row, b, out, cursor);
        if external {
            revised(b);
            return OK;
        }
    }
    let source = body(head, a);
    let dest = body(head, b);
    let sp = pitch(f, sw, get(source + OPTIONS));
    let dp = pitch(g, dw, get(dest + OPTIONS));
    let from = level_base(source, get(a + KIND), f, sf, sl)
        + u64::from(units(f, y) * sp + units(f, x) * unit(f));
    let into = level_base(dest, get(b + KIND), g, df, dl)
        + u64::from(units(g, dy) * dp + units(g, dx) * unit(g));
    let bytes = units(f, w) * unit(f);
    let rows = units(f, h);
    if raw && sp == bytes && dp == bytes {
        core::ptr::copy(from as *const u8, into as *mut u8, (bytes * rows) as usize);
    } else {
        for j in 0..rows {
            let at = from + u64::from(j * sp);
            let out = into + u64::from(j * dp);
            if raw { core::ptr::copy(at as *const u8, out as *mut u8, bytes as usize); }
            else {
                for k in 0..w {
                    store_pixel(out + u64::from(k * unit(g)), g,
                        colour9(at + u64::from(k * unit(f)), f));
                }
            }
        }
    }
    revised(b);
    if get(b + KIND) != SURFACE {
        part8(dest, get(b + KIND), df, dl, dx, dy, dx + width, dy + height);
    }
    OK
}

// Reserve enough free rows and pages alongside the old surfaces. In particular a public
// Ex back buffer may outlive this Reset and must keep every byte of its old allocation.
unsafe fn reset_space(
    head: u32, row: u32, at: u64, tail: u32, w: u32, h: u32, base: u64, resident: u32,
) -> u32 {
    let count = input(at, 3).max(1);
    let needed = surface_count(at, tail);
    let mut bytes = 0u64;
    for usage in 1..=1 + (needed - count) {
        let options = if usage == 1 { (input(at, tail + 3) & 1) * LOCKABLE } else { 0 };
        let mut format = input(at, if usage == 1 { 2 } else { tail + 2 });
        if usage == 1 && tail != 7 && format == 0 { format = 22; }
        if !valid_spec(head, 27 + usage, w, h, 1, 1, usage, format, 0, options, row) {
            return INVALID;
        }
        let size = storage_size(SURFACE, w, h, 1, 1, format, options);
        if size == 0 { return OUT_OF_MEMORY; }
        bytes += u64::from(size) * u64::from(if usage == 1 { count } else { 1 });
    }
    if bytes > MAX_SPAN as u64 || get(ranges(head)) > row_count(head) - needed {
        return OUT_OF_MEMORY;
    }
    let mut pages = 0;
    for i in 0..page_count(head) {
        pages += u32::from(get(page_map(head) + i) == 0);
        if pages == needed { break; }
    }
    if pages < needed { return OUT_OF_MEMORY; }
    if base != 0 && overlaps(at, 4 * (tail + 6), base, bytes as u32) { return INVALID; }
    packet_space(head, base, resident, bytes)
}

unsafe fn reset_attach(head: u32, row: u32, mut base: u64) {
    let map = page_map(head);
    let mut page = 0;
    for i in BACK..=AUTO_Z {
        let number = get(row + i);
        if number == 0 { continue; }
        let entry = object_row(head, number);
        let w = get(entry + DETAIL);
        let h = get(entry + DETAIL + 1);
        let usage = get(entry + DETAIL + 2);
        let options = get(entry + DETAIL + 3) * LOCKABLE;
        let size = storage_size(SURFACE, w, h, 1, 1, get(entry + FORMAT), options);
        while get(map + page) != 0 { page += 1; }
        put(map + page, number);
        put(entry + PAGE, page);
        put(entry + LENGTH, PAGE_WORDS);
        attach_payload(head, entry, base as u32, (base >> 32) as u32, size, 27 + usage,
            w, h, 1, 1, usage, options);
        base += size as u64;
    }
}

#[no_mangle]
pub unsafe extern "C" fn reset_storage89(
    head: u32, id: u32, width: u32, height: u32, refused: u32, lo: u32, hi: u32, ready: u32,
    low: u32, high: u32, resident: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let at = address(lo, hi);
    let base = address(low, high);
    if get(row + VERSION) == 8 {
        reset8(head, row, width, height, refused, at, ready, true, base, resident)
    } else {
        reset9(head, row, width, height, refused, at, ready, true, base, resident)
    }
}

// Obtain the allocation and revision from upload89(0). A retry must still refer to
// this resource, this generation of its contents and this exact guest allocation.
#[no_mangle]
pub unsafe extern "C" fn lock89(
    head: u32, id: u32, number: u32, a: u32, b: u32, c: u32, view: u32, rename: u32,
    revision: u32, low: u32, high: u32, resident: u32, lo: u32, hi: u32, ready: u32,
    al: u32, ah: u32, ar: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let entry = resource_entry(head, row, number);
    if entry == 0 || revision == 0 || revision != get(entry + REVISION)
        || pair(body(head, entry)) != address(low, high) { return INVALID; }
    let eight = get(row + VERSION) == 8;
    let kind = get(entry + KIND);
    let slot = if kind >= VERTEX_BUFFER { 11 }
        else if kind == SURFACE || view & 1 != 0 {
            if eight || kind == VOLUME { 9 } else { 13 }
        } else if eight { 16 } else { 19 };
    payload(head, id, number, slot, a, b, c, lo, hi, ready, al, ah, ar, resident, view, rename)
}

// Shared D3D9 objects have separate lockable guest allocations. The renderer identifies
// their common texture by the KMT key in every item. The last public holder closes the key.
#[no_mangle]
pub unsafe extern "C" fn share9(
    head: u32, id: u32, number: u32, root: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let entry = resource_entry(head, row, number);
    if entry == 0 || get(row + VERSION) != 9 || get(entry + POOL) != 0
        || get(entry + IMPLICIT) != 0 || get(entry + DETAIL) != 0 || get(entry + REFS) == 0
        || get(entry + SHARE) != 0 { return INVALID; }
    let next = objects(head) + SHARE_NEXT + root % 255;
    let serial = get(next);
    if serial >= 1 << 20 { return OUT_OF_MEMORY; }
    let at = address(lo, hi);
    let ptr = guest_width(head);
    let hr = check_bytes(head, at, ready, ptr);
    if hr != OK { return hr; }
    let key = 0xc000_0100 + 4 * (((root % 255) << 20) + serial);
    put(next, serial + 1);
    put(entry + SHARE, key);
    put(entry + SHARE_OPEN, 1);
    pointer(at, u64::from(key), ptr);
    OK
}

#[no_mangle]
pub unsafe extern "C" fn open_share9(
    head: u32, id: u32, key: u32, width: u32, height: u32, levels: u32, usage: u32,
    format: u32, target: u32, low: u32, high: u32, resident: u32,
    lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    if get(row + VERSION) != 9 || key == 0 || target > 1 { return INVALID; }
    let expected = if levels != 0 { levels } else { 32 - width.max(height).leading_zeros() };
    let mut matched = false;
    for i in 0..row_count(head) {
        let entry = rows(head) + i * OBJECT_WORDS;
        if get(entry + ACTIVE) != 1 || get(entry + SHARE) != key
            || get(entry + SHARE_OPEN) == 0 { continue; }
        let Some(owner) = find(head, get(entry + OWNER), false, false) else { return INVALID };
        if resource_entry(head, owner, get(entry)) != entry { return INVALID; }
        let meta = body(head, entry);
        if (get(entry + KIND) != TEXTURE && get(meta + CREATE_SLOT) != 28)
            || get(entry + FORMAT) != format || get(meta + WIDTH) != width
            || get(meta + HEIGHT) != height || get(meta + LEVELS) != expected { return INVALID; }
        matched = true;
        break;
    }
    if !matched || (target != 0 && expected != 1) { return INVALID; }
    let slot = if target == 0 { 23 } else { 28 };
    let hr = make_resource(head, id, slot, width, height, 1, levels,
        if target == 0 { usage } else { 0 }, format, 0, 0, low, high, resident,
        lo, hi, ready, resident);
    if hr != OK { return hr; }
    let opened = object_row(head, input(address(lo, hi), 0));
    put(opened + SHARE, key);
    put(opened + SHARE_OPEN, 1);
    OK
}

// Old interfaces have lifetimes independent of the device. The viewport keeps its
// light list even while detached. LINK7 indexes just the attached lights for lighting.
const FIRST_LAMP: u32 = 22;
const BACKGROUND: u32 = 23;
const NEXT_LAMP: u32 = 30;

unsafe fn old_entry(head: u32, n: u32, kind: u32) -> u32 {
    let entry = object_row(head, n);
    if get(entry + FORMAT) != kind || get(entry + REFS) == 0
        || get(entry + HELD) > get(entry + REFS)
        || page7(head, get(entry + OWNER), n, kind) == 0 { return 0; }
    entry
}

unsafe fn old_list(head: u32, entry: u32) -> bool {
    let port = body(head, entry);
    let background = get(port + BACKGROUND);
    if background != 0 {
        if !valid_image7(head, background) { return false; }
        let pins = if background < OBJECT_BIT {
            direct_draw::pins(linked7(head), background)
        } else { get(object_row(head, background) + HELD) };
        if pins == 0 { return false; }
    }
    if (get(entry + OWNER) == 0) != (get(entry + HELD) == 0) { return false; }
    let mut next = get(port + FIRST_LAMP);
    let mut left = row_count(head);
    while next != 0 {
        let lamp = old_entry(head, next, LAMP7);
        if lamp == 0 || left == 0 || get(lamp + OWNER) != get(entry + OWNER)
            || get(lamp + HELD) != 1 { return false; }
        let p = body(head, lamp);
        if get(p) != next || get(p + 29) != get(entry) { return false; }
        next = get(p + NEXT_LAMP);
        left -= 1;
    }
    true
}

unsafe fn old_link(head: u32, row: u32, entry: u32, attach: bool) {
    let mut cell = list7(head, row + LIVE, get(entry + KIND));
    while get(cell) != 0 && get(cell) != get(entry) {
        cell = body(head, object_row(head, get(cell))) + LINK7;
    }
    let next = body(head, entry) + LINK7;
    put(cell, if attach { get(entry) } else { get(next) });
    put(next, 0);
    put(entry + OWNER, if attach { get(row) } else { 0 });
}

unsafe fn old_hold(entry: u32) {
    add_ref(entry);
    put(entry + HELD, get(entry + HELD) + 1);
}

unsafe fn drop_old(head: u32, entry: u32, held: bool) -> u32 {
    if held { put(entry + HELD, get(entry + HELD) - 1); }
    let refs = release(entry);
    if refs != 0 { return refs; }
    let p = body(head, entry);
    if get(entry + KIND) == PORT7 {
        let mut next = get(p + FIRST_LAMP);
        while next != 0 {
            let lamp = object_row(head, next);
            let light = body(head, lamp);
            next = get(light + NEXT_LAMP);
            clear(light + 29, 2);
            put(lamp + HELD, 0);
            if release(lamp) == 0 { retire(head, lamp); }
        }
        bind_image7(head, p + BACKGROUND, 0);
    } else if get(entry + KIND) == MAT7 && get(p) != 0 {
        release_material7(head, 0, get(p));
    }
    retire(head, entry);
    0
}

unsafe fn attach_port(head: u32, row: u32, entry: u32, attach: bool) {
    old_link(head, row, entry, attach);
    let mut next = get(body(head, entry) + FIRST_LAMP);
    while next != 0 {
        let lamp = object_row(head, next);
        old_link(head, row, lamp, attach);
        next = get(body(head, lamp) + NEXT_LAMP);
    }
    if attach {
        old_hold(entry);
        return;
    }
    let current = row + LIVE + PORT_ID7;
    if get(current) == get(entry) {
        put(current, 0);
        // Earlier devices leak the current reference on detach.
        put(entry + HELD, get(entry + HELD) - 1);
        if get(row + BEHAVIOUR) >= 3 { release(entry); }
    }
    drop_old(head, entry, true);
}

unsafe fn select_port(head: u32, row: u32, key: u32) {
    let cell = row + LIVE + PORT_ID7;
    let old = get(cell);
    if old == key { return; }
    if key >= OBJECT_BIT { old_hold(object_row(head, key)); }
    if old >= OBJECT_BIT { drop_old(head, object_row(head, old), true); }
    put(cell, key);
}

unsafe fn old_next(
    head: u32, mut n: u32, link: u32, from: u32, flags: u32, at: u64, ready: u32,
) -> u32 {
    if !matches!(flags, 1 | 2 | 4) { return BAD7; }
    while n != 0 {
        let next = get(body(head, object_row(head, n)) + link);
        if flags == 2 || (flags == 4 && next == 0) { break; }
        let found = n == from;
        n = next;
        if flags == 1 && found { break; }
    }
    let entry = old_entry(head, n, if link == LINK7 { PORT7 } else { LAMP7 });
    if entry == 0 { return BAD7; }
    let hr = span7(head, at, ready, 4);
    if hr != OK { return hr; }
    add_ref(entry);
    output(at, 0, n);
    OK
}

// Detached material objects can outlive every device. Validate the entire list
// before unlinking the first alias, even when no device can validate it for us.
unsafe fn material_aliases7(head: u32, entry: u32) -> bool {
    let source = get(body(head, entry));
    if source == 0 { return true; }
    let data = page7(head, 0, source, MAT7);
    if data == 0 || get(data + MATERIAL_OWNER7) != get(entry)
        || get(data + SOURCE_MAT7) != source { return false; }
    let mut next = get(list7(head, 0, MAT7));
    let mut found = false;
    let mut left = row_count(head);
    while next != 0 {
        let p = page7(head, 0, next, MAT7);
        if p == 0 || left == 0 { return false; }
        found |= next == source;
        next = get(p + LINK7);
        left -= 1;
    }
    found
}

unsafe fn old_material(
    head: u32, entry: u32, version: u32, slot: u32, id: u32, at: u64, ready: u32,
) -> u32 {
    if version == 1 && slot == 3 { return DD7 + 5; }
    if version == 1 && matches!(slot, 7 | 8) { return OK; }
    let op = slot.wrapping_sub(u32::from(version == 1));
    let p = body(head, entry);
    let source = get(p);
    let shared = if source == 0 { p } else { page7(head, 0, source, MAT7) };
    if shared == 0 || (source != 0 && get(shared + MATERIAL_OWNER7) != get(entry)) {
        return BAD7;
    }
    if op == 5 {
        let row = device7(head, id);
        if row == 0 || get(row + BEHAVIOUR) == 7 { return BAD7; }
        let hr = legacy_data7(head, row, id, if source == 0 { 20 } else { 24 },
            get(shared), 0, at, ready);
        if hr == OK && source == 0 {
            let data = locate7(head, row, MAT7, input(at, 0));
            put(data + MATERIAL_OWNER7, get(entry));
            put(p, get(data + SOURCE_MAT7));
            copy_nonoverlapping(word(p + 1), word(data + 1), 19);
        }
        return hr;
    }
    if !matches!(op, 3 | 4) { return UNSUPPORTED; }
    let hr = span7(head, at, ready, 80);
    if hr != OK { return hr; }
    if op == 3 && input(at, 0) != 80 { return BAD7; }
    if op == 3 { load_fields(shared + 1, at + 4, 19, 0, false, false); }
    else { output(at, 0, 80); answer(at + 4, shared + 1, 19); }
    OK
}

unsafe fn old_light(head: u32, entry: u32, slot: u32, at: u64, ready: u32) -> u32 {
    if slot == 3 { return DD7 + 5; }
    if !matches!(slot, 4 | 5) { return UNSUPPORTED; }
    let hr = span7(head, at, ready, 4);
    if hr != OK { return hr; }
    let size = input(at, 0);
    if !matches!(size, 76 | 80) { return BAD7; }
    let hr = span7(head, at, ready, size);
    if hr != OK { return hr; }
    let p = body(head, entry);
    if slot == 4 {
        let ty = input(at, 1);
        if !(1..=5).contains(&ty) { return BAD7; }
        put(entry + DETAIL, ty);
        put(entry + REVISION, if size == 80 { input(at, 19) } else { 1 });
        load_fields(entry + DETAIL + 1, at + 36, 3, 0, false, false);
        write_lamp7(p, get(p + 29), at, size, ty);
    } else {
        output(at, 1, get(entry + DETAIL));
        answer(at + 8, p + LIGHT + 1, 4);
        answer(at + 24, p + LIGHT + 13, 13);
        answer(at + 36, entry + DETAIL + 1, 3);
        if size == 80 { output(at, 19, get(entry + REVISION)); }
    }
    OK
}

// D3D1 has Initialize before the common root slots. Capabilities and FindDevice
// have two independently sized structures and use descriptions7 below.
#[no_mangle]
pub unsafe extern "C" fn old_root7(
    head: u32, root: u32, version: u32, slot: u32, outer: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let h = linked7(head);
    if !(1..=3).contains(&version) || h == 0 || !direct_draw::can_pin_root(h, root) {
        return BAD7;
    }
    if matches!(slot, 1 | 2) {
        return direct_draw::dd_ref(h, root, slot, if version == 3 { 4 } else { 1 });
    }
    if slot == 3 && version == 1 { return DD7 + 5; }
    if version == 3 && slot == 10 { return enumerate7(head, 0, 6, outer, lo, hi, ready); }
    if version == 3 && slot == 11 { return OK; }
    let op = slot.wrapping_sub(u32::from(version == 1));
    if !(4..=6).contains(&op) { return UNSUPPORTED; }
    if outer != 0 { return 0x8004_0110; }
    let at = address(lo, hi);
    let hr = span7(head, at, ready, 4);
    if hr != OK { return hr; }
    let kind = if op == 4 { LAMP7 } else if op == 5 { MAT7 } else { PORT7 };
    let entry = reserve(head, 0, kind, 0, PAGE_WORDS, true);
    if entry == 0 { return OUT_OF_MEMORY; }
    put(entry + REFS, 1);
    put(entry + COUNT, 0);
    put(entry + FORMAT, kind);
    put(entry + REVISION, 0);
    let p = body(head, entry);
    clear(p, PAGE_WORDS);
    if kind != MAT7 { put(p, get(entry)); }
    output(at, 0, get(entry));
    OK
}

#[no_mangle]
pub unsafe extern "C" fn old_object7(
    head: u32, n: u32, version: u32, slot: u32, a: u32, b: u32,
    lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let kind = get(object_row(head, n) + KIND);
    if !matches!(kind, PORT7 | LAMP7 | MAT7) || !(1..=3).contains(&version) { return BAD7; }
    let entry = old_entry(head, n, kind);
    if entry == 0 { return BAD7; }
    let id = get(entry + OWNER);
    let row = device7(head, id);
    if (id != 0 && row == 0) || (kind == PORT7 && !old_list(head, entry)) { return BAD7; }
    if slot == 1 { return add_ref(entry); }
    if slot == 2 {
        if get(entry + REFS) == get(entry + HELD)
            || (kind == MAT7 && !material_aliases7(head, entry)) { return BAD7; }
        return drop_old(head, entry, false);
    }
    let at = address(lo, hi);
    if kind == MAT7 { return old_material(head, entry, version, slot, a, at, ready); }
    if kind == LAMP7 { return old_light(head, entry, slot, at, ready); }
    if slot == 3 { return DD7 + 5; }
    // LightElements is a declared slot without a handler in the guest vtable.
    if slot == 7 { return UNSUPPORTED; }
    let p = body(head, entry);
    if (version < 3 && slot >= 18) || (version == 1 && slot >= 16) { return UNSUPPORTED; }
    if matches!(slot, 4 | 5 | 16 | 17) {
        let hr = span7(head, at, ready, 44);
        if hr != OK { return hr; }
        if input(at, 0) != 44 { return BAD7; }
        if slot & 1 == 0 { return read_port7(p, at, slot == 4); }
        if row == 0 { return DD7 + 774; }
        return legacy_data7(head, row, id, if slot == 5 { 40 } else { 31 }, n, 0, at, ready);
    }
    if slot == 8 || slot == 9 {
        return legacy_data7_port(head, p, slot, a, at, ready);
    }
    if matches!(slot, 10 | 18) {
        if a != 0 && (!valid_image7(head, a) || !direct_draw::can_pin(linked7(head), a)) {
            return BAD7;
        }
        bind_image7(head, p + BACKGROUND, a);
        return OK;
    }
    if matches!(slot, 11 | 19) {
        let hr = span7(head, at, ready, 8);
        if hr != OK { return hr; }
        let surface = get(p + BACKGROUND);
        if surface != 0 {
            if surface < OBJECT_BIT {
                let refs = direct_draw::dd_ref(linked7(head), surface, 1,
                    if slot == 11 { 1 } else { 4 });
                if refs >= OBJECT_BIT { return refs; }
            } else { add_ref(object_row(head, surface)); }
        }
        output(at, 0, surface);
        output(at, 1, u32::from(surface != 0));
        return OK;
    }
    if slot == 15 { return old_next(head, get(p + FIRST_LAMP), NEXT_LAMP, a, b, at, ready); }
    if slot != 13 && slot != 14 { return UNSUPPORTED; }
    let lamp = old_entry(head, a, LAMP7);
    if lamp == 0 { return if slot == 13 { BAD7 } else { DD7 + 752 }; }
    let data = body(head, lamp);
    let add = slot == 13;
    if add && get(data + 29) != 0 { return DD7 + 751; }
    if !add && get(data + 29) != n { return DD7 + 752; }
    let mut cell = p + FIRST_LAMP;
    while get(cell) != 0 && get(cell) != a {
        cell = body(head, object_row(head, get(cell))) + NEXT_LAMP;
    }
    if !add && get(cell) == 0 { return DD7 + 752; }
    put(cell, if add { a } else { get(data + NEXT_LAMP) });
    put(data + NEXT_LAMP, 0);
    put(data + 29, if add { n } else { 0 });
    if row != 0 { old_link(head, row, lamp, add); }
    if add { old_hold(lamp); } else { drop_old(head, lamp, true); }
    OK
}

unsafe fn legacy_data7_port(
    head: u32, p: u32, slot: u32, handle: u32, at: u64, ready: u32,
) -> u32 {
    if slot == 8 {
        if handle == 0 || locate7(head, 0, MAT7, handle) == 0 { return BAD7; }
        put(p + 12, handle);
    } else {
        let hr = span7(head, at, ready, 8);
        if hr != OK { return hr; }
        output(at, 0, get(p + 12));
        output(at, 1, u32::from(get(p + 12) != 0));
    }
    OK
}

#[no_mangle]
pub unsafe extern "C" fn old_device7(
    head: u32, id: u32, slot: u32, a: u32, b: u32, c: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let row = device7(head, id);
    if row == 0 { return BAD7; }
    via7(head, id, get(row + BEHAVIOUR), slot, a, b, c, lo, hi, ready)
}

// The queried interface selects slots and the group of an outgoing reference.
// Device behaviour still comes from its original creation version.
#[no_mangle]
pub unsafe extern "C" fn via7(
    head: u32, id: u32, version: u32, slot: u32, a: u32, b: u32, c: u32,
    lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let row = device7(head, id);
    if row == 0 || version == 0 || version > get(row + BEHAVIOUR)
        || get(row + BEHAVIOUR) == 7 { return BAD7; }
    if slot <= 2 { return state7(head, id, slot, a, b, c, lo, hi, ready); }
    let at = address(lo, hi);
    let list = if version == 1 { 9 } else { 5 + u32::from(version == 2) };
    let scene = if version == 1 { 19 } else { list + 4 };
    if version == 1 && slot == 3 { return DD7 + 5; }
    if version == 1 && (15..=18).contains(&slot) {
        return legacy7(head, id, slot - 5, a, b, lo, hi, ready);
    }
    if (version == 1 && slot == 5) || (version == 2 && slot == 4) {
        return surface7(head, a, 4, b, 0, 0, 0, 0, 0, 0, 0);
    }
    if slot == list - (if version == 1 { 2 } else { 1 }) {
        return legacy7(head, id, 3, 0, 0, lo, hi, ready);
    }
    if slot == list || slot == list + 1 {
        let entry = old_entry(head, a, PORT7);
        let add = slot == list;
        if entry == 0 || get(entry + OWNER) != (if add { 0 } else { id })
            || !old_list(head, entry) { return BAD7; }
        attach_port(head, row, entry, add);
        return OK;
    }
    if slot == list + 2 {
        return old_next(head, get(list7(head, row + LIVE, PORT7)), LINK7, a, b, at, ready);
    }
    if slot == (if version == 1 { 14 } else { scene - 1 }) {
        if version == 3 { return enumerate7(head, id, 4, a, lo, hi, ready); }
        if a >= 11 { return 1; }
        let wide = guest_width(head) == 8;
        let size = if wide { 120 } else { 108 };
        let hr = span7(head, at, ready, size);
        if hr != OK { return hr; }
        let pf = at + if wide { 80 } else { 72 };
        write_bytes(at as *mut u8, 0, size as usize);
        output(at, 0, size);
        output(at, 1, 0x1001);
        output(pf, 8, 0x1000);
        return enumerate7(head, id, 4, a, pf as u32, (pf >> 32) as u32, 32);
    }
    if slot == scene || slot == scene + 1 {
        return state7(head, id, 5 + slot - scene, 0, 0, 0, 0, 0, 0);
    }
    if slot == scene + 2 {
        let root = get(row + ROOT_ID);
        if root == 0 { return UNSUPPORTED; }
        let hr = span7(head, at, ready, 4);
        if hr != OK { return hr; }
        let refs = old_root7(head, root, version, 1, 0, 0, 0, 0);
        if refs >= OBJECT_BIT { return refs; }
        output(at, 0, root);
        return OK;
    }
    if version == 1 || slot < scene + 3 { return UNSUPPORTED; }
    let op = slot - scene - 3;
    if op == 0 { return legacy7(head, id, 35, a, 0, 0, 0, 0); }
    if op == 1 {
        let current = get(row + LIVE + PORT_ID7);
        if current == 0 { return DD7 + 775; }
        let hr = span7(head, at, ready, 4);
        if hr != OK { return hr; }
        if current >= OBJECT_BIT { add_ref(object_row(head, current)); }
        output(at, 0, current);
        return OK;
    }
    if op == 3 || (op == 25 && version == 3) {
        let via = if op == 3 && version == 3 { 4 } else { 1 };
        return get_image7(head, row, op == 3, a, via, at, ready);
    }
    if matches!(op, 11 | 12) { return legacy7(head, id, 13 - op, a, b, lo, hi, ready); }
    let inner = match op {
        2 => 8,
        9 | 10 => 30 - op,
        13 | 14 => op - 2,
        15 => 14,
        18 | 19 => op + 9,
        26..=29 if version == 3 => op + 9,
        _ => return UNSUPPORTED,
    };
    let hr = state7(head, id, inner, a, b, c, lo, hi, ready);
    if op == 2 && hr == OK { viewport7(head, row); }
    hr
}

fn desc_size(version: u32) -> u32 {
    if version == 1 { 172 } else if version == 2 { 204 } else { 252 }
}

unsafe fn description7(at: u64, size: u32, declared: u32, ty: u32, hardware: bool) {
    write_bytes(at as *mut u8, 0, size as usize);
    output(at, 0, declared);
    output(at, 4, 8);
    output(at, 7, 16);
    output(at, 11, 56);
    output(at, 25, 56);
    let soft = ty != 2;
    if hardware && soft { return; }
    output(at, 5, 1);
    output(at, 6, 1);
    output(at, 8, 15);
    output(at, 9, 1);
    output(at, 42, 65535);
    if !hardware && !soft {
        output(at, 1, 31);
        output(at, 3, 1);
        return;
    }
    let older = soft && declared < 252;
    output(at, 1, if older { 0x7df } else { 0x7ff });
    output(at, 2, if ty == 0 { 1 } else { 2 });
    output(at, 3, if !soft { 0x8aff1 } else if older { 0x55b } else { 0x551 });
    output(at, 10, 8);
    primitive_caps7(at + 44, soft);
    output(at, 39, 0x500);
    output(at, 40, 0x500);
    if size >= 204 {
        output(at, 43, 1);
        output(at, 44, 1);
        output(at, 45, 2048);
        output(at, 46, 2048);
    }
    if size == 252 {
        output(at, 51, 8192);
        output(at, 53, 1);
        output(at, 59, 255);
        output(at, 60, 8);
        output(at, 61, 0x2ff);
        output(at, 62, 0x80008);
    }
}

unsafe fn old_guid(at: u64, ty: u32, test: bool) -> bool {
    let a = if ty == 0 { 0xf2086b20 } else if ty == 1 { 0xa4665c60 }
        else if ty == 2 { 0x84e63de0 } else { 0x881949a1 };
    let b = if ty == 0 { 0x11cf259f } else if ty == 1 { 0x11cf2673 }
        else if ty == 2 { 0x11cf46aa } else { 0x11d0d6f3 };
    let c = if ty < 2 { 0xaa001aa3 } else if ty == 2 { 0x6f81 } else { 0xa000ab89 };
    let d = if ty < 2 { 0x5633b900 } else if ty == 2 { 0x6e1520c0 } else { 0x294105c9 };
    if test {
        return input(at, 0) == a && input(at, 1) == b && input(at, 2) == c && input(at, 3) == d;
    }
    output(at, 0, a);
    output(at, 1, b);
    output(at, 2, c);
    output(at, 3, d);
    true
}

#[no_mangle]
pub unsafe extern "C" fn descriptions7(
    head: u32, id: u32, version: u32, slot: u32, index: u32,
    al: u32, ah: u32, ar: u32, bl: u32, bh: u32, br: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    if !(1..=3).contains(&version) { return BAD7; }
    let a = address(al, ah);
    let b = address(bl, bh);
    let declared = desc_size(version);
    let shift = u32::from(version == 1);
    if slot == 3 + shift && device7(head, id) != 0 {
        let row = device7(head, id);
        if version > get(row + BEHAVIOUR) || get(row + BEHAVIOUR) == 7 { return BAD7; }
        let x = span7(head, a, ar, 4);
        let y = span7(head, b, br, 4);
        if x != OK { return x; }
        if y != OK { return y; }
        let left = input(a, 0);
        let right = input(b, 0);
        if !matches!(left, 172 | 204 | 252) || !matches!(right, 172 | 204 | 252)
            || overlaps(a, left, b, right) { return BAD7; }
        let x = span7(head, a, ar, left);
        let y = span7(head, b, br, right);
        if x != OK { return x; }
        if y != OK { return y; }
        description7(a, left, left, get(row + DEVICE_TYPE), true);
        description7(b, right, right, get(row + DEVICE_TYPE), false);
        return OK;
    }
    if !direct_draw::can_pin_root(linked7(head), id) { return BAD7; }
    let find = slot == 7 + shift;
    if !find && slot != 3 + shift { return UNSUPPORTED; }
    let mut size = declared;
    let mut flags = 0;
    if find {
        let x = span7(head, a, ar, 92);
        let y = span7(head, b, br, 4);
        if x != OK { return x; }
        if y != OK { return y; }
        if input(a, 0) != 92 || !matches!(input(b, 0), 364 | 428 | 524) { return BAD7; }
        size = (input(b, 0) - 20) / 2;
        if overlaps(a, 92, b, 20 + size * 2) { return BAD7; }
        flags = input(a, 1);
    }
    let hr = span7(head, b, br, 20 + size * 2);
    if hr != OK { return hr; }
    let start = u32::from(version == 3);
    for ty in start..3 + u32::from(version == 2) {
        if find {
            if flags & 2 != 0 && !old_guid(a + 16, ty, true) { continue; }
            if flags & 4 != 0 && (input(a, 2) != 0) != (ty == 2) { continue; }
        } else if ty - start != index { continue; }
        output(b, 0, 20 + size * 2);
        old_guid(b + 4, ty, false);
        description7(b + 20, size, declared, ty, true);
        description7(b + 20 + u64::from(size), size, declared, ty, false);
        return OK;
    }
    DD7 + 255
}

unsafe fn primitive_caps7(at: u64, software: bool) {
    for i in 0..2 {
        let p = at + i * 56;
        output(p, 0, 56);
        output(p, 1, 0x70);
        output(p, 2, 0x314190);
        output(p, 3, 255);
        output(p, 4, 2047);
        output(p, 5, 2047);
        output(p, 6, 255);
        output(p, 7, 0x84208);
        output(p, 8, 13 | (u32::from(software) << 1));
        output(p, 9, 0x03030303);
        output(p, 10, 0xcf);
        output(p, 11, 31);
    }
}

// Only a validated guest window can translate a pointer in D3DTRANSFORMDATA.
unsafe fn point_array(head: u32, at: u64, index: u32, size: u32) -> u64 {
    let width = guest_width(head);
    let guest = address(input(at, index), if width == 8 { input(at, index + 1) } else { 0 });
    if !guest_fits(width, guest, u64::from(size)) { return 0; }
    let root = objects(head);
    let length = pair(root + GUEST_LENGTH);
    if length == 0 { return guest; }
    let Some(offset) = guest.checked_sub(pair(root + GUEST_START)) else { return 0 };
    if offset >= length || length - offset < u64::from(size) { return 0; }
    pair(root + HOST_START) + offset
}

unsafe fn point_axis(m: u32, x: f64, y: f64, z: f64) -> f64 {
    x * real8(get(m)) + y * real8(get(m + 4)) + z * real8(get(m + 8)) + real8(get(m + 12))
}

unsafe fn undo_clip(clip: u32, axis: u32, value: f64, w: f64) -> u32 {
    let v = (value - real8(get(clip + 12 + axis)) * w) / real8(get(clip + 5 * axis));
    (v as f32).to_bits()
}

#[no_mangle]
pub unsafe extern "C" fn transform7(
    head: u32, id: u32, port: u32, count: u32, flags: u32,
    lo: u32, hi: u32, ready: u32, source: u32, dest: u32, homogeneous: u32,
    ol: u32, oh: u32, writable: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let at = address(lo, hi);
    let off = address(ol, oh);
    let width = guest_width(head) / 4;
    let size = if width == 1 { 52 } else { 80 };
    let hr = span7(head, at, ready, size);
    if hr != OK { return hr; }
    if flags & 3 == 0 || input(at, 0) != size { return BAD7; }
    let row = device7(head, id);
    if row == 0 { return DD7 + 774; }
    let p = locate7(head, row, PORT7, port);
    if p == 0 { return DD7 + 774; }
    if get(p + 1) == 0 { return DD7 + 773; }
    let clipped = flags & 1 != 0;
    let mut all = if clipped { u32::MAX } else { 0 };
    if off != 0 {
        let hr = span7(head, off, writable, 4);
        if hr != OK { return hr; }
        if overlaps(at, size, off, 4) { return BAD7; }
    }
    if count == 0 { return scalar7(head, off, writable, all); }
    let step = input(at, 2 * width);
    let stride = input(at, 4 * width);
    if step < 32 || stride < 32 || count - 1 > (MAX_SPAN - 32) / step.max(stride) {
        return BAD7;
    }
    let a = (count - 1) * step + 32;
    let b = (count - 1) * stride + 32;
    let c = if clipped { count * 16 } else { 0 };
    let from = point_array(head, at, width, a);
    let to = point_array(head, at, 3 * width, b);
    let h = if clipped { point_array(head, at, 5 * width, c) } else { 0 };
    let x = span7(head, from, source, a);
    let y = span7(head, to, dest, b);
    let z = if clipped { span7(head, h, homogeneous, c) } else { OK };
    if x == BAD7 || y == BAD7 || z == BAD7 || overlaps(from, a, to, b)
        || overlaps(from, a, at, size) || overlaps(to, b, at, size)
        || (clipped && (overlaps(h, c, at, size) || overlaps(h, c, from, a)
            || overlaps(h, c, to, b) || (off != 0 && overlaps(h, c, off, 4))))
        || (off != 0 && (overlaps(off, 4, from, a) || overlaps(off, 4, to, b))) {
        return BAD7;
    }
    if x != OK { return x; }
    if y != OK { return y; }
    if z != OK { return z; }
    let live = row + LIVE;
    let m = live + TMP7;
    let clip = live + WV7;
    transform_matrix7(live, p);
    for k in 0..count {
        let src = from + u64::from(k * step);
        let dst = to + u64::from(k * stride);
        let px = real8(input(src, 0));
        let py = real8(input(src, 1));
        let pz = real8(input(src, 2));
        let x = point_axis(m, px, py, pz);
        let y = point_axis(m + 1, px, py, pz);
        let z = point_axis(m + 2, px, py, pz);
        let w = point_axis(m + 3, px, py, pz);
        if clipped {
            let planes = u32::from(x < -w) | (u32::from(x > w) << 1)
                | (u32::from(y > w) << 2) | (u32::from(y < -w) << 3)
                | (u32::from(z < 0.0) << 4) | (u32::from(z > w) << 5);
            let out = h + u64::from(k * 16);
            output(out, 0, planes);
            output(out, 1, undo_clip(clip, 0, x, w));
            output(out, 2, undo_clip(clip, 1, y, w));
            output(out, 3, undo_clip(clip, 2, z, w));
            all &= planes;
            if planes != 0 {
                output(dst, 0, (x as f32).to_bits());
                output(dst, 1, (y as f32).to_bits());
                output(dst, 2, (z as f32).to_bits());
                output(dst, 3, (w as f32).to_bits());
                continue;
            }
        }
        let rhw = 1.0 / w;
        let sx = (x * rhw + 1.0) * f64::from(get(p + 4)) * 0.5 + f64::from(get(p + 2));
        let sy = (-y * rhw + 1.0) * f64::from(get(p + 5)) * 0.5 + f64::from(get(p + 3));
        output(dst, 0, (sx as f32).to_bits());
        output(dst, 1, (sy as f32).to_bits());
        output(dst, 2, ((z * rhw) as f32).to_bits());
        output(dst, 3, (rhw as f32).to_bits());
        copy_nonoverlapping((src + 16) as *const u8, (dst + 16) as *mut u8, 16);
    }
    if off != 0 { output(off, 0, all); }
    OK
}

unsafe fn transform_matrix7(live: u32, p: u32) {
    let tmp = live + TMP7;
    let clip = live + WV7;
    clip_volume7(p, clip);
    product7(tmp, map7(live, 1), map7(live, 2));
    product7(tmp + 16, tmp, live + PROJ7);
    product7(tmp, tmp + 16, clip);
}

#[no_mangle]
pub unsafe extern "C" fn old_texture7(
    head: u32, n: u32, version: u32, slot: u32, source: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    if !matches!(version, 1 | 2) || !valid_image7(head, n) { return BAD7; }
    if matches!(slot, 1 | 2) {
        if n < OBJECT_BIT { return direct_draw::dd_ref(linked7(head), n, slot, 1); }
        return surface7(head, n, slot, 0, 0, 0, 0, 0, 0, 0, 0);
    }
    if version == 1 && slot == 3 { return DD7 + 5; }
    if version == 1 && slot == 7 { return OK; }
    match slot.wrapping_sub(u32::from(version == 1)) {
        3 if device7(head, source) == 0 => BAD7,
        3 => surface7(head, n, 3, 0, 0, 0, 0, 0, lo, hi, ready),
        4 => OK,
        5 => {
            if !valid_image7(head, source) { return BAD7; }
            if shape7(head, source, 4) & 1 != 0 && shape7(head, n, 4) & 1 == 0 {
                return DD7 + 572;
            }
            let hr = texture7(head, n, source, 0, 0, true, false);
            if hr != OK { return hr; }
            texture7(head, n, source, 0, 0, true, true)
        }
        _ => UNSUPPORTED,
    }
}

unsafe fn stage_zero7(head: u32, row: u32) -> u32 {
    if get(row + LIVE + BY_HANDLE7) != 0 { resolve7(head, get(row + LIVE + 1)) }
    else { get(row + TARGETS + 1) }
}

unsafe fn frozen_plain7(head: u32, n: u32, packet: u64, cursor: u32, resident: u32) -> u32 {
    if !valid_image7(head, n) { return BAD7; }
    let p = image7(head, n);
    let bytes = level_size7(p);
    if u64::from(cursor) + 96 + bytes > u64::from(MAX_SPAN) { return OUT_OF_MEMORY; }
    if resident < bytes as u32 { return NEED_BYTES | bytes as u32; }
    if packet != 0 {
        let at = packet + u64::from(cursor);
        write_bytes(at as *mut u8, 0, 96);
        let len = get(p + PITCH7) * get(p + 1);
        let table = get(p + ENTRIES7) * 4;
        output(at, 0, n);
        output(at, 1, get(p + CHANGE7));
        output(at, 2, cursor + 96 + table);
        output(at, 4, len);
        answer(at + 20, p, 2);
        output(at, 7, get(p + PITCH7));
        output(at, 9, get(p + 3));
        output(at, 11, get(p + BPP7).saturating_mul(8));
        output(at, 17, table / 4);
        output(at, 18, get(p + MIP7));
        output(at, 20, get(p + KEY7) * 4);
        output(at, 21, get(p + KEY7 + 1));
        output(at, 22, get(p + CHANGE7));
        output(at, 23, get(p + 2));
        if len != 0 {
            let from = pair(p + PIXELS7);
            copy_nonoverlapping((from + u64::from(len)) as *const u8, (at + 96) as *mut u8,
                table as usize);
            copy_nonoverlapping(from as *const u8, (at + 96 + u64::from(table)) as *mut u8,
                len as usize);
        }
    }
    cursor + 96 + bytes as u32
}

// Zero packet measures this exact state. Each Execute draw visits here independently,
// between the instructions which can change its matrices, palette and texture handles.
unsafe fn frozen7(
    head: u32, row: u32, slot: u32, port: u32, texture: u32, picture: u32,
    draw: bool, resident: u32, packet: u64,
) -> u32 {
    let live = row + LIVE;
    let h = linked7(head);
    let legacy = get(row + BEHAVIOUR) != 7;
    let mut cursor = (20 + POWER7 + 1) * 4;
    let mut lights = 0;
    let mut next = get(list7(head, live, LAMP7));
    while next != 0 {
        let p = body(head, object_row(head, next));
        next = get(p + LINK7);
        if get(p + ENABLED) == 0 { continue; }
        if legacy && (get(p + 29) != port || lights >= 8 ||
            (get(p + LIGHT + 1) | get(p + LIGHT + 2) | get(p + LIGHT + 3)) & 0x7fffffff == 0) {
            continue;
        }
        if packet != 0 { answer(packet + u64::from(cursor), p, LIGHT_ROW); }
        cursor += LIGHT_ROW * 4;
        lights += 1;
    }
    let mut images = 0;
    for i in 0..11 {
        let n = if i == 10 { picture }
            else if i == 9 { direct_draw::depth_id(h, get(row + TARGETS)) }
            else if !draw && i > 0 { 0 }
            else if i == 1 { texture } else { get(row + TARGETS + i) };
        if packet != 0 { output(packet, 8 + i, n); }
        let before = cursor;
        cursor = frozen_chain7(head, n, resident, packet, cursor);
        if cursor > MAX_SPAN { return cursor; }
        if packet != 0 {
            let mut item = before;
            while item < cursor {
                let image = packet + u64::from(item);
                item = input(image, 2) + input(image, 4);
                images += 1;
            }
        }
    }
    if packet != 0 {
        output(packet, 0, 0x4437_0002);
        output(packet, 2, get(row));
        output(packet, 3, slot);
        output(packet, 4, cursor);
        output(packet, 5, POWER7 + 1);
        output(packet, 6, lights);
        output(packet, 7, images);
        output(packet, 19, get(row + BEHAVIOUR));
        answer(packet + 80, live, POWER7 + 1);
    }
    cursor
}

unsafe fn prepare_old7(head: u32, row: u32, format: u32, flags: u32) {
    if get(row + BEHAVIOUR) == 7 { return; }
    let live = row + LIVE;
    let material = if format & 14 != 4 && format & 16 != 0 && flags & 16 == 0 {
        locate7(head, row, MAT7, get(live + LS7 + 1))
    } else { 0 };
    if material != 0 { material7(live, u64::from(material + 1) * 4, true); }
    put(live + 137, u32::from(material != 0));
}

unsafe fn old_rectangle(head: u32, row: u32, port: u32, out: u64) {
    if get(port + 1) == 0 { return; }
    let target = image7(head, get(row + TARGETS));
    for axis in 0..2 {
        let bound = get(target + axis);
        let origin = get(port + 2 + axis).min(bound - 1);
        output(out, axis, origin);
        output(out, axis + 2, get(port + 4 + axis).min(bound - origin).max(1));
    }
    output(out, 4, 0);
    output(out, 5, ONE7);
}

#[no_mangle]
pub unsafe extern "C" fn viewport_clear7(
    head: u32, id: u32, port: u32, slot: u32, count: u32, flags: u32, colour: u32,
    depth: u32, stencil: u32, lo: u32, hi: u32, ready: u32, resident: u32,
    ol: u32, oh: u32, writable: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let row = device7(head, id);
    if row == 0 { return DD7 + 774; }
    let p = locate7(head, row, PORT7, port);
    if p == 0 { return DD7 + 774; }
    if !matches!(slot, 12 | 20) { return UNSUPPORTED; }
    let rect = address(lo, hi);
    if count == 0 || rect == 0 { return OK; }
    if count > (MAX_SPAN - 48) / 16 { return BAD7; }
    let src = if slot == 12 && flags & 2 != 0 { get(p + BACKGROUND) } else { 0 };
    let h = linked7(head);
    let dst = direct_draw::depth_id(h, get(row + TARGETS));
    let copy = src != 0 && dst != 0;
    let rest = if copy { flags & !2 } else { flags };
    if copy {
        let hr = direct_draw::background_copy(h, src, dst, p, rect, count, false);
        if hr != OK { return hr; }
    }
    let offset = frozen7(head, row, slot, port, 0, if copy { src } else { 0 }, false, resident, 0);
    if offset > MAX_SPAN { return offset; }
    let size = 48 + count * 16;
    if size > MAX_SPAN - offset { return OUT_OF_MEMORY; }
    let out = address(ol, oh);
    let a = span7(head, rect, ready, size - 48);
    let b = span7(head, out, writable, offset + size);
    if a == BAD7 || b == BAD7 || overlaps(rect, size - 48, out, offset + size) { return BAD7; }
    if a != OK { return a; }
    if b != OK { return b; }
    let mut argb = colour;
    if slot == 12 {
        let material = locate7(head, row, MAT7, get(p + 12));
        argb = 0;
        if material != 0 {
            for i in 0..4 {
                let shift = if i == 3 { 24 } else { 16 - i * 8 };
                argb |= byte7(real8(get(material + 1 + i))) << shift;
            }
        }
    }
    let tail = out + u64::from(offset);
    let hr = clear7(head, id, count, if copy && rest == 0 { 2 } else { rest }, argb,
        if slot == 12 { ONE7 } else { depth }, if slot == 12 { 0 } else { stencil },
        lo, hi, ready, tail as u32, (tail >> 32) as u32, size);
    if hr != OK { return hr; }
    frozen7(head, row, slot, port, 0, if copy { src } else { 0 }, false, resident, out);
    output(out, 1, size + offset);
    output(tail, 2, rest);
    old_rectangle(head, row, p, tail + 24);
    old_rectangle(head, row, p, out + 80 + u64::from(VIEWPORT * 4));
    if copy { direct_draw::background_copy(h, src, dst, p, rect, count, true); }
    OK
}

unsafe fn frozen_chain7(
    head: u32, mut n: u32, resident: u32, packet: u64, mut cursor: u32,
) -> u32 {
    let h = linked7(head);
    if n >= OBJECT_BIT && !chain7(head, n) { return BAD7; }
    while n != 0 {
        cursor = if n < OBJECT_BIT {
            direct_draw::frozen_image(h, n, resident, packet, cursor)
        } else { frozen_plain7(head, n, packet, cursor, resident) };
        if cursor > MAX_SPAN { return cursor; }
        n = if n < OBJECT_BIT { direct_draw::mip_id(h, n) }
            else { get(image7(head, n) + MIP7) };
    }
    cursor
}

unsafe fn execute_prefix7(
    head: u32, row: u32, port: u32, texture: u32, pixels: u32, packet: u64, size: u64,
) -> u32 {
    if packet != 0 {
        prepare_old7(head, row, 0x1c4, 0);
        if get(row + LIVE + BY_HANDLE7) != 0 { refresh7(head, row); }
    }
    let prefix = frozen7(head, row, 8, port, texture, 0, true, pixels, packet);
    if packet != 0 { output(packet, 1, prefix + size as u32); }
    prefix
}

// Normalized scalars of prepare7 with the actual method slot of the calling device.
// Begin/Vertex/Index take their storage grant in out, End consumes it after preflight.
#[no_mangle]
pub unsafe extern "C" fn complete7(
    head: u32, id: u32, slot: u32, a: u32, b: u32, c: u32, x: u32, y: u32, z: u32,
    vl: u32, vh: u32, vr: u32, il: u32, ih: u32, ir: u32, resident: u32,
    lo: u32, hi: u32, ready: u32,
) -> u32 {
    complete_as7(head, id, 0, slot, a, b, c, x, y, z, vl, vh, vr, il, ih, ir,
        resident, lo, hi, ready)
}

#[no_mangle]
pub unsafe extern "C" fn complete_as7(
    head: u32, id: u32, via: u32, slot: u32, a: u32, b: u32, c: u32, x: u32, y: u32, z: u32,
    vl: u32, vh: u32, vr: u32, il: u32, ih: u32, ir: u32, resident: u32,
    lo: u32, hi: u32, ready: u32,
) -> u32 {
    let hr = complete_inner7(head, id, via, slot, a, b, c, x, y, z,
        vl, vh, vr, il, ih, ir, resident, lo, hi, ready, false);
    if hr == PARTIAL7 { BAD7 } else if hr == NO_PACKET { OK } else { hr }
}

const PARTIAL7: u32 = 0x2000_0001;
const NO_PACKET: u32 = 0x2000_0002;

unsafe fn complete_inner7(
    head: u32, id: u32, via: u32, slot: u32, a: u32, b: u32, c: u32, x: u32, y: u32, z: u32,
    vl: u32, vh: u32, vr: u32, il: u32, ih: u32, ir: u32, resident: u32,
    lo: u32, hi: u32, ready: u32, submit: bool,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let row = device7(head, id);
    if row == 0 { return BAD7; }
    let created = get(row + BEHAVIOUR);
    let version = if via == 0 { created } else { via };
    if version > created || (created == 7 && version != 7) { return BAD7; }
    if version == 1 {
        if slot != 8 { return UNSUPPORTED; }
        let buffer = buffer_page7(head, row, a, EXEC7);
        if buffer == 0 || pair(buffer) != address(vl, vh) { return BAD7; }
        return run_execute7(head, id, a, b, vr, 0, lo, hi, ready, 0, true, resident);
    }
    let op = if version == 7 { slot } else {
        let k = slot.wrapping_sub(u32::from(version == 2));
        if k >= 32 && version != 3 { return UNSUPPORTED; }
        match k {
            16..=20 => k - 15,
            28 | 29 => k - 3,
            32..=35 => k - 3,
            _ => return UNSUPPORTED,
        }
    };
    let end = op == 5;
    let draw = op != 10;
    let build = row + LIVE + BUILD7;
    let vb = matches!(op, 31 | 32);
    let mut vertices = x;
    let mut start = c;
    let mut flags = z;
    let mut fvf = b;
    if version == 2 && matches!(op, 1 | 2 | 25 | 26) {
        fvf = if b == 1 { 0x112 } else if b == 2 { 0x1e2 }
            else if b == 3 { 0x1c4 } else { return DD7 + 737 };
    }
    if version != 7 && (1..=4).contains(&op) {
        if submit { return UNSUPPORTED; }
        return immediate7(head, id, op, a, fvf, z, x, vl, vh, vr, lo, hi, ready);
    }
    let v = address(vl, vh);
    let idx = address(il, ih);
    let out = address(lo, hi);
    let mut data = 0;
    let mut ib = 0;
    let stream = matches!(op, 29 | 30);
    let size = if end && version != 7 {
        let used = built7(build);
        if used == 0 { return DD7 + 771; }
        if pair(build) != v { return BAD7; }
        fvf = get(build + 5);
        flags = get(build + 6);
        let count = if get(build + 3) == 1 { get(build + 7) } else { get(build + 8) };
        if !primitive7(get(build + 4), count) || get(build + 7) == 0 || count == 0 {
            let hr = immediate7(head, id, 5, 0, 0, 0, 0, 0, 0, 0, lo, hi, ready);
            return if hr == OK { NO_PACKET } else { hr };
        }
        if u64::from(vr) < used { return short7(used); }
        used
    } else if !draw {
        data = if v == 0 { 0 } else { u64::from(a) * 16 };
        48 + data
    } else if matches!(op, 25 | 26 | 29..=32) {
        if vb {
            let buffer = buffer_page7(head, row, b, VB7);
            if buffer == 0 || pair(buffer) != v { return BAD7; }
            fvf = get(buffer + FVF7);
            if op == 32 && version == 3 {
                start = 0;
                vertices = get(buffer + COUNT7);
            }
        }
        let count = if op & 1 == 0 { y } else { vertices };
        if !primitive7(a, count) { return BAD7; }
        if fvf & 14 == 0 { return DD7 + 2048; }
        if count == 0 || (!vb && vertices == 0) { return NO_PACKET; }
        let bytes = u64::from(vertices) * u64::from(field7(fvf, 19));
        if op & 1 == 0 { ib = u64::from(y) * 2; }
        data = if vb { 0 } else if stream { u64::from(4 + ((fvf >> 8) & 15)) * 16 }
            else { bytes };
        20 + bytes + ib
    } else { return UNSUPPORTED };
    let texture = stage_zero7(head, row);
    let port = get(row + LIVE + PORT_ID7);
    let offset = frozen7(head, row, slot, port, texture, 0, draw, resident, 0);
    if offset > MAX_SPAN { return offset; }
    let length = size + u64::from(offset);
    if length > u64::from(MAX_SPAN) { return OUT_OF_MEMORY; }
    let hr = span7(head, out, ready, length as u32);
    if alias7(out, length, v, data) || alias7(out, length, idx, ib) { return BAD7; }
    if hr != OK { return hr; }
    if stream {
        let hr = check_streams7(head, v, vr, fvf, vertices, 0, fvf, 0, false, true, out, length);
        if hr != OK { return hr; }
    }
    let tail = out + u64::from(offset);
    let low = tail as u32;
    let high = (tail >> 32) as u32;
    let hr = if end {
        immediate7(head, id, 5, 0, 0, 0, 0, 0, 0, 0, low, high, size as u32)
    } else if draw {
        prepare7(head, id, op, a, if vb { b } else { fvf }, start, vertices, y, flags,
            vl, vh, vr, il, ih, ir, low, high, size as u32)
    } else { clear7(head, id, a, b, c, x, y, vl, vh, vr, low, high, size as u32) };
    if hr != OK { return hr; }
    if draw { prepare_old7(head, row, fvf, flags); }
    frozen7(head, row, slot, port, texture, 0, draw, resident, out);
    output(out, 1, length as u32);
    OK
}

// One engine producer. A slot owns a private value packet and a bitmap of the object
// rows whose numbers cannot be recycled. Guest counts and storage can die independently.
const QUEUE_LIMIT: u32 = 64;
const Q_STRIDE: u32 = 3;
const Q_COUNT: u32 = 4;
const Q_EPOCH: u32 = 5;
const Q_SENT: u32 = 6;
const Q_DONE: u32 = 7;
const Q_RESULT: u32 = 8;
const Q_VALUE: u32 = 9;
const Q_HIGH: u32 = 10;
const Q_ROWS: u32 = 11;
const Q_BITS: u32 = 10;
const Q_DD: u32 = Q_BITS + OBJECTS / 32;
const Q_ROW: u32 = Q_DD + OBJECTS / 32;
// A DD row is cleared on final Release. Preserve its exact generation independently.
const Q_GENERATIONS: u32 = Q_ROWS + Q_ROW * QUEUE_LIMIT;
const QUEUE_WORDS: u32 = Q_GENERATIONS + 2 * OBJECTS;
const RECEIPT_WORDS: u32 = 48;
const RECEIPT_BYTES: u32 = RECEIPT_WORDS * 4;
const RECEIPT_MAGIC: u32 = 0x4452_0001;

unsafe fn inbox(head: u32) -> u32 { objects(head) + RECEIPTS }

unsafe fn q_slot(q: u32, sequence: u32) -> u32 {
    q + Q_ROWS + ((sequence - 1) % get(q + Q_COUNT).max(1)) * Q_ROW
}

unsafe fn q_address(q: u32, sequence: u32) -> u64 {
    pair(q) + u64::from(((sequence - 1) % get(q + Q_COUNT).max(1)) * get(q + Q_STRIDE))
}

unsafe fn queue_valid(head: u32) -> bool {
    let q = inbox(head);
    let count = get(q + Q_COUNT);
    if count == 0 { return get(q + Q_EPOCH) == 0 && get(q + Q_SENT) == 0 && get(q + Q_DONE) == 0; }
    let stride = get(q + Q_STRIDE);
    let sent = get(q + Q_SENT);
    let done = get(q + Q_DONE);
    let len = get(q + SPAN);
    let base = pair(q);
    if count > QUEUE_LIMIT || stride <= RECEIPT_BYTES || stride > MAX_SPAN / count
        || len != count * stride || done > sent || sent - done > count || get(q + Q_EPOCH) == 0
        || base == 0 || base.saturating_add(u64::from(len)) > memory_bytes()
        || overlaps(base, len, u64::from(head) * 4, get(head + WORDS) * 4) { return false; }
    let index = ranges(head);
    let pos = lower_bound(index, base);
    if pos >= index + 1 + get(index) * 4 || pair(pos) != base || get(pos + 2) != len
        || get(pos + 3) != 0 { return false; }
    for k in done..sent {
        let slot = q_slot(q, k + 1);
        if get(slot) != k + 1 || get(slot + 1) == 0 || get(slot + 2) > stride
            || get(slot + 2) < RECEIPT_BYTES + 8 || !(1..=14).contains(&get(slot + 3)) {
            return false;
        }
    }
    true
}

unsafe fn in_flight(head: u32, n: u32, device: bool) -> bool {
    if n == 0 { return false; }
    let q = inbox(head);
    for k in get(q + Q_DONE)..get(q + Q_SENT) {
        let slot = q_slot(q, k + 1);
        if device {
            if get(slot + 1) == n { return true; }
        } else if get(slot + Q_BITS + (n & (OBJECTS - 1)) / 32) & (1 << (n & 31)) != 0 {
            return true;
        }
    }
    false
}

unsafe fn retain_number(head: u32, slot: u32, n: u32) {
    if n == 0 { return; }
    let index = (n & (OBJECTS - 1)) + u32::from(n < OBJECT_BIT) * OBJECTS;
    put(inbox(head) + Q_GENERATIONS + index, n);
    let cell = slot + Q_BITS + index / 32;
    put(cell, get(cell) | (1 << (n & 31)));
}

#[no_mangle]
pub unsafe extern "C" fn receipt_bytes(count: u32, payload: u32) -> u32 {
    if count == 0 || count > QUEUE_LIMIT || payload == 0
        || payload > MAX_SPAN / count - RECEIPT_BYTES { return 0; }
    count * (payload + RECEIPT_BYTES)
}

#[no_mangle]
pub unsafe extern "C" fn receipts(
    head: u32, epoch: u32, count: u32, payload: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let q = inbox(head);
    let bytes = receipt_bytes(count, payload);
    if bytes == 0 || epoch == 0 || get(q + Q_EPOCH) != 0
        || get(ranges(head)) == row_count(head) { return INVALID; }
    let hr = check_bytes(head, address(lo, hi), ready, bytes);
    if hr != OK { return hr; }
    put(q, lo);
    put(q + 1, hi);
    put(q + SPAN, bytes);
    put(q + Q_STRIDE, payload + RECEIPT_BYTES);
    put(q + Q_COUNT, count);
    put(q + Q_EPOCH, epoch);
    insert_range(head, q, 0);
    OK
}

// Complete an Issue through the same query state as the immediate entry. Reissuing
// or releasing it while in flight invalidates just its result, never a later query.
unsafe fn issue_packet(
    head: u32, id: u32, number: u32, flags: u32, out: u64, ready: u32,
) -> u32 {
    let hr = check(head, out, ready, 6);
    if hr != OK { return hr; }
    let hr = query9(head, id, number, 6, flags, 0, 0, 0, 0);
    if hr != OK { return hr; }
    let entry = object_row(head, number);
    output(out, 0, number);
    output(out, 1, 24);
    output(out, 2, get(entry + FORMAT));
    output(out, 3, flags);
    answer(out + 16, entry + DETAIL, 2);
    OK
}

unsafe fn pin_packet7(head: u32, slot: u32, at: u64) {
    let mut image = at + u64::from((20 + input(at, 5)) * 4);
    for _ in 0..input(at, 6) {
        let n = input(image, 0);
        if input(at, 19) != 7 && old_entry(head, n, LAMP7) != 0 {
            retain_number(head, slot, n);
        }
        image += u64::from(LIGHT_ROW * 4);
    }
    for _ in 0..input(at, 7) {
        retain_number(head, slot, input(image, 0));
        retain_number(head, slot, input(image, 16));
        retain_number(head, slot, input(image, 18));
        retain_number(head, slot, input(image, 19));
        image = at + u64::from(input(image, 2) + input(image, 4));
    }
}

unsafe fn pin_packet89(head: u32, slot: u32, at: u64, kind: u32) {
    let count = if kind == 2 { 1 } else if kind == 3 { 2 } else { input(at, 20) };
    let mut item = at + if kind == 2 { 24 } else if kind == 3 { 80 }
        else { u64::from(input(at, 21) + input(at, 22) + input(at, 23)) };
    for _ in 0..count {
        retain_number(head, slot, input(item, 1));
        item += u64::from(input(item, 0));
    }
}

// The staging span is ordinary guest scratch, disjoint from all retained slots.
// The original encoders own both validation and effects. No parsing of caller packets.
#[no_mangle]
pub unsafe extern "C" fn submit(
    head: u32, epoch: u32, sequence: u32, id: u32, kind: u32, slot: u32,
    a: u32, b: u32, c: u32, x: u32, y: u32, z: u32, stride: u32, format: u32, current: u32,
    vl: u32, vh: u32, vr: u32, il: u32, ih: u32, ir: u32, resident: u32,
    lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let q = inbox(head);
    if epoch == 0 || epoch != get(q + Q_EPOCH) || sequence == 0
        || sequence - 1 != get(q + Q_SENT) { return INVALID; }
    if sequence - 1 - get(q + Q_DONE) == get(q + Q_COUNT) { return OUT_OF_MEMORY; }
    let stage = address(lo, hi);
    if stage == 0 { return INVALID; }
    let room = ready.min(get(q + Q_STRIDE) - RECEIPT_BYTES);
    let old = matches!(kind, 5 | 6 | 11);
    let row = if kind == 8 {
        if id == 0 || direct_draw::root_of(linked7(head), a) != id { return BAD7; }
        head
    } else if old { device7(head, id) } else { find(head, id, false, false).unwrap_or(0) };
    if row == 0 { return INVALID; }
    let version = if kind == 8 { 0 } else if old { get(row + BEHAVIOUR) }
        else { get(row + VERSION) };
    let root = if kind == 8 { id } else { get(row + ROOT_ID) };
    let result = match kind {
        1 => queue_record89(head, id, slot, a, b, c, x, y, z, stride, format, current,
            vl, vh, vr, il, ih, ir, resident, lo, hi, room, true),
        2 if slot != 0 => queue_upload89(head, id, a, slot, b, resident, lo, hi, room, true),
        3 if slot == 34 => queue_stretch9(head, id, a, b, c, x, y, z, stride, vl, vh, vr,
            il, ih, ir, resident, resident, lo, hi, room, true),
        4 if version == 9 && slot == 6 => issue_packet(head, id, a, b, stage, room),
        5 => complete_inner7(head, id, format, slot, a, b, c, x, y, z, vl, vh, vr, il, ih, ir,
            resident, lo, hi, room, true),
        6 => viewport_clear7(head, id, a, slot, b, c, x, y, z, vl, vh, vr, resident, lo, hi, room),
        7 => request_pixels(head, row, slot, a, b, c, x, stage, room),
        8 => picture_packet(head, a, b, resident, stage, room),
        9 => host_packet(head, row, slot, a, b, c, x, y, address(vl, vh), vr, resident,
            stage, room),
        10 if slot == 2 => release_packet(head, row, a, stage, room),
        11 if matches!(slot, 5 | 6 | 43) => load_packet7(head, slot, a, b, c, x,
            address(vl, vh), vr, address(il, ih), ir, resident, stage, room),
        12 | 13 => write_packet89(head, row, kind == 13, slot, a, b, c, x, y, z, stride,
            vl, vh, vr, il, ih, ir, resident, stage, room),
        14 => binding_packet(head, row, slot, a, b, c, x, y, z, stage, room),
        _ => return UNSUPPORTED,
    };
    if result == NO_PACKET || (result == OK && kind == 6 && (b == 0 || address(vl, vh) == 0)) {
        return OK;
    }
    if !matches!(result, OK | PARTIAL7 | 0x0876_0878) { return result; }
    let hr = if matches!(kind, 9 | 10) { input(stage, 2) }
        else if result == PARTIAL7 { BAD7 } else { result };
    let table = if kind == 5 && format != 0 { format } else { version };
    let execute = kind == 5 && table == 1;
    let size = input(stage, u32::from(!execute));
    let bytes = size + RECEIPT_BYTES;
    let record = q_slot(q, sequence);
    let out = q_address(q, sequence);
    clear(record, Q_ROW);
    put(record, sequence);
    put(record + 1, id);
    put(record + 2, bytes);
    put(record + 3, kind);
    put(record + 4, root);
    if old || kind == 8 { retain_number(head, record, root); }
    write_bytes(out as *mut u8, 0, RECEIPT_BYTES as usize);
    output(out, 0, RECEIPT_MAGIC);
    output(out, 1, bytes);
    output(out, 2, epoch);
    output(out, 3, sequence);
    output(out, 4, id);
    output(out, 5, version);
    output(out, 6, root);
    output(out, 7, kind);
    output(out, 8, slot);
    output(out, 9, hr);
    output(out, 10, RECEIPT_BYTES);
    output(out, 11, a);
    output(out, 17, table);
    if kind <= 3 {
        pin_packet89(head, record, stage, kind);
        if kind == 1 {
            let start = stage + u64::from((PACKET_HEADER + 15) * 4);
            for k in DECL..CELLS { retain_number(head, record, input(start, k)); }
        }
        if kind == 1 && matches!(slot, 3 | 15 | 17 | 121) {
            let chain = if slot == 3 { a } else { get(row + CHAIN) };
            let own = chain == get(row + CHAIN);
            let entry = object_row(head, chain);
            let count = if own { get(row + PARAMETERS + 3) } else { get(entry + DETAIL) };
            let list = if own { row + BACK } else { chain_buffers(head, entry) };
            retain_number(head, record, chain);
            output(out, 12, chain);
            output(out, 13, get(entry + DETAIL + u32::from(!own)));
            output(out, 14, u32::from(own && count > 1));
            output(out, 15, count);
            output(out, 16, current);
            answer(out + 72, list, count);
            for k in 0..count { retain_number(head, record, get(list + k)); }
        }
    } else if kind == 14 {
        for k in 0..input(stage, 3) {
            retain_number(head, record, input(stage, 10 + k * 8));
            retain_number(head, record, input(stage, 11 + k * 8));
        }
    } else if kind == 12 || kind == 13 {
        retain_number(head, record, input(stage, 3));
        if kind == 12 && matches!(slot, 74 | 85) {
            retain_number(head, record, y);
            retain_number(head, record, get(row + LIVE + DECL));
            for k in 0..STREAMS {
                retain_number(head, record, get(row + LIVE + SOURCES + k));
            }
        } else if kind == 12 && slot != 35 {
            retain_number(head, record, a);
        }
    } else if kind == 11 {
        retain_number(head, record, a);
        retain_number(head, record, b);
        let mut offset = 24;
        while offset < size {
            let at = stage + u64::from(offset);
            retain_number(head, record, input(at, 0));
            retain_number(head, record, input(at, 16));
            retain_number(head, record, input(at, 19));
            offset = input(at, 2) + input(at, 4);
        }
    } else if kind == 7 {
        retain_number(head, record, a);
        retain_number(head, record, input(stage, 6));
        retain_number(head, record, input(stage, 10));
        for k in 0..5 { put(record + 5 + k, input(stage, 2 + k)); }
    } else if kind == 8 {
        retain_number(head, record, a);
        retain_number(head, record, input(stage + 8, 16));
        retain_number(head, record, input(stage + 8, 18));
        retain_number(head, record, input(stage + 8, 19));
    } else if kind == 9 {
        if slot == 10 { retain_number(head, record, c); }
    } else if kind == 10 {
        retain_number(head, record, a);
        for k in 0..input(stage, 7) { retain_number(head, record, input(stage, 8 + k)); }
    } else if kind == 4 {
        put(record + 5, a);
        put(record + 6, input(stage, 5));
        put(record + 7, input(stage, 4));
        retain_number(head, record, a);
        output(out, 12, input(stage, 5));
        output(out, 13, input(stage, 4));
    } else if execute {
        retain_number(head, record, a);
        if b >= OBJECT_BIT { retain_number(head, record, b); }
        let mut at = stage + 16 + u64::from(input(stage, 3) * 32);
        for _ in 0..input(stage, 2) {
            pin_packet7(head, record, at);
            at += u64::from(input(at, 1));
        }
    } else {
        let viewport = if kind == 6 { a } else { get(row + LIVE + PORT_ID7) };
        if viewport >= OBJECT_BIT { retain_number(head, record, viewport); }
        if kind == 5 && ((table == 7 && matches!(slot, 31 | 32))
            || (table == 3 && matches!(slot, 34 | 35))) {
            retain_number(head, record, b);
            retain_number(head, record, get(object_row(head, b) + DETAIL));
        }
        pin_packet7(head, record, stage);
    }
    copy_nonoverlapping(stage as *const u8, (out + u64::from(RECEIPT_BYTES)) as *mut u8,
        size as usize);
    put(q + Q_SENT, sequence);
    hr
}

unsafe fn matches_receipt(head: u32, q: u32, slot: u32, seq: u32, id: u32) -> bool {
    if get(slot + 1) != id { return false; }
    if get(slot + 3) != 8 {
        let index = (id - 1) & (generation(head) - 1);
        if index >= get(head + DEVICES)
            || get(first(head, false) + index * DEVICE_WORDS) != id { return false; }
    }
    for k in 0..(2 * OBJECTS / 32) {
        let mut bits = get(slot + Q_BITS + k);
        while bits != 0 {
            let index = k * 32 + bits.trailing_zeros();
            let n = get(q + Q_GENERATIONS + index);
            if n == 0 || n % OBJECTS != index % OBJECTS
                || (n < OBJECT_BIT) != (index >= OBJECTS) { return false; }
            if index < OBJECTS {
                if get(object_row(head, n)) != n { return false; }
            } else if !direct_draw::generation_held(linked7(head), n) { return false; }
            bits &= bits - 1;
        }
    }
    let at = q_address(q, seq);
    input(at, 0) == RECEIPT_MAGIC && input(at, 1) == get(slot + 2)
        && input(at, 2) == get(q + Q_EPOCH) && input(at, 3) == seq && input(at, 4) == id
        && input(at, 6) == get(slot + 4) && input(at, 7) == get(slot + 3)
        && input(at, 10) == RECEIPT_BYTES
}

// Each outstanding slot owns one hold per distinct number. Device and parent IDs
// are in the fixed envelope. The list survives retirement of the original objects.
#[no_mangle]
pub unsafe extern "C" fn retained(
    head: u32, epoch: u32, sequence: u32, id: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let q = inbox(head);
    if epoch == 0 || get(q + Q_EPOCH) != epoch || sequence <= get(q + Q_DONE)
        || sequence > get(q + Q_SENT) { return INVALID; }
    let slot = q_slot(q, sequence);
    if !matches_receipt(head, q, slot, sequence, id) { return INVALID; }
    let out = address(lo, hi);
    let mut count = 0;
    for pass in 0..2 {
        count = 0;
        for i in 0..(2 * OBJECTS / 32) {
            let mut bits = get(slot + Q_BITS + i);
            while bits != 0 {
                let index = 32 * i + bits.trailing_zeros();
                let n = get(q + Q_GENERATIONS + index);
                count += 1;
                if pass != 0 { output(out, count, n); }
                bits &= bits - 1;
            }
        }
        if pass == 0 {
            let hr = packet_space(head, out, ready, u64::from((count + 1) * 4));
            if hr != OK { return hr; }
        }
    }
    output(out, 0, count);
    OK
}

// Requests can inspect any outstanding sequence. Completion always consumes the oldest.
// Sequence zero reads the producer and completion cursors and the last numeric reply.
#[no_mangle]
pub unsafe extern "C" fn receipt(
    head: u32, epoch: u32, sequence: u32, id: u32, lo: u32, hi: u32, ready: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let q = inbox(head);
    if epoch == 0 || get(q + Q_EPOCH) != epoch { return INVALID; }
    let out = address(lo, hi);
    if sequence == 0 {
        let hr = check(head, out, ready, 6);
        if hr != OK { return hr; }
        answer(out, q + Q_EPOCH, 6);
        return OK;
    }
    if sequence <= get(q + Q_DONE) || sequence > get(q + Q_SENT) { return INVALID; }
    let record = q_slot(q, sequence);
    if !matches_receipt(head, q, record, sequence, id) { return INVALID; }
    let size = get(record + 2);
    let hr = packet_space(head, out, ready, u64::from(size));
    if hr != OK { return hr; }
    copy_nonoverlapping(q_address(q, sequence) as *const u8, out as *mut u8, size as usize);
    OK
}

#[no_mangle]
pub unsafe extern "C" fn confirm(
    head: u32, epoch: u32, sequence: u32, id: u32, result: u32, low: u32, high: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let q = inbox(head);
    if epoch == 0 || get(q + Q_EPOCH) != epoch || sequence == 0
        || sequence - 1 != get(q + Q_DONE) || sequence > get(q + Q_SENT) { return INVALID; }
    let record = q_slot(q, sequence);
    if !matches_receipt(head, q, record, sequence, id) { return INVALID; }
    let at = q_address(q, sequence);
    if get(record + 3) == 7 && result == OK { return INVALID; }
    if get(record + 3) == 4 && get(record + 7) == WAITING && result == OK {
        let n = get(record + 5);
        if input(at, 11) != n || input(at, 12) != get(record + 6) { return INVALID; }
        let entry = object_row(head, n);
        if get(entry) != n { return INVALID; }
        if get(entry + ACTIVE) != 0 && get(entry + DETAIL + 1) == input(at, 12)
            && get(entry + DETAIL) == WAITING {
            let hr = counted9(head, id, n, input(at, 12), low, high);
            if hr != OK { return hr; }
        }
    }
    finish_receipt(q, record, sequence, result, low, high);
    OK
}

unsafe fn finish_receipt(
    q: u32, record: u32, sequence: u32, result: u32, low: u32, high: u32,
) {
    put(q + Q_RESULT, result);
    put(q + Q_VALUE, low);
    put(q + Q_HIGH, high);
    clear(record, Q_ROW);
    put(q + Q_DONE, sequence);
}

unsafe fn dd_queued(head: u32, index: u32) -> bool {
    if head == 0 { return false; }
    let q = inbox(head);
    for k in get(q + Q_DONE)..get(q + Q_SENT) {
        let slot = q_slot(q, k + 1);
        if get(slot + Q_DD + index / 32) & (1 << (index & 31)) != 0 { return true; }
    }
    false
}

unsafe fn root_queued(head: u32, root: u32) -> bool {
    let q = inbox(head);
    for k in get(q + Q_DONE)..get(q + Q_SENT) {
        let record = q_slot(q, k + 1);
        if get(record + 4) == root { return true; }
    }
    false
}

unsafe fn picture_packet(
    head: u32, n: u32, epoch: u32, resident: u32, out: u64, ready: u32,
) -> u32 {
    let h = linked7(head);
    let bytes = direct_draw::frozen_image(h, n, resident, 0, 8);
    if bytes > MAX_SPAN { return bytes; }
    if epoch != direct_draw::image_epoch(h, n) { return BAD7; }
    let hr = span7(head, out, ready, bytes);
    if hr != OK { return hr; }
    output(out, 0, 0x4444_0003);
    output(out, 1, bytes);
    direct_draw::frozen_image(h, n, resident, out, 8);
    OK
}

unsafe fn request_pixels(
    head: u32, row: u32, slot: u32, n: u32, face: u32, level: u32, chain: u32,
    out: u64, ready: u32,
) -> u32 {
    let eight = get(row + VERSION) == 8;
    if !(if eight { slot == 30 } else { matches!(slot, 33 | 4) }) { return UNSUPPORTED; }
    if !valid_surfaces(head, row) { return INVALID; }
    let selected = if slot == 4 { chain } else { get(row + CHAIN) };
    let own = selected == get(row + CHAIN);
    let owner = object_row(head, selected);
    if (slot != 4 && chain != 0) || (!own && (!object_valid(head, row, selected, false)
        || get(owner + KIND) != CHAIN8 || !children8(head, row, owner))) { return INVALID; }
    let entry = resource_entry(head, row, n);
    if entry == 0 || get(entry + POOL) != 2 || get(entry + FORMAT) != 21
        || !matches!(get(entry + KIND), SURFACE | TEXTURE | CUBE)
        || !present(body(head, entry), get(entry + KIND), face, level)
        || item_ready(head, entry, MAX_SPAN) != OK { return INVALID; }
    let hr = check(head, out, ready, 11);
    if hr != OK { return hr; }
    output(out, 0, slot);
    output(out, 1, 44);
    output(out, 2, n);
    output(out, 3, face);
    output(out, 4, level);
    output(out, 5, get(entry + REVISION));
    output(out, 6, selected);
    output(out, 7, get(owner + DETAIL + u32::from(!own)));
    output(out, 8, view_size(head, entry, level, 0));
    output(out, 9, view_size(head, entry, level, 1));
    output(out, 10, if own { 0 } else { get(chain_buffers(head, owner)) });
    OK
}

#[no_mangle]
pub unsafe extern "C" fn confirm_pixels(
    head: u32, epoch: u32, sequence: u32, id: u32, width: u32, height: u32,
    lo: u32, hi: u32, ready: u32, resident: u32,
) -> u32 {
    if !valid(head) { return WRONG_LAYOUT; }
    let q = inbox(head);
    if epoch == 0 || get(q + Q_EPOCH) != epoch || sequence == 0
        || sequence - 1 != get(q + Q_DONE) || sequence > get(q + Q_SENT) { return INVALID; }
    let record = q_slot(q, sequence);
    if get(record + 3) != 7 || !matches_receipt(head, q, record, sequence, id) { return INVALID; }
    let Some(row) = find(head, id, false, false) else { return INVALID };
    let n = get(record + 5);
    let entry = resource_entry(head, row, n);
    if entry == 0 || get(entry + REVISION) != get(record + 8)
        || item_ready(head, entry, MAX_SPAN) != OK { return INVALID; }
    let hr = front_pixels(head, id, n, get(record + 6), get(record + 7),
        lo, hi, width, height, ready, resident);
    if hr != OK { return hr; }
    finish_receipt(q, record, sequence, OK, width, height);
    OK
}

unsafe fn host_packet(
    head: u32, row: u32, slot: u32, a: u32, b: u32, c: u32, x: u32, y: u32,
    at: u64, length: u32, resident: u32, out: u64, ready: u32,
) -> u32 {
    let eight = get(row + VERSION) == 8;
    let gamma = slot == if eight { 18 } else { 21 };
    let mut entry = 0;
    let mut bytes = 32;
    if gamma {
        let hr = check(head, at, length, 384);
        if hr != OK { return hr; }
        bytes += 1536;
        if overlaps(at, 1536, out, bytes) { return INVALID; }
    } else if slot == 10 {
        if c == 0 || !view_fits(head, row, 5, c, x, y) { return INVALID; }
        entry = object_row(head, c);
        let hr = item_ready(head, entry, resident);
        if hr != OK { return hr; }
        let total = 32 + item_bytes(head, entry);
        if total > u64::from(MAX_SPAN) { return OUT_OF_MEMORY; }
        bytes = total as u32;
    } else if !matches!(slot, 11 | 12) && !(slot == 124 && get(row + EX) != 0) {
        return UNSUPPORTED;
    }
    let hr = check_bytes(head, out, ready, bytes);
    if hr != OK { return hr; }
    if slot == 11 {
        if c > 1 || !valid_surfaces(head, row) { return INVALID; }
        if get(row + CURSOR) == 0 || (c != 0 && a == x && b == y) { return NO_PACKET; }
    }
    let arg = if gamma { at } else { out + 12 };
    let reply = state_slots(head, get(row), row, if gamma { 21 } else { slot }, a, b, c,
        x, y, arg as u32, (arg >> 32) as u32, if gamma { length } else { 8 }, 0, 0, 0);
    if reply != OK && !(slot == 12 && reply == 1) { return reply; }
    output(out, 0, slot);
    output(out, 1, bytes);
    output(out, 2, reply);
    output(out, 3, if slot == 12 { get(row + SHOWN) } else { a });
    output(out, 4, b);
    output(out, 5, c);
    output(out, 6, x);
    output(out, 7, y);
    if gamma { answer(out + 32, row + RAMP, 384); }
    if entry != 0 { write_item(head, row, entry, out, 32); }
    OK
}

// A resource's public reference can be released before its last draw plays. The
// packet's zero-count bit alone does not mean destruction while a binding exists.
unsafe fn release_packet(head: u32, row: u32, n: u32, out: u64, ready: u32) -> u32 {
    if n == 0 {
        if get(row + REFS) == 0 || !valid_surfaces(head, row) || !can_release(head, row, 0) {
            return INVALID;
        }
        let count = get(row + PARAMETERS + 3);
        let depth = get(row + AUTO_Z);
        let children = count + 1 + u32::from(depth != 0);
        let hr = check(head, out, ready, 8 + children);
        if hr != OK { return hr; }
        output(out, 0, 0);
        output(out, 1, (8 + children) * 4);
        output(out, 3, 0);
        output(out, 4, 0);
        output(out, 6, 0);
        output(out, 7, children);
        answer(out + 32, row + CHAIN, 1 + count);
        if depth != 0 { output(out, 9 + count, depth); }
        output(out, 2, device_release(head, row));
        output(out, 5, get(row + ACTIVE));
        return OK;
    }
    let entry = object_row(head, n);
    if !object_valid(head, row, n, false) || get(entry + REFS) == 0
        || matches!(get(entry + KIND), VS8 | PS8 | PRIVATE) { return INVALID; }
    let kind = get(entry + KIND);
    if kind == CHAIN8 && !children8(head, row, entry) { return INVALID; }
    let count = if kind == CHAIN8 { get(entry + DETAIL) } else { 0 };
    let hr = check(head, out, ready, 8 + count);
    if hr != OK { return hr; }
    let left = get(entry + REFS) - 1;
    let share = get(entry + SHARE);
    if left == 0 && !can_release(head, row, 0) { return INVALID; }
    if count != 0 { answer(out + 32, chain_buffers(head, entry), count); }
    let result = object(head, get(row), n, 2, 0, 0, 0, 0, 0, 0);
    if result != left { return result; }
    output(out, 0, n);
    output(out, 1, 32 + 4 * count);
    output(out, 2, result);
    output(out, 3, kind);
    output(out, 4, get(entry + HELD));
    output(out, 5, get(entry + ACTIVE));
    output(out, 6, share);
    output(out, 7, count);
    OK
}

// IDirect3DDevice7::Load and the two texture tables. A receipt contains the
// resulting destination chain, including any inherited palette and source key.
unsafe fn load_packet7(
    head: u32, slot: u32, dst: u32, src: u32, dst_epoch: u32, src_epoch: u32,
    point: u64, pr: u32, rect: u64, rr: u32, resident: u32, out: u64, ready: u32,
) -> u32 {
    let h = linked7(head);
    if dst >= OBJECT_BIT || src >= OBJECT_BIT || !valid_image7(head, dst)
        || !valid_image7(head, src) || direct_draw::image_epoch(h, dst) != dst_epoch
        || direct_draw::image_epoch(h, src) != src_epoch { return BAD7; }
    let keep = slot != 43;
    if keep && (point != 0 || rect != 0) { return BAD7; }
    if keep && shape7(head, src, 4) & 1 != 0 && shape7(head, dst, 4) & 1 == 0 {
        return DD7 + 572;
    }
    let a = if point == 0 { OK } else { span7(head, point, pr, 8) };
    let b = if rect == 0 { OK } else { span7(head, rect, rr, 16) };
    if a == BAD7 || b == BAD7 || (point != 0 && rect != 0 && overlaps(point, 8, rect, 16)) {
        return BAD7;
    }
    if a != OK { return a; }
    if b != OK { return b; }
    let hr = texture7(head, dst, src, point, rect, keep, false);
    if hr != OK { return hr; }
    let reads = frozen_chain7(head, src, resident, 0, 0);
    if reads > MAX_SPAN { return reads; }
    let size = frozen_chain7(head, dst, resident, 0, 24);
    if size > MAX_SPAN { return size; }
    if (point != 0 && overlaps(out, size, point, 8))
        || (rect != 0 && overlaps(out, size, rect, 16)) { return BAD7; }
    let hr = span7(head, out, ready, size);
    if hr != OK { return hr; }
    texture7(head, dst, src, point, rect, keep, true);
    output(out, 0, 0x4444_0004);
    output(out, 1, size);
    output(out, 2, dst);
    output(out, 3, src);
    output(out, 4, dst_epoch);
    output(out, 5, src_epoch);
    frozen_chain7(head, dst, resident, out, 24);
    OK
}

// CPU writes publish the resulting allocation. ProcessVertices can use the packet
// itself for its temporary overlapping stream. Nothing in that stream escapes.
unsafe fn write_packet89(
    head: u32, row: u32, unlock: bool, slot: u32, a: u32, b: u32, c: u32, x: u32,
    y: u32, z: u32, count: u32, vl: u32, vh: u32, vr: u32, il: u32, ih: u32, ir: u32,
    resident: u32, out: u64, ready: u32,
) -> u32 {
    let eight = get(row + VERSION) == 8;
    let id = get(row);
    let fill = !unlock && !eight && slot == 35;
    let cpu = !unlock && slot == if eight { 74 } else { 85 };
    let number = if unlock || fill { a } else { x };
    let entry = resource_entry(head, row, number);
    if entry == 0 { return INVALID; }
    let kind = get(entry + KIND);
    let meta = body(head, entry);
    let before = get(entry + REVISION);
    if unlock {
        if y != before || x > 1 || get(entry + DC_HANDLE) != 0 { return INVALID; }
        if kind >= VERTEX_BUFFER {
            if slot != 12 || x | b | c != 0 { return INVALID; }
            if get(meta + NESTING) != 1 || get(meta + FLAGS) & READ_ONLY != 0 {
                let hr = payload(head, id, a, slot, 0, 0, 0, 0, 0, 0, 0, 0, 0, resident, 0, 0);
                return if hr == OK { NO_PACKET } else { hr };
            }
        } else {
            if !present(meta, kind, b, c) || (kind == SURFACE && x != 0) { return INVALID; }
            let surface = kind == SURFACE || x != 0;
            let expected = if surface {
                if eight || kind == VOLUME { 10 } else { 14 }
            } else if eight { 17 } else { 20 };
            if slot != expected { return INVALID; }
            for f in 0..faces(kind) {
                for l in 0..get(meta + LEVELS) {
                    if (f != b || l != c) && get(lock_row(meta, f, l)) != 0 { return INVALID; }
                }
            }
        }
        if resident < get(meta + SPAN) { return NEED_BYTES | get(meta + SPAN); }
    } else {
        let hr = item_ready(head, entry, resident);
        if hr != OK { return hr; }
    }
    let bytes = 48 + item_bytes(head, entry);
    let hr = packet_space(head, out, ready, bytes);
    if hr != OK { return hr; }
    let v = address(vl, vh);
    let i = address(il, ih);
    let size = bytes as u32;
    let hr = if unlock {
        payload(head, id, a, slot, b, c, 0, 0, 0, 0, 0, 0, 0, resident, x, 0)
    } else if cpu {
        process_vertices(head, id, a, b, c, x, y, z, resident, resident,
            out as u32, (out >> 32) as u32, size)
    } else if fill {
        if v != 0 && overlaps(v, 16, out, size) { return INVALID; }
        color_fill(head, id, a, b, c, x, vl, vh, vr, resident)
    } else if slot == if eight { 29 } else { 31 } {
        update_texture(head, id, a, x, resident, resident)
    } else if eight && slot == 28 {
        if count > MAX_SPAN / 16 || (count != 0 && (overlaps(v, count * 16, out, size)
            || overlaps(i, count * 8, out, size))) { return INVALID; }
        copy_blocks8(head, id, a, b, c, x, y, z, count, vl, vh, vr, il, ih, ir, resident, resident)
    } else if !eight && slot == 30 {
        if v != 0 {
            if overlaps(v, 16, out, size) { return INVALID; }
            let hr = check(head, v, vr, 4);
            if hr != OK { return hr; }
        }
        if i != 0 {
            if overlaps(i, 8, out, size) { return INVALID; }
            let hr = check(head, i, ir, 2);
            if hr != OK { return hr; }
        }
        update_surface(head, id, a, b, c, x, y, z, vl, vh, il, ih, 24, resident, resident)
    } else if !eight && slot == 32 {
        target_data(head, id, a, b, c, x, y, z, resident, resident)
    } else { return UNSUPPORTED };
    if hr != OK { return hr; }
    if (unlock && get(entry + REVISION) == before) || (cpu && c == 0) { return NO_PACKET; }
    output(out, 0, 0x4439_0002);
    output(out, 1, size);
    output(out, 2, slot);
    output(out, 3, number);
    output(out, 4, before);
    output(out, 5, a);
    output(out, 6, b);
    output(out, 7, c);
    output(out, 8, x);
    output(out, 9, y);
    output(out, 10, z);
    output(out, 11, count);
    write_item(head, row, entry, out, 48);
    OK
}

// Attach the public and binding counts after the setter. The old row can already
// be retired, so read its generation before the setter and pin it on publication.
unsafe fn binding_result(head: u32, at: u64, old: u32, new: u32) {
    output(at, 0, old);
    output(at, 1, new);
    for k in 0..2 {
        let n = if k == 0 { old } else { new };
        let row = object_row(head, n);
        output(at, 2 + k * 3, if n == 0 { 0 } else { get(row + REFS) });
        output(at, 3 + k * 3, if n == 0 { 0 } else { get(row + HELD) });
        output(at, 4 + k * 3, if n == 0 { 0 } else { get(row + ACTIVE) });
    }
}

unsafe fn binding_packet(
    head: u32, row: u32, slot: u32, a: u32, b: u32, c: u32, x: u32, y: u32, z: u32,
    out: u64, ready: u32,
) -> u32 {
    let eight = get(row + VERSION) == 8;
    let both = eight && slot == 31;
    let cell = if eight {
        match slot {
            31 => 0,
            61 if a < 8 => TEXTURES + a,
            83 if a < STREAMS => SOURCES + a,
            85 => INDICES,
            _ => return INVALID,
        }
    } else {
        match slot {
            37 if a < 4 => 0,
            39 => 0,
            65 => {
                let Some(index) = sampler_row(a) else { return INVALID };
                TEXTURES + index
            }
            87 | 89 => DECL,
            92 => VS,
            100 if a < STREAMS => SOURCES + a,
            104 => INDICES,
            107 => PS,
            _ => return INVALID,
        }
    };
    let pending = cell != 0 && get(row + RECORDING) != 0;
    let pos = if cell != 0 { row + (if pending { PENDING + MASK } else { LIVE }) + cell }
        else if both { row + TARGETS } else if slot == 39 { row + Z_BUFFER }
        else { row + TARGETS + 3 * a };
    let old = if pending && !named(row + PENDING, cell) { 0 } else { get(pos) };
    let depth = get(row + Z_BUFFER);
    let bytes = if both { 104 } else { 72 };
    let hr = check_bytes(head, out, ready, bytes);
    if hr != OK { return hr; }
    let id = get(row);
    let hr = if eight {
        state8(head, id, slot, a, b, c, x, y, z, 0, 0, 0, 0, 0, 0)
    } else {
        state9(head, id, slot, a, b, c, x, y, if slot == 100 { x } else { 0 }, 0, 0, 0, 0, 0)
    };
    if hr != OK { return hr; }
    let next = if pending && !named(row + PENDING, cell) { 0 } else { get(pos) };
    output(out, 0, slot);
    output(out, 1, bytes);
    output(out, 2, u32::from(pending));
    output(out, 3, 1 + u32::from(both));
    output(out, 4, a);
    output(out, 5, b);
    output(out, 6, c);
    output(out, 7, x);
    output(out, 8, y);
    output(out, 9, z);
    binding_result(head, out + 40, old, next);
    if both { binding_result(head, out + 72, depth, get(row + Z_BUFFER)); }
    OK
}
