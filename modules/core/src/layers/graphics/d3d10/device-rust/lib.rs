/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! One writer. Pipeline slots name objects, never COM pointers. A deferred context
//! records by value. Executing a list pins a separate copy until its acknowledgement.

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
    fn reference(word: u32, id: u32, op: u32) -> i32;
}

const ARG: i32 = 0x8007_0057u32 as i32;
const FULL: i32 = 0x8007_000eu32 as i32;
const CALL: i32 = 0x887a_0001u32 as i32;
const UNSUPPORTED: i32 = 0x887a_0004u32 as i32;
const BAD: i32 = -2;
const STATE: i32 = -3;
const STALE: i32 = -4;
const INPUT: i32 = 2;
const OUTPUT: i32 = 3;
const JOURNAL: i32 = 4;
const IGNORED: i32 = 5;
const ALL: u32 = u32::MAX;
const LOCAL: u32 = 1 << 31;
const VERSION: u32 = 0x4431_0001;
const RESOURCE: u32 = 0x5231_0002;

// Addresses stay wide through validation, even in the narrow build.
fn addr(lo: u32, hi: u32) -> u64 {
    lo as u64 | (hi as u64) << 32
}

fn fits(p: u64, n: u32) -> bool {
    let end = (wasm::memory_size::<0>() as u64).saturating_mul(65536);
    p <= usize::MAX as u64 && p <= end && (n == 0 || p != 0 && n as u64 <= end - p)
}

fn overlap(p: u64, n: u32, q: u64, m: u32) -> bool {
    n != 0 && m != 0 && p < q + m as u64 && q < p + n as u64
}

fn at(p: usize, i: u32) -> usize {
    p + 4 * i as usize
}

unsafe fn get(p: usize, i: u32) -> u32 {
    read_unaligned(at(p, i) as *const u32)
}

unsafe fn put(p: usize, i: u32, v: u32) {
    write_unaligned(at(p, i) as *mut u32, v);
}

unsafe fn wide(p: usize, i: u32) -> u64 {
    addr(get(p, i), get(p, i + 1))
}

unsafe fn pair(p: usize, i: u32, v: u64) {
    put(p, i, v as u32);
    put(p, i + 1, (v >> 32) as u32);
}

unsafe fn zero(p: usize, n: u32) {
    write_bytes(p as *mut u8, 0, n as usize);
}

unsafe fn transfer(dst: usize, src: usize, n: u32) {
    if n != 0 {
        copy_nonoverlapping(src as *const u8, dst as *mut u8, n as usize);
    }
}

unsafe fn digest(p: usize, bytes: u32, mut value: u32) -> u32 {
    for i in 0..bytes / 4 {
        value = value.rotate_left(7).wrapping_add(get(p, i));
    }
    for i in bytes & !3..bytes {
        value = value.rotate_left(7).wrapping_add(*((p + i as usize) as *const u8) as u32);
    }
    value
}

unsafe fn sum(p: usize, words: u32, version: u32) -> u32 {
    digest(p, (words - 1) * 4, version ^ p as u32)
}

unsafe fn seal(p: usize, words: u32) {
    put(p, words - 1, sum(p, words, VERSION));
}

// Read the resource owner's versioned words in place. Only reference changes them.
const RH: u32 = 40;
const RW: u32 = 38;
const DESC: u32 = 15;
const REV: u32 = 26;

unsafe fn owner_bytes(r: usize) -> u32 {
    (RH + get(r, 1) * (RW + 7)) * 4
}

unsafe fn outside(r: usize, p: u64, n: u32) -> bool {
    fits(p, n) && !overlap(p, n, r as u64, owner_bytes(r))
        && !overlap(p, n, wide(r, 5), get(r, 7))
}

unsafe fn resource_head(word: u32) -> bool {
    let p = word as u64 * 4;
    let r = p as usize;
    if !fits(p, RH * 4) || get(r, 0) != RESOURCE || sum(r, RH, RESOURCE) != get(r, RH - 1) {
        return false;
    }
    let slots = get(r, 1);
    let pool = get(r, 7);
    (1..=(0x1fff_ffff - RH) / (RW + 7)).contains(&slots) && fits(p, owner_bytes(r))
        && matches!(get(r, 2), 10 | 11) && matches!(get(r, 3), 0xa000 | 0xa100 | 0xb000)
        && get(r, 4) <= 31 && get(r, 8) < LOCAL && get(r, 9) <= slots
        && get(r, 37) < LOCAL && get(r, 38) <= slots && pool != 0 && fits(wide(r, 5), pool)
        && !overlap(p, owner_bytes(r), wide(r, 5), pool)
}

unsafe fn raw_resource(r: usize, id: u32) -> usize {
    if id == 0 || id > get(r, 8) {
        return 0;
    }
    let index = (id - 1) % get(r, 1).max(1);
    let p = at(r, RH + index * RW);
    if get(p, 0) == id { p } else { 0 }
}

unsafe fn valid_resource(r: usize, p: usize) -> bool {
    if p == 0 || get(p, RW - 1) != sum(p, RW, RESOURCE)
        || get(p, KIND) == 128 && get(p, REV) == 0 {
        return false;
    }
    let mut b = p;
    if matches!(get(p, 1), 8 | 32 | 64 | 128) {
        b = raw_resource(r, get(p, 9));
        if b == 0 || get(b, 4) == 0 || get(b, RW - 1) != sum(b, RW, RESOURCE) {
            return false;
        }
    }
    let size = get(b, 7);
    if !(1..=4).contains(&get(b, 1)) || get(b, 9) != 0 || size == 0 || size > get(r, 7)
        || get(b, 6) > get(r, 7) - size || get(b, 8) >= 9 || get(b, REV) == 0
        || get(b, 27) > get(r, 38) || get(b, 28) > get(r, 37) {
        return false;
    }
    if get(b, 27) != 0 {
        let mut active = 0;
        for i in 0..get(r, 38) {
            let a = at(r, RH + get(r, 1) * RW + i * 7);
            if get(a, 6) != sum(a, 7, RESOURCE) || !(1..=8).contains(&get(a, 2))
                || get(a, 4) == 0 || get(a, 4) > get(r, 7)
                || get(a, 3) > get(r, 7) - get(a, 4) {
                return false;
            }
            if get(a, 0) == get(b, 0) {
                let mode = get(a, 2);
                if get(a, 4) != size || mode <= 6 && get(a, 3) != get(b, 6)
                    || mode == 7 && (get(a, 5) == 0 || get(a, 5) > get(r, 37))
                    || mode != 8 && !subresource(b, get(a, 1)) {
                    return false;
                }
                active += 1;
            }
        }
        if active != get(b, 27) {
            return false;
        }
    }
    true
}

// Device, local objects and places for contexts, blocks and saved context states.
const OWNER: u32 = 1;
const SLOTS: u32 = 2;
const PLACES: u32 = 3;
const ROOM: u32 = 4;
const FLAGS: u32 = 5;
const SERIAL: u32 = 6;
const LAST: u32 = 7;
const LATENCY: u32 = 8;
const PROTECTED: u32 = 9;
const EXCEPTION: u32 = 10;
const TEXT: u32 = 11;
const CURRENT: u32 = 13;
const RECORDED: u32 = 14;
const SUBMITTED: u32 = 15;
const TOTALS: u32 = 16;
const FORMATS: u32 = 100;
const CAPS: u32 = 27;
const HEAD: u32 = CAPS + FORMATS * 4 + 1;
const OBJECT: u32 = 128;
const ID: u32 = 0;
const KIND: u32 = 1;
const REFS: u32 = 2;
const PINS: u32 = 3;
const PLACE: u32 = 4;
const ADDRESS: u32 = 5;
const LENGTH: u32 = 7;
const CHECK: u32 = 8;
const DATA: u32 = 9;
const BLEND: u32 = 1;
const BLEND1: u32 = 2;
const DEPTH: u32 = 3;
const RASTER: u32 = 4;
const SAMPLER: u32 = 5;
const SHADER: u32 = 6;
const LAYOUT: u32 = 12;
const QUERY: u32 = 13;
const LINKAGE: u32 = 14;
const DEFERRED: u32 = 15;
const BLOCK: u32 = 16;
const SAVED: u32 = 17;
const LIST: u32 = 18;
const BATCH: u32 = 19;

// All IDs come first so a pipeline can be retained or released in one walk.
const STAGE: u32 = 159;
const VB: u32 = STAGE * 6;
const IB: u32 = VB + 32;
const IL: u32 = IB + 1;
const RS: u32 = IL + 1;
const BS: u32 = RS + 1;
const DS: u32 = BS + 1;
const SO: u32 = DS + 1;
const PRED: u32 = SO + 4;
const RT: u32 = PRED + 1;
const PIXEL: u32 = RT + 9;
const COMPUTE: u32 = PIXEL + 64;
const IDS: u32 = COMPUTE + 64;
const WINDOWS: u32 = IDS;
const STRIDES: u32 = WINDOWS + 6 * 28;
const INDEX: u32 = STRIDES + 64;
const TOPO: u32 = INDEX + 2;
const FACTOR: u32 = TOPO + 1;
const STENCIL: u32 = FACTOR + 5;
const OFFSETS: u32 = STENCIL + 1;
const VALUE: u32 = OFFSETS + 4;
const VP: u32 = VALUE + 1;
const RECT: u32 = VP + 97;
const PIPE: u32 = RECT + 65;
const USED: u32 = PIPE;
const HASH: u32 = PIPE + 1;
const HOLDER: u32 = PIPE + 2;
const PAGE: u32 = PIPE + 4;

#[no_mangle]
pub extern "C" fn pipeline_words() -> u32 { PIPE }

#[no_mangle]
pub extern "C" fn room_bytes(slots: u32, places: u32, journal: u32) -> u32 {
    if slots == 0 || slots > 65536 || places == 0 || places > 1024 || journal & 3 != 0 {
        return 0;
    }
    let size = (HEAD + slots * OBJECT + places * PAGE) as u64 * 4
        + (places - 1) as u64 * journal as u64;
    if size >= LOCAL as u64 { 0 } else { size as u32 }
}

unsafe fn owner(h: usize) -> usize {
    get(h, OWNER) as usize * 4
}

unsafe fn eleven(h: usize) -> bool {
    get(owner(h), 2) == 11
}

unsafe fn size(h: usize) -> u32 {
    room_bytes(get(h, SLOTS), get(h, PLACES), get(h, ROOM))
}

unsafe fn row(h: usize, index: u32) -> usize {
    at(h, HEAD + index * OBJECT)
}

unsafe fn page(h: usize, index: u32) -> usize {
    at(row(h, get(h, SLOTS)), PAGE * index + index.saturating_sub(1) * (get(h, ROOM) / 4))
}

unsafe fn object(h: usize, id: u32) -> usize {
    if id < LOCAL {
        return raw_resource(owner(h), id);
    }
    let p = row(h, (id & !LOCAL) % get(h, SLOTS).max(1));
    if get(p, ID) == id { p } else { 0 }
}

unsafe fn external(h: usize, p: u64, bytes: u32) -> bool {
    if !outside(owner(h), p, bytes) || overlap(p, bytes, h as u64, size(h)) {
        return false;
    }
    if bytes != 0 {
        for i in 0..get(h, SLOTS) {
            let o = row(h, i);
            if overlap(p, bytes, wide(o, ADDRESS), get(o, LENGTH)) {
                return false;
            }
        }
    }
    true
}

unsafe fn head(word: u32) -> usize {
    let p = word as u64 * 4;
    let h = p as usize;
    if !fits(p, HEAD * 4) || get(h, 0) != VERSION || get(h, HEAD - 1) != sum(h, HEAD, VERSION)
        || size(h) == 0 || !resource_head(get(h, OWNER)) || !outside(owner(h), p, size(h))
        || get(h, SERIAL) >= LOCAL || get(h, SUBMITTED) > get(h, RECORDED) {
        return 0;
    }
    for i in 0..get(h, SLOTS) {
        let o = row(h, i);
        let id = get(o, ID);
        if id == 0 && get(o, KIND) == 0 && get(o, LENGTH) == 0 && get(o, PLACE) == 0 {
            continue;
        }
        if id < LOCAL || object(h, id) != o || get(o, PLACE) >= get(h, PLACES)
            || get(o, OBJECT - 1) != sum(o, OBJECT, VERSION)
            || !outside(owner(h), wide(o, ADDRESS), get(o, LENGTH))
            || overlap(p, size(h), wide(o, ADDRESS), get(o, LENGTH)) {
            return 0;
        }
    }
    h
}

unsafe fn spare(h: usize) -> u32 {
    let mut serial = get(h, SERIAL);
    for _ in 0..get(h, SLOTS) {
        serial += 1;
        if serial >= LOCAL - 1 {
            return 0;
        }
        let id = serial | LOCAL;
        let o = row(h, serial % get(h, SLOTS).max(1));
        if get(o, ID) == 0 {
            for j in 1..OBJECT {
                if get(o, j) != 0 {
                    return 0;
                }
            }
            return id;
        }
    }
    0
}

unsafe fn make(h: usize, id: u32, kind: u32) -> usize {
    let serial = id & !LOCAL;
    let o = row(h, serial % get(h, SLOTS).max(1));
    put(o, ID, id);
    put(o, KIND, kind);
    put(o, REFS, 1);
    put(h, SERIAL, serial);
    put(h, LAST, id);
    seal(h, HEAD);
    o
}

unsafe fn defaults(p: usize) {
    zero(p, PIPE * 4);
    for i in 0..84 {
        put(p, WINDOWS + i * 2 + 1, 4096);
    }
    for i in 0..4 {
        put(p, FACTOR + i, 1f32.to_bits());
    }
    put(p, FACTOR + 4, ALL);
}

#[no_mangle]
pub unsafe extern "C" fn open(word: u32, bytes: u32, resources: u32, slots: u32,
    places: u32, journal: u32, flags: u32, caps_lo: u32, caps_hi: u32, caps_n: u32) -> i32 {
    let p = word as u64 * 4;
    let caps = addr(caps_lo, caps_hi);
    if bytes == 0 || bytes != room_bytes(slots, places, journal)
        || !resource_head(resources) || !outside(resources as usize * 4, p, bytes)
        || caps_n != FORMATS * 16 || !outside(resources as usize * 4, caps, caps_n)
        || overlap(p, bytes, caps, caps_n) {
        return STATE;
    }
    let h = p as usize;
    if get(h, 0) == VERSION && get(h, HEAD - 1) == sum(h, HEAD, VERSION) {
        return STATE;
    }
    zero(h, bytes);
    put(h, 0, VERSION);
    put(h, OWNER, resources);
    put(h, SLOTS, slots);
    put(h, PLACES, places);
    put(h, ROOM, journal);
    put(h, FLAGS, flags);
    transfer(at(h, CAPS), caps as usize, caps_n);
    put(h, LATENCY, 3);
    put(h, PROTECTED, (!eleven(h) && flags & 1 == 0) as u32);
    seal(h, HEAD);
    let immediate = page(h, 0);
    defaults(immediate);
    seal(immediate, PAGE);
    0
}

#[no_mangle]
pub unsafe extern "C" fn last_id(word: u32) -> u32 {
    let h = head(word);
    if h == 0 { 0 } else { get(h, LAST) }
}

unsafe fn context(h: usize, id: u32, kind: u32) -> usize {
    let id = if kind == DEFERRED && id == ALL { 0 } else { id };
    let mut i = 0;
    if id != 0 {
        let o = object(h, id);
        if id < LOCAL || o == 0 || get(o, KIND) != kind || get(o, PLACE) == 0 {
            return 0;
        }
        i = get(o, PLACE);
    }
    let p = page(h, i);
    if get(p, PAGE - 1) != sum(p, PAGE, VERSION) || get(p, HOLDER) != id
        || get(p, USED) > get(h, ROOM) || get(p, VP) > 16 || get(p, RECT) > 16 {
        return 0;
    }
    p
}

// Zero addresses the device directly. ALL selects the D3D11 immediate interface,
// which stops forwarding while a D3D10 context state is swapped in.
unsafe fn ignored(h: usize, ctx: u32) -> bool {
    if ctx != ALL { return false; }
    let saved = object(h, get(h, CURRENT));
    saved != 0 && matches!(get(saved, DATA), 10 | 101)
}

// Refuse a damaged or nearly exhausted count before the first change in a transaction.
unsafe fn available(h: usize, id: u32, needed: u32) -> bool {
    if id == 0 {
        return true;
    }
    let p = object(h, id);
    if p == 0 || id < LOCAL && !valid_resource(owner(h), p) { return false; }
    if id >= LOCAL && (SHADER..LAYOUT).contains(&get(p, KIND))
        && get(p, CHECK) != digest(wide(p, ADDRESS) as usize, get(p, LENGTH), VERSION) {
        return false;
    }
    get(p, REFS) <= 0x7fff_ffff - needed && get(p, PINS) <= 0x7fff_ffff - needed
}

unsafe fn change(h: usize, id: u32, op: u32) -> i32 {
    if id == 0 {
        return 0;
    }
    if id < LOCAL {
        return reference(get(h, OWNER), id, op);
    }
    let p = object(h, id);
    if p == 0 { return STATE; }
    let field = if op <= 2 { REFS } else { PINS };
    let old = get(p, field);
    let now = if op & 1 == 1 { old + 1 } else { old.saturating_sub(1) };
    put(p, field, now);
    if now == 0 && get(p, REFS) == 0 && get(p, PINS) == 0 {
        zero(p, OBJECT * 4);
    } else {
        seal(p, OBJECT);
    }
    now as i32
}

unsafe fn live(h: usize, id: u32) -> u32 {
    if id == 0 || eleven(h) {
        return id;
    }
    let o = object(h, id);
    if o == 0 || get(o, REFS) == 0 { 0 } else { id }
}

unsafe fn binding(h: usize, p: usize, i: u32) -> u32 {
    let id = get(p, i);
    if i == RS { id } else { live(h, id) }
}

unsafe fn valid_pipeline(h: usize, p: usize, needed: u32) -> bool {
    if p == 0 {
        return false;
    }
    for i in 0..IDS {
        let id = get(p, i);
        if id != 0 && !available(h, id, needed)
            && (eleven(h) || i == RS || object(h, id) != 0) {
            return false;
        }
    }
    true
}

unsafe fn bindings(h: usize, p: usize, op: u32) {
    if eleven(h) {
        for i in 0..IDS {
            change(h, get(p, i), op);
        }
    } else {
        change(h, get(p, RS), op);
    }
}

unsafe fn clear_pipeline(h: usize, p: usize) {
    bindings(h, p, 4);
    defaults(p);
    seal(p, PAGE);
}

// Stage order is VS, GS, PS, HS, DS, CS. The first three have the mask's field order.
fn limit(k: u32) -> u32 {
    if k < 24 {
        return 1 + 15 * (k % 4 == 1) as u32 + 127 * (k % 4 == 2) as u32
            + 13 * (k % 4 == 3) as u32;
    }
    1 + 31 * (k == 24) as u32 + 15 * matches!(k, 29 | 30) as u32
        + 3 * (k == 33) as u32 + 7 * (k == 35) as u32 + 63 * (k >= 36) as u32
}

fn base(k: u32) -> u32 {
    if k < 24 {
        return k / 4 * STAGE + (k % 4 > 0) as u32 + 16 * (k % 4 >= 2) as u32
            + 128 * (k % 4 == 3) as u32;
    }
    VB + 32 * (k > 24) as u32 + (k > 25) as u32 + (k > 26) as u32
        + (k > 28) as u32 + (k > 31) as u32 + (k > 32) as u32 + 4 * (k > 33) as u32
        + (k > 34) as u32 + 9 * (k > 35) as u32 + 64 * (k > 36) as u32
}

fn width(k: u32) -> u32 {
    1 + 2 * ((k < 24 && k % 4 == 3) || matches!(k, 24 | 25)) as u32
        + 5 * matches!(k, 29 | 31) as u32 + 3 * (k == 30) as u32
        + matches!(k, 32..=34) as u32
}

fn aux(k: u32, slot: u32) -> u32 {
    if k < 24 { return WINDOWS + k / 4 * 28 + slot * 2; }
    if k == 24 { return STRIDES + slot * 2; }
    if k == 33 { return OFFSETS + slot; }
    INDEX + 3 * (k >= 31) as u32 + 5 * (k >= 32) as u32 + 5 * (k >= 34) as u32
}

fn plain(k: u32) -> bool { matches!(k, 27 | 29 | 30) }

fn rect(k: u32) -> u32 { if k == 29 { VP } else { RECT } }

unsafe fn accepts(h: usize, k: u32, slot: u32, id: u32) -> bool {
    if id == 0 { return true; }
    if !available(h, id, IDS * 3) { return false; }
    let p = object(h, id);
    let kind = get(p, KIND);
    if id < LOCAL {
        if k < 24 {
            return (k % 4 == 2 && kind == 8) || (k % 4 == 3 && kind == 1);
        }
        return (matches!(k, 24 | 25 | 33) && kind == 1)
            || (k == 35 && kind == if slot == 8 { 64 } else { 32 })
            || (k >= 36 && kind == 128);
    }
    if k < 24 {
        return (k % 4 == 0 && kind == SHADER + k / 4) || (k % 4 == 1 && kind == SAMPLER);
    }
    (k == 26 && kind == LAYOUT) || (k == 28 && kind == RASTER)
        || (k == 31 && matches!(kind, BLEND | BLEND1)) || (k == 32 && kind == DEPTH)
        || (k == 34 && kind == QUERY && (matches!(get(p, DATA), 5 | 7 | 9 | 11 | 13 | 15)))
}

unsafe fn intersects(h: usize, a: usize, b: usize) -> bool {
    let parent = get(a, 9);
    if parent == 0 || parent != get(b, 9) { return false; }
    let r = object(h, parent);
    let dim = get(r, KIND);
    if dim == 1 { return true; }
    get(a, 10) < get(b, 10).saturating_add(get(b, 11))
        && get(b, 10) < get(a, 10).saturating_add(get(a, 11))
        && (dim == 4 || (get(a, 12) < get(b, 12).saturating_add(get(b, 13))
            && get(b, 12) < get(a, 12).saturating_add(get(a, 13))))
}

unsafe fn conflict(h: usize, p: usize, id: u32) -> bool {
    if id == 0 { return false; }
    let srv = object(h, id);
    for i in RT..PIXEL {
        let target = object(h, binding(h, p, i));
        if target != 0 && intersects(h, srv, target) {
            let aspect = if matches!(get(srv, DESC), 22 | 47) { 2 } else { 1 };
            if i != RT + 8 || !eleven(h) || get(target, DESC + 2) & aspect == 0 {
                return true;
            }
        }
    }
    false
}

unsafe fn unbind(h: usize, p: usize) {
    for s in 0..6 {
        for i in s * STAGE + 17..s * STAGE + 145 {
            let id = binding(h, p, i);
            if conflict(h, p, id) {
                if eleven(h) { change(h, id, 4); }
                put(p, i, 0);
            }
        }
    }
}

fn targets(k: u32, count: u32) -> u32 {
    if k == 35 && count != ALL { count + 1 } else { 0 }
}

fn uavs(k: u32, count: u32, extra: u32) -> u32 {
    if k == 35 && extra != ALL { extra } else if k >= 36 { count } else { 0 }
}

fn rows(k: u32, count: u32, extra: u32) -> u32 {
    if k == 35 { targets(k, count) + uavs(k, count, extra) }
    else if plain(k) { 0 } else { count }
}

fn input_words(k: u32, count: u32, extra: u32) -> u32 {
    if k >= 35 { targets(k, count) + 2 * uavs(k, count, extra) }
    else { width(k) * count }
}

fn input_index(k: u32, count: u32, j: u32) -> u32 {
    if k < 35 { j * width(k) } else { j + j.saturating_sub(targets(k, count)) }
}

fn slot_index(k: u32, start: u32, count: u32, j: u32) -> u32 {
    if k == 35 {
        if j < targets(k, count) { return RT + if j == 0 { 8 } else { j - 1 }; }
        return PIXEL + start + j - targets(k, count);
    }
    base(k) + start + j
}

fn in_range(k: u32, start: u32, count: u32, extra: u32, write: bool) -> bool {
    if k > 37 { return false; }
    if k == 35 {
        let n = if write { 8 } else { 64 };
        return (count <= 8 || write && count == ALL)
            && (write && extra == ALL || extra <= n && start <= n - extra
                && (!write || count == ALL || extra == 0 || start >= count));
    }
    let n = if write && k >= 36 { 8 } else { limit(k) };
    count <= n && start <= n - count && (n != 1 || count == 1)
        && (!matches!(k, 29 | 30 | 33) || start == 0)
}

// Acquire the entire new run before retiring any slot. Reordering objects with
// zero public references must never transiently destroy a source.
unsafe fn install(h: usize, p: usize, k: u32, start: u32, count: u32, extra: u32, a: usize) {
    if k == 27 {
        put(p, TOPO, get(a, 0));
    } else if matches!(k, 29 | 30) {
        let r = rect(k);
        put(p, r, count);
        zero(at(p, r + 1), 16 * width(k) * 4);
        transfer(at(p, r + 1), a, count * width(k) * 4);
    } else {
        let n = rows(k, count, extra);
        let strong = eleven(h) || k == 28;
        if strong {
            for j in 0..n {
                change(h, get(a, input_index(k, count, j)), 3);
            }
        }
        if k == 33 || k == 35 || k == 36 {
            let first = if k == 33 { SO } else if k == 35 && count != ALL { RT } else { PIXEL };
            let end = if k == 33 { PRED } else if k == 35 && extra == ALL { PIXEL }
                else { COMPUTE };
            for i in first..end {
                if strong { change(h, get(p, i), 4); }
                put(p, i, 0);
            }
            if k == 33 { zero(at(p, OFFSETS), 16); }
        }
        for j in 0..n {
            let i = slot_index(k, start, count, j);
            let src = at(a, input_index(k, count, j));
            let mut id = get(src, 0);
            if strong { change(h, get(p, i), 4); }
            if k < 24 && k % 4 == 2 && conflict(h, p, id) {
                if strong { change(h, id, 4); }
                id = 0;
            }
            put(p, i, id);
            if width(k) > 1 {
                transfer(at(p, aux(k, start + j)), at(src, 1), (width(k) - 1) * 4);
                if k == 34 { put(p, VALUE, (get(src, 1) != 0) as u32); }
            }
        }
        if k == 35 && count != ALL { unbind(h, p); }
    }
    seal(p, PAGE);
}

#[no_mangle]
pub unsafe extern "C" fn read_slots(word: u32, ctx: u32, k: u32, start: u32, count: u32,
    extra: u32, lo: u32, hi: u32, bytes: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let p = context(h, ctx, DEFERRED);
    if p == 0 { return STATE; }
    if !in_range(k, start, count, extra, false) { return ARG; }
    let dst = addr(lo, hi);
    if !external(h, dst, bytes) { return BAD; }
    let out = dst as usize;
    if ignored(h, ctx) {
        if k == 9 { return IGNORED; }
        let n = if matches!(k, 29 | 30) { 1 } else if k >= 35 { rows(k, count, extra) }
            else { count * width(k) };
        if bytes < n * 4 { return OUTPUT; }
        if n != 0 { zero(out, n * 4); }
        if k < 24 && k % 4 == 3 {
            for j in 0..count { put(out, j * 3 + 2, 4096); }
        }
        if k == 31 {
            for j in 1..5 { put(out, j, 1f32.to_bits()); }
            put(out, 5, ALL);
        }
        return 0;
    }
    if matches!(k, 29 | 30) {
        let r = rect(k);
        let n = count.min(get(p, r)) * width(k);
        if bytes < (1 + n) * 4 { return OUTPUT; }
        transfer(out, at(p, r), (1 + n) * 4);
        return 0;
    }
    let n = rows(k, count, extra);
    if bytes < 4 * if k >= 35 { n } else { count * width(k) } { return OUTPUT; }
    if k == 27 {
        put(out, 0, get(p, TOPO));
        return 0;
    }
    for j in 0..n {
        let id = binding(h, p, slot_index(k, start, count, j));
        if !available(h, id, n) { return STATE; }
    }
    for j in 0..n {
        let i = slot_index(k, start, count, j);
        let id = binding(h, p, i);
        change(h, id, 1);
        let dst = at(out, j * width(k));
        put(dst, 0, id);
        if k == 33 {
            put(dst, 1, if get(p, i) != 0 { ALL } else { 0 });
        } else if width(k) > 1 {
            transfer(at(dst, 1), at(p, aux(k, start + j)), (width(k) - 1) * 4);
        }
    }
    0
}

// A stream header precedes one or more variable packets. The row at the end of
// each packet carries the object's generation and its read/write use at this call.
const STREAM: u32 = 16;
const PACKET: u32 = 16;
const USE: u32 = 7;
const START: u32 = 99;
const SET: u32 = 100;
const CLEAR: u32 = 23;

unsafe fn count_ids(h: usize, p: usize) -> u32 {
    let mut n = 0;
    for i in 0..IDS {
        n += (binding(h, p, i) != 0) as u32;
    }
    n
}

fn snapshot(op: u32) -> bool { (1..=7).contains(&op) || op == START }

fn explicit(op: u32, count: u32, extra: u32) -> u32 {
    if op >= SET { return rows(op - SET, count, extra); }
    (matches!(op, 5..=21)) as u32 + matches!(op, 14 | 15 | 19 | 20) as u32
}

fn argument(op: u32, count: u32, j: u32) -> u32 {
    if op >= SET { input_index(op - SET, count, j) }
    else if j == 0 { 0 } else { 1 + 4 * (op == 15) as u32 + matches!(op, 19 | 20) as u32 }
}

fn packet_bytes(op: u32, n: u32, ids: u32) -> u32 {
    let prefix = PACKET + PIPE * snapshot(op) as u32 + USE * ids;
    prefix * 4 + ((n + 3) & !3)
}

unsafe fn payload(q: usize) -> usize { at(q, PACKET) }
unsafe fn image(q: usize) -> usize { at(q, PACKET + (get(q, 2) + 3) / 4) }
unsafe fn uses(q: usize) -> usize { at(q, get(q, 3)) }

unsafe fn backing(h: usize, id: u32) -> usize {
    let o = object(h, id);
    if get(o, 9) == 0 { o } else { object(h, get(o, 9)) }
}

unsafe fn refresh(h: usize, u: usize) {
    let id = get(u, 0);
    if id != 0 && id < LOCAL {
        let b = backing(h, id);
        put(u, 1, get(b, ID));
        put(u, 2, get(b, REV));
        put(u, 3, get(b, 7));
        put(u, 4, get(object(h, id), REV));
    }
}

unsafe fn usage(h: usize, u: usize, id: u32, index: u32, access: u32) {
    put(u, 0, id);
    put(u, 5, index);
    put(u, 6, access);
    refresh(h, u);
}

fn access(op: u32, i: u32) -> u32 {
    if op == START { return 0; }
    if op == 4 || op == 7 {
        return ((5 * STAGE..VB).contains(&i)) as u32 + 2 * (i >= COMPUTE) as u32;
    }
    if (5 * STAGE..VB).contains(&i) || i >= COMPUTE { return 0; }
    if (SO..PRED).contains(&i) || (RT..COMPUTE).contains(&i) { 2 } else { 1 }
}

unsafe fn packet(h: usize, q: usize, p: usize, op: u32, start: u32, count: u32,
    extra: u32, a: usize, n: u32, length: u32) {
    let args = explicit(op, count, extra);
    zero(q, PACKET * 4);
    put(q, 0, length);
    put(q, 1, op);
    put(q, 2, n);
    put(q, 3, PACKET + (n + 3) / 4 + PIPE * snapshot(op) as u32);
    put(q, 4, args);
    put(q, 5, start);
    put(q, 6, count);
    put(q, 7, extra);
    if n & 3 != 0 { put(payload(q), n / 4, 0); }
    transfer(payload(q), a, n);
    if matches!(op, 5..=7) { put(q, 15, get(object(h, get(a, 0)), DESC + 4)); }
    if op == 9 { put(payload(q), 3, get(a, 3) & 255); }
    let table = uses(q);
    zero(table, length - get(q, 3) * 4);
    for j in 0..args {
        let index = argument(op, count, j);
        let mode = if op >= SET { 0 } else if j != 0 || op <= 7 { 1 }
            else if op == 18 { 3 } else { 2 };
        usage(h, at(table, j * USE), get(a, index), LOCAL | index, mode);
    }
    if snapshot(op) {
        let state = image(q);
        transfer(state, p, PIPE * 4);
        let mut j = args;
        for i in 0..IDS {
            let id = binding(h, p, i);
            put(state, i, id);
            if id != 0 {
                usage(h, at(table, j * USE), id, i, access(op, i));
                j += 1;
            }
        }
        // Keep both bindings as the pipeline does. Mark simultaneous uses for the consumer.
        let mut hazards = 0;
        for w in 0..j {
            let dest = at(table, w * USE);
            if get(dest, 6) & 2 == 0 || get(dest, 1) == 0 { continue; }
            for r in 0..j {
                let src = at(table, r * USE);
                if w == r || get(src, 6) == 0 || get(src, 1) != get(dest, 1) { continue; }
                let x = object(h, get(dest, 0));
                let y = object(h, get(src, 0));
                if get(x, KIND) == 64 && get(y, KIND) == 8 && eleven(h) {
                    let bit = if matches!(get(y, DESC), 22 | 47) { 2 } else { 1 };
                    if get(x, DESC + 2) & bit != 0 { continue; }
                }
                if get(x, 9) == 0 || get(y, 9) == 0 || intersects(h, x, y) {
                    hazards |= get(src, 6);
                }
            }
        }
        put(q, 8, hazards);
    }
}

unsafe fn packets_valid(h: usize, mut q: usize, mut n: u32) -> bool {
    let needed = n / (USE * 4) + IDS * 2;
    while n != 0 {
        if n < PACKET * 4 { return false; }
        let length = get(q, 0);
        let op = get(q, 1);
        let bytes = get(q, 2);
        let first = get(q, 3);
        if length > n || length & 3 != 0 || bytes > length || first > length / 4
            || first != PACKET + (bytes + 3) / 4 + PIPE * snapshot(op) as u32
            || !(matches!(op, 1..=23 | 99..=137)) || (length / 4 - first) % USE != 0 {
            return false;
        }
        let total = (length / 4 - first) / USE;
        let count = get(q, 6);
        let extra = get(q, 7);
        if op >= SET {
            if !in_range(op - SET, get(q, 5), count, extra, true)
                || bytes != input_words(op - SET, count, extra) * 4 { return false; }
        } else if op == START {
            if bytes != 0 { return false; }
        } else if valid_call(h, op, payload(q), bytes) != 0 {
            return false;
        }
        let args = explicit(op, count, extra);
        if args != get(q, 4) || args > total || total > IDS + 128 { return false; }
        for j in 0..total {
            let u = at(uses(q), j * USE);
            let id = get(u, 0);
            if !available(h, id, needed) { return false; }
            if j < args {
                let i = argument(op, count, j);
                if get(u, 5) != (LOCAL | i) || get(payload(q), i) != id { return false; }
            } else {
                let i = get(u, 5);
                if !snapshot(op) || i >= IDS || get(image(q), i) != id { return false; }
            }
        }
        n -= length;
        q += length as usize;
    }
    true
}

unsafe fn retain_stream(h: usize, mut q: usize, mut n: u32, op: u32) {
    while n != 0 {
        let length = get(q, 0);
        let total = (length / 4 - get(q, 3)) / USE;
        let count = if op >= 3 || get(q, 1) == START { total } else { get(q, 4) };
        for j in 0..count {
            change(h, get(uses(q), j * USE), op);
        }
        n -= length;
        q += length as usize;
    }
}

unsafe fn journal(p: usize) -> usize { at(p, PAGE) }

unsafe fn intact(h: usize, p: usize) -> bool {
    let n = get(p, USED);
    get(p, HASH) == digest(journal(p), n, 0) && packets_valid(h, journal(p), n)
}

unsafe fn append(h: usize, p: usize, n: u32) {
    let old = get(p, USED);
    let q = journal(p) + old as usize;
    retain_stream(h, q, n, 1);
    put(p, HASH, digest(q, n, get(p, HASH)));
    put(p, USED, old + n);
    seal(p, PAGE);
}

unsafe fn keep(o: usize, a: usize, n: u32) {
    pair(o, ADDRESS, a as u64);
    put(o, LENGTH, n);
    put(o, CHECK, digest(a, n, VERSION));
    seal(o, OBJECT);
}

unsafe fn stream(h: usize, id: u32, kind: u32, out: usize, length: u32) -> usize {
    let o = make(h, id, kind);
    put(out, 0, VERSION);
    put(out, 1, id);
    put(out, 2, STREAM + length);
    put(out, 3, 0);
    o
}

unsafe fn checked_stream(h: usize, o: usize) -> bool {
    let a = wide(o, ADDRESS) as usize;
    let n = get(o, LENGTH);
    n >= STREAM && get(o, CHECK) == digest(a, n, VERSION) && get(a, 0) == VERSION
        && get(a, 1) == get(o, ID) && get(a, 2) == n
        && packets_valid(h, a + STREAM as usize, n - STREAM)
}

// The output prefix is lent to playback. A short reservation or exhausted table
// leaves even the deferred journal and the counters unchanged.
unsafe fn emit(h: usize, p: usize, op: u32, start: u32, count: u32, extra: u32,
    a: usize, n: u32, out: usize, room: u32, clock: u64) -> i32 {
    let deferred = get(p, HOLDER) != 0;
    if !deferred && (op == CLEAR || op >= SET && !matches!(op, 133 | 135..=137)) {
        return 0;
    }
    let args = explicit(op, count, extra);
    let ids = if snapshot(op) { count_ids(h, p) } else { 0 };
    let length = packet_bytes(op, n, args + ids);
    if deferred {
        if get(p, HASH) != digest(journal(p), get(p, USED), 0) { return STATE; }
        if length > get(h, ROOM) - get(p, USED) { return JOURNAL; }
        let q = journal(p) + get(p, USED) as usize;
        packet(h, q, p, op, start, count, extra, a, n, length);
        append(h, p, length);
    } else {
        if room < STREAM + length { return OUTPUT; }
        let id = spare(h);
        if id == 0 || get(h, RECORDED) == ALL { return FULL; }
        let o = stream(h, id, BATCH, out, length);
        let q = out + STREAM as usize;
        packet(h, q, p, op, start, count, extra, a, n, length);
        play(h, o, out, length, clock);
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn set_slots(word: u32, ctx: u32, k: u32, start: u32, count: u32,
    extra: u32, lo: u32, hi: u32, n: u32, out_lo: u32, out_hi: u32, bytes: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let p = context(h, ctx, DEFERRED);
    if !valid_pipeline(h, p, IDS * 3) { return STATE; }
    if !in_range(k, start, count, extra, true) { return IGNORED; }
    if ignored(h, ctx) { return IGNORED; }
    let input = addr(lo, hi);
    let out = addr(out_lo, out_hi);
    if !external(h, input, n) || !external(h, out, bytes) || overlap(input, n, out, bytes) {
        return BAD;
    }
    let a = input as usize;
    let need = input_words(k, count, extra) * 4;
    if n < need { return INPUT; }
    for j in 0..rows(k, count, extra) {
        let index = input_index(k, count, j);
        let slot = slot_index(k, start, count, j);
        let field = if k == 35 && slot >= PIXEL { 36 } else { k };
        if !accepts(h, field, slot - base(field), get(a, index)) { return ARG; }
        if k < 24 && k % 4 == 3 && (get(a, index + 1) & 15 != 0
            || get(a, index + 2) & 15 != 0 || get(a, index + 2) > 4096) {
            return IGNORED;
        }
    }
    let status = emit(h, p, SET + k, start, count, extra, a, need, out as usize, bytes, 0);
    if status != 0 { return status; }
    install(h, p, k, start, count, extra, a);
    0
}

fn fixed_bytes(op: u32) -> u32 {
    4 * (5 * matches!(op, 1 | 2 | 8 | 10 | 11 | 19) as u32
        + 3 * matches!(op, 4..=7 | 20) as u32 + 4 * (op == 9) as u32
        + matches!(op, 12 | 18) as u32 + 2 * matches!(op, 13 | 14 | 17 | 21) as u32
        + 14 * (op == 15) as u32 + 12 * (op == 16) as u32)
}

unsafe fn valid_call(h: usize, op: u32, a: usize, n: u32) -> i32 {
    if !(1..=CLEAR).contains(&op) { return -1; }
    let need = fixed_bytes(op);
    if n < need { return INPUT; }
    if matches!(op, 16 | 17) {
        let size = get(a, if op == 16 { 5 } else { 1 });
        if size > 0x7ff0_0000 - need { return BAD; }
        if n - need < size { return INPUT; }
    }
    if op == 4 && (get(a, 0) == 0 || get(a, 1) == 0 || get(a, 2) == 0) { return IGNORED; }
    for j in 0..explicit(op, 0, 0) {
        let id = get(a, argument(op, 0, j));
        if id == 0 { return IGNORED; }
        if !available(h, id, IDS * 3) { return ARG; }
        let o = object(h, id);
        let k = get(o, KIND);
        if matches!(op, 12 | 13) {
            if id < LOCAL || k != QUERY { return ARG; }
            continue;
        }
        if id >= LOCAL { return ARG; }
        let expected = matches!(op, 5..=7 | 17) as u32 + 32 * (op == 8) as u32
            + 64 * (op == 9) as u32 + 128 * matches!(op, 10 | 11) as u32
            + 8 * (op == 18) as u32 + 3 * (op == 19) as u32
            + (op == 20) as u32 * (1 + 127 * j);
        if expected != 0 && expected != k || expected == 0 && !(1..=4).contains(&k) {
            return ARG;
        }
        if matches!(op, 5..=7) {
            let off = get(a, 1);
            let len = 12 + 4 * (op == 5) as u32 + 8 * (op == 6) as u32;
            if off & 3 != 0 || off > get(o, 7) || len > get(o, 7) - off {
                return IGNORED;
            }
            if get(a, 2) > 1 { return ARG; }
        }
        if op == 17 && get(a, 1) != get(o, 7) { return ARG; }
    }
    if matches!(op, 14..=16 | 18 | 19) { return transfer_status(h, op, a); }
    0
}

#[no_mangle]
pub unsafe extern "C" fn command(word: u32, ctx: u32, op: u32, lo: u32, hi: u32, n: u32,
    out_lo: u32, out_hi: u32, bytes: u32, time_lo: u32, time_hi: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let p = context(h, ctx, DEFERRED);
    if !valid_pipeline(h, p, IDS * 3) { return STATE; }
    let input = addr(lo, hi);
    let out = addr(out_lo, out_hi);
    if !external(h, input, n) || !external(h, out, bytes) || overlap(input, n, out, bytes) {
        return BAD;
    }
    let a = input as usize;
    if ignored(h, ctx) { return IGNORED; }
    let status = valid_call(h, op, a, n);
    if status != 0 { return status; }
    if get(p, HOLDER) != 0 && op == 22 { return 0; }
    let mut length = fixed_bytes(op);
    if op == 16 { length += get(a, 5); }
    if op == 17 { length += get(a, 1); }
    let result = emit(h, p, op, 0, 0, 0, a, length, out as usize, bytes, addr(time_lo, time_hi));
    if result == 0 && op == CLEAR { clear_pipeline(h, p); }
    result
}

#[no_mangle]
pub unsafe extern "C" fn finish(word: u32, ctx: u32, restore: u32,
    lo: u32, hi: u32, bytes: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    if ctx == 0 || ctx == ALL { return CALL; }
    let p = context(h, ctx, DEFERRED);
    if !valid_pipeline(h, p, IDS) || !intact(h, p) { return STATE; }
    let raw = addr(lo, hi);
    if !external(h, raw, bytes) { return BAD; }
    let n = get(p, USED);
    if bytes < STREAM + n { return OUTPUT; }
    let next = if restore != 0 { packet_bytes(START, 0, count_ids(h, p)) } else { 0 };
    if next > get(h, ROOM) { return JOURNAL; }
    let id = spare(h);
    if id == 0 { return FULL; }
    let out = raw as usize;
    let o = stream(h, id, LIST, out, n);
    transfer(out + STREAM as usize, journal(p), n);
    keep(o, out, n + STREAM);
    // Transfer the existing public references to the list. Only the next start
    // needs fresh ones, even for an empty batch following Finish(TRUE).
    put(p, USED, 0);
    put(p, HASH, 0);
    if next != 0 {
        packet(h, journal(p), p, START, 0, 0, 0, 0, 0, next);
        append(h, p, next);
    } else {
        clear_pipeline(h, p);
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn execute(word: u32, ctx: u32, list: u32, restore: u32,
    lo: u32, hi: u32, bytes: u32, time_lo: u32, time_hi: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let p = context(h, ctx, DEFERRED);
    let o = object(h, list);
    if list < LOCAL || o == 0 || get(o, KIND) != LIST { return ARG; }
    if !valid_pipeline(h, p, IDS) || !checked_stream(h, o) { return STATE; }
    let raw = addr(lo, hi);
    if !external(h, raw, bytes) { return BAD; }
    let n = get(o, LENGTH) - STREAM;
    let src = wide(o, ADDRESS) as usize + STREAM as usize;
    if ignored(h, ctx) { return IGNORED; }
    if get(p, HOLDER) != 0 {
        if !intact(h, p) { return STATE; }
        if n > get(h, ROOM) - get(p, USED) { return JOURNAL; }
        transfer(journal(p) + get(p, USED) as usize, src, n);
        append(h, p, n);
    } else {
        if bytes < STREAM + n { return OUTPUT; }
        let id = spare(h);
        if id == 0 || get(h, RECORDED) == ALL { return FULL; }
        let dst = raw as usize;
        let batch = stream(h, id, BATCH, dst, n);
        transfer(dst + STREAM as usize, src, n);
        play(h, batch, dst, n, addr(time_lo, time_hi));
    }
    // Draws carry their entire pipeline. No intermediate state is observable by
    // the immediate context, which keeps its bindings throughout restored replay.
    if restore == 0 { clear_pipeline(h, p); }
    0
}

unsafe fn play(h: usize, o: usize, out: usize, n: u32, clock: u64) {
    let seq = get(h, RECORDED) + 1;
    put(h, RECORDED, seq);
    put(o, DATA, seq);
    let mut q = out + STREAM as usize;
    let mut left = n;
    let mut count = 0;
    retain_stream(h, q, n, 3);
    while left != 0 {
        let op = get(q, 1);
        let len = get(q, 0);
        let total = (len / 4 - get(q, 3)) / USE;
        for j in 0..total {
            refresh(h, at(uses(q), j * USE));
        }
        let a = payload(q);
        if matches!(op, 1 | 2) {
            note(h, image(q), get(a, 0), get(a, 1));
        } else if (5..=7).contains(&op) && get(a, 2) == 0 {
            let buffer = object(h, get(a, 0));
            let src = wide(owner(h), 5) + get(buffer, 6) as u64 + get(a, 1) as u64;
            let words = 3 + (op == 5) as u32 + 2 * (op == 6) as u32;
            transfer(at(q, 10), src as usize, words * 4);
            put(q, 9, words);
            if op != 7 { note(h, image(q), get(q, 10), get(q, 11)); }
        } else if matches!(op, 12 | 13) {
            let query = object(h, get(a, 0));
            let pending = if op == 13 { get(a, 1) } else { 0 };
            measure(h, query, op == 12, clock, pending);
            put(q, 15, get(query, MEASUREMENT));
        }
        left -= len;
        q += len as usize;
        count += 1;
    }
    put(out, 3, count);
    keep(o, out, STREAM + n);
    seal(h, HEAD);
}

#[no_mangle]
pub unsafe extern "C" fn held(word: u32, id: u32, revision: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let mut count = 0;
    for i in 0..get(h, SLOTS) {
        let o = row(h, i);
        if get(o, KIND) != BATCH { continue; }
        if !checked_stream(h, o) { return STATE; }
        let mut q = wide(o, ADDRESS) as usize + STREAM as usize;
        let mut n = get(o, LENGTH) - STREAM;
        'batch: while n != 0 {
            let length = get(q, 0);
            for j in 0..(length / 4 - get(q, 3)) / USE {
                let u = at(uses(q), j * USE);
                if id != 0 && get(u, 1) == id && get(u, 2) == revision {
                    count += 1;
                    break 'batch;
                }
            }
            n -= length;
            q += length as usize;
        }
    }
    count
}

#[no_mangle]
pub unsafe extern "C" fn ack(word: u32, id: u32, count: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let o = object(h, id);
    if id < LOCAL || o == 0 || get(o, KIND) != BATCH { return STALE; }
    if !checked_stream(h, o) { return STATE; }
    let a = wide(o, ADDRESS) as usize;
    if get(a, 3) != count { return STALE; }
    retain_stream(h, a + STREAM as usize, get(o, LENGTH) - STREAM, 4);
    zero(o, OBJECT * 4);
    let mut through = get(h, RECORDED);
    for i in 0..get(h, SLOTS) {
        let b = row(h, i);
        if get(b, KIND) == BATCH { through = through.min(get(b, DATA) - 1); }
    }
    put(h, SUBMITTED, through);
    seal(h, HEAD);
    0
}

fn primitives(topology: u32, count: u32) -> u32 {
    match topology {
        1 => count,
        2 => count / 2,
        3 => count.saturating_sub(1),
        4 => count / 3,
        5 => count.saturating_sub(2),
        10 => count / 4,
        11 => count.saturating_sub(3),
        12 => count / 6,
        13 => (count / 2).saturating_sub(2),
        _ => 0,
    }
}

unsafe fn add_total(h: usize, offset: u32, value: f64) {
    let i = TOTALS + offset * 2;
    pair(h, i, (f64::from_bits(wide(h, i)) + value).to_bits());
}

unsafe fn coordinate(h: usize, p: usize, i: u32) -> f64 {
    let v = get(p, VP + 1 + i);
    if eleven(h) { f32::from_bits(v) as f64 }
    else if i < 2 { v as i32 as f64 } else { v as f64 }
}

unsafe fn note(h: usize, p: usize, count: u32, instances: u32) {
    let n = instances as f64;
    let v = count as f64 * n;
    let prim = primitives(get(p, TOPO), count) as f64 * n;
    add_total(h, 0, v);
    add_total(h, 1, prim);
    if get(p, 0) != 0 { add_total(h, 2, v); }
    if prim == 0.0 || get(p, VP) == 0 { return; }
    for i in RT..PIXEL {
        let id = get(p, i);
        if id == 0 { continue; }
        let b = backing(h, id);
        let dim = get(b, KIND);
        let mip = get(object(h, id), 10) & 31;
        let w = if dim == 1 { 1 } else { (get(b, DESC) >> mip).max(1) };
        let height = if dim < 3 { 1 } else { (get(b, DESC + 1) >> mip).max(1) };
        let samples = if dim == 3 { get(b, DESC + 5) } else { 1 };
        let x = coordinate(h, p, 0);
        let y = coordinate(h, p, 1);
        let dx = ((x + coordinate(h, p, 2)).min(w as f64) - x.max(0.0)).max(0.0);
        let dy = ((y + coordinate(h, p, 3)).min(height as f64) - y.max(0.0)).max(0.0);
        let hits = dx * dy * samples as f64 * n;
        add_total(h, 4, hits);
        if get(p, 2 * STAGE) != 0 { add_total(h, 3, hits); }
        break;
    }
}

const PHASE: u32 = DATA + 2;
const MEASUREMENT: u32 = PHASE + 1;
const WAIT: u32 = PHASE + 2;
const BEFORE: u32 = PHASE + 3;
const ANSWER: u32 = BEFORE + 10;

fn data_size(k: u32, api11: bool) -> u32 {
    4 + 4 * matches!(k, 1 | 2) as u32
        + 12 * (k == 3 || k >= 6 && k & 1 == 0) as u32
        + (60 + 24 * api11 as u32) * (k == 4) as u32
}

#[no_mangle]
pub unsafe extern "C" fn create_query(word: u32, k: u32, flags: u32,
    predicate: u32, want: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    if k > 7 + 8 * eleven(h) as u32 || predicate != 0 && !matches!(k, 5 | 7) { return ARG; }
    if want == 0 { return 1; }
    let id = spare(h);
    if id == 0 { return FULL; }
    let o = make(h, id, QUERY);
    put(o, DATA, k);
    put(o, DATA + 1, flags);
    seal(o, OBJECT);
    0
}

unsafe fn delta(h: usize, o: usize, i: u32) -> u64 {
    let total = f64::from_bits(wide(h, TOTALS + i * 2));
    let before = f64::from_bits(wide(o, BEFORE + i * 2));
    (total - before).max(0.0) as u64
}

unsafe fn measure(h: usize, o: usize, begin: bool, clock: u64, pending: u32) {
    let k = get(o, DATA);
    let end_only = matches!(k, 0 | 2);
    if begin {
        if end_only { return; }
        put(o, MEASUREMENT, get(o, MEASUREMENT).wrapping_add(1));
        put(o, PHASE, 1);
        transfer(at(o, BEFORE), at(h, TOTALS), 40);
    } else {
        if !end_only && get(o, PHASE) != 1 { return; }
        put(o, PHASE, 2 + (pending != 0 && (k == 1 || k >= 5)) as u32);
        put(o, WAIT, get(h, RECORDED));
        let a = at(o, ANSWER);
        zero(a, 88);
        if k == 0 { put(a, 0, 1); }
        if k == 1 { pair(a, 0, delta(h, o, 4)); }
        if k == 2 { pair(a, 0, clock); }
        if k == 3 {
            put(a, 0, 1_000_000_000);
            put(a, 2, 1);
        }
        if k == 4 {
            pair(a, 0, delta(h, o, 0));
            pair(a, 2, delta(h, o, 1));
            pair(a, 4, delta(h, o, 2));
            pair(a, 10, delta(h, o, 1));
            pair(a, 12, delta(h, o, 1));
            pair(a, 14, delta(h, o, 3));
        }
        if k == 5 {
            put(a, 0, (f64::from_bits(wide(h, TOTALS + 8))
                > f64::from_bits(wide(o, BEFORE + 8))) as u32);
        }
    }
    seal(o, OBJECT);
}

#[no_mangle]
pub unsafe extern "C" fn query_reply(word: u32, id: u32, measurement: u32,
    lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let o = object(h, id);
    if id < LOCAL || o == 0 || get(o, KIND) != QUERY || get(o, PHASE) != 3
        || get(o, MEASUREMENT) != measurement { return STALE; }
    let raw = addr(lo, hi);
    if !external(h, raw, n) { return BAD; }
    let k = get(o, DATA);
    if raw != 0 {
        if n < if k >= 6 { 64 } else { 8 } { return INPUT; }
        let p = raw as usize;
        let a = at(o, ANSWER);
        if k < 6 {
            if k == 1 { pair(a, 0, wide(p, 0)); } else { put(a, 0, (wide(p, 0) > 0) as u32); }
        } else {
            for i in 0..4 {
                if k == 6 && i != 0 || k >= 8 && i != (k - 8) / 2 { continue; }
                let j = i * 2;
                let written = get(p, j + 8).wrapping_sub(get(p, j));
                let needed = get(p, j + 9).wrapping_sub(get(p, j + 1));
                if k & 1 == 0 {
                    put(a, 0, written);
                    put(a, 2, needed);
                } else if needed > written {
                    put(a, 0, 1);
                }
            }
        }
    }
    put(o, PHASE, 2);
    seal(o, OBJECT);
    0
}

#[no_mangle]
pub unsafe extern "C" fn get_data(word: u32, id: u32, asked: u32, flags: u32,
    lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let o = object(h, id);
    if id < LOCAL || o == 0 || get(o, KIND) != QUERY { return ARG; }
    let raw = addr(lo, hi);
    if asked != 0 && (raw == 0 || asked != data_size(get(o, DATA), eleven(h))) { return ARG; }
    if !external(h, raw, n) { return BAD; }
    if get(o, PHASE) < 2 { return CALL; }
    if get(o, WAIT) > get(h, SUBMITTED) {
        return if flags & 1 != 0 { 1 } else { 6 };
    }
    if get(o, PHASE) == 3 { return 1; }
    if n < asked { return OUTPUT; }
    transfer(raw as usize, at(o, ANSWER), asked);
    0
}

const MASK: u32 = 76;
const CAPTURED: u32 = DATA + MASK / 4;

fn mask_field(t: u32) -> u32 {
    if (5..=16).contains(&t) { return t - 5; }
    if (17..=20).contains(&t) { return t + 7; }
    if t == 21 || t == 22 { return t + 8; }
    if t == 23 { return 28; }
    if t == 24 { return 34; }
    33 + 2 * (t == 2) as u32 - (t == 3) as u32 - 2 * (t == 4) as u32
}

fn mask_offset(k: u32) -> u32 {
    if k < 12 {
        return k / 4 * 21 + (k % 4 != 0) as u32 + 2 * (k % 4 >= 2) as u32
            + 16 * (k % 4 == 3) as u32;
    }
    if k == 24 { return 63; }
    if k <= 27 { return k + 40; }
    if k == 35 { return 68; }
    if k == 31 || k == 32 { return 101 - k; }
    if k == 28 { return 73; }
    k + 42 - (k >= 33) as u32
}

fn mask_limit(k: u32) -> u32 {
    if k < 12 { limit(k) } else { 1 + 15 * (k == 24) as u32 }
}

unsafe fn selected(mask: usize, k: u32, slot: u32) -> u32 {
    let a = mask + (mask_offset(k) + slot / 8) as usize;
    *(a as *const u8) as u32 & (1 << (slot & 7))
}

#[no_mangle]
pub extern "C" fn mask_bytes() -> u32 { MASK }

#[no_mangle]
pub unsafe extern "C" fn mask(word: u32, op: u32, t: u32, first: u32, count: u32,
    lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let raw = addr(lo, hi);
    if !external(h, raw, n) { return BAD; }
    if n < MASK { return OUTPUT; }
    if op > 2 || t > 24 { return if op == 2 { 0 } else { ARG }; }
    if t == 0 {
        if op == 2 { return 0; }
        write_bytes(raw as *mut u8, (op * 255) as u8, MASK as usize);
        return 0;
    }
    let k = mask_field(t);
    let at = raw as usize;
    let slots = mask_limit(k);
    if op == 2 {
        return if first < slots { selected(at, k, first) as i32 } else { 0 };
    }
    if first > slots || count > slots - first { return ARG; }
    for i in first..first + count {
        let p = (at + (mask_offset(k) + i / 8) as usize) as *mut u8;
        let bit = 1u8 << (i & 7);
        *p = if op == 0 { *p & !bit } else { *p | bit };
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn combine(word: u32, op: u32, lo: u32, hi: u32, n: u32,
    b_lo: u32, b_hi: u32, m: u32, out_lo: u32, out_hi: u32, bytes: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let a = addr(lo, hi);
    let b = addr(b_lo, b_hi);
    let out = addr(out_lo, out_hi);
    if !external(h, a, n) || !external(h, b, m) || !external(h, out, bytes)
        || overlap(a, n, out, bytes) || overlap(b, m, out, bytes) || overlap(a, n, b, m) {
        return BAD;
    }
    if op > 2 { return ARG; }
    if n < MASK || m < MASK { return INPUT; }
    if bytes < MASK { return OUTPUT; }
    for i in 0..MASK / 4 {
        let x = get(a as usize, i);
        let y = get(b as usize, i);
        put(out as usize, i, if op == 0 { x ^ y } else if op == 1 { x & y } else { x | y });
    }
    0
}

unsafe fn new_page(h: usize, kind: u32, arg: u32, input: usize) -> i32 {
    let id = spare(h);
    if id == 0 { return FULL; }
    for i in 1..get(h, PLACES) {
        let p = page(h, i);
        if get(p, HOLDER) != 0 { continue; }
        for j in 0..PAGE {
            if get(p, j) != 0 { return STATE; }
        }
        let o = make(h, id, kind);
        put(o, PLACE, i);
        put(o, DATA, arg);
        if kind == BLOCK { transfer(at(o, DATA), input, MASK); }
        seal(o, OBJECT);
        defaults(p);
        put(p, HOLDER, id);
        seal(p, PAGE);
        return 0;
    }
    FULL
}

#[no_mangle]
pub unsafe extern "C" fn create_context(word: u32, flags: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    if !eleven(h) || flags != 0 || get(h, FLAGS) & 1 != 0 { return CALL; }
    new_page(h, DEFERRED, flags, 0)
}

#[no_mangle]
pub unsafe extern "C" fn create_block(word: u32, lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let a = addr(lo, hi);
    if !external(h, a, n) { return BAD; }
    if n < MASK { return INPUT; }
    new_page(h, BLOCK, 0, a as usize)
}

unsafe fn release_block(h: usize, o: usize, p: usize) {
    for i in 0..IDS {
        change(h, get(p, i), 2);
    }
    defaults(p);
    put(o, CAPTURED, 0);
    seal(p, PAGE);
    seal(o, OBJECT);
}

#[no_mangle]
pub unsafe extern "C" fn block(word: u32, id: u32, op: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    if id == 0 || op > 2 { return ARG; }
    let b = context(h, id, BLOCK);
    let p = context(h, 0, DEFERRED);
    if !valid_pipeline(h, b, IDS) || !valid_pipeline(h, p, IDS) { return STATE; }
    let o = object(h, id);
    if op == 2 {
        release_block(h, o, b);
        return 0;
    }
    if op == 1 && get(o, CAPTURED) == 0 { return 0; }
    let m = at(o, DATA);
    let dst = if op == 0 { b } else { p };
    let src = if op == 0 { p } else { b };
    // Visit SRVs before targets, exactly as captureAll's individual setters do.
    for k in 0..36 {
        if (12..24).contains(&k) { continue; }
        let multiple = matches!(k, 33 | 35);
        let len = if k == 33 { 4 } else if k == 35 { 9 } else { mask_limit(k) };
        for j in 0..len {
            if selected(m, k, if multiple { 0 } else { j }) == 0 { continue; }
            if k == 27 {
                put(dst, TOPO, get(src, TOPO));
            } else if matches!(k, 29 | 30) {
                transfer(at(dst, rect(k)), at(src, rect(k)), (1 + width(k) * 16) * 4);
            } else {
                let i = base(k) + j;
                let mut value = binding(h, src, i);
                if op == 1 && k < 12 && k % 4 == 2 && conflict(h, p, value) { value = 0; }
                if op == 0 || eleven(h) || i == RS {
                    let take = if op == 0 { 1 } else { 3 };
                    change(h, value, take);
                    change(h, get(dst, i), take + 1);
                }
                put(dst, i, value);
                if k == 33 {
                    put(dst, OFFSETS + j, if value != 0 { ALL } else { 0 });
                } else if k < 12 && k % 4 == 3 {
                    put(dst, aux(k, j), 0);
                    put(dst, aux(k, j) + 1, 4096);
                } else if width(k) > 1 {
                    transfer(at(dst, aux(k, j)), at(src, aux(k, j)), (width(k) - 1) * 4);
                }
            }
        }
    }
    if op == 1 && selected(m, 35, 0) != 0 { unbind(h, p); }
    put(o, CAPTURED, 1);
    seal(o, OBJECT);
    seal(dst, PAGE);
    0
}

#[no_mangle]
pub unsafe extern "C" fn create_saved(word: u32, face: u32, want: u32,
    lo: u32, hi: u32, n: u32, count: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    if !matches!(face, 10 | 11 | 101 | 111) || count > ALL / 4 { return ARG; }
    let a = addr(lo, hi);
    if !external(h, a, n) { return BAD; }
    if n < count * 4 { return INPUT; }
    for i in 0..count {
        let level = get(a as usize, i);
        if level >= 0xa000 && level <= get(owner(h), 3) {
            if want == 0 { return 1; }
            let status = new_page(h, SAVED, face, 0);
            if status == 0 {
                let o = object(h, get(h, LAST));
                put(o, DATA + 1, level);
                seal(o, OBJECT);
            }
            return status;
        }
    }
    ARG
}

#[no_mangle]
pub unsafe extern "C" fn swap_saved(word: u32, next: u32, want: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    if next == 0 {
        put(h, LAST, 0);
        seal(h, HEAD);
        return 0;
    }
    let p = context(h, 0, DEFERRED);
    let target = context(h, next, SAVED);
    if !valid_pipeline(h, p, IDS) || !valid_pipeline(h, target, IDS) { return STATE; }
    let mut previous = get(h, CURRENT);
    if previous != 0 && (context(h, previous, SAVED) == 0 || !available(h, previous, 1)) {
        return STATE;
    }
    if previous == 0 {
        let status = new_page(h, SAVED, get(owner(h), 2), 0);
        if status != 0 { return status; }
        previous = get(h, LAST);
        let o = object(h, previous);
        put(o, REFS, 0);
        put(o, PINS, 1);
        put(o, DATA + 1, get(owner(h), 3));
        seal(o, OBJECT);
    }
    if want != 0 { change(h, previous, 1); }
    if previous != next {
        let saved = context(h, previous, SAVED);
        transfer(saved, p, PIPE * 4);
        transfer(p, target, PIPE * 4);
        defaults(target);
        seal(p, PAGE);
        seal(saved, PAGE);
        seal(target, PAGE);
        change(h, next, 3);
        put(h, CURRENT, next);
        let old = object(h, previous);
        if get(old, REFS) == 0 {
            bindings(h, saved, 4);
            zero(saved, PAGE * 4);
        }
        change(h, previous, 4);
    }
    put(h, LAST, if want != 0 { previous } else { 0 });
    seal(h, HEAD);
    0
}

#[no_mangle]
pub unsafe extern "C" fn object_ref(word: u32, id: u32, op: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let o = object(h, id);
    if o == 0 || !matches!(op, 1 | 2) { return ARG; }
    if id < LOCAL { return reference(get(h, OWNER), id, op); }
    let kind = get(o, KIND);
    if kind == BATCH { return ARG; }
    if op == 1 && !available(h, id, 1) { return FULL; }
    if op == 2 && get(o, REFS) == 1 && get(o, PINS) == 0 {
        if kind == LIST {
            if !checked_stream(h, o) { return STATE; }
            let first = wide(o, ADDRESS) as usize + STREAM as usize;
            retain_stream(h, first, get(o, LENGTH) - STREAM, 2);
        } else if matches!(kind, DEFERRED | SAVED | BLOCK) {
            let p = context(h, id, kind);
            if !valid_pipeline(h, p, 0) || !intact(h, p) { return STATE; }
            if kind == BLOCK {
                release_block(h, o, p);
            } else {
                retain_stream(h, journal(p), get(p, USED), 2);
                bindings(h, p, 4);
            }
            zero(p, PAGE * 4);
        }
    }
    change(h, id, op)
}

#[no_mangle]
pub unsafe extern "C" fn close(word: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let p = context(h, 0, DEFERRED);
    if !valid_pipeline(h, p, 0) { return STATE; }
    for i in 0..get(h, SLOTS) {
        let o = row(h, i);
        if get(o, ID) != 0 && (get(o, REFS) != 0 || get(o, KIND) == BATCH) { return 4; }
    }
    bindings(h, p, 4);
    zero(h, size(h));
    0
}

// Normalise directly from native descriptors. Read a canonical field at a time
// for comparison, so failed creates need no scratch and cannot perturb the cache.
fn state_words(k: u32) -> u32 {
    17 * (k == BLEND) as u32 + 66 * (k == BLEND1) as u32
        + 13 * matches!(k, DEPTH | SAMPLER) as u32 + 10 * (k == RASTER) as u32
}

unsafe fn blend_word(a: usize, k: u32, i: u32) -> u32 {
    if i == 0 { return (get(a, 0) != 0) as u32; }
    if i == 1 { return (k == BLEND1 && get(a, 1) != 0) as u32; }
    let slot = (i - 2) / 8;
    let field = (i - 2) % 8;
    let enabled;
    let mut first = 8;
    if k == BLEND {
        if field == 0 { return (get(a, slot + 1) != 0) as u32; }
        if field == 7 { return *((a + 60 + slot as usize) as *const u8) as u32; }
        enabled = get(a, slot + 1) != 0;
    } else {
        first = 2 + if get(a, 1) != 0 { 8 * slot } else { 0 };
        enabled = get(a, first) != 0;
        if field == 0 { return enabled as u32; }
        if field == 7 { return get(a, first + 7) & 255; }
    }
    if enabled { get(a, first + field) } else { 1 + matches!(field, 1 | 4) as u32 }
}

unsafe fn independent(a: usize, k: u32) -> bool {
    for i in 10..66 {
        if blend_word(a, k, i) != blend_word(a, k, 2 + (i - 2) % 8) { return true; }
    }
    false
}

unsafe fn canonical(a: usize, k: u32, i: u32) -> u32 {
    if k <= BLEND1 {
        if i == 1 && k == BLEND { return independent(a, k) as u32; }
        return blend_word(a, k, i);
    }
    let v = get(a, i);
    if k == DEPTH {
        if i == 0 || i == 3 { return (v != 0) as u32; }
        if i <= 2 && get(a, 0) == 0 { return i; }
        if i >= 4 && get(a, 3) == 0 {
            return if i == 4 { 65535 } else { 1 + 7 * (i % 4 == 0) as u32 };
        }
        if i == 4 { return v & 65535; }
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

unsafe fn valid_state(a: usize, k: u32) -> bool {
    if k <= BLEND1 {
        for i in 2..66 {
            let v = blend_word(a, k, i);
            let field = (i - 2) % 8;
            if field == 7 && v > 15 || matches!(field, 3 | 6) && !(1..=5).contains(&v)
                || matches!(field, 1 | 2 | 4 | 5) && !matches!(v, 1..=11 | 14..=19) {
                return false;
            }
        }
        return true;
    }
    let v = get(a, 0);
    if k == DEPTH {
        if canonical(a, k, 1) > 1 || !(1..=8).contains(&canonical(a, k, 2)) { return false; }
        for i in 5..13 {
            if !(1..=8).contains(&canonical(a, k, i)) { return false; }
        }
        return true;
    }
    if k == RASTER { return matches!(v, 2 | 3) && (1..=3).contains(&get(a, 1)); }
    (v & !0x95 == 0 || matches!(v, 0x55 | 0xd5 | LOCAL))
        && (1..=5).contains(&get(a, 1)) && (1..=5).contains(&get(a, 2))
        && (1..=5).contains(&get(a, 3)) && (1..=8).contains(&canonical(a, k, 6))
}

// ValueMap folds both zeros together and compares non-finite numbers as null.
fn same_state_field(k: u32, i: u32, a: u32, b: u32) -> bool {
    if a == b { return true; }
    if (k == RASTER && matches!(i, 4 | 5)) || (k == SAMPLER && (i == 4 || i >= 7)) {
        return (a | b) & 0x7fff_ffff == 0 || a & b & 0x7f80_0000 == 0x7f80_0000;
    }
    false
}

#[no_mangle]
pub unsafe extern "C" fn create_state(word: u32, k: u32, lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let raw = addr(lo, hi);
    if !external(h, raw, n) { return BAD; }
    if state_words(k) == 0 { return ARG; }
    if n < state_words(k) * 4 { return INPUT; }
    let a = raw as usize;
    if !valid_state(a, k) { return ARG; }
    let words = if k == BLEND { 66 } else { state_words(k) };
    'objects: for j in 0..get(h, SLOTS) {
        let o = row(h, j);
        let kind = get(o, KIND);
        if kind != k && !(k <= BLEND1 && matches!(kind, BLEND | BLEND1)) { continue; }
        for i in 0..words {
            if i == 1 && k <= BLEND1 { continue; }
            if !same_state_field(k, i, canonical(a, k, i), get(o, DATA + i)) {
                continue 'objects;
            }
        }
        let id = get(o, ID);
        if !available(h, id, 1) { return FULL; }
        change(h, id, 1);
        put(h, LAST, id);
        seal(h, HEAD);
        return 0;
    }
    let id = spare(h);
    if id == 0 { return FULL; }
    let o = make(h, id, k);
    for i in 0..words { put(o, DATA + i, canonical(a, k, i)); }
    seal(o, OBJECT);
    0
}

#[no_mangle]
pub unsafe extern "C" fn describe(word: u32, id: u32, face: u32,
    lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let o = object(h, id);
    if id < LOCAL || o == 0 { return ARG; }
    let raw = addr(lo, hi);
    if !external(h, raw, n) { return BAD; }
    let dst = raw as usize;
    let k = get(o, KIND);
    let src = at(o, DATA);
    if face == ALL {
        if n < 24 { return OUTPUT; }
        put(dst, 0, k);
        put(dst, 1, get(o, REFS));
        put(dst, 2, get(o, PINS));
        put(dst, 3, get(o, LENGTH));
        put(dst, 4, if k == QUERY { data_size(get(o, DATA), eleven(h)) } else { 0 });
        put(dst, 5, if k == QUERY { get(o, MEASUREMENT) } else { 0 });
        return 0;
    }
    if k <= BLEND1 && face == 0 {
        if n < 68 { return OUTPUT; }
        put(dst, 0, get(src, 0));
        let mut factors = 3;
        if k == BLEND {
            for i in 0..8 {
                if get(src, 2 + i * 8) != 0 { factors = 3 + i * 8; break; }
            }
        }
        transfer(at(dst, 9), at(src, factors), 24);
        for i in 0..8 {
            put(dst, i + 1, get(src, 2 + 8 * i));
            *((dst + 60 + i as usize) as *mut u8) = get(src, 9 + 8 * i) as u8;
        }
        return 0;
    }
    let words = if k <= BLEND1 { 66 } else if k <= SAMPLER { state_words(k) }
        else if k == QUERY || k == SAVED { 2 } else if k == LAYOUT { 1 + get(o, DATA) * 7 }
        else if k == DEFERRED || (SHADER..LAYOUT).contains(&k) { 1 } else { return ARG };
    if n < words * 4 { return OUTPUT; }
    transfer(dst, src, words * 4);
    0
}

// The shader core owns translation. Validate the same DXBC envelope and program
// header as the device, retaining the original bytes for that core.
unsafe fn program(a: usize, bytes: u32) -> usize {
    if bytes < 32 || get(a, 0) != 0x4342_5844 || get(a, 6) > bytes
        || get(a, 7) > (bytes - 32) / 4 { return 0; }
    let mut shdr = 0;
    let mut shex = 0;
    for i in 0..get(a, 7) {
        let start = get(a, 8 + i);
        if start > bytes - 8 { return 0; }
        let c = a + start as usize;
        if get(c, 1) > bytes - start - 8 { return 0; }
        if get(c, 0) == 0x5244_4853 { shdr = c; }
        if get(c, 0) == 0x5845_4853 { shex = c; }
    }
    if shdr != 0 { shdr } else { shex }
}

unsafe fn declares_buffers(c: usize) -> bool {
    let size = get(c, 3);
    let mut i = 2;
    while i < size {
        let token = get(c, i + 2);
        let op = token & 2047;
        if (156..=162).contains(&op) { return true; }
        let step = if op == 53 && i + 1 < size { get(c, i + 3) } else { (token >> 24) & 127 };
        if step == 0 || step > size - i { break; }
        i += step;
    }
    false
}

#[no_mangle]
pub unsafe extern "C" fn create_shader(word: u32, stage: u32, so: u32,
    lo: u32, hi: u32, n: u32, out_lo: u32, out_hi: u32, bytes: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let raw = addr(lo, hi);
    let out = addr(out_lo, out_hi);
    if !external(h, raw, n) || !external(h, out, bytes) || overlap(raw, n, out, bytes) {
        return BAD;
    }
    if stage >= 6 || so > 1 || so != 0 && stage != 1 { return ARG; }
    if n < 32 { return INPUT; }
    let a = raw as usize;
    if get(a, 0) == 0x4342_5844 && get(a, 6) > n { return INPUT; }
    let c = program(a, n);
    if c == 0 || get(c, 1) < 8 || get(c, 3) < 2 || get(c, 3) > get(c, 1) / 4 { return ARG; }
    let level = get(owner(h), 3);
    let kind = get(c, 2) >> 16;
    let model = get(c, 2) & 255;
    let expected = if stage == 2 { 0 } else { stage + (stage < 2) as u32 };
    let max = if !eleven(h) { 0x40 } else if level >= 0xb000 { 0x50 }
        else { 0x40 + (level >= 0xa100) as u32 };
    if (kind != expected && !(so == 1 && (kind == 1 || level >= 0xb000 && kind == 4)))
        || model < 0x40 || model > max || stage >= 3 && model < 0x50
        || level < 0xb000 && declares_buffers(c) { return ARG; }
    if bytes < n { return OUTPUT; }
    let id = spare(h);
    if id == 0 { return FULL; }
    let o = make(h, id, SHADER + stage);
    put(o, DATA, get(c, 2));
    transfer(out as usize, a, n);
    keep(o, out as usize, n);
    0
}

// Semantic numbers identify interned uppercase names. Layout rows and signature
// rows have the same schema as passes-rust. Ignore generated system inputs.
#[no_mangle]
pub unsafe extern "C" fn create_layout(word: u32, count: u32, inputs: u32,
    lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let raw = addr(lo, hi);
    if !external(h, raw, n) { return BAD; }
    if count > 16 || inputs > 512 || raw == 0 && eleven(h) { return ARG; }
    if n < count * 28 + inputs * 16 { return INPUT; }
    let a = raw as usize;
    for i in 0..count {
        let e = at(a, i * 7);
        let f = get(e, 2);
        let align = if matches!(f, 28 | 30..=32 | 49..=52 | 61..=65) { 1 }
            else if matches!(f, 10..=14 | 34..=38 | 54 | 56..=59) { 2 } else { 4 };
        if get(e, 0) == 0 || get(e, 3) >= 16 || get(e, 4) != ALL && get(e, 4) & (align - 1) != 0 {
            return ARG;
        }
        for j in 0..i {
            if get(a, j * 7 + 3) == get(e, 3) && get(a, j * 7 + 5) != get(e, 5) { return ARG; }
        }
    }
    for i in 0..inputs {
        let v = at(a, count * 7 + i * 4);
        if matches!(get(v, 3), 6 | 8) { continue; }
        let mut found = false;
        for j in 0..count {
            found |= wide(v, 0) == wide(a, j * 7);
        }
        if !found { return ARG; }
    }
    let id = spare(h);
    if id == 0 { return FULL; }
    let o = make(h, id, LAYOUT);
    put(o, DATA, count);
    transfer(at(o, DATA + 1), a, count * 28);
    seal(o, OBJECT);
    0
}

#[no_mangle]
pub unsafe extern "C" fn create_linkage(word: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let id = spare(h);
    if id == 0 { return FULL; }
    seal(make(h, id, LINKAGE), OBJECT);
    0
}

const FAIL: i32 = 0x8000_4005u32 as i32;
const SDK: i32 = 0x887a_002du32 as i32;

#[no_mangle]
pub extern "C" fn formats() -> u32 { FORMATS }

#[no_mangle]
pub extern "C" fn validate_ten(driver: u32, software: u32, flags: u32,
    sdk: u32, level: u32) -> i32 {
    if level != 0 {
        if sdk != 32 || !matches!(level, 0x9100 | 0x9200 | 0x9300 | 0xa000 | 0xa100) {
            return ARG;
        }
        if level != 0xa000 { return UNSUPPORTED; }
    } else if sdk != 29 { return ARG; }
    if !matches!(driver, 0..=3 | 5) || flags & !0x6bf != 0 || (driver == 3) != (software != 0) {
        return ARG;
    }
    if flags & 2 != 0 { SDK } else { 0 }
}

#[no_mangle]
pub unsafe extern "C" fn validate_eleven(word: u32, adapter: u32, driver: u32, software: u32,
    flags: u32, want: u32, count: u32, lo: u32, hi: u32, n: u32,
    out_lo: u32, out_hi: u32, bytes: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let raw = addr(lo, hi);
    let dst = addr(out_lo, out_hi);
    if count > ALL / 4 || !external(h, raw, n) || !external(h, dst, bytes)
        || overlap(raw, n, dst, bytes) { return BAD; }
    if n < count * 4 { return INPUT; }
    if bytes < 4 { return OUTPUT; }
    let mut level = if count == 0 { 0xb000 } else { 0 };
    let mut hr = 0;
    if (adapter != 0) != (driver == 0) || driver > 5 || flags & !0x9ef != 0
        || (driver == 4) != (software != 0) {
        hr = ARG;
    } else if flags & 0x800 != 0 {
        hr = UNSUPPORTED;
    } else if flags & 2 != 0 {
        hr = SDK;
    } else {
        for i in 0..count {
            let v = get(raw as usize, i);
            if matches!(v, 0xa000 | 0xa100 | 0xb000) {
                if level == 0 { level = v; }
            } else if !matches!(v, 0x9100 | 0x9200 | 0x9300 | 0xb100 | 0xc000 | 0xc100) {
                hr = ARG;
            }
        }
        if level == 0 { hr = ARG; }
    }
    put(dst as usize, 0, if hr == 0 { level } else { 0 });
    if hr == 0 && want == 0 { 1 } else { hr }
}

#[no_mangle]
pub extern "C" fn swap_chain(effect: u32, buffers: u32, samples: u32, window: u32) -> i32 {
    if !matches!(effect, 0 | 1 | 3 | 4) || buffers == 0 || buffers > 16 || window == 0
        || effect >= 3 && (buffers < 2 || samples > 1) { ARG } else { 0 }
}

#[no_mangle]
pub extern "C" fn back_buffer(effect: u32, buffers: u32, index: u32, usage: u32,
    what: u32) -> u32 {
    if what == 0 {
        return if matches!(effect, 1 | 3 | 4) { buffers.saturating_sub(1) } else { 0 };
    }
    if what == 1 { return usage | if index == 0 { 0x240 } else { 0x140 }; }
    (usage & 32) | ((usage & 16) >> 1) | ((usage & 1024) >> 3)
}

#[no_mangle]
pub unsafe extern "C" fn property(word: u32, ctx: u32, op: u32, x: u32, y: u32) -> i32 {
    let h = head(word);
    if h == 0 || context(h, ctx, DEFERRED) == 0 { return STATE; }
    let mut answer = 0;
    match op {
        0 => return get(owner(h), 3) as i32,
        1 => return get(h, FLAGS) as i32,
        2 => return (ctx != 0 && ctx != ALL) as i32,
        3 | 4 | 5 => return 0,
        6 => return get(h, EXCEPTION) as i32,
        7 => put(h, EXCEPTION, x),
        8 => return get(h, TEXT) as i32,
        9 => return get(h, TEXT + 1) as i32,
        10 => { put(h, TEXT, x); put(h, TEXT + 1, y); }
        11 => return get(h, PROTECTED) as i32,
        12 => {
            answer = get(h, PROTECTED) as i32;
            put(h, PROTECTED, (x != 0) as u32);
        }
        13 => return get(h, LATENCY) as i32,
        14 => {
            if x > 16 { return CALL; }
            put(h, LATENCY, if x == 0 { 3 } else { x });
        }
        15 => return UNSUPPORTED,
        16 => return if x == 0 { ARG } else { UNSUPPORTED },
        17 => return -1,
        18 => return get(h, CURRENT) as i32,
        19 => return get(context(h, ctx, DEFERRED), USED) as i32,
        20 => return get(h, SUBMITTED) as i32,
        21 => return get(h, RECORDED) as i32,
        22 => {
            let mut count = 0;
            for i in 0..get(h, SLOTS) {
                count += (1..=5).contains(&get(row(h, i), KIND)) as i32;
            }
            return count;
        }
        _ => return ARG,
    }
    seal(h, HEAD);
    answer
}

// CheckFeatureSupport may receive an unknown feature and a zero-sized structure.
// In that case the selector alone cannot distinguish it from a standalone method.
#[no_mangle]
pub unsafe extern "C" fn check_feature(word: u32, feature: u32, format: u32, asked: u32,
    lo: u32, hi: u32, n: u32) -> i32 {
    let selector = if feature < 16 { feature } else { ALL };
    capability(word, selector, format, 0, asked, lo, hi, n)
}

#[no_mangle]
pub unsafe extern "C" fn capability(word: u32, feature: u32, format: u32, samples: u32,
    asked: u32, lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let dst = addr(lo, hi);
    if !external(h, dst, n) { return BAD; }
    // The standalone methods have no feature structure. Keep unsupported guest
    // feature numbers from being interpreted as one of those methods.
    if feature > 18 || feature >= 16 && asked != 0 { return ARG; }
    let need = 4 + 4 * matches!(feature, 0 | 2 | 3 | 8 | 18) as u32
        + 52 * (feature == 5) as u32 + 12 * matches!(feature, 10 | 13) as u32
        + 28 * (feature == 14) as u32 + 4 * (feature == 18) as u32;
    if feature < 16 && asked != need { return ARG; }
    let out = dst as usize;
    if feature == 17 && format != 0 && (format >= FORMATS || get(h, CAPS + format * 4 + 2) == 0) {
        return ARG;
    }
    if n < need { return OUTPUT; }
    if feature == 17 {
        let q = get(h, CAPS + 4 * format + 1);
        let levels = ((samples == 1 && format != 0) || (samples == 4 && q == 1)) as u32;
        put(out, 0, levels);
        return if samples == 0 || samples > 32 { FAIL } else { 0 };
    }
    zero(out, need);
    if feature == 18 {
        put(out, 2, 1);
        return 0;
    }
    if feature == 2 || feature == 3 { put(out, 0, format); }
    if feature == 2 || feature == 16 {
        let value = if format < FORMATS { get(h, CAPS + 4 * format) } else { 0 };
        put(out, (feature == 2) as u32, value);
        return if value == 0 { FAIL } else { 0 };
    }
    let doubles = (get(owner(h), 3) >= 0xb000) as u32;
    if matches!(feature, 0 | 7 | 9 | 11 | 15) { put(out, 0, 1); }
    if feature == 1 { put(out, 0, doubles); }
    if feature == 5 {
        put(out, 7, 1);
        put(out, 8, 1);
        put(out, 12, doubles);
    }
    if feature == 13 {
        for i in 0..4 { put(out, i, 1); }
    }
    0
}

// Exact reservations. Query in the same context immediately before recording.
#[no_mangle]
pub unsafe extern "C" fn required(word: u32, ctx: u32, op: u32, count: u32, extra: u32) -> u32 {
    let h = head(word);
    if h == 0 { return 0; }
    let p = context(h, ctx, DEFERRED);
    if p == 0 { return 0; }
    if op == 0 { return STREAM + get(p, USED); }
    if op == 24 {
        let o = object(h, count);
        if count < LOCAL || o == 0 || get(o, KIND) != LIST { return 0; }
        return get(o, LENGTH);
    }
    let mut n = fixed_bytes(op);
    if op >= SET {
        let k = op - SET;
        if k > 37 || (count > limit(k) && !(k == 35 && count == ALL))
            || k == 35 && extra != ALL && extra > 64 { return 0; }
        n = input_words(k, count, extra) * 4;
    } else if op > CLEAR { return 0; }
    if matches!(op, 16 | 17) {
        if count > 0x7ff0_0000 - n { return 0; }
        n += count;
    }
    let ids = if snapshot(op) { count_ids(h, p) } else { 0 };
    STREAM + packet_bytes(op, n, ids + explicit(op, count, extra))
}

// A use starts with the bound object's ID. The next three words are the
// backing ID, revision and byte size captured when this batch was made.
unsafe fn pass_buffer(dst: usize, usage: usize) {
    transfer(dst, at(usage, 1), 12);
}

// Write the fixed part of a passes-rust request from an immutable batch. The
// translator supplies program shapes and binding rows separately. No live slots
// or resident argument bytes participate in this conversion.
#[no_mangle]
pub unsafe extern "C" fn pass_request(word: u32, id: u32, index: u32,
    lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let o = object(h, id);
    if id < LOCAL || o == 0 || get(o, KIND) != BATCH { return STALE; }
    if !checked_stream(h, o) { return STATE; }
    let raw = addr(lo, hi);
    if !external(h, raw, n) { return BAD; }
    let a = wide(o, ADDRESS) as usize;
    if index >= get(a, 3) { return ARG; }
    let mut q = a + STREAM as usize;
    for _ in 0..index { q += get(q, 0) as usize; }
    let op = get(q, 1);
    if !matches!(op, 1..=7 | 133) { return ARG; }
    if n < 240 * 4 { return OUTPUT; }
    let out = raw as usize;
    let input = payload(q);
    let total = (get(q, 0) / 4 - get(q, 3)) / USE;
    zero(out, 240 * 4);
    if op == 133 {
        put(out, 0, 3);
        for j in 0..total {
            let u = at(uses(q), j * USE);
            pass_buffer(at(out, 64 + j * 4), u);
            put(out, 67 + j * 4, get(input, 2 * j + 1));
        }
        return 0;
    }
    let p = image(q);
    put(out, 0, 1 + matches!(op, 4 | 7) as u32 + 3 * (op == 3) as u32);
    let mut flags = matches!(op, 2 | 6) as u32 + 16 * (get(owner(h), 3) == 0xb000) as u32;
    if op >= 5 {
        flags |= 2 << get(input, 2);
        pass_buffer(at(out, 21), uses(q));
        put(out, 24, get(input, 1));
        put(out, 25, get(q, 15));
    } else if op != 3 {
        transfer(at(out, 3), input, fixed_bytes(op));
    }
    put(out, 1, flags);
    put(out, 2, get(p, TOPO));
    put(out, 8, get(p, 0));
    put(out, 9, get(p, STAGE));
    put(out, 10, get(p, 3 * STAGE));
    put(out, 11, get(p, 4 * STAGE));
    put(out, 12, get(p, 5 * STAGE));
    put(out, 13, get(p, IL));
    transfer(at(out, 19), at(p, INDEX), 8);
    // Strides and offsets also exist for empty slots, which have no use row.
    for j in 0..32 {
        transfer(at(out, 83 + j * 5), at(p, STRIDES + j * 2), 8);
    }
    for j in 0..4 {
        put(out, 67 + j * 4, get(p, OFFSETS + j));
    }
    for j in 0..total {
        let u = at(uses(q), j * USE);
        let i = get(u, 5);
        if i == IB {
            pass_buffer(at(out, 16), u);
        } else if (VB..IB).contains(&i) {
            pass_buffer(at(out, 80 + (i - VB) * 5), u);
        } else if (SO..PRED).contains(&i) {
            pass_buffer(at(out, 64 + (i - SO) * 4), u);
        }
    }
    0
}

// Only check the incoming call here. Execution and map/reader arbitration are
// resource operations, and are ordered by the consumer of the command stream.
unsafe fn usage_index(b: usize) -> u32 {
    let dim = get(b, KIND);
    DESC + 1 + 3 * (dim != 1) as u32 + 3 * (dim == 3) as u32 + (dim == 4) as u32
}

unsafe fn levels(b: usize) -> u32 {
    let dim = get(b, KIND);
    if dim == 1 { 1 } else { get(b, DESC + dim - 1).max(1) }
}

unsafe fn slices(b: usize) -> u32 {
    let dim = get(b, KIND);
    if dim == 2 || dim == 3 { get(b, DESC + dim) } else { 1 }
}

unsafe fn subresource(b: usize, i: u32) -> bool {
    (i as u64) < levels(b) as u64 * slices(b) as u64
}

unsafe fn extent(b: usize, index: u32, axis: u32) -> u32 {
    if axis > 0 && get(b, KIND) < axis + 2 { return 1; }
    let level = index % levels(b).max(1);
    (get(b, DESC + axis) >> (level & 31)).max(1)
}

unsafe fn format(b: usize) -> u32 {
    let dim = get(b, KIND);
    if dim == 1 { 0 } else { get(b, DESC + 3 + (dim != 2) as u32) }
}

fn block_shift(f: u32) -> u32 { 2 * matches!(f, 70..=84 | 94..=99) as u32 }

unsafe fn whole(b: usize) -> bool {
    (get(b, KIND) == 3 && get(b, DESC + 5) > 1)
        || get(b, usage_index(b) + 1) & 64 != 0
}

unsafe fn empty_box(b: usize) -> bool {
    get(b, 3) <= get(b, 0) || get(b, 4) <= get(b, 1) || get(b, 5) <= get(b, 2)
}

unsafe fn transfer_status(h: usize, op: u32, a: usize) -> i32 {
    let dst = backing(h, get(a, 0));
    let usage = usage_index(dst);
    if op == 18 {
        return if get(dst, usage + 3) & 1 == 0 { IGNORED } else { 0 };
    }
    let to = if op == 14 { 0 } else { get(a, 1) };
    if !subresource(dst, to) || get(dst, usage) == 1 { return IGNORED; }
    let f = format(dst);
    if f >= FORMATS { return STATE; }
    let first = CAPS + f * 4;
    let shift = block_shift(f);
    if op == 16 {
        let boxed = get(a, 4) != 0;
        let b = at(a, 6);
        if get(dst, usage) != 0 || boxed && empty_box(b) { return IGNORED; }
        let mut length = 0u64;
        for axis in 0..3 {
            let maximum = extent(dst, to, axis);
            let start = if boxed { get(b, axis) } else { 0 };
            let end = if boxed { get(b, axis + 3) } else { maximum };
            if end > maximum { return IGNORED; }
            let units = if axis == 2 { end - start }
                else { ((end - 1) >> shift) + 1 - (start >> shift) };
            if axis == 0 {
                length = units as u64 * get(h, first + 3).max(1) as u64;
            } else {
                length = length.saturating_add((units - 1) as u64 * get(a, axis + 1) as u64);
            }
        }
        if length > ALL as u64 { return BAD; }
        return if length > get(a, 5) as u64 { INPUT } else { 0 };
    }
    let src = object(h, get(a, argument(op, 0, 1)));
    let from = if op == 14 { 0 } else if op == 19 { get(a, 3) } else { get(a, 6) };
    if !subresource(src, from) || dst == src && (to == from || get(dst, KIND) == 1) {
        return IGNORED;
    }
    let g = format(src);
    if g >= FORMATS { return STATE; }
    let second = CAPS + g * 4;
    let family = get(h, first + 2);
    let other = get(h, second + 2);
    if op == 19 {
        let asked = get(a, 4);
        if get(src, DESC + 5) < 2 || get(dst, DESC + 5) != 1 || get(dst, usage) != 0
            || extent(dst, to, 0) != get(src, DESC) || extent(dst, to, 1) != get(src, DESC + 1)
            || asked >= FORMATS || get(h, CAPS + 4 * asked + 2) != family || family != other
            || (f != family && f != asked) || (g != other && g != asked)
            || asked == family && !matches!(asked, 26 | 65 | 67 | 89) {
            return IGNORED;
        }
        return 0;
    }
    let dim = get(dst, KIND);
    if !eleven(h) && get(dst, usage + 1) & 64 != 0 && get(src, usage_index(src) + 1) & 64 == 0
        || dim != get(src, KIND) && (op == 14 || dim == 1 || get(src, KIND) == 1) {
        return IGNORED;
    }
    let by = block_shift(g);
    if family != other {
        let plain = if shift != 0 { other } else { family };
        let blocks = get(owner(h), 3) >= 0xa100 && shift != by && matches!(plain, 1 | 9 | 15)
            && get(h, first + 3) == get(h, second + 3);
        if !blocks && !(eleven(h) && matches!((family, other), (39, 67) | (67, 39))) {
            return IGNORED;
        }
    }
    if op == 14 {
        if levels(dst) != levels(src) || slices(dst) != slices(src)
            || extent(dst, 0, 2) != extent(src, 0, 2) { return IGNORED; }
        for axis in 0..2 {
            if (extent(dst, 0, axis) - 1) >> shift != (extent(src, 0, axis) - 1) >> by {
                return IGNORED;
            }
        }
    } else {
        if get(a, 7) != 0 && empty_box(at(a, 8)) { return IGNORED; }
        if (whole(dst) || whole(src)) && get(a, 2) | get(a, 3) | get(a, 4) | get(a, 7) != 0 {
            return IGNORED;
        }
    }
    0
}
