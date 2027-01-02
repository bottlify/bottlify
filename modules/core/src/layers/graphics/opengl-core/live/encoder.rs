/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// In-thread command encoder. The native side keeps opaque WebGPU objects.
// All offsets and lengths passed to writeBuffer here are bytes.
use super::*;

#[path = "buffer.rs"]
pub(crate) mod buffer;
const ARENA: u32 = 8 * 1024 * 1024;
const INVALID: u32 = u32::MAX;
const VERTICES: usize = named::NEAR;
const OWN: usize = named::OWN;

#[derive(Clone, Copy, PartialEq)]
struct Buffer {
    name: u32,
    offset: u32,
}
#[derive(Clone, Copy)]
struct Range {
    address: u32,
    count: u32,
    first: u32,
}

// A GL buffer's storage, mapping and name belong to its share group.
// Vertex/index bindings, transfer state and pending commands stay local.
pub struct BufferObjects {
    // Shared by WGL peers. An unrelated change may force another read,
    // but no pending readback can mark a more recent write as downloaded.
    device_revision: u32,
    buffers: named::Named<u32>,
    logical: named::Named<u32>,
    stores: named::Named<buffer::Store>,
    free: u32, // no name below it is free
    allocated: u32,
    slack: u32,
    mapped: u32,
    writable_map: usize,
    map_window: u32,
    map_free: u32,
    pub(super) watched: buffer::Watched,
}

#[repr(C)]
pub struct Encoder {
    local: BufferObjects,
    shared: *mut BufferObjects,
    images: [Image; texture::LINE + 1],
    element: u32,
    buffer_reads: [u32; VERTICES / 32], // as the state's (`BUFFER_READS`)
    elements: [u32; 512], // the buffers of indices whose names a draw's word has no room for
    far_elements: usize,
    /// Its number among the contexts that keep lists of indices, and how often its index room was
    /// begun again: a list's copy says so where it lies.
    place: [u32; 2],
    pub(super) reads: reads::Watched,
    pub(super) pipelines: pipelines::More,
    vertices: [Buffer; 16],
    rect: [u32; 11],
    pipeline: u32,
    draws: u32,
    used: u32,
    uploaded: u32,
    params: u32,
    param_start: u32,
    feedback: buffer::Feedback,
    indexed_points: [[u32; 3]; buffer::INDEXED_POINTS],
    pixels: buffer::pixels::Transfers,
    pending: u32,
    start: u32,
    bytes: u32,
    submitted: bool,
    batch_indices: bool,
    // The engine's copy of a context another thread draws: `model.mjs`.
    models: bool,
    // Bytes only what is not sent holds: of stores written anew, and texels for it.
    waiting: u32,
    // The image `fit_some` looks at next.
    looked: usize,
    recent: [Range; 8192],
    hits: u32,
    missed: u32,
    // Only the extended packets reference these native draw arguments.
    pub(super) extra: [[u32; 2]; 512],
    // PROXY_TEXTURE_2D and PROXY_TEXTURE_CUBE_MAP only describe levels.
    proxies: [[[u32; 4]; 14]; 4],
}

// A standalone encoder uses its inline table without any allocation.
// After WGL sharing the group owns the table until its last member dies.
// Its members live on one played root and execute serially.
impl core::ops::Deref for Encoder {
    type Target = BufferObjects;
    fn deref(&self) -> &BufferObjects {
        unsafe { self.shared.as_ref().unwrap_or(&self.local) }
    }
}
impl core::ops::DerefMut for Encoder {
    fn deref_mut(&mut self) -> &mut BufferObjects {
        unsafe { self.shared.as_mut().unwrap_or(&mut self.local) }
    }
}

#[no_mangle]
pub extern "C" fn encoder_size() -> u32 {
    core::mem::size_of::<Encoder>() as u32
}

#[no_mangle]
pub unsafe extern "C" fn encoder_init(e: *mut Encoder, batch_indices: bool) {
    e.write_bytes(0, 1);
    (*e).submitted = true;
    (*e).batch_indices = batch_indices;
    (*e).pixels.init();
    (*e).reset();
}

#[no_mangle]
pub unsafe extern "C" fn attach_model(s: &mut State, e: *mut Encoder) {
    encoder_init(e, false);
    (*e).models = true;
    buffer::attach_buffers(s, e as u32);
}

/// Which context this is and which round of its index room, `contexts` counting those there were.
pub(super) fn place_of(s: &State, contexts: &mut u32) -> [u32; 2] {
    let Some(e) = (unsafe { (s[buffer::PLAN] as *mut Encoder).as_mut() }) else { return [0; 2] };
    if e.place[0] == 0 {
        *contexts += 1;
        e.place[0] = *contexts;
    }
    e.place
}

pub(super) fn another_round(s: &State) {
    if let Some(e) = unsafe { (s[buffer::PLAN] as *mut Encoder).as_mut() } { e.place[1] += 1; }
}

/// Whether nothing draws this context here: a draw ends once it is checked, as it has no room
/// for its vertices, indices and parameters.
pub(super) fn modelled(s: &State) -> bool {
    unsafe { (s[buffer::PLAN] as *const Encoder).as_ref().is_some_and(|e| e.models) }
}

#[no_mangle]
pub unsafe extern "C" fn layout(e: &mut Encoder, id: usize, streams: u32, size: u32) {
    e.pipelines.set_layout(id, [streams, size]);
}

// The guest ring already holds the indices as they stood at the call.
// A matching address alone cannot prove the guest has not changed them.
#[no_mangle]
pub unsafe extern "C" fn resident(
    e: &mut Encoder,
    src: *const u32,
    dest: *mut u32,
    first: u32,
) -> u32 {
    let count = *src.add(1);
    let address = *src.add(3);
    let bucket =
        (((address >> 2).wrapping_mul(2654435761) ^ count.wrapping_mul(2246822519)) >> 19) as usize;
    let r = &mut e.recent[bucket];
    if r.count == count
        && r.address == address
        && r.first + count <= first
        && core::slice::from_raw_parts(dest.add(r.first as usize), count as usize)
            == core::slice::from_raw_parts(src.add(4), count as usize)
    {
        e.hits += 1;
        return r.first;
    }
    core::ptr::copy_nonoverlapping(src.add(4), dest.add(first as usize), count as usize);
    *r = Range {
        address,
        count,
        first,
    };
    e.missed += 1;
    first
}

/// What a draw's word says of its buffer of indices: its name, or where that is in the list.
pub(super) unsafe fn element(s: &mut State, name: u32) -> u32 {
    if name < VERTICES as u32 { return name; }
    let e = s[buffer::PLAN] as *mut Encoder;
    let elements = &(*e).elements;
    let listed = elements[..(*e).far_elements].iter().rposition(|&one| one == name);
    let at = listed.unwrap_or_else(|| {
        if (*e).far_elements == (*e).elements.len() {
            // Those on the list are in draws not sent yet, and in what the pass was last given.
            drain(s);
            (*e).element = INVALID;
            (*e).far_elements = 0;
        }
        (*e).far_elements += 1;
        (*e).elements[(*e).far_elements - 1] = name;
        (*e).far_elements - 1
    });
    FAR_ELEMENT | at as u32
}

impl Encoder {
    /// Its pipelines are others from now on.
    pub(super) fn forget_pipeline(&mut self) { self.pipeline = INVALID; }
    pub(super) fn element_name(&self, source: u32) -> u32 {
        let at = source & 8191;
        if source != INVALID && source & FAR_ELEMENT != 0 { self.elements[at as usize] } else { at }
    }
    fn reset(&mut self) {
        self.draws = 0;
        self.forget();
    }
    /// What the pass was last given is not known: a clear among its draws gave it other things.
    fn forget(&mut self) {
        self.pipeline = INVALID;
        self.element = INVALID;
        self.vertices.fill(Buffer {
            name: INVALID,
            offset: INVALID,
        });
    }
    unsafe fn commit(&mut self) {
        if self.bytes != 0 {
            let packet = [
                self.pending,
                self.start,
                self.stores[self.pending as usize].at + self.start,
                self.bytes,
            ];
            emit(31, packet.as_ptr(), 0, 0);
            self.bytes = 0;
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn hit_count(e: &Encoder) -> u32 {
    e.hits
}

// Retained and resident ranges lie within the kept prefix. A new
// write at its end must be uploaded again on both adapter paths.
pub(super) fn reclaim_indices(e: &mut Encoder, keep: u32) {
    e.uploaded = e.uploaded.min(keep * 4);
}

// The streaming index arena is append-only until a wrap or presentation.
// Chromium can take the entire suffix just before queue submission. WebKit
// validates at encode time and needs the data before drawing: what is new is
// written past all that draws of this frame read, which it leaves right
// (webkit-probe/index-order.html, a2 and f). Never change native element
// buffers here: their contents can be overwritten mid-frame.
#[no_mangle]
pub unsafe extern "C" fn stage_indices(e: &mut Encoder, count: u32) -> bool {
    if count > ARENA / 4 {
        return false;
    }
    let bytes = count * 4;
    if !e.batch_indices && bytes > e.uploaded {
        emit(27, core::ptr::null(), e.uploaded, bytes - e.uploaded);
        e.uploaded = bytes;
    }
    true
}

#[no_mangle]
pub extern "C" fn buffer_in_use(e: &Encoder, name: usize) -> bool {
    name < OWN && e.buffer_reads[name % VERTICES / 32] & (1 << (name % 32)) != 0
}

#[no_mangle]
pub unsafe extern "C" fn encode(
    e: &mut Encoder,
    list: *const u32,
    count: usize,
    fresh: bool,
    cleared: bool,
) -> bool {
    if count > 512 {
        return false;
    }
    if fresh {
        e.reset();
    } else if cleared {
        // The pass is the same, and as long as it was.
        e.forget();
    }
    for i in 0..count {
        let p = list.add(i * 48);
        let d = core::slice::from_raw_parts(p, 48);
        // Safari loses a stencil reference at a pass's 511th draw by new indices
        // (webgpu/internal/long-pass.js); Chrome, which batches them, keeps it.
        if !e.batch_indices && e.draws >= 480 && d[5] != 0 {
            emit(20, p, 0, 0);
            e.reset();
        }
        let first = e.pipeline == INVALID;
        e.draws += 1;
        e.submitted = false;
        let pipeline = d[0] & 65535;
        let source = d[0] >> 16;
        if source == 0 && d[3].checked_add(d[4]).is_none_or(|end| end > ARENA / 4) {
            return false;
        }
        if source != 0 && source != NON_INDEXED {
            let name = e.element_name(source) as usize;
            let width = if source & SHORT_INDEX != 0 { 2 } else { 4 };
            if e.pending == name as u32 {
                e.commit();
            }
            e.buffer_reads[name % VERTICES / 32] |= 1 << (name % 32);
            if name == 0
                || source >= 2 * FAR_ELEMENT
                || d[3]
                    .checked_add(d[4])
                    .is_none_or(|end| end > e.logical[name] / width)
            {
                return false;
            }
        }
        let Some([streams, bytes]) = e.pipelines.layout(pipeline as usize) else {
            return false;
        };
        if streams > 16 || bytes == 0 {
            return false;
        }
        if e.pipeline != pipeline {
            emit(21, p, pipeline, 0);
            e.pipeline = pipeline;
        }
        if first || e.rect[1..7] != d[6..12] {
            emit(22, p, 0, 0);
        }
        if first || e.rect[7..] != d[12..16] {
            emit(23, p, 0, 0);
        }
        if first || e.rect[0] != d[5] {
            emit(24, p, d[5], 0);
        }
        e.rect.copy_from_slice(&d[5..16]);
        for k in 0..streams as usize {
            let at = 16 + k * 2;
            let v = Buffer {
                name: d[at],
                offset: d[at + 1],
            };
            if (v.name as usize) < OWN {
                if e.pending == v.name && e.bytes != 0 {
                    e.commit();
                }
                e.buffer_reads[v.name as usize % VERTICES / 32] |= 1 << (v.name % 32);
            }
            if e.vertices[k] != v {
                emit(25, p.add(at), k as u32, 0);
                e.vertices[k] = v;
            }
        }
        let group = d[1] & !(instances::EXTENDED | instances::RECALLED);
        let args = if d[1] & instances::RECALLED != 0 {
            1
        } else if group == d[1] {
            0
        } else {
            e.extra[i].as_ptr() as u32
        };
        if source == NON_INDEXED {
            emit(33, p, group, args);
        } else {
            if source != e.element {
                emit(34, p, e.element_name(source), source & SHORT_INDEX);
                e.element = source;
            }
            emit(26, p, group, args);
            if source == 0 {
                e.used = e.used.max((d[3] + d[4]) * 4);
            }
        }
        // An intermediate submit does not rewind the uniform arena.
        // Leave the prefix consumed by earlier passes alone.
        if e.params == 0 || d[2] < e.param_start {
            e.param_start = d[2];
        }
        e.params = e.params.max(d[2] + bytes);
    }
    true
}

#[no_mangle]
pub unsafe extern "C" fn submit(e: &mut Encoder, wrap: bool) {
    e.waiting = 0;
    e.commit();
    e.buffer_reads.fill(0);
    // Only the referenced prefix is needed. A retained hit may precede
    // the previously sent watermark. Preserve that watermark across swaps.
    if e.batch_indices && e.used > e.uploaded {
        emit(27, core::ptr::null(), e.uploaded, e.used - e.uploaded);
        e.uploaded = e.used;
    }
    if e.params != 0 {
        emit(
            28,
            core::ptr::null(),
            e.param_start,
            e.params - e.param_start,
        );
    }
    if wrap {
        e.uploaded = 0;
        e.recent.fill(Range {
            address: 0,
            count: 0,
            first: 0,
        });
    }
    e.used = 0;
    e.params = 0;
    e.submitted = true;
    e.reset();
}

/// A context that draws and shows nothing is sent as it fills.
pub(super) unsafe fn waits(e: &mut Encoder, bytes: u32) {
    const MOST: u32 = 32 << 20;
    e.waiting = e.waiting.saturating_add(bytes);
    if e.waiting > MOST {
        e.waiting = 0;
        emit(45, core::ptr::null(), 0, 1);
    }
}

use texels::DEPTH;

// Map a GL level to texture storage and a WebGPU copy layout. CPU conversion
// is needed only for legacy components or when sampling BC is unavailable.
#[derive(Clone, Copy)]
pub(super) struct Image {
    w: u32,
    h: u32,
    levels: u32,
    format: u32,
    internal: u32,
    cube: bool,
    immutable: bool,
    defined: u16,
    // Given levels past those it had been fitted to: fitted no more.
    grown: bool,
    // Attached once: what it holds of an alpha is not only what was given.
    drawn: bool,
}
pub(super) unsafe fn share_images(s: &State, out: &mut [Image; texture::CUBE]) {
    let plan = s[buffer::PLAN] as *const Encoder;
    if !plan.is_null() {
        out.copy_from_slice(&(&(*plan).images)[..texture::CUBE]);
    }
}
unsafe fn image_slot(s: &State, plan: *const Encoder, id: usize) -> *mut Image {
    texture::shared_image(s, id)
        .unwrap_or_else(|| &raw mut (*(plan as *mut Encoder)).images[id])
}
// Like the JS renderer, test completeness against the texture's filtering
// state. Sampler objects override filtering only once an image is complete.
pub(super) unsafe fn complete(s: &State, id: usize, cube: bool) -> bool {
    let plan = s[buffer::PLAN] as *const Encoder;
    if plan.is_null() { return true; }
    if texture::apart(s, id) {
        return texture::last_level(s, id, texture::sampler_flags(s, id) & 4 != 0).is_some();
    }
    if id > texture::LINE { return false; }
    let image = *image_slot(s, plan, id);
    if image.levels == 0 || image.cube != cube || (cube && image.w != image.h) {
        return false;
    }
    let [_, _, base, max] = texture::levels(s, id);
    let first = base as u32;
    if first >= image.levels || first as f32 != base { return false; }
    let last = if texture::sampler_flags(s, id) & 4 == 0 {
        first
    } else {
        (max as u32).min(image.w.max(image.h).ilog2())
    };
    if last < first { return false; }
    let mask = ((2u32 << last) - (1u32 << first)) as u16;
    image.defined & mask == mask && texture::matching_images(s, id, cube, mask)
}

pub(super) unsafe fn draw_into(s: &State, id: usize) {
    let plan = s[buffer::PLAN] as *mut Encoder;
    if !plan.is_null() && id <= texture::LINE { (*image_slot(s, plan, id)).drawn = true; }
}
pub(super) unsafe fn drawn_opaque(s: &State, id: usize, internal: u32) -> bool {
    let plan = s[buffer::PLAN] as *const Encoder;
    // Of one of layers it is not kept, so each such is taken for drawn.
    texels::opaque(internal) && !plan.is_null()
        && (id > texture::LINE || (*image_slot(s, plan, id)).drawn)
}

// Zero denotes RGBA, one alpha only, two opaque, three intensity.
pub(super) unsafe fn base_kind(s: &State, id: usize) -> u32 {
    let plan = s[buffer::PLAN] as *const Encoder;
    if plan.is_null() || id > texture::LINE {
        return 0;
    }
    let internal = (*image_slot(s, plan, id)).internal;
    if texture::depth_format(internal) {
        return match texture::depth_mode(s, id) { 0x1906 => 1, 0x8049 => 3, _ => 2 };
    }
    match internal {
        0x1906 | 0x803b..=0x803e => 1,
        1 | 3 | 0x1907 | 0x1909 | 0x803f..=0x8042 | 0x804f..=0x8054 | 0x83f0 => 2,
        0x8049..=0x804d => 3,
        _ => 0,
    }
}
pub(super) unsafe fn forget(s: &State, id: usize) {
    let plan = s[buffer::PLAN] as *mut Encoder;
    if !plan.is_null() {
        (*image_slot(s, plan, id)) = core::mem::zeroed();
    }
}

fn padded(x: u32) -> u32 {
    (x + 3) & !3
}

// WGL passes already stored RGBA bytes, bottom row first. This entry is
// private to the adapter: no guest pointer or pixel-unpack state is involved.
#[no_mangle]
pub unsafe extern "C" fn drawable_image(
    s: &mut State, target: u32, internal: u32, width: u32, height: u32,
    address: u32, length: u32, max: u32,
) {
    if !texture::checked(s) { return; }
    let unit = unit_at(s[UNIT] as usize);
    let id = match target {
        0xde0 => texture::bound_line(s),
        0xde1 | 0x84f5 => texture::flat(s, target).unwrap(),
        0x8515..=0x851a => s[unit+1] as usize,
        _ => { fail(s, 0x500); return; }
    };
    if texture::missing(s, target) { fail(s, 0x500); return; }
    if width > 8192 || height > 8192 || length < width * height * 4
        || address == 0 || !matches!(internal, 0x1907 | 0x1908)
    {
        fail(s, 0x501);
        return;
    }
    drain(s);
    s[UNIT_TEX] = id as u32;
    let args = [target, 0, internal, width, height, 0, 0x1908, 0x1401, address];
    if !image(s, id, args.as_ptr(), 6, false, max) { fail(s, 0x502); }
}

// The driver copied a top-down surface. Flip in place before removing the
// WebGPU padding. Only the tight, bottom-up prefix is returned to WGL.
#[no_mangle]
pub unsafe extern "C" fn pack_drawable(bytes: *mut u8, width: usize, height: usize, pitch: usize) {
    let row = width * 4;
    for y in 0..height / 2 {
        core::ptr::swap_nonoverlapping(bytes.add(y * pitch), bytes.add((height - 1 - y) * pitch), row);
    }
    if row < pitch {
        for y in 1..height {
            core::ptr::copy(bytes.add(y * pitch), bytes.add(y * row), row);
        }
    }
}

// A depth's texels as numbers, on their way into it (`draw_depth`), and how those and its
// stencils are written (41).
pub(super) const GIVEN: u32 = 0x1ffff;
pub(super) const NUMBERS: u32 = 5; // one channel of floats
const DEPTH_TEXELS: u32 = 4;
const STENCILS: u32 = 5;
/// And how a colour's are, kept in more than eight bits or fewer channels (`texels.rs`).
pub(super) const AS_KEPT: u32 = 6;

/// What the program gives a buffer (3 whole, 4 a part) or a level (8 and 9 blocks, 19 and 49 blocks
/// for a part of one), for the object `UNIT_TEX` names: false where it cannot be taken.
#[no_mangle]
pub unsafe extern "C" fn given(s: &mut State, what: u32, words: *const u32, n: usize) -> bool {
    let id = s[UNIT_TEX] as usize;
    if s[buffer::PLAN] == 0 { return false; }
    let kind = match what {
        3 | 4 => {
            if what == 4 && n > 2 {
                let [start, size] = [*words.add(1), *words.add(2)];
                reads::before_write(s, id, start, start.saturating_add(size));
            }
            let e = &mut *(s[buffer::PLAN] as *mut Encoder);
            return buffer::store(e, id, words, n, what == 4, s[FAR]);
        }
        19 => 2,
        49 => 3,
        _ => what - 8,
    };
    if n < if kind == 1 { 8 } else { 9 } { return false; }
    image(s, id, words, kind, texels::can(texels::BLOCKS), texels::widest())
}

#[no_mangle]
pub unsafe extern "C" fn image(
    s: &mut State,
    id: usize,
    data: *const u32,
    kind: u32,
    bc: bool,
    max: u32,
) -> bool {
    let plan = s[buffer::PLAN] as *mut Encoder;
    if plan.is_null() {
        return false;
    }
    let blocks = 0x83f0..=0x83f3;
    if kind == 1 && !blocks.contains(&*data.add(2)) { return fail(s, 0x500); }
    if id > texture::LINE { return false; }
    let mut t = *image_slot(s, plan, id);
    let compressed = kind & 1 != 0;
    let update = matches!(kind, 2 | 3);
    let d = core::slice::from_raw_parts(data, if kind == 1 { 8 } else { 9 });
    let (target, level) = (d[0], d[1]);
    let separate = target == 0xde0 && !t.immutable;
    if separate && update {
        let [w, h, fmt, _] = texture::line_level(s, id, level);
        t.w = w;
        t.h = h;
        t.internal = fmt;
        t.levels = 1;
    }
    let (fmt, w, h, dx, dy) = if update {
        (t.internal, d[4], d[5], d[2], d[3])
    } else {
        (d[2], d[3], d[4], 0, 0)
    };
    let proxy = !update && matches!(target, 0x8063 | 0x8064 | 0x851b | 0x84f7);
    let line = matches!(target, 0xde0 | 0x8063);
    let cube = !line && !matches!(target, 0xde1 | 0x84f5 | 0x84f7);
    if !proxy && cube && !(0x8515..=0x851a).contains(&target) {
        return fail(s, 0x500);
    }
    let single = texture::rectangle(s, id) || target == 0x84f7;
    if level >= 14 || (single && level != 0) || (w | h) > i32::MAX as u32 || (!update && d[5] > u32::from(!compressed)) {
        return fail(s, 0x501);
    }
    if (line || proxy) && !update && !compressed && LEGACY_LEVELS.binary_search(&fmt).is_err()
        && SIZED_LEVELS.binary_search_by_key(&fmt, |row| row[0] as u32).is_err()
    {
        return fail(s, 0x501);
    }
    if proxy {
        if compressed {
            if !(0x83f0..=0x83f3).contains(&fmt) {
                return fail(s, 0x500);
            }
            let bytes = w.div_ceil(4) as u64 * h.div_ceil(4) as u64
                * if fmt <= 0x83f1 { 8 } else { 16 };
            if bytes != d[6] as u64 {
                return fail(s, 0x501);
            }
        }
        // No texels are read or allocated by an OpenGL capability probe.
        (*plan).proxies[proxy_slot(target)][level as usize] =
            if w > 8192 || h > 8192 { [0; 4] } else { [w, h, fmt, d[5]] };
        return true;
    }
    if !update && t.immutable { return fail(s, 0x502); }
    // WebGPU takes no bytes into a depth: what is given or copied is drawn into it.
    let depth = !compressed && texture::depth_format(fmt);
    if matches!(kind, 0 | 2) && !depth && !lists::playing(s) {
        if let Err(code) = given_for(fmt, d[6], d[7]) { return fail(s, code); }
    }
    let given = kind != 4 && (d[if kind == 1 { 7 } else { 8 }] != 0 || s[buffer::pixels::UNPACK] != 0);
    if depth {
        if let Err(code) = texture::depth_transfer(fmt, d[6], d[7]) { return fail(s, code); }
        // A list keeps an image as colours.
        let listed = kind <= 3 && lists::playing(s);
        if line || kind == 6 || (given && listed) { return fail(s, 0x502); }
    }
    if w > max.min(8192) || h > max.min(8192)
        || (kind == 1 && (w == 0 || h == 0) && blocks.contains(&fmt) && d[6] != 0)
    {
        return fail(s, 0x501);
    }
    if !line && !update && d[5] != 0 {
        return false;
    }
    let face = if cube { target - 0x8515 } else { 0 };
    if w == 0 || h == 0 {
        if !update && separate {
            texture::define_line(s, id, level, w, fmt, d[5]);
            return true;
        }
        if !update && level < t.levels {
            framebuffer::invalidate(s);
            if cube {
                texture::undefine_face(s, id, face as usize, level);
            } else {
                (*image_slot(s, plan, id)).defined &= !(1 << level);
            }
        }
        return true;
    }
    if compressed && update {
        if !(0x83f0..=0x83f3).contains(&d[6]) {
            return fail(s, 0x500);
        }
        if level >= t.levels || cube != t.cube || fmt != d[6] {
            return fail(s, 0x502);
        }
        let cols = (t.w >> level).max(1);
        let rows = (t.h >> level).max(1);
        if (dx | dy) & 3 != 0 || w > cols || h > rows || dx > cols - w || dy > rows - h {
            return fail(s, 0x501);
        }
    }
    let size = d[if update { 7 } else { 6 }];
    let block = if fmt <= 0x83f1 { 8 } else { 16 };
    if compressed
        && (!(0x83f0..=0x83f3).contains(&fmt) || size != padded(w) * padded(h) / 16 * block)
    {
        return fail(s, 0x501);
    }
    let offset = d[if kind == 1 { 7 } else { 8 }];
    let format = buffer::pixels::rgba_bytes(fmt, d[6], d[7]);
    // List operands are already unpacked and can outlive their source PBO.
    // Reapply only the destination base format, selected by the live binding.
    let listed = kind <= 3 && lists::playing(s);
    let stored = kind == 6 || (listed && !compressed);
    let (source, rows_in) = if depth && !given {
        (0, buffer::pixels::Rows::default())
    } else if listed && compressed {
        (offset, buffer::pixels::Rows { bytes: size, ..Default::default() })
    } else if stored {
        (offset, buffer::pixels::Rows { first: 0, stride: w * 4, bytes: w * h * 4, swap: false })
    } else if kind == 4 {
        // glCopyTexImage2D defines storage without reading a client image.
        (0, buffer::pixels::Rows::default())
    } else {
        match buffer::pixels::unpack(s, w, h, format, d[7], offset, compressed.then_some(size), line) {
            Ok(v) => v,
            Err(code) => return fail(s, code),
        }
    };
    let store = stored || listed || s[buffer::pixels::UNPACK] != 0
        || s[framebuffer::IMAGE_HERE] != 0;
    let bytes = rows_in.bytes - rows_in.first;
    let (gpu, level) = if separate {
        if !update && !texture::define_line(s, id, level, w, fmt, d[5]) { return true; }
        texture::physical(s, id, level)
    } else {
        (id as u32, level)
    };
    // A mutable chain may start above zero. Reserve the matching hardware
    // chain, but leave every unuploaded level undefined in GL.
    let first_upload = !update && !compressed && level != 0 && t.levels == 0;
    if !update && (level == 0 || first_upload) && !changed(s) {
        return false;
    }
    // TexImage replaces one level. Keep the other mips and their GPU texels
    // when the new 2D base fits the same storage.
    let kept = if depth { DEPTH } else if compressed { 0 } else { texels::stored(fmt) };
    let compatible = t.cube == cube && t.w == w && t.h == h && (compressed || t.format == kept);
    let preserve = compatible && (cube || (t.defined & !1 != 0 && t.internal == fmt));
    let allocate = first_upload || (!update && level == 0 && !preserve);
    if !update {
        framebuffer::invalidate(s);
    }
    if allocate {
        if !compressed { texture::say_coarse(s, fmt); }
        let (w, h) = (w << level, h << level);
        if w.max(h) > max.min(8192) {
            return false;
        }
        let format = if compressed && bc && (w | h) & 3 == 0 { (fmt - 0x83f0).max(1) } else { kept };
        t = Image {
            w,
            h,
            cube,
            immutable: false,
            defined: 0,
            format,
            internal: fmt,
            levels: if separate || single { 1 } else { 1 + w.max(h).ilog2() },
            grown: false, drawn: false,
        };
        if !separate { (*image_slot(s, plan, id)) = t; }
        emit(
            40,
            [gpu, w, h, cube as u32, t.levels, texels::named(format)].as_ptr(),
            0,
            0,
        );
    }
    if !update && !separate && !t.immutable && level >= t.levels && t.levels != 0
        && level <= t.w.max(t.h).ilog2()
    {
        grow(s, plan, id);
        t = *image_slot(s, plan, id);
    }
    if level >= t.levels || t.cube != cube {
        return false;
    }
    let (cols, rows) = ((t.w >> level).max(1), (t.h >> level).max(1));
    if update {
        // A subimage keeps the existing storage, sampler and bind groups.
        if (!compressed && !texels::plain(t.format) && !(depth && t.format == DEPTH))
            || w > cols || h > rows || dx > cols - w || dy > rows - h
        {
            return false;
        }
    } else if cols != w || rows != h {
        return false;
    }
    if !update && !separate {
        let different = if fmt == t.internal { 0 } else { fmt as u16 };
        if !texture::define_image(s, id, face as usize, level, cube, allocate, different) {
            return true;
        }
        (*image_slot(s, plan, id)).defined |= 1 << level;
    }
    // A level of another storage than the rest is no part of a texture that can be sampled.
    if source == 0 || (!update && !separate && !compressed && t.format != kept) {
        return line || !update;
    }
    let colour = if stored || depth { None } else { buffer::pixels::Colour::capture(s, fmt) };
    let (x, y, row, convert) = if stored && !compressed && !texels::four_bytes(t.format) {
        (w, h, w * texels::bytes(t.format), AS_KEPT)
    } else if stored {
        (w, h, w * 4, u32::from(listed && !matches!(fmt, 0x1908 | 0x8058 | 0x8d7c | 4)))
    } else if depth {
        let format = [source, bytes, 0, fmt, format, 0, 0, store as u32, rows_in.stride, d[7],
            rows_in.swap as u32, 0];
        let into = [id as u32, level, face, id as u32 | level << 20 | face << 24];
        draw_depth(s, into, [dx, dy, w, h], w == cols && h == rows, format);
        return true;
    } else if !compressed && !texels::four_bytes(t.format) {
        (w, h, w * texels::bytes(t.format), AS_KEPT)
    } else if compressed && t.format != 0 {
        (padded(w), padded(h), padded(w) / 4 * block, 0)
    } else {
        let op = if compressed {
            2
        } else if colour.is_some() || d[6] != 0x1908 || d[7] != 0x1401 || fmt != 0x8058 || rows_in.stride < w * 4 {
            1
        } else {
            0
        };
        (w, h, if op == 0 { rows_in.stride } else { w * 4 }, op)
    };
    if convert != 0 && !store && bytes > 0x7fff_fffc - w * h * 16 {
        return fail(s, 0x505);
    }
    // A queue write to reused storage must follow draws sampling the old level.
    if !update && !cube && !allocate && t.defined & (1 << level) != 0 {
        emit(45, core::ptr::null(), 0, 0);
    }
    emit(
        41,
        [
            gpu,
            level,
            face,
            x,
            y,
            row,
            source,
            bytes,
            convert,
            fmt,
            // A list has its images as eight bits a channel.
            if stored { 0x1908 } else if convert == AS_KEPT { d[6] } else { format },
            dx,
            dy,
            store as u32,
            rows_in.stride,
            if stored { 0x1401 } else { d[7] },
            rows_in.swap as u32,
            // The synchronous sink passes this snapshot back to unpack_colour.
            if convert == AS_KEPT { t.format } else { colour.as_ref().map_or(0, |c| c as *const _ as u32) },
        ]
        .as_ptr(),
        0,
        0,
    );
    if !(*plan).submitted { waits(&mut *plan, w * h * 4); }
    true
}

// Copy from the read framebuffer without rebinding a texture on the active
// unit. A cube map destination is addressed by layer, as in DSA 3D updates.
#[no_mangle]
pub unsafe extern "C" fn copy_named(
    s: &mut State, dimensions: u32, name: u32, level: u32,
    dx: u32, dy: u32, face: u32, x: u32, y: u32, w: u32, h: u32,
) {
    if !texture::checked(s) { return; }
    let Some(id) = texture::live(s, name) else { fail(s, 0x502); return; };
    if dimensions == 2 && texture::rows(s, id) { return copy_rows(s, id, &[0, level, dx, dy, x, y, w, h]); }
    let cube = texture::cube(s, id);
    if texture::is_buffer(s, id) || texture::line(s, id) || dimensions != if cube { 3 } else { 2 } {
        fail(s, 0x502); return;
    }
    if face >= 6 { fail(s, 0x501); return; }
    let target = if cube { 0x8515 + face } else { 0xde1 };
    copy_region(s, id, face, &[target, level, dx, dy, x, y, w, h]);
}

pub(super) unsafe fn copy_bound(s: &mut State, unit: usize, p: &[u32], define: bool) {
    let (id, face) = match p[0] {
        0x8c18 => {
            let id = texture::volume_id(s, p[0]).unwrap();
            if !define { return copy_rows(s, id, p); }
            let args = [p[0], p[1], p[2], p[5], p[6], p[7], 0x1908, 0x1401, 0];
            if texture::rows_image(s, &args, false) && s[GL_ERROR] == 0 {
                copy_rows(s, id, &[p[0], p[1], 0, 0, p[3], p[4], p[5], p[6]]);
            }
            return;
        }
        0xde1 | 0x84f5 => (texture::flat(s, p[0]).unwrap(), 0),
        0x8515..=0x851a => (s[unit + 1] as usize, p[0] - 0x8515),
        // Right, and not done: said, and no error of the program's. A copy of rows is for an image.
        0xde0 if p[if define { 6 } else { 7 }] == 1 => {
            let id = texture::bound_line(s);
            if p[1] >= 14 || p[if define { 5 } else { 6 }] > 8192 { fail(s, 0x501); return; }
            if if define { whole_format(p[2]) } else { texture::line_level(s, id, p[1])[0] == 0 } {
                fail(s, 0x502); return;
            }
            left_out(s, if define { 1003 } else { glCopyTexSubImage2D });
            return;
        }
        _ => { fail(s, 0x500); return; }
    };
    if !define {
        copy_region(s, id, face, p);
        return;
    }
    if immutable(s, id) != 0 { fail(s, 0x502); return; }
    let (level, fmt, w, h, border) = (p[1], p[2], p[5], p[6], p[7]);
    let sized = SIZED_LEVELS.binary_search_by_key(&fmt, |row| row[0] as u32);
    if level >= 14 || (level != 0 && texture::rectangle(s, id)) || w > 8192 || h > 8192
        || border > sized.is_err() as u32
        || (sized.is_err() && LEGACY_LEVELS.binary_search(&fmt).is_err())
    {
        fail(s, 0x501); return;
    }
    if whole_format(fmt) { fail(s, 0x502); return; }
    let depth = texture::depth_format(fmt);
    let Some((cols, rows, src)) = copied_from(s, depth) else { return; };
    if src != 0 && src & 0x1ffff == id as u32 { fail(s, 0x502); return; }
    if s[buffer::PLAN] == 0 { return; }
    drain(s);
    s[UNIT_TEX] = id as u32;
    let (format, ty) = match (depth, framebuffer::kind(fmt)) {
        (true, 6) => (0x84f9, 0x84fa),
        (true, _) => (0x1902, 0x1405),
        _ => (0x1908, 0x1401),
    };
    let args = [p[0], level, fmt, w, h, 0, format, ty, 0];
    if !image(s, id, args.as_ptr(), 4, false, 8192) {
        // Of a level that fits no chain.
        if s[GL_ERROR] == 0 { left_out(s, 1003); }
        return;
    }
    if w == 0 || h == 0 || image_level(s, id, face as usize, level).0 == 0 { return; }
    if depth { depth_copied(s, fmt); }
    blit(s, id, level, face, &[0, 0, p[3], p[4], w, h], cols, rows, src, depth);
}

// Each row of what is read is a layer.
unsafe fn copy_rows(s: &mut State, id: usize, p: &[u32]) {
    let [cols, _, layers, internal] = texture::volume_level(s, id, p[1]);
    if internal == 0 || texture::block_bytes(internal) != 0 { fail(s, 0x502); return; }
    if !valid_copy(s, cols, layers, internal, &p[2..]) || texture::depth_or_stencil(internal) { return; }
    let Some((width, height, src)) = framebuffer::source(s) else { return; };
    drain(s);
    for k in 0..p[7] {
        let rect = [p[2], 0, p[4], (p[5] as i32 + k as i32) as u32, p[6], 1];
        blit(s, texture::volume_key(id, p[1]) as usize, 0, p[3] + k, &rect, width, height, src, false);
    }
}

unsafe fn copy_region(s: &mut State, id: usize, face: u32, p: &[u32]) {
    let (cols, rows, internal) = image_level(s, id, face as usize, p[1]);
    let depth = texture::depth_format(internal);
    if cols == 0 || !(depth || colour_storage(s, id)) { fail(s, 0x502); return; }
    if !valid_copy(s, cols, rows, internal, &p[2..]) { return; }
    let Some((width, height, src)) = copied_from(s, depth) else { return; };
    if src != 0 && src & 0x1ffff == id as u32 { fail(s, 0x502); return; }
    drain(s);
    if depth { depth_copied(s, internal); }
    blit(s, id, p[1], face, &p[2..], width, height, src, depth);
}

// What a copy reads: the depth for a depth's level, else the colour.
unsafe fn copied_from(s: &mut State, depth: bool) -> Option<(u32, u32, u32)> {
    if depth { framebuffer::depth_source(s) } else { framebuffer::source(s) }
}

// WebGPU takes no bytes into a depth: they are written to an image of numbers, which is drawn into
// it. The stencils it takes, of a whole level, and ahead of every command not sent. `into`: the
// image, its level and layer, and the three as a pass names them.
pub(super) unsafe fn draw_depth(
    s: &mut State, into: [u32; 4], rect: [u32; 4], whole: bool, given: [u32; 12],
) {
    let [id, level, face, drawn] = into;
    let [x, y, w, h] = rect;
    let write = |key, level, face, row, how| {
        let mut words = [key, level, face, w, h, row, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        words[6..].copy_from_slice(&given);
        words[8] = how;
        emit(41, words.as_ptr(), 0, 0);
    };
    if framebuffer::kind(given[3]) == 6 {
        if whole {
            emit(45, core::ptr::null(), 0, 0);
            write(id, level, face, w, STENCILS);
        } else {
            depth_copied(s, given[3]);
        }
    }
    emit(40, [GIVEN, w, h, 0, 1, texels::named(NUMBERS)].as_ptr(), 0, 0);
    write(GIVEN, 0, 0, w * 4, DEPTH_TEXELS);
    let (a, b) = (1. / w as f32, 1. / h as f32);
    let transform = [a, b, -(x as f32) * a, -(y as f32) * b];
    framebuffer::transfer(s, GIVEN, drawn, rect, transform, framebuffer::DEEP);
    emit(50, core::ptr::null(), GIVEN, 0);
}

/// Part of a depth, `[x, y, w, h]` from the lowest row, drawn as numbers into the image GIVEN, whose
/// bytes the device gives; it is let go of once what is asked of it is sent.
pub(super) unsafe fn numbers_of_depth(s: &mut State, src: u32, [width, height]: [u32; 2], [x, y, w, h]: [u32; 4]) {
    emit(40, [GIVEN, w, h, 0, 1, texels::named(NUMBERS)].as_ptr(), 0, 0);
    let (a, b) = (1. / width as f32, 1. / height as f32);
    let (c, d) = (x as f32 * a, y as f32 * b);
    let transform = if src == 0 { [a, -b, c, 1. - d] } else { [a, b, c, d] };
    framebuffer::transfer(s, src, GIVEN, [0, 0, w, h], transform, framebuffer::LOADED);
}

// A draw writes no stencil, so that of a copy stays what it was.
fn depth_copied(s: &mut State, internal: u32) {
    if framebuffer::kind(internal) == 6 { raster::report(s, 1 << 15, 0x84f9, 0); }
}

pub(super) unsafe fn copy_layer(s: &mut State, p: &[u32]) {
    let Some(id) = texture::volume_id(s, p[0]) else { fail(s, 0x500); return; };
    let (level, z) = (p[1], p[4]);
    let [cols, rows, layers, internal] = texture::volume_level(s, id, level);
    if internal == 0 || texture::block_bytes(internal) != 0 { fail(s, 0x502); return; }
    if z >= layers { fail(s, 0x501); return; }
    let rect = [p[2], p[3], p[5], p[6], p[7], p[8]];
    if !valid_copy(s, cols, rows, internal, &rect) || texture::depth_or_stencil(internal) { return; }
    let Some((width, height, src)) = framebuffer::source(s) else { return; };
    // Each volume level has its own device texture with just one mip.
    let key = texture::volume_key(id, level);
    drain(s);
    blit(s, key as usize, 0, z, &rect, width, height, src, false);
}

/// The error of texels of this format and type for a level of colours: of a depth's, of a packed
/// type with other parts than the format, and of whole numbers for a level of others.
pub(super) fn given_for(internal: u32, format: u32, ty: u32) -> Result<(), u32> {
    if matches!(format, 0x1901 | 0x1902 | 0x84f9) { return Err(0x502); }
    buffer::pixels::texel_error(format, ty)?;
    if matches!(format, 0x8228 | 0x8d94..=0x8d9b) == whole_format(internal) { Ok(()) } else { Err(0x502) }
}

/// Whether a level of a format is of integers.
fn whole_format(internal: u32) -> bool {
    SIZED_LEVELS.binary_search_by_key(&internal, |row| row[0] as u32)
        .is_ok_and(|i| matches!(SIZED_LEVELS[i][8], 0x1404 | 0x1405))
}

fn valid_copy(s: &mut State, cols: u32, rows: u32, internal: u32, rect: &[u32]) -> bool {
    let (dx, dy, w, h) = (rect[0], rect[1], rect[4], rect[5]);
    if w > cols || h > rows || dx > cols - w || dy > rows - h {
        fail(s, 0x501); return false;
    }
    if whole_format(internal) { fail(s, 0x502); return false; }
    w != 0 && h != 0
}

// Destination bounds have been checked. Clip only the source and send the
// complete transfer to the GPU adapter without a second trip through JS.
unsafe fn blit(
    s: &mut State, id: usize, level: u32, face: u32, p: &[u32], width: u32, height: u32, src: u32, depth: bool,
) {
    let (dx, dy) = (p[0], p[1]);
    let (x, y) = (p[2] as i32 as i64, p[3] as i32 as i64);
    let (left, bottom) = ((-x).max(0), (-y).max(0));
    let cols = (p[4] as i64).min(width as i64 - x) - left;
    let rows = (p[5] as i64).min(height as i64 - y) - bottom;
    if cols <= 0 || rows <= 0 { return; }
    if depth {
        let (a, b) = (1. / width as f32, 1. / height as f32);
        let (c, d) = ((x - dx as i64) as f32 * a, (y - dy as i64) as f32 * b);
        let transform = if src == 0 { [a, -b, c, 1. - d] } else { [a, b, c, d] };
        let rect = [dx + left as u32, dy + bottom as u32, cols as u32, rows as u32];
        let into = id as u32 | level << 20 | face << 24;
        framebuffer::transfer(s, src, into, rect, transform, framebuffer::DEEP);
        return;
    }
    // A copy between textures changes neither format nor alpha, and a window's rectangle is drawn by its own way.
    let into = id as u32 | level << 20 | face << 24;
    let drawn_as = |kept| if texels::four_bytes(kept) { 0 } else { kept };
    // Into one with no alpha what lies in its place is copied as it is: nothing reads it. A pass
    // costs a software adapter seven times such a copy.
    let bare = src != 0 && id <= texture::LINE && framebuffer::opaque(s, into);
    if bare { draw_into(s, id); }
    let solid = !bare && framebuffer::solid(s, src, into);
    if src != 0 && (solid
        || drawn_as(framebuffer::kept_in(s, src)) != drawn_as(framebuffer::kept_in(s, into)))
    {
        let (a, b) = (1. / width as f32, 1. / height as f32);
        let transform = [a, b, (x - dx as i64) as f32 * a, (y - dy as i64) as f32 * b];
        let rect = [dx + left as u32, dy + bottom as u32, cols as u32, rows as u32];
        framebuffer::transfer(s, src, into, rect, transform, 0);
        return;
    }
    framebuffer::ready_transfers(s);
    let delta = ((y - dy as i64) as u32) << 16 | ((x - dx as i64) as u32 & 65535);
    emit(
        42,
        [id as u32, level, dx + left as u32, dy + bottom as u32,
            cols as u32, rows as u32, delta, solid as u32].as_ptr(),
        src,
        face,
    );
}

fn proxy_slot(target: u32) -> usize {
    match target { 0x8063 => 2, 0x851b => 1, 0x84f7 => 3, _ => 0 }
}

pub(super) unsafe fn proxy_level(s: &State, target: u32, level: u32) -> [u32; 4] {
    let plan = s[buffer::PLAN] as *const Encoder;
    if plan.is_null() || level >= 14 {
        return [0; 4];
    }
    (*plan).proxies[proxy_slot(target)][level as usize]
}

// A texture query can inspect compressed and incomplete images, too.
// Keep the original internal format even if the device stores decoded RGBA.
pub(super) unsafe fn image_level(
    s: &State, id: usize, face: usize, level: u32,
) -> (u32, u32, u32) {
    let plan = s[buffer::PLAN] as *const Encoder;
    if plan.is_null() || id > texture::LINE {
        return (0, 0, 0);
    }
    let t = *image_slot(s, plan, id);
    if !t.immutable && texture::line(s, id) {
        let [w, h, fmt, _] = texture::line_level(s, id, level);
        return (w, h, fmt);
    }
    if level >= t.levels || t.defined & (1 << level) == 0
        || (t.cube && !texture::defined(s, id, face, level))
    {
        return (0, 0, 0);
    }
    let internal = texture::level_format(s, id, if t.cube { face } else { 0 }, level, t.internal);
    ((t.w >> level).max(1), (t.h >> level).max(1), internal)
}

pub(super) unsafe fn attachment(s: &State, id: usize, level: u32, face: u32) -> (u32, u32, u32) {
    let plan = s[buffer::PLAN] as *const Encoder;
    if plan.is_null() {
        return (0, 0, 0);
    }
    let t = *image_slot(s, plan, id);
    if t.defined & (1 << level) == 0
        || (t.format != DEPTH && !texels::drawn(t.format))
        || matches!(t.internal, 0x83f0..=0x83f3)
        || (t.cube && !texture::defined(s, id, face as usize, level))
    {
        return (0, 0, 0);
    }
    let bits = if t.format == DEPTH { framebuffer::kind(t.internal) } else { 1 };
    ((t.w >> level).max(1), (t.h >> level).max(1), bits)
}
pub(super) unsafe fn mipmap(s: &mut State, id: usize) -> bool {
    let plan = s[buffer::PLAN] as *mut Encoder;
    if plan.is_null() {
        return false;
    }
    let [_, _, base, max] = texture::levels(s, id);
    let first = base as u32;
    if first as f32 != base {
        return true;
    }
    let (width, height, internal) = image_level(s, id, 0, first);
    if width == 0 {
        return true;
    }
    let t = *image_slot(s, plan, id);
    // Like the JS context, validate the selected cube even for an empty range.
    if t.cube && (width != height || !texture::matching_images(s, id, true, 1 << first)) {
        return fail(s, 0x502);
    }
    let separate = texture::line(s, id) && !t.immutable;
    let limit = if separate {
        13
    } else if t.immutable {
        t.levels - 1
    } else {
        t.w.max(t.h).ilog2()
    };
    let last = (max as u32).min(first + width.max(height).ilog2()).min(limit);
    if last <= first {
        return true;
    }
    if !texels::plain(t.format) || texels::whole_numbers(t.format) || (separate && texture::line_level(s, id, first)[3] != 0) {
        return false;
    }
    if !separate && last >= t.levels { grow(s, plan, id); }
    framebuffer::invalidate(s);
    let faces = if t.cube { 6 } else { 1 };
    for face in 0..faces {
        let key = |s: &State, level| {
            let (image, mip) = texture::physical(s, id, level);
            // Zero denotes the window. Tag the default 2D object outside
            // the device image index so level zero still addresses a texture.
            let index = if image == 0 { 1 << 19 } else { image };
            index | (mip << 20) | ((face as u32) << 24)
        };
        let mut src = key(s, first);
        for l in first + 1..=last {
            let w = (width >> (l - first)).max(1);
            let h = (height >> (l - first)).max(1);
            let dst = key(s, l);
            if separate {
                // Mutable 1D levels are independent single-mip images.
                if !texture::define_line(s, id, l, w, internal, 0) {
                    return true;
                }
                emit(40, [dst, w, 1, 0, 1, texels::named(texels::stored(internal))].as_ptr(), 0, 0);
            }
            framebuffer::transfer(
                s,
                src,
                dst,
                [0, 0, w, h],
                [1. / w as f32, 1. / h as f32, 0., 0.],
                if texels::filtered(t.format) { 1 } else { framebuffer::AVERAGED },
            );
            if !separate {
                let different = if internal == t.internal { 0 } else { internal as u16 };
                if !texture::define_image(s, id, face, l, t.cube, false, different) {
                    return true;
                }
                (*image_slot(s, plan, id)).defined |= 1 << l;
            }
            src = dst;
        }
    }
    true
}

/// Has the device keep an image so that a shader may store into it, where it does not yet: then
/// what was bound of it is another's.
pub(super) unsafe fn store_into(s: &mut State, key: u32, level: u32) {
    if emit(99, core::ptr::null(), key, level) != 0 {
        framebuffer::invalidate(s);
        s[GROUPS..texture::NAMES].fill(0);
        emit(15, s.as_ptr(), 0, 0);
    }
}

// A mutable image is made with room for its whole chain, as what it will have
// is not known. A quarter of it is never used where only the first level came:
// between frames such a one is cut to the levels it has, and made whole again
// if more come.
unsafe fn resize_chain(s: &mut State, plan: *mut Encoder, id: usize, levels: u32) {
    drain(s);
    framebuffer::invalidate(s);
    let unit = core::mem::replace(&mut s[UNIT_TEX], id as u32);
    changed(s);
    s[UNIT_TEX] = unit;
    (*image_slot(s, plan, id)).levels = levels;
    emit(64, core::ptr::null(), id as u32, levels);
}
unsafe fn grow(s: &mut State, plan: *mut Encoder, id: usize) {
    let t = &mut *image_slot(s, plan, id);
    t.grown = true;
    let levels = 1 + t.w.max(t.h).ilog2();
    resize_chain(s, plan, id, levels);
}
/// Once a frame, before its commands: the next few of the images, all of them in
/// some hundred frames. An image of one frame alone is gone by then, and a copy
/// amid a frame would cut its pass.
pub(super) unsafe fn fit_some(s: &mut State) {
    const LOOKED_AT: usize = 64;
    const COPIED: usize = 8;
    let plan = s[buffer::PLAN] as *mut Encoder;
    if plan.is_null() { return; }
    let mut copied = 0;
    for _ in 0..LOOKED_AT {
        let id = (*plan).looked;
        (*plan).looked = if id == texture::LINE { 0 } else { id + 1 };
        let t = *image_slot(s, plan, id);
        let levels = 16 - t.defined.leading_zeros();
        if t.immutable || t.grown || levels == 0 || levels >= t.levels
            || framebuffer::drawn_into(s, id)
        {
            continue;
        }
        resize_chain(s, plan, id, levels);
        copied += 1;
        if copied == COPIED { return; }
    }
}

pub(super) unsafe fn immutable(s: &State, id: usize) -> u32 {
    if texture::layered(s, id) { return texture::immutable_levels(s, id); }
    let plan = s[buffer::PLAN] as *const Encoder;
    if plan.is_null() || id > texture::LINE { return 0; }
    let image = *image_slot(s, plan, id);
    if image.immutable { texture::immutable_levels(s, id).max(image.levels) } else { 0 }
}

// A view has a local mip mask and dimensions, but reports its original's
// immutable level count. No allocation or binding change accompanies it.
pub(super) unsafe fn define_view(s: &mut State, id: usize, root: usize, w: u32, h: u32,
    levels: u32, internal: u32, defined: u16) {
    let plan = s[buffer::PLAN] as *mut Encoder;
    let format = image_storage(s, root);
    (*image_slot(s, plan, id)) = Image { w, h, levels, format, internal,
        cube: texture::cube(s, id), immutable: true, defined, grown: false, drawn: false };
    *texture::field(s, texture::revision(id)) = texture::serial(s);
}

// An immutable chain owns one allocation. Defining it does not bind it,
// upload texels or read the current pixel unpack buffer.
#[no_mangle]
pub unsafe extern "C" fn storage_1d(s: &mut State, target: u32, levels: u32, internal: u32, w: u32) {
    texture_storage(s, false, 1, target, levels, internal, w, 1, false);
}

#[no_mangle]
pub unsafe extern "C" fn storage_2d(s: &mut State, dimensions: u32, target: u32,
    levels: u32, internal: u32, w: u32, h: u32, bc: bool) {
    let named = dimensions != 0;
    if texture::checked(s) && texture::rows_storage(s, named, target, levels, internal, w, h, bc) { return; }
    texture_storage(s, named, if named { dimensions } else { 2 }, target, levels, internal, w, h, bc);
}

unsafe fn texture_storage(s: &mut State, named: bool, dimensions: u32, target: u32,
    levels: u32, internal: u32, w: u32, h: u32, bc: bool) {
    if !texture::checked(s) { return; }
    let plan = s[buffer::PLAN] as *mut Encoder;
    if plan.is_null() { fail(s, 0x505); return; }
    let proxy = !named && matches!(target, 0x8063 | 0x8064 | 0x851b | 0x84f7);
    let (id, cube) = if named {
        let Some(id) = texture::live(s, target) else { fail(s, 0x502); return; };
        if texture::is_buffer(s, id) || texture::layered(s, id)
            || dimensions != if texture::line(s, id) { 1 } else { 2 } {
            fail(s, 0x502); return;
        }
        (id, texture::cube(s, id))
    } else {
        let unit = unit_at(s[UNIT] as usize);
        match (dimensions, target) {
            (1, 0xde0 | 0x8063) => (texture::bound_line(s), false),
            (2, 0xde1 | 0x8064) => (s[unit] as usize, false),
            (2, 0x84f5 | 0x84f7) => (texture::flat(s, 0x84f5).unwrap(), false),
            (2, 0x8513 | 0x851b) => (s[unit + 1] as usize, true),
            _ => { fail(s, 0x500); return; }
        }
    };
    if STORAGE_FORMATS.binary_search(&internal).is_err() { fail(s, 0x500); return; }
    if levels as i32 <= 0 || w as i32 <= 0 || h as i32 <= 0 { fail(s, 0x501); return; }
    let single = texture::rectangle(s, id);
    if levels > if single { 1 } else { w.max(h).ilog2() + 1 } { fail(s, 0x502); return; }
    let fits = w <= 8192 && h <= 8192 && (!cube || w == h);
    if proxy {
        let images = &mut (*plan).proxies[proxy_slot(target)];
        images.fill([0; 4]);
        if fits {
            for i in 0..levels as usize {
                images[i] = [(w >> i).max(1), (h >> i).max(1), internal, 0];
            }
        }
        return;
    }
    if !fits { fail(s, 0x501); return; }
    if id == 0 || id >= texture::CUBE || immutable(s, id) != 0 {
        fail(s, 0x502); return;
    }
    let defined = ((1u32 << levels) - 1) as u16;
    if cube && !texture::define_cube(s, id, defined) { return; }
    drain(s);
    framebuffer::invalidate(s);
    if dimensions == 1 { texture::release_lines(s, id); }
    s[UNIT_TEX] = id as u32;
    changed(s);
    let format = if texture::depth_format(internal) { DEPTH } else if bc && (w | h) & 3 == 0
        && (0x83f0..=0x83f3).contains(&internal) {
        (internal - 0x83f0).max(1)
    } else { texels::stored(internal) };
    texture::say_coarse(s, internal);
    (*image_slot(s, plan, id)) = Image { w, h, levels, format, internal, cube, immutable: true, defined,
        grown: false, drawn: false };
    emit(40, [id as u32, w, h, cube as u32, levels, texels::named(format)].as_ptr(), 0, 0);
}

// DSA updates target the named slot. The ordinary upload path still owns
// unpack buffers, pixel conversion, ordering against queued draws and BC.
#[no_mangle]
pub unsafe extern "C" fn named_sub_image(
    s: &mut State, dimensions: u32, name: u32, level: u32,
    x: u32, y: u32, z: u32, w: u32, h: u32, depth: u32,
    format: u32, ty: u32, source: u32, compressed: bool,
) {
    if !texture::checked(s) { return; }
    let Some(id) = texture::live(s, name) else { fail(s, 0x502); return; };
    if dimensions == 3 && !compressed && texture::volume_update_target(s, id) {
        return texture::sub_image_volume(s, id, level, x, y, z, w, h, depth, format, ty, source);
    }
    if dimensions == 2 && !compressed && texture::rows(s, id) {
        return texture::sub_image_volume(s, id, level, x, 0, y, w, 1, h, format, ty, source);
    }
    let cube = texture::cube(s, id);
    if texture::is_buffer(s, id)
        || dimensions != if cube { 3 } else if texture::line(s, id) { 1 } else { 2 } {
        fail(s, 0x502); return;
    }
    if z > 6 || depth > 6 - z || (compressed && depth == 0) {
        fail(s, 0x501); return;
    }
    if depth == 0 { return; }
    if compressed && ty % depth != 0 { fail(s, 0x502); return; }
    let count = if compressed { ty / depth } else { ty };
    let mut stride = 0;
    for face in z..z+depth {
        let target = if cube { 0x8515 + face } else if dimensions == 1 { 0xde0 } else { 0xde1 };
        let mut args = [target, level, x, y, w, h, format, count, source];
        if !validate_update(s, id, &args, compressed) { return; }
        if face == z && depth > 1 {
            stride = if compressed {
                count
            } else {
                let (_, layout) = match buffer::pixels::unpack(s, w, h, format, ty, source, None, false) {
                    Ok(v) => v,
                    Err(code) => { fail(s, code); return; }
                };
                let rows = buffer::pixels::query(s, 0x806e).unwrap_or(0) as u32;
                let Some(step) = layout.stride.checked_mul(if rows == 0 { h } else { rows })
                    else { fail(s, 0x502); return; };
                step
            };
        }
        let Some(address) = stride.checked_mul(face-z).and_then(|off| source.checked_add(off))
            else { fail(s, 0x502); return; };
        args[8] = address;
        drain(s);
        s[UNIT_TEX] = id as u32;
        if !given(s, if compressed { 49 } else { 19 }, args.as_ptr(), 9) { fail(s, 0x502); return; }
    }
}

// Refuse invalid boxes before the adapter starts a queue write. Missing
// objects and out-of-range updates are guest errors, not decoder failures.
pub(super) unsafe fn validate_update(s: &mut State, id: usize, p: &[u32], compressed: bool) -> bool {
    if s[buffer::PLAN] == 0 { return true; }
    let face = match p[0] {
        0xde0 | 0xde1 | 0x84f5 => 0,
        0x8515..=0x851a => (p[0] - 0x8515) as usize,
        _ => { fail(s, 0x500); return false; }
    };
    if compressed && !(0x83f0..=0x83f3).contains(&p[6]) {
        fail(s, 0x500); return false;
    }
    let (cols, rows, internal) = image_level(s, id, face, p[1]);
    if internal == 0 || (compressed && p[6] != internal) {
        fail(s, 0x502); return false;
    }
    if p[4] > cols || p[5] > rows || p[2] > cols-p[4] || p[3] > rows-p[5] {
        fail(s, 0x501); return false;
    }
    if !compressed {
        let of = if texture::depth_format(internal) { texture::depth_transfer(internal, p[6], p[7]) }
            else { given_for(internal, p[6], p[7]) };
        if let Err(code) = of { fail(s, code); return false; }
    }
    p[4] != 0 && p[5] != 0 && (p[8] != 0 || s[buffer::pixels::UNPACK] != 0)
}

pub(super) unsafe fn image_storage(s: &State, id: usize) -> u32 {
    (*image_slot(s, s[buffer::PLAN] as *const Encoder, id)).format
}

pub(super) unsafe fn colour_storage(s: &State, id: usize) -> bool {
    let plan = s[buffer::PLAN] as *const Encoder;
    !plan.is_null() && id <= texture::LINE && texels::plain((*image_slot(s, plan, id)).format)
}
