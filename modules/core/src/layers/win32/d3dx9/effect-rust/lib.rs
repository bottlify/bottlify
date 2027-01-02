/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Compiled D3DX9 effects. A single engine writer owns the arena, including shared stores.
//! All file offsets are relative to the byte after the two-word FX header.

#![no_std]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::ptr::{copy_nonoverlapping, read_unaligned, write_bytes, write_unaligned};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! { wasm::unreachable() }

const CALL: i32 = 0x8876086cu32 as i32;
const INVALID: i32 = 0x88760b59u32 as i32;
const FAIL: i32 = 0x80004005u32 as i32;
const INPUT: i32 = 2;
const OUTPUT: i32 = 3;
const ROOM: i32 = 4;
const UNSUPPORTED: i32 = -1;
const RANGE: i32 = -2;
const DAMAGED: i32 = -3;
const NONE: u32 = u32::MAX;
const TAG: u32 = 0x39460001;
const LIMIT: u32 = 1 << 27;
const HEAD: u32 = 64;
const LANES: u32 = 1024;
const SCRATCH: u32 = 8 * LANES * 8;
const WIDTH: u32 = 2;
const USED: u32 = 3;
const CLOCK: u32 = 4;
const SEAL: u32 = 5;

// Rows begin with the next byte offset, kind, owner, parent, index and name.
const EFFECT: u32 = 1;
const PARAM: u32 = 2;
const ELEMENT: u32 = 3;
const ANNO: u32 = 4;
const TECH: u32 = 5;
const PASS: u32 = 6;
const STATE: u32 = 7;
const POOL: u32 = 8;
const BLOCK: u32 = 9;
const CHANGE: u32 = 10;
const TEXT: u32 = 11;
const OMITTED: u32 = 12;
const ROW: u32 = 100;
const SKIP: u32 = 24;
const KIND: u32 = 1;
const OWNER: u32 = 2;
const PARENT: u32 = 3;
const INDEX: u32 = 4;
const NAME: u32 = 5;
const SEM: u32 = 6;
const TY: u32 = 7;
const CLASS: u32 = 8;
const ROWS: u32 = 9;
const COLS: u32 = 10;
const ELEMS: u32 = 11;
const FLAGS: u32 = 12;
const SIZE: u32 = 13;
const TOP: u32 = 14;
const STORE: u32 = 15;
const DATA: u32 = 16;
const DATE: u32 = 17;
const END: u32 = 18;
const OBJECT: u32 = 19;
const SHADER: u32 = 20;
const LENGTH: u32 = 21;
const BOUND: u32 = 22;

// Effect fields. A technique has four saved pointers indexed by the two keep flags.
const CURRENT: u32 = 6;
const ACTIVE: u32 = 7;
const STARTED: u32 = 8;
const KEEP: u32 = 9;
const RECORD: u32 = 10;
const REFS: u32 = 11;
const WARNINGS: u32 = 5;
const DEVICE: u32 = 14;
const MANAGER: u32 = 16;
const SAVED: u32 = 6;
const SAVED_COUNT: u32 = 14;
const SAVED_ORDER: u32 = 15;
const OP: u32 = 6;
const SOURCE: u32 = 8;
const FROM: u32 = 9;
const BLOB: u32 = 10;
const COUNT: u32 = 16;
const FIELD: u32 = 14;

fn pair(lo: u32, hi: u32) -> u64 { lo as u64 | (hi as u64) << 32 }
fn high(x: u64) -> u32 { (x >> 32) as u32 }
fn base(w: u32) -> u64 { w as u64 * 4 }
fn align(n: u32) -> u32 { (n + 3) & !3 }

fn fits(p: u64, n: u32) -> bool {
    let end = (wasm::memory_size::<0>() as u64).saturating_mul(65536);
    p <= usize::MAX as u64 && p <= end && n as u64 <= end - p && (p != 0 || n == 0)
}
fn inside(n: u32, start: u32, bytes: u32) -> bool {
    start <= n && bytes <= n - start
}
unsafe fn byte(p: u64) -> u32 { *(p as *const u8) as u32 }
unsafe fn half(p: u64, i: u32) -> u32 {
    read_unaligned((p + 2 * i as u64) as *const u16) as u32
}
unsafe fn g(p: u64, i: u32) -> u32 {
    read_unaligned((p + 4 * i as u64) as *const u32)
}
unsafe fn put(p: u64, i: u32, x: u32) {
    write_unaligned((p + 4 * i as u64) as *mut u32, x);
}
unsafe fn wide(p: u64, i: u32) -> u64 { pair(g(p, i), g(p, i + 1)) }
unsafe fn set64(p: u64, i: u32, x: u64) {
    put(p, i, x as u32);
    put(p, i + 1, high(x));
}
unsafe fn pointer(b: u64, p: u64) -> u64 {
    if g(b, WIDTH) == 4 { g(p, 0) as u64 } else { wide(p, 0) }
}
unsafe fn store_ptr(b: u64, p: u64, x: u64) {
    put(p, 0, x as u32);
    if g(b, WIDTH) == 8 { put(p, 1, high(x)); }
}
unsafe fn copy(to: u64, from: u64, n: u32) {
    if n > 0 { copy_nonoverlapping(from as *const u8, to as *mut u8, n as usize); }
}
unsafe fn zero(p: u64, n: u32) { write_bytes(p as *mut u8, 0, n as usize); }
unsafe fn at(b: u64, id: u32) -> u64 { b + id as u64 }
unsafe fn link(b: u64, p: u64, i: u32) -> u64 { at(b, g(p, i)) }
unsafe fn digest(b: u64) -> u32 {
    let mut h = TAG ^ high(b) ^ b as u32;
    for i in 0..g(b, USED) / 4 {
        if i != SEAL { h = h.rotate_left(7).wrapping_add(g(b, i)); }
    }
    h
}
unsafe fn header(b: u64) -> u32 {
    g(b, 1).rotate_left(11) ^ g(b, USED) ^ g(b, WIDTH).rotate_right(5)
        ^ (b as u32).rotate_left(7) ^ high(b) ^ TAG
}
unsafe fn seal(b: u64) {
    put(b, 13, header(b));
    put(b, SEAL, digest(b));
}
unsafe fn valid(b: u64) -> bool {
    if !fits(b, HEAD) || g(b, 0) != TAG || g(b, 13) != header(b) { return false; }
    let n = g(b, 1);
    let used = g(b, USED);
    if n > LIMIT || n < HEAD + SCRATCH || !fits(b, n) || n & 3 != 0
        || used < HEAD || used > n - SCRATCH || used & 3 != 0
        || !matches!(g(b, WIDTH), 4 | 8) || digest(b) != g(b, SEAL) { return false; }
    let mut i = HEAD;
    while i < used {
        if used - i < 8 { return false; }
        let next = g(at(b, i), 0);
        if next < i + 8 || next > used || next & 3 != 0 { return false; }
        i = next;
    }
    true
}
unsafe fn span(b: u64, p: u64, n: u32) -> bool {
    fits(p, n) && (n == 0 || p >= b + g(b, 1) as u64 || p + n as u64 <= b)
}
unsafe fn has(b: u64, n: u32) -> bool {
    n <= g(b, 1) - SCRATCH - g(b, USED)
}
unsafe fn tick(b: u64) -> u32 {
    let t = g(b, CLOCK);
    put(b, CLOCK, t.wrapping_add(1));
    t
}
unsafe fn row(b: u64, id: u32, kind: u32, owner: u32) -> bool {
    let mut i = HEAD;
    while i < id && i < g(b, USED) { i = g(at(b, i), 0); }
    let p = at(b, i);
    i == id && i < g(b, USED) && g(p, KIND) == kind && g(p, OWNER) == owner
}
unsafe fn live(b: u64, e: u32) -> bool {
    valid(b) && row(b, e, EFFECT, e) && g(at(b, e), REFS) != 0
}
unsafe fn make(b: u64, id: u32, size: u32, kind: u32, e: u32, parent: u32, i: u32) {
    let p = at(b, id);
    put(p, 0, id + size);
    put(p, KIND, kind);
    put(p, OWNER, e);
    put(p, PARENT, parent);
    put(p, INDEX, i);
}
#[no_mangle]
pub extern "C" fn bytes(room: u32) -> u32 {
    if room > LIMIT - SCRATCH - HEAD { 0 } else { HEAD + SCRATCH + align(room) }
}
#[no_mangle]
pub unsafe extern "C" fn init(w: u32, n: u32, width: u32) -> i32 {
    let b = base(w);
    if n < HEAD + SCRATCH || n > LIMIT || n & 3 != 0 || !fits(b, n)
        || !matches!(width, 4 | 8) || width == 4 && b + n as u64 > 1 << 32 { return RANGE; }
    if g(b, 0) == TAG { return DAMAGED; }
    zero(b, HEAD);
    put(b, 0, TAG);
    put(b, 1, n);
    put(b, WIDTH, width);
    put(b, USED, HEAD);
    put(b, CLOCK, 1);
    zero(scratch(b), SCRATCH);
    // Creator in D3DXEFFECT_DESC.
    put(b, 6, 0x58443344);
    put(b, 7, 0x66664520);
    put(b, 8, 0x20746365);
    put(b, 9, 0x706d6f43);
    put(b, 10, 0x72656c69);
    seal(b);
    0
}
#[no_mangle]
pub unsafe extern "C" fn extend(w: u32, n: u32) -> i32 {
    let b = base(w);
    if !valid(b) { return DAMAGED; }
    if n < g(b, 1) || n > LIMIT || n & 3 != 0 || !fits(b, n)
        || g(b, WIDTH) == 4 && b + n as u64 > 1 << 32 { return RANGE; }
    put(b, 1, n);
    zero(scratch(b), SCRATCH);
    seal(b);
    0
}
#[no_mangle]
pub unsafe extern "C" fn pool(w: u32) -> i32 {
    let b = base(w);
    if !valid(b) { return DAMAGED; }
    if !has(b, ROW) { return ROOM; }
    let id = g(b, USED);
    zero(at(b, id), ROW);
    make(b, id, ROW, POOL, id, 0, 0);
    put(at(b, id), REFS, 1);
    put(b, USED, id + ROW);
    seal(b);
    id as i32
}


// FX 2.0. The dry walk and the publishing walk share every cursor advance.
unsafe fn zlen(p: u64, n: u32) -> u32 {
    for i in 0..n {
        if byte(at(p, i)) == 0 { return i; }
    }
    n
}
unsafe fn name_ok(f: u64, n: u32, off: u32) -> bool {
    if !inside(n, off, 4) { return false; }
    let len = g(at(f, off), 0);
    len == 0 || inside(n, off + 4, len) && zlen(at(f, off + 4), len) < len
}
unsafe fn name_offset(f: u64, off: u32, image: u32) -> u32 {
    if g(at(f, off), 0) == 0 { 0 } else { image + off + 4 }
}
fn sampler(t: u32) -> bool { (10..=14).contains(&t) }

// Return the end of the declaration and its expanded guest size.
unsafe fn shape(f: u64, n: u32, t: u32, width: u32, depth: u32) -> u64 {
    if depth > 24 || !inside(n, t, 20) { return 0; }
    let p = at(f, t);
    let ty = g(p, 0);
    let cls = g(p, 1);
    let count = g(p, 4).max(1);
    if !name_ok(f, n, g(p, 2)) || !name_ok(f, n, g(p, 3)) || count > 65536 { return 0; }
    let mut end = t + 20;
    let mut size = 0u32;
    if cls <= 3 {
        if !inside(n, end, 8) || !(1..=3).contains(&ty)
            || !(1..=4).contains(&g(p, 5)) || !(1..=4).contains(&g(p, 6))
            || cls <= 1 && g(p, 6) != 1 || cls == 0 && g(p, 5) != 1 { return 0; }
        size = g(p, 5) * g(p, 6) * 4;
        end += 8;
    } else if cls == 4 && (4..=16).contains(&ty) {
        if !sampler(ty) { size = width; }
    } else if cls == 5 && ty == 0 && inside(n, end, 4) {
        let members = g(p, 5);
        end += 4;
        for _ in 0..members {
            let item = shape(f, n, end, width, depth + 1);
            if item == 0 || size + high(item) > LIMIT { return 0; }
            size += high(item);
            end = item as u32;
        }
    } else {
        return 0;
    }
    if size as u64 * count as u64 > LIMIT as u64 { return 0; }
    pair(end, size * count)
}

unsafe fn states(b: u64, e: u32, f: u64, n: u32, pos: u32, count: u32,
    parent: u32, mut id: u32) -> u32 {
    if pos > n || count > (n - pos) / 16 { return 0; }
    for i in 0..count {
        let raw = at(f, pos + i * 16);
        let op = g(raw, 0);
        let t = g(raw, 2);
        let v = g(raw, 3);
        let info = shape(f, n, t, 4, 0);
        if info == 0 || op > 178 || !inside(n, v, high(info)) { return 0; }
        let ty = g(at(f, t), 0);
        let cls = g(at(f, t), 1);
        if cls == 5 || sampler(ty) && (!inside(n, v, 4) || g(at(f, v), 0) != 0) {
            return 0;
        }
        let size = ROW + if (132..=144).contains(&op) { 104 }
            else if (127..=131).contains(&op) { 68 } else { 0 };
        if id > LIMIT - size { return 0; }
        if b != 0 {
            let s = at(b, id);
            make(b, id, size, STATE, e, parent, i);
            put(s, NAME, g(raw, 1));
            put(s, OP, op);
            put(s, TY, ty);
            put(s, COUNT, if cls == 4 { 1 } else { high(info) / 4 });
            if cls < 4 { put(s, FROM, e + ROW + v); }
            put(s, OBJECT, pos + i * 16);
            put(s, FIELD, id + ROW);
        }
        id += size;
    }
    id
}

// Each top-level store is contiguous. Children and array elements are views into it.
// Return the next row and next file value, which advance by different amounts.
unsafe fn parameter(b: u64, e: u32, f: u64, n: u32, width: u32, t: u32, mut v: u32,
    flags: u32, kind: u32, parent: u32, index: u32, top: u32, data: u32, id: u32) -> u64 {
    let p = at(f, t);
    let ty = g(p, 0);
    let cls = g(p, 1);
    let elements = if kind == ELEMENT { 0 } else { g(p, 4) };
    let bytes = high(shape(f, n, t, width, 0))
        / if kind == ELEMENT { g(p, 4).max(1) } else { 1 };
    let own = top == 0;
    let root = if own { id } else { top };
    let start = if own { id + ROW } else { data };
    let size = ROW + if own { bytes } else { 0 };
    if id + size > LIMIT { return 0; }
    let mut next = id + size;
    let r = at(b, id);
    if b != 0 {
        make(b, id, size, kind, e, parent, index);
        put(r, NAME, name_offset(f, g(p, 2), e + ROW));
        put(r, SEM, name_offset(f, g(p, 3), e + ROW));
        put(r, TY, ty);
        put(r, CLASS, cls);
        if cls <= 3 {
            put(r, ROWS, g(p, if cls == 1 { 6 } else { 5 }));
            put(r, COLS, g(p, if cls == 1 { 5 } else { 6 }));
        }
        put(r, ELEMS, elements);
        put(r, FLAGS, flags);
        put(r, SIZE, bytes);
        put(r, TOP, root);
        put(r, STORE, root);
        put(r, DATA, start);
        if own { put(r, DATE, tick(b)); }
    }
    if elements != 0 || cls == 5 {
        let array = elements != 0;
        let count = if array { elements } else { g(p, 5) };
        let mut member = if array { t } else { t + 24 };
        let mut dst = start;
        for i in 0..count {
            let result = parameter(b, e, f, n, width, member, v, flags,
                if array { ELEMENT } else { PARAM }, id, i, root, dst, next);
            if result == 0 { return 0; }
            next = result as u32;
            v = high(result);
            if array {
                dst += bytes / elements.max(1);
            } else {
                let info = shape(f, n, member, width, 0);
                member = info as u32;
                dst += high(info);
            }
        }
    } else if cls < 4 {
        if !inside(n, v, bytes) { return 0; }
        if b != 0 { copy(at(b, start), at(f, v), bytes); }
        v += bytes;
    } else {
        if !inside(n, v, 4) { return 0; }
        let value = g(at(f, v), 0);
        v += 4;
        if sampler(ty) {
            next = states(b, e, f, n, v, value, id, next);
            if next == 0 { return 0; }
            v += 16 * value;
        } else if b != 0 {
            put(r, OBJECT, value);
            if ty == 4 { store_ptr(b, at(b, start), b + 48); }
        }
    }
    if b != 0 { put(r, END, next); }
    pair(next, v)
}

unsafe fn params(b: u64, e: u32, f: u64, n: u32, width: u32, mut pos: u32,
    count: u32, parent: u32, mut id: u32, annotation: bool) -> u64 {
    for i in 0..count {
        let size = if annotation { 8 } else { 16 };
        if !inside(n, pos, size) { return 0; }
        let p = at(f, pos);
        let t = g(p, 0);
        if shape(f, n, t, width, 0) == 0 { return 0; }
        let flags = if annotation { 4 } else { g(p, 2) };
        let result = parameter(b, e, f, n, width, t, g(p, 1), flags,
            if annotation { ANNO } else { PARAM }, parent, i, 0, 0, id);
        if result == 0 { return 0; }
        pos += size;
        let top = id;
        id = result as u32;
        if !annotation {
            let a = params(b, e, f, n, width, pos, g(p, 3), top, id, true);
            if a == 0 { return 0; }
            id = a as u32;
            pos = high(a);
        }
    }
    pair(id, pos)
}

unsafe fn body(b: u64, e: u32, f: u64, n: u32, width: u32, start: u32) -> u64 {
    if !inside(n, start, 16) { return 0; }
    let header = at(f, start);
    let result = params(b, e, f, n, width, start + 16, g(header, 0), e,
        e + ROW + align(n), false);
    if result == 0 { return 0; }
    let mut id = result as u32;
    let mut pos = high(result);
    for i in 0..g(header, 1) {
        let tech = id;
        let mut k = 0;
        let mut passes = 0;
        loop {
            if !inside(n, pos, 12) || id > LIMIT - ROW { return 0; }
            let p = at(f, pos);
            if !name_ok(f, n, g(p, 0)) { return 0; }
            let parent = id;
            if b != 0 {
                if k == 0 {
                    make(b, id, ROW, TECH, e, e, i);
                    if i == 0 { put(at(b, e), CURRENT, id); }
                } else {
                    make(b, id, ROW, PASS, e, tech, k - 1);
                }
                put(at(b, id), NAME, name_offset(f, g(p, 0), e + ROW));
                put(at(b, id), COUNT, g(p, 2));
            }
            let a = params(b, e, f, n, width, pos + 12, g(p, 1), id, id + ROW, true);
            if a == 0 { return 0; }
            id = a as u32;
            pos = high(a);
            if k == 0 {
                passes = g(p, 2);
            } else {
                id = states(b, e, f, n, pos, g(p, 2), parent, id);
                if id == 0 { return 0; }
                pos += 16 * g(p, 2);
                if b != 0 { put(at(b, parent), END, id); }
            }
            if k == passes { break; }
            k += 1;
        }
        if b != 0 { put(at(b, tech), END, id); }
    }
    if !inside(n, pos, 8) { return 0; }
    pair(id, pos)
}

// The directory was checked by body(). Resolve the four resource indices before publication.
unsafe fn target(f: u64, start: u32, resource: u64) -> u32 {
    let h = at(f, start);
    let t = g(resource, 0);
    let index = g(resource, 1);
    let state = g(resource, 3);
    let mut p = h + 16;
    for i in 0..g(h, 0) {
        if t == NONE && index == i {
            let ty = at(f, g(p, 0));
            let el = g(resource, 2);
            let k = if el == NONE { 0 } else { el };
            if !sampler(g(ty, 0)) || g(ty, 1) != 4 || k >= g(ty, 4).max(1) {
                return NONE;
            }
            let mut list = at(f, g(p, 1));
            for _ in 0..k { list += 4 + 16 * g(list, 0) as u64; }
            if state >= g(list, 0) { return NONE; }
            return (list - f) as u32 + 4 + 16 * state;
        }
        p += 16 + 8 * g(p, 3) as u64;
    }
    for i in 0..g(h, 1) {
        let count = g(p, 2);
        p += 12 + 8 * g(p, 1) as u64;
        for j in 0..count {
            let states = g(p, 2);
            p += 12 + 8 * g(p, 1) as u64;
            if i == t && j == index && state < states { return (p - f) as u32 + 16 * state; }
            p += 16 * states as u64;
        }
    }
    NONE
}


const CTAB: u32 = 0x42415443;
const CLIT: u32 = 0x54494c43;
const FXLC: u32 = 0x434c5846;
const PRES: u32 = 0x53455250;

// Offset of the body of a leading shader comment and its byte count.
unsafe fn comment(p: u64, n: u32, tag: u32) -> u64 {
    let mut i = 4;
    while inside(n, i, 4) {
        let token = g(at(p, i), 0);
        if token & 65535 != 65534 { break; }
        let bytes = (token >> 16) * 4;
        if bytes == 0 || !inside(n, i + 4, bytes) { return u64::MAX; }
        if g(at(p, i), 1) == tag { return pair(i + 8, bytes - 4); }
        i += bytes + 4;
    }
    0
}
unsafe fn text_ok(p: u64, n: u32, off: u32) -> bool {
    off < n && zlen(at(p, off), n - off) < n - off
}
unsafe fn registers(p: u64, n: u32, off: u32, depth: u32) -> u32 {
    if depth > 16 || !inside(n, off, 16) { return NONE; }
    let ty = at(p, off);
    let cls = half(ty, 0);
    let rows = half(ty, 2);
    let cols = half(ty, 3);
    let elements = half(ty, 4).max(1);
    let members = half(ty, 5);
    let mut size = if cls == 3 { cols } else if cls == 2 { rows } else { 1 };
    if cls > 5 || rows > 4 || cols > 4 || size == 0 { return NONE; }
    if members != 0 || cls == 5 {
        let list = g(ty, 3);
        if !inside(n, list, 8 * members) || members == 0 { return NONE; }
        size = 0;
        for i in 0..members {
            let item = at(p, list + i * 8);
            if !text_ok(p, n, g(item, 0)) { return NONE; }
            let regs = registers(p, n, g(item, 1), depth + 1);
            if regs > 1024 || size + regs > 1024 { return NONE; }
            size += regs;
        }
    }
    if size * elements > 1024 { NONE } else { size * elements }
}
unsafe fn after_operand(p: u64) -> u64 { p + 12 + g(p, 0) as u64 * 8 }
unsafe fn program(p: u64, n: u32, shader: bool) -> bool {
    if n & 3 != 0 { return false; }
    let ct = comment(p, n, CTAB);
    if ct == u64::MAX { return false; }
    if ct != 0 {
        let table = at(p, ct as u32);
        let len = high(ct);
        if len < 20 { return false; }
        let count = g(table, 3);
        let list = g(table, 4);
        if count > 4096 || !inside(len, list, count * 20) { return false; }
        for i in 0..count {
            let c = at(table, list + i * 20);
            let set = half(c, 2);
            let width = if set == 0 { 1 } else { 4 };
            if set > 3 || (half(c, 3) + half(c, 4)) * width > LANES
                || !text_ok(table, len, g(c, 0))
                || registers(table, len, g(c, 3), 0) == NONE { return false; }
        }
    }
    if shader {
        let pres = comment(p, n, PRES);
        return pres == 0 || pres != u64::MAX && program(at(p, pres as u32), high(pres), false);
    }
    let lit = comment(p, n, CLIT);
    if lit == u64::MAX { return false; }
    if lit != 0 {
        if high(lit) < 4 { return false; }
        let count = g(at(p, lit as u32), 0);
        if count > LANES || count * 8 + 4 > high(lit) { return false; }
    }
    let code = comment(p, n, FXLC);
    if code == 0 { return true; }
    if code == u64::MAX || high(code) < 4 { return false; }
    let begin = at(p, code as u32);
    let end = begin + high(code) as u64;
    let mut ins = begin + 4;
    for _ in 0..g(begin, 0) {
        if ins + 8 > end { return false; }
        let raw = g(ins, 0);
        let op = (raw >> 20) & 2047;
        let count = raw & 65535;
        let inputs = g(ins, 1);
        if !(1..=4).contains(&count) || !matches!((op, inputs),
            (256 | 257 | 259..=268, 1) | (512..=518 | 520 | 1280, 2)
            | (768, 3) | (1806, 6 | 8)) { return false; }
        ins += 8;
        for k in 0..=inputs {
            if ins + 12 > end || g(ins, 0) > 1 { return false; }
            let next = after_operand(ins);
            if next > end || !(1..=7).contains(&g(ins, 1))
                || !(1..=7).contains(&g(next - 8, 0)) { return false; }
            if k == inputs {
                let offset = g(next - 4, 0) >> if g(next - 8, 0) == 5 { 2 } else { 0 };
                if offset > LANES - count { return false; }
            }
            ins = next;
        }
    }
    true
}

unsafe fn first(b: u64, e: u32) -> u32 { g(at(b, e), 0) }
unsafe fn end(b: u64, e: u32) -> u32 { g(at(b, e), END) }
unsafe fn next(b: u64, id: u32) -> u32 { g(at(b, id), 0) }
fn param_kind(k: u32) -> bool { (PARAM..=ANNO).contains(&k) }

unsafe fn resources(b: u64, e: u32, f: u64, n: u32, start: u32, pos: u32) -> bool {
    let h = at(f, pos);
    let strings = g(h, 0);
    let total = strings.saturating_add(g(h, 1));
    let mut cursor = pos + 8;
    if total > (n - cursor) / 8 { return false; }
    for i in 0..total {
        let object = i < strings;
        let head = if object { 8 } else { 24 };
        if !inside(n, cursor, head) { return false; }
        let r = at(f, cursor);
        let len = g(r, head / 4 - 1);
        cursor += head;
        if !inside(n, cursor, len) || !inside(n, cursor, align(len)) { return false; }
        let blob = at(f, cursor);
        let offset = e + ROW + cursor;
        if object {
            let shader = len >= 4 && g(blob, 0) >> 16 >= 65534;
            if shader && !program(blob, len, true) { return false; }
            if !shader && len != 0 && zlen(blob, len) == len { return false; }
            if b != 0 {
                let mut id = first(b, e);
                while id < end(b, e) {
                    let p = at(b, id);
                    if param_kind(g(p, KIND)) && g(p, ELEMS) == 0 && g(p, CLASS) == 4
                        && g(p, OBJECT) == g(r, 0) {
                        if g(p, TY) == 4 && !shader && len > 0 {
                            store_ptr(b, link(b, p, DATA), at(b, offset));
                        } else if g(p, TY) >= 15 && shader {
                            put(p, SHADER, offset);
                            put(p, LENGTH, len);
                        }
                    }
                    id = g(p, 0);
                }
            }
        } else {
            let target = target(f, start, r);
            if target == NONE { return false; }
            let raw = at(f, target);
            let ty = g(at(f, g(raw, 2)), 0);
            let usage = g(r, 4);
            let source = if usage == 1 { 1 } else if ty >= 15 { 2 } else { 3 };
            if source == 2 && usage == 0 && !program(blob, len, true) { return false; }
            let omitted = usage > 1 || source == 3 && !program(blob, len, false);
            if b != 0 {
                let mut id = first(b, e);
                while id < end(b, e) {
                    let s = at(b, id);
                    if g(s, KIND) == STATE && g(s, OBJECT) == target
                        && resource_owner(b, s, r) {
                        put(s, SHADER, 0);
                        if omitted {
                            let h = at(b, e);
                            put(h, WARNINGS, g(h, WARNINGS) + 1);
                            put(s, KIND, OMITTED);
                            break;
                        }
                        put(s, SOURCE, source);
                        put(s, BLOB, offset);
                        put(s, LENGTH, len);
                        if source == 1 {
                            put(s, FROM, path(b, e, e, PARAM, blob, zlen(blob, len)));
                        } else if source == 2 {
                            put(s, SHADER, offset);
                        }
                        break;
                    }
                    id = g(s, 0);
                }
            }
        }
        cursor += align(len);
    }
    true
}

unsafe fn resource_owner(b: u64, s: u64, resource: u64) -> bool {
    let p = link(b, s, PARENT);
    if g(resource, 0) != NONE {
        return g(p, KIND) == PASS && g(p, INDEX) == g(resource, 1)
            && g(link(b, p, PARENT), INDEX) == g(resource, 0);
    }
    let top = link(b, p, TOP);
    let element = g(resource, 2);
    param_kind(g(p, KIND)) && g(top, KIND) == PARAM && g(top, INDEX) == g(resource, 1)
        && (p == top || g(p, INDEX) == if element == NONE { 0 } else { element })
}
unsafe fn lower(ch: u32) -> u32 {
    if matches!(ch, 65..=90 | 192..=214 | 216..=222) { ch + 32 } else { ch }
}
unsafe fn equal(name: u64, p: u64, n: u32, fold: bool) -> bool {
    for i in 0..n {
        let a = byte(at(name, i));
        let c = byte(at(p, i));
        if a == 0 || a != c && (!fold || lower(a) != lower(c)) { return false; }
    }
    byte(at(name, n)) == 0
}
unsafe fn child(b: u64, e: u32, parent: u32, role: u32, index: u32,
    text: u64, n: u32, semantic: bool) -> u32 {
    let mut id = first(b, e);
    while id < end(b, e) {
        let p = at(b, id);
        let k = g(p, KIND);
        if g(p, PARENT) == parent && (k == role || semantic && k == ELEMENT) {
            let name = g(p, if semantic { SEM } else { NAME });
            let matched = if text != 0 {
                name != 0 && equal(at(b, name), text, n, semantic)
            } else if semantic { name == 0 } else { g(p, INDEX) == index };
            if matched { return id; }
        }
        id = g(p, 0);
    }
    0
}
unsafe fn nth(b: u64, e: u32, parent: u32, role: u32, i: u32) -> u32 {
    child(b, e, parent, role, i, 0, 0, false)
}
unsafe fn path(b: u64, e: u32, mut parent: u32, mut role: u32, p: u64, n: u32) -> u32 {
    let mut i = 0;
    while i < n {
        let start = i;
        while i < n && !matches!(byte(at(p, i)), 46 | 91 | 64) { i += 1; }
        if i == start { return 0; }
        parent = child(b, e, parent, role, 0, at(p, start), i - start, false);
        if parent == 0 { return 0; }
        if i < n && byte(at(p, i)) == 91 {
            i += 1;
            let begin = i;
            let mut k = 0;
            while i < n && (48..=57).contains(&byte(at(p, i))) {
                k = k * 10 + byte(at(p, i)) - 48;
                if k > 65535 { return 0; }
                i += 1;
            }
            if i == begin || i == n || byte(at(p, i)) != 93 { return 0; }
            parent = nth(b, e, parent, ELEMENT, k);
            if parent == 0 { return 0; }
            i += 1;
        }
        if i == n { return parent; }
        role = match byte(at(p, i)) { 46 => PARAM, 64 => ANNO, _ => return 0 };
        i += 1;
    }
    0
}
unsafe fn is_param(b: u64, e: u32, id: u32) -> bool {
    if id < first(b, e) || id > end(b, e) - 8 { return false; }
    let k = g(at(b, id), KIND);
    param_kind(k) && row(b, id, k, e)
}
// A service issues parameter handles across effects. Only exact, live rows qualify.
unsafe fn param_owner(b: u64, id: u32) -> u32 {
    if id < HEAD || !inside(g(b, USED), id, ROW) { return 0; }
    let owner = g(at(b, id), OWNER);
    if row(b, owner, EFFECT, owner) && g(at(b, owner), REFS) != 0
        && is_param(b, owner, id) { owner } else { 0 }
}
unsafe fn same(b: u64, mut a: u32, mut c: u32) -> bool {
    let end_a = end(b, a);
    let end_c = end(b, c);
    while a < end_a && c < end_c {
        let x = at(b, a);
        let y = at(b, c);
        if !param_kind(g(x, KIND)) || !param_kind(g(y, KIND)) { return false; }
        for field in TY..=ELEMS {
            if g(x, field) != g(y, field) { return false; }
        }
        let mut i = 0;
        let left = link(b, x, NAME);
        let right = link(b, y, NAME);
        if left == b || right == b { return false; }
        loop {
            let ch = byte(left + i);
            if ch != byte(right + i) { return false; }
            if ch == 0 { break; }
            i += 1;
        }
        a = next(b, a);
        c = next(b, c);
    }
    a == end_a && c == end_c
}

// Shared values and dates remain live when the first contributing effect goes away.
unsafe fn join(b: u64, e: u32, pool: u32) {
    let mut id = first(b, e);
    while id < end(b, e) {
        let p = at(b, id);
        if g(p, KIND) == PARAM && g(p, PARENT) == e && g(p, FLAGS) & 1 != 0
            && !sampler(g(p, TY)) {
            let mut old = HEAD;
            while old < id {
                let q = at(b, old);
                if g(q, KIND) == PARAM && g(q, PARENT) == g(q, OWNER) && g(q, FLAGS) & 1 != 0 {
                    let owner = link(b, q, OWNER);
                    if g(owner, PARENT) == pool && g(owner, REFS) != 0 && same(b, id, old) {
                        let data = g(p, DATA);
                        let mut child = id;
                        while child < end(b, id) {
                            let r = at(b, child);
                            put(r, DATA, g(q, DATA) + (g(r, DATA) - data));
                            put(r, STORE, g(q, STORE));
                            child = g(r, 0);
                        }
                        break;
                    }
                }
                old = g(q, 0);
            }
        }
        id = g(p, 0);
    }
    put(at(b, pool), REFS, g(at(b, pool), REFS) + 1);
}
#[no_mangle]
pub unsafe extern "C" fn open(w: u32, pool: u32, flags: u32, dl: u32, dh: u32,
    lo: u32, hi: u32, granted: u32, asked: u32, measure: u32) -> i32 {
    let b = base(w);
    let file = pair(lo, hi);
    if !valid(b) { return DAMAGED; }
    if !span(b, file, granted) || measure > 1 { return RANGE; }
    if pair(dl, dh) == 0 || dh != 0 && g(b, WIDTH) == 4 || pool != 0
        && (!row(b, pool, POOL, pool) || g(at(b, pool), REFS) == 0) { return CALL; }
    if asked > granted { return INPUT; }
    if asked < 32 || asked > LIMIT / 2 || g(file, 0) != 0xfeff0901 { return INVALID; }
    let n = asked - 8;
    let f = file + 8;
    let start = g(file, 1);
    let e = g(b, USED);
    let layout = body(0, e, f, n, g(b, WIDTH), start);
    if layout == 0 || !resources(0, e, f, n, start, high(layout)) { return INVALID; }
    let last = layout as u32;
    if measure == 1 { return (last - e) as i32; }
    if !has(b, last - e) { return ROOM; }
    publish(b, e, last, pool, flags, pair(dl, dh), f, n, start, high(layout));
    seal(b);
    e as i32
}
unsafe fn publish(b: u64, e: u32, last: u32, pool: u32, flags: u32, device: u64,
    f: u64, n: u32, start: u32, directory: u32) {
    let h = at(b, e);
    zero(h, last - e);
    make(b, e, ROW + align(n), EFFECT, e, pool, 0);
    put(h, FLAGS, flags);
    put(h, SIZE, n);
    put(h, REFS, 1);
    set64(h, DEVICE, device);
    put(h, 19, start);
    put(h, 20, directory);
    put(h, END, last);
    copy(h + ROW as u64, f, n);
    body(b, e, f, n, g(b, WIDTH), start);
    resources(b, e, f, n, start, directory);
    put(b, USED, last);
    if pool != 0 { join(b, e, pool); }
}
#[no_mangle]
pub unsafe extern "C" fn clone_effect(w: u32, e: u32, dl: u32, dh: u32) -> i32 {
    let b = base(w);
    if !live(b, e) { return DAMAGED; }
    let old = at(b, e);
    let device = pair(dl, dh);
    if device == 0 || dh != 0 && g(b, WIDTH) == 4 || g(old, FLAGS) & 2048 != 0 {
        return CALL;
    }
    let size = end(b, e) - e;
    if !has(b, size) { return ROOM; }
    let id = g(b, USED);
    publish(b, id, id + size, g(old, PARENT), g(old, FLAGS), device,
        old + ROW as u64, g(old, SIZE), g(old, 19), g(old, 20));
    let mut i = first(b, e);
    while i < end(b, e) {
        let p = at(b, i);
        if g(p, KIND) == PARAM && g(p, PARENT) == e {
            let q = at(b, id + (i - e));
            put(q, SKIP, g(p, SKIP));
            if g(p, TY) < 15 && g(p, STORE) != g(q, STORE) {
                copy(data(b, q), data(b, p), g(p, SIZE));
            }
        }
        if g(old, CURRENT) == i { put(at(b, id), CURRENT, id + (i - e)); }
        i = g(p, 0);
    }
    seal(b);
    id as i32
}
#[no_mangle]
pub unsafe extern "C" fn close(w: u32) -> i32 {
    let b = base(w);
    if !valid(b) { return DAMAGED; }
    let mut i = HEAD;
    while i < g(b, USED) {
        let p = at(b, i);
        if matches!(g(p, KIND), EFFECT | POOL) && g(p, REFS) != 0 { return CALL; }
        i = g(p, 0);
    }
    zero(b, g(b, USED));
    0
}


#[no_mangle]
pub unsafe extern "C" fn lookup(w: u32, e: u32, parent: u32, role: u32, mode: u32,
    index: u32, lo: u32, hi: u32, n: u32) -> i32 {
    let b = base(w);
    let p = pair(lo, hi);
    if !live(b, e) { return DAMAGED; }
    if !span(b, p, n) || mode > 3 || !(PARAM..=PASS).contains(&role)
        || mode >= 2 && role != PARAM { return RANGE; }
    let owner = if parent != 0 && matches!(role, PARAM | ELEMENT | ANNO) {
        param_owner(b, parent)
    } else { 0 };
    let scope = if owner == 0 { e } else { owner };
    let mut root = if parent == 0 { e } else { parent };
    let mut k = role;
    if role == ELEMENT && owner == 0 { k = PARAM; root = e; }
    if mode == 0 { return nth(b, scope, root, k, index) as i32; }
    if k == PARAM && mode != 2 {
        if mode == 3 && g(at(b, e), FLAGS) & (1 << 17) != 0 { return 0; }
        if owner == 0 { root = e; }
        if p == 0 { return if root == e { 0 } else { root as i32 }; }
    }
    let len = zlen(p, n);
    if k == PARAM && mode != 2 || k == ANNO {
        return path(b, scope, root, k, p, len) as i32;
    }
    if p == 0 && mode != 2 { return 0; }
    child(b, scope, root, k, index, p, len, mode == 2) as i32
}
unsafe fn count(b: u64, e: u32, parent: u32, role: u32) -> u32 {
    let mut id = first(b, e);
    let mut total = 0;
    while id < end(b, e) {
        let p = at(b, id);
        if g(p, KIND) == role && g(p, PARENT) == parent { total += 1; }
        id = g(p, 0);
    }
    total
}
unsafe fn data(b: u64, p: u64) -> u64 { link(b, p, DATA) }
unsafe fn date(b: u64, p: u64) -> u32 { g(link(b, p, STORE), DATE) }
unsafe fn shader_for(b: u64, e: u32, s: u64) -> u64 {
    if g(s, SOURCE) == 2 { return s; }
    if g(s, SOURCE) == 1 && g(s, FROM) != 0 {
        let param = link(b, s, FROM);
        if g(param, SIZE) < g(b, WIDTH) { return 0; }
        let ptr = pointer(b, data(b, param));
        if ptr == 0 { return 0; }
        let mut id = first(b, e);
        while id < end(b, e) {
            let item = at(b, id);
            if g(item, SHADER) != 0 && wide(item, BOUND) == ptr { return item; }
            id = g(item, 0);
        }
    }
    0
}

// Shader tokens stay pinned in the arena. Zero denotes a device refusal after adoption.
#[no_mangle]
pub unsafe extern "C" fn shader(w: u32, e: u32, id: u32, op: u32, lo: u32, hi: u32,
    n: u32) -> i32 {
    let b = base(w);
    if !live(b, e) { return DAMAGED; }
    let arg = pair(lo, hi);
    if op == 0 {
        let mut i = first(b, e);
        while i < end(b, e) {
            if i > id && g(at(b, i), SHADER) != 0 { return i as i32; }
            i = next(b, i);
        }
        return 0;
    }
    let p = at(b, id);
    if !(is_param(b, e, id) || row(b, id, STATE, e)) || g(p, SHADER) == 0 { return CALL; }
    if op == 1 {
        if !span(b, arg, n) { return RANGE; }
        if n < 16 { return OUTPUT; }
        let tokens = link(b, p, SHADER);
        put(arg, 0, if g(p, LENGTH) >= 4 && g(tokens, 0) >> 16 == 65535 { 106 } else { 91 });
        set64(arg, 1, tokens);
        put(arg, 3, g(p, LENGTH));
    } else if op == 2 {
        if hi != 0 && g(b, WIDTH) == 4 { return CALL; }
        set64(p, BOUND, arg);
        if g(p, KIND) != STATE && g(p, STORE) == g(p, TOP) {
            store_ptr(b, data(b, p), arg);
            put(link(b, p, STORE), DATE, tick(b));
        }
        seal(b);
    } else { return RANGE; }
    0
}
#[no_mangle]
pub unsafe extern "C" fn describe(w: u32, e: u32, id: u32, role: u32,
    lo: u32, hi: u32, n: u32) -> i32 {
    let b = base(w);
    let out = pair(lo, hi);
    if !live(b, e) { return DAMAGED; }
    if !span(b, out, n) { return RANGE; }
    let h = if role == TECH && id == 0 { nth(b, e, e, TECH, 0) } else { id };
    let owner = if role == PARAM { param_owner(b, h) } else { e };
    let p = at(b, h);
    let width = g(b, WIDTH);
    let ptr = width as u64;
    let size = match role {
        EFFECT if h == e => width + 12,
        PARAM if owner != 0 => 2 * width + 36,
        TECH if row(b, h, TECH, e) => width + 8,
        PASS if row(b, h, PASS, e) => width * 4,
        _ => return CALL,
    };
    if n < size { return OUTPUT; }
    if role == EFFECT {
        store_ptr(b, out, b + 24);
        put(out + ptr, 0, count(b, e, e, PARAM));
        put(out + ptr, 1, count(b, e, e, TECH));
        put(out + ptr, 2, 0);
        return 0;
    }
    let name = if g(p, NAME) == 0 {
        if role == PARAM { b + 48 } else { 0 }
    } else { link(b, p, NAME) };
    store_ptr(b, out, name);
    let annotations = count(b, owner, h, ANNO);
    let tail = out + ptr * 2;
    if role == PARAM {
        store_ptr(b, out + ptr, if g(p, SEM) == 0 { 0 } else { link(b, p, SEM) });
        put(tail, 0, g(p, CLASS));
        put(tail, 1, g(p, TY));
        put(tail, 2, g(p, ROWS));
        put(tail, 3, g(p, COLS));
        put(tail, 4, g(p, ELEMS));
        put(tail, 5, annotations);
        let holder = if g(p, ELEMS) > 0 { nth(b, owner, h, ELEMENT, 0) } else { h };
        put(tail, 6, count(b, owner, holder, PARAM));
        put(tail, 7, g(p, FLAGS));
        put(tail, 8, g(p, SIZE));
    } else if role == TECH {
        put(out + ptr, 0, g(p, COUNT));
        put(out + ptr, 1, annotations);
    } else {
        put(out + ptr, 0, annotations);
        store_ptr(b, tail, 0);
        store_ptr(b, tail + ptr, 0);
        if g(at(b, e), FLAGS) & 2048 == 0 {
            let mut j = next(b, h);
            while j < end(b, h) {
                let s = at(b, j);
                if g(s, KIND) == STATE && matches!(g(s, OP), 146 | 147) {
                    let sh = shader_for(b, e, s);
                    let code = if sh == 0 { 0 } else { link(b, sh, SHADER) };
                    store_ptr(b, tail + ptr * (g(s, OP) - 146) as u64, code);
                }
                j = g(s, 0);
            }
        }
    }
    0
}

// ECMAScript ToInt32 truncates before reducing modulo 2^32, including large floats.
fn integer(x: f64) -> u32 {
    let exponent = ((x.to_bits() >> 52) & 2047) as i32 - 1023;
    if !(0..84).contains(&exponent) { return 0; }
    let m = (x.to_bits() & ((1 << 52) - 1)) | (1 << 52);
    let bits = if exponent > 52 { m << (exponent - 52) } else { m >> (52 - exponent) };
    if x < 0.0 { (bits as u32).wrapping_neg() } else { bits as u32 }
}
fn number(x: u32, ty: u32) -> f64 {
    if ty == 3 { f32::from_bits(x) as f64 }
    else if ty == 1 { (x != 0) as u32 as f64 } else { x as i32 as f64 }
}
fn convert(x: u32, from: u32, to: u32) -> u32 {
    if from == to { x } else if to == 1 { (x != 0) as u32 }
    else if to == 3 { (number(x, from) as f32).to_bits() }
    else { integer(number(x, from)) }
}
fn shift(i: u32) -> u32 { (2u32.wrapping_sub(i) & 3) * 8 }
fn color(x: f64, round: bool) -> u32 {
    (x.max(0.0).min(1.0) * 255.0 + if round { 0.5 } else { 0.0 }) as u32
}
unsafe fn rgba(dst: u64, src: u64, count: u32, pack: bool) {
    let mut value = 0;
    for i in 0..count {
        if pack {
            value |= color(number(g(src, i), 3), false) << shift(i);
        } else {
            let lane = (g(src, 0) >> shift(i)) & 255;
            put(dst, i, (lane as f32 * (1.0 / 255.0)).to_bits());
        }
    }
    if pack { put(dst, 0, value); }
}

unsafe fn cost(b: u64, p: u64) -> u32 {
    if g(link(b, p, OWNER), RECORD) == 0 { 0 } else { ROW + g(p, SIZE) }
}
unsafe fn touched(b: u64, p: u64) {
    // The store carries the shared date. The declaring effect owns the recording.
    put(link(b, p, STORE), DATE, tick(b));
    let n = cost(b, p);
    if n == 0 { return; }
    let e = g(p, OWNER);
    let id = g(b, USED);
    zero(at(b, id), ROW);
    make(b, id, n, CHANGE, e, g(at(b, e), RECORD), (p - b) as u32);
    copy(at(b, id + ROW), data(b, p), g(p, SIZE));
    put(b, USED, id + n);
}

#[no_mangle]
pub unsafe extern "C" fn block(w: u32, e: u32, op: u32, id: u32) -> i32 {
    let b = base(w);
    if !live(b, e) { return DAMAGED; }
    let h = at(b, e);
    let active = g(h, RECORD);
    if op == 0 {
        if active != 0 { return CALL; }
        if !has(b, ROW) { return ROOM; }
        let i = g(b, USED);
        zero(at(b, i), ROW);
        make(b, i, ROW, BLOCK, e, e, 0);
        put(h, RECORD, i);
        put(b, USED, i + ROW);
    } else if op == 1 {
        if active == 0 { return 0; }
        put(h, RECORD, 0);
        put(at(b, active), END, g(b, USED));
        seal(b);
        return active as i32;
    } else if id == active || !row(b, id, BLOCK, e) {
        return CALL;
    } else if op == 2 {
        let mut found = false;
        let mut needed = 0;
        for stage in 0..2 {
            let mut i = next(b, id);
            while i < end(b, id) {
                let r = at(b, i);
                if g(r, KIND) == CHANGE && g(r, PARENT) == id {
                    let p = link(b, r, INDEX);
                    if stage == 0 {
                        found = true;
                        needed += cost(b, p);
                    } else {
                        copy(data(b, p), r + ROW as u64, g(p, SIZE));
                        touched(b, p);
                    }
                }
                i = g(r, 0);
            }
            if !found { return CALL; }
            if stage == 0 && !has(b, needed) { return ROOM; }
        }
    } else if op == 3 {
        put(at(b, id), KIND, 0);
    } else { return RANGE; }
    seal(b);
    0
}

// String bytes are immutable. Retained block pointers therefore survive later setters.
unsafe fn keep_text(b: u64, from: u64, len: u32) -> u64 {
    let id = g(b, USED);
    let size = 8 + align(len + 1);
    let p = at(b, id);
    put(p, 0, id + size);
    put(p, KIND, TEXT);
    zero(p + 8, size - 8);
    copy(p + 8, from, len);
    put(b, USED, id + size);
    p + 8
}
unsafe fn strings(b: u64, p: u64, arg: u64, n: u32, publish: bool) -> i32 {
    let mut i = (p - b) as u32;
    let mut room = 0;
    while i < g(p, END) {
        let r = at(b, i);
        if param_kind(g(r, KIND)) && g(r, TY) == 4 && g(r, ELEMS) == 0 {
            let off = (g(r, DATA) - g(p, DATA)) as u64;
            let source = pointer(b, arg + off);
            if source != 0 && source < arg + g(p, SIZE) as u64 { return RANGE; }
            if source >= arg + n as u64 && source != 0 { return INPUT; }
            let rest = if source == 0 { 0 } else { (arg + n as u64 - source) as u32 };
            let len = zlen(source, rest.min(4096));
            if source != 0 && len == rest { return INPUT; }
            room += 8 + align(len + 1);
            if room > LIMIT { return ROOM; }
            if publish { store_ptr(b, data(b, r), keep_text(b, source, len)); }
        }
        i = g(r, 0);
    }
    room as i32
}

#[no_mangle]
pub unsafe extern "C" fn values(w: u32, e: u32, id: u32, write: u32, format: u32,
    start: u32, count: u32, lo: u32, hi: u32, n: u32) -> i32 {
    let b = base(w);
    let arg = pair(lo, hi);
    if !live(b, e) { return DAMAGED; }
    if !span(b, arg, n) || write > 1 { return RANGE; }
    let set = write == 1;
    if format == 20 || !set && count == 0 && matches!(format, 8 | 11..=14) { return 0; }
    if param_owner(b, id) == 0 { return CALL; }
    let p = at(b, id);
    let width = g(b, WIDTH);
    let size = g(p, SIZE);
    let rows = g(p, ROWS);
    let cols = g(p, COLS);
    let cls = g(p, CLASS);
    let elements = g(p, ELEMS);
    let ty = g(p, TY);
    let data = data(b, p);
    let numeric = cls < 4;
    let short = if set { INPUT } else { OUTPUT };
    let scalar = elements == 0 && rows == 1 && cols == 1;
    let color_vector = ty == 3 && elements == 0 && (cls == 1 && cols != 2
        || cls == 2 && rows != 2 && cols == 1);
    let many = matches!(format, 8 | 11..=14);
    let matrices = (9..=14).contains(&format);
    let indirect = matches!(format, 13 | 14);
    let items = if many { count } else { 1 };
    let transposed = matches!(format, 10 | 12 | 14) && cls == 2;
    let need = match format {
        0 if cls == 4 && sampler(ty) => return FAIL,
        0 if size <= count => size,
        1..=3 if scalar || format == 2 && color_vector => 4,
        4..=6 if numeric && !(set && cls == 3) => count.min(size / 4) * 4,
        7 if elements == 0 && cls <= 1 => 16,
        8 if cls == 1 && elements >= count && elements > 0 => 16 * count,
        9 | 10 if elements == 0 && (cls == 2 || !set && format == 10 && cls < 2) => 64,
        11..=14 if cls == 2 && count <= elements => (if indirect { width } else { 64 }) * count,
        15 if numeric && set && start & 3 == 0 && inside(size, start, count) => count & !3,
        16 if ty == 4 && (set || elements == 0) => if set { count } else { width },
        17 if elements == 0 && (5..=9).contains(&ty) => width,
        18 | 19 if !set && elements == 0 && ty == format - 3 => width,
        _ => return CALL,
    };
    if need > n { return short; }
    if arg == 0 && (need != 0 || matches!(format, 0 | 15 | 16)
        || !set && matches!(format, 4..=6)) { return CALL; }
    if indirect {
        for i in 0..count {
            let ptr = pointer(b, at(arg, i * width));
            if ptr < at(arg, need) { return RANGE; }
            if ptr > at(arg, n) || at(arg, n) - ptr < 64 { return short; }
            if !set {
                for j in 0..i {
                    if ptr.abs_diff(pointer(b, at(arg, j * width))) < 64 { return RANGE; }
                }
            }
        }
    }
    let mut text = 0;
    if set {
        let mut room = cost(b, p);
        if format == 0 {
            let extra = strings(b, p, arg, n, false);
            if extra < 0 || extra == INPUT || extra == ROOM { return extra; }
            room += extra as u32;
        } else if format == 16 {
            text = zlen(arg, need.min(4096));
            room += 8 + align(text + 1);
        }
        if !has(b, room) { return ROOM; }
    }
    let src = if set { arg } else { data };
    let dst = if set { data } else { arg };
    if format == 0 {
        copy(dst, src, size);
        if set {
            strings(b, p, arg, n, true);
        } else if ty == 1 {
            for i in 0..size / 4 { put(dst, i, (g(src, i) != 0) as u32); }
        }
    } else if format == 2 && !scalar {
        rgba(dst, src, rows * cols, !set);
    } else if format <= 6 {
        let external = if format <= 3 { format }
            else if set && format == 4 { 2 } else { format - 3 };
        for i in 0..need / 4 {
            put(dst, i, if set { convert(g(src, i), external, ty) }
                else { convert(g(src, i), ty, external) });
        }
    } else if format == 7 && ty == 2 && size == 4 {
        rgba(dst, src, 4, set);
    } else if format <= 14 {
        let stride = if matrices { 64 } else { 16 };
        for i in 0..items {
            let ext = if indirect { pointer(b, at(arg, i * width)) } else { at(arg, i * stride) };
            if !set { zero(ext, stride); }
            for r in 0..rows {
                for c in 0..cols {
                    let local = (i * rows + r) * cols + c;
                    let lane = if transposed { c * 4 + r } else { r * 4 + c };
                    if set { put(data, local, convert(g(ext, lane), 3, ty)); }
                    else { put(ext, lane, convert(g(data, local), ty, 3)); }
                }
            }
        }
    } else if format == 15 {
        copy(at(data, start), arg, need);
    } else if format == 16 && set {
        store_ptr(b, data, keep_text(b, arg, text));
    } else {
        copy(dst, src, width);
    }
    if set { touched(b, p); seal(b); }
    0
}

// Elementary functions work in binary64 until an FXLC register is written.
fn floor(x: f64) -> f64 {
    if x == 0.0 || !(x.abs() < 4503599627370496.0) { return x; }
    let n = x as i64 as f64;
    if n > x { n - 1.0 } else { n }
}

fn root(x: f64) -> f64 {
    if x < 0.0 { return f64::NAN; }
    if x == 0.0 || !x.is_finite() { return x; }
    let mut y = f64::from_bits((x.to_bits() >> 1) + 0x1ff8_0000_0000_0000);
    for _ in 0..6 { y = (y + x / y) * 0.5; }
    y
}

fn exponent(x: f64) -> f64 {
    if x < -150.0 { return 0.0; }
    if x >= 128.0 { return f64::INFINITY; }
    let n = floor(x + 0.5);
    let z = (x - n) * core::f64::consts::LN_2;
    let mut y = 1.0;
    for i in (1..=14).rev() { y = 1.0 + y * z / i as f64; }
    y * f64::from_bits(((n as i32 + 1023) as u64) << 52)
}

fn logarithm(x: f64) -> f64 {
    if x == 0.0 { return 0.0; }
    if !x.is_finite() { return x.abs(); }
    let bits = x.abs().to_bits();
    let e = (bits >> 52) as i32 - 1023;
    let m = f64::from_bits((bits & ((1 << 52) - 1)) | (1023 << 52));
    let z = (m - 1.0) / (m + 1.0);
    let mut y = 0.0;
    for i in (0..18).rev() { y = 1.0 / (2 * i + 1) as f64 + z * z * y; }
    e as f64 + (2.0 * core::f64::consts::LOG2_E) * z * y
}

fn angle(y: f64, x: f64) -> f64 {
    use core::f64::consts::{FRAC_PI_2, FRAC_PI_4, PI};
    if y.is_nan() || x.is_nan() { return f64::NAN; }
    let a = y.abs();
    let b = x.abs();
    let mut z = if a == b { if a == 0.0 { 0.0 } else { 1.0 } }
        else { a.min(b) / a.max(b) };
    let reduce = z > 0.414213562373095;
    if reduce { z = (z - 1.0) / (z + 1.0); }
    let mut v = 0.0;
    for i in (0..21).rev() { v = 1.0 / (2 * i + 1) as f64 - z * z * v; }
    v *= z;
    if reduce { v += FRAC_PI_4; }
    if a > b { v = FRAC_PI_2 - v; }
    if x.is_sign_negative() { v = PI - v; }
    v.copysign(y)
}

// Multiply a float significand by successive 32-bit digits of 2/pi.
// Retain only the low two integer bits and the fraction, even for large angles.
fn sine(x: f32, cosine: bool) -> f64 {
    if !x.is_finite() { return f64::NAN; }
    let mut z = x.abs() as f64;
    let mut q = cosine as i32;
    if z > core::f64::consts::FRAC_PI_4 {
        let e = (x.to_bits() >> 23 & 255) as i32 - 150;
        let m = ((x.to_bits() & 0x7fffff) | 0x800000) as u64;
        let mut v = 0.0;
        for i in 1..=6 {
            let digit = if i < 3 { 0xa2f9836e_4e441529u64 }
                else if i < 5 { 0xfc2757d1_f534ddc0u64 } else { 0xdb629599_3c439041u64 };
            let part = m * ((digit >> ((i & 1) * 32)) & 0xffffffff);
            let shift = i * 32 - e;
            if shift > -2 {
                let bits = if shift >= 62 { part } else { part & ((1u64 << (shift + 2)) - 1) };
                v += bits as f64 * f64::from_bits(((1023 - shift) as u64) << 52);
            }
        }
        let quadrant = floor(v + 0.5);
        q += quadrant as i32;
        z = (v - quadrant) * core::f64::consts::FRAC_PI_2;
    }
    let mut y = 1.0;
    for i in (1..=10).rev() {
        let k = 2 * i + 1 - (q & 1);
        y = 1.0 - z * z * y / (k * (k - 1)) as f64;
    }
    if q & 1 == 0 { y *= z; }
    if (q & 2 != 0) != (!cosine && x.is_sign_negative()) { -y } else { y }
}


fn nearest(x: f64) -> f64 {
    let v = floor(x);
    if x - v >= 0.5 { v + 1.0 } else { v }
}
fn trig(x: f64, cos: bool) -> f64 {
    if x == x as f32 as f64 { return sine(x as f32, cos); }
    let k = nearest(x * core::f64::consts::FRAC_2_PI);
    let z = (x - k * 1.5707963267341256) - k * 6.077100506506192e-11;
    let q = integer(k).wrapping_add(cos as u32);
    let mut y = 1.0;
    for i in (1..=10).rev() {
        let j = 2 * i + 1 - (q & 1);
        y = 1.0 - y * z * z / (j * (j - 1)) as f64;
    }
    if q & 1 == 0 { y *= z; }
    if q & 2 != 0 { -y } else { y }
}
fn calc(op: u32, a: f64, b: f64, c: f64) -> f64 {
    match op {
        256 => a,
        257 => -a,
        259 => 1.0 / a,
        260 => a - floor(a),
        261 => exponent(a),
        262 => logarithm(a),
        263 => 1.0 / root(a.abs()),
        264 | 265 => trig(a, op == 265),
        266 | 267 if !(a.abs() <= 1.0) => -f64::NAN,
        266 => angle(a, root(1.0 - a * a)),
        267 => angle(root(1.0 - a * a), a),
        268 => angle(a, 1.0),
        512 | 513 if a.is_nan() || b.is_nan() => f64::NAN,
        512 if a == b => f64::from_bits(a.to_bits() | b.to_bits()),
        513 if a == b => f64::from_bits(a.to_bits() & b.to_bits()),
        512 => a.min(b),
        513 => a.max(b),
        514 => (a < b) as u32 as f64,
        515 => (a >= b) as u32 as f64,
        516 => a + b,
        517 => a * b,
        518 => angle(a, b),
        768 => if a >= 0.0 { b } else { c },
        _ => 0.0,
    }
}

unsafe fn scratch(b: u64) -> u64 { at(b, g(b, 1) - SCRATCH) }
fn lane(table: u32, index: u32) -> u32 { (table * LANES + index) * 2 }
unsafe fn read_reg(regs: u64, table: u32, index: u32) -> f64 {
    if index >= LANES { return 0.0; }
    f64::from_bits(wide(regs, lane(table, index)))
}
unsafe fn read_arg(regs: u64, p: u64, component: u32) -> f64 {
    let reg = after_operand(p) - 8;
    let table = g(reg, 0);
    let base = if g(p, 0) != 0 {
        nearest(read_reg(regs, g(p, 1), g(p, 2)))
    } else { 0.0 };
    let offset = if table == 5 { g(reg, 1) >> 2 } else { g(reg, 1) };
    let j = base * if table == 5 { 1.0 } else { 4.0 } + offset as f64 + component as f64;
    if j >= 0.0 && j < LANES as f64 { read_reg(regs, table, j as u32) } else { 0.0 }
}
unsafe fn skip_args(mut arg: u64, n: u32) -> u64 {
    for _ in 0..n { arg = after_operand(arg); }
    arg
}
unsafe fn execute(regs: u64, code: u64) {
    let mut ins = code + 4;
    for _ in 0..g(code, 0) {
        let raw = g(ins, 0);
        let op = (raw >> 20) & 2047;
        let scalar = raw >> 31 != 0;
        let arity = g(ins, 1);
        let lanes = raw & 65535;
        let args = ins + 8;
        ins = after_operand(skip_args(args, arity));
        let table = g(ins - 8, 0);
        let offset = g(ins - 4, 0) >> if table == 5 { 2 } else { 0 };
        let count = if op == 1280 { 1 } else { lanes };
        for j in 0..count {
            let mut x = 0.0;
            if op == 1280 || op == 1806 {
                let pairs = if op == 1280 { lanes } else { arity / 2 };
                let mut a = args;
                let mut c = skip_args(args, arity / 2);
                for k in 0..pairs {
                    let i = if op == 1280 { k } else { j };
                    let splat = scalar && a == args;
                    x += read_arg(regs, a, if splat { 0 } else { i }) * read_arg(regs, c, i);
                    if op == 1806 { a = after_operand(a); c = after_operand(c); }
                }
            } else {
                let a = read_arg(regs, args, if scalar { 0 } else { j });
                let b = if arity >= 2 { read_arg(regs, after_operand(args), j) } else { 0.0 };
                let c = if arity == 3 { read_arg(regs, skip_args(args, 2), j) } else { 0.0 };
                x = calc(op, a, b, c);
            }
            if table == 5 { x = (x != 0.0 && !x.is_nan()) as u32 as f64; }
            else if table == 6 { x = nearest(x); }
            else if table != 1 { x = x as f32 as f64; }
            set64(regs, lane(table, offset + j), x.to_bits());
        }
    }
}

unsafe fn named(b: u64, e: u32, table: u64, len: u32, offset: u32) -> u32 {
    let p = at(table, offset);
    path(b, e, e, PARAM, p, zlen(p, len - offset))
}
// The effect's own parameter of a top-level one's name, another effect's or its own: an
// element or a member is not what a technique is said to use.
unsafe fn namesake(b: u64, e: u32, id: u32) -> u32 {
    let p = at(b, id);
    if g(p, TOP) != id || g(p, KIND) != PARAM || g(p, NAME) == 0 { return 0; }
    let name = link(b, p, NAME);
    path(b, e, e, PARAM, name, zlen(name, 1 << 16))
}
unsafe fn reg_count(t: u64, words: u32, limit: u32) -> u32 {
    let cls = half(t, 0);
    let r = half(t, 2).max(1);
    let c = half(t, 3).max(1);
    let size = if cls == 0 { 1 } else if cls == 1 { c } else { r * c };
    let span = if cls == 3 { c } else if cls == 2 { r } else { 1 };
    let count = (words + size - 1) / size.max(1);
    limit.min(count.min((limit / span.max(1)).max(1)) * span)
}
unsafe fn reg_word(b: u64, p: u64, t: u64, i: u32, j: u32) -> u32 {
    let cls = half(t, 0);
    let rows = half(t, 2).max(1);
    let cols = half(t, 3).max(1);
    let k = if cls == 3 {
        if j >= rows { return 0; }
        (i / cols.max(1) * rows + j) * cols + i % cols.max(1)
    } else if cls == 0 {
        if j != 0 { return 0; }
        i
    } else {
        if j >= cols { return 0; }
        i * cols + j
    };
    if k < g(p, SIZE) / 4 { g(data(b, p), k) } else { 0 }
}

// The dry path reads dependencies only. An instruction's output register is static,
// even when one of the source operands uses a relative index.
unsafe fn evaluate(b: u64, e: u32, program: u64, n: u32, applied: u32, run: bool,
    wanted: u32) -> bool {
    let regs = scratch(b);
    if run {
        zero(regs, SCRATCH);
        let lit = comment(program, n, CLIT);
        if lit != 0 {
            let p = at(program, lit as u32);
            copy(at(regs, LANES * 8), p + 4, g(p, 0) * 8);
        }
    }
    let ct = comment(program, n, CTAB);
    let mut changed = false;
    if ct != 0 {
        let table = at(program, ct as u32);
        for i in 0..g(table, 3) {
            let c = at(table, g(table, 4) + i * 20);
            let id = named(b, e, table, high(ct), g(c, 0));
            if id == 0 { continue; }
            let p = at(b, id);
            if wanted != 0 { changed |= g(p, TOP) == wanted; }
            else { changed |= date(b, p) > applied; }
            let set = half(c, 2);
            if !run || set > 2 { continue; }
            let t = at(table, g(c, 3));
            let per = if set == 0 { 1 } else { 4 };
            let bank = if set == 2 { 2 } else { 5 + set };
            for r in 0..reg_count(t, g(p, SIZE) / 4, half(c, 4)) {
                for j in 0..per {
                    let val = number(reg_word(b, p, t, r, j), g(p, TY)) as f32;
                    let dest = lane(bank, (half(c, 3) + r) * per + j);
                    set64(regs, dest, (val as f64).to_bits());
                }
            }
        }
    }
    if run {
        let code = comment(program, n, FXLC);
        if code != 0 { execute(regs, at(program, code as u32)); }
    }
    changed
}
#[no_mangle]
pub unsafe extern "C" fn expression(w: u32, e: u32, lo: u32, hi: u32, grant: u32,
    asked: u32, units: u32, ol: u32, oh: u32, size: u32) -> i32 {
    let b = base(w);
    let input = pair(lo, hi);
    let out = pair(ol, oh);
    if !live(b, e) { return DAMAGED; }
    if !span(b, input, grant) || !span(b, out, size) || units > LANES || asked > LIMIT
        || grant != 0 && size != 0 && input < at(out, size) && out < at(input, grant) {
        return RANGE;
    }
    if grant < asked { return INPUT; }
    if !program(input, asked, false) { return UNSUPPORTED; }
    if size < 4 * units { return OUTPUT; }
    evaluate(b, e, input, asked, 0, true, 0);
    for i in 0..units { put(out, i, (read_reg(scratch(b), 4, i) as f32).to_bits()); }
    zero(scratch(b), SCRATCH);
    0
}


// FX operation numbers follow effect-binary.js. The arithmetic runs below are the
// consecutive D3DRS and D3DTSS values in the effect model.
fn operation(op: u32) -> u32 {
    match op {
        0..=2 => op + 7,
        3..=5 => op + 11,
        6..=7 => op + 13,
        8..=15 => op + 14,
        16..=20 => op + 18,
        21 => 48,
        22..=30 => op + 30,
        31..=38 => op + 97,
        39..=46 => op + 159,
        47..=48 => op + 89,
        49..=53 => op + 90,
        54..=57 => op + 91,
        58..=59 => op + 93,
        60..=61 => op + 94,
        62 => 166,
        63..=70 => op + 93,
        71 => 165,
        72..=73 => op + 95,
        74..=80 => op + 96,
        81..=98 => op + 97,
        99..=102 => op + 107,
        103 => 1,
        104 => 26,
        105..=107 => op - 103,
        108 => 27,
        109..=110 => op - 104,
        111 => 28,
        112..=116 => op - 105,
        117..=119 => op - 95,
        120 => 32,
        123 => 3,
        124 => 2,
        125 => 256,
        126 => 16,
        127..=131 => (op - 127) * 4,
        133..=136 => (op - 133) * 4 + 1,
        137 => 16,
        138..=144 => op - 119,
        165..=177 => op - 164,
        _ => 0,
    }
}
fn float_state(op: u32) -> bool {
    matches!(op, 18..=20 | 60..=62 | 65..=67 | 74 | 79 | 81..=86 | 98
        | 112..=115 | 117..=118 | 121 | 123..=131 | 133..=144 | 148 | 151..=156
        | 159..=163 | 172)
}
fn device_slot(slot: u32) -> u32 {
    if slot <= 10 {
        ((0x454341393533312cu64 >> ((slot - 3) * 8)) & 255) as u32
    } else if slot == 11 { 79 } else if slot == 12 { 89 }
    else if slot < 17 { 92 + (slot - 13) * 2 } else { 107 + (slot - 17) * 2 }
}
const PACKET: u32 = 28;
unsafe fn packet(out: u64, pos: u32, target: u64, slot: u32, a: u32, b: u32, c: u32,
    units: u32) -> u32 {
    if pos > LIMIT || units > LIMIT / 4 || pos + PACKET + units * 4 > LIMIT { return NONE; }
    if out != 0 {
        let p = at(out, pos);
        put(p, 0, slot);
        set64(p, 1, target);
        put(p, 3, a);
        put(p, 4, b);
        put(p, 5, c);
        put(p, 6, units);
    }
    pos + PACKET + units * 4
}
unsafe fn setter(h: u64, keep: u32, out: u64, pos: u32, slot: u32, x: u32, y: u32,
    z: u32, units: u32) -> u32 {
    let manager = wide(h, MANAGER);
    if manager == 0 || keep != NONE {
        packet(out, pos, wide(h, DEVICE), device_slot(slot), x, y, z, units)
    } else {
        packet(out, pos, manager, slot, x, y, z, units)
    }
}
unsafe fn dirty(b: u64, e: u32, s: u64, applied: u32) -> bool {
    match g(s, SOURCE) {
        1 => g(s, FROM) != 0 && date(b, link(b, s, FROM)) > applied,
        3 => evaluate(b, e, link(b, s, BLOB), g(s, LENGTH), applied, false, 0),
        _ => false,
    }
}
unsafe fn units(b: u64, s: u64) -> u32 {
    if g(s, SOURCE) == 1 {
        let p = link(b, s, FROM);
        if g(p, CLASS) == 4 { g(p, SIZE) / g(b, WIDTH).max(1) } else { g(p, SIZE) / 4 }
    } else { g(s, COUNT).max(1) }
}
unsafe fn held(b: u64, s: u64, i: u32) -> u32 {
    if i >= units(b, s) { return 0; }
    match g(s, SOURCE) {
        1 => g(data(b, link(b, s, FROM)), i),
        3 => {
            let x = read_reg(scratch(b), 4, i);
            match g(s, TY) {
                3 => (x as f32).to_bits(),
                1 => (x != 0.0) as u32,
                _ => integer(x),
            }
        }
        _ => if g(s, FROM) == 0 { 0 } else { g(link(b, s, FROM), i) },
    }
}
unsafe fn shaped(b: u64, s: u64, i: u32) -> u32 {
    let x = held(b, s, i);
    if g(s, SOURCE) == 0 { return x; }
    let ty = if g(s, SOURCE) == 1 { g(link(b, s, FROM), TY) } else { g(s, TY) };
    let op = g(s, OP);
    if matches!(op, 16 | 30 | 49 | 96 | 120 | 168) {
        if ty != 3 || units(b, s) < 3 { return x; }
        let mut argb = 0;
        for j in 0..4 {
            let v = if j >= units(b, s) { 1.0 } else { number(held(b, s, j), ty) };
            argb |= color(v, true) << shift(j);
        }
        return argb;
    }
    if float_state(op) { return convert(x, ty, 3); }
    if ty == 3 || matches!(op, 149 | 150 | 157 | 158) { convert(x, ty, 2) } else { x }
}
unsafe fn basic(b: u64, e: u32, s: u64, unit: u32, keep: u32, out: u64, pos: u32) -> u32 {
    let op = g(s, OP);
    let h = at(b, e);
    let index = g(s, NAME);
    let sampler = if unit == NONE { index } else { unit };
    let code = operation(op);
    if out != 0 && g(s, SOURCE) == 3 {
        evaluate(b, e, link(b, s, BLOB), g(s, LENGTH), 0, true, 0);
    }
    let x = if out != 0 { shaped(b, s, 0) } else { 0 };
    match op {
        0..=102 => setter(h, keep, out, pos, 7, code, x, 0, 0),
        103..=120 => setter(h, keep, out, pos, 9, index, code, x, 0),
        121 | 122 => setter(h, keep, out, pos, op - 110, x, 0, 0, 0),
        145 => setter(h, keep, out, pos, 6, index, (x != 0) as u32, 0, 0),
        164 => {
            let mut hi = 0;
            if g(s, SOURCE) == 1 && g(b, WIDTH) == 8 {
                let p = link(b, s, FROM);
                if g(p, SIZE) >= 8 { hi = g(data(b, p), 1); }
            }
            setter(h, keep, out, pos, 8, sampler, x, hi, 0)
        }
        165..=177 if keep != NONE && keep & 4 != 0 => pos,
        165..=177 => setter(h, keep, out, pos, 10, sampler, code, x, 0),
        123..=126 | 148..=163 => {
            let mut slot = 3;
            let mut start = code.wrapping_add(index);
            let mut count = 0;
            let mut size = 16;
            if op >= 148 {
                let k = (op - 148) & 7;
                let per = if k == 1 { 1 } else { 4 };
                slot = if op >= 156 { 18 } else { 14 };
                if k == 1 { slot += 2; } else if k == 2 { slot += 1; }
                start = index;
                count = (units(b, s).max(1) + per - 1) / per.max(1);
                size = count * per;
            }
            let next = setter(h, keep, out, pos, slot, start, count, 0, size);
            if out != 0 && next != NONE {
                for j in 0..size { put(at(out, pos + PACKET), j, shaped(b, s, j)); }
            }
            next
        }
        _ => NONE,
    }
}
unsafe fn apply_sampler(b: u64, e: u32, mut id: u32, unit: u32, all: bool, applied: u32,
    keep: u32, out: u64, mut pos: u32) -> u32 {
    if keep != NONE && keep & 4 != 0 || id == 0 { return pos; }
    if g(at(b, id), ELEMS) != 0 { id = nth(b, e, id, ELEMENT, 0); }
    if id == 0 || !sampler(g(at(b, id), TY)) { return pos; }
    let mut i = next(b, id);
    while i < end(b, id) {
        let s = at(b, i);
        if g(s, KIND) == OMITTED { i = g(s, 0); continue; }
        if !(164..=177).contains(&g(s, OP)) { return NONE; }
        if (all || dirty(b, e, s, applied)) && !(g(s, SOURCE) == 1 && g(s, FROM) == 0) {
            pos = basic(b, e, s, unit, keep, out, pos);
        }
        i = g(s, 0);
    }
    pos
}

// Numeric CTAB records are packed by register, including column-major matrices.
unsafe fn constants(b: u64, e: u32, table: u64, len: u32, t: u64, id: u32, set: u32,
    index: u32, limit: u32, stage: u32, keep: u32, out: u64, mut pos: u32) -> u32 {
    let p = at(b, id);
    let members = half(t, 5);
    if members != 0 {
        let list = at(table, g(t, 3));
        let mut reg = index;
        for k in 0..half(t, 4).max(1) {
            let parent = if g(p, ELEMS) == 0 { id } else { nth(b, e, id, ELEMENT, k) };
            if parent == 0 { break; }
            for j in 0..members {
                let item = at(list, j * 8);
                let name = at(table, g(item, 0));
                let child = child(b, e, parent, PARAM, 0, name,
                    zlen(name, len - g(item, 0)), false);
                let offset = g(item, 1);
                let span = registers(table, len, offset, 0);
                if child != 0 {
                    pos = constants(b, e, table, len, at(table, offset), child, set, reg,
                        span, stage, keep, out, pos);
                }
                reg += span;
            }
        }
        return pos;
    }
    if g(p, CLASS) > 3 { return pos; }
    let count = reg_count(t, g(p, SIZE) / 4, limit);
    if count == 0 { return pos; }
    let per = if set == 0 { 1 } else { 4 };
    let result = setter(at(b, e), keep, out, pos, stage + 2 - set, index, count, 0, count * per);
    if out != 0 && result != NONE {
        let ty = g(p, TY);
        for r in 0..count {
            for j in 0..per {
                let word = reg_word(b, p, t, r, j);
                let v = if set == 0 { (number(word, ty) != 0.0) as u32 }
                    else { convert(word, ty, set + 1) };
                put(at(out, pos + PACKET), r * per + j, v);
            }
        }
    }
    result
}

unsafe fn written(b: u64, e: u32, program: u64, n: u32, bank: u32, r: u32, per: u32) -> bool {
    if bank != 4 {
        let ct = comment(program, n, CTAB);
        if ct != 0 {
            let table = at(program, ct as u32);
            for i in 0..g(table, 3) {
                let c = at(table, g(table, 4) + i * 20);
                if half(c, 2) + 5 != bank || r < half(c, 3) { continue; }
                let id = named(b, e, table, high(ct), g(c, 0));
                if id != 0 && r - half(c, 3) < reg_count(at(table, g(c, 3)),
                    g(at(b, id), SIZE) / 4, half(c, 4)) { return true; }
            }
        }
    }
    let code = comment(program, n, FXLC);
    if code == 0 { return false; }
    let start = at(program, code as u32);
    let mut ins = start + 4;
    for _ in 0..g(start, 0) {
        let raw = g(ins, 0);
        ins = skip_args(ins + 8, g(ins, 1) + 1);
        if g(ins - 8, 0) == bank {
            let first = g(ins - 4, 0) >> if bank == 5 { 2 } else { 0 };
            let count = if (raw >> 20) & 2047 == 1280 { 1 } else { raw & 65535 };
            if first < (r + 1) * per && first + count > r * per { return true; }
        }
    }
    false
}
unsafe fn bind(b: u64, e: u32, sh: u64, all: bool, applied: u32, keep: u32, out: u64,
    mut pos: u32) -> u32 {
    let tokens = link(b, sh, SHADER);
    let n = g(sh, LENGTH);
    let pixel = n >= 4 && g(tokens, 0) >> 16 == 65535;
    let stage = if pixel { 18 } else { 14 };
    let ct = comment(tokens, n, CTAB);
    if ct != 0 {
        let table = at(tokens, ct as u32);
        for i in 0..g(table, 3) {
            let c = at(table, g(table, 4) + i * 20);
            let id = named(b, e, table, high(ct), g(c, 0));
            if id == 0 { continue; }
            let p = at(b, id);
            if g(p, TOP) != id || g(p, KIND) != PARAM || g(p, SKIP) != 0 { continue; }
            let changed = all || date(b, p) > applied;
            let set = half(c, 2);
            let index = half(c, 3);
            let limit = half(c, 4);
            if set == 3 {
                for k in 0..limit.max(1) {
                    let unit = index + k + if pixel { 0 } else { 257 };
                    let el = if g(p, ELEMS) == 0 { id } else { nth(b, e, id, ELEMENT, k) };
                    pos = apply_sampler(b, e, el, unit, changed, applied, keep, out, pos);
                }
            } else if changed {
                pos = constants(b, e, table, high(ct), at(table, g(c, 3)), id, set, index,
                    limit, stage, keep, out, pos);
            }
        }
    }
    let pres = comment(tokens, n, PRES);
    if pres == 0 { return pos; }
    let program = at(tokens, pres as u32);
    let len = high(pres);
    if !all && !evaluate(b, e, program, len, applied, false, 0) { return pos; }
    if out != 0 { evaluate(b, e, program, len, applied, true, 0); }
    for k in 0..3 {
        let bank = if k == 0 { 4 } else { 7 - k };
        let per = if bank == 5 { 1 } else { 4 };
        let limit = LANES / per.max(1);
        let mut r = 0;
        while r < limit {
            let start = r;
            while r < limit && written(b, e, program, len, bank, r, per) { r += 1; }
            if r > start {
                let size = (r - start) * per;
                let next = setter(at(b, e), keep, out, pos, stage + k, start, r - start, 0, size);
                if out != 0 && next != NONE {
                    for j in 0..size {
                        let x = read_reg(scratch(b), bank, start * per + j);
                        let v = if bank == 4 { (x as f32).to_bits() } else { integer(x) };
                        put(at(out, pos + PACKET), j, v);
                    }
                }
                pos = next;
            }
            r += 1;
        }
    }
    pos
}


// Fields of one light are collected across all passes. Emit changed lights by ascending
// index, then the material. Measurement leaves these persistent structures alone.
unsafe fn group(b: u64, e: u32, material: bool, index: u32) -> u64 {
    let mut i = first(b, e);
    while i < end(b, e) {
        let s = at(b, i);
        let op = g(s, OP);
        if g(s, KIND) == STATE && (if material { (127..=131).contains(&op) }
            else { (132..=144).contains(&op) && g(s, NAME) == index }) {
            return link(b, s, FIELD);
        }
        i = g(s, 0);
    }
    0
}
unsafe fn enabled(b: u64, e: u32, s: u64, all: bool, applied: u32) -> bool {
    !(g(s, SOURCE) == 1 && g(s, FROM) == 0) && (all || dirty(b, e, s, applied))
}
unsafe fn built(b: u64, e: u32, pass: u32, all: bool, applied: u32, keep: u32,
    out: u64, mut pos: u32) -> u32 {
    let mut low = 0u64;
    let material = 1u64 << 32;
    while low <= material {
        let mut selected = material + 1;
        let mut i = next(b, pass);
        while i < end(b, pass) {
            let s = at(b, i);
            let op = g(s, OP);
            if g(s, KIND) == STATE && g(s, PARENT) == pass && (127..=144).contains(&op) {
                let key = if op <= 131 { material } else { g(s, NAME) as u64 };
                if key >= low && key < selected && enabled(b, e, s, all, applied) {
                    selected = key;
                }
            }
            i = g(s, 0);
        }
        if selected > material { break; }
        let mat = selected == material;
        let idx = selected as u32;
        let size = if mat { 17 } else { 26 };
        let result = setter(at(b, e), keep, out, pos, if mat { 4 } else { 5 }, idx, 0, 0, size);
        if out != 0 && result != NONE {
            let dst = group(b, e, mat, idx);
            let mut j = next(b, pass);
            while j < end(b, pass) {
                let s = at(b, j);
                let op = g(s, OP);
                let matches = if mat { (127..=131).contains(&op) }
                    else { (132..=144).contains(&op) && g(s, NAME) == idx };
                if g(s, KIND) == STATE && g(s, PARENT) == pass && matches
                    && enabled(b, e, s, all, applied) {
                    if g(s, SOURCE) == 3 {
                        evaluate(b, e, link(b, s, BLOB), g(s, LENGTH), 0, true, 0);
                    }
                    let fields = match op { 127..=130 | 133..=135 => 4, 136 | 137 => 3, _ => 1 };
                    for k in 0..fields { put(dst, operation(op) + k, shaped(b, s, k)); }
                }
                j = g(s, 0);
            }
            copy(at(out, pos + PACKET), dst, size * 4);
        }
        pos = result;
        low = selected + 1;
    }
    pos
}
unsafe fn apply(b: u64, e: u32, pass: u32, all: bool, keep: u32, out: u64,
    mut pos: u32) -> u32 {
    let applied = g(at(b, pass), DATE);
    let mut i = next(b, pass);
    while i < end(b, pass) {
        let s = at(b, i);
        i = g(s, 0);
        if g(s, KIND) != STATE || g(s, PARENT) != pass
            || g(s, SOURCE) == 1 && g(s, FROM) == 0 { continue; }
        let op = g(s, OP);
        if (127..=144).contains(&op) { continue; }
        let changed = all || dirty(b, e, s, applied);
        if matches!(op, 146 | 147) {
            if keep != NONE && keep & 2 != 0 { continue; }
            let sh = shader_for(b, e, s);
            let ptr = if sh == 0 { 0 } else { wide(sh, BOUND) };
            if changed {
                let slot = if op == 146 { 13 } else { 17 };
                pos = setter(at(b, e), keep, out, pos, slot, ptr as u32, high(ptr), 0, 0);
            }
            if ptr != 0 { pos = bind(b, e, sh, changed, applied, keep, out, pos); }
        } else if op == 178 {
            if g(s, SOURCE) == 1 {
                pos = apply_sampler(b, e, g(s, FROM), g(s, NAME), all, applied, keep, out, pos);
            }
        } else if changed {
            pos = basic(b, e, s, NONE, keep, out, pos);
        }
        if pos == NONE { return NONE; }
    }
    pos = built(b, e, pass, all, applied, keep, out, pos);
    if out != 0 { put(at(b, pass), DATE, tick(b)); }
    pos
}
unsafe fn valid_tech(b: u64, e: u32, tech: u32) -> bool {
    let mut id = next(b, tech);
    while id < end(b, tech) {
        let s = at(b, id);
        if g(s, KIND) == STATE && matches!(g(s, OP), 146 | 147) {
            let sh = shader_for(b, e, s);
            if sh != 0 && wide(sh, BOUND) == 0 { return false; }
        }
        id = g(s, 0);
    }
    true
}
unsafe fn used(b: u64, e: u32, parent: u32, top: u32, nested: bool) -> bool {
    let mut i = next(b, parent);
    while i < end(b, parent) {
        let s = at(b, i);
        i = g(s, 0);
        if g(s, KIND) != STATE { continue; }
        if g(s, SOURCE) == 3
            && evaluate(b, e, link(b, s, BLOB), g(s, LENGTH), 0, false, top) { return true; }
        if g(s, SOURCE) == 1 && g(s, FROM) != 0 {
            let p = link(b, s, FROM);
            if g(p, TOP) == top || !nested && sampler(g(p, TY))
                && used(b, e, g(s, FROM), top, true) { return true; }
        }
        if !matches!(g(s, OP), 146 | 147) { continue; }
        let sh = shader_for(b, e, s);
        if sh == 0 { continue; }
        let tokens = link(b, sh, SHADER);
        let len = g(sh, LENGTH);
        let ct = comment(tokens, len, CTAB);
        if ct != 0 {
            let table = at(tokens, ct as u32);
            for j in 0..g(table, 3) {
                let c = at(table, g(table, 4) + j * 20);
                let id = named(b, e, table, high(ct), g(c, 0));
                if id == top || !nested && id != 0 && sampler(g(at(b, id), TY))
                    && used(b, e, id, top, true) { return true; }
            }
        }
        let pres = comment(tokens, len, PRES);
        if pres != 0 && evaluate(b, e, at(tokens, pres as u32), high(pres), 0, false, top) {
            return true;
        }
    }
    false
}

#[no_mangle]
pub unsafe extern "C" fn control(w: u32, e: u32, op: u32, a: u32, c: u32) -> i32 {
    let b = base(w);
    if !valid(b) { return DAMAGED; }
    let h = at(b, e);
    let is_pool = row(b, e, POOL, e);
    if !(is_pool || row(b, e, EFFECT, e)) || g(h, REFS) == 0 { return DAMAGED; }
    if op <= 2 {
        let mut refs = g(h, REFS);
        if op == 1 {
            if refs >= 0x7fff_fffe { return RANGE; }
            refs += 1;
        }
        if op == 2 {
            if is_pool {
                let mut i = HEAD;
                let mut users = 0;
                while i < g(b, USED) {
                    let p = at(b, i);
                    if g(p, KIND) == EFFECT && g(p, PARENT) == e && g(p, REFS) != 0 { users += 1; }
                    i = g(p, 0);
                }
                if refs <= users { return CALL; }
            }
            refs -= 1;
            if refs == 0 && !is_pool && g(h, PARENT) != 0 {
                let pool = link(b, h, PARENT);
                put(pool, REFS, g(pool, REFS) - 1);
            }
        }
        put(h, REFS, refs);
        seal(b);
        return refs as i32;
    }
    if is_pool { return CALL; }
    match op {
        3 => return g(h, PARENT) as i32,
        4 => return g(h, CURRENT) as i32,
        5 if row(b, a, TECH, e) => put(h, CURRENT, a),
        6 if row(b, a, TECH, e) => return if valid_tech(b, e, a) { 0 } else { FAIL },
        7 if a == 0 || row(b, a, TECH, e) => {
            let mut id = if a == 0 { first(b, e) } else { end(b, a) };
            while id < end(b, e) {
                if g(at(b, id), KIND) == TECH && valid_tech(b, e, id) { return id as i32; }
                id = next(b, id);
            }
            return 0;
        }
        8 => return (param_owner(b, a) != 0 && row(b, c, TECH, e) && {
            let top = namesake(b, e, a);
            top != 0 && used(b, e, c, top, false)
        }) as i32,
        9 if g(b, WIDTH) == 8 || c == 0 => set64(h, MANAGER, pair(a, c)),
        10 | 11 => return g(h, MANAGER + op - 10) as i32,
        12 => return g(h, ACTIVE) as i32,
        13 => return g(h, STARTED) as i32,
        14 if row(b, a, PARAM, e) && c <= 1 => put(at(b, a), SKIP, c),
        15 => return 0,
        16 if row(b, a, PARAM, e) => {
            let p = at(b, a);
            if !(5..=9).contains(&g(p, TY)) || g(p, ELEMS) != 0 || g(p, PARENT) != e {
                return CALL;
            }
            if c != 0 || pointer(b, data(b, p)) == 0 { return 0; }
            if !has(b, cost(b, p)) { return ROOM; }
            store_ptr(b, data(b, p), 0);
            touched(b, p);
        }
        17 | 18 => return g(h, DEVICE + op - 17) as i32,
        19 => return g(h, WARNINGS) as i32,
        _ => return CALL,
    }
    seal(b);
    0
}

// State block identities are supplied by the device owner. Only a new save consumes
// a proposed identity. A zero proposal models a failed EndStateBlock.
unsafe fn draw_run(b: u64, e: u32, op: u32, arg: u32, proposal: u64, out: u64) -> u32 {
    let h = at(b, e);
    let t = g(h, CURRENT);
    let tech = at(b, t);
    let active = g(h, ACTIVE);
    let flags = if op == 0 { arg } else { g(h, KEEP) };
    let keep = flags & 6;
    let mut pos = 16;
    let mut passes = 0;
    if op == 0 {
        if t == 0 { return CALL as u32; }
        passes = g(tech, COUNT);
        if flags & 1 == 0 {
            let mut block = wide(tech, SAVED + keep);
            if block == 0 {
                pos = packet(out, pos, wide(h, DEVICE), 60, 0, 0, 0, 0);
                let mut i = next(b, t);
                while i < end(b, t) {
                    if g(at(b, i), KIND) == PASS { pos = apply(b, e, i, true, keep, out, pos); }
                    i = next(b, i);
                }
                block = proposal;
                pos = packet(out, pos, wide(h, DEVICE), 61, block as u32, high(block), 0, 0);
                if out != 0 && block != 0 {
                    let k = g(tech, SAVED_COUNT);
                    put(tech, SAVED_ORDER, g(tech, SAVED_ORDER) | (keep << (k * 4)));
                    put(tech, SAVED_COUNT, k + 1);
                    set64(tech, SAVED + keep, block);
                }
            }
            if block != 0 { pos = packet(out, pos, block, 4, 0, 0, 0, 0); }
        }
        if out != 0 { put(h, STARTED, 1); put(h, KEEP, flags); }
    } else if op == 1 {
        if g(h, STARTED) == 0 || t == 0 || active != 0 { return CALL as u32; }
        let pass = nth(b, e, t, PASS, arg);
        if pass == 0 { return CALL as u32; }
        if out != 0 {
            let mut i = first(b, e);
            while i < end(b, e) {
                let s = at(b, i);
                if g(s, KIND) == STATE && (127..=144).contains(&g(s, OP)) {
                    zero(link(b, s, FIELD), if g(s, OP) <= 131 { 68 } else { 104 });
                }
                i = g(s, 0);
            }
            put(h, ACTIVE, pass);
        }
        pos = apply(b, e, pass, true, NONE, out, pos);
    } else if op == 2 {
        if active != 0 { pos = apply(b, e, active, false, NONE, out, pos); }
    } else if op == 3 {
        if active == 0 { return CALL as u32; }
        if out != 0 { put(h, ACTIVE, 0); }
    } else if op == 4 {
        if g(h, STARTED) != 0 && t != 0 && flags & 1 == 0 {
            let block = wide(tech, SAVED + keep);
            if block != 0 { pos = packet(out, pos, block, 5, 0, 0, 0, 0); }
        }
        if out != 0 { put(h, STARTED, 0); }
    } else if op == 5 {
        let mut i = first(b, e);
        while i < end(b, e) {
            let p = at(b, i);
            if g(p, KIND) == TECH {
                for k in 0..g(p, SAVED_COUNT) {
                    let slot = SAVED + ((g(p, SAVED_ORDER) >> (4 * k)) & 6);
                    let block = wide(p, slot);
                    if block != 0 {
                        pos = packet(out, pos, block, 2, 0, 0, 0, 0);
                        if out != 0 { set64(p, slot, 0); }
                    }
                }
                if out != 0 {
                    put(p, SAVED_ORDER, 0);
                    put(p, SAVED_COUNT, 0);
                }
            }
            i = g(p, 0);
        }
    } else { return CALL as u32; }
    if out != 0 {
        put(out, 0, TAG);
        put(out, 1, pos);
        put(out, 2, passes);
        put(out, 3, op);
    }
    pos
}

#[no_mangle]
pub unsafe extern "C" fn draw(w: u32, e: u32, op: u32, arg: u32, block_lo: u32,
    block_hi: u32, lo: u32, hi: u32, n: u32, measure: u32) -> i32 {
    let b = base(w);
    let out = pair(lo, hi);
    if !live(b, e) { return DAMAGED; }
    if !span(b, out, n) || measure > 1 || g(b, WIDTH) == 4 && block_hi != 0 { return RANGE; }
    let proposal = pair(block_lo, block_hi);
    let need = draw_run(b, e, op, arg, proposal, 0);
    if need > LIMIT || measure != 0 { return need as i32; }
    if n < need { return OUTPUT; }
    draw_run(b, e, op, arg, proposal, out);
    zero(scratch(b), SCRATCH);
    seal(b);
    0
}
