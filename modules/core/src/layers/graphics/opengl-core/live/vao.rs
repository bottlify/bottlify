/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Vertex array objects. The bound record lives inline so draws and classic
//! pointer changes never need a table lookup. Objects acquire backing storage
//! only on first use. Current generic values belong to the context.
use super::*;
use alloc::{boxed::Box, vec, vec::Vec};

const TABLE: usize = 5850;
const NAME: usize = 5851;
const CURRENT: usize = 5852;
const STACK: usize = 5853;
const DEPTH: usize = 5854;
const SEPARATE: usize = 5855;
pub const EDGE: usize = 5484;
pub const INDEX: usize = EDGE + 3;
pub const EXTRA: usize = INDEX + 4;
const LOCK: usize = EXTRA + 1;
const POINTS: usize = ARRAYS + 128;
pub const CURRENT_BASE: usize = WORDS + 65536;
const RESERVED: u32 = 1;
const LIVE: u32 = 2;
/// By the name, which glGenVertexArrays alone gives: 0, one of the two above, or where it is kept.
type Table = Vec<u32>;
type Values = [[f64; 4]; 16];

#[repr(C)]
pub(super) struct Image {
    arrays: [u32; 256],
    extra: [u32; 8],
    far: [u32; 2],
    element: u32,
    vertex: u32,
    generic: u32,
    separate: u32,
}
impl Image {
    pub(super) fn of(s: &State) -> Image {
        let mut image = Image { arrays: [0; 256], extra: [0; 8], far: [0; 2], element: 0, vertex: 0,
            generic: 0, separate: 0 };
        image.save(s);
        image
    }
    fn save(&mut self, s: &State) {
        self.arrays.copy_from_slice(&s[ARRAYS..ARRAYS + 256]);
        self.extra.copy_from_slice(&s[EDGE..EDGE + 8]);
        self.far.copy_from_slice(&s[EDGE_FAR..=INDEX_FAR]);
        self.element = s[ELEMENT];
        self.vertex = s[VERTEX_MASK];
        self.generic = s[GENERIC_MASK];
        self.separate = s[SEPARATE];
    }
    pub(super) fn restore(&self, s: &mut State) {
        s[ARRAYS..ARRAYS + 256].copy_from_slice(&self.arrays);
        s[EDGE..EDGE + 8].copy_from_slice(&self.extra);
        s[EDGE_FAR..=INDEX_FAR].copy_from_slice(&self.far);
        s[ELEMENT] = self.element;
        s[VERTEX_MASK] = self.vertex;
        s[GENERIC_MASK] = self.generic;
        s[SEPARATE] = self.separate;
    }
    fn detach(&mut self, id: u32) {
        if self.element == id {
            self.element = 0;
        }
        for k in [0, 3] {
            if self.extra[k] == id {
                self.extra[k] = 0;
            }
        }
        for item in self.arrays.chunks_exact_mut(8) {
            if item[0] == id {
                item[0] = 0;
                item[1] = 0;
            }
        }
    }
}
#[repr(C)]
struct Frame {
    image: Image,
    mask: u32,
    array: u32,
    client: u32,
    lock: [u32; 2],
    pixels: [u32; 16],
}
type Stack = [Frame; 16];

/// The arrays a draw reads, each of a binding of its own, and no buffer of indices.
pub(super) fn only(s: &mut State, vertex: u32, generic: u32) {
    s[VERTEX_MASK] = vertex;
    s[GENERIC_MASK] = generic;
    s[SEPARATE] = 0;
    s[ELEMENT] = 0;
}

pub fn init(s: &mut State) {
    s[ARRAYS..ARRAYS + 256].fill(0);
    s[EDGE..EDGE + 8].fill(0);
    s[EDGE_FAR..=INDEX_FAR].fill(0);
    s[INDEX + 3] = 0x1406;
    for k in [ELEMENT, VERTEX_MASK, GENERIC_MASK, SEPARATE] {
        s[k] = 0;
    }
    for i in 0..16 {
        let a = ARRAYS + 8 * i;
        let size = match i {
            2 | 4 => 3,
            5 => 1,
            _ => 4,
        };
        s[a + 2] = 4 * size;
        s[a + 3] = size;
        s[a + 4] = 0x1406;
        s[a + 5] = matches!(i, 2..=4) as u32;
        s[a + 128 + 2] = 16;
        s[a + 128 + 4] = i as u32;
    }
}
fn made_names(s: &State) -> &[u32] {
    unsafe { (s[TABLE] as *const Table).as_ref().map_or(&[], |names| names) }
}
fn enter(s: &mut State) -> bool {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return false;
    }
    true
}
pub(super) unsafe fn zeroed<T>(s: &mut State) -> u32 {
    let n = core::mem::size_of::<T>();
    let p = emit(38, core::ptr::null(), (n as u32 + 7) & !7, 0);
    if p == 0 {
        fail(s, 0x505);
    } else {
        (p as *mut u8).write_bytes(0, n);
    }
    p
}
pub(super) unsafe fn give(p: u32) {
    if p > LIVE {
        emit(39, core::ptr::null(), p, 0);
    }
}
#[no_mangle]
pub unsafe extern "C" fn gen_vaos(s: &mut State, count: i32, out: *mut u32, create: bool) -> bool {
    if !enter(s) {
        return false;
    }
    if count < 0 {
        fail(s, 0x501);
        return false;
    }
    if count == 0 {
        return true;
    }
    // The words for them (`bridge.mjs` MOST_NAMES).
    if count > 1 << 20 {
        fail(s, 0x505);
        return false;
    }
    if s[TABLE] == 0 {
        s[TABLE] = Box::into_raw(Box::new(vec![0])) as u32;
    }
    let names = &mut *(s[TABLE] as *mut Table);
    let mut next = 1;
    for k in 0..count as usize {
        while names.get(next).is_some_and(|&v| v != 0) { next += 1; }
        if next == names.len() { names.push(0); }
        names[next] = if create { LIVE } else { RESERVED };
        out.add(k).write(next as u32);
    }
    true
}
#[no_mangle]
pub unsafe extern "C" fn is_vao(s: &mut State, id: usize) -> u32 {
    (enter(s) && id > 0 && made_names(s).get(id).is_some_and(|&v| v >= LIVE)) as u32
}
#[no_mangle]
pub unsafe extern "C" fn bind_vao(s: &mut State, id: usize, named: bool) -> i32 {
    if !enter(s) {
        return -1;
    }
    let old = s[NAME] as usize;
    if old == id {
        return old as i32;
    }
    if id >= made_names(s).len() {
        fail(s, 0x502);
        return -1;
    }
    let names = &mut *(s[TABLE] as *mut Table);
    if id != 0 && names[id] < (if named { LIVE } else { RESERVED }) {
        fail(s, 0x502);
        return -1;
    }
    // Provision both sides before switching. Restoring after a named call
    // must not need any more allocations, even under memory pressure.
    if names[old] <= LIVE {
        let p = zeroed::<Image>(s);
        if p == 0 {
            return -1;
        }
        names[old] = p;
    }
    let fresh = names[id] <= LIVE;
    if fresh {
        let p = zeroed::<Image>(s);
        if p == 0 {
            return -1;
        }
        names[id] = p;
    }
    (*(names[old] as *mut Image)).save(s);
    if fresh {
        init(s);
    } else {
        (*(names[id] as *const Image)).restore(s);
    }
    s[NAME] = id as u32;
    old as i32
}
#[no_mangle]
pub unsafe extern "C" fn delete_vaos(s: &mut State, ids: *const u32, n: usize) {
    if !enter(s) || s[TABLE] == 0 {
        return;
    }
    for k in 0..n {
        let id = *ids.add(k) as usize;
        if id == 0 || id >= made_names(s).len() {
            continue;
        }
        if id == s[NAME] as usize && bind_vao(s, 0, false) < 0 {
            return;
        }
        let names = &mut *(s[TABLE] as *mut Table);
        give(names[id]);
        names[id] = 0;
    }
}
#[no_mangle]
pub unsafe extern "C" fn release_vaos(s: &mut State) {
    if s[TABLE] != 0 {
        for v in *Box::from_raw(s[TABLE] as *mut Table) {
            give(v);
        }
        s[TABLE] = 0;
    }
    for k in [CURRENT, STACK] {
        give(s[k]);
        s[k] = 0;
    }
}
pub unsafe fn detach(s: &mut State, id: u32) {
    // No saved image may retain a reference to a recycled buffer name.
    for k in [EDGE, INDEX] {
        if s[k] == id {
            s[k] = 0;
        }
    }
    if s[TABLE] != 0 {
        for &v in made_names(s) {
            if v > LIVE {
                (*(v as *mut Image)).detach(id);
            }
        }
    }
    if s[DEPTH] > 0 {
        let stack = &mut *(s[STACK] as *mut Stack);
        for f in &mut stack[..s[DEPTH] as usize] {
            if f.array == id {
                f.array = 0;
            }
            f.image.detach(id);
        }
    }
}
#[no_mangle]
pub unsafe extern "C" fn client_stack(s: &mut State, mask: u32, pop: bool) {
    if !enter(s) {
        return;
    }
    let n = s[DEPTH] as usize;
    if pop && n == 0 {
        fail(s, 0x504);
        return;
    }
    if !pop && n == 16 {
        fail(s, 0x503);
        return;
    }
    if s[STACK] == 0 {
        s[STACK] = zeroed::<Stack>(s);
        if s[STACK] == 0 {
            return;
        }
    }
    let f = &mut (*(s[STACK] as *mut Stack))[n - pop as usize];
    if !pop {
        f.mask = mask;
    }
    if f.mask & 2 != 0 {
        if pop {
            f.image.restore(s);
            s[ARRAY] = f.array;
            s[CLIENT] = f.client;
            s[LOCK..LOCK + 2].copy_from_slice(&f.lock);
        } else {
            f.image.save(s);
            f.array = s[ARRAY];
            f.client = s[CLIENT];
            f.lock.copy_from_slice(&s[LOCK..LOCK + 2]);
        }
    }
    if f.mask & 1 != 0 && s[buffer::PLAN] != 0 {
        buffer::pixels::client_settings(s, &mut f.pixels, pop);
    }
    s[DEPTH] = if pop { n - 1 } else { n + 1 } as u32;
}
pub(super) fn locked(s: &State) -> bool {
    s[LOCK + 1] != 0
}
#[no_mangle]
pub extern "C" fn lock_arrays(s: &mut State, first: i32, count: i32, unlock: bool) {
    if !enter(s) {
        return;
    }
    if !unlock && (first < 0 || count <= 0) {
        fail(s, 0x501);
        return;
    }
    if (s[LOCK + 1] != 0) != unlock {
        fail(s, 0x502);
        return;
    }
    s[LOCK] = first as u32;
    s[LOCK + 1] = count as u32;
}

// In each second-half row, words 0..4 describe binding i. Words 4..7
// describe attribute i's binding index, relative offset and format flags,
// and word 7 the origin of binding i's client pointer (`FAR`).
const LONG: u32 = 1;
const INT: u32 = 2;
fn sync(s: &mut State, i: usize) {
    let a = ARRAYS + 8 * i;
    let p = POINTS + 8 * i;
    let source = POINTS + 8 * s[p + 4] as usize;
    s[a] = s[source];
    // A legacy pointer can cover the entire unsigned guest address space.
    // Keep an overflowing offset outside the readable range.
    s[a + 1] = s[source + 1].saturating_add(s[p + 5]);
    s[a + 2] = s[source + 2];
    s[a + 7] = s[source + 3];
}
fn changed(s: &mut State, point: usize) {
    let mut bits = s[SEPARATE];
    while bits != 0 {
        let i = bits.trailing_zeros() as usize;
        if s[POINTS + 8 * i + 4] as usize == point {
            sync(s, i);
        }
        bits &= bits - 1;
    }
}
pub fn pointer(s: &mut State, i: usize) {
    let a = ARRAYS + 8 * i;
    let p = a + 128;
    s[a + 7] = s[p + 3];
    s[p + 4] = i as u32;
    s[p + 5] = 0;
    s[p + 6] = 0;
    s[SEPARATE] &= !(1 << i);
    s.copy_within(a..a + 3, p);
    if s[SEPARATE] != 0 {
        changed(s, i);
    }
}
fn valid(s: &mut State, i: usize, size: u32, ty: u32, kind: u32) -> bool {
    if i >= 16 || !(1..=4).contains(&size) {
        fail(s, 0x501);
        return false;
    }
    if !match kind {
        INT => matches!(ty, 0x1400..=0x1405),
        LONG => ty == 0x140a,
        _ => matches!(ty,0x1400..=0x1406|0x140a..=0x140c|0x8368|0x8d9f),
    } {
        fail(s, 0x500);
        return false;
    }
    if matches!(ty, 0x8368 | 0x8d9f) && size != 4 {
        fail(s, 0x502);
        return false;
    }
    true
}
#[no_mangle]
pub extern "C" fn attrib_pointer(
    s: &mut State,
    i: usize,
    size: u32,
    ty: u32,
    norm: u32,
    stride: u32,
    offset: u32,
    kind: u32,
) -> bool {
    if !enter(s) {
        return true;
    }
    if (stride as i32) < 0 {
        return fail(s, 0x501);
    }
    if valid(s, i, size, ty, kind) {
        array(
            s,
            i,
            size,
            ty,
            stride,
            offset,
            (norm != 0 && kind == 0) as u32,
        );
        s[POINTS + 8 * i + 6] = kind & INT;
    }
    true
}
#[no_mangle]
pub extern "C" fn attrib_format(
    s: &mut State,
    i: usize,
    size: u32,
    ty: u32,
    norm: u32,
    relative: u32,
    kind: u32,
) {
    if !enter(s) {
        return;
    }
    if relative > 2047 {
        fail(s, 0x501);
        return;
    }
    if !valid(s, i, size, ty, kind) {
        return;
    }
    let a = ARRAYS + 8 * i;
    let p = a + 128;
    if s[POINTS + 8 * s[p + 4] as usize + 1]
        .checked_add(relative)
        .is_none()
    {
        fail(s, 0x501);
        return;
    }
    s[a + 3] = size;
    s[a + 4] = ty;
    s[a + 5] = (kind == 0 && norm != 0) as u32;
    s[p + 5] = relative;
    s[p + 6] = kind;
    s[SEPARATE] |= 1 << i;
    sync(s, i);
}
#[no_mangle]
pub extern "C" fn attrib_binding(s: &mut State, i: usize, point: usize) {
    if !enter(s) {
        return;
    }
    if i >= 16
        || point >= 16
        || s[POINTS + 8 * point + 1]
            .checked_add(s[POINTS + 8 * i + 5])
            .is_none()
    {
        fail(s, 0x501);
        return;
    }
    s[POINTS + 8 * i + 4] = point as u32;
    s[SEPARATE] |= 1 << i;
    sync(s, i);
}
fn apply_point(s: &mut State, i: usize) {
    if s[POINTS + 8 * i + 4] == i as u32 {
        s[SEPARATE] |= 1 << i;
    }
    changed(s, i);
}
#[no_mangle]
pub extern "C" fn attrib_divisor(s: &mut State, i: usize, d: u32, binding: bool) {
    if !enter(s) {
        return;
    }
    if i >= 16 {
        fail(s, 0x501);
        return;
    }
    let p = POINTS + 8 * i;
    if binding {
        s[p + 3] = d;
        apply_point(s, i);
    } else {
        if s[p + 1].checked_add(s[p + 5]).is_none() {
            fail(s, 0x501);
            return;
        }
        s[p + 3] = d;
        s[p + 4] = i as u32;
        s[ARRAYS + 8 * i + 7] = d;
        changed(s, i);
    }
}
#[no_mangle]
pub unsafe extern "C" fn bind_vertex(s: &mut State, i: usize, id: u32, offset: i32, stride: u32) {
    if !enter(s) {
        return;
    }
    if i >= 16 || offset < 0 || stride > 2048 {
        fail(s, 0x501);
        return;
    }
    if !buffer::vertex_buffer(s, id as usize) {
        fail(s, 0x502);
        return;
    }
    let p = POINTS + 8 * i;
    s[p] = id;
    s[p + 1] = offset as u32;
    s[p + 7] = 0;
    s[p + 2] = stride;
    apply_point(s, i);
}
#[no_mangle]
pub unsafe extern "C" fn bind_vertices(s: &mut State, first: usize, n: usize, addr: u32) {
    if !enter(s) {
        return;
    }
    if first > 16 || n > 16 - first {
        fail(s, 0x502);
        return;
    }
    for k in 0..n {
        if addr == 0 {
            bind_vertex(s, first + k, 0, 0, 16);
        } else {
            let p = (addr as *const u32).add(k);
            bind_vertex(s, first + k, *p, *p.add(n) as i32, *p.add(2 * n));
        }
    }
}
#[no_mangle]
pub unsafe extern "C" fn vao_element(s: &mut State, id: usize, buffer: u32) {
    if !enter(s) {
        return;
    }
    if buffer != 0 && buffer::is_buffer(s, buffer as usize) == 0 {
        fail(s, 0x502);
        return;
    }
    let old = bind_vao(s, id, true);
    if old >= 0 {
        s[ELEMENT] = buffer;
        bind_vao(s, old as usize, false);
    }
}
pub fn enable(s: &mut State, i: usize, on: bool) -> bool {
    if i >= 16 {
        return fail(s, 0x501);
    }
    toggle(
        s,
        if matches!(i, 1 | 6 | 7) {
            GENERIC_MASK
        } else {
            VERTEX_MASK
        },
        1 << i,
        on,
    );
    true
}
#[no_mangle]
pub extern "C" fn extra_pointer(s: &mut State, index: bool, ty: u32, stride: i32, offset: u32) {
    if s[read_state::CORE] != 0 {
        fail(s, 0x502);
        return;
    }
    if !enter(s) {
        return;
    }
    if index && !matches!(ty, 0x1401 | 0x1402 | 0x1404 | 0x1406 | 0x140a) {
        fail(s, 0x500);
        return;
    }
    if stride < 0 {
        fail(s, 0x501);
        return;
    }
    let a = if index {
        s[INDEX + 3] = ty;
        INDEX
    } else {
        EDGE
    };
    s[a] = s[ARRAY];
    s[a + 1] = offset;
    s[a + 2] = stride as u32;
    s[if index { INDEX_FAR } else { EDGE_FAR }] = s[FAR];
}
pub fn query(s: &State, key: u32) -> Option<i32> {
    Some(match key {
        0x85b5 => s[NAME],
        0x8869 | 0x82da | 0xd3b => 16,
        0x82d9 => 2047,
        0x82e5 => 2048,
        0xbb1 => s[DEPTH],
        0x81a8 => s[LOCK],
        0x81a9 => s[LOCK + 1],
        0x8085 => s[INDEX + 3],
        0x8086 => s[INDEX + 2],
        0x808c => s[EDGE + 2],
        0x8899 => s[INDEX],
        0x845b => s[ARRAYS + 4 * 8 + 4],
        0x845a => s[ARRAYS + 4 * 8 + 3],
        0x845c => s[ARRAYS + 4 * 8 + 6],
        0x8454 => s[ARRAYS + 5 * 8 + 4],
        0x8455 => s[ARRAYS + 5 * 8 + 6],
        _ => return None,
    } as i32)
}
#[no_mangle]
pub unsafe extern "C" fn set_attrib(s: &mut State, i: usize, x: f64, y: f64, z: f64, w: f64) {
    let [[a, b], [c, d], [e, f], [g, h]] = [x, y, z, w].map(listed::halves);
    if listed::keep_words(s, Listed::Attribute, &[i as u32, a, b, c, d, e, f, g, h]) { return; }
    if i >= 16 {
        fail(s, 0x501);
        return;
    }
    if s[CURRENT] == 0 {
        s[CURRENT] = zeroed::<Values>(s);
        if s[CURRENT] == 0 {
            return;
        }
        for v in &mut *(s[CURRENT] as *mut Values) {
            v[3] = 1.;
        }
    }
    (*(s[CURRENT] as *mut Values))[i] = [x, y, z, w];
}
pub(super) unsafe fn server_values(s: &mut State, values: &mut Values, pop: bool) {
    if pop {
        // A different context may have supplied the generic current values.
        if s[CURRENT] == 0 && *values != [[0., 0., 0., 1.]; 16] {
            s[CURRENT] = zeroed::<Values>(s);
        }
        if s[CURRENT] != 0 {
            *(s[CURRENT] as *mut Values) = *values;
        }
    } else if s[CURRENT] != 0 {
        *values = *(s[CURRENT] as *const Values);
    } else {
        *values = [[0., 0., 0., 1.]; 16];
    }
}
unsafe fn current(s: &State, i: usize) -> f64 {
    if s[CURRENT] == 0 {
        if i % 4 == 3 {
            1.
        } else {
            0.
        }
    } else {
        (*(s[CURRENT] as *const Values))[i / 4][i % 4]
    }
}
pub unsafe fn word(s: &State, i: usize) -> u32 {
    (current(s, i) as f32).to_bits()
}
fn answer(s: &mut State, k: usize, v: f64) {
    let a = read_state::RESULT + 2 * k;
    let bits = v.to_bits();
    s[a] = bits as u32;
    s[a + 1] = (bits >> 32) as u32;
}
#[no_mangle]
pub unsafe extern "C" fn read_attrib(s: &mut State, i: usize, key: u32, mode: u32) -> usize {
    if !enter(s) {
        return 0;
    }
    if matches!(mode, 4..=6) {
        if matches!(key, 0xba2 | 0xc10 | 0xb70) {
            if i >= raster::VIEWPORTS {
                fail(s, 0x501);
                return 0;
            }
            let base = match key { 0xba2 => VIEW, 0xc10 => BOX, _ => raster::RANGE };
            let at = raster::slot(base, i);
            let count = if base == raster::RANGE { 2 } else { 4 };
            for k in 0..count {
                let v = if base == raster::RANGE {
                    matrix::double(&s[at..], k)
                } else {
                    raster::rectangle_value(s, base, i, k)
                };
                answer(s, k, match mode {
                    5 => (v != 0.) as u32 as f64,
                    6 => read_state::rounded(v),
                    _ => v,
                });
            }
            return count;
        }
        if key == 0xc23 {
            if i >= 4 {
                fail(s, 0x501);
                return 0;
            }
            let mask = raster::masks(s) >> (4 * i);
            for k in 0..4 {
                answer(s, k, ((mask >> k) & 1) as f64);
            }
            return 4;
        }
        if matches!(key, 0xbe2 | 0xc11) {
            let Some((at, bit)) = raster::indexed_cap(s, key, i as u32) else { return 0 };
            answer(s, 0, (s[at] & bit != 0) as u32 as f64);
            return 1;
        }
        let field = match key {
            0x8f4f => Some(0),
            0x82d7 => Some(1),
            0x82d8 => Some(2),
            0x82d6 => Some(3),
            _ => None,
        };
        let value = if let Some(field) = field {
            if i >= 16 {
                fail(s, 0x501);
                return 0;
            }
            s[ARRAYS + 128 + 8 * i + field]
        } else if matches!(key, 0x8009 | 0x883d | 0x80c8..=0x80cb) {
            if i >= 4 {
                fail(s, 0x501);
                return 0;
            }
            match key {
                0x8009 => equations(s, i).0,
                0x883d => equations(s, i).1,
                // GL orders each pair destination first.
                _ => slot_factors(s, i)[((key - 0x80c8) ^ 1) as usize],
            }
        } else if matches!(key, 0x91be | 0x91bf) {
            // MAX_COMPUTE_WORK_GROUP_COUNT and SIZE, indexed by X, Y, Z.
            if i >= 3 {
                fail(s, 0x501);
                return 0;
            }
            if key == 0x91be { 65535 } else { [256, 256, 64][i] }
        } else if matches!(key, 0x8f3a..=0x8f3e | 0x906e) {
            let Some(value) = texture::image_value(s, i, key) else { return 0 };
            value
        } else {
            let Some(value) = buffer::indexed_value(s, i, key) else { return 0 };
            value
        };
        answer(s, 0, if mode == 5 { (value != 0) as u32 } else { value } as f64);
        return 1;
    }
    if i >= 16 {
        fail(s, 0x501);
        return 0;
    }
    let a = ARRAYS + 8 * i;
    let p = a + 128;
    let value = match (mode, key) {
        (3, 0x8645) => {
            answer(s, 0, whole(s[client::record(i).1], s[a + 1]));
            return 1;
        }
        (0..=2, 0x8626) => {
            for k in 0..4 {
                let v = current(s, i * 4 + k);
                let u = if v.is_finite() {
                    (v % 4294967296.) as i64 as u32
                } else {
                    0
                };
                answer(
                    s,
                    k,
                    match mode {
                        1 => u as i32 as f64,
                        2 => u as f64,
                        _ => v,
                    },
                );
            }
            return 4;
        }
        (0..=2, 0x8622) => ((s[VERTEX_MASK] | s[GENERIC_MASK]) >> i) & 1,
        (0..=2, 0x8623) => s[a + 3],
        (0..=2, 0x8624) => s[a + 6],
        (0..=2, 0x8625) => s[a + 4],
        (0..=2, 0x886a) => s[a + 5],
        (0..=2, 0x889f) => s[a],
        (0..=2, 0x88fe) => s[a + 7],
        (0..=2, 0x88fd) => (s[p + 6] & INT != 0) as u32,
        (0..=2, 0x874e) => s[p + 6] & LONG,
        (0..=2, 0x82d4) => s[p + 4],
        (0..=2, 0x82d5) => s[p + 5],
        _ => {
            fail(s, 0x500);
            return 0;
        }
    };
    answer(s, 0, value as f64);
    1
}
#[no_mangle]
pub unsafe extern "C" fn read_vao(
    s: &mut State,
    id: usize,
    i: usize,
    key: u32,
    mode: u32,
) -> usize {
    if !enter(s) {
        return 0;
    }
    if !matches!(
        (mode, key),
        (0, 0x8895)
            | (
                1,
                0x8622..=0x8625 | 0x886a | 0x88fd | 0x88fe | 0x874e | 0x82d5
            )
            | (2, 0x82d7)
    ) {
        fail(s, 0x500);
        return 0;
    }
    let old = bind_vao(s, id, true);
    if old < 0 {
        return 0;
    }
    let n = if mode == 0 {
        answer(s, 0, s[ELEMENT] as f64);
        1
    } else {
        read_attrib(s, i, key, if mode == 2 { 4 } else { 0 })
    };
    bind_vao(s, old as usize, false);
    n
}
