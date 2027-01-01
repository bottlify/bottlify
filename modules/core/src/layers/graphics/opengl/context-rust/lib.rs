/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Engine-side GL state, owned by one thread. A context is a live number, an output is
//! a byte address in two words and a contiguous length. Only the caller places memory.

#![no_std]
#![feature(core_float_math)]
#![allow(non_snake_case)]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::mem::{align_of, size_of};
use core::ptr::{read_unaligned, write_bytes, write_unaligned};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

const LAYOUT: u32 = 0x474c_4303;
const BAD_CONTEXT: i32 = -1;
const BAD_OUTPUT: i32 = -2;
const UNSUPPORTED: i32 = -3;
const INVALID_ENUM: u32 = 0x500;
const INVALID_VALUE: u32 = 0x501;
const INVALID_OPERATION: u32 = 0x502;
const OVERFLOW: u32 = 0x503;
const UNDERFLOW: u32 = 0x504;
const LIMIT: usize = 16;
const TEXTURE0: u32 = 0x84c0;
const UNITS: u32 = 16;
const COORDS: u32 = 8;

const CURRENT: u32 = 1;
const POINT: u32 = 2;
const LINE: u32 = 4;
const POLYGON: u32 = 8;
const PIXEL: u32 = 0x20;
const LIGHTING: u32 = 0x40;
const FOG: u32 = 0x80;
const DEPTH: u32 = 0x100;
const ACCUM: u32 = 0x200;
const STENCIL: u32 = 0x400;
const VIEWPORT: u32 = 0x800;
const TRANSFORM: u32 = 0x1000;
const ENABLE: u32 = 0x2000;
const COLOR: u32 = 0x4000;
const EVAL: u32 = 0x10000;
const TEXTURE: u32 = 0x40000;
const SCISSOR: u32 = 0x80000;
const MULTISAMPLE: u32 = 0x20000000;
const PIXEL_STORE: u32 = 1;
const ARRAYS: u32 = 2;

// A push takes the live row by value. Only a pop selects fields, including those
// belonging to two groups. No mask, even ALL_ATTRIB_BITS, saves the error flag.
macro_rules! attributes {
    ($name:ident { $($mask:expr => { $($field:ident: $ty:ty),+ $(,)? })+ }) => {
        #[repr(C)]
        #[derive(Clone, Copy)]
        struct $name {
            mask: u32,
            $($($field: $ty,)+)+
        }
        impl $name {
            fn restore(&mut self, saved: &Self) {
                $(if saved.mask & ($mask) != 0 {
                    $(self.$field = saved.$field;)+
                })+
            }
        }
    };
}

attributes!(Server {
    ENABLE => {
        depth_clamp: u32, debug_output: u32, debug_sync: u32, seamless: u32,
        restart: u32, discard: u32, fixed_restart: u32, vertex_program: u32,
        fragment_program: u32, program_size: u32, two_side: u32,
    }
    ENABLE | POINT => { point_smooth: u32, sprite: u32 }
    ENABLE | LINE => { line_smooth: u32, line_stipple: u32 }
    ENABLE | POLYGON => {
        cull: u32, polygon_smooth: u32, polygon_stipple: u32,
        offset_point: u32, offset_line: u32, offset_fill: u32,
    }
    ENABLE | LIGHTING => { lighting: u32, color_material: u32, lights: u32 }
    ENABLE | FOG => { fog: u32 }
    ENABLE | DEPTH => { depth_test: u32 }
    ENABLE | STENCIL => { stencil: u32, stencil_two_side: u32 }
    ENABLE | TRANSFORM => { normalize: u32, rescale: u32, clip: u32 }
    ENABLE | COLOR => {
        alpha_test: u32, blend: u32, dither: u32, color_logic: u32, index_logic: u32,
    }
    ENABLE | EVAL => { auto_normal: u32, map1: u32, map2: u32 }
    ENABLE | TEXTURE => {
        color_sum: u32, tex1: u32, tex2: u32, tex3: u32, cube: u32, rectangle: u32,
        gen_s: u32, gen_t: u32, gen_r: u32, gen_q: u32,
    }
    ENABLE | SCISSOR => { scissor_test: u32 }
    ENABLE | MULTISAMPLE => {
        multisample: u32, alpha_to_coverage: u32, alpha_to_one: u32,
        sample_coverage: u32, shading: u32, sample_mask: u32,
    }
    CURRENT => { raster_valid: u32 }
    POINT => { point_size: f64 }
    LINE => { line_width: f64, pattern: u32, repeat: i32 }
    POLYGON => {
        cull_face: u32, front_face: u32, front_mode: u32, back_mode: u32,
        factor: f64, units: f64, clamp: f64,
    }
    PIXEL => { read_buffer: u32, map_color: u32, map_stencil: u32 }
    LIGHTING => {
        local_viewer: u32, light_two_side: u32, shade: u32, control: u32,
        material_face: u32, material_mode: u32, model_ambient: Vector,
        sources: [Light; 8], materials: [Material; 2],
    }
    FOG => {
        fog_index: f64, fog_mode: u32, fog_density: f64, fog_start: f64,
        fog_end: f64, fog_color: Vector, fog_source: u32,
    }
    DEPTH => { depth_mask: u32, depth_func: u32, clear_depth: f64 }
    ACCUM => { clear_accum: [f64; 4] }
    STENCIL => { clear_stencil: i32 }
    VIEWPORT => { viewport: [i32; 4], near: f64, far: f64 }
    TRANSFORM => { origin: u32, depth_mode: u32, matrix_mode: u32, planes: [Vector; 6] }
    COLOR => {
        draw_buffer: u32, clear_color: [f64; 4], blend_color: [f64; 4],
        color_mask: [u32; 4], mask_count: u32, alpha_func: u32, alpha_ref: f64,
        src: u32, dst: u32, src_alpha: u32, dst_alpha: u32, rgb_eq: u32, alpha_eq: u32,
        logic_op: u32,
    }
    TEXTURE => { active: u32 }
    SCISSOR => { scissor: [i32; 4] }
    MULTISAMPLE => { coverage: f64, invert: u32, samples: i32, min_shading: f64 }
});

attributes!(Client {
    PIXEL_STORE => {
        unpack_swap: u32, unpack_lsb: u32, unpack_row: u32, unpack_rows: u32,
        unpack_pixels: u32, unpack_alignment: u32, unpack_height: u32, unpack_images: u32,
        pack_swap: u32, pack_lsb: u32, pack_row: u32, pack_rows: u32,
        pack_pixels: u32, pack_alignment: u32, pack_height: u32, pack_images: u32,
    }
    ARRAYS => { active: u32, arrays: u32, coordinates: u32 }
});

#[repr(C)]
struct Context {
    layout: u32,
    root: u32,
    id: u32,
    next: u32,
    error: u32,
    major: u32,
    minor: u32,
    profile: u32,
    flags: u32,
    extensions: u32,
    primitive: u32,
    attached: u32,
    depth_bits: u32,
    double: u32,
    stereo: u32,
    rgba_mode: u32,
    index_mode: u32,
    compiler: u32,
    mask_owned: u32,
    depth: u32,
    client_depth: u32,
    server: Server,
    client: Client,
    saved: [Server; LIMIT],
    saved_client: [Client; LIMIT],
    matrices: Matrices,
    immediate: Immediate,
}

// Context numbers live for one owner. A place can be returned and used again
// immediately. Only the directory and its links ever supply a place to a GL call.
const BUCKETS: usize = 64;
// The prefix of a context stays at layout 3. Only this directory owns the longer places.
const DIRECTORY: u32 = 0x474c_4403;

#[repr(C)]
struct Directory {
    layout: u32,
    issued: u32,
    rotation: u32,
    first: [u32; BUCKETS],
}

#[no_mangle]
pub extern "C" fn directoryBytes() -> u32 {
    size_of::<Directory>() as u32
}

#[no_mangle]
pub extern "C" fn contextBytes() -> u32 {
    size_of::<Context>() as u32
}

#[no_mangle]
pub extern "C" fn contextLayout() -> u32 {
    LAYOUT
}

fn memory_bytes() -> u64 {
    (wasm::memory_size::<0>() as u64) << 16
}

// A 32-bit word number times four plus a 32-bit size fits in u64 on both targets.
fn overlaps(at: u64, end: u64, head: u32, bytes: u32) -> bool {
    let start = u64::from(head) * 4;
    at < start + u64::from(bytes) && end > start
}

fn place<T>(head: u32) -> Option<*mut T> {
    let at = (head as usize).checked_mul(4)?;
    let end = (at as u64).checked_add(size_of::<T>() as u64)?;
    if at == 0 || !at.is_multiple_of(align_of::<T>()) || end > memory_bytes() {
        return None;
    }
    Some(at as *mut T)
}

#[no_mangle]
pub unsafe extern "C" fn start(root: u32, bytes: i32) -> i32 {
    let Some(dir) = place::<Directory>(root) else { return BAD_CONTEXT };
    if bytes != directoryBytes() as i32 {
        return BAD_CONTEXT;
    }
    write_bytes(dir, 0, 1);
    (*dir).layout = DIRECTORY;
    0
}

unsafe fn directory<'a>(root: u32) -> Option<&'a mut Directory> {
    let dir = &mut *place::<Directory>(root)?;
    (dir.layout == DIRECTORY).then_some(dir)
}

// Only the cold owner supplies these samples. An unprobed directory cannot
// rotate and a profile cannot be changed after the first context is issued.
const MATCHED: u32 = 1;
const UNMATCHED: u32 = 2;

#[no_mangle]
pub unsafe extern "C" fn probeRotation(root: u32, cos_a: f64, cos_b: f64, sin_c: f64) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    if dir.issued != 0 || dir.rotation != 0 {
        return BAD_CONTEXT;
    }
    let matches = cos_a == 0.5673015405732474 && cos_b == 0.4887648941196278
        && sin_c == 0.66918014689982;
    dir.rotation = if matches { MATCHED } else { UNMATCHED };
    0
}

#[no_mangle]
pub unsafe extern "C" fn finish(root: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    if dir.first.iter().any(|&head| head != 0) {
        return BAD_CONTEXT;
    }
    dir.layout = 0;
    0
}

// Newest first, so an old or foreign number cannot be interpreted as a memory address.
unsafe fn find<'a>(root: u32, id: u32, remove: bool) -> Option<&'a mut Context> {
    let dir = directory(root)?;
    if id == 0 || id > dir.issued {
        return None;
    }
    let mut link = &mut dir.first[id as usize % BUCKETS];
    let mut newer = u32::MAX;
    while *link != 0 {
        let at = u64::from(*link) * 4;
        if overlaps(at, at + u64::from(contextBytes()), root, directoryBytes()) {
            return None;
        }
        let c = &mut *place::<Context>(*link)?;
        if c.layout != LAYOUT || c.root != root || c.id >= newer || c.id < id {
            return None;
        }
        if c.id == id {
            if remove {
                *link = c.next;
                c.layout = 0;
            }
            return Some(c);
        }
        newer = c.id;
        link = &mut c.next;
    }
    None
}

fn word(c: &Context) -> u32 {
    (c as *const Context as usize / 4) as u32
}

#[no_mangle]
pub unsafe extern "C" fn contextWord(root: u32, id: u32) -> u32 {
    find(root, id, false).map_or(0, |c| word(c))
}

#[no_mangle]
pub unsafe extern "C" fn release(root: u32, id: u32) -> u32 {
    find(root, id, true).map_or(0, |c| word(c))
}

// The engine owns this entire place exclusively until the call returns. Check the
// layout and every index read back from memory before using a row or a shift.
unsafe fn open<'a>(root: u32, id: u32) -> Option<&'a mut Context> {
    let c = find(root, id, false)?;
    if c.server.active >= UNITS || !c.client.valid()
        || c.depth > LIMIT as u32 || c.client_depth > LIMIT as u32
        || !matches!(c.server.matrix_mode, MODELVIEW..=TEXTURE_MODE)
        || !matches!(c.server.mask_count, 1 | 4)
        || (c.primitive != 0 && c.core())
        || !c.immediate.valid(c.primitive)
    {
        return None;
    }
    Some(c)
}

#[no_mangle]
pub unsafe extern "C" fn init(
    root: u32, head: u32, bytes: i32, major: u32, minor: u32, profile: u32, flags: u32,
    extensions: u32, compatibility: u32,
) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    let Some(ptr) = place::<Context>(head) else { return BAD_CONTEXT };
    let at = u64::from(head) * 4;
    if !available(dir, root, None, at, contextBytes(), false) {
        return BAD_CONTEXT;
    }
    let Some(id) = dir.issued.checked_add(1) else { return BAD_CONTEXT };
    // Highest minor version per major, one nibble each (version.js LAST_MINOR).
    let valid_version = (1..=4).contains(&major) && minor <= ((0x63150u32 >> (major * 4)) & 15u32);
    if bytes != contextBytes() as i32 || id > i32::MAX as u32
        || !valid_version || profile > 2 || flags > 3 || extensions > i32::MAX as u32
        || compatibility > 1 || compatibility > extensions
    {
        return BAD_CONTEXT;
    }
    let removed = profile & 1 != 0 || flags & 1 != 0 || (major, minor) < (3, 1);
    let Some(count) = extensions.checked_sub(if removed { compatibility } else { 0 }) else {
        return BAD_CONTEXT;
    };
    write_bytes(ptr, 0, 1);
    let c = &mut *ptr;
    c.layout = LAYOUT;
    c.root = root;
    c.id = id;
    c.major = major;
    c.minor = minor;
    c.profile = profile;
    c.flags = flags;
    c.extensions = count;
    c.rgba_mode = 1;
    c.compiler = 1;
    c.immediate.init();
    c.client.unpack_alignment = 4;
    c.client.pack_alignment = 4;
    let s = &mut c.server;
    s.debug_output = (flags >> 1) & 1;
    s.dither = 1;
    s.multisample = 1;
    s.raster_valid = 1;
    s.line_width = 1.0;
    s.point_size = 1.0;
    s.pattern = 0xffff;
    s.repeat = 1;
    s.cull_face = 0x405;
    s.front_face = 0x901;
    s.front_mode = 0x1b02;
    s.back_mode = 0x1b02;
    s.shade = 0x1d01;
    s.init_lighting();
    s.depth_mask = 1;
    s.depth_func = 0x201;
    s.clear_depth = 1.0;
    s.far = 1.0;
    s.matrix_mode = MODELVIEW;
    for matrix in &mut c.matrices.current {
        identity(matrix);
    }
    s.origin = 0x8ca1;
    s.depth_mode = 0x935e;
    s.alpha_func = 0x207;
    s.color_mask = [1; 4];
    s.mask_count = 4;
    s.src = 1;
    s.src_alpha = 1;
    s.rgb_eq = 0x8006;
    s.alpha_eq = 0x8006;
    s.logic_op = 0x1503;
    s.draw_buffer = 0x405;
    s.read_buffer = 0x404;
    s.coverage = 1.0;
    s.samples = -1;
    let bucket = id as usize % BUCKETS;
    c.next = dir.first[bucket];
    dir.first[bucket] = head;
    dir.issued = id;
    id as i32
}

#[no_mangle]
pub unsafe extern "C" fn attach(
    root: u32, id: u32, width: i32, height: i32, double: u32, depth: u32,
) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if width < 0 || height < 0 || double > 1 || depth > 32 {
        return BAD_CONTEXT;
    }
    if c.attached == 0 {
        c.attached = 1;
        c.depth_bits = depth;
        c.double = double;
        c.server.viewport = [0, 0, width, height];
        c.server.scissor = c.server.viewport;
        c.server.draw_buffer = 0x404 + double;
        c.server.read_buffer = c.server.draw_buffer;
    }
    0
}

impl Context {
    fn fail(&mut self, code: u32) -> i32 {
        if self.error == 0 {
            self.error = code;
        }
        0
    }

    fn core(&self) -> bool {
        self.profile & 1 != 0 || self.flags & 1 != 0
    }
}

// These entries are all illegal during a primitive. Only compatibility contexts
// have the ones marked legacy. GetError and End have their own entry rules.
macro_rules! call {
    ($name:ident($c:ident $(, $arg:ident: $ty:ty)*), $legacy:expr, $body:block) => {
        #[no_mangle]
        pub unsafe extern "C" fn $name(root: u32, id: u32, $($arg: $ty),*) -> i32 {
            let Some($c) = open(root, id) else { return BAD_CONTEXT };
            if $c.primitive != 0 || ($legacy && $c.core()) {
                return $c.fail(INVALID_OPERATION);
            }
            $body
        }
    };
}

#[no_mangle]
pub unsafe extern "C" fn glGetError(root: u32, id: u32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    core::mem::take(&mut c.error) as i32
}

call!(glBegin(c, mode: u32), true, {
    if mode > 9 {
        return c.fail(INVALID_ENUM);
    }
    c.primitive = mode + 1;
    0
});

#[no_mangle]
pub unsafe extern "C" fn glEnd(root: u32, id: u32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if c.core() || c.primitive == 0 {
        return c.fail(INVALID_OPERATION);
    }
    c.end_immediate()
}

call!(glPushAttrib(c, mask: u32), true, {
    let Some(next) = c.depth.checked_add(1) else { return c.fail(OVERFLOW) };
    let Some(slot) = c.saved.get_mut(c.depth as usize) else { return c.fail(OVERFLOW) };
    let Some(extra) = c.immediate.saved.get_mut(c.depth as usize) else { return BAD_CONTEXT };
    if mask & CURRENT != 0 {
        extra.attributes = c.immediate.live.attributes;
    }
    if mask & LIGHTING != 0 {
        extra.provoking = c.immediate.live.provoking;
    }
    *slot = c.server;
    slot.mask = mask;
    c.depth = next;
    0
});

call!(glPopAttrib(c), true, {
    let Some(index) = c.depth.checked_sub(1) else { return c.fail(UNDERFLOW) };
    let Some(slot) = c.saved.get(index as usize) else { return BAD_CONTEXT };
    if slot.active >= UNITS || !matches!(slot.mask_count, 1 | 4)
        || !matches!(slot.matrix_mode, MODELVIEW..=TEXTURE_MODE)
    {
        return BAD_CONTEXT;
    }
    let Some(extra) = c.immediate.saved.get(index as usize) else { return BAD_CONTEXT };
    if slot.mask & LIGHTING != 0 {
        if !matches!(extra.provoking, 0x8e4d | 0x8e4e) {
            return BAD_CONTEXT;
        }
        c.immediate.live.provoking = extra.provoking;
    }
    if slot.mask & CURRENT != 0 {
        c.immediate.live.attributes = extra.attributes;
    }
    if slot.mask & COLOR != 0 {
        c.mask_owned = 0;
    }
    c.server.restore(slot);
    c.depth = index;
    0
});

call!(glPushClientAttrib(c, mask: u32), true, {
    let Some(next) = c.client_depth.checked_add(1) else { return c.fail(OVERFLOW) };
    let Some(slot) = c.saved_client.get_mut(c.client_depth as usize) else {
        return c.fail(OVERFLOW);
    };
    if mask & ARRAYS != 0 {
        if !c.immediate.arrays.valid() {
            return BAD_CONTEXT;
        }
        let Some(extra) = c.immediate.saved_arrays.get_mut(c.client_depth as usize) else {
            return BAD_CONTEXT;
        };
        *extra = c.immediate.arrays;
    }
    *slot = c.client;
    slot.mask = mask;
    c.client_depth = next;
    0
});

call!(glPopClientAttrib(c), true, {
    let Some(index) = c.client_depth.checked_sub(1) else { return c.fail(UNDERFLOW) };
    let Some(slot) = c.saved_client.get(index as usize) else { return BAD_CONTEXT };
    if !slot.valid() {
        return BAD_CONTEXT;
    }
    if slot.mask & ARRAYS != 0 {
        let Some(extra) = c.immediate.saved_arrays.get(index as usize) else {
            return BAD_CONTEXT;
        };
        if !extra.valid() {
            return BAD_CONTEXT;
        }
        c.immediate.arrays = *extra;
    }
    c.client.restore(slot);
    c.client_depth = index;
    0
});

const READ: u32 = 2;

fn flag(bits: &mut u32, index: u32, action: u32) -> i32 {
    // All shifts are by bounded enum differences or a validated texture unit.
    let bit = 1u32 << index;
    if action == READ {
        return (*bits & bit != 0) as i32;
    }
    *bits = (*bits & !bit) | (action << index);
    0
}

#[inline(always)]
fn client_flag(a: &mut Client, q: u32, action: u32) -> Option<i32> {
    let index = match q {
        0x8078 => return Some(flag(&mut a.coordinates, a.active, action)),
        0x8074..=0x8079 => q - 0x8074,
        0x845e => 6,
        0x8457 => 7,
        _ => return None,
    };
    Some(flag(&mut a.arrays, index, action))
}

impl Context {
    // The reference admits every boolean record for IsEnabled. Enable changes any
    // of those except client records. A texture target has one bit per unit.
    #[inline(always)]
    fn boolean(&mut self, q: u32, action: u32) -> Option<i32> {
        let s = &mut self.server;
        let field = match q {
            0x0bd0 => &mut s.dither,
            0x864f => &mut s.depth_clamp,
            0x8e51 => &mut s.sample_mask,
            0x8c36 => &mut s.shading,
            0x92e0 => &mut s.debug_output,
            0x8242 => &mut s.debug_sync,
            0x884f => &mut s.seamless,
            0x8f9d => &mut s.restart,
            0x8c89 => &mut s.discard,
            0x8d69 => &mut s.fixed_restart,
            0x0bc0 => &mut s.alpha_test,
            0x0be2 => &mut s.blend,
            0x0b57 => &mut s.color_material,
            0x0b44 => &mut s.cull,
            0x0b71 => &mut s.depth_test,
            0x0b60 => &mut s.fog,
            0x0b50 => &mut s.lighting,
            0x4000..=0x4007 => return Some(flag(&mut s.lights, q - 0x4000, action)),
            0x0b20 => &mut s.line_smooth,
            0x0ba1 => &mut s.normalize,
            0x0b10 => &mut s.point_smooth,
            0x8037 => &mut s.offset_fill,
            0x0b41 => &mut s.polygon_smooth,
            0x0c11 => &mut s.scissor_test,
            0x0b90 => &mut s.stencil,
            0x8910 => &mut s.stencil_two_side,
            0x0de0 => return Some(flag(&mut s.tex1, s.active, action)),
            0x0de1 => return Some(flag(&mut s.tex2, s.active, action)),
            0x806f => return Some(flag(&mut s.tex3, s.active, action)),
            0x84f5 => return Some(flag(&mut s.rectangle, s.active, action)),
            0x8513 => return Some(flag(&mut s.cube, s.active, action)),
            0x0c60 => return Some(flag(&mut s.gen_s, s.active, action)),
            0x0c61 => return Some(flag(&mut s.gen_t, s.active, action)),
            0x0c62 => return Some(flag(&mut s.gen_r, s.active, action)),
            0x0c63 => return Some(flag(&mut s.gen_q, s.active, action)),
            0x3000..=0x3005 => return Some(flag(&mut s.clip, q - 0x3000, action)),
            0x0bf2 => &mut s.color_logic,
            0x0bf1 => &mut s.index_logic,
            0x2a01 => &mut s.offset_point,
            0x2a02 => &mut s.offset_line,
            0x0b24 => &mut s.line_stipple,
            0x0b42 => &mut s.polygon_stipple,
            0x803a => &mut s.rescale,
            0x8458 => &mut s.color_sum,
            0x0d80 => &mut s.auto_normal,
            0x809d => &mut s.multisample,
            0x809e => &mut s.alpha_to_coverage,
            0x809f => &mut s.alpha_to_one,
            0x80a0 => &mut s.sample_coverage,
            0x8861 => &mut s.sprite,
            0x8620 => &mut s.vertex_program,
            0x8804 => &mut s.fragment_program,
            0x8642 => &mut s.program_size,
            0x8643 => &mut s.two_side,
            0x0d90..=0x0d98 => return Some(flag(&mut s.map1, q - 0x0d90, action)),
            0x0db0..=0x0db8 => return Some(flag(&mut s.map2, q - 0x0db0, action)),
            0x0b08 => &mut s.raster_valid,
            0x0b72 => &mut s.depth_mask,
            0x0c23 => {
                // StateValues.one keeps the tail only after an in-place ColorMask.
                if action != READ && self.mask_owned == 0 {
                    s.mask_count = 1;
                }
                &mut s.color_mask[0]
            }
            0x0b51 => &mut s.local_viewer,
            0x0b52 => &mut s.light_two_side,
            0x0c32 => &mut self.double,
            0x0c33 => &mut self.stereo,
            0x0c31 => &mut self.rgba_mode,
            0x0c30 => &mut self.index_mode,
            0x80ab => &mut s.invert,
            0x8dfa => &mut self.compiler,
            0x0d10 => &mut s.map_color,
            0x0d11 => &mut s.map_stencil,
            0x0cf0 if action == READ => &mut self.client.unpack_swap,
            0x0cf1 if action == READ => &mut self.client.unpack_lsb,
            0x0d00 if action == READ => &mut self.client.pack_swap,
            0x0d01 if action == READ => &mut self.client.pack_lsb,
            _ if action == READ => return client_flag(&mut self.client, q, READ),
            _ => return None,
        };
        Some(flag(field, 0, action))
    }
}

call!(glEnable(c, q: u32), false, {
    c.boolean(q, 1).unwrap_or_else(|| c.fail(INVALID_ENUM))
});
call!(glDisable(c, q: u32), false, {
    c.boolean(q, 0).unwrap_or_else(|| c.fail(INVALID_ENUM))
});
call!(glIsEnabled(c, q: u32), false, {
    c.boolean(q, READ).unwrap_or_else(|| c.fail(INVALID_ENUM))
});
call!(glEnableClientState(c, q: u32), true, {
    client_flag(&mut c.client, q, 1).unwrap_or_else(|| c.fail(INVALID_ENUM))
});
call!(glDisableClientState(c, q: u32), true, {
    client_flag(&mut c.client, q, 0).unwrap_or_else(|| c.fail(INVALID_ENUM))
});
call!(glActiveTextureARB(c, unit: u32), false, {
    if !(TEXTURE0..TEXTURE0 + UNITS).contains(&unit) {
        return c.fail(INVALID_ENUM);
    }
    c.server.active = unit - TEXTURE0;
    0
});
call!(glClientActiveTextureARB(c, unit: u32), true, {
    if !(TEXTURE0..TEXTURE0 + COORDS).contains(&unit) {
        return c.fail(INVALID_ENUM);
    }
    c.client.active = unit - TEXTURE0;
    0
});

call!(glPixelStorei(c, q: u32, value: i32), false, {
    let a = &mut c.client;
    let field = match q {
        0x0cf0 => &mut a.unpack_swap,
        0x0cf1 => &mut a.unpack_lsb,
        0x0cf2 => &mut a.unpack_row,
        0x0cf3 => &mut a.unpack_rows,
        0x0cf4 => &mut a.unpack_pixels,
        0x0cf5 => &mut a.unpack_alignment,
        0x806d => &mut a.unpack_images,
        0x806e => &mut a.unpack_height,
        0x0d00 => &mut a.pack_swap,
        0x0d01 => &mut a.pack_lsb,
        0x0d02 => &mut a.pack_row,
        0x0d03 => &mut a.pack_rows,
        0x0d04 => &mut a.pack_pixels,
        0x0d05 => &mut a.pack_alignment,
        0x806b => &mut a.pack_images,
        0x806c => &mut a.pack_height,
        _ => return c.fail(INVALID_ENUM),
    };
    *field = match q {
        0x0cf0 | 0x0cf1 | 0x0d00 | 0x0d01 => (value != 0) as u32,
        0x0cf5 | 0x0d05 if !matches!(value, 1 | 2 | 4 | 8) => return c.fail(INVALID_VALUE),
        _ if value < 0 => return c.fail(INVALID_VALUE),
        _ => value as u32,
    };
    0
});

const BYTE: u32 = 1;
// The low nibble gives the byte width without a lookup table in memory.
const INT: u32 = 4;
const FLOAT: u32 = 20;
const DOUBLE: u32 = 8;
const LONG: u32 = 24;

// Math.round chooses the larger integer at a tie. Measure from the truncated value
// so the representable number immediately below a tie still rounds down.
fn integer(x: f64) -> u64 {
    // A word query applies ToInt32, which maps infinities and NaN to zero.
    if !x.is_finite() {
        return 0;
    }
    if x.abs() < 9223372036854775808.0 {
        let whole = x as i64;
        let fraction = x - whole as f64;
        return (whole + (fraction >= 0.5) as i64 - (fraction < -0.5) as i64) as u64;
    }
    // DataView takes the low bits even for an integral double past i64.
    let bits = x.to_bits();
    let shift = ((bits >> 52) & 2047) - (1023 + 52);
    let significand = (bits & ((1 << 52) - 1)) | (1 << 52);
    let low = significand.checked_shl(shift as u32).unwrap_or(0);
    if x < 0.0 { low.wrapping_neg() } else { low }
}

fn address(lo: u32, hi: u32) -> u64 {
    (u64::from(hi) << 32) | u64::from(lo)
}

// The mapping owner grants only contiguous guest data. Also reject any overlap
// with this directory or one of its live contexts, even by a single byte.
unsafe fn span(c: &Context, at: u64, bytes: u32) -> bool {
    let Some(dir) = place::<Directory>(c.root) else { return false };
    available(&*dir, c.root, Some(c), at, bytes, false)
}

// Only the writer growing or filling its own record can reuse its current grant.
unsafe fn available(
    dir: &Directory, root: u32, owner: Option<&Context>, at: u64, bytes: u32, reuse: bool,
) -> bool {
    let Some(end) = at.checked_add(bytes as u64) else { return false };
    if at == 0 || end > memory_bytes() || overlaps(at, end, root, directoryBytes()) {
        return false;
    }
    for (bucket, &first) in dir.first.iter().enumerate() {
        let mut head = first;
        let mut newer = u32::MAX;
        while head != 0 {
            if overlaps(at, end, head, contextBytes()) {
                return false;
            }
            let start = u64::from(head) * 4;
            if overlaps(start, start + u64::from(contextBytes()), root, directoryBytes()) {
                return false;
            }
            let own = owner.filter(|c| head == word(c));
            if let Some(c) = owner {
                if own.is_none() && overlaps(start, start + u64::from(contextBytes()),
                    word(c), contextBytes())
                {
                    return false;
                }
            }
            let Some(ptr) = place::<Context>(head) else { return false };
            let other = match own { Some(c) => c, None => &*ptr };
            if other.layout != LAYOUT || other.root != root || other.id >= newer
                || other.id == 0 || other.id > dir.issued || other.id as usize % BUCKETS != bucket
                || !other.immediate.valid(other.primitive)
            {
                return false;
            }
            let stream = &other.immediate;
            if !(reuse && own.is_some()) && stream.room != 0
                && at < stream.at + u64::from(stream.room) && end > stream.at
            {
                return false;
            }
            newer = other.id;
            head = other.next;
        }
    }
    true
}

unsafe fn input(c: &Context, at: u64, room: u32, bytes: u32) -> i32 {
    if room > i32::MAX as u32 || !span(c, at, bytes) {
        BAD_OUTPUT
    } else if room < bytes && bytes < 4 {
        // Status values -1 through -3 are reserved. No fixed form reads 9..11 bytes.
        -(bytes as i32) - 8
    } else if room < bytes {
        -(bytes as i32)
    } else {
        0
    }
}

unsafe fn store(ptr: *mut u8, kind: u32, v: f64, normalised: bool) {
    match kind {
        BYTE => ptr.write((v != 0.0) as u8),
        FLOAT => write_unaligned(ptr.cast(), v as f32),
        DOUBLE => write_unaligned(ptr.cast(), v),
        _ => {
            let value = integer(if normalised { v * 2147483647.0 } else { v });
            if kind == INT {
                write_unaligned(ptr.cast(), value as u32);
            } else {
                write_unaligned(ptr.cast(), value);
            }
        }
    }
}

#[inline(never)]
unsafe fn output(
    context: &Context, kind: u32, address: u64, room: u32, count: u32,
    normalised: bool, a: f64, b: f64, c: f64, d: f64,
) -> i32 {
    if count == 0 || address == 0 {
        return 0;
    }
    let stride = kind & 15;
    let Some(bytes) = count.checked_mul(stride) else { return BAD_OUTPUT };
    if bytes > room || room > i32::MAX as u32 || !span(context, address, bytes) {
        return BAD_OUTPUT;
    }
    // BigInt rejects a nonfinite value. Check all lanes before the first store.
    if kind == LONG && (!a.is_finite() || !b.is_finite() || !c.is_finite() || !d.is_finite()) {
        return UNSUPPORTED;
    }
    for i in 0..count {
        let v = match i { 0 => a, 1 => b, 2 => c, _ => d };
        store((address + u64::from(i * stride)) as *mut u8, kind, v, normalised);
    }
    count as i32
}

macro_rules! getter {
    ($name:ident, $kind:expr) => {
        call!($name(c, q: u32, lo: u32, hi: u32, room: u32), false, {
            let at = address(lo, hi);
            query(c, q, $kind, at, room)
        });
    };
}

getter!(glGetBooleanv, BYTE);
getter!(glGetIntegerv, INT);
getter!(glGetFloatv, FLOAT);
getter!(glGetDoublev, DOUBLE);
getter!(glGetInteger64v, LONG);

#[inline(never)]
unsafe fn single(c: &Context, kind: u32, at: u64, room: u32, x: f64) -> i32 {
    output(c, kind, at, room, 1, false, x, 0.0, 0.0, 0.0)
}

#[inline(never)]
unsafe fn query(c: &mut Context, q: u32, kind: u32, at: u64, room: u32) -> i32 {
    macro_rules! values {
        ($count:expr, $normal:expr, $a:expr, $b:expr, $c:expr, $d:expr) => {
            output(c, kind, at, room, $count, $normal,
                $a as f64, $b as f64, $c as f64, $d as f64)
        };
    }
    macro_rules! scalar {
        ($x:expr) => { single(c, kind, at, room, $x as f64) };
    }
    macro_rules! four {
        ($v:expr, $normal:expr) => { values!(4, $normal, $v[0], $v[1], $v[2], $v[3]) };
    }
    if q == 0x0c23 && c.server.mask_count == 4 {
        return four!(c.server.color_mask, false);
    }
    if let Some(value) = c.boolean(q, READ) {
        return scalar!(value);
    }
    let s = &c.server;
    let a = &c.client;
    let current = &c.immediate.live.attributes;
    let pointers = &c.immediate.arrays.slots;
    if matches!(q, 0x807a..=0x808c | 0x8454..=0x8455 | 0x845a..=0x845c)
        && !c.immediate.arrays.valid()
    {
        return BAD_CONTEXT;
    }
    match q {
        0x821b if c.major >= 3 => scalar!(c.major),
        0x821c if c.major >= 3 => scalar!(c.minor),
        0x821d if c.major >= 3 => scalar!(c.extensions),
        0x821e if c.major >= 3 => scalar!(c.flags),
        0x9126 if (c.major, c.minor) >= (3, 2) => scalar!(c.profile),
        0x9111 if kind == LONG => scalar!(0), // MAX_SERVER_WAIT_TIMEOUT
        0x826d => scalar!(1), // DEBUG_GROUP_STACK_DEPTH
        0x0ba0 => scalar!(s.matrix_mode),
        0x0ba3..=0x0ba5 => {
            let i = s.stack(MODELVIEW + q - 0x0ba3);
            let Some(&depth) = c.matrices.depth.get(i) else { return BAD_CONTEXT };
            if depth >= matrix_limit(i) {
                return BAD_CONTEXT;
            }
            scalar!(depth + 1)
        }
        0x0ba6..=0x0ba8 => {
            let i = s.stack(MODELVIEW + q - 0x0ba6);
            let Some(m) = c.matrices.current.get(i) else { return BAD_CONTEXT };
            if at == 0 {
                return 0;
            }
            let stride = kind & 15;
            if 16 * stride > room || room > i32::MAX as u32 || !span(c, at, 16 * stride) {
                return BAD_OUTPUT;
            }
            if kind == LONG && m.iter().any(|v| !v.is_finite()) {
                return UNSUPPORTED;
            }
            for (lane, &v) in m.iter().enumerate() {
                store((at + lane as u64 * stride as u64) as *mut u8, kind, v, false);
            }
            16
        }
        0x0bb0 => scalar!(c.depth),
        0x0bb1 => scalar!(c.client_depth),
        0x0d35 | 0x0d3b => scalar!(LIMIT),
        0x0d56 => scalar!(c.depth_bits),
        0x0c01 | 0x8825 => scalar!(s.draw_buffer),
        0x0c02 => scalar!(s.read_buffer),
        0x84e0 => scalar!(TEXTURE0 + s.active),
        0x84e1 => scalar!(TEXTURE0 + a.active),
        0x8871 => scalar!(COORDS),
        0x8b4d => scalar!(UNITS),
        0x0ba2 => four!(s.viewport, false),
        0x0c10 => four!(s.scissor, false),
        0x0b70 => values!(2, false, s.near, s.far, 0, 0),
        0x0b73 => scalar!(s.clear_depth),
        0x0b74 => scalar!(s.depth_func),
        0x0b91 => scalar!(s.clear_stencil),
        0x0c22 => four!(s.clear_color, true),
        0x0b80 => four!(s.clear_accum, true),
        0x8005 => four!(s.blend_color, true),
        0x0be1 | 0x80c9 => scalar!(s.src),
        0x0be0 | 0x80c8 => scalar!(s.dst),
        0x80cb => scalar!(s.src_alpha),
        0x80ca => scalar!(s.dst_alpha),
        0x8009 => scalar!(s.rgb_eq),
        0x883d => scalar!(s.alpha_eq),
        0x0bc1 => scalar!(s.alpha_func),
        0x0bc2 => scalar!(s.alpha_ref),
        0x0bf0 => scalar!(s.logic_op),
        0x0b11 => scalar!(s.point_size),
        0x0b21 => scalar!(s.line_width),
        0x0b25 => scalar!(s.pattern),
        0x0b26 => scalar!(s.repeat),
        0x0b45 => scalar!(s.cull_face),
        0x0b46 => scalar!(s.front_face),
        0x0b40 => values!(2, false, s.front_mode, s.back_mode, 0, 0),
        0x0b54 => scalar!(s.shade),
        0x0b65 => scalar!(s.fog_mode),
        0x0b62 => scalar!(s.fog_density),
        0x0b63 => scalar!(s.fog_start),
        0x0b64 => scalar!(s.fog_end),
        0x0b61 => scalar!(s.fog_index),
        0x0b66 => four!(s.fog_color, true),
        0x0b53 => four!(s.model_ambient, true),
        0x81f8 => scalar!(s.control),
        0x0b55 => scalar!(s.material_face),
        0x0b56 => scalar!(s.material_mode),
        0x8450 => scalar!(s.fog_source),
        0x8038 => scalar!(s.factor),
        0x2a00 => scalar!(s.units),
        0x8e1b => scalar!(s.clamp),
        0x935c => scalar!(s.origin),
        0x935d => scalar!(s.depth_mode),
        0x80aa => scalar!(s.coverage),
        0x8c37 => scalar!(s.min_shading),
        0x8e52 => scalar!(s.samples),
        0x0cf2 => scalar!(a.unpack_row),
        0x0cf3 => scalar!(a.unpack_rows),
        0x0cf4 => scalar!(a.unpack_pixels),
        0x0cf5 => scalar!(a.unpack_alignment),
        0x806d => scalar!(a.unpack_images),
        0x806e => scalar!(a.unpack_height),
        0x0d02 => scalar!(a.pack_row),
        0x0d03 => scalar!(a.pack_rows),
        0x0d04 => scalar!(a.pack_pixels),
        0x0d05 => scalar!(a.pack_alignment),
        0x806b => scalar!(a.pack_images),
        0x806c => scalar!(a.pack_height),

        // Initial values of the remaining state and the implementation limits.
        0x0b00 => four!(current.color, true),
        0x0b01 => scalar!(current.index),
        0x0b02 => values!(3, true, current.normal[0], current.normal[1], current.normal[2], 0),
        0x0b03 => {
            let Some(v) = current.coords.get(s.active as usize) else { return BAD_CONTEXT };
            four!(v, false)
        }
        0x8459 => four!(current.secondary, true),
        0x8453 => scalar!(current.fog),
        0x0b07 => values!(4, false, 0, 0, 0, 1), // CURRENT_RASTER_POSITION
        0x0b04 => values!(4, true, 1, 1, 1, 1), // CURRENT_RASTER_COLOR
        0x0b05 => scalar!(1), // CURRENT_RASTER_INDEX
        0x0b06 => values!(4, false, 0, 0, 0, 1), // CURRENT_RASTER_TEXTURE_COORDS
        0x0b09 => scalar!(0), // CURRENT_RASTER_DISTANCE
        0x0c20 => scalar!(0), // INDEX_CLEAR_VALUE
        0x0b92 => scalar!(519), // STENCIL_FUNC
        0x0b97 => scalar!(0), // STENCIL_REF
        0x0b93 => scalar!(u32::MAX), // STENCIL_VALUE_MASK
        0x0b98 => scalar!(u32::MAX), // STENCIL_WRITEMASK
        0x0b94 => scalar!(7680), // STENCIL_FAIL
        0x0b95 => scalar!(7680), // STENCIL_PASS_DEPTH_FAIL
        0x0b96 => scalar!(7680), // STENCIL_PASS_DEPTH_PASS
        0x8911 => scalar!(1028), // ACTIVE_STENCIL_FACE_EXT
        0x8800 => scalar!(519), // STENCIL_BACK_FUNC
        0x8ca3 => scalar!(0), // STENCIL_BACK_REF
        0x8ca4 => scalar!(u32::MAX), // STENCIL_BACK_VALUE_MASK
        0x8ca5 => scalar!(u32::MAX), // STENCIL_BACK_WRITEMASK
        0x8801 => scalar!(7680), // STENCIL_BACK_FAIL
        0x8802 => scalar!(7680), // STENCIL_BACK_PASS_DEPTH_FAIL
        0x8803 => scalar!(7680), // STENCIL_BACK_PASS_DEPTH_PASS
        0x8e4f => scalar!(c.immediate.live.provoking),
        0x8e4c => scalar!(0), // QUADS_FOLLOW_PROVOKING_VERTEX_CONVENTION
        0x0c40 => scalar!(7168), // RENDER_MODE
        0x0c50 => scalar!(4352), // PERSPECTIVE_CORRECTION_HINT
        0x0c51 => scalar!(4352), // POINT_SMOOTH_HINT
        0x0c52 => scalar!(4352), // LINE_SMOOTH_HINT
        0x0c53 => scalar!(4352), // POLYGON_SMOOTH_HINT
        0x0c54 => scalar!(4352), // FOG_HINT
        0x8192 => scalar!(4352), // GENERATE_MIPMAP_HINT
        0x84ef => scalar!(4352), // TEXTURE_COMPRESSION_HINT
        0x0d16 => scalar!(1), // ZOOM_X
        0x0d17 => scalar!(1), // ZOOM_Y
        0x8068 => scalar!(0), // TEXTURE_BINDING_1D
        0x8069 => scalar!(0), // TEXTURE_BINDING_2D
        0x8514 => scalar!(0), // TEXTURE_BINDING_CUBE_MAP
        0x806a => scalar!(0), // TEXTURE_BINDING_3D
        0x84f6 => scalar!(0), // TEXTURE_BINDING_RECTANGLE
        0x8c2c => scalar!(0), // TEXTURE_BINDING_BUFFER
        0x9104 => scalar!(0), // TEXTURE_BINDING_2D_MULTISAMPLE
        0x9105 => scalar!(0), // TEXTURE_BINDING_2D_MULTISAMPLE_ARRAY
        0x8c2a => scalar!(0), // TEXTURE_BUFFER
        0x8c1c => scalar!(0), // TEXTURE_BINDING_1D_ARRAY
        0x8c1d => scalar!(0), // TEXTURE_BINDING_2D_ARRAY
        0x900a => scalar!(0), // TEXTURE_BINDING_CUBE_MAP_ARRAY
        0x807a => scalar!(pointers[0].size),
        0x807b => scalar!(pointers[0].kind),
        0x807c => scalar!(pointers[0].stride),
        0x807e => scalar!(pointers[1].kind),
        0x807f => scalar!(pointers[1].stride),
        0x8081 => scalar!(pointers[2].size),
        0x8082 => scalar!(pointers[2].kind),
        0x8083 => scalar!(pointers[2].stride),
        0x8085 => scalar!(pointers[3].kind),
        0x8086 => scalar!(pointers[3].stride),
        0x8088..=0x808a => {
            let Some(p) = pointers.get((TEX_COORD + a.active) as usize) else {
                return BAD_CONTEXT;
            };
            scalar!(if q == 0x8088 { p.size } else if q == 0x8089 { p.kind } else { p.stride })
        }
        0x808c => scalar!(pointers[5].stride),
        0x845a => scalar!(pointers[6].size),
        0x845b => scalar!(pointers[6].kind),
        0x845c => scalar!(pointers[6].stride),
        0x8454 => scalar!(pointers[7].kind),
        0x8455 => scalar!(pointers[7].stride),
        0x8894 => scalar!(0), // ARRAY_BUFFER_BINDING
        0x8895 => scalar!(0), // ELEMENT_ARRAY_BUFFER_BINDING
        0x8896 => scalar!(0), // VERTEX_ARRAY_BUFFER_BINDING
        0x8897 => scalar!(0), // NORMAL_ARRAY_BUFFER_BINDING
        0x8898 => scalar!(0), // COLOR_ARRAY_BUFFER_BINDING
        0x8899 => scalar!(0), // INDEX_ARRAY_BUFFER_BINDING
        0x889a => scalar!(0), // TEXTURE_COORD_ARRAY_BUFFER_BINDING
        0x81a8 => scalar!(0), // ARRAY_ELEMENT_LOCK_FIRST
        0x81a9 => scalar!(0), // ARRAY_ELEMENT_LOCK_COUNT
        0x0b32 => scalar!(0), // LIST_BASE
        0x0b33 => scalar!(0), // LIST_INDEX
        0x0b30 => scalar!(0), // LIST_MODE
        0x0d52 => scalar!(8), // RED_BITS
        0x0d53 => scalar!(8), // GREEN_BITS
        0x0d54 => scalar!(8), // BLUE_BITS
        0x0d55 => scalar!(8), // ALPHA_BITS
        0x0d57 => scalar!(0), // STENCIL_BITS
        0x0d51 => scalar!(0), // INDEX_BITS
        0x0d58 => scalar!(0), // ACCUM_RED_BITS
        0x0d59 => scalar!(0), // ACCUM_GREEN_BITS
        0x0d5a => scalar!(0), // ACCUM_BLUE_BITS
        0x0d5b => scalar!(0), // ACCUM_ALPHA_BITS
        0x0c00 => scalar!(0), // AUX_BUFFERS
        0x0d50 => scalar!(4), // SUBPIXEL_BITS
        0x0d33 => scalar!(8192), // MAX_TEXTURE_SIZE
        0x82d9 => scalar!(2047), // MAX_VERTEX_ATTRIB_RELATIVE_OFFSET
        0x82da => scalar!(16), // MAX_VERTEX_ATTRIB_BINDINGS
        0x82e5 => scalar!(2048), // MAX_VERTEX_ATTRIB_STRIDE
        0x84ff => scalar!(16), // MAX_TEXTURE_MAX_ANISOTROPY
        0x84fd => scalar!(16), // MAX_TEXTURE_LOD_BIAS
        0x851c => scalar!(8192), // MAX_CUBE_MAP_TEXTURE_SIZE
        0x84e2 => scalar!(4), // MAX_TEXTURE_UNITS
        0x0d31 => scalar!(8), // MAX_LIGHTS
        0x0d32 => scalar!(6), // MAX_CLIP_PLANES
        0x0d3a => values!(2, false, 4096, 4096, 0, 0), // MAX_VIEWPORT_DIMS
        0x0b37 => scalar!(64), // MAX_LIST_NESTING
        0x0d37 => scalar!(64), // MAX_NAME_STACK_DEPTH
        0x0d30 => scalar!(8), // MAX_EVAL_ORDER
        0x0d34 => scalar!(256), // MAX_PIXEL_MAP_TABLE
        0x80e8 => scalar!(4096), // MAX_ELEMENTS_VERTICES
        0x80e9 => scalar!(4096), // MAX_ELEMENTS_INDICES
        0x0b12 => values!(2, false, 1, 64, 0, 0), // POINT_SIZE_RANGE
        0x0b13 => scalar!(1), // POINT_SIZE_GRANULARITY
        0x0b22 => values!(2, false, 1, 1, 0, 0), // LINE_WIDTH_RANGE
        0x0b23 => scalar!(1), // LINE_WIDTH_GRANULARITY
        0x846d => values!(2, false, 1, 64, 0, 0), // ALIASED_POINT_SIZE_RANGE
        0x846e => values!(2, false, 1, 1, 0, 0), // ALIASED_LINE_WIDTH_RANGE
        0x86a2 => scalar!(4), // NUM_COMPRESSED_TEXTURE_FORMATS
        0x86a3 => values!(4, false, 33776, 33777, 33778, 33779), // COMPRESSED_TEXTURE_FORMATS
        0x0d36 => scalar!(MODEL_LEVELS), // MAX_MODELVIEW_STACK_DEPTH
        0x0d38 => scalar!(SHORT_LEVELS), // MAX_PROJECTION_STACK_DEPTH
        0x0d39 => scalar!(SHORT_LEVELS), // MAX_TEXTURE_STACK_DEPTH
        0x8869 => scalar!(16), // MAX_VERTEX_ATTRIBS_ARB
        0x8872 => scalar!(16), // MAX_TEXTURE_IMAGE_UNITS_ARB
        0x862f => scalar!(8), // MAX_PROGRAM_MATRICES_ARB
        0x862e => scalar!(1), // MAX_PROGRAM_MATRIX_STACK_DEPTH_ARB
        0x88b5 => scalar!(96), // MAX_PROGRAM_ENV_PARAMETERS_ARB
        0x88b4 => scalar!(256), // MAX_PROGRAM_LOCAL_PARAMETERS_ARB
        0x88a1 => scalar!(512), // MAX_PROGRAM_INSTRUCTIONS_ARB
        0x88a3 => scalar!(512), // MAX_PROGRAM_NATIVE_INSTRUCTIONS_ARB
        0x88a5 => scalar!(32), // MAX_PROGRAM_TEMPORARIES_ARB
        0x88a7 => scalar!(32), // MAX_PROGRAM_NATIVE_TEMPORARIES_ARB
        0x88a9 => scalar!(256), // MAX_PROGRAM_PARAMETERS_ARB
        0x88ab => scalar!(256), // MAX_PROGRAM_NATIVE_PARAMETERS_ARB
        0x88ad => scalar!(16), // MAX_PROGRAM_ATTRIBS_ARB
        0x88af => scalar!(16), // MAX_PROGRAM_NATIVE_ATTRIBS_ARB
        0x88b1 => scalar!(1), // MAX_PROGRAM_ADDRESS_REGISTERS_ARB
        0x88b3 => scalar!(1), // MAX_PROGRAM_NATIVE_ADDRESS_REGISTERS_ARB
        0x880b => scalar!(512), // MAX_PROGRAM_ALU_INSTRUCTIONS_ARB
        0x880e => scalar!(512), // MAX_PROGRAM_NATIVE_ALU_INSTRUCTIONS_ARB
        0x880c => scalar!(512), // MAX_PROGRAM_TEX_INSTRUCTIONS_ARB
        0x880f => scalar!(512), // MAX_PROGRAM_NATIVE_TEX_INSTRUCTIONS_ARB
        0x880d => scalar!(8), // MAX_PROGRAM_TEX_INDIRECTIONS_ARB
        0x8810 => scalar!(8), // MAX_PROGRAM_NATIVE_TEX_INDIRECTIONS_ARB
        0x864b => scalar!(-1), // PROGRAM_ERROR_POSITION_ARB
        0x8126 => scalar!(0), // POINT_SIZE_MIN
        0x8127 => scalar!(64), // POINT_SIZE_MAX
        0x8128 => scalar!(1), // POINT_FADE_THRESHOLD_SIZE
        0x8129 => values!(3, false, 1, 0, 0, 0), // POINT_DISTANCE_ATTENUATION
        0x8ca0 => scalar!(36002), // POINT_SPRITE_COORD_ORIGIN
        0x80a8 => scalar!(0), // SAMPLE_BUFFERS
        0x80a9 => scalar!(0), // SAMPLES
        0x8b8b => scalar!(4352), // FRAGMENT_SHADER_DERIVATIVE_HINT
        0x8b8d => scalar!(0), // CURRENT_PROGRAM
        0x8826 => scalar!(0), // DRAW_BUFFER1
        0x8827 => scalar!(0), // DRAW_BUFFER2
        0x8828 => scalar!(0), // DRAW_BUFFER3
        0x8b4a => scalar!(1024), // MAX_VERTEX_UNIFORM_COMPONENTS
        0x8b49 => scalar!(1024), // MAX_FRAGMENT_UNIFORM_COMPONENTS
        0x8b4b => scalar!(32), // MAX_VARYING_FLOATS
        0x8dfb => scalar!(256), // MAX_VERTEX_UNIFORM_VECTORS
        0x8dfd => scalar!(256), // MAX_FRAGMENT_UNIFORM_VECTORS
        0x8dfc => scalar!(8), // MAX_VARYING_VECTORS
        0x9143 => scalar!(1024), // MAX_DEBUG_MESSAGE_LENGTH
        0x9144 => scalar!(64), // MAX_DEBUG_LOGGED_MESSAGES
        0x826c => scalar!(64), // MAX_DEBUG_GROUP_STACK_DEPTH
        0x82e8 => scalar!(256), // MAX_LABEL_LENGTH
        0x87fe => scalar!(0), // NUM_PROGRAM_BINARY_FORMATS
        0x87ff => 0, // PROGRAM_BINARY_FORMATS
        0x825b => scalar!(16), // MAX_VIEWPORTS
        0x8e71 => scalar!(4), // MAX_VERTEX_STREAMS
        0x8256 => scalar!(33377), // RESET_NOTIFICATION_STRATEGY
        0x8d6b => scalar!(-1), // MAX_ELEMENT_INDEX
        0x825c => scalar!(0), // VIEWPORT_SUBPIXEL_BITS
        0x825d => values!(2, false, -32768, 32767, 0, 0), // VIEWPORT_BOUNDS_RANGE
        0x825e => scalar!(33376), // LAYER_PROVOKING_VERTEX
        0x825f => scalar!(33376), // VIEWPORT_INDEX_PROVOKING_VERTEX
        0x8df9 => scalar!(1), // NUM_SHADER_BINARY_FORMATS
        0x8df8 => scalar!(38225), // SHADER_BINARY_FORMATS
        0x9554 => scalar!(0), // NUM_SPIR_V_EXTENSIONS
        0x8b9b => scalar!(6408), // IMPLEMENTATION_COLOR_READ_FORMAT
        0x8b9a => scalar!(5121), // IMPLEMENTATION_COLOR_READ_TYPE
        0x8b4c => scalar!(16), // MAX_VERTEX_TEXTURE_IMAGE_UNITS
        0x8824 => scalar!(4), // MAX_DRAW_BUFFERS
        0x8073 => scalar!(2048), // MAX_3D_TEXTURE_SIZE
        0x8c2b => scalar!(8388608), // MAX_TEXTURE_BUFFER_SIZE
        0x919f => scalar!(4), // TEXTURE_BUFFER_OFFSET_ALIGNMENT
        0x910e => scalar!(4), // MAX_COLOR_TEXTURE_SAMPLES
        0x910f => scalar!(4), // MAX_DEPTH_TEXTURE_SAMPLES
        0x9110 => scalar!(4), // MAX_INTEGER_SAMPLES
        0x8e59 => scalar!(1), // MAX_SAMPLE_MASK_WORDS
        0x84f8 => scalar!(8192), // MAX_RECTANGLE_TEXTURE_SIZE
        0x88ff => scalar!(256), // MAX_ARRAY_TEXTURE_LAYERS
        0x88ed => scalar!(0), // PIXEL_PACK_BUFFER_BINDING
        0x88ef => scalar!(0), // PIXEL_UNPACK_BUFFER_BINDING
        0x8ca6 => scalar!(0), // FRAMEBUFFER_BINDING
        0x8caa => scalar!(0), // READ_FRAMEBUFFER_BINDING
        0x8ca7 => scalar!(0), // RENDERBUFFER_BINDING
        0x85b5 => scalar!(0), // VERTEX_ARRAY_BINDING
        0x8f9e => scalar!(0), // PRIMITIVE_RESTART_INDEX
        0x891a => scalar!(1), // CLAMP_VERTEX_COLOR
        0x891b => scalar!(35101), // CLAMP_FRAGMENT_COLOR
        0x891c => scalar!(35101), // CLAMP_READ_COLOR
        0x8f43 => scalar!(0), // DRAW_INDIRECT_BUFFER_BINDING
        0x90ef => scalar!(0), // DISPATCH_INDIRECT_BUFFER_BINDING
        0x90d3 => scalar!(0), // SHADER_STORAGE_BUFFER_BINDING
        0x92c1 => scalar!(0), // ATOMIC_COUNTER_BUFFER_BINDING
        0x80ef => scalar!(0), // PARAMETER_BUFFER_BINDING
        0x9193 => scalar!(0), // QUERY_BUFFER_BINDING
        0x8f36 => scalar!(0), // COPY_READ_BUFFER_BINDING
        0x8f37 => scalar!(0), // COPY_WRITE_BUFFER_BINDING
        0x8a28 => scalar!(0), // UNIFORM_BUFFER_BINDING
        0x8a2b => scalar!(10), // MAX_VERTEX_UNIFORM_BLOCKS
        0x8a2d => scalar!(10), // MAX_FRAGMENT_UNIFORM_BLOCKS
        0x8a2e => scalar!(20), // MAX_COMBINED_UNIFORM_BLOCKS
        0x8a2f => scalar!(24), // MAX_UNIFORM_BUFFER_BINDINGS
        0x8a30 => scalar!(16384), // MAX_UNIFORM_BLOCK_SIZE
        0x8a31 => scalar!(41984), // MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS
        0x8a33 => scalar!(41984), // MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS
        0x8a34 => scalar!(256), // UNIFORM_BUFFER_OFFSET_ALIGNMENT
        0x8c8f => scalar!(0), // TRANSFORM_FEEDBACK_BUFFER_BINDING
        0x8e25 => scalar!(0), // TRANSFORM_FEEDBACK_BINDING
        0x8e24 => scalar!(0), // TRANSFORM_FEEDBACK_ACTIVE
        0x8e23 => scalar!(0), // TRANSFORM_FEEDBACK_PAUSED
        0x8c8a => scalar!(64), // MAX_TRANSFORM_FEEDBACK_INTERLEAVED_COMPONENTS
        0x8c8b => scalar!(4), // MAX_TRANSFORM_FEEDBACK_SEPARATE_ATTRIBS
        0x8c80 => scalar!(4), // MAX_TRANSFORM_FEEDBACK_SEPARATE_COMPONENTS
        0x8e70 => scalar!(4), // MAX_TRANSFORM_FEEDBACK_BUFFERS
        0x8c29 => scalar!(16), // MAX_GEOMETRY_TEXTURE_IMAGE_UNITS
        0x8ddf => scalar!(1024), // MAX_GEOMETRY_UNIFORM_COMPONENTS
        0x8de0 => scalar!(256), // MAX_GEOMETRY_OUTPUT_VERTICES
        0x887f => scalar!(32), // MAX_GEOMETRY_SHADER_INVOCATIONS
        0x8de1 => scalar!(1024), // MAX_GEOMETRY_TOTAL_OUTPUT_COMPONENTS
        0x9123 => scalar!(64), // MAX_GEOMETRY_INPUT_COMPONENTS
        0x9124 => scalar!(128), // MAX_GEOMETRY_OUTPUT_COMPONENTS
        0x9122 => scalar!(64), // MAX_VERTEX_OUTPUT_COMPONENTS
        0x9125 => scalar!(128), // MAX_FRAGMENT_INPUT_COMPONENTS
        0x8a2c => scalar!(10), // MAX_GEOMETRY_UNIFORM_BLOCKS
        0x8a32 => scalar!(41984), // MAX_COMBINED_GEOMETRY_UNIFORM_COMPONENTS
        0x8cdf => scalar!(4), // MAX_COLOR_ATTACHMENTS
        0x84e8 => scalar!(8192), // MAX_RENDERBUFFER_SIZE
        0x8d57 => scalar!(4), // MAX_SAMPLES
        0x8e72 => scalar!(3), // PATCH_VERTICES
        0x8e74 => values!(4, false, 1, 1, 1, 1), // PATCH_DEFAULT_OUTER_LEVEL
        0x8e73 => values!(2, false, 1, 1, 0, 0), // PATCH_DEFAULT_INNER_LEVEL
        0x8e7d => scalar!(32), // MAX_PATCH_VERTICES
        0x8e7e => scalar!(64), // MAX_TESS_GEN_LEVEL
        0x8e7f => scalar!(1024), // MAX_TESS_CONTROL_UNIFORM_COMPONENTS
        0x8e80 => scalar!(1024), // MAX_TESS_EVALUATION_UNIFORM_COMPONENTS
        0x8e81 => scalar!(16), // MAX_TESS_CONTROL_TEXTURE_IMAGE_UNITS
        0x8e82 => scalar!(16), // MAX_TESS_EVALUATION_TEXTURE_IMAGE_UNITS
        0x8e83 => scalar!(128), // MAX_TESS_CONTROL_OUTPUT_COMPONENTS
        0x8e84 => scalar!(120), // MAX_TESS_PATCH_COMPONENTS
        0x8e85 => scalar!(4096), // MAX_TESS_CONTROL_TOTAL_OUTPUT_COMPONENTS
        0x8e86 => scalar!(128), // MAX_TESS_EVALUATION_OUTPUT_COMPONENTS
        0x8e89 => scalar!(10), // MAX_TESS_CONTROL_UNIFORM_BLOCKS
        0x8e8a => scalar!(10), // MAX_TESS_EVALUATION_UNIFORM_BLOCKS
        0x886c => scalar!(128), // MAX_TESS_CONTROL_INPUT_COMPONENTS
        0x886d => scalar!(128), // MAX_TESS_EVALUATION_INPUT_COMPONENTS
        0x8e1e => scalar!(41984), // MAX_COMBINED_TESS_CONTROL_UNIFORM_COMPONENTS
        0x8e1f => scalar!(41984), // MAX_COMBINED_TESS_EVALUATION_UNIFORM_COMPONENTS
        0x0d12 => scalar!(0), // INDEX_SHIFT
        0x0d13 => scalar!(0), // INDEX_OFFSET
        0x0d14 => scalar!(1), // RED_SCALE
        0x0d15 => scalar!(0), // RED_BIAS
        0x0d18 => scalar!(1), // GREEN_SCALE
        0x0d19 => scalar!(0), // GREEN_BIAS
        0x0d1a => scalar!(1), // BLUE_SCALE
        0x0d1b => scalar!(0), // BLUE_BIAS
        0x0d1c => scalar!(1), // ALPHA_SCALE
        0x0d1d => scalar!(0), // ALPHA_BIAS
        0x0d1e => scalar!(1), // DEPTH_SCALE
        0x0d1f => scalar!(0), // DEPTH_BIAS
        0x0dd0 => values!(2, false, 0, 1, 0, 0), // MAP1_GRID_DOMAIN
        0x0dd1 => scalar!(1), // MAP1_GRID_SEGMENTS
        0x0dd2 => values!(4, false, 0, 1, 0, 1), // MAP2_GRID_DOMAIN
        0x0dd3 => values!(2, false, 1, 1, 0, 0), // MAP2_GRID_SEGMENTS
        0x0cb0 => scalar!(1), // PIXEL_MAP_I_TO_I_SIZE
        0x0cb1 => scalar!(1), // PIXEL_MAP_S_TO_S_SIZE
        0x0cb2 => scalar!(1), // PIXEL_MAP_I_TO_R_SIZE
        0x0cb3 => scalar!(1), // PIXEL_MAP_I_TO_G_SIZE
        0x0cb4 => scalar!(1), // PIXEL_MAP_I_TO_B_SIZE
        0x0cb5 => scalar!(1), // PIXEL_MAP_I_TO_A_SIZE
        0x0cb6 => scalar!(1), // PIXEL_MAP_R_TO_R_SIZE
        0x0cb7 => scalar!(1), // PIXEL_MAP_G_TO_G_SIZE
        0x0cb8 => scalar!(1), // PIXEL_MAP_B_TO_B_SIZE
        0x0cb9 => scalar!(1), // PIXEL_MAP_A_TO_A_SIZE
        0x825a => scalar!(0), // PROGRAM_PIPELINE_BINDING
        0x90eb => scalar!(256), // MAX_COMPUTE_WORK_GROUP_INVOCATIONS
        0x8262 => scalar!(16384), // MAX_COMPUTE_SHARED_MEMORY_SIZE
        0x91bb => scalar!(10), // MAX_COMPUTE_UNIFORM_BLOCKS
        0x91bc => scalar!(16), // MAX_COMPUTE_TEXTURE_IMAGE_UNITS
        0x8263 => scalar!(1024), // MAX_COMPUTE_UNIFORM_COMPONENTS
        0x8266 => scalar!(41984), // MAX_COMBINED_COMPUTE_UNIFORM_COMPONENTS
        0x90d6 => scalar!(0), // MAX_VERTEX_SHADER_STORAGE_BLOCKS
        0x90d7 => scalar!(0), // MAX_GEOMETRY_SHADER_STORAGE_BLOCKS
        0x90d8 => scalar!(0), // MAX_TESS_CONTROL_SHADER_STORAGE_BLOCKS
        0x90d9 => scalar!(0), // MAX_TESS_EVALUATION_SHADER_STORAGE_BLOCKS
        0x90da => scalar!(8), // MAX_FRAGMENT_SHADER_STORAGE_BLOCKS
        0x90db => scalar!(8), // MAX_COMPUTE_SHADER_STORAGE_BLOCKS
        0x90dc => scalar!(8), // MAX_COMBINED_SHADER_STORAGE_BLOCKS
        0x90dd => scalar!(8), // MAX_SHADER_STORAGE_BUFFER_BINDINGS
        0x90de => scalar!(134217728), // MAX_SHADER_STORAGE_BLOCK_SIZE
        0x90df => scalar!(256), // SHADER_STORAGE_BUFFER_OFFSET_ALIGNMENT
        0x8f39 => scalar!(12), // MAX_COMBINED_SHADER_OUTPUT_RESOURCES
        0x92cc => scalar!(0), // MAX_VERTEX_ATOMIC_COUNTER_BUFFERS
        0x92cd => scalar!(0), // MAX_TESS_CONTROL_ATOMIC_COUNTER_BUFFERS
        0x92ce => scalar!(0), // MAX_TESS_EVALUATION_ATOMIC_COUNTER_BUFFERS
        0x92cf => scalar!(0), // MAX_GEOMETRY_ATOMIC_COUNTER_BUFFERS
        0x92d0 => scalar!(1), // MAX_FRAGMENT_ATOMIC_COUNTER_BUFFERS
        0x92d1 => scalar!(1), // MAX_COMBINED_ATOMIC_COUNTER_BUFFERS
        0x92d2 => scalar!(0), // MAX_VERTEX_ATOMIC_COUNTERS
        0x92d3 => scalar!(0), // MAX_TESS_CONTROL_ATOMIC_COUNTERS
        0x92d4 => scalar!(0), // MAX_TESS_EVALUATION_ATOMIC_COUNTERS
        0x92d5 => scalar!(0), // MAX_GEOMETRY_ATOMIC_COUNTERS
        0x92d6 => scalar!(8), // MAX_FRAGMENT_ATOMIC_COUNTERS
        0x92d7 => scalar!(8), // MAX_COMBINED_ATOMIC_COUNTERS
        0x92d8 => scalar!(32), // MAX_ATOMIC_COUNTER_BUFFER_SIZE
        0x92dc => scalar!(1), // MAX_ATOMIC_COUNTER_BUFFER_BINDINGS
        0x8264 => scalar!(1), // MAX_COMPUTE_ATOMIC_COUNTER_BUFFERS
        0x8265 => scalar!(8), // MAX_COMPUTE_ATOMIC_COUNTERS
        0x8f38 => scalar!(8), // MAX_IMAGE_UNITS
        0x906d => scalar!(0), // MAX_IMAGE_SAMPLES
        0x90ca => scalar!(0), // MAX_VERTEX_IMAGE_UNIFORMS
        0x90cb => scalar!(0), // MAX_TESS_CONTROL_IMAGE_UNIFORMS
        0x90cc => scalar!(0), // MAX_TESS_EVALUATION_IMAGE_UNIFORMS
        0x90cd => scalar!(0), // MAX_GEOMETRY_IMAGE_UNIFORMS
        0x90ce => scalar!(4), // MAX_FRAGMENT_IMAGE_UNIFORMS
        0x90cf => scalar!(4), // MAX_COMBINED_IMAGE_UNIFORMS
        0x91bd => scalar!(4), // MAX_COMPUTE_IMAGE_UNIFORMS
        0x9145 => scalar!(0), // DEBUG_LOGGED_MESSAGES
        0x8243 => scalar!(0), // DEBUG_NEXT_LOGGED_MESSAGE_LENGTH
        0x8919 => scalar!(0), // SAMPLER_BINDING
        _ => c.fail(INVALID_ENUM),
    }
}

// A call outside this slice must stop at the owner and be reported by the host.
#[no_mangle]
pub extern "C" fn unsupported() -> i32 {
    UNSUPPORTED
}

// Setters validate every argument before changing any of the records a call shares.
macro_rules! box_setter {
    ($name:ident, $field:ident) => {
        call!($name(c, x: i32, y: i32, width: i32, height: i32), false, {
            if width < 0 || height < 0 {
                return c.fail(INVALID_VALUE);
            }
            c.server.$field = [x, y, width, height];
            0
        });
    };
}

box_setter!(glViewport, viewport);
box_setter!(glScissor, scissor);

fn unit(x: f64) -> f64 {
    x.clamp(0.0, 1.0)
}

macro_rules! color_setter {
    ($name:ident, $field:ident, $legacy:expr) => {
        call!($name(c, r: f64, g: f64, b: f64, a: f64), $legacy, {
            c.server.$field = [unit(r), unit(g), unit(b), unit(a)];
            0
        });
    };
}

color_setter!(glClearColor, clear_color, false);
color_setter!(glBlendColor, blend_color, false);
color_setter!(glClearAccum, clear_accum, true);

call!(glClearDepth(c, depth: f64), false, {
    c.server.clear_depth = unit(depth);
    0
});
call!(glClearStencil(c, value: i32), false, {
    c.server.clear_stencil = value;
    0
});
call!(glDepthRange(c, near: f64, far: f64), false, {
    c.server.near = unit(near);
    c.server.far = unit(far);
    0
});

// A GLboolean occupies only the low byte of its argument word.
fn boolean_byte(word: u32) -> u32 {
    (word & 0xff != 0) as u32
}

call!(glDepthMask(c, value: u32), false, {
    c.server.depth_mask = boolean_byte(value);
    0
});
call!(glColorMask(c, r: u32, g: u32, b: u32, a: u32), false, {
    c.mask_owned = 1;
    c.server.mask_count = 4;
    c.server.color_mask = [boolean_byte(r), boolean_byte(g), boolean_byte(b), boolean_byte(a)];
    0
});

macro_rules! enum_setter {
    ($name:ident, $field:ident, $legacy:expr, $legal:pat) => {
        call!($name(c, value: u32), $legacy, {
            if !matches!(value, $legal) {
                return c.fail(INVALID_ENUM);
            }
            c.server.$field = value;
            0
        });
    };
}

enum_setter!(glDepthFunc, depth_func, false, 0x200..=0x207);
enum_setter!(glCullFace, cull_face, false, 0x404 | 0x405 | 0x408);
enum_setter!(glFrontFace, front_face, false, 0x900 | 0x901);
enum_setter!(glShadeModel, shade, true, 0x1d00 | 0x1d01);
enum_setter!(glLogicOp, logic_op, false, 0x1500..=0x150f);

call!(glAlphaFunc(c, func: u32, reference: f64), true, {
    if !(0x200..=0x207).contains(&func) {
        return c.fail(INVALID_ENUM);
    }
    c.server.alpha_func = func;
    c.server.alpha_ref = unit(reference);
    0
});

fn factor(v: u32) -> bool {
    matches!(v, 0 | 1 | 0x300..=0x308 | 0x8001..=0x8004 | 0x8589 | 0x88f9..=0x88fb)
}

fn blend(c: &mut Context, src: u32, dst: u32, sa: u32, da: u32) -> i32 {
    if !factor(src) || !factor(dst) || !factor(sa) || !factor(da) || dst == 0x308 || da == 0x308 {
        return c.fail(INVALID_ENUM);
    }
    c.server.src = src;
    c.server.dst = dst;
    c.server.src_alpha = sa;
    c.server.dst_alpha = da;
    0
}

call!(glBlendFunc(c, src: u32, dst: u32), false, {
    blend(c, src, dst, src, dst)
});
call!(glBlendFuncSeparate(c, src: u32, dst: u32, sa: u32, da: u32), false, {
    blend(c, src, dst, sa, da)
});

fn equations(c: &mut Context, rgb: u32, alpha: u32) -> i32 {
    let legal = |v| matches!(v, 0x8006..=0x8008 | 0x800a | 0x800b);
    if !legal(rgb) || !legal(alpha) {
        return c.fail(INVALID_ENUM);
    }
    c.server.rgb_eq = rgb;
    c.server.alpha_eq = alpha;
    0
}

call!(glBlendEquation(c, mode: u32), false, {
    equations(c, mode, mode)
});
call!(glBlendEquationSeparate(c, rgb: u32, alpha: u32), false, {
    equations(c, rgb, alpha)
});

call!(glPolygonMode(c, face: u32, mode: u32), false, {
    if !matches!(face, 0x404 | 0x405 | 0x408) || !(0x1b00..=0x1b02).contains(&mode) {
        return c.fail(INVALID_ENUM);
    }
    if face != 0x405 {
        c.server.front_mode = mode;
    }
    if face != 0x404 {
        c.server.back_mode = mode;
    }
    0
});
call!(glPolygonOffset(c, factor: f64, units: f64), false, {
    c.server.factor = factor;
    c.server.units = units;
    0
});
call!(glPolygonOffsetClamp(c, factor: f64, units: f64, clamp: f64), false, {
    c.server.factor = factor;
    c.server.units = units;
    c.server.clamp = clamp;
    0
});
call!(glClipControl(c, origin: u32, depth: u32), false, {
    if !matches!(origin, 0x8ca1 | 0x8ca2) || !matches!(depth, 0x935e | 0x935f) {
        return c.fail(INVALID_ENUM);
    }
    c.server.origin = origin;
    c.server.depth_mode = depth;
    0
});
call!(glLineWidth(c, width: f64), false, {
    if !(width > 0.0) {
        return c.fail(INVALID_VALUE);
    }
    c.server.line_width = width;
    0
});
call!(glPointSize(c, size: f64), false, {
    if !(size > 0.0) {
        return c.fail(INVALID_VALUE);
    }
    c.server.point_size = size;
    0
});
call!(glLineStipple(c, factor: i32, pattern: u32), true, {
    c.server.repeat = factor.clamp(1, 256);
    c.server.pattern = pattern & 0xffff;
    0
});
call!(glSampleCoverage(c, value: f64, invert: u32), false, {
    c.server.coverage = unit(value);
    c.server.invert = boolean_byte(invert);
    0
});
call!(glMinSampleShading(c, value: f64), false, {
    // Math.max with positive zero differs from the other setters' comparison at -0.
    c.server.min_shading = if value == 0.0 { 0.0 } else { unit(value) };
    0
});
call!(glSampleMaski(c, index: u32, mask: i32), false, {
    if index != 0 {
        return c.fail(INVALID_VALUE);
    }
    c.server.samples = mask;
    0
});

// Matrix mode is a transform attribute. The stacks themselves survive PopAttrib.
const MODELVIEW: u32 = 0x1700;
const TEXTURE_MODE: u32 = 0x1702;
const MODEL_LEVELS: usize = 32;
const SHORT_LEVELS: usize = 2;
const STACKS: usize = 2 + UNITS as usize;
const SAVED: usize = MODEL_LEVELS - 1 + (STACKS - 1) * (SHORT_LEVELS - 1);
type Matrix = [f64; 16];

#[repr(C)]
struct Matrices {
    version: f64,
    depth: [u32; STACKS],
    current: [Matrix; STACKS],
    saved: [Matrix; SAVED],
    operand: Matrix,
    product: Matrix,
}

impl Server {
    fn stack(&self, mode: u32) -> usize {
        match mode {
            MODELVIEW => 0,
            TEXTURE_MODE => 2 + self.active as usize,
            _ => 1,
        }
    }
}

fn matrix_limit(i: usize) -> u32 {
    (if i == 0 { MODEL_LEVELS } else { SHORT_LEVELS }) as u32
}

fn identity(m: &mut Matrix) {
    m.fill(0.0);
    m[0] = 1.0;
    m[5] = 1.0;
    m[10] = 1.0;
    m[15] = 1.0;
}

// A changed zero sign is stored but compares equal. A NaN compares unequal even to itself.
fn settle(version: &mut f64, current: &mut Matrix, next: &Matrix) {
    if current != next {
        *version += 1.0;
    }
    *current = *next;
}

#[no_mangle]
pub unsafe extern "C" fn matrixVersion(root: u32, id: u32) -> f64 {
    open(root, id).map_or(-1.0, |c| c.matrices.version)
}

enum_setter!(glMatrixMode, matrix_mode, true, MODELVIEW..=TEXTURE_MODE);

fn change_depth(c: &mut Context, push: bool) -> i32 {
    let i = c.server.stack(c.server.matrix_mode);
    let m = &mut c.matrices;
    let Some(depth) = m.depth.get_mut(i) else { return BAD_CONTEXT };
    let limit = matrix_limit(i);
    if *depth >= limit {
        return BAD_CONTEXT;
    }
    if push && *depth + 1 == limit {
        return c.fail(OVERFLOW);
    }
    if !push && *depth == 0 {
        return c.fail(UNDERFLOW);
    }
    let base = if i == 0 { 0 } else { MODEL_LEVELS - 1 + (i - 1) * (SHORT_LEVELS - 1) };
    let index = base + *depth as usize - (!push as usize);
    let Some(saved) = m.saved.get_mut(index) else { return BAD_CONTEXT };
    let Some(current) = m.current.get_mut(i) else { return BAD_CONTEXT };
    if push {
        *saved = *current;
        *depth += 1;
    } else {
        settle(&mut m.version, current, saved);
        *depth -= 1;
    }
    0
}

call!(glPushMatrix(c), true, { change_depth(c, true) });
call!(glPopMatrix(c), true, { change_depth(c, false) });

// Form a whole product before replacing the left operand. Sum from positive
// zero in column order, including zero factors for infinities and signed zeros.
fn multiply(left: &Matrix, right: &Matrix, out: &mut Matrix) {
    for column in (0..16).step_by(4) {
        for row in 0..4 {
            out[column + row] = 0.0 + left[row] * right[column]
                + left[row + 4] * right[column + 1]
                + left[row + 8] * right[column + 2]
                + left[row + 12] * right[column + 3];
        }
    }
}

impl Context {
    fn apply_matrix(&mut self, mult: bool) -> i32 {
        let i = self.server.stack(self.server.matrix_mode);
        let m = &mut self.matrices;
        let Some(current) = m.current.get_mut(i) else { return BAD_CONTEXT };
        let next = if mult {
            multiply(current, &m.operand, &mut m.product);
            &m.product
        } else {
            &m.operand
        };
        settle(&mut m.version, current, next);
        0
    }
}

call!(glLoadIdentity(c), true, {
    identity(&mut c.matrices.operand);
    c.apply_matrix(false)
});

unsafe fn matrix_input(
    c: &mut Context, at: u64, room: u32, double: bool, transpose: bool, mult: bool,
) -> i32 {
    let status = input(c, at, room, if double { 128 } else { 64 });
    if status != 0 {
        return status;
    }
    for (i, dst) in c.matrices.operand.iter_mut().enumerate() {
        let index = if transpose { (i % 4) * 4 + i / 4 } else { i };
        *dst = if double {
            read_unaligned((at as *const f64).add(index))
        } else {
            read_unaligned((at as *const f32).add(index)) as f64
        };
    }
    c.apply_matrix(mult)
}

macro_rules! matrix_pair {
    ($float:ident, $double:ident, $transpose:expr, $mult:expr) => {
        call!($float(c, lo: u32, hi: u32, room: u32), true, {
            matrix_input(c, address(lo, hi), room, false, $transpose, $mult)
        });
        call!($double(c, lo: u32, hi: u32, room: u32), true, {
            matrix_input(c, address(lo, hi), room, true, $transpose, $mult)
        });
    };
}

matrix_pair!(glLoadMatrixf, glLoadMatrixd, false, false);
matrix_pair!(glMultMatrixf, glMultMatrixd, false, true);
matrix_pair!(glLoadTransposeMatrixf, glLoadTransposeMatrixd, true, false);
matrix_pair!(glMultTransposeMatrixf, glMultTransposeMatrixd, true, true);

fn translate(c: &mut Context, x: f64, y: f64, z: f64) -> i32 {
    let m = &mut c.matrices.operand;
    identity(m);
    m[12] = x;
    m[13] = y;
    m[14] = z;
    c.apply_matrix(true)
}

fn scale(c: &mut Context, x: f64, y: f64, z: f64) -> i32 {
    let m = &mut c.matrices.operand;
    identity(m);
    m[0] = x;
    m[5] = y;
    m[10] = z;
    c.apply_matrix(true)
}

// commands.js passes a contiguous run of scalar arguments. Derive the grant
// size and the reads from the same argument list as the scalar entry.
macro_rules! transform_call {
    ($name:ident, $ty:ty, $operation:ident($($arg:ident),+) $(, $vector:ident)?) => {
        call!($name(c, $($arg: $ty),+), true, {
            $operation(c, $($arg as f64),+)
        });
        transform_call!(@vector ($($vector)?) $ty, $operation, $($arg),+);
    };
    (@one $arg:ident) => { () };
    (@vector () $ty:ty, $operation:ident, $($arg:ident),+) => {};
    (@vector ($vector:ident) $ty:ty, $operation:ident, $($arg:ident),+) => {
        call!($vector(c, lo: u32, hi: u32, room: u32), true, {
            let at = address(lo, hi);
            let count = [$(transform_call!(@one $arg)),+].len();
            let status = input(c, at, room, (count * size_of::<$ty>()) as u32);
            if status != 0 {
                return status;
            }
            let mut cursor = at as *const $ty;
            let mut read = || {
                let v = read_unaligned(cursor);
                cursor = cursor.wrapping_add(1);
                v as f64
            };
            $(let $arg = read();)+
            $operation(c, $($arg),+)
        });
    };
}

transform_call!(glTranslatef, f32, translate(x, y, z), glTranslatefv);
transform_call!(glTranslated, f64, translate(x, y, z));
transform_call!(glScalef, f32, scale(x, y, z), glScalefv);
transform_call!(glScaled, f64, scale(x, y, z));
transform_call!(glRotatef, f32, rotate(angle, x, y, z), glRotatefv);
transform_call!(glRotated, f64, rotate(angle, x, y, z));
transform_call!(glOrtho, f64, ortho(l, r, b, t, n, f), glOrthov);
transform_call!(glFrustum, f64, frustum(l, r, b, t, n, f), glFrustumv);

fn ortho(c: &mut Context, l: f64, r: f64, b: f64, t: f64, n: f64, f: f64) -> i32 {
    if l == r || b == t || n == f {
        return c.fail(INVALID_VALUE);
    }
    let m = &mut c.matrices.operand;
    identity(m);
    m[0] = 2.0 / (r - l);
    m[5] = 2.0 / (t - b);
    m[10] = -2.0 / (f - n);
    m[12] = -(r + l) / (r - l);
    m[13] = -(t + b) / (t - b);
    m[14] = -(f + n) / (f - n);
    c.apply_matrix(true)
}

fn frustum(c: &mut Context, l: f64, r: f64, b: f64, t: f64, n: f64, f: f64) -> i32 {
    if n <= 0.0 || f <= 0.0 || l == r || b == t || n == f {
        return c.fail(INVALID_VALUE);
    }
    let m = &mut c.matrices.operand;
    m.fill(0.0);
    m[0] = 2.0 * n / (r - l);
    m[5] = 2.0 * n / (t - b);
    m[8] = (r + l) / (r - l);
    m[9] = (t + b) / (t - b);
    m[10] = -(f + n) / (f - n);
    m[11] = -1.0;
    m[14] = -2.0 * f * n / (f - n);
    c.apply_matrix(true)
}

// Reduce the *rounded radians*, preserving a low part near a quadrant boundary.
// Products of a quadrant number and the leading 33-bit pieces are exact here.
#[inline(always)]
fn circular(radians: f64) -> (f64, f64) {
    let a = radians.abs();
    let q = if a.to_bits() >> 32 <= 0x3fe921fb {
        0
    } else {
        (a * core::f64::consts::FRAC_2_PI + 0.5) as i32
    };
    let n = q as f64;
    let mut high = a - n * 1.5707963267341256;
    let mut low = n * 6.077100506506192e-11;
    let exponent = a.to_bits() >> 52;
    let cancelled = |v: f64| exponent.saturating_sub(v.abs().to_bits() >> 52);
    if q != 0 && cancelled(high - low) > 16 {
        let part = n * 6.077100506303966e-11;
        let diff = high - part;
        low = n * 2.0222662487959506e-21 - ((high - diff) - part);
        high = diff;
        if cancelled(high - low) > 49 {
            let part = n * 2.0222662487111665e-21;
            let diff = high - part;
            low = n * 8.4784276603689e-32 - ((high - diff) - part);
            high = diff;
        }
    }
    let x = high - low;
    let tail = (high - x) - low;
    let z = x * x;
    let cube = x * z;

    // Odd and even minimax polynomials on [-pi/4, pi/4]. Keep the small
    // corrections separate from x and 1 until the final rounding.
    let s3 = -0.16666666666666632;
    let s5 = 0.00833333333332249 + z * (-0.0001984126982985795
        + z * (2.7557313707070068e-6 + z * (-2.5050760253406863e-8
        + z * 1.58969099521155e-10)));
    let sin = if q == 0 {
        x + cube * (s3 + z * s5)
    } else {
        x - ((z * (0.5 * tail - cube * s5) - tail) - cube * s3)
    };
    let c4 = 0.0416666666666666 + z * (-0.001388888888887411
        + z * (2.480158728947673e-5 + z * (-2.7557314351390663e-7
        + z * (2.087572321298175e-9 - z * 1.1359647557788195e-11))));
    let offset = if x.abs().to_bits() >> 32 < 0x3fd33333 {
        0.0
    } else if x.abs().to_bits() >> 32 > 0x3fe90000 {
        0.28125
    } else {
        f64::from_bits((x.abs() * 0.25).to_bits() & 0xffff_ffff_0000_0000)
    };
    let cos = (1.0 - offset) - ((0.5 * z - offset) - (z * (z * c4) - x * tail));
    let (s, c) = match q & 3 {
        0 => (sin, cos),
        1 => (cos, -sin),
        2 => (-sin, -cos),
        _ => (-cos, sin),
    };
    (if radians < 0.0 { -s } else { s }, c)
}

fn rotate(ctx: &mut Context, angle: f64, x: f64, y: f64, z: f64) -> i32 {
    // open() has already checked the disjoint directory and context placements.
    let Some(dir) = place::<Directory>(ctx.root) else { return BAD_CONTEXT };
    if unsafe { (*dir).rotation } != MATCHED {
        return UNSUPPORTED;
    }
    let length = core::f64::math::sqrt(x * x + y * y + z * z);
    let radians = angle * core::f64::consts::PI / 180.0;
    if length != 0.0 && (!radians.is_finite() || radians.abs() > 524288.0) {
        return UNSUPPORTED;
    }
    let m = &mut ctx.matrices.operand;
    identity(m);
    if length != 0.0 {
        let (x, y, z) = (x / length, y / length, z / length);
        let (s, c) = circular(radians);
        let t = 1.0 - c;
        m[0] = t * x * x + c;
        m[1] = t * x * y + s * z;
        m[2] = t * x * z - s * y;
        m[4] = t * x * y - s * z;
        m[5] = t * y * y + c;
        m[6] = t * y * z + s * x;
        m[8] = t * x * z + s * y;
        m[9] = t * y * z - s * x;
        m[10] = t * z * z + c;
    }
    ctx.apply_matrix(true)
}

#[no_mangle]
pub extern "C" fn rotationOperation() -> u32 {
    0x524f_5441 // ROTA
}

// A light's position and direction are fixed in eye space when the program sets them.
type Vector = [f64; 4];

#[derive(Clone, Copy)]
#[repr(C)]
struct Light {
    ambient: Vector,
    diffuse: Vector,
    specular: Vector,
    position: Vector,
    direction: Vector,
    exponent: f64,
    cutoff: f64,
    constant: f64,
    linear: f64,
    quadratic: f64,
}

#[derive(Clone, Copy)]
#[repr(C)]
struct Material {
    ambient: Vector,
    diffuse: Vector,
    specular: Vector,
    emission: Vector,
    shininess: f64,
}

impl Server {
    fn init_lighting(&mut self) {
        for (i, light) in self.sources.iter_mut().enumerate() {
            let on = (i == 0) as u32 as f64;
            light.ambient[3] = 1.0;
            light.diffuse = [on, on, on, 1.0];
            light.specular = light.diffuse;
            light.position[2] = 1.0;
            light.direction[2] = -1.0;
            light.cutoff = 180.0;
            light.constant = 1.0;
        }
        for face in &mut self.materials {
            face.ambient = [0.2, 0.2, 0.2, 1.0];
            face.diffuse = [0.8, 0.8, 0.8, 1.0];
            face.specular[3] = 1.0;
            face.emission[3] = 1.0;
        }
        self.model_ambient = [0.2, 0.2, 0.2, 1.0];
        self.control = 0x81f9;
        self.material_face = 0x408;
        self.material_mode = 0x1602;
        self.fog_mode = 0x800;
        self.fog_density = 1.0;
        self.fog_end = 1.0;
        self.fog_source = 0x8452;
    }
}

const SOURCE: u32 = 1;
const MATERIAL: u32 = 2;
const MODEL: u32 = 3;
const FOG_PARAMETERS: u32 = 4;

fn colour_parameter(group: u32, q: u32) -> bool {
    match group {
        SOURCE => matches!(q, 0x1200..=0x1202),
        MATERIAL => matches!(q, 0x1200..=0x1202 | 0x1600 | 0x1602),
        MODEL => q == 0x0b53,
        _ => q == 0x0b66,
    }
}

fn components(group: u32, q: u32) -> u32 {
    if colour_parameter(group, q) || (group == SOURCE && q == 0x1203) {
        4
    } else if matches!((group, q), (SOURCE, 0x1204) | (MATERIAL, 0x1603)) {
        3
    } else {
        1
    }
}

call!(glColorMaterial(c, face: u32, mode: u32), true, {
    if !matches!(face, 0x404 | 0x405 | 0x408) || !colour_parameter(MATERIAL, mode) {
        return c.fail(INVALID_ENUM);
    }
    c.server.material_face = face;
    c.server.material_mode = mode;
    0
});

fn transform(m: &Matrix, out: &mut Vector, x: f64, y: f64, z: f64, w: f64, direction: bool) {
    for row in 0..if direction { 3 } else { 4 } {
        let v = m[row] * x + m[4 + row] * y + m[8 + row] * z;
        out[row] = if direction { v } else { v + m[12 + row] * w };
    }
}

fn set_parameter(
    c: &mut Context, group: u32, object: u32, q: u32, a: f64, b: f64, d: f64, e: f64,
) -> i32 {
    let s = &mut c.server;
    match group {
        SOURCE => {
            let Some(light) = s.sources.get_mut(object.wrapping_sub(0x4000) as usize) else {
                return c.fail(INVALID_ENUM);
            };
            match q {
                0x1200 => light.ambient = [a, b, d, e],
                0x1201 => light.diffuse = [a, b, d, e],
                0x1202 => light.specular = [a, b, d, e],
                0x1203 => transform(&c.matrices.current[0], &mut light.position, a, b, d, e, false),
                0x1204 => transform(&c.matrices.current[0], &mut light.direction, a, b, d, e, true),
                0x1205 if a < 0.0 || a > 128.0 => return c.fail(INVALID_VALUE),
                0x1205 => light.exponent = a,
                0x1206 if a != 180.0 && (a < 0.0 || a > 90.0) => return c.fail(INVALID_VALUE),
                0x1206 => light.cutoff = a,
                0x1207..=0x1209 if a < 0.0 => return c.fail(INVALID_VALUE),
                0x1207 => light.constant = a,
                0x1208 => light.linear = a,
                0x1209 => light.quadratic = a,
                _ => return c.fail(INVALID_ENUM),
            }
        }
        MATERIAL => {
            if !matches!(object, 0x404 | 0x405 | 0x408)
                || !matches!(q, 0x1200..=0x1202 | 0x1600..=0x1603)
            {
                return c.fail(INVALID_ENUM);
            }
            if q == 0x1601 && (a < 0.0 || a > 128.0) {
                return c.fail(INVALID_VALUE);
            }
            for (index, face) in s.materials.iter_mut().enumerate() {
                if object != 0x408 && object != 0x404 + index as u32 {
                    continue;
                }
                match q {
                    0x1200 => face.ambient = [a, b, d, e],
                    0x1201 => face.diffuse = [a, b, d, e],
                    0x1202 => face.specular = [a, b, d, e],
                    0x1600 => face.emission = [a, b, d, e],
                    0x1601 => face.shininess = a,
                    0x1602 => {
                        face.ambient = [a, b, d, e];
                        face.diffuse = face.ambient;
                    }
                    _ => {} // Colour indices are accepted and always read back as 0, 1, 1.
                }
            }
        }
        MODEL => match q {
            0x0b51 => s.local_viewer = (a != 0.0 && !a.is_nan()) as u32,
            0x0b52 => s.light_two_side = (a != 0.0 && !a.is_nan()) as u32,
            0x0b53 => s.model_ambient = [a, b, d, e],
            0x81f8 if a == 33273.0 || a == 33274.0 => s.control = a as u32,
            _ => return c.fail(INVALID_ENUM),
        },
        _ => match q {
            0x0b61 => s.fog_index = a,
            0x0b62 if a < 0.0 => return c.fail(INVALID_VALUE),
            0x0b62 => s.fog_density = a,
            0x0b63 => s.fog_start = a,
            0x0b64 => s.fog_end = a,
            0x0b65 if matches!(a, 2048.0 | 2049.0 | 9729.0) => s.fog_mode = a as u32,
            0x0b66 => {
                let clamp = |v| if v == 0.0 { 0.0 } else { unit(v) };
                s.fog_color = [clamp(a), clamp(b), clamp(d), clamp(e)];
            }
            0x8450 if a == 33873.0 || a == 33874.0 => s.fog_source = a as u32,
            _ => return c.fail(INVALID_ENUM),
        },
    }
    0
}

// Material setters alone may run inside Begin. Check the arity before reading a vector.
macro_rules! parameters {
    ($group:expr, $scalar:ident, $vector:ident, $ty:ty, $int:expr $(, $object:ident)?) => {
        #[no_mangle]
        pub unsafe extern "C" fn $scalar(
            root: u32, id: u32, $($object: u32,)? q: u32, value: $ty,
        ) -> i32 {
            let Some(c) = open(root, id) else { return BAD_CONTEXT };
            if c.core() || (c.primitive != 0 && $group != MATERIAL) {
                return c.fail(INVALID_OPERATION);
            }
            if components($group, q) != 1 {
                return c.fail(INVALID_ENUM);
            }
            set_parameter(c, $group, 0 $(+ $object)?, q, value as f64, 0.0, 0.0, 0.0)
        }

        #[no_mangle]
        pub unsafe extern "C" fn $vector(
            root: u32, id: u32, $($object: u32,)? q: u32, lo: u32, hi: u32, room: u32,
        ) -> i32 {
            let Some(c) = open(root, id) else { return BAD_CONTEXT };
            if c.core() || (c.primitive != 0 && $group != MATERIAL) {
                return c.fail(INVALID_OPERATION);
            }
            let at = address(lo, hi);
            let count = components($group, q);
            let status = input(c, at, room, count * 4);
            if status != 0 {
                return status;
            }
            let read = |i: u32| {
                if i >= count {
                    return 0.0;
                }
                let v = read_unaligned((at as *const $ty).add(i as usize)) as f64;
                if $int && colour_parameter($group, q) { (2.0 * v + 1.0) / 4294967295.0 }
                else { v }
            };
            set_parameter(c, $group, 0 $(+ $object)?, q, read(0), read(1), read(2), read(3))
        }
    };
}

parameters!(SOURCE, glLightf, glLightfv, f32, false, light);
parameters!(SOURCE, glLighti, glLightiv, i32, true, light);
parameters!(MATERIAL, glMaterialf, glMaterialfv, f32, false, face);
parameters!(MATERIAL, glMateriali, glMaterialiv, i32, true, face);
parameters!(MODEL, glLightModelf, glLightModelfv, f32, false);
parameters!(MODEL, glLightModeli, glLightModeliv, i32, true);
parameters!(FOG_PARAMETERS, glFogf, glFogfv, f32, false);
parameters!(FOG_PARAMETERS, glFogi, glFogiv, i32, true);

unsafe fn get_parameter(
    c: &mut Context, group: u32, object: u32, q: u32, at: u64, room: u32, kind: u32,
) -> i32 {
    let v = if group == SOURCE {
        let Some(light) = c.server.sources.get(object.wrapping_sub(0x4000) as usize) else {
            return c.fail(INVALID_ENUM);
        };
        match q {
            0x1200 => &light.ambient,
            0x1201 => &light.diffuse,
            0x1202 => &light.specular,
            0x1203 => &light.position,
            0x1204 => &light.direction,
            0x1205 => return single(c, kind, at, room, light.exponent),
            0x1206 => return single(c, kind, at, room, light.cutoff),
            0x1207 => return single(c, kind, at, room, light.constant),
            0x1208 => return single(c, kind, at, room, light.linear),
            0x1209 => return single(c, kind, at, room, light.quadratic),
            _ => return c.fail(INVALID_ENUM),
        }
    } else {
        let Some(face) = c.server.materials.get(object.wrapping_sub(0x404) as usize) else {
            return c.fail(INVALID_ENUM);
        };
        match q {
            0x1200 => &face.ambient,
            0x1201 => &face.diffuse,
            0x1202 => &face.specular,
            0x1600 => &face.emission,
            0x1601 => return single(c, kind, at, room, face.shininess),
            0x1603 => return output(c, kind, at, room, 3, false, 0.0, 1.0, 1.0, 0.0),
            _ => return c.fail(INVALID_ENUM),
        }
    };
    let normal = kind == INT && colour_parameter(group, q);
    let convert = |value| if normal { unit(value) } else { value };
    output(c, kind, at, room, components(group, q), normal,
        convert(v[0]), convert(v[1]), convert(v[2]), convert(v[3]))
}

macro_rules! parameter_query {
    ($name:ident, $group:expr, $kind:expr) => {
        call!($name(c, object: u32, q: u32, lo: u32, hi: u32, room: u32), true, {
            get_parameter(c, $group, object, q, address(lo, hi), room, $kind)
        });
    };
}

parameter_query!(glGetLightfv, SOURCE, FLOAT);
parameter_query!(glGetLightiv, SOURCE, INT);
parameter_query!(glGetMaterialfv, MATERIAL, FLOAT);
parameter_query!(glGetMaterialiv, MATERIAL, INT);

// The two matrix work cells hold the halves of [modelview | identity] in row order.
// The inverse in row order is its transpose in column order.
fn plane_transform(m: &mut Matrices) {
    let a = &mut m.operand;
    let inv = &mut m.product;
    identity(inv);
    for (i, dst) in a.iter_mut().enumerate() {
        *dst = m.current[0][(i % 4) * 4 + i / 4];
    }
    for col in 0..4 {
        let mut pivot = col;
        for row in col + 1..4 {
            if a[row * 4 + col].abs() > a[pivot * 4 + col].abs() {
                pivot = row;
            }
        }
        let scale = a[pivot * 4 + col];
        if scale == 0.0 {
            identity(inv);
            return;
        }
        for k in 0..4 {
            let i = col * 4 + k;
            let j = pivot * 4 + k;
            a.swap(i, j);
            inv.swap(i, j);
            a[i] /= scale;
            inv[i] /= scale;
        }
        for row in 0..4 {
            if row != col {
                let factor = a[row * 4 + col];
                for k in 0..4 {
                    a[row * 4 + k] -= factor * a[col * 4 + k];
                    inv[row * 4 + k] -= factor * inv[col * 4 + k];
                }
            }
        }
    }
}

call!(glClipPlane(c, plane: u32, lo: u32, hi: u32, room: u32), true, {
    let at = address(lo, hi);
    let status = input(c, at, room, 32);
    if status != 0 {
        return status;
    }
    let Some(out) = c.server.planes.get_mut(plane.wrapping_sub(0x3000) as usize) else {
        return c.fail(INVALID_ENUM);
    };
    plane_transform(&mut c.matrices);
    let read = |i| read_unaligned((at as *const f64).add(i));
    transform(&c.matrices.product, out, read(0), read(1), read(2), read(3), false);
    0
});

call!(glGetClipPlane(c, plane: u32, lo: u32, hi: u32, room: u32), true, {
    let Some(v) = c.server.planes.get(plane.wrapping_sub(0x3000) as usize) else {
        return c.fail(INVALID_ENUM);
    };
    output(c, DOUBLE, address(lo, hi), room, 4, false, v[0], v[1], v[2], v[3])
});

// The canonical draw consumes only the conventional attributes and the first eight
// coordinates. Keep the others at query precision, including the generic values.
#[repr(C)]
#[derive(Clone, Copy)]
struct Attributes {
    color: Vector,
    secondary: Vector,
    normal: [f64; 3],
    fog: f64,
    index: f64,
    coords: [Vector; UNITS as usize],
    generic: [Vector; 16],
}

#[repr(C)]
struct ImmediateState {
    attributes: Attributes,
    provoking: u32,
}

#[repr(C)]
struct Immediate {
    at: u64,
    room: u32,
    count: u32,
    live: ImmediateState,
    saved: [ImmediateState; LIMIT],
    arrays: Pointers,
    saved_arrays: [Pointers; LIMIT],
}

const RECORD: u32 = 0x474c_4901;
const HEADER: u32 = 8 * 4;
const STRIDE: u32 = (16 + 4 * COORDS) * 4;
const MAX_VERTICES: u32 = (i32::MAX as u32 - HEADER) / STRIDE;

#[no_mangle]
pub extern "C" fn immediateLayout() -> u32 {
    RECORD
}

#[no_mangle]
pub extern "C" fn immediateHeader() -> u32 {
    HEADER
}

#[no_mangle]
pub extern "C" fn immediateStride() -> u32 {
    STRIDE
}

// expandMode leaves lists alone, even an incomplete last line or triangle.
fn indices(mode: u32, n: u32) -> u32 {
    match mode {
        2 if n >= 2 => n * 2,
        3 => n.saturating_sub(1) * 2,
        5 | 6 | 9 => n.saturating_sub(2) * 3,
        7 => (n / 4) * 6,
        8 => (n / 2).saturating_sub(1) * 6,
        _ => 0,
    }
}

#[no_mangle]
pub extern "C" fn immediateBytes(mode: u32, count: u32) -> i32 {
    if mode > 9 || count > MAX_VERTICES {
        return BAD_OUTPUT;
    }
    if count == 0 {
        return 0;
    }
    let bytes = HEADER + count * STRIDE + indices(mode, count) * 4;
    if bytes > i32::MAX as u32 { BAD_OUTPUT } else { bytes as i32 }
}

// ArrayElement may set only currents. A producer deciding how much to publish
// asks before End instead of maintaining a second vertex count.
#[no_mangle]
pub unsafe extern "C" fn pendingImmediateBytes(root: u32, id: u32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if c.primitive == 0 { 0 } else { immediateBytes(c.primitive - 1, c.immediate.count) }
}

impl Immediate {
    fn init(&mut self) {
        let v = &mut self.live.attributes;
        v.color = [1.0; 4];
        v.secondary[3] = 1.0;
        v.normal[2] = 1.0;
        v.index = 1.0;
        for t in &mut v.coords {
            t[3] = 1.0;
        }
        for g in &mut v.generic {
            g[3] = 1.0;
        }
        self.live.provoking = 0x8e4e;
        self.arrays.init();
    }

    fn valid(&self, primitive: u32) -> bool {
        primitive <= 10 && matches!(self.live.provoking, 0x8e4d | 0x8e4e)
            && self.room <= i32::MAX as u32
            && ((self.at == 0 && self.room == 0) || (self.at != 0 && self.room >= HEADER
                && self.at.checked_add(self.room as u64).is_some_and(|end| end <= memory_bytes())))
            && (self.count == 0 || (primitive != 0 && self.count <= MAX_VERTICES
                && HEADER + self.count * STRIDE <= self.room
                && immediateBytes(primitive - 1, self.count) > 0))
    }

    fn clear(&mut self) {
        self.count = 0;
        self.at = 0;
        self.room = 0;
    }

    // The full grant and the new count have been checked. No temporary vertex.
    unsafe fn emit(&mut self, x: f64, y: f64, z: f64, w: f64) {
        let ptr = (self.at + u64::from(HEADER + self.count * STRIDE)) as *mut f32;
        let v = &self.live.attributes;
        write_unaligned(ptr, x as f32);
        write_unaligned(ptr.add(1), y as f32);
        write_unaligned(ptr.add(2), z as f32);
        write_unaligned(ptr.add(3), w as f32);
        for (i, &lane) in v.color.iter().enumerate() {
            write_unaligned(ptr.add(4 + i), lane as f32);
        }
        for (i, &lane) in v.secondary.iter().enumerate() {
            write_unaligned(ptr.add(8 + i), lane as f32);
        }
        for (i, &lane) in v.normal.iter().enumerate() {
            write_unaligned(ptr.add(12 + i), lane as f32);
        }
        write_unaligned(ptr.add(15), v.fog as f32);
        for (unit, t) in v.coords.iter().take(COORDS as usize).enumerate() {
            for (i, &lane) in t.iter().enumerate() {
                write_unaligned(ptr.add(16 + 4 * unit + i), lane as f32);
            }
        }
        self.count += 1;
    }

    // The header is written only on completion. Hand the place on after the call returns.
    unsafe fn finish(&mut self, mode: u32, bytes: u32) {
        let n = self.count;
        let order = HEADER + n * STRIDE;
        let mut out = (self.at + u64::from(order)) as *mut u32;
        macro_rules! put {
            ($($lane:expr),+) => {{
                $(write_unaligned(out, $lane);
                out = out.wrapping_add(1);)+
            }};
        }
        if mode == 2 || mode == 3 {
            for i in 1..n {
                put!(i - 1, i);
            }
            if mode == 2 && n >= 2 {
                put!(n - 1, 0);
            }
        } else if mode == 5 {
            for i in 2..n {
                let odd = i & 1;
                put!(i - 2 + odd, i - 1 - odd, i);
            }
        } else if mode == 6 || mode == 9 {
            for i in 2..n {
                put!(0, i - 1, i);
            }
        } else if mode == 7 || mode == 8 {
            let mut i = 0;
            while i + 3 < n {
                let third = i + 2 + (mode - 7);
                let fourth = i + 3 - (mode - 7);
                put!(i, i + 1, third, i, third, fourth);
                i += if mode == 7 { 4 } else { 2 };
            }
        }
        let count = (out as usize).wrapping_sub((self.at + u64::from(order)) as usize) / 4;
        let topology = if mode == 0 { 0 } else if mode <= 3 { 1 } else { 4 };
        let header = self.at as *mut u32;
        write_unaligned(header.add(1), bytes);
        write_unaligned(header.add(2), mode);
        write_unaligned(header.add(3), topology);
        write_unaligned(header.add(4), n);
        write_unaligned(header.add(5), STRIDE);
        write_unaligned(header.add(6), order);
        write_unaligned(header.add(7), count as u32);
        write_unaligned(header, RECORD);
        self.clear();
    }
}

impl Context {
    unsafe fn record_span(&self, at: u64, room: u32) -> bool {
        let Some(dir) = place::<Directory>(self.root) else { return false };
        available(&*dir, self.root, Some(self), at, room, true)
    }

    unsafe fn require_record(&self, bytes: i32) -> i32 {
        let stream = &self.immediate;
        if bytes < 0 {
            return bytes;
        }
        if stream.room != 0 && !self.record_span(stream.at, stream.room) {
            return BAD_CONTEXT;
        }
        if stream.room < bytes as u32 { -bytes } else { 0 }
    }

    unsafe fn next_vertex(&self) -> i32 {
        let count = self.immediate.count + 1;
        if immediateBytes(self.primitive - 1, count) < 0 {
            return BAD_OUTPUT;
        }
        self.require_record((HEADER + count * STRIDE) as i32)
    }

    unsafe fn end_immediate(&mut self) -> i32 {
        let mode = self.primitive - 1;
        let bytes = immediateBytes(mode, self.immediate.count);
        let status = self.require_record(bytes);
        if status != 0 {
            return status;
        }
        if bytes == 0 {
            self.immediate.clear();
        } else {
            self.immediate.finish(mode, bytes as u32);
        }
        self.primitive = 0;
        0
    }
}

// One caller-owned record per primitive. A replacement is either the same start
// or a disjoint place. Move only the already assembled vertices on a retry.
#[no_mangle]
pub unsafe extern "C" fn reserveImmediate(
    root: u32, id: u32, lo: u32, hi: u32, room: u32,
) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    let at = address(lo, hi);
    let stream = &c.immediate;
    if room > i32::MAX as u32 || !c.record_span(at, room.max(HEADER)) {
        return BAD_OUTPUT;
    }
    if stream.room != 0 {
        if !c.record_span(stream.at, stream.room) {
            return BAD_CONTEXT;
        }
        if at != stream.at && at < stream.at + u64::from(stream.room)
            && at + u64::from(room) > stream.at
        {
            return BAD_OUTPUT;
        }
    }
    let bytes = stream.count * STRIDE;
    if room < HEADER + bytes {
        return -((HEADER + bytes) as i32);
    }
    if bytes != 0 && at != stream.at {
        core::ptr::copy_nonoverlapping(
            (stream.at + u64::from(HEADER)) as *const u8,
            (at + u64::from(HEADER)) as *mut u8,
            bytes as usize,
        );
    }
    c.immediate.at = at;
    c.immediate.room = room;
    0
}

call!(glProvokingVertex(c, value: u32), false, {
    if !matches!(value, 0x8e4d | 0x8e4e) {
        return c.fail(INVALID_ENUM);
    }
    c.immediate.live.provoking = value;
    0
});

// GL types used by the typed calls and the conventional client arrays.
const I8: u32 = 0x1400;
const U8: u32 = 0x1401;
const I16: u32 = 0x1402;
const U16: u32 = 0x1403;
const I32: u32 = 0x1404;
const U32: u32 = 0x1405;
const F32: u32 = 0x1406;
const F64: u32 = 0x140a;
const HALF: u32 = 0x140b;
const PACKED_I: u32 = 0x8d9f;
const PACKED_U: u32 = 0x8368;

const POSITION: u32 = 0;
const NORMAL: u32 = 1;
const PRIMARY: u32 = 2;
const INDEX: u32 = 3;
const EDGE: u32 = 5;
const SECONDARY: u32 = 6;
const FOG_COORD: u32 = 7;
const TEX_COORD: u32 = 8;
const GENERIC: u32 = 16;
const NORMALIZED_GENERIC: u32 = 17;
const RECT: u32 = 18;

fn normalizes(target: u32) -> bool {
    matches!(target, NORMAL | PRIMARY | SECONDARY | NORMALIZED_GENERIC)
}

fn component_width(kind: u32) -> u32 {
    if kind == F64 { 8 }
    else if kind == HALF { 2 }
    else if kind >= I32 { 4 }
    else { 1 << ((kind - I8) >> 1) }
}

fn convert(kind: u32, v: f64, norm: bool) -> f64 {
    if !norm || kind >= F32 {
        return v;
    }
    let top = (1u64 << (component_width(kind) * 8)) - 1;
    (if kind & 1 == 0 { 2.0 * v + 1.0 } else { v }) / top as f64
}

fn half(bits: u16) -> f64 {
    let sign = if bits & 0x8000 != 0 { -1.0 } else { 1.0 };
    let exponent = (bits >> 10) & 31;
    let mantissa = bits & 1023;
    if exponent == 31 {
        return if mantissa == 0 { sign * f64::INFINITY } else { f64::NAN };
    }
    let scale = f64::from_bits((998 + u64::from(exponent.max(1))) << 52);
    sign * f64::from(if exponent == 0 { mantissa } else { 1024 + mantissa }) * scale
}

fn unpack(word: u32, kind: u32, lane: u32, norm: bool) -> f64 {
    let bits = if lane == 3 { 2 } else { 10 };
    let mask = (1u32 << bits) - 1;
    let raw = (word >> (10 * lane)) & mask;
    if kind == PACKED_I {
        let v = (((raw << (32 - bits)) as i32) >> (32 - bits)) as f64;
        if norm { (2.0 * v + 1.0) / mask as f64 } else { v }
    } else if norm {
        raw as f64 / mask as f64
    } else {
        raw as f64
    }
}

unsafe fn component(at: u64, kind: u32, norm: bool) -> f64 {
    let value = match kind {
        I8 => *(at as *const i8) as f64,
        U8 => *(at as *const u8) as f64,
        I16 => read_unaligned(at as *const i16) as f64,
        U16 => read_unaligned(at as *const u16) as f64,
        I32 => read_unaligned(at as *const i32) as f64,
        U32 => read_unaligned(at as *const u32) as f64,
        F32 => return read_unaligned(at as *const f32) as f64,
        HALF => return half(read_unaligned(at as *const u16)),
        _ => return read_unaligned(at as *const f64),
    };
    convert(kind, value, norm)
}

impl Attributes {
    // Both ArrayElement and the direct calls use the same conventional slots.
    fn set(&mut self, slot: u32, x: f64, y: f64, z: f64, w: f64) {
        match slot {
            PRIMARY => self.color = [x, y, z, w],
            SECONDARY => self.secondary = [x, y, z, 1.0],
            NORMAL => self.normal = [x, y, z],
            INDEX => self.index = x,
            FOG_COORD => self.fog = x,
            // context.js accepts the flag but has no edge query or canonical lane.
            EDGE => {}
            _ => {
                if let Some(t) = self.coords.get_mut(slot.wrapping_sub(TEX_COORD) as usize) {
                    *t = [x, y, z, w];
                }
            }
        }
    }
}

impl Context {
    #[inline(never)]
    unsafe fn attribute(
        &mut self, target: u32, key: u32, x: f64, y: f64, z: f64, w: f64,
    ) -> i32 {
        if self.core() && !matches!(target, GENERIC | NORMALIZED_GENERIC) {
            return self.fail(INVALID_OPERATION);
        }
        let v = &mut self.immediate.live.attributes;
        match target {
            POSITION => {
                if self.primitive == 0 {
                    return 0;
                }
                let status = self.next_vertex();
                if status != 0 {
                    return status;
                }
                self.immediate.emit(x, y, z, w);
            }
            PRIMARY | SECONDARY | NORMAL | INDEX | FOG_COORD | EDGE => v.set(target, x, y, z, w),
            TEX_COORD => {
                let unit = key.wrapping_sub(TEXTURE0);
                if unit >= UNITS {
                    return self.fail(INVALID_ENUM);
                }
                v.set(TEX_COORD + unit, x, y, z, w);
            }
            GENERIC | NORMALIZED_GENERIC => {
                let Some(g) = v.generic.get_mut(key as usize) else {
                    return self.fail(INVALID_VALUE);
                };
                *g = [x, y, z, w];
            }
            RECT => {
                if self.primitive != 0 {
                    return self.fail(INVALID_OPERATION);
                }
                let bytes = immediateBytes(9, 4);
                let status = self.require_record(bytes);
                if status != 0 {
                    return status;
                }
                self.immediate.emit(x, y, 0.0, 1.0);
                self.immediate.emit(z, y, 0.0, 1.0);
                self.immediate.emit(z, w, 0.0, 1.0);
                self.immediate.emit(x, w, 0.0, 1.0);
                self.immediate.finish(9, bytes as u32);
            }
            _ => return UNSUPPORTED,
        }
        0
    }

    unsafe fn vector(
        &mut self, target: u32, key: u32, kind: u32, n: u32, at: u64, room: u32,
    ) -> i32 {
        let width = component_width(kind);
        let status = input(self, at, room, width * n);
        if status != 0 {
            return status;
        }
        let norm = normalizes(target);
        let step = u64::from(width);
        let x = component(at, kind, norm);
        let y = if n >= 2 { component(at + step, kind, norm) } else { 0.0 };
        let z = if n >= 3 { component(at + 2 * step, kind, norm) } else { 0.0 };
        let w = if n >= 4 { component(at + 3 * step, kind, norm) } else { 1.0 };
        self.attribute(target, key, x, y, z, w)
    }
}

// Short integer arguments enter as full words. Narrow them before normalisation,
// including a signed byte whose caller did not sign extend it.
macro_rules! vector_entry {
    ($name:ident, $target:expr, $kind:expr, $n:expr, $key:expr $(, $index:ident)?) => {
        #[no_mangle]
        pub unsafe extern "C" fn $name(
            root: u32, id: u32, $($index: u32,)? lo: u32, hi: u32, room: u32,
        ) -> i32 {
            let Some(c) = open(root, id) else { return BAD_CONTEXT };
            c.vector($target, $key, $kind, $n, address(lo, hi), room)
        }
    };
}

macro_rules! forms {
    ($scalar:ident, $vector:ident, $target:expr, $kind:expr, $abi:ty, $ty:ty,
        $n:expr, ($($v:ident),+ $(; $($default:expr),+)?), $key:expr $(, $index:ident)?) => {
        #[no_mangle]
        pub unsafe extern "C" fn $scalar(
            root: u32, id: u32, $($index: u32,)? $($v: $abi),+
        ) -> i32 {
            let Some(c) = open(root, id) else { return BAD_CONTEXT };
            let norm = normalizes($target);
            c.attribute($target, $key, $(convert($kind, $v as $ty as f64, norm)),+
                $(, $($default),+)?)
        }
        vector_entry!($vector, $target, $kind, $n, $key $(, $index)?);
    };
}

forms!(glVertex2d, glVertex2dv, POSITION,
    F64, f64, f64, 2, (x, y; 0.0, 1.0), 0);
forms!(glVertex2f, glVertex2fv, POSITION,
    F32, f32, f32, 2, (x, y; 0.0, 1.0), 0);
forms!(glVertex2i, glVertex2iv, POSITION,
    I32, i32, i32, 2, (x, y; 0.0, 1.0), 0);
forms!(glVertex2s, glVertex2sv, POSITION,
    I16, i32, i16, 2, (x, y; 0.0, 1.0), 0);
forms!(glVertex3d, glVertex3dv, POSITION,
    F64, f64, f64, 3, (x, y, z; 1.0), 0);
forms!(glVertex3f, glVertex3fv, POSITION,
    F32, f32, f32, 3, (x, y, z; 1.0), 0);
forms!(glVertex3i, glVertex3iv, POSITION,
    I32, i32, i32, 3, (x, y, z; 1.0), 0);
forms!(glVertex3s, glVertex3sv, POSITION,
    I16, i32, i16, 3, (x, y, z; 1.0), 0);
forms!(glVertex4d, glVertex4dv, POSITION,
    F64, f64, f64, 4, (x, y, z, w), 0);
forms!(glVertex4f, glVertex4fv, POSITION,
    F32, f32, f32, 4, (x, y, z, w), 0);
forms!(glVertex4i, glVertex4iv, POSITION,
    I32, i32, i32, 4, (x, y, z, w), 0);
forms!(glVertex4s, glVertex4sv, POSITION,
    I16, i32, i16, 4, (x, y, z, w), 0);

forms!(glColor3b, glColor3bv, PRIMARY,
    I8, i32, i8, 3, (x, y, z; 1.0), 0);
forms!(glColor3d, glColor3dv, PRIMARY,
    F64, f64, f64, 3, (x, y, z; 1.0), 0);
forms!(glColor3f, glColor3fv, PRIMARY,
    F32, f32, f32, 3, (x, y, z; 1.0), 0);
forms!(glColor3i, glColor3iv, PRIMARY,
    I32, i32, i32, 3, (x, y, z; 1.0), 0);
forms!(glColor3s, glColor3sv, PRIMARY,
    I16, i32, i16, 3, (x, y, z; 1.0), 0);
forms!(glColor3ub, glColor3ubv, PRIMARY,
    U8, i32, u8, 3, (x, y, z; 1.0), 0);
forms!(glColor3us, glColor3usv, PRIMARY,
    U16, i32, u16, 3, (x, y, z; 1.0), 0);
forms!(glColor3ui, glColor3uiv, PRIMARY,
    U32, u32, u32, 3, (x, y, z; 1.0), 0);
forms!(glColor4b, glColor4bv, PRIMARY,
    I8, i32, i8, 4, (x, y, z, w), 0);
forms!(glColor4d, glColor4dv, PRIMARY,
    F64, f64, f64, 4, (x, y, z, w), 0);
forms!(glColor4f, glColor4fv, PRIMARY,
    F32, f32, f32, 4, (x, y, z, w), 0);
forms!(glColor4i, glColor4iv, PRIMARY,
    I32, i32, i32, 4, (x, y, z, w), 0);
forms!(glColor4s, glColor4sv, PRIMARY,
    I16, i32, i16, 4, (x, y, z, w), 0);
forms!(glColor4ub, glColor4ubv, PRIMARY,
    U8, i32, u8, 4, (x, y, z, w), 0);
forms!(glColor4us, glColor4usv, PRIMARY,
    U16, i32, u16, 4, (x, y, z, w), 0);
forms!(glColor4ui, glColor4uiv, PRIMARY,
    U32, u32, u32, 4, (x, y, z, w), 0);

forms!(glNormal3b, glNormal3bv, NORMAL,
    I8, i32, i8, 3, (x, y, z; 1.0), 0);
forms!(glNormal3d, glNormal3dv, NORMAL,
    F64, f64, f64, 3, (x, y, z; 1.0), 0);
forms!(glNormal3f, glNormal3fv, NORMAL,
    F32, f32, f32, 3, (x, y, z; 1.0), 0);
forms!(glNormal3i, glNormal3iv, NORMAL,
    I32, i32, i32, 3, (x, y, z; 1.0), 0);
forms!(glNormal3s, glNormal3sv, NORMAL,
    I16, i32, i16, 3, (x, y, z; 1.0), 0);

forms!(glTexCoord1d, glTexCoord1dv, TEX_COORD,
    F64, f64, f64, 1, (x; 0.0, 0.0, 1.0), TEXTURE0);
forms!(glTexCoord1f, glTexCoord1fv, TEX_COORD,
    F32, f32, f32, 1, (x; 0.0, 0.0, 1.0), TEXTURE0);
forms!(glTexCoord1i, glTexCoord1iv, TEX_COORD,
    I32, i32, i32, 1, (x; 0.0, 0.0, 1.0), TEXTURE0);
forms!(glTexCoord1s, glTexCoord1sv, TEX_COORD,
    I16, i32, i16, 1, (x; 0.0, 0.0, 1.0), TEXTURE0);
forms!(glTexCoord2d, glTexCoord2dv, TEX_COORD,
    F64, f64, f64, 2, (x, y; 0.0, 1.0), TEXTURE0);
forms!(glTexCoord2f, glTexCoord2fv, TEX_COORD,
    F32, f32, f32, 2, (x, y; 0.0, 1.0), TEXTURE0);
forms!(glTexCoord2i, glTexCoord2iv, TEX_COORD,
    I32, i32, i32, 2, (x, y; 0.0, 1.0), TEXTURE0);
forms!(glTexCoord2s, glTexCoord2sv, TEX_COORD,
    I16, i32, i16, 2, (x, y; 0.0, 1.0), TEXTURE0);
forms!(glTexCoord3d, glTexCoord3dv, TEX_COORD,
    F64, f64, f64, 3, (x, y, z; 1.0), TEXTURE0);
forms!(glTexCoord3f, glTexCoord3fv, TEX_COORD,
    F32, f32, f32, 3, (x, y, z; 1.0), TEXTURE0);
forms!(glTexCoord3i, glTexCoord3iv, TEX_COORD,
    I32, i32, i32, 3, (x, y, z; 1.0), TEXTURE0);
forms!(glTexCoord3s, glTexCoord3sv, TEX_COORD,
    I16, i32, i16, 3, (x, y, z; 1.0), TEXTURE0);
forms!(glTexCoord4d, glTexCoord4dv, TEX_COORD,
    F64, f64, f64, 4, (x, y, z, w), TEXTURE0);
forms!(glTexCoord4f, glTexCoord4fv, TEX_COORD,
    F32, f32, f32, 4, (x, y, z, w), TEXTURE0);
forms!(glTexCoord4i, glTexCoord4iv, TEX_COORD,
    I32, i32, i32, 4, (x, y, z, w), TEXTURE0);
forms!(glTexCoord4s, glTexCoord4sv, TEX_COORD,
    I16, i32, i16, 4, (x, y, z, w), TEXTURE0);

forms!(glMultiTexCoord1dARB, glMultiTexCoord1dvARB, TEX_COORD,
    F64, f64, f64, 1, (x; 0.0, 0.0, 1.0), key, key);
forms!(glMultiTexCoord1fARB, glMultiTexCoord1fvARB, TEX_COORD,
    F32, f32, f32, 1, (x; 0.0, 0.0, 1.0), key, key);
forms!(glMultiTexCoord1iARB, glMultiTexCoord1ivARB, TEX_COORD,
    I32, i32, i32, 1, (x; 0.0, 0.0, 1.0), key, key);
forms!(glMultiTexCoord1sARB, glMultiTexCoord1svARB, TEX_COORD,
    I16, i32, i16, 1, (x; 0.0, 0.0, 1.0), key, key);
forms!(glMultiTexCoord2dARB, glMultiTexCoord2dvARB, TEX_COORD,
    F64, f64, f64, 2, (x, y; 0.0, 1.0), key, key);
forms!(glMultiTexCoord2fARB, glMultiTexCoord2fvARB, TEX_COORD,
    F32, f32, f32, 2, (x, y; 0.0, 1.0), key, key);
forms!(glMultiTexCoord2iARB, glMultiTexCoord2ivARB, TEX_COORD,
    I32, i32, i32, 2, (x, y; 0.0, 1.0), key, key);
forms!(glMultiTexCoord2sARB, glMultiTexCoord2svARB, TEX_COORD,
    I16, i32, i16, 2, (x, y; 0.0, 1.0), key, key);
forms!(glMultiTexCoord3dARB, glMultiTexCoord3dvARB, TEX_COORD,
    F64, f64, f64, 3, (x, y, z; 1.0), key, key);
forms!(glMultiTexCoord3fARB, glMultiTexCoord3fvARB, TEX_COORD,
    F32, f32, f32, 3, (x, y, z; 1.0), key, key);
forms!(glMultiTexCoord3iARB, glMultiTexCoord3ivARB, TEX_COORD,
    I32, i32, i32, 3, (x, y, z; 1.0), key, key);
forms!(glMultiTexCoord3sARB, glMultiTexCoord3svARB, TEX_COORD,
    I16, i32, i16, 3, (x, y, z; 1.0), key, key);
forms!(glMultiTexCoord4dARB, glMultiTexCoord4dvARB, TEX_COORD,
    F64, f64, f64, 4, (x, y, z, w), key, key);
forms!(glMultiTexCoord4fARB, glMultiTexCoord4fvARB, TEX_COORD,
    F32, f32, f32, 4, (x, y, z, w), key, key);
forms!(glMultiTexCoord4iARB, glMultiTexCoord4ivARB, TEX_COORD,
    I32, i32, i32, 4, (x, y, z, w), key, key);
forms!(glMultiTexCoord4sARB, glMultiTexCoord4svARB, TEX_COORD,
    I16, i32, i16, 4, (x, y, z, w), key, key);

forms!(glSecondaryColor3bEXT, glSecondaryColor3bvEXT, SECONDARY,
    I8, i32, i8, 3, (x, y, z; 1.0), 0);
forms!(glSecondaryColor3dEXT, glSecondaryColor3dvEXT, SECONDARY,
    F64, f64, f64, 3, (x, y, z; 1.0), 0);
forms!(glSecondaryColor3fEXT, glSecondaryColor3fvEXT, SECONDARY,
    F32, f32, f32, 3, (x, y, z; 1.0), 0);
forms!(glSecondaryColor3iEXT, glSecondaryColor3ivEXT, SECONDARY,
    I32, i32, i32, 3, (x, y, z; 1.0), 0);
forms!(glSecondaryColor3sEXT, glSecondaryColor3svEXT, SECONDARY,
    I16, i32, i16, 3, (x, y, z; 1.0), 0);
forms!(glSecondaryColor3ubEXT, glSecondaryColor3ubvEXT, SECONDARY,
    U8, i32, u8, 3, (x, y, z; 1.0), 0);
forms!(glSecondaryColor3usEXT, glSecondaryColor3usvEXT, SECONDARY,
    U16, i32, u16, 3, (x, y, z; 1.0), 0);
forms!(glSecondaryColor3uiEXT, glSecondaryColor3uivEXT, SECONDARY,
    U32, u32, u32, 3, (x, y, z; 1.0), 0);

forms!(glFogCoorddEXT, glFogCoorddvEXT, FOG_COORD,
    F64, f64, f64, 1, (x; 0.0, 0.0, 1.0), 0);
forms!(glFogCoordfEXT, glFogCoordfvEXT, FOG_COORD,
    F32, f32, f32, 1, (x; 0.0, 0.0, 1.0), 0);

forms!(glIndexd, glIndexdv, INDEX,
    F64, f64, f64, 1, (x; 0.0, 0.0, 1.0), 0);
forms!(glIndexf, glIndexfv, INDEX,
    F32, f32, f32, 1, (x; 0.0, 0.0, 1.0), 0);
forms!(glIndexi, glIndexiv, INDEX,
    I32, i32, i32, 1, (x; 0.0, 0.0, 1.0), 0);
forms!(glIndexs, glIndexsv, INDEX,
    I16, i32, i16, 1, (x; 0.0, 0.0, 1.0), 0);
forms!(glIndexub, glIndexubv, INDEX,
    U8, i32, u8, 1, (x; 0.0, 0.0, 1.0), 0);

forms!(glEdgeFlag, glEdgeFlagv, EDGE,
    U8, i32, u8, 1, (x; 0.0, 0.0, 1.0), 0);

forms!(glVertexAttrib1sARB, glVertexAttrib1svARB, GENERIC,
    I16, i32, i16, 1, (x; 0.0, 0.0, 1.0), key, key);
forms!(glVertexAttrib1fARB, glVertexAttrib1fvARB, GENERIC,
    F32, f32, f32, 1, (x; 0.0, 0.0, 1.0), key, key);
forms!(glVertexAttrib1dARB, glVertexAttrib1dvARB, GENERIC,
    F64, f64, f64, 1, (x; 0.0, 0.0, 1.0), key, key);
forms!(glVertexAttrib2sARB, glVertexAttrib2svARB, GENERIC,
    I16, i32, i16, 2, (x, y; 0.0, 1.0), key, key);
forms!(glVertexAttrib2fARB, glVertexAttrib2fvARB, GENERIC,
    F32, f32, f32, 2, (x, y; 0.0, 1.0), key, key);
forms!(glVertexAttrib2dARB, glVertexAttrib2dvARB, GENERIC,
    F64, f64, f64, 2, (x, y; 0.0, 1.0), key, key);
forms!(glVertexAttrib3sARB, glVertexAttrib3svARB, GENERIC,
    I16, i32, i16, 3, (x, y, z; 1.0), key, key);
forms!(glVertexAttrib3fARB, glVertexAttrib3fvARB, GENERIC,
    F32, f32, f32, 3, (x, y, z; 1.0), key, key);
forms!(glVertexAttrib3dARB, glVertexAttrib3dvARB, GENERIC,
    F64, f64, f64, 3, (x, y, z; 1.0), key, key);
forms!(glVertexAttrib4sARB, glVertexAttrib4svARB, GENERIC,
    I16, i32, i16, 4, (x, y, z, w), key, key);
forms!(glVertexAttrib4fARB, glVertexAttrib4fvARB, GENERIC,
    F32, f32, f32, 4, (x, y, z, w), key, key);
forms!(glVertexAttrib4dARB, glVertexAttrib4dvARB, GENERIC,
    F64, f64, f64, 4, (x, y, z, w), key, key);
forms!(glVertexAttrib4NubARB, glVertexAttrib4NubvARB, NORMALIZED_GENERIC,
    U8, i32, u8, 4, (x, y, z, w), key, key);

forms!(glVertexAttribI1i, glVertexAttribI1iv, GENERIC,
    I32, i32, i32, 1, (x; 0.0, 0.0, 1.0), key, key);
forms!(glVertexAttribI1ui, glVertexAttribI1uiv, GENERIC,
    U32, u32, u32, 1, (x; 0.0, 0.0, 1.0), key, key);
forms!(glVertexAttribI2i, glVertexAttribI2iv, GENERIC,
    I32, i32, i32, 2, (x, y; 0.0, 1.0), key, key);
forms!(glVertexAttribI2ui, glVertexAttribI2uiv, GENERIC,
    U32, u32, u32, 2, (x, y; 0.0, 1.0), key, key);
forms!(glVertexAttribI3i, glVertexAttribI3iv, GENERIC,
    I32, i32, i32, 3, (x, y, z; 1.0), key, key);
forms!(glVertexAttribI3ui, glVertexAttribI3uiv, GENERIC,
    U32, u32, u32, 3, (x, y, z; 1.0), key, key);
forms!(glVertexAttribI4i, glVertexAttribI4iv, GENERIC,
    I32, i32, i32, 4, (x, y, z, w), key, key);
forms!(glVertexAttribI4ui, glVertexAttribI4uiv, GENERIC,
    U32, u32, u32, 4, (x, y, z, w), key, key);

forms!(glVertexAttribL1d, glVertexAttribL1dv, GENERIC,
    F64, f64, f64, 1, (x; 0.0, 0.0, 1.0), key, key);
forms!(glVertexAttribL2d, glVertexAttribL2dv, GENERIC,
    F64, f64, f64, 2, (x, y; 0.0, 1.0), key, key);
forms!(glVertexAttribL3d, glVertexAttribL3dv, GENERIC,
    F64, f64, f64, 3, (x, y, z; 1.0), key, key);
forms!(glVertexAttribL4d, glVertexAttribL4dv, GENERIC,
    F64, f64, f64, 4, (x, y, z, w), key, key);

vector_entry!(glVertexAttrib4bvARB, GENERIC, I8, 4, key, key);
vector_entry!(glVertexAttrib4ivARB, GENERIC, I32, 4, key, key);
vector_entry!(glVertexAttrib4ubvARB, GENERIC, U8, 4, key, key);
vector_entry!(glVertexAttrib4usvARB, GENERIC, U16, 4, key, key);
vector_entry!(glVertexAttrib4uivARB, GENERIC, U32, 4, key, key);

vector_entry!(glVertexAttrib4NbvARB, NORMALIZED_GENERIC, I8, 4, key, key);
vector_entry!(glVertexAttrib4NsvARB, NORMALIZED_GENERIC, I16, 4, key, key);
vector_entry!(glVertexAttrib4NivARB, NORMALIZED_GENERIC, I32, 4, key, key);
vector_entry!(glVertexAttrib4NusvARB, NORMALIZED_GENERIC, U16, 4, key, key);
vector_entry!(glVertexAttrib4NuivARB, NORMALIZED_GENERIC, U32, 4, key, key);

vector_entry!(glVertexAttribI4bv, GENERIC, I8, 4, key, key);
vector_entry!(glVertexAttribI4sv, GENERIC, I16, 4, key, key);
vector_entry!(glVertexAttribI4ubv, GENERIC, U8, 4, key, key);
vector_entry!(glVertexAttribI4usv, GENERIC, U16, 4, key, key);


macro_rules! rectangles {
    ($name:ident, $vector:ident, $kind:expr, $abi:ty, $ty:ty) => {
        #[no_mangle]
        pub unsafe extern "C" fn $name(
            root: u32, id: u32, x: $abi, y: $abi, z: $abi, w: $abi,
        ) -> i32 {
            let Some(c) = open(root, id) else { return BAD_CONTEXT };
            c.attribute(RECT, 0, x as $ty as f64, y as $ty as f64, z as $ty as f64, w as $ty as f64)
        }

        #[no_mangle]
        pub unsafe extern "C" fn $vector(
            root: u32, id: u32, lo: u32, hi: u32, room: u32, lo2: u32, hi2: u32, room2: u32,
        ) -> i32 {
            let Some(c) = open(root, id) else { return BAD_CONTEXT };
            let a = address(lo, hi);
            let b = address(lo2, hi2);
            let step = component_width($kind);
            let first = input(c, a, room, step * 2);
            if first != 0 {
                return first;
            }
            let second = input(c, b, room2, step * 2);
            if second != 0 {
                return second;
            }
            c.attribute(RECT, 0, component(a, $kind, false),
                component(a + step as u64, $kind, false), component(b, $kind, false),
                component(b + step as u64, $kind, false))
        }
    };
}

rectangles!(glRectf, glRectfv, F32, f32, f32);
rectangles!(glRectd, glRectdv, F64, f64, f64);
rectangles!(glRecti, glRectiv, I32, i32, i32);
rectangles!(glRects, glRectsv, I16, i32, i16);

unsafe fn packed_attribute(
    c: &mut Context, target: u32, key: u32, kind: u32, norm: bool, n: u32, word: u32,
) -> i32 {
    if !matches!(kind, PACKED_I | PACKED_U) {
        // An invalid type enters as packedAttribute, which Begin disallows.
        return c.fail(if c.primitive == 0 { INVALID_ENUM } else { INVALID_OPERATION });
    }
    let x = unpack(word, kind, 0, norm);
    let y = if n > 1 { unpack(word, kind, 1, norm) } else { 0.0 };
    let z = if n > 2 { unpack(word, kind, 2, norm) } else { 0.0 };
    let w = if n > 3 { unpack(word, kind, 3, norm) } else { 1.0 };
    c.attribute(target, key, x, y, z, w)
}

macro_rules! packed {
    ($scalar:ident, $vector:ident, $target:expr, $n:expr, ($($arg:ident),+),
        $key:expr, $kind:expr, $norm:expr) => {
        #[no_mangle]
        pub unsafe extern "C" fn $scalar(
            root: u32, id: u32, $($arg: u32,)+ word: u32,
        ) -> i32 {
            let Some(c) = open(root, id) else { return BAD_CONTEXT };
            packed_attribute(c, $target, $key, $kind, $norm, $n, word)
        }
        #[no_mangle]
        pub unsafe extern "C" fn $vector(
            root: u32, id: u32, $($arg: u32,)+ lo: u32, hi: u32, room: u32,
        ) -> i32 {
            let Some(c) = open(root, id) else { return BAD_CONTEXT };
            let at = address(lo, hi);
            let status = input(c, at, room, 4);
            if status != 0 {
                return status;
            }
            packed_attribute(c, $target, $key, $kind, $norm, $n, read_unaligned(at as *const u32))
        }
    };
}

packed!(glVertexP2ui, glVertexP2uiv, POSITION, 2, (t), 0, t, false);
packed!(glVertexP3ui, glVertexP3uiv, POSITION, 3, (t), 0, t, false);
packed!(glVertexP4ui, glVertexP4uiv, POSITION, 4, (t), 0, t, false);
packed!(glNormalP3ui, glNormalP3uiv, NORMAL, 3, (t), 0, t, true);
packed!(glColorP3ui, glColorP3uiv, PRIMARY, 3, (t), 0, t, true);
packed!(glColorP4ui, glColorP4uiv, PRIMARY, 4, (t), 0, t, true);
packed!(glSecondaryColorP3ui, glSecondaryColorP3uiv, SECONDARY, 3, (t), 0, t, true);
packed!(glTexCoordP1ui, glTexCoordP1uiv, TEX_COORD, 1, (t), TEXTURE0, t, false);
packed!(glTexCoordP2ui, glTexCoordP2uiv, TEX_COORD, 2, (t), TEXTURE0, t, false);
packed!(glTexCoordP3ui, glTexCoordP3uiv, TEX_COORD, 3, (t), TEXTURE0, t, false);
packed!(glTexCoordP4ui, glTexCoordP4uiv, TEX_COORD, 4, (t), TEXTURE0, t, false);
packed!(glMultiTexCoordP1ui, glMultiTexCoordP1uiv, TEX_COORD, 1, (u, t), u, t, false);
packed!(glMultiTexCoordP2ui, glMultiTexCoordP2uiv, TEX_COORD, 2, (u, t), u, t, false);
packed!(glMultiTexCoordP3ui, glMultiTexCoordP3uiv, TEX_COORD, 3, (u, t), u, t, false);
packed!(glMultiTexCoordP4ui, glMultiTexCoordP4uiv, TEX_COORD, 4, (u, t), u, t, false);
packed!(glVertexAttribP1ui, glVertexAttribP1uiv, GENERIC, 1, (i, t, b), i, t, b & 255 != 0);
packed!(glVertexAttribP2ui, glVertexAttribP2uiv, GENERIC, 2, (i, t, b), i, t, b & 255 != 0);
packed!(glVertexAttribP3ui, glVertexAttribP3uiv, GENERIC, 3, (i, t, b), i, t, b & 255 != 0);
packed!(glVertexAttribP4ui, glVertexAttribP4uiv, GENERIC, 4, (i, t, b), i, t, b & 255 != 0);


// Slots 0..7 follow the enable bits of Client. Coordinates have one slot per
// client unit starting at 8. The address alone grants no read.
#[repr(C)]
#[derive(Clone, Copy)]
struct Pointer {
    at: u64,
    kind: u32,
    size: u32,
    stride: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Pointers {
    slots: [Pointer; 16],
}

fn array_target(slot: u32) -> u32 {
    slot.min(TEX_COORD)
}

fn accepts_type(target: u32, kind: u32) -> bool {
    match target {
        PRIMARY => matches!(kind, I8..=F32 | F64 | HALF | PACKED_I | PACKED_U),
        SECONDARY => matches!(kind, I8..=F32 | F64 | HALF),
        POSITION | TEX_COORD => matches!(kind, I16 | I32 | F32 | F64 | HALF | PACKED_I | PACKED_U),
        NORMAL => matches!(kind, I8 | I16 | I32 | F32 | F64 | HALF | PACKED_I | PACKED_U),
        FOG_COORD => matches!(kind, F32 | F64 | HALF),
        INDEX => matches!(kind, U8 | I16 | I32 | F32 | F64),
        EDGE => kind == U8,
        _ => false,
    }
}

fn accepts_size(target: u32, size: u32) -> bool {
    match target {
        POSITION => (2..=4).contains(&size),
        PRIMARY => matches!(size, 3 | 4),
        SECONDARY | NORMAL => size == 3,
        TEX_COORD => (1..=4).contains(&size),
        _ => size == 1,
    }
}

fn packed_size(target: u32, size: u32, kind: u32) -> bool {
    !matches!(kind, PACKED_I | PACKED_U) || size == 4 || target == NORMAL
}

impl Pointer {
    fn valid(&self, slot: u32) -> bool {
        let target = array_target(slot);
        accepts_type(target, self.kind) && accepts_size(target, self.size)
            && packed_size(target, self.size, self.kind) && self.stride <= i32::MAX as u32
            && self.at <= usize::MAX as u64
    }

    fn bytes(&self) -> u32 {
        if matches!(self.kind, PACKED_I | PACKED_U) { 4 }
        else { self.size * component_width(self.kind) }
    }

    fn offset(&self, index: u32) -> u64 {
        let step = if self.stride == 0 { self.bytes() } else { self.stride };
        u64::from(step) * u64::from(index)
    }

    unsafe fn lane(&self, at: u64, lane: u32, norm: bool) -> f64 {
        if lane >= self.size {
            return if lane == 3 { 1.0 } else { 0.0 };
        }
        if matches!(self.kind, PACKED_I | PACKED_U) {
            return unpack(read_unaligned(at as *const u32), self.kind, lane, norm);
        }
        component(at + u64::from(component_width(self.kind) * lane), self.kind, norm)
    }
}

impl Pointers {
    fn init(&mut self) {
        for (i, p) in self.slots.iter_mut().enumerate() {
            let slot = i as u32;
            p.kind = if slot == EDGE { U8 } else { F32 };
            p.size = if matches!(slot, NORMAL | SECONDARY) { 3 }
                else if matches!(slot, POSITION | PRIMARY | TEX_COORD..=15) { 4 }
                else { 1 };
        }
    }

    fn valid(&self) -> bool {
        self.slots.iter().enumerate().all(|(i, p)| i == 4 || p.valid(i as u32))
    }
}

impl Client {
    fn valid(&self) -> bool {
        self.active < COORDS && self.arrays & !0xef == 0 && self.coordinates < (1 << COORDS)
    }

    fn enabled(&self, slot: u32) -> bool {
        if slot >= TEX_COORD {
            self.coordinates & (1 << (slot - TEX_COORD)) != 0
        } else {
            self.arrays & (1 << slot) != 0
        }
    }
}

fn set_pointer(c: &mut Context, target: u32, size: u32, kind: u32, stride: i32, at: u64) -> i32 {
    if !accepts_type(target, kind) {
        return c.fail(INVALID_ENUM);
    }
    if stride < 0 || !accepts_size(target, size) {
        return c.fail(INVALID_VALUE);
    }
    if !packed_size(target, size, kind) {
        return c.fail(INVALID_OPERATION);
    }
    if at > usize::MAX as u64 {
        return BAD_OUTPUT;
    }
    let slot = if target == TEX_COORD { target + c.client.active } else { target };
    let Some(p) = c.immediate.arrays.slots.get_mut(slot as usize) else { return BAD_CONTEXT };
    p.kind = kind;
    p.size = size;
    p.at = at;
    p.stride = stride as u32;
    0
}

macro_rules! pointer {
    ($name:ident, $target:expr, ($($arg:ident: $ty:ty),*), $size:expr, $kind:expr) => {
        call!($name(c, $($arg: $ty,)* stride: i32, lo: u32, hi: u32), true, {
            set_pointer(c, $target, $size, $kind, stride, address(lo, hi))
        });
    };
}

pointer!(glVertexPointer, POSITION, (size: u32, kind: u32), size, kind);
pointer!(glNormalPointer, NORMAL, (kind: u32), 3, kind);
pointer!(glColorPointer, PRIMARY, (size: u32, kind: u32), size, kind);
pointer!(glIndexPointer, INDEX, (kind: u32), 1, kind);
pointer!(glTexCoordPointer, TEX_COORD, (size: u32, kind: u32), size, kind);
pointer!(glEdgeFlagPointer, EDGE, (), 1, U8);
pointer!(glSecondaryColorPointerEXT, SECONDARY, (size: u32, kind: u32), size, kind);
pointer!(glFogCoordPointerEXT, FOG_COORD, (kind: u32), 1, kind);

unsafe fn pointer_output(c: &Context, value: u64, at: u64, room: u32) -> i32 {
    if at == 0 {
        return 0;
    }
    let bytes = size_of::<usize>() as u32;
    if room > i32::MAX as u32 || room < bytes || !span(c, at, bytes) {
        return BAD_OUTPUT;
    }
    write_unaligned(at as *mut usize, value as usize);
    1
}

call!(glGetPointerv(c, q: u32, lo: u32, hi: u32, room: u32), true, {
    let slot = match q {
        0x8244 | 0x8245 => return pointer_output(c, 0, address(lo, hi), room),
        0x808e..=0x8091 | 0x8093 => q - 0x808e,
        0x8092 => TEX_COORD + c.client.active,
        0x845d => SECONDARY,
        0x8456 => FOG_COORD,
        _ => return c.fail(INVALID_ENUM),
    };
    let Some(p) = c.immediate.arrays.slots.get(slot as usize) else { return BAD_CONTEXT };
    if !p.valid(slot) {
        return BAD_CONTEXT;
    }
    pointer_output(c, p.at, address(lo, hi), room)
});

// Preflight every enabled element, including the last coordinate. The grant
// covers this call only. Interleaved read-only arrays may share bytes.
unsafe fn element_bytes(c: &Context, index: u32, base: u64) -> i32 {
    if !c.immediate.arrays.valid() {
        return BAD_CONTEXT;
    }
    let mut need = 0u64;
    for (i, p) in c.immediate.arrays.slots.iter().enumerate() {
        let slot = i as u32;
        if matches!(slot, INDEX | EDGE | 4) || !c.client.enabled(slot) {
            continue;
        }
        let Some(at) = p.at.checked_add(p.offset(index)) else { return BAD_OUTPUT };
        let Some(end) = at.checked_add(u64::from(p.bytes())) else { return BAD_OUTPUT };
        if at < base || end > memory_bytes() {
            return BAD_OUTPUT;
        }
        need = need.max(end - base);
    }
    if need == 0 {
        return 0;
    }
    if need > i32::MAX as u64 || !span(c, base, need as u32) {
        return BAD_OUTPUT;
    }
    need as i32
}

#[no_mangle]
pub unsafe extern "C" fn arrayElementBytes(
    root: u32, id: u32, index: i32, lo: u32, hi: u32,
) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if index < 0 {
        return BAD_OUTPUT;
    }
    element_bytes(c, index as u32, address(lo, hi))
}

#[no_mangle]
pub unsafe extern "C" fn glArrayElement(
    root: u32, id: u32, index: i32, lo: u32, hi: u32, room: u32,
) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if room > i32::MAX as u32 {
        return BAD_OUTPUT;
    }
    if index < 0 {
        return c.fail(INVALID_VALUE);
    }
    let index = index as u32;
    let need = element_bytes(c, index, address(lo, hi));
    if need <= 0 {
        return need;
    }
    if room < need as u32 {
        // The size of an array grant can coincide with any record size.
        return -5;
    }
    if c.core() {
        return c.fail(INVALID_OPERATION);
    }
    let emit = c.primitive != 0 && c.client.enabled(POSITION);
    if emit {
        let status = c.next_vertex();
        if status != 0 {
            return status;
        }
    }
    // ArrayElement sets currents before taking the vertex. The reference leaves
    // colour index and edge flag alone even with their arrays enabled.
    for (i, p) in c.immediate.arrays.slots.iter().enumerate().skip(1) {
        let slot = i as u32;
        if matches!(slot, INDEX | EDGE | 4) || !c.client.enabled(slot) {
            continue;
        }
        let at = p.at + p.offset(index);
        let norm = normalizes(slot);
        let x = p.lane(at, 0, norm);
        let y = p.lane(at, 1, norm);
        let z = p.lane(at, 2, norm);
        let w = p.lane(at, 3, norm);
        c.immediate.live.attributes.set(slot, x, y, z, w);
    }
    if emit {
        let p = &c.immediate.arrays.slots[0];
        let at = p.at + p.offset(index);
        c.immediate.emit(p.lane(at, 0, false), p.lane(at, 1, false),
            p.lane(at, 2, false), p.lane(at, 3, false));
    }
    0
}

// Generic pointer queries see the conventional array at an aliased index.
// The current generic values themselves remain independent.
fn alias(index: u32) -> Option<u32> {
    match index {
        0 | 8..=15 => Some(index),
        2 | 3 => Some(index - 1),
        4 | 5 => Some(index + 2),
        _ => None,
    }
}

unsafe fn attrib_query(
    c: &mut Context, index: u32, q: u32, kind: u32, at: u64, room: u32,
) -> i32 {
    let Some(v) = c.immediate.live.attributes.generic.get(index as usize) else {
        return c.fail(INVALID_VALUE);
    };
    if q == 0x8626 && kind != 0 {
        // The DLL writes generic integers with ToInt32, which truncates.
        if kind == INT {
            let trunc = |x: f64| if x.abs() < 4503599627370496.0 { x as i64 as f64 } else { x };
            return output(c, kind, at, room, 4, false,
                trunc(v[0]), trunc(v[1]), trunc(v[2]), trunc(v[3]));
        }
        return output(c, kind, at, room, 4, false, v[0], v[1], v[2], v[3]);
    }
    let slot = alias(index);
    let p = slot.and_then(|i| c.immediate.arrays.slots.get(i as usize));
    if let (Some(i), Some(row)) = (slot, p) {
        if !row.valid(i) {
            return BAD_CONTEXT;
        }
    }
    if kind == 0 {
        if q != 0x8645 {
            return c.fail(INVALID_ENUM);
        }
        return pointer_output(c, p.map_or(0, |row| row.at), at, room);
    }
    let value = match q {
        0x8622 => slot.is_some_and(|i| c.client.enabled(i)) as u32,
        0x8623 => p.map_or(4, |row| row.size),
        0x8624 => p.map_or(0, |row| row.stride),
        0x8625 => p.map_or(F32, |row| row.kind),
        0x886a => slot.is_some_and(normalizes) as u32,
        0x889f | 0x88fe | 0x88fd | 0x874e | 0x82d5 => 0,
        0x82d4 => index,
        _ => return c.fail(INVALID_ENUM),
    };
    single(c, kind, at, room, value as f64)
}

macro_rules! attrib_getter {
    ($name:ident, $kind:expr) => {
        call!($name(c, index: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
            attrib_query(c, index, q, $kind, address(lo, hi), room)
        });
    };
}

attrib_getter!(glGetVertexAttribfvARB, FLOAT);
attrib_getter!(glGetVertexAttribdvARB, DOUBLE);
attrib_getter!(glGetVertexAttribivARB, INT);
attrib_getter!(glGetVertexAttribIiv, INT);
attrib_getter!(glGetVertexAttribIuiv, INT);
attrib_getter!(glGetVertexAttribLdv, DOUBLE);
attrib_getter!(glGetVertexAttribPointervARB, 0);

// The interleaved formats all have the same order. Only C4UB takes one
// packed word. A stride of zero selects the size of the whole tuple.
call!(glInterleavedArrays(c, format: u32, stride: i32, lo: u32, hi: u32), true, {
    if !(0x2a20..=0x2a2d).contains(&format) {
        return c.fail(INVALID_ENUM);
    }
    if stride < 0 {
        return c.fail(INVALID_VALUE);
    }
    let at = address(lo, hi);
    let four = matches!(format, 0x2a28 | 0x2a2d);
    let tex = if four { 4 } else if format >= 0x2a27 { 2 } else { 0 };
    let byte = matches!(format, 0x2a22 | 0x2a23 | 0x2a29);
    let rgb = matches!(format, 0x2a24 | 0x2a2a);
    let rgba = matches!(format, 0x2a26 | 0x2a2c | 0x2a2d);
    let normal = matches!(format, 0x2a25 | 0x2a26 | 0x2a2b..=0x2a2d);
    let vertex = if four { 4 } else if matches!(format, 0x2a20 | 0x2a22) { 2 } else { 3 };
    let color_at = tex * 4;
    let normal_at = color_at + 4 * (byte as u32 + 3 * rgb as u32 + 4 * rgba as u32);
    let vertex_at = normal_at + 12 * normal as u32;
    if at > usize::MAX as u64 - u64::from(vertex_at) {
        return BAD_OUTPUT;
    }
    let step = if stride != 0 { stride } else { (vertex_at + 4 * vertex) as i32 };
    let bit = 1 << c.client.active;
    c.client.coordinates &= !bit;
    c.client.arrays = 1 << POSITION;
    if tex != 0 {
        c.client.coordinates |= bit;
        set_pointer(c, TEX_COORD, tex, F32, step, at);
    }
    if byte || rgb || rgba {
        c.client.arrays |= 1 << PRIMARY;
        set_pointer(c, PRIMARY, if rgb { 3 } else { 4 }, if byte { U8 } else { F32 },
            step, at + u64::from(color_at));
    }
    if normal {
        c.client.arrays |= 1 << NORMAL;
        set_pointer(c, NORMAL, 3, F32, step, at + u64::from(normal_at));
    }
    set_pointer(c, POSITION, vertex, F32, step, at + u64::from(vertex_at))
});
