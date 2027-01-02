/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! FX10. One engine writer owns the copy of the chunk, its handles and the values.
//! Validation and construction walk the same grammar. No pointer into the source survives.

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

const ARG: i32 = 0x8007_0057u32 as i32;
const FAIL: i32 = 0x8000_4005u32 as i32;
const CALL: i32 = 0x8876_086cu32 as i32;
const BAD: i32 = -2;
const STATE: i32 = -3;
const INPUT: i32 = 2;
const OUTPUT: i32 = 3;
const MAKE: i32 = 4;
const NONE: u32 = u32::MAX;
const VERSION: u32 = 0x4658_0001;
const DXBC: u32 = 0x4342_5844;
const ISGN: u32 = 0x4e47_5349;
const OSGN: u32 = 0x4e47_534f;
const RDEF: u32 = 0x4645_4452;
const LIMIT: u32 = 1 << 28;
const TYPE: u32 = 1 << 29;
const SHARED: u32 = 1 << 30;

fn pair(lo: u32, hi: u32) -> u64 {
    lo as u64 | (hi as u64) << 32
}

fn fits(p: u64, n: u32) -> bool {
    let end = (wasm::memory_size::<0>() as u64).saturating_mul(65536);
    p <= usize::MAX as u64 && p <= end && (n == 0 || p != 0 && n as u64 <= end - p)
}

fn apart(p: u64, n: u32, q: u64, m: u32) -> bool {
    n == 0 || m == 0 || p >= q + m as u64 || q >= p + n as u64
}

fn add(p: usize, n: u32) -> usize { p + n as usize }
fn round(n: u32) -> u32 { (n + 3) & !3 }

unsafe fn get(p: usize, i: u32) -> u32 {
    read_unaligned(add(p, i * 4) as *const u32)
}

unsafe fn wide(p: usize, i: u32) -> u64 {
    pair(get(p, i), get(p, i + 1))
}

unsafe fn put(p: usize, i: u32, x: u32) {
    write_unaligned(add(p, i * 4) as *mut u32, x);
}

unsafe fn copy(to: usize, from: usize, n: u32) {
    if n != 0 { copy_nonoverlapping(from as *const u8, to as *mut u8, n as usize); }
}

unsafe fn clear(p: usize, n: u32) {
    if n != 0 { write_bytes(p as *mut u8, 0, n as usize); }
}

unsafe fn hash(p: usize, words: u32, mut value: u32) -> u32 {
    for i in 0..words {
        value = value.rotate_left(7).wrapping_add(get(p, i));
    }
    value
}

unsafe fn checked(p: usize, words: u32, tag: u32) -> bool {
    hash(p, words - 1, tag ^ p as u32) == get(p, words - 1)
}

// W6 publishes versioned, sealed tables. Only the device can execute the returned
// set_slots, command and object_ref operations. Include its external reservations.
const DEV: u32 = 0x4431_0001;
const RES: u32 = 0x5231_0002;
const DH: u32 = 428;
const PAGE: u32 = 1545;
const LOCAL: u32 = 1 << 31;

unsafe fn owner(d: usize) -> usize { get(d, 1) as usize * 4 }
unsafe fn local(d: usize, i: u32) -> usize { add(d, (DH + 128 * i) * 4) }

unsafe fn device_span(word: u32, p: u64, n: u32) -> bool {
    if !fits(p, n) { return false; }
    let base = word as u64 * 4;
    let d = base as usize;
    if !fits(base, DH * 4) || get(d, 0) != DEV || !checked(d, DH, DEV) { return false; }
    let slots = get(d, 2);
    let places = get(d, 3);
    if slots == 0 || slots > 65536 || places == 0 || places > 1024 || get(d, 4) & 3 != 0 {
        return false;
    }
    let size = (DH + slots * 128 + places * PAGE) as u64 * 4
        + (places - 1) as u64 * get(d, 4) as u64;
    let resources = get(d, 1) as u64 * 4;
    let r = resources as usize;
    if size >= LOCAL as u64 || !fits(base, size as u32) || !apart(base, size as u32, p, n)
        || !fits(resources, 160) || get(r, 0) != RES || !checked(r, 40, RES)
        || !matches!(get(r, 2), 10 | 11) || get(r, 1) == 0
        || get(r, 1) > (0x1fff_ffff - 40) / 45 || get(r, 9) > get(r, 1)
        || !matches!(get(r, 3), 0xa000 | 0xa100 | 0xb000) || get(r, 4) > 31
        || get(r, 8) >= LOCAL || get(r, 37) >= LOCAL || get(r, 38) > get(r, 1)
        || get(d, 6) >= LOCAL || get(d, 15) > get(d, 14) {
        return false;
    }
    let bytes = 160 + get(r, 1) * 180;
    let pool = wide(r, 5);
    let room = get(r, 7);
    if !fits(resources, bytes) || room == 0 || !fits(pool, room)
        || !apart(resources, bytes, pool, room) || !apart(resources, bytes, p, n)
        || !apart(pool, room, p, n) || !apart(base, size as u32, pool, room)
        || !apart(base, size as u32, resources, bytes) {
        return false;
    }
    for i in 0..slots {
        let o = local(d, i);
        if get(o, 0) == 0 && get(o, 1) == 0 && get(o, 7) == 0 && get(o, 4) == 0 {
            continue;
        }
        let a = wide(o, 5);
        let b = get(o, 7);
        if get(o, 0) < LOCAL || (get(o, 0) - LOCAL) % slots.max(1) != i
            || get(o, 4) >= places || !checked(o, 128, DEV) || !fits(a, b) || !apart(a, b, p, n)
            || !apart(a, b, base, size as u32) || !apart(a, b, resources, bytes)
            || !apart(a, b, pool, room) {
            return false;
        }
    }
    let pipe = local(d, slots);
    checked(pipe, PAGE, DEV) && get(pipe, PAGE - 2) == 0 && get(pipe, PAGE - 4) <= get(d, 4)
        && get(pipe, 1379) <= 16 && get(pipe, 1476) <= 16
}

unsafe fn resource(d: usize, id: u32, kind: u32) -> usize {
    let r = owner(d);
    if id == 0 || id >= LOCAL || id > get(r, 8) { return 0; }
    let a = add(r, 160 + (id - 1) % get(r, 1).max(1) * 152);
    if get(a, 0) != id || !checked(a, 38, RES) || kind != 0 && get(a, 1) != kind {
        return 0;
    }
    if kind >= 8 {
        if !matches!(kind, 8 | 32 | 64 | 128) || kind == 128 && get(a, 26) == 0 {
            return 0;
        }
        let b = resource(d, get(a, 9), 0);
        if b == 0 || get(b, 4) == 0 { return 0; }
    } else if !(1..=4).contains(&get(a, 1)) || get(a, 9) != 0 || get(a, 26) == 0
        || get(a, 7) == 0 || get(a, 7) > get(r, 7) || get(a, 6) > get(r, 7) - get(a, 7)
        || get(a, 8) >= 9 || get(a, 27) > get(r, 38) || get(a, 28) > get(r, 37)
        || kind == 1 && get(a, 17) & 4 == 0 {
        return 0;
    } else if get(a, 27) != 0 {
        let mut active = 0;
        for i in 0..get(r, 38) {
            let l = add(r, 160 + get(r, 1) * 152 + i * 28);
            let mode = get(l, 2);
            if !checked(l, 7, RES) || !matches!(mode, 1..=8)
                || !inside(get(r, 7), get(l, 3), get(l, 4)) || get(l, 4) == 0 { return 0; }
            if get(l, 0) == id {
                if get(l, 4) != get(a, 7) || mode <= 6 && get(l, 3) != get(a, 6)
                    || mode == 7 && (get(l, 5) == 0 || get(l, 5) > get(r, 37)) { return 0; }
                active += 1;
            }
        }
        if active != get(a, 27) { return 0; }
    }
    a
}

// A chunk pointer includes the tag and byte length. An invalid archive has no chunks.
unsafe fn chunk(p: usize, len: u32, tag: u32) -> usize {
    if len < 32 || get(p, 0) != DXBC || get(p, 6) > len || get(p, 7) > (len - 32) / 4 {
        return 0;
    }
    let mut found = 0;
    for i in 0..get(p, 7) {
        let off = get(p, 8 + i);
        if off > len - 8 { return 0; }
        let c = add(p, off);
        if get(c, 1) > len - off - 8 { return 0; }
        if get(c, 0) == tag { found = c; }
    }
    found
}

fn inside(n: u32, i: u32, len: u32) -> bool { i <= n && len <= n - i }

unsafe fn string(p: usize, n: u32, off: u32) -> u32 {
    for i in off..n {
        if *(add(p, i) as *const u8) == 0 { return i - off + 1; }
    }
    0
}

unsafe fn sized(b: usize, n: u32, off: u32) -> bool {
    inside(n, off, 4) && inside(n, off + 4, get(add(b, off), 0))
}

unsafe fn shader_ok(b: usize, n: u32, off: u32, so: u32) -> bool {
    if off == 0 { return true; }
    if !sized(b, n, off) || so != 0 && string(b, n, so) == 0 { return false; }
    let shader = add(b, off + 4);
    let size = get(shader - 4, 0);
    for pass in 0..3 {
        let tag = if pass == 0 { ISGN } else if pass == 1 { OSGN } else { RDEF };
        let c = chunk(shader, size, tag);
        if c == 0 { continue; }
        let len = get(c, 1);
        let start = if pass == 2 { 2 } else { 0 };
        let stride: u32 = if pass == 2 { 32 } else { 24 };
        if len < start * 4 + 8 { return false; }
        let rows = get(c, start + 2);
        let at = get(c, start + 3);
        if at > len || rows > (len - at) / stride.max(1) { return false; }
        for i in 0..rows {
            let item = add(c + 8, at + i * stride);
            if string(c + 8, len, get(item, 0)) == 0 { return false; }
        }
    }
    true
}

// Header, transient expression registers, transient native state descriptor, chunk.
// Rows use relative byte offsets so handles work at either address width.
const HEAD: u32 = 512;
const SIZE: u32 = 1;
const FIRST: u32 = 2;
const DEVICE: u32 = 3;
const REFS: u32 = 4;
const OPT: u32 = 5;
const POOL: u32 = 6;
const POOLED: u32 = 7;
const IMAGE: u32 = 8;
const SERIAL: u32 = 9;
const CHECK: u32 = 15;
const ROW: u32 = 80;
const NEXT: u32 = 0;
const ROLE: u32 = 1;
const PARENT: u32 = 2;
const KIND: u32 = 3;
const NAME: u32 = 4;
const SEM: u32 = 5;
const TY: u32 = 6;
const FLAGS: u32 = 7;
const OFFSET: u32 = 8;
const BIND: u32 = 9;
const STORAGE: u32 = 10;
const LEN: u32 = 11;
const DATA: u32 = 12;
const COUNT: u32 = 13;
const STAGE: u32 = 14;
const APPEND: u32 = 15;
const ID: u32 = 16;
const OVERRIDE: u32 = 17;
const DIRTY: u32 = 18;
const SEEN: u32 = 19;

const BUFFER: u32 = 1;
const GLOBAL: u32 = 2;
const MEMBER: u32 = 3;
const ELEMENT: u32 = 4;
const ANNOTATION: u32 = 5;
const TECH: u32 = 6;
const PASS: u32 = 7;
const ANON: u32 = 8;
const IMPORT: u32 = 9;
const CB: u32 = 8;
const SHADER: u32 = 9;
const BLEND: u32 = 10;
const DEPTH: u32 = 11;
const RASTER: u32 = 12;
const SAMPLER: u32 = 13;

unsafe fn blob(h: usize) -> usize { add(h, HEAD + 76) }
unsafe fn device(h: usize) -> usize { get(h, DEVICE) as usize * 4 }
unsafe fn pool(h: usize) -> usize { get(h, POOL) as usize * 4 }
unsafe fn row(h: usize, id: u32) -> usize { add(h, id) }
unsafe fn rid(h: usize, r: usize) -> u32 { (r - h) as u32 }
unsafe fn first(h: usize) -> usize { row(h, get(h, FIRST)) }
unsafe fn end(h: usize) -> usize { row(h, get(h, SIZE)) }
unsafe fn next(h: usize, r: usize) -> usize { row(h, get(r, NEXT)) }
unsafe fn ty(h: usize, r: usize) -> usize { add(blob(h), get(r, TY)) }
unsafe fn storage(h: usize, r: usize) -> usize { add(h, get(r, STORAGE) + ROW) }

unsafe fn digest(h: usize) -> u32 {
    let head = hash(h, CHECK, VERSION ^ h as u32);
    hash(h + 64, get(h, SIZE) / 4 - 16, head)
}

unsafe fn seal(h: usize) { put(h, CHECK, digest(h)); }

unsafe fn valid(word: u32) -> bool {
    let a = word as u64 * 4;
    let h = a as usize;
    if !fits(a, HEAD) || get(h, 0) != VERSION || get(h, REFS) == 0 { return false; }
    let n = get(h, SIZE);
    if n < HEAD + 76 || n > LIMIT || n & 3 != 0 || !fits(a, n) || a + n as u64 > usize::MAX as u64
        || get(h, FIRST) < HEAD + 76 || get(h, FIRST) > n || digest(h) != get(h, CHECK)
        || !device_span(get(h, DEVICE), a, n) {
        return false;
    }
    let mut at = get(h, FIRST);
    while at < n {
        if !inside(n, at, ROW) { return false; }
        let after = get(row(h, at), NEXT);
        if after < at + ROW || after > n { return false; }
        at = after;
    }
    true
}

unsafe fn head(word: u32) -> usize {
    if !valid(word) { return 0; }
    let h = word as usize * 4;
    if get(h, POOL) != 0 {
        let p = pool(h);
        if !valid(get(h, POOL)) || get(p, POOLED) == 0 || get(p, DEVICE) != get(h, DEVICE)
            || !apart(h as u64, get(h, SIZE), p as u64, get(p, SIZE)) { return 0; }
    }
    h
}

unsafe fn external(h: usize, a: u64, n: u32) -> bool {
    device_span(get(h, DEVICE), a, n) && apart(a, n, h as u64, get(h, SIZE))
        && (pool(h) == 0 || apart(a, n, pool(h) as u64, get(pool(h), SIZE)))
}

unsafe fn find(h: usize, id: u32) -> usize {
    if h == 0 || id < HEAD || id >= get(h, SIZE) { return 0; }
    let mut r = first(h);
    while r < end(h) && rid(h, r) < id { r = next(h, r); }
    if rid(h, r) == id { r } else { 0 }
}

unsafe fn init(h: usize, at: u32, bytes: u32, role: u32, parent: u32,
    kind: u32, name: u32, sem: u32, t: u32, flags: u32, bind: u32) -> usize {
    let r = row(h, at);
    put(r, NEXT, at + ROW + bytes);
    put(r, ROLE, role);
    put(r, PARENT, parent);
    put(r, KIND, kind);
    put(r, NAME, name);
    put(r, SEM, sem);
    put(r, TY, t);
    put(r, FLAGS, flags);
    put(r, BIND, bind);
    r
}

fn object_kind(code: u32) -> u32 {
    if code == 1 { 4 } else if (2..=4).contains(&code) { code + 8 }
    else if (5..=8).contains(&code) { SHADER }
    else if matches!(code, 9..=17 | 22 | 23) { 5 }
    else if code == 19 || code == 20 { code - 13 }
    else if code == 21 { SAMPLER } else { NONE }
}

unsafe fn type_ok(b: usize, n: u32, off: u32) -> bool {
    if !inside(n, off, 28) { return false; }
    let t = add(b, off);
    let info = get(t, 6);
    if string(b, n, get(t, 0)) == 0 || get(t, 2) > 65536 || get(t, 3) >= LIMIT
        || get(t, 4) >= LIMIT || get(t, 5) >= LIMIT { return false; }
    match get(t, 1) {
        1 => {
            let rows = info >> 8 & 7;
            let cols = info >> 11 & 7;
            (1..=3).contains(&(info & 7)) && (1..=4).contains(&(info >> 3 & 31))
                && (1..=4).contains(&rows) && (1..=4).contains(&cols)
                && (info & 7 == 3 || rows == 1) && (info & 7 != 1 || cols == 1)
                && get(t, 5) == rows * cols * 4 * get(t, 2).max(1)
        }
        2 => object_kind(info) != NONE,
        3 => info <= (n - off - 28) / 16,
        _ => false,
    }
}

// Only a bounded nesting of structures recurses. The cursor limit bounds total
// expansion even for shared subtrees. An array exposes members through each element.
unsafe fn numeric(h: usize, b: usize, n: u32, at: u32, role: u32, parent: u32,
    name: u32, sem: u32, off: u32, flags: u32, store: u32, size: u32, pos: u32,
    packed: u32, depth: u32) -> u32 {
    if depth > 32 || at > LIMIT - ROW || !type_ok(b, n, off) || string(b, n, name) == 0
        || sem != 0 && string(b, n, sem) == 0 || pos > size { return 0; }
    let t = add(b, off);
    let structure = get(t, 1) == 3;
    if get(t, 1) == 2 { return 0; }
    let info = get(t, 6);
    let kind = if structure { 0 } else { info & 7 };
    let count = get(t, 2);
    let stride = get(t, 4);
    let element = role == ELEMENT;
    let one = get(t, 5) / count.max(1);
    let mut cursor = at + ROW + if role == ANNOTATION { size } else { 0 };
    if cursor > LIMIT { return 0; }
    if h != 0 {
        let r = init(h, at, cursor - at - ROW, role, parent, kind, name, sem, off, flags,
            if flags & 4 != 0 { pos } else { 0 });
        put(r, STORAGE, store);
        put(r, OFFSET, pos);
        put(r, LEN, size);
    }
    if !element && count != 0 {
        if stride == 0 || (count - 1) as u64 * stride as u64 > (size - pos) as u64
            || one * count != get(t, 5) { return 0; }
        for i in 0..count {
            cursor = numeric(h, b, n, cursor, ELEMENT, at, name, sem, off, 0,
                store, size, pos + stride * i, if packed == NONE { NONE } else { packed + one * i },
                depth + 1);
            if cursor == 0 { return 0; }
        }
    } else if structure {
        let mut used = 0;
        for i in 0..info {
            let m = add(t, 28 + i * 16);
            let child = get(m, 3);
            if get(m, 2) > size - pos || !inside(n, child, 28) { return 0; }
            let len = get(add(b, child), 5);
            if len > one - used { return 0; }
            cursor = numeric(h, b, n, cursor, MEMBER, at, get(m, 0), get(m, 1), child, 0,
                store, size, pos + get(m, 2), if packed == NONE { NONE } else { packed + used },
                depth + 1);
            if cursor == 0 { return 0; }
            used += len;
        }
        if used != one { return 0; }
    } else {
        let columns = info >> 11 & 7;
        let rows = info >> 8 & 7;
        let column_major = kind == 3 && info & 0x4000 != 0;
        let registers = if column_major { columns } else { rows };
        let bytes = 4 * if column_major { rows } else { columns };
        if (registers - 1) * 16 + bytes > size - pos { return 0; }
        if h != 0 && packed != NONE {
            for i in 0..registers {
                copy(add(h, store + ROW + pos + i * 16), add(b, packed + i * bytes), bytes);
            }
        }
    }
    cursor
}

fn stage(state: u32) -> u32 {
    if state == 6 { 0 } else if state == 7 { 2 } else { 1 }
}

unsafe fn assignments(h: usize, b: usize, n: u32, start: u32, count: u32,
    mut at: u32, owner_id: u32, kind: u32) -> u32 {
    if h != 0 {
        put(row(h, owner_id), DATA, start);
        put(row(h, owner_id), COUNT, count);
    }
    for i in 0..count {
        let a = add(b, start + i * 16);
        let state = get(a, 0);
        let k = get(a, 2);
        let off = get(a, 3);
        if kind != 15 && get(a, 1) >= if matches!(state, 37 | 44) { 8 } else { 1 } {
            return 0;
        }
        let mut shader = 0;
        let mut so = 0;
        if k == 1 {
            if !inside(n, off, 4) || get(add(b, off), 0) > (n - off - 4) / 8 { return 0; }
        } else if k == 2 {
            if string(b, n, off) == 0 { return 0; }
        } else if matches!(k, 3..=5 | 7) {
            if !inside(n, off, 8) { return 0; }
            let x = get(add(b, off), 0);
            let y = get(add(b, off), 1);
            if k == 7 {
                if !shader_ok(b, n, x, y) { return 0; }
                shader = x;
                so = y;
            } else if string(b, n, x) == 0 || k == 4 && string(b, n, y) == 0
                || k == 5 && (!sized(b, n, y) || !expression_ok(add(b, y))) { return 0; }
        } else if k != 6 || !sized(b, n, off) || !expression_ok(add(b, off)) {
            return 0;
        }
        if kind == 15 && (6..=8).contains(&state) && (k == 1 || k == 7) {
            if at > LIMIT - ROW { return 0; }
            if h != 0 {
                let r = init(h, at, 0, ANON, owner_id, SHADER, NONE - 3, 0, 0, 0, 0);
                put(r, DATA, shader);
                put(r, COUNT, so);
                put(r, STAGE, stage(state));
                put(r, OFFSET, start + i * 16);
            }
            let extra = signature_bytes(b, shader);
            if extra > LIMIT - at - ROW { return 0; }
            if h != 0 { put(row(h, at), NEXT, at + ROW + extra); }
            at += ROW + extra;
        }
    }
    at
}

unsafe fn signature_bytes(b: usize, off: u32) -> u32 {
    if off == 0 { return 0; }
    let c = chunk(add(b, off + 4), get(add(b, off), 0), ISGN);
    if c == 0 { 0 } else { round(44 + get(c, 1)) }
}

// Low half is the next structured byte, high half the next handle. Zero is refusal.
unsafe fn objects(h: usize, b: usize, n: u32, len: u32, mut src: u32, mut at: u32,
    role: u32, parent: u32, name: u32, sem: u32, off: u32, bind: u32, flags: u32) -> u64 {
    if !type_ok(b, n, off) || get(add(b, off), 1) != 2 || string(b, n, name) == 0
        || sem != 0 && string(b, n, sem) == 0 || at > LIMIT - ROW { return 0; }
    let t = add(b, off);
    let code = get(t, 6);
    let kind = object_kind(code);
    let count = get(t, 2);
    let root = at;
    if h != 0 {
        init(h, at, 0, role, parent, kind, name, sem, off, flags, bind);
    }
    if count != 0 { at += ROW; }
    for _ in 0..count.max(1) {
        if at > LIMIT - ROW { return 0; }
        if h != 0 && count != 0 {
            init(h, at, 0, ELEMENT, root, kind, name, sem, off, 0, 0);
        }
        let bytes = if code == 8 { 8 } else if (5..=7).contains(&kind) { 0 } else { 4 };
        if !inside(len, src, bytes) { return 0; }
        let x = if bytes != 0 { get(add(b, src), 0) } else { 0 };
        let y = if bytes == 8 { get(add(b, src), 1) } else { 0 };
        src += bytes;
        if kind == 4 && string(b, n, x) == 0 || kind == SHADER && !shader_ok(b, n, x, y) {
            return 0;
        }
        if kind >= BLEND {
            if x > (len - src) / 16 { return 0; }
            at = assignments(h, b, n, src, x, at + ROW, at, kind);
            if at == 0 { return 0; }
            src += x * 16;
        } else {
            if h != 0 {
                let r = row(h, at);
                put(r, DATA, x);
                put(r, COUNT, y);
                if kind == SHADER { put(r, STAGE, stage(if code == 5 { 7 }
                    else if code == 6 { 6 } else { 8 })); }
            }
            let extra = if kind == 4 { round(string(b, n, x)) }
                else if kind == SHADER { signature_bytes(b, x) } else { 0 };
            if extra > LIMIT - at - ROW { return 0; }
            if h != 0 { put(row(h, at), NEXT, at + ROW + extra); }
            at += ROW + extra;
        }
    }
    pair(src, at)
}

unsafe fn annotations(h: usize, b: usize, n: u32, len: u32, mut src: u32,
    mut at: u32, parent: u32, pooled: u32) -> u64 {
    if !inside(len, src, 4) { return 0; }
    let count = get(add(b, src), 0);
    src += 4;
    for _ in 0..count {
        if !inside(len, src, 12) { return 0; }
        let name = get(add(b, src), 0);
        let off = get(add(b, src), 1);
        let value = get(add(b, src), 2);
        src += 8;
        if !type_ok(b, n, off) { return 0; }
        let t = add(b, off);
        if get(t, 1) == 1 {
            if !inside(n, value, get(t, 5)) { return 0; }
            at = numeric(h, b, n, at, ANNOTATION, parent, name, 0, off, pooled | 2,
                at, round(get(t, 3).max(16)), 0, value, 0);
            if at == 0 { return 0; }
            src += 4;
        } else if get(t, 1) == 2 && get(t, 6) == 1 {
            let result = objects(h, b, n, len, src, at, ANNOTATION, parent, name, 0,
                off, 0, pooled | 2);
            if result == 0 { return 0; }
            src = result as u32;
            at = (result >> 32) as u32;
        } else { return 0; }
    }
    pair(src, at)
}

unsafe fn parse(h: usize, fx: usize, bytes: u32, pooled: u32, shared: usize) -> i32 {
    if bytes < 76 || bytes > LIMIT - HEAD || !matches!(get(fx, 0), 0xfeff1001 | 0xfeff1011)
        || get(fx, 8) > bytes - 76 { return FAIL; }
    let b = fx + 76;
    let n = get(fx, 8);
    let len = bytes - 76;
    let mut src = n;
    let mut at = HEAD + round(bytes);
    macro_rules! advance {
        ($call:expr) => {{
            let both = $call;
            if both == 0 { return FAIL; }
            src = both as u32;
            at = (both >> 32) as u32;
        }};
    }
    for _ in 0..get(fx, 1) {
        if !inside(len, src, 20) || at > LIMIT - ROW { return FAIL; }
        let header = add(b, src);
        let name = get(header, 0);
        let raw = get(header, 1);
        let bind = get(header, 4);
        if raw > LIMIT - 16 || string(b, n, name) == 0 { return FAIL; }
        let size = (raw.max(16) + 15) & !15;
        if size > LIMIT - ROW - at { return FAIL; }
        let buffer = at;
        if h != 0 {
            let r = init(h, at, size, BUFFER, 0, CB, name, 0, 0,
                pooled | 4 * (bind != NONE) as u32, if bind == NONE { 0 } else { bind });
            put(r, STORAGE, at);
            put(r, LEN, size);
            put(r, DATA, src);
            put(r, DIRTY, 1);
        }
        src += 20;
        at += ROW + size;
        advance!(annotations(h, b, n, len, src, at, buffer, pooled));
        let mut packed = 0;
        for _ in 0..get(header, 3) {
            if !inside(len, src, 24) { return FAIL; }
            let v = add(b, src);
            let off = get(v, 1);
            let def = get(v, 4);
            if !type_ok(b, n, off) { return FAIL; }
            let amount = get(add(b, off), 5);
            if amount > LIMIT - packed || def != 0 && !inside(n, def, amount) { return FAIL; }
            packed += amount;
            let root = at;
            at = numeric(h, b, n, at, GLOBAL, buffer, get(v, 0), get(v, 2), off,
                pooled | (get(v, 5) & 4), buffer, size, get(v, 3),
                if def == 0 { NONE } else { def }, 0);
            if at == 0 { return FAIL; }
            src += 24;
            advance!(annotations(h, b, n, len, src, at, root, pooled));
        }
        if h != 0 { put(row(h, buffer), COUNT, packed); }
    }
    for _ in 0..get(fx, 3) {
        if !inside(len, src, 16) { return FAIL; }
        let v = add(b, src);
        let bind = get(v, 3);
        let root = at;
        advance!(objects(h, b, n, len, src + 16, at, GLOBAL, 0, get(v, 0), get(v, 2),
            get(v, 1), if bind == NONE { 0 } else { bind }, pooled | 4 * (bind != NONE) as u32));
        advance!(annotations(h, b, n, len, src, at, root, pooled));
    }
    for group in 0..2 {
        let buffer = group == 0;
        for _ in 0..get(fx, 4 + 2 * group) {
            let size = if buffer { 20 } else { 16 };
            if !inside(len, src, size) || at > LIMIT - ROW { return FAIL; }
            let v = add(b, src);
            let name = get(v, 0);
            if string(b, n, name) == 0 || !buffer && !type_ok(b, n, get(v, 1)) { return FAIL; }
            src += size;
            if buffer {
                for _ in 0..get(v, 3) {
                    if !inside(len, src, 24) || string(b, n, get(add(b, src), 0)) == 0
                        || !type_ok(b, n, get(add(b, src), 1)) { return FAIL; }
                    src += 24;
                }
            }
            if shared == 0 { return ARG; }
            let role = if buffer { BUFFER } else { GLOBAL };
            let id = named(shared, role, add(b, name));
            if id == 0 { return ARG; }
            if h != 0 { init(h, at, 0, IMPORT, id, role, name, 0, 0, 0, 0); }
            at += ROW;
        }
    }
    for _ in 0..get(fx, 7) {
        if !inside(len, src, 8) || at > LIMIT - ROW { return FAIL; }
        let tech = at;
        let name = get(add(b, src), 0);
        let passes = get(add(b, src), 1);
        if string(b, n, name) == 0 { return FAIL; }
        if h != 0 { init(h, at, 0, TECH, 0, 14, name, 0, 0, 0, 0); }
        src += 8;
        at += ROW;
        advance!(annotations(h, b, n, len, src, at, tech, pooled));
        for _ in 0..passes {
            if !inside(len, src, 8) || at > LIMIT - ROW { return FAIL; }
            let pass = at;
            let name = get(add(b, src), 0);
            let count = get(add(b, src), 1);
            if string(b, n, name) == 0 { return FAIL; }
            if h != 0 { init(h, at, 0, PASS, tech, 15, name, 0, 0, 0, 0); }
            src += 8;
            at += ROW;
            advance!(annotations(h, b, n, len, src, at, pass, pooled));
            if count > (len - src) / 16 { return FAIL; }
            at = assignments(h, b, n, src, count, at, pass, 15);
            if at == 0 { return FAIL; }
            src += count * 16;
        }
    }
    at as i32
}

unsafe fn appendix(h: usize) {
    let b = blob(h);
    let n = get(b - 76, 8);
    let mut at = round(n);
    for pass in 0..2 {
        let mut r = first(h);
        while r < end(h) {
            let after = next(h, r);
            let extra = (after - r) as u32 - ROW;
            let k = get(r, KIND);
            if extra != 0 && (k == 4 || k == SHADER) && get(r, ROLE) != IMPORT {
                let root = if get(r, ROLE) == ELEMENT { row(h, get(r, PARENT)) } else { r };
                if (get(root, ROLE) != ANNOTATION) as u32 == pass {
                    let x = get(r, DATA);
                    let dst = add(r, ROW);
                    put(r, APPEND, at);
                    if k == 4 {
                        copy(dst, add(b, x), string(b, n, x));
                    } else {
                        let c = chunk(add(b, x + 4), get(add(b, x), 0), ISGN);
                        put(dst, 0, DXBC);
                        put(dst, 5, 1);
                        put(dst, 6, 44 + get(c, 1));
                        put(dst, 7, 1);
                        put(dst, 8, 36);
                        copy(dst + 36, c, 8 + get(c, 1));
                    }
                    at += extra;
                }
            }
            r = after;
        }
    }
    put(h, IMAGE, at);
}

#[no_mangle]
pub unsafe extern "C" fn required(dev: u32, flags: u32, shared: u32,
    lo: u32, hi: u32, n: u32, asked: u32) -> i32 {
    let a = pair(lo, hi);
    if flags > 1 || flags != 0 && shared != 0 || asked == 0 { return ARG; }
    if !device_span(dev, a, n) { return BAD; }
    if shared != 0 {
        let p = head(shared);
        if p == 0 || get(p, POOLED) == 0 || get(p, DEVICE) != dev
            || get(p, REFS) >= 0x7fff_ffff { return ARG; }
        if !external(p, a, n) { return BAD; }
    }
    if n < asked { return INPUT; }
    let fx = chunk(a as usize, asked, 0x3031_5846);
    if fx == 0 { return FAIL; }
    parse(0, fx + 8, get(fx, 1), flags, shared as usize * 4)
}

#[no_mangle]
pub unsafe extern "C" fn open(word: u32, bytes: u32, dev: u32, flags: u32, shared: u32,
    lo: u32, hi: u32, n: u32, asked: u32) -> i32 {
    let dest = word as u64 * 4;
    if !device_span(dev, dest, bytes) || !fits(pair(lo, hi), n)
        || !apart(dest, bytes, pair(lo, hi), n) { return BAD; }
    let answer = required(dev, flags, shared, lo, hi, n, asked);
    if answer <= INPUT { return answer; }
    let p = shared as usize * 4;
    if p != 0 && !external(p, dest, bytes) { return BAD; }
    let size = answer as u32;
    if bytes < size { return OUTPUT; }
    if dest + size as u64 > usize::MAX as u64 { return BAD; }
    if get(dest as usize, 0) == VERSION { return STATE; }
    let fx = chunk(pair(lo, hi) as usize, asked, 0x3031_5846);
    let h = dest as usize;
    clear(h, size);
    put(h, 0, VERSION);
    put(h, SIZE, size);
    put(h, FIRST, HEAD + round(get(fx, 1)));
    put(h, DEVICE, dev);
    put(h, REFS, 1);
    put(h, POOL, shared);
    put(h, POOLED, flags);
    copy(add(h, HEAD), fx + 8, get(fx, 1));
    parse(h, fx + 8, get(fx, 1), flags, p);
    appendix(h);
    if p != 0 {
        put(p, REFS, get(p, REFS) + 1);
        seal(p);
    }
    seal(h);
    0
}

unsafe fn source(h: usize, id: u32) -> usize {
    if id & SHARED != 0 { pool(h) } else { h }
}

// Both FX10 and guest LPCSTRs have one Latin-1 code unit per byte. Pack the
// uppercase UTF-16 units low first so either side can expand sharp s to SS.
fn upper(c: u8) -> u32 {
    if matches!(c, b'a'..=b'z' | 0xe0..=0xf6 | 0xf8..=0xfe) { return (c - 32) as u32; }
    if c == 0xdf { return 0x0053_0053; }
    if c == 0xb5 { return 0x039c; }
    if c == 0xff { return 0x0178; }
    c as u32
}

unsafe fn string_eq(a: usize, b: usize, len: u32, fold: bool) -> bool {
    let mut i = 0;
    let mut j = 0;
    let mut x = 0;
    let mut y = 0;
    loop {
        if x == 0 {
            let c = *(add(a, i) as *const u8);
            x = if fold { upper(c) } else { c as u32 };
            i += 1;
        }
        if y == 0 {
            if j == len { return x == 0; }
            let c = *(add(b, j) as *const u8);
            y = if fold { upper(c) } else { c as u32 };
            j += 1;
        }
        if x == 0 || x & 0xffff != y & 0xffff { return false; }
        x >>= 16;
        y >>= 16;
    }
}

unsafe fn matches_key(h: usize, r: usize, mode: u32, key: usize, len: u32) -> bool {
    if mode == 0 { return len == 0; }
    let name = get(r, if mode == 2 { SEM } else { NAME });
    if mode == 2 && name == 0 || key == 0 || name >= LIMIT { return false; }
    string_eq(add(blob(h), name), key, len, mode == 2)
}

// Imported buffers contribute their members at the end of the global list.
// The high bit of the namespace identifies the original pool, including for writes.
unsafe fn select(h: usize, parent: u32, role: u32, mode: u32, key: usize, mut len: u32) -> u32 {
    let mut r = first(h);
    while r < end(h) {
        let k = get(r, ROLE);
        if k == IMPORT && parent == 0 && (role == BUFFER || role == GLOBAL) {
            let p = pool(h);
            let id = get(r, PARENT);
            if get(r, KIND) == role {
                if matches_key(p, row(p, id), mode, key, len) { return id | SHARED; }
                if mode == 0 { len -= 1; }
            } else if role == GLOBAL {
                let mut m = first(p);
                while m < end(p) {
                    if get(m, ROLE) == GLOBAL && get(m, PARENT) == id {
                        if matches_key(p, m, mode, key, len) { return rid(p, m) | SHARED; }
                        if mode == 0 { len -= 1; }
                    }
                    m = next(p, m);
                }
            }
        } else if (role == k || role == MEMBER && k == GLOBAL && parent != 0)
            && (role == GLOBAL || get(r, PARENT) == parent) {
            if matches_key(h, r, mode, key, len) { return rid(h, r); }
            if mode == 0 { len -= 1; }
        }
        r = next(h, r);
    }
    0
}

unsafe fn named(h: usize, role: u32, key: usize) -> u32 {
    let mut len = 0;
    while *(add(key, len) as *const u8) != 0 { len += 1; }
    select(h, 0, role, 1, key, len)
}

unsafe fn children(h: usize, parent: u32, role: u32) -> u32 {
    if role == ANNOTATION && get(h, OPT) != 0 { return 0; }
    let mut count = 0;
    let mut r = first(h);
    while r < end(h) {
        if get(r, ROLE) == role && (parent == 0 || get(r, PARENT) == parent) { count += 1; }
        r = next(h, r);
    }
    count
}

unsafe fn array(h: usize, r: usize) -> bool {
    matches!(get(r, ROLE), GLOBAL | MEMBER | ANNOTATION) && get(ty(h, r), 2) != 0
}

unsafe fn slot(h: usize, r: usize) -> usize {
    if array(h, r) { next(h, r) } else { r }
}

unsafe fn type_id(h: usize, r: usize) -> u32 {
    let mut a = first(h);
    if get(r, ROLE) != BUFFER {
        while a < r {
            let role = get(a, ROLE);
            if role == ANON && get(r, ROLE) == ANON && get(a, STAGE) == get(r, STAGE)
                || matches!(role, GLOBAL | MEMBER | ELEMENT | ANNOTATION)
                    && get(r, ROLE) != ANON && get(a, TY) == get(r, TY)
                    && (role == ELEMENT) == (get(r, ROLE) == ELEMENT) {
                return rid(h, a) | TYPE;
            }
            a = next(h, a);
        }
    }
    rid(h, r) | TYPE
}

fn invalid(role: u32) -> u32 {
    if role == BUFFER { CB } else if role == TECH { 14 }
    else if role == PASS { 15 } else { 0 }
}

// Handle 32 names the effect. Invalid handles 0..16 survive all owners.
#[no_mangle]
pub unsafe extern "C" fn lookup(word: u32, id: u32, role: u32, mode: u32,
    index: u32, lo: u32, hi: u32, n: u32) -> i32 {
    let base = head(word);
    if base == 0 { return STATE; }
    let key = pair(lo, hi);
    if !external(base, key, n) { return BAD; }
    if role == 0 || role > 7 || mode > 2 { return ARG; }
    let h = source(base, id);
    let mut parent = id & !(TYPE | SHARED);
    let is_type = id & TYPE != 0;
    let miss = (if is_type { 16 } else { invalid(role) }) as i32;
    if id == 16 && role == MEMBER { return 16; }
    if id == 32 {
        if !matches!(role, BUFFER | GLOBAL | TECH) { return miss; }
        parent = 0;
    } else {
        let r = find(h, parent);
        if r == 0 || get(r, ROLE) == IMPORT || matches!(role, BUFFER | GLOBAL | TECH)
            || is_type && role != MEMBER { return miss; }
        if role == MEMBER && array(h, r) {
            if !is_type { return miss; }
            parent = rid(h, slot(h, r));
        }
    }
    if get(h, OPT) != 0 && (role == ANNOTATION || mode != 0 && matches!(role, TECH | PASS)) {
        return miss;
    }
    let got = select(h, parent, role, mode, key as usize, if mode == 0 { index } else { n });
    if got == 0 { return miss; }
    let handle = if is_type { type_id(h, row(h, got)) } else { got };
    (handle | (id & SHARED)) as i32
}

#[no_mangle]
pub unsafe extern "C" fn property(word: u32, id: u32, op: u32, arg: u32) -> i32 {
    let base = head(word);
    if base == 0 { return STATE; }
    if id == 32 {
        return match op {
            0 => 1,
            1 => 32,
            2 => get(base, IMAGE) as i32,
            3 => get(base, OPT) as i32,
            4 => get(base, POOLED) as i32,
            5 => get(base, REFS) as i32,
            6 => { put(base, OPT, 1); seal(base); 0 }
            7 if get(base, REFS) < 0x7fff_ffff => {
                put(base, REFS, get(base, REFS) + 1);
                seal(base);
                get(base, REFS) as i32
            }
            8 => get(base, SERIAL) as i32,
            9 => get(base, DEVICE) as i32,
            10 => get(blob(base) - 76, 0) as i32,
            _ => ARG,
        };
    }
    let h = source(base, id);
    let r = find(h, id & !(TYPE | SHARED));
    let live = r != 0 && get(r, ROLE) != IMPORT && (id & TYPE == 0
        || get(r, KIND) <= SAMPLER && type_id(h, r) == (id & !SHARED));
    if op == 0 { return live as i32; }
    if op == 1 {
        return (if !live { id } else if id & TYPE != 0 { 16 } else { get(r, KIND) }) as i32;
    }
    if op == 2 && arg <= SAMPLER {
        return (if live && id & TYPE == 0 && get(r, KIND) == arg { id } else { arg }) as i32;
    }
    if op == 3 {
        return (if live && id & TYPE == 0 && get(r, KIND) <= SAMPLER {
            type_id(h, r) | (id & SHARED)
        } else { 16 }) as i32;
    }
    if op == 4 {
        let store = if live { get(r, STORAGE) } else { 0 };
        return (if store != 0 && get(row(h, store), ROLE) == BUFFER && store != rid(h, r) {
            store | (id & SHARED)
        } else { CB }) as i32;
    }
    if matches!(op, 11 | 12) && (id & TYPE != 0 || id == 16) {
        if !live { return -1; }
        let parent = rid(h, slot(h, r));
        let member = select(h, parent, MEMBER, 0, 0, arg);
        if member == 0 { return -1; }
        let name = get(row(h, member), if op == 11 { NAME } else { SEM });
        return if op == 12 && name == 0 { -1 } else { name as i32 };
    }
    if !live { return FAIL; }
    match op {
        5 => get(r, LEN) as i32,
        6 => get(r, DIRTY) as i32,
        7 => get(r, NAME) as i32,
        8 => if get(r, SEM) == 0 { -1 } else { get(r, SEM) as i32 },
        9 => get(r, ROLE) as i32,
        10 => get(slot(h, r), STAGE) as i32,
        _ => ARG,
    }
}

fn object_svt(x: u32) -> u32 {
    // SVT codes in FX object order, eight bytes per immediate.
    let codes = if x < 8 { 0x1510_0f16_1718_0400u64 }
        else if x < 16 { 0x2120_1d07_1c06_0515u64 } else { 0x2219_0a1f_1e00_0908u64 };
    (codes >> ((x & 7) * 8)) as u32 & 255
}

unsafe fn type_desc(h: usize, r: usize, dst: usize) {
    clear(dst, 40);
    put(dst, 1, 4);
    if get(r, ROLE) == BUFFER {
        let v = add(blob(h), get(r, DATA));
        let texture = get(v, 2) & 1;
        put(dst, 0, NONE - 1 - texture);
        put(dst, 2, 26 + texture);
        put(dst, 4, get(v, 3));
        put(dst, 7, get(r, COUNT));
        put(dst, 8, get(v, 1));
        put(dst, 9, get(v, 1));
        return;
    }
    if get(r, ROLE) == ANON {
        let s = get(r, STAGE);
        put(dst, 0, NONE - 4 - s);
        put(dst, 2, if s == 0 { 16 } else if s == 1 { 21 } else { 15 });
        return;
    }
    let t = ty(h, r);
    let info = get(t, 6);
    let count = get(t, 2);
    let element = get(r, ROLE) == ELEMENT;
    put(dst, 0, get(t, 0));
    put(dst, 3, if element { 0 } else { count });
    put(dst, 7, get(t, 5) / if element { count.max(1) } else { 1 });
    put(dst, 8, get(t, 3).wrapping_sub(if element { count.saturating_sub(1) * get(t, 4) }
        else { 0 }));
    put(dst, 9, get(t, 4));
    if get(t, 1) == 1 {
        let base = info >> 3 & 31;
        put(dst, 1, (info & 7) - 1 + (info & 7 == 3 && info & 0x4000 != 0) as u32);
        put(dst, 2, if base == 3 { 19 } else if base == 4 { 1 } else { 4 - base });
        put(dst, 5, info >> 8 & 7);
        put(dst, 6, info >> 11 & 7);
    } else if get(t, 1) == 2 {
        put(dst, 2, object_svt(info));
    } else {
        put(dst, 1, 5);
        put(dst, 4, info);
    }
}

#[no_mangle]
pub unsafe extern "C" fn image(word: u32, lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let raw = pair(lo, hi);
    if !external(h, raw, n) { return BAD; }
    if n < get(h, IMAGE) { return OUTPUT; }
    let dst = raw as usize;
    let len = get(blob(h) - 76, 8);
    clear(dst, get(h, IMAGE));
    copy(dst, blob(h), len);
    let mut r = first(h);
    while r < end(h) {
        if get(r, APPEND) != 0 {
            copy(add(dst, get(r, APPEND)), add(r, ROW), (next(h, r) - r) as u32 - ROW);
        }
        r = next(h, r);
    }
    0
}

// JS truncates then reduces modulo 2^32. Rust's float cast alone would saturate.
fn integer(x: f32) -> u32 {
    let v = x.to_bits();
    let e = (v >> 23 & 255) as i32 - 127;
    if !(0..55).contains(&e) { return 0; }
    let m = (v & 0x7fffff) | 0x800000;
    let u = if e < 23 { m >> (23 - e) } else { m << (e - 23) };
    if v >= LOCAL { u.wrapping_neg() } else { u }
}

fn truth(v: bool) -> u32 { (v as u32).wrapping_neg() }

fn convert(bits: u32, from: u32, to: u32) -> u32 {
    if from == to { return bits; }
    let x = f32::from_bits(bits);
    if to == 4 { return truth(if from == 1 { x != 0.0 } else { bits != 0 }); }
    let word = if from == 4 { truth(bits != 0) } else { bits };
    if to == 1 { (word as i32 as f32).to_bits() }
    else if from == 1 { integer(x) } else { word }
}

unsafe fn own_slot(h: usize, r: usize, i: u32) -> usize {
    if i == 0 { return slot(h, r); }
    let root = if get(r, ROLE) == ELEMENT { get(r, PARENT) } else { rid(h, r) };
    let mut s = slot(h, r);
    if get(s, ROLE) != ELEMENT { return 0; }
    if matches!(get(s, KIND), 5..=7) {
        let parent = row(h, root);
        let index = (rid(h, s) - root) / ROW - 1;
        return if i < get(ty(h, parent), 2) - index { add(s, i * ROW) } else { 0 };
    }
    for _ in 0..i {
        s = next(h, s);
        if s == end(h) || get(s, ROLE) != ELEMENT || get(s, PARENT) != root { return 0; }
    }
    s
}

#[no_mangle]
pub unsafe extern "C" fn values(word: u32, id: u32, write: u32, format: u32,
    start: u32, count: u32, lo: u32, hi: u32, n: u32) -> i32 {
    let base = head(word);
    if base == 0 { return STATE; }
    let raw = pair(lo, hi);
    if !external(base, raw, n) { return BAD; }
    let h = source(base, id);
    let r = find(h, id & !SHARED);
    if r == 0 || get(r, ROLE) == IMPORT { return FAIL; }
    let k = get(r, KIND);
    if write > 1 || format > 6 { return ARG; }
    if format == 6 {
        if write != 0 || k != 4 { return FAIL; }
        if count > n / 4 { return OUTPUT; }
        for i in 0..count {
            let s = own_slot(h, r, start.saturating_add(i));
            put(raw as usize, i, if s == 0 { NONE - 7 } else { get(s, APPEND) });
        }
        return 0;
    }
    if get(r, STORAGE) == 0 { return FAIL; }
    let size = get(r, LEN);
    let pos = get(r, OFFSET);
    let data = storage(h, r);
    let short = if write == 0 { OUTPUT } else { INPUT };
    if format == 0 {
        let room = (size - pos).saturating_sub(start);
        let bytes = count.min(room);
        if n < bytes { return short; }
        if room == 0 { return 0; }
        let p = add(data, pos + start);
        if write == 0 { copy(raw as usize, p, bytes); } else { copy(p, raw as usize, bytes); }
    } else {
        let matrix = format >= 4;
        if matrix && k != 3 || !matrix && !matches!(k, 1 | 2) { return FAIL; }
        let t = ty(h, r);
        let info = get(t, 6);
        let rows = info >> 8 & 7;
        let cols = info >> 11 & 7;
        let stride = get(t, 4);
        let column_major = matrix && info & 0x4000 != 0;
        let width = if matrix { 16 } else { cols };
        if count as u64 * width as u64 * 4 > n as u64 { return short; }
        let from = if format == 3 { 4 } else { format };
        let to = info >> 3 & 31;
        for i in 0..count {
            let addr = pos as u64 + (start as u64 + i as u64) * stride as u64;
            for y in 0..rows {
                for x in 0..cols {
                    let offset = addr + (if column_major { x * 16 + y * 4 }
                        else { y * 16 + x * 4 }) as u64;
                    let j = width * i + if format == 5 { x * 4 + y } else { y * 4 + x };
                    if write == 0 {
                        let bits = if offset + 4 <= size as u64 {
                            get(add(data, offset as u32), 0)
                        } else { 0 };
                        put(raw as usize, j, if matrix { bits } else { convert(bits, to, from) });
                    } else if offset + 4 <= size as u64 {
                        let bits = get(raw as usize, j);
                        put(add(data, offset as u32), 0,
                            if matrix { bits } else { convert(bits, from, to) });
                    }
                }
            }
        }
    }
    if write != 0 {
        let store = row(h, get(r, STORAGE));
        if get(store, ROLE) == BUFFER { put(store, DIRTY, 1); }
        seal(h);
    }
    0
}

// FXLC. Resolve register reads against CTAB on demand. Only the 16 result words
// and 64 temporaries need real registers, in the caller's effect place.
const CTAB: u32 = 0x4241_5443;
const CLI4: u32 = 0x3449_4c43;
const FXLC: u32 = 0x434c_5846;

unsafe fn expression_ok(p: usize) -> bool {
    let size = get(p, 0);
    let c = chunk(p + 4, size, FXLC);
    if c == 0 || get(c, 1) < 4 { return false; }
    let table = chunk(p + 4, size, CTAB);
    if table != 0 {
        let len = get(table, 1);
        if len < 28 { return false; }
        let count = get(table, 5);
        let off = get(table, 6);
        if off > len || count > (len - off) / 20 { return false; }
        for i in 0..count {
            if string(table + 8, len, get(add(table + 8, off + i * 20), 0)) == 0 {
                return false;
            }
        }
    }
    let mut off = 4;
    for _ in 0..get(c, 2) {
        // Header and destination are mandatory. Bound the variable input list
        // before multiplying. The token's lane count is independent of its size.
        if !inside(get(c, 1), off, 20) { return false; }
        let a = add(c + 8, off);
        let op = get(a, 0) >> 20 & 0x7ff;
        let args = get(a, 1);
        if args == 0 || args > (get(c, 1) - off - 20) / 12 { return false; }
        let arity = match op {
            0x100 | 0x101 | 0x103..=0x10c | 0x112 | 0x120 | 0x121
                | 0x130..=0x133 | 0x137 | 0x139 | 0x13a => 1,
            0x200 | 0x201 | 0x204..=0x206 | 0x208 | 0x210..=0x216 | 0x219 | 0x21a
                | 0x21d..=0x220 | 0x230 | 0x231 | 0x233..=0x236 | 0x500 => 2,
            0x301 => 3,
            0x70e if args & 1 == 0 => args,
            _ => return false,
        };
        if args != arity { return false; }
        for i in 0..=args {
            let table = get(a, 3 + i * 3);
            if get(a, 2 + i * 3) != 0 || !matches!(table, 4 | 7)
                && (i == args || !matches!(table, 1 | 2)) { return false; }
        }
        off += 20 + args * 12;
    }
    true
}

unsafe fn numeric_word(h: usize, r: usize, offset: u64) -> u32 {
    let pos = get(r, OFFSET) as u64 + offset;
    if pos + 4 <= get(r, LEN) as u64 { get(add(storage(h, r), pos as u32), 0) } else { 0 }
}

unsafe fn load(h: usize, a: usize, i: u32, lane: u32, lit: usize, table: usize) -> u32 {
    let op = get(a, 0) >> 20 & 0x7ff;
    let broadcast = (0x130..=0x13a).contains(&op)
        || get(a, 0) >= LOCAL && i == 0 && get(a, 1) > 1 && op != 0x70e;
    let pos = get(a, 4 + i * 3).saturating_add(if broadcast { 0 } else { lane });
    match get(a, 3 + i * 3) {
        1 if lit != 0 && get(lit, 1) >= 4 && pos < get(lit, 1) / 4 - 1
            && pos < get(lit, 2) => get(lit, 3 + pos),
        2 if table != 0 => {
            for j in (0..get(table, 5)).rev() {
                let input = add(table + 8, get(table, 6) + j * 20);
                let start = (get(input, 1) >> 16) * 4;
                if pos >= start && pos - start < (get(input, 2) & 65535) * 4 {
                    let id = named(h, GLOBAL, add(table + 8, get(input, 0)));
                    let base = source(h, id);
                    let r = row(base, id & !SHARED);
                    if id != 0 && matches!(get(r, KIND), 1..=3) {
                        let offset = 4 * (pos - start);
                        return if offset + 4 <= get(ty(base, r), 3) {
                            numeric_word(base, r, offset as u64)
                        } else { 0 };
                    }
                }
            }
            0
        }
        4 if pos < 16 => get(h, 16 + pos),
        7 if pos < 64 => get(h, 32 + pos),
        _ => 0,
    }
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

fn calc(op: u32, a: u32, b: u32, c: u32) -> u32 {
    let x = f32::from_bits(a) as f64;
    let y = f32::from_bits(b) as f64;
    let i = a as i32;
    let j = b as i32;
    let value = match op {
        0x100 => return a,
        0x101 => -x,
        0x103 => 1.0 / x,
        0x104 => x - floor(x),
        0x105 => exponent(x),
        0x106 => logarithm(x),
        0x107 => 1.0 / root(x),
        0x108 | 0x109 => sine(x as f32, op == 0x109),
        0x10a => angle(x, root(1.0 - x * x)),
        0x10b => angle(root(1.0 - x * x), x),
        0x10c => angle(x, 1.0),
        0x112 => root(x),
        0x120 => return a.wrapping_neg(),
        0x121 => return !a,
        0x130 => i as f64,
        0x131 => a as f64,
        0x132 => return x as i32 as u32,
        0x133 => return x as u32,
        0x137 => return truth(x != 0.0),
        0x139 => floor(x),
        0x13a => -floor(-x),
        0x200 | 0x201 if x.is_nan() || y.is_nan() => f64::NAN,
        0x200 if x == y => return a | b,
        0x201 if x == y => return a & b,
        0x200 => x.min(y),
        0x201 => x.max(y),
        0x204 => x + y,
        0x205 => x * y,
        0x206 => angle(x, y),
        0x208 => x / y,
        0x210 => return truth(i < j),
        0x211 => return truth(i >= j),
        0x212 => return truth(a == b),
        0x213 => return truth(a != b),
        0x214 => return truth(a >= b),
        0x215 => return truth(a < b),
        0x216 => return a.wrapping_add(b),
        0x219 => return a.wrapping_mul(b),
        0x21a => return if b == 0 { NONE } else { a / b.max(1) },
        0x21d => return i.min(j) as u32,
        0x21e => return i.max(j) as u32,
        0x21f => return a.min(b),
        0x220 => return a.max(b),
        0x230 => return a & b,
        0x231 => return a | b,
        0x233 => return a ^ b,
        0x234 => return a << (b & 31),
        0x235 => return (i >> (b & 31)) as u32,
        0x236 => return a >> (b & 31),
        _ => return if a != 0 { b } else { c },
    };
    (value as f32).to_bits()
}

unsafe fn evaluate(h: usize, p: usize) {
    let c = chunk(p + 4, get(p, 0), FXLC);
    let lit = chunk(p + 4, get(p, 0), CLI4);
    let table = chunk(p + 4, get(p, 0), CTAB);
    let mut a = c + 12;
    for _ in 0..get(c, 2) {
        let args = get(a, 1);
        let count = get(a, 0) & 65535;
        let op = get(a, 0) >> 20 & 0x7ff;
        let dst = if get(a, 3 + args * 3) == 4 { 16 } else { 32 };
        let limit: u32 = if dst == 16 { 16 } else { 64 };
        let offset = get(a, 4 + args * 3);
        if op == 0x500 || op == 0x70e {
            let dot = op == 0x500;
            let mut sum = 0.0f32;
            for j in 0..if dot { count } else { args / 2 } {
                let lane = if dot { j } else { 0 };
                let x = load(h, a, if dot { 0 } else { j }, lane, lit, table);
                let y = load(h, a, if dot { 1 } else { args / 2 + j }, lane, lit, table);
                sum += f32::from_bits(x) * f32::from_bits(y);
            }
            if offset < limit { put(h, dst + offset, sum.to_bits()); }
        } else {
            // JS drops out-of-range stores. Only a dot reduces all lanes to one word.
            for j in 0..count.min(limit.saturating_sub(offset)) {
                let x = load(h, a, 0, j, lit, table);
                let y = if args > 1 { load(h, a, 1, j, lit, table) } else { 0 };
                let z = if args > 2 { load(h, a, 2, j, lit, table) } else { 0 };
                put(h, dst + offset + j, calc(op, x, y, z));
            }
        }
        a = add(a, 20 + args * 12);
    }
}

#[no_mangle]
pub unsafe extern "C" fn expression(word: u32, lo: u32, hi: u32, n: u32,
    dst_lo: u32, dst_hi: u32, bytes: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let src = pair(lo, hi);
    let dst = pair(dst_lo, dst_hi);
    if !external(h, src, n) || !external(h, dst, bytes) || !apart(src, n, dst, bytes) {
        return BAD;
    }
    if n < 4 || get(src as usize, 0) > n - 4 { return INPUT; }
    if !expression_ok(src as usize) { return -1; }
    if bytes < 64 { return OUTPUT; }
    evaluate(h, src as usize);
    copy(dst as usize, h + 64, 64);
    clear(h + 64, 320);
    0
}

unsafe fn assignment(h: usize, r: usize, state: u32) -> usize {
    for i in 0..get(r, COUNT) {
        let a = add(blob(h), get(r, DATA) + i * 16);
        if get(a, 0) == state { return a; }
    }
    0
}

unsafe fn result(h: usize, p: usize, lane: u32) -> u32 {
    evaluate(h, p);
    let value = get(h, 16 + lane);
    clear(h + 64, 320);
    value
}

unsafe fn as_field(bits: u32, kind: u32, want: u32) -> u32 {
    if kind == 0 { return bits; }
    if want == 4 { return (convert(bits, kind, 4) != 0) as u32; }
    if want == 1 {
        if kind == 1 { return bits; }
        return if kind == 2 { (bits as i32 as f32).to_bits() } else { (bits as f32).to_bits() };
    }
    if kind == 1 { integer(f32::from_bits(bits)) } else { bits }
}

// Return variable handle and element. Constant indices into numeric storage
// are in dwords and are handled separately by field().
unsafe fn pick(h: usize, a: usize) -> u64 {
    if a == 0 { return 0; }
    let kind = get(a, 2);
    if !matches!(kind, 2..=5) {
        if !matches!(get(a, 0), 6..=8) || !matches!(kind, 1 | 7) { return 0; }
        let mut r = first(h);
        let null = kind == 1 || get(add(blob(h), get(a, 3)), 0) == 0;
        while r < end(h) {
            if get(r, ROLE) == ANON && (get(r, OFFSET) == (a - blob(h)) as u32
                || null && get(r, DATA) == 0 && get(r, STAGE) == stage(get(a, 0))) {
                return rid(h, r) as u64;
            }
            r = next(h, r);
        }
        return 0;
    }
    let b = blob(h);
    let p = add(b, get(a, 3));
    let id = named(h, GLOBAL, if kind == 2 { p } else { add(b, get(p, 0)) });
    if id == 0 || kind == 2 { return id as u64; }
    let base = source(h, id);
    let r = row(base, id & !SHARED);
    let x = get(p, 1);
    let mut index = if kind == 3 { x } else if kind == 5 { result(h, add(b, x), 0) }
        else {
            let other = named(h, GLOBAL, add(b, x));
            let owner = source(h, other);
            let v = row(owner, other & !SHARED);
            if other != 0 && matches!(get(v, KIND), 1..=3) {
                as_field(numeric_word(owner, v, 0), get(ty(owner, v), 6) >> 3 & 31, 3)
            } else { 0 }
        };
    if index >= get(ty(base, r), 2) { index = 0; }
    pair(id, index)
}

unsafe fn chosen(h: usize, picked: u64, kind: u32) -> usize {
    let id = picked as u32;
    if id == 0 { return 0; }
    let base = source(h, id);
    let r = row(base, id & !SHARED);
    if get(r, KIND) != kind { return 0; }
    own_slot(base, r, (picked >> 32) as u32)
}

unsafe fn field(h: usize, a: usize, lane: u32, want: u32) -> u32 {
    if a == 0 { return 0; }
    let k = get(a, 2);
    let p = add(blob(h), get(a, 3));
    if k == 1 {
        if lane >= get(p, 0) { return 0; }
        return as_field(get(p, 2 + lane * 2), get(p, 1 + lane * 2), want);
    }
    if k == 6 { return result(h, p, lane); }
    let picked = pick(h, a);
    let id = picked as u32;
    if id == 0 { return 0; }
    let base = source(h, id);
    let r = row(base, id & !SHARED);
    if !matches!(get(r, KIND), 1..=3) { return 0; }
    let t = ty(base, r);
    let info = get(t, 6);
    let start = if k == 3 { get(p, 1) as u64 * 4 } else { (picked >> 32) * get(t, 4) as u64 };
    let component = if (info >> 8 & 7) * (info >> 11 & 7) <= 1 { 0 } else { lane * 4 };
    as_field(numeric_word(base, r, start + component as u64), info >> 3 & 31, want)
}

fn state_bytes(k: u32) -> u32 {
    if k == BLEND { 68 } else if k == RASTER { 40 } else { 52 }
}

unsafe fn backing(h: usize, r: usize, dst: usize) {
    let k = get(r, KIND);
    clear(dst, state_bytes(k));
    if k == RASTER {
        put(dst, 0, 3);
        put(dst, 1, 3);
        put(dst, 6, 1);
    } else if k == DEPTH {
        put(dst, 0, 1);
        put(dst, 1, 1);
        put(dst, 2, 2);
        put(dst, 4, 65535);
        for i in 5..13 { put(dst, i, 1 + 7 * (i % 4 == 0) as u32); }
    } else if k == BLEND {
        for i in 9..15 { put(dst, i, if i % 3 == 2 { 1 } else { 5 + i % 3 }); }
        put(dst, 15, 0x0f0f0f0f);
        put(dst, 16, 0x0f0f0f0f);
    } else {
        for i in 1..4 { put(dst, i, 1); }
        put(dst, 5, 16);
        put(dst, 6, 1);
        put(dst, 12, 0x7f7fffff);
    }
    for i in 0..get(r, COUNT) {
        let a = add(blob(h), get(r, DATA) + i * 16);
        let state = get(a, 0);
        let index = get(a, 1);
        if get(a, 2) != 1 && get(a, 2) != 6 {
            let id = pick(h, a) as u32;
            if id == 0 || !matches!(get(row(source(h, id), id & !SHARED), KIND), 1..=3) {
                continue;
            }
        }
        let offset = if k == RASTER && (12..22).contains(&state) { state - 12 }
            else if k == DEPTH && (22..36).contains(&state) {
                if state == 26 || state == 27 {
                    *((dst + 16 + (state - 26) as usize) as *mut u8) = field(h, a, 0, 3) as u8;
                    continue;
                }
                state - 22 - (state > 27) as u32
            } else if k == BLEND && (36..45).contains(&state) {
                if state == 44 {
                    *(add(dst, 60 + index) as *mut u8) = field(h, a, 0, 3) as u8;
                    continue;
                }
                if state == 36 { 0 } else if state == 37 { 1 + index } else { state - 29 }
            } else if k == SAMPLER && (45..55).contains(&state) {
                state - 45 + 3 * (state > 52) as u32
            } else { continue; };
        let want = if matches!(state, 16 | 17 | 49 | 52..=54) { 1 }
            else if matches!(state, 14 | 18..=22 | 25 | 36 | 37) { 4 } else { 3 };
        for j in 0..if state == 52 { 4 } else { 1 } {
            put(dst, offset + j, field(h, a, j, want));
        }
    }
}

unsafe fn flat(h: usize, r: usize, mut index: u32) -> usize {
    let kind = get(r, KIND);
    let mut s = slot(h, r);
    if index == 0 { return s; }
    if get(s, ROLE) == ANON && get(s, DATA) == 0 { return 0; }
    loop {
        s = next(h, s);
        if s >= end(h) { return 0; }
        if get(s, KIND) == kind && !array(h, s)
            && !(get(s, ROLE) == ANON && get(s, DATA) == 0) {
            index -= 1;
            if index == 0 { return s; }
        }
    }
}

unsafe fn shader_chunk(h: usize, s: usize, tag: u32) -> usize {
    if s == 0 || get(s, DATA) == 0 { return 0; }
    let p = add(blob(h), get(s, DATA));
    chunk(p + 4, get(p, 0), tag)
}

unsafe fn signature(dst: usize, i: u32, s: usize) {
    let has = s != 0 && get(s, APPEND) != 0;
    put(dst, i, if has { get(s, APPEND) } else { NONE });
    put(dst, i + 1, if has { get(add(s, ROW), 6) } else { 0 });
}

unsafe fn shader_desc(h: usize, s: usize, dst: usize) {
    let show = get(h, OPT) == 0 && get(s, DATA) != 0;
    let at = get(s, DATA);
    put(dst, 0, if get(s, APPEND) == 0 { NONE } else { get(s, APPEND) });
    put(dst, 1, (get(s, ROLE) == ANON && at != 0) as u32);
    put(dst, 2, if show { at + 4 } else { NONE });
    put(dst, 3, if show { get(add(blob(h), at), 0) } else { 0 });
    put(dst, 4, if show && get(s, COUNT) != 0 { get(s, COUNT) } else { NONE });
    for i in 0..2 {
        let c = shader_chunk(h, s, if i == 0 { ISGN } else { OSGN });
        put(dst, 5 + i, if show && c != 0 { get(c, 2) } else { 0 });
    }
}

unsafe fn desc_effect(h: usize, dst: usize) {
    let mut shared_cb = 0;
    let mut shared_vars = 0;
    let mut r = first(h);
    while r < end(h) {
        if get(r, ROLE) == IMPORT {
            if get(r, KIND) == BUFFER {
                shared_cb += 1;
                shared_vars += children(pool(h), get(r, PARENT), GLOBAL);
            } else { shared_vars += 1; }
        }
        r = next(h, r);
    }
    put(dst, 0, (pool(h) != 0) as u32);
    put(dst, 1, children(h, 0, BUFFER));
    put(dst, 2, shared_cb);
    put(dst, 3, children(h, 0, GLOBAL));
    put(dst, 4, shared_vars);
    put(dst, 5, children(h, 0, TECH));
}

#[no_mangle]
pub unsafe extern "C" fn describe(word: u32, id: u32, op: u32, index: u32, element: u32,
    lo: u32, hi: u32, n: u32) -> i32 {
    let base = head(word);
    if base == 0 { return STATE; }
    let raw = pair(lo, hi);
    if !external(base, raw, n) { return BAD; }
    let dst = raw as usize;
    if id == 32 && op == 0 {
        if dst == 0 { return ARG; }
        if n < 24 { return OUTPUT; }
        desc_effect(base, dst);
        return 0;
    }
    let h = source(base, id);
    let handle = id & !(SHARED | TYPE);
    let r = find(h, handle);
    if r == 0 || get(r, ROLE) == IMPORT { return FAIL; }
    let k = get(r, KIND);
    if id & TYPE != 0 {
        if k > SAMPLER || op != 0 || type_id(h, r) != (id & !SHARED) { return FAIL; }
        if dst == 0 { return ARG; }
        if n < 40 { return OUTPUT; }
        type_desc(h, r, dst);
        return 0;
    }
    if op == 0 {
        let len = if k == 14 { 12 } else if k == 15 { 40 } else { 24 };
        if dst == 0 { return ARG; }
        if n < len { return OUTPUT; }
        let name = if get(h, OPT) != 0 && k >= 14 { NONE } else { get(r, NAME) };
        let annotations = children(h, handle, ANNOTATION);
        put(dst, 0, name);
        if k == 14 {
            put(dst, 1, children(h, handle, PASS));
            put(dst, 2, annotations);
        } else if k == 15 {
            put(dst, 1, annotations);
            signature(dst, 2, chosen(h, pick(h, assignment(h, r, 6)), SHADER));
            put(dst, 4, field(h, assignment(h, r, 9), 0, 3));
            put(dst, 5, field(h, assignment(h, r, 11), 0, 3));
            let a = assignment(h, r, 10);
            for i in 0..4 { put(dst, 6 + i, field(h, a, i, 1)); }
        } else {
            put(dst, 1, if get(r, SEM) == 0 { NONE } else { get(r, SEM) });
            put(dst, 2, get(r, FLAGS));
            put(dst, 3, annotations);
            put(dst, 4, if get(r, ROLE) == ANON { 0 } else { get(r, OFFSET) });
            put(dst, 5, get(r, BIND));
        }
        return 0;
    }
    if op == 1 && k == 15 && (6..=8).contains(&index) {
        if dst == 0 { return ARG; }
        if n < 8 { return OUTPUT; }
        let picked = pick(h, assignment(h, r, index));
        let valid = chosen(h, picked, SHADER) != 0;
        put(dst, 0, if valid { picked as u32 } else { SHADER });
        put(dst, 1, if valid { (picked >> 32) as u32 } else { 0 });
        return 0;
    }
    if !(SHADER..=SAMPLER).contains(&k) { return FAIL; }
    let s = flat(h, r, index);
    if s == 0 { return FAIL; }
    if op == 2 && k != SHADER {
        if dst == 0 { return ARG; }
        if n < state_bytes(k) { return OUTPUT; }
        backing(h, s, dst);
    } else if op == 3 && k == SHADER {
        if dst == 0 { return ARG; }
        if n < 28 { return OUTPUT; }
        shader_desc(h, s, dst);
    } else if matches!(op, 4 | 5) && k == SHADER {
        let c = shader_chunk(h, s, if op == 4 { ISGN } else { OSGN });
        if get(s, DATA) == 0 { return CALL; }
        let p = add(blob(h), get(s, DATA));
        if c == 0 && chunk(p + 4, get(p, 0), ISGN) == 0
            && chunk(p + 4, get(p, 0), 0x52444853) == 0 { return CALL; }
        if c == 0 || element >= get(c, 2) || dst == 0 { return ARG; }
        if n < 28 { return OUTPUT; }
        let a = add(c + 8, get(c, 3) + element * 24);
        put(dst, 0, (c + 8 - blob(h)) as u32 + get(a, 0));
        copy(dst + 4, a + 4, 16);
        put(dst, 5, get(a, 5) & 255);
        put(dst, 6, get(a, 5) >> 8 & 255);
    } else if op == 6 && k == SHADER {
        if get(s, DATA) == 0 { return CALL; }
        let p = add(blob(h), get(s, DATA));
        if n < get(p, 0) { return OUTPUT; }
        copy(dst, p + 4, get(p, 0));
    } else { return FAIL; }
    0
}

// Compare a materialized W6 state with the current backing store. Device rows
// canonicalize disabled fields and expand the blend descriptor to eight faces.
unsafe fn canonical(a: usize, k: u32, i: u32) -> u32 {
    if k == BLEND {
        if i == 0 { return (get(a, 0) != 0) as u32; }
        let target = (i - 2) / 8;
        let field = (i - 2) % 8;
        let enabled = get(a, target + 1) != 0;
        if field == 0 { return enabled as u32; }
        if field == 7 { return *(add(a, 60 + target) as *const u8) as u32; }
        return if enabled { get(a, 8 + field) } else { 1 + matches!(field, 1 | 4) as u32 };
    }
    let v = get(a, i);
    if k == DEPTH {
        if i == 0 || i == 3 { return (v != 0) as u32; }
        if i <= 2 && get(a, 0) == 0 { return i; }
        if i >= 4 && get(a, 3) == 0 {
            return if i == 4 { 65535 } else { 1 + 7 * (i % 4 == 0) as u32 };
        }
    }
    if k == RASTER && (i == 2 || i >= 6) { return (v != 0) as u32; }
    if k == SAMPLER {
        if i == 5 && get(a, 0) & 64 == 0 { return 0; }
        if i == 6 && get(a, 0) & 128 == 0 { return 1; }
        if (7..=10).contains(&i) && get(a, 1) != 4 && get(a, 2) != 4 && get(a, 3) != 4 {
            return 0;
        }
    }
    v
}

unsafe fn same(h: usize, r: usize, o: usize) -> bool {
    let k = get(r, KIND);
    if k == SHADER {
        let p = add(blob(h), get(r, DATA));
        if get(r, DATA) == 0 || get(p, 0) != get(o, 7) { return false; }
        let src = wide(o, 5) as usize;
        for i in 0..get(p, 0) {
            if *(add(src, i) as *const u8) != *(add(p + 4, i) as *const u8) { return false; }
        }
        return true;
    }
    let a = h + 384;
    backing(h, r, a);
    let mut equal = true;
    for i in 0..if k == BLEND { 66 } else { state_bytes(k) / 4 } {
        if k == BLEND && i == 1 { continue; }
        let x = canonical(a, k, i);
        let y = get(o, 9 + i);
        if x == y { continue; }
        if (k == RASTER && matches!(i, 4 | 5) || k == SAMPLER && (i == 4 || i >= 7))
            && ((x | y) & 0x7fff_ffff == 0 || x & y & 0x7f80_0000 == 0x7f80_0000) { continue; }
        equal = false;
        break;
    }
    clear(a, state_bytes(k));
    equal
}

unsafe fn shader_intact(o: usize) -> bool {
    let a = wide(o, 5) as usize;
    let n = get(o, 7);
    let mut checksum = hash(a, n / 4, DEV);
    for j in n & !3..n {
        checksum = checksum.rotate_left(7).wrapping_add(*(add(a, j) as *const u8) as u32);
    }
    get(o, 8) == checksum
}

unsafe fn object(h: usize, r: usize, id: u32, exact: bool) -> usize {
    if id == 0 { return 0; }
    let d = device(h);
    let k = get(r, KIND);
    let p = if k < SHADER {
        let kind = if k == CB { 1 } else if k == 5 { 8 } else if k == 6 { 32 } else { 64 };
        let res = resource(d, id, kind);
        if res == 0 || exact && k == CB && (get(res, 15) != get(r, LEN)
            || get(res, 16) != 0) { return 0; }
        res
    } else {
        if id < LOCAL { return 0; }
        let o = local(d, (id - LOCAL) % get(d, 2).max(1));
        let kind = get(o, 1);
        let right = if k == SHADER { kind == 6 + get(r, STAGE) }
            else if k == BLEND { kind == 1 || kind == 2 } else { kind == k - 8 };
        if !right || get(o, 0) != id || k == SHADER && !shader_intact(o)
            || exact && !same(h, r, o) { return 0; }
        o
    };
    if get(p, 2) == 0 || get(p, 2) >= 0x7fff_0000 || get(p, 3) >= 0x7fff_0000 { 0 }
    else { p }
}

unsafe fn needs(h: usize, r: usize) -> bool {
    let k = get(r, KIND);
    (k == CB || k >= BLEND && k <= SAMPLER || k == SHADER && get(r, DATA) != 0)
        && object(h, r, get(r, ID), true) == 0
}

unsafe fn pending_one(h: usize, after: u32) -> u32 {
    let mut r = first(h);
    while r < end(h) {
        if rid(h, r) > after && matches!(get(r, ROLE), BUFFER | GLOBAL | ELEMENT | ANON)
            && !array(h, r) && needs(h, r) { return rid(h, r); }
        r = next(h, r);
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn pending(word: u32, after: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    pending_one(h, after) as i32
}

// CreateBuffer, create_shader or create_state. The prefix gives the target
// owner's operation, its kind or stage, payload length and adopted handle.
#[no_mangle]
pub unsafe extern "C" fn creation(word: u32, id: u32, lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let r = find(h, id);
    if r == 0 || !matches!(get(r, ROLE), BUFFER | GLOBAL | ELEMENT | ANON)
        || array(h, r) { return FAIL; }
    let raw = pair(lo, hi);
    if !external(h, raw, n) { return BAD; }
    let k = get(r, KIND);
    if !(CB..=SAMPLER).contains(&k) || k == SHADER && get(r, DATA) == 0 { return FAIL; }
    let len = if k == CB { 20 + 4 * (get(owner(device(h)), 2) == 11) as u32 }
        else if k == SHADER { get(add(blob(h), get(r, DATA)), 0) } else { state_bytes(k) };
    if n == 0 { return (16 + len) as i32; }
    if n < 16 + len { return OUTPUT; }
    let dst = raw as usize;
    put(dst, 2, len);
    put(dst, 3, id);
    if k == CB {
        put(dst, 0, 1);
        put(dst, 1, 1);
        clear(dst + 16, len);
        put(dst, 4, get(r, LEN));
        put(dst, 6, 4);
    } else if k == SHADER {
        put(dst, 0, 2);
        put(dst, 1, get(r, STAGE));
        copy(dst + 16, add(blob(h), get(r, DATA) + 4), len);
    } else {
        put(dst, 0, 3);
        put(dst, 1, if k == BLEND { 1 } else { k - 8 });
        backing(h, r, dst + 16);
    }
    0
}

unsafe fn ref_pair(dst: usize, i: u32, id: u32, op: u32) {
    put(dst, 2 * i, id);
    put(dst, 2 * i + 1, if id == 0 { 0 } else { op });
}

// Get gives the caller references. Set takes the complete incoming run before
// releasing any old entries. Adopt transfers an existing create reference.
#[no_mangle]
pub unsafe extern "C" fn bindings(word: u32, id: u32, op: u32, start: u32, count: u32,
    expected: u32, lo: u32, hi: u32, n: u32, out_lo: u32, out_hi: u32, bytes: u32) -> i32 {
    let base = head(word);
    if base == 0 { return STATE; }
    let src = pair(lo, hi);
    let dst = pair(out_lo, out_hi);
    if !external(base, src, n) || !external(base, dst, bytes) || !apart(src, n, dst, bytes) {
        return BAD;
    }
    let h = source(base, id);
    let r = find(h, id & !SHARED);
    if r == 0 || get(r, ROLE) == IMPORT { return FAIL; }
    let k = get(r, KIND);
    if !(5..=SAMPLER).contains(&k) || op > 2 || count > 65535 || k >= CB && count != 1
        || k == CB && start != 0 || op == 1 && k > CB || op == 2 && k < CB { return ARG; }
    if op != 0 && n / 4 < count { return INPUT; }
    if bytes / 8 < count * if op == 1 { 2 } else { 1 } { return OUTPUT; }
    let field = if k == CB && op != 2 { OVERRIDE } else { ID };
    for pass in 0..2 {
        for i in 0..count {
            let at = start.saturating_add(i);
            let s = if k >= SHADER { flat(h, r, at) } else { own_slot(h, r, at) };
            if s == 0 {
                if k >= CB { return FAIL; }
                if pass != 0 {
                    ref_pair(dst as usize, i, 0, 0);
                    if op == 1 { ref_pair(dst as usize, count + i, 0, 0); }
                }
                continue;
            }
            if k == SHADER && expected != NONE && get(s, STAGE) != expected { return CALL; }
            let mut old = get(s, field);
            if op == 0 && k == CB && old == 0 { old = get(s, ID); }
            let new = if op == 0 { 0 } else { get(src as usize, i) };
            if pass == 0 {
                if old != 0 && object(h, s, old, false) == 0 { return STATE; }
                if op == 0 && (k != CB || get(s, OVERRIDE) == 0) && needs(h, s) {
                    return MAKE;
                }
                if op == 2 && new == 0 || new != 0 && object(h, s, new, op == 2) == 0 {
                    return ARG;
                }
            } else {
                if op == 1 { ref_pair(dst as usize, i, new, 1); }
                ref_pair(dst as usize, if op == 1 { count + i } else { i }, old,
                    if op == 0 { 1 } else { 2 });
                if op != 0 { put(s, field, new); }
            }
        }
    }
    if op != 0 { seal(h); }
    0
}

unsafe fn drops(h: usize, out: usize) -> i32 {
    let mut count = 0;
    let mut r = first(h);
    while r < end(h) {
        for field in ID..=OVERRIDE {
            let id = get(r, field);
            if id != 0 {
                if object(h, r, id, false) == 0 { return STATE; }
                if out != 0 { ref_pair(out, count, id, 2); }
                count += 1;
            }
        }
        r = next(h, r);
    }
    count as i32
}

#[no_mangle]
pub unsafe extern "C" fn release_bytes(word: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    if get(h, REFS) > 1 { return 4; }
    let own = drops(h, 0);
    if own < 0 { return own; }
    let p = pool(h);
    let extra = if p != 0 && get(p, REFS) == 1 { drops(p, 0) } else { 0 };
    if extra < 0 { return extra; }
    (own + extra) * 8 + 4
}

#[no_mangle]
pub unsafe extern "C" fn release(word: u32, lo: u32, hi: u32, bytes: u32) -> i32 {
    let size = release_bytes(word);
    if size < 0 { return size; }
    let h = word as usize * 4;
    let dst = pair(lo, hi);
    if !external(h, dst, bytes) { return BAD; }
    if bytes < size as u32 { return OUTPUT; }
    let refs = get(h, REFS) - 1;
    put(dst as usize, 0, refs);
    if refs != 0 {
        put(h, REFS, refs);
        seal(h);
    } else {
        let count = drops(h, dst as usize + 4);
        let p = pool(h);
        if p != 0 {
            if get(p, REFS) == 1 {
                drops(p, dst as usize + 4 + count as usize * 8);
                clear(p, get(p, SIZE));
            } else {
                put(p, REFS, get(p, REFS) - 1);
                seal(p);
            }
        }
        clear(h, get(h, SIZE));
    }
    0
}

// Transport prefix, then (W6 operation, payload bytes, start, count) and
// the exact set_slots or UpdateSubresource payload. No offsets into the effect.
unsafe fn packet(dst: usize, op: u32, bytes: u32, start: u32, count: u32) {
    put(dst, 0, op);
    put(dst, 1, bytes);
    put(dst, 2, start);
    put(dst, 3, count);
}

unsafe fn capture(mask: usize, k: u32, first_slot: u32, count: u32) {
    let offset = if k < 12 {
        k / 4 * 21 + (k % 4 != 0) as u32 + 2 * (k % 4 >= 2) as u32
            + 16 * (k % 4 == 3) as u32
    } else if k == 28 { 73 } else { 101 - k };
    for slot in first_slot..first_slot + count {
        *(add(mask, offset + slot / 8) as *mut u8) |= 1 << (slot & 7);
    }
}

unsafe fn reset_seen(h: usize, commit: bool) -> u32 {
    let mut r = first(h);
    let mut uploads = 0;
    while r < end(h) {
        if get(r, SEEN) != 0 {
            uploads += 1;
            if commit { put(r, DIRTY, 0); }
            put(r, SEEN, 0);
        }
        r = next(h, r);
    }
    if commit { seal(h); }
    uploads
}

unsafe fn sampler_view(h: usize, r: usize) -> u64 {
    let picked = pick(h, assignment(h, r, 55));
    let s = chosen(h, picked, 5);
    if s == 0 { return 0; }
    let base = source(h, picked as u32);
    let id = get(s, ID);
    if id != 0 && object(base, s, id, true) == 0 { return u64::MAX; }
    id as u64
}

unsafe fn shader_bindings(h: usize, shader_owner: usize, s: usize, stage: u32,
    dst: usize, mut at: u32, mask: bool) -> i32 {
    let c = shader_chunk(shader_owner, s, RDEF);
    if c == 0 { return at as i32; }
    for i in 0..get(c, 4) {
        let binding = add(c + 8, get(c, 5) + i * 32);
        let kind = get(binding, 1);
        let start = get(binding, 5);
        let count = get(binding, 6).max(1);
        let group = if kind == 0 { 3 } else if kind == 2 { 2 } else if kind == 3 { 1 }
            else if mask { continue; } else { return -1; };
        let limit = if group == 3 { 14 } else if group == 2 { 128 } else { 16 };
        if !inside(limit, start, count) { return ARG; }
        let k = stage * 4 + group;
        if mask {
            if dst != 0 { capture(dst, k, start, count); }
            continue;
        }
        let name = add(c + 8, get(binding, 0));
        let id = named(h, if group == 3 { BUFFER } else { GLOBAL }, name);
        if id == 0 { continue; }
        let base = source(h, id);
        let r = row(base, id & !SHARED);
        let var = get(r, KIND);
        if group == 3 {
            let replaced = get(r, OVERRIDE) != 0;
            let number = get(r, if replaced { OVERRIDE } else { ID });
            if number == 0 { return MAKE; }
            let o = object(base, r, number, !replaced);
            if o == 0 { return STATE; }
            if !replaced && get(r, DIRTY) != 0 && get(r, SEEN) == 0 {
                let bytes = get(r, LEN);
                if get(o, 27) != 0 || get(o, 28) != 0 { return -4; }
                if get(o, 26) == NONE { return -5; }
                if at > LIMIT - 92 || bytes > LIMIT - 92 - at { return ARG; }
                if dst != 0 {
                    let a = add(dst, at);
                    packet(a, 16, bytes + 48, 0, 0);
                    clear(a + 16, 48);
                    put(a, 4, number);
                    put(a, 9, bytes);
                    copy(a + 64, storage(base, r), bytes);
                }
                at += 64 + bytes;
                put(r, SEEN, 1);
            }
            if at > LIMIT - 28 { return ARG; }
            if dst != 0 {
                let a = add(dst, at);
                packet(a, 100 + k, 12, start, 1);
                put(a, 4, number);
                put(a, 5, 0);
                put(a, 6, 4096);
            }
            at += 28;
            continue;
        }
        if var != SAMPLER && !(var == 5 && group == 2) { continue; }
        if at > LIMIT - 16 - count * 4 { return ARG; }
        if dst != 0 { packet(add(dst, at), 100 + k, count * 4, start, count); }
        for j in 0..count {
            let item = own_slot(base, r, j);
            let mut value = 0;
            if item != 0 {
                if group == 2 && var == SAMPLER {
                    let view = sampler_view(base, item);
                    if view == u64::MAX { return STATE; }
                    value = view as u32;
                } else {
                    if needs(base, item) { return MAKE; }
                    value = get(item, ID);
                    if value != 0 && object(base, item, value, true) == 0 { return STATE; }
                }
            }
            if dst != 0 { put(add(dst, at + 16), j, value); }
        }
        at += 16 + count * 4;
    }
    at as i32
}

unsafe fn walk(h: usize, pass: usize, dst: usize, mask: bool) -> i32 {
    let mut at = 16;
    for i in 0..get(pass, COUNT) {
        let a = add(blob(h), get(pass, DATA) + i * 16);
        let state = get(a, 0);
        if (9..=11).contains(&state) { continue; }
        let shader = (6..=8).contains(&state);
        if state > 2 && !shader {
            if mask { continue; }
            return -1;
        }
        let k = if shader { stage(state) * 4 } else if state == 0 { 28 } else { 33 - state };
        let kind = if shader { SHADER } else { RASTER - state };
        let picked = pick(h, if shader { assignment(h, pass, state) } else { a });
        let s = chosen(h, picked, kind);
        let base = source(h, picked as u32);
        if mask {
            if dst != 0 { capture(dst, k, 0, 1); }
        } else {
            if s == 0 && get(a, 2) != 1 { return -1; }
            if s != 0 && shader && get(s, STAGE) != stage(state) { return CALL; }
            if s != 0 && needs(base, s) { return MAKE; }
            let value = if s == 0 { 0 } else { get(s, ID) };
            let bytes = if state == 1 { 8 } else if state == 2 { 24 } else { 4 };
            if at > LIMIT - 16 - bytes { return ARG; }
            if dst != 0 {
                let p = add(dst, at);
                packet(p, 100 + k, bytes, 0, 1);
                put(p, 4, value);
                if state == 1 {
                    put(p, 5, field(h, assignment(h, pass, 9), 0, 3));
                } else if state == 2 {
                    let factor = assignment(h, pass, 10);
                    for lane in 0..4 { put(p, lane + 5, field(h, factor, lane, 1)); }
                    put(p, 9, field(h, assignment(h, pass, 11), 0, 3));
                }
            }
            at += 16 + bytes;
        }
        if shader && s != 0 {
            let answer = shader_bindings(h, base, s, stage(state), dst, at, mask);
            if answer < 16 { return answer; }
            at = answer as u32;
        }
    }
    at as i32
}

// A damaged old binding could block a later W6 setter. D3D10 weak handles
// that have already retired read as null. The rasterizer is always retained.
unsafe fn pipeline_ok(d: usize) -> bool {
    let slots = get(d, 2);
    let p = local(d, slots);
    let resources = owner(d);
    for i in 0..1133 {
        let id = get(p, i);
        if id == 0 { continue; }
        let o = if id >= LOCAL { local(d, (id - LOCAL) % slots.max(1)) }
            else { add(resources, 160 + (id - 1) % get(resources, 1).max(1) * 152) };
        if get(o, 0) != id {
            if get(resources, 2) == 11 || i == 988 { return false; }
            continue;
        }
        if get(o, 2) >= 0x7fff_0000 || get(o, 3) >= 0x7fff_0000 { return false; }
        if id < LOCAL {
            if resource(d, id, get(o, 1)) == 0 && (get(o, 1) != 1
                || resource(d, id, 0) == 0) { return false; }
        } else if (6..12).contains(&get(o, 1)) && !shader_intact(o) {
            return false;
        }
    }
    true
}

// One W6 batch per upload, acknowledged before the next. Keep existing rows
// occupied for the whole plan even when a setter might retire a weak binding.
unsafe fn batches_fit(d: usize, uploads: u32) -> bool {
    if uploads > NONE - get(d, 14) { return false; }
    let slots = get(d, 2).max(1);
    let mut serial = get(d, 6);
    for _ in 0..uploads {
        let last = serial + slots;
        loop {
            if serial == last || serial >= LOCAL - 2 { return false; }
            serial += 1;
            let o = local(d, serial % slots);
            if get(o, 0) == 0 {
                for j in 1..128 {
                    if get(o, j) != 0 { return false; }
                }
                break;
            }
        }
    }
    true
}

unsafe fn plan(h: usize, r: usize, dst: usize) -> i32 {
    if dst == 0 && !pipeline_ok(device(h)) { return STATE; }
    let size = walk(h, r, dst, false);
    let mut uploads = reset_seen(h, dst != 0);
    if pool(h) != 0 { uploads += reset_seen(pool(h), dst != 0); }
    if dst == 0 && size >= 16 && !batches_fit(device(h), uploads) { return -5; }
    size
}

#[no_mangle]
pub unsafe extern "C" fn apply_bytes(word: u32, id: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let r = find(h, id);
    if r == 0 || get(r, ROLE) != PASS { return FAIL; }
    plan(h, r, 0)
}

#[no_mangle]
pub unsafe extern "C" fn apply(word: u32, id: u32, _flags: u32,
    lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let dst = pair(lo, hi);
    if !external(h, dst, n) { return BAD; }
    let r = find(h, id);
    if r == 0 || get(r, ROLE) != PASS { return FAIL; }
    let size = plan(h, r, 0);
    if size < 16 { return size; }
    if n < size as u32 { return OUTPUT; }
    let p = dst as usize;
    plan(h, r, p);
    let serial = get(h, SERIAL).wrapping_add(1);
    put(p, 0, VERSION);
    put(p, 1, size as u32);
    put(p, 2, get(h, DEVICE));
    put(p, 3, serial);
    put(h, SERIAL, serial);
    seal(h);
    0
}

#[no_mangle]
pub unsafe extern "C" fn mask(word: u32, id: u32, lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let dst = pair(lo, hi);
    if !external(h, dst, n) { return BAD; }
    let r = find(h, id);
    if r == 0 || !matches!(get(r, ROLE), TECH | PASS) { return FAIL; }
    if dst == 0 { return ARG; }
    if n < 76 { return OUTPUT; }
    for pass in 0..2 {
        let mut p = first(h);
        while p < end(h) {
            if get(p, ROLE) == PASS && (p == r || get(p, PARENT) == id && get(r, ROLE) == TECH) {
                let answer = walk(h, p, if pass == 0 { 0 } else { dst as usize }, true);
                if answer < 0 { return answer; }
            }
            p = next(h, p);
        }
    }
    0
}
