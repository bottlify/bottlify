/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! One engine thread owns the table and the resident bytes. Public references, bindings
//! and views have different lifetimes. No call lends a mutable record to the other thread.

#![no_std]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::num::NonZeroU32;
use core::ptr::{copy_nonoverlapping, read_unaligned, write_bytes, write_unaligned};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

const UNSUPPORTED: i32 = -1;
const INVALID: i32 = -2;
const STATE: i32 = -3;
const ARG: i32 = 0x8007_0057u32 as i32;
const FULL: i32 = 0x8007_000eu32 as i32;
const NEED_STORAGE: i32 = 1;
const NEED_DESC: i32 = 2;
const NEED_BOX: i32 = 3;
const NEED_OUTPUT: i32 = 4;
const NEED_TABLE: i32 = 5;
const NEED_SOURCE: i32 = 6;

const BUFFER: u32 = 1;
const LINE: u32 = 2;
const IMAGE: u32 = 3;
const VOLUME: u32 = 4;
const SRV: u32 = 8;
const RTV: u32 = 32;
const DSV: u32 = 64;
const UAV: u32 = 128;
const LEVEL_10_1: u32 = 0xa100;
const LEVEL_11: u32 = 0xb000;
const BC: u32 = 1;
const ASTC: u32 = 2;
const NO_D32S8: u32 = 4;
const FLOAT_FOR_16: u32 = 8;
const SLICED: u32 = 16;

// The low families are contiguous. Find the last family start at or below the format.
#[no_mangle]
pub extern "C" fn family(f: u32) -> u32 {
    const LOW: u64 = (1 << 1) | (1 << 5) | (1 << 9) | (1 << 15) | (1 << 19)
        | (1 << 23) | (1 << 26) | (1 << 27) | (1 << 33) | (1 << 39) | (1 << 44)
        | (1 << 48) | (1 << 53) | (1 << 60);
    if (1..=64).contains(&f) {
        return 63 - (LOW & (u64::MAX >> (63 - f.min(63)))).leading_zeros();
    }
    if matches!(f, 65 | 67 | 89) {
        return f;
    }
    if matches!(f, 87 | 88 | 90..=93) {
        return 90 + 2 * matches!(f, 88 | 92 | 93) as u32;
    }
    if compressed(f) {
        return f - (f - 70) % 3;
    }
    0
}

fn compressed(f: u32) -> bool {
    matches!(f, 70..=84 | 94..=99)
}

fn typeless(f: u32) -> bool {
    f != 0 && family(f) == f && !matches!(f, 26 | 65 | 67 | 89)
}

fn depth(f: u32) -> bool {
    matches!(f, 20 | 40 | 45 | 55)
}

fn edge(f: u32) -> u32 {
    if compressed(f) { 4 } else { 1 }
}

#[no_mangle]
pub extern "C" fn unit_bytes(f: u32) -> u32 {
    if compressed(f) {
        return 16 - 8 * matches!(f, 70..=72 | 79..=81) as u32;
    }
    16 * matches!(f, 1..=4) as u32
        + 12 * matches!(f, 5..=8) as u32
        + 8 * matches!(f, 9..=22) as u32
        + 4 * matches!(f, 23..=47 | 67 | 87..=93) as u32
        + 2 * matches!(f, 48..=59) as u32
        + matches!(f, 60..=65) as u32
}

fn typed(f: u32, bind: u32) -> u32 {
    if !typeless(f) {
        return f;
    }
    if bind & DSV != 0 && matches!(f, 19 | 39 | 44 | 53) {
        return f + 1 + (f == 53) as u32;
    }
    if matches!(f, 19 | 44) {
        return f;
    }
    if f == 90 || f == 92 {
        return 87 + (f == 92) as u32;
    }
    f + 1 + (f == 39) as u32
}

fn conversion(t: u32, options: u32) -> bool {
    matches!(t, 6..=8 | 65) || (compressed(t) && options & BC == 0)
        || (options & FLOAT_FOR_16 != 0 && matches!(t, 11 | 13 | 35 | 37 | 56 | 58))
}

// Storage codes are canonical DXGI spellings, with two more for ASTC 4x4.
#[no_mangle]
pub extern "C" fn storage(f: u32, bind: u32, options: u32) -> u32 {
    let t = typed(f, bind);
    if family(f) == 0 || matches!(t, 19 | 21 | 22 | 44 | 46 | 47) {
        return 0;
    }
    if !conversion(t, options) {
        if t == 20 && options & NO_D32S8 != 0 {
            return 45;
        }
        if t == 89 {
            return 24;
        }
        return t - (t == 88) as u32 - 2 * (t == 93) as u32;
    }
    if compressed(t) {
        let srgb = matches!(t, 72 | 75 | 78 | 99) as u32;
        if t <= 78 && options & ASTC != 0 {
            return 256 + srgb;
        }
        if (80..=84).contains(&t) {
            return 61 + 2 * matches!(t, 81 | 84) as u32 - 12 * (t >= 83) as u32;
        }
        return if t < 95 || t > 96 { 28 + srgb } else { 10 };
    }
    if t == 65 {
        return 28;
    }
    if t <= 8 {
        return t - 4;
    }
    2 + 14 * (t >= 35) as u32 + 25 * (t >= 56) as u32
}

fn twin(f: u32, kept: u32) -> u32 {
    if !typeless(f) {
        return 0;
    }
    if kept == 87 {
        return 91;
    }
    if matches!(kept, 28 | 71 | 74 | 77 | 98 | 256) {
        return kept + 1;
    }
    // srgbTwin also names a hypothetical twin of single and dual channel BC.
    if matches!(kept, 80 | 83 | 95) { kept + 512 } else { 0 }
}

#[no_mangle]
pub extern "C" fn renderable(code: u32, tier_one: u32, rg11b10: u32) -> u32 {
    if matches!(code, 11 | 13 | 31 | 35 | 37 | 51 | 56 | 58 | 63) {
        return (tier_one != 0) as u32;
    }
    (code != 0 && (code != 26 || tier_one == 1 || rg11b10 != 0)) as u32
}

#[no_mangle]
pub extern "C" fn resolvable(code: u32) -> u32 {
    matches!(code, 10 | 24 | 28 | 29 | 34 | 49 | 54 | 61 | 87 | 91) as u32
}

fn linear(code: u32) -> u32 {
    if code >= 512 {
        return code - 512;
    }
    if code == 91 {
        return 87;
    }
    code - matches!(code, 29 | 72 | 75 | 78 | 99 | 257) as u32
}

#[no_mangle]
pub extern "C" fn copy_compatible(a: u32, b: u32) -> u32 {
    (a != 0 && b != 0 && linear(a) == linear(b)) as u32
}

#[no_mangle]
pub extern "C" fn quality_levels(f: u32, samples: u32) -> u32 {
    if samples != 4 {
        return (samples == 1) as u32;
    }
    let t = typed(f, 0);
    (!conversion(t, 0) && (depth(typed(f, DSV)) || resolvable(storage(f, 0, 0)) != 0)) as u32
}

fn allows(f: u32, bind: u32) -> bool {
    let stencil = matches!(family(f), 19 | 44);
    family(f) != 0 && bind & 7 == 0
        && (bind & SRV == 0 || !depth(f))
        && (bind & DSV == 0 || (bind & (RTV | UAV) == 0
            && (depth(f) || matches!(f, 19 | 39 | 44 | 53))))
        && (bind & RTV == 0 || !(depth(f) || stencil || compressed(f) || f == 67))
        && (bind & UAV == 0 || !(depth(f) || stencil || compressed(f)))
}

fn address(lo: u32, hi: u32) -> u64 {
    lo as u64 | ((hi as u64) << 32)
}

fn fits(p: u64, n: u32) -> bool {
    let end = (wasm::memory_size::<0>() as u64).saturating_mul(65536);
    p <= end && (n == 0 || (p != 0 && n as u64 <= end - p))
}

fn overlaps(p: u64, n: u32, q: u64, m: u32) -> bool {
    n != 0 && m != 0 && p < q + m as u64 && q < p + n as u64
}

// Every address below is in a validated, exclusively lent span. Guest words may be unaligned.
unsafe fn get(p: usize, i: usize) -> u32 {
    read_unaligned((p + 4 * i) as *const u32)
}

unsafe fn set(p: usize, i: usize, value: u32) {
    write_unaligned((p + 4 * i) as *mut u32, value);
}

unsafe fn move_bytes(dst: usize, src: usize, n: u32) {
    copy_nonoverlapping(src as *const u8, dst as *mut u8, n as usize);
}

const VERSION: u32 = 0x5231_0001;
const TAG: usize = 0;
const CAP: usize = 1;
const API: usize = 2;
const LEVEL: usize = 3;
const OPTIONS: usize = 4;
const LO: usize = 5;
const HI: usize = 6;
const POOL: usize = 7;
const LAST: usize = 8;
const CHILDREN: usize = 9;
const HELD: usize = 10;
const HEADER: usize = HELD + 9 * 3 + 1;

// Both kinds share the same slots. A view's first and count are faces even for cube arrays.
const ID: usize = 0;
const KIND: usize = 1;
const REFS: usize = 2;
const PINS: usize = 3;
const VIEWS: usize = 4;
const PRIORITY: usize = 5;
const BASE: usize = 6;
const SIZE: usize = 7;
const CLASS: usize = 8;
const PARENT: usize = 9;
const MIP: usize = 10;
const LEVELS: usize = 11;
const FIRST: usize = 12;
const COUNT: usize = 13;
const ELEMENT: usize = 14;
const DESC: usize = 15;
const WORDS: usize = DESC + 11 + 1;

#[no_mangle]
pub extern "C" fn room_bytes(slots: u32) -> u32 {
    let size = (HEADER as u64 + slots as u64 * WORDS as u64) * 4;
    if slots == 0 || size > i32::MAX as u64 { 0 } else { size as u32 }
}

// Detect stale layouts and damaged records before following offsets or changing counts.
unsafe fn check(p: usize, words: usize) -> u32 {
    let mut value = VERSION ^ p as u32;
    for i in 0..words - 1 {
        value = value.rotate_left(7).wrapping_add(get(p, i));
    }
    value
}

unsafe fn seal(p: usize, words: usize) {
    set(p, words - 1, check(p, words));
}

unsafe fn arena(h: usize) -> u64 {
    address(get(h, LO), get(h, HI))
}

unsafe fn head(word: u32) -> usize {
    let p = word as u64 * 4;
    let h = p as usize;
    if !fits(p, HEADER as u32 * 4) || get(h, TAG) != VERSION
        || check(h, HEADER) != get(h, HEADER - 1) {
        return 0;
    }
    let n = room_bytes(get(h, CAP));
    let pool = get(h, POOL);
    if n == 0 || pool == 0 || !fits(p, n) || !fits(arena(h), pool)
        || overlaps(p, n, arena(h), pool) || get(h, CHILDREN) > get(h, CAP)
        || get(h, LAST) > i32::MAX as u32 {
        return 0;
    }
    h
}

unsafe fn external(h: usize, p: u64, n: u32) -> bool {
    fits(p, n) && !overlaps(p, n, h as u64, room_bytes(get(h, CAP)))
        && !overlaps(p, n, arena(h), get(h, POOL))
}

#[no_mangle]
pub unsafe extern "C" fn open(word: u32, bytes: u32, slots: u32, api: u32, level: u32,
    options: u32, lo: u32, hi: u32, pool: u32) -> i32 {
    let p = word as u64 * 4;
    let a = address(lo, hi);
    if bytes == 0 || bytes != room_bytes(slots) || !fits(p, bytes)
        || pool == 0 || !fits(a, pool) || overlaps(p, bytes, a, pool)
        || !matches!(api, 10 | 11) || !matches!(level, 0xa000 | LEVEL_10_1 | LEVEL_11)
        || options & !31 != 0 {
        return STATE;
    }
    let h = p as usize;
    write_bytes(h as *mut u8, 0, bytes as usize);
    set(h, TAG, VERSION);
    set(h, CAP, slots);
    set(h, API, api);
    set(h, LEVEL, level);
    set(h, OPTIONS, options);
    set(h, LO, lo);
    set(h, HI, hi);
    set(h, POOL, pool);
    seal(h, HEADER);
    0
}

fn slot(h: usize, id: u32, capacity: NonZeroU32) -> usize {
    let index = id.wrapping_sub(1) % capacity;
    h + 4 * (HEADER + index as usize * WORDS)
}

unsafe fn lookup(h: usize, id: u32) -> usize {
    if h == 0 || id == 0 || id > get(h, LAST) {
        return 0;
    }
    let Some(capacity) = NonZeroU32::new(get(h, CAP)) else { return 0 };
    let p = slot(h, id, capacity);
    if get(p, ID) != id || check(p, WORDS) != get(p, WORDS - 1) {
        return 0;
    }
    p
}

unsafe fn resource(h: usize, id: u32) -> usize {
    let p = lookup(h, id);
    if p == 0 || !(BUFFER..=VOLUME).contains(&get(p, KIND)) {
        return 0;
    }
    let d = desc(p);
    let bytes = total(d);
    if bytes == 0 || get(p, SIZE) != bytes || bytes > get(h, POOL)
        || get(p, BASE) > get(h, POOL) - bytes || get(p, CLASS) >= 9 {
        return 0;
    }
    p
}

unsafe fn next_id(h: usize, capacity: NonZeroU32) -> u32 {
    let mut id = get(h, LAST);
    for _ in 0..capacity.get() {
        if id == i32::MAX as u32 {
            break;
        }
        id += 1;
        let p = slot(h, id, capacity);
        if get(p, ID) == 0 {
            for i in 1..WORDS {
                if get(p, i) != 0 {
                    return 0;
                }
            }
            return id;
        }
    }
    0
}

unsafe fn publish(h: usize, p: usize, id: u32, kind: u32) {
    set(p, ID, id);
    set(p, KIND, kind);
    set(p, REFS, 1);
    set(h, LAST, id);
    set(h, CHILDREN, get(h, CHILDREN) + 1);
    seal(p, WORDS);
    seal(h, HEADER);
}

// Descriptors stay in their native ABI. Use the same accessors before and after publication.
#[derive(Clone, Copy)]
struct Desc {
    p: usize,
    dim: u32,
}

#[inline(always)]
unsafe fn desc(r: usize) -> Desc {
    Desc { p: r + DESC * 4, dim: get(r, KIND) }
}

#[no_mangle]
pub extern "C" fn desc_bytes(kind: u32, api: u32) -> u32 {
    if kind == BUFFER {
        return 20 + 4 * (api == 11) as u32;
    }
    if matches!(kind, SRV | RTV | DSV | UAV) {
        return 20 + 4 * (kind == SRV || (kind == DSV && api == 11)) as u32;
    }
    if (LINE..=VOLUME).contains(&kind) {
        return 32 + 12 * (kind == IMAGE) as u32 + 4 * (kind == VOLUME) as u32;
    }
    0
}

fn shrink(size: u32, mip: u32) -> u32 {
    (size >> mip).max(1)
}

impl Desc {
    fn usage_index(self) -> usize {
        1 + 3 * (self.dim != BUFFER) as usize + 3 * (self.dim == IMAGE) as usize
            + (self.dim == VOLUME) as usize
    }

    unsafe fn usage(self) -> u32 { get(self.p, self.usage_index()) }
    unsafe fn bind(self) -> u32 { get(self.p, self.usage_index() + 1) }
    unsafe fn cpu(self) -> u32 { get(self.p, self.usage_index() + 2) }
    unsafe fn misc(self) -> u32 { get(self.p, self.usage_index() + 3) }
    unsafe fn width(self) -> u32 { get(self.p, 0) }

    unsafe fn height(self) -> u32 {
        if self.dim >= IMAGE { get(self.p, 1) } else { 1 }
    }

    unsafe fn depth(self) -> u32 {
        if self.dim == VOLUME { get(self.p, 2) } else { 1 }
    }

    unsafe fn format(self) -> u32 {
        if self.dim == BUFFER { 0 } else { get(self.p, 3 + (self.dim != LINE) as usize) }
    }

    unsafe fn samples(self) -> u32 {
        if self.dim == IMAGE { get(self.p, 5) } else { 1 }
    }

    unsafe fn slices(self) -> u32 {
        if matches!(self.dim, LINE | IMAGE) { get(self.p, self.dim as usize) } else { 1 }
    }

    unsafe fn full(self) -> u32 {
        32 - self.width().max(self.height()).max(self.depth()).leading_zeros()
    }

    unsafe fn levels(self) -> u32 {
        if self.dim == BUFFER {
            return 1;
        }
        let count = get(self.p, self.dim as usize - 1);
        if count == 0 { self.full() } else { count }
    }

    unsafe fn unit(self) -> u32 {
        if self.dim == BUFFER { 1 } else { unit_bytes(self.format()) }
    }

    unsafe fn options(self, h: usize) -> u32 {
        let options = get(h, OPTIONS);
        let shared = if get(h, API) == 11 { 0x102 } else { 0x12 };
        if (self.dim == VOLUME && options & SLICED == 0)
            || (self.dim != VOLUME && options & ASTC != 0 && self.misc() & shared != 0) {
            return options & !(BC | ASTC);
        }
        options
    }

    unsafe fn class(self, h: usize, given: bool) -> u32 {
        if self.cpu() != 0 {
            return (self.dim != BUFFER) as u32;
        }
        if self.dim == BUFFER {
            return 2 + given as u32;
        }
        let options = self.options(h);
        let kept = storage(self.format(), self.bind(), options);
        if kept == 0 {
            return 4;
        }
        if depth(kept) {
            return 5;
        }
        if conversion(typed(self.format(), self.bind()), options) {
            return 6;
        }
        7 + given as u32
    }
}

unsafe fn valid(h: usize, d: Desc, given: bool) -> bool {
    let eleven = get(h, API) == 11;
    let level = get(h, LEVEL);
    let bind = d.bind();
    let cpu = d.cpu();
    let usage = d.usage();
    if bind & !255 != 0 || (bind & UAV != 0 && !(eleven && level >= LEVEL_11 && usage == 0))
        || d.width() == 0 {
        return false;
    }
    let access = match usage {
        0 => cpu == 0,
        1 => given && cpu == 0 && (1..=15).contains(&bind),
        2 => cpu == 0x10000 && (1..=15).contains(&bind),
        3 => bind == 0 && cpu != 0 && cpu & !0x30000 == 0,
        _ => false,
    };
    if !access {
        return false;
    }
    let raw = d.misc();
    let misc = if eleven { (raw & 7) | ((raw & 0x300) >> 4) } else { raw };
    let extra = if eleven { raw & !0x307 } else { 0 };
    if d.dim == BUFFER {
        if misc & 0x25 != 0 || extra & !0xf0 != 0 || (bind & 4 != 0 && d.width() % 16 != 0)
            || (extra & 0x60 != 0 && bind & !(SRV | UAV) != 0)
            || (extra & 0x20 != 0 && (bind == 0 || extra & 0x40 != 0)) {
            return false;
        }
        if extra & 0x40 != 0 {
            let stride = get(d.p, 5);
            return (4..=2048).contains(&stride) && stride % 4 == 0 && d.width() % stride == 0;
        }
        return true;
    }
    let limit = if d.dim == VOLUME { 2048 } else if eleven && level >= LEVEL_11 {
        16384
    } else {
        8192
    };
    let f = d.format();
    let slices = d.slices();
    if d.width() > limit || d.height() == 0 || d.height() > limit
        || d.depth() == 0 || d.depth() > limit || slices == 0 || d.levels() > d.full()
        || !allows(f, bind) || (f >= 94 && level < LEVEL_11) || extra & !0x880 != 0
        || (misc & 1 != 0 && bind & (SRV | RTV) != (SRV | RTV))
        || (misc & 32 != 0 && (usage != 0 || bind & RTV == 0 || !matches!(f, 87 | 90 | 91))) {
        return false;
    }
    let named = extra & 0x800 != 0;
    let shared = misc & 0x12;
    if shared == 0x12 || (named && shared == 0)
        || (shared != 0 && (matches!(usage, 1 | 2) || (named && usage == 3))) {
        return false;
    }
    if misc & 4 != 0 && (d.dim != IMAGE || slices < 6
        || (slices != 6 && !(eleven && level >= LEVEL_10_1))) {
        return false;
    }
    let samples = d.samples();
    let quality = if d.dim == IMAGE { get(d.p, 6) } else { 0 };
    quality_levels(f, samples) != 0
        && (quality == 0 || (quality >= 0xffff_fffe && level >= LEVEL_10_1))
        && (samples == 1 || (d.levels() == 1 && slices == 1 && usage == 0 && !given))
}

fn units(n: u32, block: u32) -> u32 {
    n / block + (n % block != 0) as u32
}

// Sizes are checked in wide arithmetic once. Every subsequent partial sum fits a u32.
unsafe fn prefix(d: Desc, levels: u32) -> u64 {
    let block = edge(d.format());
    let mut bytes = 0;
    for mip in 0..levels {
        let columns = units(shrink(d.width(), mip), block);
        let rows = units(shrink(d.height(), mip), block);
        bytes += columns as u64 * rows as u64 * shrink(d.depth(), mip) as u64 * d.unit() as u64;
    }
    bytes
}

unsafe fn total(d: Desc) -> u32 {
    let levels = d.levels();
    let slices = d.slices();
    if d.width() == 0 || levels == 0 || levels > 15 || slices == 0
        || (d.dim != BUFFER && (d.width() > 16384 || d.height() > 16384 || d.height() == 0
            || d.depth() > 2048 || d.depth() == 0)) {
        return 0;
    }
    let slice = prefix(d, levels);
    if slice > u32::MAX as u64 / slices as u64 { 0 } else { slice as u32 * slices }
}

#[derive(Clone, Copy)]
struct Level {
    at: u32,
    w: u32,
    h: u32,
    z: u32,
    block: u32,
    unit: u32,
    row: u32,
    rows: u32,
    plane: u32,
}

// Keep the checked divisor across both operations, including the second pass of creation.
unsafe fn chain(d: Desc, index: u32) -> Option<NonZeroU32> {
    let levels = NonZeroU32::new(d.levels())?;
    (index / levels < d.slices()).then_some(levels)
}

#[inline(always)]
unsafe fn geometry(d: Desc, index: u32, levels: NonZeroU32) -> Level {
    let mip = index % levels;
    let slice = index / levels;
    let at = slice * prefix(d, levels.get()) as u32 + prefix(d, mip) as u32;
    let w = shrink(d.width(), mip);
    let h = shrink(d.height(), mip);
    let z = shrink(d.depth(), mip);
    let block = edge(d.format());
    let unit = d.unit();
    let row = units(w, block) * unit;
    let rows = units(h, block);
    Level { at, w, h, z, block, unit, row, rows, plane: row * rows }
}

unsafe fn data(h: usize, p: usize) -> usize {
    arena(h) as usize + get(p, BASE) as usize
}

fn needed(row: u32, rows: u32, depth: u32, pitch: u32, slice: u32) -> u64 {
    row as u64 + (rows - 1) as u64 * pitch as u64 + (depth - 1) as u64 * slice as u64
}

unsafe fn transfer(dst: usize, stride: u32, plane: u32, src: usize, pitch: u32, slice: u32,
    row: u32, rows: u32, depth: u32) {
    for z in 0..depth {
        let to = dst + (z * plane) as usize;
        let from = src + (z * slice) as usize;
        if row == stride && row == pitch {
            move_bytes(to, from, row * rows);
        } else {
            for y in 0..rows {
                move_bytes(to + (y * stride) as usize, from + (y * pitch) as usize, row);
            }
        }
    }
}

unsafe fn available(h: usize, slots: NonZeroU32, base: u32, len: u32) -> i32 {
    let pool = get(h, POOL);
    if base > pool || len > pool - base {
        return INVALID;
    }
    for i in 1..=slots.get().min(get(h, LAST)) {
        let s = slot(h, i, slots);
        let id = get(s, ID);
        if id == 0 {
            if get(s, WORDS - 1) != 0 {
                return STATE;
            }
            continue;
        }
        if lookup(h, id) != s {
            return STATE;
        }
        if get(s, KIND) <= VOLUME
            && overlaps(base as u64, len, get(s, BASE) as u64, get(s, SIZE)) {
            return INVALID;
        }
    }
    0
}

unsafe fn account(h: usize, p: usize, take: bool) {
    let i = HELD + get(p, CLASS) as usize * 3;
    let size = get(p, SIZE);
    let bytes = get(h, i + 1);
    if take {
        set(h, i, get(h, i) + 1);
        set(h, i + 1, bytes + size);
        set(h, i + 2, get(h, i + 2).max(bytes + size));
    } else {
        set(h, i, get(h, i) - 1);
        set(h, i + 1, bytes - size);
    }
}

// One record per supplied subresource. A missing tail stays zero. All sources are immutable
// through the second pass, so a short final slice cannot leave a partial create.
const INITIAL: u32 = 20;

#[no_mangle]
pub unsafe extern "C" fn create(word: u32, dim: u32, lo: u32, hi: u32, len: u32,
    base: u32, capacity: u32, init_lo: u32, init_hi: u32, init_len: u32, count: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let raw = address(lo, hi);
    let table = address(init_lo, init_hi);
    if !(BUFFER..=VOLUME).contains(&dim) || raw == 0 {
        return ARG;
    }
    if !external(h, raw, len) || !external(h, table, init_len)
        || overlaps(raw, len, table, init_len) || count > u32::MAX / INITIAL {
        return INVALID;
    }
    let api = get(h, API);
    let n = desc_bytes(dim, api);
    if len < n {
        return NEED_DESC;
    }
    let d = Desc { p: raw as usize, dim };
    if !valid(h, d, count != 0) {
        return ARG;
    }
    let size = total(d);
    if size == 0 {
        return FULL;
    }
    if init_len < count * INITIAL {
        return NEED_TABLE;
    }
    let Some(slots) = NonZeroU32::new(get(h, CAP)) else { return STATE };
    let room = available(h, slots, base, capacity);
    if room != 0 {
        return room;
    }
    if capacity < size {
        return NEED_STORAGE;
    }
    let id = next_id(h, slots);
    if id == 0 {
        return FULL;
    }
    let Some(levels) = NonZeroU32::new(d.levels()) else { return ARG };
    let entries = levels.get() * d.slices();
    let start = arena(h) as usize + base as usize;
    for pass in 0..2 {
        if pass == 1 {
            write_bytes(start as *mut u8, 0, size as usize);
        }
        for i in 0..count {
            let entry = table as usize + (i * INITIAL) as usize;
            let source = address(get(entry, 0), get(entry, 1));
            let bytes = get(entry, 2);
            if pass == 0 {
                if source == 0 {
                    return ARG;
                }
                if !external(h, source, bytes) || overlaps(raw, len, source, bytes)
                    || overlaps(table, init_len, source, bytes) {
                    return INVALID;
                }
            }
            if i >= entries {
                continue;
            }
            let g = geometry(d, i, levels);
            let mut pitch = get(entry, 3);
            if pitch == 0 {
                pitch = g.row;
            }
            let mut slice = get(entry, 4);
            if slice == 0 {
                // With more than one plane a saturated slice always fails the length check.
                slice = pitch.saturating_mul(g.rows);
            }
            if pass == 0 {
                let need = needed(g.row, g.rows, g.z, pitch, slice);
                if need > u32::MAX as u64 {
                    return INVALID;
                }
                if need > bytes as u64 {
                    return NEED_SOURCE + i as i32;
                }
            } else {
                transfer(start + g.at as usize, g.row, g.plane, source as usize, pitch, slice,
                    g.row, g.rows, g.z);
            }
        }
    }
    let p = slot(h, id, slots);
    move_bytes(p + DESC * 4, d.p, n);
    if dim != BUFFER {
        set(p, DESC + dim as usize - 1, levels.get());
    } else if api == 11 && d.misc() & 0x40 == 0 {
        set(p, DESC + 5, 0);
    }
    set(p, BASE, base);
    set(p, SIZE, size);
    set(p, CLASS, d.class(h, count != 0));
    account(h, p, true);
    publish(h, p, id, dim);
    0
}

#[no_mangle]
pub unsafe extern "C" fn required(word: u32, dim: u32, lo: u32, hi: u32, len: u32,
    index: u32, row: u32, plane: u32) -> u32 {
    let h = head(word);
    let at = address(lo, hi);
    if h == 0 || !(BUFFER..=VOLUME).contains(&dim) || !external(h, at, len)
        || len < desc_bytes(dim, get(h, API)) {
        return 0;
    }
    let d = Desc { p: at as usize, dim };
    let bytes = total(d);
    if bytes == 0 || index == u32::MAX {
        return bytes;
    }
    let Some(levels) = chain(d, index) else { return 0 };
    let g = geometry(d, index, levels);
    let pitch = if row == 0 { g.row } else { row };
    let slice = if plane == 0 { pitch.saturating_mul(g.rows) } else { plane };
    let n = needed(g.row, g.rows, g.z, pitch, slice);
    if n > u32::MAX as u64 { 0 } else { n as u32 }
}

fn range(first: u32, asked: u32, available: u32, per: u32) -> u32 {
    if first >= available || per == 0 {
        return 0;
    }
    let left = (available - first) / per;
    if asked == u32::MAX { left * per } else if asked <= left { asked * per } else { 0 }
}

unsafe fn member(raw: usize, i: usize, default: u32) -> u32 {
    if raw == 0 { default } else { get(raw, i) }
}

unsafe fn buffer_view(p: usize, d: Desc, kind: u32, raw: usize, eleven: bool) -> bool {
    let flags = if eleven { d.misc() } else { 0 };
    let structured = flags & 0x40 != 0;
    let shape = member(raw, 1, 1);
    let extended = shape == 11 && kind == SRV && eleven;
    if kind == DSV || (raw == 0 && !structured) || (shape != 1 && !extended) {
        return false;
    }
    let f = member(raw, 0, 0);
    let first = member(raw, 2, 0);
    let mode = if extended || kind == UAV { member(raw, 4, 0) } else { 0 };
    let size = if mode & 1 != 0 {
        if f != 39 || flags & 0x20 == 0 {
            return false;
        }
        4
    } else if structured {
        if f != 0 {
            return false;
        }
        get(d.p, 5)
    } else {
        if typeless(f) {
            return false;
        }
        unit_bytes(f)
    };
    if size == 0 {
        return false;
    }
    let elements = d.width() / size;
    let count = member(raw, 3, elements);
    if first >= elements || count == 0 || count > elements - first {
        return false;
    }
    set(p, DESC, f);
    set(p, DESC + 1, shape);
    set(p, DESC + 2, first);
    set(p, DESC + 3, count);
    set(p, DESC + 4, mode);
    set(p, ELEMENT, size);
    set(p, FIRST, first);
    set(p, COUNT, count);
    true
}

unsafe fn default_shape(d: Desc, kind: u32, eleven: bool) -> u32 {
    let array = (d.slices() > 1) as u32;
    if d.dim == LINE {
        return 2 + array;
    }
    if d.dim == VOLUME {
        return 8;
    }
    if kind == SRV && d.misc() & 4 != 0 {
        return 9 + (eleven && d.slices() >= 12) as u32;
    }
    4 + 2 * (d.samples() > 1) as u32 + array
}

unsafe fn texture_view(h: usize, p: usize, d: Desc, kind: u32, raw: usize) -> bool {
    let eleven = get(h, API) == 11;
    let bias = (kind == DSV) as u32;
    let dimension = member(raw, 1, default_shape(d, kind, eleven) - bias);
    // Name shapes by the RTV/SRV enumeration. DSV omits BUFFER and starts one earlier.
    let shape = dimension.wrapping_add(bias);
    let suits = match shape {
        2 | 3 => d.dim == LINE,
        4 | 5 => d.dim == IMAGE && d.samples() == 1,
        6 | 7 => d.dim == IMAGE && kind != UAV,
        8 => d.dim == VOLUME && kind != DSV,
        9 | 10 => d.dim == IMAGE && d.misc() & 4 != 0 && kind == SRV
            && (shape == 9 || (eleven && get(h, LEVEL) >= LEVEL_10_1)),
        _ => false,
    };
    if !suits {
        return false;
    }
    let requested = member(raw, 0, 0);
    let f = if requested == 0 { d.format() } else { requested };
    if typeless(f) || family(f) != family(d.format())
        || (f != d.format() && !typeless(d.format())) {
        return false;
    }
    let flagged = kind == DSV && eleven;
    let start = 2 + flagged as usize;
    let ms = matches!(shape, 6 | 7);
    let chain = kind == SRV && !ms;
    let mip = if ms { 0 } else { member(raw, start, 0) };
    let levels = if chain { member(raw, start + 1, u32::MAX) } else { 1 };
    let levels = range(mip, levels, d.levels(), 1);
    if levels == 0 {
        return false;
    }
    let slices = if shape == 8 { shrink(d.depth(), mip) } else { d.slices() };
    let array = matches!(shape, 3 | 5 | 7 | 10) || (shape == 8 && !chain);
    let i = start + (!ms) as usize + chain as usize;
    let per = if shape == 10 { 6 } else { 1 };
    let first = if array { member(raw, i, 0) } else { 0 };
    let count = if array {
        range(first, member(raw, i + 1, u32::MAX), slices, per)
    } else if shape == 9 {
        6
    } else if shape == 8 {
        slices
    } else {
        1
    };
    if count == 0 || count > slices {
        return false;
    }
    set(p, DESC, f);
    set(p, DESC + 1, dimension);
    if flagged {
        set(p, DESC + 2, member(raw, 2, 0));
    }
    if !ms {
        set(p, DESC + start, mip);
    }
    if chain {
        set(p, DESC + start + 1, levels);
    }
    if array {
        set(p, DESC + i, first);
        set(p, DESC + i + 1, count / per);
    }
    set(p, MIP, mip);
    set(p, LEVELS, levels);
    set(p, FIRST, first);
    set(p, COUNT, count);
    true
}

#[no_mangle]
pub unsafe extern "C" fn view(word: u32, id: u32, kind: u32, lo: u32, hi: u32, len: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let r = resource(h, id);
    if r == 0 || !matches!(kind, SRV | RTV | DSV | UAV) || desc(r).bind() & kind == 0 {
        return ARG;
    }
    let raw = address(lo, hi);
    if !external(h, raw, len) {
        return INVALID;
    }
    if raw != 0 && len < desc_bytes(kind, get(h, API)) {
        return NEED_DESC;
    }
    let Some(slots) = NonZeroU32::new(get(h, CAP)) else { return STATE };
    let number = next_id(h, slots);
    if number == 0 {
        return FULL;
    }
    let p = slot(h, number, slots);
    let d = desc(r);
    let accepted = if d.dim == BUFFER {
        buffer_view(p, d, kind, raw as usize, get(h, API) == 11)
    } else {
        texture_view(h, p, d, kind, raw as usize)
    };
    if !accepted {
        return ARG;
    }
    set(r, VIEWS, get(r, VIEWS) + 1);
    seal(r, WORDS);
    set(p, PARENT, id);
    publish(h, p, number, kind);
    0
}

unsafe fn erase(h: usize, p: usize) {
    if get(p, KIND) <= VOLUME {
        account(h, p, false);
    }
    write_bytes(p as *mut u8, 0, WORDS * 4);
}

unsafe fn reachable(p: usize) -> bool {
    get(p, REFS) != 0 || get(p, PINS) != 0 || get(p, VIEWS) != 0
}

// A binding holds the object, a view holds its backing. Only a public 0 <-> 1 transition
// changes the number of references owed to the device.
unsafe fn change(h: usize, p: usize, field: usize, take: bool) -> i32 {
    let old = get(p, field);
    if !take && old == 0 {
        return if field == REFS { 0 } else { ARG };
    }
    if take && old >= i32::MAX as u32 {
        return FULL;
    }
    let parent = get(p, PARENT);
    let r = if parent != 0 { resource(h, parent) } else { resource(h, get(p, ID)) };
    if r == 0 || (parent != 0 && get(r, VIEWS) == 0) {
        return STATE;
    }
    let now = if take { old + 1 } else { old - 1 };
    if field == REFS && (now == 0 || old == 0) {
        let n = get(h, CHILDREN);
        set(h, CHILDREN, if take { n + 1 } else { n - 1 });
    }
    set(p, field, now);
    if reachable(p) {
        seal(p, WORDS);
    } else {
        erase(h, p);
        if parent != 0 {
            set(r, VIEWS, get(r, VIEWS) - 1);
            if reachable(r) {
                seal(r, WORDS);
            } else {
                erase(h, r);
            }
        }
    }
    seal(h, HEADER);
    now as i32
}

#[no_mangle]
pub unsafe extern "C" fn reference(word: u32, id: u32, op: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let p = lookup(h, id);
    if p == 0 || !(1..=5).contains(&op) {
        return ARG;
    }
    if op == 5 {
        let r = resource(h, get(p, PARENT));
        if r == 0 {
            return ARG;
        }
        let count = change(h, r, REFS, true);
        return if count < 0 { count } else { get(r, ID) as i32 };
    }
    change(h, p, if op <= 2 { REFS } else { PINS }, op & 1 != 0)
}

#[no_mangle]
pub unsafe extern "C" fn set_priority(word: u32, id: u32, value: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let r = resource(h, id);
    if r == 0 {
        return ARG;
    }
    set(r, PRIORITY, value);
    seal(r, WORDS);
    0
}

#[no_mangle]
pub unsafe extern "C" fn last_id(word: u32) -> u32 {
    let h = head(word);
    if h == 0 { 0 } else { get(h, LAST) }
}

#[no_mangle]
pub unsafe extern "C" fn children(word: u32) -> i32 {
    let h = head(word);
    if h == 0 { STATE } else { get(h, CHILDREN) as i32 }
}

#[no_mangle]
pub unsafe extern "C" fn held(word: u32, class: u32, field: u32) -> u32 {
    let h = head(word);
    if h == 0 || class >= 9 || field >= 3 {
        return 0;
    }
    get(h, HELD + (class * 3 + field) as usize)
}

#[no_mangle]
pub extern "C" fn layout_bytes() -> u32 { 27 * 4 }

#[no_mangle]
pub extern "C" fn range_bytes() -> u32 { 12 * 4 }

#[no_mangle]
pub unsafe extern "C" fn describe(word: u32, id: u32, what: u32, index: u32,
    lo: u32, hi: u32, len: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let p = lookup(h, id);
    if p == 0 {
        return ARG;
    }
    let kind = get(p, KIND);
    let n = match what {
        0 => desc_bytes(kind, get(h, API)),
        1 if resource(h, id) != 0 => layout_bytes(),
        2 if get(p, PARENT) != 0 => range_bytes(),
        _ => return ARG,
    };
    let raw = address(lo, hi);
    if !external(h, raw, len) {
        return INVALID;
    }
    if len < n {
        return NEED_OUTPUT;
    }
    let out = raw as usize;
    if what == 0 {
        move_bytes(out, p + 4 * DESC, n);
        return 0;
    }
    if what == 2 {
        let r = resource(h, get(p, PARENT));
        if r == 0 {
            return STATE;
        }
        let d = desc(r);
        let options = d.options(h);
        let kept = storage(d.format(), d.bind(), options);
        let f = get(p, DESC);
        let own = storage(f, 0, options);
        let aspect = if depth(kept) {
            matches!(f, 21 | 41 | 46 | 56) as u32 + 2 * matches!(f, 22 | 47) as u32
        } else {
            0
        };
        let cast = kept != 0 && !depth(kept) && (own == 0
            || (own != kept && own != twin(d.format(), kept)));
        set(out, 0, get(p, PARENT));
        set(out, 1, kind);
        set(out, 2, get(p, MIP));
        set(out, 3, get(p, LEVELS));
        set(out, 4, get(p, FIRST));
        set(out, 5, get(p, COUNT));
        set(out, 6, get(p, ELEMENT));
        set(out, 7, get(p, REFS));
        set(out, 8, get(p, PINS));
        set(out, 9, if aspect != 0 { 0 } else if cast || depth(kept) { kept } else { own });
        set(out, 10, aspect);
        set(out, 11, cast as u32);
        return 0;
    }
    let d = desc(p);
    let Some(levels) = chain(d, index) else { return ARG };
    let g = geometry(d, index, levels);
    let start = data(h, p) as u64;
    let f = d.format();
    let options = d.options(h);
    let t = typed(f, d.bind());
    let kept = storage(f, d.bind(), options);
    let usage = (d.bind() & SRV) * 2 | (d.bind() & RTV) | (d.bind() & UAV) * 8;
    set(out, 0, start as u32);
    set(out, 1, (start >> 32) as u32);
    set(out, 2, get(p, SIZE));
    set(out, 3, g.at);
    set(out, 4, g.w);
    set(out, 5, g.h);
    set(out, 6, g.z);
    set(out, 7, g.row);
    set(out, 8, g.rows);
    set(out, 9, g.plane);
    set(out, 10, prefix(d, levels.get()) as u32);
    set(out, 11, levels.get());
    set(out, 12, d.slices());
    set(out, 13, g.unit);
    set(out, 14, g.block);
    set(out, 15, t);
    set(out, 16, kept);
    set(out, 17, if conversion(t, options) { t } else { 0 });
    set(out, 18, twin(f, kept));
    set(out, 19, get(p, CLASS));
    set(out, 20, usage);
    set(out, 21, get(p, PRIORITY));
    set(out, 22, get(p, REFS));
    set(out, 23, get(p, PINS));
    set(out, 24, d.dim);
    let surface = matches!(d.dim, LINE | IMAGE) && levels.get() == 1 && d.slices() == 1;
    set(out, 25, surface as u32);
    set(out, 26, matches!(f, 88 | 92 | 93) as u32);
    0
}

#[derive(Clone, Copy)]
struct Region {
    offset: u32,
    row: u32,
    rows: u32,
    depth: u32,
}

impl Level {
    // Clip in texels, round both ends outwards to blocks. Each side of a copy uses
    // its own block size, including a BC block copied to one ordinary texel.
    #[inline(always)]
    fn region(self, x: u32, y: u32, z: u32, right: u32, bottom: u32, back: u32) -> Region {
        let left = x / self.block;
        let top = y / self.block;
        let cols = units(right.min(self.w), self.block).saturating_sub(left);
        let rows = units(bottom.min(self.h), self.block).saturating_sub(top);
        let depth = back.min(self.z).saturating_sub(z);
        if cols == 0 || rows == 0 || depth == 0 {
            return Region { offset: 0, row: 0, rows: 0, depth: 0 };
        }
        let offset = self.at + z * self.plane + top * self.row + left * self.unit;
        Region { offset, row: cols * self.unit, rows, depth }
    }

    #[inline(always)]
    unsafe fn boxed(self, b: usize) -> Region {
        if b == 0 {
            self.region(0, 0, 0, self.w, self.h, self.z)
        } else {
            self.region(get(b, 0), get(b, 1), get(b, 2), get(b, 3), get(b, 4), get(b, 5))
        }
    }
}

unsafe fn box_status(h: usize, raw: u64, len: u32) -> i32 {
    if !external(h, raw, len) {
        return INVALID;
    }
    if raw != 0 && len < 24 {
        return NEED_BOX;
    }
    0
}

unsafe fn empty(b: usize) -> bool {
    b != 0 && (get(b, 3) <= get(b, 0) || get(b, 4) <= get(b, 1) || get(b, 5) <= get(b, 2))
}

// Keep a size query unsigned over the whole u32 range. Its errors map to zero.
unsafe fn update_rows(word: u32, id: u32, index: u32, box_lo: u32, box_hi: u32, box_len: u32,
    lo: u32, hi: u32, len: u32, pitch: u32, slice: u32, measure: bool) -> i64 {
    let h = head(word);
    if h == 0 {
        return STATE as i64;
    }
    let r = resource(h, id);
    if r == 0 || desc(r).usage() != 0 {
        return ARG as i64;
    }
    let d = desc(r);
    let source = address(lo, hi);
    let raw = address(box_lo, box_hi);
    let status = box_status(h, raw, box_len);
    if status != 0 {
        return if measure { 0 } else { status as i64 };
    }
    if !external(h, source, len) || overlaps(raw, box_len, source, len) {
        return INVALID as i64;
    }
    let b = raw as usize;
    if empty(b) {
        return 0;
    }
    let Some(levels) = chain(d, index) else { return ARG as i64 };
    let g = geometry(d, index, levels);
    if b != 0 && (get(b, 3) > g.w || get(b, 4) > g.h || get(b, 5) > g.z) {
        return ARG as i64;
    }
    let into = g.boxed(b);
    let need = needed(into.row, into.rows, into.depth, pitch, slice);
    if need > u32::MAX as u64 {
        return INVALID as i64;
    }
    if measure {
        return need as i64;
    }
    if need > len as u64 {
        return NEED_SOURCE as i64;
    }
    transfer(data(h, r) + into.offset as usize, g.row, g.plane, source as usize, pitch, slice,
        into.row, into.rows, into.depth);
    0
}

#[no_mangle]
pub unsafe extern "C" fn update(word: u32, id: u32, index: u32,
    box_lo: u32, box_hi: u32, box_len: u32, lo: u32, hi: u32, len: u32,
    pitch: u32, slice: u32) -> i32 {
    update_rows(word, id, index, box_lo, box_hi, box_len, lo, hi, len, pitch, slice, false) as i32
}

#[no_mangle]
pub unsafe extern "C" fn update_bytes(word: u32, id: u32, index: u32,
    box_lo: u32, box_hi: u32, box_len: u32, pitch: u32, slice: u32) -> u32 {
    update_rows(word, id, index, box_lo, box_hi, box_len, 0, 0, 0, pitch, slice, true)
        .max(0) as u32
}

unsafe fn copyable(h: usize, dst: usize, src: usize, whole: bool) -> bool {
    if dst == 0 || src == 0 {
        return false;
    }
    let a = desc(dst);
    let b = desc(src);
    let eleven = get(h, API) == 11;
    if a.usage() == 1 || (dst == src && (whole || a.dim == BUFFER))
        || (a.dim != b.dim && (whole || a.dim == BUFFER || b.dim == BUFFER))
        || (!eleven && a.bind() & DSV != 0 && b.bind() & DSV == 0)
        || (dst != src && overlaps(data(h, dst) as u64, get(dst, SIZE),
            data(h, src) as u64, get(src, SIZE))) {
        return false;
    }
    let f = family(a.format());
    let g = family(b.format());
    if f == g || (eleven && ((f == 67 && g == 39) || (g == 67 && f == 39))) {
        return true;
    }
    let plain = if compressed(f) { g } else { f };
    get(h, LEVEL) >= LEVEL_10_1 && compressed(f) != compressed(g)
        && matches!(plain, 1 | 9 | 15) && a.unit() == b.unit()
}

#[no_mangle]
pub unsafe extern "C" fn copy_resource(word: u32, destination: u32, source: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let dst = resource(h, destination);
    let src = resource(h, source);
    if !copyable(h, dst, src, true) {
        return ARG;
    }
    let a = desc(dst);
    let b = desc(src);
    let Some(levels) = chain(a, 0) else { return ARG };
    let Some(other_levels) = chain(b, 0) else { return ARG };
    let first = geometry(a, 0, levels);
    let other = geometry(b, 0, other_levels);
    if levels != other_levels || a.slices() != b.slices() || first.z != other.z
        || first.row != other.row || first.rows != other.rows {
        return ARG;
    }
    // Equal top-level block counts need not give equal lengths at every lower mip.
    move_bytes(data(h, dst), data(h, src), get(dst, SIZE).min(get(src, SIZE)));
    0
}

unsafe fn whole_only(d: Desc) -> bool {
    d.dim != BUFFER && (d.samples() > 1 || d.bind() & DSV != 0)
}

#[no_mangle]
pub unsafe extern "C" fn copy_region(word: u32, destination: u32, to: u32,
    x: u32, y: u32, z: u32, source: u32, from: u32, lo: u32, hi: u32, len: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let dst = resource(h, destination);
    let src = resource(h, source);
    if !copyable(h, dst, src, false) || (dst == src && from == to) {
        return ARG;
    }
    let raw = address(lo, hi);
    let status = box_status(h, raw, len);
    if status != 0 {
        return status;
    }
    let b = raw as usize;
    if empty(b) {
        return 0;
    }
    let a = desc(dst);
    let d = desc(src);
    let Some(to_levels) = chain(a, to) else { return ARG };
    let Some(from_levels) = chain(d, from) else { return ARG };
    if (whole_only(a) || whole_only(d)) && (b != 0 || x != 0 || y != 0 || z != 0) {
        return ARG;
    }
    let target = geometry(a, to, to_levels);
    let origin = geometry(d, from, from_levels);
    let buffer = a.dim == BUFFER;
    let place = target.region(x, if buffer { 0 } else { y }, if buffer { 0 } else { z },
        target.w, target.h, target.z);
    let part = if buffer && b != 0 {
        origin.region(get(b, 0), 0, 0, get(b, 3), 1, 1)
    } else {
        origin.boxed(b)
    };
    let row = place.row.min(part.row);
    if row != 0 {
        transfer(data(h, dst) + place.offset as usize, target.row, target.plane,
            data(h, src) + part.offset as usize, origin.row, origin.plane,
            row, place.rows.min(part.rows), place.depth.min(part.depth));
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn generate_mips(word: u32, id: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let v = lookup(h, id);
    if v == 0 || get(v, KIND) != SRV {
        return ARG;
    }
    let p = resource(h, get(v, PARENT));
    if p == 0 {
        return STATE;
    }
    let d = desc(p);
    if d.misc() & 1 == 0 {
        return ARG;
    }
    if !matches!(d.format(), 27..=32 | 87 | 88 | 90..=93) {
        return UNSUPPORTED;
    }
    let mip = get(v, MIP);
    let levels = get(v, LEVELS);
    let first = get(v, FIRST);
    // Depth planes belong to a single mip chain.
    let count = if d.dim == VOLUME { 1 } else { get(v, COUNT) };
    let Some(stride) = NonZeroU32::new(d.levels()) else { return STATE };
    if mip >= stride.get() || levels == 0 || levels > stride.get() - mip
        || first >= d.slices() || count == 0 || count > d.slices() - first {
        return STATE;
    }
    let base = data(h, p);
    for slice in first..first + count {
        for level in mip + 1..mip + levels {
            let index = slice * stride.get() + level;
            let upper = geometry(d, index - 1, stride);
            let lower = geometry(d, index, stride);
            let corners = if upper.z > 1 { 8 } else { 4 };
            for z in 0..lower.z {
                for y in 0..lower.h {
                    for x in 0..lower.w * 4 {
                        let mut sum = 0u32;
                        for n in 0..corners {
                            let sx = ((x / 4) * 2 + (n & 1)).min(upper.w - 1);
                            let sy = (y * 2 + ((n >> 1) & 1)).min(upper.h - 1);
                            let sz = z * 2 + (n >> 2);
                            let at = upper.at + sz * upper.plane + sy * upper.row + sx * 4 + x % 4;
                            sum += *((base + at as usize) as *const u8) as u32;
                        }
                        let at = lower.at + z * lower.plane + y * lower.row + x;
                        *((base + at as usize) as *mut u8) = ((sum + corners / 2) / corners) as u8;
                    }
                }
            }
        }
    }
    0
}
