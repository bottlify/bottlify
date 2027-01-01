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
const LAYOUT: u32 = 0x4433_4403;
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
const LIVE: u32 = 6;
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
const CELLS: u32 = CLIP_STATUS + 2;
const MASK: u32 = CELLS.div_ceil(32);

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
    let length = words * 4;
    let Some(end) = at.checked_add(u64::from(length)) else { return INVALID };
    let first = u64::from(head) * 4;
    let past = first + u64::from(get(head + WORDS)) * 4;
    if at == 0 || end > memory_bytes() || (at < past && end > first) {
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

unsafe fn defaults9(live: u32, depth: u32, max_point: f32, width: u32, height: u32) {
    clear(live, CELLS);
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
    if matches!(slot, 48 | 50 | 56 | 63 | 76) {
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

unsafe fn predefined9(record: u32, kind: u32, device: u32) {
    let pixel = kind != 3;
    let vertex = kind != 2;
    clear(record, MASK);
    if kind == 1 {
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
    create_sized(head, version, depth, max_point, lo, hi, 640, 480, 6, 4)
}

/// # Safety
/// As for create. Width and height are the resolved back buffer extent.
#[no_mangle]
pub unsafe extern "C" fn create_sized(
    head: u32, version: u32, depth: u32, max_point: f32, lo: u32, hi: u32,
    width: u32, height: u32, planes: u32, ready: u32,
) -> u32 {
    if !valid(head) {
        return WRONG_LAYOUT;
    }
    if version != 9 {
        return UNSUPPORTED;
    }
    if width == 0 || height == 0 || planes > PLANE_LIMIT {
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
    let Some(block) = claim(head, true) else { return OUT_OF_MEMORY };
    let record = block + SAVED;
    put(block + OWNER, get(row + NUMBER));
    add_ref(row);
    if kind == 0 {
        let pending = row + PENDING;
        copy_nonoverlapping(word(pending), word(record), MASK as usize);
        transfer(record, pending + MASK, record + MASK);
        save_table(pending + MASK, record + MASK, TRANSFORMS, MATRIX_ROW, true);
        save_table(pending + MASK, record + MASK, LIGHTS, LIGHT_ROW, true);
        put(row + RECORDING, 0);
    } else {
        predefined9(record, kind, row);
        transfer(record, row + LIVE, record + MASK);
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
        9 => device9(head, row, slot, a, b, c, address(lo, hi), ready),
        _ => UNSUPPORTED,
    }
}

unsafe fn device9(
    head: u32, row: u32, slot: u32, a: u32, b: u32, c: u32, at: u64, ready: u32,
) -> u32 {
    match slot {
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
        _ => UNSUPPORTED,
    }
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
            if slot == 4 {
                transfer(record, live, saved);
                capture_table(live, saved, TRANSFORMS, MATRIX_ROW);
                capture_table(live, saved, LIGHTS, LIGHT_ROW);
            } else {
                if !room(live, saved, TRANSFORMS, MATRIX_ROW, MATRIX_LIMIT)
                    || !room(live, saved, LIGHTS, LIGHT_ROW, LIGHT_LIMIT) {
                    return OUT_OF_MEMORY;
                }
                transfer(record, saved, live);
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
