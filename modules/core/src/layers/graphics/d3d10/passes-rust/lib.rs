/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! One writer over a device's pass state. The reader needs only the sealed record.
//! Lengths at the boundary are bytes. Offsets inside a record are words.

#![no_std]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::ptr::{copy_nonoverlapping, read_unaligned, write_bytes, write_unaligned};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

#[link(wasm_import_module = "env")]
extern "C" {
    #[link_name = "tessellate"]
    fn emit_patch(
        word: u32, domain: u32, partition: u32, output: u32,
        src_lo: u32, src_hi: u32, src_len: u32,
        xy_lo: u32, xy_hi: u32, xy_len: u32,
        idx_lo: u32, idx_hi: u32, idx_len: u32,
    ) -> i32;
}

const INVALID: i32 = -2;
const STATE: i32 = -3;
const STALE: i32 = -4;
const LIMIT: i32 = -5;
const ARG: i32 = 0x8007_0057u32 as i32;
const UNSUPPORTED: i32 = -1;
const INPUT: i32 = 1;
const OUTPUT: i32 = 2;
const SOURCE: i32 = 3;
const BUSY: i32 = 4;
const EMPTY: i32 = 5;
const TAG: u32 = 0x5053_0001;
const NONE: u32 = u32::MAX;
const LOCAL: u32 = 1 << 31;
const MAX_STORAGE: u32 = 1 << 27;
const MAX_GROUPS: u32 = 65535;

fn address(lo: u32, hi: u32) -> u64 {
    lo as u64 | (hi as u64) << 32
}

fn valid(a: u64, n: u32) -> bool {
    let end = (wasm::memory_size::<0>() as u64).saturating_mul(65536);
    (a != 0 || n == 0) && a <= usize::MAX as u64 && a <= end && n as u64 <= end - a
}

fn overlap(a: u64, n: u32, b: u64, m: u32) -> bool {
    n != 0 && m != 0 && a < b + m as u64 && b < a + n as u64
}

// A checked span or a subspan whose parent has already been checked.
#[derive(Clone, Copy)]
struct Words(usize);

impl Words {
    fn at(self, i: u32) -> Self {
        Self(self.0 + 4 * i as usize)
    }

    fn get(self, i: u32) -> u32 {
        unsafe { read_unaligned(self.at(i).0 as *const u32) }
    }

    fn put(self, i: u32, x: u32) {
        unsafe { write_unaligned(self.at(i).0 as *mut u32, x) }
    }

    fn zero(self, n: u32) {
        unsafe { write_bytes(self.0 as *mut u8, 0, n as usize * 4) }
    }

    fn take(self, from: Self, n: u32) {
        unsafe {
            copy_nonoverlapping(from.0 as *const u8, self.0 as *mut u8, n as usize * 4);
        }
    }

    fn hash(self, n: u32) -> u32 {
        let mut h = TAG;
        for i in 0..n {
            h = (h ^ self.get(i)).wrapping_mul(16777619);
        }
        h
    }

    fn same(self, other: Self, n: u32) -> bool {
        for i in 0..n {
            if self.get(i) != other.get(i) {
                return false;
            }
        }
        true
    }
}

// Header, sizes and backing generations, outstanding records, SO identities and link keys.
const GENERATION: u32 = 1;
const LIVE: u32 = 2;
const G_DRAW: u32 = 3;
const T_DRAW: u32 = 4;
const INDIRECTS: u32 = 5;
const POINTS: u32 = 6;
const INDICES: u32 = 7;
const PATCHES: u32 = 8;
const COUNTERS: u32 = 9;
const SERIAL: u32 = 10;
const STORAGE: u32 = 11;
const GROUPS: u32 = 12;
const CPU: u32 = 13;
const RESOURCES: u32 = 14;
const MAPPINGS: u32 = 15;
const BUFFERS: u32 = 16;
const PINS: u32 = 80;
const MAX_PINS: u32 = 32;
const CHECK: u32 = PINS + MAX_PINS * 6;
const IDS: u32 = CHECK + 1;
const BUCKETS: u32 = 32768;
const CACHE: u32 = IDS + BUCKETS * 3;
const KEY: u32 = 70;
const LINKS: u32 = 128;
const WORDS: u32 = CACHE + LINKS * (KEY + 2);

// Keep the declaration reader's original table size. Only the emitter writes
// the first 33 words. The trailing view-to-counter map belongs to this owner.
const ROOM: u32 = 33;
const EMITTER: u32 = 0x5445_0001;
const VIEWS: u32 = 4096;
const MAPPING: u32 = 6;

#[no_mangle]
pub extern "C" fn link_bytes() -> u32 {
    (ROOM + VIEWS * MAPPING) * 4
}

fn linked(s: Words) -> u64 {
    s.get(CPU) as u64 * 4
}

#[no_mangle]
pub extern "C" fn attach(word: u32, cpu: u32, bytes: u32, room: u32, offset: u32) -> i32 {
    let s = state(word);
    if s.0 == 0 { return STATE; }
    if s.get(CPU) != 0 || s.get(GENERATION) != 0 { return BUSY; }
    let a = cpu as u64 * 4;
    if room != ROOM * 4 || offset != 4 || bytes != link_bytes() || !available(s, a, bytes) {
        return INVALID;
    }
    let base = Words(a as usize);
    if base.get(0) != EMITTER { return STATE; }
    base.at(ROOM).zero(VIEWS * MAPPING);
    s.put(CPU, cpu);
    seal(s);
    0
}

#[no_mangle]
pub extern "C" fn room_bytes() -> u32 {
    WORDS * 4
}

fn seal(s: Words) {
    s.put(CHECK, s.hash(CHECK));
}

#[no_mangle]
pub extern "C" fn open(word: u32, bytes: u32, storage: u32, groups: u32) -> i32 {
    let a = word as u64 * 4;
    if bytes != room_bytes() || !valid(a, bytes) || !(16..=MAX_STORAGE).contains(&storage)
        || !(1..=MAX_GROUPS).contains(&groups)
    {
        return INVALID;
    }
    let s = Words(a as usize);
    if s.get(0) == TAG && s.get(CHECK) == s.hash(CHECK) {
        return BUSY;
    }
    s.zero(WORDS);
    s.put(0, TAG);
    s.put(POINTS, 1 << 16);
    s.put(INDICES, 1 << 18);
    s.put(PATCHES, 1 << 10);
    s.put(COUNTERS, 8);
    s.put(STORAGE, storage);
    s.put(GROUPS, groups);
    seal(s);
    0
}

fn state(word: u32) -> Words {
    let a = word as u64 * 4;
    let s = Words(a as usize);
    if !valid(a, room_bytes()) || s.get(0) != TAG || s.get(CHECK) != s.hash(CHECK)
        || s.get(LIVE) > MAX_PINS || !(8..=16384).contains(&s.get(COUNTERS))
        || !(16..=MAX_STORAGE).contains(&s.get(STORAGE))
        || !(1..=MAX_GROUPS).contains(&s.get(GROUPS)) || s.get(INDIRECTS) > s.get(T_DRAW)
        || s.get(GENERATION) >= LOCAL || s.get(SERIAL) >= LOCAL
        || !s.get(POINTS).is_power_of_two() || !s.get(INDICES).is_power_of_two()
        || !s.get(PATCHES).is_power_of_two() || s.get(POINTS) > 1 << 23
        || s.get(INDICES) > 1 << 24 || s.get(PATCHES) > 65536
    {
        return Words(0);
    }
    let cpu = linked(s);
    if s.get(MAPPINGS) > VIEWS || cpu != 0 && (!valid(cpu, link_bytes())
        || overlap(cpu, link_bytes(), a, room_bytes()) || Words(cpu as usize).get(0) != EMITTER)
    {
        return Words(0);
    }
    for i in 0..s.get(LIVE) {
        let p = pin(s, i);
        let at = address(p.get(0), p.get(1));
        if !valid(at, p.get(2)) || p.get(2) < (PREFIX + HEADER) * 4
            || p.get(2) & 3 != 0 || p.get(3) == 0 || p.get(3) > s.get(GENERATION)
            || overlap(at, p.get(2), a, room_bytes())
            || cpu != 0 && overlap(at, p.get(2), cpu, link_bytes())
        {
            return Words(0);
        }
    }
    if s.get(RESOURCES) != 0 && !resource_owner(s, s.get(RESOURCES)) { return Words(0); }
    s
}

fn pin(s: Words, i: u32) -> Words {
    s.at(PINS + i * 6)
}

fn available(s: Words, a: u64, n: u32) -> bool {
    let word = s.get(RESOURCES);
    free_span(s, a, n) && (word == 0 || outside(Words(word as usize * 4), a, n))
}

fn free_span(s: Words, a: u64, n: u32) -> bool {
    if !valid(a, n) || overlap(a, n, s.0 as u64, room_bytes())
        || s.get(CPU) != 0 && overlap(a, n, linked(s), link_bytes())
    {
        return false;
    }
    for i in 0..s.get(LIVE) {
        let p = pin(s, i);
        if overlap(a, n, address(p.get(0), p.get(1)), p.get(2)) {
            return false;
        }
    }
    true
}

#[no_mangle]
pub extern "C" fn close(word: u32) -> i32 {
    let s = state(word);
    if s.0 == 0 {
        return STATE;
    }
    if s.get(LIVE) != 0 {
        return BUSY;
    }
    s.put(0, 0);
    0
}

#[no_mangle]
pub extern "C" fn end_frame(word: u32) -> i32 {
    let s = state(word);
    if s.0 == 0 {
        return STATE;
    }
    s.at(G_DRAW).zero(3);
    seal(s);
    0
}

#[no_mangle]
pub extern "C" fn evict(word: u32) -> i32 {
    let s = state(word);
    if s.0 == 0 {
        return STATE;
    }
    s.at(CACHE).zero(WORDS - CACHE);
    seal(s);
    0
}

// Completion and growth belong to the record that requested the read, even across a frame.
#[no_mangle]
pub extern "C" fn ack(
    word: u32, generation: u32, count: u32, points: u32, indices: u32, patches: u32,
) -> i32 {
    let s = state(word);
    if s.0 == 0 {
        return STATE;
    }
    for i in 0..s.get(LIVE) {
        let p = pin(s, i);
        if generation != p.get(3) {
            continue;
        }
        if count != p.get(4) {
            return STALE;
        }
        let r = Words(address(p.get(0), p.get(1)) as usize);
        if r.hash(p.get(2) / 4) != p.get(5) {
            return STATE;
        }
        if (r.get(10) == 0 && (points | indices) != 0) || (r.get(35) == 0 && patches != 0) {
            return ARG;
        }
        for j in 0..3 {
            let asked = if j == 0 { points } else if j == 1 { indices } else { patches };
            let max = if j == 2 { 65536 } else { 1 << (23 + j) };
            let mut size = s.get(POINTS + j);
            while size < asked.min(max) {
                size *= 2;
            }
            s.put(POINTS + j, size);
        }
        let last = s.get(LIVE) - 1;
        if i != last {
            p.take(pin(s, last), 6);
        }
        pin(s, last).zero(6);
        s.put(LIVE, last);
        seal(s);
        return 0;
    }
    STALE
}

// One contiguous input, including variable length declarations. Names are interned,
// case folded semantics. Numeric object identities survive changes of backing.
const DRAW: u32 = 1;
const DISPATCH: u32 = 2;
const SET: u32 = 3;
const AUTO: u32 = 4;
const STATS: u32 = 5;
const DECLARE: u32 = 6;
const INDEXED: u32 = 1;
const HOST: u32 = 2;
const GPU: u32 = 4;
const PASS: u32 = 8;
const ELEVEN: u32 = 16;
const ONE_STRIDE: u32 = 32;
const DECLARED: u32 = 64;
const NO_POSITION: u32 = 128;
const BOUND_COUNT: u32 = 256;
const BOUND_INSTANCES: u32 = 512;
const TOPOLOGY: u32 = 2;
const VS: u32 = 8;
const GS: u32 = 9;
const HS: u32 = 10;
const DS: u32 = 11;
const CS: u32 = 12;
const LAYOUT: u32 = 13;
const RASTER: u32 = 14;
const INDEX: u32 = 16;
const ARGS: u32 = 21;
const STREAMS: u32 = 34;
const STRIDES: u32 = 47;
const TARGET: u32 = 64;
const VERTEX: u32 = 80;
const HEADER: u32 = VERTEX + 32 * 5;
const PREFIX: u32 = 768;
const T_WORDS: u32 = 64;
const G_WORDS: u32 = 384;
const MAX_ROWS: u32 = 512;

#[no_mangle]
pub extern "C" fn request_words() -> u32 {
    HEADER
}

fn flag(q: Words, bit: u32) -> bool {
    q.get(1) & bit != 0
}

fn tess(q: Words) -> bool {
    q.get(HS) != 0 || q.get(DS) != 0 || q.get(TOPOLOGY) >= 33
}

fn rows(q: Words, kind: u32) -> Words {
    let mut at = HEADER;
    if kind >= 1 { at += 5 * q.get(51); }
    if kind >= 2 { at += 6 * q.get(52); }
    if kind >= 3 { at += 4 * q.get(53); }
    if kind >= 4 { at += 7 * q.get(54); }
    q.at(at)
}

fn request_size(q: Words) -> u32 {
    HEADER + 5 * q.get(51) + 6 * q.get(52) + 4 * q.get(53)
        + 7 * q.get(54) + 10 * q.get(55)
}

fn entry(q: Words, i: u32) -> Words {
    rows(q, 1).at(i * 6)
}

fn signature(q: Words, e: Words) -> Words {
    for i in 0..q.get(51) {
        let o = rows(q, 0).at(i * 5);
        if o.same(e, 3) {
            return o;
        }
    }
    Words(0)
}

fn declared_stride(q: Words, slot: u32) -> u32 {
    if slot < q.get(46) { q.get(STRIDES + slot) } else { 0 }
}

fn stream_output(q: Words) -> i32 {
    let eleven = flag(q, ELEVEN);
    let stride_count = q.get(46);
    let raster = q.get(RASTER);
    if (eleven && raster > 3 && raster != NONE) || (!eleven && raster != 0)
        || stride_count > 4
    {
        return ARG;
    }
    let n = q.get(52);
    if !flag(q, DECLARED) {
        return if n == 0 && !flag(q, PASS) && (eleven || stride_count == 0) {
            0
        } else {
            ARG
        };
    }
    if n == 0 || (!eleven && stride_count > 1) {
        return ARG;
    }
    let mut slots = 0u32;
    let mut outputs = 0;
    let mut duplicate = false;
    for i in 0..n {
        let e = entry(q, i);
        let slot = e.get(5);
        let first = e.get(3);
        let count = e.get(4);
        if e.get(0) >= (if eleven { 4 } else { 1 }) || slot >= 4 || count == 0 {
            return ARG;
        }
        duplicate |= slots & (1 << slot) != 0;
        slots |= 1 << slot;
        if e.get(1) == 0 {
            if e.get(2) != 0 || first != 0 || count > 255 {
                return ARG;
            }
            continue;
        }
        let o = signature(q, e);
        if o.0 == 0 || first >= 4 || count > 4 || first + count > (o.get(3) & 15).count_ones()
            || o.get(4) >= 32 || (q.get(0) == DRAW && o.get(4) >= q.get(33))
        {
            return ARG;
        }
        for j in 0..i {
            let other = entry(q, j);
            if e.same(other, 3) && first < other.get(3) + other.get(4)
                && other.get(3) < first + count
            {
                return ARG;
            }
        }
        outputs |= 1 << slot;
    }
    if outputs != slots || (!eleven && slots.count_ones() > 1 && duplicate)
        || (flag(q, ONE_STRIDE) && ((slots == 1) != (stride_count != 0)))
    {
        return ARG;
    }
    for slot in 0..4 {
        if slots & (1 << slot) == 0 || stride_count == 0 {
            continue;
        }
        let mut bytes = 0;
        for i in 0..n {
            let e = entry(q, i);
            if e.get(5) == slot {
                bytes += e.get(4) * 4;
            }
        }
        let stride = declared_stride(q, slot);
        if stride < bytes || stride & 3 != 0 || stride > 2048 {
            return ARG;
        }
    }
    0
}

// Preserve first declaration order, even when different slots interleave.
fn map_output(q: Words, r: Words, mut dst: Words) {
    let mut seen = 0;
    for slot in 0..4 {
        r.put(24 + slot, declared_stride(q, slot));
    }
    for i in 0..q.get(52) {
        let first = entry(q, i);
        let slot = first.get(5);
        if seen & (1 << slot) != 0 {
            continue;
        }
        seen |= 1 << slot;
        let mut offset = 0;
        for j in i..q.get(52) {
            let e = entry(q, j);
            if e.get(5) != slot {
                continue;
            }
            if e.get(1) != 0 {
                let o = signature(q, e);
                for c in 0..e.get(4) {
                    dst.put(0, slot);
                    dst.put(1, first.get(0));
                    dst.put(2, o.get(4));
                    dst.put(3, (o.get(3).trailing_zeros() + e.get(3) + c).min(3));
                    dst.put(4, offset + c);
                    dst = dst.at(5);
                    r.put(23, r.get(23) + 1);
                }
            }
            offset += e.get(4);
        }
        if r.get(24 + slot) == 0 {
            r.put(24 + slot, offset * 4);
        }
    }
}

fn vertex_bytes(f: u32) -> u32 {
    16 * matches!(f, 2..=4) as u32 + 12 * matches!(f, 6..=8) as u32
        + 8 * matches!(f, 10..=14 | 16..=18) as u32
        + 4 * matches!(f, 24 | 26 | 28 | 30..=32 | 34..=38 | 41..=43 | 87) as u32
        + 2 * matches!(f, 49..=52 | 54 | 56..=59) as u32
        + matches!(f, 61..=64) as u32
}

fn location(q: Words, e: Words) -> u32 {
    for i in 0..q.get(53) {
        let v = rows(q, 2).at(4 * i);
        if v.get(3) == 0 && v.get(2) < q.get(57) && v.same(e, 2) {
            return v.get(2);
        }
    }
    NONE
}

fn vertex(q: Words, slot: u32) -> Words {
    q.at(VERTEX + slot * 5)
}

fn element(q: Words, i: u32) -> Words {
    rows(q, 3).at(7 * i)
}

fn resource(b: Words) -> bool {
    b.get(0) < LOCAL && if b.get(0) == 0 {
        b.get(1) == 0 && b.get(2) == 0
    } else {
        b.get(1) != 0 && b.get(2) != 0
    }
}

fn storage(s: Words, b: Words) -> bool {
    resource(b) && b.get(2) <= (s.get(STORAGE) & !3)
}

// Link only attributes the translator reads. Unread fields still advance APPEND.
fn layout(s: Words, q: Words, r: Words) -> i32 {
    if (q.get(54) != 0 && q.get(LAYOUT) == 0) || q.get(57) > 32 {
        return ARG;
    }
    let mut needed = 0u32;
    let mut found = 0u32;
    let mut slots = 0u32;
    let mut used = 0;
    for i in 0..q.get(53) {
        let v = rows(q, 2).at(4 * i);
        if v.get(3) == 0 && v.get(2) < q.get(57) {
            if v.get(2) >= 32 {
                return ARG;
            }
            needed |= 1 << v.get(2);
        }
    }
    for i in 0..q.get(54) {
        let e = element(q, i);
        let slot = e.get(3);
        if slot >= 32 || vertex_bytes(e.get(2)) == 0 || e.get(5) > 1 {
            return ARG;
        }
        let mut cursor = 0u32;
        for j in 0..=i {
            let other = element(q, j);
            if other.get(3) == slot {
                let offset = other.get(4);
                cursor = if offset == NONE { (cursor + 3) & !3 } else { offset };
                if cursor > NONE - 20 {
                    return ARG;
                }
                cursor += vertex_bytes(other.get(2));
            }
        }
        let loc = location(q, e);
        if loc != NONE {
            if !storage(s, vertex(q, slot)) {
                return LIMIT;
            }
            found |= 1 << loc;
            if r.0 != 0 {
                let a = r.at(r.get(37) + 4 * used);
                a.put(0, slot);
                a.put(1, loc);
                a.put(2, cursor - vertex_bytes(e.get(2)));
                a.put(3, e.get(2));
                if slots & (1 << slot) == 0 && e.get(5) == 1 {
                    r.put(38, r.get(38) | (1 << slot));
                    if e.get(6) == 0 {
                        r.put(39, r.get(39) | (1 << slot));
                    } else if e.get(6) > 1 {
                        r.put(8, r.get(8) | 2);
                    }
                }
            }
            slots |= 1 << slot;
            used += 1;
        }
    }
    if found != needed {
        return ARG;
    }
    if slots.count_ones() > 30 {
        return LIMIT;
    }
    if r.0 != 0 {
        r.put(22, slots);
        r.put(36, used);
    }
    0
}

fn binding(q: Words, i: u32) -> Words {
    rows(q, 4).at(10 * i)
}

// A binding carries both the view's identity and the precise backing generation.
// Write aliases in one dispatch are refused before any pipeline is cached.
fn bindings(s: Words, q: Words, bound: bool) -> i32 {
    for i in 0..q.get(55) {
        let b = binding(q, i);
        let stage = b.get(0);
        let kind = b.get(2);
        if !(VS..=CS).contains(&stage) || q.get(stage) == 0 || !(1..=6).contains(&kind)
            || b.get(1) >= 480 || !resource(b.at(3)) || b.get(3) == 0
        {
            return ARG;
        }
        if kind <= 3 {
            let size = b.get(7);
            let max = if kind == 3 { 65536 } else { s.get(STORAGE) };
            if size == 0 || size > max || size & 3 != 0 || b.get(6) & 255 != 0
                || size > b.get(5) || b.get(6) > b.get(5) - size
            {
                return LIMIT;
            }
        }
        if kind == 5 && (!(288..352).contains(&b.get(1)) || b.get(9) == 0) {
            return ARG;
        }
        for j in 0..i {
            let a = binding(q, j);
            if a.get(0) == stage && (a.get(1) == b.get(1)
                || (!bound && a.get(3) == b.get(3) && a.get(4) == b.get(4)
                    && (matches!(kind, 2 | 5) || matches!(a.get(2), 2 | 5))))
            {
                return ARG;
            }
        }
    }
    0
}

fn width(topology: u32) -> u32 {
    if topology == 1 { return 1; }
    if (2..=5).contains(&topology) { return 1 + topology / 2; }
    if (10..=13).contains(&topology) { return topology / 2 * 2 - 6; }
    0
}

fn strip(topology: u32) -> bool {
    matches!(topology, 3 | 5 | 11 | 13)
}

fn primitives(topology: u32, points: u32) -> u32 {
    let v = width(topology).max(1);
    if strip(topology) { points.saturating_sub(v - 1) } else { points / v }
}

fn list_topology(v: u32) -> u32 {
    1 << (v - 1)
}

fn output_vertices(q: Words) -> u32 {
    if flag(q, PASS) { width(topology(q)).min(3) } else { q.get(29) }
}

fn topology(q: Words) -> u32 {
    if tess(q) { 1 << q.get(56).min(2) } else { q.get(TOPOLOGY) }
}

fn max_out(q: Words) -> u32 {
    if flag(q, PASS) { output_vertices(q) } else { q.get(30) }
}

fn instances(q: Words) -> u32 {
    if flag(q, PASS) { 1 } else { q.get(31) }
}

fn registers(q: Words) -> u32 {
    if flag(q, PASS) { q.get(33) } else { q.get(32) }
}

fn streams(q: Words) -> u32 {
    if flag(q, PASS) { 1 } else { q.get(STREAMS) }
}

fn stream(q: Words, i: u32) -> u32 {
    if flag(q, PASS) { 0 } else { q.get(STREAMS + 1 + i) }
}

fn stream_slot(q: Words, which: u32) -> u32 {
    for i in 0..streams(q) {
        if stream(q, i) == which {
            return i;
        }
    }
    NONE
}

fn stage(q: Words) -> i32 {
    let t = topology(q);
    let v = width(t);
    if t == 13 {
        return UNSUPPORTED;
    }
    if v == 0 || (if flag(q, PASS) { v > 3 } else { v != q.get(28) })
        || !(1..=3).contains(&output_vertices(q)) || !(1..=1024).contains(&max_out(q))
        || !(1..=32).contains(&instances(q)) || !(1..=32).contains(&registers(q))
        || !(1..=32).contains(&q.get(33)) || !(1..=4).contains(&streams(q))
    {
        return ARG;
    }
    for i in 0..streams(q) {
        let n = stream(q, i);
        if n >= 4 || stream_slot(q, n) != i {
            return ARG;
        }
    }
    for i in 0..q.get(52) {
        let e = entry(q, i);
        if e.get(1) != 0 && stream_slot(q, e.get(0)) == NONE {
            return ARG;
        }
    }
    stream_output(q)
}

// The maximum factors used by patchMost. Fractional odd tops out at 63,
// except for isoline density, which is always partitioned as an integer.
fn patch_max(domain: u32, partition: u32, output: u32, indices: bool) -> u32 {
    let n = 64 - (partition == 2) as u32;
    let points = if domain == 0 {
        64 * (n + 1)
    } else if domain == 2 {
        (n + 1) * (n + 1)
    } else {
        let k = (n - 1) / 2;
        3 * n + 3 * k * (k + 1 - n % 2) + 1 - n % 2
    };
    if !indices || output == 0 { return points; }
    if domain == 0 { return 128 * n; }
    if output == 1 { return 2 * (points - 1); }
    3 * (2 * points - (domain + 2) * n - 2)
}

fn most(q: Words, indices: bool) -> u32 {
    patch_max(q.get(44), q.get(45), q.get(56), indices)
}

fn argument(q: Words, src: Words, i: u32) -> u32 {
    if !flag(q, HOST | GPU) {
        return q.get(3 + i);
    }
    if flag(q, GPU) && q.get(0) == DRAW {
        if i == 0 {
            return if flag(q, BOUND_COUNT) {
                q.get(26)
            } else {
                16384 * width(topology(q))
            };
        }
        if i == 1 {
            return if flag(q, BOUND_INSTANCES) { q.get(27) } else { src.get(1) }.max(1);
        }
    }
    if q.get(0) == DRAW && !flag(q, INDEXED) {
        if i == 3 { return 0; }
        if i == 4 { return src.get(3); }
    }
    src.get(i)
}

fn patch_count(s: Words, q: Words, src: Words) -> u32 {
    if flag(q, GPU) {
        s.get(PATCHES)
    } else {
        (argument(q, src, 0) / q.get(39).max(1)).saturating_mul(argument(q, src, 1))
    }
}

fn capacity(s: Words, q: Words, patches: u32, indices: bool) -> u32 {
    s.get(POINTS + indices as u32).min(patches.saturating_mul(most(q, indices)))
}

fn hull(s: Words, q: Words, src: Words) -> i32 {
    if q.get(HS) == 0 || q.get(DS) == 0 || !(1..=32).contains(&q.get(39))
        || q.get(TOPOLOGY) != 32 + q.get(39) || q.get(44) > 2 || q.get(45) > 3
        || q.get(56) > 3
    {
        return ARG;
    }
    for i in 40..=43 {
        if !(1..=32).contains(&q.get(i)) {
            return ARG;
        }
    }
    let n = patch_count(s, q, src);
    if n == 0 {
        return EMPTY;
    }
    let bytes = 48.max(q.get(39) * q.get(41) * 16)
        .max(q.get(40) * q.get(42) * 16).max(q.get(43) * 16);
    let limit = s.get(STORAGE) & !15;
    if n > limit / bytes.max(1) || n * q.get(39) > 64 * s.get(GROUPS)
        || capacity(s, q, n, false) * 8 > limit || capacity(s, q, n, true) * 4 > limit
        || (flag(q, GPU) && limit < 1536) || limit < 32
        || n > NONE / most(q, true).max(most(q, false)).max(1)
    {
        return LIMIT;
    }
    0
}

// Largest number of repetitions of one instance or list primitive that fits.
// Counts and dispatch dimensions can bind even when the vertex storage fits.
fn fits(s: Words, q: Words, points: u32, prims: u32) -> u32 {
    let inv = prims.saturating_mul(instances(q));
    let vertices = inv.saturating_mul(max_out(q)).saturating_mul(streams(q));
    let list = inv.saturating_mul(max_out(q).saturating_sub(output_vertices(q)).saturating_add(1))
        .saturating_mul(output_vertices(q));
    let bytes = vertices.saturating_mul(16 * q.get(33))
        .max(points.saturating_mul(registers(q) * 16))
        .max(list.saturating_mul(4 * streams(q))).max(inv.saturating_mul(32));
    let grid = points.max(inv).max(if q.get(52) != 0 { list } else { 0 });
    ((s.get(STORAGE) & !15) / bytes.max(1)).min((64 * s.get(GROUPS)) / grid.max(1))
}

fn geometry(s: Words, q: Words, src: Words, r: Words) -> i32 {
    let t = topology(q);
    let v = width(t);
    let mut points = if tess(q) {
        capacity(s, q, patch_count(s, q, src), true)
    } else {
        argument(q, src, 0)
    };
    let mut draws = if tess(q) { 1 } else { argument(q, src, 1) };
    let mut prims = primitives(t, points);
    if prims == 0 || draws == 0 {
        return EMPTY;
    }
    let mut primitive_base = 0;
    let mut instance_base = 0;
    let mut pieces = 1;
    let piece = q.get(15);
    let each = fits(s, q, points, prims);
    if each < draws {
        if tess(q) || flag(q, PASS) {
            return LIMIT;
        }
        if each != 0 {
            pieces = draws.div_ceil(each.max(1));
            if piece >= pieces { return ARG; }
            instance_base = each * piece;
            draws = each.min(draws - instance_base);
        } else {
            let run = fits(s, q, v, 1);
            if strip(t) || run == 0 { return LIMIT; }
            let per = prims.div_ceil(run.max(1));
            if draws > NONE / per.max(1) { return LIMIT; }
            pieces = draws * per;
            if piece >= pieces { return ARG; }
            instance_base = piece / per.max(1);
            primitive_base = (piece % per.max(1)) * run;
            draws = 1;
            prims = run.min(prims - primitive_base);
            points = prims * v;
        }
    }
    if piece >= pieces { return ARG; }
    if r.0 != 0 {
        let vpp = output_vertices(q);
        let inv = prims * draws * instances(q);
        let room = inv * (max_out(q) + 1).saturating_sub(vpp).max(1);
        r.put(6, piece);
        r.put(7, pieces);
        r.put(16, inv);
        r.put(17, prims);
        r.put(18, room);
        r.put(21, vpp);
        r.put(40, points);
        r.put(41, draws);
        r.put(42, r.get(42).wrapping_add(primitive_base * v));
        r.put(44, r.get(44).wrapping_add(instance_base));
        r.put(45, primitive_base);
        r.put(46, instance_base);
    }
    0
}

fn target(q: Words, slot: u32) -> Words {
    q.at(TARGET + 4 * slot)
}

fn counter(s: Words, id: u32, insert: bool) -> u32 {
    if id == 0 { return 0; }
    let first = id.wrapping_mul(2654435761);
    for i in 0..BUCKETS {
        let slot = first.wrapping_add(i) & (BUCKETS - 1);
        let c = s.at(IDS + slot * 3);
        if c.get(0) == 0 {
            if c.get(1) | c.get(2) != 0 { return NONE; }
            if !insert { return 0; }
            let index = s.get(COUNTERS);
            c.put(0, id);
            c.put(1, index);
            c.put(2, id ^ index ^ TAG);
            s.put(COUNTERS, index + 1);
            return index;
        }
        if c.get(0) ^ c.get(1) ^ c.get(2) != TAG
            || c.get(1) < 8 || c.get(1) >= s.get(COUNTERS)
        {
            return NONE;
        }
        if c.get(0) == id { return c.get(1); }
    }
    NONE
}

fn counters(s: Words, q: Words) -> i32 {
    let auto = q.get(0) == AUTO;
    let mut required = s.get(COUNTERS);
    if s.get(STORAGE) < 65536 { return LIMIT; }
    for i in 0..(if auto { 1 } else { 4 }) {
        let b = if auto { vertex(q, 0) } else { target(q, i) };
        if !resource(b) { return ARG; }
        if auto && (b.get(0) == 0 || b.get(3) == 0) { return EMPTY; }
        if b.get(0) == 0 { continue; }
        if q.get(0) == DRAW && (b.get(2) & !3) > s.get(STORAGE) { return LIMIT; }
        for j in 0..i {
            if target(q, j).get(0) == b.get(0) { return ARG; }
        }
        let index = counter(s, b.get(0), false);
        if index == NONE { return STATE; }
        required += (index == 0) as u32;
    }
    if required > 16384 { return LIMIT; }
    0
}

fn index_bytes(q: Words) -> u32 {
    if !flag(q, INDEXED) { 0 } else if q.get(19) == 57 { 2 } else { 4 }
}

fn preflight(s: Words, q: Words, source: Words, bytes: u32, owner: Words) -> i32 {
    let op = q.get(0);
    if !(DRAW..=DECLARE).contains(&op) || q.get(1) >= 1024
        || flag(q, HOST) && flag(q, GPU)
        || op > DISPATCH && flag(q, HOST | GPU)
    {
        return ARG;
    }
    if op == DECLARE { return stream_output(q); }
    if op == STATS { return if s.get(STORAGE) < 65536 { LIMIT } else { 0 }; }
    if s.get(G_DRAW) >= 1 << 19 || s.get(T_DRAW) >= 1 << 19
        || s.get(SERIAL) > LOCAL - 20
    {
        return LIMIT;
    }
    if op == SET || op == AUTO {
        return counters(s, q);
    }
    if flag(q, HOST | GPU) {
        let args = q.at(ARGS);
        let n = if op == DISPATCH { 12 } else { 16 + 4 * flag(q, INDEXED) as u32 };
        let offset = q.get(24);
        if !resource(args) || args.get(0) == 0 || offset & 3 != 0
            || args.get(2) < n || offset > args.get(2) - n
        {
            return ARG;
        }
        if flag(q, GPU) && q.get(25) & 16 == 0 { return UNSUPPORTED; }
        if flag(q, HOST) || (op == DRAW && !tess(q) && q.get(GS) != 0) {
            if bytes < n { return SOURCE; }
        }
    }
    let bound = bindings(s, q, owner.0 != 0);
    if bound != 0 { return bound; }
    if owner.0 != 0 {
        let status = checked_bindings(s, q, owner);
        if status != 0 { return status; }
    }
    if op == DISPATCH {
        if q.get(CS) == 0 { return EMPTY; }
        if !flag(q, GPU) {
            for i in 0..3 {
                let x = argument(q, source, i);
                if x == 0 { return EMPTY; }
                if x > s.get(GROUPS) { return LIMIT; }
            }
        }
        return 0;
    }
    if q.get(VS) == 0 { return EMPTY; }
    if q.get(GS) == 0 && !tess(q) && width(q.get(TOPOLOGY)) == 0 { return ARG; }
    if q.get(GS) == 0 && flag(q, PASS) { return ARG; }
    if flag(q, INDEXED) && (!matches!(q.get(19), 42 | 57)
        || q.get(20) & (index_bytes(q) - 1) != 0 || !storage(s, q.at(INDEX)))
    {
        return ARG;
    }
    if flag(q, INDEXED) && q.get(GS) == 0 && !tess(q)
        && (q.get(INDEX) == 0 || q.get(20) > q.get(18))
    {
        return ARG;
    }
    if tess(q) {
        if flag(q, GPU) && q.get(GS) != 0 { return UNSUPPORTED; }
        let result = hull(s, q, source);
        if result != 0 { return result; }
    }
    if q.get(GS) != 0 {
        let result = stage(q);
        if result != 0 { return result; }
        if s.get(STORAGE) < 128 { return LIMIT; }
        if q.get(52) != 0 {
            let code = counters(s, q);
            if code != 0 { return code; }
        }
        let result = geometry(s, q, source, Words(0));
        if result != 0 { return result; }
    } else if q.get(52) != 0 || q.get(15) != 0 {
        return ARG;
    }
    layout(s, q, Words(0))
}

// GPU calls in roadmap order. The run subcodes through 19 are kept-commands.mjs.
const MAKE: u32 = 1;
const WRITE: u32 = 3;
const RUN: u32 = 5;
const READ: u32 = 7;
const COPY: u32 = 2;
const END: u32 = 5;
const PIPELINE: u32 = 6;
const GROUP: u32 = 10;
const INDEX_BUFFER: u32 = 13;
const BEGIN_COMPUTE: u32 = 20;
const GRID: u32 = 21;
const GRID_INDIRECT: u32 = 22;
const DRAW_INDIRECT: u32 = 23;
const INDEXED_INDIRECT: u32 = 24;

// Program selectors are also the first word of the exact pipeline key.
const COMPUTE: u32 = 1;
const VERTEX_GS: u32 = 2;
const DOMAIN_GS: u32 = 3;
const GEOMETRY: u32 = 4;
const GS_SCAN: u32 = 5;
const LIST: u32 = 6;
const OUT: u32 = 7;
const DONE: u32 = 8;
const SET_FILLED: u32 = 9;
const DRAW_AUTO: u32 = 10;
const T_INDIRECT: u32 = 11;
const VERTEX_HS: u32 = 12;
const HULL: u32 = 13;
const FIXED: u32 = 14;
const SCAN: u32 = 15;

// Local storage names. Bindings always carry the generation, including after growth.
const ZERO: u32 = 1;
const FILLED: u32 = 2;
const G_PARAMS: u32 = 3;
const G_ARGS: u32 = 4;
const LIMITS: u32 = 5;
const G_INPUT: u32 = 6;
const PLACES: u32 = 7;
const STARTS: u32 = 8;
const G_COUNTS: u32 = 9;
const G_OFFSETS: u32 = 10;
const G_LIST: u32 = 11;
const UNBOUND: u32 = 12;
const T_PARAMS: u32 = 16;
const T_ARGS: u32 = 17;
const BLOCK: u32 = 18;
const T_INPUT: u32 = 19;
const CONTROL: u32 = 20;
const CONSTANTS: u32 = 21;
const PATCH: u32 = 22;
const T_COUNTS: u32 = 23;
const T_OFFSETS: u32 = 24;
const DOMAIN: u32 = 25;
const T_LIST: u32 = 26;

fn call(r: Words, code: u32, words: u32) -> Words {
    let at = r.get(2);
    r.put(2, at + words + 2);
    r.put(3, r.get(3) + 1);
    let c = r.at(at);
    c.put(0, code);
    c.put(1, words + 2);
    c.at(2)
}

fn run(r: Words, op: u32, words: u32) -> Words {
    let c = call(r, RUN, words + 1);
    c.put(0, op);
    c.at(1)
}

fn generation(s: Words, name: u32) -> u32 {
    s.get(BUFFERS + 2 * name + 1)
}

fn local(s: Words, dst: Words, name: u32) {
    dst.put(0, LOCAL | name);
    dst.put(1, generation(s, name));
}

fn buffer(s: Words, r: Words, name: u32, bytes: u32) {
    let b = s.at(BUFFERS + 2 * name);
    let uniform = name == G_PARAMS || name == T_PARAMS;
    let args = name == G_ARGS || name == T_ARGS;
    let mut size = b.get(0);
    if size >= bytes && !(uniform && bytes == (if name == G_PARAMS { 1536 } else { 1280 })) {
        return;
    }
    if size < bytes {
        if uniform || name == BLOCK {
            size = (2 * bytes).max(if name == T_PARAMS { 5120 } else { 6144 });
        } else if args {
            size = (2 * bytes).max(4096);
        } else {
            size = bytes.max(256).next_power_of_two();
        }
    }
    let usage = if uniform { 0x48 } else if args { 0x184 } else if name == PLAIN {
        0x108
    } else {
        0x8c | if name == G_LIST { 16 } else if name == BLOCK { 0x140 } else { 0 }
    };
    b.put(0, size);
    b.put(1, r.get(1));
    let c = call(r, MAKE, 5);
    c.put(0, 1);
    local(s, c.at(1), name);
    c.put(3, size);
    c.put(4, usage);
}

fn upload(s: Words, r: Words, name: u32, offset: u32, at: u32, bytes: u32) {
    buffer(s, r, name, offset + bytes);
    let c = call(r, WRITE, 5);
    local(s, c, name);
    c.put(2, offset);
    c.put(3, at);
    c.put(4, bytes);
}

fn read(s: Words, r: Words, name: u32, offset: u32, bytes: u32) {
    let c = call(r, READ, 5);
    local(s, c, name);
    c.put(2, offset);
    c.put(3, bytes);
    c.put(4, r.get(1));
}

fn copy_args(s: Words, q: Words, r: Words, start: u32, name: u32, at: u32, bytes: u32) {
    let c = run(r, COPY, 7);
    c.take(q.at(ARGS), 2);
    c.put(2, q.get(24) + start);
    local(s, c.at(3), name);
    c.put(5, at);
    c.put(6, bytes);
}

fn stride(q: Words, r: Words, slot: u32) -> u32 {
    if r.get(39) & (1 << slot) != 0 { 0 } else { vertex(q, slot).get(3) }
}

fn link(q: Words, r: Words, key: Words, program: u32) {
    key.zero(KEY);
    key.put(0, program);
    if program == COMPUTE {
        key.put(1, q.get(CS));
        for i in 0..q.get(55) {
            let b = binding(q, i);
            if b.get(0) == CS && b.get(2) == 5 {
                let slot = b.get(1) - 288;
                key.put(2 + slot, b.get(9));
                if r.get(BOUND) != 0 && b.get(6) == 2 {
                    let mask = 66 + slot / 32;
                    key.put(mask, key.get(mask) | (1 << (slot & 31)));
                }
            }
        }
    } else if program == VERTEX_GS || program == VERTEX_HS {
        let hull = program == VERTEX_HS;
        key.put(1, q.get(VS));
        key.put(2, q.get(if hull { HS } else { GS }));
        key.put(3, if hull { q.get(39) } else { width(topology(q)) });
        key.put(4, q.get(LAYOUT));
        key.put(5, r.get(22));
        key.put(6, r.get(38));
        for slot in 0..32 {
            if r.get(22) & (1 << slot) != 0 {
                key.put(7 + slot, stride(q, r, slot));
            }
        }
    } else if program == DOMAIN_GS {
        key.put(1, q.get(DS));
        key.put(2, q.get(HS));
        key.put(3, q.get(GS));
        key.put(4, width(topology(q)));
    } else if program == HULL {
        key.put(1, q.get(HS));
    } else if program == LIST {
        key.put(1, streams(q));
        key.put(2, max_out(q));
        key.put(3, output_vertices(q));
    } else if matches!(program, GEOMETRY | OUT | DONE) {
        key.put(1, q.get(GS));
        key.put(2, width(topology(q)));
        if program == GEOMETRY {
            key.put(3, tess(q) as u32 + 2 * flag(q, GPU) as u32);
        }
    }
}

// Probe the whole key, never treating a hash match as a hit. Even on a hit the
// record carries the link inputs and can outlive eviction of this entry.
fn begin(s: Words, q: Words, r: Words, program: u32) {
    let base = r.get(2);
    let key = r.at(base + 4);
    link(q, r, key, program);
    let hash = key.hash(KEY);
    let mut row = Words(0);
    for j in 0..LINKS {
        let slot = (hash.wrapping_add(j)) & (LINKS - 1);
        let candidate = s.at(CACHE + slot * (KEY + 2));
        if j == 0 { row = candidate; }
        if candidate.get(0) == 0 || (candidate.get(1) == hash && candidate.at(2).same(key, KEY)) {
            row = candidate;
            break;
        }
    }
    let hit = row.get(0) != 0 && row.get(1) == hash && row.at(2).same(key, KEY);
    if !hit {
        let serial = s.get(SERIAL) + 1;
        s.put(SERIAL, serial);
        row.put(0, serial);
        row.put(1, hash);
        row.at(2).take(key, KEY);
        r.put(9, r.get(9) + 1);
    }
    let id = row.get(0);
    if !hit {
        let c = call(r, MAKE, 2 + KEY);
        c.put(0, 7);
        c.put(1, id);
    }
    run(r, BEGIN_COMPUTE, 1).put(0, program);
    let c = run(r, PIPELINE, 1 + KEY);
    c.put(0, id);
    c.at(1).take(row.at(2), KEY);
}

fn group(r: Words, index: u32, n: u32) -> Words {
    let c = run(r, GROUP, 2 + n * 8);
    c.put(0, index);
    c.put(1, n);
    c.at(2)
}

fn own(q: Words, r: Words, stage: u32) {
    let mut n = 0;
    if !(stage == GS && flag(q, PASS)) {
        for i in 0..q.get(55) {
            let b = binding(q, i);
            if b.get(0) == stage {
                n += 1 + (r.get(BOUND) != 0 && b.get(2) == 5 && b.get(6) == 2) as u32;
            }
        }
    }
    let mut into = group(r, 0, n);
    if n == 0 { return; }
    for i in 0..q.get(55) {
        let b = binding(q, i);
        if b.get(0) == stage {
            into.take(b.at(1), 4);
            into.at(4).take(b.at(6), 4);
            if r.get(BOUND) != 0 && matches!(b.get(2), 4 | 5) {
                into.put(4, 0);
                if b.get(6) == 1 { into.put(1, 7); }
                if b.get(6) == 2 {
                    into.put(1, 8);
                    into.at(8).take(into, 8);
                    into = into.at(8);
                    into.put(0, b.get(1) + 64);
                    into.put(1, 9);
                    into.put(5, 16);
                }
            }
            into = into.at(8);
        }
    }
}

fn bind(s: Words, g: Words, index: u32, kind: u32, name: u32, at: u32, bytes: u32) {
    let b = g.at(index * 8);
    b.put(0, index);
    b.put(1, kind);
    local(s, b.at(2), name);
    b.put(4, at);
    b.put(5, (bytes.max(16) + 15) & !15);
    b.at(6).zero(2);
}

fn external(s: Words, g: Words, index: u32, resource: Words, write: bool) {
    let size = resource.get(2);
    if resource.get(0) == 0 || (!write && size < 4) {
        bind(s, g, index, 1 + write as u32, if write { UNBOUND + index - 5 } else { ZERO }, 0, 16);
        return;
    }
    let b = g.at(index * 8);
    b.put(0, index);
    b.put(1, 1 + write as u32);
    b.at(2).take(resource, 2);
    b.put(4, 0);
    b.put(5, if write { (size & !3).max(4) } else { (size + 3) & !3 });
    b.at(6).zero(2);
}

fn finish(r: Words, x: u32, y: u32, z: u32) {
    let c = run(r, GRID, 3);
    c.put(0, x);
    c.put(1, y);
    c.put(2, z);
    run(r, END, 0);
}

fn indirect(r: Words, id: u32, rev: u32, at: u32) {
    let c = run(r, GRID_INDIRECT, 3);
    c.put(0, id);
    c.put(1, rev);
    c.put(2, at);
    run(r, END, 0);
}

fn dispatch(s: Words, q: Words, r: Words, src: Words) {
    begin(s, q, r, COMPUTE);
    own(q, r, CS);
    if flag(q, GPU) {
        indirect(r, q.get(21), q.get(22), q.get(24));
    } else {
        finish(r, argument(q, src, 0), argument(q, src, 1), argument(q, src, 2));
    }
}

fn vertex_params(q: Words, r: Words, p: Words, total: u32, per: u32, from_ia: bool) {
    p.put(0, total);
    p.put(1, per);
    p.put(2, if from_ia { index_bytes(q) } else { 0 });
    p.put(3, q.get(20));
    p.at(4).take(r.at(42), 3);
    if !from_ia {
        if flag(q, INDEXED) { p.put(4, 0); }
        return;
    }
    let mut k = 8;
    for slot in 0..32 {
        if r.get(22) & (1 << slot) != 0 {
            p.put(k, vertex(q, slot).get(4));
            p.put(k + 1, stride(q, r, slot));
            k += 4;
        }
    }
}

fn index_binding(s: Words, q: Words, g: Words, at: u32, indexed: bool) {
    if indexed {
        external(s, g, at, q.at(INDEX), false);
    } else {
        bind(s, g, at, 1, ZERO, 0, 16);
    }
}

fn vertex_pass(s: Words, q: Words, r: Words, name: u32, size: u32, params: u32, at: u32) {
    begin(s, q, r, if name == T_INPUT { VERTEX_HS } else { VERTEX_GS });
    own(q, r, VS);
    let count = r.get(22).count_ones();
    let g = group(r, 1, 3 + count);
    index_binding(s, q, g, 0, flag(q, INDEXED));
    bind(s, g, 1, 2, name, 0, size);
    bind(s, g, 2, 3, params, at, 32 + 16 * count.max(1));
    let mut k = 3;
    for slot in 0..32 {
        if r.get(22) & (1 << slot) != 0 {
            external(s, g, k, vertex(q, slot), false);
            k += 1;
        }
    }
}

fn domain_group(s: Words, q: Words, r: Words, g: Words) {
    let count = r.get(10);
    bind(s, g, 0, 1, CONTROL, 0, count * q.get(40) * q.get(42) * 16);
    bind(s, g, 1, 1, CONSTANTS, 0, count * q.get(43) * 16);
    bind(s, g, 2, 1, DOMAIN, 0, r.get(12) * 8);
    bind(s, g, 3, 1, T_LIST, 0, r.get(13) * 4);
    bind(s, g, 4, 1, T_OFFSETS, 0, count * 8);
    bind(s, g, 5, 3, if flag(q, GPU) { BLOCK } else { T_PARAMS }, r.get(47) + 512, 16);
}

fn tess_grid(s: Words, r: Words, count: u32, vertex: bool) {
    if r.get(35) != 0 {
        indirect(r, LOCAL | BLOCK, generation(s, BLOCK),
            r.get(47) + if vertex { 1280 } else { 1296 });
    } else {
        finish(r, count.div_ceil(64), 1, 1);
    }
}

fn tessellate(s: Words, q: Words, r: Words, src: Words) {
    let count = patch_count(s, q, src);
    let points = q.get(39);
    let gpu = flag(q, GPU);
    let per = if gpu { 0 } else { r.get(40) / points.max(1) };
    let p = r.at(T_WORDS);
    let draw = s.get(T_DRAW);
    let uniform = draw * 1280;
    let args = draw * 256;
    let block = s.get(INDIRECTS) * 1536;
    let at = if gpu { block } else { uniform };
    let params = if gpu { BLOCK } else { T_PARAMS };
    r.put(10, count);
    r.put(11, per);
    r.put(12, capacity(s, q, count, false));
    r.put(13, capacity(s, q, count, true));
    r.put(14, most(q, false));
    r.put(15, most(q, true));
    r.put(28, args);
    r.put(30, uniform);
    r.put(35, gpu as u32);
    r.put(47, at);
    vertex_params(q, r, p, count * points, per * points, true);
    p.at(128).take(r.at(10), 4);
    if gpu {
        p.put(192, points);
        p.put(193, flag(q, INDEXED) as u32);
        p.put(194, count);
        p.at(195).take(r.at(14), 2);
        p.at(197).take(r.at(12), 2);
    } else {
        p.put(192, count);
    }
    p.put(256, count);
    p.put(257, 1);
    upload(s, r, T_PARAMS, uniform, T_WORDS, 1280);
    let vertices = count * points * q.get(41) * 16;
    let control = count * q.get(40) * q.get(42) * 16;
    let constants = count * q.get(43) * 16;
    buffer(s, r, T_INPUT, vertices);
    buffer(s, r, CONTROL, control);
    buffer(s, r, CONSTANTS, constants);
    buffer(s, r, PATCH, count * 48);
    buffer(s, r, T_COUNTS, count * 8);
    buffer(s, r, T_OFFSETS, count * 8);
    buffer(s, r, DOMAIN, r.get(12) * 8);
    buffer(s, r, T_LIST, r.get(13) * 4);
    buffer(s, r, T_ARGS, args + 256);
    if gpu {
        buffer(s, r, BLOCK, at + 1536);
        copy_args(s, q, r, 0, BLOCK, at + 1312, 16 + 4 * flag(q, INDEXED) as u32);
        begin(s, q, r, T_INDIRECT);
        let g = group(r, 0, 2);
        bind(s, g, 0, 2, BLOCK, at, 1536);
        bind(s, g, 1, 3, T_PARAMS, uniform, 1280);
        finish(r, 1, 1, 1);
        s.put(INDIRECTS, s.get(INDIRECTS) + 1);
    }
    vertex_pass(s, q, r, T_INPUT, vertices, params, at);
    tess_grid(s, r, count * points, true);
    begin(s, q, r, HULL);
    own(q, r, HS);
    let g = group(r, 1, 5);
    bind(s, g, 0, 1, T_INPUT, 0, vertices);
    bind(s, g, 1, 2, CONTROL, 0, control);
    bind(s, g, 2, 2, CONSTANTS, 0, constants);
    bind(s, g, 3, 2, PATCH, 0, count * 48);
    bind(s, g, 4, 3, params, at + 512, 16);
    tess_grid(s, r, count, false);
    for step in 0..3 {
        if step == 1 {
            begin(s, q, r, SCAN);
            let g = group(r, 0, 5);
            bind(s, g, 0, 1, T_COUNTS, 0, count * 8);
            bind(s, g, 1, 2, T_OFFSETS, 0, count * 8);
            bind(s, g, 2, 2, PATCH, 0, count * 48);
            bind(s, g, 3, 2, T_ARGS, args, 32);
            bind(s, g, 4, 3, params, at + 512, 16);
            finish(r, 1, 1, 1);
        } else {
            begin(s, q, r, FIXED);
            let g = group(r, 0, 6);
            bind(s, g, 0, 1, PATCH, 0, count * 48);
            bind(s, g, 1, 2, T_COUNTS, 0, count * 8);
            bind(s, g, 2, 1, T_OFFSETS, 0, count * 8);
            bind(s, g, 3, 2, DOMAIN, 0, r.get(12) * 8);
            bind(s, g, 4, 2, T_LIST, 0, r.get(13) * 4);
            bind(s, g, 5, 3, params, at + 768 + 128 * step, 16);
            tess_grid(s, r, count, false);
        }
    }
    s.put(T_DRAW, draw + 1);
}

fn filled(s: Words, q: Words, r: Words) {
    let p = r.at(G_WORDS);
    let auto = q.get(0) == AUTO;
    let draw = s.get(G_DRAW);
    let at = draw * 1536;
    let args = draw * 256;
    if auto {
        let v = vertex(q, 0);
        p.put(0, counter(s, v.get(0), true));
        p.at(1).take(v.at(3), 2);
        buffer(s, r, G_ARGS, args + 256);
        r.put(29, args);
    } else {
        let mut any = false;
        for slot in 0..4 {
            let b = target(q, slot);
            let id = counter(s, b.get(0), true);
            if id != 0 && b.get(3) != NONE {
                p.put(4 * slot, id);
                p.put(4 * slot + 1, b.get(3));
                p.put(4 * slot + 2, 1);
                any = true;
            }
        }
        if !any { return; }
    }
    r.put(31, at);
    buffer(s, r, FILLED, 65536);
    buffer(s, r, ZERO, 16);
    upload(s, r, G_PARAMS, at, G_WORDS, 1536);
    begin(s, q, r, if auto { DRAW_AUTO } else { SET_FILLED });
    let g = group(r, 0, 3);
    bind(s, g, 0, 2, FILLED, 0, 65536);
    bind(s, g, 1, 3, G_PARAMS, at, 64);
    bind(s, g, 2, 2, if auto { G_ARGS } else { ZERO }, if auto { args } else { 0 }, 16);
    finish(r, 1, 1, 1);
    s.put(G_DRAW, draw + 1);
    if auto && (q.get(GS) != 0 || tess(q)) {
        r.put(8, r.get(8) | 4);
    }
    let ordinary = q.get(GS) == 0 || (flag(q, PASS) && q.get(RASTER) != NONE);
    if auto && ordinary && !tess(q) && q.get(VS) != 0 && !flag(q, NO_POSITION) {
        r.put(19, q.get(TOPOLOGY));
        draw_indirect(s, r, G_ARGS, args, false);
    }
}

fn draw_indirect(s: Words, r: Words, name: u32, offset: u32, indexed: bool) {
    let c = run(r, if indexed { INDEXED_INDIRECT } else { DRAW_INDIRECT }, 3);
    local(s, c, name);
    c.put(2, offset);
}

fn geometry_passes(s: Words, q: Words, r: Words) {
    let after = tess(q);
    let indexed = !after && flag(q, INDEXED);
    let gpu = flag(q, GPU);
    let draw = s.get(G_DRAW);
    let at = draw * 1536;
    let args = draw * 256;
    let inv = r.get(16);
    let room = r.get(18);
    let total = r.get(40) * r.get(41);
    let places = inv * streams(q) * max_out(q) * q.get(33) * 16;
    let inputs = total * registers(q) * 16;
    let starts = inv * streams(q) * max_out(q) * 4;
    let indices = streams(q) * room * r.get(21) * 4;
    r.put(29, args);
    r.put(31, at);
    let p = r.at(G_WORDS);
    vertex_params(q, r, p, total, r.get(40), !after);
    p.put(128, inv);
    p.put(129, r.get(17));
    p.put(130, topology(q));
    p.put(131, r.get(40));
    p.put(132, if indexed { index_bytes(q) } else { 0 });
    p.put(133, q.get(20));
    p.put(134, if indexed { r.get(42) } else { 0 });
    p.at(135).take(r.at(45), 2);
    p.put(192, inv);
    p.put(193, room);
    p.put(194, r.get(21));
    p.put(256, inv);
    p.put(257, room);
    if q.get(52) != 0 {
        buffer(s, r, FILLED, 65536);
        for slot in 0..4 {
            let b = target(q, slot);
            if b.get(0) != 0 {
                let info = p.at(320 + slot * 4);
                info.put(0, counter(s, b.get(0), true));
                info.put(1, b.get(2) & !3);
                info.put(2, r.get(24 + slot));
                info.put(3, 1);
            } else {
                buffer(s, r, UNBOUND + slot, 16);
            }
        }
        p.put(336, room);
    }
    upload(s, r, G_PARAMS, at, G_WORDS, 1536);
    buffer(s, r, G_ARGS, args + 256);
    buffer(s, r, G_INPUT, inputs);
    buffer(s, r, PLACES, places);
    buffer(s, r, STARTS, starts);
    buffer(s, r, G_COUNTS, inv * 32);
    buffer(s, r, G_OFFSETS, inv * 16);
    buffer(s, r, G_LIST, indices);
    if gpu {
        buffer(s, r, LIMITS, 16);
        copy_args(s, q, r, 0, LIMITS, 0, 4);
        copy_args(s, q, r, 4, LIMITS, 4, 4);
        if !flag(q, BOUND_COUNT) { r.put(8, r.get(8) | 1); }
    }
    if after {
        begin(s, q, r, DOMAIN_GS);
        own(q, r, DS);
        let g = group(r, 1, 8);
        domain_group(s, q, r, g);
        bind(s, g, 6, 2, G_INPUT, 0, inputs);
        bind(s, g, 7, 1, T_ARGS, r.get(28), 16);
    } else {
        vertex_pass(s, q, r, G_INPUT, inputs, G_PARAMS, at);
    }
    finish(r, total.div_ceil(64), 1, 1);
    begin(s, q, r, GEOMETRY);
    own(q, r, GS);
    let g = group(r, 1, 6 + (after || gpu) as u32);
    bind(s, g, 0, 1, G_INPUT, 0, inputs);
    index_binding(s, q, g, 1, indexed);
    bind(s, g, 2, 2, PLACES, 0, places);
    bind(s, g, 3, 2, STARTS, 0, starts);
    bind(s, g, 4, 2, G_COUNTS, 0, inv * 32);
    bind(s, g, 5, 3, G_PARAMS, at + 512, 48);
    if after || gpu {
        bind(s, g, 6, 1, if after { T_ARGS } else { LIMITS }, r.get(28), 16);
    }
    finish(r, inv.div_ceil(64), 1, 1);
    begin(s, q, r, GS_SCAN);
    let g = group(r, 0, 4);
    bind(s, g, 0, 1, G_COUNTS, 0, inv * 32);
    bind(s, g, 1, 2, G_OFFSETS, 0, inv * 16);
    bind(s, g, 2, 2, G_ARGS, args, 128);
    bind(s, g, 3, 3, G_PARAMS, at + 768, 16);
    finish(r, 1, 1, 1);
    begin(s, q, r, LIST);
    let g = group(r, 0, 5);
    bind(s, g, 0, 1, STARTS, 0, starts);
    bind(s, g, 1, 1, G_COUNTS, 0, inv * 32);
    bind(s, g, 2, 1, G_OFFSETS, 0, inv * 16);
    bind(s, g, 3, 2, G_LIST, 0, indices);
    bind(s, g, 4, 3, G_PARAMS, at + 1024, 16);
    finish(r, inv.div_ceil(64), 1, 1);
    if q.get(52) != 0 {
        for program in OUT..=DONE {
            begin(s, q, r, program);
            let g = group(r, 0, 9);
            bind(s, g, 0, 1, PLACES, 0, places);
            bind(s, g, 1, 1, G_LIST, 0, indices);
            bind(s, g, 2, 1, G_ARGS, args, 128);
            bind(s, g, 3, 2, FILLED, 0, 65536);
            bind(s, g, 4, 3, G_PARAMS, at + 1280, 80);
            for slot in 0..4 {
                external(s, g, 5 + slot, target(q, slot), true);
            }
            finish(r, if program == OUT { (room * r.get(21)).div_ceil(64) } else { 1 }, 1, 1);
        }
    }
    s.put(G_DRAW, draw + 1);
    let slot = stream_slot(q, q.get(RASTER));
    if flag(q, PASS) || slot == NONE || flag(q, NO_POSITION) { return; }
    r.put(19, list_topology(r.get(21)));
    r.put(20, q.get(RASTER));
    bind(s, group(r, 2, 1), 0, 1, PLACES, 0, places);
    let index = run(r, INDEX_BUFFER, 4);
    local(s, index, G_LIST);
    index.put(2, 42);
    index.put(3, 0);
    draw_indirect(s, r, G_ARGS, args + slot * 32, true);
}

const PLAIN: u32 = 27;

fn ordinary(s: Words, q: Words, r: Words) {
    let indexed = flag(q, INDEXED);
    r.put(19, q.get(TOPOLOGY));
    if flag(q, GPU) {
        let first = if indexed { 16 } else { 12 };
        buffer(s, r, PLAIN, 20);
        copy_args(s, q, r, 0, PLAIN, 0, first + 4);
        let c = run(r, COPY, 7);
        local(s, c, ZERO);
        c.put(2, 0);
        local(s, c.at(3), PLAIN);
        c.put(5, first);
        c.put(6, 4);
    }
    if indexed {
        let c = run(r, INDEX_BUFFER, 4);
        c.take(q.at(INDEX), 2);
        c.at(2).take(q.at(19), 2);
    }
    if flag(q, GPU) {
        draw_indirect(s, r, PLAIN, 0, indexed);
    } else if indexed {
        run(r, 15, 5).take(r.at(40), 5);
    } else {
        let c = run(r, 14, 4);
        c.take(r.at(40), 3);
        c.put(3, r.get(44));
    }
}

// The fixed commands need at most 3526 words including all cache misses (see README).
// Each own binding contributes eight words once, separately from the request copy.
fn reserve(q: Words) -> u32 {
    let extra = if q.get(0) == DECLARE { 0 } else { 4096 + q.get(55) * 8 };
    PREFIX + request_size(q) + 20 * q.get(52) + 4 * q.get(54) + extra
}

fn shape(q: Words, n: u32) -> i32 {
    if n < HEADER * 4 { return INPUT; }
    for i in 51..=55 {
        if q.get(i) > MAX_ROWS { return LIMIT; }
    }
    if n < request_size(q) * 4 { return INPUT; }
    0
}

#[no_mangle]
pub extern "C" fn required(word: u32, lo: u32, hi: u32, bytes: u32) -> u32 {
    let s = state(word);
    let at = address(lo, hi);
    let q = Words(at as usize);
    if s.0 == 0 || !available(s, at, bytes) || shape(q, bytes) != 0 { return 0; }
    4 * reserve(q)
}

#[no_mangle]
pub extern "C" fn record(
    word: u32, lo: u32, hi: u32, bytes: u32, src_lo: u32, src_hi: u32, src_bytes: u32,
    dst_lo: u32, dst_hi: u32, dst_bytes: u32,
) -> i32 {
    record_inner(word, 0, lo, hi, bytes, src_lo, src_hi, src_bytes, dst_lo, dst_hi, dst_bytes)
}

#[no_mangle]
pub extern "C" fn record_bound(
    word: u32, resources: u32, lo: u32, hi: u32, bytes: u32,
    src_lo: u32, src_hi: u32, src_bytes: u32, dst_lo: u32, dst_hi: u32, dst_bytes: u32,
) -> i32 {
    if resources == 0 { return STATE; }
    record_inner(word, resources, lo, hi, bytes, src_lo, src_hi, src_bytes,
        dst_lo, dst_hi, dst_bytes)
}

fn record_inner(
    word: u32, resources: u32, lo: u32, hi: u32, bytes: u32,
    src_lo: u32, src_hi: u32, src_bytes: u32, dst_lo: u32, dst_hi: u32, dst_bytes: u32,
) -> i32 {
    let s = state(word);
    if s.0 == 0 { return STATE; }
    let input = address(lo, hi);
    let src = address(src_lo, src_hi);
    let dst = address(dst_lo, dst_hi);
    if !available(s, input, bytes) || !available(s, src, src_bytes)
        || !available(s, dst, dst_bytes) || overlap(input, bytes, dst, dst_bytes)
        || overlap(src, src_bytes, dst, dst_bytes) || overlap(input, bytes, src, src_bytes)
    {
        return INVALID;
    }
    let q = Words(input as usize);
    let source = Words(src as usize);
    let r = Words(dst as usize);
    let owner = Words((resources as u64 * 4) as usize);
    if resources != 0 {
        if s.get(CPU) == 0 || !resource_owner(s, resources) { return STATE; }
        if !outside(owner, input, bytes) || !outside(owner, src, src_bytes)
            || !outside(owner, dst, dst_bytes) { return INVALID; }
    }
    let status = shape(q, bytes);
    if status != 0 { return status; }
    if resources != 0 && !matches!(q.get(0), DRAW | DISPATCH) { return ARG; }
    let status = preflight(s, q, source, src_bytes, owner);
    if status != 0 { return status; }
    let extra = if resources != 0 { q.get(55) * 56 + 8 } else { 0 };
    let needed = (reserve(q) + extra) * 4;
    if resources != 0 && dst_bytes == 0 { return needed as i32; }
    if dst_bytes < needed { return OUTPUT; }
    if s.get(LIVE) == MAX_PINS { return BUSY; }
    if s.get(GENERATION) == LOCAL - 1 { return LIMIT; }

    let serial = s.get(GENERATION) + 1;
    let n = request_size(q);
    r.zero(PREFIX);
    r.put(0, TAG);
    r.put(1, serial);
    r.put(5, n);
    r.put(20, NONE);
    r.at(32).take(s.at(POINTS), 3);
    r.at(PREFIX).take(q, n);
    if flag(q, HOST) || (flag(q, GPU) && q.get(0) == DRAW && q.get(GS) != 0) {
        let args = if q.get(0) == DISPATCH { 3 } else { 4 + flag(q, INDEXED) as u32 };
        r.at(48).take(source, args);
    }
    if q.get(0) == DECLARE || q.get(0) == DRAW {
        map_output(q, r, r.at(PREFIX + n));
    }
    r.put(37, PREFIX + n + 5 * r.get(23));
    if q.get(0) == DRAW {
        layout(s, q, r);
    }
    let start = r.get(37) + 4 * r.get(36);
    r.put(4, start);
    r.put(2, start);
    if resources != 0 {
        s.put(RESOURCES, resources);
        r.put(BOUND, 1);
        prepare_bindings(s, q, owner, r);
    }
    let op = q.get(0);
    if op == DRAW {
        if !flag(q, GPU) || (!tess(q) && q.get(GS) != 0) {
            for i in 0..5 { r.put(40 + i, argument(q, source, i)); }
        } else {
            r.at(40).take(q.at(3), 5);
        }
        buffer(s, r, ZERO, 16);
        if tess(q) { tessellate(s, q, r, source); }
        if q.get(GS) != 0 {
            geometry(s, q, source, r);
            geometry_passes(s, q, r);
        }
        if q.get(GS) == 0 || (flag(q, PASS) && q.get(RASTER) != NONE) {
            if !flag(q, NO_POSITION) {
                if tess(q) {
                    r.put(19, topology(q));
                    if resources != 0 && q.get(55) != 0 { own(q, r, DS); }
                    domain_group(s, q, r, group(r, 2, 6));
                    draw_indirect(s, r, T_ARGS, r.get(28), false);
                } else {
                    if resources != 0 && q.get(55) != 0 { own(q, r, VS); }
                    ordinary(s, q, r);
                }
            }
        }
        if tess(q) {
            read(s, r, T_ARGS, r.get(28) + 16, 8);
            if flag(q, GPU) { read(s, r, BLOCK, r.get(47) + 1344, 4); }
        }
    } else if op == DISPATCH {
        dispatch(s, q, r, source);
        if resources != 0 { sync_images(q, owner, r, true); }
    } else if op == SET || op == AUTO {
        filled(s, q, r);
    } else if op == STATS {
        buffer(s, r, FILLED, 65536);
        read(s, r, FILLED, 0, 32);
    }
    let p = pin(s, s.get(LIVE));
    p.put(0, dst_lo);
    p.put(1, dst_hi);
    p.put(2, r.get(2) * 4);
    p.put(3, serial);
    p.put(4, r.get(3));
    p.put(5, r.hash(r.get(2)));
    s.put(GENERATION, serial);
    s.put(LIVE, s.get(LIVE) + 1);
    seal(s);
    0
}

// Helpers consuming a record run on its owner's thread before acknowledgement.
// Neither the request nor its source address is consulted again.
fn pinned(s: Words, serial: u32) -> Words {
    for i in 0..s.get(LIVE) {
        let p = pin(s, i);
        if p.get(3) == serial {
            let r = Words(address(p.get(0), p.get(1)) as usize);
            if r.hash(p.get(2) / 4) == p.get(5) { return r; }
        }
    }
    Words(0)
}

fn names(q: Words, id: u32, revision: u32) -> bool {
    let pair = address(id, revision);
    for i in 0..38 {
        let b = fixed_buffer(q, i);
        if address(b.get(0), b.get(1)) == pair { return true; }
    }
    for i in 0..q.get(55) {
        let b = binding(q, i);
        if address(b.get(3), b.get(4)) == pair { return true; }
    }
    false
}

// Count records, not binding slots. A resource can be read by several stages.
#[no_mangle]
pub extern "C" fn held(word: u32, id: u32, revision: u32) -> i32 {
    let s = state(word);
    if s.0 == 0 { return STATE; }
    if id == 0 || id >= LOCAL || revision == 0 { return ARG; }
    let mut count = 0;
    for i in 0..s.get(LIVE) {
        let r = pinned(s, pin(s, i).get(3));
        if r.0 == 0 { return STATE; }
        count += names(r.at(PREFIX), id, revision) as i32;
    }
    count
}

fn indirect_block(r: Words, a: Words, n: u32, dst: Words, bytes: u32) -> i32 {
    if r.get(35) == 0 { return ARG; }
    let given = r.at(T_WORDS);
    let vertices = given.get(192);
    let indexed = given.get(193);
    if n < 16 + indexed * 4 { return SOURCE; }
    if bytes < 1536 { return OUTPUT; }
    let per = a.get(0) / vertices.max(1);
    let asked = per.saturating_mul(a.get(1));
    let count = asked.min(given.get(194));
    dst.at(328).take(a, 4 + indexed);
    dst.at(8).take(given.at(8), 120);
    dst.put(0, count * vertices);
    dst.put(1, per * vertices);
    dst.at(2).take(given.at(2), 2);
    dst.put(4, a.get(2));
    dst.put(5, if indexed != 0 { a.get(3) } else { 0 });
    dst.put(6, a.get(3 + indexed));
    dst.put(7, 0);
    dst.put(128, count);
    dst.put(129, per);
    dst.put(130, given.get(197).min(count * given.get(195)));
    dst.put(131, given.get(198).min(count * given.get(196)));
    dst.put(192, count);
    dst.put(193, 0);
    dst.put(256, count);
    dst.put(257, 1);
    dst.put(320, (count * vertices).div_ceil(64));
    dst.put(321, 1);
    dst.put(322, 1);
    dst.put(324, count.div_ceil(64));
    dst.put(325, 1);
    dst.put(326, 1);
    dst.put(336, asked);
    0
}

// Size only. The existing tessellator owns the edge coefficients and all emission.
// Quantize to 16.16 before deciding which fractional ring is needed.
fn segments(x: f32, partition: u32, inside: bool, raise: bool) -> u32 {
    let low = if partition == 3 { 2.0 } else { 1.0 };
    let high = if partition == 2 { 63.0 } else { 64.0 };
    let v = if x > low { x.min(high) } else { low };
    if partition < 2 {
        let floor = v as u32;
        return floor + (v > floor as f32) as u32;
    }
    let scaled = v * 65536.0;
    let floor = scaled as u32;
    let tail = scaled - floor as f32;
    let fixed = floor + (tail > 0.5 || (tail == 0.5 && floor & 1 != 0)) as u32;
    let odd = (partition == 2) as u32;
    let raised = fixed.max(65536 + (raise && inside) as u32);
    2 * (raised + odd * 65536).div_ceil(131072) - odd
}

fn counts(p: Words) -> u64 {
    let domain = p.get(0);
    let partition = p.get(1);
    let output = p.get(2);
    let a = f32::from_bits(p.get(4));
    let b = f32::from_bits(p.get(5));
    let c = if domain > 0 { f32::from_bits(p.get(6)) } else { 1.0 };
    let d = if domain == 2 { f32::from_bits(p.get(7)) } else { 1.0 };
    if !(a > 0.0 && b > 0.0 && c > 0.0 && d > 0.0) { return 0; }
    let j = segments(b, partition, false, false);
    if domain == 0 {
        let lines = segments(a, 0, false, false);
        let points = lines * (j + 1);
        let indices = if output == 0 { points } else { 2 * lines * j };
        return address(points, indices);
    }
    let border = segments(a, partition, false, false) + j
        + segments(c, partition, false, false)
        + if domain == 2 { segments(d, partition, false, false) } else { 0 };
    let x = f32::from_bits(p.get(6 + domain));
    let y = if domain == 2 { f32::from_bits(p.get(9)) } else { x };
    let raise = partition == 2 && (border != 2 + domain
        || domain == 2 && (x > 1.0 + 0.5 / 65536.0 || y > 1.0 + 0.5 / 65536.0));
    let u = segments(x, partition, true, raise);
    let v = segments(y, partition, true, raise);
    let points = if border == domain + 2 && u == 1 && v == 1 {
        border
    } else if domain == 2 {
        border + (u.max(2) - 1) * (v.max(2) - 1)
    } else {
        let k = (u.max(2) - 1) / 2;
        let odd = u.max(2) & 1;
        border + 3 * k * (k + 1 - odd) + 1 - odd
    };
    let indices = if output == 0 { points } else if output == 1 { 2 * (points - 1) }
        else { 3 * (2 * points - border - 2) };
    address(points, indices)
}

// Offsets include the culled suffix. The first four factors there are zeroed
// in the snapshot, so the writing pass can run unconditionally on every row.
fn subdivide(r: Words, patches: Words, n: u32, dst: Words, bytes: u32, count: u32) -> i32 {
    if r.get(10) == 0 || count > r.get(10) || (r.get(35) == 0 && count != r.get(10)) {
        return ARG;
    }
    if n < count * 48 { return SOURCE; }
    if bytes < 32 + 64 * count { return OUTPUT; }
    let q = r.at(PREFIX);
    for i in 0..count {
        let p = patches.at(i * 12);
        if p.get(0) != q.get(44) || p.get(1) != q.get(45) || p.get(2) != q.get(56) {
            return ARG;
        }
    }
    let mut points = 0;
    let mut indices = 0;
    let mut drawn = 0;
    for i in 0..count {
        let p = patches.at(i * 12);
        let job = dst.at(8 + i * 16);
        let pair = counts(p);
        job.take(p, 12);
        job.put(12, pair as u32);
        job.put(13, (pair >> 32) as u32);
        job.put(14, points);
        job.put(15, indices);
        points += pair as u32;
        indices += (pair >> 32) as u32;
        if points > r.get(12) || indices > r.get(13) {
            job.at(4).zero(4);
        } else {
            drawn = indices;
        }
    }
    dst.put(0, drawn);
    dst.put(1, 1);
    dst.at(2).zero(2);
    dst.put(4, points);
    dst.put(5, indices);
    0
}

fn index_at(q: Words, r: Words, src: Words, i: u32) -> u32 {
    let step = index_bytes(q);
    let first = r.get(42).wrapping_add(i);
    if step == 0 { return first; }
    let off = q.get(20).wrapping_add(first.wrapping_mul(step));
    if off >= q.get(18) || step > q.get(18) - off { return 0; }
    let a = src.0 + off as usize;
    if step == 2 {
        unsafe { read_unaligned(a as *const u16) as u32 }
    } else {
        unsafe { read_unaligned(a as *const u32) }
    }
}

// One row per invocation, retaining holes so primitive IDs still index the GS counts.
fn assemble(r: Words, src: Words, n: u32, dst: Words, bytes: u32, limit: u32, draws: u32) -> i32 {
    if r.get(16) == 0 { return ARG; }
    let q = r.at(PREFIX);
    let t = topology(q);
    let v = width(t);
    let indexed = !tess(q) && flag(q, INDEXED);
    if indexed && n < q.get(18) { return SOURCE; }
    if bytes < r.get(16) * 40 { return OUTPUT; }
    let cut = if index_bytes(q) == 2 { 65535 } else { NONE };
    let held = primitives(t, limit);
    let mut at = dst;
    for draw in 0..r.get(41) {
        let mut start = 0;
        for prim in 0..r.get(17) {
            let first = if strip(t) { prim } else { prim * v };
            if indexed && strip(t) && prim != 0 && index_at(q, r, src, prim - 1) == cut {
                start = prim;
            }
            let swap = t == 5 && (prim - start) & 1 != 0;
            let mut active = (!flag(q, GPU) && !tess(q) || prim + r.get(45) < held)
                && (!flag(q, GPU) || draw + r.get(46) < draws);
            for j in 0..v {
                let pos = first + j;
                if indexed && strip(t) && index_at(q, r, src, pos) == cut {
                    active = false;
                }
            }
            for instance in 0..instances(q) {
                at.zero(10);
                at.put(0, active as u32);
                at.put(1, prim + r.get(45));
                at.put(2, draw + r.get(46));
                at.put(3, instance);
                if active {
                    for j in 0..v {
                        let pos = first + if swap && j < 2 { 1 - j } else { j };
                        let vertex = if tess(q) { pos } else {
                            index_at(q, r, src, pos)
                                .wrapping_add(if indexed { r.get(43) } else { 0 })
                        };
                        at.put(4 + j, vertex);
                    }
                }
                at = at.at(10);
            }
        }
    }
    0
}

// The starts array follows the eight count words per invocation. Verify counts
// against the strip boundaries before letting any list write into the next one.
fn lists(r: Words, src: Words, n: u32, dst: Words, bytes: u32) -> i32 {
    let inv = r.get(16);
    if inv == 0 { return ARG; }
    let q = r.at(PREFIX);
    let streams = streams(q);
    let max = max_out(q);
    let v = r.get(21);
    let room = r.get(18);
    if n < inv * (8 + streams * max) * 4 { return SOURCE; }
    if bytes < 128 + inv * 16 + streams * room * v * 4 { return OUTPUT; }
    let starts = src.at(inv * 8);
    for writing in 0..2 {
        for slot in 0..4 {
            let mut total = 0;
            for i in 0..inv {
                let row = src.at(i * 8);
                let emitted = row.get(4 + slot);
                if emitted > max || (slot >= streams && emitted != 0) { return ARG; }
                if writing != 0 { dst.put(32 + 4 * i + slot, total); }
                let base = (i * streams + slot) * max;
                let before = total;
                let mut strip = 0;
                for j in 0..emitted {
                    let at = base + j;
                    if starts.get(at) == 1 { strip = 0; }
                    strip += 1;
                    if strip < v { continue; }
                    if writing != 0 {
                        let out = dst.at(32 + inv * 4 + (slot * room + total) * v);
                        let odd = v == 3 && (strip - v) & 1 != 0;
                        for k in 0..v {
                            out.put(k, at + 1 - v + if odd && k < 2 { 1 - k } else { k });
                        }
                    }
                    total += 1;
                }
                if total - before != row.get(slot) { return ARG; }
            }
            if writing != 0 {
                let args = dst.at(8 * slot);
                args.put(0, total.min(room) * v);
                args.put(1, 1);
                args.put(2, slot * room * v);
                args.at(3).zero(2);
                args.put(5, total);
            }
        }
    }
    0
}

#[no_mangle]
pub extern "C" fn resolve(
    word: u32, serial: u32, op: u32, a: u32, b: u32,
    lo: u32, hi: u32, n: u32, dst_lo: u32, dst_hi: u32, bytes: u32,
) -> i32 {
    let s = state(word);
    if s.0 == 0 { return STATE; }
    let input = address(lo, hi);
    let output = address(dst_lo, dst_hi);
    if !available(s, input, n) || !available(s, output, bytes) || overlap(input, n, output, bytes) {
        return INVALID;
    }
    let r = pinned(s, serial);
    if r.0 == 0 { return STALE; }
    let src = Words(input as usize);
    let dst = Words(output as usize);
    if op == 1 { return indirect_block(r, src, n, dst, bytes); }
    if op == 2 { return subdivide(r, src, n, dst, bytes, a); }
    if op == 3 { return assemble(r, src, n, dst, bytes, a, b); }
    if op == 4 { return lists(r, src, n, dst, bytes); }
    if op == 6 { return stream_out(r, src, n, dst, bytes); }
    if op == 5 && r.get(PREFIX) == AUTO {
        if n < 4 { return SOURCE; }
        if bytes < 16 { return OUTPUT; }
        let p = r.at(G_WORDS);
        dst.put(0, src.get(0).saturating_sub(p.get(2)) / p.get(1).max(1));
        dst.put(1, 1);
        dst.at(2).zero(2);
        return 0;
    }
    UNSUPPORTED
}

fn slot_stream(r: Words, slot: u32) -> u32 {
    let writes = r.at(PREFIX + r.get(5));
    for i in 0..r.get(23) {
        if writes.get(i * 5) == slot { return writes.get(i * 5 + 1); }
    }
    NONE
}

fn fit(r: Words, dst: Words, stream: u32, total: u32) -> u32 {
    let mut count = total.min(r.get(18));
    let mut any = false;
    for slot in 0..4 {
        let p = r.at(G_WORDS + 320 + slot * 4);
        if p.get(3) != 0 && slot_stream(r, slot) == stream {
            let left = p.get(1).saturating_sub(dst.get(8 + slot));
            count = count.min(left / (p.get(2) * r.get(21)).max(1));
            any = true;
        }
    }
    if any { count } else { 0 }
}

// The destination holds the prior statistics, the four filled sizes and each
// target's prior contents. In particular a declaration gap preserves its bytes.
fn stream_out(r: Words, src: Words, n: u32, dst: Words, bytes: u32) -> i32 {
    if r.get(16) == 0 || r.get(23) == 0 { return ARG; }
    let q = r.at(PREFIX);
    let list = src.at(32);
    let vpp = r.get(21);
    let per = r.get(18) * vpp;
    let places = r.get(16) * streams(q) * max_out(q);
    let stride = q.get(33) * 4;
    let values = list.at(per * streams(q));
    if n < 128 + (per * streams(q) + places * stride) * 4 { return SOURCE; }
    let mut needed = 48;
    for slot in 0..4 { needed += target(q, slot).get(2) & !3; }
    if bytes < needed { return OUTPUT; }
    for i in 0..streams(q) {
        let count = fit(r, dst, stream(q, i), src.get(8 * i + 5));
        for j in 0..count * vpp {
            if list.get(per * i + j) >= places { return ARG; }
        }
    }
    let writes = r.at(PREFIX + r.get(5));
    for i in 0..streams(q) {
        let which = stream(q, i);
        let total = src.get(8 * i + 5);
        let count = fit(r, dst, which, total);
        let mut base = dst.at(12);
        let mut declared = false;
        for slot in 0..4 {
            let size = target(q, slot).get(2) & !3;
            if slot_stream(r, slot) == which {
                declared = true;
                if target(q, slot).get(0) != 0 {
                    let filled = size.min(dst.get(8 + slot));
                    let step = r.get(24 + slot);
                    for k in 0..r.get(23) {
                        let w = writes.at(k * 5);
                        if w.get(0) != slot { continue; }
                        for j in 0..count * vpp {
                            let index = list.get(per * i + j);
                            let value = values.get(index * stride + 4 * w.get(2) + w.get(3));
                            base.put((filled + j * step) / 4 + w.get(4), value);
                        }
                    }
                    dst.put(8 + slot, filled + count * vpp * step);
                }
            }
            base = base.at(size / 4);
        }
        if declared {
            let k = which * 2;
            dst.put(k, dst.get(k).wrapping_add(count));
            dst.put(k + 1, dst.get(k + 1).wrapping_add(total));
        }
    }
    0
}

// A CPU batch replaces the three fixed dispatches in an unpublished draw.
// Its uploads are ordered copies inside run. Queue writes to shared scratch
// would let a later draw overwrite these bytes before this one used them.
const STAGE_BYTES: u32 = 25;
const CPU_ARGS: u32 = 28;
const CPU_BATCH: u32 = 53;
const XY: u32 = 54;
const LIST_AT: u32 = 55;
const OFFSETS_AT: u32 = 56;
const ARG_AT: u32 = 57;
const KEPT: u32 = 58;

fn staged(r: Words, id: u32, rev: u32, at: u32, bytes: u32) {
    if bytes == 0 { return; }
    let c = run(r, STAGE_BYTES, 5);
    c.put(0, id);
    c.put(1, rev);
    c.put(2, 0);
    c.put(3, at);
    c.put(4, bytes);
}

// Read the backing pairs of this draw, even when subsequent draws have
// already grown the owner's scratch buffers or started a new frame.
fn cpu_uploads(dst: Words, g: Words) {
    let c = call(dst, MAKE, 5);
    c.put(0, 1);
    c.put(1, LOCAL | CPU_ARGS);
    c.put(2, dst.get(1));
    c.put(3, 256);
    c.put(4, 0x18c);
    staged(dst, LOCAL | CPU_ARGS, dst.get(1), dst.get(ARG_AT), 24);
    staged(dst, g.get(18), g.get(19), dst.get(OFFSETS_AT), (dst.get(CPU_BATCH) - 1) * 8);
    staged(dst, g.get(26), g.get(27), dst.get(XY), dst.get(KEPT) * 8);
    staged(dst, g.get(34), g.get(35), dst.get(LIST_AT), dst.get(dst.get(ARG_AT)) * 4);
}

fn redirect_args(c: Words, serial: u32) {
    if c.get(0) == READ && c.get(2) == LOCAL | T_ARGS {
        c.put(2, LOCAL | CPU_ARGS);
        c.put(3, serial);
        c.put(4, 16);
    } else if c.get(0) == RUN && c.get(2) == DRAW_INDIRECT && c.get(3) == LOCAL | T_ARGS {
        c.put(3, LOCAL | CPU_ARGS);
        c.put(4, serial);
        c.put(5, 0);
    } else if c.get(0) == RUN && c.get(2) == GROUP {
        for j in 0..c.get(4) {
            let b = c.at(5 + j * 8);
            if b.get(2) == LOCAL | T_ARGS {
                b.put(2, LOCAL | CPU_ARGS);
                b.put(3, serial);
                b.put(4, 0);
            }
        }
    }
}

// Make commands survive even for skipped dispatches. A later cache hit can
// depend on them. Only the first fixed group supplies the three scratch pairs.
fn cpu_commands(r: Words, dst: Words, count: u32, points: u32, indices: u32) -> u32 {
    let mut at = r.get(4);
    let mut skip = false;
    let mut replaced = 0;
    let mut words = 7 + 8 * (1 + (count != 0) as u32 + (points != 0) as u32
        + (indices != 0) as u32);
    while at < r.get(2) {
        let c = r.at(at);
        let n = c.get(1);
        if n < 3 || n > r.get(2) - at { return 0; }
        if c.get(0) == RUN && c.get(2) == BEGIN_COMPUTE && matches!(c.get(3), FIXED | SCAN) {
            skip = true;
        }
        if skip {
            if c.get(2) == GROUP && replaced == 0 {
                if n != 53 || c.get(4) != 6 { return 0; }
                let g = c.at(5);
                if g.get(18) != LOCAL | T_OFFSETS || g.get(26) != LOCAL | DOMAIN
                    || g.get(34) != LOCAL | T_LIST
                {
                    return 0;
                }
                if dst.0 != 0 { cpu_uploads(dst, g); }
            }
            if c.get(2) == END {
                replaced += 1;
                skip = false;
            }
        } else {
            words += n;
            if dst.0 != 0 {
                let out = dst.at(dst.get(2));
                out.take(c, n);
                redirect_args(out, r.get(1));
                dst.put(2, dst.get(2) + n);
                dst.put(3, dst.get(3) + 1);
            }
        }
        at += n;
    }
    if replaced == 3 && !skip { words } else { 0 }
}

fn patch_call(cpu: u32, p: Words, xy: u64, xy_bytes: u32, list: u64, list_bytes: u32) -> i32 {
    let factors = p.at(4).0 as u64;
    let domain = p.get(0);
    unsafe {
        emit_patch(cpu, domain, p.get(1), p.get(2),
            factors as u32, (factors >> 32) as u32, (domain + 1) * 8,
            xy as u32, (xy >> 32) as u32, xy_bytes,
            list as u32, (list >> 32) as u32, list_bytes)
    }
}

// Validate the optional resident scan against the original hull rows. In
// particular its erased suffix alone cannot establish the demand for growth.
fn job_matches(job: Words, p: Words, pair: u64, points: u32, indices: u32, fits: bool) -> bool {
    if address(job.get(12), job.get(13)) != pair || job.get(14) != points
        || job.get(15) != indices
    {
        return false;
    }
    for k in 0..12 {
        let expected = if !fits && (4..8).contains(&k) { 0 } else { p.get(k) };
        if job.get(k) != expected { return false; }
    }
    true
}

#[no_mangle]
pub extern "C" fn cpu_batch(
    word: u32, serial: u32, count: u32, phase: u32,
    lo: u32, hi: u32, n: u32, job_lo: u32, job_hi: u32, job_bytes: u32,
    out_lo: u32, out_hi: u32, bytes: u32,
) -> i32 {
    let s = state(word);
    if s.0 == 0 || s.get(CPU) == 0 { return STATE; }
    let r = pinned(s, serial);
    if r.0 == 0 || r.get(CPU_BATCH) != 0 { return STALE; }
    let input = address(lo, hi);
    let scan = address(job_lo, job_hi);
    let output = address(out_lo, out_hi);
    if !available(s, input, n) || !available(s, scan, job_bytes) || !available(s, output, bytes)
        || overlap(input, n, scan, job_bytes) || overlap(input, n, output, bytes)
        || overlap(scan, job_bytes, output, bytes)
    {
        return INVALID;
    }
    if phase > 1 || r.get(10) == 0 || count > r.get(10) || r.get(35) == 0 && count != r.get(10) {
        return ARG;
    }
    if n < count * 48 { return SOURCE; }
    let supplied = scan != 0 || job_bytes != 0;
    if supplied && job_bytes < 32 + 64 * count { return INPUT; }
    let jobs = Words(scan as usize);
    let hull = Words(input as usize);
    let q = r.at(PREFIX);
    let mut points = 0;
    let mut indices = 0;
    let mut kept = 0;
    let mut drawn = 0;
    for i in 0..count {
        let p = hull.at(i * 12);
        if p.get(0) != q.get(44) || p.get(1) != q.get(45) || p.get(2) != q.get(56) {
            return ARG;
        }
        let pair = counts(p);
        let next = points + pair as u32;
        let end = indices + (pair >> 32) as u32;
        let fits = next <= r.get(12) && end <= r.get(13);
        if supplied && !job_matches(jobs.at(8 + i * 16), p, pair, points, indices, fits) {
            return STALE;
        }
        if fits {
            kept = next;
            drawn = end;
        }
        points = next;
        indices = end;
    }
    if supplied && (jobs.get(0) != drawn || jobs.get(1) != 1 || jobs.get(2) | jobs.get(3) != 0
        || jobs.get(4) != points || jobs.get(5) != indices)
    {
        return STALE;
    }
    let commands = cpu_commands(r, Words(0), count, kept, drawn);
    if commands == 0 { return STATE; }
    let args = r.get(4);
    let offsets = args + 8;
    let xy = offsets + count * 2;
    let list = xy + kept * 2;
    let start = list + drawn;
    let required = (start + commands) * 4;
    if phase == 0 { return required as i32; }
    if bytes < required { return OUTPUT; }

    let cpu = s.get(CPU);
    let room = Words(linked(s) as usize);
    let dst = Words(output as usize);
    // A nonempty patch with either grant missing returns its exact need
    // without changing even the emitter. Probe every row before writing any.
    for writing in 0..2 {
        let mut u = 0;
        let mut k = 0;
        for i in 0..count {
            let job = if supplied { jobs.at(8 + i * 16) } else { hull.at(i * 12) };
            let pair = if supplied { address(job.get(12), job.get(13)) } else { counts(job) };
            let a = pair as u32;
            let b = (pair >> 32) as u32;
            if writing != 0 {
                dst.put(offsets + 2 * i, u);
                dst.put(offsets + 2 * i + 1, k);
            }
            if a != 0 && u + a <= kept && k + b <= drawn {
                let x = output + (xy + 2 * u) as u64 * 4;
                let y = output + (list + k) as u64 * 4;
                if writing == 0 {
                    if patch_call(cpu, job, 0, 0, 0, 0) != (8 * a + 2) as i32
                        || patch_call(cpu, job, x, 8 * a, 0, 0) != (4 * b + 3) as i32
                    {
                        return STATE;
                    }
                } else if patch_call(cpu, job, x, 8 * a, y, 4 * b) != 0
                    || room.get(1) != a || room.get(2) != b
                {
                    // A broken module contract or concurrent mutation is a fault.
                    wasm::unreachable();
                }
            }
            u += a;
            k += b;
        }
    }
    dst.take(r, args);
    dst.put(2, start);
    dst.put(3, 0);
    dst.put(4, start);
    dst.put(28, 0);
    dst.put(CPU_BATCH, count + 1);
    dst.put(XY, xy);
    dst.put(LIST_AT, list);
    dst.put(OFFSETS_AT, offsets);
    dst.put(ARG_AT, args);
    dst.put(KEPT, kept);
    dst.at(args).zero(8);
    dst.put(args, drawn);
    dst.put(args + 1, 1);
    dst.put(args + 4, points);
    dst.put(args + 5, indices);
    cpu_commands(r, dst, count, kept, drawn);
    for i in 0..s.get(LIVE) {
        let p = pin(s, i);
        if p.get(3) == serial {
            p.put(0, out_lo);
            p.put(1, out_hi);
            p.put(2, required);
            p.put(4, dst.get(3));
            p.put(5, dst.hash(required / 4));
            break;
        }
    }
    seal(s);
    0
}

// W10 linked_request supplies immutable identities. Read only the resource
// owner's versioned geometry and leases, at this packet's replay position.
const BOUND: u32 = 59;
const RESOURCE_TAG: u32 = 0x5231_0002;
const RH: u32 = 40;
const ROW: u32 = 38;
const REV: u32 = 26;
const HIDDEN: u32 = REV + 5;
const COUNTER_STATE: u32 = HIDDEN + 1;
const DESC: u32 = 15;
const HAZARD: i32 = -6;
const SYNC: u32 = 26;
const RANGE: u32 = 27;
const COUNT: u32 = 28;

fn intact(p: Words, n: u32) -> bool {
    let mut sum = RESOURCE_TAG ^ p.0 as u32;
    for i in 0..n - 1 {
        sum = sum.rotate_left(7).wrapping_add(p.get(i));
    }
    sum == p.get(n - 1)
}

fn owner_size(h: Words) -> u32 {
    (RH + h.get(1) * (ROW + 7)) * 4
}

fn pool(h: Words) -> u64 {
    address(h.get(5), h.get(6))
}

fn outside(h: Words, a: u64, n: u32) -> bool {
    !overlap(a, n, h.0 as u64, owner_size(h)) && !overlap(a, n, pool(h), h.get(7))
}

fn resource_owner(s: Words, word: u32) -> bool {
    let a = word as u64 * 4;
    let h = Words(a as usize);
    if s.get(RESOURCES) != 0 && s.get(RESOURCES) != word || !valid(a, RH * 4)
        || h.get(0) != RESOURCE_TAG || !intact(h, RH)
        || !(1..=(0x1fff_ffff - RH) / (ROW + 7)).contains(&h.get(1))
        || !matches!(h.get(2), 10 | 11) || !matches!(h.get(3), 0xa000 | 0xa100 | 0xb000)
        || h.get(4) > 31 || h.get(8) >= LOCAL || h.get(9) > h.get(1)
        || h.get(22) >> 29 > 2 || h.get(37) >= LOCAL || h.get(38) > h.get(1) || h.get(7) == 0
    {
        return false;
    }
    free_span(s, a, owner_size(h)) && free_span(s, pool(h), h.get(7))
        && !overlap(a, owner_size(h), pool(h), h.get(7))
}

fn object(h: Words, id: u32) -> Words {
    if id == 0 || id > h.get(8) { return Words(0); }
    let p = h.at(RH + (id - 1) % h.get(1).max(1) * ROW);
    if p.get(0) != id || !intact(p, ROW) { return Words(0); }
    p
}

fn image_levels(b: Words) -> u32 {
    if b.get(1) == 1 { 1 } else { b.get(DESC + b.get(1) - 1).max(1) }
}

fn extent(b: Words, mip: u32, axis: u32) -> u32 {
    if axis + 1 >= b.get(1) { 1 } else { (b.get(DESC + axis) >> mip.min(31)).max(1) }
}

fn inside_view(b: Words, v: Words, index: u32) -> bool {
    if v.0 == 0 || b.get(1) == 1 { return true; }
    let n = image_levels(b).max(1);
    (index % n).wrapping_sub(v.get(10)) < v.get(11)
        && (b.get(1) == 4 || (index / n).wrapping_sub(v.get(12)) < v.get(13))
}

fn backing(h: Words, triple: Words, v: Words, write: bool) -> i32 {
    let b = object(h, triple.get(0));
    if b.0 == 0 || b.get(REV) != triple.get(1) || b.get(7) != triple.get(2) { return STALE; }
    if !(1..=4).contains(&b.get(1)) || b.get(9) != 0 || b.get(7) > h.get(7)
        || b.get(7) == 0 || b.get(8) >= 9 || b.get(REV) == 0
        || b.get(6) > h.get(7) - b.get(7) || b.get(27) > h.get(38) || b.get(28) > h.get(37)
    {
        return STATE;
    }
    if v.0 != 0 && (b.get(4) == 0 || v.get(9) != b.get(0)) { return STALE; }
    if b.get(28) != 0 { return 7; }
    if b.get(27) == 0 { return 0; }
    let slices = if matches!(b.get(1), 2 | 3) { b.get(DESC + b.get(1)) } else { 1 };
    let total = image_levels(b) as u64 * slices as u64;
    let mut seen = 0;
    for i in 0..h.get(38) {
        let a = h.at(RH + h.get(1) * ROW + i * 7);
        if !intact(a, 7) || !(1..=8).contains(&a.get(2)) || a.get(4) == 0
            || a.get(4) > h.get(7) || a.get(3) > h.get(7) - a.get(4)
        {
            return STATE;
        }
        if a.get(0) != b.get(0) { continue; }
        seen += 1;
        if a.get(4) != b.get(7) || a.get(2) <= 6 && a.get(3) != b.get(6)
            || a.get(2) == 7 && (a.get(5) == 0 || a.get(5) > h.get(37))
            || a.get(2) != 8 && a.get(1) as u64 >= total
        {
            return STATE;
        }
        if a.get(3) != b.get(6) || !inside_view(b, v, a.get(1)) { continue; }
        if a.get(2) <= 6 { return 9; }
        if write && a.get(2) == 7 { return 8; }
    }
    if seen != b.get(27) { STATE } else { 0 }
}

fn intersects(h: Words, a: Words, b: Words) -> bool {
    if !matches!(a.get(2), 4 | 5) || !matches!(b.get(2), 4 | 5) { return true; }
    let x = object(h, a.get(8));
    let y = object(h, b.get(8));
    let image = object(h, a.get(3));
    x.get(10) < y.get(10) + y.get(11) && y.get(10) < x.get(10) + x.get(11)
        && (image.get(1) == 4 || (x.get(12) < y.get(12) + y.get(13)
            && y.get(12) < x.get(12) + x.get(13)))
}

fn canonical(f: u32) -> u32 {
    if f == 89 { 24 } else { f - (f == 88) as u32 - 2 * (f == 93) as u32 }
}

fn home_format(b: Words) -> u32 {
    let dim = b.get(1);
    let f = b.get(DESC + 3 + (dim != 2) as u32);
    let bind = b.get(DESC + 5 + 3 * (dim == 3) as u32 + (dim == 4) as u32);
    if bind & 64 != 0 && matches!(f, 19 | 39 | 44 | 53) {
        return f + 1 + (f == 53) as u32;
    }
    if matches!(f, 90 | 92) { return 87; }
    if matches!(f, 1 | 5 | 9 | 15 | 23 | 27 | 33 | 39 | 48 | 53 | 60 | 70 | 73 | 76
        | 79 | 82 | 94 | 97)
    {
        return f + 1 + (f == 39) as u32;
    }
    canonical(f)
}

fn texel(f: u32) -> u32 {
    16 * matches!(f, 2..=4) as u32 + 8 * matches!(f, 10..=18) as u32
        + 4 * matches!(f, 24..=32 | 34..=43 | 67 | 87 | 91) as u32
        + 2 * matches!(f, 49..=52 | 54..=59) as u32 + matches!(f, 61..=64) as u32
}

// Zero is a native view, one a reinterpretation, two a depth fill and
// three an atomic or packed UAV mirror with 256-byte pitch.
fn image_mode(b: Words, v: Words, row: Words) -> u32 {
    if row.get(6) != 0 { return row.get(6) + 1; }
    let home = home_format(b);
    let own = canonical(v.get(DESC));
    let srgb = (matches!(home, 28 | 71 | 74 | 77 | 98) && own == home + 1)
        || home == 87 && own == 91;
    (home != own && !srgb && !matches!(home, 20 | 40 | 45 | 55)) as u32
}

fn image_check(s: Words, h: Words, b: Words, v: Words, row: Words) -> i32 {
    let dim = b.get(1);
    let mip = v.get(10);
    let layers = if dim == 4 { extent(b, mip, 2) } else { b.get(DESC + dim) };
    if dim == 1 || row.get(6) > 2 || row.get(7) != 0 || v.get(11) == 0 || v.get(13) == 0
        || mip >= image_levels(b) || v.get(11) > image_levels(b) - mip
        || v.get(12) >= layers || v.get(13) > layers - v.get(12)
    {
        return ARG;
    }
    let own = canonical(v.get(DESC));
    let home = home_format(b);
    if row.get(2) == 5 && (row.get(9) != own || v.get(11) != 1) { return ARG; }
    let mode = image_mode(b, v, row);
    if mode == 0 { return 0; }
    if dim == 3 && b.get(DESC + 5) != 1 { return UNSUPPORTED; }
    if mode == 2 {
        return if dim == 3 && row.get(2) == 4 && matches!(home, 20 | 40 | 45 | 55)
            && !matches!(own, 22 | 47) { 0 } else { ARG };
    }
    let unit = texel(home);
    if unit == 0 || unit != texel(own) || matches!(home, 20 | 40 | 45 | 55)
        || h.get(4) & 8 != 0 && (matches!(home, 11 | 13 | 35 | 37 | 56 | 58)
            || matches!(own, 11 | 13 | 35 | 37 | 56 | 58))
    {
        return UNSUPPORTED;
    }
    if mode == 3 {
        if row.get(2) != 5 || unit > 4 { return ARG; }
        let pitch = (extent(b, mip, 0) as u64 * unit as u64 + 255) & !255;
        if pitch * extent(b, mip, 1) as u64 * v.get(13) as u64 > s.get(STORAGE) as u64 {
            return LIMIT;
        }
    }
    0
}

fn mapping(s: Words, i: u32) -> Words {
    Words(linked(s) as usize).at(ROOM + i * MAPPING)
}

fn counter_index(s: Words, view: u32) -> u32 {
    for i in 0..s.get(MAPPINGS) {
        if mapping(s, i).get(0) == view { return i; }
    }
    s.get(MAPPINGS)
}

// CopyStructureCount can follow retirement of the writing pass. Use the
// resource owner's revision after its replay receipt, before a later reset.
#[no_mangle]
pub extern "C" fn counter_binding(
    word: u32, view: u32, revision: u32, lo: u32, hi: u32, bytes: u32,
) -> i32 {
    let s = state(word);
    if s.0 == 0 || s.get(RESOURCES) == 0 { return STATE; }
    let out = address(lo, hi);
    if !available(s, out, bytes) { return INVALID; }
    let h = Words(s.get(RESOURCES) as usize * 4);
    let v = object(h, view);
    if v.0 == 0 || v.get(REV) != revision { return STALE; }
    if v.get(1) != 128 || v.get(16) != 1 || v.get(19) & 6 == 0 { return ARG; }
    if v.get(COUNTER_STATE) != 2 { return EMPTY; }
    for i in 0..s.get(MAPPINGS) {
        let m = mapping(s, i);
        if m.hash(5) != m.get(5) { return STATE; }
        if m.get(0) != view { continue; }
        let b = object(h, m.get(2));
        if revision != m.get(1).saturating_add(1) || b.0 == 0 || b.get(1) != 1
            || b.get(REV) != m.get(3) || b.get(7) < 4 || m.get(4) > b.get(7) - 4
        {
            return STALE;
        }
        if bytes < 16 { return OUTPUT; }
        let dst = Words(out as usize);
        dst.take(m.at(2), 3);
        dst.put(3, 4);
        return 0;
    }
    STALE
}

// A GPU-newer counter must keep the previous buffer. A new initial
// count discards it, even when the previous generation is still playing.
fn check_counter(s: Words, v: Words, row: Words) -> i32 {
    if v.get(16) != 1 || v.get(19) & 6 == 0 || v.get(COUNTER_STATE) > 2
        || v.get(REV) == 0 || row.get(7) != 4
    {
        return ARG;
    }
    let mut known = false;
    let mut rename = false;
    for i in 0..s.get(MAPPINGS) {
        let m = mapping(s, i);
        if m.hash(5) != m.get(5) { return STATE; }
        let same = m.at(2).same(row.at(3), 2);
        if m.get(0) != v.get(0) {
            if same { return HAZARD; }
            continue;
        }
        known = true;
        if v.get(REV) < m.get(1) || v.get(COUNTER_STATE) == 2 && v.get(REV) - m.get(1) > 1 {
            return STALE;
        }
        if v.get(COUNTER_STATE) == 2 || v.get(REV) == m.get(1) {
            if !same || m.get(4) != row.get(6) { return STALE; }
        } else if same {
            return HAZARD;
        } else {
            rename = true;
        }
    }
    if !known && v.get(COUNTER_STATE) == 2 { return STALE; }
    if !known || rename {
        for i in 0..s.get(LIVE) {
            let r = pinned(s, pin(s, i).get(3));
            if r.0 == 0 { return STATE; }
            if names(r.at(PREFIX), row.get(3), row.get(4)) { return HAZARD; }
        }
    }
    0
}

fn auxiliary(q: Words, b: Words) -> bool {
    let n = b.get(1);
    let primary = if n < 288 { n - 144 } else if n < 416 { n - 64 } else { n - 128 };
    for i in 0..q.get(55) {
        let other = binding(q, i);
        if other.get(0) == b.get(0) && other.get(1) == primary {
            return other.get(8) == b.get(8) && other.get(3) != b.get(3)
                && other.get(2) == 1 + (n >= 352) as u32;
        }
    }
    false
}

fn check_binding(s: Words, q: Words, h: Words, row: Words) -> i32 {
    let stage = row.get(0);
    let number = row.get(1);
    let kind = row.get(2);
    if (q.get(0) == DISPATCH) != (stage == CS) || stage == GS && flag(q, PASS)
        || number >= 288 && stage != CS || kind != 5 && row.get(9) != 0
    {
        return ARG;
    }
    if (144..160).contains(&number) {
        return if kind == 6 && row.get(8) >= LOCAL && row.get(6) | row.get(7) == 0 {
            0
        } else {
            ARG
        };
    }
    let cb = number < 14;
    let aux = (160..288).contains(&number) || number >= 352;
    let count = number >= 416;
    let v = object(h, row.get(8));
    if cb {
        if row.get(8) != 0 || kind != 3 { return ARG; }
    } else {
        if number < 16 || v.0 == 0 || v.get(1) != if number < 288 { 8 } else { 128 } {
            return STALE;
        }
        if aux && (!auxiliary(q, row) || kind != if count { 2 } else { 3 }
            || !count && row.get(7) != 16)
        {
            return ARG;
        }
    }
    // A depth fill reads the full chain, including levels outside the bound view.
    let whole = aux || kind == 4 && row.get(6) == 1;
    let status = backing(h, row.at(3), if whole { Words(0) } else { v },
        aux || matches!(kind, 2 | 5));
    if status != 0 { return status; }
    let b = object(h, row.get(3));
    if whole && !aux && (b.get(4) == 0 || v.get(9) != b.get(0)) { return STALE; }
    if cb || aux {
        if b.get(1) != 1 { return ARG; }
        if count { return check_counter(s, v, row); }
        return 0;
    }
    let expected = 1 + (number >= 288) as u32 + 3 * (b.get(1) != 1) as u32;
    if kind != expected { return ARG; }
    if b.get(1) == 1 {
        if row.get(6) != 0 || row.get(7) != b.get(7) || v.get(14) == 0 { return ARG; }
        return 0;
    }
    image_check(s, h, b, v, row)
}

fn fixed_buffer(q: Words, i: u32) -> Words {
    if i < 32 { vertex(q, i) } else if i < 36 { target(q, i - 32) }
        else if i == 36 { q.at(INDEX) } else { q.at(ARGS) }
}

fn fixed_used(q: Words, i: u32) -> bool {
    if i == 37 { return flag(q, GPU | HOST); }
    q.get(0) == DRAW && (i < 36 || flag(q, INDEXED))
}

fn checked_bindings(s: Words, q: Words, h: Words) -> i32 {
    for i in 0..38 {
        if !fixed_used(q, i) { continue; }
        let b = fixed_buffer(q, i);
        if !resource(b) { return ARG; }
        if b.get(0) == 0 { continue; }
        let write = (32..36).contains(&i);
        let code = backing(h, b, Words(0), write);
        if code != 0 { return code; }
        if object(h, b.get(0)).get(1) != 1 { return ARG; }
        if write {
            for j in 0..38 {
                if i != j && fixed_used(q, j) && fixed_buffer(q, j).get(0) == b.get(0) {
                    return HAZARD;
                }
            }
        }
    }
    let mut needed = s.get(MAPPINGS);
    for i in 0..q.get(55) {
        let b = binding(q, i);
        let result = check_binding(s, q, h, b);
        if result != 0 { return result; }
        if b.get(2) == 6 { continue; }
        if b.get(1) >= 416 && counter_index(s, b.get(8)) == s.get(MAPPINGS) {
            needed += 1;
        }
        let write = matches!(b.get(2), 2 | 5);
        let upload = b.get(2) == 3 && b.get(1) >= 160;
        for j in 0..38 {
            if fixed_used(q, j) && fixed_buffer(q, j).get(0) == b.get(3)
                && (write || upload || (32..36).contains(&j))
            {
                return HAZARD;
            }
        }
        for j in 0..i {
            let a = binding(q, j);
            if a.get(2) == 6 || a.get(3) != b.get(3) { continue; }
            if upload || a.get(2) == 3 && a.get(1) >= 160 {
                if a.get(2) == 3 && b.get(2) == 3 && (a.get(6) + a.get(7) <= b.get(6)
                    || b.get(6) + b.get(7) <= a.get(6) || a.get(8) == b.get(8))
                {
                    continue;
                }
                return HAZARD;
            }
            if (write || matches!(a.get(2), 2 | 5)) && intersects(h, a, b) { return HAZARD; }
        }
    }
    if needed > VIEWS { LIMIT } else { 0 }
}

fn duplicate_image(q: Words, h: Words, i: u32, mode: u32, v: Words) -> bool {
    let b = object(h, v.get(9));
    for j in 0..i {
        let a = binding(q, j);
        if !matches!(a.get(2), 4 | 5) || a.get(3) != b.get(0) { continue; }
        let other = object(h, a.get(8));
        if image_mode(b, other, a) == mode && (mode == 2
            || other.at(10).same(v.at(10), 4) && other.get(DESC) == v.get(DESC))
        {
            return true;
        }
    }
    false
}

// A twin is keyed by its backing pair and format. Word mirrors include
// their subrange in the key. Volume reinterprets copy the entire mip.
fn sync_images(q: Words, h: Words, r: Words, back: bool) {
    for i in 0..q.get(55) {
        let row = binding(q, i);
        if !matches!(row.get(2), 4 | 5) || back && row.get(2) != 5 { continue; }
        let b = object(h, row.get(3));
        let v = object(h, row.get(8));
        let mode = image_mode(b, v, row);
        if mode == 0 || duplicate_image(q, h, i, mode, v) { continue; }
        let mip = if mode == 2 { 0 } else { v.get(10) };
        let unit = texel(home_format(b));
        let width = extent(b, mip, 0);
        let height = extent(b, mip, 1);
        let volume = b.get(1) == 4;
        let c = run(r, SYNC, 18);
        c.put(0, mode);
        c.put(1, back as u32);
        c.at(2).take(row.at(3), 2);
        c.put(4, row.get(8));
        c.put(5, if mode == 2 { 41 } else { canonical(v.get(DESC)) });
        c.put(6, mip);
        c.put(7, if mode == 2 { image_levels(b) } else { v.get(11) });
        c.put(8, v.get(12));
        c.put(9, v.get(13));
        if mode == 2 || volume && mode == 1 {
            c.put(8, 0);
            c.put(9, if volume { extent(b, mip, 2) } else { b.get(DESC + 3) });
        }
        c.put(10, width);
        c.put(11, height);
        c.put(12, b.get(1));
        c.put(13, if mode == 2 { 4 } else { unit });
        if mode == 3 {
            c.put(14, ((width * unit + 255) & !255) / unit.max(1));
            c.put(15, height);
            c.put(16, width);
            c.put(17, v.get(13));
        } else {
            c.at(14).zero(4);
        }
    }
}

fn prepare_bindings(s: Words, q: Words, h: Words, r: Words) {
    for i in 0..q.get(55) {
        let row = binding(q, i);
        let n = row.get(1);
        if !(160..288).contains(&n) && n < 352 { continue; }
        let v = object(h, row.get(8));
        if n < 416 {
            let c = run(r, RANGE, 8);
            c.put(4, v.get(DESC));
            c.at(5).take(v.at(12), 3);
            c.take(row.at(3), 2);
            c.put(2, row.get(6));
            c.put(3, v.get(0));
        } else {
            let index = counter_index(s, v.get(0));
            let m = mapping(s, index);
            let fresh = index == s.get(MAPPINGS);
            let upload = fresh || v.get(COUNTER_STATE) != 2 && v.get(REV) != m.get(1);
            if fresh { s.put(MAPPINGS, index + 1); }
            m.put(0, v.get(0));
            m.put(1, v.get(REV));
            m.at(2).take(row.at(3), 2);
            m.put(4, row.get(6));
            m.put(5, m.hash(5));
            let c = run(r, COUNT, 7);
            c.take(m, 5);
            c.put(5, upload as u32);
            c.put(6, if upload { v.get(HIDDEN) } else { 0 });
        }
    }
    sync_images(q, h, r, false);
}
