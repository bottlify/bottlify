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
const WAIT_READBACK: i32 = 7;
const WAIT_READER: i32 = 8;
const WAIT_MAP: i32 = 9;
const NEED_RESOLVE: i32 = 10;
const NEED_MIPS: i32 = 11;
const NO_CLEAR: i32 = 12;
const NEED_IMAGE: i32 = 16;
const STALE: i32 = -4;
const STILL_DRAWING: i32 = 0x887a_000au32 as i32;
const BAD_CALL: i32 = 0x887a_0001u32 as i32;
const NO_DISCARD: i32 = 0x887c_0004u32 as i32;
const FAIL: i32 = 0x8000_4005u32 as i32;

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

const VERSION: u32 = 0x5231_0002;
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
const TICKET: usize = HELD + 9 * 3;
const USED: usize = TICKET + 1;
const HEADER: usize = USED + 2;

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
const REVISION: usize = DESC + 11;
const ACTIVE: usize = REVISION + 1;
const PENDING: usize = ACTIVE + 1;
const DESTINATION: usize = PENDING + 1;
const MIN_LOD: usize = DESTINATION + 1;
const HIDDEN: usize = MIN_LOD + 1;
const COUNTER_STATE: usize = HIDDEN + 1;
const SHARE: usize = COUNTER_STATE + 1;
const HOLDER: usize = SHARE + 1;
const KEY_LO: usize = HOLDER + 1;
const KEY_HI: usize = KEY_LO + 1;
const WORDS: usize = KEY_HI + 2;

// Maps and readers share a dense tail. Unmap can hand its row to a reader in place.
const OWNER: usize = 0;
const INDEX: usize = 1;
const MODE: usize = 2;
const OFFSET: usize = 3;
const LENGTH: usize = 4;
const TOKEN: usize = 5;
const LEASE: usize = 7;
const READ: u32 = 1;
const DISCARD: u32 = 4;
const NO_OVERWRITE: u32 = 5;
const DC: u32 = 6;
const READER: u32 = 7;
const DEFERRED: u32 = 8;

#[no_mangle]
pub extern "C" fn room_bytes(slots: u32) -> u32 {
    let size = (HEADER as u64 + slots as u64 * (WORDS + LEASE) as u64) * 4;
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
    if n == 0 || pool == 0 || !matches!(get(h, API), 10 | 11) || get(h, OPTIONS) & !31 != 0
        || !matches!(get(h, LEVEL), 0xa000 | LEVEL_10_1 | LEVEL_11)
        || !fits(p, n) || !fits(arena(h), pool)
        || overlaps(p, n, arena(h), pool) || get(h, CHILDREN) > get(h, CAP)
        || get(h, LAST) > i32::MAX as u32 || get(h, USED) > get(h, CAP)
        || get(h, TICKET) > i32::MAX as u32 {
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
        || get(p, BASE) > get(h, POOL) - bytes || get(p, CLASS) >= 9
        || get(p, ACTIVE) > get(h, USED) || get(p, PENDING) > get(h, TICKET)
        || get(p, REVISION) == 0 || !valid(h, d, d.usage() == 1) {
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
    for i in 0..get(h, USED) {
        let a = lease(h, i);
        if a == 0 {
            return STATE;
        }
        if overlaps(base as u64, len, get(a, OFFSET) as u64, get(a, LENGTH)) {
            return INVALID;
        }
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
    set(p, REVISION, 1);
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
    let f = view_format(d.format(), member(raw, 0, 0), 0);
    if f == 0 {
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
    if kind == UAV {
        set(p, REVISION, 1);
    }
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
        || get(p, ACTIVE) != 0 || get(p, PENDING) != 0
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
    if r == 0 || (parent != 0 && get(r, VIEWS) == 0)
        || (get(r, ACTIVE) != 0 && !checked(h, r)) {
        return STATE;
    }
    let now = if take { old + 1 } else { old - 1 };
    if field == REFS && (now == 0 || old == 0) {
        let n = get(h, CHILDREN);
        if now == 0 && n == 0 {
            return STATE;
        }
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

const UPDATE: u32 = 0;
const MEASURE: u32 = 1;
const EXPORT: u32 = 2;
const DELIVER: u32 = 3;
const PLAY: u32 = 4;
const UPLOAD: u32 = 5;

// Zero is a direct transfer, ALL needs a decoder or a separate GPU pass.
unsafe fn image_format(h: usize, d: Desc, upload: bool) -> u32 {
    if d.dim == BUFFER {
        return 0;
    }
    let options = d.options(h);
    let f = typed(d.format(), d.bind());
    let kept = storage(d.format(), d.bind(), options);
    if kept == 0 || d.samples() != 1 || (depth(kept) && texel_bytes(kept) != d.unit()) {
        return ALL;
    }
    if conversion(f, options) {
        return if compressed(f) { ALL } else { f };
    }
    if upload && matches!(f, 88 | 93) { 88 } else { 0 }
}

fn image_bytes(format: u32, bytes: u32) -> u32 {
    match format {
        0 | 88 => bytes,
        6..=8 => bytes / 12 * 16,
        65 => bytes * 4,
        _ => bytes * 2,
    }
}

unsafe fn upload_row(to: usize, from: usize, bytes: u32, format: u32) {
    let n = bytes as usize;
    if format == 88 {
        for i in 0..n / 4 {
            set(to, i, get(from, i) | 0xff00_0000);
        }
    } else if format == 65 {
        for i in 0..n {
            set(to, i, (*((from + i) as *const u8) as u32) << 24);
        }
    } else if (6..=8).contains(&format) {
        for i in 0..n / 12 {
            move_bytes(to + i * 16, from + i * 12, 12);
            set(to, i * 4 + 3, if format == 6 { 0x3f80_0000 } else { 1 });
        }
    } else {
        let ty = channel_type(format);
        for i in 0..n / 2 {
            let bits = read_unaligned((from + i * 2) as *const u16);
            set(to, i, shader_word(bits as u32, ty, 16));
        }
    }
}

// Keep a size query unsigned over the whole u32 range. Its errors map to zero.
unsafe fn rows(word: u32, id: u32, index: u32, box_lo: u32, box_hi: u32, box_len: u32,
    lo: u32, hi: u32, len: u32, pitch: u32, slice: u32, op: u32, number: u32) -> i64 {
    let h = head(word);
    if h == 0 {
        return STATE as i64;
    }
    let r = resource(h, id);
    if op == DELIVER && (r == 0 || number == 0 || get(r, PENDING) != number
        || get(r, DESTINATION) != index) {
        return STALE as i64;
    }
    if r == 0 || (op <= MEASURE && desc(r).usage() != 0)
        || (op == PLAY && (get(h, API) != 11 || desc(r).dim != BUFFER)) {
        return ARG as i64;
    }
    let d = desc(r);
    let source = address(lo, hi);
    let raw = address(box_lo, box_hi);
    let status = box_status(h, raw, box_len);
    if status != 0 {
        return if op == MEASURE { 0 } else { status as i64 };
    }
    if !external(h, source, len) || overlaps(raw, box_len, source, len) {
        return INVALID as i64;
    }
    let b = raw as usize;
    if empty(b) {
        return if op == DELIVER { ARG as i64 } else { 0 };
    }
    let Some(levels) = chain(d, index) else { return ARG as i64 };
    let g = geometry(d, index, levels);
    if b != 0 && (get(b, 3) > g.w || get(b, 4) > g.h || get(b, 5) > g.z) {
        return ARG as i64;
    }
    let into = g.boxed(b);
    let export = op == EXPORT || op == UPLOAD;
    let format = if op == UPLOAD { image_format(h, d, true) } else { 0 };
    if format == ALL {
        return UNSUPPORTED as i64;
    }
    let row = image_bytes(format, into.row);
    let need = needed(row, into.rows, into.depth, pitch, slice);
    if need > u32::MAX as u64 {
        return INVALID as i64;
    }
    if op == MEASURE {
        return need as i64;
    }
    if export && ((into.rows > 1 && pitch < row)
        || (into.depth > 1 && (slice as u64) < needed(row, into.rows, 1, pitch, 0))) {
        return INVALID as i64;
    }
    if need > len as u64 {
        return if export { NEED_OUTPUT as i64 } else { NEED_SOURCE as i64 };
    }
    let start = data(h, r) + into.offset as usize;
    if export {
        let status = busy(h, r, index, false);
        if status != 0 {
            return status as i64;
        }
        if format == 0 {
            transfer(source as usize, pitch, slice, start, g.row, g.plane,
                into.row, into.rows, into.depth);
        } else {
            for z in 0..into.depth {
                for y in 0..into.rows {
                    upload_row(source as usize + (z * slice + y * pitch) as usize,
                        start + (z * g.plane + y * g.row) as usize, into.row, format);
                }
            }
        }
        return 0;
    }
    if op != DELIVER {
        let status = changing(h, r, index);
        if status != 0 {
            return status as i64;
        }
    } else if get(r, REVISION) == u32::MAX || !checked(h, r) {
        return STATE as i64;
    }
    transfer(start, g.row, g.plane, source as usize, pitch, slice,
        into.row, into.rows, into.depth);
    changed(r);
    if op == DELIVER {
        set(r, PENDING, 0);
        set(r, DESTINATION, 0);
        retire(h, r);
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn update(word: u32, id: u32, index: u32,
    box_lo: u32, box_hi: u32, box_len: u32, lo: u32, hi: u32, len: u32,
    pitch: u32, slice: u32) -> i32 {
    rows(word, id, index, box_lo, box_hi, box_len, lo, hi, len, pitch, slice, UPDATE, 0) as i32
}

#[no_mangle]
pub unsafe extern "C" fn update_bytes(word: u32, id: u32, index: u32,
    box_lo: u32, box_hi: u32, box_len: u32, pitch: u32, slice: u32) -> u32 {
    rows(word, id, index, box_lo, box_hi, box_len, 0, 0, 0, pitch, slice, MEASURE, 0)
        .max(0) as u32
}

#[no_mangle]
pub unsafe extern "C" fn read_rows(word: u32, id: u32, index: u32,
    box_lo: u32, box_hi: u32, box_len: u32, lo: u32, hi: u32, len: u32,
    pitch: u32, slice: u32) -> i32 {
    rows(word, id, index, box_lo, box_hi, box_len, lo, hi, len, pitch, slice, EXPORT, 0) as i32
}

#[no_mangle]
pub unsafe extern "C" fn upload_rows(word: u32, id: u32, index: u32,
    box_lo: u32, box_hi: u32, box_len: u32, lo: u32, hi: u32, len: u32,
    pitch: u32, slice: u32) -> i32 {
    rows(word, id, index, box_lo, box_hi, box_len, lo, hi, len, pitch, slice, UPLOAD, 0) as i32
}

#[no_mangle]
pub unsafe extern "C" fn readback(word: u32, id: u32, index: u32,
    box_lo: u32, box_hi: u32, box_len: u32, lo: u32, hi: u32, len: u32,
    pitch: u32, slice: u32, number: u32) -> i32 {
    rows(word, id, index, box_lo, box_hi, box_len, lo, hi, len, pitch, slice,
        DELIVER, number) as i32
}

#[no_mangle]
pub unsafe extern "C" fn write_mapped(word: u32, id: u32, lo: u32, hi: u32, len: u32) -> i32 {
    rows(word, id, 0, 0, 0, 0, lo, hi, len, 0, 0, PLAY, 0) as i32
}

unsafe fn copy_status(h: usize, dst: usize, to: u32, src: usize, from: u32) -> i32 {
    let status = busy(h, src, from, false);
    if status != 0 { status } else { changing(h, dst, to) }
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
    let status = copy_status(h, dst, ALL, src, ALL);
    if status != 0 {
        return status;
    }
    // Equal top-level block counts need not give equal lengths at every lower mip.
    move_bytes(data(h, dst), data(h, src), get(dst, SIZE).min(get(src, SIZE)));
    changed(dst);
    0
}

unsafe fn whole_only(d: Desc) -> bool {
    d.dim != BUFFER && (d.samples() > 1 || d.bind() & DSV != 0)
}

#[no_mangle]
pub unsafe extern "C" fn copy_region(word: u32, destination: u32, to: u32,
    x: u32, y: u32, z: u32, source: u32, from: u32, lo: u32, hi: u32, len: u32) -> i32 {
    region_copy(word, destination, to, x, y, z, source, from, lo, hi, len, 0, 0, 0, 0, 0, 0)
}

#[no_mangle]
pub unsafe extern "C" fn copy_from_gpu(word: u32, destination: u32, to: u32,
    x: u32, y: u32, z: u32, source: u32, from: u32, lo: u32, hi: u32, len: u32,
    number: u32, version: u32, src_lo: u32, src_hi: u32, bytes: u32, pitch: u32,
    slice: u32) -> i32 {
    if number == 0 {
        return STALE;
    }
    region_copy(word, destination, to, x, y, z, source, from, lo, hi, len, number, version,
        address(src_lo, src_hi), bytes, pitch, slice)
}

// Convert only the clipped rows. The reply may have padding between rows and planes.
unsafe fn from_image(dst: usize, stride: u32, plane: u32, src: usize, pitch: u32,
    slice: u32, row: u32, rows: u32, depth: u32, format: u32) {
    if format == 0 {
        transfer(dst, stride, plane, src, pitch, slice, row, rows, depth);
        return;
    }
    for z in 0..depth {
        for y in 0..rows {
            let to = dst + (z * plane + y * stride) as usize;
            let from = src + (z * slice + y * pitch) as usize;
            if format == 65 {
                for x in 0..row as usize {
                    *((to + x) as *mut u8) = *((from + x * 4 + 3) as *const u8);
                }
            } else if (6..=8).contains(&format) {
                for x in 0..(row / 12) as usize {
                    move_bytes(to + x * 12, from + x * 16, 12);
                }
            } else {
                let ty = channel_type(format);
                for x in 0..(row / 2) as usize {
                    let bits = encoded(get(from, x), ty, 16, true);
                    write_unaligned((to + x * 2) as *mut u16, bits as u16);
                }
            }
        }
    }
}

unsafe fn region_copy(word: u32, destination: u32, to: u32, x: u32, y: u32, z: u32,
    source: u32, from: u32, lo: u32, hi: u32, len: u32, number: u32, version: u32,
    image: u64, bytes: u32, pitch: u32, slice: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let dst = resource(h, destination);
    let src = resource(h, source);
    let refresh = number != 0 && dst != 0 && dst == src && from == to;
    if !refresh && (!copyable(h, dst, src, false) || (dst == src && from == to)) {
        return ARG;
    }
    let raw = address(lo, hi);
    let status = box_status(h, raw, len);
    if status != 0 {
        return status;
    }
    let b = raw as usize;
    if number != 0 {
        if get(dst, PENDING) != number || get(dst, DESTINATION) != to
            || get(src, REVISION) != version {
            return STALE;
        }
        if !external(h, image, bytes) || overlaps(raw, len, image, bytes) {
            return INVALID;
        }
        if (src == dst && (!refresh || b != 0 || x != 0 || y != 0 || z != 0))
            || desc(src).samples() != 1 || desc(dst).samples() != 1 || empty(b) {
            return ARG;
        }
    } else if empty(b) {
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
    if number != 0 {
        let status = if refresh { 0 } else { busy(h, src, from, false) };
        if status != 0 {
            return status;
        }
        if !checked(h, dst) || get(dst, REVISION) == u32::MAX {
            return STATE;
        }
        if row != 0 {
            let format = image_format(h, d, false);
            if format == ALL {
                return UNSUPPORTED;
            }
            let full = image_bytes(format, origin.row);
            if full == 0 {
                return STATE;
            }
            if image == 0 {
                return NEED_IMAGE;
            }
            // The delivery describes the source level, including its row and plane padding.
            let stride = if pitch == 0 { full } else { pitch };
            let plane = if slice == 0 { stride.saturating_mul(origin.rows) } else { slice };
            let need = needed(full, origin.rows, origin.z, stride, plane);
            let minimum = needed(full, origin.rows, 1, stride, 0);
            if stride < full || need > u32::MAX as u64
                || (origin.z > 1 && (plane as u64) < minimum) {
                return INVALID;
            }
            if need > bytes as u64 {
                return NEED_SOURCE;
            }
            let offset = part.offset - origin.at;
            let Some(depth_pitch) = NonZeroU32::new(origin.plane) else { return STATE };
            let Some(row_pitch) = NonZeroU32::new(origin.row) else { return STATE };
            let inside = offset % depth_pitch;
            let start = offset / depth_pitch * plane + inside / row_pitch * stride
                + image_bytes(format, inside % row_pitch);
            from_image(data(h, dst) + place.offset as usize, target.row, target.plane,
                image as usize + start as usize, stride, plane, row,
                place.rows.min(part.rows), place.depth.min(part.depth), format);
            changed(dst);
        }
        set(dst, PENDING, 0);
        set(dst, DESTINATION, 0);
        retire(h, dst);
        return 0;
    }
    if row != 0 {
        let status = copy_status(h, dst, to, src, from);
        if status != 0 {
            return status;
        }
        transfer(data(h, dst) + place.offset as usize, target.row, target.plane,
            data(h, src) + part.offset as usize, origin.row, origin.plane,
            row, place.rows.min(part.rows), place.depth.min(part.depth));
        changed(dst);
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn generate_mips(word: u32, id: u32) -> i32 {
    mips(word, id, 0, 0, 0, false)
}

#[no_mangle]
pub unsafe extern "C" fn gpu_mips(word: u32, id: u32, version: u32, lo: u32,
    hi: u32, len: u32) -> i32 {
    mips(word, id, version, address(lo, hi), len, true)
}

unsafe fn mips(word: u32, id: u32, version: u32, raw: u64, len: u32, gpu: bool) -> i32 {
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
    if gpu {
        if !external(h, raw, len) {
            return INVALID;
        }
        if get(p, REVISION) != version {
            return STALE;
        }
        if d.samples() != 1 || gpu_filter(storage(d.format(), d.bind(), d.options(h))) == 0 {
            return UNSUPPORTED;
        }
    } else if !matches!(d.format(), 27..=32 | 87 | 88 | 90..=93) {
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
    if levels == 1 {
        return 0;
    }
    let status = changing(h, p, ALL);
    if status != 0 {
        return status;
    }
    let base = data(h, p);
    if gpu {
        if raw == 0 {
            return NEED_MIPS;
        }
        let start = prefix(d, mip + 1) as u32;
        let bytes = prefix(d, mip + levels) as u32 - start;
        if len < bytes * count {
            return NEED_SOURCE;
        }
        let step = prefix(d, stride.get()) as u32;
        for i in 0..count {
            move_bytes(base + ((first + i) * step + start) as usize,
                raw as usize + (i * bytes) as usize, bytes);
        }
        changed(p);
        return 0;
    }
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
    changed(p);
    0
}

// There is no second registry for retired storage. A loan names its actual pool offset,
// and the last loan at an old offset releases that backing.
unsafe fn entry(h: usize, i: u32) -> usize {
    h + 4 * (HEADER + get(h, CAP) as usize * WORDS + i as usize * LEASE)
}

unsafe fn lease(h: usize, i: u32) -> usize {
    let a = entry(h, i);
    if check(a, LEASE) != get(a, LEASE - 1) || !(READ..=DEFERRED).contains(&get(a, MODE))
        || get(a, LENGTH) == 0 || get(a, LENGTH) > get(h, POOL)
        || get(a, OFFSET) > get(h, POOL) - get(a, LENGTH) {
        return 0;
    }
    a
}

unsafe fn find(h: usize, r: usize, index: u32, mode: u32) -> usize {
    for i in 0..get(h, USED) {
        let a = entry(h, i);
        if get(a, OWNER) == get(r, ID) && get(a, INDEX) == index
            && (get(a, MODE) == mode || (mode == 0 && get(a, MODE) <= DC)) {
            return a;
        }
    }
    0
}

// Validate every row over this resource before trusting a negative search result.
unsafe fn checked(h: usize, r: usize) -> bool {
    let mut count = 0;
    for i in 0..get(h, USED) {
        let a = lease(h, i);
        if a == 0 {
            return false;
        }
        if get(a, OWNER) == get(r, ID) {
            let mode = get(a, MODE);
            if get(a, LENGTH) != get(r, SIZE)
                || (mode <= DC && get(a, OFFSET) != get(r, BASE))
                || (mode == READER && (get(a, TOKEN) == 0 || get(a, TOKEN) > get(h, TICKET)))
                || (mode != DEFERRED && chain(desc(r), get(a, INDEX)).is_none()) {
                return false;
            }
            count += 1;
        }
    }
    count == get(r, ACTIVE)
}

const ALL: u32 = u32::MAX;

unsafe fn busy(h: usize, r: usize, index: u32, write: bool) -> i32 {
    if get(r, PENDING) != 0 {
        return WAIT_READBACK;
    }
    if get(r, ACTIVE) == 0 {
        return 0;
    }
    if !checked(h, r) {
        return STATE;
    }
    for i in 0..get(h, USED) {
        let a = entry(h, i);
        if get(a, OWNER) == get(r, ID) && get(a, OFFSET) == get(r, BASE)
            && (index == ALL || get(a, INDEX) == index) {
            if get(a, MODE) <= DC {
                return WAIT_MAP;
            }
            if write && get(a, MODE) == READER {
                return WAIT_READER;
            }
        }
    }
    0
}

unsafe fn changing(h: usize, r: usize, index: u32) -> i32 {
    // Reserve room for the eventual Unmap of every active write.
    if get(r, REVISION) >= u32::MAX - get(r, ACTIVE) {
        return FULL;
    }
    busy(h, r, index, true)
}

unsafe fn changed(r: usize) {
    set(r, REVISION, get(r, REVISION) + 1);
    seal(r, WORDS);
}

unsafe fn add_lease(h: usize, r: usize, index: u32, mode: u32, base: u32) -> usize {
    let n = get(h, USED);
    let a = entry(h, n);
    set(h, USED, n + 1);
    set(r, ACTIVE, get(r, ACTIVE) + 1);
    set(a, OWNER, get(r, ID));
    set(a, INDEX, index);
    set(a, MODE, mode);
    set(a, OFFSET, base);
    set(a, LENGTH, get(r, SIZE));
    set(a, TOKEN, 0);
    seal(a, LEASE);
    a
}

unsafe fn retire(h: usize, r: usize) {
    if reachable(r) {
        seal(r, WORDS);
    } else {
        erase(h, r);
    }
    seal(h, HEADER);
}

unsafe fn remove_lease(h: usize, r: usize, a: usize) {
    let last = get(h, USED) - 1;
    let tail = entry(h, last);
    if tail != a {
        move_bytes(a, tail, (LEASE * 4) as u32);
        seal(a, LEASE);
    }
    write_bytes(tail as *mut u8, 0, LEASE * 4);
    set(h, USED, last);
    set(r, ACTIVE, get(r, ACTIVE) - 1);
    retire(h, r);
}

unsafe fn ticket(h: usize) -> u32 {
    let number = get(h, TICKET) + 1;
    set(h, TICKET, number);
    number
}

#[no_mangle]
pub unsafe extern "C" fn revision(word: u32, id: u32) -> u32 {
    let r = lookup(head(word), id);
    if r == 0 { 0 } else { get(r, REVISION) }
}

#[no_mangle]
pub unsafe extern "C" fn priority(word: u32, id: u32) -> u32 {
    let r = resource(head(word), id);
    if r == 0 { 0 } else { get(r, PRIORITY) }
}

#[no_mangle]
pub unsafe extern "C" fn set_min_lod(word: u32, id: u32, value: f32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let r = resource(h, id);
    if r == 0 || get(h, API) != 11 {
        return ARG;
    }
    set(r, MIN_LOD, value.to_bits());
    seal(r, WORDS);
    0
}

#[no_mangle]
pub unsafe extern "C" fn min_lod(word: u32, id: u32) -> f32 {
    let r = resource(head(word), id);
    if r == 0 { 0.0 } else { f32::from_bits(get(r, MIN_LOD)) }
}

unsafe fn allowed(d: Desc, mode: u32) -> bool {
    let read = d.cpu() & 0x20000 != 0;
    let write = d.cpu() & 0x10000 != 0;
    let dynamic = d.usage() == 2;
    match mode {
        READ => read,
        2 => write && !dynamic,
        3 => read && write,
        DISCARD => dynamic,
        NO_OVERWRITE => dynamic && d.dim == BUFFER,
        _ => false,
    }
}

const RECT: u32 = 1;
const POINTER: u32 = core::mem::size_of::<usize>() as u32;

#[no_mangle]
pub extern "C" fn mapped_bytes(api: u32, dim: u32) -> u32 {
    if !(BUFFER..=VOLUME).contains(&dim) {
        return 0;
    }
    match api {
        RECT => POINTER * 2,
        10 => POINTER + 4 * dim.saturating_sub(LINE),
        11 => POINTER + 8,
        _ => 0,
    }
}

unsafe fn pointer(out: usize, at: u64) {
    set(out, 0, at as u32);
    if POINTER == 8 {
        set(out, 1, (at >> 32) as u32);
    }
}

unsafe fn map_answer(api: u32, dim: u32, out: usize, at: u64, row: u32, plane: u32) {
    if out == 0 {
        return;
    }
    let next = out + POINTER as usize;
    if api == RECT {
        set(out, 0, row);
        pointer(next, at);
        return;
    }
    pointer(out, at);
    if api == 11 || dim >= IMAGE {
        set(next, 0, row);
    }
    if api == 11 || dim == VOLUME {
        set(next, 1, plane);
    }
}

unsafe fn map_error(api: u32, out: usize, hr: i32) -> i32 {
    // ID3D11DeviceContext clears pData alone. D3D10 leaves the output untouched.
    if api == 11 {
        pointer(out, 0);
    }
    hr
}

unsafe fn spare(h: usize, base: u32, capacity: u32, size: u32) -> i32 {
    let Some(slots) = NonZeroU32::new(get(h, CAP)) else { return STATE };
    let status = available(h, slots, base, capacity);
    if status != 0 { status } else if capacity < size { NEED_STORAGE } else { 0 }
}

#[no_mangle]
pub unsafe extern "C" fn map(word: u32, id: u32, index: u32, mode: u32, flags: u32,
    lo: u32, hi: u32, len: u32, base: u32, capacity: u32, face: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let r = resource(h, id);
    if r == 0 {
        return ARG;
    }
    let d = desc(r);
    let api = if face == 0 { get(h, API) } else { face };
    let raw = address(lo, hi);
    if !external(h, raw, len) {
        return INVALID;
    }
    if !matches!(api, RECT | 10 | 11) || (api == 11 && get(h, API) != 11)
        || (raw == 0 && api != 10) {
        return ARG;
    }
    if raw != 0 && len < mapped_bytes(api, d.dim) {
        return NEED_OUTPUT;
    }
    if !checked(h, r) {
        return STATE;
    }
    let out = raw as usize;
    let access = if api == RECT {
        if index != 0 || !matches!(d.dim, LINE | IMAGE) || d.levels() != 1 || d.slices() != 1 {
            return ARG;
        }
        if mode & 4 == 0 { mode & 3 } else if mode & 1 == 0 { DISCARD } else { 0 }
    } else {
        mode
    };
    let Some(levels) = chain(d, index) else { return map_error(api, out, ARG) };
    if !allowed(d, access) {
        return map_error(api, out, ARG);
    }
    let rename = base != 0 || capacity != 0;
    if rename {
        if access != DISCARD {
            return INVALID;
        }
        let status = spare(h, base, capacity, get(r, SIZE));
        if status != 0 {
            return status;
        }
    }
    let mut previous = 0;
    let mut reading = false;
    let mut backing_held = false;
    for i in 0..get(h, USED) {
        let a = entry(h, i);
        if get(a, OWNER) != id || get(a, OFFSET) != get(r, BASE) {
            continue;
        }
        if get(a, MODE) == READER {
            backing_held = true;
            reading |= get(a, INDEX) == index;
        } else if get(a, MODE) <= DC {
            if rename || get(a, MODE) == DC {
                return WAIT_MAP;
            }
            if get(a, INDEX) == index {
                previous = a;
            }
        }
    }
    let waiting = get(r, PENDING) != 0;
    if waiting || (reading && !rename) {
        if api != RECT && flags & 0x100000 != 0 {
            return map_error(api, out, STILL_DRAWING);
        }
        return if waiting { WAIT_READBACK } else { WAIT_READER };
    }
    if previous == 0 && get(h, USED) == get(h, CAP) {
        return map_error(api, out, FULL);
    }
    if get(r, REVISION) >= u32::MAX - get(r, ACTIVE) && access != READ {
        return map_error(api, out, FULL);
    }
    if rename {
        // Preserve the other levels and unwritten bytes, as a tracked DISCARD does.
        move_bytes(arena(h) as usize + base as usize, data(h, r), get(r, SIZE));
        if backing_held {
            account(h, r, true);
        }
        set(r, BASE, base);
    }
    if previous == 0 {
        add_lease(h, r, index, access, get(r, BASE));
    } else {
        set(previous, MODE, access);
        seal(previous, LEASE);
    }
    let g = geometry(d, index, levels);
    map_answer(api, d.dim, out, data(h, r) as u64 + g.at as u64, g.row, g.plane);
    seal(r, WORDS);
    seal(h, HEADER);
    0
}

#[no_mangle]
pub unsafe extern "C" fn mapped(word: u32, id: u32, index: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let r = resource(h, id);
    if r == 0 || chain(desc(r), index).is_none() {
        return ARG;
    }
    if !checked(h, r) {
        return STATE;
    }
    let a = find(h, r, index, 0);
    if a == 0 { 0 } else { get(a, MODE) as i32 }
}

#[no_mangle]
pub extern "C" fn span_bytes() -> u32 { 40 }

// A write can be consumed synchronously, or passed to the ring with its own lifetime.
// A read-only Unmap and a repeated Unmap never publish a span.
unsafe fn publish_span(word: u32, id: u32, index: u32, lo: u32, hi: u32, len: u32,
    lend: u32, operation: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let r = resource(h, id);
    if r == 0 || lend > 1 {
        return ARG;
    }
    let raw = address(lo, hi);
    if !external(h, raw, len) {
        return INVALID;
    }
    if (lend != 0 || raw != 0) && len < span_bytes() {
        return NEED_OUTPUT;
    }
    let d = desc(r);
    let Some(levels) = chain(d, index) else {
        return if operation == 0 { 0 } else { ARG };
    };
    if !checked(h, r) {
        return STATE;
    }
    let mut a = find(h, r, index, 0);
    let mode = if operation == READER {
        let status = busy(h, r, index, false);
        if status != 0 {
            return status;
        }
        if get(h, USED) == get(h, CAP) {
            return FULL;
        }
        0
    } else {
        if a == 0 || (get(a, MODE) == DC) != (operation == DC) {
            return if operation == DC { BAD_CALL } else { 0 };
        }
        let m = get(a, MODE);
        if m == READ {
            remove_lease(h, r, a);
            return 0;
        }
        if get(r, REVISION) == u32::MAX {
            return FULL;
        }
        m
    };
    if lend != 0 && get(h, TICKET) == i32::MAX as u32 {
        return FULL;
    }
    if operation == READER {
        a = add_lease(h, r, index, READER, get(r, BASE));
    } else {
        changed(r);
    }
    let token = if lend != 0 { ticket(h) } else { 0 };
    if raw != 0 {
        let g = geometry(d, index, levels);
        let at = data(h, r) as u64 + g.at as u64;
        let out = raw as usize;
        set(out, 0, at as u32);
        set(out, 1, (at >> 32) as u32);
        set(out, 2, g.plane * g.z);
        set(out, 3, g.row);
        set(out, 4, g.plane);
        set(out, 5, mode);
        set(out, 6, get(r, REVISION));
        set(out, 7, token);
        set(out, 8, id);
        set(out, 9, index);
    }
    if token == 0 {
        remove_lease(h, r, a);
    } else {
        set(a, MODE, READER);
        set(a, TOKEN, token);
        seal(a, LEASE);
        seal(r, WORDS);
        seal(h, HEADER);
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn unmap(word: u32, id: u32, index: u32, lo: u32, hi: u32, len: u32,
    lend: u32) -> i32 {
    publish_span(word, id, index, lo, hi, len, lend, 0)
}

#[no_mangle]
pub unsafe extern "C" fn hold(word: u32, id: u32, index: u32, lo: u32, hi: u32, len: u32) -> i32 {
    publish_span(word, id, index, lo, hi, len, 1, READER)
}

#[no_mangle]
pub unsafe extern "C" fn done(word: u32, number: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    if number == 0 || number > get(h, TICKET) {
        return STALE;
    }
    for i in 0..get(h, USED) {
        let a = lease(h, i);
        if a == 0 {
            return STATE;
        }
        if get(a, MODE) != READER || get(a, TOKEN) != number {
            continue;
        }
        let r = resource(h, get(a, OWNER));
        if r == 0 || !checked(h, r) {
            return STATE;
        }
        let base = get(a, OFFSET);
        if base != get(r, BASE) {
            let mut last = true;
            for j in 0..get(h, USED) {
                let b = entry(h, j);
                if b != a && get(b, OFFSET) == base {
                    last = false;
                }
            }
            if last {
                account(h, r, false);
            }
        }
        remove_lease(h, r, a);
        return 0;
    }
    STALE
}

#[no_mangle]
pub unsafe extern "C" fn open_dc(word: u32, id: u32, discard: u32,
    lo: u32, hi: u32, len: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let r = resource(h, id);
    if r == 0 || discard > 1 {
        return ARG;
    }
    let d = desc(r);
    let flag = if get(h, API) == 11 { 0x200 } else { 0x20 };
    if d.misc() & flag == 0 || d.levels() != 1 || d.slices() != 1 || d.samples() != 1
        || !matches!(d.format(), 87 | 88 | 90..=93) {
        return BAD_CALL;
    }
    let raw = address(lo, hi);
    if !external(h, raw, len) {
        return INVALID;
    }
    if len < mapped_bytes(RECT, d.dim) {
        return NEED_OUTPUT;
    }
    let status = changing(h, r, 0);
    if status != 0 {
        return if status == WAIT_MAP { BAD_CALL } else { status };
    }
    if get(h, USED) == get(h, CAP) {
        return FULL;
    }
    add_lease(h, r, 0, DC, get(r, BASE));
    map_answer(RECT, d.dim, raw as usize, data(h, r) as u64, d.width() * 4, 0);
    seal(r, WORDS);
    seal(h, HEADER);
    0
}

#[no_mangle]
pub unsafe extern "C" fn close_dc(word: u32, id: u32, lo: u32, hi: u32, len: u32,
    lend: u32) -> i32 {
    publish_span(word, id, 0, lo, hi, len, lend, DC)
}

// Readback is ordered for the whole resource, even for a map of another mip.
// The ticket owns the destination until delivery or explicit cancellation.
#[no_mangle]
pub unsafe extern "C" fn begin_readback(word: u32, id: u32, index: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let r = resource(h, id);
    if r == 0 || desc(r).usage() == 1 || chain(desc(r), index).is_none() {
        return ARG;
    }
    let status = changing(h, r, ALL);
    if status != 0 {
        return status;
    }
    if get(h, TICKET) == i32::MAX as u32 {
        return FULL;
    }
    set(r, PENDING, ticket(h));
    set(r, DESTINATION, index);
    seal(r, WORDS);
    seal(h, HEADER);
    0
}

#[no_mangle]
pub unsafe extern "C" fn pending(word: u32, id: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let r = resource(h, id);
    if r == 0 { ARG } else { get(r, PENDING) as i32 }
}

#[no_mangle]
pub unsafe extern "C" fn cancel_readback(word: u32, id: u32, number: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let r = resource(h, id);
    if r == 0 || number == 0 || get(r, PENDING) != number {
        return STALE;
    }
    if !checked(h, r) {
        return STATE;
    }
    set(r, PENDING, 0);
    set(r, DESTINATION, 0);
    retire(h, r);
    0
}

// A deferred context owns a separate writable buffer. The list takes its own bounded
// snapshot at Unmap. Replaying a list never consults this live context row.
#[no_mangle]
pub unsafe extern "C" fn map_deferred(word: u32, context: u32, id: u32, mode: u32,
    lo: u32, hi: u32, len: u32, base: u32, capacity: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let r = resource(h, id);
    let raw = address(lo, hi);
    if r == 0 || get(h, API) != 11 || get(r, KIND) != BUFFER || context == 0 || raw == 0 {
        return ARG;
    }
    if !external(h, raw, len) {
        return INVALID;
    }
    if len < mapped_bytes(11, BUFFER) {
        return NEED_OUTPUT;
    }
    if !checked(h, r) {
        return STATE;
    }
    let out = raw as usize;
    let size = get(r, SIZE);
    let old = find(h, r, context, DEFERRED);
    let offset = if mode == DISCARD {
        let status = spare(h, base, capacity, size);
        if status != 0 {
            return status;
        }
        if old == 0 {
            if get(h, USED) == get(h, CAP) {
                return FULL;
            }
            add_lease(h, r, context, DEFERRED, base);
            account(h, r, true);
            seal(h, HEADER);
            seal(r, WORDS);
        } else {
            set(old, OFFSET, base);
            seal(old, LEASE);
        }
        write_bytes((arena(h) + base as u64) as *mut u8, 0, size as usize);
        base
    } else if mode == NO_OVERWRITE {
        if old == 0 {
            return map_error(11, out, NO_DISCARD);
        }
        if base != 0 || capacity != 0 {
            return INVALID;
        }
        get(old, OFFSET)
    } else {
        return map_error(11, out, ARG);
    };
    map_answer(11, BUFFER, out, arena(h) + offset as u64, size, size);
    0
}

#[no_mangle]
pub unsafe extern "C" fn unmap_deferred(word: u32, context: u32, id: u32,
    lo: u32, hi: u32, len: u32, release: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let r = resource(h, id);
    if r == 0 || get(h, API) != 11 || get(r, KIND) != BUFFER || context == 0 || release > 1 {
        return ARG;
    }
    if !checked(h, r) {
        return STATE;
    }
    let out = address(lo, hi);
    if !external(h, out, len) {
        return INVALID;
    }
    let a = find(h, r, context, DEFERRED);
    if a == 0 {
        return 0;
    }
    if release == 0 || out != 0 {
        if len < get(r, SIZE) {
            return NEED_OUTPUT;
        }
        move_bytes(out as usize, (arena(h) + get(a, OFFSET) as u64) as usize, get(r, SIZE));
    }
    if release != 0 {
        account(h, r, false);
        remove_lease(h, r, a);
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn check_quality(word: u32, f: u32, samples: u32,
    lo: u32, hi: u32, len: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let out = address(lo, hi);
    if out == 0 || (f != 0 && family(f) == 0) {
        return ARG;
    }
    if !external(h, out, len) {
        return INVALID;
    }
    if len < 4 {
        return NEED_OUTPUT;
    }
    set(out as usize, 0, if f == 0 { 0 } else { quality_levels(f, samples) });
    if samples == 0 || samples > 32 { FAIL } else { 0 }
}

#[no_mangle]
pub extern "C" fn vertex_bytes(f: u32) -> u32 {
    if matches!(f, 2..=4 | 6..=8 | 10..=14 | 16..=18 | 24 | 26 | 28 | 30..=32
        | 34..=38 | 41..=43 | 49..=52 | 54 | 56..=59 | 61..=64 | 87) {
        unit_bytes(f)
    } else {
        0
    }
}

#[no_mangle]
pub extern "C" fn index_bytes(f: u32) -> u32 {
    if matches!(f, 42 | 57) { unit_bytes(f) } else { 0 }
}

#[no_mangle]
pub extern "C" fn view_format(f: u32, requested: u32, swap: u32) -> u32 {
    let v = if requested == 0 { f } else { requested };
    let pair = swap == 1 && ((matches!(f, 28 | 29) && matches!(v, 28 | 29))
        || (matches!(f, 87 | 91) && matches!(v, 87 | 91))
        || (matches!(f, 88 | 93) && matches!(v, 88 | 93)));
    if family(f) == 0 || family(v) != family(f) || typeless(v)
        || (v != f && !typeless(f) && !pair) {
        return 0;
    }
    v
}

unsafe fn resolves_as(h: usize, d: Desc, f: u32) -> bool {
    let kept = storage(d.format(), d.bind(), d.options(h));
    let own = storage(f, 0, get(h, OPTIONS));
    resolvable(own) != 0 && (own == kept || own == twin(d.format(), kept))
}

// The GPU supplies the resolved pixels. Neither a request nor a stale answer can copy
// the CPU placeholder for a multisampled image into the destination.
#[no_mangle]
pub unsafe extern "C" fn resolve(word: u32, destination: u32, to: u32, source: u32,
    from: u32, f: u32, dst_revision: u32, src_revision: u32, lo: u32, hi: u32, len: u32,
    pitch: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let dst = resource(h, destination);
    let src = resource(h, source);
    if dst == 0 || src == 0 || get(dst, KIND) != IMAGE || get(src, KIND) != IMAGE {
        return ARG;
    }
    let d = desc(dst);
    let s = desc(src);
    let Some(levels) = chain(d, to) else { return ARG };
    let g = geometry(d, to, levels);
    if d.samples() != 1 || s.samples() < 2 || d.usage() != 0 || chain(s, from).is_none()
        || g.w != s.width() || g.h != s.height() || f == 0
        || view_format(d.format(), f, 0) != f || view_format(s.format(), f, 0) != f {
        return ARG;
    }
    if !resolves_as(h, d, f) || !resolves_as(h, s, f) {
        return UNSUPPORTED;
    }
    if get(dst, REVISION) != dst_revision || get(src, REVISION) != src_revision {
        return STALE;
    }
    let raw = address(lo, hi);
    if !external(h, raw, len) {
        return INVALID;
    }
    let status = copy_status(h, dst, to, src, from);
    if status != 0 {
        return status;
    }
    if raw == 0 {
        return NEED_RESOLVE;
    }
    let row = if pitch == 0 { g.row } else { pitch };
    let need = needed(g.row, g.rows, 1, row, 0);
    if row < g.row || need > u32::MAX as u64 {
        return INVALID;
    }
    if need > len as u64 {
        return NEED_SOURCE;
    }
    transfer(data(h, dst) + g.at as usize, g.row, 0, raw as usize, row, 0, g.row, g.rows, 1);
    changed(dst);
    0
}

#[no_mangle]
pub extern "C" fn gpu_filter(code: u32) -> u32 {
    resolvable(code)
}

#[no_mangle]
pub extern "C" fn texel_bytes(code: u32) -> u32 {
    if matches!(code, 2..=4 | 10..=14 | 16..=18 | 20 | 24..=26 | 28..=32 | 34..=38
        | 40..=43 | 45 | 49..=52 | 54..=59 | 61..=64 | 67 | 87 | 91) {
        unit_bytes(code)
    } else {
        0
    }
}

// DXGI channel order is also the order of the packed bits, low first.
const FLOAT: u32 = 1;
const UNORM: u32 = 2;
const SNORM: u32 = 3;
const UINT: u32 = 4;
const SINT: u32 = 5;

fn channel_type(f: u32) -> u32 {
    if matches!(f, 2 | 6 | 10 | 16 | 26 | 34 | 41 | 54) {
        return FLOAT;
    }
    if matches!(f, 11 | 24 | 28 | 35 | 49 | 56 | 61 | 65 | 66 | 85..=87) {
        return UNORM;
    }
    if matches!(f, 13 | 31 | 37 | 51 | 58 | 63) {
        return SNORM;
    }
    if matches!(f, 3 | 7 | 12 | 17 | 25 | 30 | 36 | 42 | 50 | 57 | 62) {
        return UINT;
    }
    if matches!(f, 4 | 8 | 14 | 18 | 32 | 38 | 43 | 52 | 59 | 64) { SINT } else { 0 }
}

fn channels(f: u32) -> u32 {
    if matches!(f, 6..=8 | 26 | 85) {
        return 3;
    }
    if matches!(f, 16..=18 | 34..=38 | 49..=52) {
        return 2;
    }
    if matches!(f, 41..=43 | 54..=66) { 1 } else { 4 }
}

fn width(f: u32, i: u32) -> u32 {
    if matches!(f, 24 | 25) {
        return if i == 3 { 2 } else { 10 };
    }
    if f == 26 {
        return 11 - (i == 2) as u32;
    }
    if f == 85 || f == 86 {
        return if i == 3 { 1 } else { 5 + (f == 85 && i == 1) as u32 };
    }
    if f == 66 {
        return 1;
    }
    if matches!(f, 2..=8 | 16..=18 | 41..=43) {
        return 32;
    }
    if matches!(f, 10..=14 | 34..=38 | 54..=59) { 16 } else { 8 }
}

fn channel(f: u32, i: u32) -> u32 {
    if f == 65 {
        return 3;
    }
    if (85..=87).contains(&f) && i < 3 { 2 - i } else { i }
}

fn element_size(f: u32) -> u32 {
    if f == 66 { 1 } else if matches!(f, 85 | 86) { 2 } else { unit_bytes(f) }
}

fn nearest_even(full: u32, shift: u32) -> u32 {
    let high = full >> shift;
    let rest = full & ((1 << shift) - 1);
    let half = 1 << (shift - 1);
    high + (rest > half || (rest == half && high & 1 != 0)) as u32
}

fn half_bits(bits: u32) -> u32 {
    let sign = (bits >> 16) & 0x8000;
    let exp = ((bits >> 23) & 255) as i32 - 112;
    let mantissa = bits & 0x7f_ffff;
    if exp >= 31 {
        return if exp == 143 && mantissa != 0 { 0x7e00 } else { sign | 0x7c00 };
    }
    if exp < -10 {
        return sign;
    }
    let drop = if exp <= 0 { 14 - exp } else { 13 };
    let rounded = nearest_even(mantissa | 0x80_0000, drop as u32);
    sign | ((((exp - 1).max(0) as u32) << 10) + rounded)
}

fn expand_half(bits: u32) -> u32 {
    let sign = (bits & 0x8000) << 16;
    let magnitude = bits & 0x7fff;
    if magnitude >= 0x7c00 {
        return if magnitude > 0x7c00 { 0x7fc0_0000 } else { sign | 0x7f80_0000 };
    }
    if magnitude < 1024 {
        return sign | (magnitude as f32 * (1.0 / 16777216.0)).to_bits();
    }
    sign | ((magnitude + (112 << 10)) << 13)
}

fn encoded(bits: u32, ty: u32, n: u32, float: bool) -> u32 {
    let top = u32::MAX >> (32 - n);
    if !float {
        return bits & top;
    }
    let value = f32::from_bits(bits);
    if ty == FLOAT {
        if n == 32 {
            return if value.is_nan() { 0x7fc0_0000 } else { bits };
        }
        if n == 16 {
            return half_bits(bits);
        }
        let infinity = 31 << (n - 5);
        if value.is_nan() {
            return infinity | 1;
        }
        if value <= 0.0 {
            return 0;
        }
        return nearest_even(half_bits(bits), 15 - n).min(infinity);
    }
    if value.is_nan() {
        return 0;
    }
    let x = if ty == UNORM {
        (value as f64).max(0.0).min(1.0) * top as f64
    } else {
        (value as f64).max(-1.0).min(1.0) * (top >> 1) as f64
    };
    // Math.round chooses the higher integer on a tie, even for a negative input.
    let whole = x as i32;
    let rest = x - whole as f64;
    (whole + (rest >= 0.5) as i32 - (rest < -0.5) as i32) as u32 & top
}

fn shader_word(bits: u32, ty: u32, n: u32) -> u32 {
    if ty == FLOAT {
        if n == 32 {
            return bits;
        }
        return expand_half(if n == 16 { bits } else { bits << (15 - n) });
    }
    let top = u32::MAX >> (32 - n);
    let signed = ((bits << (32 - n)) as i32) >> (32 - n);
    if ty == UNORM {
        return ((bits as f64 / top as f64) as f32).to_bits();
    }
    if ty == SNORM {
        return ((signed as f64 / (top >> 1) as f64).max(-1.0) as f32).to_bits();
    }
    if ty == SINT { signed as u32 } else { bits }
}

unsafe fn element(out: usize, f: u32, ty: u32, values: usize, float: bool, texel: bool) {
    if texel {
        write_bytes(out as *mut u8, 0, 16);
    }
    let mut packed = 0u32;
    let mut shift = 0;
    let mut slot = 0;
    for i in 0..channels(f) {
        let c = channel(f, i) as usize;
        let n = width(f, i);
        let bits = encoded(get(values, c), ty, n, float);
        if texel {
            set(out, c, shader_word(bits, ty, n));
        } else {
            packed |= bits << shift;
            shift += n;
            if shift == 32 {
                set(out, slot, packed);
                slot += 1;
                packed = 0;
                shift = 0;
            }
        }
    }
    if shift == 16 {
        write_unaligned(out as *mut u16, packed as u16);
    } else if shift != 0 {
        *(out as *mut u8) = packed as u8;
    }
}

#[no_mangle]
pub unsafe extern "C" fn clear_value(word: u32, f: u32, float: u32, texel: u32,
    lo: u32, hi: u32, len: u32, out_lo: u32, out_hi: u32, bytes: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    if float > 1 || texel > 1 {
        return ARG;
    }
    let values = address(lo, hi);
    let out = address(out_lo, out_hi);
    if !external(h, values, len) || !external(h, out, bytes) || overlaps(values, len, out, bytes) {
        return INVALID;
    }
    if len < 16 {
        return NEED_SOURCE;
    }
    let ty = channel_type(f);
    if ty == 0 || (float != 0 && ty >= UINT) {
        return NO_CLEAR;
    }
    if bytes < (if texel == 0 { element_size(f) } else { 16 }) {
        return NEED_OUTPUT;
    }
    element(out as usize, f, ty, values as usize, float != 0, texel != 0);
    0
}

unsafe fn fill_elements(at: usize, bytes: u32, f: u32, ty: u32, values: usize, float: bool) {
    element(at, f, ty, values, float, false);
    let mut used = element_size(f);
    while used < bytes {
        let n = used.min(bytes - used);
        move_bytes(at + used as usize, at, n);
        used += n;
    }
}

#[no_mangle]
pub unsafe extern "C" fn clear_uav(word: u32, id: u32, float: u32,
    lo: u32, hi: u32, len: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let v = lookup(h, id);
    if v == 0 || get(v, KIND) != UAV || float > 1 {
        return ARG;
    }
    let r = resource(h, get(v, PARENT));
    if r == 0 {
        return STATE;
    }
    let raw = address(lo, hi);
    if !external(h, raw, len) {
        return INVALID;
    }
    if len < 16 {
        return NEED_SOURCE;
    }
    let d = desc(r);
    let words = d.dim == BUFFER && (get(v, DESC) == 0 || get(v, DESC + 4) & 1 != 0);
    let f = if words { 42 } else { get(v, DESC) };
    let ty = channel_type(f);
    if ty == 0 || (float != 0 && ty >= UINT) {
        return NO_CLEAR;
    }
    let status = changing(h, r, ALL);
    if status != 0 {
        return status;
    }
    let first = get(v, FIRST);
    let count = get(v, COUNT);
    let base = data(h, r);
    if d.dim == BUFFER {
        let stride = get(v, ELEMENT);
        let Some(size) = NonZeroU32::new(element_size(f)) else { return STATE };
        if stride == 0 || count == 0 || first >= d.width() / stride
            || count > d.width() / stride - first || stride % size != 0 {
            return STATE;
        }
        fill_elements(base + (first * stride) as usize, count * stride, f, ty,
            raw as usize, float != 0);
    } else {
        let mip = get(v, MIP);
        let Some(levels) = chain(d, mip) else { return STATE };
        let g = geometry(d, mip, levels);
        let limit = if d.dim == VOLUME { g.z } else { d.slices() };
        if mip >= levels.get() || first >= limit || count == 0 || count > limit - first
            || g.unit != element_size(f) || g.block != 1 {
            return STATE;
        }
        let step = if d.dim == VOLUME { g.plane } else { prefix(d, levels.get()) as u32 };
        for i in first..first + count {
            fill_elements(base + (g.at + i * step) as usize, g.plane, f, ty,
                raw as usize, float != 0);
        }
    }
    changed(r);
    0
}

// An initial count belongs to its view. A dispatch can make the GPU count newer
// without writing a single byte of the structured resource.
const INITIAL_COUNT: u32 = 1;
const GPU_COUNT: u32 = 2;
const NEED_COUNT: i32 = 13;

#[no_mangle]
pub unsafe extern "C" fn counter(word: u32, id: u32, op: u32, value: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let v = lookup(h, id);
    if v == 0 || get(v, KIND) != UAV || op > GPU_COUNT {
        return ARG;
    }
    if op == 0 {
        return get(v, COUNTER_STATE) as i32;
    }
    if op == INITIAL_COUNT && value == ALL {
        return 0;
    }
    if get(v, REVISION) == u32::MAX {
        return FULL;
    }
    if op == INITIAL_COUNT {
        set(v, HIDDEN, value);
    }
    set(v, COUNTER_STATE, op);
    changed(v);
    0
}

#[no_mangle]
pub unsafe extern "C" fn hidden_count(word: u32, id: u32) -> u32 {
    let v = lookup(head(word), id);
    if v == 0 || get(v, KIND) != UAV { 0 } else { get(v, HIDDEN) }
}

#[no_mangle]
pub unsafe extern "C" fn copy_count(word: u32, id: u32, offset: u32, view_id: u32,
    version: u32, lo: u32, hi: u32, len: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let dst = resource(h, id);
    let v = lookup(h, view_id);
    if dst == 0 || get(dst, KIND) != BUFFER || desc(dst).usage() == 1
        || offset >= get(dst, SIZE)
        || v == 0 || get(v, KIND) != UAV || get(v, DESC + 1) != 1
        || get(v, DESC + 4) & 6 == 0 {
        return ARG;
    }
    // The staging readback returns the requested bytes. A GPU copy needs a whole word.
    let room = (get(dst, SIZE) - offset).min(4);
    if desc(dst).usage() != 3 && (offset & 3 != 0 || room != 4) {
        return ARG;
    }
    let raw = address(lo, hi);
    if !external(h, raw, len) {
        return INVALID;
    }
    if get(v, REVISION) != version {
        return STALE;
    }
    let status = changing(h, dst, 0);
    if status != 0 {
        return status;
    }
    let at = data(h, dst) + offset as usize;
    if get(v, COUNTER_STATE) == GPU_COUNT {
        if raw == 0 {
            return NEED_COUNT;
        }
        if len < room {
            return NEED_SOURCE;
        }
        move_bytes(at, raw as usize, room);
    } else {
        move_bytes(at, v + HIDDEN * 4, room);
    }
    changed(dst);
    0
}

// The process registry supplies the stable key. Only the creating owner changes the
// mutex. Other devices use their numbers at that owner and pin its resource.
const NEED_SHARE: i32 = 14;
const WAIT_KEY: i32 = 15;
const TIMEOUT: i32 = 0x102;
const ABANDONED: i32 = 0x80;

unsafe fn share_flags(h: usize, r: usize) -> u32 {
    let d = desc(r);
    if d.dim == BUFFER {
        return 0;
    }
    let raw = d.misc();
    if get(h, API) == 11 {
        raw & 0x902
    } else {
        (raw & 2) | ((raw & 16) << 4)
    }
}

#[no_mangle]
pub unsafe extern "C" fn attach_share(word: u32, id: u32, key: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let r = resource(h, id);
    if r == 0 || key == 0 || share_flags(h, r) == 0 {
        return ARG;
    }
    if get(r, SHARE) != 0 {
        return if get(r, SHARE) == key { 0 } else { BAD_CALL };
    }
    let Some(slots) = NonZeroU32::new(get(h, CAP)) else { return STATE };
    for i in 1..=slots.get().min(get(h, LAST)) {
        let p = slot(h, i, slots);
        if get(p, ID) != 0 && lookup(h, get(p, ID)) != p {
            return STATE;
        }
        if get(p, SHARE) == key {
            return BAD_CALL;
        }
    }
    set(r, SHARE, key);
    seal(r, WORDS);
    0
}

#[no_mangle]
pub unsafe extern "C" fn share_key(word: u32, id: u32, nt: u32,
    lo: u32, hi: u32, len: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let r = resource(h, id);
    if r == 0 || nt > 1 {
        return ARG;
    }
    let flags = share_flags(h, r);
    if (flags & 0x800 != 0) != (nt != 0) {
        return ARG;
    }
    let out = address(lo, hi);
    if !external(h, out, len) {
        return INVALID;
    }
    if len < POINTER {
        return NEED_OUTPUT;
    }
    if flags != 0 && get(r, SHARE) == 0 {
        return NEED_SHARE;
    }
    pointer(out as usize, get(r, SHARE) as u64);
    0
}

#[no_mangle]
pub unsafe extern "C" fn sync_key(word: u32, id: u32, device: u32, op: u32,
    lo: u32, hi: u32, milliseconds: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let r = resource(h, id);
    if r == 0 || device == 0 || device == ALL || !(1..=3).contains(&op) {
        return ARG;
    }
    if share_flags(h, r) & 0x100 == 0 {
        return BAD_CALL;
    }
    if get(r, SHARE) == 0 {
        return NEED_SHARE;
    }
    let holder = get(r, HOLDER);
    if op == 1 {
        if holder == ALL {
            return ABANDONED;
        }
        if holder == device {
            return BAD_CALL;
        }
        if holder != 0 || get(r, KEY_LO) != lo || get(r, KEY_HI) != hi {
            return if milliseconds == 0 { TIMEOUT } else { WAIT_KEY };
        }
        set(r, HOLDER, device);
    } else if holder != device {
        return BAD_CALL;
    } else if op == 2 {
        set(r, KEY_LO, lo);
        set(r, KEY_HI, hi);
        set(r, HOLDER, 0);
    } else {
        set(r, HOLDER, ALL);
    }
    seal(r, WORDS);
    0
}

// CheckFormatSupport uses the device's texture capabilities, before any per-resource
// volume or shared-storage substitutions.
#[no_mangle]
pub unsafe extern "C" fn check_format(word: u32, f: u32, tier: u32, rg11: u32,
    lo: u32, hi: u32, len: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let raw = address(lo, hi);
    if raw == 0 || tier > 2 || rg11 > 1 {
        return ARG;
    }
    if !external(h, raw, len) {
        return INVALID;
    }
    if len < 4 {
        return NEED_OUTPUT;
    }
    let level = get(h, LEVEL);
    if family(f) == 0 || (f >= 94 && level < LEVEL_11) {
        set(raw as usize, 0, 0);
        return FAIL;
    }
    let flags = (get(h, OPTIONS) & BC) | if tier == 0 { FLOAT_FOR_16 } else { 0 };
    let code = storage(f, if depth(f) { DSV } else { 0 }, flags);
    let comparison = matches!(f, 21 | 41 | 46 | 56);
    let is_depth = depth(f) || (code == 0 && comparison);
    let block = compressed(f);
    let mut support = 0x20000 | (!block && !depth(f)) as u32
        | 2 * (vertex_bytes(f) != 0) as u32 | 4 * (index_bytes(f) != 0) as u32;
    if code != 0 || is_depth {
        support |= 0x10a0 | 0x10 * (!block) as u32 | 0x40 * (!block && !is_depth) as u32;
    }
    if code != 0 && !is_depth && !typeless(f) {
        let converted = conversion(f, flags);
        let sixteen = converted && matches!(f, 11 | 13 | 35 | 37 | 56 | 58);
        let filter = sixteen || (!matches!(code, 2 | 16 | 41) && channel_type(code) < UINT);
        support |= 0x100 | 0x200 * filter as u32;
        if allows(f, RTV) && (!converted || f == 65 || sixteen)
            && renderable(code, tier, rg11) != 0 {
            let blend = filter && (channel_type(f) != SNORM || level >= LEVEL_10_1);
            support |= 0x4000 | 0x8000 * blend as u32;
        }
        if !converted && gpu_filter(code) != 0 {
            support |= 0x2000;
        }
    }
    if matches!(f, 10 | 24 | 28 | 29 | 87 | 89 | 91) {
        support |= 0x80000;
    }
    if depth(f) {
        support |= 0x10000;
    }
    if comparison {
        support |= 0x400;
    }
    if quality_levels(f, 4) != 0 {
        support |= if is_depth { 0x200000 } else { 0x640000 };
    }
    set(raw as usize, 0, support);
    0
}

// Split watched writes into the tail of a row, whole rows of one plane and a last
// partial row. The same walk sizes the complete record before publishing any part.
#[no_mangle]
pub unsafe extern "C" fn write_spans(word: u32, id: u32, index: u32,
    lo: u32, hi: u32, len: u32, count: u32, out_lo: u32, out_hi: u32, bytes: u32) -> i32 {
    let h = head(word);
    if h == 0 {
        return STATE;
    }
    let r = resource(h, id);
    if r == 0 {
        return ARG;
    }
    let d = desc(r);
    let Some(levels) = chain(d, index) else { return ARG };
    let raw = address(lo, hi);
    let out = address(out_lo, out_hi);
    if !external(h, raw, len) || !external(h, out, bytes) || overlaps(raw, len, out, bytes)
        || count > u32::MAX / 8 {
        return INVALID;
    }
    if len < count * 8 {
        return NEED_TABLE;
    }
    if !checked(h, r) {
        return STATE;
    }
    let a = find(h, r, index, 0);
    if a == 0 || get(a, MODE) == READ {
        return ARG;
    }
    let g = geometry(d, index, levels);
    let Some(plane) = NonZeroU32::new(g.plane) else { return STATE };
    let Some(pitch) = NonZeroU32::new(g.row) else { return STATE };
    let Some(unit) = NonZeroU32::new(g.unit) else { return STATE };
    let base = data(h, r) as u64 + g.at as u64;
    for pass in 0..2 {
        let mut previous = 0;
        let mut n = 0u32;
        for i in 0..count {
            let at = raw as usize + i as usize * 8;
            let mut start = get(at, 0);
            let end = get(at, 1);
            if pass == 0 && (start < previous || start >= end || end > g.plane * g.z
                || start % unit != 0 || end % unit != 0) {
                return INVALID;
            }
            previous = end;
            while start < end {
                let z = start / plane;
                let row = start % plane / pitch;
                let x = start % pitch;
                let whole = if x == 0 { (g.rows - row).min((end - start) / pitch) } else { 0 };
                let take = if whole == 0 { (end - start).min(g.row - x) } else { whole * g.row };
                if pass != 0 {
                    let p = out as usize + 4 + n as usize * span_bytes() as usize;
                    let address = base + start as u64;
                    set(p, 0, address as u32);
                    set(p, 1, (address >> 32) as u32);
                    set(p, 2, take);
                    set(p, 3, g.row);
                    set(p, 4, x / unit * g.block);
                    set(p, 5, row * g.block);
                    set(p, 6, z);
                    let right = if whole == 0 { x + take } else { g.row };
                    set(p, 7, (right / unit * g.block).min(g.w));
                    set(p, 8, ((row + whole.max(1)) * g.block).min(g.h));
                    set(p, 9, z + 1);
                }
                n += 1;
                start += take;
            }
        }
        if pass == 0 {
            if n > (u32::MAX - 4) / span_bytes() {
                return INVALID;
            }
            if bytes < 4 + n * span_bytes() {
                return NEED_OUTPUT;
            }
        } else {
            set(out as usize, 0, n);
        }
    }
    0
}
