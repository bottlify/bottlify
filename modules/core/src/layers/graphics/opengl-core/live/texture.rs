/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! GL names are arbitrary u32s. Units and the encoder use dense image slots.
//! The ninth word ends a binding key, leaving one word per slot for its name.
use super::*;
use crate::shader_language::wgsl::{Compared, Look, Turn};

pub const NAMES: usize = GROUPS + MAX_GROUPS * GROUP_WORDS;
const MAX: usize = 8191;
pub const CUBE: usize = MAX + 1; // independent name-zero cube map
pub const LINE: usize = CUBE + 1; // independent name-zero 1D texture
const CUBE_FLAGS: usize = generation::MASK + 1;
const COUNT: usize = NEXT_NAME; // live and reserved names reported by direct contexts
const LOW: usize = CUBE_FLAGS + 2;
const CORE: usize = LOW + 1;
pub const BOUND_GROUPS: usize = CORE + 1;
const PAGES: usize = BOUND_GROUPS + 1;
const PAGE: usize = 64;
const _: () = assert!(PAGES + CUBE / PAGE < assembly::WORDS_END);
const HELD: u32 = 1 << 27;
const RETAINED: usize = PAGES + CUBE / PAGE + 1;
const LINE_FLAGS: usize = RETAINED + 1;
// The fixed shader ABI has only two binding words per unit.
const LINES: usize = LINE_FLAGS + 2;
const VOLUME: usize = LINE + 1;
const BUFFER_DEFAULT: usize = VOLUME + 6; // after three volume targets and their proxies
const ROWS_PROXY: usize = BUFFER_DEFAULT + 5;
const VOLUMES: usize = HIGH_MATRICES + 512;
const VOLUME_FLAGS: usize = VOLUMES + 3 * 16;
pub const VOLUME_END: usize = VOLUME_FLAGS + 6;
const IMAGES: usize = LINES + 16;
pub const IMAGE_UNITS: usize = 8;
// Public name, level, layered, layer, access and format (READ_ONLY, R8).
const UNBOUND: [u32; 6] = [0, 0, 0, 0, 0x88b8, 0x8229];
const BUFFERS: usize = IMAGES + IMAGE_UNITS * UNBOUND.len();
const BUFFER_FLAGS: usize = BUFFERS + 16;
const MS_BINDINGS: usize = BUFFER_FLAGS + 2;
const MS_FLAGS: usize = MS_BINDINGS + 4 * 16; // rectangles and 1D arrays go last
pub const END: usize = MS_FLAGS + 10; // the latter with a proxy
pub fn orphan(s: &State, id: usize) -> bool {
    word(s, SAMPLERS + id) & HELD != 0
}
pub fn array(s: &State, id: usize) -> bool {
    matches!(kind(s, id), ARRAY | CUBE_ARRAY | MS_ARRAY | ROWS)
}
pub fn cube(s: &State, id: usize) -> bool {
    kind(s, id) == SIX
}
const TOMB: u32 = 1 << 28;
const RESERVED: u32 = 2 << 28;
const TWO: u32 = 3 << 28;
const SIX: u32 = 4 << 28;
const ONE: u32 = 5 << 28;
const THREE: u32 = 6 << 28;
const ARRAY: u32 = 7 << 28;
const CUBE_ARRAY: u32 = 8 << 28;
const BUFFER: u32 = 9 << 28;
pub const BUFFER_SLOT: usize = 6;
pub const BUFFER_ALIGNMENT: i32 = 4;
const MS: u32 = 10 << 28;
const MS_ARRAY: u32 = 11 << 28;
const RECTANGLE: u32 = 12 << 28;
const ROWS: u32 = 13 << 28;
pub const MS_SLOT: usize = 7;
pub const RECTANGLE_SLOT: usize = 9;
/// A 1D array: held as a 2D one a texel high, and given by calls of two dimensions.
pub const ROWS_SLOT: usize = 10;
const KINDS: [u32; 11] =
    [TWO, SIX, ONE, THREE, ARRAY, CUBE_ARRAY, BUFFER, MS, MS_ARRAY, RECTANGLE, ROWS];

pub const TARGET_COUNT: usize = KINDS.len();

// Named textures and display lists share ownership. Keep the inline tables
// on the single-context path. Promote only names, parameters, image metadata
// and published list storage on the first successful wglShareLists.
// State, encoder queues, render targets, and all name-zero textures stay local.
const GROUP: usize = matrix::INDEXED_VIEWPORTS + 4;
const LINK: usize = GROUP + 1;
const _: () = assert!(LINK < 6160);
const PAGE_COUNT: usize = CUBE / PAGE;
struct Shared {
    head: u32,
    used: u32,
    low: u32,
    count: u32,
    retained: u32,
    serial: u32,
    lists: [u32; 3],
    buffers: encoder::BufferObjects,
    glsl: u32,
    names: [u32; CUBE],
    revisions: [u32; CUBE],
    flags: [u32; CUBE],
    pages: [u32; PAGE_COUNT],
    images: [encoder::Image; CUBE],
}

// Keep the guest-visible name even if a copied binding has no local object.
// Name queries must never manufacture textures or borrow another context's slot.
struct Link {
    next: u32,
    missing: [[u32; TARGET_COUNT]; 16],
}

// LINK's low bit remembers use even after the last texture is deleted.
// A single context normally needs neither a link nor a shared allocation.
fn link(s: &State) -> *mut Link {
    (s[LINK] & !1) as *mut Link
}
unsafe fn ensure_link(s: &mut State) -> bool {
    if link(s).is_null() {
        s[LINK] |= vao::zeroed::<Link>(s);
    }
    !link(s).is_null()
}
#[no_mangle]
pub extern "C" fn group_used(s: &State) -> bool {
    if s[GROUP] == 0 { s[LINK] & 1 != 0 }
    else { unsafe { (*(s[GROUP] as *const Shared)).used != 0 } }
}

pub(super) fn mark_group_used(s: &mut State) {
    if s[GROUP] == 0 { s[LINK] |= 1; }
    else { unsafe { (*(s[GROUP] as *mut Shared)).used = 1; } }
}

// Every member runs on the same played root. Rust accesses one member at
// a time. Never hold a reference into the group across an emit.
unsafe fn shared_word(p: *mut Shared, at: usize) -> *mut u32 {
    match at {
        COUNT => &raw mut (*p).count,
        LOW => &raw mut (*p).low,
        RETAINED => &raw mut (*p).retained,
        SERIAL => &raw mut (*p).serial,
        glsl::OBJECTS => &raw mut (*p).glsl,
        _ if (NAMES + 1..NAMES + CUBE).contains(&at) => &raw mut (*p).names[at-NAMES],
        _ if (REVISIONS + 1..REVISIONS + CUBE).contains(&at) => &raw mut (*p).revisions[at-REVISIONS],
        _ if (SAMPLERS + 1..SAMPLERS + CUBE).contains(&at) => &raw mut (*p).flags[at-SAMPLERS],
        _ if (PAGES..PAGES + PAGE_COUNT).contains(&at) => &raw mut (*p).pages[at-PAGES],
        _ => core::ptr::null_mut(),
    }
}

#[inline]
pub(super) fn word(s: &State, at: usize) -> u32 {
    if s[GROUP] != 0 {
        let p = unsafe { shared_word(s[GROUP] as *mut Shared, at) };
        if !p.is_null() { return unsafe { *p }; }
    }
    s[at]
}
#[inline]
pub(super) fn field(s: &mut State, at: usize) -> &mut u32 {
    if s[GROUP] != 0 {
        let p = unsafe { shared_word(s[GROUP] as *mut Shared, at) };
        if !p.is_null() { return unsafe { &mut *p }; }
    }
    &mut s[at]
}
pub(super) fn serial(s: &mut State) -> u32 {
    let v = field(s, SERIAL);
    *v = v.wrapping_add(1).max(1);
    *v
}
pub(super) unsafe fn shared_image(s: &State, id: usize) -> Option<*mut encoder::Image> {
    (s[GROUP] != 0 && (1..CUBE).contains(&id))
        .then(|| &raw mut (*(s[GROUP] as *mut Shared)).images[id])
}
#[no_mangle]
pub extern "C" fn texture_count(s: &State) -> u32 {
    word(s, COUNT)
}
pub(super) fn bound_name(s: &State, unit: usize, k: usize) -> u32 {
    let id = s[binding(unit, k)];
    if id == default_id(k) && !link(s).is_null() {
        return unsafe { (*link(s)).missing[unit][k] };
    }
    name(s, id)
}
pub(super) fn missing(s: &State, target_id: u32) -> bool {
    if link(s).is_null() { return false; }
    let slot = if (0x8515..=0x851a).contains(&target_id) { Some(1) } else { target(target_id) };
    slot.is_some_and(|k| unsafe { (*link(s)).missing[s[UNIT] as usize][k] != 0 })
}
fn set_binding(s: &mut State, unit: usize, k: usize, id: u32) {
    if !link(s).is_null() {
        unsafe { (*link(s)).missing[unit][k] = 0; }
    }
    s[binding(unit, k)] = id;
}
pub(super) unsafe fn copy_binding(s: &mut State, unit: usize, k: usize, n: u32) {
    let id = live(s, n).filter(|&i| slot(s, i) == k);
    set_binding(s, unit, k, id.map_or(default_id(k), |i| i as u32));
    if id.is_none() && n != 0 && ensure_link(s) {
        (*link(s)).missing[unit][k] = n;
    }
}
pub(super) unsafe fn for_each_member(s: &mut State, mut visit: impl FnMut(&mut State)) {
    if s[GROUP] == 0 { return; }
    let mut at = (*(s[GROUP] as *const Shared)).head;
    while at != 0 {
        if at == s.as_mut_ptr() as u32 {
            at = (*link(s)).next;
        } else {
            let member = &mut *(at as *mut State);
            at = (*link(member)).next;
            visit(member);
        }
    }
}
fn resolve_missing(s: &mut State, k: usize, n: u32, id: usize) {
    let p = link(s);
    if p.is_null() { return; }
    for unit in 0..16 {
        if unsafe { (*p).missing[unit][k] == n } {
            set_binding(s, unit, k, id as u32);
        }
    }
}
fn made(s: &mut State, k: usize, n: u32, id: usize) {
    mark_group_used(s);
    resolve_missing(s, k, n, id);
    unsafe {
        for_each_member(s, |member| resolve_missing(member, k, n, id));
    }
}
unsafe fn leave_group(s: &mut State) {
    if s[GROUP] == 0 { return; }
    let g = s[GROUP] as *mut Shared;
    let mut prev = &raw mut (*g).head;
    while *prev != s.as_mut_ptr() as u32 {
        prev = &raw mut (*link(&*(*prev as *const State))).next;
    }
    *prev = (*link(s)).next;
    (*link(s)).next = 0;
    if (*g).head == 0 {
        glsl::release_directory(s);
        lists::release_directory(&(*g).lists);
        encoder::buffer::release_objects(&mut (*g).buffers);
        drop_pages(&mut (*g).pages);
        vao::give(g as u32);
    }
    s[GROUP] = 0;
}

pub(super) unsafe fn shared_buffers(s: &State) -> *mut encoder::BufferObjects {
    if s[GROUP] == 0 { return core::ptr::null_mut(); }
    &raw mut (*(s[GROUP] as *mut Shared)).buffers
}

pub(super) fn list_directory(s: &State) -> Option<*mut [u32; 3]> {
    (s[GROUP] != 0).then(|| unsafe { &raw mut (*(s[GROUP] as *mut Shared)).lists })
}

#[no_mangle]
pub unsafe extern "C" fn share_group(s: &mut State, from: &mut State) -> bool {
    if s[GROUP] != 0 && s[GROUP] == from[GROUP] { return true; }
    if group_used(s) || !ensure_link(s) || !ensure_link(from) || !assembly::apart(from) { return false; }
    if from[GROUP] == 0 {
        let p = vao::zeroed::<Shared>(from);
        if p == 0 { return false; }
        let g = &mut *(p as *mut Shared);
        g.head = from.as_mut_ptr() as u32;
        g.used = from[LINK] & 1;
        g.low = from[LOW];
        g.count = from[COUNT];
        g.retained = from[RETAINED];
        g.serial = from[SERIAL];
        g.glsl = core::mem::take(&mut from[glsl::OBJECTS]);
        g.lists.copy_from_slice(&from[lists::TABLE..lists::TABLE+3]);
        from[lists::TABLE..lists::TABLE+3].fill(0);
        g.names.copy_from_slice(&from[NAMES..NAMES+CUBE]);
        g.flags.copy_from_slice(&from[SAMPLERS..SAMPLERS+CUBE]);
        g.revisions.copy_from_slice(&from[REVISIONS..REVISIONS+CUBE]);
        g.pages.copy_from_slice(&from[PAGES..PAGES+PAGE_COUNT]);
        from[PAGES..PAGES+PAGE_COUNT].fill(0);
        encoder::share_images(from, &mut g.images);
        encoder::buffer::share_buffers(from, &raw mut g.buffers, true);
        from[GROUP] = p;
    }
    if s[BOUND_GROUPS] != 0 {
        drain(s);
        s[GROUPS..NAMES].fill(0);
        emit(15, s.as_ptr(), 0, 0);
        s[BOUND_GROUPS] = 0;
    }
    shared::leave(s);
    shared::join(s, from);
    leave_group(s);
    let g = &mut *(from[GROUP] as *mut Shared);
    (*link(s)).next = g.head;
    g.head = s.as_mut_ptr() as u32;
    s[GROUP] = from[GROUP];
    encoder::buffer::share_buffers(s, &raw mut g.buffers, false);
    for unit in 0..16 {
        for k in 0..TARGET_COUNT {
            let n = (*link(s)).missing[unit][k];
            if n != 0 { copy_binding(s, unit, k, n); }
        }
    }
    true
}

// Name zero shares a page only with the other local defaults, so ownership
// can move to a group without touching a context's default texture.
fn detail_slot(i: usize) -> usize {
    if i == 0 { CUBE + PAGE - 1 } else { i }
}
fn page(i: usize) -> usize {
    PAGES + detail_slot(i) / PAGE
}


fn initial_flags(kind: u32) -> u32 {
    // Buffer and multisample textures report NEAREST for both filters.
    match kind {
        BUFFER | MS | MS_ARRAY => kind,
        // One level, held to its edge: linear both ways.
        RECTANGLE => kind | 1 | 2 | (2 << 4) | (2 << 7) | (2 << 10),
        _ => kind | DEFAULT,
    }
}

/// A texture read by its texels' own coordinates, of one level (ARB_texture_rectangle).
pub fn rectangle(s: &State, id: usize) -> bool {
    kind(s, id) == RECTANGLE
}

/// The texture of one flat image the unit made active has at a target, cube maps apart.
pub(super) fn flat(s: &State, t: u32) -> Option<usize> {
    let k = target(t).filter(|&k| k == 0 || k == RECTANGLE_SLOT)?;
    Some(s[binding(s[UNIT] as usize, k)] as usize)
}

pub fn is_buffer(s: &State, id: usize) -> bool {
    kind(s, id) == BUFFER
}

fn kind(s: &State, id: usize) -> u32 {
    word(s, flags(id)) & !(TOMB - 1)
}
pub fn line(s: &State, id: usize) -> bool {
    id == LINE || kind(s, id) == ONE
}
pub fn binding(unit: usize, slot: usize) -> usize {
    match slot {
        0 | 1 => unit_at(unit) + slot,
        2 => LINES + unit,
        BUFFER_SLOT => BUFFERS + unit,
        MS_SLOT.. => MS_BINDINGS + (slot - MS_SLOT) * 16 + unit,
        _ => VOLUMES + (slot - 3) * 16 + unit,
    }
}
pub fn bound_line(s: &State) -> usize {
    s[LINES + s[UNIT] as usize] as usize
}
pub fn slot(s: &State, id: usize) -> usize {
    match kind(s, id) {
        SIX => 1,
        ONE => 2,
        THREE => 3,
        ARRAY => 4,
        CUBE_ARRAY => 5,
        BUFFER => BUFFER_SLOT,
        MS => MS_SLOT,
        MS_ARRAY => MS_SLOT + 1,
        RECTANGLE => RECTANGLE_SLOT,
        ROWS => ROWS_SLOT,
        _ => 0,
    }
}
pub(super) const DEFAULT: u32 = 1 | 4 | 8;
const WRAPS: [u32; 5] = [0x2901, 0x2900, 0x812f, 0x812d, 0x8370];

pub fn init(s: &mut State) {
    *field(s, LOW) = 1;
    s[SAMPLERS] = DEFAULT;
    s[CUBE_FLAGS] = DEFAULT;
    s[LINE_FLAGS] = DEFAULT;
    for k in 2..KINDS.len() {
        let start = binding(0, k);
        s[start..start + 16].fill(default_id(k));
        if k >= 3 { s[flags(default_id(k) as usize)] = initial_flags(KINDS[k]); }
    }
    for unit in s[IMAGES..BUFFERS].chunks_exact_mut(UNBOUND.len()) {
        unit.copy_from_slice(&UNBOUND);
    }
    for unit in 0..16 {
        s[unit_at(unit) + 1] = CUBE as u32;
    }
}
#[no_mangle]
pub extern "C" fn texture_profile(s: &mut State, core: bool) {
    s[CORE] = core as u32;
}

fn flags(id: usize) -> usize {
    if id > BUFFER_DEFAULT {
        MS_FLAGS + (id - BUFFER_DEFAULT - 1) * 2
    } else if id == BUFFER_DEFAULT {
        BUFFER_FLAGS
    } else if id >= VOLUME {
        VOLUME_FLAGS + (id - VOLUME) * 2
    } else if id == LINE {
        LINE_FLAGS
    } else if id == CUBE {
        CUBE_FLAGS
    } else {
        SAMPLERS + id
    }
}
pub fn revision(id: usize) -> usize {
    if id >= VOLUME {
        flags(id) + 1
    } else if id == LINE {
        LINE_FLAGS + 1
    } else if id == CUBE {
        CUBE_FLAGS + 1
    } else {
        REVISIONS + id
    }
}
#[no_mangle]
pub extern "C" fn sampler_flags(s: &State, id: usize) -> u32 {
    word(s, flags(id)) & (TOMB - 1)
}
pub fn name(s: &State, id: u32) -> u32 {
    if id >= CUBE as u32 {
        0
    } else {
        word(s, NAMES + id as usize)
    }
}
pub(super) fn target(t: u32) -> Option<usize> {
    match t {
        0xde0 => Some(2),
        0x806f => Some(3),
        0x8c1a => Some(4),
        0x9009 => Some(5),
        0x8c2a => Some(BUFFER_SLOT),
        0x9100 => Some(MS_SLOT),
        0x9102 => Some(MS_SLOT + 1),
        0x84f5 => Some(RECTANGLE_SLOT),
        0x8c18 => Some(ROWS_SLOT),
        0xde1 => Some(0),
        0x8513 => Some(1),
        _ => None,
    }
}
pub fn default_id(k: usize) -> u32 {
    [0, CUBE, LINE, VOLUME, VOLUME + 1, VOLUME + 2, BUFFER_DEFAULT,
        BUFFER_DEFAULT + 1, BUFFER_DEFAULT + 2, BUFFER_DEFAULT + 3, BUFFER_DEFAULT + 4][k] as u32
}

fn find(s: &State, n: u32) -> Option<usize> {
    if n == 0 {
        return None;
    }
    let mut i = 1 + ((n - 1) as usize % MAX);
    let mut spare = None;
    for _ in 0..MAX {
        let f = word(s, SAMPLERS + i);
        if f == 0 {
            return spare.or(Some(i));
        }
        if f == TOMB {
            if spare.is_none() {
                spare = Some(i)
            }
        } else if f & HELD == 0 && word(s, NAMES + i) == n {
            return Some(i);
        }
        i = if i == MAX { 1 } else { i + 1 };
    }
    spare
}
pub fn live(s: &State, n: u32) -> Option<usize> {
    find(s, n).filter(|&i| word(s, SAMPLERS + i) >= TWO)
}
pub(super) fn checked(s: &mut State) -> bool {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return false;
    }
    true
}

#[no_mangle]
pub unsafe extern "C" fn reserve_textures(s: &mut State, count: i32, out: *mut u32) -> u32 {
    if !checked(s) {
        return 0;
    }
    if count < 0 {
        fail(s, 0x501);
        return 0;
    }
    if count as usize > MAX - (word(s, COUNT) + word(s, RETAINED)) as usize {
        glsl::refuse("textures past 8191 at once");
        fail(s, 0x505);
        return 0;
    }
    let mut first = 0;
    for j in 0..count as usize {
        let mut n = word(s, LOW);
        let i = loop {
            let i = find(s, n).unwrap();
            if word(s, SAMPLERS + i) < RESERVED {
                break i;
            }
            n += 1;
        };
        *field(s, NAMES + i) = n;
        *field(s, SAMPLERS + i) = RESERVED;
        *field(s, LOW) = n + 1;
        *field(s, COUNT) += 1;
        if j == 0 {
            first = n;
        }
        if !out.is_null() {
            *out.add(j) = n
        }
    }
    first
}
#[no_mangle]
pub unsafe extern "C" fn create_textures(
    s: &mut State, target_id: u32, count: i32, out: *mut u32,
) -> u32 {
    if !checked(s) {
        return 0;
    }
    let Some(k) = target(target_id) else {
        fail(s, 0x500);
        return 0;
    };
    let first = reserve_textures(s, count, out);
    if first != 0 {
        for j in 0..count as usize {
            // The object has its type immediately, without touching any unit.
            let i = find(s, *out.add(j)).unwrap();
            *field(s, flags(i)) = initial_flags(KINDS[k]);
            made(s, k, *out.add(j), i);
        }
    }
    first
}

#[no_mangle]
pub extern "C" fn bind_unit(s: &mut State, unit: usize, n: u32) {
    if !checked(s) {
        return;
    }
    if unit >= 16 {
        fail(s, 0x501);
        return;
    }
    if n == 0 {
        for k in 0..KINDS.len() {
            set_binding(s, unit, k, default_id(k));
        }
    } else if let Some(id) = live(s, n) {
        set_binding(s, unit, slot(s, id), id as u32);
    } else {
        fail(s, 0x502);
    }
}

#[no_mangle]
pub unsafe extern "C" fn bind_units(
    s: &mut State, first: u32, count: i32, ids: *const u32,
) {
    if !checked(s) {
        return;
    }
    if first as i64 + count as i64 > 16 {
        fail(s, 0x502);
        return;
    }
    for j in 0..count {
        let n = if ids.is_null() { 0 } else { *ids.add(j as usize) };
        // One bad name must not prevent the valid neighbouring bindings.
        bind_unit(s, first as usize + j as usize, n);
    }
}

// GL table 8.33 includes formats beyond those supported for GPU storage.
fn image_format(format: u32) -> bool {
    matches!(format,
        0x8814 | 0x881a | 0x822d..=0x8230 | 0x8c3a |
        0x8058 | 0x8059 | 0x805b | 0x8229..=0x822c |
        0x8f94 | 0x8f95 | 0x8f97..=0x8f99 | 0x8f9b |
        0x8d82 | 0x8d88 | 0x8d8e | 0x8d70 | 0x8d76 | 0x8d7c |
        0x8231..=0x823c | 0x906f)
}

fn image_at(unit: usize) -> usize {
    IMAGES + unit * UNBOUND.len()
}

#[no_mangle]
pub extern "C" fn bind_image_texture(
    s: &mut State, unit: usize, name: u32, level: i32, layered: bool, layer: i32,
    access: u32, format: u32,
) {
    if !checked(s) {
        return;
    }
    if unit >= IMAGE_UNITS || level < 0 || layer < 0
        || (name != 0 && live(s, name).is_none()) || !image_format(format)
    {
        fail(s, 0x501);
        return;
    }
    if !matches!(access, 0x88b8..=0x88ba) {
        fail(s, 0x500);
        return;
    }
    s[image_at(unit)..image_at(unit + 1)].copy_from_slice(&[
        name, level as u32, layered as u32, layer as u32, access, format,
    ]);
}

#[no_mangle]
pub unsafe extern "C" fn bind_image_textures(
    s: &mut State, first: usize, count: i32, ids: *const u32,
) {
    if !checked(s) {
        return;
    }
    if first > IMAGE_UNITS || count < 0 || count as usize > IMAGE_UNITS - first {
        fail(s, 0x502);
        return;
    }
    for j in 0..count as usize {
        let name = if ids.is_null() { 0 } else { *ids.add(j) };
        let binding = if name == 0 {
            UNBOUND
        } else {
            let [w, h, _, format] = live(s, name)
                .map(|id| extent(s, id, 0)).unwrap_or_default();
            if w == 0 || h == 0 || !image_format(format) {
                fail(s, 0x502);
                continue;
            }
            [name, 0, 1, 0, 0x88ba, format]
        };
        s[image_at(first + j)..image_at(first + j + 1)].copy_from_slice(&binding);
    }
}

/// What an image unit has a shader store into: the texture, its level, whether every layer of it or
/// one, which, and as what format.
pub fn image_unit(s: &State, unit: usize) -> Option<(usize, u32, bool, u32, u32)> {
    let [name, level, layered, layer, _, format] = *s.get(image_at(unit)..image_at(unit + 1))
        .filter(|_| unit < IMAGE_UNITS)? else { return None };
    Some((live(s, name)?, level, layered != 0, layer, format))
}

/// The image a level of a texture is, by the key the device has it under, and the level in it.
pub unsafe fn level_place(s: &State, id: usize, level: u32) -> (u32, u32) {
    if layered(s, id) { (volume_key(id, level), 0) } else { physical(s, id, level) }
}

pub fn image_value(s: &mut State, unit: usize, key: u32) -> Option<u32> {
    if unit >= IMAGE_UNITS {
        fail(s, 0x501);
        return None;
    }
    let field = if key == 0x906e { 5 } else { (key - 0x8f3a) as usize };
    let value = s[image_at(unit) + field];
    // Deletion hides the name but leaves the other binding fields intact.
    Some(if field == 0 && live(s, value).is_none() { 0 } else { value })
}

pub fn bind(s: &mut State, target_id: u32, n: u32) -> bool {
    let Some(k) = target(target_id) else {
        return fail(s, 0x500);
    };
    if n == 0 {
        set_binding(s, s[UNIT] as usize, k, default_id(k));
        return true;
    }
    let Some(i) = find(s, n) else {
        if s[CORE] == 0 { glsl::refuse("textures past 8191 at once"); }
        return fail(s, if s[CORE] != 0 { 0x502 } else { 0x505 });
    };
    let old = word(s, SAMPLERS + i);
    let kind = KINDS[k];
    if old < RESERVED {
        if s[CORE] != 0 {
            return fail(s, 0x502);
        }
        *field(s, NAMES + i) = n;
        *field(s, COUNT) += 1;
    }
    if old <= RESERVED {
        *field(s, SAMPLERS + i) = initial_flags(kind);
        made(s, k, n, i);
    } else if old & !(TOMB - 1) != kind {
        return fail(s, 0x502);
    }
    set_binding(s, s[UNIT] as usize, k, i as u32);
    true
}

// A hint can name any non-negative box, even on an undefined mip level.
#[no_mangle]
pub extern "C" fn invalidate_texture(
    s: &mut State, name: u32, level: u32,
    x: u32, y: u32, z: u32, width: u32, height: u32, depth: u32,
) {
    if checked(s) && (live(s, name).is_none() || level > 30
        || (x | y | z | width | height | depth) > i32::MAX as u32)
    {
        fail(s, 0x501);
    }
}

#[no_mangle]
pub extern "C" fn is_texture(s: &mut State, n: u32) -> bool {
    checked(s) && live(s, n).is_some()
}
#[no_mangle]
pub unsafe extern "C" fn resident_textures(s: &mut State, ids: *const u32, count: usize) -> bool {
    if !checked(s) {
        return false;
    }
    for k in 0..count {
        if live(s, *ids.add(k)).is_none() {
            fail(s, 0x501);
            return false;
        }
    }
    true
}
#[no_mangle]
pub unsafe extern "C" fn delete_textures(s: &mut State, ids: *const u32, count: usize) {
    if !checked(s) {
        return;
    }
    for j in 0..count {
        let n = *ids.add(j);
        let Some(i) = find(s, n) else { continue };
        let old = word(s, SAMPLERS + i);
        if old < RESERVED {
            continue;
        }
        *field(s, LOW) = word(s, LOW).min(n);
        *field(s, COUNT) -= 1;
        if old == RESERVED {
            *field(s, SAMPLERS + i) = TOMB;
            *field(s, NAMES + i) = 0;
            continue;
        }
        debug::forget(s, 0x1702, n);
        let k = slot(s, i);
        for unit in 0..16 {
            let at = binding(unit, k);
            if s[at] == i as u32 {
                s[at] = default_id(k)
            }
        }
        let mut held = framebuffer::detach(s, i as u32);
        for_each_member(s, |member| {
            held |= framebuffer::attached(member, i as u32);
            for unit in 0..16 {
                if member[binding(unit, k)] == i as u32 {
                    set_binding(member, unit, k, default_id(k));
                    (*link(member)).missing[unit][k] = n;
                }
            }
        });
        if held || read(s, i).views != 0 {
            *field(s, SAMPLERS + i) |= HELD;
            *field(s, RETAINED) += 1;
        } else {
            release(s, i)
        }
    }
}
pub unsafe fn release(s: &mut State, i: usize) {
    if orphan(s, i) {
        let mut attached = false;
        for_each_member(s, |member| attached |= framebuffer::attached(member, i as u32));
        if attached { return; }
    }
    let d = read(s, i);
    if d.views != 0 { return; }
    if layered(s, i) || is_buffer(s, i) { release_layers(i, &d); }
    if line(s, i) { release_lines(s, i); }
    if orphan(s, i) {
        *field(s, RETAINED) -= 1;
    }
    *field(s, SAMPLERS + i) = TOMB;
    *field(s, NAMES + i) = 0;
    if word(s, revision(i)) != 0 {
        if s[BOUND_GROUPS] != 0 {
            drain(s);
            s[GROUPS..NAMES].fill(0);
            emit(15, s.as_ptr(), 0, 0);
            s[BOUND_GROUPS] = 0;
        }
        *field(s, revision(i)) = 0;
        encoder::forget(s, i);
        emit(50, s.as_ptr(), i as u32, 0);
    }
    if word(s, page(i)) != 0 {
        *detail(s, i) = INITIAL;
    }
    // A view pins the root slot even after its public name has been reused.
    let root = d.root as usize;
    if root != 0 {
        (*detail(s, root)).views -= 1;
        if orphan(s, root) && (*detail(s, root)).views == 0
            && !framebuffer::attached(s, root as u32) {
            release(s, root);
        }
    }
}

// Keep the hot filters and address modes inline. Allocate uncommon state
// only for pages that actually use it.
#[derive(Clone, Copy, PartialEq)]
struct Detail {
    store: BufferView,
    priority: f64,
    border: [f64; 4],
    aniso: f64,
    lod_bias: f64,
    levels: [f64; 4],
    generate_mipmap: f64,
    depth_mode: u16,
    compare_mode: u16,
    compare_func: u16,
    swizzle: [u16; 4],
    faces: [u16; 6],
    // Zero uses the allocation's internal format. GL may redefine an
    // individual face or mip without changing the hardware layout.
    formats: [[u16; 14]; 6],
    blocks: [u32; 14], // retained compressed array levels, zero for blank storage
    volumes: [[u16; 4]; 14], // width, height, depth and internal format
    samples: u8,
    fixed: bool,
    immutable: u16,
    views: u16,
    root: u16,
    range: [u16; 4], // absolute first mip, mip count, first layer, layer count
    lines: [[u16; 2]; 14], // width with border flag, internal format
    whole: u16, // the level that is every level in one storage (`whole`), or zero
    gathered: u16, // how many it holds, none once one of them was made anew
    unheld: bool, // blocks the device has no format for
    seen: u32, // the write of its store a buffer texture's image was made after, or zero
}
const INITIAL: Detail = Detail {
    store: DETACHED,
    priority: 1.,
    border: [0.; 4],
    aniso: 1.,
    lod_bias: 0.,
    levels: [-1000., 1000., 0., 1000.],
    generate_mipmap: 0.,
    depth_mode: 0x1909, // LUMINANCE
    compare_mode: 0,
    compare_func: 0x203, // LEQUAL
    swizzle: [0x1903, 0x1904, 0x1905, 0x1906],
    faces: [0; 6],
    formats: [[0; 14]; 6],
    blocks: [0; 14],
    volumes: [[0; 4]; 14],
    samples: 0,
    fixed: true,
    immutable: 0,
    views: 0,
    root: 0,
    range: [0; 4],
    lines: [[0; 2]; 14],
    whole: 0,
    gathered: 0,
    unheld: false,
    seen: 0,
};
unsafe fn detail(s: &State, i: usize) -> *mut Detail {
    (word(s, page(i)) as *mut Detail).add(detail_slot(i) % PAGE)
}
unsafe fn read(s: &State, i: usize) -> Detail {
    if word(s, page(i)) == 0 {
        INITIAL
    } else {
        *detail(s, i)
    }
}
unsafe fn save(s: &mut State, i: usize, d: Detail) -> bool {
    let at = page(i);
    if word(s, at) == 0 {
        if d == INITIAL {
            return true;
        }
        let a = emit(
            38,
            core::ptr::null(),
            (PAGE * core::mem::size_of::<Detail>()) as u32,
            0,
        );
        if a == 0 {
            fail(s, 0x505);
            return false;
        }
        *field(s, at) = a;
        for j in 0..PAGE {
            (a as *mut Detail).add(j).write(INITIAL)
        }
    }
    *detail(s, i) = d;
    true
}
#[no_mangle]
pub unsafe extern "C" fn release_textures(s: &mut State) {
    sampler::release(s);
    leave_group(s);
    vao::give(link(s) as u32);
    s[LINK] = 0;
    drop_pages(&mut s[PAGES..=PAGES + PAGE_COUNT]);
}
unsafe fn drop_pages(pages: &mut [u32]) {
    for a in pages {
        if *a != 0 {
            for i in 0..PAGE {
                for &address in &(*(*a as *const Detail).add(i)).blocks {
                    release_blocks(address);
                }
            }
            emit(39, core::ptr::null(), *a, 0);
            *a = 0;
        }
    }
}
pub unsafe fn prioritize(s: &mut State, p: &[u32]) -> bool {
    let n = p[0] as i32;
    if n < 0 {
        return fail(s, 0x501);
    }
    let n = n as usize;
    if (p.len() - 3) % 2 != 0 || n != (p.len() - 3) / 2 {
        return false;
    }
    for j in 0..n {
        if let Some(i) = live(s, p[3 + j]) {
            let mut d = read(s, i);
            d.priority = f32::from_bits(p[3 + n + j]).clamp(0., 1.) as f64;
            if !save(s, i, d) {
                break;
            }
        }
    }
    true
}
fn shift(key: u32) -> usize {
    match key {
        0x2802 => 4,
        0x2803 => 7,
        _ => 10,
    }
}
pub unsafe fn parameter(s: &mut State, op: u32, p: &[u32]) -> bool {
    if missing(s, p[0]) { return fail(s, 0x500); }
    let Some(k) = target(p[0]) else {
        return fail(s, 0x500);
    };
    let id = s[binding(s[UNIT] as usize, k)] as usize;
    if op == 1004 {
        if p.len() != 7 {
            return false;
        }
        let values = [p[3], p[4], p[5], p[6]].map(|v| f32::from_bits(v) as f64);
        return apply_parameter(s, id, p[1], &values, false);
    }
    let x = if op == glTexParameterf {
        f32::from_bits(p[2]) as f64
    } else {
        p[2] as i32 as f64
    };
    apply_parameter(s, id, p[1], &[x], false)
}

// The guest adapters already normalise integer border colours. Keep their
// precision through readback and distinguish scalar from four-value calls.
#[no_mangle]
pub unsafe extern "C" fn set_texture_parameter(
    s: &mut State, target_id: u32, key: u32, named: bool, integer: bool, count: usize,
    x: f64, y: f64, z: f64, w: f64,
) -> bool {
    if !named {
        let [[a, b], [c, d], [e, f], [g, h]] = [x, y, z, w].map(listed::halves);
        let words = [target_id, key, integer as u32, count as u32, a, b, c, d, e, f, g, h];
        if listed::keep_words(s, Listed::TextureParameter, &words) { return true; }
    }
    let Some((id, _)) = query_target(s, target_id, named, false) else {
        return true;
    };
    if !matches!(count, 1 | 4) {
        return fail(s, 0x500);
    }
    apply_parameter(s, id, key, &[x, y, z, w][..count], integer)
}

pub(super) fn sampling(old: u32, key: u32, x: f64) -> Option<u32> {
    let v = x as u32;
    Some(match key {
        0x2800 if v as f64 == x && matches!(v, 0x2600 | 0x2601) => (old & !1) | (v & 1),
        0x2801 if v as f64 == x && matches!(v, 0x2600 | 0x2601 | 0x2700..=0x2703) => {
            (old & !14) | ((v & 1) << 1) | if v >= 0x2700 { 4 | ((v & 2) << 2) } else { 0 }
        }
        0x2802 | 0x2803 | 0x8072 => {
            let Some(code) = WRAPS.iter().position(|&w| w as f64 == x) else {
                return None;
            };
            let b = shift(key);
            (old & !(7 << b)) | ((code as u32) << b)
        }
        _ => return None,
    })
}

/// What numbers a texture holds (`texels::numbers`).
pub(super) fn numbers(s: &State, id: usize) -> u32 {
    unsafe {
        let base = read(s, id).levels[2] as u32;
        texels::numbers(texels::stored(extent(s, id, base)[3]))
    }
}

// Resolve the sampled channels, independently of the sampler object. WebGPU
// has just one BC1 format: its transparent fourth colour is opaque black in
// RGB DXT1. Restore that alpha before applying the texture's own swizzle.
// Zero keeps the identity path free of any extra shader code.
// `slot` is the binding of the unit (`binding`).
pub(super) fn sample_key(s: &State, unit: usize, slot: usize, compares: bool) -> u32 {
    let (id, cube) = (s[binding(unit, slot)] as usize, slot == 1);
    // The detail page follows the named texture into its share group.
    let (channels, base) = if word(s, page(id)) == 0 {
        (INITIAL.swizzle, 0)
    } else {
        let d = unsafe { &*detail(s, id) };
        (d.swizzle, d.levels[2] as u32)
    };
    let internal = unsafe { extent(s, id, base)[3] };
    let blocks = internal == 0x83f0;
    let opaque = blocks || unsafe { encoder::drawn_opaque(s, id, internal) };
    let depth = depth_format(internal);
    let kept = texels::stored(internal);
    // Whole numbers no filter takes either, and are read as what they are.
    let unfiltered = !texels::filtered(kept) && !texels::whole_numbers(kept) && !blocks && !depth
        && SIZED_LEVELS.binary_search_by_key(&internal, |row| row[0] as u32).is_ok()
        && block_bytes(internal) == 0;
    let whole = texels::whole_numbers(kept) && slot != BUFFER_SLOT;
    if !opaque && !depth && !unfiltered && !whole && channels == INITIAL.swizzle { return 0; }
    // An incomplete programmable texture uses the unmodified black fallback.
    if s[PROGRAM_F] != 0 && slot != BUFFER_SLOT
        && !unsafe { encoder::complete(s, id, cube) } { return 0; }
    let mut key = 0;
    for (i, source) in channels.into_iter().enumerate() {
        let code = match source {
            0 | 1 => source + 4,
            0x1906 if opaque => 5,
            _ => source - 0x1903,
        };
        // One number: red, or what the mode has in the channel's place.
        let code = if !depth || code > 3 { code } else {
            match (depth_mode(s, id), code) {
                (0x1909, 3) | (0x1903, 3) => 5,
                (0x1903, 1 | 2) | (0x1906, 0..=2) => 4,
                _ => 0,
            }
        };
        key |= (code as u32) << (3 * i);
    }
    if whole {
        let codes = (0..4).fold(0, |all, i| all * 6 + (key >> (3 * i) & 7));
        let flags = unsafe { sampler::flags(s, unit, id) };
        let turns = turn(flags, 0x2802) + 3 * turn(flags, 0x2803) + 9 * turn(flags, 0x8072);
        return 1 + codes + 1296 * (turns % 6) | (turns / 6) << 15 | (flags >> 2 & 1) << 18;
    }
    let compared = depth && compares && sampler::comparison(s, unit, id, false) != 0;
    (key + 1) | if depth || unfiltered { DEPTH_KEY } else { 0 } | if compared { COMPARE_KEY } else { 0 }
}
/// What a key says to who writes the text.
pub(super) fn look(key: u32, numbers: u32) -> Look {
    let made = key & !(DEPTH_KEY | COMPARE_KEY);
    if made == 0 { return Look::default(); }
    if numbers == texels::FLOATS {
        let lanes = [0, 1, 2, 3].map(|i| b"rgba01"[((made - 1) >> (3 * i) & 7) as usize]);
        return Look { swizzle: Some(lanes), ..Look::default() };
    }
    let (codes, turns) = ((key & 0x1fff) - 1, (key >> 15 & 7) * 6 + ((key & 0x1fff) - 1) / 1296);
    let lanes = [216, 36, 6, 1].map(|by| b"rgba01"[(codes / by % 6) as usize]);
    let turn = |by| TURNS[(turns / by % 3) as usize];
    Look {
        swizzle: Some(lanes).filter(|lanes| lanes != b"rgba"),
        whole: Some(([turn(1), turn(3), turn(9)], key >> 18 & 1 != 0)),
        compared: None,
    }
}
const TURNS: [Turn; 3] = [Turn::Repeats, Turn::Mirrors, Turn::Stays];

/// Of a wrap in a sampler's flags, its place in `TURNS`.
fn turn(flags: u32, key: u32) -> u32 {
    match flags >> shift(key) & 7 { 0 => 0, 4 => 1, _ => 2 }
}

/// What a comparison at a level of the shader's own is made for, 0 where there is one level: the
/// comparison, its filter and its wraps.
pub(super) unsafe fn coarse_key(s: &State, unit: usize, id: usize) -> u32 {
    let flags = sampler::flags(s, unit, id);
    if flags & 4 == 0 { return 0; }
    sampler::comparison(s, unit, id, true) | (flags >> 1 & 1) << 4 | (flags >> 3 & 1) << 5
        | turn(flags, 0x2802) << 6 | turn(flags, 0x2803) << 8
}

pub(super) fn coarse_look(key: u32) -> Look {
    let with = match key & 15 {
        0 => return Look::default(),
        1 => "false",
        2 => "<",
        3 => "==",
        4 => "<=",
        5 => ">",
        6 => "!=",
        7 => ">=",
        _ => "true",
    };
    let turns = [6, 8, 8].map(|at| TURNS[(key >> at & 3) as usize]);
    let compared = Compared { with, linear: key & 16 != 0, between: key & 32 != 0, turns };
    Look { compared: Some(compared), ..Look::default() }
}
/// Of a unit's key: its texture is bound as a depth, which no filter takes.
pub(super) const DEPTH_KEY: u32 = 1 << 13;
/// Of one more: the depth is compared with the coordinate as it is read.
pub(super) const COMPARE_KEY: u32 = 1 << 14;
/// All a key may have: a slot's word has its target above (`shader::TARGET`).
pub(super) const KEY_BITS: u32 = (1 << 18) - 1;

fn swizzle_source(x: f64) -> bool {
    let v = x as u16;
    x == v as f64 && matches!(v, 0 | 1 | 0x1903..=0x1906)
}

unsafe fn apply_parameter(
    s: &mut State, id: usize, key: u32, values: &[f64], integer: bool,
) -> bool {
    if matches!(kind(s, id), BUFFER | MS | MS_ARRAY) { return fail(s, 0x500); }
    let x = values[0];
    let v = x as u32;
    if rectangle(s, id) {
        let level = key == 0x813c && x != 0.;
        if level || match key {
            0x2801 => !matches!(v, 0x2600 | 0x2601),
            0x2802 | 0x2803 | 0x8072 => matches!(v, 0x2901 | 0x8370),
            _ => false,
        } { return fail(s, if level { 0x502 } else { 0x500 }); }
    }
    let old = word(s, flags(id));
    let new = match key {
        0x2800..=0x2803 | 0x8072 => match sampling(old, key, x) {
            Some(flags) => flags,
            None => return fail(s, 0x500),
        },
        0x84fe => {
            if !(x >= 1.) {
                return fail(s, 0x501);
            }
            let mut d = read(s, id);
            if d.aniso == x {
                return true;
            }
            d.aniso = x;
            if !save(s, id, d) {
                return true;
            }
            (old & !(15 << 13)) | ((v.min(16) - 1) << 13)
        }
        0x813a..=0x813d => {
            if key >= 0x813c && x < 0. {
                return fail(s, 0x501);
            }
            let mut d = read(s, id);
            let level = &mut d.levels[(key-0x813a) as usize];
            if *level == x { return true; }
            *level = x;
            if !save(s, id, d) { return true; }
            s[UNIT_TEX] = id as u32;
            return layered(s, id) || changed(s);
        }
        // Stored object state. Depth comparison and
        // automatic mipmap generation are not implemented by the device.
        _ => {
            let mut d = read(s, id);
            match key {
                0x1004 if values.len() == 4 => {
                    for (dst, &src) in d.border.iter_mut().zip(values) {
                        *dst = if integer { src } else { src.clamp(0., 1.) };
                    }
                }
                0x8066 => d.priority = x,
                0x8191 => d.generate_mipmap = x,
                0x8501 => d.lod_bias = x,
                0x884b if x == v as f64 && matches!(v, 0x1909 | 0x8049 | 0x1906 | 0x1903) => {
                    d.depth_mode = v as u16;
                }
                0x884c if x == 0. || x == 0x884e as f64 => d.compare_mode = v as u16,
                0x884d if x == v as f64 && (0x200..=0x207).contains(&v) => {
                    d.compare_func = v as u16;
                }
                0x8e42..=0x8e45 if swizzle_source(x) => {
                    d.swizzle[(key - 0x8e42) as usize] = v as u16;
                }
                0x8e46 if values.len() == 4 && values.iter().copied().all(swizzle_source) => {
                    for (dst, &src) in d.swizzle.iter_mut().zip(values) {
                        *dst = src as u16;
                    }
                }
                _ => return fail(s, 0x500),
            }
            save(s, id, d);
            return true;
        }
    };
    if old != new {
        *field(s, flags(id)) = new;
        s[UNIT_TEX] = id as u32;
        return layered(s, id) || changed(s);
    }
    true
}

// A named query reads its own image without temporarily rebinding the unit.
// A zero size tracks the whole store, including subsequent reallocations.
// Keep the public name so deletion and reuse follow the context's buffer table.
#[derive(Clone, Copy, PartialEq)]
struct BufferView {
    name: u32,
    internal: u32,
    offset: u32,
    size: u32,
}
const DETACHED: BufferView = BufferView { name: 0, internal: 0x8058, offset: 0, size: 0 };

#[no_mangle]
pub unsafe extern "C" fn tex_buffer(
    s: &mut State, target_id: u32, internal: u32, name: u32,
    named: bool, range: bool, offset: i32, size: i32,
) {
    if !checked(s) { return; }
    let id = if named {
        let Some(id) = live(s, target_id).filter(|&id| is_buffer(s, id)) else {
            fail(s, 0x502);
            return;
        };
        id
    } else if target_id == 0x8c2a {
        s[BUFFERS + s[UNIT] as usize] as usize
    } else {
        fail(s, 0x500);
        return;
    };
    // R and RG, the three RGB32 formats, and non-packed RGBA.
    if !matches!(internal, 0x8229..=0x823c | 0x8815 | 0x8d71 | 0x8d83
        | 0x8058 | 0x805b | 0x881a | 0x8814 | 0x8d70 | 0x8d76 | 0x8d7c
        | 0x8d82 | 0x8d88 | 0x8d8e)
    {
        fail(s, 0x500);
        return;
    }
    let store = if name == 0 {
        DETACHED
    } else {
        let Some(length) = buffer::store_length(s, name as usize) else {
            fail(s, 0x502);
            return;
        };
        if range && (offset < 0 || offset % BUFFER_ALIGNMENT != 0 || size <= 0
            || offset as u32 + size as u32 > length)
        {
            fail(s, 0x501);
            return;
        }
        let (offset, size) = if range { (offset as u32, size as u32) } else { (0, 0) };
        BufferView { name, internal, offset, size }
    };
    let mut d = read(s, id);
    d.store = store;
    d.seen = 0;
    save(s, id, d);
}

fn query_target(s: &mut State, target_id: u32, named: bool, level: bool) -> Option<(usize, usize)> {
    if !checked(s) {
        return None;
    }
    if named {
        let id = live(s, target_id);
        if id.is_none() {
            fail(s, 0x502);
        }
        return id.map(|id| (id, 0));
    }
    if missing(s, target_id) {
        fail(s, 0x500);
        return None;
    }
    let unit = unit_at(s[UNIT] as usize);
    match target_id {
        0x806f | 0x8c18 | 0x8c1a | 0x9009 => Some((volume_id(s, target_id).unwrap(), 0)),
        0x8c2a | 0x9100 | 0x9102 => {
            let at = binding(s[UNIT] as usize, target(target_id).unwrap());
            Some((s[at] as usize, 0))
        }
        0xde0 => Some((bound_line(s), 0)),
        0xde1 | 0x84f5 => Some((flat(s, target_id).unwrap(), 0)),
        0x8513 if !level => Some((s[unit + 1] as usize, 0)),
        0x8515..=0x851a if level => Some((s[unit + 1] as usize, (target_id - 0x8515) as usize)),
        _ => {
            fail(s, 0x500);
            None
        }
    }
}

// A context inspection, not a GL command. Invalid targets (including cube
// faces) have no binding and must not change the error state.
#[no_mangle]
pub unsafe extern "C" fn is_texture_complete(s: &State, t: u32) -> bool {
    if missing(s, t) { return false; }
    let Some(k) = target(t) else { return false; };
    let id = s[binding(s[UNIT] as usize, k)] as usize;
    // A buffer binding alone does not define an image in the JS renderer.
    if k == BUFFER_SLOT { return false; }
    if !apart(s, id) {
        return s[buffer::PLAN] != 0 && encoder::complete(s, id, k == 1);
    }
    last_level(s, id, sampler_flags(s, id) & 4 != 0).is_some()
}

// Whether a texture's levels are images of their own.
pub unsafe fn apart(s: &State, id: usize) -> bool {
    layered(s, id) || (line(s, id) && encoder::immutable(s, id) == 0)
}

// The last level sampling such a texture reads, or none where it is not complete.
pub(super) unsafe fn last_level(s: &State, id: usize, mips: bool) -> Option<usize> {
    // Mutable 1D and layered images have independent extents and formats
    // per level, so a mask of defined levels alone cannot establish completeness.
    let detail = read(s, id);
    let [_, _, base, max] = detail.levels;
    let mut level = base as usize;
    if base != level as f64 || level >= detail.volumes.len() { return None; }
    let image = |i: usize| {
        if !layered(s, id) {
            let [width, fmt] = detail.lines[i];
            [width & 0x7fff, 1, 1, fmt, width >> 15]
        } else {
            let [w, h, d, fmt] = detail.volumes[i];
            [w, h, d, fmt, 0]
        }
    };
    let [width, mut h, mut d, fmt, border] = image(level);
    if width == 0 || h == 0 || fmt == 0 { return None; }
    if !mips { return Some(level); }
    if base > max { return None; }
    let mut w = width.saturating_sub(2 * border);
    let solid = is_solid(s, id); // Only 3D depth shrinks. Array layers stay fixed.
    while w > 1 || h > 1 || (solid && d > 1) {
        if (level + 1) as f64 > max { break; }
        level += 1;
        w = (w / 2).max(1);
        h = (h / 2).max(1);
        if solid { d = (d / 2).max(1); }
        if level >= detail.volumes.len() || image(level) != [w + 2 * border, h, d, fmt, border] {
            return None;
        }
    }
    Some(level)
}

pub fn is_solid(s: &State, id: usize) -> bool {
    id == VOLUME || kind(s, id) == THREE
}

// The image a draw binds for a texture whose levels are images apart: one storage of every level it
// samples, seen whole by one view. A program gives each level a size of its own, and only a draw
// asks that they fit together: they are moved into one storage then, and each level is a place in
// it since. None where the texture is incomplete, or the device holds nothing of it.
pub unsafe fn whole(s: &mut State, id: usize, mips: bool) -> Option<u32> {
    let mut d = read(s, id);
    if d.root != 0 || d.unheld || !apart(s, id) { return None; }
    let last = last_level(s, id, mips)?;
    if last == 0 && d.whole == 0 { return Some(level_image(s, id, 0)); }
    if last < d.gathered as usize { return Some(volume_key(id, d.whole as u32)); }
    let base = d.levels[2] as usize;
    let solid = is_solid(s, id);
    let [w, h, layers, fmt] = level_size(s, id, &d, base)?;
    let first = |v: u32| if v > 1 { v << base } else { v };
    let size = [first(w), first(h), if solid { first(layers) } else { layers }];
    let (old, next) = (d.whole as u32, if d.whole == 14 { 15 } else { 14 });
    drain(s);
    allocate_storage(s, [id as u32, next], fmt, size, last as u32 + 1, solid);
    for level in 0..=last {
        let Some(one) = level_size(s, id, &d, level) else { continue; };
        // One before the base may be of any size, and is read by itself.
        let fits = (0..3).all(|k| one[k] == if k == 2 && !solid { layers }
            else { (size[k] >> level).max(1) });
        if fits {
            move_level(level_image(s, id, level as u32), volume_key(id, next), level as u32, one);
        }
    }
    if old != 0 { emit(50, core::ptr::null(), volume_key(id, old), 0); }
    d.whole = next as u16;
    d.gathered = last as u16 + 1;
    save(s, id, d).then_some(volume_key(id, next))
}

unsafe fn level_image(s: &State, id: usize, level: u32) -> u32 {
    if layered(s, id) { volume_key(id, level) } else { physical(s, id, level).0 }
}

// A level's width, height, depth and format; none for one not given, or a line with a border.
unsafe fn level_size(s: &State, id: usize, d: &Detail, level: usize) -> Option<[u32; 4]> {
    let size = if layered(s, id) {
        d.volumes[level].map(u32::from)
    } else {
        let [width, fmt] = d.lines[level].map(u32::from);
        if width >> 15 != 0 { return None; }
        [width, 1, 1, fmt]
    };
    (!size.contains(&0)).then_some(size)
}

// A level is a place in one storage from here on, what it held carried there.
unsafe fn move_level(image: u32, whole: u32, level: u32, [w, h, d, fmt]: [u32; 4]) {
    let fit = |v: u32| if block_bytes(fmt) != 0 { v.next_multiple_of(4) } else { v };
    emit(65, [image, whole, level, fit(w), fit(h), d].as_ptr(), 6, 0);
}

// An inspection, not a GL command: what a draw would bind for a target of the unit made active.
#[no_mangle]
pub unsafe extern "C" fn whole_texture(s: &mut State, t: u32) -> u32 {
    let Some(k) = target(t) else { return u32::MAX; };
    let id = s[binding(s[UNIT] as usize, k)] as usize;
    let mips = sampler_flags(s, id) & 4 != 0;
    whole(s, id, mips).unwrap_or(u32::MAX)
}

#[no_mangle]
pub unsafe extern "C" fn get_texture_level(
    s: &mut State, target_id: u32, level: u32, key: u32, named: bool,
) -> usize {
    let proxy = !named && matches!(target_id, 0x8063 | 0x8064 | 0x851b);
    let mut samples = 0;
    let mut fixed = true;
    let mut buffer_format = None;
    let mut depth = None;
    let volume_proxy = if named { None } else { proxy_volume(target_id) };
    let [width, height, internal, border] = if !named && matches!(target_id, 0x9101 | 0x9103) {
        if !checked(s) { return 0; }
        // The reference validates multisample proxies without defining a level.
        [0; 4]
    } else if let Some(id) = volume_proxy {
        if !checked(s) { return 0; }
        let [w, h, d, fmt] = volume_level(s, id, level);
        let (h, d) = if id == ROWS_PROXY { (d, (fmt != 0) as u32) } else { (h, d) };
        depth = Some(d);
        [w, h, fmt, 0]
    } else if proxy {
        if !checked(s) {
            return 0;
        }
        encoder::proxy_level(s, target_id, level)
    } else {
        let Some((id, face)) = query_target(s, target_id, named, true) else {
            return 0;
        };
        if is_buffer(s, id) {
            if level != 0 {
                fail(s, 0x501);
                return 0;
            }
            let store = read(s, id).store;
            let size = buffer::store_length(s, store.name as usize)
                .map_or(0, |length| if store.size == 0 { length } else { store.size });
            match key {
                0x8c2d => return level_reply(s, store.name),
                0x919d => return level_reply(s, store.offset),
                0x919e => return level_reply(s, size),
                0x1003 => return level_reply(s, store.internal),
                0x1001 | 0x8071 => return level_reply(s, (store.name != 0) as u32),
                0x1000 if store.name == 0 => return level_reply(s, 0),
                _ if store.name == 0 || matches!(key, 0x9107 | 0x1005 | 0x9106 | 0x86a0) => {
                    fail(s, 0x500);
                    return 0;
                }
                _ => {}
            }
            // Legacy RGBA formats are omitted from SIZED_LEVELS.
            buffer_format = match store.internal {
                0x8058 => Some([0x8058, 8, 8, 8, 8, 0, 0, 0, 0x8c17, 0]),
                0x805b => Some([0x805b, 16, 16, 16, 16, 0, 0, 0, 0x8c17, 0]),
                _ => sized_level(store.internal),
            };
            let Some(row) = buffer_format else {
                fail(s, 0x500);
                return 0;
            };
            let bytes = row[1..5].iter().sum::<u16>() as u32 / 8;
            [size / bytes, 1, store.internal, 0]
        } else if layered(s, id) {
            let detail = read(s, id);
            fixed = detail.fixed;
            let [w, h, d, fmt] = detail.volumes.get(level as usize)
                .copied().unwrap_or_default().map(u32::from);
            if fmt != 0 { samples = detail.samples; }
            let (h, d) = if rows(s, id) { (d, (fmt != 0) as u32) } else { (h, d) };
            depth = Some(d);
            [w, h, fmt, 0]
        } else if line(s, id) && encoder::immutable(s, id) == 0 {
            line_level(s, id, level)
        } else {
            let (w, h, fmt) = encoder::image_level(s, id, face, level);
            [w, h, fmt, 0]
        }
    };
    // MAX_TEXTURE_SIZE is 8192, so the valid levels are 0 through 13.
    if level >= 14 {
        fail(s, 0x501);
        return 0;
    }
    let compressed = matches!(internal, 0x83f0..=0x83f3);
    // Legacy images keep eight bits for every visible component.
    // The mask is in RED/GREEN/BLUE/ALPHA/LUMINANCE/INTENSITY order.
    let channels: u32 = match internal {
        0 | 0x1902 => 0,
        1 | 0x1909 | 0x803f..=0x8042 | 0x84ea | 0x8c46..=0x8c47 => 16,
        2 | 0x190a | 0x8043..=0x8048 | 0x84eb | 0x8c44..=0x8c45 => 24,
        3 | 0x1907 | 0x2a10 | 0x804f..=0x8054 | 0x83f0 | 0x84ed => 7,
        0x1906 | 0x803b..=0x803e | 0x84e9 => 8,
        0x8049..=0x804d | 0x84ec => 40,
        _ => 15,
    };
    let sized = || buffer_format.or_else(|| sized_level(internal));
    let value = match key {
        0x1000 => width,
        0x1001 => height,
        0x1003 => internal.max(1),
        0x8071 => depth.unwrap_or((width != 0 || height != 0) as u32),
        0x9107 => fixed as u32,
        0x1005 => border,
        0x9106 => samples as u32,
        0x884a => sized().map_or(0, |row| row[5] as u32),
        0x88f1 => sized().map_or(0, |row| row[6] as u32),
        0x8c3f => sized().map_or(0, |row| row[7] as u32),
        0x8c16 => sized().map_or(0, |row| row[9] as u32),
        0x805c..=0x8061 | 0x8c10..=0x8c15 => {
            let is_type = key >= 0x8c10;
            let index = (key - if is_type { 0x8c10 } else { 0x805c }) as usize;
            if let Some(row) = sized() {
                if index > 3 || row[index + 1] == 0 { 0 }
                else if is_type { row[8] as u32 }
                else { row[index + 1] as u32 }
            } else if channels & (1 << index) == 0 || (key == 0x8c13 && channels == 40) {
                0
            } else if is_type { 0x8c17 } else { 8 }
        }
        0x86a1 => (compressed || block_bytes(internal) != 0) as u32,
        0x86a0 if compressed => {
            width.div_ceil(4) * height.div_ceil(4) * (if internal <= 0x83f1 { 8 } else { 16 })
        }
        _ => {
            fail(s, if key == 0x86a0 { 0x502 } else { 0x500 });
            return 0;
        }
    };
    level_reply(s, value)
}

fn sized_level(internal: u32) -> Option<[u16; 10]> {
    SIZED_LEVELS.binary_search_by_key(&internal, |row| row[0] as u32)
        .ok().map(|i| SIZED_LEVELS[i])
}

fn level_reply(s: &mut State, value: u32) -> usize {
    let bits = (value as f64).to_bits();
    s[read_state::RESULT] = bits as u32;
    s[read_state::RESULT + 1] = (bits >> 32) as u32;
    1
}

#[no_mangle]
pub unsafe extern "C" fn get_texture_parameter(
    s: &mut State, target_id: u32, key: u32, named: bool,
) -> usize {
    let Some((id, _)) = query_target(s, target_id, named, false) else {
        return 0;
    };
    let f = word(s, flags(id));
    let mut count = 1;
    let mut values = [0.; 4];
    values[0] = match key {
        0x2800 => (0x2600 + (f & 1)) as f64,
        0x2801 => {
            ((if f & 4 != 0 {
                0x2700 + ((f & 8) >> 2)
            } else {
                0x2600
            }) + ((f & 2) >> 1)) as f64
        }
        0x2802 | 0x2803 | 0x8072 => WRAPS[((f >> shift(key)) & 7) as usize] as f64,
        0x8066 => read(s, id).priority,
        0x8067 => 1.,
        0x912f => (encoder::immutable(s, id) > 0) as u32 as f64,
        0x82db..=0x82de => read(s, id).range[(key - 0x82db) as usize] as f64,
        0x82df => encoder::immutable(s, id) as f64,
        0x84fe => read(s, id).aniso,
        0x8501 => read(s, id).lod_bias,
        0x813a..=0x813d => read(s, id).levels[(key-0x813a) as usize],
        0x8191 => read(s, id).generate_mipmap,
        0x884b => read(s, id).depth_mode as f64,
        0x884c => read(s, id).compare_mode as f64,
        0x884d => read(s, id).compare_func as f64,
        0x8e42..=0x8e45 => read(s, id).swizzle[(key - 0x8e42) as usize] as f64,
        0x8e46 => {
            values = read(s, id).swizzle.map(f64::from);
            count = 4;
            values[0]
        }
        0x1004 => {
            values = read(s, id).border;
            count = 4;
            values[0]
        }
        _ => {
            fail(s, 0x500);
            return 0;
        }
    };
    for j in 0..count {
        let bits = values[j].to_bits();
        s[read_state::RESULT + 2 * j] = bits as u32;
        s[read_state::RESULT + 2 * j + 1] = (bits >> 32) as u32;
    }
    count
}

// Mutable 1D levels may disagree in size and format or precede the base.
// Give each non-base level a separate image in the upper half of the
// 18-bit device key space. Immutable chains use ordinary hardware mips.
fn line_key(id: usize, level: u32) -> u32 {
    if level == 0 { id as u32 } else { (1 << 17) + level * (LINE as u32 + 1) + id as u32 }
}
const _: () = assert!(14 * (LINE + 1) < 1 << 17);

/// The texture a key of any level's image is of.
pub fn owner(key: u32) -> usize {
    if key >> 17 & 3 == 1 { ((key & 0x1ffff) % (LINE as u32 + 1)) as usize } else { (key & 0x3fff) as usize }
}

/// The format of a level of a 1D texture, by `line_key` without its high bit.
pub unsafe fn line_of(s: &State, key: u32) -> u32 {
    let each = LINE as u32 + 1;
    line_level(s, (key % each) as usize, key / each)[2]
}

pub unsafe fn physical(s: &State, id: usize, level: u32) -> (u32, u32) {
    if line(s, id) && encoder::immutable(s, id) == 0 {
        (line_key(id, level), 0)
    } else {
        (id as u32, level)
    }
}

pub unsafe fn define_line(s: &mut State, id: usize, level: u32, w: u32, fmt: u32, border: u32) -> bool {
    let mut d = read(s, id);
    let at = &mut d.lines[level as usize];
    if w == 0 && at[0] & 0x7fff != 0 {
        emit(50, s.as_ptr(), line_key(id, level), 0);
    }
    *at = [(w | border << 15) as u16, fmt as u16];
    d.gathered = 0;
    save(s, id, d)
}

pub unsafe fn line_level(s: &State, id: usize, level: u32) -> [u32; 4] {
    if level >= 14 { return [0; 4]; }
    let [width, fmt] = read(s, id).lines[level as usize];
    [u32::from(width & 0x7fff), u32::from(fmt != 0), fmt as u32, (width >> 15) as u32]
}

pub unsafe fn release_lines(s: &State, id: usize) {
    if word(s, page(id)) == 0 { return; }
    let levels = &mut (*detail(s, id)).lines;
    for (level, entry) in levels.iter().enumerate().skip(1) {
        if entry[0] & 0x7fff != 0 {
            emit(50, s.as_ptr(), line_key(id, level as u32), 0);
        }
    }
    levels.fill([0; 2]);
    let (chain, gathered) = (&mut (*detail(s, id)).whole, &mut (*detail(s, id)).gathered);
    if *chain != 0 { emit(50, s.as_ptr(), volume_key(id, *chain as u32), 0); }
    (*chain, *gathered) = (0, 0);
}

pub unsafe fn define_image(s: &mut State, id: usize, face: usize, level: u32,
    cube: bool, reset: bool, format_override: u16) -> bool {
    if !cube && format_override == 0 && word(s, page(id)) == 0 { return true; }
    let mut d = read(s, id);
    if reset {
        d.faces = [0; 6];
        d.formats = INITIAL.formats;
    }
    if cube { d.faces[face] |= 1 << level; }
    d.formats[face][level as usize] = format_override;
    save(s, id, d)
}

pub unsafe fn level_format(s: &State, id: usize, face: usize, level: u32, default: u32) -> u32 {
    if word(s, page(id)) == 0 { return default; }
    match (*detail(s, id)).formats[face][level as usize] {
        0 => default,
        fmt => fmt as u32,
    }
}

// Compare only the sampled range. An unrelated mip below BASE_LEVEL or
// above MAX_LEVEL may legitimately have a different format.
pub unsafe fn matching_images(s: &State, id: usize, cube: bool, mask: u16) -> bool {
    if word(s, page(id)) == 0 { return !cube; }
    let d = &*detail(s, id);
    if cube && !d.faces.iter().all(|face| face & mask == mask) { return false; }
    let first = mask.trailing_zeros() as usize;
    let last = mask.ilog2() as usize;
    let format = d.formats[0][first];
    d.formats[..if cube { 6 } else { 1 }].iter().all(|face|
        face[first..=last].iter().all(|&fmt| fmt == format))
}

pub unsafe fn defined(s: &State, id: usize, face: usize, level: u32) -> bool {
    read(s, id).faces[face] & (1 << level) != 0
}

pub unsafe fn undefine_face(s: &State, id: usize, face: usize, level: u32) {
    if word(s, page(id)) != 0 {
        (*detail(s, id)).faces[face] &= !(1 << level);
    }
}

pub(super) unsafe fn levels(s: &State, id: usize) -> [f32; 4] {
    read(s, id).levels.map(|v| v as f32)
}

pub(super) unsafe fn all_faces(s: &State, id: usize, mask: u16) -> bool {
    read(s, id).faces.iter().all(|face| face & mask == mask)
}

pub(super) unsafe fn define_cube(s: &mut State, id: usize, mask: u16) -> bool {
    let mut d = read(s, id);
    d.faces = [mask; 6];
    save(s, id, d)
}

// Layered targets share the name table but have independent bindings, default
// objects and proxy levels. The last page already includes the default objects.
pub fn layered(s: &State, id: usize) -> bool {
    if id >= VOLUME { return !matches!(kind(s, id), BUFFER | RECTANGLE); }
    matches!(kind(s, id), THREE | ARRAY | CUBE_ARRAY | MS | MS_ARRAY | ROWS)
}

pub fn rows(s: &State, id: usize) -> bool {
    kind(s, id) == ROWS
}

pub fn volume_id(s: &State, t: u32) -> Option<usize> {
    let k = target(t)?;
    ((3..BUFFER_SLOT).contains(&k) || k == ROWS_SLOT).then(|| s[binding(s[UNIT] as usize, k)] as usize)
}

fn proxy_volume(t: u32) -> Option<usize> {
    match t {
        0x8070 => Some(VOLUME + 3),
        0x8c1b => Some(VOLUME + 4),
        0x900b => Some(VOLUME + 5),
        0x8c19 => Some(ROWS_PROXY),
        _ => None,
    }
}

pub unsafe fn volume_level(s: &State, id: usize, level: u32) -> [u32; 4] {
    if level >= 14 { return [0; 4]; }
    read(s, id).volumes[level as usize].map(u32::from)
}

pub unsafe fn immutable_levels(s: &State, id: usize) -> u32 {
    read(s, id).immutable as u32
}

// Each mutable mip can have an unrelated extent. Bit 18 separates these
// allocations from 1D mips, leaving bits 20..31 for the readback slice.
pub fn volume_key(id: usize, level: u32) -> u32 {
    (1 << 18) | (level << 14) | id as u32
}

unsafe fn release_layers(id: usize, detail: &Detail) {
    for (level, dims) in detail.volumes.iter().enumerate() {
        release_blocks(detail.blocks[level]);
        if !dims.contains(&0) {
            emit(50, core::ptr::null(), volume_key(id, level as u32), 0);
        }
    }
    if detail.whole != 0 {
        emit(50, core::ptr::null(), volume_key(id, detail.whole as u32), 0);
    }
}

// What holds a depth, with a stencil or without: each in the device's one
// depth and stencil format.
pub(super) fn depth_format(fmt: u32) -> bool {
    matches!(fmt, 0x1902 | 0x84f9 | 0x81a5..=0x81a7 | 0x8cac | 0x8cad | 0x88f0)
}

// How a depth is compared as it is sampled: GL_NEVER is 1 and GL_ALWAYS 8, and nought not at all.
// 1 never to 8 always, 0 where its mode is off: `always` asks for the function even then.
pub(super) fn comparison(s: &State, id: usize, always: bool) -> u32 {
    if word(s, page(id)) == 0 { return if always { LESS_EQUAL } else { 0 }; }
    let d = unsafe { &*detail(s, id) };
    if d.compare_mode == 0 && !always { 0 } else { d.compare_func as u32 - 0x1ff }
}
const LESS_EQUAL: u32 = 4;

pub(super) fn holds_depth(s: &State, id: usize) -> bool {
    let base = if word(s, page(id)) == 0 { 0. } else { unsafe { (*detail(s, id)).levels[2] } };
    depth_format(unsafe { extent(s, id, base as u32)[3] })
}

pub(super) fn depth_mode(s: &State, id: usize) -> u32 {
    if word(s, page(id)) == 0 { 0x1909 } else { unsafe { (*detail(s, id)).depth_mode as u32 } }
}

pub(super) fn depth_or_stencil(fmt: u32) -> bool {
    SIZED_LEVELS.binary_search_by_key(&fmt, |row| row[0] as u32)
        .is_ok_and(|i| SIZED_LEVELS[i][5] != 0 || SIZED_LEVELS[i][6] != 0)
}

/// Whether a program's depths of a format and a type go into a depth texture, or the error.
pub(super) fn depth_transfer(fmt: u32, format: u32, ty: u32) -> Result<(), u32> {
    let types = match format {
        0x1902 => matches!(ty, 0x1400..=0x1406 | 0x140b),
        0x84f9 => matches!(ty, 0x84fa | 0x8dad),
        _ => return Err(0x502),
    };
    if !types { return Err(0x500); }
    if (format == 0x84f9) == matches!(fmt, 0x84f9 | 0x88f0 | 0x8cad) { Ok(()) } else { Err(0x502) }
}

fn volume_transfer(s: &mut State, fmt: u32, format: u32, ty: u32) -> bool {
    if depth_format(fmt) {
        let taken = depth_transfer(fmt, format, ty);
        if let Err(code) = taken { fail(s, code); }
        return taken.is_ok();
    }
    let integer = SIZED_LEVELS.binary_search_by_key(&fmt, |row| row[0] as u32)
        .is_ok_and(|i| matches!(SIZED_LEVELS[i][8], 0x1404 | 0x1405));
    let (colour, whole) = buffer::pixels::colour_of(format);
    if depth_or_stencil(fmt) || integer != whole || matches!(format, 0x1901 | 0x1902 | 0x84f9)
        || (whole && matches!(ty, 0x1406 | 0x140b | 0x8c3b | 0x8c3e)) {
        fail(s, 0x502);
        return false;
    }
    if let Err(code) = buffer::pixels::texel_layout(colour, ty) {
        fail(s, code);
        return false;
    }
    true
}

fn fits_volume(t: u32, w: u32, h: u32, d: u32) -> bool {
    if matches!(t, 0x806f | 0x8070) {
        w.max(h).max(d) <= 2048
    } else {
        w.max(h) <= 8192 && d <= 256
    }
}

// Said of the first format that has more than the eight bits a channel it is kept in: ten, twelve
// or sixteen of RGB and RGBA.
pub(super) fn say_coarse(s: &mut State, fmt: u32) {
    if matches!(fmt, 0x8052..=0x8054 | 0x8059..=0x805b) { raster::report(s, 1 << 16, 0x1003, fmt); }
}

unsafe fn allocate_volume(
    s: &mut State, [id, level]: [u32; 2], fmt: u32, [w, h, d]: [u32; 3], solid: bool,
) {
    if w == 0 || h == 0 || d == 0 {
        emit(50, core::ptr::null(), volume_key(id as usize, level), 0);
    } else {
        allocate_storage(s, [id, level], fmt, [w, h, d], 1, solid);
    }
}

// So many levels in one storage. What was bound of the texture is another storage's from here on:
// a bind group is known by the texture's revision alone.
unsafe fn allocate_storage(
    s: &mut State, [id, level]: [u32; 2], fmt: u32, [w, h, d]: [u32; 3], levels: u32, solid: bool,
) {
    *field(s, revision(id as usize)) = serial(s);
    let key = volume_key(id as usize, level);
    if block_bytes(fmt) != 0 {
        let (w, h) = (w.next_multiple_of(4), h.next_multiple_of(4));
        emit(59, [key, w, h, d, levels, texels::named(BLOCK_ARRAYS + block_format(fmt))].as_ptr(), 6, 0);
    } else {
        emit(59, [key, w, h, d, levels, texels::named(texels::stored(fmt))].as_ptr(), 6, solid as u32);
    }
}

/// GL_MAX_TEXTURE_BUFFER_SIZE, as JavaScript has it.
const MOST_TEXELS: u32 = 1 << 23;
pub const MAX_SAMPLES: i32 = 4;

#[no_mangle]
pub unsafe extern "C" fn multisample_storage(
    s: &mut State, target_id: u32, samples: i32, fmt: u32, w: u32, h: u32, d: u32, fixed: u32,
) {
    multisample(s, target_id, samples, fmt, w, h, d, fixed, true, false);
}

#[no_mangle]
pub unsafe extern "C" fn multisample_storage_named(
    s: &mut State, target_id: u32, samples: i32, fmt: u32, w: u32, h: u32, d: u32, fixed: u32,
) {
    multisample(s, target_id, samples, fmt, w, h, d, fixed, true, true);
}

// Like the reference, keep the declared samples on a single blank level.
// The backing image uses the ordinary array path, with one slice for 2D.
#[no_mangle]
pub unsafe extern "C" fn multisample(
    s: &mut State, target_id: u32, samples: i32, fmt: u32, w: u32, h: u32, d: u32,
    fixed: u32, storage: bool, named: bool,
) {
    if !checked(s) { return; }
    let id = if named {
        let Some(id) = live(s, target_id).filter(|&i| matches!(kind(s, i), MS | MS_ARRAY)) else {
            fail(s, 0x502); return;
        };
        Some(id)
    } else {
        match target_id {
            0x9100 | 0x9102 => Some(s[binding(s[UNIT] as usize, target(target_id).unwrap())] as usize),
            0x9101 | 0x9103 if !storage => None,
            _ => { fail(s, 0x500); return; }
        }
    };
    let array = id.map_or(target_id == 0x9103, |i| kind(s, i) == MS_ARRAY);
    let sized = fmt <= u16::MAX as u32 && QUERY_FORMATS.binary_search(&(fmt as u16)).is_ok();
    let compressed = COPY_FORMATS.binary_search_by_key(&fmt, |row| row[0] as u32)
        .is_ok_and(|i| COPY_FORMATS[i][2] != 0);
    if (!array && d as i32 > 1) || compressed || (!sized && LEGACY_LEVELS.binary_search(&fmt).is_err()) {
        fail(s, 0x500); return;
    }
    if samples <= 0 || !(1..=8192).contains(&w) || !(1..=8192).contains(&h)
        || !(1..=256).contains(&d) {
        fail(s, 0x501); return;
    }
    if samples > MAX_SAMPLES { fail(s, 0x502); return; }
    let Some(id) = id else { return; };
    let mut next = read(s, id);
    if next.immutable != 0 { fail(s, 0x502); return; }
    next.volumes[0] = [w, h, d, fmt].map(|v| v as u16);
    next.samples = samples as u8;
    next.fixed = fixed != 0;
    next.immutable = storage as u16;
    if save(s, id, next) {
        drain(s);
        framebuffer::invalidate(s);
        allocate_volume(s, [id as u32, 0], fmt, [w, h, d], false);
    }
}

#[no_mangle]
pub unsafe extern "C" fn storage_3d(s: &mut State, target_or_name: u32, levels: u32, fmt: u32,
    w: u32, h: u32, d: u32, native: bool, named: bool) {
    if !checked(s) { return; }
    let (t, id, proxy) = if named {
        let Some(id) = live(s, target_or_name) else { fail(s, 0x502); return; };
        // A 1D array is given its storage by the call of two dimensions.
        if rows(s, id) { fail(s, 0x502); return; }
        let t = match kind(s, id) {
            THREE => 0x806f,
            ARRAY => 0x8c1a,
            CUBE_ARRAY => 0x9009,
            // Cube maps pass the DSA dimension check but fail the storage target check.
            SIX => { fail(s, 0x500); return; }
            _ => { fail(s, 0x502); return; }
        };
        (t, id, None)
    } else {
        let proxy = proxy_volume(target_or_name);
        let Some(id) = proxy.or_else(|| volume_id(s, target_or_name))
            .filter(|_| !matches!(target_or_name, 0x8c18 | 0x8c19)) else {
            fail(s, 0x500); return;
        };
        (target_or_name, id, proxy)
    };
    volume_storage(s, t, id, proxy, levels, fmt, [w, h, d], native);
}

/// A 1D array's, of a name or the target's own; false for any other texture.
pub unsafe fn rows_storage(s: &mut State, named: bool, target: u32, levels: u32, fmt: u32, w: u32, h: u32,
    native: bool) -> bool {
    let proxy = if named { None } else { proxy_volume(target).filter(|&id| id == ROWS_PROXY) };
    let id = if named { live(s, target) } else { proxy.or_else(|| volume_id(s, target)) };
    let Some(id) = id.filter(|&id| proxy.is_some() || rows(s, id)) else { return false; };
    volume_storage(s, 0x8c18, id, proxy, levels, fmt, [w, 1, h], native);
    true
}

unsafe fn volume_storage(s: &mut State, t: u32, id: usize, proxy: Option<usize>, levels: u32, fmt: u32,
    [w, h, d]: [u32; 3], native: bool) {
    if STORAGE_FORMATS.binary_search(&fmt).is_err() { fail(s, 0x500); return; }
    if [levels, w, h, d].iter().any(|&v| v as i32 <= 0) { fail(s, 0x501); return; }
    let solid = matches!(t, 0x806f | 0x8070);
    let largest = if solid { w.max(h).max(d) } else { w.max(h) };
    if levels > largest.ilog2() + 1 { fail(s, 0x502); return; }
    let fits = fits_volume(t, w, h, d)
        && (!matches!(t, 0x9009 | 0x900b) || (w == h && d % 6 == 0));
    if !fits && proxy.is_none() { fail(s, 0x501); return; }
    let old = read(s, id);
    if proxy.is_none() && (id >= CUBE || old.immutable != 0) { fail(s, 0x502); return; }
    let mut next = old;
    next.volumes.fill([0; 4]);
    next.blocks.fill(0);
    if fits {
        if solid && (depth_or_stencil(fmt)
            || COPY_FORMATS.binary_search_by_key(&(fmt as u16), |row| row[0])
                .is_ok_and(|i| COPY_FORMATS[i][2] != 0)) {
            fail(s, 0x502); return;
        }
        for l in 0..levels {
            let depth = if solid { (d >> l).max(1) } else { d };
            next.volumes[l as usize] = [(w >> l).max(1), (h >> l).max(1), depth, fmt]
                .map(|v| v as u16);
        }
    }
    if proxy.is_none() { next.immutable = levels as u16; }
    next.unheld = block_bytes(fmt) != 0 && !native;
    // Known for good, they are in one storage from the first.
    let together = levels > 1 && !next.unheld;
    (next.whole, next.gathered) = if together { (14, levels as u16) } else { (0, 0) };
    if !save(s, id, next) || proxy.is_some() { return; }
    say_coarse(s, fmt);
    drain(s);
    framebuffer::invalidate(s);
    release_layers(id, &old);
    if together {
        allocate_storage(s, [id as u32, 14], fmt, [w, h, d], levels, solid);
        for l in 0..levels {
            move_level(volume_key(id, l), volume_key(id, 14), l,
                next.volumes[l as usize].map(u32::from));
        }
        return;
    }
    for l in 0..levels {
        let [w, h, d, _] = next.volumes[l as usize].map(u32::from);
        if block_bytes(fmt) != 0 {
            allocate_blocks(s, [id as u32, l], fmt, [w, h, d], native);
        } else {
            allocate_volume(s, [id as u32, l], fmt, [w, h, d], solid);
        }
    }
}

// Sized compressed arrays retain the original blocks for GL readback.
pub(crate) fn block_bytes(fmt: u32) -> u32 {
    match fmt {
        0x8dbb..=0x8dbc | 0x8c4c..=0x8c4d => 8,
        0x8dbd..=0x8dbe | 0x8e8c..=0x8e8f | 0x8c4e..=0x8c4f => 16,
        _ => 0,
    }
}

unsafe fn release_blocks(address: u32) {
    if address != 0 { emit(39, core::ptr::null(), address, 0); }
}

unsafe fn allocate_blocks(
    s: &mut State, [id, level]: [u32; 2], fmt: u32, [w, h, d]: [u32; 3], native: bool,
) {
    if !native || w == 0 || h == 0 || d == 0 {
        emit(50, core::ptr::null(), volume_key(id as usize, level), 0);
        return;
    }
    allocate_storage(s, [id, level], fmt, [w, h, d], 1, false);
}

fn block_format(fmt: u32) -> u32 {
    match fmt {
        0x8dbb..=0x8dbe => fmt - 0x8dbb,
        0x8e8c..=0x8e8f => 4 + fmt - 0x8e8c,
        _ => 8 + fmt - 0x8c4c,
    }
}

fn block_size(w: u32, h: u32, d: u32, block: u32) -> Option<u32> {
    w.div_ceil(4).checked_mul(h.div_ceil(4))?.checked_mul(d)?.checked_mul(block)
        .filter(|&v| v <= i32::MAX as u32)
}

// Walk identical rows for uploads and reads. The compact side has no
// pixel-store padding, even when the source is an unpack buffer.
unsafe fn transfer_blocks(base: u32, packed: u32, block: u32, cols: u32, rows: u32,
    [x, y, z]: [u32; 3], [w, h, d]: [u32; 3], write: bool) {
    let pitch = cols.div_ceil(4) * block;
    let stride = w.div_ceil(4) * block;
    let lines = h.div_ceil(4);
    for layer in 0..d {
        for row in 0..lines {
            let at = ((z + layer) * rows.div_ceil(4) + y / 4 + row) * pitch + x / 4 * block;
            let a = (base + at) as *mut u8;
            let b = (packed + (layer * lines + row) * stride) as *mut u8;
            if write {
                core::ptr::copy_nonoverlapping(b, a, stride as usize);
            } else if base == 0 {
                core::ptr::write_bytes(b, 0, stride as usize);
            } else {
                core::ptr::copy_nonoverlapping(a, b, stride as usize);
            }
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn compressed_volume(s: &mut State, target: u32, level: u32, fmt: u32,
    w: u32, h: u32, d: u32, bytes: u32, data: u32, sub: bool, x: u32, y: u32, z: u32, native: bool) {
    if !checked(s) { return; }
    let proxy = !sub && target == 0x900b;
    let here = s[framebuffer::IMAGE_HERE] != 0;
    if s[lists::INDEX] != 0 && !lists::playing(s) && !proxy {
        let unpack = s[buffer::pixels::UNPACK] as usize;
        // Of a wrong length no blocks are read: it is refused when the list is called.
        let right = bytes != 0 && block_size(w, h, d, block_bytes(fmt)) == Some(bytes);
        let blocks = if !right || (unpack == 0 && data == 0) { 0 }
            else if unpack != 0 { buffer::read_store(s, unpack, data, bytes) }
            else { emit(38, [0, 0, 0, data].as_ptr(), bytes, 1) };
        if blocks == 0 && right && (unpack != 0 || data != 0) { fail(s, 0x505); return; }
        let head = [target, level, fmt, w, h, d, bytes, sub as u32, x, y, z, native as u32];
        let done = listed::keep(s, Listed::Blocks, &head, blocks as *const u8, if blocks == 0 { 0 } else { bytes as usize });
        if unpack == 0 { release_blocks(blocks); }
        if done { return; }
    }
    if !matches!(target, 0x8c1a | 0x9009) && !proxy {
        fail(s, if !sub && target == 0x806f { 0x502 } else { 0x500 });
        return;
    }
    let id = if proxy { proxy_volume(target) } else { volume_id(s, target) }.unwrap();
    let block = block_bytes(fmt);
    if block == 0 { fail(s, 0x502); return; }
    let mut detail = read(s, id);
    let l = level as usize;
    let [cols, rows, layers] = if sub {
        let [cols, rows, layers, internal] = volume_level(s, id, level);
        if internal != fmt { fail(s, 0x502); return; }
        if w > cols || h > rows || d > layers || x > cols-w || y > rows-h || z > layers-d {
            fail(s, 0x501); return;
        }
        if (x | y) & 3 != 0 || (w & 3 != 0 && x+w != cols) || (h & 3 != 0 && y+h != rows)
            || block_size(w, h, d, block) != Some(bytes) {
            fail(s, 0x502); return;
        }
        [cols, rows, layers]
    } else {
        // x carries the border for a definition.
        let fits = fits_volume(target, w, h, d);
        if l >= 14 || x != 0 || w.max(h).max(d) > i32::MAX as u32 || (!fits && !proxy)
            || block_size(w, h, d, block) != Some(bytes) {
            fail(s, 0x501); return;
        }
        if detail.immutable != 0 { fail(s, 0x502); return; }
        detail.volumes[l] = if fits { [w, h, d, fmt].map(|v| v as u16) } else { [0; 4] };
        detail.gathered = 0;
        detail.unheld = !native;
        if proxy { save(s, id, detail); return; }
        [w, h, d]
    };
    let unpack = if here { 0 } else { s[buffer::pixels::UNPACK] as usize };
    let present = bytes != 0 && (unpack != 0 || data != 0);
    if sub && !present { return; }
    let source = if present && unpack != 0 {
        let at = buffer::read_store(s, unpack, data, bytes);
        if at == 0 { return; }
        at
    } else if present {
        let at = if here { emit(38, core::ptr::null(), bytes, 0) } else { emit(38, [0, 0, 0, data].as_ptr(), bytes, 1) };
        if at == 0 { fail(s, 0x505); return; }
        if here { core::ptr::copy_nonoverlapping(data as *const u8, at as *mut u8, bytes as usize); }
        at
    } else { 0 };
    let old = detail.blocks[l];
    // A whole guest snapshot is already the owned, tightly packed level.
    let mut base = if sub { old } else if unpack == 0 { source } else { 0 };
    if present && base == 0 {
        let total = block_size(cols, rows, layers, block).unwrap_or(0);
        if total != 0 { base = emit(38, core::ptr::null(), total, 0); }
        if base == 0 {
            if unpack == 0 { release_blocks(source); }
            fail(s, 0x505); return;
        }
        if sub { core::ptr::write_bytes(base as *mut u8, 0, total as usize); }
    }
    detail.blocks[l] = base;
    if !save(s, id, detail) {
        if base != old { release_blocks(base); }
        if unpack == 0 && source != base { release_blocks(source); }
        return;
    }
    let key = volume_key(id, level);
    drain(s);
    if !sub {
        framebuffer::invalidate(s);
        release_blocks(old);
        allocate_blocks(s, [id as u32, level], fmt, [w, h, d], native);
    }
    if !present { return; }
    if base != source {
        transfer_blocks(base, source, block, cols, rows, [x, y, z], [w, h, d], true);
    }
    if native {
        let stride = w.div_ceil(4) * block;
        let slice = stride * h.div_ceil(4);
        for layer in 0..d {
            emit(41, [key, 0, z+layer, w.next_multiple_of(4), h.next_multiple_of(4), stride,
                source + slice*layer, slice, 0, 0, 0, x, y, 1].as_ptr(), 0, 0);
        }
    }
    if unpack == 0 && source != base { release_blocks(source); }
}

pub(crate) unsafe fn read_array_blocks(s: &mut State, id: usize, level: u32,
    origin: [u32; 3], extent: [u32; 3], bytes: u32, pack: usize, offset: u32) {
    let detail = read(s, id);
    let [cols, rows, layers, fmt] = detail.volumes[level as usize].map(u32::from);
    let base = detail.blocks[level as usize];
    if base != 0 && extent == [cols, rows, layers] && pack == 0 {
        emit(92, base as *const u32, bytes, 0);
        return;
    }
    let out = emit(38, core::ptr::null(), bytes, 0);
    if out == 0 { fail(s, 0x505); return; }
    transfer_blocks(base, out, block_bytes(fmt), cols, rows, origin, extent, false);
    if pack == 0 {
        emit(92, out as *const u32, bytes, 0);
    } else {
        buffer::write_query(s, pack, offset, core::slice::from_raw_parts(out as *const u8, bytes as usize));
    }
    release_blocks(out);
}

#[no_mangle]
pub unsafe extern "C" fn image_3d(s: &mut State, t: u32, l: u32, fmt: u32, border: u32,
    w: u32, h: u32, d: u32, format: u32, ty: u32, pixels: u32) {
    if !checked(s) { return; }
    if matches!(t, 0x8c18 | 0x8c19) { fail(s, 0x500); return; }
    if proxy_volume(t).is_none()
        && lists::save_volume(s, [0, t, l, fmt, border, 0, w, h, d, format, ty], pixels) { return; }
    define_volume(s, t, l, fmt, border, w, h, d, format, ty, pixels);
}

unsafe fn define_volume(s: &mut State, t: u32, l: u32, fmt: u32, border: u32,
    w: u32, h: u32, d: u32, format: u32, ty: u32, pixels: u32) {
    let proxy = proxy_volume(t);
    let Some(id) = proxy.or_else(|| volume_id(s, t)) else { fail(s, 0x500); return; };
    let mut detail = read(s, id);
    // Depths are in layers, never in a volume.
    let solid = matches!(t, 0x806f | 0x8070);
    if detail.immutable != 0 || (solid && depth_or_stencil(fmt)) { fail(s, 0x502); return; }
    if !volume_transfer(s, fmt, format, ty) { return; }
    let fits = fits_volume(t, w, h, d);
    if l >= 14 || border != 0 || w.max(h).max(d) > i32::MAX as u32
        || (!fits && proxy.is_none())
        || (matches!(t, 0x9009 | 0x900b) && (w != h || d % 6 != 0))
        || (LEGACY_LEVELS.binary_search(&fmt).is_err() && STORAGE_FORMATS.binary_search(&fmt).is_err()) {
        fail(s, 0x501); return;
    }
    detail.volumes[l as usize] = if fits { [w, h, d, fmt].map(|v| v as u16) } else { [0; 4] };
    if proxy.is_some() { save(s, id, detail); return; }
    upload_volume(s, id, l, [0; 3], [w, h, d], fmt, format, ty, pixels, Some(detail));
}

#[no_mangle]
pub unsafe extern "C" fn sub_image_3d(s: &mut State, t: u32, l: u32, x: u32, y: u32, z: u32,
    w: u32, h: u32, d: u32, format: u32, ty: u32, pixels: u32) {
    if !checked(s) { return; }
    if t != 0x8c18 && lists::save_volume(s, [1, t, l, x, y, z, w, h, d, format, ty], pixels) { return; }
    let Some(id) = volume_id(s, t).filter(|&id| !rows(s, id)) else { fail(s, 0x500); return; };
    sub_image_volume(s, id, l, x, y, z, w, h, d, format, ty, pixels);
}

/// What `lists::save_volume` kept of either call, done.
pub unsafe fn listed_volume(s: &mut State, args: &[u32], texels: u32) {
    let [update, t, l, a, b, c, w, h, d, format, ty] = core::array::from_fn(|k| args[k]);
    if update == 0 {
        define_volume(s, t, l, a, b, w, h, d, format, ty, texels);
    } else if let Some(id) = volume_id(s, t) {
        sub_image_volume(s, id, l, a, b, c, w, h, d, format, ty, texels);
    } else {
        fail(s, 0x500);
    }
}

/// glTexImage2D and glTexSubImage2D of a 1D array, whose height is its layers.
pub unsafe fn rows_image(s: &mut State, p: &[u32], update: bool) -> bool {
    if s[immediate::ACTIVE] != 0 { return fail(s, 0x502); }
    if update {
        let id = volume_id(s, p[0]).unwrap();
        sub_image_volume(s, id, p[1], p[2], 0, p[3], p[4], 1, p[5], p[6], p[7], p[8]);
    } else {
        define_volume(s, p[0], p[1], p[2], p[5], p[3], 1, p[4], p[6], p[7], p[8]);
    }
    true
}

/// glGenerateMipmap of an array or a volume: each layer's levels from the one before, and a
/// volume's slices from two of its.
pub unsafe fn array_mipmap(s: &mut State, id: usize) -> bool {
    let mut d = read(s, id);
    let [_, _, base, max] = d.levels;
    let first = base as usize;
    if first as f64 != base || first >= d.volumes.len() { return true; }
    let [w, h, layers, fmt] = d.volumes[first].map(u32::from);
    if w == 0 { return true; }
    let solid = is_solid(s, id);
    let kept = texels::stored(fmt);
    if block_bytes(fmt) != 0 || depth_or_stencil(fmt) || texels::whole_numbers(kept) || !texels::drawn(kept) {
        return fail(s, 0x502);
    }
    let most = if d.immutable != 0 { d.immutable as u32 - 1 } else { d.volumes.len() as u32 - 1 };
    let most_side = w.max(h).max(if solid { layers } else { 1 });
    let last = (max as u32).min(first as u32 + most_side.ilog2()).min(most);
    let size = |level: u32| {
        let by = level - first as u32;
        [(w >> by).max(1), (h >> by).max(1), if solid { (layers >> by).max(1) } else { layers }]
    };
    if d.immutable == 0 && last > first as u32 {
        for level in first as u32 + 1..=last {
            let [w, h, layers] = size(level);
            d.volumes[level as usize] = [w, h, layers, fmt].map(|v| v as u16);
            release_blocks(core::mem::take(&mut d.blocks[level as usize]));
            allocate_volume(s, [id as u32, level], fmt, [w, h, layers], solid);
        }
        d.gathered = 0;
        if !save(s, id, d) { return true; }
    }
    framebuffer::invalidate(s);
    let how = if solid { framebuffer::AVERAGED_DEEP } else if texels::filtered(kept) { 1 }
        else { framebuffer::AVERAGED };
    for level in first as u32 + 1..=last {
        let [w, h, layers] = size(level);
        for layer in 0..layers {
            let (from, z) = if solid { (0, 2. * layer as f32) } else { (layer, 0.) };
            framebuffer::transfer(s, volume_key(id, level - 1) | from << 20, volume_key(id, level) | layer << 20,
                [0, 0, w, h], [1. / w as f32, 1. / h as f32, z, 0.], how);
        }
    }
    true
}

pub fn volume_update_target(s: &State, id: usize) -> bool {
    matches!(kind(s, id), THREE | ARRAY | CUBE_ARRAY)
}

pub unsafe fn sub_image_volume(s: &mut State, id: usize, l: u32, x: u32, y: u32, z: u32,
    w: u32, h: u32, d: u32, format: u32, ty: u32, pixels: u32) {
    let [cols, rows, layers, fmt] = volume_level(s, id, l);
    if !volume_transfer(s, fmt, format, ty) { return; }
    if fmt == 0 || block_bytes(fmt) != 0 { fail(s, 0x502); return; }
    if w > cols || h > rows || d > layers || x > cols - w || y > rows - h || z > layers - d {
        fail(s, 0x501); return;
    }
    upload_volume(s, id, l, [x, y, z], [w, h, d], fmt, format, ty, pixels, None);
}

unsafe fn upload_volume(s: &mut State, id: usize, level: u32, [x, y, z]: [u32; 3],
    [w, h, d]: [u32; 3], fmt: u32, format: u32, ty: u32, pixels: u32, define: Option<Detail>) {
    if s[buffer::PLAN] == 0 { fail(s, 0x505); return; }
    let flat = rows(s, id);
    let (source, rows, stride) = match buffer::pixels::volume_upload(s, w, h, d, flat, format, ty, pixels) {
        Ok(v) => v,
        Err(code) => { fail(s, code); return; }
    };
    let store = s[buffer::pixels::UNPACK] != 0 || s[framebuffer::IMAGE_HERE] != 0;
    // One layer's, of which a 1D array's is one row of them all.
    let bytes = rows.bytes - rows.first - if flat && source != 0 { stride * (d - 1) } else { 0 };
    if !store && bytes > 0x7fff_fffc - w * h * 4 { fail(s, 0x505); return; }
    let key = volume_key(id, level);
    drain(s);
    if let Some(mut detail) = define {
        detail.gathered = 0;
        detail.unheld = false;
        let old = core::mem::take(&mut detail.blocks[level as usize]);
        if !save(s, id, detail) { return; }
        framebuffer::invalidate(s);
        release_blocks(old);
        say_coarse(s, fmt);
        let solid = kind(s, id) == THREE;
        allocate_volume(s, [id as u32, level], fmt, [w, h, d], solid);
    }
    if source == 0 { return; }
    if depth_format(fmt) {
        let [cols, lines, ..] = volume_level(s, id, level);
        for layer in 0..d {
            let given = [source + layer * stride, bytes, 0, fmt, format, 0, 0, store as u32, rows.stride,
                ty, rows.swap as u32, 0];
            let into = [key, 0, z + layer, key | (z + layer) << 20];
            encoder::draw_depth(s, into, [x, y, w, h], w == cols && h == lines, given);
        }
        return;
    }
    let colour = buffer::pixels::Colour::capture(s, fmt);
    let kept = texels::stored(fmt);
    let (row, how, more) = if !texels::four_bytes(kept) { (w * texels::bytes(kept), encoder::AS_KEPT, kept) }
        else { (w * 4, 1, colour.as_ref().map_or(0, |c| c as *const _ as u32)) };
    for layer in 0..d {
        emit(41, [key, 0, z + layer, w, h, row, source + layer * stride, bytes, how,
            fmt, format, x, y, store as u32, rows.stride, ty, rows.swap as u32, more].as_ptr(), 0, 0);
    }
}

/// The image a draw reads of a buffer's texels: as many a row as the shader takes there to be,
/// made again when the store was written since (A151).
pub unsafe fn buffer_image(s: &mut State, id: usize) -> Option<u32> {
    const ROW: u32 = 8192;
    let mut d = read(s, id);
    let BufferView { name, internal, offset, size } = d.store;
    let length = buffer::store_length(s, name as usize)?.checked_sub(offset)?;
    let (texel, format, ty) = buffer::clear_buffer::texels_of(internal)?;
    let count = (if size == 0 { length } else { size.min(length) } / texel).min(MOST_TEXELS);
    if count == 0 { return None; }
    let (from, version) = buffer::texels(s, name as usize, offset, count * texel)?;
    let key = volume_key(id, 0);
    if d.seen == version { return Some(key); }
    drain(s);
    let (w, h) = (count.min(ROW), count.div_ceil(ROW));
    let shape = [w, h, 1, internal].map(|v| v as u16);
    d.seen = version;
    if d.volumes[0] != shape {
        d.volumes[0] = shape;
        allocate_volume(s, [id as u32, 0], internal, [w, h, 1], false);
    }
    if !save(s, id, d) { return None; }
    let kept = texels::stored(internal);
    // Sixteen bits from nought to one, and three numbers, lie otherwise in the image.
    let parts = ty == 0x1403 && matches!(format, 0x1903 | 0x8227 | 0x1907 | 0x1908);
    let as_given = texels::bytes(kept) == texel && !parts;
    let how = if as_given { 0 } else if kept == 0 { 1 } else { encoder::AS_KEPT };
    // The last row may be a part of one.
    for (y, w, h) in [(0, w, count / ROW), (count / ROW, count % ROW, 1)] {
        if w == 0 || h == 0 { continue; }
        emit(41, [key, 0, 0, w, h, w * texels::bytes(kept), from + y * ROW * texel, w * texel * h, how,
            internal, format, 0, y, 1, w * texel, ty, 0, if how == 1 { 0 } else { kept }].as_ptr(), 0, 0);
    }
    Some(key)
}

// COPY_FORMATS is generated from the same view classes. Class zero
// identifies formats that can only be viewed as themselves.
fn view_class(fmt: u32) -> u16 {
    COPY_FORMATS.binary_search_by_key(&fmt, |row| row[0] as u32)
        .map_or(0, |i| COPY_FORMATS[i][1])
}

pub unsafe fn extent(s: &State, id: usize, level: u32) -> [u32; 4] {
    if layered(s, id) { return volume_level(s, id, level); }
    if is_buffer(s, id) {
        let [w, h, _, _] = volume_level(s, id, level);
        return [w, h, 1, read(s, id).store.internal];
    }
    let (w, h, fmt) = encoder::image_level(s, id, 0, level);
    [w, h, if cube(s, id) { 6 } else { 1 }, fmt]
}

#[no_mangle]
pub unsafe extern "C" fn texture_view(s: &mut State, name: u32, t: u32, original: u32,
    internal: u32, level: u32, levels: u32, layer: u32, layers: u32) {
    if !checked(s) { return; }
    if name == 0 { fail(s, 0x501); return; }
    let Some(id) = find(s, name).filter(|&i| word(s, flags(i)) == RESERVED) else {
        fail(s, 0x502); return;
    };
    let Some(from) = live(s, original) else { fail(s, 0x501); return; };
    let immutable = encoder::immutable(s, from);
    let [width, height, depth, fmt] = extent(s, from, 0);
    let src = kind(s, from);
    let dst = target(t).map_or(0, |k| KINDS[k]);
    let compatible = match src {
        ONE | THREE => dst == src,
        TWO => matches!(dst, TWO | ARRAY),
        SIX | ARRAY | CUBE_ARRAY => matches!(dst, TWO | SIX | ARRAY | CUBE_ARRAY),
        _ => false,
    };
    if immutable == 0 || fmt == 0 || !compatible
        || (fmt != internal && (view_class(fmt) == 0 || view_class(fmt) != view_class(internal))) {
        fail(s, 0x502); return;
    }
    let mut d = read(s, from);
    let (root, available, count) = if d.root == 0 {
        (from, immutable, if src == THREE { 1 } else { depth })
    } else {
        (d.root as usize, d.range[1] as u32, d.range[3] as u32)
    };
    if level >= available || layer >= count { fail(s, 0x501); return; }
    let levels = levels.min(available - level);
    let layers = layers.min(count - layer);
    if match dst {
        SIX => layers != 6,
        CUBE_ARRAY => layers % 6 != 0,
        ARRAY => false,
        _ => layers != 1,
    } { fail(s, 0x501); return; }
    if matches!(dst, SIX | CUBE_ARRAY) && width != height { fail(s, 0x502); return; }

    // Snapshot sampler parameters, flatten nested ranges and retain only
    // the root. Cube faces cannot be gathered into an array in the reference.
    let first = d.range[0] as u32 + level;
    let start = d.range[2] as u32 + layer;
    let volume = matches!(dst, THREE | ARRAY | CUBE_ARRAY);
    let [w, h, _, stored] = extent(s, root, first);
    let readable = !(cube(s, root) && volume)
        && (stored == internal || stored == 0x8058 || sized_level(stored).is_some());
    let defined = if readable { ((1u32 << levels) - 1) as u16 } else { 0 };
    d.root = root as u16;
    d.views = 0;
    d.range = [first, levels, start, layers].map(|n| n as u16);
    d.immutable = immutable as u16;
    d.faces = [if dst == SIX { defined } else { 0 }; 6];
    d.blocks.fill(0);
    (d.whole, d.gathered) = (0, 0);
    d.volumes.fill([0; 4]);
    if volume && readable {
        for l in 0..levels {
            let [x, y, z, _] = extent(s, root, first + l);
            d.volumes[l as usize] = [x, y, if dst == THREE { z } else { layers }, internal]
                .map(|n| n as u16);
        }
    }
    let mut owner = read(s, root);
    owner.views += 1;
    if !save(s, id, d) { return; }
    if !save(s, root, owner) {
        *detail(s, id) = INITIAL;
        return;
    }
    *field(s, flags(id)) = dst | sampler_flags(s, from);
    made(s, slot(s, id), name, id);
    if !volume {
        encoder::define_view(s, id, root, w, h, levels, internal, defined);
    }
    if defined == 0 || layers == 0 { return; }
    // Array/volume levels are separate GPU allocations. Flat images and
    // cubes instead index hardware mips within a single allocation.
    let separate = layered(s, root);
    for l in 0..levels {
        let (key, mip) = if volume { (volume_key(id, l), 0) } else { (id as u32, l) };
        let (source, base) = if separate { (volume_key(root, first + l), 0) }
            else { (root as u32, first + l) };
        let sample = if volume { 0 } else if separate { 1 } else { levels - l };
        emit(60, [key, mip, source, base, start, sample, layers].as_ptr(), 7, 0);
    }
}
