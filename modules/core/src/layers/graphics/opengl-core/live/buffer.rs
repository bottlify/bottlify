/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! GL owns the bytes even when a name changes target. The same allocation
//! feeds readback, format conversion and coalesced WebGPU writes. A null
//! BufferData does not allocate CPU storage until the first access.
use super::*;
#[path = "clear_buffer.rs"]
pub(crate) mod clear_buffer;
#[path = "away.rs"]
mod away;
#[path = "mapped.rs"]
pub(crate) mod mapped;
#[path = "pixels.rs"]
pub(crate) mod pixels;

pub(crate) const PLAN: usize = 8165;
struct IndexedTarget {
    target: u32,
    first: usize,
    count: usize,
    queries: [u32; 3], // binding, start, size
    limit: u32,
    alignment: i32,
    alignment_query: u32,
    size_alignment: i32,
}
include!("indexed.rs");
const RESERVED: u16 = 1;
const STATIC_DRAW: u16 = 0x88e4;
// Internal store flag. Storage/access queries mask it out. A fresh data
// store resets it, even when the underlying allocation is reused.
const DEVICE_NEWER: u16 = 1 << 14;

/// The stores that lately were a texture's, each with the number of its last write. A write looks
/// them over, so they are few; one forgotten is given a new number, and is read again.
#[derive(Clone, Copy)]
pub struct Watched {
    names: [u32; 16],
    versions: [u32; 16],
    used: u32,
    last: u32,
}

impl BufferObjects {
    unsafe fn has_room(&mut self, name: usize) -> bool {
        self.stores.keep(name) && self.buffers.keep(name) && self.logical.keep(name)
    }
    fn written(&mut self, id: usize) {
        let w = &mut self.watched;
        for k in 0..w.used.min(16) as usize {
            if w.names[k] == id as u32 {
                w.last = w.last.wrapping_add(1).max(1);
                w.versions[k] = w.last;
            }
        }
    }

    /// The number of a store's last write, never zero.
    fn version(&mut self, id: usize) -> u32 {
        let w = &mut self.watched;
        if let Some(k) = (0..w.used.min(16) as usize).find(|&k| w.names[k] == id as u32) {
            return w.versions[k];
        }
        let k = (w.used % 16) as usize;
        // Past sixteen the count goes round, and never under that again.
        w.used = if w.used == 31 { 16 } else { w.used + 1 };
        w.last = w.last.wrapping_add(1).max(1);
        (w.names[k], w.versions[k]) = (id as u32, w.last);
        w.last
    }
}

/// A store's bytes for a texture to read, and the number of their last write.
pub(crate) unsafe fn texels(s: &mut State, id: usize, offset: u32, len: u32) -> Option<(u32, u32)> {
    let at = read_element(s, id, offset, len);
    (at != 0).then(|| (at, (*(s[PLAN] as *mut Encoder)).version(id)))
}

fn changed_on_device(e: &mut BufferObjects, id: usize) {
    e.written(id);
    e.device_revision = e.device_revision.wrapping_add(1).max(1);
    e.stores[id].flags |= DEVICE_NEWER;
}

pub(crate) unsafe fn device_write(s: &State, id: usize) {
    changed_on_device(&mut *(s[PLAN] as *mut Encoder), id);
}

#[no_mangle]
pub extern "C" fn compute_revision(e: &Encoder, id: usize) -> u32 {
    if !named::own(id) && e.stores[id].flags & DEVICE_NEWER != 0 {
        e.device_revision
    } else {
        0
    }
}

// The adapter snapshots the revision before submitting a copy. Only a
// complete, still-current copy is allowed back into the CPU mirror.
#[no_mangle]
pub unsafe extern "C" fn compute_received(s: &mut State, id: usize, revision: u32) -> u32 {
    if s[PLAN] == 0 || revision == 0
        || compute_revision(&*(s[PLAN] as *const Encoder), id) != revision
    {
        return 0;
    }
    let at = buffer_store(s, id);
    if at != 0 {
        (&mut *(s[PLAN] as *mut Encoder)).stores[id].flags &= !DEVICE_NEWER;
    }
    at
}

#[derive(Clone, Copy, Default, PartialEq)]
pub(super) struct Store {
    pub(super) at: u32,
    ready: u32,
    capacity: u32,
    usage: u16,
    flags: u16,
    map: u32,
}

impl named::Kept for Store {
    const NONE: &'static Self = &Store { at: 0, ready: 0, capacity: 0, usage: 0, flags: 0, map: 0 };
}

#[no_mangle]
pub unsafe extern "C" fn attach_buffers(s: &mut State, plan: u32) {
    s[PLAN] = plan;
    if plan != 0 {
        (*(plan as *mut Encoder)).shared = texture::shared_buffers(s);
    }
}

// Transfer ownership once. The source encoder can be destroyed before its
// peers and its old inline slots must never be released a second time.
pub(crate) unsafe fn share_buffers(s: &State, table: *mut BufferObjects, first: bool) {
    if let Some(e) = (s[PLAN] as *mut Encoder).as_mut() {
        if first {
            core::ptr::copy_nonoverlapping(&e.local, table, 1);
        }
        e.shared = table;
    }
}

unsafe fn invalidate_peers(s: &mut State, id: usize) {
    texture::for_each_member(s, |member| {
        if let Some(e) = (member[PLAN] as *mut Encoder).as_mut() {
            e.pixels.invalidate(id);
            e.invalidate(id as u32);
            if e.pending == id as u32 {
                e.bytes = 0;
            }
        }
    });
}

#[no_mangle]
pub extern "C" fn buffer_bytes(e: &Encoder) -> u32 {
    e.allocated
}

unsafe fn release(e: &mut Encoder, id: usize) {
    e.pixels.invalidate(id);
    release_store(e, id);
}

unsafe fn release_store(e: &mut BufferObjects, id: usize) {
    mapped::detach(e, id);
    let o = &mut e.stores[id];
    if o.at != 0 {
        emit(39, core::ptr::null(), o.at, 0);
        e.slack -= o.capacity - e.buffers[id];
        e.allocated -= o.capacity;
        o.capacity = 0;
        o.at = 0;
    }
    o.ready = 0;
}

pub(crate) unsafe fn release_objects(table: &mut BufferObjects) {
    for id in 1..VERTICES {
        release_store(table, id);
    }
    for at in 0..table.stores.places() {
        let id = table.stores.name_at(at);
        if id != 0 { release_store(table, id); }
    }
    mapped::close(table);
    table.stores.close();
    table.buffers.close();
    table.logical.close();
}

#[no_mangle]
pub unsafe extern "C" fn release_buffers(e: &mut Encoder) {
    e.pipelines.close();
    // release_textures may already have released the group's table.
    if e.shared.is_null() {
        release_objects(&mut e.local);
    } else {
        e.shared = core::ptr::null_mut();
    }
    vao::give(e.feedback.table);
    e.feedback = Feedback::default();
}

// Target, binding query, context word. PLAN + 3 saves COPY_WRITE while
// a named operation temporarily borrows that slot.
const BINDINGS: &[(u32, u32, usize)] = &[
    (0x8892, 0x8894, ARRAY),
    (0x8893, 0x8895, ELEMENT),
    (0x8f36, 0x8f36, PLAN + 1),
    (0x8f37, 0x8f37, PLAN + 2),
    (0x8f3f, 0x8f43, PLAN + 5),  // draw indirect
    (0x90ee, 0x90ef, PLAN + 6),  // dispatch indirect
    (0x80ee, 0x80ef, PLAN + 9),  // parameter
    (0x9192, 0x9193, PLAN + 10), // query
    (0x8c2a, 0x8c2a, PLAN + 11), // texture
    (0x88eb, 0x88ed, pixels::PACK),
    (0x88ec, 0x88ef, pixels::UNPACK),
];

fn bindings() -> impl Iterator<Item = (u32, u32, usize)> {
    // The four general binding words reserved for indexed targets.
    const SLOTS: [usize; INDEXED.len()] = [PLAN + 4, PLAN + 12, PLAN + 7, PLAN + 8];
    BINDINGS.iter().copied().chain(INDEXED.iter().zip(SLOTS)
        .map(|(row, slot)| (row.target, row.queries[0], slot)))
}

pub(crate) fn binding(target: u32) -> Option<usize> {
    bindings().find(|row| row.0 == target).map(|row| row.2)
}

pub(crate) fn bound_value(s: &State, key: u32) -> Option<i32> {
    if matches!(key, 0x8e23 | 0x8e24) { return Some(current_session(s).query(key)); }
    if key == 0x8e25 && s[PLAN] != 0 {
        return Some(unsafe { (*(s[PLAN] as *const Encoder)).feedback.current as i32 });
    }
    for row in &INDEXED {
        if key == row.limit {
            return Some(row.count as i32);
        }
        if key != 0 && key == row.alignment_query {
            return Some(row.alignment);
        }
    }
    bindings().find(|row| row.1 == key).map(|row| s[row.2] as i32)
}

pub(crate) unsafe fn bind(s: &mut State, target: u32, name: u32) -> bool {
    let Some(slot) = binding(target) else {
        return fail(s, 0x500);
    };
    if named::own(name as usize) {
        glsl::refuse("a buffer of a name the core keeps for its own");
        return fail(s, 0x505);
    }
    if name != 0 && s[PLAN] != 0 {
        let e = &mut *(s[PLAN] as *mut Encoder);
        if !e.has_room(name as usize) { return fail(s, 0x505); }
        let o = &mut e.stores[name as usize];
        // The core profile makes no object of a name glGenBuffers did not answer (3.1, appendix E).
        if o.usage == 0 && s[read_state::CORE] != 0 { return fail(s, 0x502); }
        if o.usage <= RESERVED {
            o.usage = STATIC_DRAW;
            texture::mark_group_used(s);
        }
    }
    s[slot] = name;
    true
}

impl IndexedTarget {
    fn point(&self, name: u32, offset: i32, size: i32, range: bool) -> Option<[u32; 3]> {
        // A single range checks size granularity even when unbinding.
        if range && size % self.size_alignment != 0 {
            return None;
        }
        if !range || name == 0 {
            return Some([name, 0, 0]);
        }
        if offset < 0 || offset % self.alignment != 0 || size <= 0 {
            return None;
        }
        Some([name, offset as u32, size as u32])
    }
}

#[no_mangle]
pub unsafe extern "C" fn bind_indexed_buffer(
    s: &mut State, target: u32, index: usize, name: u32, offset: i32, size: i32, range: bool,
) {
    if access(s).is_none() {
        return;
    }
    let Some(row) = INDEXED.iter().find(|row| row.target == target) else {
        fail(s, 0x500);
        return;
    };
    if target == FEEDBACK_TARGET.target && feedback_running(s) && index < row.count {
        fail(s, 0x502);
        return;
    }
    if index >= row.count || named::own(name as usize) {
        fail(s, 0x501);
        return;
    }
    let Some(point) = row.point(name, offset, size, range) else {
        fail(s, 0x501);
        return;
    };
    bind(s, target, name);
    let e = &mut *(s[PLAN] as *mut Encoder);
    e.indexed_points[row.first + index] = point;
    // A shader or a capture may write it from now on, which is known where it is drawn alone.
    if e.models && name != 0 && matches!(target, 0x90d2 | 0x92c0 | 0x8c8e) {
        e.stores[name as usize].flags |= DEVICE_NEWER;
    }
}

#[no_mangle]
pub unsafe extern "C" fn bind_buffer_range(
    s: &mut State, target: u32, index: usize, name: u32, offset: i32, size: i32,
) {
    bind_indexed_buffer(s, target, index, name, offset, size, true);
}

#[no_mangle]
pub unsafe extern "C" fn bind_indexed_buffers(
    s: &mut State, target: u32, first: usize, count: usize, input: *const u32, range: bool,
) {
    if access(s).is_none() {
        return;
    }
    let Some(row) = INDEXED.iter().find(|row| row.target == target) else {
        fail(s, 0x500);
        return;
    };
    // Negative GLsizei values arrive as large unsigned counts. Check the
    // whole span before reading the shared input or changing any point.
    if first > row.count || count > row.count - first
        || (count != 0 && target == FEEDBACK_TARGET.target && feedback_running(s))
    {
        fail(s, 0x502);
        return;
    }
    let e = &mut *(s[PLAN] as *mut Encoder);
    let start = row.first + first;
    if input.is_null() {
        e.indexed_points[start..start + count].fill([0; 3]);
        return;
    }
    // Only single binds create objects and change the general binding.
    for k in 0..count {
        let name = *input.add(k);
        if name == 0 {
            e.indexed_points[start + k] = [0; 3];
        } else if named::own(name as usize) || e.stores[name as usize].usage <= RESERVED {
            fail(s, 0x502);
        } else if !range {
            e.indexed_points[start + k] = [name, 0, 0];
        } else {
            let offset = *input.add(count + k) as i32;
            let size = *input.add(2 * count + k) as i32;
            if let Some(value) = row.point(name, offset, size, true) {
                e.indexed_points[start + k] = value;
            } else {
                fail(s, 0x501);
            }
        }
    }
}

// The JS renderer reads zeros for an unbound or undersized store. Like
// uniformBlocksFor, check the whole block against the backing at the bound offset.
/// What a draw finds at an indexed point of a target: the buffer, from where and how much of it,
/// 0 for all.
pub(crate) unsafe fn indexed_range(s: &State, target: u32, index: usize) -> [u32; 3] {
    let row = INDEXED.iter().find(|row| row.target == target && index < row.count);
    match (row, (s[PLAN] as *const Encoder).as_ref()) {
        (Some(row), Some(e)) => e.indexed_points[row.first + index],
        _ => [0; 3],
    }
}

pub(crate) unsafe fn shader_block(s: &mut State, binding: usize, size: u32, storage: bool) -> Option<u32> {
    let target = if storage { 0x90d2 } else { 0x8a11 };
    let [id, offset, range] = indexed_range(s, target, binding);
    // Storage reads also respect the bound range. Zero denotes a base binding.
    if storage && (offset % 256 != 0 || (range != 0 && range < size)) { return Some(0); }
    if offset.checked_add(size).is_none_or(|end| end > store_length(s, id as usize).unwrap_or(0)) {
        return Some(0);
    }
    let ptr = read_element(s, id as usize, offset, size);
    (ptr != 0).then_some(ptr)
}

pub(crate) unsafe fn indexed_value(s: &mut State, index: usize, key: u32) -> Option<u32> {
    let Some(row) = INDEXED.iter().find(|row| row.queries.contains(&key)) else {
        fail(s, 0x500);
        return None;
    };
    if index >= row.count {
        fail(s, 0x501);
        return None;
    }
    let field = row.queries.iter().position(|&query| query == key)?;
    Some(access(s)?.indexed_points[row.first + index][field])
}

pub(crate) unsafe fn validate(s: &mut State, id: usize, p: &[u32], sub: bool) -> bool {
    if !sub && !matches!(p[3],0x88e0..=0x88e2|0x88e4..=0x88e6|0x88e8..=0x88ea) {
        fail(s, 0x500);
        return false;
    }
    if (p[1] as i32) < 0 {
        fail(s, 0x501);
        return false;
    }
    if id == 0 {
        fail(s, 0x502);
        return false;
    }
    if s[PLAN] != 0 {
        let e = &*(s[PLAN] as *const Encoder);
        // Deleting from another context leaves the numeric binding in
        // place. Do not revive the store through that stale binding.
        if e.stores[id].usage <= RESERVED {
            fail(s, 0x502);
            return false;
        }
        if sub && p[1].checked_add(p[2]).is_none_or(|n| n > e.logical[id]) {
            fail(s, 0x501);
            return false;
        }
        let o = e.stores[id];
        if (!sub && (o.immutable() || o.map != 0))
            || (sub && (o.exclusive() || (o.immutable() && o.flags & 0x100 == 0)))
        {
            fail(s, 0x502);
            return false;
        }
        if sub {
            mapped::refresh_all(s);
        } else {
            invalidate_peers(s, id);
        }
    }
    true
}

unsafe fn access(s: &mut State) -> Option<&mut Encoder> {
    if s[immediate::ACTIVE] != 0 || s[PLAN] == 0 {
        fail(s, 0x502);
        return None;
    }
    Some(&mut *(s[PLAN] as *mut Encoder))
}

#[no_mangle]
pub unsafe extern "C" fn reserve_buffers(
    s: &mut State,
    count: i32,
    out: *mut u32,
    create: bool,
) -> bool {
    if count < 0 {
        fail(s, 0x501);
        return false;
    }
    let Some(e) = access(s) else {
        return false;
    };
    let n = count as usize;
    if n == 0 {
        return true;
    }
    // The words for them (`bridge.mjs` MOST_NAMES).
    if n > 1 << 20 { return fail(s, 0x505); }
    let mut next = e.free.max(1) as usize;
    for i in 0..n {
        while e.stores[next].usage != 0 {
            next += 1;
        }
        if !e.has_room(next) { return fail(s, 0x505); }
        e.stores[next].usage = if create { STATIC_DRAW } else { RESERVED };
        out.add(i).write(next as u32);
        next += 1;
    }
    e.free = next as u32;
    if create {
        texture::mark_group_used(s);
    }
    true
}

// Invalidation is a hint. Preserve the store and validate the range before
// checking mapping exclusivity, in the same order as the JS context.
#[no_mangle]
pub unsafe extern "C" fn invalidate_buffer(
    s: &mut State, id: usize, region: bool, offset: u32, length: u32,
) {
    let Some(e) = access(s) else { return; };
    if id == 0 || named::own(id) || e.stores[id].usage <= RESERVED
        || (region && (offset > e.logical[id] || length > e.logical[id] - offset))
    {
        fail(s, 0x501);
    } else if e.stores[id].exclusive() {
        fail(s, 0x502);
    }
}

// Metadata queries need neither a materialized copy nor an unmapped store.
pub(crate) unsafe fn store_length(s: &State, id: usize) -> Option<u32> {
    if id == 0 || named::own(id) || s[PLAN] == 0 { return None; }
    let e = &*(s[PLAN] as *const Encoder);
    (e.stores[id].usage > RESERVED).then(|| e.logical[id])
}

#[no_mangle]
pub unsafe extern "C" fn is_buffer(s: &mut State, name: usize) -> u32 {
    access(s).is_some_and(|e| !named::own(name) && e.stores[name].usage > RESERVED) as u32
}

impl Encoder {
    fn invalidate(&mut self, id: u32) {
        if self.element != INVALID && self.element_name(self.element) == id {
            self.element = INVALID;
        }
        for stream in &mut self.vertices {
            if stream.name == id {
                stream.name = NO_NAME;
            }
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn delete_buffer(s: &mut State, id: usize) {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return;
    }
    if id == 0 || named::own(id) || s[PLAN] == 0 {
        return;
    }
    if read_by_queued(s, id) {
        drain(s);
    }
    let e = &mut *(s[PLAN] as *mut Encoder);
    // The JS namespace only removes materialized objects. A reserved
    // glGenBuffers name is still occupied until its first bind.
    if e.stores[id].usage <= RESERVED {
        return;
    }
    invalidate_peers(s, id);
    e.reads.renew(id as u32);
    if e.pending == id as u32 {
        e.bytes = 0;
    }
    debug::forget(s, 0x82e0, id as u32);
    release(e, id);
    if e.buffers[id] != 0 {
        // Already encoded commands still own the old GPUBuffer until submit.
        emit(44, core::ptr::null(), id as u32, 0);
        e.invalidate(id as u32);
    }
    e.buffers[id] = 0;
    e.logical[id] = 0;
    e.stores[id] = Store::default();
    e.free = e.free.min(id as u32);
    e.written(id);
    for (_, _, at) in bindings() {
        if s[at] == id as u32 {
            s[at] = 0;
        }
    }
    for point in &mut e.indexed_points {
        if point[0] == id as u32 {
            *point = [0; 3];
        }
    }
    if let Some(objects) = e.feedback.objects() {
        for object in objects {
            for point in &mut object.points {
                if point[0] == id as u32 {
                    *point = [0; 3];
                }
            }
        }
    }
    vao::detach(s, id as u32);
    for k in 0..32 {
        let at = ARRAYS + 8 * k;
        if s[at] == id as u32 {
            s[at] = 0;
        }
    }
}

pub(crate) unsafe fn vertex_buffer(s: &mut State, id: usize) -> bool {
    if id == 0 {
        return true;
    }
    let Some(e) = access(s) else {
        return false;
    };
    if named::own(id) || e.stores[id].usage == 0 {
        return false;
    }
    if e.stores[id].usage == RESERVED {
        e.stores[id].usage = STATIC_DRAW;
        texture::mark_group_used(s);
    }
    true
}

unsafe fn bound(s: &mut State, target: u32) -> Option<usize> {
    let Some(slot) = binding(target) else {
        fail(s, 0x500);
        return None;
    };
    let id = s[slot] as usize;
    if id == 0 || named::own(id)
        || (s[PLAN] != 0 && (&*(s[PLAN] as *const Encoder)).stores[id].usage <= RESERVED)
    {
        fail(s, 0x502);
        return None;
    }
    Some(id)
}

#[no_mangle]
pub unsafe extern "C" fn buffer_info(s: &mut State, target: u32, key: u32, pointer: bool) -> bool {
    let Some(id) = bound(s, target) else {
        return false;
    };
    let Some(e) = access(s) else {
        return false;
    };
    let mut origin = 0;
    let v = match (pointer, key) {
        (false, 0x8764) => e.logical[id],
        (false, 0x8765) => e.stores[id].usage as u32,
        _ => match e.stores[id].parameter(key, pointer) {
            Some(v) => {
                if pointer { origin = e.stores[id].mapping().origin; }
                v
            }
            None => {
                fail(s, 0x500);
                return false;
            }
        },
    };
    s[6104] = v;
    s[FAR] = origin;
    true
}

// Only the initialized prefix may be read. Fill gaps lazily when an orphaned
// store is written out of order. Never expose stale bytes from Cellar.
unsafe fn materialize(e: &mut BufferObjects, id: usize, end: u32, skip: u32) -> Option<u32> {
    let o = &mut e.stores[id];
    if end > e.buffers[id] {
        return None;
    }
    if o.at == 0 {
        let at = emit(38, core::ptr::null(), e.buffers[id], 0);
        if at == 0 || at & 3 != 0 {
            return None;
        }
        o.at = at;
        o.capacity = e.buffers[id];
        e.allocated += o.capacity;
    }
    if o.ready < end {
        let fill = skip.min(end);
        if o.ready < fill {
            core::ptr::write_bytes((o.at + o.ready) as *mut u8, 0, (fill - o.ready) as usize);
        }
        o.ready = end;
    }
    Some(o.at)
}

// Internal reply to the recording context. An array element may need
// these bytes inside Begin/End, where public buffer queries are forbidden.
// Neither the active binding nor the scratch binding may change here.
#[no_mangle]
pub unsafe extern "C" fn buffer_store(s: &mut State, id: usize) -> u32 {
    if id == 0 || named::own(id) || s[PLAN] == 0 {
        return 0;
    }
    let e = &*(s[PLAN] as *const Encoder);
    // A question of the other side is put to this one too, which has nothing to answer.
    if e.stores[id].usage <= RESERVED || e.stores[id].exclusive() || e.stores[id].away() {
        return 0;
    }
    let length = e.logical[id];
    let address = read_element(s, id, 0, length);
    s[read_state::RESULT] = length;
    address
}

#[no_mangle]
pub unsafe extern "C" fn read_buffer(s: &mut State, target: u32, offset: u32, len: u32) -> u32 {
    let Some(id) = bound(s, target) else {
        return 0;
    };
    if access(s).is_none() || !readable(s, id, offset, len) {
        return 0;
    }
    mapped::refresh_all(s);
    s[read_state::RESULT]=id as u32;
    s[read_state::RESULT+1]=store_length(s,id).unwrap_or(0);
    // Its bytes came with the question, for this call alone.
    if (&*(s[PLAN] as *const Encoder)).stores[id].away() { return s.as_ptr() as u32; }
    bytes_at(s, id, offset, len)
}

/// Whether what a buffer holds was written by the device and is not here.
pub(crate) unsafe fn only_on_device(s: &State, id: usize) -> bool {
    !named::own(id) && (s[PLAN] as *const Encoder).as_ref().is_some_and(|e| e.stores[id].flags & DEVICE_NEWER != 0)
}

pub(crate) unsafe fn read_store(s: &mut State, id: usize, offset: u32, len: u32) -> u32 {
    if named::own(id) {
        return 0;
    }
    if access(s).is_none() {
        return 0;
    }
    read_element(s, id, offset, len)
}

unsafe fn readable(s: &mut State, id: usize, offset: u32, len: u32) -> bool {
    if named::own(id) || s[PLAN] == 0 {
        fail(s, 0x502);
        return false;
    }
    let e = &*(s[PLAN] as *const Encoder);
    if offset.checked_add(len).is_none_or(|v| v > e.logical[id]) {
        fail(s, 0x501);
        return false;
    }
    if e.stores[id].exclusive() {
        fail(s, 0x502);
        return false;
    }
    true
}

// glArrayElement may dereference a buffer inside Begin/End. Explicit
// readback calls still pass through access(), including the Begin guard.
pub(crate) unsafe fn read_element(s: &mut State, id: usize, offset: u32, len: u32) -> u32 {
    if !readable(s, id, offset, len) {
        return 0;
    }
    let e = &*(s[PLAN] as *const Encoder);
    if e.stores[id].map != 0 {
        mapped::refresh(s, id);
    }
    bytes_at(s, id, offset, len)
}

pub(crate) unsafe fn command_range(s: &mut State, id: usize, offset: u32, length: u32) -> bool {
    let Some(e) = access(s) else {
        return false;
    };
    if id == 0
        || named::own(id)
        || e.stores[id].exclusive()
        || (length != 0 && offset.checked_add(length).is_none_or(|v| v > e.logical[id]))
    {
        fail(s, 0x502);
        return false;
    }
    true
}

pub(crate) unsafe fn read_current(s: &mut State, id: usize, offset: u32, len: u32) -> u32 {
    let Some(e) = access(s) else {
        return 0;
    };
    if named::own(id) || offset.checked_add(len).is_none_or(|v| v > e.logical[id]) {
        fail(s, 0x501);
        return 0;
    }
    bytes_at(s, id, offset, len)
}

// The caller validated the store and range before refreshing its mapping.
unsafe fn bytes_at(s: &mut State, id: usize, offset: u32, len: u32) -> u32 {
    let e = &mut *(s[PLAN] as *mut Encoder);
    if len == 0 {
        return s.as_ptr() as u32;
    }
    if e.stores[id].away() && !e.stores[id].blank() {
        // Not asked for before the call (`stores_asked`).
        fail(s, 0x505);
        return 0;
    }
    let Some(at) = materialize(e, id, offset + len, u32::MAX) else {
        fail(s, 0x505);
        return 0;
    };
    at + offset
}

#[no_mangle]
pub unsafe extern "C" fn store(
    e: &mut Encoder,
    id: usize,
    data: *const u32,
    n: usize,
    sub: bool,
    origin: u32,
) -> bool {
    if n < 4 || id == 0 || named::own(id) {
        return false;
    }
    let words = core::slice::from_raw_parts(data, n);
    let size = words[1 + sub as usize];
    let offset = if sub { words[1] } else { 0 };
    let address = words[2 + sub as usize];
    let Some(end) = offset.checked_add(size) else {
        return false;
    };
    let Some(padded) = end.checked_add(3).map(|v| v & !3) else {
        return false;
    };
    let name = id as u32;
    if !sub {
        e.pixels.invalidate(id);
        e.reads.renew(name);
        if e.pending == name {
            e.bytes = 0;
        }
        let needed = padded.max(4);
        if e.buffers[id] != needed {
            // Retain CPU storage across small changes to a dynamic buffer.
            // Keep the GL limit and native buffer sized to the new request.
            // So across an orphaning, which is the same store for its next bytes.
            const MAX_SLACK: u32 = 256 * 1024;
            let cap = e.stores[id].capacity;
            if cap >= needed && cap - needed <= MAX_SLACK {
                let slack = e.slack - (cap - e.buffers[id]) + (cap - needed);
                if slack <= MAX_SLACK {
                    mapped::detach(e, id);
                    e.slack = slack;
                } else {
                    release(e, id);
                }
            } else {
                release(e, id);
            }
        }
        // One never written was never made (`storeOf`): nothing of it waits.
        let made = e.stores[id].ready != 0 && !e.submitted;
        e.logical[id] = size;
        e.written(id);
        e.stores[id].ready = 0;
        e.stores[id].usage = words[3] as u16;
        // What the device may write it may write in the new store too.
        let asked = e.stores[id].flags & away::ASKED;
        let device = if e.models { e.stores[id].flags & DEVICE_NEWER } else { 0 };
        e.stores[id].flags = mapped::MUTABLE | device;
        e.defined(id, asked);
        if address == 0 || !e.submitted || e.buffers[id] != needed {
            let packet = [name, needed, (address != 0 && size == needed) as u32];
            let old = if made { e.buffers[id] } else { 0 };
            emit(30, packet.as_ptr(), 0, 0);
            e.buffers[id] = needed;
            e.invalidate(name);
            waits(e, old);
        }
    }
    if end > e.logical[id] {
        return false;
    }
    if size == 0 || (!sub && address == 0) {
        return true;
    }
    let inline = (n - 4) >= ((size + 3) / 4) as usize;
    if !inline && (address == 0 || address.checked_add(size - 1).is_none()) {
        return false;
    }
    if e.given(id, [if inline { 0 } else { address }, origin], size) {
        return true;
    }
    let ready = e.stores[id].ready;
    let Some(base) = materialize(e, id, padded, offset) else {
        return false;
    };
    let dst = base + offset;
    if inline {
        core::ptr::copy_nonoverlapping(data.add(4).cast::<u8>(), dst as *mut u8, size as usize);
    } else {
        read_guest(origin, address, size, dst);
    }
    if ready < padded {
        let from = end.max(ready);
        core::ptr::write_bytes((base + from) as *mut u8, 0, (padded - from) as usize);
    }
    if sub {
        publish(e, id, offset, end);
        mapped::mirror_write(&e.stores[id], offset, end);
    } else {
        let packet = [name, 0, base, padded];
        emit(31, packet.as_ptr(), 0, 0);
    }
    true
}

// A CPU mirror that predates a shader write cannot supply neighbouring
// bytes when aligning an upload. Pass the exact interval to the GPU instead.
// Ordinary buffers keep the existing coalesced upload path.
unsafe fn publish(e: &mut Encoder, id: usize, offset: u32, end: u32) {
    e.written(id);
    if e.models { return; }
    if e.stores[id].flags & DEVICE_NEWER != 0 {
        if offset == 0 && end == e.logical[id] {
            e.stores[id].flags &= !DEVICE_NEWER;
        } else {
            changed_on_device(e, id);
            if (offset | end) & 3 != 0 {
                e.commit();
                let packet = [id as u32, offset, end - offset, 0, e.stores[id].at + offset];
                emit(95, packet.as_ptr(), 5, 0);
                return;
            }
        }
    }
    dirty(e, id as u32, offset & !3, (end + 3) & !3);
}

unsafe fn dirty(e: &mut Encoder, name: u32, start: u32, padded: u32) {
    e.written(name as usize);
    // Disjoint ranges must not upload the gap. Overlapping and adjacent
    // writes can share one packet, including an unaligned first/last word.
    if e.bytes != 0 && (e.pending != name || start > e.start + e.bytes || padded < e.start) {
        e.commit();
    }
    if e.bytes == 0 {
        e.pending = name;
        e.start = start;
        e.bytes = padded - start;
    } else {
        let last = (e.start + e.bytes).max(padded);
        e.start = e.start.min(start);
        e.bytes = last - e.start;
    }
}

// The direct adapter dispatches the same target-based ABI as the guest.
// Keep the temporary binding inside Rust and restore it even for failed calls.
#[no_mangle]
pub unsafe extern "C" fn named_target(s: &mut State, id: usize) -> u32 {
    if is_buffer(s, id) == 0 {
        fail(s, 0x502);
        return 0;
    }
    s[PLAN + 3] = s[PLAN + 2];
    s[PLAN + 2] = id as u32;
    0x8f37
}
#[no_mangle]
pub extern "C" fn named_done(s: &mut State) {
    s[PLAN + 2] = s[PLAN + 3];
}

unsafe fn resolve(s: &mut State, which: u32, named: bool) -> Option<usize> {
    if !named {
        return bound(s, which);
    }
    if is_buffer(s, which as usize) == 0 {
        fail(s, 0x502);
        return None;
    }
    Some(which as usize)
}

// Submit earlier uses of the destination before a queue write of any of it. BufferData
// can orphan a GPU buffer, but a sub-range update must keep its neighbours.
pub(super) unsafe fn before_update(s: &mut State, id: usize) {
    reads::before_write(s, id, 0, u32::MAX);
}

/// Bytes of a store as they are here, where all of them are.
pub(crate) unsafe fn held(s: &State, id: usize, offset: u32, length: u32) -> Option<u32> {
    let e = (s[PLAN] as *const Encoder).as_ref()?;
    let o = &e.stores[id];
    (o.at != 0 && o.flags & DEVICE_NEWER == 0 && !o.away() && offset.checked_add(length)? <= o.ready)
        .then(|| o.at + offset)
}

#[no_mangle]
pub unsafe extern "C" fn copy_buffer(
    s: &mut State,
    read: u32,
    write: u32,
    from: u32,
    to: u32,
    size: u32,
    named: bool,
) {
    if s[immediate::ACTIVE] != 0 || s[PLAN] == 0 {
        fail(s, 0x502);
        return;
    }
    let Some(src) = resolve(s, read, named) else {
        return;
    };
    let Some(dst) = resolve(s, write, named) else {
        return;
    };
    let e = &*(s[PLAN] as *const Encoder);
    if from.checked_add(size).is_none_or(|v| v > e.logical[src])
        || to.checked_add(size).is_none_or(|v| v > e.logical[dst])
        || (src == dst && from < to + size && to < from + size)
    {
        fail(s, 0x501);
        return;
    }
    if e.stores[src].exclusive() || e.stores[dst].exclusive() {
        fail(s, 0x502);
        return;
    }
    mapped::refresh_all(s);
    if size == 0 {
        return;
    }
    before_update(s, dst);
    let e = &mut *(s[PLAN] as *mut Encoder);
    if e.stores[src].away() || e.stores[dst].away() {
        e.leave(dst);
        return;
    }
    if e.stores[src].flags & DEVICE_NEWER != 0 {
        // Device-to-device copies preserve the source bytes without forcing
        // a readback. The next CPU read of the destination must synchronize.
        e.commit();
        changed_on_device(e, dst);
        let packet = [dst as u32, to, size, src as u32, from];
        emit(95, packet.as_ptr(), 5, 0);
        return;
    }
    let Some(a) = materialize(e, src, from + size, u32::MAX) else {
        fail(s, 0x505);
        return;
    };
    let end = (to + size + 3) & !3;
    let Some(b) = materialize(e, dst, end, u32::MAX) else {
        fail(s, 0x505);
        return;
    };
    core::ptr::copy_nonoverlapping((a + from) as *const u8, (b + to) as *mut u8, size as usize);
    publish(e, dst, to, to + size);
    mapped::mirror_write(&e.stores[dst], to, to + size);
}

// Query writes may be unaligned and may target immutable storage. Preserve
// neighbouring bytes in the aligned upload and update persistent mappings.
pub(crate) unsafe fn query_range(s: &mut State, id: usize, offset: i32, size: u32) -> bool {
    if is_buffer(s, id) == 0 {
        fail(s, 0x502);
    } else if offset < 0 {
        fail(s, 0x501);
    } else if offset as u32 + size > (&*(s[PLAN] as *const Encoder)).logical[id] {
        fail(s, 0x502);
    } else {
        return true;
    }
    false
}

pub(crate) unsafe fn write_query(s: &mut State, id: usize, offset: u32, bytes: &[u8]) {
    mapped::refresh(s, id);
    before_update(s, id);
    let e = &mut *(s[PLAN] as *mut Encoder);
    if e.given(id, [0; 2], 0) { return; }
    let stop = offset + bytes.len() as u32;
    let end = (stop + 3) & !3;
    let Some(at) = materialize(e, id, end, u32::MAX) else {
        fail(s, 0x505);
        return;
    };
    core::ptr::copy_nonoverlapping(bytes.as_ptr(), (at + offset) as *mut u8, bytes.len());
    publish(e, id, offset, stop);
    mapped::mirror_write(&e.stores[id], offset, stop);
}

// Keep the current transform feedback object’s indexed points in
// indexed_points for BindBuffer{,s}Base/Range. The general binding is context state.
const FEEDBACK_LIMIT: usize = 4096;
const FEEDBACK_RESERVED: u8 = 1;
const FEEDBACK_LIVE: u8 = 2;
const FEEDBACK_TARGET: &IndexedTarget = {
    let mut i = 0;
    while INDEXED[i].target != 0x8c8e { i += 1; }
    &INDEXED[i]
};
type FeedbackTable = [FeedbackObject; FEEDBACK_LIMIT];

#[derive(Clone, Copy, Default)]
struct Session {
    active: bool,
    paused: bool,
    primitive: u8,
    capacity: u32,
    vertices: u32,
    // Preserve the last completed count while a new capture is in progress.
    completed: Option<u32>,
    // Whether the device alone knows how many, of this capture and of the completed one: what is
    // here is then the most there may be.
    counted: bool,
    completed_counted: bool,
}

impl Session {
    fn running(self) -> bool { self.active && !self.paused }

    fn query(self, key: u32) -> i32 {
        if key == 0x8e23 { self.paused as i32 } else { self.active as i32 }
    }
}

fn current_session(s: &State) -> Session {
    unsafe { (s[PLAN] as *const Encoder).as_ref().map_or_else(Session::default, |e| e.feedback.session) }
}

pub(crate) fn feedback_running(s: &State) -> bool {
    current_session(s).running()
}

pub(crate) fn feedback_accepts(s: &State, mode: u32) -> bool {
    let session = current_session(s);
    // What is captured after a geometry or a tessellation shader is what that makes.
    let mode = glsl::makes(s).unwrap_or(mode);
    !session.running() || matches!((session.primitive, mode), (0, 0) | (1, 1..=3) | (4, 4..=6))
}

#[derive(Default)]
struct FeedbackObject {
    session: Session,
    status: u8,
    points: [[u32; 3]; FEEDBACK_TARGET.count],
}

#[derive(Default)]
pub(super) struct Feedback {
    session: Session,
    /// A draw of what was captured, in its mode, and the object the device counted that of.
    replay: bool,
    recalled: Option<(u32, u32)>,
    table: u32,
    current: usize,
    phase: Phase,
    /// The bytes of each buffer its passes have, and a geometry shader's.
    scratch: [u32; 20],
    /// The tessellator's room in points and indices, none before the first patch.
    tessellated: [u32; 2],
}

/// What a draw does while vertices are captured: both, or one of the two, where the order of its
/// vertices is not the same for both.
#[derive(Clone, Copy, Default, PartialEq)]
pub(crate) enum Phase { #[default] Both, Captured, Drawn }

impl Feedback {
    unsafe fn session_of(&self, id: usize) -> Session {
        if self.current == id { self.session }
        else { (*(self.table as *const FeedbackTable))[id].session }
    }

    unsafe fn objects(&mut self) -> Option<&mut FeedbackTable> {
        (self.table as *mut FeedbackTable).as_mut()
    }

    unsafe fn live(&self, id: usize) -> bool {
        id == 0 || (id < FEEDBACK_LIMIT && self.table != 0
            && (*(self.table as *const FeedbackTable))[id].status == FEEDBACK_LIVE)
    }
}

impl Encoder {
    unsafe fn feedback_points(&mut self, id: usize) -> &mut [[u32; 3]] {
        if id == self.feedback.current {
            let row = FEEDBACK_TARGET;
            &mut self.indexed_points[row.first..row.first + row.count]
        } else {
            &mut self.feedback.objects().unwrap()[id].points
        }
    }

    unsafe fn select_feedback(&mut self, id: usize) {
        let old = self.feedback.current;
        if old == id {
            return;
        }
        let row = FEEDBACK_TARGET;
        let points = &mut self.indexed_points[row.first..row.first + row.count];
        let session = self.feedback.session;
        let objects = self.feedback.objects().unwrap();
        objects[old].session = session;
        objects[old].points.copy_from_slice(points);
        points.copy_from_slice(&objects[id].points);
        self.feedback.session = objects[id].session;
        self.feedback.current = id;
    }
}

#[no_mangle]
pub unsafe extern "C" fn begin_feedback(s: &mut State, primitive: u32) {
    let layout = glsl::feedback_strides(s);
    let Some(e) = access(s) else { return };
    if !matches!(primitive, 0 | 1 | 4) {
        fail(s, 0x500);
        return;
    }
    let row = FEEDBACK_TARGET;
    let points = &e.indexed_points[row.first..row.first + row.count];
    let Some(strides) = layout.filter(|strides| !e.feedback.session.active &&
        strides.iter().zip(points).all(|(&stride, point)| stride == 0 || point[0] != 0))
    else {
        fail(s, 0x502);
        return;
    };
    // Strides are bytes. Stream output stops at the first full destination
    // and never splits a primitive, even with separate attributes.
    let mut capacity = 0;
    if strides[0] != 0 {
        capacity = u32::MAX;
        for (&stride, &[name, _, size]) in strides.iter().zip(points) {
            if stride != 0 {
                let bytes = if size == 0 { e.logical[name as usize] } else { size };
                capacity = capacity.min(bytes / stride);
            }
        }
        let width = primitive_width(primitive);
        capacity -= capacity % width;
    }
    e.feedback.session = Session {
        active: true, primitive: primitive as u8, capacity,
        completed: e.feedback.session.completed,
        completed_counted: e.feedback.session.completed_counted, ..Session::default()
    };
    for k in 0..row.count {
        if strides[k] != 0 { e.leave(e.indexed_points[row.first + k][0] as usize); }
    }
}

#[no_mangle]
pub unsafe extern "C" fn pause_feedback(s: &mut State, pause: bool) {
    let Some(e) = access(s) else { return };
    let session = &mut e.feedback.session;
    if !session.active || session.paused == pause {
        fail(s, 0x502);
        return;
    }
    session.paused = pause;
}

#[no_mangle]
pub unsafe extern "C" fn end_feedback(s: &mut State) {
    let Some(e) = access(s) else { return };
    if !e.feedback.session.active {
        fail(s, 0x502);
        return;
    }
    let Session { counted, capacity, vertices, .. } = e.feedback.session;
    e.feedback.session = Session {
        completed: Some(if counted { capacity } else { vertices }),
        completed_counted: counted, ..Session::default()
    };
}

fn primitive_width(mode: u32) -> u32 {
    match mode { 0 => 1, 1 => 2, _ => 3 }
}

/// Takes room for a draw's vertices, whole primitives each: how many were there before, and how many
/// of these there is room for. Before rasterizer discard and clipping.
pub(crate) unsafe fn take_feedback(s: &State, vertices: u64) -> Option<(u32, u32)> {
    let session = &mut (*(s[PLAN] as *mut Encoder)).feedback.session;
    if !session.running() { return None; }
    let width = primitive_width(session.primitive as u32);
    let before = session.vertices;
    let room = (session.capacity - before) as u64;
    session.vertices += (vertices.min(room) as u32) / width * width;
    Some((before, session.vertices - before))
}

/// Captures there may be, each counted in a word of its own.
pub(crate) const CAPTURES: usize = FEEDBACK_LIMIT;

/// The capture under way is one the device counts: its object, whether nothing was counted of it
/// before, and the vertices it has room for.
pub(crate) unsafe fn count_on_device(s: &State) -> (u32, bool, u32) {
    let feedback = &mut (*(s[PLAN] as *mut Encoder)).feedback;
    let first = !core::mem::replace(&mut feedback.session.counted, true);
    (feedback.current as u32, first, feedback.session.capacity)
}

/// Of a draw of what the device counted: the object and the mode.
pub(crate) unsafe fn recalled(s: &State) -> Option<(u32, u32)> {
    (s[PLAN] as *const Encoder).as_ref()?.feedback.recalled
}

/// The primitives so many captured vertices make.
pub(crate) fn feedback_primitives(s: &State, vertices: u32) -> u32 {
    vertices / primitive_width(current_session(s).primitive as u32)
}

pub(crate) fn feedback_phase(s: &State) -> Phase {
    unsafe { (s[PLAN] as *const Encoder).as_ref().map_or(Phase::Both, |e| e.feedback.phase) }
}

pub(crate) unsafe fn set_phase(s: &State, phase: Phase) {
    (*(s[PLAN] as *mut Encoder)).feedback.phase = phase;
}

pub(crate) unsafe fn tessellated<'a>(s: &State) -> &'a mut [u32; 2] {
    let room = &mut (*(s[PLAN] as *mut Encoder)).feedback.tessellated;
    if room[0] == 0 { *room = glsl::first_room(); }
    room
}

/// Has a buffer of the passes hold so much at the least, by its place among them.
pub(crate) unsafe fn hold_scratch(s: &State, k: usize, bytes: u32) {
    let held = &mut (*(s[PLAN] as *mut Encoder)).feedback.scratch[k];
    if *held < bytes {
        *held = bytes.next_power_of_two();
        emit(30, [glsl::SCRATCH + k as u32, *held].as_ptr(), 2, 0);
    }
}

pub(crate) unsafe fn replaying(s: &State) -> bool {
    s[PLAN] != 0 && (*(s[PLAN] as *const Encoder)).feedback.replay
}

#[no_mangle]
pub unsafe extern "C" fn draw_feedback(
    s: &mut State, mode: u32, id: usize, stream: u32, instances: i32,
) -> bool {
    if listed::keep_words(s, Listed::Feedback, &[mode, id as u32, stream, instances as u32]) { return true; }
    if s[read_state::CORE] != 0 {
        if matches!(mode, 7..=9) { return fail(s, 0x500); }
        if vao::query(s, 0x85b5) == Some(0) { return fail(s, 0x502); }
    }
    if mode > PATCHES { return fail(s, 0x500); }
    let Some(e) = access(s) else { return true };
    if stream >= 4 || !e.feedback.live(id) { return fail(s, 0x501); }
    let session = e.feedback.session_of(id);
    let Some(vertices) = session.completed else {
        return fail(s, 0x502);
    };
    let counted = session.completed_counted && stream == 0;
    // Only the count comes from the capture. Use the current VAO from
    // vertex zero, including ordinary draw validation for empty streams.
    let count = if stream == 0 { vertices as i32 } else { 0 };
    e.feedback.replay = true;
    e.feedback.recalled = counted.then_some((id as u32, mode));
    let ok = instances::now(s, false, &[mode, count as u32, 0, 0], instances, 0, 0, 0, 0);
    let feedback = &mut (*(s[PLAN] as *mut Encoder)).feedback;
    (feedback.replay, feedback.recalled) = (false, None);
    ok
}

#[no_mangle]
pub unsafe extern "C" fn gen_feedback(s: &mut State, count: i32, out: *mut u32, create: bool) -> bool {
    let Some(e) = access(s) else { return false };
    if count == 0 { return true; }
    if count < 0 || count as usize >= FEEDBACK_LIMIT {
        fail(s, if count < 0 { 0x501 } else { 0x505 });
        return false;
    }
    let objects = if let Some(objects) = e.feedback.objects() {
        objects
    } else {
        let table = vao::zeroed::<FeedbackTable>(s);
        if table == 0 { return false; }
        let e = &mut *(s[PLAN] as *mut Encoder);
        e.feedback.table = table;
        e.feedback.objects().unwrap()
    };
    let mut found = 0;
    for (id, object) in objects.iter().enumerate().skip(1) {
        if object.status == 0 {
            out.add(found).write(id as u32);
            found += 1;
            if found == count as usize { break; }
        }
    }
    if found < count as usize {
        glsl::refuse("transform feedback objects past 4095 at once");
        fail(s, 0x505);
        return false;
    }
    for k in 0..found {
        objects[*out.add(k) as usize].status = if create { FEEDBACK_LIVE } else { FEEDBACK_RESERVED };
    }
    true
}

#[no_mangle]
pub unsafe extern "C" fn is_feedback(s: &mut State, id: usize) -> bool {
    access(s).is_some_and(|e| id != 0 && e.feedback.live(id))
}

#[no_mangle]
pub unsafe extern "C" fn bind_feedback(s: &mut State, target: u32, id: usize) {
    let Some(e) = access(s) else { return };
    if target != 0x8e22 {
        fail(s, 0x500);
        return;
    }
    if e.feedback.session.running() {
        fail(s, 0x502);
        return;
    }
    if id != 0 {
        let Some(object) = e.feedback.objects().and_then(|t| t.get_mut(id))
            .filter(|o| o.status != 0) else {
            fail(s, 0x502);
            return;
        };
        object.status = FEEDBACK_LIVE;
    }
    e.select_feedback(id);
}

#[no_mangle]
pub unsafe extern "C" fn delete_feedback(s: &mut State, ids: *const u32, n: usize) {
    let Some(e) = access(s) else { return };
    // Reject the whole list before deleting even its first inactive name.
    if (0..n).any(|k| {
        let id = *ids.add(k) as usize;
        e.feedback.live(id) && e.feedback.session_of(id).active
    }) {
        fail(s, 0x502);
        return;
    }
    if e.feedback.table == 0 { return; }
    for k in 0..n {
        let id = *ids.add(k) as usize;
        if id == 0 || id >= FEEDBACK_LIMIT { continue; }
        if e.feedback.current == id {
            e.select_feedback(0);
        }
        e.feedback.objects().unwrap()[id] = FeedbackObject::default();
    }
}

#[no_mangle]
pub unsafe extern "C" fn feedback_buffer(
    s: &mut State, id: usize, index: usize, name: usize, offset: i32, size: i32, range: bool,
) {
    let Some(e) = access(s) else { return };
    if !e.feedback.live(id) || e.feedback.session_of(id).active {
        fail(s, 0x502);
        return;
    }
    let row = FEEDBACK_TARGET;
    if index >= row.count || named::own(name) || (name != 0 && e.stores[name].usage <= RESERVED) {
        fail(s, 0x501);
        return;
    }
    let Some(point) = row.point(name as u32, offset, size, range) else {
        fail(s, 0x501);
        return;
    };
    e.feedback_points(id)[index] = point;
}

#[no_mangle]
pub unsafe extern "C" fn read_feedback(
    s: &mut State, id: usize, key: u32, index: usize, kind: u32,
) -> i32 {
    let Some(e) = access(s) else { return -1 };
    if !e.feedback.live(id) {
        fail(s, 0x502);
        return -1;
    }
    if kind == 0 && matches!(key, 0x8e23 | 0x8e24) {
        return e.feedback.session_of(id).query(key);
    }
    let row = FEEDBACK_TARGET;
    let Some(field) = row.queries.iter().position(|&q| q == key)
        .filter(|&f| kind == if f == 0 { 1 } else { 2 }) else {
        fail(s, 0x500);
        return -1;
    };
    if index >= row.count {
        fail(s, 0x501);
        return -1;
    }
    e.feedback_points(id)[index][field] as i32
}
