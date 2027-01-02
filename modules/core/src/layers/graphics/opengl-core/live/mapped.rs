/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Guest pointer lifetime and visibility of mapped buffers. A guest pointer
//! need not designate contiguous Cellar memory. Only the host follows it.
use super::*;

pub(super) const MUTABLE: u16 = 0x103;
pub(super) const IMMUTABLE: u16 = 0x8000;
const STORAGE: u16 = 0x3c3;
const READ: u32 = 1;
const WRITE: u32 = 2;
pub(super) const DISCARD: u32 = 4 | 8;
const EXPLICIT: u32 = 16;
const UNSYNC: u32 = 32;
const PERSIST: u32 = 64;
const COHERENT: u32 = 128;
const ACCESS: u32 = READ | WRITE;
const WINDOW: u32 = 16384;
const ALIGN: u32 = 64;

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub(super) struct Map {
    block: u32,
    pub(super) origin: u32,
    address: u32,
    offset: u32,
    length: u32,
    bits: u32,
    // Buffer names in the list of writable persistent maps. Zero ends the list.
    previous: usize,
    next: usize,
}

impl Store {
    pub(super) fn mapping(&self) -> Map {
        if self.map == 0 {
            Map::default()
        } else {
            unsafe { (self.map as *const Map).read() }
        }
    }
    pub(super) fn exclusive(&self) -> bool {
        self.map != 0 && self.mapping().bits & PERSIST == 0
    }
    pub(super) fn immutable(&self) -> bool {
        self.flags & IMMUTABLE != 0
    }
    pub(super) fn parameter(&self, key: u32, pointer: bool) -> Option<u32> {
        let m = self.mapping();
        Some(match (pointer, key) {
            (true, 0x88bd) => m.address,
            (false, 0x88bb) => match (self.flags >> 10) & 3 {
                1 => 0x88b8,
                2 => 0x88b9,
                _ => 0x88ba,
            },
            (false, 0x88bc) => (m.address != 0) as u32,
            (false, 0x911f) => m.bits,
            (false, 0x9120) => m.length,
            (false, 0x9121) => m.offset,
            (false, 0x821f) => self.immutable() as u32,
            (false, 0x8220) => (self.flags & STORAGE) as u32,
            _ => return None,
        })
    }
}

#[no_mangle]
pub unsafe extern "C" fn buffer_storage(
    s: &mut State,
    target: u32,
    size: u32,
    address: u32,
    flags: u32,
) {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return;
    }
    if (size as i32) <= 0
        || flags & !(STORAGE as u32) != 0
        || flags & PERSIST != 0 && flags & ACCESS == 0
        || flags & COHERENT != 0 && flags & PERSIST == 0
    {
        fail(s, 0x501);
        return;
    }
    let Some(id) = bound(s, target) else {
        return;
    };
    let Some(e) = access(s) else {
        return;
    };
    if e.stores[id].immutable() || e.stores[id].map != 0 {
        fail(s, 0x502);
        return;
    }
    if s[BUFFER_READS + id % named::NEAR / 32] & (1 << (id % 32)) != 0 {
        drain(s);
    }
    invalidate_peers(s, id);
    let packet = [target, size, address, 0x88e8];
    let e = &mut *(s[PLAN] as *mut Encoder);
    // What the program writes through its map at any time is looked for here.
    if flags & PERSIST != 0 { e.stores[id].flags |= away::ASKED; }
    if !store(e, id, packet.as_ptr(), 4, false, s[FAR]) {
        fail(s, 0x505);
        return;
    }
    e.stores[id].flags = e.stores[id].flags & !MUTABLE | flags as u16 | IMMUTABLE;
}

// Descriptor storage is recycled across maps. Only the aligned address
// inside the separate guest allocation is visible to an application.
unsafe fn descriptor(e: &mut Encoder) -> u32 {
    if e.map_free == 0 {
        return emit(38, core::ptr::null(), core::mem::size_of::<Map>() as u32, 0);
    }
    let at = e.map_free;
    e.map_free = *(at as *const u32);
    at
}

pub(super) unsafe fn detach(e: &mut BufferObjects, id: usize) {
    if e.stores[id].map != 0 {
        let m = e.stores[id].mapping();
        if m.previous != 0 {
            (*(e.stores[m.previous].map as *mut Map)).next = m.next;
        } else if e.writable_map == id {
            e.writable_map = m.next;
        }
        if m.next != 0 {
            (*(e.stores[m.next].map as *mut Map)).previous = m.previous;
        }
        let o = &mut e.stores[id];
        emit(47, core::ptr::null(), m.block, m.origin);
        *(o.map as *mut u32) = e.map_free;
        e.map_free = o.map;
        o.map = 0;
        e.mapped -= 1;
    }
}

pub(super) unsafe fn close(e: &mut BufferObjects) {
    while e.map_free != 0 {
        let at = e.map_free;
        e.map_free = *(at as *const u32);
        emit(39, core::ptr::null(), at, 0);
    }
    if e.map_window != 0 {
        emit(39, core::ptr::null(), e.map_window, 0);
        e.map_window = 0;
    }
}

#[no_mangle]
pub unsafe extern "C" fn map_buffer(
    s: &mut State,
    target: u32,
    offset: u32,
    mut length: u32,
    mut bits: u32,
    whole: bool,
) -> u32 {
    let state = s as *mut State;
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return 0;
    }
    if whole {
        bits = match bits {
            0x88b8 => READ,
            0x88b9 => WRITE,
            0x88ba => ACCESS,
            _ => {
                fail(s, 0x500);
                return 0;
            }
        };
    }
    let Some(id) = bound(s, target) else {
        return 0;
    };
    let Some(e) = access(s) else {
        return 0;
    };
    if whole {
        length = e.logical[id];
    }
    if offset.checked_add(length).is_none_or(|v| v > e.logical[id]) || bits & !255 != 0 {
        fail(s, 0x501);
        return 0;
    }
    let o = e.stores[id];
    let allowed = if o.immutable() {
        o.flags & STORAGE
    } else {
        MUTABLE
    };
    if o.map != 0
        || (!whole && length == 0)
        || bits & ACCESS == 0
        || bits & READ != 0 && bits & (DISCARD | UNSYNC) != 0
        || bits & EXPLICIT != 0 && bits & WRITE == 0
        || bits & (ACCESS | COHERENT | PERSIST) & !(allowed as u32) != 0
    {
        fail(s, 0x502);
        return 0;
    }
    // A word around a partial write can contain bytes outside the map.
    let end = (offset + length + 3) & !3;
    let away = o.away();
    if away && length != 0 && bits & DISCARD == 0 && !o.blank() {
        // Not asked for before the call (`stores_asked`).
        fail(s, 0x505);
        return 0;
    }
    if length != 0 && !away && materialize(e, id, end, u32::MAX).is_none() {
        fail(s, 0x505);
        return 0;
    }
    let writable = bits & (PERSIST | WRITE) == PERSIST | WRITE;
    if writable && e.map_window == 0 {
        e.map_window = emit(38, core::ptr::null(), WINDOW, 0);
        if e.map_window == 0 {
            fail(s, 0x505);
            return 0;
        }
    }
    let skew = offset % ALIGN;
    let bytes = length.max(1) + skew + ALIGN - 1;
    let block = emit(46, core::ptr::null(), bytes, 0);
    // The host has just said where the block is counted from.
    let origin = state.cast::<u32>().add(FAR).read_volatile();
    if block == 0 || block.checked_add(bytes - 1).is_none() {
        if block != 0 {
            emit(47, core::ptr::null(), block, origin);
        }
        fail(s, 0x505);
        return 0;
    }
    let at = descriptor(e);
    if at == 0 {
        emit(47, core::ptr::null(), block, origin);
        fail(s, 0x505);
        return 0;
    }
    let address = ((block + ALIGN - 1) & !(ALIGN - 1)) + skew;
    (at as *mut Map).write(Map {
        block,
        origin,
        address,
        offset,
        length,
        bits,
        previous: 0,
        next: if writable { e.writable_map } else { 0 },
    });
    if writable {
        if e.writable_map != 0 {
            (*(e.stores[e.writable_map].map as *mut Map)).previous = id;
        }
        e.writable_map = id;
    }
    e.mapped += 1;
    let o = &mut e.stores[id];
    o.map = at;
    // The last access mode is retained after Unmap, as in the JS reference.
    o.flags = (o.flags & !(3 << 10)) | (((bits & ACCESS) as u16) << 10);
    if length != 0 && bits & DISCARD == 0 {
        if away {
            static NOUGHT: [u8; 4096] = [0; 4096];
            for k in (0..length).step_by(4096) {
                write_guest(origin, address + k, 4096.min(length - k), NOUGHT.as_ptr() as u32);
            }
        } else {
            write_guest(origin, address, length, o.at + offset);
        }
    }
    address
}

unsafe fn write_back(s: &mut State, id: usize, m: Map, offset: u32, length: u32) {
    if length == 0 {
        return;
    }
    let start = m.offset + offset;
    reads::before_write(s, id, start, start.saturating_add(length));
    let e = &mut *(s[PLAN] as *mut Encoder);
    let from = m.address + offset;
    if e.given(id, [from, m.origin], length) { return; }
    read_guest(m.origin, from, length, e.stores[id].at + start);
    publish(e, id, start, start + length);
}

#[no_mangle]
pub unsafe extern "C" fn flush_mapped(s: &mut State, target: u32, offset: u32, length: u32) {
    let Some(id) = bound(s, target) else {
        return;
    };
    let Some(e) = access(s) else {
        return;
    };
    let m = e.stores[id].mapping();
    if offset.checked_add(length).is_none_or(|v| v > m.length) {
        fail(s, 0x501);
        return;
    }
    if m.bits & EXPLICIT == 0 {
        fail(s, 0x502);
        return;
    }
    write_back(s, id, m, offset, length);
}

#[no_mangle]
pub unsafe extern "C" fn unmap_buffer(s: &mut State, target: u32) -> u32 {
    let Some(id) = bound(s, target) else {
        return 0;
    };
    let Some(e) = access(s) else {
        return 0;
    };
    let m = e.stores[id].mapping();
    if m.address == 0 {
        fail(s, 0x502);
        return 0;
    }
    if m.bits & (WRITE | EXPLICIT) == WRITE {
        write_back(s, id, m, 0, m.length);
    }
    detach(&mut *(s[PLAN] as *mut Encoder), id);
    1
}

// Write GL-side changes into just the intersection with the persistent map.
pub(super) unsafe fn mirror_write(o: &Store, offset: u32, end: u32) {
    if o.map == 0 {
        return;
    }
    let m = o.mapping();
    if m.bits & PERSIST == 0 || o.away() {
        return;
    }
    let start = offset.max(m.offset);
    let stop = end.min(m.offset + m.length);
    if stop > start {
        let address = m.address + (start - m.offset);
        write_guest(m.origin, address, stop - start, o.at + start);
    }
}

// Read guest bytes once per window. Delay draining previously encoded draws
// until there is an actual change. The snapshot survives that submission.
pub(super) unsafe fn refresh(s: &mut State, id: usize) {
    let plan = s[PLAN] as *mut Encoder;
    let o = (&*plan).stores[id];
    let m = o.mapping();
    if m.bits & (PERSIST | WRITE) != (PERSIST | WRITE) {
        return;
    }
    if (*plan).given(id, [m.address, m.origin], m.length) { return; }
    let snapshot = (&*plan).map_window;
    let mut pos = 0;
    let mut first = m.length;
    let mut end = 0;
    while pos < m.length {
        let n = WINDOW.min(m.length - pos);
        let from = m.address + pos;
        read_guest(m.origin, from, n, snapshot);
        let new = core::slice::from_raw_parts(snapshot as *const u8, n as usize);
        let dst = (o.at + m.offset + pos) as *mut u8;
        let old = core::slice::from_raw_parts(dst, n as usize);
        if old != new {
            let lo = old.iter().zip(new).position(|(a, b)| a != b).unwrap();
            let hi = n as usize - old.iter().zip(new).rev().position(|(a, b)| a != b).unwrap();
            if end == 0 {
                before_update(s, id);
                first = pos + lo as u32;
            }
            core::ptr::copy_nonoverlapping(new.as_ptr().add(lo), dst.add(lo), hi - lo);
            end = pos + hi as u32;
        }
        pos += n;
    }
    if end != 0 {
        publish(&mut *plan, id, m.offset + first, m.offset + end);
    }
}

// Like context-arrays.js refreshMapped, snapshot even unrelated stores.
// Explicit unmap keeps the last snapshot and drops subsequent unflushed writes.
pub(crate) unsafe fn refresh_all(s: &mut State) {
    let plan = s[PLAN] as *const Encoder;
    if plan.is_null() {
        return;
    }
    let mut id = (&*plan).writable_map;
    while id != 0 {
        refresh(s, id);
        id = (&*plan).stores[id].mapping().next;
    }
}

/// Whether a call may not take its data from a buffer, or put it there, for it is mapped (OpenGL 4.6
/// section 6.3.2): an error of the program's that loses `what`, said as older drivers let it pass.
pub(super) fn barred(store: &Store, what: &str) -> bool {
    let barred = store.exclusive();
    if barred {
        glsl::refuse(what);
    }
    barred
}

const DRAW: &str = "a draw from a buffer that is mapped (glMapBuffer): an error, as OpenGL says";
pub(super) const PIXELS: &str =
    "pixels from or to a buffer that is mapped (glMapBuffer): an error, as OpenGL says";

pub(crate) unsafe fn draw_ready(s: &mut State, indexed: bool) -> bool {
    let plan = s[PLAN] as *const Encoder;
    if plan.is_null() || (&*plan).mapped == 0 || s[immediate::ACTIVE] != 0 {
        return true;
    }
    let generic = if glsl::running(s) || s[FLAGS] & VERT != 0 {
        s[GENERIC_MASK]
    } else {
        0
    };
    let mut mask = s[VERTEX_MASK] | generic;
    if indexed && s[ELEMENT] != 0 && barred(&(&*plan).stores[s[ELEMENT] as usize], DRAW) {
        fail(s, 0x502);
        return false;
    }
    while mask != 0 {
        let i = mask.trailing_zeros() as usize;
        let id = s[ARRAYS + 8 * i] as usize;
        if id != 0 && barred(&(&*plan).stores[id], DRAW) {
            fail(s, 0x502);
            return false;
        }
        mask &= mask - 1;
    }
    true
}
