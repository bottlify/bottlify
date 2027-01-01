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
const UNEXPECTED: i32 = 0x8000_ffffu32 as i32;
const HAZARD: i32 = -5;
const READBACK: i32 = 7;
const READER: i32 = 8;
const MAPPED: i32 = 9;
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
// Zero keeps the original descriptor-only ABI. ALL means the recorder is idle.
const PENDING: u32 = TOTALS + 10;
const IN_FLIGHT: i32 = 15;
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
const NEXT_PACKET: u32 = DATA + 1;
const NEXT_STEP: u32 = DATA + 2;
const NEXT_BYTE: u32 = DATA + 3;
// Only deferred contexts and batches lend this unused part of their sealed row.
const REQUEST: u32 = DATA + 4;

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
        if get(h, PENDING) != 0 && matches!(get(o, KIND), BATCH | DEFERRED) {
            for j in REQUEST..REQUEST + 16 {
                if get(o, j) != 0 { return 0; }
            }
        }
    }
    let active = get(h, PENDING);
    if active != 0 && active != ALL {
        let b = object(h, active);
        if active < LOCAL || b == 0 || get(b, KIND) != BATCH { return 0; }
    }
    h
}

unsafe fn pending(h: usize) -> bool {
    let id = get(h, PENDING);
    id != 0 && id != ALL
}

#[no_mangle]
pub unsafe extern "C" fn pending_batch(word: u32) -> u32 {
    let h = head(word);
    if h != 0 && pending(h) { get(h, PENDING) } else { 0 }
}

// Choose the consumer once on a fresh device. The owner's request address
// is a word index even on memory64. Check the last possible row up front.
#[no_mangle]
pub unsafe extern "C" fn own_recording(word: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    if get(h, PENDING) != 0 || get(h, SERIAL) != 0 || get(h, RECORDED) != 0 { return ARG; }
    if at(row(h, get(h, SLOTS) - 1), REQUEST) as u64 / 4 > ALL as u64 { return BAD; }
    put(h, PENDING, ALL);
    seal(h, HEAD);
    0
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
    // heldToSlots caps the count independently of start. readSlots returns
    // nulls beyond the end, including when start itself exceeds the limit.
    if k > 37 || limit(k) == 1 && (start != 0 || count != 1)
        || matches!(k, 29 | 30 | 33) && start != 0 { return ARG; }
    let count = count.min(limit(k));
    let extra = if k == 35 { extra.min(64) } else { extra };
    let start = start.min(if k == 35 { 64 } else { limit(k) });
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
            for j in 0..count.min(limit(k) - start) { put(out, j * 3 + 2, 4096); }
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
        if past_slot(k, start, count, j) { continue; }
        let id = binding(h, p, slot_index(k, start, count, j));
        if !available(h, id, n) { return STATE; }
    }
    for j in 0..n {
        let dst = at(out, j * width(k));
        if past_slot(k, start, count, j) {
            zero(dst, width(k) * 4);
            continue;
        }
        let i = slot_index(k, start, count, j);
        let id = binding(h, p, i);
        change(h, id, 1);
        put(dst, 0, id);
        if k == 33 {
            put(dst, 1, if get(p, i) != 0 { ALL } else { 0 });
        } else if width(k) > 1 {
            transfer(at(dst, 1), at(p, aux(k, start + j)), (width(k) - 1) * 4);
        }
    }
    0
}

fn past_slot(k: u32, start: u32, count: u32, j: u32) -> bool {
    if k == 35 { j > count && start + j - count - 1 >= 64 }
    else { start + j >= limit(k) }
}

// A stream header precedes one or more variable packets. The row at the end of
// each packet carries the object's generation and its read/write use at this call.
const STREAM: u32 = 16;
const PACKET: u32 = 16;
const USE: u32 = 7;
const START: u32 = 99;
const SET: u32 = 100;
const CLEAR: u32 = 23;
const NEST: u32 = 24;
const EXPANDED: u32 = DATA;
const NESTED: u32 = DATA + 1;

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
    matches!(op, 5..=21 | NEST) as u32 + matches!(op, 14 | 15 | 19 | 20) as u32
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

// Query the live image before publishing an immediate call. An indirect
// argument is an additional reader even when it occupies no pipeline slot.
unsafe fn hazards(h: usize, p: usize, op: u32, a: usize) -> u32 {
    let mut flags = 0;
    for w in SO..IDS {
        if access(op, w) != 2 { continue; }
        let id = binding(h, p, w);
        if id == 0 { continue; }
        let x = object(h, id);
        let b = get(backing(h, id), ID);
        if matches!(op, 5..=7) && get(a, 0) == b { flags |= 1; }
        for r in 0..IDS {
            let mode = access(op, r);
            if w == r || mode == 0 { continue; }
            let src = binding(h, p, r);
            if src == 0 || src >= LOCAL || get(backing(h, src), ID) != b { continue; }
            let y = object(h, src);
            if get(x, KIND) == 64 && get(y, KIND) == 8 && eleven(h) {
                let bit = if matches!(get(y, DESC), 22 | 47) { 2 } else { 1 };
                if get(x, DESC + 2) & bit != 0 { continue; }
            }
            if get(x, 9) == 0 || get(y, 9) == 0 || intersects(h, x, y) { flags |= mode; }
        }
    }
    flags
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
    if payload(q) != a { transfer(payload(q), a, n); }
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
        put(q, 8, hazards(h, state, op, a));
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
            || !(matches!(op, 1..=24 | 99..=137)) || (length / 4 - first) % USE != 0 {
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
        } else if op == NEST {
            if bytes != 8 || total != 1 { return false; }
            let id = get(payload(q), 0);
            let child = object(h, id);
            if id < LOCAL || child == 0 || get(child, KIND) != LIST || get(child, REFS) == 0
                || get(q, 5) != get(child, EXPANDED) { return false; }
        } else if valid_call(h, op, payload(q), bytes) != 0 {
            return false;
        }
        let args = explicit(op, count, extra);
        if args != get(q, 4) || args > total || total > IDS + 128 { return false; }
        if get(h, PENDING) != 0 {
            if op >= SET && validate_slots(h, op - SET, get(q, 5), count, extra,
                payload(q)) != 0 { return false; }
            let mut j = args;
            if snapshot(op) {
                for i in 0..IDS {
                    if get(image(q), i) == 0 { continue; }
                    if j == total || get(uses(q), j * USE + 5) != i
                        || get(uses(q), j * USE + 6) != access(op, i) { return false; }
                    j += 1;
                }
            }
            if j != total { return false; }
        }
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
            let id = get(uses(q), j * USE);
            if op == 2 && get(q, 1) == NEST && get(object(h, id), REFS) == 1 {
                // Leave the prefix reachable until its children are released.
                put(object(h, id), REFS, 0);
            } else {
                change(h, id, op);
            }
        }
        n -= length;
        q += length as usize;
    }
}

unsafe fn journal(p: usize) -> usize { at(p, PAGE) }

unsafe fn intact(h: usize, p: usize) -> bool {
    let n = get(p, USED);
    get(p, HASH) == digest(journal(p), n, 0) && packets_valid(h, journal(p), n)
        && lists_intact(h, journal(p), n)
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

// A batch owns one pin per occurrence, even for repeated slots. Validate
// the whole claim before releasing any of it. The stream is already bounded.
unsafe fn enough_pins(h: usize, o: usize) -> bool {
    let first = body(o);
    let mut q = first;
    let mut left = get(o, LENGTH) - STREAM;
    let mut seen = 0;
    while left != 0 {
        for i in 0..use_count(q) {
            let id = get(uses(q), i * USE);
            if id == 0 { continue; }
            seen += 1;
            let pins = get(object(h, id), PINS);
            if pins >= seen { continue; }
            let mut required = 1;
            let mut p = first;
            loop {
                let end = if p == q { i } else { use_count(p) };
                for j in 0..end {
                    required += (get(uses(p), j * USE) == id) as u32;
                }
                if required > pins { return false; }
                if p == q { break; }
                p += get(p, 0) as usize;
            }
        }
        left -= get(q, 0);
        q += get(q, 0) as usize;
    }
    true
}

unsafe fn sealed_stream(h: usize, o: usize) -> bool {
    let a = wide(o, ADDRESS) as usize;
    let n = get(o, LENGTH);
    if n < STREAM || n >= LOCAL || get(o, CHECK) != digest(a, n, VERSION)
        || get(a, 0) != VERSION || get(a, 1) != get(o, ID) || get(a, 2) != n
        || !packets_valid(h, body(o), n - STREAM) { return false; }
    if get(o, KIND) == LIST {
        let shape = expansion(body(o), n - STREAM, get(o, ID));
        return shape == wide(o, EXPANDED) && (shape as u32) < LOCAL - STREAM;
    }
    let mut pos = STREAM;
    let mut index = 0;
    while pos < n {
        let q = a + pos as usize;
        if get(q, 1) == NEST { return false; }
        if get(h, PENDING) != 0 {
            let words = if needs_arguments(q) {
                3 + (get(q, 1) == 5) as u32 + 2 * (get(q, 1) == 6) as u32
            } else { 0 };
            if get(q, 9) != words { return false; }
            for j in 0..use_count(q) {
                let id = get(uses(q), j * USE);
                if id != 0 && get(object(h, id), PINS) == 0 { return false; }
            }
        }
        if get(o, NEXT_PACKET) == index && get(o, NEXT_BYTE) != pos - STREAM { return false; }
        pos += get(q, 0);
        index += 1;
    }
    index == get(a, 3) && (get(o, NEXT_PACKET) < index || get(o, NEXT_PACKET) == index
        && get(o, NEXT_BYTE) == n - STREAM && get(o, NEXT_STEP) == 0)
}

unsafe fn expansion(mut q: usize, mut n: u32, parent: u32) -> u64 {
    let mut size = 0u32;
    let mut nested = 0;
    while n != 0 {
        let len = get(q, 0);
        if get(q, 1) == NEST {
            if get(payload(q), 0) >= parent { return u64::MAX; }
            nested = 1;
            size = size.saturating_add(get(q, 5));
        } else {
            size = size.saturating_add(len);
        }
        n -= len;
        q += len as usize;
    }
    addr(size, nested)
}

unsafe fn checked_stream(h: usize, o: usize) -> bool {
    sealed_stream(h, o) && (get(o, KIND) != LIST || get(o, NESTED) == 0
        || lists_intact(h, body(o), get(o, LENGTH) - STREAM))
}

unsafe fn body(o: usize) -> usize { wide(o, ADDRESS) as usize + STREAM as usize }

// Lists can only point to older lists. Check the graph without using a call
// stack, including branches whose execution would produce no packets.
unsafe fn lists_intact(h: usize, mut q: usize, mut n: u32) -> bool {
    while n != 0 {
        if get(q, 1) == NEST {
            for i in 0..get(h, SLOTS) {
                let o = row(h, i);
                if get(o, KIND) == LIST && !sealed_stream(h, o) { return false; }
            }
            break;
        }
        n -= get(q, 0);
        q += get(q, 0) as usize;
    }
    true
}

unsafe fn dispose_stream(h: usize, q: usize, n: u32) {
    retain_stream(h, q, n, 2);
    loop {
        let mut more = false;
        for i in 0..get(h, SLOTS) {
            let o = row(h, i);
            if get(o, KIND) == LIST && get(o, REFS) == 0 {
                retain_stream(h, body(o), get(o, LENGTH) - STREAM, 2);
                zero(o, OBJECT * 4);
                more = true;
            }
        }
        if !more { break; }
    }
}

// Seek a packet in the expanded stream. A nested call occupies its child's
// expanded length. The immutable pipeline in each draw includes restore effects.
unsafe fn leaf(h: usize, root: usize, mut offset: u32) -> usize {
    let mut q = body(root);
    if get(root, NESTED) == 0 { return q + offset as usize; }
    loop {
        let nested = get(q, 1) == NEST;
        let length = get(q, if nested { 5 } else { 0 });
        if offset >= length {
            offset -= length;
            q += get(q, 0) as usize;
        } else if nested {
            let child = object(h, get(payload(q), 0));
            q = body(child);
            if get(child, NESTED) == 0 { return q + offset as usize; }
        } else {
            return q;
        }
    }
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
        if !intact(h, p) { return STATE; }
        if length > get(h, ROOM) - get(p, USED) { return JOURNAL; }
        if matches!(op, 135..=137) {
            let status = preflight(h, op, a, p, count, extra);
            if status != 0 { return status; }
            if get(h, PENDING) != 0 {
                if pending(h) { return IN_FLIGHT; }
                let o = object(h, get(p, HOLDER));
                let status = initial_counts(h, o, op - SET, count, extra, a, n);
                if status != 0 { return status; }
            }
        }
        let q = journal(p) + get(p, USED) as usize;
        packet(h, q, p, op, start, count, extra, a, n, length);
        append(h, p, length);
    } else {
        if pending(h) { return IN_FLIGHT; }
        if room < STREAM + length { return OUTPUT; }
        let status = preflight(h, op, a, p, count, extra);
        if status != 0 { return status; }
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
    let status = validate_slots(h, k, start, count, extra, a);
    if status != 0 { return status; }
    let status = emit(h, p, SET + k, start, count, extra, a, need, out as usize, bytes, 0);
    if status != 0 { return status; }
    install(h, p, k, start, count, extra, a);
    0
}

unsafe fn validate_slots(h: usize, k: u32, start: u32, count: u32, extra: u32, a: usize) -> i32 {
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
        if matches!(op, 17 | 21) && !eleven(h) { return ARG; }
        if op == 20 {
            if j == 0 {
                let offset = get(a, 1);
                let usage = get(o, DESC + 1);
                if usage == 1 || offset >= get(o, 7)
                    || usage != 3 && (offset & 3 != 0 || get(o, 7) - offset < 4) {
                    return IGNORED;
                }
            } else if !has_counter(o) { return IGNORED; }
        }
    }
    if matches!(op, 14..=16 | 18 | 19) { return transfer_status(h, op, a); }
    0
}

#[no_mangle]
pub unsafe extern "C" fn command(word: u32, ctx: u32, op: u32, lo: u32, hi: u32, n: u32,
    out_lo: u32, out_hi: u32, bytes: u32, time_lo: u32, time_hi: u32) -> i32 {
    issue(word, ctx, op, lo, hi, n, out_lo, out_hi, bytes, time_lo, time_hi, false)
}

#[no_mangle]
pub unsafe extern "C" fn checked_command(word: u32, ctx: u32, op: u32, lo: u32, hi: u32, n: u32,
    out_lo: u32, out_hi: u32, bytes: u32, time_lo: u32, time_hi: u32) -> i32 {
    issue(word, ctx, op, lo, hi, n, out_lo, out_hi, bytes, time_lo, time_hi, true)
}

unsafe fn issue(word: u32, ctx: u32, op: u32, lo: u32, hi: u32, n: u32,
    out_lo: u32, out_hi: u32, bytes: u32, time_lo: u32, time_hi: u32, strict: bool) -> i32 {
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
    let strict = strict || get(h, PENDING) != 0;
    if strict && matches!(op, 5..=7) && get(a, 2) != 0
        && get(object(h, get(a, 0)), DESC + 4) & 16 == 0 { return -1; }
    if strict && snapshot(op) && hazards(h, p, op, a) != 0 { return HAZARD; }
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
    if raw != 0 && bytes < STREAM + n { return OUTPUT; }
    let next = if restore != 0 { packet_bytes(START, 0, count_ids(h, p)) } else { 0 };
    if next > get(h, ROOM) { return JOURNAL; }
    if raw == 0 {
        dispose_stream(h, journal(p), n);
    } else {
        let id = spare(h);
        if id == 0 { return FULL; }
        let shape = expansion(journal(p), n, id);
        if shape as u32 >= LOCAL - STREAM { return FULL; }
        let out = raw as usize;
        let o = stream(h, id, LIST, out, n);
        pair(o, EXPANDED, shape);
        transfer(out + STREAM as usize, journal(p), n);
        keep(o, out, n + STREAM);
    }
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
    if raw == 0 { UNEXPECTED } else { 0 }
}

#[no_mangle]
pub unsafe extern "C" fn execute(word: u32, ctx: u32, list: u32, restore: u32,
    lo: u32, hi: u32, bytes: u32, time_lo: u32, time_hi: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let p = context(h, ctx, DEFERRED);
    if list == 0 {
        if !valid_pipeline(h, p, 0) || !intact(h, p) { return STATE; }
        if !external(h, addr(lo, hi), bytes) { return BAD; }
        if ignored(h, ctx) { return IGNORED; }
        if get(p, HOLDER) != 0 && restore == 0 { clear_pipeline(h, p); }
        return 0;
    }
    let o = object(h, list);
    if list < LOCAL || o == 0 || get(o, KIND) != LIST { return ARG; }
    if !valid_pipeline(h, p, IDS) || !checked_stream(h, o) { return STATE; }
    let raw = addr(lo, hi);
    if !external(h, raw, bytes) { return BAD; }
    let n = get(o, EXPANDED);
    if ignored(h, ctx) { return IGNORED; }
    if get(p, HOLDER) != 0 {
        if !intact(h, p) { return STATE; }
        let length = packet_bytes(NEST, 8, 1);
        if length > get(h, ROOM) - get(p, USED) { return JOURNAL; }
        if !available(h, list, 1) { return FULL; }
        let q = journal(p) + get(p, USED) as usize;
        packet(h, q, p, NEST, n, 0, 0, o, 8, length);
        put(payload(q), 1, (restore != 0) as u32);
        append(h, p, length);
    } else {
        if pending(h) { return IN_FLIGHT; }
        if bytes < STREAM + n { return OUTPUT; }
        let status = plan_list(h, o, n);
        if status != 0 { return status; }
        let id = spare(h);
        if id == 0 || get(h, RECORDED) == ALL { return FULL; }
        let dst = raw as usize;
        let batch = stream(h, id, BATCH, dst, n);
        let mut pos = 0;
        while pos < n {
            let q = leaf(h, o, pos);
            transfer(dst + (STREAM + pos) as usize, q, get(q, 0));
            pos += get(q, 0);
        }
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
            let u = at(uses(q), j * USE);
            refresh(h, u);
            let id = get(u, 0);
            if id != 0 && id < LOCAL {
                let b = get(u, 1);
                let first = out + STREAM as usize;
                let revision = projected(h, 0, first, n - left, b);
                put(u, 2, revision);
                if id == b {
                    put(u, 4, revision);
                } else if get(u, 4) != 0 {
                    let prior = projected(h, 0, first, n - left, id);
                    put(u, 4, prior + counter_steps(h, q, id, j));
                }
            }
        }
        let a = payload(q);
        if matches!(op, 1 | 2) {
            note(h, image(q), get(a, 0), get(a, 1));
        } else if needs_arguments(q) {
            indirect(h, 0, out + STREAM as usize, n - left, q, true);
            if op != 7 && get(a, 2) == 0 { note(h, image(q), get(q, 10), get(q, 11)); }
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
    if get(h, PENDING) != 0 && count != 0 { put(h, PENDING, get(o, ID)); }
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
    if get(h, PENDING) != 0 && get(o, NEXT_PACKET) != count { return IN_FLIGHT; }
    if get(h, PENDING) != 0 && !enough_pins(h, o) { return STATE; }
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
    block_action(word, id, op, false, 0, 0)
}

#[no_mangle]
pub unsafe extern "C" fn apply_block(word: u32, id: u32, lo: u32, hi: u32, n: u32) -> i32 {
    block_action(word, id, 1, true, addr(lo, hi), n)
}

unsafe fn block_action(word: u32, id: u32, op: u32, publish: bool, out: u64, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    if id == 0 || op > 2 { return ARG; }
    if !external(h, out, n) { return BAD; }
    let b = context(h, id, BLOCK);
    let p = context(h, 0, DEFERRED);
    if !valid_pipeline(h, b, IDS) || !valid_pipeline(h, p, IDS) { return STATE; }
    let o = object(h, id);
    if op == 2 {
        release_block(h, o, b);
        return 0;
    }
    let m = at(o, DATA);
    if publish && (get(o, CAPTURED) == 0 || selected(m, 33, 0) == 0) {
        put(h, LAST, 0);
        seal(h, HEAD);
    }
    if op == 1 && get(o, CAPTURED) == 0 { return 0; }
    if publish && selected(m, 33, 0) != 0 {
        if pending(h) { return IN_FLIGHT; }
        let length = packet_bytes(133, 32, 4);
        if n < STREAM + length { return OUTPUT; }
        let next = spare(h);
        if next == 0 || get(h, RECORDED) == ALL { return FULL; }
        let dst = out as usize;
        let batch = stream(h, next, BATCH, dst, length);
        let q = dst + STREAM as usize;
        for i in 0..4 {
            put(payload(q), 2 * i, binding(h, b, SO + i));
            put(payload(q), 2 * i + 1, get(b, OFFSETS + i));
        }
        packet(h, q, b, 133, 0, 4, 0, payload(q), 32, length);
        play(h, batch, dst, length, 0);
    }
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
pub unsafe extern "C" fn swap_context(word: u32, ctx: u32, next: u32, want: u32) -> i32 {
    if ctx == 0 || ctx == ALL { return swap_saved(word, next, want); }
    let h = head(word);
    if h == 0 { return STATE; }
    let p = context(h, ctx, DEFERRED);
    if !valid_pipeline(h, p, 0) || !intact(h, p) { return STATE; }
    put(h, LAST, 0);
    seal(h, HEAD);
    0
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
            dispose_stream(h, first, get(o, LENGTH) - STREAM);
        } else if matches!(kind, DEFERRED | SAVED | BLOCK) {
            let p = context(h, id, kind);
            if !valid_pipeline(h, p, 0) || !intact(h, p) { return STATE; }
            if kind == BLOCK {
                release_block(h, o, p);
            } else {
                dispose_stream(h, journal(p), get(p, USED));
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
        else if k == DEFERRED || k == LIST || (SHADER..LAYOUT).contains(&k) { 1 }
        else { return ARG };
    if n < words * 4 { return OUTPUT; }
    if k == LIST {
        put(dst, 0, 0);
        return 0;
    }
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
    shader(word, stage, so, lo, hi, n, out_lo, out_hi, bytes, 0)
}

unsafe fn shader(word: u32, stage: u32, so: u32, lo: u32, hi: u32, n: u32,
    out_lo: u32, out_hi: u32, bytes: u32, declaration: usize) -> i32 {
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
    let tail = if declaration != 0 {
        if (get(declaration, 1) & 8 != 0) != (kind != 2)
            || (get(declaration, 1) & 16 != 0) != (level >= 0xb000) { return ARG; }
        declaration_bytes(declaration)
    } else { 0 };
    if bytes < n || bytes - n < tail { return OUTPUT; }
    let id = spare(h);
    if id == 0 { return FULL; }
    let o = make(h, id, SHADER + stage);
    put(o, DATA, get(c, 2));
    put(o, DATA + 1, n);
    transfer(out as usize, a, n);
    transfer(out as usize + n as usize, declaration, tail);
    keep(o, out as usize, n + tail);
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
        18 => return if ctx == 0 || ctx == ALL { get(h, CURRENT) as i32 } else { 0 },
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
        return STREAM + get(o, EXPANDED);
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
    if get(q, 8) != 0 { return HAZARD; }
    let declaration = linked(h, q);
    let size = if declaration != 0 { declaration_bytes(declaration) } else { 960 };
    if n < size { return OUTPUT; }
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
    if declaration != 0 {
        flags |= get(declaration, 1) & (8 | 32 | 64 | 128);
        put(out, 14, get(declaration, 14));
        transfer(at(out, 28), at(declaration, 28), 44);
        transfer(at(out, 46), at(declaration, 46), 28);
        transfer(at(out, 240), at(declaration, 240), size - 960);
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

// Validate the immutable geometry at recording. Leases are checked at execution.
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

// Inverse of the owner's storage + resolvable predicate, after view_format.
// Typeless R16 bound for depth uses D16, which has no color twin.
fn filter_format(f: u32) -> bool {
    matches!(f, 10 | 24 | 28 | 29 | 34 | 49 | 54 | 61 | 65 | 87..=89 | 91 | 93)
}

unsafe fn filterable(h: usize, b: usize) -> bool {
    if get(b, KIND) == 3 && get(b, DESC + 5) != 1 { return false; }
    filterable_storage(h, b)
}

// Resolve reads multisampled storage. transfer_status checks the sample counts.
unsafe fn filterable_storage(h: usize, b: usize) -> bool {
    let f = format(b);
    if f == 53 { return get(b, usage_index(b) + 1) & 64 == 0; }
    if block_shift(f) == 0 {
        return filter_format(f) || matches!(f, 9 | 23 | 27 | 33 | 48 | 60 | 90 | 92);
    }
    let options = get(owner(h), 4);
    let shared = if eleven(h) { 0x102 } else { 0x12 };
    let converted = if get(b, KIND) == 4 { options & 16 == 0 }
        else { options & 2 != 0 && get(b, usage_index(b) + 3) & shared != 0 };
    !matches!(f, 81 | 84) && (converted || options & 1 == 0 && (options & 2 == 0 || f > 78))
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
            || asked == 0 || asked >= FORMATS || get(h, CAPS + 4 * asked + 2) != family
            || family != other
            || (f != family && f != asked) || (g != other && g != asked)
            || asked == family && !matches!(asked, 26 | 65 | 67 | 89) {
            return IGNORED;
        }
        return 0;
    }
    let dim = get(dst, KIND);
    if dst != src && overlap(get(dst, 6) as u64, get(dst, 7), get(src, 6) as u64, get(src, 7)) {
        return BAD;
    }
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

// The owner alone moves bytes. The device checks the same lease indices before
// publishing, and predicts the versions its ordered operations will produce.
unsafe fn busy(h: usize, id: u32, index: u32, write: bool, view: bool) -> i32 {
    let r = owner(h);
    let b = backing(h, id);
    if get(b, 28) != 0 { return READBACK; }
    if get(b, 27) == 0 { return 0; }
    let v = object(h, id);
    for i in 0..get(r, 38) {
        let a = at(r, RH + get(r, 1) * RW + 7 * i);
        if get(a, 0) != get(b, ID) || get(a, 3) != get(b, 6) { continue; }
        let sub = get(a, 1);
        if index != ALL && index != sub { continue; }
        if view && v != b && get(b, KIND) != 1 {
            let mip = sub % levels(b);
            let slice = sub / levels(b);
            if mip.wrapping_sub(get(v, 10)) >= get(v, 11)
                || get(b, KIND) != 4 && slice.wrapping_sub(get(v, 12)) >= get(v, 13) {
                continue;
            }
        }
        let mode = get(a, 2);
        if mode <= 6 { return MAPPED; }
        if write && mode == 7 { return READER; }
    }
    0
}

unsafe fn has_counter(v: usize) -> bool {
    get(v, KIND) == 128 && get(v, DESC + 1) == 1 && get(v, DESC + 4) & 6 != 0
}

// Region copies clip both origins in their own units. A source or destination
// wholly outside the level advances no generation, even for compressed formats.
unsafe fn writes(h: usize, op: u32, a: usize) -> bool {
    if op == 18 { return get(object(h, get(a, 0)), 11) > 1; }
    if op != 15 { return matches!(op, 10 | 11 | 14..=20); }
    let dst = object(h, get(a, 0));
    let src = object(h, get(a, 5));
    let axes = if get(dst, KIND) == 1 { 1 } else { 3 };
    for axis in 0..axes {
        let to = if axis == 2 { 0 } else { block_shift(format(dst)) };
        let from = if axis == 2 { 0 } else { block_shift(format(src)) };
        if get(a, 2 + axis) >> to > (extent(dst, get(a, 1), axis) - 1) >> to
            || get(a, 7) != 0
                && get(a, 8 + axis) >> from > (extent(src, get(a, 6), axis) - 1) >> from {
            return false;
        }
    }
    true
}

unsafe fn clear_status(h: usize, id: u32, float: bool) -> i32 {
    let v = object(h, id);
    let buffer = get(backing(h, id), KIND) == 1;
    let f = if buffer && (get(v, DESC) == 0 || get(v, DESC + 4) & 1 != 0) {
        42
    } else { get(v, DESC) };
    if matches!(f, 2 | 6 | 10 | 11 | 13 | 16 | 24 | 26 | 28 | 31 | 34 | 35 | 37
        | 41 | 49 | 51 | 54 | 56 | 58 | 61 | 63 | 65 | 66 | 85..=87)
        || !float && matches!(f, 3 | 4 | 7 | 8 | 12 | 14 | 17 | 18 | 25 | 30 | 32
            | 36 | 38 | 42 | 43 | 50 | 52 | 57 | 59 | 62 | 64) { 0 } else { 12 }
}

unsafe fn preflight(h: usize, op: u32, a: usize, p: usize, count: u32, extra: u32) -> i32 {
    check_access(h, op, a, p, count, extra, true, false)
}

unsafe fn check_access(h: usize, op: u32, a: usize, p: usize, count: u32, extra: u32,
    reserve: bool, sealed: bool) -> i32 {
    if reserve && matches!(op, 135..=137) {
        let k = op - SET;
        let first = targets(k, count);
        for i in first..rows(k, count, extra) {
            let v = get(a, input_index(k, count, i));
            if v == 0 { continue; }
            let mut steps = 0;
            for j in first..=i {
                let idx = input_index(k, count, j);
                steps += (get(a, idx) == v && get(a, idx + 1) != ALL) as u32;
            }
            if steps > ALL - get(object(h, v), REV) { return FULL; }
        }
    }
    if (1..=7).contains(&op) {
        if op >= 5 {
            let status = busy(h, get(a, 0), 0, false, false);
            if status != 0 { return status; }
        }
        for i in 0..IDS {
            let id = if sealed { get(p, i) } else { binding(h, p, i) };
            let mode = access(op, i);
            if id == 0 || id >= LOCAL || mode == 0 { continue; }
            let v = object(h, id);
            let aspects = if matches!(get(v, DESC), 20 | 45) { 3 } else { 1 };
            let readonly = get(v, KIND) == 64 && eleven(h)
                && get(v, DESC + 2) & aspects == aspects;
            let status = busy(h, id, ALL, mode == 2 && !readonly, true);
            if status != 0 { return status; }
            if reserve && mode == 2 && has_counter(v) && counter_stage(p, op)
                && get(v, REV) == ALL {
                return FULL;
            }
        }
    }
    if matches!(op, 8 | 9) { return busy(h, get(a, 0), ALL, true, true); }
    if op == 18 {
        let b = backing(h, get(a, 0));
        if !matches!(format(b), 27..=32 | 87 | 88 | 90..=93) && !filterable(h, b) {
            return -1;
        }
    }
    if op == 19 && (!filter_format(get(a, 4)) || !filterable(h, object(h, get(a, 0)))
        || !filterable_storage(h, object(h, get(a, 2)))) { return -1; }
    if !writes(h, op, a) { return 0; }
    let id = get(a, 0);
    if matches!(op, 10 | 11) {
        let status = clear_status(h, id, op == 11);
        if status != 0 { return status; }
    }
    if matches!(op, 14 | 15 | 19) {
        let from = if op == 14 { ALL } else if op == 15 { get(a, 6) } else { get(a, 3) };
        let status = busy(h, get(a, argument(op, 0, 1)), from, false, false);
        if status != 0 { return status; }
    }
    let b = backing(h, id);
    if get(b, REV) >= ALL - get(b, 27) { return FULL; }
    let index = if matches!(op, 15 | 16 | 19) { get(a, 1) } else { ALL };
    busy(h, id, index, true, false)
}

unsafe fn use_count(q: usize) -> u32 { (get(q, 0) / 4 - get(q, 3)) / USE }

unsafe fn counter_stage(p: usize, op: u32) -> bool {
    get(p, if matches!(op, 4 | 7) { 5 * STAGE } else { 2 * STAGE }) != 0
}

unsafe fn counter_write(h: usize, q: usize, j: u32) -> bool {
    let op = get(q, 1);
    let u = at(uses(q), j * USE);
    let id = get(u, 0);
    if id == 0 || id >= LOCAL { return false; }
    if matches!(op, 135..=137) {
        return j >= targets(op - SET, get(q, 6))
            && get(payload(q), (get(u, 5) & !LOCAL) + 1) != ALL;
    }
    (1..=7).contains(&op) && get(u, 6) == 2 && counter_stage(image(q), op)
        && has_counter(object(h, id))
}

unsafe fn counter_steps(h: usize, q: usize, id: u32, end: u32) -> u32 {
    let mut steps = 0;
    for j in 0..end {
        if get(uses(q), j * USE) == id && counter_write(h, q, j) { steps += 1; }
    }
    steps
}

// Read the original list during planning and the contiguous copy during commit.
unsafe fn previous(h: usize, root: usize, first: usize, offset: u32) -> usize {
    if root == 0 { first + offset as usize } else { leaf(h, root, offset) }
}

unsafe fn projected(h: usize, root: usize, first: usize, end: u32, id: u32) -> u32 {
    let o = object(h, id);
    let view = get(o, KIND) == 128;
    get(o, REV).saturating_add(increments(h, root, first, end, id, view))
}

unsafe fn increments(h: usize, root: usize, first: usize, end: u32, id: u32, view: bool) -> u32 {
    let mut revision = 0u32;
    let mut pos = 0;
    while pos < end {
        let q = previous(h, root, first, pos);
        if view {
            revision = revision.saturating_add(counter_steps(h, q, id, use_count(q)));
        } else if writes(h, get(q, 1), payload(q)) && get(uses(q), 1) == id {
            revision = revision.saturating_add(1);
        }
        pos += get(q, 0);
    }
    revision
}

// Return an out-of-byte value when only the GPU can know the result.
unsafe fn count_byte(h: usize, root: usize, first: usize, end: u32, id: u32, lane: u32) -> u32 {
    let v = object(h, id);
    let mut value = get(v, 31);
    let mut pending = get(v, 32) == 2;
    let mut pos = 0;
    while pos < end {
        let q = previous(h, root, first, pos);
        for j in 0..use_count(q) {
            let u = at(uses(q), j * USE);
            if get(u, 0) == id && counter_write(h, q, j) {
                pending = get(q, 1) < SET;
                if !pending { value = get(payload(q), (get(u, 5) & !LOCAL) + 1); }
            }
        }
        pos += get(q, 0);
    }
    if pending { 256 } else { (value >> (lane * 8)) & 255 }
}

// Follow a byte through partial updates and chains of copies. Every iteration
// shortens the prefix. Neither a backing copy nor temporary storage is needed.
unsafe fn argument_byte(h: usize, root: usize, first: usize, mut end: u32,
    mut id: u32, mut offset: u32) -> u32 {
    loop {
        let mut pos = 0;
        let b = object(h, id);
        let mut value = *((wide(owner(h), 5) as usize + get(b, 6) as usize
            + offset as usize) as *const u8) as u32;
        let mut source = 0;
        let mut origin = 0;
        let mut before = 0;
        while pos < end {
            let q = previous(h, root, first, pos);
            let op = get(q, 1);
            let a = payload(q);
            if (1..=7).contains(&op) {
                for j in 0..use_count(q) {
                    let u = at(uses(q), j * USE);
                    if get(u, 1) == id && get(u, 6) == 2 {
                        source = 0;
                        value = 256;
                    }
                }
            } else if matches!(op, 8 | 10 | 11 | 14..=17 | 20) && get(uses(q), 1) == id {
                if op == 14 || op == 15 {
                    let other = get(a, argument(op, 0, 1));
                    let size = get(object(h, other), 7);
                    let boxed = op == 15 && get(a, 7) != 0;
                    let dest = if op == 15 { get(a, 2) } else { 0 };
                    let start = if boxed { get(a, 8) } else { 0 };
                    let stop = if boxed { size.min(get(a, 11)) } else { size };
                    if offset >= dest && offset - dest < stop.saturating_sub(start) {
                        origin = start + (offset - dest);
                        source = other;
                        before = pos;
                    }
                } else if op == 16 || op == 17 {
                    let boxed = op == 16 && get(a, 4) != 0;
                    let start = if boxed { get(a, 6) } else { 0 };
                    let stop = if boxed { get(a, 9) } else { get(b, 7) };
                    if offset >= start && offset < stop {
                        let data = a + fixed_bytes(op) as usize;
                        value = *((data + (offset - start) as usize) as *const u8) as u32;
                        source = 0;
                    }
                } else if op == 20 {
                    let lane = offset.wrapping_sub(get(a, 1));
                    if lane < 4 {
                        value = count_byte(h, root, first, pos, get(a, 2), lane);
                        source = 0;
                    }
                } else {
                    let v = object(h, get(a, 0));
                    let element = offset / get(v, 14).max(1);
                    if element.wrapping_sub(get(v, 12)) < get(v, 13) {
                        source = 0;
                        value = 256;
                        if op == 10 && matches!(get(v, DESC), 0 | 39 | 42 | 43) {
                            value = (get(a, 1) >> (8 * (offset & 3))) & 255;
                        }
                    }
                }
            }
            pos += get(q, 0);
        }
        if source == 0 { return value; }
        id = source;
        offset = origin;
        end = before;
    }
}

// GPU geometry still needs the starting vertices and base from the host.
unsafe fn needs_arguments(q: usize) -> bool {
    let op = get(q, 1);
    (5..=7).contains(&op) && (get(payload(q), 2) == 0 || op != 7 && get(image(q), STAGE) != 0)
}

unsafe fn indirect(h: usize, root: usize, first: usize, pos: u32, q: usize, commit: bool) -> i32 {
    let a = payload(q);
    let op = get(q, 1);
    let words = 3 + (op == 5) as u32 + 2 * (op == 6) as u32;
    for i in 0..words {
        let mut value = 0;
        for lane in 0..4 {
            let byte = argument_byte(h, root, first, pos, get(a, 0), get(a, 1) + i * 4 + lane);
            if byte > 255 { return 14; }
            value |= byte << (8 * lane);
        }
        if commit { put(q, 10 + i, value); }
    }
    if commit { put(q, 9, words); }
    0
}

unsafe fn plan_list(h: usize, root: usize, n: u32) -> i32 {
    let mut pos = 0;
    while pos < n {
        let q = leaf(h, root, pos);
        let op = get(q, 1);
        let a = payload(q);
        if get(q, 8) != 0 { return HAZARD; }
        if matches!(op, 5..=7) && get(a, 2) != 0 && get(q, 15) & 16 == 0 { return -1; }
        let status = preflight(h, op, a, image(q), get(q, 6), get(q, 7));
        if status != 0 { return status; }
        for j in 0..use_count(q) {
            let u = at(uses(q), j * USE);
            let id = get(u, 0);
            if !available(h, id, n / (USE * 4)) { return FULL; }
            if j == 0 && writes(h, op, a) {
                let b = backing(h, id);
                if projected(h, root, 0, pos, get(b, ID)) >= ALL - get(b, 27) { return FULL; }
            }
            if counter_write(h, q, j) {
                let steps = counter_steps(h, q, id, j);
                if projected(h, root, 0, pos, id) >= ALL - steps { return FULL; }
            }
        }
        if needs_arguments(q) {
            let status = indirect(h, root, 0, pos, q, false);
            if status != 0 { return status; }
        }
        pos += get(q, 0);
    }
    0
}

// Borrow the declaration while its passes-rust record is pinned. Keep the
// checked request alongside the shader, independent of the recorder's lifetime.
const PASS_TAG: u32 = 0x5053_0001;
const PASS_CHECK: u32 = 80 + 32 * 6;
const PASS_BYTES: u32 = (PASS_CHECK + 1 + 32768 * 3 + 128 * 72) * 4;

unsafe fn pass_hash(a: usize, n: u32) -> u32 {
    let mut hash = PASS_TAG;
    for i in 0..n { hash = (hash ^ get(a, i)).wrapping_mul(16777619); }
    hash
}

unsafe fn declaration_bytes(q: usize) -> u32 {
    960 + 20 * get(q, 51) + 24 * get(q, 52)
}

#[no_mangle]
pub unsafe extern "C" fn create_so_shader(word: u32, passes: u32, serial: u32,
    lo: u32, hi: u32, bytes: u32, out_lo: u32, out_hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let raw = passes as u64 * 4;
    let input = addr(lo, hi);
    let dst = addr(out_lo, out_hi);
    if !external(h, raw, PASS_BYTES) || !external(h, input, bytes) || !external(h, dst, n)
        || overlap(raw, PASS_BYTES, dst, n) || overlap(raw, PASS_BYTES, input, bytes)
        || overlap(input, bytes, dst, n) { return BAD; }
    let s = raw as usize;
    if get(s, 0) != PASS_TAG || get(s, PASS_CHECK) != pass_hash(s, PASS_CHECK)
        || get(s, 2) > 32 || get(s, 1) >= LOCAL || get(s, 10) >= LOCAL
        || !(8..=16384).contains(&get(s, 9)) || !(16..=(1 << 27)).contains(&get(s, 11))
        || !(1..=65535).contains(&get(s, 12)) || get(s, 5) > get(s, 4)
        || !get(s, 6).is_power_of_two() || get(s, 6) > 1 << 23
        || !get(s, 7).is_power_of_two() || get(s, 7) > 1 << 24
        || !get(s, 8).is_power_of_two() || get(s, 8) > 65536 { return STATE; }
    let mut declaration = 0;
    for i in 0..get(s, 2) {
        let pin = at(s, 80 + 6 * i);
        let address = wide(pin, 0);
        let length = get(pin, 2);
        if length < 4032 || length & 3 != 0 || !external(h, address, length)
            || overlap(address, length, raw, PASS_BYTES) || get(pin, 3) == 0
            || get(pin, 3) > get(s, 1) { return STATE; }
        if overlap(address, length, input, bytes) || overlap(address, length, dst, n) {
            return BAD;
        }
        if get(pin, 3) != serial { continue; }
        let r = address as usize;
        if get(pin, 5) != pass_hash(r, length / 4) || get(r, 0) != PASS_TAG
            || get(r, 1) != serial || get(r, 2) != length / 4 { return STATE; }
        let q = at(r, 768);
        if get(q, 0) != 6 || get(q, 51) > 512 || get(q, 52) > 512
            || get(q, 53) | get(q, 54) | get(q, 55) != 0
            || get(q, 1) & !(8 | 16 | 32 | 64 | 128) != 0
            || (get(q, 1) & 32 != 0) == eleven(h)
            || get(r, 5) != declaration_bytes(q) / 4
            || length - 3072 < declaration_bytes(q) { return ARG; }
        declaration = q;
    }
    if declaration == 0 { return STALE; }
    shader(word, 1, 1, lo, hi, bytes, out_lo, out_hi, n, declaration)
}

unsafe fn linked(h: usize, q: usize) -> usize {
    if !matches!(get(q, 1), 1 | 2 | 5 | 6) { return 0; }
    let gs = object(h, get(image(q), STAGE));
    if gs == 0 || get(gs, LENGTH) == get(gs, DATA + 1) { return 0; }
    wide(gs, ADDRESS) as usize + get(gs, DATA + 1) as usize
}

// FX10 emits setter and update payloads in assignment order. Validate the
// entire stream before either adopting the bindings or extending the journal.
const FX: u32 = 0x4658_0001;

unsafe fn effect_size(h: usize, raw: u64, n: u32) -> i32 {
    if !external(h, raw, n) { return BAD; }
    if n < 16 { return INPUT; }
    let src = raw as usize;
    if get(src, 0) != FX || get(src, 2) != (h / 4) as u32 { return ARG; }
    let end = get(src, 1);
    if end > n { return INPUT; }
    if !(16..=0x1000_0000).contains(&end) { return ARG; }
    let mut pos = 16;
    let mut length = STREAM;
    while pos < end {
        if end - pos < 16 { return ARG; }
        let q = src + pos as usize;
        let op = get(q, 0);
        let bytes = get(q, 1);
        let start = get(q, 2);
        let count = get(q, 3);
        if bytes > end - pos - 16 { return ARG; }
        let a = at(q, 4);
        if op == 16 {
            if bytes < 48 || get(a, 5) != bytes - 48 || start != 0 || count != 0
                || get(a, 1) != 0 || get(a, 4) != 0 { return ARG; }
            let status = valid_call(h, op, a, bytes);
            if status != 0 { return status; }
            let b = object(h, get(a, 0));
            if get(b, KIND) != 1 || get(b, 7) != bytes - 48 || get(b, DESC + 2) & 4 == 0 {
                return ARG;
            }
            // A buffer appears at most once, even when shared between stages.
            let mut j = 16;
            while j < pos {
                let prior = src + j as usize;
                if get(prior, 0) == 16 && get(prior, 4) == get(a, 0) { return ARG; }
                j += 16 + get(prior, 1);
            }
        } else if matches!(op, 100..=111 | 128 | 131 | 132) {
            let k = op - SET;
            if !in_range(k, start, count, 0, true) || bytes != input_words(k, count, 0) * 4 {
                return ARG;
            }
            let status = validate_slots(h, k, start, count, 0, a);
            if status != 0 { return status; }
        } else { return -1; }
        for j in 0..explicit(op, count, 0) {
            let id = get(a, argument(op, count, j));
            if !available(h, id, IDS + end / 4) { return FULL; }
        }
        length = length.saturating_add(packet_bytes(op, bytes, explicit(op, count, 0)));
        pos += 16 + bytes;
    }
    if length >= LOCAL { FULL } else { length as i32 }
}

#[no_mangle]
pub unsafe extern "C" fn effect_bytes(word: u32, lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    effect_size(h, addr(lo, hi), n)
}

#[no_mangle]
pub unsafe extern "C" fn apply_effect(word: u32, ctx: u32, lo: u32, hi: u32, bytes: u32,
    out_lo: u32, out_hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let p = context(h, ctx, DEFERRED);
    if !valid_pipeline(h, p, IDS) { return STATE; }
    if ignored(h, ctx) { return IGNORED; }
    let raw = addr(lo, hi);
    let dst = addr(out_lo, out_hi);
    if !external(h, raw, bytes) || !external(h, dst, n) || overlap(raw, bytes, dst, n) {
        return BAD;
    }
    let size = effect_size(h, raw, bytes);
    if size < STREAM as i32 { return size; }
    let length = size as u32 - STREAM;
    let src = raw as usize;
    let end = get(src, 1);
    let deferred = get(p, HOLDER) != 0;
    let mut id = 0;
    let first = if deferred {
        if !intact(h, p) { return STATE; }
        if length > get(h, ROOM) - get(p, USED) { return JOURNAL; }
        journal(p) + get(p, USED) as usize
    } else {
        if pending(h) { return IN_FLIGHT; }
        if n < size as u32 { return OUTPUT; }
        id = spare(h);
        if id == 0 || get(h, RECORDED) == ALL { return FULL; }
        let mut i = 16;
        while i < end {
            let q = src + i as usize;
            if get(q, 0) == 16 {
                let status = preflight(h, 16, at(q, 4), p, 0, 0);
                if status != 0 { return status; }
            }
            i += 16 + get(q, 1);
        }
        dst as usize + STREAM as usize
    };
    let mut pos = 16;
    let mut emitted = 0;
    while pos < end {
        let q = src + pos as usize;
        let op = get(q, 0);
        let len = get(q, 1);
        let count = get(q, 3);
        let space = packet_bytes(op, len, explicit(op, count, 0));
        packet(h, first + emitted as usize, p, op, get(q, 2), count, 0, at(q, 4), len, space);
        emitted += space;
        pos += 16 + len;
    }
    // Hold all inputs before the first replacement, including an object kept
    // alive by a binding which a preceding setter is about to remove.
    if deferred {
        append(h, p, length);
    } else {
        let batch = stream(h, id, BATCH, dst as usize, length);
        play(h, batch, dst as usize, length, 0);
    }
    let mut offset = 0;
    while offset < length {
        let q = first + offset as usize;
        if get(q, 1) >= SET {
            install(h, p, get(q, 1) - SET, get(q, 5), get(q, 6), 0, payload(q));
        }
        offset += get(q, 0);
    }
    0
}

// Apply the AddRef/Release pairs from FX bindings and final drops atomically.
// Validate each prefix count, so even repeated IDs cannot retire too early.
#[no_mangle]
pub unsafe extern "C" fn effect_refs(word: u32, lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let raw = addr(lo, hi);
    if !external(h, raw, n) { return BAD; }
    if n & 7 != 0 { return INPUT; }
    let a = raw as usize;
    for i in 0..n / 8 {
        let id = get(a, i * 2);
        let op = get(a, i * 2 + 1);
        if id == 0 && op == 0 { continue; }
        if !matches!(op, 1 | 2) || id == 0 || !available(h, id, 0) { return ARG; }
        let o = object(h, id);
        if get(o, REFS) == 0 || id >= LOCAL && get(o, KIND) > LAYOUT { return ARG; }
        let mut refs = get(o, REFS);
        for j in 0..i {
            if get(a, j * 2) != id { continue; }
            if get(a, j * 2 + 1) == 1 { refs += 1; } else { refs -= 1; }
            if refs == 0 { return ARG; }
        }
        if op == 1 && refs == LOCAL - 1 { return FULL; }
        if op == 2 && refs == 0 { return ARG; }
    }
    for i in 0..n / 8 { change(h, get(a, i * 2), get(a, i * 2 + 1)); }
    0
}

unsafe fn batch_packet(h: usize, id: u32, index: u32) -> usize {
    let o = object(h, id);
    if id < LOCAL || o == 0 || get(o, KIND) != BATCH || !checked_stream(h, o)
        || index >= get(wide(o, ADDRESS) as usize, 3) { return 0; }
    let mut q = body(o);
    for _ in 0..index { q += get(q, 0) as usize; }
    q
}

// The scheduler consumes one owner operation at a time. The descriptor borrows
// the sealed payload only until ack. Retry checks the actual generation again.
#[no_mangle]
pub unsafe extern "C" fn resource_call(word: u32, batch: u32, index: u32, step: u32,
    lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    // A deferred setter changes the view both when recorded and when replayed.
    // Only its last packet can be borrowed, before the next context operation.
    let q = if index == ALL {
        if batch == 0 || batch == ALL { return ARG; }
        let p = context(h, batch, DEFERRED);
        if p == 0 || !intact(h, p) { return STATE; }
        let mut left = get(p, USED);
        if left == 0 { return IGNORED; }
        let mut last = journal(p);
        while left > get(last, 0) {
            left -= get(last, 0);
            last += get(last, 0) as usize;
        }
        if !matches!(get(last, 1), 135..=137) { return IGNORED; }
        last
    } else { batch_packet(h, batch, index) };
    if q == 0 { return STALE; }
    let dst = addr(lo, hi);
    if !external(h, dst, n) { return BAD; }
    describe_action(h, q, index, step, dst as usize, n)
}

unsafe fn describe_action(h: usize, q: usize, index: u32, step: u32, out: usize, n: u32) -> i32 {
    if get(q, 8) != 0 { return HAZARD; }
    let op = get(q, 1);
    let a = payload(q);
    let mut action = op;
    let mut u = uses(q);
    let mut value = 0;
    let mut src = 0;
    let mut version = 0;
    let mut counter_version = 0;
    if matches!(op, 10 | 11 | 14..=21) {
        if step != 0 || op != 21 && !writes(h, op, a) { return IGNORED; }
        if get(q, 4) == 2 {
            src = get(u, USE);
            version = get(u, USE + if op == 20 { 4 } else { 2 });
            if get(object(h, src), REV) != version { return STALE; }
        }
        if get(backing(h, get(u, 0)), REV) != get(u, 2) { return STALE; }
        let status = preflight(h, op, a, 0, 0, 0);
        if status != 0 { return status; }
    } else {
        let mut i = 0;
        let mut left = step;
        while i < use_count(q) {
            if counter_write(h, q, i) {
                if left == 0 { break; }
                left -= 1;
            }
            i += 1;
        }
        if i == use_count(q) { return IGNORED; }
        u = at(u, i * USE);
        counter_version = get(u, 4);
        if index == ALL { counter_version += counter_steps(h, q, get(u, 0), i); }
        if get(object(h, get(u, 0)), REV) != counter_version { return STALE; }
        action = if op >= SET { 25 } else { 26 };
        if action == 25 { value = get(a, (get(u, 5) & !LOCAL) + 1); }
    }
    if n < 40 { return OUTPUT; }
    put(out, 0, action);
    put(out, 1, get(u, 0));
    put(out, 2, if action >= 25 { counter_version } else { get(u, 2) });
    put(out, 3, src);
    put(out, 4, version);
    pair(out, 5, a as u64);
    put(out, 7, get(q, 2));
    put(out, 8, value);
    put(out, 9, get(u, 1));
    0
}

// A synchronous call borrows exactly these words. Restore the sealed zero
// padding even on a wait. No owner operation can retain the request address.
unsafe fn dispatch(h: usize, request: usize, phase: u32, reply: u64, n: u32, pitch: u32) -> i32 {
    put(request, 10, phase);
    pair(request, 11, reply);
    put(request, 13, n);
    put(request, 14, pitch);
    put(request, 15, 0);
    let status = reference(get(h, OWNER), (request / 4) as u32, 6);
    zero(request, 64);
    status
}

// A deferred setter affects hidden counts before Finish. Check every pair
// before changing the first. Preflight has reserved all repeated increments.
unsafe fn initial_counts(h: usize, o: usize, k: u32, count: u32, extra: u32,
    a: usize, n: u32) -> i32 {
    let r = at(o, REQUEST);
    for phase in 0..2 {
        for i in targets(k, count)..rows(k, count, extra) {
            let j = input_index(k, count, i);
            let id = get(a, j);
            let value = get(a, j + 1);
            if id == 0 || value == ALL { continue; }
            let v = object(h, id);
            put(r, 0, 25);
            put(r, 1, id);
            put(r, 2, get(v, REV));
            pair(r, 3, 0);
            pair(r, 5, a as u64);
            put(r, 7, n);
            put(r, 8, value);
            put(r, 9, get(v, 9));
            let status = dispatch(h, r, phase, 0, 0, 0);
            if status != 0 { return status; }
        }
    }
    0
}

unsafe fn action_count(h: usize, q: usize) -> u32 {
    let op = get(q, 1);
    if op == 21 || writes(h, op, payload(q)) { return 1; }
    let mut count = 0;
    for i in 0..use_count(q) {
        count += counter_write(h, q, i) as u32;
    }
    count
}

// A partially consumed setter may name one view more than once. Undo only
// its successful steps when comparing the suffix with the sealed projections.
unsafe fn consumed(h: usize, first: usize, id: u32, mut step: u32) -> u32 {
    let mut done = 0;
    for i in 0..use_count(first) {
        if step == 0 { break; }
        if counter_write(h, first, i) {
            done += (get(uses(first), i * USE) == id) as u32;
            step -= 1;
        }
    }
    done
}

unsafe fn remaining(h: usize, o: usize) -> i32 {
    if !enough_pins(h, o) { return STATE; }
    let first = body(o) + get(o, NEXT_BYTE) as usize;
    let n = get(o, LENGTH) - STREAM - get(o, NEXT_BYTE);
    let step = get(o, NEXT_STEP);
    let mut pos = 0;
    while pos < n {
        let q = first + pos as usize;
        let op = get(q, 1);
        if get(q, 8) != 0 { return HAZARD; }
        for j in 0..use_count(q) {
            let u = at(uses(q), j * USE);
            let id = get(u, 0);
            if id == 0 { continue; }
            let v = object(h, id);
            if id >= LOCAL { continue; }
            let b = backing(h, id);
            if get(b, ID) != get(u, 1) || get(b, 7) != get(u, 3) { return STALE; }
            let delta = increments(h, 0, first, pos, get(b, ID), false);
            if get(b, REV).checked_add(delta) != Some(get(u, 2)) { return STALE; }
            if get(v, KIND) == 128 {
                let done = consumed(h, first, id, step);
                let changes = increments(h, 0, first, pos, id, true) + counter_steps(h, q, id, j);
                if get(v, REV) <= done || (get(v, REV) - done).checked_add(changes)
                    != Some(get(u, 4)) { return STALE; }
                if counter_write(h, q, j) && get(u, 4) == ALL { return FULL; }
            }
            if j == 0 && writes(h, op, payload(q)) && get(u, 2) >= ALL - get(b, 27) {
                return FULL;
            }
        }
        let status = check_access(h, op, payload(q), image(q), get(q, 6), get(q, 7),
            pos != 0 || step == 0, true);
        if status != 0 { return status; }
        pos += get(q, 0);
    }
    0
}

// Readable even while the next action is waiting on a lease or GPU data.
#[no_mangle]
pub unsafe extern "C" fn replay_cursor(word: u32, batch: u32, lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let o = object(h, batch);
    if get(h, PENDING) == 0 || batch < LOCAL || o == 0 || get(o, KIND) != BATCH { return STALE; }
    if !checked_stream(h, o) { return STATE; }
    let dst = addr(lo, hi);
    if !external(h, dst, n) { return BAD; }
    if n < 40 { return OUTPUT; }
    let out = dst as usize;
    let index = get(o, NEXT_PACKET);
    let count = get(wide(o, ADDRESS) as usize, 3);
    let q = body(o) + get(o, NEXT_BYTE) as usize;
    let mut actions = 0;
    if index < count {
        actions = action_count(h, q);
        if get(h, PENDING) != batch || get(o, NEXT_STEP) >= actions.max(1) { return STATE; }
    }
    put(out, 0, batch);
    put(out, 1, get(o, DATA));
    put(out, 2, index);
    put(out, 3, get(o, NEXT_STEP));
    put(out, 4, count);
    put(out, 5, actions);
    put(out, 6, if index < count { get(q, 1) } else { 0 });
    pair(out, 7, if index < count { q as u64 } else { 0 });
    put(out, 9, if index < count { get(q, 0) } else { 0 });
    0
}

// One scheduler receipt per owner action, or one for a packet with none.
// Both identity and position are mandatory even for a non-versioned LOD.
#[no_mangle]
pub unsafe extern "C" fn replay(word: u32, batch: u32, index: u32, step: u32, phase: u32,
    lo: u32, hi: u32, n: u32, pitch: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    if !pending(h) || get(h, PENDING) != batch { return STALE; }
    let o = object(h, batch);
    if !checked_stream(h, o) { return STATE; }
    let count = get(wide(o, ADDRESS) as usize, 3);
    if index != get(o, NEXT_PACKET) || step != get(o, NEXT_STEP) || index >= count {
        return STALE;
    }
    if phase > 1 { return ARG; }
    let reply = addr(lo, hi);
    let pos = get(o, NEXT_BYTE);
    let q = body(o) + pos as usize;
    let op = get(q, 1);
    let actions = action_count(h, q);
    if step >= actions.max(1) { return STATE; }
    if !external(h, reply, n) || (reply == 0) != (n == 0)
        || n != 0 && (actions == 0 || !matches!(op, 18..=20))
        || pitch != 0 && (op != 19 || n == 0) { return BAD; }
    let status = remaining(h, o);
    if status != 0 { return status; }
    if actions != 0 {
        let r = at(o, REQUEST);
        for mode in 0..=phase {
            let status = describe_action(h, q, index, step, r, 40);
            if status != 0 { return status; }
            let status = dispatch(h, r, mode, reply, n, pitch);
            if status != 0 { return status; }
        }
    }
    if phase == 0 { return 0; }
    if step + 1 < actions {
        put(o, NEXT_STEP, step + 1);
    } else {
        put(o, NEXT_STEP, 0);
        put(o, NEXT_PACKET, index + 1);
        put(o, NEXT_BYTE, pos + get(q, 0));
        if index + 1 == count {
            put(h, PENDING, ALL);
            seal(h, HEAD);
        }
    }
    seal(o, OBJECT);
    0
}

unsafe fn use_at(q: usize, slot: u32) -> usize {
    for j in get(q, 4)..use_count(q) {
        let u = at(uses(q), j * USE);
        if get(u, 5) == slot { return u; }
    }
    0
}

// The shader translator names the stage and binding. Resolve the generation
// from the packet and the immutable view geometry from the pinned identity.
unsafe fn materialize(h: usize, q: usize, selector: usize, dst: usize) -> i32 {
    let stage = get(selector, 0);
    let number = get(selector, 1);
    let storage = get(selector, 2);
    if !(8..=12).contains(&stage) { return ARG; }
    let s = stage - 8 + (stage >= 10) as u32;
    let p = image(q);
    if get(p, STAGE * s) == 0 || (stage == 12) != matches!(get(q, 1), 4 | 7) { return ARG; }
    let slot = if number < 14 { STAGE * s + 145 + number }
        else if (16..144).contains(&number) { STAGE * s + 17 + number - 16 }
        else if stage == 12 && (288..352).contains(&number) { COMPUTE + number - 288 }
        else { return -1; };
    let u = use_at(q, slot);
    if u == 0 { return INPUT; }
    let id = get(u, 0);
    let v = object(h, id);
    let b = backing(h, id);
    let buffer = get(b, KIND) == 1;
    let mut offset = 0;
    let mut size = 0;
    let kind = if number < 14 {
        let window = WINDOWS + s * 28 + number * 2;
        offset = get(p, window).saturating_mul(16);
        size = (get(p, window + 1) * 16).min(get(u, 3).saturating_sub(offset));
        3
    } else if buffer {
        // The range uniform describes the view inside the entire storage binding.
        size = get(u, 3);
        1 + (number >= 288) as u32
    } else {
        4 + (number >= 288) as u32
    };
    if buffer && (size == 0 || size & 3 != 0 || offset & 255 != 0)
        || kind == 5 && storage == 0 || kind != 5 && storage != 0 { return ARG; }
    if dst != 0 {
        put(dst, 0, stage);
        put(dst, 1, number);
        put(dst, 2, kind);
        pass_buffer(at(dst, 3), u);
        put(dst, 6, offset);
        put(dst, 7, size);
        put(dst, 8, if b == v { 0 } else { id });
        put(dst, 9, storage);
    }
    0
}

// The translator supplies shape data for these exact immutable shaders. SO
// metadata already owned by a linked declaration must agree with the plan.
unsafe fn stage_plan(q: usize, a: usize, declaration: usize) -> i32 {
    let p = image(q);
    for i in 0..5 {
        let stage = i + (i >= 2) as u32;
        if get(a, 4 + i) != get(p, STAGE * stage) { return STALE; }
    }
    if get(a, 28) & !(128 | 256 | 512) != 0 { return ARG; }
    if matches!(get(q, 1), 4 | 7) { return 0; }
    if declaration != 0 {
        for i in 0..11 {
            if get(a, 9 + i) != get(declaration, 28 + i) { return STALE; }
        }
    } else if get(a, 5) != 0 {
        for i in 9..=14 {
            let max = if i == 9 { 6 } else if i == 10 { 3 } else if i == 11 { 1024 } else { 32 };
            if get(a, i) == 0 || get(a, i) > max { return ARG; }
        }
        let streams = get(a, 15);
        if !(1..=4).contains(&streams) { return ARG; }
        let mut mask = 0u32;
        for i in 0..streams {
            let stream = get(a, 16 + i);
            if stream > 3 || mask & (1 << stream) != 0 { return ARG; }
            mask |= 1 << stream;
        }
    }
    if get(a, 6) != 0 || get(a, 7) != 0 || get(p, TOPO) >= 33 {
        if get(a, 6) == 0 || get(a, 7) == 0 || get(a, 25) > 2
            || get(a, 26) > 3 || get(a, 27) > 3 { return ARG; }
        for i in 20..25 {
            if !(1..=32).contains(&get(a, i)) { return ARG; }
        }
        if get(p, TOPO) != 32 + get(a, 20) { return ARG; }
    }
    0
}

// Auxiliary resources are held separately by their supplier. Check the
// captured view or sampler and the actual owner generation before borrowing.
unsafe fn auxiliary(h: usize, q: usize, a: usize, dst: usize) -> i32 {
    let stage = get(a, 0);
    let number = get(a, 1);
    let id = get(a, 2);
    if !(8..=12).contains(&stage) || (stage == 12) != matches!(get(q, 1), 4 | 7) {
        return ARG;
    }
    let base = STAGE * (stage - 8 + (stage >= 10) as u32);
    if get(image(q), base) == 0 { return ARG; }
    let sampler = (144..160).contains(&number);
    let counter = (416..480).contains(&number);
    let slot = if sampler { base + 1 + number - 144 }
        else if (160..288).contains(&number) { base + 17 + number - 160 }
        else if stage == 12 && (352..480).contains(&number) { COMPUTE + (number - 352) % 64 }
        else { return ARG; };
    let u = use_at(q, slot);
    if u == 0 || get(u, 0) != id { return STALE; }
    let b = get(a, 3);
    let off = get(a, 6);
    let size = get(a, 7);
    if b == 0 || b >= LOCAL || get(a, 4) == 0 || get(a, 5) == 0 { return ARG; }
    if sampler {
        if off != 0 || size != 0 { return ARG; }
    } else {
        let r = object(h, b);
        if !valid_resource(owner(h), r) || get(r, KIND) != 1
            || get(r, REV) != get(a, 4) || get(r, 7) != get(a, 5) { return STALE; }
        let status = busy(h, b, 0, counter, false);
        if status != 0 { return status; }
        if get(backing(h, id), KIND) != 1 || counter && !has_counter(object(h, id))
            || b == get(u, 1) || off & 255 != 0 || size == 0 || size & 3 != 0
            || off > get(r, 7) || size > get(r, 7) - off || !counter && size > 65536 {
            return ARG;
        }
    }
    if dst != 0 {
        put(dst, 0, stage);
        put(dst, 1, number);
        put(dst, 2, if sampler { 6 } else if counter { 2 } else { 3 });
        transfer(at(dst, 3), at(a, 3), 20);
        put(dst, 8, id);
        put(dst, 9, 0);
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn linked_request(word: u32, batch: u32, index: u32,
    lo: u32, hi: u32, bytes: u32, out_lo: u32, out_hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let q = batch_packet(h, batch, index);
    if q == 0 { return STALE; }
    if !matches!(get(q, 1), 1 | 2 | 4..=7) { return ARG; }
    if get(q, 8) != 0 { return HAZARD; }
    let raw = addr(lo, hi);
    let dst = addr(out_lo, out_hi);
    if !external(h, raw, bytes) || !external(h, dst, n) || overlap(raw, bytes, dst, n) {
        return BAD;
    }
    if bytes < 16 { return INPUT; }
    let a = raw as usize;
    let extended = get(a, 0) & LOCAL != 0;
    let header = if extended { 32 } else { 4 };
    if bytes < header * 4 { return INPUT; }
    let regs = get(a, 0) & !LOCAL;
    let inputs = get(a, 1);
    let bindings = get(a, 2);
    let extra = if extended { get(a, 31) } else { 0 };
    if regs > 32 || inputs > 512 || bindings > 512 || extra > 512 - bindings { return ARG; }
    if bytes < header * 4 + inputs * 16 + bindings * 12 + extra * 32 { return INPUT; }
    let dispatch = matches!(get(q, 1), 4 | 7);
    let layout = if dispatch { 0 } else { object(h, get(image(q), IL)) };
    let elements = if layout == 0 { 0 } else { get(layout, DATA) };
    let declaration = linked(h, q);
    if extended {
        let status = stage_plan(q, a, declaration);
        if status != 0 { return status; }
    }
    let prefix = if declaration == 0 { 960 } else { declaration_bytes(declaration) };
    let size = prefix + inputs * 16 + elements * 28 + (bindings + extra) * 40;
    let selectors = at(a, header + inputs * 4);
    let aux = at(selectors, bindings * 3);
    for i in 0..bindings {
        let entry = at(selectors, i * 3);
        let status = materialize(h, q, entry, 0);
        if status != 0 { return status; }
        for j in 0..i {
            if wide(entry, 0) == wide(selectors, j * 3) { return ARG; }
        }
    }
    for i in 0..extra {
        let entry = at(aux, i * 8);
        let status = auxiliary(h, q, entry, 0);
        if status != 0 { return status; }
        for j in 0..i {
            let prior = at(aux, j * 8);
            if wide(entry, 0) == wide(prior, 0) { return ARG; }
            if get(entry, 3) == get(prior, 3) && get(entry, 1).max(get(prior, 1)) >= 416 {
                return HAZARD;
            }
        }
        for j in 0..use_count(q) {
            let u = at(uses(q), j * USE);
            if get(u, 1) == get(entry, 3) && get(u, 6) != 0
                && (get(entry, 1) >= 416 || get(u, 6) == 2) { return HAZARD; }
        }
    }
    if n == 0 { return size as i32; }
    if n < size { return OUTPUT; }
    let status = pass_request(word, batch, index, out_lo, out_hi, n);
    if status != 0 { return status; }
    let out = dst as usize;
    put(out, 15, get(a, 3));
    put(out, 53, inputs);
    put(out, 54, elements);
    put(out, 55, bindings + extra);
    put(out, 57, regs);
    if extended && !dispatch {
        put(out, 1, get(out, 1) | get(a, 28));
        transfer(at(out, 26), at(a, 29), 8);
        if get(a, 5) != 0 { transfer(at(out, 28), at(a, 9), 44); }
        if get(a, 6) != 0 {
            transfer(at(out, 39), at(a, 20), 28);
            put(out, 56, get(a, 27));
        }
    }
    let sig = out + prefix as usize;
    transfer(sig, at(a, header), inputs * 16);
    let ia = at(sig, 4 * inputs);
    if elements != 0 { transfer(ia, at(layout, DATA + 1), 28 * elements); }
    let table = at(ia, 7 * elements);
    for i in 0..bindings {
        materialize(h, q, at(selectors, i * 3), at(table, i * 10));
    }
    for i in 0..extra {
        auxiliary(h, q, at(aux, i * 8), at(table, (bindings + i) * 10));
    }
    0
}

unsafe fn captured_shader(h: usize, q: usize, stage: u32) -> bool {
    let slot = stage * STAGE;
    let id = get(image(q), slot);
    if id == 0 { return true; }
    let o = object(h, id);
    let u = use_at(q, slot);
    id >= LOCAL && o != 0 && get(o, KIND) == SHADER + stage && get(o, PINS) != 0
        && u != 0 && get(u, 0) == id && get(o, DATA + 1) >= 32
        && get(o, DATA + 1) <= get(o, LENGTH)
}

// The shader module has its own memory. Produce its actual wire format here
// so a transport need only copy a bounded message to the translator's reserve.
unsafe fn shader_wire(h: usize, id: u32, dst: usize) -> u64 {
    if id == 0 {
        if dst != 0 { put(dst, 0, 0); }
        return 4;
    }
    let o = object(h, id);
    let bytes = get(o, DATA + 1);
    let size = 36 + ((bytes as u64 + 3) & !3);
    if dst != 0 {
        put(dst, 0, 1);
        put(dst, 1, bytes);
        transfer(at(dst, 2), wide(o, ADDRESS) as usize, bytes);
        zero(at(dst, 2) + bytes as usize, size as u32 - bytes - 8);
    }
    size
}

#[no_mangle]
pub unsafe extern "C" fn shader_request(word: u32, batch: u32, index: u32, stage: u32,
    lo: u32, hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let q = batch_packet(h, batch, index);
    if q == 0 { return STALE; }
    let op = get(q, 1);
    if !(1..=7).contains(&op) || stage > 6 || (stage == 5) != matches!(op, 4 | 7) {
        return ARG;
    }
    if get(q, 8) != 0 { return HAZARD; }
    let p = image(q);
    let link = stage == 6;
    if link && (get(p, STAGE) != 0 || get(p, STAGE * 3) != 0 || get(p, STAGE * 4) != 0) {
        return -1;
    }
    let first = get(p, if link { 0 } else { STAGE * stage });
    let second = get(p, STAGE * 2);
    if first == 0 { return IGNORED; }
    if !captured_shader(h, q, if link { 0 } else { stage })
        || link && !captured_shader(h, q, 2) { return STATE; }
    let vs = shader_wire(h, first, 0);
    // Link mode, two programs, then eleven default linking options.
    let bytes = if link { 4 + vs + shader_wire(h, second, 0) + 44 } else { vs };
    if bytes >= LOCAL as u64 { return FULL; }
    let dst = addr(lo, hi);
    if !external(h, dst, n) { return BAD; }
    if n == 0 { return bytes as i32; }
    if n < bytes as u32 { return OUTPUT; }
    let out = dst as usize;
    if link {
        put(out, 0, 0);
        shader_wire(h, first, at(out, 1));
        shader_wire(h, second, at(out, 1) + vs as usize);
        let options = out + (bytes - 44) as usize;
        zero(options, 44);
        put(options, 7, 1);
    } else {
        shader_wire(h, first, out);
    }
    0
}

const DRAW_TAG: u32 = 0x4452_0001;
const DRAW_FIXED: u32 = 480;
const DRAW_ROW: u32 = 16;

// Rows retain the shader binding number, the object, the whole backing
// triple, view revision and the range that can actually be read.
unsafe fn draw_binding(h: usize, q: usize, stage: u32, e: usize, dst: usize) -> i32 {
    let binding = get(e, 0);
    let kind = get(e, 2);
    let ty = get(e, 3);
    let base = STAGE * stage;
    let slot = if binding < 14 {
        if kind != 0 || ty != 0 || get(e, 4) == 0 || get(e, 4) > 65536
            || get(e, 4) & 15 != 0 { return ARG; }
        base + 145 + binding
    } else if (16..144).contains(&binding) {
        if !(kind == 0 && ty == 2 || kind == 2) { return ARG; }
        base + 17 + binding - 16
    } else if (144..160).contains(&binding) {
        if kind != 3 { return ARG; }
        base + 1 + binding - 144
    } else if (160..288).contains(&binding) {
        if kind != 0 || ty != 0 { return ARG; }
        base + 17 + binding - 160
    } else if stage == 2 && (288..480).contains(&binding) {
        if binding < 352 {
            if !(kind == 0 && ty == 1 || kind == 1) { return ARG; }
        } else if kind != 0 || ty != (binding >= 416) as u32 { return ARG; }
        PIXEL + (binding - 288) % 64
    } else { return -1; };
    let u = use_at(q, slot);
    if dst != 0 {
        put(dst, 0, stage);
        put(dst, 1, binding);
        put(dst, 2, kind);
        put(dst, 3, ty);
    }
    if u == 0 { return 0; }
    let id = get(u, 0);
    if dst != 0 { transfer(at(dst, 4), u, 20); }
    if kind == 3 { return 0; }
    let v = object(h, id);
    let b = backing(h, id);
    if (get(b, KIND) == 1) != (kind == 0) || binding >= 416 && !has_counter(v) {
        return ARG;
    }
    if dst == 0 { return 0; }
    if binding < 14 {
        let window = WINDOWS + stage * 28 + binding * 2;
        let from = get(image(q), window).saturating_mul(16);
        let seen = get(image(q), window + 1).saturating_mul(16);
        let declared = get(e, 4);
        put(dst, 9, from);
        put(dst, 10, get(u, 3).saturating_sub(from).min(seen).min(declared));
        put(dst, 11, declared);
    } else {
        put(dst, 9, get(v, DESC));
        transfer(at(dst, 10), at(v, 10), 20);
        put(dst, 15, get(v, DESC + 1));
    }
    0
}

// Consume the two counted entry arrays from link_program, without its WGSL
// or attributes. Check variable-length storage format strings before skipping.
unsafe fn draw_groups(h: usize, q: usize, a: usize, bytes: u32, out: usize) -> i32 {
    let mut i = 2;
    let mut rows = 0;
    for group in 0..2 {
        let stage = group * 2;
        let shader = get(image(q), STAGE * stage);
        if get(a, group) != shader { return STALE; }
        if i >= bytes / 4 { return INPUT; }
        let count = get(a, i);
        if count > 480 || shader == 0 && count != 0 { return ARG; }
        if out != 0 { put(out, 6 + group, count); }
        i += 1;
        let start = i;
        for _ in 0..count {
            let left = bytes / 4 - i;
            if left < 4 { return INPUT; }
            let e = at(a, i);
            let kind = get(e, 2);
            if get(e, 1) != group + 1 || kind > 3 { return ARG; }
            let len = if kind == 0 { 5 } else if kind == 3 { 4 } else { 6 };
            if left < len { return INPUT; }
            let ty = get(e, 3);
            let mut size = len;
            if kind == 1 {
                let name = get(e, 5);
                if ty > 1 || get(e, 4) > 4 || name == 0 || name > 64 { return ARG; }
                size += (name + 3) / 4;
                if left < size { return INPUT; }
            } else if kind == 2 {
                if ty > 4 || get(e, 4) > 4 || get(e, 5) > 1 { return ARG; }
            } else if ty > 2 { return ARG; }
            let mut prior = start;
            while prior < i {
                let old = at(a, prior);
                if get(old, 0) == get(e, 0) { return ARG; }
                prior += match get(old, 2) {
                    0 => 5,
                    1 => 6 + (get(old, 5) + 3) / 4,
                    2 => 6,
                    _ => 4,
                };
            }
            let dst = if out == 0 { 0 } else { at(out, DRAW_FIXED + DRAW_ROW * rows) };
            let status = draw_binding(h, q, stage, e, dst);
            if status != 0 { return status; }
            rows += 1;
            i += size;
        }
    }
    if i * 4 != bytes { return ARG; }
    (DRAW_FIXED + DRAW_ROW * rows) as i32
}

// The pass ABI ends at the compute and geometry work. Keep ordinary raster
// state and pixel bindings beside it, with no pointer back into a live table.
#[no_mangle]
pub unsafe extern "C" fn draw_record(word: u32, batch: u32, index: u32, lo: u32, hi: u32,
    bytes: u32, out_lo: u32, out_hi: u32, n: u32) -> i32 {
    let h = head(word);
    if h == 0 { return STATE; }
    let q = batch_packet(h, batch, index);
    if q == 0 { return STALE; }
    let op = get(q, 1);
    if !matches!(op, 1..=3 | 5 | 6) { return ARG; }
    if get(q, 8) != 0 { return HAZARD; }
    let raw = addr(lo, hi);
    let dst = addr(out_lo, out_hi);
    if !external(h, raw, bytes) || !external(h, dst, n) || overlap(raw, bytes, dst, n) {
        return BAD;
    }
    if bytes < 16 { return INPUT; }
    let p = image(q);
    if get(p, STAGE) != 0 || get(p, 3 * STAGE) != 0 || get(p, 4 * STAGE) != 0 { return -1; }
    if get(p, 0) == 0 { return IGNORED; }
    if !captured_shader(h, q, 0) || !captured_shader(h, q, 2) { return STATE; }
    if op >= 5 {
        let expected = if needs_arguments(q) { op - 1 } else { 0 };
        if get(q, 9) != expected { return STATE; }
    }
    let a = raw as usize;
    let words = draw_groups(h, q, a, bytes, 0);
    if words < DRAW_FIXED as i32 { return words; }
    let prefix = words as u32;
    let size = prefix * 4 + bytes;
    if n == 0 { return size as i32; }
    if n < size { return OUTPUT; }
    let out = dst as usize;
    zero(out, prefix * 4);
    put(out, 0, DRAW_TAG);
    put(out, 1, size);
    put(out, 2, batch);
    put(out, 3, index);
    put(out, 4, op);
    put(out, 5, prefix);
    put(out, 8, get(p, 0));
    put(out, 9, get(p, STAGE * 2));
    transfer(at(out, 10), at(p, IL), 16);
    put(out, 14, get(p, TOPO));
    put(out, 15, get(owner(h), 2));
    if matches!(op, 1 | 2) {
        transfer(at(out, 16), payload(q), 20);
    } else if op >= 5 {
        pass_buffer(at(out, 21), uses(q));
        transfer(at(out, 24), at(payload(q), 1), 8);
        if get(q, 9) != 0 {
            transfer(at(out, 16), at(q, 10), get(q, 9) * 4);
            if op == 5 {
                put(out, 20, get(out, 19));
                put(out, 19, 0);
            }
        }
    }
    let ib = use_at(q, IB);
    if ib != 0 { pass_buffer(at(out, 26), ib); }
    transfer(at(out, 29), at(p, INDEX), 8);
    transfer(at(out, 31), at(p, FACTOR), 24);
    put(out, 37, get(p, PRED));
    put(out, 38, get(p, VALUE));
    transfer(at(out, 48), at(p, VP), (PIPE - VP) * 4);
    for j in 0..32 {
        let u = use_at(q, VB + j);
        let stream = at(out, 210 + j * 5);
        if u != 0 { pass_buffer(stream, u); }
        transfer(at(stream, 3), at(p, STRIDES + j * 2), 8);
    }
    for j in 0..9 {
        let u = use_at(q, RT + j);
        if u == 0 { continue; }
        let v = object(h, get(u, 0));
        let b = backing(h, get(u, 0));
        let target = at(out, 370 + j * 12);
        transfer(target, u, 16);
        put(target, 4, get(v, DESC));
        put(target, 5, get(v, 10));
        put(target, 6, get(v, 12));
        put(target, 7, get(v, 13));
        put(target, 8, extent(b, get(v, 10), 0));
        put(target, 9, extent(b, get(v, 10), 1));
        put(target, 10, if get(b, KIND) == 3 { get(b, DESC + 5) } else { 1 });
        if j == 8 && eleven(h) { put(target, 11, get(v, DESC + 2)); }
    }
    draw_groups(h, q, a, bytes, out);
    transfer(at(out, prefix), a, bytes);
    0
}
