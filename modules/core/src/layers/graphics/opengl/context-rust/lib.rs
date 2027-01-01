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
            fn restore(&mut self, saved: &Self, mask: u32) {
                $(if mask & ($mask) != 0 {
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
    CURRENT => {
        raster_valid: u32, raster: Vector, raster_color: Vector, raster_coord: Vector,
        raster_distance: f64,
    }
    0x8000 => { hints: [u32; 8] }
    EVAL => { grid: [f64; 6], segments: [i32; 3] }
    POINT => { point: [f64; 6], sprite_origin: u32 }
    LIGHTING => { vertex_clamp: u32 }
    COLOR => { fragment_clamp: u32, read_clamp: u32 }
    POINT => { point_size: f64 }
    LINE => { line_width: f64, pattern: u32, repeat: i32 }
    POLYGON => {
        cull_face: u32, front_face: u32, front_mode: u32, back_mode: u32,
        factor: f64, units: f64, clamp: f64,
    }
    PIXEL => {
        read_buffer: u32, map_color: u32, map_stencil: u32, transfer: [f64; 16],
    }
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
    STENCIL => { clear_stencil: i32, face: u32, faces: [Stencil; 2] }
    VIEWPORT => { viewport: Vector, near: f64, far: f64 }
    TRANSFORM => { origin: u32, depth_mode: u32, matrix_mode: u32, planes: [Vector; 6] }
    TRANSFORM => { assembly: [u32; 2] }
    COLOR => {
        draw_buffer: u32, draw_rest: [u32; 3], clear_color: [f64; 4], blend_color: [f64; 4],
        color_mask: [u32; 4], mask_count: u32, alpha_func: u32, alpha_ref: f64,
        src: u32, dst: u32, src_alpha: u32, dst_alpha: u32, rgb_eq: u32, alpha_eq: u32,
        logic_op: u32,
    }
    0x20000 => { list_base: u32 }
    TEXTURE => { active: u32, textures: [[u32; 11]; 16] }
    SCISSOR => { scissor: [i32; 4] }
    MULTISAMPLE => { coverage: f64, invert: u32, samples: i32, min_shading: f64 }
});

attributes!(Client {
    PIXEL_STORE => {
        unpack_swap: u32, unpack_lsb: u32, unpack_alignment: u32,
        unpack_row: f64, unpack_rows: f64, unpack_pixels: f64,
        unpack_height: f64, unpack_images: f64,
        pack_swap: u32, pack_lsb: u32, pack_alignment: u32,
        pack_row: f64, pack_rows: f64, pack_pixels: f64, pack_height: f64, pack_images: f64,
    }
    ARRAYS => {
        active: u32, arrays: u32, coordinates: u32, array: u32, element: u32,
        lock_first: i32, lock_count: i32, lock_epoch: u32,
    }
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
    group: u32,
    objects: Bindings,
    list: Compilation,
    phase: u32,
    produced: u32,
    steps: u32,
    required: u32,
    frame_width: u32,
    frame_height: u32,
    map_set: u32,
    program: Reference,
    image_units: [ImageUnit; 8],
    extra: Extra,
    saved_extra: [u32; LIMIT],
    indexed: [DrawBuffer; 3],
    ext_back: Stencil,
    restart_index: u32,
    render_mode: u32,
    patch_vertices: u32,
    inner: [f64; 2],
    outer: Vector,
    thread: u32,
    draw_dc: u32,
    read_dc: u32,
    pixel_format: u32,
    wait_sync: u32,
    wait_start: u64,
    wait_duration: u64,
    submission: u32,
    ready: u32,
    barriers: u32,
    env: [u32; 16],
    saved_env: [[u32; 16]; LIMIT],
    eye: Vector,
    clip: Vector,
    pipeline: u32,
    pipelines: [Pipeline; 16],
    generation: u32,
    feedback: u32,
    paused: u32,
    capture: u32,
    capture_program: u32,
    feedback_name: u32,
    feedback_objects: [FeedbackObject; 17],
    choices: [StageChoices; 6],
    cause: u32,
    callback: u64,
    parameter: u64,
    debug_count: u32,
    debug_head: u32,
    debug_depth: u32,
    debug_rules: u32,
    env_values: [[f32; 384]; 2],
    assembly_error: u32,
    error_length: u32,
    error_text: [u8; 1024],
    known: u32,
    collect: u32,
    results: [Measurement; 64],
    passed: [u8; 512],
}

// Context numbers live for one owner. A place can be returned and used again
// immediately. Only the directory and its links ever supply a place to a GL call.
const BUCKETS: usize = 64;
// The prefix of a context stays at layout 3. Only this directory owns the longer places.
const DIRECTORY: u32 = 0x474c_440c;

// Only callers predating selectGuest keep the original build-specific defaults.
// A process owner supplies its port width, independently of the run's build.
#[cfg(target_arch = "wasm32")]
const LEGACY_POINTER: u32 = 4;
#[cfg(target_arch = "wasm64")]
const LEGACY_POINTER: u32 = 8;

#[repr(C)]
struct Directory {
    layout: u32,
    issued: u32,
    rotation: u32,
    first: [u32; BUCKETS],
    names: Names,
    arrays: [VertexArray; VAOS],
    tape: Tape,
    trial: Context,
    provisional: Names,
    pixel_bytes: u32,
    pixel_check: u32,
    maps: [MapSet; MAP_SETS],
    shaders: ShaderTable,
    trial_shaders: ShaderTable,
    copied_shaders: u32,
    extended: [Extra; EXTRA_ROWS],
    trial_extended: [Extra; EXTRA_ROWS],
    payload: [u8; LIST_BYTES],
    trial_used: [u32; BLOCKS],
    strings: [ExtensionList; 8],
    pattern_work: [u32; 32],
    environments: Environments,
    trial_env: Environments,
    evaluators: [ControlNet; 32],
    trial_targets: u32,
    trial_assembly: [u64; 32],
    guest: u32,
    distribution: Distribution,
    windows: Windows,
    debug: [DebugState; 4],
    labels: [Label; 256],
    assembly: [Assembly; 32],
    assembly_ticket: u32,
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

#[no_mangle]
pub extern "C" fn contextGroupOffset() -> u32 {
    core::mem::offset_of!(Context, group) as u32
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
    (*dir).pixel_check = !0;
    (*dir).tape.init();
    (*dir).environments.rows[0].init();
    0
}

unsafe fn directory<'a>(root: u32) -> Option<&'a mut Directory> {
    let dir = &mut *place::<Directory>(root)?;
    (dir.layout == DIRECTORY && matches!(dir.guest, 0 | 4 | 8) && dir.names.high < SLOTS as u32
        && dir.pixel_check == !dir.pixel_bytes && dir.pixel_bytes <= i32::MAX as u32
        && root as u64 * 4 + directoryBytes() as u64 + dir.pixel_bytes as u64 <= memory_bytes()
        && dir.names.book.count < IMAGES as u32 && dir.distribution.valid(dir.issued)
        && dir.tape.free <= COMMANDS as u32).then_some(dir)
}

#[no_mangle]
pub unsafe extern "C" fn selectGuest(root: u32, bytes: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    if dir.issued != 0 || dir.guest != 0 || !matches!(bytes, 4 | 8) { return BAD_CONTEXT; }
    dir.guest = bytes;
    0
}

impl Directory {
    fn pointer_bytes(&self) -> u32 {
        if self.guest == 0 { LEGACY_POINTER } else { self.guest }
    }
}

#[no_mangle]
pub unsafe extern "C" fn guestPointerSize(root: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    dir.pointer_bytes() as i32
}

// Test representability in the process. This grants no access to the run.
fn guest_range(width: u32, at: u64, bytes: u32) -> bool {
    let last = if width == 4 { u32::MAX as u64 } else { u64::MAX };
    at <= last && (bytes == 0 || (at != 0 && u64::from(bytes - 1) <= last - at))
}

#[no_mangle]
pub unsafe extern "C" fn guestRange(root: u32, lo: u32, hi: u32, bytes: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    if guest_range(dir.pointer_bytes(), address(lo, hi), bytes) { 0 } else { BAD_OUTPUT }
}

impl Context {
    // open() has checked this owner. The field is immutable after init.
    fn pointer_bytes(&self) -> u32 {
        let dir = (self.root as usize * 4) as *const Directory;
        unsafe { (*dir).pointer_bytes() }
    }

    fn pointer_limit(&self) -> u64 {
        if self.pointer_bytes() == 4 { u32::MAX as u64 } else { u64::MAX }
    }

    // The original engine ABI always allowed signed 64-bit buffer ranges.
    // The x86 process ABI restricts GLintptr and GLsizeiptr to signed words.
    fn offset_limit(&self) -> i64 {
        let dir = (self.root as usize * 4) as *const Directory;
        if unsafe { (*dir).guest } == 4 { i32::MAX as i64 } else { i64::MAX }
    }
}

// Only the cold owner supplies these samples. An unprobed directory cannot
// rotate and a profile cannot be changed after the first context is issued.
const MATCHED: u32 = 1;
const PRECISE: u32 = 3;
const UNMATCHED: u32 = 2;

#[no_mangle]
pub unsafe extern "C" fn probeRotation(root: u32, cos_a: f64, cos_b: f64, sin_c: f64) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    if dir.issued != 0 || dir.rotation != 0 {
        return BAD_CONTEXT;
    }
    let matches = cos_a == 0.5673015405732474 && cos_b == 0.4887648941196278
        && sin_c == 0.66918014689982;
    let precise = cos_a == 0.5673015405732476 && cos_b == 0.48876489411962787
        && sin_c == 0.6691801468998201;
    dir.rotation = if matches { MATCHED } else if precise { PRECISE } else { UNMATCHED };
    0
}

#[no_mangle]
pub unsafe extern "C" fn finish(root: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    if dir.first.iter().any(|&head| head != 0) || dir.names.book.count != 0
        || dir.distribution.issued != dir.distribution.played
    {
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
        if overlaps(at, at + u64::from(contextBytes()), root, directoryBytes() + dir.pixel_bytes) {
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
    let Some(c) = find(root, id, false) else { return 0 };
    let Some(dir) = directory(root) else { return 0 };
    if !dir.valid_owner(c) { return 0; }
    if !dir.shaders.valid(c) { return 0; }
    if !c.saved_env.iter().all(|ids| dir.environments.valid(ids)) { return 0; }
    if c.wait_sync != 0 { drop_wait(c, &mut dir.names); }
    dir.environments.drop_units(&c.env);
    for units in &c.saved_env { dir.environments.drop_units(units); }
    if c.map_set != 0 {
        let Some(set) = dir.maps.get_mut((c.map_set - 1) as usize) else { return 0 };
        if set.owner != id { return 0; }
        set.owner = 0;
    }
    for net in &mut dir.evaluators {
        if net.owner == id { net.owner = 0; }
    }
    for row in &mut dir.debug {
        if row.owner == id { write_bytes(row, 0, 1); }
    }
    for row in &mut dir.labels {
        if row.context == id { row.kind = 0; }
    }
    for row in &mut dir.assembly {
        if row.context == id { row.target = 0; }
    }
    for s in &mut dir.strings {
        if s.owner == id { s.owner = 0; }
    }
    for extra in &mut dir.extended {
        if extra.mask == id { extra.mask = 0; }
    }
    for pipeline in &mut c.pipelines {
        pipeline.clear(&mut dir.shaders, c.group);
    }
    dir.shaders.unbind(c);
    for sampler in &c.objects.samplers { dir.names.drop_ref(sampler.serial); }
    dir.names.drop_ref(c.objects.draw.serial);
    dir.names.drop_ref(c.objects.read.serial);
    dir.names.drop_ref(c.objects.render.serial);
    dir.names.book.release_local(id);
    dir.leave(c.group);
    dir.tape.discard(c.list.serial);
    for row in &mut dir.names.rows {
        if row.owner == id && matches!(row.kind, VAO | QUERY) {
            row.kind = 0;
        }
    }
    for vao in &mut dir.arrays {
        if vao.owner == id { vao.owner = 0; }
    }
    find(root, id, true).map_or(0, |c| word(c))
}

// The engine owns this entire place exclusively until the call returns. Check the
// layout and every index read back from memory before using a row or a shift.
unsafe fn open<'a>(root: u32, id: u32) -> Option<&'a mut Context> {
    let c = find(root, id, false)?;
    if c.server.active >= UNITS || !c.client.valid()
        || !matches!(c.server.face, 0x404 | 0x405) || c.attached > 1
        || c.major == 0 || c.major > 4 || c.minor > 6 || c.profile > 2 || c.flags > 3
        || (c.thread == 0) != (c.draw_dc == 0) || (c.thread == 0) != (c.read_dc == 0)
        || (c.thread != 0 && (c.pixel_format == 0 || c.attached == 0))
        || c.depth > LIMIT as u32 || c.client_depth > LIMIT as u32
        || !matches!(c.server.matrix_mode, MODELVIEW..=TEXTURE_MODE)
        || !matches!(c.server.mask_count, 1 | 4)
        || (c.primitive != 0 && c.core())
        || !c.immediate.valid(c.primitive) || c.phase != 0
        || !c.immediate.arrays.valid(c.pointer_limit())
        || c.objects.device > 1 || c.objects.timed > 1
        || c.submission > i32::MAX as u32 || c.ready > 5
        || (c.ready != 0 && (c.objects.device == 0 || c.submission == 0))
        || (!matches!(c.ready, 3 | 4) && c.barriers != 0)
        || !directory(root)?.valid_owner(c)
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
    if !dir.names.room(1) { return CAPACITY; }
    let group = dir.names.insert(GROUP, id, id, 1);
    write_bytes(ptr, 0, 1);
    let c = &mut *ptr;
    c.group = group;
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
    c.ext_back.init();
    c.render_mode = 0x1c00;
    c.patch_vertices = 3;
    c.inner.fill(1.0);
    c.outer.fill(1.0);
    c.extra.pattern.fill(u32::MAX);
    for draw in &mut c.indexed { draw.mask.fill(1); }
    for image in &mut c.image_units {
        image.access = 0x88b8;
        image.format = 0x8229;
    }
    c.immediate.init();
    c.objects.default_array.pointers.init();
    c.objects.window_draw = 0x405;
    c.client.unpack_alignment = 4;
    c.client.pack_alignment = 4;
    let s = &mut c.server;
    s.debug_output = (flags >> 1) & 1;
    s.dither = 1;
    s.multisample = 1;
    s.raster_valid = 1;
    s.raster[3] = 1.0;
    s.raster_coord[3] = 1.0;
    s.raster_color.fill(1.0);
    s.hints.fill(0x1100);
    s.grid[1] = 1.0;
    s.grid[3] = 1.0;
    s.grid[5] = 1.0;
    s.segments.fill(1);
    s.vertex_clamp = 1;
    s.fragment_clamp = 0x891d;
    s.read_clamp = 0x891d;
    s.face = 0x404;
    for face in &mut s.faces { face.init(); }
    s.point[1] = 64.0;
    s.point[2] = 1.0;
    s.point[3] = 1.0;
    s.sprite_origin = 0x8ca2;
    for i in 2..8 { s.transfer[2 * i] = 1.0; }
    s.transfer[7] = 1.0;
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
    c.frame_width = width as u32;
    c.frame_height = height as u32;
    if c.attached == 0 {
        c.attached = 1;
        c.depth_bits = depth;
        c.double = double;
        c.server.viewport = [0.0, 0.0, width as f64, height as f64];
        c.server.scissor = [0, 0, width, height];
        c.server.draw_buffer = 0x404 + double;
        c.server.read_buffer = c.server.draw_buffer;
    }
    0
}

impl Context {
    fn fail(&mut self, code: u32) -> i32 {
        if self.error == 0 {
            self.error = code;
            self.cause = 0;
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

// A compiling entry reserves its entire command before running. A refused operation
// never becomes part of the list, even in COMPILE_AND_EXECUTE.
macro_rules! recorded {
    ($c:ident, $op:ident, ($($v:expr),*), $work:expr) => {{
        if $c.list.mode == 0 {
            $work
        } else {
            let status = $c.can_append(1);
            if status < 0 { return status; }
            let answer = if $c.list.mode == COMPILE { 0 } else { $work };
            if answer >= 0 {
                if let Some(cmd) = $c.append(Op::$op as u32) {
                    let mut lanes = cmd.args.iter_mut();
                    $(if let Some(dst) = lanes.next() { *dst = $v as f64; })*
                    let _ = &mut lanes;
                }
            }
            answer
        }
    }};
}

struct Action;

macro_rules! listed {
    ($name:ident($c:ident $(, $arg:ident: $ty:ty)*), $legacy:expr, $body:block) => {
        #[no_mangle]
        pub unsafe extern "C" fn $name(root: u32, id: u32, $($arg: $ty),*) -> i32 {
            let Some(c) = open(root, id) else { return BAD_CONTEXT };
            Context::$name(c, $($arg),*)
        }
        impl Context {
            unsafe fn $name($c: &mut Context, $($arg: $ty),*) -> i32 {
                if $c.primitive != 0 || ($legacy && $c.core()) {
                    return $c.fail(INVALID_OPERATION);
                }
                recorded!($c, $name, ($($arg),*), Action::$name($c, $($arg),*))
            }
        }
        impl Action {
            unsafe fn $name($c: &mut Context, $($arg: $ty),*) -> i32 $body
        }
    };
}

#[no_mangle]
pub unsafe extern "C" fn glGetError(root: u32, id: u32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    core::mem::take(&mut c.error) as i32
}

listed!(glBegin(c, mode: u32), true, {
    if mode > 9 {
        return c.fail(INVALID_ENUM);
    }
    if !c.drawable() { return c.fail(0x506); }
    c.primitive = mode + 1;
    0
});

#[no_mangle]
pub unsafe extern "C" fn glEnd(root: u32, id: u32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    end_command(c)
}

unsafe fn end_command(c: &mut Context) -> i32 {
    if c.core() { return c.fail(INVALID_OPERATION); }
    recorded!(c, End, (), if c.primitive == 0 {
        c.fail(INVALID_OPERATION)
    } else if !c.drawable() {
        c.primitive = 0;
        if c.phase == 0 { c.immediate.clear(); } else { c.immediate.count = 0; }
        c.fail(0x506)
    } else {
        c.end_immediate()
    })
}

listed!(glPushAttrib(c, mask: u32), true, {
    let Some(next) = c.depth.checked_add(1) else { return c.fail(OVERFLOW) };
    let environments = c.environments();
    let Some(slot) = c.saved.get_mut(c.depth as usize) else { return c.fail(OVERFLOW) };
    let Some(extra) = c.immediate.saved.get_mut(c.depth as usize) else { return BAD_CONTEXT };
    let held = if mask & (VIEWPORT | SCISSOR | ENABLE | 0x10) != 0 {
        let dir = (c.root as usize * 4) as *mut Directory;
        let rows = if c.phase == TRIAL { &mut (*dir).trial_extended } else { &mut (*dir).extended };
        let Some((i, dst)) = rows.iter_mut().enumerate().find(|(_, v)| v.mask == 0)
            else { return CAPACITY };
        *dst = c.extra;
        dst.mask = c.id;
        i as u32 + 1
    } else { 0 };
    c.saved_extra[c.depth as usize & 15] = held;
    if mask & TEXTURE != 0 {
        environments.hold(&c.env);
        c.saved_env[c.depth as usize & 15] = c.env;
    }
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

listed!(glPopAttrib(c), true, {
    let Some(index) = c.depth.checked_sub(1) else { return c.fail(UNDERFLOW) };
    let environments = c.environments();
    if !environments.valid(&c.saved_env[index as usize & 15]) { return BAD_CONTEXT; }
    let Some(slot) = c.saved.get(index as usize) else { return BAD_CONTEXT };
    if slot.active >= UNITS || !matches!(slot.mask_count, 1 | 4)
        || !matches!(slot.face, 0x404 | 0x405)
        || !matches!(slot.matrix_mode, MODELVIEW..=TEXTURE_MODE)
    {
        return BAD_CONTEXT;
    }
    let Some(&held) = c.saved_extra.get(index as usize) else { return BAD_CONTEXT };
    let dir = (c.root as usize * 4) as *mut Directory;
    let rows = if c.phase == TRIAL { &mut (*dir).trial_extended } else { &mut (*dir).extended };
    let extended = if slot.mask & (VIEWPORT | SCISSOR | ENABLE | 0x10) != 0 {
        let Some(row) = rows.get_mut(held.wrapping_sub(1) as usize) else { return BAD_CONTEXT };
        if row.mask != c.id { return BAD_CONTEXT; }
        Some(row)
    } else if held != 0 { return BAD_CONTEXT } else { None };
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
    if let Some(row) = extended {
        c.extra.restore(row, slot.mask);
        row.mask = 0;
    }
    c.saved_extra[index as usize & 15] = 0;
    if slot.mask & TEXTURE != 0 {
        environments.drop_units(&c.env);
        c.env = c.saved_env[index as usize & 15];
        c.saved_env[index as usize & 15].fill(0);
    }
    c.server.restore(slot, slot.mask);
    c.depth = index;
    0
});

call!(glPushClientAttrib(c, mask: u32), true, {
    let Some(next) = c.client_depth.checked_add(1) else { return c.fail(OVERFLOW) };
    let limit = c.pointer_limit();
    let Some(slot) = c.saved_client.get_mut(c.client_depth as usize) else {
        return c.fail(OVERFLOW);
    };
    if mask & ARRAYS != 0 {
        if !c.immediate.arrays.valid(limit) {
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
    if !slot.valid() || !slot.valid_store() {
        return BAD_CONTEXT;
    }
    if slot.mask & ARRAYS != 0 {
        let Some(extra) = c.immediate.saved_arrays.get(index as usize) else {
            return BAD_CONTEXT;
        };
        if !extra.valid(c.pointer_limit()) {
            return BAD_CONTEXT;
        }
        c.immediate.arrays = *extra;
        c.immediate.arrays.restore_points();
    }
    c.client.restore(slot, slot.mask);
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
        if action != READ {
            if q == 0x0be2 {
                for draw in &mut self.indexed { draw.blend = action; }
            }
            if q == 0x0c11 { self.extra.tests = 0; }
        }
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

listed!(glEnable(c, q: u32), false, {
    c.boolean(q, 1).unwrap_or_else(|| c.fail(INVALID_ENUM))
});
listed!(glDisable(c, q: u32), false, {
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
listed!(glActiveTextureARB(c, unit: u32), false, {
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

// The DLL rounds a float before parameter validation. Preserve the resulting
// number for typed queries, even if it is too large to use in a grant.
fn pixel_store(c: &mut Context, q: u32, value: f64) -> i32 {
    let a = &mut c.client;
    let flag = (value != 0.0 && !value.is_nan()) as u32;
    let field = match q {
        0x0cf0 | 0x0cf1 | 0x0d00 | 0x0d01 => {
            match q {
                0x0cf0 => a.unpack_swap = flag,
                0x0cf1 => a.unpack_lsb = flag,
                0x0d00 => a.pack_swap = flag,
                _ => a.pack_lsb = flag,
            }
            return 0;
        }
        0x0cf5 | 0x0d05 => {
            if value != 1.0 && value != 2.0 && value != 4.0 && value != 8.0 {
                return c.fail(INVALID_VALUE);
            }
            if q == 0x0cf5 { a.unpack_alignment = value as u32; }
            else { a.pack_alignment = value as u32; }
            return 0;
        }
        0x0cf2 => &mut a.unpack_row,
        0x0cf3 => &mut a.unpack_rows,
        0x0cf4 => &mut a.unpack_pixels,
        0x806d => &mut a.unpack_images,
        0x806e => &mut a.unpack_height,
        0x0d02 => &mut a.pack_row,
        0x0d03 => &mut a.pack_rows,
        0x0d04 => &mut a.pack_pixels,
        0x806b => &mut a.pack_images,
        0x806c => &mut a.pack_height,
        _ => return c.fail(INVALID_ENUM),
    };
    if value < 0.0 { return c.fail(INVALID_VALUE); }
    *field = value;
    0
}

call!(glPixelStorei(c, q: u32, value: i32), false, {
    pixel_store(c, q, value as f64)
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
    available_except(dir, root, owner, at, bytes, reuse, 0)
}

unsafe fn available_except(dir: &Directory, root: u32, owner: Option<&Context>,
    at: u64, bytes: u32, reuse: bool, mapped: u32) -> bool
{
    let Some(end) = at.checked_add(bytes as u64) else { return false };
    let protected = directoryBytes() + dir.pixel_bytes;
    if at == 0 || end > memory_bytes() || overlaps(at, end, root, protected) {
        return false;
    }
    for b in dir.names.rows.iter().take(dir.names.high as usize + 1) {
        if b.kind == BUFFER && b.mapping.flags != 0 && b.serial != mapped
            && at < b.mapping.at.saturating_add(b.mapping.length.max(1) as u64)
            && end > b.mapping.at { return false; }
    }
    for record in &dir.distribution.records {
        if record.length != 0 && at < record.at + record.length as u64 && end > record.at {
            return false;
        }
    }
    for (bucket, &first) in dir.first.iter().enumerate() {
        let mut head = first;
        let mut newer = u32::MAX;
        while head != 0 {
            if overlaps(at, end, head, contextBytes()) {
                return false;
            }
            let start = u64::from(head) * 4;
            if overlaps(start, start + u64::from(contextBytes()), root, protected) {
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
    let front = if s.face == 0x405 { &c.ext_back } else { &s.faces[0] };
    let back = &s.faces[1];
    if matches!(q, 0x807a..=0x808c | 0x8454..=0x8455 | 0x845a..=0x845c)
        && !c.immediate.arrays.valid(c.pointer_limit())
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
        0x826d => scalar!(c.debug_depth + 1),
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
        0x0b07 => four!(s.raster, false),
        0x0b04 => four!(s.raster_color, true),
        0x0b05 => scalar!(1), // CURRENT_RASTER_INDEX
        0x0b06 => four!(s.raster_coord, false),
        0x0b09 => scalar!(s.raster_distance),
        0x0c20 => scalar!(0), // INDEX_CLEAR_VALUE
        0x0b92 => scalar!(front.func),
        0x0b97 => scalar!(front.reference),
        0x0b93 => scalar!(front.mask),
        0x0b98 => scalar!(front.write),
        0x0b94 => scalar!(front.fail),
        0x0b95 => scalar!(front.zfail),
        0x0b96 => scalar!(front.zpass),
        0x8911 => scalar!(s.face),
        0x8800 => scalar!(back.func),
        0x8ca3 => scalar!(back.reference),
        0x8ca4 => scalar!(back.mask),
        0x8ca5 => scalar!(back.write),
        0x8801 => scalar!(back.fail),
        0x8802 => scalar!(back.zfail),
        0x8803 => scalar!(back.zpass),
        0x8e4f => scalar!(c.immediate.live.provoking),
        0x8e4c => scalar!(0), // QUADS_FOLLOW_PROVOKING_VERTEX_CONVENTION
        0x0c40 => scalar!(c.render_mode),
        0x0c50 => scalar!(s.hints[hint(q) & 7]),
        0x0c51 => scalar!(s.hints[hint(q) & 7]),
        0x0c52 => scalar!(s.hints[hint(q) & 7]),
        0x0c53 => scalar!(s.hints[hint(q) & 7]),
        0x0c54 => scalar!(s.hints[hint(q) & 7]),
        0x8192 => scalar!(s.hints[hint(q) & 7]),
        0x84ef => scalar!(s.hints[hint(q) & 7]),
        0x0d12..=0x0d1f => scalar!(s.transfer[(q & 15) as usize]),
        0x8068 => scalar!(s.textures[(s.active & 15) as usize][0]),
        0x8069 => scalar!(s.textures[(s.active & 15) as usize][1]),
        0x8514 => scalar!(s.textures[(s.active & 15) as usize][4]),
        0x806a => scalar!(s.textures[(s.active & 15) as usize][2]),
        0x84f6 => scalar!(s.textures[(s.active & 15) as usize][3]),
        0x8c2c => scalar!(s.textures[(s.active & 15) as usize][8]),
        0x9104 => scalar!(s.textures[(s.active & 15) as usize][9]),
        0x9105 => scalar!(s.textures[(s.active & 15) as usize][10]),
        0x8c2a => scalar!(c.objects.buffers[13]),
        0x8c1c => scalar!(s.textures[(s.active & 15) as usize][5]),
        0x8c1d => scalar!(s.textures[(s.active & 15) as usize][6]),
        0x900a => scalar!(s.textures[(s.active & 15) as usize][7]),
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
        0x8894 => scalar!(a.array),
        0x8895 => scalar!(a.element),
        0x8896 => scalar!(pointers[0].buffer),
        0x8897 => scalar!(pointers[1].buffer),
        0x8898 => scalar!(pointers[2].buffer),
        0x8899 => scalar!(pointers[3].buffer),
        0x889a => scalar!(pointers[8 + (a.active & 7) as usize].buffer),
        0x81a8 => scalar!(a.lock_first),
        0x81a9 => scalar!(a.lock_count),
        0x0b32 => scalar!(s.list_base),
        0x0b33 => scalar!(c.list.name),
        0x0b30 => scalar!(c.list.mode),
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
        0x864b => scalar!(c.assembly_error as i32 - 1),
        0x8126 => scalar!(s.point[0]),
        0x8127 => scalar!(s.point[1]),
        0x8128 => scalar!(s.point[2]),
        0x8129 => values!(3, false, s.point[3], s.point[4], s.point[5], 0),
        0x8ca0 => scalar!(s.sprite_origin),
        0x80a8 => scalar!(0), // SAMPLE_BUFFERS
        0x80a9 => scalar!(0), // SAMPLES
        0x8b8b => scalar!(s.hints[hint(q) & 7]),
        0x8b8d => scalar!(c.program.name),
        0x8826 => scalar!(s.draw_rest[0]),
        0x8827 => scalar!(s.draw_rest[1]),
        0x8828 => scalar!(s.draw_rest[2]),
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
        0x88ed => scalar!(c.objects.buffers[2]),
        0x88ef => scalar!(c.objects.buffers[3]),
        0x8ca6 => scalar!(c.objects.draw.name),
        0x8caa => scalar!(c.objects.read.name),
        0x8ca7 => scalar!(c.objects.render.name),
        0x85b5 => scalar!(c.objects.vao),
        0x8f9e => scalar!(c.restart_index),
        0x891a => scalar!(s.vertex_clamp),
        0x891b => scalar!(s.fragment_clamp),
        0x891c => scalar!(s.read_clamp),
        0x8f43 => scalar!(c.objects.buffers[7]),
        0x90ef => scalar!(c.objects.buffers[8]),
        0x90d3 => scalar!(c.objects.buffers[9]),
        0x92c1 => scalar!(c.objects.buffers[10]),
        0x80ef => scalar!(c.objects.buffers[11]),
        0x9193 => scalar!(c.objects.buffers[12]),
        0x8f36 => scalar!(c.objects.buffers[4]),
        0x8f37 => scalar!(c.objects.buffers[5]),
        0x8a28 => scalar!(c.objects.buffers[6]),
        0x8a2b => scalar!(10), // MAX_VERTEX_UNIFORM_BLOCKS
        0x8a2d => scalar!(10), // MAX_FRAGMENT_UNIFORM_BLOCKS
        0x8a2e => scalar!(20), // MAX_COMBINED_UNIFORM_BLOCKS
        0x8a2f => scalar!(24), // MAX_UNIFORM_BUFFER_BINDINGS
        0x8a30 => scalar!(16384), // MAX_UNIFORM_BLOCK_SIZE
        0x8a31 => scalar!(41984), // MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS
        0x8a33 => scalar!(41984), // MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS
        0x8a34 => scalar!(256), // UNIFORM_BUFFER_OFFSET_ALIGNMENT
        0x8c8f => scalar!(c.objects.buffers[14]),
        0x8e25 => scalar!(c.feedback_name),
        0x8e24 => scalar!((c.feedback != 0) as u32),
        0x8e23 => scalar!(c.paused),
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
        0x8e72 => scalar!(c.patch_vertices),
        0x8e74 => four!(c.outer, false),
        0x8e73 => values!(2, false, c.inner[0], c.inner[1], 0, 0),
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
        0x0dd0 => values!(2, false, s.grid[0], s.grid[1], 0, 0),
        0x0dd1 => scalar!(s.segments[0]),
        0x0dd2 => values!(4, false, s.grid[2], s.grid[3], s.grid[4], s.grid[5]),
        0x0dd3 => values!(2, false, s.segments[1], s.segments[2], 0, 0),
        0x0cb0..=0x0cb9 => scalar!(c.map_count(q & 15)),
        0x825a => scalar!(c.pipeline),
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
        0x9145 => scalar!(c.debug_count),
        0x8243 => scalar!(c.next_message()),
        0x8919 => scalar!(c.objects.samplers[(s.active & 15) as usize].name),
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
    ($name:ident, $field:ident, $bits:ident) => {
        listed!($name(c, x: i32, y: i32, width: i32, height: i32), false, {
            if width < 0 || height < 0 {
                return c.fail(INVALID_VALUE);
            }
            c.server.$field = [x as _, y as _, width as _, height as _];
            c.extra.$bits = 0;
            0
        });
    };
}

box_setter!(glViewport, viewport, views);
box_setter!(glScissor, scissor, scissors);

fn unit(x: f64) -> f64 {
    x.clamp(0.0, 1.0)
}

macro_rules! color_setter {
    ($name:ident, $field:ident, $legacy:expr) => {
        listed!($name(c, r: f64, g: f64, b: f64, a: f64), $legacy, {
            c.server.$field = [unit(r), unit(g), unit(b), unit(a)];
            0
        });
    };
}

// Kept as given: a target of floats is cleared to it, and one of bytes brings it into its range.
listed!(glClearColor(c, r: f64, g: f64, b: f64, a: f64), false, {
    c.server.clear_color = [r, g, b, a];
    0
});
color_setter!(glBlendColor, blend_color, false);
color_setter!(glClearAccum, clear_accum, true);

listed!(glClearDepth(c, depth: f64), false, {
    c.server.clear_depth = unit(depth);
    0
});
listed!(glClearStencil(c, value: i32), false, {
    c.server.clear_stencil = value;
    0
});
listed!(glDepthRange(c, near: f64, far: f64), false, {
    c.extra.ranges = 0;
    c.server.near = unit(near);
    c.server.far = unit(far);
    0
});

// A GLboolean occupies only the low byte of its argument word.
fn boolean_byte(word: u32) -> u32 {
    (word & 0xff != 0) as u32
}

listed!(glDepthMask(c, value: u32), false, {
    c.server.depth_mask = boolean_byte(value);
    0
});
listed!(glColorMask(c, r: u32, g: u32, b: u32, a: u32), false, {
    c.mask_owned = 1;
    c.server.mask_count = 4;
    c.server.color_mask = [boolean_byte(r), boolean_byte(g), boolean_byte(b), boolean_byte(a)];
    for draw in &mut c.indexed { draw.mask = c.server.color_mask; }
    0
});

macro_rules! enum_setter {
    ($name:ident, $field:ident, $legacy:expr, $legal:pat) => {
        listed!($name(c, value: u32), $legacy, {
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

listed!(glAlphaFunc(c, func: u32, reference: f64), true, {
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
    for draw in &mut c.indexed { draw.separate &= !1; }
    c.server.src = src;
    c.server.dst = dst;
    c.server.src_alpha = sa;
    c.server.dst_alpha = da;
    0
}

listed!(glBlendFunc(c, src: u32, dst: u32), false, {
    blend(c, src, dst, src, dst)
});
listed!(glBlendFuncSeparate(c, src: u32, dst: u32, sa: u32, da: u32), false, {
    blend(c, src, dst, sa, da)
});

fn equations(c: &mut Context, rgb: u32, alpha: u32) -> i32 {
    let legal = |v| matches!(v, 0x8006..=0x8008 | 0x800a | 0x800b);
    if !legal(rgb) || !legal(alpha) {
        return c.fail(INVALID_ENUM);
    }
    for draw in &mut c.indexed { draw.separate &= !2; }
    c.server.rgb_eq = rgb;
    c.server.alpha_eq = alpha;
    0
}

listed!(glBlendEquation(c, mode: u32), false, {
    equations(c, mode, mode)
});
listed!(glBlendEquationSeparate(c, rgb: u32, alpha: u32), false, {
    equations(c, rgb, alpha)
});

listed!(glPolygonMode(c, face: u32, mode: u32), false, {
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
listed!(glPolygonOffset(c, factor: f64, units: f64), false, {
    c.server.factor = factor;
    c.server.units = units;
    0
});
listed!(glPolygonOffsetClamp(c, factor: f64, units: f64, clamp: f64), false, {
    c.server.factor = factor;
    c.server.units = units;
    c.server.clamp = clamp;
    0
});
listed!(glClipControl(c, origin: u32, depth: u32), false, {
    if !matches!(origin, 0x8ca1 | 0x8ca2) || !matches!(depth, 0x935e | 0x935f) {
        return c.fail(INVALID_ENUM);
    }
    c.server.origin = origin;
    c.server.depth_mode = depth;
    0
});
listed!(glLineWidth(c, width: f64), false, {
    if !(width > 0.0) {
        return c.fail(INVALID_VALUE);
    }
    c.server.line_width = width;
    0
});
listed!(glPointSize(c, size: f64), false, {
    if !(size > 0.0) {
        return c.fail(INVALID_VALUE);
    }
    c.server.point_size = size;
    0
});
listed!(glLineStipple(c, factor: i32, pattern: u32), true, {
    c.server.repeat = factor.clamp(1, 256);
    c.server.pattern = pattern & 0xffff;
    0
});
listed!(glSampleCoverage(c, value: f64, invert: u32), false, {
    c.server.coverage = unit(value);
    c.server.invert = boolean_byte(invert);
    0
});
listed!(glMinSampleShading(c, value: f64), false, {
    // Math.max with positive zero differs from the other setters' comparison at -0.
    c.server.min_shading = if value == 0.0 { 0.0 } else { unit(value) };
    0
});
listed!(glSampleMaski(c, index: u32, mask: i32), false, {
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

listed!(glPushMatrix(c), true, { change_depth(c, true) });
listed!(glPopMatrix(c), true, { change_depth(c, false) });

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

listed!(glLoadIdentity(c), true, {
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
    let mut saved = None;
    if c.list.mode != 0 {
        let status = c.can_append(1);
        if status < 0 { return status; }
        saved = c.append(if mult { Op::Multiply as u32 } else { Op::Load as u32 });
    }
    for (i, dst) in c.matrices.operand.iter_mut().enumerate() {
        let index = if transpose { (i % 4) * 4 + i / 4 } else { i };
        let value = if double {
            read_unaligned((at as *const f64).add(index))
        } else {
            read_unaligned((at as *const f32).add(index)) as f64
        };
        if let Some(cmd) = saved.as_mut() { cmd.args[i & 15] = value; }
        if c.list.mode != COMPILE { *dst = value; }
    }
    if c.list.mode == COMPILE { 0 } else { c.apply_matrix(mult) }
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
            recorded!(c, $operation, ($($arg),*), $operation(c, $($arg as f64),+))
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
            recorded!(c, $operation, ($($arg),*), $operation(c, $($arg),+))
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
fn circular(radians: f64, apple: bool) -> (f64, f64) {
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
    #[inline(always)]
    fn step(apple: bool, z: f64, p: f64, coefficient: f64) -> f64 {
        if apple { fused(z, p, coefficient) } else { coefficient + z * p }
    }
    let s5 = step(apple, z, 1.58969099521155e-10, -2.5050760253406863e-8);
    let s5 = step(apple, z, s5, 2.7557313707070068e-6);
    let s5 = step(apple, z, s5, -0.0001984126982985795);
    let s5 = step(apple, z, s5, 0.00833333333332249);
    let sin = if q == 0 {
        if apple { fused(cube, fused(z, s5, s3), x) } else { x + cube * (s3 + z * s5) }
    } else {
        let small = 0.5 * tail - cube * s5;
        if apple {
            let t = fused(z, small, -tail);
            x - fused(-cube, s3, t)
        } else {
            x - ((z * small - tail) - cube * s3)
        }
    };
    let c4 = step(apple, z, -1.1359647557788195e-11, 2.087572321298175e-9);
    let c4 = step(apple, z, c4, -2.7557314351390663e-7);
    let c4 = step(apple, z, c4, 2.480158728947673e-5);
    let c4 = step(apple, z, c4, -0.001388888888887411);
    let c4 = step(apple, z, c4, 0.0416666666666666);
    let offset = if x.abs().to_bits() >> 32 < 0x3fd33333 {
        0.0
    } else if x.abs().to_bits() >> 32 > 0x3fe90000 {
        0.28125
    } else {
        f64::from_bits((x.abs() * 0.25).to_bits() & 0xffff_ffff_0000_0000)
    };
    let correction = if apple { fused(z, z * c4, -x * tail) } else { z * (z * c4) - x * tail };
    let cos = (1.0 - offset) - ((0.5 * z - offset) - correction);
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
    let profile = unsafe { (*dir).rotation };
    if !matches!(profile, MATCHED | PRECISE) {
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
        let (s, c) = circular(radians, profile == PRECISE);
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

listed!(glColorMaterial(c, face: u32, mode: u32), true, {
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
            parameter_command(c, $group, 0 $(+ $object)?, q, true,
                value as f64, 0.0, 0.0, 0.0)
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
            parameter_command(c, $group, 0 $(+ $object)?, q, false,
                read(0), read(1), read(2), read(3))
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
    let read = |i| read_unaligned((at as *const f64).add(i));
    clip_command(c, plane, read(0), read(1), read(2), read(3))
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

    unsafe fn require_record(&mut self, bytes: i32) -> i32 {
        let stream = &self.immediate;
        if bytes < 0 {
            return bytes;
        }
        if self.phase != 0 {
            let Some(end) = self.produced.checked_add(bytes as u32) else { return BAD_OUTPUT };
            if end > i32::MAX as u32 { return BAD_OUTPUT; }
            self.required = self.required.max(end);
            return 0;
        }
        if stream.room != 0 && !self.record_span(stream.at, stream.room) {
            return BAD_CONTEXT;
        }
        if stream.room < bytes as u32 { -bytes } else { 0 }
    }

    unsafe fn next_vertex(&mut self) -> i32 {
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
        let stream = &mut self.immediate;
        let at = stream.at;
        let room = stream.room;
        if bytes == 0 || self.phase == TRIAL {
            stream.clear();
        } else {
            stream.finish(mode, bytes as u32);
        }
        if self.phase != 0 {
            self.produced += bytes as u32;
            stream.at = at + bytes as u64;
            stream.room = room.saturating_sub(bytes as u32);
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

listed!(glProvokingVertex(c, value: u32), false, {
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
        0x140c => return read_unaligned(at as *const i32) as f64 / 65536.0,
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
        if target == RECT {
            if self.primitive != 0 { return self.fail(INVALID_OPERATION); }
            if self.list.mode != 0 {
                let count = if self.list.mode == COMPILE { 1 } else { 7 };
                let status = self.can_append(count);
                if status < 0 { return status; }
            }
            if self.list.mode != COMPILE && self.drawable() {
                let status = self.require_record(immediateBytes(9, 4));
                if status != 0 { return status; }
            }
            if self.list.mode != 0 {
                if let Some(cmd) = self.append(Op::Attribute as u32) {
                    cmd.attribute(target, key, x, y, z, w);
                }
                if self.list.mode == COMPILE { return 0; }
            }
            Context::glBegin(self, 9);
            self.attribute(POSITION, 0, x, y, 0.0, 1.0);
            self.attribute(POSITION, 0, z, y, 0.0, 1.0);
            self.attribute(POSITION, 0, z, w, 0.0, 1.0);
            self.attribute(POSITION, 0, x, w, 0.0, 1.0);
            return end_command(self);
        }
        recorded!(self, Attribute, (target, key, x, y, z, w),
            self.apply_attribute(target, key, x, y, z, w))
    }

    unsafe fn apply_attribute(
        &mut self, target: u32, key: u32, x: f64, y: f64, z: f64, w: f64,
    ) -> i32 {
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
                if self.phase == TRIAL {
                    self.immediate.count += 1;
                } else {
                    self.immediate.emit(x, y, z, w);
                }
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
    buffer: u32,
    flags: u32,
    divisor: u32,
    literal: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct VertexPoint {
    offset: u64,
    buffer: u32,
    stride: u32,
    divisor: u32,
    binding: u32,
    relative: u32,
    via: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Pointers {
    slots: [Pointer; 19],
    points: [VertexPoint; 16],
    generic_enabled: u32,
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
    fn valid(&self, slot: u32, limit: u64) -> bool {
        let target = array_target(slot);
        let shape = if self.flags & 8 == 0 {
            accepts_type(target, self.kind) && accepts_size(target, self.size)
                && packed_size(target, self.size, self.kind)
        } else {
            (1..=4).contains(&self.size) && generic_type(self.kind, 0)
                && packed_size(POSITION, self.size, self.kind)
        };
        shape && self.stride <= i32::MAX as u32 && self.flags < 16
            && self.literal <= i32::MAX as u32 + 1
            && (self.literal != 0 || self.at <= limit)
    }

    fn bytes(&self) -> u32 {
        if matches!(self.kind, PACKED_I | PACKED_U) { 4 }
        else { self.size * component_width(self.kind) }
    }

    fn offset(&self, index: u32) -> u64 {
        if self.divisor != 0 { return 0; }
        let step = if self.literal != 0 { self.literal - 1 }
            else if self.stride == 0 { self.bytes() } else { self.stride };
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
        for (i, point) in self.points.iter_mut().enumerate() {
            point.binding = i as u32;
            point.stride = 16;
        }
        for (i, p) in self.slots.iter_mut().enumerate() {
            let slot = i as u32;
            p.kind = if slot == EDGE { U8 } else { F32 };
            p.flags = normalizes(slot) as u32;
            if slot >= 16 { p.flags = 8; }
            p.size = if matches!(slot, NORMAL | SECONDARY) { 3 }
                else if matches!(slot, POSITION | PRIMARY | TEX_COORD..=18) { 4 }
                else { 1 };
        }
    }

    fn valid(&self, limit: u64) -> bool {
        for (i, p) in self.slots.iter().enumerate() {
            if i != 4 && !p.valid(i as u32, limit) { return false; }
        }
        self.points.iter().all(|v| v.binding < 16 && v.relative <= 2047 && v.via <= 1
            && v.stride <= i32::MAX as u32)
    }
}

impl Client {
    fn valid(&self) -> bool {
        self.active < COORDS && self.arrays & !0xef == 0 && self.coordinates < (1 << COORDS)
            && self.lock_first >= 0 && self.lock_count >= 0
            && (self.lock_epoch == 0) == (self.lock_count == 0)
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
    if at > c.pointer_limit() {
        return BAD_OUTPUT;
    }
    let slot = if target == TEX_COORD { target + c.client.active } else { target };
    let Some(p) = c.immediate.arrays.slots.get_mut(slot as usize) else { return BAD_CONTEXT };
    p.kind = kind;
    p.size = size;
    p.at = at;
    p.stride = stride as u32;
    p.buffer = c.client.array;
    p.flags = (p.flags & 2) | normalizes(target) as u32;
    let index = match slot {
        POSITION | TEX_COORD..=15 => slot,
        NORMAL | PRIMARY => slot + 1,
        SECONDARY | FOG_COORD => slot - 2,
        _ => return 0,
    };
    c.immediate.arrays.from_pointer(index);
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
    let bytes = c.pointer_bytes();
    if value > c.pointer_limit() || room > i32::MAX as u32 || room < bytes || !span(c, at, bytes) {
        return BAD_OUTPUT;
    }
    if bytes == 4 {
        write_unaligned(at as *mut u32, value as u32);
    } else {
        write_unaligned(at as *mut u64, value);
    }
    1
}

call!(glGetPointerv(c, q: u32, lo: u32, hi: u32, room: u32), true, {
    let slot = match q {
        0x8244 | 0x8245 => {
            let value = if q == 0x8244 { c.callback } else { c.parameter };
            return pointer_output(c, value, address(lo, hi), room);
        }
        0x808e..=0x8091 | 0x8093 => q - 0x808e,
        0x8092 => TEX_COORD + c.client.active,
        0x845d => SECONDARY,
        0x8456 => FOG_COORD,
        _ => return c.fail(INVALID_ENUM),
    };
    let Some(p) = c.immediate.arrays.slots.get(slot as usize) else { return BAD_CONTEXT };
    if !p.valid(slot, c.pointer_limit()) {
        return BAD_CONTEXT;
    }
    pointer_output(c, p.at, address(lo, hi), room)
});

// Preflight every enabled element, including the last coordinate. The grant
// covers this call only. Interleaved read-only arrays may share bytes.
unsafe fn element_bytes(c: &Context, index: u32, base: u64, backing: u64) -> i32 {
    if !c.immediate.arrays.valid(c.pointer_limit()) {
        return BAD_CONTEXT;
    }
    let mut need = 0u64;
    for i in 0usize..16 {
        let Some(p) = c.immediate.arrays.slots.get(i) else { return BAD_CONTEXT };
        let slot = i as u32;
        if matches!(slot, INDEX | EDGE | 4) || !c.client.enabled(slot) {
            continue;
        }
        if p.buffer != 0 {
            let names = c.catalog();
            if !names.book.valid(c.capacity()) { return BAD_CONTEXT; }
            let serial = names.row(names.find(BUFFER, c.group, p.buffer)).serial;
            if names.apart(serial as u64) { return BAD_BINDING; }
            let status = c.check_map(serial as u64, true);
            if status != 0 { return status; }
            let store = names.book.image(serial as u64, BUFFER_KEY);
            if store.token == 0 { return UNSUPPORTED; }
            let Some(at) = p.at.checked_add(p.offset(index)) else { return BAD_OUTPUT };
            if at > store.length as u64 || p.bytes() as u64 > store.length as u64 - at {
                return BAD_OUTPUT;
            }
            if store.device != 0 { return NEED_PIXELS; }
            continue;
        }
        let Some(at) = p.at.checked_add(p.offset(index)) else { return BAD_OUTPUT };
        // The last guest byte and the end of the run's grant are independent.
        let width = u64::from(p.bytes());
        if at < base || !guest_range(c.pointer_bytes(), at, p.bytes()) { return BAD_OUTPUT; }
        let delta = at - base;
        if delta > i32::MAX as u64 - width { return BAD_OUTPUT; }
        need = need.max(delta + width);
    }
    if need == 0 {
        return 0;
    }
    if !span(c, backing, need as u32) {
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
    let base = address(lo, hi);
    element_bytes(c, index as u32, base, base)
}

#[no_mangle]
pub unsafe extern "C" fn mappedArrayElementBytes(
    root: u32, id: u32, index: i32, guest: u32, guest_hi: u32, lo: u32, hi: u32,
) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if index < 0 { return BAD_OUTPUT; }
    element_bytes(c, index as u32, address(guest, guest_hi), address(lo, hi))
}

#[no_mangle]
pub unsafe extern "C" fn glArrayElement(
    root: u32, id: u32, index: i32, lo: u32, hi: u32, room: u32,
) -> i32 {
    mappedArrayElement(root, id, index, lo, hi, lo, hi, room)
}

#[no_mangle]
pub unsafe extern "C" fn mappedArrayElement(
    root: u32, id: u32, index: i32, guest: u32, guest_hi: u32, lo: u32, hi: u32, room: u32,
) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if room > i32::MAX as u32 {
        return BAD_OUTPUT;
    }
    if index < 0 {
        return c.fail(INVALID_VALUE);
    }
    let index = index as u32;
    let base = address(guest, guest_hi);
    let backing = address(lo, hi);
    let need = element_bytes(c, index, base, backing);
    if need < 0 || (need == 0 && !(0..16).any(|s| !matches!(s, INDEX | EDGE | 4)
        && c.client.enabled(s))) {
        return need;
    }
    if room < need as u32 {
        // The size of an array grant can coincide with any record size.
        return -5;
    }
    if c.core() {
        return c.fail(INVALID_OPERATION);
    }
    if c.list.mode != 0 {
        let mut count = 0;
        for i in 0..16 {
            if !matches!(i, INDEX | EDGE | 4) && c.client.enabled(i) { count += 1; }
        }
        let status = c.can_append(count);
        if status != 0 { return status; }
        if c.list.mode != COMPILE && c.primitive != 0 && c.client.enabled(POSITION) {
            let status = c.next_vertex();
            if status != 0 { return status; }
        }
        // Capture client values, including the vertex even when compiling outside Begin.
        for k in 0..16 {
            let slot = match k { 0 => PRIMARY, 1 => NORMAL, 15 => POSITION, _ => k + 1 };
            if matches!(slot, INDEX | EDGE | 4) || !c.client.enabled(slot) { continue; }
            let Some(p) = c.immediate.arrays.slots.get(slot as usize) else { return BAD_CONTEXT };
            let at = array_source(c, p, index, base, backing);
            let norm = p.flags & 1 != 0;
            let key = TEXTURE0 + slot.saturating_sub(TEX_COORD);
            let status = c.attribute(array_target(slot), key, p.lane(at, 0, norm),
                p.lane(at, 1, norm), p.lane(at, 2, norm), p.lane(at, 3, norm));
            if status < 0 { return status; }
        }
        return 0;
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
    for i in 1usize..16 {
        let Some(p) = c.immediate.arrays.slots.get(i) else { return BAD_CONTEXT };
        let slot = i as u32;
        if matches!(slot, INDEX | EDGE | 4) || !c.client.enabled(slot) {
            continue;
        }
        let at = array_source(c, p, index, base, backing);
        let norm = p.flags & 1 != 0;
        let x = p.lane(at, 0, norm);
        let y = p.lane(at, 1, norm);
        let z = p.lane(at, 2, norm);
        let w = p.lane(at, 3, norm);
        c.immediate.live.attributes.set(slot, x, y, z, w);
    }
    if emit {
        let p = &c.immediate.arrays.slots[0];
        let at = array_source(c, p, index, base, backing);
        let norm = p.flags & 1 != 0;
        c.immediate.emit(p.lane(at, 0, norm), p.lane(at, 1, norm),
            p.lane(at, 2, norm), p.lane(at, 3, norm));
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
    let arrays = &c.immediate.arrays;
    let p = arrays.slots.get(generic_slot(index));
    if let (Some(i), Some(row)) = (slot, p) {
        if !row.valid(i, c.pointer_limit()) {
            return BAD_CONTEXT;
        }
    }
    if kind == 0 {
        if q != 0x8645 {
            return c.fail(INVALID_ENUM);
        }
        return pointer_output(c, p.map_or(0, |row| row.at), at, room);
    }
    let Some(value) = arrays.query(c.client.arrays, c.client.coordinates, index, q)
        else { return c.fail(INVALID_ENUM) };
    single(c, kind, at, room, value as f64)
}

impl Pointers {
    // Keep the optional word in wasm locals at both query sites.
    #[inline(always)]
    fn query(&self, arrays: u32, coords: u32, index: u32, q: u32) -> Option<u32> {
        let place = self.points.get(index as usize)?;
        let p = self.slots.get(generic_slot(index))?;
        Some(match q {
            0x8622 => match alias(index) {
                Some(i) if i >= TEX_COORD => (coords >> (i - TEX_COORD)) & 1,
                Some(i) => (arrays >> i) & 1,
                None => (self.generic_enabled >> index) & 1,
            },
            0x8623 => p.size,
            0x8624 => p.stride,
            0x8625 => p.kind,
            0x886a => p.flags & 1,
            0x889f => p.buffer,
            0x88fe => p.divisor,
            0x88fd => (p.flags >> 1) & 1,
            0x874e => (p.flags >> 2) & 1,
            0x82d5 => place.relative,
            0x82d4 => place.binding,
            _ => return None,
        })
    }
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
attrib_getter!(glGetVertexAttribPointerv, 0);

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
    if at > c.pointer_limit() - u64::from(vertex_at) {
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

// Names are sparse GL numbers. Slots are private to the directory. A serial identifies
// one incarnation even if both the GL name and the slot have since been reused.
const CAPACITY: i32 = -13;
const GROUP: u32 = 1;
const TEX: u32 = 2;
const BUFFER: u32 = 3;
const VAO: u32 = 4;
const FBO: u32 = 5;
const RBO: u32 = 6;
const SAMPLER: u32 = 7;
const QUERY: u32 = 8;
const SYNC: u32 = 9;
const LIST: u32 = 10;
const ASSEMBLY: u32 = 12;
const SLOTS: usize = 4096;
const VAOS: usize = 256;

#[repr(C)]
struct Object {
    kind: u32,
    owner: u32,
    name: u32,
    serial: u32,
    // Zero for a reservation. For a group this counts its contexts.
    target: u32,
    first: u32,
    last: u32,
    result: f64,
    refs: u32,
    detail: u32,
    aux: u32,
    samples: u32,
    draw_rest: [u32; 3],
    layers: u32,
    fixed: u32,
    mapping: BufferMap,
}

#[repr(C)]
struct Names {
    rows: [Object; SLOTS],
    serial: u32,
    high: u32,
    book: ImageBook,
}

impl Names {
    fn row(&self, slot: u32) -> &Object {
        &self.rows[slot as usize & (SLOTS - 1)]
    }

    fn edit(&mut self, slot: u32) -> &mut Object {
        &mut self.rows[slot as usize & (SLOTS - 1)]
    }

    fn group_valid(&self, slot: u32) -> bool {
        let row = self.row(slot);
        slot != 0 && slot <= self.high && self.high < SLOTS as u32 && row.kind == GROUP
            && row.target > 0 && row.target < SLOTS as u32 && row.first <= 1
            && self.rows[0].kind == 0 && self.rows[0].target == 0
    }

    fn find(&self, kind: u32, owner: u32, name: u32) -> u32 {
        if name != 0 {
            for i in 1..=self.high {
                let row = self.row(i);
                if row.kind == kind && row.owner == owner && row.name == name {
                    return i;
                }
            }
        }
        0
    }

    fn room(&self, count: u32) -> bool {
        if count >= SLOTS as u32 || self.serial.checked_add(count).is_none() {
            return false;
        }
        let mut free = SLOTS as u32 - 1 - self.high;
        for i in 1..=self.high {
            if free >= count { break; }
            free += (self.row(i).kind == 0) as u32;
        }
        free >= count
    }

    // Only after room has been checked for the entire call.
    fn insert(&mut self, kind: u32, owner: u32, name: u32, target: u32) -> u32 {
        let mut slot = 1;
        while slot <= self.high && self.row(slot).kind != 0 { slot += 1; }
        self.high = self.high.max(slot);
        self.serial += 1;
        let serial = self.serial;
        let row = self.edit(slot);
        row.kind = kind;
        row.owner = owner;
        row.name = name;
        row.serial = serial;
        row.target = target;
        row.first = if kind == FBO { 0x8ce0 } else { 0 };
        row.last = row.first;
        row.refs = 0;
        row.detail = if kind == RBO && target != 0 { 0x1908 } else { 0 };
        row.aux = 0;
        row.samples = 0;
        row.draw_rest.fill(0);
        row.layers = 0;
        row.fixed = 0;
        row.result = 0.0;
        row.mapping.clear();
        row.mapping.access = 0x88ba;
        slot
    }
}

impl Directory {
    fn valid_owner(&self, c: &Context) -> bool {
        if c.error_length > 1024 || c.assembly_error > 8193 || c.known > 64
            || c.collect > 1 { return false; }
        if c.debug_count > 64 || c.debug_head >= 64 || c.debug_depth >= 64
            || c.debug_rules > 256 || c.callback > c.pointer_limit()
            || c.parameter > c.pointer_limit() { return false; }
        if c.debug_count | c.debug_depth | c.debug_rules != 0
            && !self.debug.iter().any(|d| d.owner == c.id) { return false; }
        if !c.valid_commands(&self.shaders) { return false; }
        if !self.shaders.current(c) { return false; }
        if !self.environments.valid(&c.env) { return false; }
        if c.wait_sync != 0 {
            let wait = self.names.row(self.names.by_serial(SYNC, c.wait_sync));
            if wait.owner != c.group || wait.refs == 0 || !matches!(wait.target, 1 | 2)
                || c.wait_duration == 0 { return false; }
        }
        if c.map_set != 0 {
            let Some(set) = self.maps.get((c.map_set - 1) as usize) else { return false };
            if set.owner != c.id || set.count.iter().any(|&v| v > 256) { return false; }
        }
        if !self.names.group_valid(c.group) || !c.list.valid()
            || c.list.serial > self.names.serial || c.objects.issued > i32::MAX as u32
        {
            return false;
        }
        if c.list.first != 0 {
            let Some(first) = self.tape.commands.get((c.list.first - 1) as usize)
                else { return false };
            let Some(last) = self.tape.commands.get((c.list.last - 1) as usize)
                else { return false };
            if first.serial != c.list.serial || last.serial != c.list.serial || last.next != 0 {
                return false;
            }
        }
        let held = |kind, r: &Reference| {
            if r.serial == 0 { return r.name == 0; }
            let row = self.names.row(self.names.by_serial(kind, r.serial));
            row.owner == c.group && row.refs > 0 && row.refs <= SLOTS as u32 * 3
                && (row.name == 0 || row.name == r.name)
        };
        for r in &c.objects.samplers {
            if r.serial == 0 {
                if r.name != 0 { return false; }
                continue;
            }
            let row = self.names.row(self.names.by_serial(SAMPLER, r.serial));
            if row.owner != c.group || row.refs == 0 || row.refs > SLOTS as u32 * UNITS
                || (row.name != 0 && row.name != r.name)
            {
                return false;
            }
        }
        held(FBO, &c.objects.draw) && held(FBO, &c.objects.read) && held(RBO, &c.objects.render)
    }

    fn leave(&mut self, group: u32) {
        let held = self.names.edit(group);
        held.target -= 1;
        if held.target != 0 { return; }
        held.kind = 0;
        for object in &mut self.shaders.objects {
            if object.group == group { object.group = 0; }
        }
        for program in &mut self.assembly {
            if program.group == group { program.target = 0; }
        }
        for row in &mut self.names.rows {
            if row.owner == group && !matches!(row.kind, GROUP | VAO | QUERY | 0) {
                if row.kind == LIST { self.tape.discard(row.serial); }
                if matches!(row.kind, TEX | BUFFER | SAMPLER) {
                    self.names.book.release(row.serial as u64);
                }
                row.kind = 0;
            }
        }
    }
}

#[repr(C)]
struct Reference {
    name: u32,
    serial: u32,
}

impl Reference {
    fn bind(&mut self, row: &Object) {
        self.name = row.name;
        self.serial = row.serial;
    }

    fn detach(&mut self, serial: u32) {
        if self.serial == serial {
            self.serial = 0;
            self.name = 0;
        }
    }
}

#[repr(C)]
struct BindingPoint {
    buffer: Reference,
    offset: f64,
    size: f64,
}

#[repr(C)]
struct Bindings {
    buffers: [u32; 15],
    points: [BindingPoint; 37],
    samplers: [Reference; 16],
    draw: Reference,
    read: Reference,
    render: Reference,
    vao: u32,
    window_draw: u32,
    window_rest: [u32; 3],
    lock_epoch: u32,
    default_array: VertexArray,
    active: [u32; 12],
    condition: u32,
    clock: f64,
    timed: u32,
    device: u32,
    issued: u32,
}

#[repr(C)]
struct VertexArray {
    owner: u32,
    name: u32,
    arrays: u32,
    coordinates: u32,
    element: u32,
    pointers: Pointers,
}

impl VertexArray {
    fn save(&mut self, c: &Context) {
        self.arrays = c.client.arrays;
        self.coordinates = c.client.coordinates;
        self.element = c.client.element;
        self.pointers = c.immediate.arrays;
    }

    fn valid(&self, limit: u64) -> bool {
        self.arrays & !0xef == 0 && self.coordinates < (1 << COORDS) && self.pointers.valid(limit)
    }
}

impl Context {
    fn owner(&self, kind: u32) -> u32 {
        if matches!(kind, VAO | QUERY) { self.id } else { self.group }
    }

    unsafe fn names<'a>(&self) -> &'a mut Names {
        let dir = (self.root as usize * 4) as *mut Directory;
        if self.phase == TRIAL { &mut (*dir).provisional } else { &mut (*dir).names }
    }

    unsafe fn catalog(&self) -> &Names {
        let dir = (self.root as usize * 4) as *const Directory;
        if self.phase == TRIAL { &(*dir).provisional } else { &(*dir).names }
    }

    unsafe fn vaos<'a>(&self) -> &'a mut [VertexArray; VAOS] {
        let dir = (self.root as usize * 4) as *mut Directory;
        &mut (*dir).arrays
    }

    unsafe fn bind_array(&mut self, name: u32) -> i32 {
        let old = self.objects.vao;
        if old == name { return 0; }
        let arrays = self.vaos();
        let slot = if name == 0 { 0 } else { self.names().find(VAO, self.id, name) };
        if name != 0 && slot == 0 { return self.fail(INVALID_OPERATION); }
        let next = if name == 0 {
            &self.objects.default_array
        } else {
            let Some(vao) = arrays.iter().find(|v| v.owner == self.id && v.name == name)
                else { return BAD_CONTEXT };
            vao
        };
        let limit = self.pointer_limit();
        if !next.valid(limit) || !self.immediate.arrays.valid(limit) { return BAD_CONTEXT; }
        if old == 0 {
            let saved = &mut self.objects.default_array;
            saved.arrays = self.client.arrays;
            saved.coordinates = self.client.coordinates;
            saved.element = self.client.element;
            saved.pointers = self.immediate.arrays;
        } else {
            let Some(left) = arrays.iter_mut().find(|v| v.owner == self.id && v.name == old)
                else { return BAD_CONTEXT };
            left.save(self);
        }
        let next = if name == 0 {
            &self.objects.default_array
        } else {
            let Some(vao) = arrays.iter().find(|v| v.owner == self.id && v.name == name)
                else { return BAD_CONTEXT };
            self.names().edit(slot).target = 1;
            vao
        };
        self.client.arrays = next.arrays;
        self.client.coordinates = next.coordinates;
        self.client.element = next.element;
        self.immediate.arrays = next.pointers;
        self.immediate.arrays.restore_points();
        self.objects.vao = name;
        0
    }

    unsafe fn publish(&mut self) {
        let names = self.names();
        let draw = names.by_serial(FBO, self.objects.draw.serial);
        self.server.draw_buffer = if draw == 0 { self.objects.window_draw }
            else { names.row(draw).first };
        self.server.draw_rest = if draw == 0 { self.objects.window_rest }
            else { names.row(draw).draw_rest };
        let read = names.by_serial(FBO, self.objects.read.serial);
        if read != 0 { self.server.read_buffer = names.row(read).last; }
    }

    unsafe fn drawable(&self) -> bool {
        self.objects.draw.serial == 0
            || self.names().status(self.objects.draw.serial) == 0x8cd5
    }
}

#[no_mangle]
pub unsafe extern "C" fn shareLists(root: u32, source: u32, destination: u32) -> i32 {
    let Some(from) = open(root, source) else { return BAD_CONTEXT };
    let group = from.group;
    let start = word(from) as u64 * 4;
    if source == destination { return 0; }
    let Some(to) = open(root, destination) else { return BAD_CONTEXT };
    if overlaps(start, start + contextBytes() as u64, word(to), contextBytes()) {
        return BAD_CONTEXT;
    }
    if group == to.group { return 1; }
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    if dir.names.row(to.group).first != 0 { return 0; }
    if dir.names.row(group).target >= SLOTS as u32 - 1 { return CAPACITY; }
    dir.leave(to.group);
    dir.names.edit(group).target += 1;
    to.group = group;
    1
}

#[no_mangle]
pub unsafe extern "C" fn copyAttribs(
    root: u32, source: u32, destination: u32, mask: u32,
) -> i32 {
    let Some(from) = open(root, source) else { return BAD_CONTEXT };
    if source == destination { return 1; }
    let Some(to) = open(root, destination) else { return BAD_CONTEXT };
    if overlaps(word(from) as u64 * 4, word(from) as u64 * 4 + contextBytes() as u64,
        word(to), contextBytes())
    {
        return BAD_CONTEXT;
    }
    if mask & TEXTURE != 0 {
        let environments = to.environments();
        environments.hold(&from.env);
        environments.drop_units(&to.env);
        to.env = from.env;
    }
    to.server.restore(&from.server, mask);
    if mask & CURRENT != 0 {
        to.immediate.live.attributes = from.immediate.live.attributes;
    }
    if mask & LIGHTING != 0 { to.immediate.live.provoking = from.immediate.live.provoking; }
    if mask & COLOR != 0 { to.mask_owned = 0; }
    1
}

fn texture_slot(target: u32) -> usize {
    match target {
        0x0de0 => 0, 0x0de1 => 1, 0x806f => 2, 0x84f5 => 3, 0x8513 => 4,
        0x8c18 => 5, 0x8c1a => 6, 0x9009 => 7, 0x8c2a => 8, 0x9100 => 9,
        0x9102 => 10, _ => 11,
    }
}

fn buffer_slot(target: u32) -> usize {
    match target {
        0x8892 => 0, 0x8893 => 1, 0x88eb => 2, 0x88ec => 3, 0x8f36 => 4,
        0x8f37 => 5, 0x8a11 => 6, 0x8f3f => 7, 0x90ee => 8, 0x90d2 => 9,
        0x92c0 => 10, 0x80ee => 11, 0x9192 => 12, 0x8c2a => 13, 0x8c8e => 14,
        _ => 15,
    }
}

unsafe fn name_span(c: &Context, at: u64, room: u32, count: u32, width: u32) -> bool {
    let Some(bytes) = count.checked_mul(width) else { return false };
    room <= i32::MAX as u32 && room >= bytes && (bytes == 0 || span(c, at, bytes))
}

unsafe fn generate(
    c: &mut Context, kind: u32, target: u32, count: i32, at: u64, room: u32,
) -> i32 {
    if count < 0 { return c.fail(INVALID_VALUE); }
    if !name_span(c, at, room, count as u32, 4) { return BAD_OUTPUT; }
    let names = c.names();
    let arrays = c.vaos();
    if !names.room(count as u32)
        || (kind == VAO && arrays.iter().filter(|v| v.owner == 0).count() < count as usize)
    {
        return CAPACITY;
    }
    if kind == SAMPLER || (kind == RBO && target != 0) || (kind == ASSEMBLY && count > 0)
        || (count > 0 && (kind == FBO || (matches!(kind, BUFFER | TEX) && target != 0)))
    {
        names.edit(c.group).first = 1;
    }
    let owner = c.owner(kind);
    let mut name = 1;
    for k in 0..count {
        while names.find(kind, owner, name) != 0 { name += 1; }
        names.insert(kind, owner, name, target);
        if kind == VAO {
            if let Some(vao) = arrays.iter_mut().find(|v| v.owner == 0) {
                write_bytes(vao, 0, 1);
                vao.owner = c.id;
                vao.name = name;
                vao.pointers.init();
            }
        }
        write_unaligned((at as *mut u32).add(k as usize), name);
        name += 1;
    }
    count
}

unsafe fn delete(c: &mut Context, kind: u32, count: i32, at: u64, room: u32) -> i32 {
    // The guest namesAt reader passes an empty list for either case.
    if count <= 0 || at == 0 { return 0; }
    if !name_span(c, at, room, count as u32, 4) { return BAD_OUTPUT; }
    let names = c.names();
    if kind == VAO && c.objects.vao != 0 {
        let limit = c.pointer_limit();
        if !c.objects.default_array.valid(limit) || !c.immediate.arrays.valid(limit)
            || !c.vaos().iter().any(|v| v.owner == c.id && v.name == c.objects.vao)
        {
            return BAD_CONTEXT;
        }
    }
    // Deletion ends each active stream-zero measurement exactly once. Reserve
    // sequence numbers before the first deletion, including for duplicate names.
    if kind == QUERY {
        let mut ended = 0;
        for (i, &active) in c.objects.active.iter().enumerate() {
            if active == 0 || !primary_stream(i) { continue; }
            if (0..count).any(|k| read_unaligned((at as *const u32).add(k as usize)) == active) {
                ended += 1;
            }
        }
        if c.objects.issued > i32::MAX as u32 - ended { return CAPACITY; }
        c.objects.issued += ended;
    }
    let mut publish = matches!(kind, FBO | RBO);
    for k in 0..count {
        let name = read_unaligned((at as *const u32).add(k as usize));
        let slot = names.find(kind, c.owner(kind), name);
        if slot == 0 { continue; }
        let row = names.row(slot);
        let serial = row.serial;
        let target = row.target;
        if matches!(kind, TEX | RBO) && target != 0 {
            names.detach_bound(c.objects.draw.serial, c.objects.read.serial, serial);
            publish |= c.objects.draw.serial != 0 || c.objects.read.serial != 0;
        }
        match kind {
            ASSEMBLY => {
                for n in &mut c.server.assembly {
                    if *n == name { *n = 0; }
                }
                let dir = (c.root as usize * 4) as *mut Directory;
                for p in &mut (*dir).assembly {
                    if p.serial == serial { p.target = 0; }
                }
            }
            TEX if target != 0 => {
                let index = texture_slot(target);
                for unit in &mut c.server.textures {
                    if let Some(binding) = unit.get_mut(index) {
                        if *binding == name { *binding = 0; }
                    }
                }
            }
            BUFFER => {
                // context-arrays.js skips a reserved name that has no object.
                if target == 0 { continue; }
                if c.client.array == name { c.client.array = 0; }
                if c.client.element == name { c.client.element = 0; }
                for binding in &mut c.objects.buffers {
                    if *binding == name { *binding = 0; }
                }
                for point in &mut c.objects.points { point.buffer.detach(serial); }
                for object in &mut c.feedback_objects {
                    for point in &mut object.points { point.buffer.detach(serial); }
                }
                for p in c.immediate.arrays.slots.iter_mut().take(16) {
                    if p.buffer == name { p.buffer = 0; }
                }
            }
            VAO => {
                if name == c.objects.vao {
                    let status = c.bind_array(0);
                    if status != 0 { return status; }
                }
                if let Some(vao) = c.vaos().iter_mut().find(|v| v.owner == c.id && v.name == name) {
                    vao.owner = 0;
                }
            }
            FBO => {
                if c.objects.draw.serial == serial { names.replace_ref(&mut c.objects.draw, 0); }
                if c.objects.read.serial == serial { names.replace_ref(&mut c.objects.read, 0); }
            }
            RBO => {
                if c.objects.render.serial == serial {
                    names.replace_ref(&mut c.objects.render, 0);
                }
            }
            SAMPLER => {
                for sampler in &mut c.objects.samplers {
                    if sampler.serial == serial { names.replace_ref(sampler, 0); }
                }
            }
            QUERY => {
                for active in &mut c.objects.active {
                    if *active == name { *active = 0; }
                }
            }
            _ => {}
        }
        if matches!(kind, FBO | RBO | TEX | SAMPLER) {
            names.edit(slot).name = 0;
            names.collect(slot);
        } else {
            if kind == BUFFER { names.book.release(serial as u64); }
            names.edit(slot).kind = 0;
        }
    }
    if publish { c.publish(); }
    0
}

macro_rules! objects {
    ($kind:expr, $gen:ident, $del:ident, $is:ident, $target:expr) => {
        call!($gen(c, n: i32, lo: u32, hi: u32, room: u32), false, {
            generate(c, $kind, $target, n, address(lo, hi), room)
        });
        call!($del(c, n: i32, lo: u32, hi: u32, room: u32), false, {
            delete(c, $kind, n, address(lo, hi), room)
        });
        call!($is(c, name: u32), false, {
            let names = c.names();
            (names.row(names.find($kind, c.owner($kind), name)).target != 0) as i32
        });
    };
}

objects!(TEX, glGenTextures, glDeleteTextures, glIsTexture, 0);
objects!(BUFFER, glGenBuffersARB, glDeleteBuffersARB, glIsBufferARB, 0);
objects!(VAO, glGenVertexArrays, glDeleteVertexArrays, glIsVertexArray, 0);
objects!(FBO, glGenFramebuffers, glDeleteFramebuffers, glIsFramebuffer, 0);
objects!(RBO, glGenRenderbuffers, glDeleteRenderbuffers, glIsRenderbuffer, 0);
objects!(SAMPLER, glGenSamplers, glDeleteSamplers, glIsSampler, 1);
objects!(QUERY, glGenQueries, glDeleteQueries, glIsQuery, 0);

macro_rules! create_objects {
    ($kind:expr, $name:ident) => {
        call!($name(c, n: i32, lo: u32, hi: u32, room: u32), false, {
            generate(c, $kind, 1, n, address(lo, hi), room)
        });
    };
}

create_objects!(BUFFER, glCreateBuffers);
create_objects!(VAO, glCreateVertexArrays);
create_objects!(FBO, glCreateFramebuffers);
create_objects!(RBO, glCreateRenderbuffers);
create_objects!(SAMPLER, glCreateSamplers);

call!(glCreateTextures(c, target: u32, n: i32, lo: u32, hi: u32, room: u32), false, {
    if texture_slot(target) == 11 { return c.fail(INVALID_ENUM); }
    generate(c, TEX, target, n, address(lo, hi), room)
});

unsafe fn realize(c: &mut Context, kind: u32, name: u32, target: u32, implicit: bool) -> i32 {
    if name == 0 { return 0; }
    let names = c.names();
    let mut slot = names.find(kind, c.group, name);
    if slot == 0 {
        if !implicit {
            c.fail(INVALID_OPERATION);
            return 0;
        }
        if !names.room(1) { return CAPACITY; }
        slot = names.insert(kind, c.group, name, 0);
    }
    let row = names.edit(slot);
    if row.target != 0 && row.target != target {
        c.fail(INVALID_OPERATION);
        return 0;
    }
    if kind == RBO && row.target == 0 { row.detail = 0x1908; }
    row.target = target;
    names.edit(c.group).first = 1;
    slot as i32
}

listed!(glBindTexture(c, target: u32, name: u32), false, {
    let index = texture_slot(target);
    if index == 11 { return c.fail(INVALID_ENUM); }
    let slot = realize(c, TEX, name, target, !c.core());
    if slot <= 0 && name != 0 { return slot; }
    c.server.textures[(c.server.active & 15) as usize][index % 11] = name;
    0
});

unsafe fn bind_unit(c: &mut Context, kind: u32, unit: u32, name: u32) -> i32 {
    if unit >= UNITS { return c.fail(INVALID_VALUE); }
    let names = c.names();
    let slot = names.find(kind, c.group, name);
    let row = names.row(slot);
    if name != 0 && row.target == 0 { return c.fail(INVALID_OPERATION); }
    if kind == SAMPLER {
        names.replace_ref(&mut c.objects.samplers[(unit & 15) as usize], slot);
    } else {
        let bindings = &mut c.server.textures[(unit & 15) as usize];
        if name == 0 {
            bindings.fill(0);
        } else if let Some(binding) = bindings.get_mut(texture_slot(row.target)) {
            *binding = name;
        } else {
            return BAD_CONTEXT;
        }
    }
    0
}

call!(glBindTextureUnit(c, unit: u32, name: u32), false, { bind_unit(c, TEX, unit, name) });
call!(glBindSampler(c, unit: u32, name: u32), false, { bind_unit(c, SAMPLER, unit, name) });

unsafe fn bind_units(
    c: &mut Context, kind: u32, first: u32, count: i32, at: u64, room: u32,
) -> i32 {
    if first as i64 + count as i64 > UNITS as i64 { return c.fail(INVALID_OPERATION); }
    if count <= 0 { return 0; }
    if at != 0 && !name_span(c, at, room, count as u32, 4) { return BAD_OUTPUT; }
    for k in 0..count as u32 {
        let name = if at == 0 { 0 } else { read_unaligned((at as *const u32).add(k as usize)) };
        let names = c.names();
        let row = names.row(names.find(kind, c.group, name));
        if kind == TEX && row.target != 0 && texture_slot(row.target) == 11 {
            return BAD_CONTEXT;
        }
    }
    for k in 0..count as u32 {
        let name = if at == 0 { 0 } else { read_unaligned((at as *const u32).add(k as usize)) };
        bind_unit(c, kind, first + k, name);
    }
    0
}

call!(glBindTextures(c, first: u32, n: i32, lo: u32, hi: u32, room: u32), false, {
    bind_units(c, TEX, first, n, address(lo, hi), room)
});
call!(glBindSamplers(c, first: u32, n: i32, lo: u32, hi: u32, room: u32), false, {
    bind_units(c, SAMPLER, first, n, address(lo, hi), room)
});

call!(glAreTexturesResident(c, n: i32, lo: u32, hi: u32, room: u32,
    out_lo: u32, out_hi: u32, out_room: u32), true, {
    let at = address(lo, hi);
    let out = address(out_lo, out_hi);
    let count = n.max(0) as u32;
    if !name_span(c, at, room, count, 4) || (out != 0 && (!name_span(c, out, out_room, count, 1)
        || (count > 0 && out < at + 4 * count as u64 && at < out + count as u64)))
    {
        return BAD_OUTPUT;
    }
    let names = c.names();
    for k in 0..count {
        let name = read_unaligned((at as *const u32).add(k as usize));
        if names.row(names.find(TEX, c.group, name)).target == 0 {
            return c.fail(INVALID_VALUE);
        }
    }
    if out != 0 && count != 0 { write_bytes(out as *mut u8, 1, count as usize); }
    1
});

call!(glBindBufferARB(c, target: u32, name: u32), false, {
    let index = buffer_slot(target);
    if index == 15 { return c.fail(INVALID_ENUM); }
    let slot = realize(c, BUFFER, name, 1, !c.core());
    if slot <= 0 && name != 0 { return slot; }
    match index {
        0 => c.client.array = name,
        1 => c.client.element = name,
        _ => c.objects.buffers[index % 15] = name,
    }
    0
});

call!(glBindVertexArray(c, name: u32), false, { c.bind_array(name) });

unsafe fn named_element(c: &mut Context, name: u32, set: bool, value: u32,
    at: u64, room: u32) -> i32
{
    let names = c.names();
    if (set && value != 0 && names.row(names.find(BUFFER, c.group, value)).target == 0)
        || (name != 0 && names.row(names.find(VAO, c.id, name)).target == 0)
    {
        return c.fail(INVALID_OPERATION);
    }
    let element = if name == c.objects.vao {
        &mut c.client.element
    } else if name == 0 {
        &mut c.objects.default_array.element
    } else {
        let Some(v) = c.vaos().iter_mut().find(|v| v.owner == c.id && v.name == name)
            else { return BAD_CONTEXT };
        &mut v.element
    };
    if set {
        *element = value;
        return 0;
    }
    let result = *element;
    single(c, INT, at, room, result as f64)
}

call!(glVertexArrayElementBuffer(c, name: u32, buffer: u32), false, {
    named_element(c, name, true, buffer, 0, 0)
});
call!(glGetVertexArrayiv(c, name: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
    if q != 0x8895 { return c.fail(INVALID_ENUM); }
    named_element(c, name, false, 0, address(lo, hi), room)
});

unsafe fn bind_frame(c: &mut Context, target: u32, name: u32, ext: bool, render: bool) -> i32 {
    let kind = if render { RBO } else { FBO };
    if if render { target != 0x8d41 } else { !matches!(target, 0x8d40 | 0x8ca8 | 0x8ca9) } {
        return c.fail(INVALID_ENUM);
    }
    let slot = realize(c, kind, name, 1, ext);
    if slot <= 0 && name != 0 { return slot; }
    let names = c.names();
    if render {
        names.replace_ref(&mut c.objects.render, slot as u32);
    } else {
        if target != 0x8ca8 { names.replace_ref(&mut c.objects.draw, slot as u32); }
        if target != 0x8ca9 { names.replace_ref(&mut c.objects.read, slot as u32); }
        if c.objects.read.name == 0 { c.server.read_buffer = 0x404 + c.double; }
    }
    c.publish();
    0
}

call!(glBindFramebuffer(c, target: u32, name: u32), false, {
    bind_frame(c, target, name, false, false)
});
call!(glBindFramebufferEXT(c, target: u32, name: u32), false, {
    bind_frame(c, target, name, true, false)
});
call!(glBindRenderbuffer(c, target: u32, name: u32), false, {
    bind_frame(c, target, name, false, true)
});
call!(glBindRenderbufferEXT(c, target: u32, name: u32), false, {
    bind_frame(c, target, name, true, true)
});

fn point_limit(target: u32) -> u32 {
    match target { 0x8a11 => 24, 0x8c8e => 4, 0x90d2 => 8, 0x92c0 => 1, _ => 0 }
}

fn point_start(target: u32) -> u32 {
    match target { 0x8a11 => 0, 0x8c8e => 24, 0x90d2 => 28, _ => 36 }
}

unsafe fn bind_point(
    c: &mut Context, target: u32, index: u32, name: u32, range: bool, offset: i64, size: i64,
    single_bind: bool,
) -> i32 {
    let limit = point_limit(target);
    if target == FEEDBACK && c.capturing() {
        return c.fail(if index >= 4 { INVALID_VALUE } else { INVALID_OPERATION });
    }
    if limit == 0 { return c.fail(INVALID_ENUM); }
    let mask = if matches!(target, 0x8a11 | 0x90d2) { 255 } else { 3 };
    let max = c.offset_limit();
    if index >= limit || (range && ((target == 0x8c8e && size & 3 != 0)
        || (name != 0 && (size <= 0 || size > max || offset < 0 || offset > max
            || offset & mask != 0))))
    {
        return c.fail(INVALID_VALUE);
    }
    let slot = if single_bind {
        realize(c, BUFFER, name, 1, true)
    } else {
        c.names().find(BUFFER, c.group, name) as i32
    };
    if slot < 0 { return slot; }
    let row = c.names().row(slot as u32);
    if name != 0 && row.target == 0 { return c.fail(INVALID_OPERATION); }
    let Some(point) = c.objects.points.get_mut((point_start(target) + index) as usize)
        else { return BAD_CONTEXT };
    point.buffer.bind(row);
    point.offset = if range && name != 0 { offset as f64 } else { 0.0 };
    point.size = if range && name != 0 { size as f64 } else { 0.0 };
    if single_bind { c.objects.buffers[buffer_slot(target) % 15] = name; }
    0
}

call!(glBindBufferBase(c, target: u32, index: u32, name: u32), false, {
    bind_point(c, target, index, name, false, 0, 0, true)
});
call!(glBindBufferRange(c, target: u32, index: u32, name: u32,
    start: u32, start_hi: u32, size: u32, size_hi: u32), false, {
    bind_point(c, target, index, name, true, address(start, start_hi) as i64,
        address(size, size_hi) as i64, true)
});

unsafe fn bind_points(
    c: &mut Context, target: u32, first: u32, count: i32, at: u64, room: u32, range: bool,
) -> i32 {
    let limit = point_limit(target);
    if limit == 0 { return c.fail(INVALID_ENUM); }
    if count < 0 || first as i64 + count as i64 > limit as i64 {
        return c.fail(INVALID_OPERATION);
    }
    let width = if range { 20 } else { 4 };
    if at != 0 && !name_span(c, at, room, count as u32, width) { return BAD_OUTPUT; }
    for k in 0..count as u32 {
        let p = (at + (k * width) as u64) as *const u8;
        let name = if at == 0 { 0 } else { read_unaligned(p.cast::<u32>()) };
        let ranged = range && name != 0;
        let start = if ranged { read_unaligned(p.add(4).cast::<i64>()) } else { 0 };
        let size = if ranged { read_unaligned(p.add(12).cast::<i64>()) } else { 0 };
        let names = c.names();
        if name != 0 && names.row(names.find(BUFFER, c.group, name)).target == 0 {
            c.fail(INVALID_OPERATION);
            continue;
        }
        bind_point(c, target, first + k, name, ranged, start, size, false);
    }
    0
}

call!(glBindBuffersBase(c, target: u32, first: u32, n: i32, lo: u32, hi: u32, room: u32),
    false, { bind_points(c, target, first, n, address(lo, hi), room, false) });
call!(glBindBuffersRange(c, target: u32, first: u32, n: i32, lo: u32, hi: u32, room: u32),
    false, { bind_points(c, target, first, n, address(lo, hi), room, true) });

// Separate, already translated vectors as passed by OPENGL32. Only offsets
// and sizes use the process width. The legacy packed inputs above stay fixed.
#[inline(always)]
unsafe fn signed_element(at: u64, width: u32, index: u32) -> i64 {
    let src = at + (index * width) as u64;
    if width == 4 { read_unaligned(src as *const i32) as i64 }
    else { read_unaligned(src as *const i64) }
}

unsafe fn guest_bindings(c: &mut Context, vertex: bool, target: u32, first: u32, count: u32,
    list: u64, list_room: u32, offsets: u64, offset_room: u32, rest: u64, rest_room: u32) -> i32
{
    let limit = if vertex { 16 } else { point_limit(target) };
    if limit == 0 { return c.fail(INVALID_ENUM); }
    if first > limit || count > limit - first { return c.fail(INVALID_OPERATION); }
    let width = c.pointer_bytes();
    if list != 0 && (!name_span(c, list, list_room, count, 4)
        || !name_span(c, offsets, offset_room, count, width)
        || !name_span(c, rest, rest_room, count, if vertex { 4 } else { width }))
    {
        return BAD_OUTPUT;
    }
    for k in 0..count {
        let name = if list == 0 { 0 } else {
            read_unaligned((list + (4 * k) as u64) as *const u32)
        };
        let offset = if list == 0 { 0 } else { signed_element(offsets, width, k) };
        if vertex {
            let stride = if list == 0 { 16 } else { signed_element(rest, 4, k) as u32 };
            bind_vertex(c, first + k, name, offset as u64, stride);
        } else {
            let names = c.catalog();
            if name != 0 && names.row(names.find(BUFFER, c.group, name)).target == 0 {
                c.fail(INVALID_OPERATION);
                continue;
            }
            let size = if name == 0 { 0 } else { signed_element(rest, width, k) };
            bind_point(c, target, first + k, name, name != 0, offset, size, false);
        }
    }
    0
}

call!(bindBuffersRangeGuest(c, target: u32, first: u32, count: u32,
    a: u32, ah: u32, an: u32, b: u32, bh: u32, bn: u32, d: u32, dh: u32, dn: u32), false, {
    guest_bindings(c, false, target, first, count, address(a, ah), an,
        address(b, bh), bn, address(d, dh), dn)
});

call!(bindVertexBuffersGuest(c, first: u32, count: u32,
    a: u32, ah: u32, an: u32, b: u32, bh: u32, bn: u32, d: u32, dh: u32, dn: u32), false, {
    guest_bindings(c, true, 0, first, count, address(a, ah), an, address(b, bh), bn,
        address(d, dh), dn)
});

// A client pointer can also be observed as VERTEX_BINDING_OFFSET.
// Preserve its low bits even when the value has more than 53 significant bits.
unsafe fn binding_offset(c: &Context, value: u64, kind: u32, at: u64, room: u32) -> i32 {
    if !matches!(kind, INT | LONG) { return single(c, kind, at, room, value as f64); }
    if at == 0 { return 0; }
    if !guest_grant(c, at, room, (kind & 15) as u64) { return BAD_OUTPUT; }
    if kind == INT { write_unaligned(at as *mut u32, value as u32); }
    else { write_unaligned(at as *mut u64, value); }
    1
}

unsafe fn indexed(c: &mut Context, q: u32, index: u32, kind: u32, at: u64, room: u32) -> i32 {
    if matches!(q, 0x0ba2 | 0x0c10 | 0x0c11 | 0x0b70) {
        return viewport_query(c, q, index, kind, at, room);
    }
    if matches!(q, 0x0be2 | 0x0c23 | 0x80c8..=0x80cb | 0x8009 | 0x883d) {
        return draw_query(c, q, index, kind, at, room);
    }
    // SAMPLE_MASK_VALUE is only in the unindexed table of this context.
    if matches!(q, 0x8f3a..=0x8f3e | 0x906e) {
        let Some(u) = c.image_units.get(index as usize) else { return c.fail(INVALID_VALUE) };
        let value = match q {
            0x8f3a => {
                let names = c.catalog();
                let row = names.row(names.find(TEX, c.group, u.texture.name));
                if row.target != 0 { u.texture.name } else { 0 }
            }
            0x8f3b => u.level,
            0x8f3c => u.layered,
            0x8f3d => u.layer,
            0x8f3e => u.access,
            _ => u.format,
        };
        return single(c, kind, at, room, value as f64);
    }
    if matches!(q, 0x91be | 0x91bf) {
        if index >= 3 { return c.fail(INVALID_VALUE); }
        let max = if q == 0x91be { 65535 } else if index == 2 { 64 } else { 256 };
        return single(c, kind, at, room, max as f64);
    }
    if matches!(q, 0x82d6..=0x82d8 | 0x8f4f) {
        let Some(p) = c.immediate.arrays.points.get(index as usize)
            else { return c.fail(INVALID_VALUE) };
        let value = match q {
            0x82d6 => p.divisor as f64,
            0x82d7 => return binding_offset(c, p.offset, kind, at, room),
            0x82d8 => p.stride as f64,
            _ => p.buffer as f64,
        };
        return single(c, kind, at, room, value);
    }
    let target = match q {
        0x8a28..=0x8a2a => 0x8a11,
        0x8c8f | 0x8c84 | 0x8c85 => 0x8c8e,
        0x90d3..=0x90d5 => 0x90d2,
        0x92c1..=0x92c3 => 0x92c0,
        _ => return c.fail(INVALID_ENUM),
    };
    if index >= point_limit(target) { return c.fail(INVALID_VALUE); }
    let Some(point) = c.objects.points.get((point_start(target) + index) as usize)
        else { return BAD_CONTEXT };
    let names = c.names();
    let row = names.row(names.find(BUFFER, c.group, point.buffer.name));
    let value = if point.buffer.serial == 0 || row.serial != point.buffer.serial {
        0.0
    } else {
        match q {
            0x8a29 | 0x8c84 | 0x90d4 | 0x92c2 => point.offset,
            0x8a2a | 0x8c85 | 0x90d5 | 0x92c3 => point.size,
            _ => point.buffer.name as f64,
        }
    };
    single(c, kind, at, room, value)
}

macro_rules! indexed_get {
    ($name:ident, $kind:expr) => {
        call!($name(c, q: u32, index: u32, lo: u32, hi: u32, room: u32), false, {
            indexed(c, q, index, $kind, address(lo, hi), room)
        });
    };
}
indexed_get!(glGetIntegeri_v, INT);
indexed_get!(glGetInteger64i_v, LONG);
indexed_get!(glGetBooleani_v, BYTE);
indexed_get!(glGetFloati_v, FLOAT);
indexed_get!(glGetDoublei_v, DOUBLE);

// A list under construction has a separate serial. Pending commands become visible
// together at EndList. The previous definition remains callable until then.
const COMPILE: u32 = 0x1300;
const EXECUTE: u32 = 0x1301;
const TRIAL: u32 = 1;
const PLAY: u32 = 2;
const COMMANDS: usize = 8192;

#[repr(C)]
struct Compilation {
    name: u32,
    mode: u32,
    serial: u32,
    first: u32,
    last: u32,
    pending: u32,
}

impl Compilation {
    fn valid(&self) -> bool {
        self.pending == 0 && if self.mode == 0 {
            self.serial == 0 && self.name == 0 && self.first == 0 && self.last == 0
        } else {
            matches!(self.mode, COMPILE | EXECUTE) && self.name != 0 && self.serial != 0
                && self.first <= COMMANDS as u32 && self.last <= COMMANDS as u32
                && (self.first == 0) == (self.last == 0)
        }
    }
}

#[repr(C)]
struct Command {
    serial: u32,
    next: u32,
    op: u32,
    args: Matrix,
    block: u32,
    bytes: u32,
}

impl Command {
    fn attribute(&mut self, target: u32, key: u32, x: f64, y: f64, z: f64, w: f64) {
        self.args[0] = target as f64;
        self.args[1] = key as f64;
        self.args[2] = x;
        self.args[3] = y;
        self.args[4] = z;
        self.args[5] = w;
    }
}

#[repr(C)]
struct Tape {
    free: u32,
    slots: [u32; COMMANDS],
    commands: [Command; COMMANDS],
    used: [u32; BLOCKS],
}

impl Tape {
    fn init(&mut self) {
        self.free = COMMANDS as u32;
        for (i, slot) in self.slots.iter_mut().enumerate() { *slot = i as u32 + 1; }
    }

    fn discard(&mut self, serial: u32) {
        if serial == 0 { return; }
        for block in &mut self.used {
            if *block == serial { *block = 0; }
        }
        for (i, cmd) in self.commands.iter_mut().enumerate() {
            if cmd.serial == serial {
                if let Some(slot) = self.slots.get_mut(self.free as usize) {
                    cmd.serial = 0;
                    *slot = i as u32 + 1;
                    self.free += 1;
                }
            }
        }
    }
}

impl Context {
    unsafe fn tape(&self) -> *mut Tape {
        let dir = (self.root as usize * 4) as *mut Directory;
        core::ptr::addr_of_mut!((*dir).tape)
    }

    unsafe fn can_append(&self, n: u32) -> i32 {
        let tape = &*self.tape();
        if tape.free > COMMANDS as u32 { return BAD_CONTEXT; }
        if self.list.last != 0 {
            let Some(tail) = tape.commands.get((self.list.last - 1) as usize)
                else { return BAD_CONTEXT };
            if tail.serial != self.list.serial || tail.next != 0 { return BAD_CONTEXT; }
        }
        let Some(free) = tape.free.checked_sub(self.list.pending) else { return CAPACITY };
        if n > free { return CAPACITY; }
        for i in free - n..free {
            let Some(&slot) = tape.slots.get(i as usize) else { return BAD_CONTEXT };
            let Some(cmd) = tape.commands.get(slot.wrapping_sub(1) as usize)
                else { return BAD_CONTEXT };
            if cmd.serial != 0 { return BAD_CONTEXT; }
        }
        0
    }

    // Only the free slot and this context's unpublished tail can change. Published
    // commands of a nested CallList may still be borrowed by the interpreter.
    unsafe fn append<'a>(&mut self, op: u32) -> Option<&'a mut Command> {
        if self.phase == TRIAL {
            self.list.pending += 1;
            return None;
        }
        let tape = self.tape();
        let top = (*tape).free.checked_sub(1)?;
        let slot = *(&(*tape).slots).get(top as usize)?;
        let index = slot.checked_sub(1)? as usize;
        if index >= COMMANDS { return None; }
        let commands = core::ptr::addr_of_mut!((*tape).commands).cast::<Command>();
        if self.list.last == 0 {
            self.list.first = slot;
        } else {
            (*commands.add((self.list.last - 1) as usize)).next = slot;
        }
        self.list.last = slot;
        (*tape).free = top;
        let cmd = &mut *commands.add(index);
        cmd.serial = self.list.serial;
        cmd.next = 0;
        cmd.op = op;
        cmd.bytes = 0;
        cmd.block = 0;
        Some(cmd)
    }
}

call!(glGenLists(c, n: i32), true, {
    if n < 0 { return c.fail(INVALID_VALUE); }
    if n == 0 { return 0; }
    let names = c.names();
    if !names.room(n as u32) { return CAPACITY; }
    let mut first = 1;
    let mut free = 0;
    while free < n as u32 {
        if names.find(LIST, c.group, first + free) != 0 {
            first += free + 1;
            free = 0;
        } else {
            free += 1;
        }
    }
    for k in 0..free { names.insert(LIST, c.group, first + k, 1); }
    names.edit(c.group).first = 1;
    first as i32
});

call!(glNewList(c, name: u32, mode: u32), true, {
    if c.list.mode != 0 { return c.fail(INVALID_OPERATION); }
    if name == 0 { return c.fail(INVALID_VALUE); }
    if !matches!(mode, COMPILE | EXECUTE) { return c.fail(INVALID_ENUM); }
    let names = c.names();
    let Some(serial) = names.serial.checked_add(1) else { return CAPACITY };
    names.serial = serial;
    names.edit(c.group).first = 1;
    c.list.serial = serial;
    c.list.name = name;
    c.list.mode = mode;
    0
});

call!(glEndList(c), true, {
    if c.list.mode == 0 { return c.fail(INVALID_OPERATION); }
    let names = c.names();
    let mut slot = names.find(LIST, c.group, c.list.name);
    if slot == 0 {
        if !names.room(1) { return CAPACITY; }
        slot = names.insert(LIST, c.group, c.list.name, 1);
    } else {
        (*c.tape()).discard(names.row(slot).serial);
    }
    let row = names.edit(slot);
    row.serial = c.list.serial;
    row.first = c.list.first;
    row.last = c.list.last;
    write_bytes(&mut c.list, 0, 1);
    0
});

call!(glDeleteLists(c, first: u32, n: i32), true, {
    if n < 0 { return c.fail(INVALID_VALUE); }
    let names = c.names();
    for row in &mut names.rows {
        if row.kind == LIST && row.owner == c.group && row.name >= first
            && row.name - first < n as u32
        {
            if row.first != 0 { (*c.tape()).discard(row.serial); }
            row.kind = 0;
        }
    }
    0
});

call!(glIsList(c, name: u32), true, { (c.names().find(LIST, c.group, name) != 0) as i32 });
listed!(glListBase(c, base: u32), true, {
    c.server.list_base = base;
    0
});

unsafe fn clip_command(c: &mut Context, plane: u32, x: f64, y: f64, z: f64, w: f64) -> i32 {
    if c.primitive != 0 { return c.fail(INVALID_OPERATION); }
    recorded!(c, Clip, (plane, x, y, z, w), {
        if let Some(out) = c.server.planes.get_mut(plane.wrapping_sub(0x3000) as usize) {
            plane_transform(&mut c.matrices);
            transform(&c.matrices.product, out, x, y, z, w, false);
            0
        } else {
            c.fail(INVALID_ENUM)
        }
    })
}

unsafe fn parameter_command(
    c: &mut Context, group: u32, object: u32, q: u32, scalar: bool,
    a: f64, b: f64, d: f64, e: f64,
) -> i32 {
    if c.primitive != 0 && group != MATERIAL { return c.fail(INVALID_OPERATION); }
    recorded!(c, Parameter, (group, object, q, scalar as u32, a, b, d, e),
        if scalar && components(group, q) != 1 {
            c.fail(INVALID_ENUM)
        } else {
            set_parameter(c, group, object, q, a, b, d, e)
        })
}

// Every scalar command uses the same checked method as the original entry.
// Input pointers are gone by this point, even for ArrayElement and matrix loads.
macro_rules! commands {
    ($($name:ident($($lane:literal),*)),+ ; $($extra:ident($($arg:literal),*)),+ $(,)?) => {
        #[allow(non_camel_case_types)]
        #[repr(u32)]
        enum Op {
            $($name,)+
            Attribute, Parameter, End, Load, Multiply, Clip, translate, scale, rotate, ortho,
            frustum, Call, Offsets, DrawTargets, Packet, Uniform, Upload,
            Environment, MapDefinition, Compressed,
            $($extra,)+
        }

        unsafe fn scalar_command(c: &mut Context, cmd: &Command) -> i32 {
            $(if cmd.op == Op::$name as u32 {
                return Context::$name(c, $(cmd.args[$lane] as _),*);
            })+
            $(if cmd.op == Op::$extra as u32 {
                return Context::$extra(c, $(cmd.args[$arg] as _),*);
            })+
            special_command(c, cmd)
        }
    };
}

commands!(
    glBegin(0), glPushAttrib(0), glPopAttrib(), glEnable(0), glDisable(0),
    glActiveTextureARB(0), glViewport(0,1,2,3), glScissor(0,1,2,3),
    glClearColor(0,1,2,3), glBlendColor(0,1,2,3), glClearAccum(0,1,2,3),
    glClearDepth(0), glClearStencil(0), glDepthRange(0,1), glDepthMask(0),
    glColorMask(0,1,2,3), glDepthFunc(0), glCullFace(0), glFrontFace(0),
    glShadeModel(0), glLogicOp(0), glAlphaFunc(0,1), glBlendFunc(0,1),
    glBlendFuncSeparate(0,1,2,3), glBlendEquation(0), glBlendEquationSeparate(0,1),
    glPolygonMode(0,1), glPolygonOffset(0,1), glPolygonOffsetClamp(0,1,2),
    glClipControl(0,1), glLineWidth(0), glPointSize(0), glLineStipple(0,1),
    glSampleCoverage(0,1), glMinSampleShading(0), glSampleMaski(0,1),
    glMatrixMode(0), glPushMatrix(), glPopMatrix(), glLoadIdentity(),
    glColorMaterial(0,1), glProvokingVertex(0), glBindTexture(0,1), glListBase(0),
    glReadBuffer(0), glDrawBuffer(0), glVertexAttribDivisor(0,1),
    glFramebufferTextureLayer(0,1,2,3,4);
    glPixelTransferf(0,1), glPixelTransferi(0,1), glPixelZoom(0,1),
    glTexParameteri(0,1,2), glTexParameterf(0,1,2),
    glHint(0,1), glActiveStencilFaceEXT(0), glClampColor(0,1), glPrimitiveRestartIndex(0),
    glStencilFunc(0,1,2), glStencilOp(0,1,2), glStencilMask(0), glStencilFuncSeparate(0,1,2,3),
    glStencilOpSeparate(0,1,2,3), glStencilMaskSeparate(0,1), glWindowPos3f(0,1,2),
    glMapGrid1f(0,1,2), glMapGrid2f(0,1,2,3,4,5), glPatchParameteri(0,1),
    glUseProgram(0), glUniformBlockBinding(0,1,2),
    glRasterPos4f(0,1,2,3), glBitmap(0,1,2,3,4,5), glAccum(0,1),
    glEnablei(0,1), glDisablei(0,1), glColorMaski(0,1,2,3,4),
    glBlendFuncSeparatei(0,1,2,3,4), glBlendEquationSeparatei(0,1,2),
    eval(0,1,2,3), glEvalMesh1(0,1,2), glEvalMesh2(0,1,2,3,4),
    glProgramEnvParameter4fARB(0,1,2,3,4,5), glProgramLocalParameter4fARB(0,1,2,3,4,5),
);

unsafe fn special_command(c: &mut Context, cmd: &Command) -> i32 {
    let v = &cmd.args;
    let op = cmd.op;
    if op == Op::Attribute as u32 {
        return c.attribute(v[0] as u32, v[1] as u32, v[2], v[3], v[4], v[5]);
    }
    if op == Op::End as u32 { return end_command(c); }
    if op == Op::Environment as u32 {
        return env_command(c, v[0] != 0.0, v[1] as u32, v[2] as u32, v[3] != 0.0,
            v[4], v[5], v[6], v[7]);
    }
    if matches_payload(op) {
        if c.primitive != 0 { return c.fail(INVALID_OPERATION); }
        let Some(src) = c.payload(cmd) else { return BAD_CONTEXT };
        if op == Op::Compressed as u32 {
            return block_upload(c, v[0] as u32, v[1] as u32, 0, v[2] as u32, v[3] as u32,
                v[4] as u32, v[5] as u32, v[6] as u32, v[7] as u32, v[8] as u32,
                v[9] as u32, 0, v[10] as u32, src, cmd.bytes, v[11] != 0.0);
        }
        if op == Op::MapDefinition as u32 {
            return map_definition(c, v[0] != 0.0, v[1] as u32, v[2], v[3], v[4] as i32,
                v[5] as i32, v[6], v[7], v[8] as i32, v[9] as i32, v[10] as u32,
                src, cmd.bytes, v[11] != 0.0);
        }
        if op == Op::Packet as u32 {
            return packet(c, v[0] as u32, v[1] as u32, v[2] as u32, v[3] as u32,
                src, cmd.bytes);
        }
        if op == Op::Uniform as u32 {
            let table = c.shader_table();
            return uniform_command(c, table, v[0] as u32, v[1] as i32, v[2] as u32,
                v[3] as u32, v[4] != 0.0, v[5] != 0.0, src, cmd.bytes, v[6], v[7], v[8], v[9]);
        }
        return upload(c, v[0] as u32, v[1] as u32, v[2] as u32, v[3] as u32,
            v[4] as u32, v[5] as u32, v[6] as u32, v[7] as u32, v[8] as u32, v[9] as u32,
            v[10] as u32, v[11] as u32, v[12] as u32, src, cmd.bytes, v[13] != 0.0,
            v[14] != 0.0, 0, 0);
    }
    if op == Op::DrawTargets as u32 {
        return draw_targets(c, v[0] as u32, v[1] as u32, v[2] as u32, v[3] as u32, v[4] as u32);
    }
    if op == Op::Parameter as u32 {
        return parameter_command(c, v[0] as u32, v[1] as u32, v[2] as u32, v[3] != 0.0,
            v[4], v[5], v[6], v[7]);
    }
    if op == Op::Clip as u32 { return clip_command(c, v[0] as u32, v[1], v[2], v[3], v[4]); }
    if op > Op::frustum as u32 { return BAD_CONTEXT; }
    if c.primitive != 0 { return c.fail(INVALID_OPERATION); }
    if c.list.mode != 0 {
        let status = c.can_append(1);
        if status != 0 { return status; }
        if let Some(copy) = c.append(op) { copy.args = cmd.args; }
    }
    if op == Op::Load as u32 || op == Op::Multiply as u32 {
        c.matrices.operand = cmd.args;
        c.apply_matrix(op == Op::Multiply as u32)
    } else if op == Op::translate as u32 {
        translate(c, v[0], v[1], v[2])
    } else if op == Op::scale as u32 {
        scale(c, v[0], v[1], v[2])
    } else if op == Op::rotate as u32 {
        rotate(c, v[0], v[1], v[2], v[3])
    } else if op == Op::ortho as u32 {
        ortho(c, v[0], v[1], v[2], v[3], v[4], v[5])
    } else if op == Op::frustum as u32 {
        frustum(c, v[0], v[1], v[2], v[3], v[4], v[5])
    } else {
        BAD_CONTEXT
    }
}

unsafe fn offset_at(at: u64, kind: u32, width: u32) -> f64 {
    if kind <= F32 { return component(at, kind, false); }
    let mut value = 0u32;
    for k in 0..width { value = (value << 8) | *(at as *const u8).add(k as usize) as u32; }
    value as f64
}

unsafe fn remember_call(c: &mut Context, op: u32, value: f64, remaining: i32) -> i32 {
    if c.list.mode != 0 {
        let status = c.can_append(1);
        if status != 0 { return status; }
        if let Some(cmd) = c.append(op) {
            cmd.args[0] = value;
            cmd.args[1] = remaining as f64;
        }
    }
    0
}

unsafe fn command_at<'a>(c: &Context, slot: u32, serial: u32) -> Option<&'a Command> {
    if slot == 0 || slot > COMMANDS as u32 || serial == 0 { return None; }
    let rows = core::ptr::addr_of!((*c.tape()).commands).cast::<Command>();
    let cmd = &*rows.add((slot - 1) as usize);
    (cmd.serial == serial).then_some(cmd)
}

unsafe fn invoke(c: &mut Context, number: f64, depth: u32) -> i32 {
    if depth >= 64 || number != number as u32 as f64 || number == 0.0 { return 0; }
    let names = c.names();
    let row = names.row(names.find(LIST, c.group, number as u32));
    let serial = row.serial;
    let mut slot = row.first;
    let last = row.last;
    let mut seen = 0;
    let mut remaining = 0;
    let mut base = 0.0;
    while slot != 0 {
        if c.steps >= 1 << 20 { return CAPACITY; }
        c.steps += 1;
        seen += 1;
        let Some(cmd) = command_at(c, slot, serial) else { return BAD_CONTEXT };
        if (cmd.next == 0) != (slot == last) || seen > COMMANDS { return BAD_CONTEXT; }
        slot = cmd.next;
        let value = cmd.args[0];
        let status = if cmd.op == Op::Offsets as u32 {
            let count = cmd.args[1] as i32;
            if remaining == 0 {
                // Capture LIST_BASE once per CallLists, even if a callee changes it.
                base = c.server.list_base as f64;
                remaining = count;
                if c.list.mode == EXECUTE {
                    let mut part = cmd;
                    loop {
                        let status = remember_call(c, part.op, part.args[0], part.args[1] as i32);
                        if status != 0 { return status; }
                        if part.args[1] <= 1.0 { break; }
                        let Some(next) = command_at(c, part.next, serial)
                            else { return BAD_CONTEXT };
                        if next.op != part.op || next.args[1] != part.args[1] - 1.0 {
                            return BAD_CONTEXT;
                        }
                        part = next;
                    }
                }
            }
            if remaining != count { return BAD_CONTEXT; }
            if count <= 0 {
                remaining = 0;
                if count < 0 { c.fail(INVALID_VALUE); }
                0
            } else {
                remaining -= 1;
                invoke(c, base + value, depth + 1)
            }
        } else if remaining != 0 {
            return BAD_CONTEXT;
        } else if cmd.op == Op::Call as u32 {
            let status = remember_call(c, cmd.op, value, 0);
            if status < 0 { return status; }
            invoke(c, value, depth + 1)
        } else {
            scalar_command(c, cmd)
        };
        if status < 0 { return status; }
    }
    if remaining != 0 || (seen == 0 && last != 0) { BAD_CONTEXT } else { 0 }
}

unsafe fn calls(
    c: &mut Context, name: u32, n: i32, kind: u32, at: u64, width: u32,
) -> i32 {
    if kind == 0 {
        let status = remember_call(c, Op::Call as u32, name as f64, 0);
        if status != 0 || c.list.mode == COMPILE { return status; }
        return invoke(c, name as f64, 0);
    }
    if c.list.mode != 0 {
        let status = c.can_append(n.max(1) as u32);
        if status != 0 { return status; }
        for k in 0..n.max(1) {
            let value = if n <= 0 { 0.0 } else {
                offset_at(at + k as u64 * width as u64, kind, width)
            };
            if let Some(cmd) = c.append(Op::Offsets as u32) {
                cmd.args[0] = value;
                cmd.args[1] = (n - k) as f64;
            }
        }
        if c.list.mode == COMPILE { return 0; }
    }
    if n < 0 { return c.fail(INVALID_VALUE); }
    let base = c.server.list_base as f64;
    for k in 0..n {
        let offset = offset_at(at + k as u64 * width as u64, kind, width);
        let status = invoke(c, base + offset, 0);
        if status < 0 { return status; }
    }
    0
}

// First run the exact same interpreter on private work rows. No stream stores, no
// published changes and no command allocation until the whole expansion has fitted.
unsafe fn playback(
    c: &mut Context, name: u32, n: i32, kind: u32, at: u64, width: u32,
) -> i32 {
    if c.core() { return c.fail(INVALID_OPERATION); }
    if c.list.mode == COMPILE {
        let result = calls(c, name, n, kind, at, width);
        if result >= 0 { c.produced = 0; }
        return result;
    }
    if c.immediate.room != 0 && !c.record_span(c.immediate.at, c.immediate.room) {
        return BAD_CONTEXT;
    }
    let Some(dir) = place::<Directory>(c.root) else { return BAD_CONTEXT };
    let trial = core::ptr::addr_of_mut!((*dir).trial);
    let provisional = core::ptr::addr_of_mut!((*dir).provisional);
    if !(*dir).names.book.valid(c.capacity()) || !c.client.valid_store()
        || (*dir).copied_shaders != 0 || (*dir).trial_targets != 0 || !(*dir).shaders.valid(c)
    {
        return BAD_CONTEXT;
    }
    core::ptr::copy_nonoverlapping(c, trial, 1);
    core::ptr::copy_nonoverlapping(core::ptr::addr_of!((*dir).names), provisional, 1);
    let shaders = core::ptr::addr_of_mut!((*dir).trial_shaders);
    let saved = core::ptr::addr_of_mut!((*dir).trial_extended);
    let env = core::ptr::addr_of_mut!((*dir).trial_env);
    core::ptr::copy_nonoverlapping(core::ptr::addr_of!((*dir).environments), env, 1);
    let used = core::ptr::addr_of_mut!((*dir).trial_used);

    core::ptr::copy_nonoverlapping(core::ptr::addr_of!((*dir).extended), saved, 1);
    core::ptr::copy_nonoverlapping(core::ptr::addr_of!((*dir).tape.used), used, 1);
    (*trial).phase = TRIAL;
    (*trial).produced = 0;
    (*trial).steps = 0;
    (*trial).required = 0;
    let result = calls(&mut *trial, name, n, kind, at, width);
    let need = (*trial).required;
    (*dir).trial_targets = 0;
    (*dir).trial_assembly.fill(0);
    if (*dir).copied_shaders != 0 {
        write_bytes(shaders, 0, 1);
        (*dir).copied_shaders = 0;
    }
    write_bytes(saved, 0, 1);
    write_bytes(env, 0, 1);
    write_bytes(used, 0, 1);
    write_bytes(trial, 0, 1);
    write_bytes(provisional, 0, 1);
    if result < 0 { return result; }
    if need > c.immediate.room { return -(need as i32); }
    c.phase = PLAY;
    c.produced = 0;
    c.required = 0;
    c.steps = 0;
    let status = calls(c, name, n, kind, at, width);
    c.phase = 0;
    c.steps = 0;
    c.required = 0;
    if c.produced != 0 && (c.primitive == 0 || c.immediate.room < HEADER) {
        c.immediate.clear();
    }
    status
}

#[no_mangle]
pub unsafe extern "C" fn glCallList(root: u32, id: u32, name: u32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    playback(c, name, 0, 0, 0, 0)
}

#[no_mangle]
pub unsafe extern "C" fn glCallLists(
    root: u32, id: u32, count: i32, kind: u32, lo: u32, hi: u32, room: u32,
) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    let width = match kind {
        I8..=F32 => component_width(kind),
        0x1407..=0x1409 => kind - 0x1405,
        _ => {
            c.produced = 0;
            return 0;
        }
    };
    let at = address(lo, hi);
    if !name_span(c, at, room, count.max(0) as u32, width) { return BAD_OUTPUT; }
    playback(c, 0, count, kind, at, width)
}

#[no_mangle]
pub unsafe extern "C" fn listBytes(root: u32, id: u32) -> i32 {
    open(root, id).map_or(BAD_CONTEXT, |c| c.produced as i32)
}

// Time and device counts come from their owners. No host clock or GPU import.
const NEED_CLOCK: i32 = -14;
const PENDING: i32 = -15;
const TIMESTAMP: u32 = 0x8e28;
const ELAPSED: u32 = 0x88bf;

fn counter(target: u32) -> u32 {
    match target {
        0x8914 => 0, 0x8c2f => 1, 0x8d6a => 2, ELAPSED => 3,
        0x8c87 => 4, 0x8c88 => 8, _ => 12,
    }
}

fn primary_stream(i: usize) -> bool {
    i < 4 || i % 4 == 0
}

fn stream_error(target: u32, index: u32) -> u32 {
    let base = counter(target);
    if base == 12 { INVALID_ENUM }
    else if index >= (if base < 4 { 1 } else { 4 }) { INVALID_VALUE }
    else { 0 }
}

call!(glCreateQueries(c, target: u32, n: i32, lo: u32, hi: u32, room: u32), false, {
    if counter(target) == 12 && target != TIMESTAMP { return c.fail(INVALID_ENUM); }
    generate(c, QUERY, target, n, address(lo, hi), room)
});

#[no_mangle]
pub unsafe extern "C" fn queryClock(root: u32, id: u32, lo: u32, hi: u32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    c.objects.clock = address(lo, hi) as f64;
    c.objects.timed = 1;
    0
}

#[no_mangle]
pub unsafe extern "C" fn deviceQueries(root: u32, id: u32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if c.objects.active.iter().any(|&a| a != 0) || c.objects.issued != 0 {
        return BAD_CONTEXT;
    }
    c.objects.device = 1;
    0
}

unsafe fn begin_query(c: &mut Context, target: u32, index: u32, name: u32) -> i32 {
    let error = stream_error(target, index);
    if error != 0 { return c.fail(error); }
    let names = c.names();
    let mut slot = names.find(QUERY, c.id, name);
    let held = names.row(slot).target;
    let base = counter(target);
    let Some(active) = c.objects.active.get((base + index) as usize) else { return BAD_CONTEXT };
    let busy = c.objects.active.iter().enumerate()
        .any(|(i, &v)| (index != 0 || primary_stream(i)) && v == name);
    if name == 0 || *active != 0 || busy || (index == 0 && c.core() && slot == 0)
        || (held != 0 && held != target && !(counter(held) < 3 && base < 3))
    {
        return c.fail(INVALID_OPERATION);
    }
    if target == ELAPSED && c.objects.device == 0 && c.objects.timed == 0 { return NEED_CLOCK; }
    if slot == 0 {
        if !names.room(1) { return CAPACITY; }
        slot = names.insert(QUERY, c.id, name, target);
    }
    let row = names.edit(slot);
    row.target = target;
    row.first = 0;
    row.last = 0;
    row.result = if target == ELAPSED { c.objects.clock } else { 0.0 };
    if target == ELAPSED { c.objects.timed = 0; }
    if let Some(active) = c.objects.active.get_mut((base + index) as usize) { *active = name; }
    0
}

unsafe fn end_query(c: &mut Context, target: u32, index: u32) -> i32 {
    let error = stream_error(target, index);
    if error != 0 { return c.fail(error); }
    let base = counter(target);
    let names = c.names();
    let Some(active) = c.objects.active.get_mut((base + index) as usize)
        else { return BAD_CONTEXT };
    if *active == 0 { return c.fail(INVALID_OPERATION); }
    let slot = names.find(QUERY, c.id, *active);
    if slot == 0 { return BAD_CONTEXT; }
    let row = names.edit(slot);
    if index == 0 {
        if c.objects.device == 0 && c.collect != 0 && c.known == 64 { return CAPACITY; }
        if c.objects.issued == i32::MAX as u32 { return CAPACITY; }
        if target == ELAPSED && c.objects.device == 0 {
            if c.objects.timed == 0 { return NEED_CLOCK; }
            row.result = c.objects.clock - row.result;
            c.objects.timed = 0;
        } else if c.objects.device == 0 && base < 3 {
            // The context without a renderer uses the viewport for occlusion.
            let v = &c.server.viewport;
            row.result = if base == 0 { (v[2] as f64 * v[3] as f64).max(1.0) } else { 1.0 };
        }
        c.objects.issued += 1;
        row.first = c.objects.issued;
        row.last = c.objects.device;
    }
    *active = 0;
    if index == 0 && row.last == 0 { c.measurement(row.first, row.result); }
    0
}

call!(glBeginQuery(c, target: u32, name: u32), false, { begin_query(c, target, 0, name) });
call!(glBeginQueryIndexed(c, target: u32, index: u32, name: u32), false, {
    begin_query(c, target, index, name)
});
call!(glEndQuery(c, target: u32), false, { end_query(c, target, 0) });
call!(glEndQueryIndexed(c, target: u32, index: u32), false, { end_query(c, target, index) });

unsafe fn query_counter(c: &mut Context, name: u32, target: u32) -> i32 {
    if target != TIMESTAMP { return c.fail(INVALID_ENUM); }
    let names = c.names();
    let slot = names.find(QUERY, c.id, name);
    let row = names.edit(slot);
    if slot == 0 || (row.target != 0 && row.target != TIMESTAMP) {
        return c.fail(INVALID_OPERATION);
    }
    if c.objects.device == 0 && c.objects.timed == 0 { return NEED_CLOCK; }
    if c.objects.device == 0 && c.collect != 0 && c.known == 64 { return CAPACITY; }
    if c.objects.issued == i32::MAX as u32 { return CAPACITY; }
    c.objects.issued += 1;
    row.target = target;
    row.first = c.objects.issued;
    row.last = c.objects.device;
    row.result = c.objects.clock;
    c.objects.timed = 0;
    if row.last == 0 { c.measurement(row.first, row.result); }
    0
}

call!(glQueryCounter(c, name: u32, target: u32), false, {
    query_counter(c, name, target)
});

#[no_mangle]
pub unsafe extern "C" fn queryIssue(root: u32, id: u32) -> i32 {
    open(root, id).map_or(BAD_CONTEXT, |c| c.objects.issued as i32)
}

#[no_mangle]
pub unsafe extern "C" fn completeQuery(
    root: u32, id: u32, issue: u32, lo: u32, hi: u32,
) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if issue == 0 { return 0; }
    if c.distribution().records.iter().any(|r| r.length != 0 && r.context == id
        && matches!(r.operation, 11 | 12) && r.issue == issue) { return 0; }
    for row in &mut c.names().rows {
        if row.kind == QUERY && row.owner == id && row.first == issue && row.last != 0 {
            if c.collect != 0 && c.known == 64 { return CAPACITY; }
            let count = address(lo, hi);
            row.result = if matches!(counter(row.target), 1 | 2) {
                (count != 0) as u32 as f64
            } else {
                count as f64
            };
            row.last = 0;
            c.measurement(issue, row.result);
            return 1;
        }
    }
    0
}

unsafe fn query_info(c: &mut Context, target: u32, index: u32, q: u32, at: u64, room: u32) -> i32 {
    let base = counter(target);
    let value = if q == 0x8864 && (base < 12 || target == TIMESTAMP) {
        if base == 1 || base == 2 { 1 } else { 64 }
    } else if q == 0x8865 && base < 12 {
        let Some(&v) = c.objects.active.get((base + index) as usize) else { return BAD_CONTEXT };
        v
    } else {
        return c.fail(INVALID_ENUM);
    };
    single(c, INT, at, room, value as f64)
}

call!(glGetQueryiv(c, target: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
    query_info(c, target, 0, q, address(lo, hi), room)
});
call!(glGetQueryIndexediv(c, target: u32, index: u32, q: u32, lo: u32, hi: u32, room: u32),
    false, {
        let error = stream_error(target, index);
        if error != 0 { return c.fail(error); }
        query_info(c, target, index, q, address(lo, hi), room)
    });

unsafe fn query_result(c: &mut Context, name: u32, q: u32, kind: u32, signed: bool,
    at: u64, room: u32) -> i32
{
    if c.objects.buffers[12] != 0 {
        return query_buffer(c, name, c.objects.buffers[12], q, at, kind, signed);
    }
    let names = c.names();
    let row = names.row(names.find(QUERY, c.id, name));
    if row.target == 0 || c.objects.active.iter().enumerate()
        .any(|(i, &v)| primary_stream(i) && v == name)
    {
        return c.fail(INVALID_OPERATION);
    }
    let pending = row.last != 0 || c.objects.active.contains(&name);
    let value = match q {
        0x8867 => (!pending as u32) as f64,
        0x9194 if pending => return 0,
        0x8866 if pending => {
            let bytes = kind & 15;
            if at != 0 && (room < bytes || room > i32::MAX as u32 || !span(c, at, bytes)) {
                return BAD_OUTPUT;
            }
            return PENDING;
        }
        0x8866 | 0x9194 => row.result,
        _ => return c.fail(INVALID_ENUM),
    };
    single(c, kind, at, room, if kind == INT { value.min(4294967295.0) } else { value })
}

macro_rules! query_getter {
    ($name:ident, $named:ident, $kind:expr, $signed:expr) => {
        call!($name(c, name: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
            query_result(c, name, q, $kind, $signed, address(lo, hi), room)
        });
        call!($named(c, name: u32, buffer: u32, q: u32, lo: u32, hi: u32), false, {
            query_buffer(c, name, buffer, q, address(lo, hi), $kind, $signed)
        });
    };
}

query_getter!(glGetQueryObjectiv, glGetQueryBufferObjectiv, INT, true);
query_getter!(glGetQueryObjectuiv, glGetQueryBufferObjectuiv, INT, false);
query_getter!(glGetQueryObjecti64v, glGetQueryBufferObjecti64v, LONG, true);
query_getter!(glGetQueryObjectui64v, glGetQueryBufferObjectui64v, LONG, false);

call!(glBeginConditionalRender(c, name: u32, mode: u32), false, {
    if !(0x8e13..=0x8e1a).contains(&mode) { return c.fail(INVALID_ENUM); }
    let names = c.names();
    let row = names.row(names.find(QUERY, c.id, name));
    if counter(row.target) >= 3 { return c.fail(INVALID_VALUE); }
    if c.objects.condition != 0 || c.objects.active.contains(&name) {
        return c.fail(INVALID_OPERATION);
    }
    c.objects.condition = row.serial;
    0
});
call!(glEndConditionalRender(c), false, {
    if c.objects.condition == 0 { return c.fail(INVALID_OPERATION); }
    c.objects.condition = 0;
    0
});

unsafe fn new_fence(c: &mut Context, condition: u32, flags: u32) -> i32 {
    if condition != 0x9117 { return c.fail(INVALID_ENUM); }
    if flags != 0 { return c.fail(INVALID_VALUE); }
    let names = c.names();
    let Some(next) = names.row(c.group).last.checked_add(1) else { return CAPACITY };
    if next > i32::MAX as u32 || !names.room(1) { return CAPACITY; }
    let group = names.edit(c.group);
    group.last = next;
    group.first = 1;
    names.insert(SYNC, c.group, next, 1 + c.objects.device);
    next as i32
}

call!(glFenceSync(c, condition: u32, flags: u32), false, {
    new_fence(c, condition, flags)
});

call!(glIsSync(c, sync: u32), false, { (c.names().find(SYNC, c.group, sync) != 0) as i32 });
call!(glDeleteSync(c, sync: u32), false, {
    if sync != 0 {
        let names = c.names();
        let slot = names.find(SYNC, c.group, sync);
        if slot == 0 { return c.fail(INVALID_VALUE); }
        let row = names.edit(slot);
        if row.refs == 0 { row.kind = 0; }
        else {
            row.detail = sync;
            row.name = 0;
        }
    }
    0
});

#[no_mangle]
pub unsafe extern "C" fn signalSync(root: u32, id: u32, sync: u32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    let names = c.names();
    if sync == 0 { return 0; }
    let Some(row) = names.rows.iter_mut().find(|r| r.kind == SYNC && r.owner == c.group
        && (r.name == sync || (r.name == 0 && r.detail == sync))) else { return 0 };
    if row.target != 2 { return 0; }
    if c.distribution().records.iter().any(|r| r.length != 0 && r.operation == 13
        && r.issue == row.serial) { return 0; }
    row.target = 1;
    1
}

#[no_mangle]
pub unsafe extern "C" fn glClientWaitSync(
    root: u32, id: u32, sync: u32, flags: u32, lo: u32, hi: u32,
) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    let names = c.names();
    let state = names.row(names.find(SYNC, c.group, sync)).target;
    if c.primitive != 0 || state == 0 || flags > 1 {
        c.fail(if c.primitive != 0 { INVALID_OPERATION } else { INVALID_VALUE });
        return 0x911d;
    }
    if state == 1 { return 0x911a; }
    if address(lo, hi) == 0 && flags == 0 { 0x911b } else { PENDING }
}

call!(glWaitSync(c, sync: u32, flags: u32, lo: u32, hi: u32), false, {
    if c.names().find(SYNC, c.group, sync) == 0 || flags != 0
        || !matches!(address(lo, hi), 0x1f_ffff_ffff_ffff | u64::MAX)
    {
        return c.fail(INVALID_VALUE);
    }
    0
});

call!(glGetSynciv(c, sync: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
    let names = c.names();
    let row = names.row(names.find(SYNC, c.group, sync));
    if row.target == 0 { return c.fail(INVALID_VALUE); }
    if !(0x9112..=0x9115).contains(&q) { return c.fail(INVALID_ENUM); }
    single(c, INT, address(lo, hi), room, sync_value(row.target, q) as f64)
});

// An attachment retains the incarnation it was given. A framebuffer or renderbuffer
// may lose its public name while a different context still has it bound.
const ATTACHMENT: u32 = 11;
const DEPTH_POINT: u32 = 0x8d00;
const STENCIL_POINT: u32 = 0x8d20;
const BOTH_POINTS: u32 = 0x821a;

fn colour_point(point: u32) -> bool { (0x8ce0..=0x8ce3).contains(&point) }

fn valid_point(point: u32) -> bool {
    colour_point(point) || matches!(point, DEPTH_POINT | STENCIL_POINT | BOTH_POINTS)
}

fn render_bits(format: u32) -> u32 {
    match format {
        0x1907 | 0x1908 | 0x8058 | 0x8051 | 0x8056 | 0x8057 | 0x8d62 | 0x8059
            | 0x805b | 0x8054 => 1,
        0x1902 | 0x81a5..=0x81a7 => 2,
        0x8d46..=0x8d49 => 4,
        0x84f9 | 0x88f0 => 6,
        _ => 0,
    }
}

impl Names {
    fn by_serial(&self, kind: u32, serial: u32) -> u32 {
        if serial != 0 {
            for i in 1..=self.high {
                let row = self.row(i);
                if row.kind == kind && row.serial == serial { return i; }
            }
        }
        0
    }

    fn replace_ref(&mut self, current: &mut Reference, slot: u32) {
        let old = current.serial;
        if slot != 0 { self.edit(slot).refs += 1; }
        current.bind(self.row(slot));
        self.drop_ref(old);
    }

    fn drop_ref(&mut self, serial: u32) {
        if serial == 0 { return; }
        for i in 1..=self.high {
            let row = self.edit(i);
            if matches!(row.kind, FBO | RBO | TEX | SAMPLER) && row.serial == serial {
                row.refs = row.refs.saturating_sub(1);
                self.collect(i);
                return;
            }
        }
    }

    fn collect(&mut self, slot: u32) {
        let row = self.edit(slot);
        if row.name != 0 || row.refs != 0 { return; }
        let frame = row.kind == FBO;
        let serial = row.serial;
        let texture = matches!(row.kind, TEX | SAMPLER);
        row.kind = 0;
        if texture {
            let root = self.book.setting(serial as u64).root;
            self.book.release(serial as u64);
            if root != 0 { self.drop_ref(root); }
        }
        if frame {
            for i in 1..=self.high {
                let a = self.edit(i);
                if a.kind == ATTACHMENT && a.first == serial {
                    a.kind = 0;
                    let image = a.last;
                    self.drop_ref(image);
                }
            }
        }
    }

    fn detach_bound(&mut self, draw: u32, read: u32, image: u32) {
        for i in 1..=self.high {
            let a = self.edit(i);
            if a.kind == ATTACHMENT && (a.first == draw || a.first == read) && a.last == image {
                a.kind = 0;
                self.drop_ref(image);
            }
        }
    }

    fn attached(&self, frame: u32, point: u32) -> u32 {
        for i in 1..=self.high {
            let a = self.row(i);
            if a.kind == ATTACHMENT && a.name == point && a.first == frame { return i; }
        }
        0
    }

    fn status(&self, frame: u32) -> i32 {
        if frame == 0 { return 0x8cd5; }
        let fbo = self.row(self.by_serial(FBO, frame));
        let mut width = 0;
        let mut height = 0;
        let mut differ = false;
        let mut colour = false;
        let mut depth = 0;
        let mut stencil = 0;
        let mut layered = false;
        let mut single = false;
        for i in 1..=self.high {
            let a = self.row(i);
            if a.kind != ATTACHMENT || a.first != frame { continue; }
            let bits = self.attachment_bits(a);
            let w = self.attachment_size(a, false);
            let h = self.attachment_size(a, true);
            let wanted = match a.name {
                DEPTH_POINT => { depth = i; 2 }
                STENCIL_POINT => { stencil = i; 4 }
                _ => { colour = true; 1 }
            };
            if bits & wanted == 0 || w == 0 || h == 0 { return 0x8cd6; }
            if a.target != 0x8d41 {
                let row = self.attachment_level(a);
                let f = self.book.setting(a.last as u64).internal(row);
                if f == 0x83f0 || (row.blocks != 0 && row.altered == 0 && f <= 0x83f3) {
                    return 0x8cd6;
                }
                if row.blocks != 0 || matches!(f, 0x83f1..=0x83f3 | 0x8c3d)
                    || a.target == VOLUME { return 0x8cdd; }
            }
            layered |= a.samples != 0;
            single |= a.samples == 0;
            if width == 0 {
                width = w;
                height = h;
            }
            differ |= width != w || height != h;
        }
        if width == 0 {
            return if fbo.detail != 0 && fbo.aux != 0 { 0x8cd5 } else { 0x8cd7 };
        }
        if fbo.first != 0 && self.attached(frame, fbo.first) == 0 { return 0x8cdb; }
        for &buffer in &fbo.draw_rest {
            if buffer != 0 && self.attached(frame, buffer) == 0 { return 0x8cdb; }
        }
        if colour && fbo.last != 0 && self.attached(frame, fbo.last) == 0 { return 0x8cdc; }
        if layered && single { return 0x8da8; }
        if differ { return 0x8cdd; }
        if depth != 0 && stencil != 0 {
            let d = self.row(depth);
            let s = self.row(stencil);
            if d.last != s.last || d.detail != s.detail || d.aux != s.aux { return 0x8cdd; }
        }
        0x8cd5
    }
}

impl Context {
    fn frame(&self, target: u32) -> Option<u32> {
        match target {
            0x8d40 | 0x8ca9 => Some(self.objects.draw.serial),
            0x8ca8 => Some(self.objects.read.serial),
            _ => None,
        }
    }
}

call!(glCheckFramebufferStatus(c, target: u32), false, {
    let Some(frame) = c.frame(target) else { return c.fail(INVALID_ENUM) };
    c.names().status(frame)
});
call!(glCheckNamedFramebufferStatus(c, name: u32, target: u32), false, {
    if c.frame(target).is_none() { return c.fail(INVALID_ENUM); }
    let names = c.names();
    let row = names.row(names.find(FBO, c.group, name));
    if name != 0 && row.target == 0 { return c.fail(INVALID_OPERATION); }
    names.status(row.serial)
});

unsafe fn attach_image(
    c: &mut Context, target: u32, point: u32, kind: u32, image: u32, name: u32,
    level: i32, layer: i32, layered: bool,
) -> i32 {
    let Some(frame) = c.frame(target) else { return c.fail(INVALID_ENUM) };
    attach_named(c, frame, point, kind, image, name, level, layer, layered)
}

unsafe fn attach_named(c: &mut Context, frame: u32, point: u32, kind: u32, image: u32,
    name: u32, level: i32, layer: i32, layered: bool) -> i32
{
    if !valid_point(point) || (kind == RBO && image != 0x8d41 && name != 0) {
        return c.fail(INVALID_ENUM);
    }
    if frame == 0 { return c.fail(INVALID_OPERATION); }
    let names = c.names();
    let slot = names.find(kind, c.group, name);
    let actual = names.row(slot).target;
    let serial = names.row(slot).serial;
    let mut face = 0;
    let array = matches!(actual, 0x8c18 | 0x8c1a | 0x9009 | 0x9102);
    if name != 0 {
        if actual == 0 { return c.fail(INVALID_OPERATION); }
        if kind == TEX {
            if image == 0 && !layered {
                if !array { return c.fail(INVALID_OPERATION); }
                if !(0..256).contains(&layer) { return c.fail(INVALID_VALUE); }
                face = layer as u32;
            } else if image != 0 {
                let wanted = if (0x8515..=0x851a).contains(&image) {
                    face = image - 0x8515;
                    0x8513
                } else { image };
                if !matches!(wanted, 0x0de0 | 0x0de1 | 0x8513 | 0x84f5 | 0x9100) {
                    return c.fail(if wanted == 0x806f { INVALID_OPERATION } else { INVALID_ENUM });
                }
                if wanted != actual { return c.fail(INVALID_OPERATION); }
            } else if matches!(actual, 0x806f | 0x8c2a) {
                return c.fail(INVALID_OPERATION);
            }
            let max = if matches!(actual, 0x84f5 | 0x9100) { 0 } else { 13 };
            if level < 0 || level > max { return c.fail(INVALID_VALUE); }
        }
    }
    let both = point == BOTH_POINTS;
    let first = if both { DEPTH_POINT } else { point };
    let mut new = (names.attached(frame, first) == 0) as u32;
    if both && names.attached(frame, STENCIL_POINT) == 0 { new += 1; }
    if name != 0 && !names.room(new) { return CAPACITY; }
    for k in 0..=both as u32 {
        let p = if k == 0 { first } else { STENCIL_POINT };
        let mut index = names.attached(frame, p);
        if index != 0 {
            let old = names.row(index).last;
            names.drop_ref(old);
        }
        if name == 0 {
            if index != 0 { names.edit(index).kind = 0; }
            continue;
        }
        if index == 0 { index = names.insert(ATTACHMENT, c.group, p, actual); }
        names.edit(slot).refs += 1;
        let a = names.edit(index);
        a.first = frame;
        a.last = serial;
        a.result = name as f64;
        a.target = if kind == RBO { 0x8d41 } else { actual };
        a.detail = level as u32;
        a.aux = face;
        a.samples = (layered && (array || actual == 0x8513)) as u32;
    }
    c.publish();
    0
}

call!(glFramebufferRenderbuffer(c, target: u32, point: u32, rb: u32, name: u32), false, {
    attach_image(c, target, point, RBO, rb, name, 0, 0, false)
});
macro_rules! frame_texture {
    ($entry:ident) => {
        call!($entry(c, target: u32, point: u32, image: u32, name: u32, level: i32), false, {
            attach_image(c, target, point, TEX, image, name, level, 0, false)
        });
    };
}
frame_texture!(glFramebufferTexture1D);
frame_texture!(glFramebufferTexture2D);
call!(glFramebufferTexture3D(c, target: u32, point: u32, image: u32, name: u32, level: i32,
    _slice: i32), false, {
    attach_image(c, target, point, TEX, image, name, level, 0, false)
});
listed!(glFramebufferTextureLayer(c, target: u32, point: u32, name: u32, level: i32,
    layer: i32), false, {
    attach_image(c, target, point, TEX, 0, name, level, layer, false)
});
call!(glFramebufferTexture(c, target: u32, point: u32, name: u32, level: i32), false, {
    attach_image(c, target, point, TEX, 0, name, level, 0, true)
});

call!(glGetFramebufferAttachmentParameteriv(c, target: u32, point: u32, q: u32,
    lo: u32, hi: u32, room: u32), false, {
    let Some(frame) = c.frame(target) else { return c.fail(INVALID_ENUM) };
    attachment_query(c, frame, point, q, lo, hi, room)
});

unsafe fn attachment_query(c: &mut Context, frame: u32, point: u32, q: u32,
    lo: u32, hi: u32, room: u32) -> i32
{
    if frame == 0 { return window_attachment(c, point, q, address(lo, hi), room); }
    if !valid_point(point) { return c.fail(INVALID_ENUM); }
    let names = c.names();
    let key = if point == BOTH_POINTS { DEPTH_POINT } else { point };
    let a = names.row(names.attached(frame, key));
    let texture = a.kind != 0 && a.target != 0x8d41;
    let value = match q {
        0x8cd0 => if texture { 0x1702 } else { a.target },
        0x8cd1 => a.result as u32,
        0x8cd2 if texture => a.detail,
        0x8cd3 if texture => if a.target == 0x8513 { 0x8515 + a.aux } else { 0 },
        0x8cd4 if texture => if a.target == 0x8513 { 0 } else { a.aux },
        0x8da7 if texture => a.samples,
        0x8210..=0x8217 if a.kind != 0 => {
            let bits = if names.attachment_size(a, false) > 0
                && names.attachment_size(a, true) > 0
            {
                names.attachment_bits(a)
            } else { 0 };
            match q {
                0x8210 => 0x2601,
                0x8211 => 0x8c17,
                0x8216 => if bits & 2 != 0 { 24 } else { 0 },
                0x8217 => if bits & 4 != 0 { 8 } else { 0 },
                _ => if bits == 1 { 8 } else { 0 },
            }
        }
        _ => return c.fail(INVALID_ENUM),
    };
    single(c, INT, address(lo, hi), room, value as f64)
}

unsafe fn storage(c: &mut Context, target: u32, samples: i32, format: u32,
    width: i32, height: i32) -> i32
{
    if target != 0x8d41 { return c.fail(INVALID_ENUM); }
    let serial = c.objects.render.serial;
    render_storage(c, serial, samples, format, width, height)
}

unsafe fn render_storage(c: &mut Context, serial: u32, samples: i32, format: u32,
    width: i32, height: i32) -> i32
{
    if render_bits(format) == 0 { return c.fail(INVALID_ENUM); }
    if !(0..=8192).contains(&width) || !(0..=8192).contains(&height)
        || !(0..=4).contains(&samples)
    {
        return c.fail(INVALID_VALUE);
    }
    let names = c.names();
    let slot = names.by_serial(RBO, serial);
    if slot == 0 { return c.fail(INVALID_OPERATION); }
    let row = names.edit(slot);
    if row.layers == u32::MAX { return CAPACITY; }
    row.first = width as u32;
    row.last = height as u32;
    row.detail = format;
    row.layers += 1;
    row.samples = samples as u32;
    0
}

call!(glRenderbufferStorage(c, target: u32, format: u32, w: i32, h: i32), false, {
    storage(c, target, 0, format, w, h)
});
call!(glRenderbufferStorageMultisample(c, target: u32, samples: i32, format: u32,
    w: i32, h: i32), false, {
    storage(c, target, samples, format, w, h)
});
call!(glGetRenderbufferParameteriv(c, target: u32, q: u32, lo: u32, hi: u32, room: u32),
    false, {
        if target != 0x8d41 { return c.fail(INVALID_ENUM); }
        let serial = c.objects.render.serial;
        render_query(c, serial, q, lo, hi, room)
    });

unsafe fn render_query(c: &mut Context, serial: u32, q: u32,
    lo: u32, hi: u32, room: u32) -> i32
{
        let names = c.names();
        let slot = names.by_serial(RBO, serial);
        if slot == 0 { return c.fail(INVALID_OPERATION); }
        let row = names.row(slot);
        let bits = if row.first > 0 { render_bits(row.detail) } else { 0 };
        let value = match q {
            0x8d42 => row.first,
            0x8d43 => row.last,
            0x8d44 => row.detail,
            0x8cab => row.samples,
            0x8d50..=0x8d53 => if bits == 1 { 8 } else { 0 },
            0x8d54 => if bits & 2 != 0 { 24 } else { 0 },
            0x8d55 => if bits & 4 != 0 { 8 } else { 0 },
            _ => return c.fail(INVALID_ENUM),
        };
        single(c, INT, address(lo, hi), room, value as f64)
}

unsafe fn select_buffer(c: &mut Context, draw: bool, mode: u32) -> i32 {
    let serial = if draw { c.objects.draw.serial } else { c.objects.read.serial };
    select_named(c, serial, draw, mode)
}

unsafe fn select_named(c: &mut Context, serial: u32, draw: bool, mode: u32) -> i32 {
    if serial == 0 {
        if mode != 0 && !(0x400..=0x409).contains(&mode) { return c.fail(INVALID_ENUM); }
        if (matches!(mode, 0x402 | 0x405) && c.double == 0)
            || matches!(mode, 0x401 | 0x403 | 0x407 | 0x409)
        {
            return c.fail(INVALID_OPERATION);
        }
        if draw {
            c.objects.window_draw = mode;
            c.objects.window_rest.fill(0);
            c.publish();
        } else {
            c.server.read_buffer = mode;
        }
    } else {
        if mode != 0 && !colour_point(mode) {
            return c.fail(if draw && !matches!(mode, 0x404 | 0x405) {
                INVALID_ENUM
            } else { INVALID_OPERATION });
        }
        let names = c.names();
        let slot = names.by_serial(FBO, serial);
        if slot == 0 { return BAD_CONTEXT; }
        if draw {
            names.edit(slot).first = mode;
            names.edit(slot).draw_rest.fill(0);
        } else {
            names.edit(slot).last = mode;
        }
        c.publish();
    }
    0
}

listed!(glDrawBuffer(c, mode: u32), false, { select_buffer(c, true, mode) });
listed!(glReadBuffer(c, mode: u32), false, { select_buffer(c, false, mode) });

// The three attributes without a conventional alias occupy private records.
fn generic_slot(index: u32) -> usize {
    alias(index).unwrap_or(match index { 1 => 16, 6 => 17, _ => 18 }) as usize
}

fn generic_type(kind: u32, class: u32) -> bool {
    match class {
        1 => matches!(kind, I8..=U32),
        2 => kind == F64,
        _ => matches!(kind, I8..=F32 | F64 | HALF | 0x140c | PACKED_I | PACKED_U),
    }
}

impl Pointers {
    fn resync(&mut self, binding: u32) {
        let Some(point) = self.points.get(binding as usize) else { return };
        for (i, place) in self.points.iter().enumerate() {
            if place.binding != binding { continue; }
            let Some(p) = self.slots.get_mut(generic_slot(i as u32)) else { continue };
            if place.via == 0 {
                p.literal = 0;
            } else {
                p.at = point.offset.saturating_add(u64::from(place.relative));
                p.buffer = point.buffer;
                p.literal = point.stride + 1;
                p.divisor = point.divisor;
            }
        }
    }

    fn restore_points(&mut self) {
        for i in 0..16 { self.resync(i); }
    }

    fn from_pointer(&mut self, index: u32) {
        let Some(point) = self.points.get_mut(index as usize) else { return };
        let Some(p) = self.slots.get_mut(generic_slot(index)) else { return };
        p.literal = 0;
        p.divisor = point.divisor;
        point.binding = index;
        point.relative = 0;
        point.via = 0;
        point.offset = p.at;
        point.buffer = p.buffer;
        point.stride = if p.stride == 0 { p.bytes() } else { p.stride };
        self.resync(index);
    }
}

fn vertex_format(
    c: &mut Context, index: u32, size: u32, kind: u32, norm: u32, class: u32,
    relative: u32, pointer: bool, at: u64, stride: i32,
) -> i32 {
    if index >= 16 || !(1..=4).contains(&size) || relative > 2047 || stride < 0 {
        return c.fail(INVALID_VALUE);
    }
    if !generic_type(kind, class) { return c.fail(INVALID_ENUM); }
    if !packed_size(POSITION, size, kind) { return c.fail(INVALID_OPERATION); }
    if at > c.pointer_limit() { return BAD_OUTPUT; }
    let a = &mut c.immediate.arrays;
    let Some(p) = a.slots.get_mut(generic_slot(index)) else { return BAD_CONTEXT };
    p.kind = kind;
    p.size = size;
    p.flags = 8 | boolean_byte(norm) | if pointer && class == 2 { 0 } else { class << 1 };
    if pointer {
        p.stride = stride as u32;
        p.buffer = c.client.array;
        p.at = at;
        a.from_pointer(index);
    } else {
        let place = &mut a.points[(index & 15) as usize];
        place.relative = relative;
        place.via = 1;
        let binding = place.binding;
        a.resync(binding);
    }
    0
}

call!(glVertexAttribPointerARB(c, index: u32, size: u32, kind: u32, norm: u32, stride: i32,
    lo: u32, hi: u32), false, {
    vertex_format(c, index, size, kind, norm, 0, 0, true, address(lo, hi), stride)
});
call!(glVertexAttribFormat(c, index: u32, size: u32, kind: u32, norm: u32, relative: u32),
    false, {
    vertex_format(c, index, size, kind, norm, 0, relative, false, 0, 0)
});

macro_rules! typed_pointer {
    ($pointer:ident, $format:ident, $class:expr) => {
        call!($pointer(c, index: u32, size: u32, kind: u32, stride: i32, lo: u32, hi: u32),
            false, {
            vertex_format(c, index, size, kind, 0, $class, 0, true, address(lo, hi), stride)
        });
        call!($format(c, index: u32, size: u32, kind: u32, relative: u32), false, {
            vertex_format(c, index, size, kind, 0, $class, relative, false, 0, 0)
        });
    };
}

typed_pointer!(glVertexAttribIPointer, glVertexAttribIFormat, 1);
typed_pointer!(glVertexAttribLPointer, glVertexAttribLFormat, 2);

fn enable_generic(c: &mut Context, index: u32, on: bool) -> i32 {
    if index >= 16 { return c.fail(INVALID_VALUE); }
    let (bits, shift) = match alias(index) {
        Some(i) if i >= TEX_COORD => (&mut c.client.coordinates, i - TEX_COORD),
        Some(i) => (&mut c.client.arrays, i),
        None => (&mut c.immediate.arrays.generic_enabled, index),
    };
    *bits = (*bits & !(1 << shift)) | ((on as u32) << shift);
    0
}

call!(glEnableVertexAttribArrayARB(c, index: u32), false, { enable_generic(c, index, true) });
call!(glDisableVertexAttribArrayARB(c, index: u32), false, { enable_generic(c, index, false) });

listed!(glVertexAttribDivisor(c, index: u32, divisor: u32), false, {
    let a = &mut c.immediate.arrays;
    let Some(place) = a.points.get_mut(index as usize) else { return c.fail(INVALID_VALUE) };
    place.binding = index;
    place.divisor = divisor;
    if let Some(p) = a.slots.get_mut(generic_slot(index)) { p.divisor = divisor; }
    a.resync(index);
    0
});

call!(glVertexAttribBinding(c, index: u32, binding: u32), false, {
    if binding >= 16 { return c.fail(INVALID_VALUE); }
    let a = &mut c.immediate.arrays;
    let Some(place) = a.points.get_mut(index as usize) else { return c.fail(INVALID_VALUE) };
    place.binding = binding;
    place.via = 1;
    a.resync(binding);
    0
});

call!(glVertexBindingDivisor(c, index: u32, divisor: u32), false, {
    let a = &mut c.immediate.arrays;
    let Some(point) = a.points.get_mut(index as usize) else { return c.fail(INVALID_VALUE) };
    point.divisor = divisor;
    if point.binding == index { point.via = 1; }
    a.resync(index);
    0
});

unsafe fn bind_vertex(c: &mut Context, index: u32, name: u32, offset: u64, stride: u32) -> i32 {
    if index >= 16 || offset > c.offset_limit() as u64 || stride > 2048 {
        return c.fail(INVALID_VALUE);
    }
    let slot = realize(c, BUFFER, name, 1, false);
    if slot <= 0 && name != 0 { return slot; }
    let a = &mut c.immediate.arrays;
    let point = &mut a.points[(index & 15) as usize];
    point.buffer = name;
    point.offset = offset;
    point.stride = stride;
    if point.binding == index { point.via = 1; }
    a.resync(index);
    0
}

call!(glBindVertexBuffer(c, index: u32, name: u32, lo: u32, hi: u32, stride: u32), false, {
    bind_vertex(c, index, name, address(lo, hi), stride)
});

call!(glBindVertexBuffers(c, first: u32, count: u32, lo: u32, hi: u32, room: u32), false, {
    if first > 16 || count > 16 - first { return c.fail(INVALID_OPERATION); }
    let at = address(lo, hi);
    if at != 0 && !name_span(c, at, room, count, 16) { return BAD_OUTPUT; }
    for k in 0..count {
        if at == 0 {
            bind_vertex(c, first + k, 0, 0, 16);
        } else {
            let row = at + u64::from(k * 16);
            bind_vertex(c, first + k, read_unaligned(row as *const u32),
                read_unaligned((row + 4) as *const u64), read_unaligned((row + 12) as *const u32));
        }
    }
    0
});

unsafe fn window_attachment(c: &mut Context, point: u32, q: u32, at: u64, room: u32) -> i32 {
    let present = match point {
        0x400 => true,
        0x402 => c.double != 0,
        0x401 | 0x403 | 0x1802 => false,
        0x1801 => c.depth_bits > 0,
        _ => return c.fail(INVALID_ENUM),
    };
    let value = match q {
        0x8cd0 => if present { 0x8218 } else { 0 },
        0x8cd1 if !present => 0,
        _ if !present => return c.fail(INVALID_OPERATION),
        0x8210 => 0x2601,
        0x8211 => 0x8c17,
        0x8212..=0x8215 => if point == 0x1801 { 0 } else { 8 },
        0x8216 => if point == 0x1801 { c.depth_bits } else { 0 },
        0x8217 => 0,
        _ => return c.fail(INVALID_ENUM),
    };
    single(c, INT, at, room, value as f64)
}

unsafe fn frame_parameter(
    c: &mut Context, target: u32, named: bool, q: u32, set: bool, value: u32, at: u64, room: u32,
) -> i32 {
    let own = matches!(q, 0x0c32 | 0x0c33 | 0x80a8 | 0x80a9 | 0x8b9a | 0x8b9b);
    if !(0x9310..=0x9314).contains(&q) && (set || !own) { return c.fail(INVALID_ENUM); }
    let names = c.names();
    let slot = if named {
        let index = names.find(FBO, c.group, target);
        if target != 0 && names.row(index).target == 0 { return c.fail(INVALID_OPERATION); }
        index
    } else {
        let Some(frame) = c.frame(target) else { return c.fail(INVALID_ENUM) };
        let index = names.by_serial(FBO, frame);
        if frame != 0 && index == 0 { return BAD_CONTEXT; }
        index
    };
    if own {
        let result = match q {
            0x0c32 if slot == 0 => c.double,
            0x8b9a => U8,
            0x8b9b => 0x1908,
            _ => 0,
        };
        return single(c, INT, at, room, result as f64);
    }
    if slot == 0 { return c.fail(INVALID_OPERATION); }
    let row = names.edit(slot);
    let (field, limit) = match q {
        0x9310 => (&mut row.detail, 8192),
        0x9311 => (&mut row.aux, 8192),
        0x9312 => (&mut row.layers, 256),
        0x9313 => (&mut row.samples, 4),
        _ => (&mut row.fixed, u32::MAX),
    };
    if !set { return single(c, INT, at, room, *field as f64); }
    if value > limit { return c.fail(INVALID_VALUE); }
    *field = if q == 0x9314 { (value != 0) as u32 } else { value };
    0
}

macro_rules! frame_parameters {
    ($setter:ident, $getter:ident, $named:expr) => {
        call!($setter(c, target: u32, q: u32, value: u32), false, {
            frame_parameter(c, target, $named, q, true, value, 0, 0)
        });
        call!($getter(c, target: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
            frame_parameter(c, target, $named, q, false, 0, address(lo, hi), room)
        });
    };
}

frame_parameters!(glFramebufferParameteri, glGetFramebufferParameteriv, false);
frame_parameters!(glNamedFramebufferParameteri, glGetNamedFramebufferParameteriv, true);

unsafe fn draw_targets(c: &mut Context, n: u32, a: u32, b: u32, d: u32, e: u32) -> i32 {
    if c.primitive != 0 { return c.fail(INVALID_OPERATION); }
    recorded!(c, DrawTargets, (n, a, b, d, e), set_targets(c, n, a, b, d, e))
}

unsafe fn set_targets(c: &mut Context, n: u32, a: u32, b: u32, d: u32, e: u32) -> i32 {
    let serial = c.objects.draw.serial;
    named_targets(c, serial, n, a, b, d, e)
}

unsafe fn named_targets(c: &mut Context, serial: u32, n: u32,
    a: u32, b: u32, d: u32, e: u32) -> i32
{
    if n > 4 { return c.fail(INVALID_VALUE); }
    let mut invalid = false;
    for i in 0..n {
        let v = match i { 0 => a, 1 => b, 2 => d, _ => e };
        if v == 0 { continue; }
        invalid |= (i >= 1 && v == a) || (i >= 2 && v == b) || (i == 3 && v == d);
        if serial == 0 {
            if !matches!(v, 0x400..=0x403 | 0x409) { return c.fail(INVALID_ENUM); }
            invalid |= matches!(v, 0x401 | 0x403 | 0x409) || (v == 0x402 && c.double == 0);
        } else if matches!(v, 0x404 | 0x405) {
            invalid = true;
        } else if !colour_point(v) {
            return c.fail(INVALID_ENUM);
        }
    }
    if invalid {
        c.fail(INVALID_OPERATION)
    } else {
        if serial == 0 {
            c.objects.window_draw = a;
            c.objects.window_rest = [b, d, e];
        } else {
            let names = c.names();
            let slot = names.by_serial(FBO, serial);
            if slot == 0 { return BAD_CONTEXT; }
            let row = names.edit(slot);
            row.first = a;
            row.draw_rest = [b, d, e];
        }
        c.publish();
        0
    }
}

call!(glDrawBuffers(c, count: i32, lo: u32, hi: u32, room: u32), false, {
    let n = count.max(0) as u32;
    let at = address(lo, hi);
    if n > 4 { return draw_targets(c, n, 0, 0, 0, 0); }
    if !name_span(c, at, room, n, 4) { return BAD_OUTPUT; }
    let read = |i: u32| if i < n {
        read_unaligned((at as *const u32).add(i as usize))
    } else { 0 };
    draw_targets(c, n, read(0), read(1), read(2), read(3))
});

unsafe fn named_index(
    c: &mut Context, name: u32, index: u32, q: u32, wide: bool, at: u64, room: u32,
) -> i32 {
    if if wide { q != 0x82d7 } else {
        !matches!(q, 0x8622..=0x8625 | 0x886a | 0x88fd | 0x88fe | 0x874e | 0x82d5)
    } {
        return c.fail(INVALID_ENUM);
    }
    let names = c.names();
    if name != 0 && names.row(names.find(VAO, c.id, name)).target == 0 {
        return c.fail(INVALID_OPERATION);
    }
    if index >= 16 { return c.fail(INVALID_VALUE); }
    let (a, enabled, coords) = if name == c.objects.vao {
        (&c.immediate.arrays, c.client.arrays, c.client.coordinates)
    } else {
        let v = if name == 0 {
            &c.objects.default_array
        } else {
            let Some(v) = c.vaos().iter().find(|v| v.owner == c.id && v.name == name)
                else { return BAD_CONTEXT };
            v
        };
        (&v.pointers, v.arrays, v.coordinates)
    };
    if !a.valid(c.pointer_limit()) { return BAD_CONTEXT; }
    if wide {
        let offset = a.points[(index & 15) as usize].offset;
        return binding_offset(c, offset, LONG, at, room);
    }
    let Some(value) = a.query(enabled, coords, index, q) else { return BAD_CONTEXT };
    single(c, INT, at, room, value as f64)
}

macro_rules! named_index_get {
    ($entry:ident, $wide:expr) => {
        call!($entry(c, name: u32, index: u32, q: u32, lo: u32, hi: u32, room: u32),
            false, { named_index(c, name, index, q, $wide, address(lo, hi), room) });
    };
}

named_index_get!(glGetVertexArrayIndexediv, false);
named_index_get!(glGetVertexArrayIndexed64iv, true);

call!(glLockArraysEXT(c, first: i32, count: i32), false, {
    if first < 0 || count <= 0 { return c.fail(INVALID_VALUE); }
    if c.client.lock_count != 0 { return c.fail(INVALID_OPERATION); }
    let Some(epoch) = c.objects.lock_epoch.checked_add(1) else { return CAPACITY };
    c.objects.lock_epoch = epoch;
    c.client.lock_epoch = epoch;
    c.client.lock_first = first;
    c.client.lock_count = count;
    0
});
call!(glUnlockArraysEXT(c), false, {
    if c.client.lock_count == 0 { return c.fail(INVALID_OPERATION); }
    c.client.lock_first = 0;
    c.client.lock_count = 0;
    c.client.lock_epoch = 0;
    0
});

// The placement owner supplies a tail after the directory once. Even old calls that
// know nothing of images must refuse any grant reaching into it.
#[no_mangle]
pub unsafe extern "C" fn startPixels(root: u32, bytes: i32, capacity: i32) -> i32 {
    if capacity < 0 || bytes != directoryBytes() as i32
        || root as u64 * 4 + bytes as u64 + capacity as u64 > memory_bytes()
    {
        return BAD_CONTEXT;
    }
    let status = start(root, bytes);
    if status != 0 { return status; }
    let dir = &mut *((root as usize * 4) as *mut Directory);
    dir.pixel_bytes = capacity as u32;
    dir.pixel_check = !dir.pixel_bytes;
    0
}

const NEED_PIXELS: i32 = -16;
const IMAGES: usize = 2048;
const SETTINGS: usize = 512;
const MAP_SETS: usize = 16;
const BUFFER_KEY: u32 = u32::MAX;
const CUBE: u32 = 0x8513;
const VOLUME: u32 = 0x806f;
const ROWS: u32 = 0x8c18;
const CUBES: u32 = 0x9009;
const RECTANGLE: u32 = 0x84f5;
const TEX_BUFFER: u32 = 0x8c2a;
const RED: u32 = 0x1903;
const ALPHA: u32 = 0x1906;
const RGB: u32 = 0x1907;
const RGBA: u32 = 0x1908;
const RG: u32 = 0x8227;
const BGR: u32 = 0x80e0;
const BGRA: u32 = 0x80e1;
const LUMINANCE: u32 = 0x1909;
const LA: u32 = 0x190a;
const INTENSITY: u32 = 0x8049;
const Z_COMPONENT: u32 = 0x1902;
const STENCIL_INDEX: u32 = 0x1901;
const Z_STENCIL: u32 = 0x84f9;

#[repr(C)]
struct MapSet {
    owner: u32,
    count: [u32; 10],
    values: [[f64; 256]; 10],
}

// Rows in ascending byte order. A held incarnation loses its owner on replacement
// but keeps its address, token and contents until the last reader releases it.
#[repr(C)]
struct Image {
    owner: u64,
    key: u32,
    target: u32,
    internal: u32,
    border: u32,
    w: u32,
    h: u32,
    d: u32,
    offset: u32,
    length: u32,
    token: u32,
    held: u32,
    device: u32,
    blocks: u32,
    queued: u32,
    altered: u32,
}

#[repr(C)]
struct Sampling {
    owner: u64,
    mask: u32,
    immutable: u32,
    value: [f64; 24],
    buffer: u32,
    internal: u32,
    offset: u32,
    size: u32,
    root: u32,
    view: u32,
    format: u32,
    first: u32,
    levels: u32,
    layer: u32,
    layers: u32,
    samples: u32,
    variable: u32,
}

#[repr(C)]
struct ImageBook {
    count: u32,
    issued: u32,
    images: [Image; IMAGES],
    settings: [Sampling; SETTINGS],
}

fn face_of(target: u32) -> u32 {
    if (0x8515..=0x851a).contains(&target) { target - 0x8515 } else { 0 }
}

fn texture_target(target: u32) -> u32 {
    if (0x8515..=0x851a).contains(&target) { return CUBE; }
    match target {
        0x8063 => 0xde0, 0x8064 => 0xde1, 0x8070 => VOLUME, 0x84f7 => RECTANGLE,
        0x851b => CUBE, 0x8c19 | 0x8c1b => target - 1, 0x900b => CUBES,
        _ => target,
    }
}

fn proxy(target: u32) -> bool {
    texture_target(target) != target && !(0x8515..=0x851a).contains(&target)
}

fn dimensions(target: u32) -> u32 {
    match texture_target(target) {
        0xde0 => 1,
        0xde1 | ROWS | RECTANGLE | CUBE => 2,
        VOLUME | 0x8c1a | CUBES => 3,
        _ => 0,
    }
}

fn image_key(target: u32, level: u32) -> u32 {
    if level >= 32 { return BUFFER_KEY - 1; }
    (face_of(target) << 5) | level
}

impl Context {
    fn pixel_base(&self) -> u64 { self.root as u64 * 4 + directoryBytes() as u64 }

    unsafe fn capacity(&self) -> u32 {
        (*((self.root as usize * 4) as *const Directory)).pixel_bytes
    }

    fn texture_name(&self, target: u32) -> u32 {
        let slot = texture_slot(texture_target(target));
        self.server.textures[(self.server.active & 15) as usize].get(slot).copied().unwrap_or(0)
    }

    // Only named textures are shared. Object zero is common to the units of
    // this context, and each proxy has its own level table.
    unsafe fn texture_id(&self, target: u32) -> u64 {
        let name = self.texture_name(target);
        if name == 0 || proxy(target) {
            let tag = if proxy(target) { target } else { texture_target(target) };
            return address(self.id, tag);
        }
        let names = self.catalog();
        let row = names.row(names.find(TEX, self.group, name));
        if row.target != texture_target(target) { return 0; }
        row.serial as u64
    }

    unsafe fn buffer_id(&self, target: u32) -> u64 {
        let name = match buffer_slot(target) {
            0 => self.client.array,
            1 => self.client.element,
            15 => return 0,
            slot => self.objects.buffers[slot % 15],
        };
        let names = self.catalog();
        let row = names.row(names.find(BUFFER, self.group, name));
        if row.target == 0 { 0 } else { row.serial as u64 }
    }
}

impl ImageBook {
    fn active(&self) -> &[Image] {
        &self.images[1..1 + self.count.min(IMAGES as u32 - 1) as usize]
    }

    fn valid(&self, capacity: u32) -> bool {
        let none = &self.images[0];
        let defaults = &self.settings[0];
        if none.queued | none.altered != 0 || self.count >= IMAGES as u32
            || self.issued > i32::MAX as u32
            || none.blocks != 0 || !defaults.plain() || none.owner != 0 || none.key != 0
            || none.target != 0 || none.internal != 0 || defaults.samples | defaults.variable != 0
            || none.token != 0 || none.length != 0 || none.offset != 0 || none.device != 0
            || none.w != 0 || none.h != 0 || none.d != 0 || none.border != 0 || none.held != 0
            || defaults.owner != 0 || defaults.mask != 0 || defaults.immutable != 0
            || defaults.buffer != 0 || defaults.internal != 0 || defaults.offset != 0
            || defaults.size != 0
        {
            return false;
        }
        for s in &self.settings[1..] {
            if s.owner == 0 { continue; }
            if s.samples > 4 || s.variable > 1 || s.immutable > 14
                || s.mask >> 24 != 0 || !self.valid_view(s)
            {
                return false;
            }
        }
        let mut end = 0;
        for row in self.active() {
            if row.token == 0 || row.token > self.issued || row.offset < end
                || row.offset > capacity || row.length > capacity - row.offset
                || row.device > 1 || (row.owner == 0 && row.held == 0)
                || row.queued > row.held || row.held > i32::MAX as u32
                || row.altered > 1 || (row.altered != 0 && !matches!(row.internal, 0x83f0..=0x83f3))
                || (row.device != 0 && row.held != 0)
            {
                return false;
            }
            if row.key == BUFFER_KEY {
                if row.blocks | row.target | row.internal | row.border | row.w | row.h | row.d != 0
                    || row.owner >> 32 != 0
                {
                    return false;
                }
            } else {
                let target = texture_target(row.target);
                let tag = row.owner >> 32;
                if (dimensions(target) == 0 && !multi(target))
                    || row.key >= 192 || row.key % 32 > 26
                    || (target != CUBE && row.key >= 32) || row.border > 1
                    || (dimensions(target) < 3 && target != MS_ARRAY && row.d != 1)
                    || (target == 0xde0 && row.h != 1)
                    || (row.target != target && !proxy(row.target))
                    || (tag != 0 && tag != row.target as u64)
                    || (proxy(row.target) && tag == 0)
                    || !fits_image(target, row.w, row.h, row.d) || model_type(row.internal) == 0
                    || (multi(target) && (row.key != 0 || row.border != 0))
                    || (row.blocks != 0 && (block_bytes(row.internal) != row.blocks
                        || row.border != 0 || (!block_target(target) && target != RECTANGLE)))
                    || row.length as u64 != stored_bytes(row.target, row.internal,
                        row.w, row.h, row.d, row.blocks)
                {
                    return false;
                }
            }
            end = row.offset + row.length;
        }
        true
    }

    fn index(&self, owner: u64, key: u32) -> usize {
        if owner == 0 { return 0; }
        self.active().iter().position(|v| v.owner == owner && v.key == key).map_or(0, |i| i + 1)
    }

    fn image(&self, owner: u64, key: u32) -> &Image {
        &self.images[self.index(owner, key) & (IMAGES - 1)]
    }

    fn setting(&self, owner: u64) -> &Sampling {
        self.settings.iter().find(|s| s.owner == owner).unwrap_or(&self.settings[0])
    }

    fn configure(&mut self, owner: u64) -> Option<&mut Sampling> {
        if owner == 0 { return None; }
        let rows = &mut self.settings[1..];
        let index = rows.iter().position(|v| v.owner == owner)
            .or_else(|| rows.iter().position(|v| v.owner == 0))?;
        let row = rows.get_mut(index)?;
        if row.owner == 0 {
            unsafe { write_bytes(row as *mut Sampling, 0, 1); }
            row.owner = owner;
        }
        Some(row)
    }

    // Plan the entire command, including all faces and all derived levels, before
    // replacing even one row. A refusal leaves the free space untouched too.
    #[inline(always)]
    fn reserve(&self, capacity: u32, bytes: u64, rows: u32) -> Option<u32> {
        if bytes > capacity as u64 || rows >= IMAGES as u32 - self.count
            || rows > i32::MAX as u32 - self.issued
        {
            return None;
        }
        let mut at = 0;
        for row in self.active() {
            if row.offset - at >= bytes as u32 { break; }
            at = row.offset + row.length;
        }
        (bytes as u32 <= capacity - at).then_some(at)
    }

    fn retire(&mut self, i: usize) {
        if i == 0 || i > self.count as usize { return; }
        let row = &mut self.images[i & (IMAGES - 1)];
        row.owner = 0;
        if row.held != 0 { return; }
        unsafe {
            let here = self.images.as_mut_ptr().add(i);
            core::ptr::copy(here.add(1), here, self.count as usize - i);
        }
        self.count -= 1;
    }

    fn erase(&mut self, owner: u64) {
        for i in (1..=self.count as usize).rev() {
            if self.images[i & (IMAGES - 1)].owner == owner { self.retire(i); }
        }
    }

    fn release(&mut self, owner: u64) {
        self.erase(owner);
        for setting in &mut self.settings[1..] {
            if setting.owner == owner { setting.owner = 0; }
        }
    }

    fn release_local(&mut self, id: u32) {
        for i in (1..=self.count as usize).rev() {
            let owner = self.images[i & (IMAGES - 1)].owner;
            if owner >> 32 != 0 && owner as u32 == id { self.retire(i); }
        }
        for setting in &mut self.settings[1..] {
            if setting.owner >> 32 != 0 && setting.owner as u32 == id { setting.owner = 0; }
        }
    }

    // Called only for a reserved range. Zero-sized rows sort ahead of nonempty
    // rows at the same address.
    fn define(&mut self, owner: u64, key: u32, target: u32, internal: u32, border: u32,
        w: u32, h: u32, d: u32, offset: u32, length: u32)
    {
        self.retire(self.index(owner, key));
        let mut i = 1;
        for old in self.active() {
            if old.offset > offset || (old.offset == offset && old.length != 0) { break; }
            i += 1;
        }
        unsafe {
            let here = self.images.as_mut_ptr().add(i);
            core::ptr::copy(here, here.add(1), self.count as usize + 1 - i);
        }
        self.count += 1;
        self.issued += 1;
        let row = &mut self.images[i & (IMAGES - 1)];
        row.owner = owner;
        row.key = key;
        row.target = target;
        row.internal = internal;
        row.border = border;
        row.w = w;
        row.h = h;
        row.d = d;
        row.offset = offset;
        row.length = length;
        row.token = self.issued;
        row.held = 0;
        row.device = 0;
        row.blocks = 0;
        row.queued = 0;
        row.altered = 0;
    }
}

impl Names {
    fn attachment_level(&self, a: &Object) -> &Image {
        let key = if a.target == CUBE { (a.aux << 5) | a.detail } else { a.detail };
        self.book.source(a.last as u64, key)
    }

    fn attachment_size(&self, a: &Object, height: bool) -> u32 {
        if a.target == 0x8d41 {
            let rb = self.row(self.by_serial(RBO, a.last));
            if height { rb.last } else { rb.first }
        } else {
            let level = self.attachment_level(a);
            if height { self.book.setting(a.last as u64).height(level) } else { level.w }
        }
    }

    fn attachment_bits(&self, a: &Object) -> u32 {
        if a.target == 0x8d41 { return render_bits(self.row(self.by_serial(RBO, a.last)).detail); }
        let image = self.attachment_level(a);
        if image.token == 0 { return 0; }
        match model_format(self.book.setting(a.last as u64).internal(image)) {
            Z_COMPONENT => 2, STENCIL_INDEX => 4, Z_STENCIL => 6, _ => 1,
        }
    }
}

macro_rules! pixels {
    ($name:ident($c:ident $(, $arg:ident: $ty:ty)*), $legacy:expr, $body:block) => {
        call!($name($c $(, $arg: $ty)*), $legacy, {
            if !$c.catalog().book.valid($c.capacity()) || !$c.client.valid_store() {
                return BAD_CONTEXT;
            }
            $body
        });
    };
}

// One codec for client pixels and model texels. Legacy colour levels keep
// RGBA8 even for RGB16 and RGB10_A2. A buffer texture instead uses its native width.
fn legacy_base(f: u32) -> u32 {
    match f {
        1 | LUMINANCE | 0x803f..=0x8042 | 0x84ea | 0x8c46..=0x8c47 => LUMINANCE,
        2 | LA | 0x8043..=0x8048 | 0x84eb | 0x8c44..=0x8c45 => LA,
        3 | RGB | 0x2a10 | 0x804f..=0x8054 | 0x83f0 | 0x84ed => RGB,
        4 | RGBA | 0x8055..=0x805b | 0x83f1..=0x83f3 | 0x84ee => RGBA,
        ALPHA | 0x803b..=0x803e | 0x84e9 => ALPHA,
        INTENSITY..=0x804d | 0x84ec => INTENSITY,
        _ => 0,
    }
}

fn legacy_level(target: u32, internal: u32) -> bool {
    legacy_base(internal) != 0 && dimensions(target) != 3 && texture_target(target) != ROWS
}

fn legacy_layout(format: u32, ty: u32) -> bool {
    matches!(format, 0x1900..=0x190a | BGR | BGRA)
        && matches!(ty, I8..=F32 | 0x1a00 | 0x8032..=0x8036 | 0x8363..=0x8368)
}

fn channels(format: u32) -> u32 {
    match colour_format(format) {
        STENCIL_INDEX..=ALPHA => 1,
        LUMINANCE => 1,
        RG | LA | Z_STENCIL => 2,
        RGB | BGR => 3,
        RGBA | BGRA => 4,
        _ => 0,
    }
}

fn colour_format(format: u32) -> u32 {
    match format {
        0x8d94..=0x8d96 => RED + (format - 0x8d94),
        0x8228 => RG,
        0x8d98..=0x8d99 => RGB + (format - 0x8d98),
        0x8d9a..=0x8d9b => BGR + (format - 0x8d9a),
        _ => format,
    }
}

fn model_format(f: u32) -> u32 {
    match f {
        0x8dbb | 0x8dbc => RED,
        0x8dbd | 0x8dbe => RG,
        0x8225 | 0x8229..=0x822a | 0x822d..=0x822e | 0x8f94 | 0x8f98 => RED,
        0x8226 | 0x822b..=0x822c | 0x822f..=0x8230 | 0x8f95 | 0x8f99 => RG,
        0x8231..=0x8236 => 0x8d94,
        0x8237..=0x823c => 0x8228,
        0x8d71 | 0x8d77 | 0x8d7d | 0x8d83 | 0x8d89 | 0x8d8f => 0x8d98,
        0x8d70 | 0x8d76 | 0x8d7c | 0x8d82 | 0x8d88 | 0x8d8e | 0x906f => 0x8d99,
        0x8815 | 0x881b | 0x8f96 | 0x8f9a | 0x8c40 | 0x8c41 | 0x8c3a | 0x8c3d => RGB,
        Z_COMPONENT | 0x81a5..=0x81a7 | 0x8cac => Z_COMPONENT,
        Z_STENCIL | 0x88f0 | 0x8cad => Z_STENCIL,
        0x8d48 => STENCIL_INDEX,
        _ => RGBA,
    }
}

const Z24: u32 = 0x10000;
const Z24S8: u32 = 0x10001;

fn model_type(f: u32) -> u32 {
    if legacy_base(f) != 0 { return U8; }
    match f {
        // Ordinary TexImage keeps the uncompressed twin of these block formats.
        0x8dbb | 0x8dbd | 0x8c4c..=0x8c4f | 0x8e8c | 0x8e8d => U8,
        0x8dbc | 0x8dbe => I8,
        0x8e8e | 0x8e8f => HALF,
        0x8225 | 0x8226 | 0x8229 | 0x822b | 0x8c40..=0x8c43 | 0x8d48 => U8,
        0x822a | 0x822c | 0x81a5 => U16,
        0x822d | 0x822f | 0x881a | 0x881b => HALF,
        0x822e | 0x8230 | 0x8814 | 0x8815 | 0x81a7 | 0x8cac => F32,
        0x8231..=0x823c => I8 + (f - 0x8231) % 6,
        0x8f94..=0x8f97 => I8,
        0x8f98..=0x8f9b => I16,
        0x8d70 | 0x8d71 => U32,
        0x8d76 | 0x8d77 => U16,
        0x8d7c | 0x8d7d => U8,
        0x8d82 | 0x8d83 => I32,
        0x8d88 | 0x8d89 => I16,
        0x8d8e | 0x8d8f => I8,
        0x8c3a | 0x8c3d => f + 1,
        0x906f => PACKED_U,
        Z_COMPONENT | 0x81a6 => Z24,
        Z_STENCIL | 0x88f0 => Z24S8,
        0x8cad => 0x8dad,
        _ => 0,
    }
}

fn packed_bytes(ty: u32) -> u32 {
    match ty {
        0x8032 | 0x8362 => 1,
        0x8033 | 0x8034 | 0x8363..=0x8366 => 2,
        0x8035 | 0x8036 | 0x8367 | PACKED_U | 0x8c3b | 0x8c3e | 0x84fa | Z24 | Z24S8 => 4,
        0x8dad => 8,
        _ => 0,
    }
}

fn pixel_width(format: u32, ty: u32) -> u32 {
    if matches!(ty, I8..=F32 | HALF) { channels(format) * component_width(ty) }
    else { packed_bytes(ty) }
}

fn model_width(f: u32) -> u32 {
    let format = model_format(f);
    pixel_width(if colour_format(format) == RGB { RGBA } else { format }, model_type(f))
}

fn image_size(target: u32, f: u32, w: u32, h: u32, d: u32) -> u64 {
    if proxy(target) { 0 } else { w as u64 * h as u64 * d as u64 * model_width(f) as u64 }
}

fn transfer_error(internal: u32, format: u32, ty: u32, legacy: bool) -> u32 {
    let colour = colour_format(format);
    if legacy && legacy_layout(format, ty) {
        if (ty == 0x1a00) != (format == 0x1900) { return INVALID_ENUM; }
        if ty == 0x1a00 { return 0; }
    } else if channels(format) == 0 || pixel_width(format, ty) == 0 || ty >= Z24 {
        return INVALID_ENUM;
    }
    let paired = match ty {
        0x8032 | 0x8362..=0x8364 | 0x8c3b | 0x8c3e => colour == RGB,
        0x8033..=0x8036 | 0x8365..=0x8368 => matches!(colour, RGBA | BGRA),
        0x84fa | 0x8dad => format == Z_STENCIL,
        _ => format != Z_STENCIL,
    };
    if !paired { return INVALID_OPERATION; }
    if legacy && legacy_layout(format, ty) { return 0; }
    let model = model_format(internal);
    if (format != colour) != (model != colour_format(model))
        || (format != colour && matches!(ty, F32 | HALF | 0x8c3b | 0x8c3e))
        || matches!(format, Z_COMPONENT | Z_STENCIL) != matches!(model, Z_COMPONENT | Z_STENCIL)
        || (format == STENCIL_INDEX) != (model == STENCIL_INDEX)
    {
        return INVALID_OPERATION;
    }
    0
}

fn power2(e: i32) -> f64 { f64::from_bits(((1023 + e) as u64) << 52) }

fn binary_exponent(value: f64) -> i32 { ((value.to_bits() >> 52) & 2047) as i32 - 1023 }

fn small_float(value: f64, fraction: u32) -> u32 {
    let infinity = 31 << fraction;
    if value.is_nan() { return infinity | 1; }
    if value <= 0.0 { return 0; }
    if value.is_infinite() { return infinity; }
    let exp = binary_exponent(value).max(-14);
    if exp > 15 { return infinity - 1; }
    let scaled = value * power2(fraction as i32 - exp);
    let whole = scaled as u32;
    let rest = scaled - whole as f64;
    let rounded = whole + (rest > 0.5 || (rest == 0.5 && whole & 1 != 0)) as u32;
    ((((exp + 14) as u32) << fraction) + rounded).min(infinity - 1)
}

fn half_bits(v: f64) -> u32 {
    if v.is_nan() { return 0x7e00; }
    let value = v as f32;
    let sign = (value.to_bits() >> 16) & 0x8000;
    let abs = value.abs() as f64;
    sign | if abs >= 65520.0 { 0x7c00 } else { small_float(abs, 10) }
}

fn shared_rgb(r: f64, g: f64, b: f64) -> u32 {
    let r = r.max(0.0).min(65408.0);
    let g = g.max(0.0).min(65408.0);
    let b = b.max(0.0).min(65408.0);
    let max = r.max(g).max(b);
    let mut exp = binary_exponent(max).max(-16) + 16;
    let mut scale = power2(exp - 24);
    if max / scale >= 511.5 {
        exp += 1;
        scale *= 2.0;
    }
    (integer(r / scale) as u32) | ((integer(g / scale) as u32) << 9)
        | ((integer(b / scale) as u32) << 18) | ((exp as u32) << 27)
}

fn field_width(ty: u32, i: u32) -> u32 {
    match ty {
        0x8032 | 0x8362 => 3 - (i == 2) as u32,
        0x8363 | 0x8364 => 5 + (i == 1) as u32,
        0x8033 | 0x8365 => 4,
        0x8034 | 0x8366 => if i == 3 { 1 } else { 5 },
        0x8035 | 0x8367 => 8,
        0x8036 | PACKED_U => if i == 3 { 2 } else { 10 },
        0x8c3b => 11 - (i == 2) as u32,
        0x8c3e => 9,
        0x84fa | Z24S8 | Z24 => if i == 0 { 24 } else { 8 },
        _ => 0,
    }
}

fn field_shift(ty: u32, i: u32, bits: u32) -> u32 {
    let before = match ty {
        0x8363 | 0x8364 => 5 * i + (i == 2) as u32,
        _ => field_width(ty, 0) * i,
    };
    if matches!(ty, 0x8032..=0x8036 | 0x8363 | 0x84fa) {
        (packed_bytes(ty) * 8).saturating_sub(before + bits)
    } else { before }
}

unsafe fn read_bits(at: u64, size: u32, swap: bool) -> u32 {
    if size == 1 { return (at as *const u8).read() as u32; }
    if size == 2 {
        let v = read_unaligned(at as *const u16);
        return (if swap { v.swap_bytes() } else { v }) as u32;
    }
    let v = read_unaligned(at as *const u32);
    if swap { v.swap_bytes() } else { v }
}

unsafe fn write_bits(at: u64, size: u32, value: u32, swap: bool) {
    if size == 1 {
        (at as *mut u8).write(value as u8);
    } else if size == 2 {
        let v = value as u16;
        write_unaligned(at as *mut u16, if swap { v.swap_bytes() } else { v });
    } else {
        write_unaligned(at as *mut u32, if swap { value.swap_bytes() } else { value });
    }
}

fn channel(format: u32, i: u32) -> u32 {
    match colour_format(format) {
        BGR | BGRA if i < 3 => 2 - i,
        RED..=ALPHA => colour_format(format) - RED,
        LA if i == 1 => 3,
        STENCIL_INDEX => 1,
        _ => i,
    }
}

unsafe fn decode(at: u64, format: u32, ty: u32, k: u32, swap: bool, legacy: bool) -> f64 {
    let colour = colour_format(format);
    let mut i = 0;
    if k < 3 && (matches!(colour, LUMINANCE | LA) || (legacy && colour == Z_COMPONENT)) {
        i = 0;
    } else {
        while i < channels(format) && channel(format, i) != k { i += 1; }
        if i >= channels(format) { return (k == 3) as u32 as f64; }
    }
    let raw = format != colour || format == STENCIL_INDEX || (format == Z_STENCIL && i == 1);
    if ty == 0x8dad {
        let value = read_bits(at + 4 * i as u64, 4, swap);
        return if i == 0 { f32::from_bits(value) as f64 } else { (value & 255) as f64 };
    }
    let packed = packed_bytes(ty);
    if packed != 0 {
        let bits = field_width(ty, i);
        let mask = (1u32 << bits) - 1;
        let word = read_bits(at, packed, swap);
        let v = (word >> field_shift(ty, i, bits)) & mask;
        if ty == 0x8c3e { return v as f64 * power2((word >> 27) as i32 - 24); }
        if ty == 0x8c3b {
            let frac = bits - 5;
            let e = v >> frac;
            let m = v & ((1 << frac) - 1);
            if e == 31 { return if m != 0 { f64::NAN } else { f64::INFINITY }; }
            let full = if e != 0 { (1 << frac) + m } else { m };
            return full as f64 * power2(e.max(1) as i32 - 15 - frac as i32);
        }
        return if raw { v as f64 } else { v as f64 / mask as f64 };
    }
    let size = component_width(ty);
    let v = read_bits(at + (i * size) as u64, size, swap);
    if ty == F32 { return f32::from_bits(v) as f64; }
    if ty == HALF { return half(v as u16); }
    let shift = 32 - size * 8;
    if ty & 1 != 0 {
        return if raw { v as f64 } else { v as f64 / (u32::MAX >> shift) as f64 };
    }
    let signed = ((v << shift) as i32 >> shift) as f64;
    if raw { signed }
    else if legacy { convert(ty, signed, true).max(0.0) }
    else { (signed / (i32::MAX >> shift) as f64).max(-1.0) }
}

fn quantize(v: f64, bits: u32, signed: bool, raw: bool) -> u32 {
    let max = ((1u64 << (bits - signed as u32)) - 1) as f64;
    if raw {
        let min = if signed { -max - 1.0 } else { 0.0 };
        return (v.max(min).min(max) as i64) as u32;
    }
    let min = if signed { -1.0 } else { 0.0 };
    if v.is_nan() { 0 } else { integer(v.max(min).min(1.0) * max) as u32 }
}

unsafe fn encode(at: u64, format: u32, ty: u32, swap: bool, r: f64, g: f64, b: f64, a: f64) {
    if ty == 0x8dad {
        write_bits(at, 4, (r as f32).to_bits(), swap);
        write_bits(at + 4, 4, quantize(g, 8, false, true), swap);
        return;
    }
    if ty == 0x8c3e {
        write_bits(at, 4, shared_rgb(r, g, b), swap);
        return;
    }
    let packed = packed_bytes(ty);
    let mut word = 0;
    for i in 0..channels(format) {
        let value = match channel(format, i) { 0 => r, 1 => g, 2 => b, _ => a };
        let raw = format != colour_format(format) || format == STENCIL_INDEX
            || (format == Z_STENCIL && i == 1);
        if packed != 0 {
            let bits = field_width(ty, i);
            let field = if ty == 0x8c3b {
                small_float(value, bits - 5)
            } else { quantize(value, bits, false, raw) };
            word |= field << field_shift(ty, i, bits);
        } else {
            let size = component_width(ty);
            let bits = if ty == F32 { (value as f32).to_bits() }
                else if ty == HALF { half_bits(value) }
                else { quantize(value, 8 * size, ty & 1 == 0, raw) };
            write_bits(at + (i * size) as u64, size, bits, swap);
        }
    }
    if packed != 0 { write_bits(at, packed, word, swap); }
}

// A count is either an exact nonnegative i32 or a rounded f32. NaN also
// passes the reference's negative-value check. Validate before narrowing.
fn valid_count(value: f64) -> bool {
    if value <= i32::MAX as f64 { value == value as u32 as f64 }
    else { value.is_nan() || value == value as f32 as f64 }
}

// One past the largest possible grant serves as an out-of-range factor.
// A huge row length can still be immaterial for a single row.
fn layout_count(value: f64) -> u64 {
    if value <= i32::MAX as f64 { value as u32 as u64 } else { 1 << 31 }
}

impl Client {
    fn valid_store(&self) -> bool {
        matches!(self.pack_alignment, 1 | 2 | 4 | 8)
            && matches!(self.unpack_alignment, 1 | 2 | 4 | 8)
            && (self.pack_swap | self.unpack_swap | self.unpack_lsb | self.pack_lsb) <= 1
            && valid_count(self.pack_row) && valid_count(self.pack_rows)
            && valid_count(self.pack_pixels) && valid_count(self.pack_images)
            && valid_count(self.pack_height) && valid_count(self.unpack_row)
            && valid_count(self.unpack_rows) && valid_count(self.unpack_pixels)
            && valid_count(self.unpack_images) && valid_count(self.unpack_height)
    }

    fn pitch(&self, pack: bool, width: u32, pixel: u32) -> u64 {
        let row = if pack { self.pack_row } else { self.unpack_row };
        let mask = (if pack { self.pack_alignment } else { self.unpack_alignment }) as u64 - 1;
        let groups = if row > 0.0 { layout_count(row) } else { width as u64 };
        (groups * pixel as u64 + mask) & !mask
    }

    // Only the last byte reached matters. A row length may even be shorter than
    // the rectangle, and neither padding nor a whole last image is required.
    fn row_start(&self, pack: bool, general: bool, w: u32, h: u32, pixel: u32,
        y: u32, z: u32) -> u64
    {
        let rows = if pack { self.pack_height } else { self.unpack_height };
        let images = if !general { 0.0 }
            else if pack { self.pack_images } else { self.unpack_images };
        let skip = if pack { self.pack_rows } else { self.unpack_rows };
        let left = if pack { self.pack_pixels } else { self.unpack_pixels };
        let height = if rows > 0.0 { layout_count(rows) } else { h as u64 };
        // The first product fits in u64. Bound the second before multiplying
        // so neither wasm width needs a double-width product.
        let row = (layout_count(images) + z as u64) * height + layout_count(skip) + y as u64;
        let pitch = self.pitch(pack, w, pixel);
        let limit = i32::MAX as u64;
        if row != 0 && pitch > limit / row { return limit + 1; }
        row * pitch + layout_count(left) * pixel as u64
    }

    fn extent(&self, pack: bool, general: bool, w: u32, h: u32, d: u32, pixel: u32) -> u64 {
        if w == 0 || h == 0 || d == 0 { return 0; }
        self.row_start(pack, general, w, h, pixel, h - 1, d - 1) + w as u64 * pixel as u64
    }

    // packImage also returns any leading padding when a dimension is zero.
    fn empty_pack(&self, w: u32, h: u32, pixel: u32) -> u64 {
        // Zero height can subtract a whole row. Keep both terms until they
        // cancel. Above i32 every possible f32 row already aligns to eight.
        let pitch = if self.pack_row > i32::MAX as f64 { self.pack_row * pixel as f64 }
            else { self.pitch(true, w, pixel) as f64 };
        let total = (self.pack_rows + h as f64 - 1.0) * pitch
            + (self.pack_pixels + w as f64) * pixel as f64;
        if total > 0.0 { layout_count(total) } else { 0 }
    }
}

unsafe fn guest_grant(c: &Context, at: u64, room: u32, bytes: u64) -> bool {
    room <= i32::MAX as u32 && bytes <= room as u64
        && (bytes == 0 || span(c, at, bytes as u32))
}

impl Context {
    unsafe fn check_pixels(&self, pack: bool, at: u64, room: u32, bytes: u64) -> i32 {
        if room > i32::MAX as u32 { return BAD_OUTPUT; }
        if self.objects.buffers[if pack { 2 } else { 3 }] == 0 {
            return if at == 0 || guest_grant(self, at, room, bytes) { 0 } else { BAD_OUTPUT };
        }
        let owner = self.buffer_id(if pack { 0x88eb } else { 0x88ec });
        let store = self.catalog().book.image(owner, BUFFER_KEY);
        if self.catalog().apart(owner) { return INVALID_OPERATION as i32; }
        if owner == 0 || at > store.length as u64 || bytes > store.length as u64 - at {
            return INVALID_OPERATION as i32;
        }
        if store.device != 0 && bytes != 0 { return NEED_PIXELS; }
        let status = self.check_map(owner, true);
        if status != 0 { return status; }
        if pack && bytes != 0 {
            let names = self.catalog();
            let slot = names.by_serial(BUFFER, owner as u32);
            if slot == 0 { return BAD_CONTEXT; }
            if names.row(slot).layers >= i32::MAX as u32 { return CAPACITY; }
        }
        if pack && store.held != 0 && bytes != 0
            && self.catalog().book.reserve(self.capacity(), store.length as u64, 1).is_none()
        {
            return CAPACITY;
        }
        0
    }

    unsafe fn pixel_address(&self, pack: bool, at: u64) -> u64 {
        if self.objects.buffers[if pack { 2 } else { 3 }] == 0 { return at; }
        let owner = self.buffer_id(if pack { 0x88eb } else { 0x88ec });
        let offset = self.catalog().book.image(owner, BUFFER_KEY).offset;
        self.pixel_base() + offset as u64 + at
    }

    // Only after every input and output has passed preflight. Existing readers
    // keep the old store, even for an update of just one pixel.
    unsafe fn writable_buffer(&self, owner: u64) -> u64 {
        let names = self.names();
        let slot = names.by_serial(BUFFER, owner as u32);
        if slot == 0 || names.row(slot).layers >= i32::MAX as u32 { return 0; }
        let book = &mut names.book;
        let old = book.image(owner, BUFFER_KEY);
        let from = self.pixel_base() + old.offset as u64;
        if old.held == 0 {
            names.edit(slot).layers += 1;
            return from;
        }
        let length = old.length;
        let Some(offset) = book.reserve(self.capacity(), length as u64, 1) else { return 0 };
        let to = self.pixel_base() + offset as u64;
        core::ptr::copy_nonoverlapping(from as *const u8, to as *mut u8, length as usize);
        book.define(owner, BUFFER_KEY, 0, 0, 0, 0, 0, 0, offset, length);
        names.edit(slot).layers += 1;
        to
    }

    unsafe fn pack_at(&self, at: u64) -> u64 {
        if self.objects.buffers[2] == 0 { return at; }
        let base = self.writable_buffer(self.buffer_id(0x88eb));
        if base == 0 { return 0; }
        base + at
    }

    fn pixel_status(&mut self, status: i32) -> i32 {
        if status > 0 { self.fail(status as u32) } else { status }
    }

    unsafe fn pack_padding(&mut self, at: u64, room: u32, w: u32, h: u32, pixel: u32) -> i32 {
        let bytes = self.client.empty_pack(w, h, pixel);
        if bytes == 0 { return 0; }
        let status = self.check_pixels(true, at, room, bytes);
        if status != 0 { return self.pixel_status(status); }
        let out = self.pack_at(at);
        if out == 0 { return 0; }
        write_bytes(out as *mut u8, 0, bytes as usize);
        self.mirror_pack(at, bytes);
        bytes as i32
    }

    unsafe fn map_count(&self, k: u32) -> u32 {
        if self.map_set == 0 { return 1; }
        let dir = (self.root as usize * 4) as *const Directory;
        (*dir).maps[(self.map_set - 1) as usize & (MAP_SETS - 1)].count[k as usize % 10].max(1)
    }

    unsafe fn map_value(&self, k: u32, index: u32) -> f64 {
        if self.map_set == 0 { return 0.0; }
        let dir = (self.root as usize * 4) as *const Directory;
        let set = &(*dir).maps[(self.map_set - 1) as usize & (MAP_SETS - 1)];
        if index >= set.count[k as usize % 10] { return 0.0; }
        set.values[k as usize % 10][index as usize & 255]
    }

    unsafe fn transferred(&self, value: f64, k: u32) -> f64 {
        let scale = if k == 0 { 4 } else { 6 + 2 * k as usize };
        let byte = quantize(value, 8, false, false);
        let v = (byte as f64 / 255.0 * self.server.transfer[scale & 15]
            + self.server.transfer[(scale + 1) & 15]).clamp(0.0, 1.0);
        let mapped = if self.server.map_color != 0 {
            if v.is_nan() { return 0.0; }
            let n = self.map_count(6 + k);
            self.map_value(6 + k, integer(v * (n - 1) as f64) as u32)
        } else { v };
        quantize(mapped, 8, false, false) as f64 / 255.0
    }
}

fn transfer_parameter(c: &mut Context, q: u32, value: f64) -> i32 {
    match q {
        0xd10 => c.server.map_color = (value != 0.0) as u32,
        0xd11 => c.server.map_stencil = (value != 0.0) as u32,
        0xd12 | 0xd13 => {
            c.server.transfer[(q & 15) as usize] = if value.abs() < 4503599627370496.0 {
                (value as i64 as f64).copysign(value)
            } else { value };
        }
        0xd14 | 0xd15 | 0xd18..=0xd1f => c.server.transfer[(q & 15) as usize] = value,
        _ => return c.fail(INVALID_ENUM),
    }
    0
}

listed!(glPixelTransferf(c, q: u32, value: f32), true, {
    transfer_parameter(c, q, value as f64)
});
listed!(glPixelTransferi(c, q: u32, value: i32), true, {
    transfer_parameter(c, q, value as f64)
});
listed!(glPixelZoom(c, x: f32, y: f32), true, {
    c.server.transfer[6] = x as f64;
    c.server.transfer[7] = y as f64;
    0
});

call!(glPixelStoref(c, q: u32, value: f32), false, {
    let v = value as f64;
    let rounded = if v.abs() < 8388608.0 { (integer(v) as i64 as f64).copysign(v) } else { v };
    pixel_store(c, q, rounded)
});

// Math.trunc(value) >>> 0. Beyond 2^52 the double is already integral.
// The word query path keeps its low bits and maps nonfinite values to zero.
fn index_word(v: f64) -> u32 {
    if v.abs() < 4503599627370496.0 { v as i64 as u32 } else { integer(v) as u32 }
}

unsafe fn pixel_map(c: &mut Context, map: u32, count: u32, ty: u32, read: bool,
    size: i32, at: u64, room: u32) -> i32
{
    if !(0xc70..=0xc79).contains(&map) { return c.fail(INVALID_ENUM); }
    let k = map - 0xc70;
    let n = if read { c.map_count(k) } else { count };
    if !(1..=256).contains(&n) || (k < 6 && !n.is_power_of_two()) {
        return c.fail(INVALID_VALUE);
    }
    let width = component_width(ty);
    let bytes = n * width;
    if read && size < bytes as i32 { return c.fail(INVALID_OPERATION); }
    let check = c.check_pixels(read, at, room, bytes as u64);
    if check != 0 { return c.pixel_status(check); }
    if read {
        let out = c.pack_at(at);
        if out == 0 { return 0; }
        for i in 0..n {
            let v = c.map_value(k, i);
            let word = if ty == F32 { (v as f32).to_bits() }
                else if k >= 2 { quantize(v, width * 8, false, false) }
                else if ty == U16 { v as u16 as u32 }
                else { index_word(v) };
            write_bits(out + (i * width) as u64, width, word, false);
        }
        c.mirror_pack(at, bytes as u64);
        return bytes as i32;
    }
    let src = c.pixel_address(false, at);
    if src == 0 { return 0; }
    packet(c, MAP, map, n, ty, src, bytes)
}

unsafe fn install_map(c: &mut Context, k: u32, n: u32, ty: u32, src: u64) -> i32 {
    if k < 6 && !n.is_power_of_two() { return BAD_CONTEXT; }
    let width = component_width(ty);
    let dir = (c.root as usize * 4) as *mut Directory;
    let sets = &mut (*dir).maps;
    // Replay reads converted texels only. A trial needs the map slot, never its values.
    if c.phase == TRIAL {
        if c.map_set == 0 {
            let Some(slot) = sets.iter().position(|v| v.owner == 0) else { return CAPACITY };
            c.map_set = slot as u32 + 1;
        }
        return 0;
    }
    if c.map_set == 0 {
        let Some(slot) = sets.iter().position(|v| v.owner == 0) else { return CAPACITY };
        c.map_set = slot as u32 + 1;
        sets[slot].owner = c.id;
        sets[slot].count.fill(0);
    }
    let set = &mut sets[(c.map_set - 1) as usize & (MAP_SETS - 1)];
    set.count[k as usize % 10] = n;
    for i in 0..n {
        let bits = read_bits(src + (i * width) as u64, width, false);
        let v = if ty == F32 { f32::from_bits(bits) as f64 } else if k < 2 { bits as f64 }
            else if ty == U16 { bits as f64 / 65535.0 } else { bits as f64 / 4294967295.0 };
        set.values[k as usize % 10][i as usize & 255] = if k < 2 { v } else { v.clamp(0.0, 1.0) };
    }
    0
}

macro_rules! map_calls {
    ($put:ident, $get:ident, $bounded:ident, $ty:expr) => {
        pixels!($put(c, map: u32, count: u32, lo: u32, hi: u32, room: u32), true, {
            pixel_map(c, map, count, $ty, false, 0, address(lo, hi), room)
        });
        pixels!($get(c, map: u32, lo: u32, hi: u32, room: u32), true, {
            pixel_map(c, map, 0, $ty, true, i32::MAX, address(lo, hi), room)
        });
        pixels!($bounded(c, map: u32, size: i32, lo: u32, hi: u32, room: u32), true, {
            pixel_map(c, map, 0, $ty, true, size, address(lo, hi), room)
        });
    };
}

map_calls!(glPixelMapfv, glGetPixelMapfv, glGetnPixelMapfv, F32);
map_calls!(glPixelMapusv, glGetPixelMapusv, glGetnPixelMapusv, U16);
map_calls!(glPixelMapuiv, glGetPixelMapuiv, glGetnPixelMapuiv, U32);

pixels!(glBufferDataARB(c, target: u32, size: i32, lo: u32, hi: u32, room: u32, usage: u32),
    false, {
    if !matches!(usage, 0x88e0..=0x88e2 | 0x88e4..=0x88e6 | 0x88e8..=0x88ea) {
        return c.fail(INVALID_ENUM);
    }
    if size < 0 { return c.fail(INVALID_VALUE); }
    buffer_store(c, target, size as u32, address(lo, hi), room, usage, false, 0x103)
});

pixels!(glBufferStorage(c, target: u32, size: i32, lo: u32, hi: u32, room: u32, flags: u32),
    false, {
    if size <= 0 || flags & !0x3c3 != 0 || (flags & 64 != 0 && flags & 3 == 0)
        || (flags & 128 != 0 && flags & 64 == 0)
    {
        return c.fail(INVALID_VALUE);
    }
    buffer_store(c, target, size as u32, address(lo, hi), room, 0x88e8, true, flags)
});

unsafe fn buffer_store(c: &mut Context, target: u32, size: u32, src: u64,
    room: u32, usage: u32, immutable: bool, flags: u32) -> i32
{
    if buffer_slot(target) == 15 { return c.fail(INVALID_ENUM); }
    let owner = c.buffer_id(target);
    define_store(c, owner, size, src, room, usage, immutable, flags)
}

unsafe fn define_store(c: &mut Context, owner: u64, size: u32, src: u64,
    room: u32, usage: u32, immutable: bool, flags: u32) -> i32
{
    if owner == 0 { return c.fail(INVALID_OPERATION); }
    let names = c.catalog();
    let slot = names.by_serial(BUFFER, owner as u32);
    if names.row(slot).fixed != 0 || names.row(slot).mapping.flags != 0 {
        return c.fail(INVALID_OPERATION);
    }
    if names.row(slot).layers >= i32::MAX as u32 { return CAPACITY; }
    if room > i32::MAX as u32 || (src != 0 && !guest_grant(c, src, room, size as u64)) {
        return BAD_OUTPUT;
    }
    let book = &mut c.names().book;
    let Some(offset) = book.reserve(c.capacity(), size as u64, 1) else { return CAPACITY };
    let to = (c.pixel_base() + offset as u64) as *mut u8;
    if size != 0 {
        if src == 0 { write_bytes(to, 0, size as usize); }
        else { core::ptr::copy_nonoverlapping(src as *const u8, to, size as usize); }
    }
    book.define(owner, BUFFER_KEY, 0, 0, 0, 0, 0, 0, offset, size);
    let row = c.names().edit(slot);
    row.layers += 1;
    row.detail = usage;
    row.aux = flags;
    row.fixed = immutable as u32;
    0
}

unsafe fn buffer_sub(c: &mut Context, target: u32, offset: u64, size: u32,
    at: u64, room: u32, get: bool) -> i32
{
    if buffer_slot(target) == 15 { return c.fail(INVALID_ENUM); }
    let owner = c.buffer_id(target);
    update_store(c, owner, offset, size, at, room, get)
}

unsafe fn update_store(c: &mut Context, owner: u64, offset: u64, size: u32,
    at: u64, room: u32, get: bool) -> i32
{
    if owner == 0 { return c.fail(INVALID_OPERATION); }
    let row = c.catalog().book.image(owner, BUFFER_KEY);
    if offset > row.length as u64 || size as u64 > row.length as u64 - offset {
        return c.fail(INVALID_VALUE);
    }
    let names = c.catalog();
    let buffer = names.row(names.by_serial(BUFFER, owner as u32));
    if names.apart(owner) { return c.fail(INVALID_OPERATION); }
    if !get && buffer.fixed != 0 && buffer.aux & 0x100 == 0 {
        return c.fail(INVALID_OPERATION);
    }
    if !guest_grant(c, at, room, size as u64) { return BAD_OUTPUT; }
    if size == 0 { return 0; }
    if row.device != 0 { return NEED_PIXELS; }
    let status = c.check_map(owner, true);
    if status != 0 { return status; }
    if get {
        let src = c.pixel_base() + row.offset as u64 + offset;
        core::ptr::copy_nonoverlapping(src as *const u8, at as *mut u8, size as usize);
        return size as i32;
    }
    let base = c.writable_buffer(owner);
    if base == 0 { return CAPACITY; }
    core::ptr::copy_nonoverlapping(at as *const u8, (base + offset) as *mut u8, size as usize);
    c.mirror_map(owner, offset as u32, size);
    0
}

pixels!(glBufferSubDataARB(c, target: u32, x: u32, y: u32, size: u32,
    lo: u32, hi: u32, room: u32), false, {
    buffer_sub(c, target, address(x, y), size, address(lo, hi), room, false)
});
pixels!(glGetBufferSubDataARB(c, target: u32, x: u32, y: u32, size: u32,
    lo: u32, hi: u32, room: u32), false, {
    buffer_sub(c, target, address(x, y), size, address(lo, hi), room, true)
});

fn sampling_index(q: u32) -> usize {
    match q {
        0x2800..=0x2803 => (q - 0x2800) as usize,
        0x8072 => 4,
        0x813a..=0x813d => (q - 0x813a + 5) as usize,
        0x8501 => 9,
        0x8066 => 10,
        0x8191 => 11,
        0x884b..=0x884d => (q - 0x884b + 12) as usize,
        0x84fe => 15,
        0x8e42..=0x8e45 => (q - 0x8e42 + 16) as usize,
        0x1004 => 20,
        _ => 24,
    }
}

impl Sampling {
    fn get(&self, target: u32, q: u32) -> f64 {
        let index = sampling_index(q);
        if self.mask & (1 << index) != 0 { return self.value[index % 24]; }
        match q {
            0x2800 | 0x2801 if matches!(target, TEX_BUFFER | 0x9100 | 0x9102) => 9728.0,
            0x2801 if target != RECTANGLE => 9986.0,
            0x2800 | 0x2801 => 9729.0,
            0x2802 | 0x2803 | 0x8072 => if target == RECTANGLE { 33071.0 } else { 10497.0 },
            0x813a => -1000.0,
            0x813b | 0x813d => 1000.0,
            0x8066 | 0x84fe | 0x8067 => 1.0,
            0x884b => LUMINANCE as f64,
            0x884d => 515.0,
            0x8e42..=0x8e45 => (RED + q - 0x8e42) as f64,
            0x912f => (self.immutable != 0) as u32 as f64,
            0x82db => self.first as f64,
            0x82dc => self.levels as f64,
            0x82dd => self.layer as f64,
            0x82de => self.layers as f64,
            0x82df => self.immutable as f64,
            _ => 0.0,
        }
    }

    fn set(&mut self, index: usize, v: f64) {
        self.mask |= 1 << (index % 24);
        self.value[index % 24] = v;
    }
}

fn swizzle(value: f64) -> bool {
    value == value as u32 as f64 && matches!(value as u32, 0 | 1 | RED..=ALPHA)
}

unsafe fn sampling(c: &mut Context, target: u32, q: u32, v: f64, vector: bool,
    y: f64, z: f64, w: f64) -> i32
{
    let owner = c.texture_id(target);
    sample_set(c, owner, target, q, v, vector, y, z, w)
}

unsafe fn sample_set(c: &mut Context, owner: u64, target: u32, q: u32, v: f64,
    vector: bool, y: f64, z: f64, w: f64) -> i32
{
    if texture_slot(target) >= 8 { return c.fail(INVALID_ENUM); }
    if owner == 0 { return c.fail(INVALID_ENUM); }
    let i = sampling_index(q);
    let value = v as u32;
    let valid = match q {
        0x1004 => vector,
        0x8e46 => vector && swizzle(v) && swizzle(y) && swizzle(z) && swizzle(w),
        0x8e42..=0x8e45 => swizzle(v),
        0x2800 => value as f64 == v && matches!(value, 0x2600 | 0x2601),
        0x2801 => value as f64 == v && (matches!(value, 0x2600 | 0x2601)
            || (target != RECTANGLE && matches!(value, 0x2700..=0x2703))),
        0x2802 | 0x2803 | 0x8072 => value as f64 == v && (matches!(value, 0x2900 | 0x812d | 0x812f)
            || (target != RECTANGLE && matches!(value, 0x2901 | 0x8370))),
        0x884b => value as f64 == v && matches!(value, LUMINANCE | INTENSITY | ALPHA | RED),
        0x884c => value as f64 == v && matches!(value, 0 | 0x884e),
        0x884d => value as f64 == v && matches!(value, 0x200..=0x207),
        0x813c if target == RECTANGLE && v != 0.0 => return c.fail(INVALID_OPERATION),
        0x813c | 0x813d if v < 0.0 => return c.fail(INVALID_VALUE),
        0x84fe if !(v >= 1.0) => return c.fail(INVALID_VALUE),
        _ => i < 24,
    };
    if !valid { return c.fail(INVALID_ENUM); }
    let Some(s) = c.names().book.configure(owner) else { return CAPACITY };
    if q == 0x1004 {
        s.set(20, v.clamp(0.0, 1.0));
        s.set(21, y.clamp(0.0, 1.0));
        s.set(22, z.clamp(0.0, 1.0));
        s.set(23, w.clamp(0.0, 1.0));
    } else if q == 0x8e46 {
        s.set(16, v);
        s.set(17, y);
        s.set(18, z);
        s.set(19, w);
    } else {
        s.set(i, v);
    }
    0
}

listed!(glTexParameteri(c, target: u32, q: u32, v: i32), false, {
    sampling(c, target, q, v as f64, false, 0.0, 0.0, 0.0)
});
listed!(glTexParameterf(c, target: u32, q: u32, v: f32), false, {
    sampling(c, target, q, v as f64, false, 0.0, 0.0, 0.0)
});
unsafe fn parameter_lane(at: u64, kind: u32, q: u32) -> f64 {
    let bits = read_unaligned(at as *const u32);
    if kind == F32 { f32::from_bits(bits) as f64 }
    else { convert(kind, bits as i32 as f64, q == 0x1004) }
}

unsafe fn parameter_vector(c: &mut Context, target: u32, q: u32, at: u64,
    room: u32, kind: u32) -> i32
{
    packet(c, SAMPLE, target, q, kind, at, room)
}

pixels!(glTexParameterfv(c, target: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
    parameter_vector(c, target, q, address(lo, hi), room, F32)
});
pixels!(glTexParameteriv(c, target: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
    parameter_vector(c, target, q, address(lo, hi), room, I32)
});

unsafe fn sample_answer(c: &mut Context, owner: u64, target: u32, q: u32, kind: u32,
    at: u64, room: u32) -> i32
{
    if texture_slot(target) == 11 { return c.fail(INVALID_ENUM); }
    if owner == 0 { return c.fail(INVALID_ENUM); }
    let s = c.catalog().book.setting(owner);
    if q == 0x8e46 {
        return output(c, kind, at, room, 4, false, s.get(target, 0x8e42), s.get(target, 0x8e43),
            s.get(target, 0x8e44), s.get(target, 0x8e45));
    }
    if q == 0x1004 {
        return output(c, kind, at, room, 4, kind == INT,
            s.value[20], s.value[21], s.value[22], s.value[23]);
    }
    if sampling_index(q) == 24 && !matches!(q, 0x8067 | 0x912f | 0x82db..=0x82df) {
        return c.fail(INVALID_ENUM);
    }
    single(c, kind, at, room, s.get(target, q))
}

fn buffer_format(f: u32) -> bool {
    matches!(f, 0x8229..=0x823c | 0x8815 | 0x8d83 | 0x8d71
        | 0x8058 | 0x805b | 0x881a | 0x8814 | 0x8d8e | 0x8d88 | 0x8d82 | 0x8d7c | 0x8d76 | 0x8d70)
}

fn buffer_type(f: u32) -> u32 {
    if f == 0x805b { U16 } else { model_type(f) }
}

unsafe fn tex_buffer(c: &mut Context, owner: u64, target: u32, f: u32, name: u32,
    offset: u64, size: u64, range: bool) -> i32
{
    if target != TEX_BUFFER || !buffer_format(f) { return c.fail(INVALID_ENUM); }
    let names = c.names();
    let buffer = names.row(names.find(BUFFER, c.group, name));
    if owner == 0 || (name != 0 && buffer.target == 0) { return c.fail(INVALID_OPERATION); }
    let length = names.book.image(buffer.serial as u64, BUFFER_KEY).length as u64;
    if range && name != 0 && (offset > length || size == 0 || size > length - offset
        || offset & 3 != 0)
    {
        return c.fail(INVALID_VALUE);
    }
    let Some(s) = names.book.configure(owner) else { return CAPACITY };
    s.buffer = name;
    s.internal = if name == 0 { 0 } else { f };
    s.offset = if name == 0 { 0 } else { offset as u32 };
    s.size = if range && name != 0 { size as u32 } else { 0 };
    0
}

pixels!(glTexBuffer(c, target: u32, f: u32, buffer: u32), false, {
    let owner = c.texture_id(target);
    tex_buffer(c, owner, target, f, buffer, 0, 0, false)
});
pixels!(glTexBufferRange(c, target: u32, f: u32, buffer: u32,
    x: u32, y: u32, z: u32, w: u32), false, {
    let owner = c.texture_id(target);
    tex_buffer(c, owner, target, f, buffer, address(x, y), address(z, w), true)
});

fn depth_width(f: u32) -> u32 {
    match f {
        0x81a5 => 16,
        Z_COMPONENT | 0x81a6 | Z_STENCIL | 0x88f0 => 24,
        0x81a7 | 0x8cac | 0x8cad => 32,
        _ => 0,
    }
}

#[inline(always)]
fn component_answer(f: u32, legacy: bool, ty: u32, q: u32) -> Option<u32> {
    let base = if legacy { legacy_base(f) } else { colour_format(model_format(f)) };
    let colour = matches!(base, RED | RG | RGB | RGBA);
    let lum = matches!(base, LUMINANCE | LA);
    let kind = if colour_format(model_format(f)) != model_format(f) {
        if ty == PACKED_U || ty & 1 != 0 { U32 } else { I32 }
    } else if matches!(ty, F32 | HALF | 0x8c3b | 0x8c3e) { F32 }
    else if matches!(ty, I8 | I16) { 0x8f9c } else { 0x8c17 };
    let value = match q {
        0x805c..=0x805f | 0x8c10..=0x8c13 => {
            let k = if q >= 0x8c10 { q - 0x8c10 } else { q - 0x805c };
            let present = (colour && k < channels(base)) || (k == 3 && (matches!(base, ALPHA | LA)
                || (base == INTENSITY && q == 0x805f)));
            if !present || f == 0 { 0 }
            else if q >= 0x8c10 { kind }
            else if packed_bytes(ty) != 0 { field_width(ty, k) }
            else { component_width(ty) * 8 }
        }
        0x8060 => if lum { 8 } else { 0 },
        0x8061 => if base == INTENSITY { 8 } else { 0 },
        0x8c14 => if lum { 0x8c17 } else { 0 },
        0x8c15 => if base == INTENSITY { 0x8c17 } else { 0 },
        0x884a => depth_width(f),
        0x88f1 => if matches!(base, STENCIL_INDEX | Z_STENCIL) { 8 } else { 0 },
        0x8c3f => if f == 0x8c3d { 5 } else { 0 },
        0x8c16 => if depth_width(f) == 0 { 0 }
            else if matches!(f, 0x8cac | 0x8cad) { F32 } else { 0x8c17 },
        0x86a1 => 0,
        _ => return None,
    };
    Some(value)
}

unsafe fn level_answer(c: &mut Context, owner: u64, target: u32, level: u32, q: u32,
    kind: u32, at: u64, room: u32) -> i32
{
    if target == TEX_BUFFER {
        if level != 0 { return c.fail(INVALID_VALUE); }
        let names = c.catalog();
        let s = names.book.setting(owner);
        let buffer = names.row(names.find(BUFFER, c.group, s.buffer));
        let n = names.book.image(buffer.serial as u64, BUFFER_KEY).length;
        let size = if buffer.target == 0 { 0 } else if s.size == 0 {
            n.saturating_sub(s.offset)
        } else { s.size };
        let f = s.internal;
        let value = match q {
            0x8c2d => s.buffer,
            0x919d => s.offset,
            0x919e => size,
            0x1003 => if f == 0 { 0x8058 } else { f },
            0x1000 => size / pixel_width(model_format(f), buffer_type(f)).max(1),
            0x1001 | 0x8071 => (s.buffer != 0) as u32,
            _ if f == 0 => return c.fail(INVALID_ENUM),
            _ => match component_answer(f, false, buffer_type(f), q) {
                Some(v) => v, None => return c.fail(INVALID_ENUM),
            },
        };
        return single(c, kind, at, room, value as f64);
    }
    if target == CUBE || (dimensions(target) == 0 && !matches!(target, 0x9100..=0x9103)) {
        return c.fail(INVALID_ENUM);
    }
    if level >= 14 { return c.fail(INVALID_VALUE); }
    if owner == 0 { return c.fail(INVALID_ENUM); }
    let book = &c.catalog().book;
    let s = book.setting(owner);
    let row = book.source(owner, image_key(target, level));
    let f = s.internal(row);
    let blocks = matches!(f, 0x83f0..=0x83f3) && legacy_level(target, f) && !proxy(target);
    let value = match q {
        0x1000 => row.w,
        0x1001 => s.height(row),
        0x8071 => s.depth(row),
        0x1003 => f.max(1),
        0x1005 => row.border,
        0x9106 => if row.token != 0 { s.samples } else { 0 },
        0x9107 => (s.variable == 0) as u32,
        0x86a1 => (blocks || row.blocks != 0) as u32,
        0x805c..=0x805f if row.blocks != 0 && !blocks => 0,
        0x8c10..=0x8c13 if row.blocks != 0 && !blocks => {
            let lanes = if matches!(f, 0x8c4c | 0x8e8e | 0x8e8f) { 3 }
                else { channels(model_format(f)) };
            if q - 0x8c10 >= lanes { 0 }
            else if matches!(f, 0x8dbc | 0x8dbe) { 0x8f9c }
            else if matches!(f, 0x8e8e | 0x8e8f) { F32 } else { 0x8c17 }
        }
        0x86a0 if blocks => row.w.div_ceil(4) * row.h.div_ceil(4) * if f < 0x83f2 { 8 } else { 16 },
        0x86a0 => return c.fail(INVALID_OPERATION),
        _ => match component_answer(f, legacy_level(target, f), model_type(f), q) {
            Some(v) => v, None => return c.fail(INVALID_ENUM),
        },
    };
    single(c, kind, at, room, value as f64)
}

macro_rules! texture_answers {
    ($param:ident, $level:ident, $kind:expr) => {
        pixels!($param(c, target: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
            let owner = c.texture_id(target);
            sample_answer(c, owner, target, q, $kind, address(lo, hi), room)
        });
        pixels!($level(c, target: u32, level: u32, q: u32, lo: u32, hi: u32, room: u32),
            false, {
            let owner = c.texture_id(target);
            level_answer(c, owner, target, level, q, $kind, address(lo, hi), room)
        });
    };
}

texture_answers!(glGetTexParameteriv, glGetTexLevelParameteriv, INT);
texture_answers!(glGetTexParameterfv, glGetTexLevelParameterfv, FLOAT);

fn fits_image(target: u32, w: u32, h: u32, d: u32) -> bool {
    if target == VOLUME { return w <= 2048 && h <= 2048 && d <= 2048; }
    w <= 8192 && h <= (if target == ROWS { 256 } else { 8192 })
        && d <= (if dimensions(target) == 3 || target == MS_ARRAY { 256 } else { 1 })
}

fn inside(offset: u32, length: u32, end: u32) -> bool {
    offset <= end && length <= end - offset
}

fn chain_steps(target: u32, w: u32, h: u32, d: u32) -> u32 {
    let edge = w.max(if target == ROWS { 1 } else { h })
        .max(if target == VOLUME { d } else { 1 });
    31 - edge.max(1).leading_zeros()
}

fn mip_height(target: u32, h: u32, step: u32) -> u32 {
    if target == ROWS { h } else { (h >> step).max(1) }
}

fn mip_depth(target: u32, d: u32, step: u32) -> u32 {
    if target == VOLUME { (d >> step).max(1) } else { d }
}

fn chain_size(target: u32, f: u32, w: u32, h: u32, d: u32, start: u32, steps: u32) -> u64 {
    let mut total = 0;
    for step in start..=steps {
        total += image_size(target, f, (w >> step).max(1), mip_height(target, h, step),
            mip_depth(target, d, step));
    }
    total
}

unsafe fn store_texel(at: u64, f: u32, r: f64, g: f64, b: f64, a: f64) {
    let format = model_format(f);
    let ty = model_type(f);
    if colour_format(format) == RGB && packed_bytes(ty) == 0 {
        let wider = if format == RGB { RGBA } else { 0x8d99 };
        encode(at, wider, ty, false, r, g, b, 1.0);
    } else {
        let depth = if f == 0x81a7 { r.max(0.0).min(1.0) } else { r };
        encode(at, format, ty, false, depth, g, b, a);
    }
}

unsafe fn blank_image(at: u64, f: u32, length: u32) {
    if length == 0 { return; }
    if colour_format(model_format(f)) != RGB || packed_bytes(model_type(f)) != 0 {
        write_bytes(at as *mut u8, 0, length as usize);
        return;
    }
    let step = model_width(f) as u64;
    let mut p = at;
    while p < at + length as u64 {
        store_texel(p, f, 0.0, 0.0, 0.0, 1.0);
        p += step;
    }
}

// Average from the base every time. Cascading rounded levels changes both
// ties and the columns discarded at the far edge of an odd-sized image.
unsafe fn downsample(src: u64, dst: u64, target: u32, f: u32, width: u32,
    height: u32, depth: u32, step: u32, blocks: u32)
{
    let w = (width >> step).max(1);
    let h = mip_height(target, height, step);
    let d = mip_depth(target, depth, step);
    let sx = 1 << step;
    let sy = if target == ROWS { 1 } else { sx };
    let sz = if target == VOLUME { sx } else { 1 };
    let stride = model_width(f);
    let bytes = w * h * d * stride;
    if width == 0 || height == 0 || depth == 0 || !matches!(model_type(f), I8 | U8)
        || f == 0x8d48
    {
        blank_image(dst, f, bytes);
        return;
    }
    let lanes = channels(model_format(f));
    let mut out = dst;
    for z in 0..d {
        for y in 0..h {
            for x in 0..w {
                for lane in 0..lanes {
                    let mut sum = 0u64;
                    let mut count = 0u64;
                    for k in z * sz..depth.min((z + 1) * sz) {
                        for j in y * sy..height.min((y + 1) * sy) {
                            for i in x * sx..width.min((x + 1) * sx) {
                                if blocks == 0 {
                                    let n = ((k * height + j) * width + i) * lanes + lane;
                                    sum += ((src + n as u64) as *const u8).read() as u64;
                                } else {
                                    let p = decoded_at(src, width, height, blocks, f, i, j, k);
                                    sum += ((p >> (lane * 8)) & 255) as u64;
                                }
                                count += 1;
                            }
                        }
                    }
                    (out as *mut u8).write(((sum + count / 2) / count.max(1)) as u8);
                    out += 1;
                }
                if lanes < stride {
                    (out as *mut u8).write(if f == 0x8f96 { 127 } else { 1 });
                    out += 1;
                }
            }
        }
    }
}

unsafe fn make_chain(c: &Context, owner: u64, key: u32, target: u32, f: u32,
    w: u32, h: u32, d: u32, start: u32, steps: u32, src: u64, mut next: u32) -> u32
{
    if start > steps { return next; }
    let blocks = c.catalog().book.image(owner, key).blocks;
    for step in start..=steps {
        let width = (w >> step).max(1);
        let height = mip_height(texture_target(target), h, step);
        let depth = mip_depth(texture_target(target), d, step);
        let bytes = image_size(target, f, width, height, depth) as u32;
        let dst = c.pixel_base() + next as u64;
        if c.phase != TRIAL {
            if src == 0 { blank_image(dst, f, bytes); }
            else { downsample(src, dst, target, f, w, h, d, step, blocks); }
        }
        c.names().book.define(owner, key + step, target, f, 0, width, height, depth, next, bytes);
        if matches!(f, 0x83f0..=0x83f3) { c.names().book.alter(owner, key + step); }
        next += bytes;
    }
    next
}

pixels!(glGenerateMipmap(c, target: u32), false, {
    let owner = c.texture_id(target);
    generate_mips(c, owner, target)
});

unsafe fn generate_mips(c: &mut Context, owner: u64, target: u32) -> i32 {
    if dimensions(target) == 0 || target == RECTANGLE || texture_target(target) != target {
        return c.fail(INVALID_ENUM);
    }
    let book = &c.catalog().book;
    let s = book.setting(owner);
    let first = s.get(target, 0x813c);
    if first != first as u32 as f64 || first >= 32.0 { return 0; }
    let level = first as u32;
    let base = book.source(owner, level);
    if base.token == 0 { return 0; }
    if s.root != 0 || book.settings.iter().any(|v|
        v.owner != 0 && v.root != 0 && v.root as u64 == owner) { return UNSUPPORTED; }
    if base.target != target { return BAD_CONTEXT; }
    let faces = if target == CUBE { 6 } else { 1 };
    let steps = chain_steps(target, base.w, base.h, base.d)
        .min((s.get(target, 0x813d) - first) as u32);
    if level + steps > 26 { return BAD_CONTEXT; }
    if matches!(target, CUBE | CUBES) && base.w != base.h { return c.fail(INVALID_OPERATION); }
    let mut total = 0;
    for face in 0..faces {
        let top = book.image(owner, face * 32 + level);
        if top.token == 0 || top.w != base.w || top.internal != base.internal {
            return c.fail(INVALID_OPERATION);
        }
        if top.blocks != 0 && !legacy_level(target, top.internal) { return UNSUPPORTED; }
        if top.target != target { return BAD_CONTEXT; }
        if top.device != 0 && steps != 0 && base.border == 0 { return NEED_PIXELS; }
        total += chain_size(target, top.internal, top.w, top.h, top.d, 1, steps);
    }
    if steps == 0 || base.border != 0 { return 0; }
    let Some(mut offset) = book.reserve(c.capacity(), total, steps * faces)
        else { return CAPACITY };
    for face in 0..faces {
        let key = face * 32 + level;
        let top = c.catalog().book.image(owner, key);
        offset = make_chain(c, owner, key, target, top.internal, top.w, top.h, top.d, 1,
            steps, c.pixel_base() + top.offset as u64, offset);
    }
    0
}

fn compressed_internal(f: u32) -> bool {
    matches!(f, 0x83f0..=0x83f3 | 0x84ed | 0x84ee | 0x8c4c..=0x8c4f
        | 0x8dbb..=0x8dbe | 0x8e8c..=0x8e8f)
}

unsafe fn immutable_storage(c: &mut Context, dims: u32, target: u32, levels: u32, f: u32,
    w: u32, h: u32, d: u32) -> i32
{
    let owner = c.texture_id(target);
    texture_storage(c, owner, dims, target, levels, f, w, h, d)
}

unsafe fn texture_storage(c: &mut Context, owner: u64, dims: u32, target: u32, levels: u32,
    f: u32, w: u32, h: u32, d: u32) -> i32
{
    if texture_target(target) == RECTANGLE && levels != 1 { return c.fail(INVALID_VALUE); }
    if dimensions(target) != dims || (0x8515..=0x851a).contains(&target) {
        return c.fail(INVALID_ENUM);
    }
    let blocks = block_bytes(f);
    if model_type(f) == 0 || matches!(f, 1..=4 | ALPHA | LUMINANCE | LA | RGB | RGBA
        | INTENSITY | Z_COMPONENT | Z_STENCIL | 0x8225 | 0x8226 | 0x84e9..=0x84ee
        | 0x8c40 | 0x8c42 | 0x8c44 | 0x8c46)
    {
        return c.fail(INVALID_ENUM);
    }
    if levels == 0 || w == 0 || h == 0 || d == 0 || (levels | w | h | d) > i32::MAX as u32 {
        return c.fail(INVALID_VALUE);
    }
    let real = texture_target(target);
    if levels > chain_steps(real, w, h, d) + 1 { return c.fail(INVALID_OPERATION); }
    if !fits_image(real, w, h, d) || (matches!(real, CUBE | CUBES) && w != h)
        || (real == CUBES && d % 6 != 0)
    {
        if !proxy(target) { return c.fail(INVALID_VALUE); }
        c.names().book.erase(owner);
        return 0;
    }
    if (blocks != 0 && !block_target(real) && real != RECTANGLE)
        || (real == VOLUME && (depth_width(f) > 0 || f == 0x8d48))
        || owner == 0 || (!proxy(target) && owner > u32::MAX as u64)
        || c.catalog().book.setting(owner).immutable != 0
    {
        return c.fail(INVALID_OPERATION);
    }
    let faces = if real == CUBE { 6 } else { 1 };
    let mut bytes = 0;
    for step in 0..levels {
        bytes += stored_bytes(target, f, (w >> step).max(1), mip_height(real, h, step),
            mip_depth(real, d, step), blocks);
    }
    let book = &mut c.names().book;
    let Some(mut offset) = book.reserve(c.capacity(), bytes * faces as u64, levels * faces)
        else { return CAPACITY };
    if !proxy(target) {
        let Some(s) = book.configure(owner) else { return CAPACITY };
        s.immutable = levels;
        c.names().edit(c.group).first = 1;
    }
    c.names().book.erase(owner);
    for face in 0..faces {
        for step in 0..levels {
            let width = (w >> step).max(1);
            let height = mip_height(real, h, step);
            let depth = mip_depth(real, d, step);
            let n = stored_bytes(target, f, width, height, depth, blocks) as u32;
            let at = c.pixel_base() + offset as u64;
            if blocks == 0 { blank_image(at, f, n); }
            else if n != 0 { write_bytes(at as *mut u8, 0, n as usize); }
            c.names().book.define_storage(owner, face * 32 + step, target, f,
                width, height, depth, offset, n, blocks);
            offset += n;
        }
    }
    0
}

pixels!(glTexStorage1D(c, target: u32, levels: u32, f: u32, w: u32), false, {
    immutable_storage(c, 1, target, levels, f, w, 1, 1)
});
pixels!(glTexStorage2D(c, target: u32, levels: u32, f: u32, w: u32, h: u32), false, {
    immutable_storage(c, 2, target, levels, f, w, h, 1)
});
pixels!(glTexStorage3D(c, target: u32, levels: u32, f: u32, w: u32, h: u32, d: u32), false, {
    immutable_storage(c, 3, target, levels, f, w, h, d)
});

// A framebuffer grant is the complete top-down BGRA plane (float32 for depth).
// GL clips before transfer, so a bias can colour an out-of-bounds sample.
unsafe fn frame_channel(c: &Context, frame: u64, x: i64, y: i64, k: u32, depth: bool) -> f64 {
    let mut value = 0.0;
    if x >= 0 && x < c.frame_width as i64 && y >= 0 && y < c.frame_height as i64 {
        let index = (c.frame_height as u64 - 1 - y as u64) * c.frame_width as u64 + x as u64;
        let at = frame + index * 4;
        if depth {
            let z = read_unaligned(at as *const f32) as f64;
            return (integer(z * 255.0) & 255) as f64 / 255.0;
        }
        value = decode(at, BGRA, U8, k, false, false);
    }
    if depth { 0.0 } else { c.transferred(value, k) }
}

unsafe fn check_frame(c: &Context, frame: u64, room: u32) -> i32 {
    if c.attached != 1 || c.frame_width > i32::MAX as u32 || c.frame_height > i32::MAX as u32 {
        return BAD_CONTEXT;
    }
    if frame == 0 { return NEED_PIXELS; }
    let bytes = c.frame_width as u64 * c.frame_height as u64 * 4;
    if !guest_grant(c, frame, room, bytes) { return BAD_OUTPUT; }
    0
}

unsafe fn conform_model(to: u64, f: u32, base: u32, r: f64, g: f64, b: f64, a: f64) {
    match base {
        RGB => store_texel(to, f, r, g, b, 1.0),
        LUMINANCE => store_texel(to, f, r, r, r, 1.0),
        LA => store_texel(to, f, r, r, r, a),
        INTENSITY => store_texel(to, f, r, r, r, r),
        ALPHA => store_texel(to, f, 0.0, 0.0, 0.0, a),
        _ => store_texel(to, f, r, g, b, a),
    }
}

unsafe fn unpack_lane(c: &Context, from: u64, format: u32, ty: u32, k: u32, general: bool,
    transfer: bool) -> f64
{
    let value = decode(from, format, ty, k, c.client.unpack_swap != 0, !general);
    if transfer { c.transferred(value, k) } else { value }
}

unsafe fn unpack_texel(c: &Context, to: u64, from: u64, f: u32, format: u32, ty: u32,
    legacy: bool, general: bool, copy: bool, x: i64, y: i64)
{
    let base = legacy_base(f);
    if copy {
        conform_model(to, f, if legacy { base } else { 0 },
            frame_channel(c, from, x, y, 0, false), frame_channel(c, from, x, y, 1, false),
            frame_channel(c, from, x, y, 2, false), frame_channel(c, from, x, y, 3, false));
        return;
    }
    let transfer = base != 0 && !(legacy && general);
    conform_model(to, f, base, unpack_lane(c, from, format, ty, 0, general, transfer),
        unpack_lane(c, from, format, ty, 1, general, transfer),
        unpack_lane(c, from, format, ty, 2, general, transfer),
        unpack_lane(c, from, format, ty, 3, general, transfer));
}

unsafe fn upload(c: &mut Context, dims: u32, target: u32, level: u32, internal: u32,
    x: u32, y: u32, z: u32, w: u32, h: u32, d: u32, border: u32, format: u32, ty: u32,
    at: u64, room: u32, sub: bool, copy: bool, fx: i32, fy: i32) -> i32
{
    let owner = c.texture_id(target);
    upload_to(c, owner, dims, target, level, internal, x, y, z, w, h, d, border,
        format, ty, at, room, sub, copy, fx, fy)
}

unsafe fn upload_to(c: &mut Context, owner: u64, dims: u32, target: u32, level: u32,
    internal: u32, x: u32, y: u32, z: u32, w: u32, h: u32, d: u32, border: u32,
    format: u32, ty: u32, at: u64, room: u32, sub: bool, copy: bool, fx: i32, fy: i32) -> i32
{
    let real = texture_target(target);
    let test = proxy(target);
    if dimensions(target) != dims || target == CUBE || (test && (sub || copy)) {
        return c.fail(INVALID_ENUM);
    }
    if real == RECTANGLE && level != 0 { return c.fail(INVALID_VALUE); }
    if owner == 0 { return c.fail(INVALID_ENUM); }
    let key = image_key(target, level);
    let book = &c.catalog().book;
    let s = book.setting(owner);
    if !sub && s.immutable != 0 { return c.fail(INVALID_OPERATION); }
    let old = book.source(owner, key);
    let expand = sub && old.blocks != 0;
    if expand && (!matches!(old.internal, 0x83f0..=0x83f3) || s.root != 0
        || !legacy_level(real, old.internal)) { return c.fail(INVALID_OPERATION); }
    if s.root != 0 && (s.view != real || level >= s.levels) {
        return c.fail(INVALID_OPERATION);
    }
    if old.token != 0 && s.root == 0 && old.target != (if test { target } else { real }) {
        return BAD_CONTEXT;
    }
    let f = if sub { s.internal(old) }
        else if !copy && border == 0 && matches!(real, 0xde1 | CUBE) {
            match internal { 0x84ed => 0x83f0, 0x84ee => 0x83f3, _ => internal }
        } else { internal };
    let legacy = legacy_level(real, f) || model_type(f) == 0;
    let general = !legacy || !legacy_layout(format, ty);
    if !copy {
        let error = transfer_error(f, format, ty, legacy);
        if error != 0 { return c.fail(error); }
    }
    if sub && old.token == 0 { return c.fail(INVALID_OPERATION); }
    if model_type(f) == 0 || level >= 14 || (w | h | d) > i32::MAX as u32
        || border > legacy as u32 || (!sub && real == CUBES && (w != h || d % 6 != 0))
    {
        return c.fail(INVALID_VALUE);
    }
    if sub && (!inside(x, w, old.w) || !inside(y, h, s.height(old))
        || !inside(z, d, s.depth(old))) {
        return c.fail(INVALID_VALUE);
    }
    let fits = fits_image(real, w, h, d);
    if !fits && !test { return c.fail(INVALID_VALUE); }
    if (real == VOLUME && (depth_width(f) != 0 || f == 0x8d48))
        || (copy && model_format(f) != colour_format(model_format(f)))
    {
        return c.fail(INVALID_OPERATION);
    }
    if test {
        let book = &mut c.names().book;
        if !fits { book.retire(book.index(owner, key)); return 0; }
        let Some(offset) = book.reserve(c.capacity(), 0, 1) else { return CAPACITY };
        book.define(owner, key, target, f, border, w, h, d, offset, 0);
        return 0;
    }
    let empty = w == 0 || h == 0 || d == 0;
    let pixel = pixel_width(format, ty);
    let src = if c.phase != 0 {
        if sub && internal != f { return UNSUPPORTED; }
        if at != 0 && image_size(real, f, w, h, d) != room as u64 { return BAD_CONTEXT; }
        at
    } else if copy && (depth_width(f) != 0 || f == 0x8d48) {
        // The reference leaves a depth or stencil copy unchanged, or blank
        // for a new level. It has no colour-to-depth conversion.
        if sub { return 0; }
        0
    } else if copy {
        if !empty {
            let check = check_frame(c, at, room);
            if check != 0 { return check; }
        }
        at
    } else {
        if !general && matches!(format, 0x1900 | STENCIL_INDEX) { return UNSUPPORTED; }
        let needed = c.client.extent(false, general, w, h, d, pixel);
        let check = c.check_pixels(false, at, room, needed);
        if check != 0 { return c.pixel_status(check); }
        c.pixel_address(false, at)
    };
    if sub && (src == 0 || empty) { return 0; }
    if sub && old.device != 0 && c.list.mode != COMPILE { return NEED_PIXELS; }
    let width = if sub { old.w } else { w };
    let height = if sub { old.h } else { h };
    let depth = if sub { old.d } else { d };
    let rim = if sub { old.border } else { border };
    let size = image_size(real, f, width, height, depth);
    let auto = rim == 0 && s.get(real, 0x8191) != 0.0 && s.get(real, 0x813c) == level as f64;
    let steps = if auto { chain_steps(real, width, height, depth)
        .min((s.get(real, 0x813d) - level as f64) as u32) } else { 0 };
    if (expand || steps != 0) && (s.root != 0 || book.settings.iter().any(|v|
        v.owner != 0 && v.root != 0 && v.root as u64 == owner)) { return UNSUPPORTED; }
    let reuse = !expand && old.token != 0 && old.held == 0 && old.length as u64 == size;
    let need = if reuse { 0 } else { size };
    let total = need + chain_size(real, f, width, height, depth, 1, steps);
    let space = if c.list.mode == COMPILE { 0 } else {
        let Some(space) = book.reserve(c.capacity(), total, steps + 1) else { return CAPACITY };
        space
    };
    let prior_offset = old.offset;
    let root = s.storage(owner);
    let root_key = if sub { old.key } else { key };
    let root_target = if sub { old.target } else { real };
    let root_format = if sub { old.internal } else { f };
    let first_row = if root_target == ROWS { s.layer } else { 0 };
    let first_slice = if root_target == CUBE { 0 } else { s.slice(face_of(target)) };
    let mut stored = src;
    if c.list.mode != 0 {
        let bytes = if src == 0 { 0 } else { image_size(real, f, w, h, d) };
        let block = c.room_for(bytes);
        if block < 0 { return block; }
        let data = c.save_data(Op::Upload as u32, block as u32, bytes as u32);
        if data != 0 {
            let v = c.tail();
            v[0] = dims as f64;
            v[1] = target as f64;
            v[2] = level as f64;
            v[3] = f as f64;
            v[4] = x as f64;
            v[5] = y as f64;
            v[6] = z as f64;
            v[7] = w as f64;
            v[8] = h as f64;
            v[9] = d as f64;
            v[10] = border as f64;
            v[11] = format as f64;
            v[12] = ty as f64;
            v[13] = sub as u32 as f64;
            v[14] = copy as u32 as f64;
            if bytes != 0 {
                fill_upload(c, data, w, h, 0, 0, 0, w, h, d, f, format, ty, src,
                    legacy, general, copy, fx, fy, c.phase != 0);
                stored = data;
            }
        }
        if c.list.mode == COMPILE { return 0; }
    }
    let offset = if reuse { prior_offset } else { space };
    let dst = c.pixel_base() + offset as u64;
    if sub && !reuse && c.phase != TRIAL {
        let prior = c.pixel_base() + prior_offset as u64;
        if expand {
            expand_blocks(prior, dst, width, height, f);
        } else {
            duplicate(dst, prior, size as u32);
        }
    }
    if c.phase != TRIAL && c.list.mode != COMPILE {
        if stored == 0 { blank_image(dst, f, size as u32); }
        else {
            fill_upload(c, dst, width, height, x, y + first_row, z + first_slice,
                w, h, d, f, format, ty, stored,
                legacy, general, copy, fx, fy, c.phase != 0 || c.list.mode != 0);
        }
    }
    c.names().book.define(root, root_key, root_target, root_format, rim, width, height,
        depth, offset, size as u32);
    if sub && matches!(f, 0x83f0..=0x83f3) { c.names().book.alter(root, root_key); }
    c.names().edit(c.group).first = 1;
    make_chain(c, owner, key, real, f, width, height, depth, 1, steps, dst, space + need as u32);
    0
}

// Compilation freezes the same converted texels as an immediate definition.
// Replaying the stored rows never reads the new client's pixel store or PBO.
unsafe fn fill_upload(c: &Context, dst: u64, width: u32, height: u32,
    x: u32, y: u32, z: u32, w: u32, h: u32, d: u32, f: u32, format: u32, ty: u32, src: u64,
    legacy: bool, general: bool, copy: bool, fx: i32, fy: i32, stored: bool)
{
    let pixel = pixel_width(format, ty);
    if w != 0 && h != 0 && d != 0 {
        let stride = model_width(f);
        let direct = stored || !copy && legacy_base(f) == 0 && model_format(f) == format
            && model_type(f) == ty && !matches!(f, 0x8f94..=0x8f9b | 0x81a7 | 0x8dbc | 0x8dbe)
            && !matches!(colour_format(format), RGB | Z_STENCIL)
            && c.client.unpack_swap == 0;
        for layer in 0..d {
            for row in 0..h {
                let into = ((layer + z) * height + y + row) * width + x;
                let start = dst + (into * stride) as u64;
                let source = if stored {
                    src + ((layer as u64 * h as u64 + row as u64) * w as u64 * stride as u64)
                } else if copy { src } else { src
                    + c.client.row_start(false, general, w, h, pixel, row, layer) };
                if direct {
                    core::ptr::copy_nonoverlapping(source as *const u8, start as *mut u8,
                        (w * stride) as usize);
                    continue;
                }
                for col in 0..w {
                    let p = if copy { src } else { source + (col * pixel) as u64 };
                    unpack_texel(c, start + (col * stride) as u64, p, f, format, ty, legacy,
                        general, copy, fx as i64 + col as i64, fy as i64 + row as i64);
                }
            }
        }
    }
}

pixels!(glTexImage1D(c, target: u32, level: u32, f: u32, w: u32, border: u32, format: u32,
    ty: u32, lo: u32, hi: u32, room: u32), false, {
    upload(c, 1, target, level, f, 0, 0, 0, w, 1, 1, border, format, ty, address(lo, hi),
        room, false, false, 0, 0)
});
pixels!(glTexImage2D(c, target: u32, level: u32, f: u32, w: u32, h: u32, border: u32,
    format: u32, ty: u32, lo: u32, hi: u32, room: u32), false, {
    upload(c, 2, target, level, f, 0, 0, 0, w, h, 1, border, format, ty, address(lo, hi),
        room, false, false, 0, 0)
});
pixels!(glTexImage3D(c, target: u32, level: u32, f: u32, w: u32, h: u32, d: u32,
    border: u32, format: u32, ty: u32, lo: u32, hi: u32, room: u32), false, {
    upload(c, 3, target, level, f, 0, 0, 0, w, h, d, border, format, ty, address(lo, hi),
        room, false, false, 0, 0)
});
pixels!(glTexSubImage1D(c, target: u32, level: u32, x: u32, w: u32, format: u32, ty: u32,
    lo: u32, hi: u32, room: u32), false, {
    upload(c, 1, target, level, 0, x, 0, 0, w, 1, 1, 0, format, ty, address(lo, hi),
        room, true, false, 0, 0)
});
pixels!(glTexSubImage2D(c, target: u32, level: u32, x: u32, y: u32, w: u32, h: u32,
    format: u32, ty: u32, lo: u32, hi: u32, room: u32), false, {
    upload(c, 2, target, level, 0, x, y, 0, w, h, 1, 0, format, ty, address(lo, hi),
        room, true, false, 0, 0)
});
pixels!(glTexSubImage3D(c, target: u32, level: u32, x: u32, y: u32, z: u32, w: u32,
    h: u32, d: u32, format: u32, ty: u32, lo: u32, hi: u32, room: u32), false, {
    upload(c, 3, target, level, 0, x, y, z, w, h, d, 0, format, ty, address(lo, hi),
        room, true, false, 0, 0)
});
pixels!(glCopyTexImage1D(c, target: u32, level: u32, f: u32, x: i32, y: i32, w: u32,
    border: u32, lo: u32, hi: u32, room: u32), false, {
    upload(c, 1, target, level, f, 0, 0, 0, w, 1, 1, border, RGBA, U8, address(lo, hi),
        room, false, true, x, y)
});
pixels!(glCopyTexSubImage1D(c, target: u32, level: u32, x: u32, fx: i32, fy: i32,
    w: u32, lo: u32, hi: u32, room: u32), false, {
    upload(c, 1, target, level, 0, x, 0, 0, w, 1, 1, 0, RGBA, U8, address(lo, hi),
        room, true, true, fx, fy)
});
pixels!(glCopyTexImage2D(c, target: u32, level: u32, f: u32, x: i32, y: i32, w: u32, h: u32,
    border: u32, lo: u32, hi: u32, room: u32), false, {
    upload(c, 2, target, level, f, 0, 0, 0, w, h, 1, border, RGBA, U8, address(lo, hi),
        room, false, true, x, y)
});
pixels!(glCopyTexSubImage2D(c, target: u32, level: u32, x: u32, y: u32, fx: i32, fy: i32,
    w: u32, h: u32, lo: u32, hi: u32, room: u32), false, {
    upload(c, 2, target, level, 0, x, y, 0, w, h, 1, 0, RGBA, U8, address(lo, hi),
        room, true, true, fx, fy)
});
pixels!(glCopyTexSubImage3D(c, target: u32, level: u32, x: u32, y: u32, z: u32, fx: i32,
    fy: i32, w: u32, h: u32, lo: u32, hi: u32, room: u32), false, {
    upload(c, 3, target, level, 0, x, y, z, w, h, 1, 0, RGBA, U8, address(lo, hi),
        room, true, true, fx, fy)
});

unsafe fn pack_lane(c: &Context, from: u64, f: u32, k: u32, transfer: bool) -> f64 {
    let v = decode(from, model_format(f), model_type(f), k, false, false);
    if transfer { c.transferred(v, k) } else { v }
}

// Bound legacy reads apply the colour transfer and table 6.1. Named box
// reads copy the model bytes first and pack them without that transformation.
unsafe fn pack_texel(c: &Context, from: u64, to: u64, f: u32, format: u32, ty: u32,
    swap: bool, transfer: bool, named: bool)
{
    let base = if named { 0 } else { legacy_base(f) };
    let red = pack_lane(c, from, f, 0, transfer);
    let alpha = if base == INTENSITY { 1.0 } else { pack_lane(c, from, f, 3, transfer) };
    if matches!(base, LUMINANCE | LA | INTENSITY) {
        encode(to, format, ty, swap, red, 0.0, 0.0, alpha);
    } else {
        encode(to, format, ty, swap, red, pack_lane(c, from, f, 1, transfer),
            pack_lane(c, from, f, 2, transfer), alpha);
    }
}

const BOUND_READ: u32 = 0;
const ROBUST_READ: u32 = 1;
const NAMED_READ: u32 = 2;
const BOX_READ: u32 = 3;

unsafe fn get_image(c: &mut Context, mode: u32, object: u32, level: u32,
    x: u32, y: u32, z: u32, width: u32, height: u32, depth: u32,
    format: u32, ty: u32, size: i32, at: u64, room: u32) -> i32
{
    let named = mode >= NAMED_READ;
    let robust = mode != BOUND_READ;
    let boxed = mode == BOX_READ;
    let names = c.catalog();
    let texture = names.row(names.find(TEX, c.group, object));
    let target = if named { texture.target } else { object };
    if named && texture.target == 0 {
        return c.fail(if boxed { INVALID_VALUE } else { INVALID_OPERATION });
    }
    if (!named && target == CUBE) || proxy(target)
        || (dimensions(target) == 0 && !matches!(target, 0x9100 | 0x9102))
    {
        return c.fail(INVALID_ENUM);
    }
    let serial = texture.serial;
    let owner = if named { serial as u64 } else { c.texture_id(target) };
    if owner == 0 { return c.fail(INVALID_ENUM); }
    if mode == ROBUST_READ && c.texture_name(target) == 0 { return 0; }
    if robust && level >= 14 { return c.fail(INVALID_VALUE); }
    let cube = texture_target(target) == CUBE;
    let face = if named { z } else { face_of(target) };
    let first = if robust { level } else { image_key(target, level) };
    let book = &c.catalog().book;
    let s = book.setting(owner);
    let row = book.source(owner, first);
    let absent = row.token == 0;
    if absent && robust { return 0; }
    if !absent && ((s.root != 0 && s.view != texture_target(target))
        || (s.root == 0 && row.target != texture_target(target))) { return BAD_CONTEXT; }
    let f = s.internal(row);
    let legacy = legacy_level(target, f) && s.root == 0;
    let general = robust || !legacy || !legacy_layout(format, ty);
    if absent && !legacy_layout(format, ty) { return c.fail(INVALID_ENUM); }
    let error = transfer_error(f, format, ty, !robust && (absent || legacy));
    if error != 0 { return c.fail(error); }
    if absent { return c.fail(INVALID_VALUE); }
    if format == 0x1900 { return UNSUPPORTED; }
    let w = if boxed { width } else { row.w };
    let h = if boxed { height } else { s.height(row) };
    let d = if boxed { depth } else if cube && named { 6 } else { s.depth(row) };
    if !inside(x, w, row.w) || !inside(y, h, s.height(row))
        || !inside(z, d, if cube { 6 } else { s.depth(row) })
    {
        return c.fail(INVALID_VALUE);
    }
    let pixel = pixel_width(format, ty);
    let bytes = c.client.extent(true, general, w, h, d, pixel);
    if robust && (size < 0 || bytes > size as u64) { return c.fail(INVALID_OPERATION); }
    if bytes == 0 && !general && matches!(ty, U8 | U16 | U32 | F32)
        && matches!(format, RED..=LA | BGR | BGRA)
    {
        return c.pack_padding(at, room, w, h, pixel);
    }
    if bytes == 0 { return 0; }
    for i in 0..if cube { d } else { 1 } {
        let source = book.source(owner, if cube { (face + i) * 32 + level } else { level });
        if source.token == 0 || s.internal(source) != f || source.blocks != row.blocks
            || source.w != row.w || source.h != row.h
            || source.target != row.target || source.d != row.d
            || proxy(source.target) || source.d == 0
        {
            return c.fail(INVALID_OPERATION);
        }
        if source.device != 0 { return NEED_PIXELS; }
    }
    let status = c.check_pixels(true, at, room, bytes);
    if status != 0 { return c.pixel_status(status); }
    let out = c.pack_at(at);
    if out == 0 { return 0; }
    write_bytes(out as *mut u8, 0, bytes as usize);
    let stride = model_width(f);
    let swap = general && c.client.pack_swap != 0;
    for layer in 0..d {
        let key = if cube { (face + layer) * 32 + level } else { level };
        let book = &c.catalog().book;
        let src = book.source(owner, key);
        let s = book.setting(owner);
        let slice = if src.target == CUBE { 0 } else if cube { s.slice(face + layer) }
            else { s.slice(0) + z + layer };
        let y = if src.target == ROWS { s.layer + y } else { y };
        let start = c.pixel_base() + src.offset as u64;
        for j in 0..h {
            let from = start + ((slice * src.h + y + j) as u64 * src.w as u64 + x as u64)
                * stride as u64;
            let to = out + c.client.row_start(true, general, w, h, pixel, j, layer);
            for i in 0..w {
                let dst = to + (i * pixel) as u64;
                if src.blocks != 0 {
                    // rgbaOf decodes an array as one tall image. The raw getter
                    // still observes the padding to a full block in every slice.
                    let first = if cube || src.target == CUBE { slice } else { s.slice(0) };
                    let line = (slice - first) * src.h + y + j;
                    let rgba = decode_block(start, src, f, x + i, line, first);
                    encode(dst, format, ty, swap, block_lane(c, rgba, 0, robust),
                        block_lane(c, rgba, 1, robust), block_lane(c, rgba, 2, robust),
                        block_lane(c, rgba, 3, robust));
                } else {
                    pack_texel(c, from + (i * stride) as u64, dst,
                        f, format, ty, swap, legacy && !robust, robust);
                }
            }
        }
    }
    c.mirror_pack(at, bytes);
    bytes as i32
}

pixels!(glGetTexImage(c, target: u32, level: u32, format: u32, ty: u32,
    lo: u32, hi: u32, room: u32), false, {
    get_image(c, BOUND_READ, target, level, 0, 0, 0, 0, 0, 0, format, ty, 0, address(lo, hi), room)
});
pixels!(glGetnTexImage(c, target: u32, level: u32, format: u32, ty: u32, size: i32,
    lo: u32, hi: u32, room: u32), false, {
    get_image(c, ROBUST_READ, target, level, 0, 0, 0, 0, 0, 0, format, ty, size,
        address(lo, hi), room)
});
pixels!(glGetTextureImage(c, name: u32, level: u32, format: u32, ty: u32, size: i32,
    lo: u32, hi: u32, room: u32), false, {
    get_image(c, NAMED_READ, name, level, 0, 0, 0, 0, 0, 0, format, ty, size,
        address(lo, hi), room)
});
pixels!(glGetTextureSubImage(c, name: u32, level: u32, x: u32, y: u32, z: u32,
    w: u32, h: u32, d: u32, format: u32, ty: u32, size: i32,
    lo: u32, hi: u32, room: u32), false, {
    get_image(c, BOX_READ, name, level, x, y, z, w, h, d, format, ty, size,
        address(lo, hi), room)
});

unsafe fn read_frame(c: &mut Context, x: i32, y: i32, w: u32, h: u32, format: u32, ty: u32,
    bounded: bool, size: i32, at: u64, room: u32, frame: u64, frame_room: u32) -> i32
{
    if (w | h) > i32::MAX as u32 { return c.fail(INVALID_VALUE); }
    let depth = format == Z_COMPONENT;
    let pixel = pixel_width(format, ty);
    let bytes = c.client.extent(true, false, w, h, 1, pixel);
    if bounded && w != 0 && h != 0 && (size < 0 || (legacy_layout(format, ty)
        && !matches!(format, 0x1900 | STENCIL_INDEX) && bytes > size as u64))
    {
        return c.fail(INVALID_OPERATION);
    }
    if matches!(format, 0x1900 | STENCIL_INDEX) || (depth && c.depth_bits == 0) {
        return c.fail(INVALID_OPERATION);
    }
    if !matches!(format, Z_COMPONENT..=LA | BGR | BGRA) || !matches!(ty, U8 | U16 | U32 | F32) {
        return c.fail(INVALID_ENUM);
    }
    if bytes == 0 { return c.pack_padding(at, room, w, h, pixel); }
    let check = c.check_pixels(true, at, room, bytes);
    if check != 0 { return c.pixel_status(check); }
    let check = check_frame(c, frame, frame_room);
    if check != 0 { return check; }
    let frame_end = frame + c.frame_width as u64 * c.frame_height as u64 * 4;
    if c.objects.buffers[2] == 0 && at != 0 && at < frame_end && at + bytes > frame {
        return BAD_OUTPUT;
    }
    let out = c.pack_at(at);
    if out == 0 { return 0; }
    write_bytes(out as *mut u8, 0, bytes as usize);
    for j in 0..h {
        let to = out + c.client.row_start(true, false, w, h, pixel, j, 0);
        for i in 0..w {
            let fx = x as i64 + i as i64;
            let fy = y as i64 + j as i64;
            let p = to + (i * pixel) as u64;
            let r = frame_channel(c, frame, fx, fy, 0, depth);
            if depth { encode(p, RED, ty, false, r, 0.0, 0.0, 0.0); }
            else {
                encode(p, format, ty, false, r, frame_channel(c, frame, fx, fy, 1, false),
                    frame_channel(c, frame, fx, fy, 2, false),
                    frame_channel(c, frame, fx, fy, 3, false));
            }
        }
    }
    c.mirror_pack(at, bytes);
    bytes as i32
}

pixels!(glReadPixels(c, x: i32, y: i32, w: u32, h: u32, format: u32, ty: u32,
    lo: u32, hi: u32, room: u32, src: u32, high: u32, available: u32), false, {
    read_frame(c, x, y, w, h, format, ty, false, 0, address(lo, hi), room,
        address(src, high), available)
});
pixels!(glReadnPixels(c, x: i32, y: i32, w: u32, h: u32, format: u32, ty: u32, size: i32,
    lo: u32, hi: u32, room: u32, src: u32, high: u32, available: u32), false, {
    read_frame(c, x, y, w, h, format, ty, true, size, address(lo, hi), room,
        address(src, high), available)
});

pixels!(pixelComplete(c, target: u32), false, {
    if texture_target(target) != target || (dimensions(target) == 0 && !multi(target)) {
        return 0;
    }
    image_complete(&c.catalog().book, c.texture_id(target), target)
});

fn image_complete(book: &ImageBook, owner: u64, target: u32) -> i32 {
    let s = book.setting(owner);
    let first = s.get(target, 0x813c);
    if first != first as u32 as f64 || first >= 32.0 { return 0; }
    let level = first as u32;
    let base = book.source(owner, level);
    if base.w == 0 || base.h == 0 || (target == CUBE && base.w != base.h) { return 0; }
    let mip = matches!(s.get(target, 0x2801) as u32, 0x2700..=0x2703);
    let last = s.get(target, 0x813d);
    if mip && first > last { return 0; }
    let rim = base.border * 2;
    let flat = matches!(target, ROWS | 0xde0);
    let w = base.w.saturating_sub(rim);
    let h = if flat { s.height(base) } else { s.height(base).saturating_sub(rim) };
    let steps = if mip { chain_steps(target, w, h, base.d).min((last - first) as u32) }
        else { 0 };
    for face in 0..if target == CUBE { 6 } else { 1 } {
        for step in 0..=steps {
            let row = book.source(owner, face * 32 + level + step);
            let width = if step == 0 { base.w } else { (w >> step).max(1) + rim };
            let height = if step == 0 || flat { s.height(base) } else { (h >> step).max(1) + rim };
            let depth = if step == 0 { s.depth(base) }
                else { mip_depth(target, s.depth(base), step) };
            if row.internal != base.internal || row.border != base.border
                || row.w != width || s.height(row) != height || s.depth(row) != depth
            {
                return 0;
            }
        }
    }
    1
}

// A texture buffer refers to the current store of its named buffer. The
// record consumer holds that particular store before publishing its token.
pixels!(pixelToken(c, target: u32, level: u32), false, {
    if target == TEX_BUFFER {
        let owner = c.texture_id(target);
        let names = c.catalog();
        let name = names.book.setting(owner).buffer;
        let serial = names.row(names.find(BUFFER, c.group, name)).serial;
        return names.book.image(serial as u64, BUFFER_KEY).token as i32;
    }
    if buffer_slot(target) < 15 {
        let owner = c.buffer_id(target);
        return c.catalog().book.image(owner, BUFFER_KEY).token as i32;
    }
    if (dimensions(target) == 0 && !multi(target)) || proxy(target) { return 0; }
    let owner = c.texture_id(target);
    c.catalog().book.source(owner, image_key(target, level)).token as i32
});

// Named reads and clears need a pending generation without disturbing unit bindings.
pixels!(pixelNamedToken(c, texture: u32, level: u32, face: u32), false, {
    let names = c.catalog();
    let row = names.row(names.find(TEX, c.group, texture));
    if level >= 32 || face >= 6 || (face != 0 && row.target != CUBE) { return 0; }
    names.book.source(row.serial as u64, face * 32 + level).token as i32
});

pixels!(pixelBufferImage(c, lo: u32, hi: u32, room: u32), false, {
    let owner = c.texture_id(TEX_BUFFER);
    let names = c.catalog();
    let s = names.book.setting(owner);
    let serial = names.row(names.find(BUFFER, c.group, s.buffer)).serial;
    let row = names.book.image(serial as u64, BUFFER_KEY);
    let left = row.length.saturating_sub(s.offset);
    let length = if s.size == 0 { left } else { left.min(s.size) };
    let f = s.internal;
    if f != 0 && !buffer_format(f) { return BAD_CONTEXT; }
    let stride = pixel_width(model_format(f), buffer_type(f));
    if stride == 0 || length < stride { return 0; }
    let count = (length / stride).min(8388608);
    let width = count.min(8192);
    let height = count.div_ceil(8192);
    let model = if stride == 12 { 16 } else { stride };
    let bytes = width * height * model;
    let dst = address(lo, hi);
    if !guest_grant(c, dst, room, bytes as u64) { return BAD_OUTPUT; }
    if row.device != 0 { return NEED_PIXELS; }
    let src = c.pixel_base() + row.offset as u64 + s.offset as u64;
    if model == stride {
        core::ptr::copy_nonoverlapping(src as *const u8, dst as *mut u8, (count * stride) as usize);
    } else {
        let alpha = if f == 0x8815 { 1.0f32.to_bits() } else { 1 };
        for i in 0..count {
            let to = dst + (i * model) as u64;
            core::ptr::copy_nonoverlapping((src + (i * stride) as u64) as *const u8,
                to as *mut u8, stride as usize);
            write_bits(to + stride as u64, 4, alpha, false);
        }
    }
    write_bytes((dst + (count * model) as u64) as *mut u8, 0, (bytes - count * model) as usize);
    bytes as i32
});

impl ImageBook {
    fn token_index(&self, token: u32) -> usize {
        self.active().iter().position(|v| v.token == token).map_or(0, |i| i + 1)
    }
}

// These entries belong to the directory. A draw can outlive its context.
#[no_mangle]
pub unsafe extern "C" fn pixelInfo(root: u32, token: u32, field: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    let book = &dir.names.book;
    if !book.valid(dir.pixel_bytes) { return BAD_CONTEXT; }
    let i = book.token_index(token);
    if i == 0 { return BAD_CONTEXT; }
    let row = &book.images[i & (IMAGES - 1)];
    let at = root as u64 * 4 + directoryBytes() as u64 + row.offset as u64;
    match field {
        0 => row.length as i32,
        1 => at as i32,
        2 => (at >> 32) as i32,
        3 => row.device as i32,
        4 => row.held as i32,
        5 => row.internal as i32,
        6 => row.w as i32,
        7 => row.h as i32,
        8 => row.d as i32,
        9 => row.blocks as i32,
        _ => BAD_OUTPUT,
    }
}

#[no_mangle]
pub unsafe extern "C" fn pixelHold(root: u32, token: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    let book = &mut dir.names.book;
    if !book.valid(dir.pixel_bytes) { return BAD_CONTEXT; }
    let i = book.token_index(token);
    if i == 0 { return 0; }
    let row = &mut book.images[i & (IMAGES - 1)];
    if row.device != 0 { return NEED_PIXELS; }
    if row.held >= i32::MAX as u32 { return CAPACITY; }
    row.held += 1;
    1
}

#[no_mangle]
pub unsafe extern "C" fn pixelRelease(root: u32, token: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    let book = &mut dir.names.book;
    if !book.valid(dir.pixel_bytes) { return BAD_CONTEXT; }
    let i = book.token_index(token);
    let row = &mut book.images[i & (IMAGES - 1)];
    if i == 0 || row.held <= row.queued { return 0; }
    row.held -= 1;
    if row.owner == 0 && row.held == 0 { book.retire(i); }
    1
}

#[no_mangle]
pub unsafe extern "C" fn pixelDevice(root: u32, token: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    let book = &dir.names.book;
    if !book.valid(dir.pixel_bytes) { return BAD_CONTEXT; }
    let i = book.token_index(token);
    let row = &book.images[i & (IMAGES - 1)];
    if i == 0 || row.held != 0 || row.device != 0 { return 0; }
    if book.issued >= i32::MAX as u32 { return CAPACITY; }
    if row.key == BUFFER_KEY && row.owner != 0 {
        let b = dir.names.row(dir.names.by_serial(BUFFER, row.owner as u32));
        if b.mapping.apart() { return BAD_BINDING; }
        let status = check_pin(dir, root, None, row, b.serial, &b.mapping, true);
        if status != 0 { return status; }
    }
    let book = &mut dir.names.book;
    let row = &mut book.images[i & (IMAGES - 1)];
    book.issued += 1;
    row.token = book.issued;
    row.device = 1;
    row.token as i32
}

#[no_mangle]
pub unsafe extern "C" fn pixelSupply(root: u32, token: u32, lo: u32, hi: u32, room: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    if !dir.names.book.valid(dir.pixel_bytes) { return BAD_CONTEXT; }
    let i = dir.names.book.token_index(token);
    if i == 0 || dir.names.book.images[i & (IMAGES - 1)].device == 0 { return 0; }
    let size = dir.names.book.images[i & (IMAGES - 1)].length;
    let src = address(lo, hi);
    if size > room || room > i32::MAX as u32 || !available(dir, root, None, src, size, false) {
        return BAD_OUTPUT;
    }
    let row = &dir.names.book.images[i & (IMAGES - 1)];
    if row.key == BUFFER_KEY && row.owner != 0 {
        let b = dir.names.row(dir.names.by_serial(BUFFER, row.owner as u32));
        let m = &b.mapping;
        if m.flags & 64 != 0 {
            let status = check_pin(dir, root, None, row, b.serial, m, false);
            if status != 0 { return status; }
            duplicate(m.at, src + m.offset as u64, m.length);
        }
    }
    let row = &mut dir.names.book.images[i & (IMAGES - 1)];
    let dst = root as u64 * 4 + directoryBytes() as u64 + row.offset as u64;
    core::ptr::copy_nonoverlapping(src as *const u8, dst as *mut u8, size as usize);
    row.device = 0;
    1
}

// A clear reads one tightly packed pixel, independently of UNPACK and its buffer.
// Validate the whole cube before replacing any face, including the ones held by draws.
unsafe fn clear_image(c: &mut Context, texture: u32, level: u32, boxed: bool,
    x: u32, y: u32, z: u32, width: u32, height: u32, depth: u32, format: u32, ty: u32,
    at: u64, room: u32) -> i32
{
    let names = c.catalog();
    let object = names.row(names.find(TEX, c.group, texture));
    if object.target == 0 { return c.fail(INVALID_OPERATION); }
    if level >= 14 { return c.fail(INVALID_VALUE); }
    let owner = object.serial as u64;
    let target = object.target;
    let cube = target == CUBE;
    let book = &names.book;
    let s = book.setting(owner);
    let top = book.source(owner, level);
    if top.token != 0 && ((s.root != 0 && s.view != target)
        || (s.root == 0 && top.target != target)) { return BAD_CONTEXT; }
    let f = s.internal(top);
    if top.token == 0 || top.blocks != 0
        || (matches!(f, 0x83f0..=0x83f3) && legacy_level(target, f))
    {
        return c.fail(INVALID_OPERATION);
    }
    let error = transfer_error(f, format, ty, false);
    if error != 0 { return c.fail(error); }
    let layers = if cube { 6 } else { s.depth(top) };
    let w = if boxed { width } else { top.w };
    let h = if boxed { height } else { s.height(top) };
    let d = if boxed { depth } else { layers };
    if (w | h | d) > i32::MAX as u32 { return c.fail(INVALID_VALUE); }
    if !inside(x, w, top.w) || !inside(y, h, s.height(top)) || !inside(z, d, layers) {
        return c.fail(INVALID_OPERATION);
    }
    if w == 0 || h == 0 || d == 0 { return 0; }
    if room > i32::MAX as u32 || (at != 0 && !guest_grant(c, at, room,
        pixel_width(format, ty) as u64))
    {
        return BAD_OUTPUT;
    }
    let owner = s.storage(owner);
    let level = top.key % 32;
    let y = if top.target == ROWS { y + s.layer } else { y };
    let cube = top.target == CUBE;
    let z = z + if cube { s.layer } else { s.slice(0) };
    if !inside(y, h, top.h) || !inside(z, d, if cube { 6 } else { top.d }) {
        return BAD_CONTEXT;
    }
    let faces = if cube { d } else { 1 };
    let first = if cube { z * 32 + level } else { level };
    let whole = w == top.w && h == top.h && (cube || d == top.d);
    let mut total = 0;
    for face in 0..faces {
        let row = book.image(owner, first + face * 32);
        if row.token == 0 || row.blocks != 0 || row.internal != top.internal
            || row.target != top.target || row.w != top.w || row.h != top.h || row.d != top.d
        {
            return c.fail(INVALID_OPERATION);
        }
        if !whole && row.device != 0 { return NEED_PIXELS; }
        if row.held != 0 { total += row.length as u64; }
    }
    let Some(mut space) = book.reserve(c.capacity(), total, faces) else { return CAPACITY };
    let r = if at == 0 { 0.0 } else { decode(at, format, ty, 0, false, false) };
    let g = if at == 0 { 0.0 } else { decode(at, format, ty, 1, false, false) };
    let b = if at == 0 { 0.0 } else { decode(at, format, ty, 2, false, false) };
    let a = if at == 0 { 0.0 } else { decode(at, format, ty, 3, false, false) };
    let base = if legacy_level(target, f) { legacy_base(f) } else { 0 };
    let stride = model_width(f);
    let start = if cube { 0 } else { z };
    let end = if cube { 1 } else { z + d };
    for face in 0..faces {
        let key = first + face * 32;
        let row = c.catalog().book.image(owner, key);
        let offset = if row.held != 0 { space } else { row.offset };
        let dst = c.pixel_base() + offset as u64;
        if row.held != 0 {
            if !whole {
                let src = c.pixel_base() + row.offset as u64;
                core::ptr::copy_nonoverlapping(src as *const u8, dst as *mut u8,
                    row.length as usize);
            }
            space += row.length;
        }
        for layer in start..end {
            for j in y..y + h {
                let into = ((layer * row.h + j) * row.w + x) * stride;
                let to = dst + into as u64;
                conform_model(to, f, base, r, g, b, a);
                let mut filled = stride;
                while filled < w * stride {
                    let bytes = filled.min(w * stride - filled);
                    core::ptr::copy_nonoverlapping(to as *const u8,
                        (to + filled as u64) as *mut u8, bytes as usize);
                    filled += bytes;
                }
            }
        }
        let border = row.border;
        let columns = row.w;
        let rows = row.h;
        let slices = row.d;
        let bytes = row.length;
        let target = row.target;
        let f = row.internal;
        c.names().book.define(owner, key, target, f, border, columns, rows, slices, offset, bytes);
    }
    0
}

pixels!(glClearTexImage(c, texture: u32, level: u32, format: u32, ty: u32,
    lo: u32, hi: u32, room: u32), false, {
    clear_image(c, texture, level, false, 0, 0, 0, 0, 0, 0, format, ty, address(lo, hi), room)
});
pixels!(glClearTexSubImage(c, texture: u32, level: u32, x: u32, y: u32, z: u32,
    w: u32, h: u32, d: u32, format: u32, ty: u32, lo: u32, hi: u32, room: u32), false, {
    clear_image(c, texture, level, true, x, y, z, w, h, d, format, ty, address(lo, hi), room)
});

// Shader names and program names occupy the same namespace. The serial identifies
// the object, the revision identifies the compiler inputs and the executable number
// identifies a successful link. None can roll over into a previous incarnation.
const GLSL_OBJECTS: usize = 40;
const MAX_LINK: usize = 32768;
const LINK_LAYOUT: u32 = 0x474c_4c01;
const LINK_HEAD: u32 = 18;
const RESOURCE: u32 = 20;
const UNIFORM: u32 = 0x92e1;
const BLOCK: u32 = 0x92e2;
const INPUTS: u32 = 0x92e3;
const OUTPUTS: u32 = 0x92e4;
const VARIABLE: u32 = 0x92e5;
const STORAGE: u32 = 0x92e6;
const COUNTERS: u32 = 0x92c0;
const VARYING: u32 = 0x92f4;
const FEEDBACK: u32 = 0x8c8e;
const PROGRAM: u32 = 0x8b40;
const SHADER: u32 = 0x8b48;
const NONE_INDEX: u32 = u32::MAX;
const STALE: i32 = -17;

#[repr(C)]
struct ShaderTable {
    issued: u32,
    objects: [ShaderObject; GLSL_OBJECTS],
}

#[repr(C)]
struct ShaderObject {
    group: u32,
    name: u32,
    serial: u32,
    revision: u32,
    stage: u32,
    deleted: u32,
    users: u32,
    success: u32,
    validated: u32,
    separable: u32,
    retrievable: u32,
    executable: u32,
    version: u32,
    attached: u32,
    shaders: [u32; 16],
    bindings: u32,
    requests: [LocationRequest; 32],
    log_size: u32,
    log: [u8; 2048],
    binary: u32,
    strings: u32,
    lengths: [u32; 64],
    length: u32,
    bytes: [u8; MAX_LINK],
    pins: u32,
    linked_count: u32,
    linked_shaders: [[u32; 5]; 16],
    feedback_mode: u32,
    varying_count: u32,
    varying_bytes: u32,
    varyings: [u8; 2048],
}

#[repr(C)]
struct LocationRequest {
    interface: u32,
    location: u32,
    index: u32,
    length: u32,
    name: [u8; 112],
}

fn stage_bit(stage: u32) -> u32 {
    match stage {
        0x8b31 => 1,
        0x8e88 => 2,
        0x8e87 => 4,
        0x8dd9 => 8,
        0x8b30 => 16,
        0x91b9 => 32,
        _ => 0,
    }
}

unsafe fn get_word(at: u64, i: u32) -> u32 {
    read_unaligned((at + i as u64 * 4) as *const u32)
}

unsafe fn put_word(at: u64, i: u32, v: u32) {
    write_unaligned((at + i as u64 * 4) as *mut u32, v);
}

unsafe fn duplicate(dst: u64, src: u64, bytes: u32) {
    if bytes != 0 {
        core::ptr::copy_nonoverlapping(src as *const u8, dst as *mut u8, bytes as usize);
    }
}

unsafe fn same_text(a: u64, b: u64, n: u32) -> bool {
    for k in 0..n as u64 {
        if *((a + k) as *const u8) != *((b + k) as *const u8) { return false; }
    }
    true
}

unsafe fn reserved_name(at: u64, length: u32) -> bool {
    length >= 3 && read_bits(at, 2, false) == 0x6c67 && *((at + 2) as *const u8) == b'_'
}

unsafe fn zero_suffix(at: u64, n: u32) -> bool {
    n >= 3 && read_bits(at + n as u64 - 3, 2, false) == 0x305b
        && *((at + n as u64 - 1) as *const u8) == b']'
}

impl ShaderObject {
    fn public(&self) -> bool { self.deleted == 0 || self.users != 0 }

    fn kind(&self) -> u32 { if self.stage == 0 { PROGRAM } else { SHADER } }

    fn data(&self) -> u64 { self.bytes.as_ptr() as u64 }

    fn holds(&self, serial: u32) -> bool {
        self.shaders.iter().take(self.attached as usize).any(|&v| v == serial)
    }

    fn check(&self, c: &mut Context, kind: u32) -> bool {
        if kind != 0 && self.kind() != kind {
            c.fail(INVALID_OPERATION);
            return false;
        }
        true
    }

    unsafe fn set_log(&mut self, src: u64, n: u32) {
        self.log_size = n;
        duplicate(self.log.as_mut_ptr() as u64, src, n);
    }
}

impl ShaderTable {
    // Keep both searches scalar. An out-of-line position iterator needs a Wasm stack frame.
    #[inline(always)]
    fn named(&self, group: u32, name: u32) -> Option<usize> {
        let mut i = 0;
        while i < self.objects.len() {
            let o = &self.objects[i];
            if o.group == group && o.name == name && o.public() { return Some(i); }
            i += 1;
        }
        None
    }

    #[inline(always)]
    fn serial(&self, group: u32, serial: u32) -> Option<usize> {
        let mut i = 0;
        while i < self.objects.len() {
            let o = &self.objects[i];
            if o.group == group && o.serial == serial { return Some(i); }
            i += 1;
        }
        None
    }

    #[inline(always)]
    fn lookup(&self, c: &mut Context, name: u32, kind: u32) -> Option<usize> {
        let Some(i) = self.named(c.group, name) else {
            c.fail(INVALID_VALUE);
            return None;
        };
        let o = self.objects.get(i)?;
        o.check(c, kind).then_some(i)
    }

    fn current(&self, c: &Context) -> bool {
        let r = &c.program;
        if r.serial == 0 { return r.name == 0; }
        self.objects.iter().any(|o| o.group == c.group && o.name == r.name
            && o.serial == r.serial && o.stage == 0 && o.users > 0 && o.executable != 0)
    }

    unsafe fn valid(&self, c: &Context) -> bool {
        if self.issued > i32::MAX as u32 || !self.current(c) { return false; }
        for (index, o) in self.objects.iter().enumerate() {
            if o.group != c.group { continue; }
            if o.serial == 0 || o.serial > o.revision || o.revision > self.issued
                || o.version > i32::MAX as u32 || o.executable > o.revision
                || self.objects.iter().take(index).any(|s| s.group == c.group
                    && ((s.name == o.name && s.public() && o.public()) || s.serial == o.serial))
                || o.executable > self.issued || o.name == 0 || o.name > GLSL_OBJECTS as u32
                || o.length > MAX_LINK as u32 || o.log_size > o.log.len() as u32
                || o.bindings > 32 || o.attached > 16 || o.users > SLOTS as u32
                || o.deleted | o.validated | o.success | o.separable | o.retrievable > 1
                || o.linked_count > 16 || o.pins > SLOTS as u32 * 64
                || (o.deleted != 0 && o.users == 0 && o.pins == 0)
                || (o.success != 0 && o.executable == 0)
            {
                return false;
            }
            if o.stage != 0 {
                if o.binary > 1 || o.binary != 0 && o.strings != 1 { return false; }
                if o.strings > 64 || o.lengths.iter().take(o.strings as usize)
                    .map(|&v| v as u64).sum::<u64>() != o.length as u64
                {
                    return false;
                }
                if stage_bit(o.stage) == 0 || o.attached | o.bindings != 0
                    || (o.version != 0) != (o.success != 0)
                    || o.users != self.objects.iter().filter(|p| p.group == c.group
                        && p.stage == 0 && p.holds(o.serial)).count() as u32
                {
                    return false;
                }
                continue;
            }
            if o.users > c.catalog().row(c.group).target || (o.validated != 0 && o.success == 0) {
                return false;
            }
            if !matches!(o.feedback_mode, 0 | 0x8c8c | 0x8c8d) || o.varying_count > 64
                || o.feedback_mode == 0x8c8d && o.varying_count > 4
                || o.feedback_mode == 0 && o.varying_count != 0
                || o.varying_bytes > o.varyings.len() as u32
                || varying_bytes(o.varyings.as_ptr() as u64, o.varying_count)
                    != o.varying_bytes as u64 { return false; }
            if o.executable == 0 {
                if o.length != 0 || o.linked_count != 0 { return false; }
            } else if !valid_link(o.data(), o.length, 0) || get_word(o.data(), 2) >= o.executable {
                return false;
            }
            for s in o.linked_shaders.iter().take(o.linked_count as usize) {
                if s[0] == 0 || s[0] > GLSL_OBJECTS as u32 || s[1] == 0 || s[1] >= o.executable
                    || stage_bit(s[2]) == 0 || s[3] >= o.executable || s[4] > i32::MAX as u32
                {
                    return false;
                }
            }
            for (k, &serial) in o.shaders.iter().take(o.attached as usize).enumerate() {
                if o.shaders.iter().take(k).any(|&v| v == serial)
                    || !self.objects.iter().any(|s| s.group == c.group && s.serial == serial
                        && s.stage != 0)
                {
                    return false;
                }
            }
            for r in o.requests.iter().take(o.bindings as usize) {
                if r.length > 112 || !valid_binding(r.interface, r.location, r.index) {
                    return false;
                }
            }
        }
        true
    }

    fn next(&mut self) -> u32 {
        self.issued += 1;
        self.issued
    }

    unsafe fn create(&mut self, c: &Context, stage: u32) -> i32 {
        if self.issued == i32::MAX as u32 { return CAPACITY; }
        let mut name = 1;
        while self.named(c.group, name).is_some() { name += 1; }
        let Some(o) = self.objects.iter_mut().find(|o| o.group == 0) else { return CAPACITY };
        write_bytes(o, 0, 1);
        self.issued += 1;
        o.group = c.group;
        o.name = name;
        o.serial = self.issued;
        o.revision = self.issued;
        o.stage = stage;
        c.names().edit(c.group).first = 1;
        name as i32
    }

    fn collect(&mut self, i: usize) {
        let Some(o) = self.objects.get(i) else { return };
        if o.public() { return; }
        let group = o.group;
        let count = o.attached;
        for k in 0..count {
            let Some(p) = self.objects.get(i) else { return };
            let serial = p.shaders[k as usize & 15];
            if let Some(s) = self.objects.iter_mut()
                .find(|s| s.group == group && s.serial == serial)
            {
                s.users -= 1;
                if s.users == 0 && s.deleted != 0 { s.group = 0; }
            }
        }
        if let Some(o) = self.objects.get_mut(i) {
            o.attached = 0;
            if o.pins == 0 { o.group = 0; }
        }
    }

    fn unbind(&mut self, c: &mut Context) {
        if c.program.serial == 0 { return; }
        if let Some(i) = self.serial(c.group, c.program.serial) {
            if let Some(p) = self.objects.get_mut(i) { p.users -= 1; }
            self.collect(i);
        }
        c.program.serial = 0;
        c.program.name = 0;
    }
}

macro_rules! shader_call {
    ($name:ident($c:ident, $t:ident $(, $arg:ident: $ty:ty)*), $body:block) => {
        call!($name($c $(, $arg: $ty)*), false, {
            let $t = &mut (*(($c.root as usize * 4) as *mut Directory)).shaders;
            if !$t.valid($c) { return BAD_CONTEXT; }
            $body
        });
    };
}

macro_rules! object {
    ($t:ident, $c:ident, $name:expr, $kind:expr) => {{
        let Some(i) = $t.lookup($c, $name, $kind) else { return 0 };
        let Some(o) = $t.objects.get_mut(i) else { return BAD_CONTEXT };
        o
    }};
}

shader_call!(glCreateShader(c, t, stage: u32), {
    if stage_bit(stage) == 0 { return c.fail(INVALID_ENUM); }
    t.create(c, stage)
});
shader_call!(glCreateProgram(c, t), { t.create(c, 0) });

// A one-stage program has no observable intermediate shader. Its transient
// shader takes the lowest free name until the program has taken the next.
shader_call!(programTicket(c, t), {
    if t.issued > i32::MAX as u32 - 2 { return CAPACITY; }
    (t.issued + 1) as i32
});

shader_call!(glCreateShaderProgramv(c, t, stage: u32, count: i32,
    src_lo: u32, src_hi: u32, src_room: u32, ticket: u32,
    lo: u32, hi: u32, length: u32, room: u32,
    log_lo: u32, log_hi: u32, log_length: u32, log_room: u32), {
    if count < 0 { return c.fail(INVALID_VALUE); }
    let mask = stage_bit(stage);
    if mask == 0 { return c.fail(INVALID_ENUM); }
    if ticket != 0 && ticket != t.issued + 1 { return STALE; }
    if t.issued > i32::MAX as u32 - 2 || count > 64 || length > MAX_LINK as u32
        || log_length > 2048 { return CAPACITY; }
    let src = address(src_lo, src_hi);
    let count = count as u32;
    if !name_span(c, src, src_room, count, 4) { return BAD_OUTPUT; }
    let mut total = 0u64;
    for k in 0..count { total += get_word(src, k) as u64; }
    if total > MAX_LINK as u64 { return CAPACITY; }
    let bytes = total as u32 + count * 4;
    if ticket == 0 {
        return if guest_grant(c, src, src_room, bytes as u64) { NEED_COMPILER }
            else { BAD_OUTPUT };
    }
    let at = address(lo, hi);
    let log = address(log_lo, log_hi);
    if !guest_grant(c, src, src_room, bytes as u64)
        || !guest_grant(c, at, room, length as u64)
        || !guest_grant(c, log, log_room, log_length as u64)
        || intersect(src, bytes, at, length) || intersect(src, bytes, log, log_length)
        || intersect(at, length, log, log_length)
        || (length != 0 && (!valid_link(at, length, ticket) || get_word(at, 4) != mask))
    {
        return BAD_OUTPUT;
    }
    let mut name = 1;
    while t.named(c.group, name).is_some() { name += 1; }
    name += 1;
    while t.named(c.group, name).is_some() { name += 1; }
    if name > GLSL_OBJECTS as u32 { return CAPACITY; }
    let Some(p) = t.objects.iter_mut().find(|o| o.group == 0) else { return CAPACITY };
    write_bytes(p, 0, 1);
    t.issued = ticket + 1;
    p.group = c.group;
    p.name = name;
    p.serial = ticket;
    p.revision = t.issued;
    p.separable = 1;
    p.set_log(log, log_length);
    if length != 0 {
        p.success = 1;
        p.executable = t.issued;
        p.length = length;
        duplicate(p.bytes.as_mut_ptr() as u64, at, length);
    }
    c.names().edit(c.group).first = 1;
    name as i32
});

macro_rules! shader_lifetime {
    ($delete:ident, $is:ident, $kind:expr) => {
        shader_call!($is(c, t, name: u32), {
            t.objects.iter().any(|o| o.group == c.group && o.name == name
                && o.public() && o.kind() == $kind) as i32
        });
        shader_call!($delete(c, t, name: u32), {
            if name == 0 { return 0; }
            let Some(i) = t.lookup(c, name, $kind) else { return 0 };
            let Some(o) = t.objects.get_mut(i) else { return BAD_CONTEXT };
            o.deleted = 1;
            t.collect(i);
            0
        });
    };
}
shader_lifetime!(glDeleteShader, glIsShader, SHADER);
shader_lifetime!(glDeleteProgram, glIsProgram, PROGRAM);

shader_call!(glDeleteObjectARB(c, t, name: u32), {
    if name == 0 { return 0; }
    let Some(i) = t.lookup(c, name, 0) else { return 0 };
    let Some(o) = t.objects.get_mut(i) else { return BAD_CONTEXT };
    o.deleted = 1;
    t.collect(i);
    0
});

listed!(glUseProgram(c, name: u32), false, {
    if c.capturing() { return c.fail(INVALID_OPERATION); }
    let t = c.shader_table();
    if !t.valid(c) { return BAD_CONTEXT; }
    if name == 0 {
        c.reset_choices();
        t.unbind(c);
        return 0;
    }
    let p = object!(t, c, name, PROGRAM);
    if p.success == 0 { return c.fail(INVALID_OPERATION); }
    c.reset_choices();
    if c.program.serial != p.serial {
        let serial = p.serial;
        p.users += 1;
        t.unbind(c);
        c.program.serial = serial;
        c.program.name = name;
    }
    0
});

call!(glGetHandleARB(c, q: u32), false, {
    if q != PROGRAM { return c.fail(INVALID_ENUM); }
    c.program.name as i32
});

fn attachment(c: &mut Context, t: &mut ShaderTable, program: u32, shader: u32, add: bool) -> i32 {
    let Some(i) = t.lookup(c, program, PROGRAM) else { return 0 };
    let Some(j) = t.lookup(c, shader, SHADER) else { return 0 };
    let Some(s) = t.objects.get(j) else { return BAD_CONTEXT };
    let serial = s.serial;
    let Some(p) = t.objects.get_mut(i) else { return BAD_CONTEXT };
    if p.holds(serial) == add { return c.fail(INVALID_OPERATION); }
    if t.issued == i32::MAX as u32 || (add && p.attached == 16) { return CAPACITY; }
    t.issued += 1;
    p.revision = t.issued;
    if add {
        p.shaders[p.attached as usize & 15] = serial;
        p.attached += 1;
    } else {
        let mut dst = 0usize;
        for k in 0..p.attached {
            let value = p.shaders[k as usize & 15];
            if value != serial {
                p.shaders[dst & 15] = value;
                dst += 1;
            }
        }
        p.attached -= 1;
    }
    let Some(s) = t.objects.get_mut(j) else { return BAD_CONTEXT };
    if add { s.users += 1; } else { s.users -= 1; }
    t.collect(j);
    0
}

shader_call!(glAttachShader(c, t, program: u32, shader: u32), {
    attachment(c, t, program, shader, true)
});
shader_call!(glDetachShader(c, t, program: u32, shader: u32), {
    attachment(c, t, program, shader, false)
});

shader_call!(glGetAttachedShaders(c, t, name: u32, max: i32, lo: u32, hi: u32, room: u32), {
    let Some(i) = t.lookup(c, name, PROGRAM) else { return 0 };
    let Some(p) = t.objects.get(i) else { return BAD_CONTEXT };
    if max < 0 { return c.fail(INVALID_VALUE); }
    let n = p.attached.min(max as u32);
    let at = address(lo, hi);
    if !name_span(c, at, room, n, 4) { return BAD_OUTPUT; }
    for k in 0..n {
        let serial = p.shaders[k as usize & 15];
        let s = t.objects.iter().find(|s| s.group == c.group && s.serial == serial);
        put_word(at, k, s.map_or(0, |s| s.name));
    }
    n as i32
});

// Inputs are counted bytes. Keeping the original string boundaries lets the compiler
// reproduce #line and diagnostics even when two shaders have the same joined source.
shader_call!(glShaderSource(c, t, name: u32, count: i32, lo: u32, hi: u32, room: u32), {
    if count < 0 { return c.fail(INVALID_VALUE); }
    let Some(i) = t.lookup(c, name, SHADER) else { return 0 };
    if count > 64 || t.issued == i32::MAX as u32 { return CAPACITY; }
    let at = address(lo, hi);
    let count = count as u32;
    if !name_span(c, at, room, count, 4) { return BAD_OUTPUT; }
    let mut n = 0u64;
    for k in 0..count { n += get_word(at, k) as u64; }
    if n > MAX_LINK as u64 { return CAPACITY; }
    if !guest_grant(c, at, room, n + 4 * count as u64) { return BAD_OUTPUT; }
    let revision = t.next();
    let Some(s) = t.objects.get_mut(i) else { return BAD_CONTEXT };
    s.revision = revision;
    s.binary = 0;
    s.strings = count;
    s.length = n as u32;
    duplicate(s.lengths.as_mut_ptr() as u64, at, count * 4);
    duplicate(s.bytes.as_mut_ptr() as u64, at + 4 * count as u64, n as u32);
    0
});

shader_call!(programRevision(c, t, name: u32), {
    object!(t, c, name, 0).revision as i32
});

shader_call!(programIdentity(c, t, name: u32, field: u32), {
    let o = object!(t, c, name, 0);
    match field {
        0 => o.serial as i32,
        1 => o.executable as i32,
        2 => o.version as i32,
        _ => BAD_OUTPUT,
    }
});

shader_call!(glCompileShader(c, t, name: u32, revision: u32, artifact: u32,
    lo: u32, hi: u32, length: u32, room: u32), {
    compile_result(c, t, name, revision, artifact, lo, hi, length, room, false)
});

unsafe fn compile_result(c: &mut Context, t: &mut ShaderTable, name: u32, revision: u32,
    artifact: u32, lo: u32, hi: u32, length: u32, room: u32, binary: bool) -> i32
{
    let Some(i) = t.lookup(c, name, SHADER) else { return 0 };
    let Some(s) = t.objects.get(i) else { return BAD_CONTEXT };
    if (s.binary != 0) != binary { return c.fail(INVALID_OPERATION); }
    if revision == 0 { return NEED_COMPILER; }
    if revision != s.revision { return STALE; }
    if artifact > i32::MAX as u32 { return BAD_OUTPUT; }
    let serial = s.serial;
    let mut holders = 0u32;
    for o in &t.objects {
        if o.group == c.group && o.holds(serial) { holders += 1; }
    }
    if length > 2048 || t.issued >= i32::MAX as u32 - holders { return CAPACITY; }
    let at = address(lo, hi);
    if !guest_grant(c, at, room, length as u64) { return BAD_OUTPUT; }
    let next = t.next();
    let Some(s) = t.objects.get_mut(i) else { return BAD_CONTEXT };
    s.revision = next;
    s.success = (artifact != 0) as u32;
    s.executable = next;
    s.version = artifact;
    s.set_log(at, length);
    for p in &mut t.objects {
        if p.group == c.group && p.holds(serial) {
            t.issued += 1;
            p.revision = t.issued;
        }
    }
    0
}

fn valid_binding(interface: u32, location: u32, index: u32) -> bool {
    if interface == INPUTS { return location < 16 && index == 0; }
    interface == OUTPUTS && ((index == 0 && location < 4) || (index == 1 && location == 0))
}

unsafe fn bind_location(c: &mut Context, t: &mut ShaderTable, name: u32, interface: u32,
    location: u32, index: u32, at: u64, length: u32, room: u32) -> i32
{
    if interface == INPUTS && location >= 16 { return c.fail(INVALID_VALUE); }
    let Some(i) = t.lookup(c, name, PROGRAM) else { return 0 };
    if !valid_binding(interface, location, index) { return c.fail(INVALID_VALUE); }
    if !guest_grant(c, at, room, length as u64) { return BAD_OUTPUT; }
    if reserved_name(at, length) { return c.fail(INVALID_OPERATION); }
    if length > 112 || t.issued == i32::MAX as u32 { return CAPACITY; }
    let Some(p) = t.objects.get_mut(i) else { return BAD_CONTEXT };
    let n = p.bindings as usize;
    let mut k = 0;
    while k < n {
        let Some(r) = p.requests.get(k) else { return BAD_CONTEXT };
        if r.interface == interface && r.length == length
            && same_text(r.name.as_ptr() as u64, at, length)
        {
            break;
        }
        k += 1;
    }
    let Some(r) = p.requests.get_mut(k) else { return CAPACITY };
    t.issued += 1;
    p.revision = t.issued;
    p.bindings += (k == n) as u32;
    r.interface = interface;
    r.location = location;
    r.index = index;
    r.length = length;
    duplicate(r.name.as_mut_ptr() as u64, at, length);
    0
}

shader_call!(glBindAttribLocation(c, t, name: u32, location: u32,
    lo: u32, hi: u32, length: u32, room: u32), {
    bind_location(c, t, name, INPUTS, location, 0, address(lo, hi), length, room)
});
shader_call!(glBindFragDataLocation(c, t, name: u32, location: u32,
    lo: u32, hi: u32, length: u32, room: u32), {
    bind_location(c, t, name, OUTPUTS, location, 0, address(lo, hi), length, room)
});
shader_call!(glBindFragDataLocationIndexed(c, t, name: u32, location: u32, index: u32,
    lo: u32, hi: u32, length: u32, room: u32), {
    bind_location(c, t, name, OUTPUTS, location, index, address(lo, hi), length, room)
});

shader_call!(glProgramParameteri(c, t, name: u32, q: u32, value: u32), {
    let p = object!(t, c, name, PROGRAM);
    if !matches!(q, 0x8257 | 0x8258) { return c.fail(INVALID_ENUM); }
    if value > 1 { return c.fail(INVALID_VALUE); }
    if q == 0x8257 { p.retrievable = value; } else { p.separable = value; }
    0
});
shader_call!(glGetProgramBinary(c, t, name: u32), {
    let _ = object!(t, c, name, PROGRAM);
    c.fail(INVALID_OPERATION)
});
shader_call!(glProgramBinary(c, t, name: u32, format: u32), {
    let _ = format;
    let _ = object!(t, c, name, PROGRAM);
    c.fail(INVALID_ENUM)
});

unsafe fn varying_bytes(at: u64, count: u32) -> u64 {
    let mut size = count as u64 * 4;
    for k in 0..count { size += get_word(at, k) as u64; }
    size
}

// Keep the next link's request separate from the installed executable. A
// compiler reading both packets checks the common revision before linking.
shader_call!(feedbackVaryings(c, t, name: u32, mode: u32, count: i32,
    lo: u32, hi: u32, room: u32), {
    let Some(i) = t.lookup(c, name, PROGRAM) else { return 0 };
    if !matches!(mode, 0x8c8c | 0x8c8d) { return c.fail(INVALID_ENUM); }
    if count < 0 || mode == 0x8c8d && count > 4 { return c.fail(INVALID_VALUE); }
    if count > 64 || t.issued == i32::MAX as u32 { return CAPACITY; }
    let count = count as u32;
    let at = address(lo, hi);
    if !name_span(c, at, room, count, 4) { return BAD_OUTPUT; }
    let bytes = varying_bytes(at, count);
    if !guest_grant(c, at, room, bytes) { return BAD_OUTPUT; }
    let Some(p) = t.objects.get_mut(i) else { return BAD_CONTEXT };
    if bytes > p.varyings.len() as u64 { return CAPACITY; }
    t.issued += 1;
    p.revision = t.issued;
    p.feedback_mode = mode;
    p.varying_count = count;
    p.varying_bytes = bytes as u32;
    duplicate(p.varyings.as_mut_ptr() as u64, at, bytes as u32);
    0
});

shader_call!(feedbackInputs(c, t, name: u32, lo: u32, hi: u32, room: u32), {
    let p = object!(t, c, name, PROGRAM);
    let bytes = p.varying_bytes + 12;
    let at = address(lo, hi);
    if room < bytes { return -(bytes as i32); }
    if !guest_grant(c, at, room, bytes as u64) { return BAD_OUTPUT; }
    put_word(at, 0, p.revision);
    put_word(at, 1, p.feedback_mode);
    put_word(at, 2, p.varying_count);
    duplicate(at + 12, p.varyings.as_ptr() as u64, p.varying_bytes);
    bytes as i32
});

// The linker sees a stable input generation, including each compilation's own
// artifact number. A reply is accepted only once against exactly that revision.
shader_call!(programInputs(c, t, name: u32, lo: u32, hi: u32, room: u32), {
    let Some(i) = t.lookup(c, name, 0) else { return 0 };
    let Some(p) = t.objects.get(i) else { return BAD_CONTEXT };
    let mut size = 20 + p.attached * 20;
    if p.stage != 0 { size += p.strings * 4 + p.length; }
    for r in p.requests.iter().take(p.bindings as usize) { size += 16 + r.length; }
    let at = address(lo, hi);
    if room < size { return -(size as i32); }
    if !guest_grant(c, at, room, size as u64) { return BAD_OUTPUT; }
    put_word(at, 0, p.serial);
    put_word(at, 1, p.revision);
    put_word(at, 2, p.stage);
    put_word(at, 3, if p.stage != 0 { p.strings } else { p.attached });
    put_word(at, 4, p.bindings);
    let mut dst = at + 20;
    if p.stage != 0 {
        duplicate(dst, p.lengths.as_ptr() as u64, p.strings * 4);
        duplicate(dst + p.strings as u64 * 4, p.data(), p.length);
    } else {
        for &serial in p.shaders.iter().take(p.attached as usize) {
            if let Some(s) = t.objects.iter().find(|s| s.group == p.group && s.serial == serial) {
                put_word(dst, 0, s.name);
                put_word(dst, 1, s.serial);
                put_word(dst, 2, s.stage);
                put_word(dst, 3, s.executable);
                put_word(dst, 4, s.version);
                dst += 20;
            }
        }
        for r in p.requests.iter().take(p.bindings as usize) {
            put_word(dst, 0, r.interface);
            put_word(dst, 1, r.location);
            put_word(dst, 2, r.index);
            put_word(dst, 3, r.length);
            duplicate(dst + 16, r.name.as_ptr() as u64, r.length);
            dst += 16 + r.length as u64;
        }
    }
    size as i32
});

#[no_mangle]
pub extern "C" fn programLayout() -> u32 { LINK_LAYOUT }
#[no_mangle]
pub extern "C" fn programHeaderWords() -> u32 { LINK_HEAD }
#[no_mangle]
pub extern "C" fn programResourceWords() -> u32 { RESOURCE }

fn interface_ok(i: u32) -> bool {
    matches!(i, UNIFORM..=STORAGE | COUNTERS | FEEDBACK | VARYING | 0x92e8..=0x92f3)
}

fn holder(i: u32) -> bool { matches!(i, BLOCK | STORAGE | COUNTERS | FEEDBACK) }

fn sampler_type(ty: u32) -> bool {
    matches!(ty, 0x8b5d..=0x8b64 | 0x8dc0..=0x8dc5 | 0x8dc9..=0x8dd8
        | 0x900c..=0x900f | 0x9108..=0x910d)
}

fn image_type(ty: u32) -> bool { (0x904c..=0x906c).contains(&ty) }

// High byte is the column count for a matrix, zero for scalars and vectors.
fn shape(ty: u32) -> u32 {
    if matches!(ty, F32 | F64 | I32 | U32 | 0x8b56 | 0x92db)
        || sampler_type(ty) || image_type(ty) { return 1; }
    if (0x8b50..=0x8b55).contains(&ty) { return 2 + (ty - 0x8b50) % 3; }
    if (0x8b57..=0x8b59).contains(&ty) { return ty - 0x8b55; }
    if (0x8dc6..=0x8dc8).contains(&ty) { return ty - 0x8dc4; }
    if (0x8ffc..=0x8ffe).contains(&ty) { return ty - 0x8ffa; }
    if (0x8b5a..=0x8b5c).contains(&ty) { return (ty - 0x8b58) * 257; }
    if (0x8f46..=0x8f48).contains(&ty) { return (ty - 0x8f44) * 257; }
    let k = if (0x8b65..=0x8b6a).contains(&ty) { ty - 0x8b65 }
        else if (0x8f49..=0x8f4e).contains(&ty) { ty - 0x8f49 }
        else { return 0 };
    let cols = 2 + k / 2;
    let row = 2 + k % 2;
    cols * 256 + row + (row >= cols) as u32
}

fn uniform_base(ty: u32) -> u32 {
    match ty {
        F64 | 0x8ffc..=0x8ffe | 0x8f46..=0x8f4e => F64,
        0x8b56..=0x8b59 => 0x8b56,
        U32 | 0x8dc6..=0x8dc8 => U32,
        I32 | 0x8b53..=0x8b55 => I32,
        _ if sampler_type(ty) || image_type(ty) => I32,
        _ => F32,
    }
}

fn lanes(ty: u32) -> u32 {
    let s = shape(ty);
    (s >> 8).max(1) * (s & 255)
}

fn vertex_slots(ty: u32) -> u32 {
    let s = shape(ty);
    (s >> 8).max(1) * if uniform_base(ty) == F64 && s & 255 > 2 { 2 } else { 1 }
}

unsafe fn resource(at: u64, i: u32) -> u64 {
    at + (LINK_HEAD + RESOURCE * i) as u64 * 4
}

unsafe fn locate_row(at: u64, interface: u32, index: u32) -> u64 {
    if at == 0 { return 0; }
    let mut k = 0;
    for i in 0..get_word(at, 5) {
        let r = resource(at, i);
        if get_word(r, 0) == interface {
            if k == index { return r; }
            k += 1;
        }
    }
    0
}

unsafe fn store_at(at: u64) -> u64 { resource(at, get_word(at, 5)) }

// Compatibility inputs have no GetAttribLocation result. Their canonical GL
// indices still select a precise current value and a conventional array slot.
unsafe fn builtin_index(at: u64, n: u32) -> u32 {
    if n < 8 { return NONE_INDEX; }
    let start = read_unaligned(at as *const u64);
    if n == 8 && start == u64::from_le_bytes(*b"gl_Color") { return 3; }
    if n == 9 {
        let last = *((at + 8) as *const u8);
        if start == u64::from_le_bytes(*b"gl_Verte") && last == b'x' { return 0; }
        if start == u64::from_le_bytes(*b"gl_Norma") && last == b'l' { return 2; }
    }
    if n == 11 && start == u64::from_le_bytes(*b"gl_FogCo")
        && read_bits(at + 8, 2, false) == 0x726f && *((at + 10) as *const u8) == b'd'
    {
        return 5;
    }
    if n == 17 {
        let middle = read_unaligned((at + 8) as *const u64);
        let last = *((at + 16) as *const u8);
        if start == u64::from_le_bytes(*b"gl_Secon")
            && middle == u64::from_le_bytes(*b"daryColo") && last == b'r' { return 4; }
        if start == u64::from_le_bytes(*b"gl_Multi")
            && middle == u64::from_le_bytes(*b"TexCoord") && (b'0'..=b'7').contains(&last)
        {
            return 8 + (last - b'0') as u32;
        }
    }
    NONE_INDEX
}

unsafe fn valid_link(at: u64, length: u32, revision: u32) -> bool {
    if length < LINK_HEAD * 4 || length > MAX_LINK as u32
        || get_word(at, 0) != LINK_LAYOUT || get_word(at, 1) != length
        || get_word(at, 2) == 0 || (revision != 0 && get_word(at, 2) != revision)
        || get_word(at, 3) == 0
    {
        return false;
    }
    let stages = get_word(at, 4);
    let count = get_word(at, 5);
    let words = get_word(at, 6);
    if stages == 0 || stages >= 64 || (stages & 32 != 0 && stages != 32)
        || count > 256 || words > 4096 || (LINK_HEAD + count * RESOURCE + words) * 4 > length
        || get_word(at, 17) > 1 || get_word(at, 13) > 0x10020
        || get_word(at, 13) & 0xffff > 32
    {
        return false;
    }
    let x = get_word(at, 7);
    let y = get_word(at, 8);
    let z = get_word(at, 9);
    if stages == 32 {
        if x > 256 || y > 256 || z > 64 || !(1..=256).contains(&(x * y * z)) {
            return false;
        }
    } else if x | y | z != 0 { return false; }
    let mut next = (LINK_HEAD + count * RESOURCE + words) * 4;
    let mut offset = 0;
    let mut blocks = 0;
    let mut storage = 0;
    let mut counters = 0;
    let mut samplers = 0;
    let mut images = 0;
    let mut assigned = 0u32;
    for i in 0..count {
        let r = resource(at, i);
        let class = get_word(r, 0);
        let n = get_word(r, 2);
        let ty = get_word(r, 3);
        let size = get_word(r, 4);
        let loc = get_word(r, 5);
        let block = get_word(r, 7);
        let binding = get_word(r, 13);
        let counter = get_word(r, 12);
        if !interface_ok(class) || get_word(r, 1) != next || n > length - next
            || (n == 0) != matches!(class, COUNTERS | FEEDBACK)
            || get_word(r, 6) & !stages != 0 || get_word(r, 11) > 1
            || get_word(r, 17) != 0 || get_word(r, 18) > 1 || get_word(r, 19) > 3
            || (matches!(class, INPUTS | OUTPUTS) && get_word(r, 14) > 1)
        {
            return false;
        }
        next += n;
        if (0x92e8..=0x92f3).contains(&class) {
            let uniform = class >= 0x92ee;
            let stage = (class - 0x92e8) % 6;
            if get_word(r, 6) != 1 << stage || loc >= (if uniform { 1024 } else { 256 })
                || size != 1 || ty != 0 || get_word(r, 14) != 0 { return false; }
            if uniform {
                if binding > 256 || binding * 4 > length - next { return false; }
                next += binding * 4;
            } else if binding != 0 { return false; }
            for j in 0..i {
                let prev = resource(at, j);
                if get_word(prev, 0) == class && (get_word(prev, 5) == loc
                    || (!uniform && get_word(prev, 5) > loc)) { return false; }
            }
            continue;
        }
        if holder(class) {
            let limit = match class { BLOCK => 24, STORAGE => 8, FEEDBACK => 4, _ => 1 };
            if binding >= limit || size > i32::MAX as u32 || loc != NONE_INDEX || ty != 0
                || (class == BLOCK && size > 16384) || (class == COUNTERS && size > 32)
                || (class == STORAGE && size > 1 << 27)
            {
                return false;
            }
            let element = get_word(r, 14);
            if class == BLOCK {
                if element > blocks { return false; }
                blocks += 1;
            } else if class == STORAGE {
                if element > storage { return false; }
                storage += 1;
            } else if class == COUNTERS { counters += 1; }
            continue;
        }
        // A subroutine uniform also has an active index, but no numeric storage.
        // Match its name after the entire resource list has been checked.
        if class == UNIFORM && ty == 0 {
            if size != 1 || block != NONE_INDEX || counter != NONE_INDEX || binding != 0
                || get_word(r, 14) != offset || get_word(r, 6) == 0 || loc > i32::MAX as u32 {
                return false;
            }
            continue;
        }
        if shape(ty) == 0 && !(class == VARYING && ty == 0) { return false; }
        if (size == 0 && class != VARIABLE && !(class == VARYING && ty == 0))
            || size > i32::MAX as u32 { return false; }
        if class == UNIFORM {
            if block != NONE_INDEX || counter != NONE_INDEX {
                if loc != NONE_INDEX || (block != NONE_INDEX && counter != NONE_INDEX)
                    || (counter != NONE_INDEX) != (ty == 0x92db)
                {
                    return false;
                }
                continue;
            }
            if loc > (i32::MAX as u32).saturating_sub(size)
                || get_word(r, 14) != offset || ty == 0x92db
                || size > words || lanes(ty) * size > words - offset
                || (size > 1 && !zero_suffix(at + get_word(r, 1) as u64, n))
            {
                return false;
            }
            if sampler_type(ty) || image_type(ty) {
                let limit = if sampler_type(ty) {
                    samplers += size;
                    16
                } else {
                    images += size;
                    8
                };
                for k in 0..size {
                    if get_word(store_at(at), offset + k) >= limit { return false; }
                }
            }
            for j in 0..i {
                let prev = resource(at, j);
                let start = get_word(prev, 5);
                if get_word(prev, 0) == UNIFORM && start != NONE_INDEX
                    && loc < start + get_word(prev, 4) && start < loc + size { return false; }
            }
            offset += size * lanes(ty);
        } else if class == INPUTS && stages & 1 != 0 {
            let text = at + get_word(r, 1) as u64;
            let builtin = reserved_name(text, n);
            let expected = if builtin { builtin_index(text, n) } else { loc };
            if binding >= 16 || binding != expected || builtin != (loc == NONE_INDEX)
                || size > (16 - binding) / vertex_slots(ty) || get_word(r, 6) != 1
                || uniform_base(ty) == 0x8b56 || sampler_type(ty) || image_type(ty)
                || ty == 0x92db
            {
                return false;
            }
            let slots = ((1u32 << (size * vertex_slots(ty))) - 1) << binding;
            if assigned & slots != 0 && get_word(r, 14) != 0 { return false; }
            assigned |= slots;
        } else if class == OUTPUTS && stages & 16 != 0 {
            let builtin = reserved_name(at + get_word(r, 1) as u64, n);
            if builtin != (loc == NONE_INDEX) || get_word(r, 6) != 16
                || (builtin && binding != NONE_INDEX)
                || (!builtin && (!valid_binding(OUTPUTS, loc, binding) || size > 4 - loc))
            {
                return false;
            }
        }
    }
    if next != length || offset != words || blocks > 20 || storage > 8 || counters > 1
        || images > 8 || samplers > 16 { return false; }
    for i in 0..count {
        let r = resource(at, i);
        let b = get_word(r, 7);
        let counter = get_word(r, 12);
        let class = get_word(r, 0);
        if sub_uniform(class) {
            let src = compatible(at, r);
            for k in 0..get_word(r, 13) {
                if sub_entry(at, class - 6, get_word(src, k)) == 0 { return false; }
            }
            continue;
        }
        if class == UNIFORM && get_word(r, 3) == 0 {
            let name = at + get_word(r, 1) as u64;
            let len = get_word(r, 2);
            let mut mask = 0;
            for k in 0..count {
                let other = resource(at, k);
                if sub_uniform(get_word(other, 0)) && get_word(other, 2) == len
                    && same_text(name, at + get_word(other, 1) as u64, len) {
                    mask |= get_word(other, 6);
                }
            }
            if mask != get_word(r, 6) { return false; }
            continue;
        }
        let reference = if class == VARIABLE { locate_row(at, STORAGE, b) }
            else if class != UNIFORM { continue }
            else if b != NONE_INDEX { locate_row(at, BLOCK, b) }
            else if counter != NONE_INDEX { locate_row(at, COUNTERS, counter) }
            else { continue };
        if reference == 0 || get_word(r, 5) != NONE_INDEX || get_word(reference, 14) != 0
            || get_word(r, 6) & !get_word(reference, 6) != 0 { return false; }
        let size = get_word(reference, 4) as u64;
        let start = get_word(r, 8) as u64;
        let last = get_word(r, 4).saturating_sub(1) as u64;
        let stride = get_word(r, 9) as u64;
        if start & 3 != 0 || (last > 0 && stride == 0)
            || start + last * stride + 4 > size
        {
            return false;
        }
    }
    true
}

// Write fixed GL diagnostics as immediates. No wasm data section needs relocation.
unsafe fn log_part(at: u64, bytes: u64, count: u32) {
    for k in 0..count {
        *((at + k as u64) as *mut u8) = (bytes >> (k * 8)) as u8;
    }
}

macro_rules! log_bytes {
    ($at:expr, $bytes:literal, $n:expr) => {{
        const BITS: u64 = u64::from_le_bytes(*$bytes);
        log_part($at, BITS, $n)
    }};
}

unsafe fn not_compiled(dst: u64, name: u32) -> u64 {
    log_bytes!(dst, b"ERROR: s", 8);
    log_bytes!(dst + 8, b"hader   ", 6);
    let at = dst + 14;
    if name >= 10 { *(at as *mut u8) = b'0' + (name / 10) as u8; }
    let at = at + (name >= 10) as u64;
    *(at as *mut u8) = b'0' + (name % 10) as u8;
    log_bytes!(at + 1, b" is not ", 8);
    log_bytes!(at + 9, b"compiled", 8);
    *((at + 17) as *mut u8) = 10;
    at + 18
}

unsafe fn requests_match(p: &ShaderObject, at: u64) -> bool {
    for i in 0..get_word(at, 5) {
        let r = resource(at, i);
        let class = get_word(r, 0);
        let location = get_word(r, 5);
        // A shader layout beats an API binding. Builtins have no assignable location.
        if !matches!(class, INPUTS | OUTPUTS) || get_word(r, 14) == 1 || location == NONE_INDEX {
            continue;
        }
        let src = at + get_word(r, 1) as u64;
        let mut n = get_word(r, 2);
        if zero_suffix(src, n) { n -= 3; }
        for b in p.requests.iter().take(p.bindings as usize) {
            if class == b.interface && b.length == n && same_text(b.name.as_ptr() as u64, src, n)
                && (b.location != location || (class == OUTPUTS && b.index != get_word(r, 13)))
            {
                return false;
            }
        }
    }
    true
}

shader_call!(glLinkProgram(c, t, name: u32, revision: u32, lo: u32, hi: u32, length: u32,
    room: u32, log_lo: u32, log_hi: u32, log_length: u32, log_room: u32), {
    let Some(i) = t.lookup(c, name, PROGRAM) else { return 0 };
    let Some(p) = t.objects.get(i) else { return BAD_CONTEXT };
    if c.capturing() && c.capture_program == p.executable { return c.fail(INVALID_OPERATION); }
    if revision == 0 { return NEED_COMPILER; }
    if revision != p.revision { return STALE; }
    if t.issued == i32::MAX as u32 || length > MAX_LINK as u32 || log_length > 2048 {
        return CAPACITY;
    }
    let at = address(lo, hi);
    let log = address(log_lo, log_hi);
    if !guest_grant(c, at, room, length as u64) || !guest_grant(c, log, log_room, log_length as u64)
        || (length != 0 && log_length != 0 && at < log + log_length as u64
            && log < at + length as u64)
    {
        return BAD_OUTPUT;
    }
    let mut stages = 0;
    let mut missing = false;
    let mut formats = 0;
    for s in &t.objects {
        if s.group == c.group && p.holds(s.serial) {
            formats |= 1u32 << (s.binary & 1);
            stages |= stage_bit(s.stage);
            missing |= s.success == 0;
        }
    }
    if length != 0 && (formats == 3 || missing || !valid_link(at, length, revision)
        || get_word(at, 4) != stages
        || !requests_match(p, at))
    {
        return BAD_OUTPUT;
    }
    let next = t.next();
    let Some(p) = t.objects.get_mut(i) else { return BAD_CONTEXT };
    p.revision = next;
    p.validated = 0;
    p.success = (length != 0) as u32;
    if formats == 3 {
        let dst = p.log.as_mut_ptr() as u64;
        log_bytes!(dst, b"ERROR: S", 8);
        log_bytes!(dst + 8, b"PIR-V sh", 8);
        log_bytes!(dst + 16, b"aders an", 8);
        log_bytes!(dst + 24, b"d shader", 8);
        log_bytes!(dst + 32, b"s from s", 8);
        log_bytes!(dst + 40, b"ource ar", 8);
        log_bytes!(dst + 48, b"e attach", 8);
        log_bytes!(dst + 56, b"ed toget", 8);
        log_bytes!(dst + 64, b"her\n    ", 4);
        p.log_size = 68;
    } else if missing {
        let count = p.attached;
        p.log_size = 0;
        for k in 0..count {
            let Some(p) = t.objects.get(i) else { return BAD_CONTEXT };
            let serial = p.shaders[k as usize & 15];
            let failed = t.objects.iter().find(|s| s.group == c.group && s.serial == serial
                && s.success == 0).map_or(0, |s| s.name);
            if failed != 0 {
                let Some(p) = t.objects.get_mut(i) else { return BAD_CONTEXT };
                let start = p.log.as_mut_ptr() as u64;
                let end = not_compiled(start + p.log_size as u64, failed);
                p.log_size = (end - start) as u32;
            }
        }
    } else {
        p.set_log(log, log_length);
        if length != 0 {
            p.executable = next;
            p.length = length;
            p.version = 0;
            duplicate(p.bytes.as_mut_ptr() as u64, at, length);
            // Detach, source replacement and recompilation cannot edit an installed link.
            p.linked_count = p.attached;
            let count = p.attached;
            for k in 0..count as usize {
                let Some(p) = t.objects.get(i) else { return BAD_CONTEXT };
                let serial = p.shaders[k & 15];
                if let Some(s) = t.objects.iter().find(|s| s.group == c.group && s.serial == serial)
                {
                    let name = s.name;
                    let stage = s.stage;
                    let compiled = s.executable;
                    let artifact = s.version;
                    let Some(p) = t.objects.get_mut(i) else { return BAD_CONTEXT };
                    let row = &mut p.linked_shaders[k & 15];
                    row[0] = name;
                    row[1] = serial;
                    row[2] = stage;
                    row[3] = compiled;
                    row[4] = artifact;
                }
            }
        }
    }
    c.reset_choices();
    0
});

impl ShaderObject {
    fn linked(&self) -> u64 { if self.length == 0 { 0 } else { self.data() } }
}

shader_call!(programExport(c, t, name: u32, lo: u32, hi: u32, room: u32), {
    let p = object!(t, c, name, PROGRAM);
    let at = address(lo, hi);
    if !guest_grant(c, at, room, p.length as u64) { return BAD_OUTPUT; }
    duplicate(at, p.data(), p.length);
    p.length as i32
});

// The JS validator compares dimension and shadow only. Array, multisample and
// sampled scalar kind select the texture target but do not change this comparison.
fn sampler_kind(ty: u32) -> u32 {
    if (0x8dc9..=0x8dd8).contains(&ty) {
        let n = (ty - 0x8dc9) & 7;
        return if n < 5 { n + 1 } else if n < 7 { n - 4 } else { 6 };
    }
    match ty {
        0x8b5d..=0x8b60 => ty - 0x8b5c,
        0x8b61 | 0x8dc3 => 9,
        0x8b62 | 0x8dc4 => 10,
        0x8b63 => 5,
        0x8b64 => 13,
        0x8dc0 => 1,
        0x8dc2 => 6,
        0x8dc5 => 12,
        0x900d => 12,
        0x900c | 0x900e | 0x900f => 4,
        _ => 2,
    }
}

unsafe fn samplers_agree(at: u64) -> bool {
    let mut units = 0u64;
    for i in 0..get_word(at, 5) {
        let r = resource(at, i);
        let ty = get_word(r, 3);
        if get_word(r, 0) != UNIFORM || get_word(r, 5) == NONE_INDEX || !sampler_type(ty) {
            continue;
        }
        let kind = sampler_kind(ty) as u64;
        for k in 0..get_word(r, 4) {
            let shift = get_word(store_at(at), get_word(r, 14) + k) * 4;
            let old = (units >> shift) & 15;
            if old != 0 && old != kind { return false; }
            units |= kind << shift;
        }
    }
    true
}

shader_call!(glValidateProgram(c, t, name: u32), {
    let p = object!(t, c, name, PROGRAM);
    let at = p.log.as_mut_ptr() as u64;
    p.validated = 0;
    if p.success == 0 {
        log_bytes!(at, b"ERROR: t", 8);
        log_bytes!(at + 8, b"he progr", 8);
        log_bytes!(at + 16, b"am is no", 8);
        log_bytes!(at + 24, b"t linked", 8);
        *((at + 32) as *mut u8) = 10;
        p.log_size = 33;
    } else if !samplers_agree(p.data()) {
        log_bytes!(at, b"ERROR: t", 8);
        log_bytes!(at + 8, b"wo sampl", 8);
        log_bytes!(at + 16, b"ers of d", 8);
        log_bytes!(at + 24, b"ifferent", 8);
        log_bytes!(at + 32, b" types u", 8);
        log_bytes!(at + 40, b"se one t", 8);
        log_bytes!(at + 48, b"exture u", 8);
        log_bytes!(at + 56, b"nit\n    ", 4);
        p.log_size = 60;
    } else {
        p.validated = 1;
        p.log_size = 0;
    }
    0
});

unsafe fn string_result(c: &mut Context, src: u64, length: u32, max: i32,
    dst: u64, room: u32) -> i32
{
    if max < 0 { return c.fail(INVALID_VALUE); }
    if max == 0 { return 0; }
    let n = length.min(max as u32 - 1);
    if !guest_grant(c, dst, room, n as u64 + 1) { return BAD_OUTPUT; }
    duplicate(dst, src, n);
    *((dst + n as u64) as *mut u8) = 0;
    n as i32
}

macro_rules! shader_text {
    ($name:ident, $kind:expr, $source:expr) => {
        shader_call!($name(c, t, name: u32, max: i32, lo: u32, hi: u32, room: u32), {
            let o = object!(t, c, name, $kind);
            if $source {
                let n = if o.binary == 0 { o.length } else { 0 };
                string_result(c, o.data(), n, max, address(lo, hi), room)
            } else {
                string_result(c, o.log.as_ptr() as u64, o.log_size, max, address(lo, hi), room)
            }
        });
    };
}

shader_text!(glGetShaderSource, SHADER, true);
shader_text!(glGetShaderInfoLog, SHADER, false);
shader_text!(glGetProgramInfoLog, PROGRAM, false);
shader_text!(glGetInfoLogARB, 0, false);

unsafe fn resource_stat(at: u64, interface: u32, property: u32) -> u32 {
    if at == 0 { return 0; }
    let mut count = 0;
    let mut most = 0;
    for i in 0..get_word(at, 5) {
        let r = resource(at, i);
        if get_word(r, 0) != interface { continue; }
        if property == 0x92f6 { most = most.max(get_word(r, 2) + 1); }
        if property == 0x92f8 { most = most.max(get_word(r, 13)); }
        if property == 0x8e47 { most = most.max(get_word(r, 5) + 1); }
        if property == 0x92f7 {
            most = most.max(members(at, r, count, 0, 0));
        }
        count += 1;
    }
    if property == 0x92f5 { count } else { most }
}

fn text_size(length: u32) -> u32 { length + (length != 0) as u32 }

unsafe fn parameter(c: &mut Context, o: &ShaderObject, arb: bool, q: u32,
    kind: u32, dst: u64, room: u32) -> i32
{
    let at = o.linked();
    let value = match q {
        0x8b4e if arb => o.kind(),
        0x8b4f if o.stage != 0 => o.stage,
        0x8b4f if arb => return c.fail(INVALID_OPERATION),
        0x8b80 => o.deleted,
        0x8b84 => text_size(o.log_size),
        0x8b81 if o.stage != 0 => o.success,
        0x9552 if o.stage != 0 => o.binary,
        0x8b88 if o.stage != 0 => if o.binary != 0 { 0 } else { text_size(o.length) },
        _ if o.stage != 0 => return c.fail(INVALID_ENUM),
        0x8b82 => o.success,
        0x8b83 => o.validated,
        0x8b85 => o.attached,
        0x8257 => o.retrievable,
        0x8258 => o.separable,
        0x8741 => 0,
        0x8b86 => resource_stat(at, UNIFORM, 0x92f5),
        0x8b87 => resource_stat(at, UNIFORM, 0x92f6),
        0x8b89 | 0x8b8a if at == 0 || get_word(at, 4) & 1 == 0 => 0,
        0x8b89 => resource_stat(at, INPUTS, 0x92f5),
        0x8b8a => resource_stat(at, INPUTS, 0x92f6),
        0x8a35 => resource_stat(at, BLOCK, 0x92f6),
        0x8a36 => resource_stat(at, BLOCK, 0x92f5),
        0x92d9 => resource_stat(at, COUNTERS, 0x92f5),
        0x8c7f => 0x8c8c + if at == 0 { 0 } else { get_word(at, 13) >> 16 },
        0x8c83 => resource_stat(at, VARYING, 0x92f5),
        0x8c76 => resource_stat(at, VARYING, 0x92f6),
        0x8916..=0x8918 => {
            if o.success == 0 || get_word(at, 4) & 8 == 0 { return c.fail(INVALID_OPERATION); }
            get_word(at, 10 + q - 0x8916)
        }
        0x8e75..=0x8e79 => {
            let mask = if q == 0x8e75 { 2 } else { 4 };
            if o.success == 0 || get_word(at, 4) & mask == 0 { return c.fail(INVALID_OPERATION); }
            get_word(at, 13 + q - 0x8e75) & 0xffff
        }
        0x8267 => {
            if o.success == 0 || get_word(at, 4) != 32 { return c.fail(INVALID_OPERATION); }
            return output(c, kind, dst, room, 3, false, get_word(at, 7) as f64,
                get_word(at, 8) as f64, get_word(at, 9) as f64, 0.0);
        }
        _ => return c.fail(INVALID_ENUM),
    };
    single(c, kind, dst, room, value as f64)
}

macro_rules! shader_parameter {
    ($name:ident, $object:expr, $type:expr) => {
        shader_call!($name(c, t, name: u32, q: u32, lo: u32, hi: u32, room: u32), {
            let o = object!(t, c, name, $object);
            parameter(c, o, $object == 0, q, $type, address(lo, hi), room)
        });
    };
}
shader_parameter!(glGetShaderiv, SHADER, INT);
shader_parameter!(glGetProgramiv, PROGRAM, INT);
shader_parameter!(glGetObjectParameterivARB, 0, INT);
shader_parameter!(glGetObjectParameterfvARB, 0, FLOAT);

// Only a default-block leaf has a location. An array consumes one per element,
// including a matrix array. Matrix values occupy a contiguous column-major store.
unsafe fn uniform_row(at: u64, location: u32) -> u64 {
    for k in 0..get_word(at, 5) {
        let r = resource(at, k);
        let first = get_word(r, 5);
        if get_word(r, 0) == UNIFORM && get_word(r, 3) != 0
            && first != NONE_INDEX && location >= first
            && location - first < get_word(r, 4)
        {
            return r;
        }
    }
    0
}

#[inline(never)]
unsafe fn write_uniform(c: &mut Context, t: &mut ShaderTable, direct: bool, name: u32,
    location: u32, count: i32, kind: u32, form: u32, transpose: bool,
    vector: bool, src: u64, room: u32, a: f64, b: f64, d: f64, e: f64) -> i32
{
    if !direct && c.list.mode != 0 && c.phase == 0 {
        return uniform_command(c, t, location, count, kind, form, transpose, vector,
            src, room, a, b, d, e);
    }
    apply_uniform(c, t, direct, name, location, count, kind, form, transpose, vector,
        src, room, a, b, d, e)
}

unsafe fn apply_uniform(c: &mut Context, t: &mut ShaderTable, direct: bool, name: u32,
    location: u32, count: i32, kind: u32, form: u32, transpose: bool,
    vector: bool, src: u64, room: u32, a: f64, b: f64, d: f64, e: f64) -> i32
{
    let index = if direct { t.lookup(c, name, PROGRAM) } else { t.serial(c.group, c.writer()) };
    if direct && index.is_none() { return 0; }
    if count < 0 { return c.fail(INVALID_VALUE); }
    let Some(p) = index.and_then(|i| t.objects.get_mut(i)) else {
        return c.fail(INVALID_OPERATION);
    };
    if p.executable == 0 || (direct && p.success == 0) { return c.fail(INVALID_OPERATION); }
    if location == NONE_INDEX { return 0; }
    let at = p.bytes.as_mut_ptr() as u64;
    let r = uniform_row(at, location);
    if r == 0 { return c.fail(INVALID_OPERATION); }
    let ty = get_word(r, 3);
    let base = uniform_base(ty);
    let size = get_word(r, 4);
    if form != shape(ty) || (base == 0x8b56 && kind == F64) || (base != 0x8b56 && base != kind)
        || (count > 1 && size == 1) { return c.fail(INVALID_OPERATION); }
    let width = if kind == F64 { 8 } else { 4 };
    let components = lanes(ty);
    let rows = form & 255;
    if components == 0 || (transpose && rows == 0) { return BAD_CONTEXT; }
    let count = count as u32;
    if vector && c.phase == 0
        && !guest_grant(c, src, room, count as u64 * components as u64 * width)
    {
        return BAD_OUTPUT;
    }
    if sampler_type(ty) || image_type(ty) {
        let limit = if sampler_type(ty) { 16 } else { 8 };
        for k in 0..count {
            let unit = if vector { get_word(src, k) } else { a as i32 as u32 };
            if unit >= limit { return c.fail(INVALID_VALUE); }
        }
    }
    let element = location - get_word(r, 5);
    let words = count.min(size - element) * components;
    let dst = store_at(at) + (get_word(r, 14) + element * components) as u64 * 4;
    let mut changed = false;
    for k in 0..words {
        let j = if transpose {
            let lane = k % components;
            k - lane + (lane % rows) * (form >> 8) + lane / rows
        } else { k };
        let old = get_word(dst, k);
        let bits = if vector && kind == F32 && base == F32 {
            get_word(src, j)
        } else {
            let value = if vector {
                component(src + j as u64 * width, kind, false)
            } else {
                match k { 0 => a, 1 => b, 2 => d, _ => e }
            };
            if base == 0x8b56 { (value != 0.0) as u32 }
            else if matches!(base, F32 | F64) {
                let v = value as f32;
                let before = f32::from_bits(old);
                if v == before || (v.is_nan() && before.is_nan()) { continue; }
                v.to_bits()
            } else { value as i64 as u32 }
        };
        if bits != old {
            if !changed && p.version == i32::MAX as u32 { return CAPACITY; }
            put_word(dst, k, bits);
            changed = true;
        }
    }
    p.version += changed as u32;
    0
}

macro_rules! uniform_calls {
    ($one:ident, $many:ident, $named:ident, $array:ident, $kind:expr, $n:expr,
        $ty:ty, ($($v:ident),+), ($a:expr, $b:expr, $d:expr, $e:expr)) => {
        shader_call!($one(c, t, loc: u32, $($v: $ty),+), {
            write_uniform(c, t, false, 0, loc, 1, $kind, $n, false, false, 0, 0,
                $a as f64, $b as f64, $d as f64, $e as f64)
        });
        shader_call!($named(c, t, p: u32, loc: u32, $($v: $ty),+), {
            write_uniform(c, t, true, p, loc, 1, $kind, $n, false, false, 0, 0,
                $a as f64, $b as f64, $d as f64, $e as f64)
        });
        shader_call!($many(c, t, loc: u32, count: i32, lo: u32, hi: u32, room: u32), {
            write_uniform(c, t, false, 0, loc, count, $kind, $n, false, true,
                address(lo, hi), room, 0.0, 0.0, 0.0, 0.0)
        });
        shader_call!($array(c, t, p: u32, loc: u32, count: i32, lo: u32, hi: u32, room: u32), {
            write_uniform(c, t, true, p, loc, count, $kind, $n, false, true,
                address(lo, hi), room, 0.0, 0.0, 0.0, 0.0)
        });
    };
}

macro_rules! matrix_uniforms {
    ($many:ident, $array:ident, $kind:expr, $cols:expr, $rows:expr) => {
        shader_call!($many(c, t, loc: u32, count: i32, tr: u32, lo: u32, hi: u32, room: u32), {
            write_uniform(c, t, false, 0, loc, count, $kind, $cols * 256 + $rows,
                tr & 255 != 0, true, address(lo, hi), room, 0.0, 0.0, 0.0, 0.0)
        });
        shader_call!($array(c, t, p: u32, loc: u32, count: i32, tr: u32,
            lo: u32, hi: u32, room: u32), {
            write_uniform(c, t, true, p, loc, count, $kind, $cols * 256 + $rows,
                tr & 255 != 0, true, address(lo, hi), room, 0.0, 0.0, 0.0, 0.0)
        });
    };
}

unsafe fn read_uniform(c: &mut Context, p: &ShaderObject, location: u32, kind: u32,
    max: i32, dst: u64, room: u32) -> i32
{
    if p.success == 0 { return c.fail(INVALID_OPERATION); }
    let at = p.data();
    let r = uniform_row(at, location);
    if r == 0 { return c.fail(INVALID_OPERATION); }
    let ty = get_word(r, 3);
    let count = lanes(ty);
    let base = uniform_base(ty);
    let width = if kind == F64 { 8 } else { 4 };
    if max < (width * count) as i32 { return c.fail(INVALID_OPERATION); }
    if !name_span(c, dst, room, count, width) { return BAD_OUTPUT; }
    let offset = get_word(r, 14) + (location - get_word(r, 5)) * count;
    for k in 0..count {
        let bits = get_word(store_at(at), offset + k);
        let float = matches!(base, F32 | F64);
        let v = if float { f32::from_bits(bits) as f64 }
            else if base == U32 { bits as f64 } else { bits as i32 as f64 };
        if kind == F64 { write_unaligned((dst + k as u64 * 8) as *mut f64, v); }
        else if kind == F32 && float { put_word(dst, k, bits); }
        else if kind == F32 { put_word(dst, k, (v as f32).to_bits()); }
        else { put_word(dst, k, index_word(v)); }
    }
    count as i32
}

macro_rules! uniform_get {
    ($get:ident, $bounded:ident, $kind:expr) => {
        shader_call!($get(c, t, name: u32, loc: u32, lo: u32, hi: u32, room: u32), {
            let p = object!(t, c, name, PROGRAM);
            read_uniform(c, p, loc, $kind, i32::MAX, address(lo, hi), room)
        });
        shader_call!($bounded(c, t, name: u32, loc: u32, max: i32, lo: u32, hi: u32, room: u32), {
            let p = object!(t, c, name, PROGRAM);
            read_uniform(c, p, loc, $kind, max, address(lo, hi), room)
        });
    };
}

uniform_get!(glGetUniformfv, glGetnUniformfv, F32);
uniform_calls!(glUniform1f, glUniform1fv, glProgramUniform1f, glProgramUniform1fv,
    F32, 1, f32, (x), (x, 0, 0, 0));
uniform_calls!(glUniform2f, glUniform2fv, glProgramUniform2f, glProgramUniform2fv,
    F32, 2, f32, (x, y), (x, y, 0, 0));
uniform_calls!(glUniform3f, glUniform3fv, glProgramUniform3f, glProgramUniform3fv,
    F32, 3, f32, (x, y, z), (x, y, z, 0));
uniform_calls!(glUniform4f, glUniform4fv, glProgramUniform4f, glProgramUniform4fv,
    F32, 4, f32, (x, y, z, w), (x, y, z, w));
matrix_uniforms!(glUniformMatrix2fv, glProgramUniformMatrix2fv, F32, 2, 2);
matrix_uniforms!(glUniformMatrix2x3fv, glProgramUniformMatrix2x3fv, F32, 2, 3);
matrix_uniforms!(glUniformMatrix2x4fv, glProgramUniformMatrix2x4fv, F32, 2, 4);
matrix_uniforms!(glUniformMatrix3x2fv, glProgramUniformMatrix3x2fv, F32, 3, 2);
matrix_uniforms!(glUniformMatrix3fv, glProgramUniformMatrix3fv, F32, 3, 3);
matrix_uniforms!(glUniformMatrix3x4fv, glProgramUniformMatrix3x4fv, F32, 3, 4);
matrix_uniforms!(glUniformMatrix4x2fv, glProgramUniformMatrix4x2fv, F32, 4, 2);
matrix_uniforms!(glUniformMatrix4x3fv, glProgramUniformMatrix4x3fv, F32, 4, 3);
matrix_uniforms!(glUniformMatrix4fv, glProgramUniformMatrix4fv, F32, 4, 4);
uniform_get!(glGetUniformdv, glGetnUniformdv, F64);
uniform_calls!(glUniform1d, glUniform1dv, glProgramUniform1d, glProgramUniform1dv,
    F64, 1, f64, (x), (x, 0, 0, 0));
uniform_calls!(glUniform2d, glUniform2dv, glProgramUniform2d, glProgramUniform2dv,
    F64, 2, f64, (x, y), (x, y, 0, 0));
uniform_calls!(glUniform3d, glUniform3dv, glProgramUniform3d, glProgramUniform3dv,
    F64, 3, f64, (x, y, z), (x, y, z, 0));
uniform_calls!(glUniform4d, glUniform4dv, glProgramUniform4d, glProgramUniform4dv,
    F64, 4, f64, (x, y, z, w), (x, y, z, w));
matrix_uniforms!(glUniformMatrix2dv, glProgramUniformMatrix2dv, F64, 2, 2);
matrix_uniforms!(glUniformMatrix2x3dv, glProgramUniformMatrix2x3dv, F64, 2, 3);
matrix_uniforms!(glUniformMatrix2x4dv, glProgramUniformMatrix2x4dv, F64, 2, 4);
matrix_uniforms!(glUniformMatrix3x2dv, glProgramUniformMatrix3x2dv, F64, 3, 2);
matrix_uniforms!(glUniformMatrix3dv, glProgramUniformMatrix3dv, F64, 3, 3);
matrix_uniforms!(glUniformMatrix3x4dv, glProgramUniformMatrix3x4dv, F64, 3, 4);
matrix_uniforms!(glUniformMatrix4x2dv, glProgramUniformMatrix4x2dv, F64, 4, 2);
matrix_uniforms!(glUniformMatrix4x3dv, glProgramUniformMatrix4x3dv, F64, 4, 3);
matrix_uniforms!(glUniformMatrix4dv, glProgramUniformMatrix4dv, F64, 4, 4);
uniform_get!(glGetUniformiv, glGetnUniformiv, I32);
uniform_calls!(glUniform1i, glUniform1iv, glProgramUniform1i, glProgramUniform1iv,
    I32, 1, i32, (x), (x, 0, 0, 0));
uniform_calls!(glUniform2i, glUniform2iv, glProgramUniform2i, glProgramUniform2iv,
    I32, 2, i32, (x, y), (x, y, 0, 0));
uniform_calls!(glUniform3i, glUniform3iv, glProgramUniform3i, glProgramUniform3iv,
    I32, 3, i32, (x, y, z), (x, y, z, 0));
uniform_calls!(glUniform4i, glUniform4iv, glProgramUniform4i, glProgramUniform4iv,
    I32, 4, i32, (x, y, z, w), (x, y, z, w));
uniform_get!(glGetUniformuiv, glGetnUniformuiv, U32);
uniform_calls!(glUniform1ui, glUniform1uiv, glProgramUniform1ui, glProgramUniform1uiv,
    U32, 1, u32, (x), (x, 0, 0, 0));
uniform_calls!(glUniform2ui, glUniform2uiv, glProgramUniform2ui, glProgramUniform2uiv,
    U32, 2, u32, (x, y), (x, y, 0, 0));
uniform_calls!(glUniform3ui, glUniform3uiv, glProgramUniform3ui, glProgramUniform3uiv,
    U32, 3, u32, (x, y, z), (x, y, z, 0));
uniform_calls!(glUniform4ui, glUniform4uiv, glProgramUniform4ui, glProgramUniform4uiv,
    U32, 4, u32, (x, y, z, w), (x, y, z, w));


// Locations and resource indices are returned plus one. Zero is GL's missing
// result, so even a stale context is distinguishable from a missing variable.
unsafe fn index_of(at: u64, class: u32, name: u64, length: u32) -> i32 {
    if at == 0 { return 0; }
    let mut index = 0;
    let mut base = 0;
    for k in 0..get_word(at, 5) {
        let r = resource(at, k);
        if get_word(r, 0) != class { continue; }
        index += 1;
        let n = get_word(r, 2);
        let text = at + get_word(r, 1) as u64;
        if n == length && same_text(text, name, n) { return index; }
        if n == length + 3 && zero_suffix(text, n) && same_text(text, name, length) {
            base = index;
        }
    }
    base
}

unsafe fn location_of(at: u64, class: u32, name: u64, length: u32, index: bool) -> i32 {
    if length == 0 || reserved_name(name, length) { return 0; }
    let vertex = class == INPUTS && get_word(at, 4) & 1 != 0;
    let mut base = length;
    let mut element = 0u32;
    if length >= 4 && *((name + length as u64 - 1) as *const u8) == b']' {
        let mut start = length - 1;
        while start > 0 && (*((name + start as u64 - 1) as *const u8)).is_ascii_digit() {
            start -= 1;
        }
        if start > 1 && start < length - 1 && *((name + start as u64 - 1) as *const u8) == b'[' {
            base = start - 1;
            for k in start..length - 1 {
                let digit = *((name + k as u64) as *const u8) - b'0';
                element = element.saturating_mul(10).saturating_add(digit as u32);
            }
        }
    }
    for i in 0..get_word(at, 5) {
        let r = resource(at, i);
        if get_word(r, 0) != class { continue; }
        let text = at + get_word(r, 1) as u64;
        let n = get_word(r, 2);
        let array = zero_suffix(text, n);
        let exact = length == n && same_text(text, name, n);
        let bare = array && n == length + 3 && same_text(text, name, length);
        let alias = (array && n == base + 3 || vertex && get_word(r, 4) > 1 && n == base)
            && same_text(text, name, base);
        if !exact && !bare && (!alias || element >= get_word(r, 4)) { continue; }
        let stride = if vertex { vertex_slots(get_word(r, 3)) } else { 1 };
        let offset = if exact || bare { 0 } else { element * stride };
        let v = if index { get_word(r, 13) } else { get_word(r, 5).saturating_add(offset) };
        return if v >= i32::MAX as u32 { 0 } else { v as i32 + 1 };
    }
    0
}

unsafe fn named_query(c: &mut Context, p: &ShaderObject, class: u32, what: u32,
    name: u64, n: u32, room: u32) -> i32
{
    if !interface_ok(class) || matches!(class, COUNTERS | FEEDBACK)
        || (what == 1 && !matches!(class, INPUTS | OUTPUTS | UNIFORM) && !sub_uniform(class))
        || (what == 2 && class != OUTPUTS)
    {
        return c.fail(INVALID_ENUM);
    }
    if p.success == 0 { return if what == 0 { 0 } else { c.fail(INVALID_OPERATION) }; }
    if !guest_grant(c, name, room, n as u64) { return BAD_OUTPUT; }
    if what == 0 { index_of(p.data(), class, name, n) }
    else { location_of(p.data(), class, name, n, what == 2) }
}

macro_rules! lookup_name {
    ($entry:ident, $class:expr, $what:expr) => {
        shader_call!($entry(c, t, name: u32, lo: u32, hi: u32, n: u32, room: u32), {
            let p = object!(t, c, name, PROGRAM);
            named_query(c, p, $class, $what, address(lo, hi), n, room)
        });
    };
}

lookup_name!(glGetAttribLocation, INPUTS, 1);
lookup_name!(glGetUniformLocation, UNIFORM, 1);
lookup_name!(glGetUniformBlockIndex, BLOCK, 0);
lookup_name!(glGetFragDataLocation, OUTPUTS, 1);
lookup_name!(glGetFragDataIndex, OUTPUTS, 2);

macro_rules! lookup_resource {
    ($entry:ident, $what:expr) => {
        shader_call!($entry(c, t, name: u32, class: u32, lo: u32, hi: u32, n: u32, room: u32), {
            let p = object!(t, c, name, PROGRAM);
            named_query(c, p, class, $what, address(lo, hi), n, room)
        });
    };
}
lookup_resource!(glGetProgramResourceIndex, 0);
lookup_resource!(glGetProgramResourceLocation, 1);
lookup_resource!(glGetProgramResourceLocationIndex, 2);

unsafe fn active_name(c: &mut Context, p: &ShaderObject, class: u32, index: u32,
    max: i32, dst: u64, room: u32, full: bool, modern: bool) -> i32
{
    if matches!(class, COUNTERS | FEEDBACK) || !interface_ok(class) { return c.fail(INVALID_ENUM); }
    let at = if modern && p.success == 0 { 0 } else { p.linked() };
    let r = locate_row(at, class, index);
    if max < 0 || r == 0 || (!modern && class == INPUTS && get_word(at, 4) & 1 == 0) {
        return c.fail(INVALID_VALUE);
    }
    let src = at + get_word(r, 1) as u64;
    let n = get_word(r, 2);
    if !full { return string_result(c, src, n, max, dst, room); }
    let copied = (max as u32).min(n + 1);
    if !guest_grant(c, dst, room, 12 + copied as u64) { return BAD_OUTPUT; }
    put_word(dst, 0, copied.saturating_sub(1));
    put_word(dst, 1, get_word(r, 4));
    put_word(dst, 2, get_word(r, 3));
    if copied != 0 {
        duplicate(dst + 12, src, copied - 1);
        *((dst + 11 + copied as u64) as *mut u8) = 0;
    }
    (12 + copied) as i32
}

macro_rules! active_query {
    ($entry:ident, $class:expr, $full:expr) => {
        shader_call!($entry(c, t, name: u32, index: u32, max: i32, lo: u32, hi: u32, room: u32), {
            let p = object!(t, c, name, PROGRAM);
            active_name(c, p, $class, index, max, address(lo, hi), room, $full, false)
        });
    };
}
active_query!(glGetActiveUniform, UNIFORM, true);
active_query!(glGetActiveAttrib, INPUTS, true);
active_query!(glGetActiveUniformName, UNIFORM, false);
active_query!(glGetActiveUniformBlockName, BLOCK, false);
active_query!(glGetTransformFeedbackVarying, VARYING, true);

shader_call!(glGetProgramResourceName(c, t, name: u32, class: u32, index: u32, max: i32,
    lo: u32, hi: u32, room: u32), {
    let p = object!(t, c, name, PROGRAM);
    active_name(c, p, class, index, max, address(lo, hi), room, false, true)
});

shader_call!(glGetProgramInterfaceiv(c, t, name: u32, class: u32, q: u32,
    lo: u32, hi: u32, room: u32), {
    let p = object!(t, c, name, PROGRAM);
    if !interface_ok(class) || !(0x92f5..=0x92f8).contains(&q) { return c.fail(INVALID_ENUM); }
    if (q == 0x92f6 && matches!(class, COUNTERS | FEEDBACK)) || (q == 0x92f7 && !holder(class))
        || (q == 0x92f8 && !sub_uniform(class)) { return c.fail(INVALID_OPERATION); }
    let value = if p.success == 0 { 0 } else { resource_stat(p.data(), class, q) };
    single(c, INT, address(lo, hi), room, value as f64)
});

unsafe fn members(at: u64, r: u64, index: u32, dst: u64, limit: u32) -> u32 {
    let class = get_word(r, 0);
    let list = if class == STORAGE { VARIABLE } else if class == FEEDBACK { VARYING }
        else { UNIFORM };
    let first = if matches!(class, BLOCK | STORAGE) { index - get_word(r, 14) } else { index };
    let mut n = 0;
    let mut k = 0;
    for i in 0..get_word(at, 5) {
        let v = resource(at, i);
        if get_word(v, 0) != list { continue; }
        let owned = match class {
            COUNTERS => get_word(v, 12) == first,
            FEEDBACK => get_word(v, 13) == first && get_word(v, 3) != 0,
            _ => get_word(v, 7) == first,
        };
        if owned {
            if n < limit && dst != 0 { put_word(dst, n, k); }
            n += 1;
        }
        k += 1;
    }
    n
}

fn has_property(class: u32, prop: u32) -> bool {
    if (0x92e8..=0x92ed).contains(&class) { return prop == 0x92f9; }
    if sub_uniform(class) { return matches!(prop, 0x92f9 | 0x92fb | 0x8e4a | 0x8e4b | 0x930e); }
    match prop {
        0x92f9 => !matches!(class, COUNTERS | FEEDBACK),
        0x92fa | 0x92fb => !holder(class),
        0x92fc => matches!(class, UNIFORM | VARIABLE | VARYING),
        0x92fd..=0x9300 => matches!(class, UNIFORM | VARIABLE),
        0x9301 => class == UNIFORM,
        0x9302 | 0x9304 | 0x9305 => holder(class),
        0x9303 => matches!(class, BLOCK | COUNTERS | STORAGE),
        0x9306..=0x930b => !matches!(class, VARYING | FEEDBACK),
        0x930c | 0x930d => class == VARIABLE,
        0x930e => matches!(class, UNIFORM | INPUTS | OUTPUTS),
        0x930f => class == OUTPUTS,
        0x92e7 | 0x934a => matches!(class, INPUTS | OUTPUTS),
        0x934b => class == VARYING,
        0x934c => class == FEEDBACK,
        _ => false,
    }
}

unsafe fn property_value(at: u64, r: u64, index: u32, prop: u32) -> u32 {
    match prop {
        0x8e4a => get_word(r, 13),
        0x92f9 => get_word(r, 2) + 1,
        0x92fa => get_word(r, 3),
        0x92fb | 0x9303 | 0x934c => get_word(r, 4),
        0x92fc => get_word(r, 8),
        0x92fd => get_word(r, 7),
        0x92fe..=0x9301 => get_word(r, prop - 0x92fe + 9),
        0x9302 | 0x930f | 0x934b => get_word(r, 13),
        0x9304 => members(at, r, index, 0, 0),
        0x9306..=0x930b => (get_word(r, 6) >> (prop - 0x9306)) & 1,
        0x930c | 0x930d => get_word(r, 15 + prop - 0x930c),
        0x930e => get_word(r, 5),
        0x92e7 => get_word(r, 18),
        _ => get_word(r, 19),
    }
}

fn intersect(a: u64, n: u32, b: u64, m: u32) -> bool {
    n != 0 && m != 0 && a < b + m as u64 && b < a + n as u64
}

// Enumerant errors have priority over a known but inapplicable property anywhere
// in the list. Truncation applies after expanding ACTIVE_VARIABLES.
shader_call!(glGetProgramResourceiv(c, t, name: u32, class: u32, index: u32, count: i32,
    x: u32, y: u32, bytes: u32, max: i32, lo: u32, hi: u32, room: u32), {
    let p = object!(t, c, name, PROGRAM);
    if !interface_ok(class) { return c.fail(INVALID_ENUM); }
    let at = if p.success == 0 { 0 } else { p.data() };
    let r = locate_row(at, class, index);
    if r == 0 || count <= 0 || max < 0 { return c.fail(INVALID_VALUE); }
    let src = address(x, y);
    let dst = address(lo, hi);
    let count = count as u32;
    if !name_span(c, src, bytes, count, 4) { return BAD_OUTPUT; }
    let mut invalid = false;
    let mut n = 0;
    for k in 0..count {
        let prop = get_word(src, k);
        if !matches!(prop, 0x92f9..=0x930f | 0x92e7 | 0x8e4a | 0x8e4b | 0x934a..=0x934c) {
            return c.fail(INVALID_ENUM);
        }
        invalid |= !has_property(class, prop);
        let width = if prop == 0x9305 && !invalid { members(at, r, index, 0, 0) }
            else if prop == 0x8e4b && !invalid { get_word(r, 13) } else { 1 };
        n = (n + width).min(max as u32);
    }
    if invalid { return c.fail(INVALID_OPERATION); }
    if !name_span(c, dst, room, n, 4) || intersect(src, count * 4, dst, n * 4) {
        return BAD_OUTPUT;
    }
    let mut used = 0;
    for k in 0..count {
        if used == n { break; }
        let prop = get_word(src, k);
        if prop == 0x9305 {
            used += members(at, r, index, dst + used as u64 * 4, n - used).min(n - used);
        } else if prop == 0x8e4b {
            let width = get_word(r, 13).min(n - used);
            if width != 0 { duplicate(dst + used as u64 * 4, compatible(at, r), width * 4); }
            used += width;
        } else {
            put_word(dst, used, property_value(at, r, index, prop));
            used += 1;
        }
    }
    n as i32
});

unsafe fn bind_block(c: &mut Context, p: &mut ShaderObject, class: u32,
    index: u32, point: u32) -> i32
{
    let at = p.bytes.as_mut_ptr() as u64;
    if p.executable == 0 { return c.fail(INVALID_VALUE); }
    let r = locate_row(at, class, index);
    let limit = if class == BLOCK { 24 } else { 8 };
    if r == 0 || point >= limit { return c.fail(INVALID_VALUE); }
    put_word(r, 13, point);
    0
}

listed!(glUniformBlockBinding(c, name: u32, index: u32, point: u32), false, {
    let t = c.shader_table();
    if !t.valid(c) { return BAD_CONTEXT; }
    let p = object!(t, c, name, PROGRAM);
    bind_block(c, p, BLOCK, index, point)
});
shader_call!(glShaderStorageBlockBinding(c, t, name: u32, index: u32, point: u32), {
    let p = object!(t, c, name, PROGRAM);
    bind_block(c, p, STORAGE, index, point)
});

unsafe fn block_query(c: &mut Context, p: &ShaderObject, class: u32, index: u32, q: u32,
    dst: u64, room: u32) -> i32
{
    let at = p.linked();
    let r = locate_row(at, class, index);
    if r == 0 || (class == COUNTERS && p.success == 0) { return c.fail(INVALID_VALUE); }
    let prop = if class == BLOCK {
        match q {
            0x8a3f | 0x8a40 => q + 0x9302 - 0x8a3f,
            0x8a41 => 0x92f9,
            0x8a42..=0x8a44 => q + 0x9304 - 0x8a42,
            0x84f0 | 0x84f1 => q + 0x9307 - 0x84f0,
            0x8a45 | 0x8a46 => q + 0x9309 - 0x8a45,
            0x90ec => 0x930b,
            _ => return c.fail(INVALID_ENUM),
        }
    } else {
        match q {
            0x92c1 => 0x9302,
            0x92c4..=0x92cb => q + 0x9303 - 0x92c4,
            0x90ed => 0x930b,
            _ => return c.fail(INVALID_ENUM),
        }
    };
    if prop == 0x9305 {
        let n = members(at, r, index, 0, 0);
        if !name_span(c, dst, room, n, 4) { return BAD_OUTPUT; }
        return members(at, r, index, dst, n) as i32;
    }
    single(c, INT, dst, room, property_value(at, r, index, prop) as i32 as f64)
}

macro_rules! block_get {
    ($entry:ident, $class:expr) => {
        shader_call!($entry(c, t, name: u32, index: u32, q: u32, lo: u32, hi: u32, room: u32), {
            let p = object!(t, c, name, PROGRAM);
            block_query(c, p, $class, index, q, address(lo, hi), room)
        });
    };
}
block_get!(glGetActiveUniformBlockiv, BLOCK);
block_get!(glGetActiveAtomicCounterBufferiv, COUNTERS);

shader_call!(glGetActiveUniformsiv(c, t, name: u32, count: i32, x: u32, y: u32,
    bytes: u32, q: u32, lo: u32, hi: u32, room: u32), {
    let p = object!(t, c, name, PROGRAM);
    if count < 0 { return c.fail(INVALID_VALUE); }
    let src = address(x, y);
    let dst = address(lo, hi);
    let n = count as u32;
    if !name_span(c, src, bytes, n, 4) { return BAD_OUTPUT; }
    let at = p.linked();
    let size = resource_stat(at, UNIFORM, 0x92f5);
    for k in 0..n {
        if get_word(src, k) >= size { return c.fail(INVALID_VALUE); }
    }
    let prop = match q {
        0x8a37 | 0x8a38 => q + 0x92fa - 0x8a37,
        0x8a39 => 0x92f9,
        0x8a3a => 0x92fd,
        0x8a3b => 0x92fc,
        0x8a3c..=0x8a3e => q + 0x92fe - 0x8a3c,
        0x92da => 0x9301,
        _ => return c.fail(INVALID_ENUM),
    };
    if !name_span(c, dst, room, n, 4) || intersect(src, n * 4, dst, n * 4) { return BAD_OUTPUT; }
    for k in 0..n {
        let index = get_word(src, k);
        let r = locate_row(at, UNIFORM, index);
        put_word(dst, k, property_value(at, r, index, prop));
    }
    count
});

shader_call!(glGetUniformIndices(c, t, name: u32, count: i32, x: u32, y: u32,
    bytes: u32, lo: u32, hi: u32, room: u32), {
    let p = object!(t, c, name, PROGRAM);
    if count < 0 { return c.fail(INVALID_VALUE); }
    let src = address(x, y);
    let dst = address(lo, hi);
    let n = count as u32;
    if !name_span(c, src, bytes, n, 4) || !name_span(c, dst, room, n, 4) { return BAD_OUTPUT; }
    let mut length = n as u64 * 4;
    for k in 0..n { length += get_word(src, k) as u64; }
    if !guest_grant(c, src, bytes, length) || intersect(src, length as u32, dst, n * 4) {
        return BAD_OUTPUT;
    }
    let at = if p.success == 0 { 0 } else { p.data() };
    let mut cursor = src + n as u64 * 4;
    for k in 0..n {
        let size = get_word(src, k);
        put_word(dst, k, (index_of(at, UNIFORM, cursor, size) - 1) as u32);
        cursor += size as u64;
    }
    count
});

// Buffer-backed arrays have already passed the same preflight as client arrays.
unsafe fn array_source(c: &Context, p: &Pointer, index: u32, base: u64, backing: u64) -> u64 {
    let at = p.at + p.offset(index);
    if p.buffer == 0 { return backing + (at - base); }
    let names = c.catalog();
    let serial = names.row(names.find(BUFFER, c.group, p.buffer)).serial;
    c.pixel_base() + names.book.image(serial as u64, BUFFER_KEY).offset as u64 + at
}

pixels!(glCopyBufferSubData(c, from: u32, to: u32, x: u32, x_hi: u32,
    y: u32, y_hi: u32, size: u32), false, {
    if buffer_slot(from) == 15 { return c.fail(INVALID_ENUM); }
    let a = c.buffer_id(from);
    if a == 0 { return c.fail(INVALID_OPERATION); }
    if buffer_slot(to) == 15 { return c.fail(INVALID_ENUM); }
    let b = c.buffer_id(to);
    if b == 0 { return c.fail(INVALID_OPERATION); }
    copy_stores(c, a, b, address(x, x_hi), address(y, y_hi), size)
});

unsafe fn copy_stores(c: &mut Context, a: u64, b: u64, x: u64, y: u64, size: u32) -> i32 {
    let src = c.catalog().book.image(a, BUFFER_KEY);
    let dst = c.catalog().book.image(b, BUFFER_KEY);
    if x > src.length as u64 || size as u64 > src.length as u64 - x
        || y > dst.length as u64 || size as u64 > dst.length as u64 - y
        || (a == b && intersect(x, size, y, size))
    {
        return c.fail(INVALID_VALUE);
    }
    if c.catalog().apart(a) || c.catalog().apart(b) { return c.fail(INVALID_OPERATION); }
    if size == 0 { return 0; }
    if src.device != 0 || dst.device != 0 { return NEED_PIXELS; }
    let status = c.check_map(a, true);
    if status != 0 { return status; }
    let status = c.check_map(b, true);
    if status != 0 { return status; }
    let read = c.pixel_base() + src.offset as u64 + x;
    let write = c.writable_buffer(b);
    if write == 0 { return CAPACITY; }
    duplicate(write + y, read, size);
    c.mirror_map(b, y as u32, size);
    0
}

macro_rules! buffer_query {
    ($entry:ident, $kind:expr, $named:expr) => {
        pixels!($entry(c, target: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
            if !$named && buffer_slot(target) == 15 { return c.fail(INVALID_ENUM); }
            let owner = c.store_id(target, $named);
            if owner == 0 { return c.fail(INVALID_OPERATION); }
            let names = c.catalog();
            let b = names.row(names.by_serial(BUFFER, owner as u32));
            let v = match q {
                0x8764 => names.book.image(owner, BUFFER_KEY).length,
                0x8765 => if b.detail == 0 { 0x88e4 } else { b.detail },
                0x88bb => b.mapping.access,
                0x88bc => (b.mapping.flags != 0) as u32,
                0x911f => b.mapping.flags,
                0x9120 => b.mapping.length,
                0x9121 => b.mapping.offset,
                0x821f => b.fixed,
                0x8220 => b.aux,
                _ => return c.fail(INVALID_ENUM),
            };
            single(c, $kind, address(lo, hi), room, v as f64)
        });
    };
}

buffer_query!(glGetBufferParameterivARB, INT, false);
buffer_query!(glGetBufferParameteri64v, LONG, false);
buffer_query!(glGetNamedBufferParameteriv, INT, true);
buffer_query!(glGetNamedBufferParameteri64v, LONG, true);

macro_rules! buffer_pointer {
    ($entry:ident, $named:expr) => {
        call!($entry(c, key: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
            if $named {
                let names = c.catalog();
                if names.row(names.find(BUFFER, c.group, key)).target == 0 {
                    return c.fail(INVALID_OPERATION);
                }
            } else {
                if buffer_slot(key) == 15 { return c.fail(INVALID_ENUM); }
                if c.buffer_id(key) == 0 { return c.fail(INVALID_OPERATION); }
            }
            if q != 0x88bd { return c.fail(INVALID_ENUM); }
            let serial = c.store_id(key, $named);
            let names = c.catalog();
            let b = names.row(names.by_serial(BUFFER, serial as u32));
            pointer_output(c, b.mapping.guest, address(lo, hi), room)
        });
    };
}

buffer_pointer!(glGetBufferPointervARB, false);
buffer_pointer!(glGetBufferPointerv, false);
buffer_pointer!(glGetNamedBufferPointerv, true);

#[repr(C)]
struct ImageUnit {
    texture: Reference,
    level: u32,
    layered: u32,
    layer: u32,
    access: u32,
    format: u32,
}

fn image_format(f: u32) -> bool {
    matches!(f, 0x8814 | 0x881a | 0x8229..=0x823c | 0x8058 | 0x8059 | 0x805b | 0x8c3a
        | 0x8d82 | 0x8d88 | 0x8d8e | 0x8d70 | 0x8d76 | 0x8d7c | 0x906f
        | 0x8f94 | 0x8f95 | 0x8f97..=0x8f99 | 0x8f9b)
}

call!(glBindImageTexture(c, unit: u32, name: u32, level: i32, layered: u32, layer: i32,
    access: u32, format: u32), false, {
    bind_image(c, unit, name, level, layered, layer, access, format)
});

unsafe fn bind_image(c: &mut Context, unit: u32, name: u32, level: i32, layered: u32,
    layer: i32, access: u32, format: u32) -> i32
{
    let names = c.names();
    let row = names.row(names.find(TEX, c.group, name));
    if unit >= 8 || level < 0 || layer < 0 || (name != 0 && row.target == 0)
        || !image_format(format) { return c.fail(INVALID_VALUE); }
    if !(0x88b8..=0x88ba).contains(&access) { return c.fail(INVALID_ENUM); }
    let dst = &mut c.image_units[unit as usize & 7];
    dst.texture.bind(row);
    dst.level = level as u32;
    dst.layered = (layered & 255 != 0) as u32;
    dst.layer = layer as u32;
    dst.access = access;
    dst.format = format;
    0
}

unsafe fn sampler_parameter(c: &mut Context, name: u32, q: u32, kind: u32, scalar: f64,
    vector: bool, raw: bool, get: bool, at: u64, room: u32) -> i32
{
    let names = c.names();
    let owner = names.row(names.find(SAMPLER, c.group, name)).serial as u64;
    if owner == 0 { return c.fail(INVALID_OPERATION); }
    let border = q == 0x1004;
    let index = sampling_index(q);
    if !matches!(index, 0..=6 | 13..=15 | 20) || (border && !vector) {
        return c.fail(INVALID_ENUM);
    }
    let n = if border { 4 } else { 1 };
    if vector && !name_span(c, at, room, n, 4) { return BAD_OUTPUT; }
    if get {
        let s = names.book.setting(owner);
        for k in 0..n {
            let v = if border { s.value[20 + (k as usize & 3)] } else { s.get(0xde1, q) };
            let bits = if kind == F32 { (v as f32).to_bits() } else if raw { index_word(v) }
                else if border { integer(v.clamp(-1.0, 1.0) * 2147483647.0) as u32 }
                else { integer(v) as u32 };
            put_word(at, k, bits);
        }
        return n as i32;
    }
    let v = if vector { component(at, kind, false) } else { scalar };
    let value = v as u32;
    let valid = match q {
        0x2800 => matches!(value, 0x2600 | 0x2601),
        0x2801 => matches!(value, 0x2600 | 0x2601 | 0x2700..=0x2703),
        0x2802 | 0x2803 | 0x8072 => matches!(value, 0x2900 | 0x812d | 0x812f | 0x2901 | 0x8370),
        0x884c => matches!(value, 0 | 0x884e),
        0x884d => matches!(value, 0x200..=0x207),
        0x84fe if !(v >= 1.0) => return c.fail(INVALID_VALUE),
        _ => true,
    };
    if !valid || (!matches!(q, 0x1004 | 0x813a | 0x813b | 0x84fe) && v != value as f64) {
        return c.fail(INVALID_ENUM);
    }
    let Some(s) = names.book.configure(owner) else { return CAPACITY };
    if border {
        for k in 0..4 {
            let lane = component(at + k * 4, kind, false);
            s.set(20 + k as usize, if !raw && kind == I32 { lane / 2147483647.0 } else { lane });
        }
    } else { s.set(index, v); }
    0
}

pixels!(glSamplerParameterf(c, name: u32, q: u32, value: f32), false, {
    sampler_parameter(c, name, q, F32, value as f64, false, false, false, 0, 0)
});
pixels!(glSamplerParameteri(c, name: u32, q: u32, value: i32), false, {
    sampler_parameter(c, name, q, I32, value as f64, false, false, false, 0, 0)
});

macro_rules! sampler_calls {
    ($set:ident, $get:ident, $kind:expr, $raw:expr) => {
        pixels!($set(c, name: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
            sampler_parameter(c, name, q, $kind, 0.0, true, $raw, false, address(lo, hi), room)
        });
        pixels!($get(c, name: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
            sampler_parameter(c, name, q, $kind, 0.0, true, $raw, true, address(lo, hi), room)
        });
    };
}
sampler_calls!(glSamplerParameteriv, glGetSamplerParameteriv, I32, false);
sampler_calls!(glSamplerParameterfv, glGetSamplerParameterfv, F32, false);
sampler_calls!(glSamplerParameterIiv, glGetSamplerParameterIiv, I32, true);
sampler_calls!(glSamplerParameterIuiv, glGetSamplerParameterIuiv, U32, true);

// Integer texture borders bypass the normalisation of TexParameteriv. The
// integer getters return the stored lanes as words, including unsigned colours.
unsafe fn integer_texture(c: &mut Context, target: u32, q: u32, at: u64,
    room: u32, kind: u32, get: bool) -> i32
{
    if !get && c.list.mode != 0 {
        return packet(c, INTEGER_SAMPLE, target, q, kind, at, room);
    }
    let owner = c.texture_id(target);
    integer_parameter(c, owner, target, q, at, room, kind, get)
}

unsafe fn integer_parameter(c: &mut Context, owner: u64, target: u32, q: u32,
    at: u64, room: u32, kind: u32, get: bool) -> i32
{
    if texture_slot(target) == 11 { return c.fail(INVALID_ENUM); }
    if owner == 0 { return c.fail(INVALID_ENUM); }
    if q != 0x1004 && q != 0x8e46 && sampling_index(q) == 24
        && !matches!(q, 0x8067 | 0x912f | 0x82db..=0x82df)
    {
        return c.fail(INVALID_ENUM);
    }
    let n = if matches!(q, 0x1004 | 0x8e46) { 4 } else { 1 };
    if !name_span(c, at, room, n, 4) { return BAD_OUTPUT; }
    if get {
        let s = c.catalog().book.setting(owner);
        for k in 0..n {
            let value = match q {
                0x1004 => s.value[20 + (k as usize & 3)],
                0x8e46 => s.get(target, 0x8e42 + k),
                _ => s.get(target, q),
            };
            put_word(at, k, index_word(value));
        }
        return n as i32;
    }
    if q == 0x1004 {
        let Some(s) = c.names().book.configure(owner) else { return CAPACITY };
        for k in 0..4 {
            s.set(20 + k as usize, component(at + k * 4, kind, false));
        }
        return 0;
    }
    let x = component(at, kind, false);
    if n == 1 { return sample_set(c, owner, target, q, x, false, 0.0, 0.0, 0.0); }
    sample_set(c, owner, target, q, x, true, component(at + 4, kind, false),
        component(at + 8, kind, false), component(at + 12, kind, false))
}

macro_rules! texture_integers {
    ($entry:ident, $kind:expr, $get:expr) => {
        pixels!($entry(c, target: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
            integer_texture(c, target, q, address(lo, hi), room, $kind, $get)
        });
    };
}
texture_integers!(glTexParameterIiv, I32, false);
texture_integers!(glTexParameterIuiv, U32, false);
texture_integers!(glGetTexParameterIiv, I32, true);
texture_integers!(glGetTexParameterIuiv, U32, true);

// Snapshots contain no live pointers. Every store descriptor owns one pixel hold.
// Measure the whole record before publishing any word or taking any hold.
const SNAP_LAYOUT: u32 = 0x474c_5301;
const SNAP_HEAD: u32 = 16;
const SNAP_ROW: u32 = 20;
const SNAP_LEVEL: u32 = 12;
const BAD_BINDING: i32 = -18;

#[no_mangle]
pub extern "C" fn programSnapshotLayout() -> u32 { SNAP_LAYOUT }

fn sampler_target(ty: u32) -> u32 {
    if (0x900c..=0x900f).contains(&ty) { return CUBES; }
    if (0x9108..=0x910d).contains(&ty) { return if ty < 0x910b { 0x9100 } else { 0x9102 }; }
    if matches!(ty, 0x8dc0 | 0x8dc3 | 0x8dce | 0x8dd6) { return ROWS; }
    if matches!(ty, 0x8dc1 | 0x8dc4 | 0x8dcf | 0x8dd7) { return 0x8c1a; }
    match sampler_kind(ty) & 7 {
        1 => 0xde0,
        2 => 0xde1,
        3 => VOLUME,
        4 => CUBE,
        5 => RECTANGLE,
        _ => TEX_BUFFER,
    }
}

unsafe fn image_descriptor(dst: u64, row: &Image) {
    put_word(dst, 0, row.token);
    put_word(dst, 1, row.length);
    put_word(dst, 2, row.key);
    put_word(dst, 3, row.target);
    put_word(dst, 4, row.internal);
    put_word(dst, 5, row.border);
    put_word(dst, 6, row.w);
    put_word(dst, 7, row.h);
    put_word(dst, 8, row.d);
    put_word(dst, 9, row.owner as u32);
    put_word(dst, 10, (row.owner >> 32) as u32);
    put_word(dst, 11, row.offset);
}

unsafe fn capture_row(c: &Context, at: u64, i: u32, element: u32, first: u32,
    count: u32, instances: u32, dst: u64, pending: bool, queued: bool) -> i32
{
    let names = c.catalog();
    let book = &names.book;
    // Fixed function selects a texture target and unit directly.
    let r = if at == 0 { 0 } else { resource(at, i) };
    let class = if at == 0 { UNIFORM } else { get_word(r, 0) };
    let ty = if at == 0 { 0 } else { get_word(r, 3) };
    let mut slot = if at == 0 { element } else { get_word(r, 13) };
    let mut owner = 0;
    let mut offset = 0;
    let mut length = 0;
    let mut name = 0;
    let mut serial = 0;
    let mut settings = 0;
    let mut level = NONE_INDEX;
    let mut explicit_range = false;
    let mut buffer = true;
    if dst != 0 { write_bytes(dst as *mut u8, 0, (SNAP_ROW * 4) as usize); }
    if class == INPUTS {
        slot += element;
        let arrays = &c.immediate.arrays;
        let Some(p) = arrays.slots.get(generic_slot(slot)) else { return BAD_CONTEXT };
        let enabled = arrays.query(c.client.arrays, c.client.coordinates, slot, 0x8622);
        let Some(point) = arrays.points.get(slot as usize) else { return BAD_CONTEXT };
        let step = if p.literal != 0 { p.literal - 1 }
            else if p.stride != 0 { p.stride } else { p.bytes() };
        if enabled == Some(1) {
            if p.buffer == 0 { return UNSUPPORTED; }
            name = p.buffer;
            serial = names.row(names.find(BUFFER, c.group, name)).serial;
            if serial == 0 { return BAD_BINDING; }
            owner = serial as u64;
            let n = book.image(owner, BUFFER_KEY).length;
            if p.at > n as u64 { return BAD_BINDING; }
            offset = p.at as u32;
            if count > 0 && instances > 0 {
                let last = if p.divisor == 0 { first as u64 + count as u64 - 1 }
                    else { ((instances - 1) / p.divisor) as u64 };
                let bytes = last * step as u64 + p.bytes() as u64;
                if bytes > (n - offset) as u64 { return BAD_BINDING; }
                length = bytes as u32;
            }
        }
        if dst != 0 {
            put_word(dst, 10, enabled.unwrap_or(0));
            put_word(dst, 11, p.kind);
            put_word(dst, 12, p.size);
            put_word(dst, 13, step);
            put_word(dst, 14, p.flags);
            put_word(dst, 15, p.divisor);
            put_word(dst, 16, point.binding);
            put_word(dst, 17, point.relative);
            put_word(dst, 18, generic_slot(slot) as u32);
        }
    } else if holder(class) {
        let target = match class {
            BLOCK => 0x8a11, STORAGE => 0x90d2, COUNTERS => 0x92c0, _ => 0x8c8e,
        };
        let point = if queued && class == FEEDBACK && c.feedback != 0 {
            c.feedback_objects[c.feedback_name as usize % 17].session.get(slot as usize)
        } else {
            c.objects.points.get((point_start(target) + slot) as usize)
        };
        let Some(point) = point else { return BAD_CONTEXT };
        name = point.buffer.name;
        serial = point.buffer.serial;
        if serial == 0 || names.row(names.find(BUFFER, c.group, name)).serial != serial {
            return BAD_BINDING;
        }
        owner = serial as u64;
        let n = book.image(owner, BUFFER_KEY).length;
        if point.offset != point.offset as u32 as f64 || point.size != point.size as u32 as f64
            || point.offset + point.size > n as f64
        {
            return BAD_BINDING;
        }
        offset = point.offset as u32;
        explicit_range = point.size != 0.0;
        length = if explicit_range { point.size as u32 } else { n - offset };
        if length < get_word(r, 4) { return BAD_BINDING; }
    } else {
        if at != 0 { slot = get_word(store_at(at), get_word(r, 14) + element); }
        let target;
        let mut sampler = 0;
        if image_type(ty) {
            let Some(u) = c.image_units.get(slot as usize) else { return BAD_CONTEXT };
            name = u.texture.name;
            let row = names.row(names.find(TEX, c.group, name));
            if row.serial == 0 || row.target == 0 { return BAD_BINDING; }
            target = row.target;
            serial = row.serial;
            owner = serial as u64;
            level = u.level;
            if u.layered > 1 || !(0x88b8..=0x88ba).contains(&u.access)
                || !image_format(u.format) || u.layer > i32::MAX as u32
            {
                return BAD_CONTEXT;
            }
            if level > 26 || (target == TEX_BUFFER && level != 0) { return BAD_BINDING; }
            let view = if u.layered != 0 { target } else {
                match target {
                    ROWS => 0xde0,
                    VOLUME | CUBE | 0x8c1a | 0x9009 => 0xde1,
                    0x9102 => 0x9100,
                    _ => target,
                }
            };
            let expected = match (ty - 0x904c) % 11 {
                0 => 0xde0, 1 => 0xde1, 2 => VOLUME, 3 => RECTANGLE, 4 => CUBE,
                5 => TEX_BUFFER, 6 => ROWS, 7 => 0x8c1a, 8 => 0x9009,
                9 => 0x9100, _ => 0x9102,
            };
            if view != expected { return BAD_BINDING; }
            if u.layered == 0 && target == CUBE && u.layer >= 6 { return BAD_BINDING; }
            if dst != 0 {
                put_word(dst, 11, u.level);
                put_word(dst, 12, u.layered);
                put_word(dst, 13, u.layer);
                put_word(dst, 14, u.access);
                put_word(dst, 15, u.format);
            }
        } else {
            target = if at == 0 { i } else { sampler_target(ty) };
            let unit = (slot & 15) as usize;
            name = c.server.textures[unit][texture_slot(target) % 11];
            if name != 0 {
                let row = names.row(names.find(TEX, c.group, name));
                if row.target != target { return BAD_BINDING; }
                serial = row.serial;
                owner = serial as u64;
            } else { owner = address(c.id, target); }
            sampler = c.objects.samplers[unit].serial;
            if sampler != 0 && names.by_serial(SAMPLER, sampler) == 0 { return BAD_CONTEXT; }
        }
        let s = book.setting(owner);
        if !queued && (multi(target) || s.root != 0) { return UNSUPPORTED; }
        let sz = if queued { size_of::<Sampling>() as u32 }
            else { core::mem::offset_of!(Sampling, root) as u32 };
        settings = 2 * sz;
        if dst != 0 {
            put_word(dst, 10, target);
            put_word(dst, 16, sampler);
            let to = dst + (SNAP_ROW * 4) as u64;
            duplicate(to, s as *const Sampling as u64, sz);
            duplicate(to + sz as u64, book.setting(sampler as u64) as *const Sampling as u64, sz);
        }
        buffer = target == TEX_BUFFER;
        if buffer {
            let row = names.row(names.find(BUFFER, c.group, s.buffer));
            if row.target == 0 || !buffer_format(s.internal) { return BAD_BINDING; }
            owner = row.serial as u64;
            let n = book.image(owner, BUFFER_KEY).length;
            offset = s.offset;
            explicit_range = s.size != 0;
            length = if explicit_range { s.size } else { n.saturating_sub(offset) };
            if offset > n || length == 0 || length > n - offset { return BAD_BINDING; }
        }
    }
    let mut size = SNAP_ROW * 4 + settings;
    let mut stores = 0;
    if buffer && owner != 0 && names.apart(owner) { return BAD_BINDING; }
    if buffer && owner != 0 {
        let status = c.check_map(owner, true);
        if status != 0 { return status; }
    }
    if owner != 0 {
        let view = book.setting(owner);
        let physical = view.storage(owner);
        let original = book.setting(physical);
        let u = &c.image_units[slot as usize & 7];
        for row in book.active() {
            if queued && !buffer {
                if !selected(row, physical, view, image_type(ty), u) { continue; }
                if image_type(ty) {
                    let layers = if view.root != 0 { view.layers }
                        else if row.target == VOLUME { row.d } else { row.layers() };
                    if row.blocks != 0 || (u.layered == 0 && u.layer >= layers) {
                        return BAD_BINDING;
                    }
                }
            } else if row.owner != owner
                || (level != NONE_INDEX && !buffer && row.key % 32 != level)
            {
                continue;
            }
            if !queued && row.blocks != 0 { return UNSUPPORTED; }
            if dst == 0 {
                if !queued && image_type(ty) && !buffer {
                    let Some(u) = c.image_units.get(slot as usize) else { return BAD_CONTEXT };
                    if u.layered == 0 && ((row.target == ROWS && u.layer >= row.h)
                        || (matches!(row.target, VOLUME | 0x8c1a | 0x9009) && u.layer >= row.d))
                    {
                        return BAD_BINDING;
                    }
                }
                if row.device != 0 { return if pending { row.token as i32 } else { NEED_PIXELS }; }
                if row.held > i32::MAX as u32 - 8192 { return CAPACITY; }
            } else {
                let out = dst + size as u64;
                image_descriptor(out, row);
                if queued {
                    put_word(out, 12, row.blocks);
                    put_word(out, 13, original.samples);
                    put_word(out, 14, 1 - original.variable);
                    put_word(out, 15, serial);
                    put_word(out, 16, view.internal(row));
                    put_word(out, 17, view.layer);
                    put_word(out, 18, view.layers);
                    put_word(out, 19, row.altered);
                    c.stage_token(row.token);
                }
            }
            stores += 1;
            size += if queued { DIST_ROW } else { SNAP_LEVEL * 4 };
        }
        if queued && stores > DIST_LEVELS as u32 { return CAPACITY; }
        if stores == 0 && (buffer || image_type(ty)) { return BAD_BINDING; }
    }
    if dst != 0 {
        put_word(dst, 0, size);
        put_word(dst, 1, i);
        put_word(dst, 2, element);
        put_word(dst, 3, slot);
        put_word(dst, 4, name);
        put_word(dst, 5, serial);
        put_word(dst, 6, offset);
        put_word(dst, 7, length);
        put_word(dst, 8, settings);
        put_word(dst, 9, stores);
        put_word(dst, 19, explicit_range as u32);
    }
    if pending { 0 } else if queued { (size | stores << 24) as i32 } else { size as i32 }
}

unsafe fn capture_program(c: &Context, p: &ShaderObject, first: u32, count: u32,
    instances: u32, dst: u64, pending: bool) -> i32
{
    let at = p.data();
    let server = SNAP_HEAD * 4 + p.length;
    let attributes = server + size_of::<Server>() as u32;
    let matrices = attributes + size_of::<ImmediateState>() as u32;
    let rows = matrices + size_of::<[Matrix; STACKS]>() as u32;
    let mut size = rows;
    let mut n = 0;
    if !samplers_agree(at) { return BAD_BINDING; }
    for i in 0..get_word(at, 5) {
        let r = resource(at, i);
        let class = get_word(r, 0);
        let ty = get_word(r, 3);
        let elements = if class == INPUTS && get_word(at, 4) & 1 != 0 {
                vertex_slots(ty) * get_word(r, 4)
            }
            else if holder(class) { 1 }
            else if class == UNIFORM && get_word(r, 5) != NONE_INDEX
                && (sampler_type(ty) || image_type(ty)) { get_word(r, 4) }
            else { continue };
        for element in 0..elements {
            let out = if dst == 0 { 0 } else { dst + size as u64 };
            let answer = capture_row(c, at, i, element, first, count, instances, out,
                pending, false);
            if answer < 0 || (pending && answer != 0) { return answer; }
            size += answer as u32;
            n += 1;
        }
    }
    if pending { return 0; }
    if dst == 0 { return size as i32; }
    put_word(dst, 0, SNAP_LAYOUT);
    put_word(dst, 1, size);
    put_word(dst, 2, p.name);
    put_word(dst, 3, p.serial);
    put_word(dst, 4, p.executable);
    put_word(dst, 5, p.version);
    put_word(dst, 6, SNAP_HEAD * 4);
    put_word(dst, 7, server);
    put_word(dst, 8, attributes);
    put_word(dst, 9, matrices);
    put_word(dst, 10, rows);
    put_word(dst, 11, n);
    put_word(dst, 12, first);
    put_word(dst, 13, count);
    put_word(dst, 14, instances);
    put_word(dst, 15, SNAP_LEVEL * 4);
    duplicate(dst + (SNAP_HEAD * 4) as u64, at, p.length);
    duplicate(dst + server as u64, &c.server as *const Server as u64, attributes - server);
    duplicate(dst + attributes as u64, &c.immediate.live as *const ImmediateState as u64,
        matrices - attributes);
    duplicate(dst + matrices as u64, c.matrices.current.as_ptr() as u64, rows - matrices);
    // The destination is exclusively owned until return. No live state or guest
    // input can change between the counting pass and this commit.
    let book = &mut c.names().book;
    let mut row = dst + rows as u64;
    for _ in 0..n {
        let levels = row + (SNAP_ROW * 4 + get_word(row, 8)) as u64;
        for k in 0..get_word(row, 9) {
            let token = get_word(levels, k * SNAP_LEVEL);
            let slot = book.token_index(token);
            book.images[slot & (IMAGES - 1)].held += 1;
        }
        row += get_word(row, 0) as u64;
    }
    size as i32
}

unsafe fn snapshot(c: &Context, t: &ShaderTable, first: u32, count: u32, instances: u32,
    dst: u64, room: u32, mode: u32) -> i32
{
    if first | count | instances > i32::MAX as u32 { return BAD_OUTPUT; }
    if !c.catalog().book.valid(c.capacity()) { return BAD_CONTEXT; }
    if c.program.serial == 0 { return 0; }
    let Some(p) = t.objects.iter().find(|p| p.serial == c.program.serial && p.group == c.group)
        else { return BAD_CONTEXT };
    let size = capture_program(c, p, first, count, instances, 0, mode == 2);
    if mode != 0 || size <= 0 { return size; }
    if !guest_grant(c, dst, room, size as u64) { return BAD_OUTPUT; }
    capture_program(c, p, first, count, instances, dst, false)
}

shader_call!(programSnapshotBytes(c, t, first: u32, count: u32, instances: u32), {
    snapshot(c, t, first, count, instances, 0, 0, 1)
});
shader_call!(programPending(c, t, first: u32, count: u32, instances: u32), {
    snapshot(c, t, first, count, instances, 0, 0, 2)
});
shader_call!(programSnapshot(c, t, first: u32, count: u32, instances: u32,
    lo: u32, hi: u32, room: u32), {
    snapshot(c, t, first, count, instances, address(lo, hi), room, 0)
});

// Installer-owned state is pushed, but context.copyAttribs omits the installer savers.
attributes!(Extra {
    VIEWPORT => {
        views: u32, view: [Vector; 16], ranges: u32, range: [[f64; 2]; 16],
    }
    SCISSOR => { scissors: u32, box_at: [[i32; 4]; 16] }
    SCISSOR | ENABLE => { tests: u32, test: [u32; 16] }
    0x10 => { pattern: [u32; 32] }
});

#[repr(C)]
struct DrawBuffer {
    blend: u32,
    mask: [u32; 4],
    separate: u32,
    factors: [u32; 4],
    equations: [u32; 2],
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Stencil {
    func: u32,
    reference: i32,
    mask: u32,
    write: u32,
    fail: u32,
    zfail: u32,
    zpass: u32,
}

impl Stencil {
    fn init(&mut self) {
        self.func = 0x207;
        self.mask = u32::MAX;
        self.write = u32::MAX;
        self.fail = 0x1e00;
        self.zfail = 0x1e00;
        self.zpass = 0x1e00;
    }

    fn set(&mut self, what: u32, x: u32, y: u32, z: u32) {
        if what == 0 {
            self.func = x;
            self.reference = y as i32;
            self.mask = z;
        } else if what == 1 {
            self.fail = x;
            self.zfail = y;
            self.zpass = z;
        } else {
            self.write = x;
        }
    }
}

fn stencil(c: &mut Context, separate: bool, face: u32, what: u32, x: u32, y: u32, z: u32) -> i32 {
    let legal = |op| matches!(op, 0 | 0x150a | 0x1e00..=0x1e03 | 0x8507 | 0x8508);
    if !matches!(face, 0x404 | 0x405 | 0x408)
        || (what == 0 && !(0x200..=0x207).contains(&x))
        || (what == 1 && (!legal(x) || !legal(y) || !legal(z)))
    {
        return c.fail(INVALID_ENUM);
    }
    // EXT's back selector has a third record, outside the two GL 2.0 faces.
    if !separate && c.server.face == 0x405 {
        c.ext_back.set(what, x, y, z);
    } else {
        if face != 0x405 { c.server.faces[0].set(what, x, y, z); }
        if face != 0x404 { c.server.faces[1].set(what, x, y, z); }
    }
    0
}

enum_setter!(glActiveStencilFaceEXT, face, false, 0x404 | 0x405);
listed!(glStencilFunc(c, func: u32, value: i32, mask: u32), false, {
    stencil(c, false, 0x408, 0, func, value as u32, mask)
});
listed!(glStencilFuncSeparate(c, face: u32, func: u32, value: i32, mask: u32), false, {
    stencil(c, true, face, 0, func, value as u32, mask)
});
listed!(glStencilOp(c, fail: u32, zfail: u32, pass: u32), false, {
    stencil(c, false, 0x408, 1, fail, zfail, pass)
});
listed!(glStencilOpSeparate(c, face: u32, fail: u32, zfail: u32, pass: u32), false, {
    stencil(c, true, face, 1, fail, zfail, pass)
});
listed!(glStencilMask(c, mask: u32), false, { stencil(c, false, 0x408, 2, mask, 0, 0) });
listed!(glStencilMaskSeparate(c, face: u32, mask: u32), false, {
    stencil(c, true, face, 2, mask, 0, 0)
});

fn hint(q: u32) -> usize {
    match q {
        0x0c50..=0x0c54 => (q & 7) as usize,
        0x8192 => 5,
        0x84ef => 6,
        0x8b8b => 7,
        _ => 8,
    }
}

listed!(glHint(c, q: u32, mode: u32), false, {
    if !(0x1100..=0x1102).contains(&mode) { return c.fail(INVALID_ENUM); }
    let Some(slot) = c.server.hints.get_mut(hint(q)) else { return c.fail(INVALID_ENUM) };
    *slot = mode;
    0
});
listed!(glClampColor(c, q: u32, value: u32), false, {
    if !matches!(value, 0 | 1 | 0x891d) { return c.fail(INVALID_ENUM); }
    match q {
        0x891a => c.server.vertex_clamp = value,
        0x891b => c.server.fragment_clamp = value,
        0x891c => c.server.read_clamp = value,
        _ => return c.fail(INVALID_ENUM),
    }
    0
});
listed!(glPrimitiveRestartIndex(c, index: u32), false, {
    c.restart_index = index;
    0
});
listed!(glWindowPos3f(c, x: f64, y: f64, z: f64), true, {
    let s = &mut c.server;
    let a = &c.immediate.live.attributes;
    s.raster = [x, y, s.near + unit(z) * (s.far - s.near), 1.0];
    s.raster_valid = 1;
    s.raster_color = a.color;
    s.raster_coord = a.coords[0];
    s.raster_distance = a.fog;
    0
});
listed!(glMapGrid1f(c, n: i32, a: f64, b: f64), true, {
    if n < 1 { return c.fail(INVALID_VALUE); }
    c.server.segments[0] = n;
    c.server.grid[0] = a;
    c.server.grid[1] = b;
    0
});
listed!(glMapGrid2f(c, n: i32, a: f64, b: f64, m: i32, d: f64, e: f64), true, {
    if n < 1 || m < 1 { return c.fail(INVALID_VALUE); }
    c.server.segments[1] = n;
    c.server.segments[2] = m;
    c.server.grid[2] = a;
    c.server.grid[3] = b;
    c.server.grid[4] = d;
    c.server.grid[5] = e;
    0
});
listed!(glPatchParameteri(c, q: u32, n: i32), false, {
    if q != 0x8e72 { return c.fail(INVALID_ENUM); }
    if !(1..=32).contains(&n) { return c.fail(INVALID_VALUE); }
    c.patch_vertices = n as u32;
    0
});

call!(glRenderMode(c, mode: u32), true, {
    if !(0x1c00..=0x1c02).contains(&mode) { return c.fail(INVALID_ENUM); }
    c.render_mode = mode;
    0
});
call!(glGetGraphicsResetStatus(c), false, { 0 });
call!(glGetImagingTable(c), false, { c.fail(INVALID_ENUM) });
call!(glGetMultisamplefv(c, q: u32, i: u32, lo: u32, hi: u32, room: u32), false, {
    if q != 0x8e50 { return c.fail(INVALID_ENUM); }
    if i != 0 { return c.fail(INVALID_VALUE); }
    output(c, FLOAT, address(lo, hi), room, 2, false, 0.5, 0.5, 0.0, 0.0)
});

unsafe fn draw_query(c: &mut Context, q: u32, i: u32, kind: u32, at: u64, room: u32) -> i32 {
    if i >= 4 { return c.fail(INVALID_VALUE); }
    let s = &c.server;
    let draw = &c.indexed[(i.saturating_sub(1) % 3) as usize];
    if q == 0x0c23 {
        let v = if i == 0 { &s.color_mask } else { &draw.mask };
        return output(c, kind, at, room, 4, false,
            v[0] as f64, v[1] as f64, v[2] as f64, v[3] as f64);
    }
    let value = if q == 0x0be2 {
        if i == 0 { s.blend } else { draw.blend }
    } else if q == 0x8009 || q == 0x883d {
        if i != 0 && draw.separate & 2 != 0 { draw.equations[(q == 0x883d) as usize] }
        else if q == 0x8009 { s.rgb_eq } else { s.alpha_eq }
    } else if i != 0 && draw.separate & 1 != 0 {
        draw.factors[((q ^ 1) & 3) as usize]
    } else {
        match q { 0x80c9 => s.src, 0x80c8 => s.dst, 0x80cb => s.src_alpha, _ => s.dst_alpha }
    };
    single(c, kind, at, room, value as f64)
}

listed!(glBlendFuncSeparatei(c, i: u32, a: u32, b: u32, d: u32, e: u32), false, {
    if i >= 4 { return c.fail(INVALID_VALUE); }
    if !factor(a) || !factor(b) || !factor(d) || !factor(e) || b == 0x308 || e == 0x308 {
        return c.fail(INVALID_ENUM);
    }
    let s = &mut c.server;
    if i == 0 {
        for draw in &mut c.indexed {
            if draw.separate & 1 == 0 {
                draw.factors = [s.src, s.dst, s.src_alpha, s.dst_alpha];
                draw.separate |= 1;
            }
        }
        s.src = a;
        s.dst = b;
        s.src_alpha = d;
        s.dst_alpha = e;
    } else if let Some(draw) = c.indexed.get_mut((i - 1) as usize) {
        draw.factors = [a, b, d, e];
        draw.separate |= 1;
    }
    0
});
listed!(glBlendEquationSeparatei(c, i: u32, rgb: u32, alpha: u32), false, {
    if i >= 4 { return c.fail(INVALID_VALUE); }
    let legal = |v| matches!(v, 0x8006..=0x8008 | 0x800a | 0x800b);
    if !legal(rgb) || !legal(alpha) { return c.fail(INVALID_ENUM); }
    let s = &mut c.server;
    if i == 0 {
        for draw in &mut c.indexed {
            if draw.separate & 2 == 0 {
                draw.equations = [s.rgb_eq, s.alpha_eq];
                draw.separate |= 2;
            }
        }
        s.rgb_eq = rgb;
        s.alpha_eq = alpha;
    } else if let Some(draw) = c.indexed.get_mut((i - 1) as usize) {
        draw.equations = [rgb, alpha];
        draw.separate |= 2;
    }
    0
});
listed!(glColorMaski(c, i: u32, a: u32, b: u32, d: u32, e: u32), false, {
    if i >= 4 { return c.fail(INVALID_VALUE); }
    let mask = if i == 0 {
        c.mask_owned = 0;
        c.server.mask_count = 4;
        &mut c.server.color_mask
    } else {
        &mut c.indexed[((i - 1) % 3) as usize].mask
    };
    mask[0] = boolean_byte(a);
    mask[1] = boolean_byte(b);
    mask[2] = boolean_byte(d);
    mask[3] = boolean_byte(e);
    0
});

fn enable_at(c: &mut Context, cap: u32, i: u32, action: u32) -> i32 {
    if cap == 0x0be2 {
        if i == 0 { return flag(&mut c.server.blend, 0, action); }
        let Some(draw) = c.indexed.get_mut((i - 1) as usize) else { return c.fail(INVALID_VALUE) };
        return flag(&mut draw.blend, 0, action);
    }
    if cap != 0x0c11 { return c.fail(INVALID_ENUM); }
    if i >= 16 { return c.fail(INVALID_VALUE); }
    let e = &mut c.extra;
    if action == READ {
        return if e.tests & (1 << i) == 0 { c.server.scissor_test } else {
            e.test[(i & 15) as usize]
        } as i32;
    }
    if i == 0 {
        for j in 1..16 {
            if e.tests & (1 << j) == 0 { e.test[j] = c.server.scissor_test; }
        }
        e.tests = 0xfffe;
        c.server.scissor_test = action;
    } else {
        e.tests |= 1 << i;
        e.test[(i & 15) as usize] = action;
    }
    0
}

listed!(glEnablei(c, cap: u32, i: u32), false, { enable_at(c, cap, i, 1) });
listed!(glDisablei(c, cap: u32, i: u32), false, { enable_at(c, cap, i, 0) });
call!(glIsEnabledi(c, cap: u32, i: u32), false, { enable_at(c, cap, i, READ) });

unsafe fn viewport_query(c: &mut Context, q: u32, i: u32, kind: u32, at: u64, room: u32) -> i32 {
    if i >= 16 { return c.fail(INVALID_VALUE); }
    let s = &c.server;
    let e = &c.extra;
    let k = (i & 15) as usize;
    let bit = 1 << i;
    if q == 0x0c11 {
        let v = if e.tests & bit == 0 { s.scissor_test } else { e.test[k] };
        return single(c, kind, at, room, v as f64);
    }
    if q == 0x0b70 {
        let near = if e.ranges & bit == 0 { s.near } else { e.range[k][0] };
        let far = if e.ranges & bit == 0 { s.far } else { e.range[k][1] };
        // exports-later truncates indexed float values before widening to BigInt.
        if kind == LONG && near.is_finite() && far.is_finite() {
            return output(c, kind, at, room, 2, false, near as i64 as f64, far as i64 as f64,
                0.0, 0.0);
        }
        return output(c, kind, at, room, 2, false, near, far, 0.0, 0.0);
    }
    if q == 0x0c10 {
        let v = if e.scissors & bit == 0 { &s.scissor } else { &e.box_at[k] };
        return output(c, kind, at, room, 4, false,
            v[0] as f64, v[1] as f64, v[2] as f64, v[3] as f64);
    }
    let v = if e.views & bit == 0 { &s.viewport } else { &e.view[k] };
    output(c, kind, at, room, 4, false, v[0], v[1], v[2], v[3])
}

// Variable arguments outlive the caller's grant. Each extent belongs to a definition
// serial, so replacing a list never recycles the pending definition's arguments.
const EXTRA_ROWS: usize = 128;
const BLOCKS: usize = 2048;
const QUANTUM: u32 = 128;
const LIST_BYTES: usize = BLOCKS * QUANTUM as usize;

fn matches_payload(op: u32) -> bool {
    op == Op::Packet as u32 || op == Op::Uniform as u32 || op == Op::Upload as u32
        || op == Op::MapDefinition as u32 || op == Op::Compressed as u32
}

impl Context {
    unsafe fn shader_table<'a>(&self) -> &'a mut ShaderTable {
        let dir = (self.root as usize * 4) as *mut Directory;
        if self.phase != TRIAL { return &mut (*dir).shaders; }
        if (*dir).copied_shaders == 0 {
            core::ptr::copy_nonoverlapping(core::ptr::addr_of!((*dir).shaders),
                core::ptr::addr_of_mut!((*dir).trial_shaders), 1);
            (*dir).copied_shaders = 1;
        }
        &mut (*dir).trial_shaders
    }

    unsafe fn payload(&self, cmd: &Command) -> Option<u64> {
        if cmd.bytes == 0 { return Some(0); }
        let end = cmd.block.checked_add(cmd.bytes.div_ceil(QUANTUM))?;
        let used = &(*self.tape()).used;
        if used.get(cmd.block as usize..end as usize)?.iter().any(|&v| v != cmd.serial) {
            return None;
        }
        let dir = (self.root as usize * 4) as *const Directory;
        Some(core::ptr::addr_of!((*dir).payload) as u64 + (cmd.block * QUANTUM) as u64)
    }

    unsafe fn blocks<'a>(&self) -> &'a mut [u32; BLOCKS] {
        let dir = (self.root as usize * 4) as *mut Directory;
        if self.phase == TRIAL { &mut (*dir).trial_used } else { &mut (*dir).tape.used }
    }

    unsafe fn room_for(&self, bytes: u64) -> i32 {
        if bytes > LIST_BYTES as u64 { return CAPACITY; }
        let status = self.can_append(1);
        if status != 0 || bytes == 0 { return status; }
        let count = (bytes as u32).div_ceil(QUANTUM);
        let mut start = 0;
        for (i, &v) in self.blocks().iter().enumerate() {
            if v != 0 { start = i as u32 + 1; }
            if i as u32 + 1 - start == count { return start as i32; }
        }
        CAPACITY
    }

    unsafe fn save_data(&mut self, op: u32, start: u32, bytes: u32) -> u64 {
        for block in self.blocks().iter_mut().skip(start as usize)
            .take(bytes.div_ceil(QUANTUM) as usize)
        {
            *block = self.list.serial;
        }
        let Some(cmd) = self.append(op) else { return 0 };
        cmd.block = start;
        cmd.bytes = bytes;
        let dir = (self.root as usize * 4) as *mut Directory;
        core::ptr::addr_of_mut!((*dir).payload) as u64 + (start * QUANTUM) as u64
    }

    unsafe fn tail<'a>(&self) -> &'a mut Matrix {
        let rows = core::ptr::addr_of_mut!((*self.tape()).commands).cast::<Command>();
        &mut (*rows.add((self.list.last.wrapping_sub(1) as usize) % COMMANDS)).args
    }
}

const VIEW: u32 = 1;
const BOXES: u32 = 2;
const RANGES: u32 = 3;
const PATCH: u32 = 4;
const POINTS: u32 = 5;
const SAMPLE: u32 = 6;
const INTEGER_SAMPLE: u32 = 7;
const MAP: u32 = 8;
const PATTERN: u32 = 9;
const PRIORITIES: u32 = 10;

// A replay validates the payload against the opcode again. Only the initial call
// can use a guest pointer. Pixel maps have already resolved the unpack binding.
unsafe fn packet(c: &mut Context, op: u32, a: u32, b: u32, ty: u32, src: u64, room: u32) -> i32 {
    let bytes = match op {
        VIEW | BOXES | RANGES => {
            if a > 16 || b > 16 - a { return c.fail(INVALID_VALUE); }
            b * 16
        }
        PATCH => match a { 0x8e73 => 8, 0x8e74 => 16, _ => return c.fail(INVALID_ENUM) },
        POINTS => if a == 0x8129 { 12 } else { 4 },
        SAMPLE | INTEGER_SAMPLE => if matches!(b, 0x1004 | 0x8e46) { 16 } else { 4 },
        MAP if (0xc70..=0xc79).contains(&a) && (1..=256).contains(&b)
            && matches!(ty, F32 | U16 | U32) => b * component_width(ty),
        PATTERN => 128,
        PRIORITIES if a <= LIST_BYTES as u32 / 8 => a * 8,
        _ => return BAD_CONTEXT,
    };
    if c.phase != 0 {
        if room != bytes || (bytes != 0 && src == 0) { return BAD_CONTEXT; }
    } else if op != MAP && op != PATTERN && !guest_grant(c, src, room, bytes as u64) {
        return BAD_OUTPUT;
    }
    let block = if c.list.mode == 0 { 0 } else { c.room_for(bytes as u64) };
    if block < 0 { return block; }
    let status = if c.list.mode == COMPILE { 0 } else {
        apply_packet(c, op, a, b, ty, src)
    };
    if status >= 0 && c.list.mode != 0 {
        let dst = c.save_data(Op::Packet as u32, block as u32, bytes);
        if dst != 0 {
            if bytes != 0 { duplicate(dst, src, bytes); }
            let v = c.tail();
            v[0] = op as f64;
            v[1] = a as f64;
            v[2] = b as f64;
            v[3] = ty as f64;
        }
    }
    status
}

unsafe fn apply_packet(c: &mut Context, op: u32, a: u32, b: u32, ty: u32, src: u64) -> i32 {
    if op <= RANGES { return rectangles_at(c, op, a, b, src); }
    if op == MAP { return install_map(c, a - 0xc70, b, ty, src); }
    if op == PRIORITIES { return priorities(c, a, src); }
    if op == PATTERN {
        duplicate(c.extra.pattern.as_mut_ptr() as u64, src, 128);
        return 0;
    }
    if op == SAMPLE || op == INTEGER_SAMPLE {
        if !matches!(ty, F32 | I32 | U32) { return BAD_CONTEXT; }
        if op == INTEGER_SAMPLE && b == 0x1004 {
            if texture_slot(a) == 11 { return c.fail(INVALID_ENUM); }
            let owner = c.texture_id(a);
            if owner == 0 { return c.fail(INVALID_ENUM); }
            let Some(s) = c.names().book.configure(owner) else { return CAPACITY };
            for k in 0..4 { s.set(20 + k as usize, component(src + k * 4, ty, false)); }
            return 0;
        }
        #[inline(always)]
        unsafe fn lane(src: u64, ty: u32, op: u32, b: u32, i: u64) -> f64 {
            if op == SAMPLE { parameter_lane(src + 4 * i, ty, b) }
            else { component(src + 4 * i, ty, false) }
        }
        let x = lane(src, ty, op, b, 0);
        if !matches!(b, 0x1004 | 0x8e46) {
            return sampling(c, a, b, x, false, 0.0, 0.0, 0.0);
        }
        return sampling(c, a, b, x, true, lane(src, ty, op, b, 1),
            lane(src, ty, op, b, 2), lane(src, ty, op, b, 3));
    }
    let value = |i: u64| component(src + i * 4, F32, false);
    if op == PATCH {
        if a == 0x8e73 {
            c.inner = [value(0), value(1)];
        } else {
            c.outer = [value(0), value(1), value(2), value(3)];
        }
        return 0;
    }
    let x = value(0);
    match a {
        0x8126..=0x8128 => {
            if !(x >= 0.0) { return c.fail(INVALID_VALUE); }
            c.server.point[((a - 0x8126) & 3) as usize] = x;
        }
        0x8129 => {
            c.server.point[3] = x;
            c.server.point[4] = value(1);
            c.server.point[5] = value(2);
        }
        0x8ca0 if x == 0x8ca1 as f64 || x == 0x8ca2 as f64 => c.server.sprite_origin = x as u32,
        _ => return c.fail(INVALID_ENUM),
    }
    0
}

fn rounded(x: f64) -> f64 {
    if x == 0.0 || x.abs() >= 4503599627370496.0 || x.is_nan() { return x; }
    let v = integer(x) as i64 as f64;
    if v == 0.0 && x < 0.0 { -0.0 } else { v }
}

// Changing index zero freezes each following slot at its previous value.
unsafe fn rectangles_at(c: &mut Context, op: u32, first: u32, count: u32, src: u64) -> i32 {
    let ty = if op == BOXES { I32 } else { F32 };
    if op != RANGES {
        for i in 0..count {
            let at = src + i as u64 * 16;
            if component(at + 8, ty, false) < 0.0 || component(at + 12, ty, false) < 0.0 {
                return c.fail(INVALID_VALUE);
            }
        }
    }
    let s = &mut c.server;
    let e = &mut c.extra;
    for i in 0..count {
        let k = ((first + i) & 15) as usize;
        let at = src + i as u64 * 16;
        if op == BOXES {
            let v = if k == 0 {
                for j in 1..16 {
                    if e.scissors & (1 << j) == 0 { e.box_at[j] = s.scissor; }
                }
                e.scissors = 0xfffe;
                &mut s.scissor
            } else {
                e.scissors |= 1 << k;
                &mut e.box_at[k]
            };
            for (j, out) in v.iter_mut().enumerate() { *out = get_word(at, j as u32) as i32; }
        } else if op == RANGES {
            let near = unit(component(at, F64, false));
            let far = unit(component(at + 8, F64, false));
            if k == 0 {
                for j in 1..16 {
                    if e.ranges & (1 << j) == 0 { e.range[j] = [s.near, s.far]; }
                }
                e.ranges = 0xfffe;
                s.near = near;
                s.far = far;
            } else {
                e.ranges |= 1 << k;
                e.range[k] = [near, far];
            }
        } else {
            let v = if k == 0 {
                for j in 1..16 {
                    if e.views & (1 << j) == 0 { e.view[j] = s.viewport; }
                }
                e.views = 0xfffe;
                &mut s.viewport
            } else {
                e.views |= 1 << k;
                &mut e.view[k]
            };
            for (j, out) in v.iter_mut().enumerate() {
                let x = rounded(component(at + j as u64 * 4, F32, false));
                *out = if j < 2 { x.clamp(-32768.0, 32767.0) }
                    else if x > 4096.0 { 4096.0 } else { x };
            }
        }
    }
    0
}

macro_rules! view_entry {
    ($entry:ident, $op:expr) => {
        call!($entry(c, first: u32, n: u32, lo: u32, hi: u32, room: u32), false, {
            packet(c, $op, first, n, 0, address(lo, hi), room)
        });
    };
}

view_entry!(glViewportArrayv, VIEW);
view_entry!(glScissorArrayv, BOXES);
view_entry!(glDepthRangeArrayv, RANGES);
call!(glPointParameterfv(c, q: u32, lo: u32, hi: u32, room: u32), false, {
    packet(c, POINTS, q, 0, 0, address(lo, hi), room)
});
call!(glPatchParameterfv(c, q: u32, lo: u32, hi: u32, room: u32), false, {
    packet(c, PATCH, q, 0, 0, address(lo, hi), room)
});

// Record the submitted shape and raw lanes. No current link is needed to compile
// a uniform command, and replay can select a different program in a sharing context.
unsafe fn uniform_command(c: &mut Context, t: &mut ShaderTable, location: u32, count: i32,
    kind: u32, form: u32, transpose: bool, vector: bool, src: u64, room: u32,
    a: f64, b: f64, d: f64, e: f64) -> i32
{
    let rows = form & 255;
    let cols = form >> 8;
    if !(1..=4).contains(&rows) || cols > 4 || !matches!(kind, F32 | F64 | I32 | U32)
        || (!vector && (cols != 0 || count != 1)) || (transpose && cols == 0)
    {
        return BAD_CONTEXT;
    }
    let bytes = if vector {
        count.max(0) as u64 * (rows * cols.max(1) * component_width(kind)) as u64
    } else { 0 };
    if c.phase == 0 {
        if vector && !guest_grant(c, src, room, bytes) { return BAD_OUTPUT; }
    } else if bytes != room as u64 || (bytes != 0 && src == 0) {
        return BAD_CONTEXT;
    }
    let block = if c.list.mode != 0 { c.room_for(bytes) } else { 0 };
    if block < 0 { return block; }
    let status = if c.list.mode == COMPILE { 0 } else {
        apply_uniform(c, t, false, 0, location, count, kind, form, transpose, vector,
            src, room, a, b, d, e)
    };
    if status >= 0 && c.list.mode != 0 {
        let dst = c.save_data(Op::Uniform as u32, block as u32, bytes as u32);
        if dst != 0 {
            duplicate(dst, src, bytes as u32);
            let v = c.tail();
            v[0] = location as f64;
            v[1] = count as f64;
            v[2] = kind as f64;
            v[3] = form as f64;
            v[4] = transpose as u32 as f64;
            v[5] = vector as u32 as f64;
            v[6] = a;
            v[7] = b;
            v[8] = d;
            v[9] = e;
        }
    }
    status
}

// Keep each rounding residue until the final sum. Splitting at 26 bits makes
// the leading product exact and needs neither a fused operation nor a table.
#[inline(always)]
fn product_tail(a: f64, b: f64, product: f64) -> f64 {
    let high_a = f64::from_bits(a.to_bits() & !0x7ff_ffff);
    let high_b = f64::from_bits(b.to_bits() & !0x7ff_ffff);
    let low_a = a - high_a;
    let low_b = b - high_b;
    ((high_a * high_b - product + low_a * high_b) + high_a * low_b) + low_a * low_b
}

#[inline(always)]
fn residue(a: f64, b: f64, sum: f64) -> f64 {
    let part = sum - a;
    (a - (sum - part)) + (b - part)
}

// Reconstruct the product and addition residuals for the Apple rounding sites.
// The reduced arguments and coefficients stay far below overflow.
#[inline(always)]
fn fused(a: f64, b: f64, c: f64) -> f64 {
    let p = a * b;
    let s = p + c;
    s + (product_tail(a, b, p) + residue(p, c, s))
}

unsafe fn query_buffer(c: &mut Context, name: u32, buffer: u32, q: u32, offset: u64,
    kind: u32, signed: bool) -> i32
{
    let names = c.catalog();
    let query = names.row(names.find(QUERY, c.id, name));
    let object = names.row(names.find(BUFFER, c.group, buffer));
    if query.target == 0 || c.objects.active.contains(&name) || object.target == 0 {
        return c.fail(INVALID_OPERATION);
    }
    if (offset as i64) < 0 { return c.fail(INVALID_VALUE); }
    if !names.book.valid(c.capacity()) { return BAD_CONTEXT; }
    let owner = object.serial as u64;
    if names.apart(owner) { return c.fail(INVALID_OPERATION); }
    let buf = names.book.image(owner, BUFFER_KEY);
    if offset + (kind & 15) as u64 > buf.length as u64 { return c.fail(INVALID_OPERATION); }
    let value = match q {
        0x8867 => (query.last == 0) as u32 as f64,
        0x9194 if query.last != 0 => return 0,
        0x8866 if query.last != 0 => return PENDING,
        0x8866 | 0x9194 => query.result,
        _ => return c.fail(INVALID_ENUM),
    };
    if !value.is_finite() { return BAD_CONTEXT; }
    if buf.device != 0 { return NEED_PIXELS; }
    let status = c.check_map(owner, true);
    if status != 0 { return status; }
    let dst = c.writable_buffer(owner);
    if dst == 0 { return CAPACITY; }
    let v = if kind == LONG { value } else {
        value.min(if signed { 2147483647.0 } else { 4294967295.0 })
    };
    store((dst + offset) as *mut u8, kind, v, false);
    c.mirror_map(owner, offset as u32, kind & 15);
    0
}

call!(countWaited(c, name: u32), false, {
    let names = c.catalog();
    let row = names.row(names.find(QUERY, c.id, name));
    if row.last == 0 { 0 } else { row.first as i32 }
});

// A parked caller has a reference to the fence even after deletion. Completion
// and timeout are ordered by the engine's delivery of the two notifications.
fn drop_wait(c: &mut Context, names: &mut Names) {
    let slot = names.by_serial(SYNC, c.wait_sync);
    let row = names.edit(slot);
    if slot != 0 && row.refs != 0 && row.owner == c.group {
        row.refs -= 1;
        if row.refs == 0 && row.name == 0 { row.kind = 0; }
    }
    c.wait_sync = 0;
    c.wait_start = 0;
    c.wait_duration = 0;
}

#[no_mangle]
pub unsafe extern "C" fn waitStart(root: u32, id: u32, sync: u32, flags: u32,
    lo: u32, hi: u32, now_lo: u32, now_hi: u32) -> i32
{
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if c.wait_sync != 0 { return BAD_CONTEXT; }
    let names = c.names();
    let slot = names.find(SYNC, c.group, sync);
    if c.primitive != 0 || slot == 0 || flags > 1 {
        c.fail(if c.primitive != 0 { INVALID_OPERATION } else { INVALID_VALUE });
        return 0x911d;
    }
    let row = names.edit(slot);
    if row.target == 1 { return 0x911a; }
    if row.target != 2 || row.refs >= SLOTS as u32 || row.serial == 0 { return BAD_CONTEXT; }
    let duration = address(lo, hi);
    if duration == 0 { return 0x911b; }
    row.refs += 1;
    c.wait_sync = row.serial;
    c.wait_start = address(now_lo, now_hi);
    c.wait_duration = duration;
    0
}

#[no_mangle]
pub unsafe extern "C" fn waitResume(root: u32, id: u32, lo: u32, hi: u32, cancel: u32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if c.wait_sync == 0 || cancel > 1 { return BAD_CONTEXT; }
    let names = c.names();
    let row = names.row(names.by_serial(SYNC, c.wait_sync));
    if row.refs == 0 || row.owner != c.group || !matches!(row.target, 1 | 2) {
        return BAD_CONTEXT;
    }
    let now = address(lo, hi);
    let answer = if cancel != 0 { 0x911d }
        else if row.target == 1 { 0x911c }
        else if c.wait_duration != u64::MAX
            && now.saturating_sub(c.wait_start) >= c.wait_duration { 0x911b }
        else { return PENDING };
    drop_wait(c, names);
    answer
}

#[no_mangle]
pub unsafe extern "C" fn syncAnswer(root: u32, id: u32, sync: u32, q: u32, size: i32,
    len_lo: u32, len_hi: u32, len_room: u32, lo: u32, hi: u32, room: u32) -> i32
{
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    let length = address(len_lo, len_hi);
    let dst = address(lo, hi);
    let names = c.catalog();
    let state = names.row(names.find(SYNC, c.group, sync)).target;
    let valid = c.primitive == 0 && state != 0 && (0x9112..=0x9115).contains(&q);
    let n = (valid && size > 0) as u32;
    if (length != 0 && !guest_grant(c, length, len_room, 4))
        || (n != 0 && dst != 0 && (!guest_grant(c, dst, room, 4)
            || (length != 0 && intersect(length, 4, dst, 4))))
    {
        return BAD_OUTPUT;
    }
    if !valid {
        c.fail(if c.primitive != 0 { INVALID_OPERATION }
            else if state == 0 { INVALID_VALUE } else { INVALID_ENUM });
    }
    if length != 0 { put_word(length, 0, n); }
    if n != 0 && dst != 0 { put_word(dst, 0, sync_value(state, q)); }
    n as i32
}

fn sync_value(state: u32, q: u32) -> u32 {
    match q {
        0x9112 => 0x9116,
        0x9113 => 0x9117,
        0x9114 => if state == 1 { 0x9119 } else { 0x9118 },
        _ => 0,
    }
}

// The queue owner acknowledges a particular operation once. A pending GL call
// itself changes nothing. A late acknowledgment cannot satisfy the following one.
#[no_mangle]
pub unsafe extern "C" fn submissionTicket(root: u32, id: u32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if c.objects.device == 0 || c.ready != 0 { return 0; }
    if c.submission == i32::MAX as u32 { return CAPACITY; }
    c.submission as i32 + 1
}

#[no_mangle]
pub unsafe extern "C" fn completeSubmission(root: u32, id: u32, ticket: u32,
    operation: u32, flags: u32) -> i32
{
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if c.objects.device == 0 || c.ready != 0 || ticket > i32::MAX as u32
        || ticket != c.submission + 1 { return 0; }
    let valid = match operation {
        1 | 2 | 5 => flags == 0,
        3 | 4 => valid_barriers(flags, operation == 4),
        _ => false,
    };
    if !valid || c.primitive != 0 { return BAD_CONTEXT; }
    c.submission = ticket;
    c.ready = operation;
    c.barriers = flags;
    1
}

fn submission(c: &mut Context, operation: u32, flags: u32) -> i32 {
    if c.objects.device == 0 { return 0; }
    if c.ready == 0 { return if c.submission == i32::MAX as u32 { CAPACITY } else { PENDING }; }
    if c.ready != operation || flags != c.barriers { return STALE; }
    c.ready = 0;
    c.barriers = 0;
    0
}

fn valid_barriers(flags: u32, region: bool) -> bool {
    let mask = if region { 0x2c2c } else { 0xffff };
    flags == u32::MAX || flags & !mask == 0
}

call!(glFlush(c), false, { submission(c, 1, 0) });
call!(glFinish(c), false, { submission(c, 2, 0) });
call!(glMemoryBarrier(c, flags: u32, region: u32), false, {
    if !valid_barriers(flags, region != 0) { return c.fail(INVALID_VALUE); }
    submission(c, if region == 0 { 3 } else { 4 }, flags)
});
call!(glTextureBarrier(c), false, { submission(c, 5, 0) });
call!(glReleaseShaderCompiler(c), false, { 0 });
call!(glGetShaderPrecisionFormat(c, stage: u32, precision: u32,
    lo: u32, hi: u32, room: u32), false, {
    if !matches!(stage, 0x8b30 | 0x8b31) || !(0x8df0..=0x8df5).contains(&precision) {
        return c.fail(INVALID_ENUM);
    }
    let float = precision < 0x8df3;
    output(c, INT, address(lo, hi), room, 3, false, if float { 127.0 } else { 31.0 },
        if float { 127.0 } else { 30.0 }, if float { 23.0 } else { 0.0 }, 0.0)
});

call!(glGetInternalformativ(c, target: u32, f: u32, q: u32,
    lo: u32, hi: u32, room: u32), false, {
    if texture_slot(target) == 11 && target != 0x8d41 { return c.fail(INVALID_ENUM); }
    let known = matches!(f, RED | RG | RGB | RGBA | ALPHA | LUMINANCE | LA | Z_COMPONENT
        | Z_STENCIL | STENCIL_INDEX | 0x8229..=0x823c | 0x8051 | 0x8054 | 0x8058 | 0x8059
        | 0x805b | 0x8f94..=0x8f9b | 0x8814 | 0x8815 | 0x881a | 0x881b | 0x8d70 | 0x8d71
        | 0x8d76 | 0x8d77 | 0x8d7c | 0x8d7d | 0x8d82 | 0x8d83 | 0x8d88 | 0x8d89
        | 0x8d8e | 0x8d8f | 0x906f | 0x8c3a | 0x8c3d | 0x8c40..=0x8c43 | 0x81a5..=0x81a7
        | 0x8cac | 0x88f0 | 0x8cad | 0x8d48 | 0x8dbb..=0x8dbe | 0x8e8c..=0x8e8f
        | 0x8c4c..=0x8c4f | 0x8225 | 0x8226);
    let samples = known && matches!(target, 0x8d41 | 0x9100 | 0x9102);
    let at = address(lo, hi);
    let value = match q {
        0x9380 => (samples as u32) * 2,
        0x80a9 if samples => return output(c, INT, at, room, 2, false, 4.0, 2.0, 0.0, 0.0),
        0x80a9 => return 0,
        0x826f => known as u32,
        0x8270 => if known { f } else { 0 },
        _ => return c.fail(INVALID_ENUM),
    };
    single(c, INT, at, room, value as f64)
});

// Current bindings belong to the directory. DC numbers and formats have already
// been resolved by their owner. A failed switch leaves both bindings untouched.
unsafe fn current_id(root: u32, thread: u32) -> u32 {
    let Some(dir) = directory(root) else { return u32::MAX };
    if thread == 0 { return u32::MAX; }
    let mut found = 0;
    for (bucket, &first) in dir.first.iter().enumerate() {
        let mut link = first;
        let mut newer = u32::MAX;
        while link != 0 {
            let at = link as u64 * 4;
            if overlaps(at, at + contextBytes() as u64, root, directoryBytes() + dir.pixel_bytes) {
                return u32::MAX;
            }
            let Some(ptr) = place::<Context>(link) else { return u32::MAX };
            let c = &*ptr;
            if c.id == 0 || c.id > dir.issued || c.id >= newer || c.layout != LAYOUT
                || c.root != root || c.id as usize % BUCKETS != bucket { return u32::MAX; }
            if c.thread == thread {
                if found != 0 { return u32::MAX; }
                found = c.id;
            }
            newer = c.id;
            link = c.next;
        }
    }
    found
}

#[no_mangle]
pub unsafe extern "C" fn contextCurrent(root: u32, thread: u32, field: u32) -> i32 {
    let id = current_id(root, thread);
    if id == u32::MAX { return BAD_CONTEXT; }
    if id == 0 { return 0; }
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    match field {
        0 => id as i32,
        1 => c.draw_dc as i32,
        2 => c.read_dc as i32,
        _ => BAD_CONTEXT,
    }
}

#[no_mangle]
pub unsafe extern "C" fn contextFormat(root: u32, id: u32, format: u32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if format == 0 || c.pixel_format != 0 { return BAD_CONTEXT; }
    c.pixel_format = format;
    0
}

fn detach(c: &mut Context) {
    c.thread = 0;
    c.draw_dc = 0;
    c.read_dc = 0;
}

#[no_mangle]
pub unsafe extern "C" fn contextSwitch(root: u32, thread: u32, id: u32,
    draw: u32, read: u32, draw_format: u32, read_format: u32,
    width: i32, height: i32, double: u32, depth: u32) -> i32
{
    let old = current_id(root, thread);
    if old == u32::MAX { return BAD_CONTEXT; }
    if old != 0 && open(root, old).is_none() { return BAD_CONTEXT; }
    if id == 0 {
        if old == 0 && draw == 0 { return 6; }
    } else {
        let Some(c) = open(root, id) else { return 6 };
        if draw == 0 || read == 0 { return 6; }
        if c.pixel_format == 0 || c.pixel_format != draw_format || draw_format != read_format {
            return 2000;
        }
        if c.thread != 0 && c.thread != thread { return 170; }
        let status = attach(root, id, width, height, double, depth);
        if status != 0 { return status; }
        let Some(c) = find(root, id, false) else { return BAD_CONTEXT };
        c.thread = thread;
        c.draw_dc = draw;
        c.read_dc = read;
    }
    if old != 0 && old != id {
        let Some(c) = find(root, old, false) else { return BAD_CONTEXT };
        detach(c);
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn threadEnded(root: u32, thread: u32) -> i32 {
    let id = current_id(root, thread);
    if id == u32::MAX { return BAD_CONTEXT; }
    if id != 0 && open(root, id).is_none() { return BAD_CONTEXT; }
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    if let Some(e) = dir.windows.errors.iter_mut().find(|e| e.thread == thread) {
        e.thread = 0;
        e.code = 0;
    }
    if id == 0 { return 0; }
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if c.wait_sync != 0 {
        let names = c.names();
        drop_wait(c, names);
    }
    detach(c);
    1
}

#[no_mangle]
pub unsafe extern "C" fn contextDelete(root: u32, thread: u32, id: u32) -> i32 {
    if thread == 0 { return BAD_CONTEXT; }
    let Some(c) = open(root, id) else { return 6 };
    if c.thread != 0 && c.thread != thread { return 170; }
    if release(root, id) == 0 { BAD_CONTEXT } else { 0 }
}

#[no_mangle]
pub unsafe extern "C" fn contextCopy(root: u32, source: u32, dst: u32, mask: u32) -> i32 {
    if open(root, source).is_none() || !open(root, dst).is_some_and(|c| c.thread == 0) {
        return 6;
    }
    let result = copyAttribs(root, source, dst, mask);
    if result == 1 { 0 } else { result }
}

#[no_mangle]
pub unsafe extern "C" fn resize(root: u32, id: u32, w: i32, h: i32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if w < 0 || h < 0 { return BAD_CONTEXT; }
    if c.attached != 0 {
        c.frame_width = w as u32;
        c.frame_height = h as u32;
    }
    0
}

#[repr(C)]
struct ExtensionList {
    owner: u32,
    bytes: u32,
    text: [u8; 8192],
}

// A cold producer supplies the advertised list in final order, after filtering.
// Spaces are separators, never part of a name.
#[no_mangle]
pub unsafe extern "C" fn contextExtensions(root: u32, id: u32,
    lo: u32, hi: u32, bytes: u32) -> i32
{
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    let src = address(lo, hi);
    if bytes > 8192 { return CAPACITY; }
    if !guest_grant(c, src, bytes, bytes as u64) { return BAD_OUTPUT; }
    let mut start = true;
    let mut count = 0;
    for i in 0..bytes {
        let v = *((src + i as u64) as *const u8);
        if !(32..127).contains(&v) || (start && v == 32) { return BAD_OUTPUT; }
        if start { count += 1; }
        start = v == 32;
    }
    if count != c.extensions || (start && bytes != 0) { return BAD_OUTPUT; }
    if count == 0 { return 0; }
    let dir = (root as usize * 4) as *mut Directory;
    let lists = &mut (*dir).strings;
    if lists.iter().any(|s| s.owner == id) { return BAD_CONTEXT; }
    let Some(s) = lists.iter_mut().find(|s| s.owner == 0) else { return CAPACITY };
    duplicate(s.text.as_mut_ptr() as u64, src, bytes);
    s.owner = id;
    s.bytes = bytes;
    0
}

unsafe fn extension_text(c: &Context, indexed: bool, index: u32, dst: u64, room: u32) -> i32 {
    let dir = (c.root as usize * 4) as *const Directory;
    if c.extensions == 0 {
        if !guest_grant(c, dst, room, 1) { return BAD_OUTPUT; }
        *(dst as *mut u8) = 0;
        return 1;
    }
    let lists = &(*dir).strings;
    let Some(s) = lists.iter().find(|s| s.owner == c.id) else { return UNSUPPORTED };
    if s.bytes == 0 || s.bytes > 8192 { return BAD_CONTEXT; }
    let mut first = 0;
    let mut end = s.bytes;
    let mut n = 0;
    for i in 0..s.bytes {
        if s.text[i as usize & 8191] == 32 {
            if indexed && n == index { end = i; }
            n += 1;
            if indexed && n == index { first = i + 1; }
        }
    }
    if n + 1 != c.extensions || end <= first { return BAD_CONTEXT; }
    let len = end - first;
    if !guest_grant(c, dst, room, len as u64 + 1) { return BAD_OUTPUT; }
    duplicate(dst, s.text.as_ptr() as u64 + first as u64, len);
    *((dst + len as u64) as *mut u8) = 0;
    len as i32 + 1
}

call!(glGetStringi(c, q: u32, i: u32, lo: u32, hi: u32, room: u32), false, {
    if !matches!(q, 0x1f03 | 0x9553) { return c.fail(INVALID_ENUM); }
    if q == 0x9553 || i >= c.extensions { return c.fail(INVALID_VALUE); }
    extension_text(c, true, i, address(lo, hi), room)
});

call!(glGetString(c, q: u32, lo: u32, hi: u32, room: u32), false, {
    let dst = address(lo, hi);
    if q == 0x1f03 {
        if c.core() { return c.fail(INVALID_ENUM); }
        return extension_text(c, false, 0, dst, room);
    }
    let length = match q {
        0x1f00 => 16,
        0x1f01 => 29,
        0x1f02 => 3,
        0x8b8c => 4,
        0x8874 => {
            let src = c.error_text.as_ptr() as u64;
            let n = c.error_length;
            let result = string_result(c, src, n, n as i32 + 1, dst, room);
            return if result < 0 { result } else { result + 1 };
        }
        _ => return c.fail(INVALID_ENUM),
    };
    if !guest_grant(c, dst, room, length + 1) { return BAD_OUTPUT; }
    if q == 0x1f00 || q == 0x1f01 {
        write_unaligned(dst as *mut u64, u64::from_le_bytes(*b"Bottlify"));
        if q == 0x1f00 {
            write_unaligned((dst + 8) as *mut u64, u64::from_le_bytes(*b" Project"));
        } else {
            write_unaligned((dst + 8) as *mut u64, u64::from_le_bytes(*b" WebGPU "));
            write_unaligned((dst + 16) as *mut u64, u64::from_le_bytes(*b"Video Ad"));
            write_unaligned((dst + 24) as *mut u32, u32::from_le_bytes(*b"apte"));
            *((dst + 28) as *mut u8) = b'r';
        }
    } else {
        let glsl = q == 0x8b8c;
        let old = glsl && (c.major, c.minor) < (3, 3);
        let major = if old { 1 } else { c.major };
        let minor = if !old { c.minor } else if c.major == 3 { c.minor + 3 }
            else if c.major == 2 { c.minor + 1 } else { 1 };
        *(dst as *mut u8) = b'0' + major as u8;
        *((dst + 1) as *mut u8) = b'.';
        *((dst + 2) as *mut u8) = b'0' + minor as u8;
        if glsl { *((dst + 3) as *mut u8) = b'0'; }
    }
    *((dst + length) as *mut u8) = 0;
    length as i32 + 1
});

// The default environment is shared until a write. Attribute stacks and copied
// contexts hold their own references, including after the source goes away.
#[derive(Clone, Copy)]
#[repr(C)]
struct Environment {
    refs: u32,
    color: Vector,
    values: [f64; 19],
    modes: [u32; 4],
    object: [Vector; 4],
    eye: [Vector; 4],
}

impl Environment {
    fn init(&mut self) {
        for i in 0..3 { self.values[i] = 8448.0; }
        self.values[3] = 1.0;
        self.values[4] = 1.0;
        self.values[5] = 5890.0;
        self.values[6] = 34168.0;
        self.values[7] = 34166.0;
        self.values[8] = 5890.0;
        self.values[9] = 34168.0;
        self.values[10] = 34166.0;
        self.values[11] = 768.0;
        self.values[12] = 768.0;
        for i in 13..17 { self.values[i] = 770.0; }
        self.modes.fill(0x2400);
        self.object[0][0] = 1.0;
        self.object[1][1] = 1.0;
        self.eye = self.object;
    }
}

#[repr(C)]
struct Environments {
    rows: [Environment; 128],
}

impl Environments {
    fn valid(&self, units: &[u32; 16]) -> bool {
        units.iter().all(|&i| i == 0 || (i < 128
            && (1..=SLOTS as u32 * 17).contains(&self.rows[i as usize & 127].refs)))
    }

    fn hold(&mut self, units: &[u32; 16]) {
        for &i in units {
            if i != 0 { self.rows[i as usize & 127].refs += 1; }
        }
    }

    fn drop_units(&mut self, units: &[u32; 16]) {
        for &i in units {
            if i != 0 {
                let r = &mut self.rows[i as usize & 127];
                r.refs = r.refs.saturating_sub(1);
            }
        }
    }

    fn change(&mut self, id: &mut u32) -> Option<&mut Environment> {
        let i = *id as usize & 127;
        if i != 0 && self.rows[i].refs == 1 { return self.rows.get_mut(i); }
        let j = self.rows.iter().enumerate().skip(1).find(|(_, r)| r.refs == 0)?.0;
        let src = self.rows.as_ptr();
        // Direct row copy avoids an addressable aggregate temporary.
        unsafe { core::ptr::copy_nonoverlapping(src.add(i), self.rows.as_mut_ptr().add(j), 1); }
        if i != 0 { self.rows[i].refs -= 1; }
        *id = j as u32;
        self.rows.get_mut(j)?.refs = 1;
        self.rows.get_mut(j)
    }
}

impl Context {
    unsafe fn environments<'a>(&self) -> &'a mut Environments {
        let dir = (self.root as usize * 4) as *mut Directory;
        if self.phase == TRIAL { &mut (*dir).trial_env } else { &mut (*dir).environments }
    }
}

fn env_index(target: u32, q: u32) -> usize {
    if target == 0x8500 && q == 0x8501 { return 17; }
    if target == 0x8861 && q == 0x8862 { return 18; }
    if target != 0x2300 { return 20; }
    match q {
        0x2200 => 0,
        0x8571 => 1,
        0x8572 => 2,
        0x8573 => 3,
        0x0d1c => 4,
        0x8580..=0x8582 => 5 + (q & 3) as usize,
        0x8588..=0x858a => 8 + (q & 3) as usize,
        0x8590..=0x8592 => 11 + (q & 3) as usize,
        0x8598..=0x859a => 14 + (q & 3) as usize,
        0x2201 => 19,
        _ => 20,
    }
}

unsafe fn env_command(c: &mut Context, gen: bool, target: u32, q: u32, vector: bool,
    x: f64, y: f64, z: f64, w: f64) -> i32
{
    if c.primitive != 0 || c.core() { return c.fail(INVALID_OPERATION); }
    recorded!(c, Environment, (gen as u32, target, q, vector as u32, x, y, z, w), {
        install_env(c, gen, target, q, vector, x, y, z, w)
    })
}

unsafe fn install_env(c: &mut Context, gen: bool, target: u32, q: u32, vector: bool,
    x: f64, y: f64, z: f64, w: f64) -> i32
{
    let slot = (c.server.active & 15) as usize;
    let v = x as u32;
    let whole = v as f64 == x;
    let table = c.environments();
    if gen {
        let k = target.wrapping_sub(0x2000) as usize;
        let legal = match q {
            0x2500 => whole && (matches!(v, 0x2400 | 0x2401)
                || (v == 0x2402 && k < 2) || (matches!(v, 0x8511 | 0x8512) && k < 3)),
            0x2501 | 0x2502 => vector,
            _ => false,
        };
        if k >= 4 || !legal { return c.fail(INVALID_ENUM); }
        let k = k & 3;
        let Some(row) = table.change(&mut c.env[slot]) else { return CAPACITY };
        if q == 0x2500 { row.modes[k] = v; }
        else if q == 0x2501 { row.object[k] = [x, y, z, w]; }
        else {
            plane_transform(&mut c.matrices);
            transform(&c.matrices.product, &mut row.eye[k], x, y, z, w, false);
        }
        return 0;
    }
    let i = env_index(target, q);
    let valid = match i {
        0 => matches!(v, 0x2100 | 0x2101 | 0x1e01 | 0x0be2 | 0x104 | 0x8570),
        1 | 2 => matches!(v, 0x1e01 | 0x2100 | 0x104 | 0x8574 | 0x8575 | 0x84e7)
            || (i == 1 && matches!(v, 0x86ae | 0x86af)),
        3 | 4 => matches!(v, 1 | 2 | 4),
        5..=10 => matches!(v, 0x1702 | 0x8576..=0x8578)
            || (TEXTURE0..TEXTURE0 + 4).contains(&v),
        11..=13 => matches!(v, 0x300..=0x303),
        14..=16 => matches!(v, 0x302 | 0x303),
        17 => true,
        18 => v <= 1,
        19 => vector,
        _ => false,
    };
    if !valid || (!whole && !matches!(i, 17 | 19)) {
        return c.fail(if matches!(i, 3 | 4) { INVALID_VALUE } else { INVALID_ENUM });
    }
    let Some(row) = table.change(&mut c.env[slot]) else { return CAPACITY };
    if i == 19 { row.color = [unit(x), unit(y), unit(z), unit(w)]; }
    else if let Some(value) = row.values.get_mut(i) { *value = x; }
    0
}

unsafe fn read_env(c: &mut Context, gen: bool, target: u32, q: u32,
    at: u64, room: u32, kind: u32) -> i32
{
    let row = &c.environments().rows[c.env[c.server.active as usize & 15] as usize & 127];
    let v = if gen {
        let k = target.wrapping_sub(0x2000) as usize;
        if k >= 4 { return c.fail(INVALID_ENUM); }
        match q {
            0x2500 => return single(c, kind, at, room, row.modes[k] as f64),
            0x2501 => &row.object[k],
            0x2502 => &row.eye[k],
            _ => return c.fail(INVALID_ENUM),
        }
    } else {
        let i = env_index(target, q);
        if i == 19 { &row.color }
        else if let Some(&v) = row.values.get(i) { return single(c, kind, at, room, v); }
        else { return c.fail(INVALID_ENUM); }
    };
    output(c, kind, at, room, 4, !gen, v[0], v[1], v[2], v[3])
}

macro_rules! env_vector {
    ($entry:ident, $get:ident, $gen:expr, $ty:expr, $kind:expr) => {
        call!($entry(c, target: u32, q: u32, lo: u32, hi: u32, room: u32), true, {
            let at = address(lo, hi);
            let vector = if $gen { matches!(q, 0x2501 | 0x2502) } else { q == 0x2201 };
            let stride = component_width($ty) as u64;
            if !guest_grant(c, at, room, stride * if vector { 4 } else { 1 }) {
                return BAD_OUTPUT;
            }
            let lane = |i: u64| component(at + i * stride, $ty, !$gen && vector);
            if vector {
                env_command(c, $gen, target, q, true, lane(0), lane(1), lane(2), lane(3))
            } else {
                env_command(c, $gen, target, q, false, lane(0), 0.0, 0.0, 0.0)
            }
        });
        call!($get(c, target: u32, q: u32, lo: u32, hi: u32, room: u32), true, {
            read_env(c, $gen, target, q, address(lo, hi), room, $kind)
        });
    };
}
env_vector!(glTexEnvfv, glGetTexEnvfv, false, F32, FLOAT);
env_vector!(glTexEnviv, glGetTexEnviv, false, I32, INT);
env_vector!(glTexGenfv, glGetTexGenfv, true, F32, FLOAT);
env_vector!(glTexGeniv, glGetTexGeniv, true, I32, INT);
env_vector!(glTexGendv, glGetTexGendv, true, F64, DOUBLE);
macro_rules! env_scalar {
    ($entry:ident, $ty:ty, $gen:expr) => {
        call!($entry(c, target: u32, q: u32, v: $ty), true, {
            env_command(c, $gen, target, q, false, v as f64, 0.0, 0.0, 0.0)
        });
    };
}
env_scalar!(glTexEnvi, i32, false);
env_scalar!(glTexEnvf, f32, false);
env_scalar!(glTexGeni, i32, true);
env_scalar!(glTexGenf, f32, true);
env_scalar!(glTexGend, f64, true);

listed!(glRasterPos4f(c, x: f64, y: f64, z: f64, w: f64), true, {
    let profile = (*((c.root as usize * 4) as *const Directory)).rotation;
    if c.server.lighting != 0 && !matches!(profile, MATCHED | PRECISE)
        && c.server.sources.iter().enumerate().any(|(i, v)|
            c.server.lights & (1 << i) != 0 && v.cutoff != 180.0)
    {
        return UNSUPPORTED;
    }
    transform(&c.matrices.current[0], &mut c.eye, x, y, z, w, false);
    let e = &c.eye;
    transform(&c.matrices.current[1], &mut c.clip, e[0], e[1], e[2], e[3], false);
    let p = &c.clip;
    let w = p[3];
    let s = &mut c.server;
    s.raster_valid = (w > 0.0 && p[2] >= -w && p[2] <= w) as u32;
    if s.raster_valid != 0 {
        let v = &s.viewport;
        s.raster[0] = (p[0] / w * 0.5 + 0.5) * v[2] + v[0];
        s.raster[1] = (p[1] / w * 0.5 + 0.5) * v[3] + v[1];
        s.raster[2] = (s.far + s.near) / 2.0 + (s.far - s.near) / 2.0 * (p[2] / w);
        s.raster[3] = w;
        if s.lighting != 0 {
            raster_light(s, &c.immediate.live.attributes, &c.matrices.current[0], e,
                profile == PRECISE, 0);
        } else { s.raster_color = c.immediate.live.attributes.color; }
        s.raster_coord = c.immediate.live.attributes.coords[0];
        s.raster_distance = (e[2] / if e[3] == 0.0 { 1.0 } else { e[3] }).abs();
    }
    0
});
call!(glRasterPos2f(c, x: f64, y: f64), true, {
    Context::glRasterPos4f(c, x, y, 0.0, 1.0)
});
call!(glRasterPos3f(c, x: f64, y: f64, z: f64), true, {
    Context::glRasterPos4f(c, x, y, z, 1.0)
});

// Bitmap rows can overlap. Write just the selected bits, in the same row order as GL.
unsafe fn stipple(c: &mut Context, pack: bool, size: i64, at: u64, room: u32) -> i32 {
    let v = &c.client;
    let (row, skip, left, align, lsb) = if pack {
        (v.pack_row, v.pack_rows, v.pack_pixels, v.pack_alignment, v.pack_lsb)
    } else {
        (v.unpack_row, v.unpack_rows, v.unpack_pixels, v.unpack_alignment, v.unpack_lsb)
    };
    let mask = align as u64 - 1;
    let groups = if row > 0.0 { layout_count(row) } else { 32 };
    let stride = (groups.div_ceil(8) + mask) & !mask;
    let first = layout_count(skip);
    let offset = layout_count(left);
    let length = (first + 31) * stride + (offset + 32).div_ceil(8);
    if length as i64 > size { return c.fail(INVALID_OPERATION); }
    let status = c.check_pixels(pack, at, room, length);
    if status != 0 { return c.pixel_status(status); }
    if at == 0 && c.objects.buffers[if pack { 2 } else { 3 }] == 0 { return 0; }
    if !pack && c.list.mode != 0 {
        let block = c.room_for(128);
        if block < 0 { return block; }
    }
    let base = if pack { c.pack_at(at) } else { c.pixel_address(false, at) };
    if base == 0 { return BAD_CONTEXT; }
    let dir = (c.root as usize * 4) as *mut Directory;
    let work = core::ptr::addr_of_mut!((*dir).pattern_work).cast::<u32>();
    for y in 0..32 {
        let start = base + (first + y as u64) * stride;
        let mut word = 0;
        for x in 0..32 {
            let i = offset + x;
            let p = (start + i / 8) as *mut u8;
            let bit = if lsb != 0 { 1 << (i & 7) } else { 128 >> (i & 7) };
            if pack {
                if c.extra.pattern[y] & (1 << x) != 0 { *p |= bit; } else { *p &= !bit; }
            } else if *p & bit != 0 {
                word |= 1 << x;
            }
        }
        if !pack { *work.add(y) = word; }
    }
    if pack {
        c.mirror_pack(at, length);
        return length as i32;
    }
    let status = packet(c, PATTERN, 0, 0, 0, work as u64, 128);
    write_bytes(work, 0, 32);
    status
}

pixels!(glPolygonStipple(c, lo: u32, hi: u32, room: u32), true, {
    stipple(c, false, i64::MAX, address(lo, hi), room)
});
pixels!(glGetPolygonStipple(c, lo: u32, hi: u32, room: u32), true, {
    stipple(c, true, i64::MAX, address(lo, hi), room)
});
pixels!(glGetnPolygonStipple(c, size: i32, lo: u32, hi: u32, room: u32), true, {
    stipple(c, true, size as i64, address(lo, hi), room)
});

// Name and priority arrive as adjacent words. The names resolve again on each play.
unsafe fn priorities(c: &mut Context, n: u32, at: u64) -> i32 {
    let names = c.names();
    let mut free = names.book.settings.iter().skip(1).filter(|s| s.owner == 0).count();
    for i in 0..n {
        let name = read_unaligned((at + i as u64 * 8) as *const u32);
        let row = names.row(names.find(TEX, c.group, name));
        if name == 0 || row.target == 0 || names.book.setting(row.serial as u64).owner != 0 {
            continue;
        }
        if (0..i).any(|k| read_unaligned((at + k as u64 * 8) as *const u32) == name) {
            continue;
        }
        if free == 0 { return CAPACITY; }
        free -= 1;
    }
    for i in 0..n {
        let p = at + i as u64 * 8;
        let name = read_unaligned(p as *const u32);
        let row = names.row(names.find(TEX, c.group, name));
        if name == 0 || row.target == 0 { continue; }
        let owner = row.serial as u64;
        let Some(s) = names.book.configure(owner) else { return BAD_CONTEXT };
        s.set(10, (read_unaligned((p + 4) as *const f32) as f64).clamp(0.0, 1.0));
    }
    0
}

pixels!(glPrioritizeTextures(c, count: i32, lo: u32, hi: u32, room: u32), false, {
    if count < 0 { return c.fail(INVALID_VALUE); }
    if count as u32 > LIST_BYTES as u32 / 8 { return CAPACITY; }
    packet(c, PRIORITIES, count as u32, 0, 0, address(lo, hi), room)
});

pixels!(glBindImageTextures(c, first: u32, count: u32, lo: u32, hi: u32, room: u32), false, {
    if first > 8 || count > 8 - first { return c.fail(INVALID_OPERATION); }
    let at = address(lo, hi);
    if at != 0 && !guest_grant(c, at, room, count as u64 * 4) { return BAD_OUTPUT; }
    for i in 0..count {
        let name = if at == 0 { 0 } else { read_unaligned((at + i as u64 * 4) as *const u32) };
        if name == 0 {
            bind_image(c, first + i, 0, 0, 0, 0, 0x88b8, 0x8229);
        } else {
            let names = c.catalog();
            let row = names.row(names.find(TEX, c.group, name));
            let base = names.book.source(row.serial as u64, 0);
            let format = names.book.setting(row.serial as u64).internal(base);
            if row.target == 0 || base.w == 0 || base.h == 0 || !image_format(format) {
                c.fail(INVALID_OPERATION);
                continue;
            }
            bind_image(c, first + i, name, 0, 1, 0, 0x88ba, format);
        }
    }
    0
});

pixels!(glInvalidateBufferData(c, name: u32, partial: u32, x: u32, y: u32,
    lo: u32, hi: u32), false, {
    let names = c.catalog();
    let row = names.row(names.find(BUFFER, c.group, name));
    let length = names.book.image(row.serial as u64, BUFFER_KEY).length as u64;
    let offset = address(x, y);
    if row.target == 0 || (partial != 0 && (offset > length || address(lo, hi) > length - offset)) {
        return c.fail(INVALID_VALUE);
    }
    0
});
call!(glInvalidateTexImage(c, name: u32, level: u32, partial: u32,
    x: i32, y: i32, z: i32, width: i32, height: i32, depth: i32), false, {
    let names = c.catalog();
    let row = names.row(names.find(TEX, c.group, name));
    if name == 0 || row.target == 0 || level > 30
        || (partial != 0 && (x | y | z | width | height | depth) < 0)
    {
        return c.fail(INVALID_VALUE);
    }
    0
});

call!(glGetFramebufferParameterivEXT(c, name: u32, q: u32, lo: u32, hi: u32, room: u32),
    false, {
    let i = if q == 0x0c01 { 0 } else { q.wrapping_sub(0x8825) };
    if q != 0x0c02 && i >= 4 { return c.fail(INVALID_ENUM); }
    let names = c.catalog();
    let row = names.row(names.find(FBO, c.group, name));
    if name != 0 && row.name != name { return c.fail(INVALID_OPERATION); }
    let v = if q == 0x0c02 {
        if name != 0 { row.last }
        else if c.objects.read.name != 0 { 0x404 + c.double }
        else { c.server.read_buffer }
    } else if name == 0 {
        if i == 0 { c.objects.window_draw } else { c.objects.window_rest[(i - 1) as usize % 3] }
    } else if i == 0 { row.first } else { row.draw_rest[(i - 1) as usize % 3] };
    single(c, INT, address(lo, hi), room, v as f64)
});

unsafe fn invalidate_frame(c: &mut Context, named: bool, target: u32, count: i32,
    at: u64, room: u32, partial: u32, width: i32, height: i32) -> i32
{
    let object = if named {
        let names = c.catalog();
        if target != 0 && names.row(names.find(FBO, c.group, target)).target == 0 {
            return c.fail(INVALID_OPERATION);
        }
        target
    } else {
        let Some(serial) = c.frame(target) else { return c.fail(INVALID_ENUM) };
        serial
    };
    if count < 0 || (partial != 0 && (width < 0 || height < 0)) { return c.fail(INVALID_VALUE); }
    if !guest_grant(c, at, room, count as u64 * 4) { return BAD_OUTPUT; }
    for i in 0..count as u32 {
        let point = get_word(at, i);
        if object == 0 {
            if !matches!(point, 0x400..=0x403 | 0x1800..=0x1802) { return c.fail(INVALID_ENUM); }
        } else if (0x8ce0..0x8d00).contains(&point) {
            if point >= 0x8ce4 { return c.fail(INVALID_OPERATION); }
        } else if !matches!(point, 0x8d00 | 0x8d20 | 0x821a) {
            return c.fail(INVALID_ENUM);
        }
    }
    0
}

macro_rules! invalidate_entry {
    ($entry:ident, $named:expr) => {
        call!($entry(c, target: u32, count: i32, lo: u32, hi: u32, room: u32,
            partial: u32, w: i32, h: i32), false, {
            invalidate_frame(c, $named, target, count, address(lo, hi), room, partial, w, h)
        });
    };
}

invalidate_entry!(glInvalidateFramebuffer, false);
invalidate_entry!(glInvalidateNamedFramebuffer, true);

// The context API receives packed control points. Strides are still GL arguments
// and are validated even though the guest reader has already removed the gaps.
#[repr(C)]
struct ControlNet {
    owner: u32,
    target: u32,
    u: u32,
    v: u32,
    domain: Vector,
    values: [f64; 256],
}

fn map_lanes(target: u32) -> u32 {
    if !matches!(target, 0xd90..=0xd98 | 0xdb0..=0xdb8) { return 0; }
    // One nibble per target, from COLOR_4 through VERTEX_4.
    ((0x4_3432_1314u64 >> ((target & 15) * 4)) & 15) as u32
}

unsafe fn map_definition(c: &mut Context, surface: bool, target: u32,
    a: f64, b: f64, us: i32, u: i32, d: f64, e: f64, vs: i32, v: i32,
    ty: u32, src: u64, room: u32, present: bool) -> i32
{
    if !matches!(ty, F32 | F64) || (!surface && v != 1) { return BAD_CONTEXT; }
    let lanes = map_lanes(target);
    let valid = (1..=8).contains(&u) && (1..=8).contains(&v);
    // A bad target has zero components. Preserve the difference between
    // missing points (INVALID_VALUE) and a supplied array (INVALID_ENUM).
    let n = if valid && present { u as u32 * v as u32 * lanes } else { 0 };
    if n != 0 && src == 0 { return BAD_CONTEXT; }
    let stride = component_width(ty);
    let bytes = n * stride;
    if c.phase != 0 {
        if room != bytes { return BAD_CONTEXT; }
    } else if !guest_grant(c, src, room, bytes as u64) {
        return BAD_OUTPUT;
    }
    let block = if c.list.mode != 0 { c.room_for(bytes as u64) } else { 0 };
    if block < 0 { return block; }
    if c.list.mode != COMPILE {
        if !valid || a == b || (surface && d == e) || !present {
            c.fail(INVALID_VALUE);
        } else if lanes == 0 || surface != (target >= 0xdb0) {
            c.fail(INVALID_ENUM);
        } else if us < lanes as i32 || (surface && vs < lanes as i32) {
            c.fail(INVALID_VALUE);
        } else if c.server.active != 0 {
            c.fail(INVALID_OPERATION);
        } else {
            let dir = (c.root as usize * 4) as *mut Directory;
            let nets = &mut (*dir).evaluators;
            let old = nets.iter().position(|m| m.owner == c.id && m.target == target);
            if c.phase == TRIAL {
                if old.is_none() {
                    let bit = (target & 15) + 9 * surface as u32;
                    let need = (*dir).trial_targets | (1 << bit);
                    if need.count_ones() as usize > nets.iter().filter(|m| m.owner == 0).count() {
                        return CAPACITY;
                    }
                    (*dir).trial_targets = need;
                }
            } else {
                let Some(i) = old.or_else(|| nets.iter().position(|m| m.owner == 0))
                    else { return CAPACITY };
                let net = &mut nets[i & 31];
                net.owner = c.id;
                net.target = target;
                net.u = u as u32;
                net.v = v as u32;
                net.domain = [a, b, d, e];
                for (j, out) in net.values.iter_mut().take(n as usize).enumerate() {
                    *out = component(src + j as u64 * stride as u64, ty, false);
                }
            }
        }
    }
    if c.list.mode != 0 {
        let dst = c.save_data(Op::MapDefinition as u32, block as u32, bytes);
        if dst != 0 {
            if bytes != 0 { duplicate(dst, src, bytes); }
            let args = c.tail();
            args[0] = surface as u32 as f64;
            args[1] = target as f64;
            args[2] = a;
            args[3] = b;
            args[4] = us as f64;
            args[5] = u as f64;
            args[6] = d;
            args[7] = e;
            args[8] = vs as f64;
            args[9] = v as f64;
            args[10] = ty as f64;
            args[11] = present as u32 as f64;
        }
    }
    0
}

unsafe fn map_query(c: &mut Context, target: u32, q: u32, ty: u32, limit: i32,
    at: u64, room: u32) -> i32
{
    let lanes = map_lanes(target);
    if lanes == 0 || !(0xa00..=0xa02).contains(&q) { return c.fail(INVALID_ENUM); }
    let dir = (c.root as usize * 4) as *const Directory;
    let nets = &(*dir).evaluators;
    let net = nets.iter().find(|m| m.owner == c.id && m.target == target);
    let dim = if target >= 0xdb0 { 2 } else { 1 };
    let (u, v) = net.map_or((1, 1), |m| (m.u, m.v));
    if !(1..=8).contains(&u) || !(1..=8).contains(&v) || (dim == 1 && v != 1) {
        return BAD_CONTEXT;
    }
    let n = if q == 0xa00 { lanes * u * v } else if q == 0xa01 { dim } else { dim * 2 };
    let stride = ty & 15;
    if limit < (n * stride) as i32 { return c.fail(INVALID_OPERATION); }
    if at == 0 { return 0; }
    if !guest_grant(c, at, room, (n * stride) as u64) { return BAD_OUTPUT; }
    for i in 0..n {
        let k = target & 15;
        let x = if q == 0xa01 {
            if i == 0 { u as f64 } else { v as f64 }
        } else if q == 0xa02 {
            net.map_or((i & 1) as f64, |m| m.domain[i as usize & 3])
        } else if let Some(m) = net {
            m.values[i as usize & 255]
        } else {
            (k <= 1 || (k == 2 && i == 2) || ((k == 6 || k == 8) && i == 3)) as u32 as f64
        };
        store((at + (i * stride) as u64) as *mut u8, ty, x, false);
    }
    n as i32
}

macro_rules! define_maps {
    ($curve:ident, $surface:ident, $ty:expr) => {
        call!($curve(c, target: u32, a: f64, b: f64, us: i32, u: i32,
            lo: u32, hi: u32, room: u32), true, {
            map_definition(c, false, target, a, b, us, u, 0.0, 1.0, 0, 1,
                $ty, address(lo, hi), room, (lo | hi) != 0)
        });
        call!($surface(c, target: u32, a: f64, b: f64, us: i32, u: i32,
            d: f64, e: f64, vs: i32, v: i32, lo: u32, hi: u32, room: u32), true, {
            map_definition(c, true, target, a, b, us, u, d, e, vs, v, $ty,
                address(lo, hi), room, (lo | hi) != 0)
        });
    };
}

macro_rules! query_maps {
    ($get:ident, $bounded:ident, $ty:expr) => {
        call!($get(c, target: u32, q: u32, lo: u32, hi: u32, room: u32), true, {
            map_query(c, target, q, $ty, i32::MAX, address(lo, hi), room)
        });
        call!($bounded(c, target: u32, q: u32, limit: i32, lo: u32, hi: u32,
            room: u32), true, {
            map_query(c, target, q, $ty, limit, address(lo, hi), room)
        });
    };
}

define_maps!(glMap1f, glMap2f, F32);
define_maps!(glMap1d, glMap2d, F64);
query_maps!(glGetMapfv, glGetnMapfv, FLOAT);
query_maps!(glGetMapdv, glGetnMapdv, DOUBLE);
query_maps!(glGetMapiv, glGetnMapiv, INT);

// The fixed-size vectors carried by commands.js already have their final widths.
macro_rules! state_vector {
    ($entry:ident, $setter:ident, $ty:expr, $count:literal, $($index:literal),+) => {
        call!($entry(c, lo: u32, hi: u32, room: u32), false, {
            let at = address(lo, hi);
            let width = component_width($ty) as u64;
            if !guest_grant(c, at, room, width * $count) { return BAD_OUTPUT; }
            Context::$setter(c, $(component(at + width * $index, $ty, false)),+)
        });
    };
}

state_vector!(glClearColorv, glClearColor, F32, 4, 0, 1, 2, 3);
state_vector!(glBlendColorv, glBlendColor, F32, 4, 0, 1, 2, 3);
state_vector!(glClearDepthv, glClearDepth, F64, 1, 0);
state_vector!(glDepthRangev, glDepthRange, F64, 2, 0, 1);
state_vector!(glPolygonOffsetv, glPolygonOffset, F32, 2, 0, 1);
state_vector!(glPolygonOffsetClampv, glPolygonOffsetClamp, F32, 3, 0, 1, 2);
state_vector!(glLineWidthv, glLineWidth, F32, 1, 0);
state_vector!(glPointSizev, glPointSize, F32, 1, 0);
call!(glAlphaFuncv(c, func: u32, lo: u32, hi: u32, room: u32), true, {
    let at = address(lo, hi);
    if !guest_grant(c, at, room, 4) { return BAD_OUTPUT; }
    Context::glAlphaFunc(c, func, component(at, F32, false))
});

// Direct state access uses the named object's serial, even if a different
// texture occupies the active unit. No binding changes during validation.
impl Context {
    #[inline(always)]
    unsafe fn named_texture(&self, name: u32) -> Option<(u64, u32)> {
        let names = self.catalog();
        let texture = names.row(names.find(TEX, self.group, name));
        if name == 0 || texture.target == 0 || texture.serial == 0 { return None; }
        Some((texture.serial as u64, texture.target))
    }
}

pixels!(glGenerateTextureMipmap(c, name: u32), false, {
    let Some((owner, target)) = c.named_texture(name) else { return c.fail(INVALID_OPERATION) };
    generate_mips(c, owner, target)
});

pixels!(glTextureBuffer(c, name: u32, f: u32, buffer: u32, range: u32,
    x: u32, y: u32, z: u32, w: u32), false, {
    let Some((owner, TEX_BUFFER)) = c.named_texture(name) else { return c.fail(INVALID_OPERATION) };
    if range > 1 { return BAD_OUTPUT; }
    if range == 0 { return tex_buffer(c, owner, TEX_BUFFER, f, buffer, 0, 0, false); }
    tex_buffer(c, owner, TEX_BUFFER, f, buffer, address(x, y), address(z, w), true)
});

pixels!(textureStorage(c, dims: u32, name: u32, levels: u32, f: u32, w: u32, h: u32,
    d: u32), false, {
    let Some((owner, target)) = c.named_texture(name) else { return c.fail(INVALID_OPERATION) };
    if target == CUBE && dims == 3 { return UNSUPPORTED; }
    if !(1..=3).contains(&dims) || dimensions(target) != dims {
        return c.fail(INVALID_OPERATION);
    }
    let h = if dims < 2 { 1 } else { h };
    let d = if dims < 3 { 1 } else { d };
    texture_storage(c, owner, dims, target, levels, f, w, h, d)
});

pixels!(textureParameter(c, name: u32, q: u32, ty: u32, lo: u32, hi: u32, room: u32), false, {
    let Some((owner, target)) = c.named_texture(name) else { return c.fail(INVALID_OPERATION) };
    let vector = matches!(q, 0x1004 | 0x8e46);
    let at = address(lo, hi);
    if !matches!(ty, I32 | F32) || !guest_grant(c, at, room, if vector { 16 } else { 4 }) {
        return BAD_OUTPUT;
    }
    let x = parameter_lane(at, ty, q);
    if !vector { return sample_set(c, owner, target, q, x, false, 0.0, 0.0, 0.0); }
    sample_set(c, owner, target, q, x, true, parameter_lane(at + 4, ty, q),
        parameter_lane(at + 8, ty, q), parameter_lane(at + 12, ty, q))
});

macro_rules! named_answers {
    ($param:ident, $level:ident, $kind:expr) => {
        pixels!($param(c, name: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
            let Some((owner, target)) = c.named_texture(name) else {
                return c.fail(INVALID_OPERATION);
            };
            sample_answer(c, owner, target, q, $kind, address(lo, hi), room)
        });
        pixels!($level(c, name: u32, level: u32, q: u32, lo: u32, hi: u32, room: u32),
            false, {
            let Some((owner, target)) = c.named_texture(name) else {
                return c.fail(INVALID_OPERATION);
            };
            let face = if target == CUBE { 0x8515 } else { target };
            level_answer(c, owner, face, level, q, $kind, address(lo, hi), room)
        });
    };
}

named_answers!(glGetTextureParameteriv, glGetTextureLevelParameteriv, INT);
named_answers!(glGetTextureParameterfv, glGetTextureLevelParameterfv, FLOAT);

// A view owns parameters and one reference to the original object. Resolve
// the range again on every call so a renamed store is visible to every peer.
const MS_PLANE: u32 = 0x9100;
const MS_ARRAY: u32 = 0x9102;
const PLANES: u32 = 0x8c1a;

fn multi(t: u32) -> bool { matches!(t, MS_PLANE | MS_ARRAY) }

fn block_target(t: u32) -> bool { matches!(t, 0xde1 | CUBE | PLANES | CUBES) }

fn block_bytes(f: u32) -> u32 {
    match f {
        0x83f0 | 0x83f1 | 0x8c4c | 0x8c4d | 0x8dbb | 0x8dbc => 8,
        0x83f2 | 0x83f3 | 0x8c4e | 0x8c4f | 0x8dbd | 0x8dbe | 0x8e8c..=0x8e8f => 16,
        _ => 0,
    }
}

fn stored_bytes(t: u32, f: u32, w: u32, h: u32, d: u32, blocks: u32) -> u64 {
    if proxy(t) { return 0; }
    if blocks == 0 { return image_size(t, f, w, h, d); }
    w.div_ceil(4) as u64 * h.div_ceil(4) as u64 * d as u64 * blocks as u64
}

fn view_class(f: u32) -> u32 {
    match f {
        0x83f0..=0x83f3 => f,
        0x8c4c..=0x8c4f => f - 0x8c4c + 0x83f0,
        0x8dbb..=0x8dbe => (f - 0x8dbb) / 2 + 0x10000,
        0x8e8c..=0x8e8f => (f - 0x8e8c) / 2 + 0x10002,
        0x8814 | 0x8d70 | 0x8d82 => 128,
        0x8815 | 0x8d71 | 0x8d83 => 96,
        0x881a | 0x8230 | 0x8d76 | 0x823c | 0x8d88 | 0x823b | 0x805b | 0x8f9b => 64,
        0x8054 | 0x8f9a | 0x881b | 0x8d77 | 0x8d89 => 48,
        0x822f | 0x8c3a | 0x822e | 0x906f | 0x8d7c | 0x823a | 0x8236 | 0x8d8e | 0x8239
            | 0x8235 | 0x8059 | 0x8058 | 0x822c | 0x8f97 | 0x8f99 | 0x8c43 | 0x8c3d => 32,
        0x8051 | 0x8f96 | 0x8c41 | 0x8d7d | 0x8d8f => 24,
        0x822d | 0x8238 | 0x8234 | 0x8237 | 0x8233 | 0x822b | 0x822a | 0x8f95 | 0x8f98 => 16,
        0x8232 | 0x8231 | 0x8229 | 0x8f94 => 8,
        _ => 0,
    }
}

fn view_target(from: u32, to: u32) -> bool {
    match from {
        0xde0 | ROWS => matches!(to, 0xde0 | ROWS),
        0xde1 => matches!(to, 0xde1 | PLANES),
        PLANES | CUBES | CUBE => block_target(to),
        MS_PLANE | MS_ARRAY => multi(to),
        _ => from == to && matches!(from, VOLUME | RECTANGLE),
    }
}

impl Image {
    fn layers(&self) -> u32 {
        match self.target {
            ROWS => self.h,
            CUBE => 6,
            PLANES | CUBES | MS_ARRAY => self.d,
            _ => 1,
        }
    }
}

impl Sampling {
    fn plain(&self) -> bool {
        self.root | self.view | self.format | self.first | self.levels
            | self.layer | self.layers == 0
    }

    fn storage(&self, owner: u64) -> u64 {
        if self.root == 0 { owner } else { self.root as u64 }
    }

    fn height(&self, row: &Image) -> u32 {
        if self.root != 0 && row.target == ROWS && row.token != 0 { self.layers } else { row.h }
    }

    fn depth(&self, row: &Image) -> u32 {
        if self.root == 0 || row.target == VOLUME || row.token == 0 { row.d }
        else if matches!(self.view, PLANES | CUBES | MS_ARRAY) { self.layers }
        else { 1 }
    }

    fn internal(&self, row: &Image) -> u32 {
        if self.root == 0 || row.token == 0 { row.internal } else { self.format }
    }

    fn slice(&self, face: u32) -> u32 {
        if self.root == 0 || !matches!(self.view, CUBE | PLANES | CUBES | MS_ARRAY | 0xde1
            | MS_PLANE) { return 0; }
        self.layer + if self.view == CUBE { face } else { 0 }
    }
}

impl ImageBook {
    fn alter(&mut self, owner: u64, key: u32) {
        let i = self.index(owner, key);
        self.images[i & (IMAGES - 1)].altered = 1;
    }

    fn define_storage(&mut self, owner: u64, key: u32, target: u32, f: u32, w: u32,
        h: u32, d: u32, offset: u32, bytes: u32, blocks: u32)
    {
        self.define(owner, key, target, f, 0, w, h, d, offset, bytes);
        let i = self.index(owner, key);
        self.images[i & (IMAGES - 1)].blocks = blocks;
    }

    fn source(&self, owner: u64, key: u32) -> &Image {
        let s = self.setting(owner);
        if s.root == 0 { return self.image(owner, key); }
        if key % 32 >= s.levels || key / 32 >= if s.view == CUBE { 6 } else { 1 } {
            return &self.images[0];
        }
        let base = self.image(s.root as u64, 0);
        let face = if base.target == CUBE { s.layer + key / 32 } else { 0 };
        self.image(s.root as u64, face * 32 + s.first + key % 32)
    }

    fn valid_view(&self, s: &Sampling) -> bool {
        if s.root == 0 { return s.plain(); }
        let root = self.setting(s.root as u64);
        let base = self.image(s.root as u64, 0);
        if root.root != 0 || root.immutable > 14 || s.owner == s.root as u64
            || s.immutable != root.immutable
            || s.owner > u32::MAX as u64 || s.layer >= 256 || s.layers > 256
            || s.samples != 0 || s.variable != 0 || !core::ptr::eq(self.setting(s.owner), s)
            || (s.view == CUBES && s.layers % 6 != 0)
            || (!matches!(s.view, CUBE | CUBES | ROWS | PLANES | MS_ARRAY) && s.layers != 1)
            || !inside(s.first, s.levels, root.immutable) || s.levels == 0
            || !inside(s.layer, s.layers, base.layers()) || s.layers == 0
            || !view_target(base.target, s.view) || !can_reinterpret(base, s.format)
            || (s.view == CUBE && s.layers != 6)
            || (base.target == CUBE && !matches!(s.view, CUBE | 0xde1))
        {
            return false;
        }
        for i in 0..s.levels {
            for face in 0..if s.view == CUBE { 6 } else { 1 } {
                let row = self.source(s.owner, face * 32 + i);
                if row.token == 0 || row.target != base.target || row.internal != base.internal
                    || row.blocks != base.blocks || !inside(s.layer, s.layers, row.layers())
                {
                    return false;
                }
            }
        }
        true
    }
}

fn can_reinterpret(row: &Image, f: u32) -> bool {
    if f == row.internal { return true; }
    if matches!(f, 0x83f0..=0x83f3) || matches!(row.internal, 0x83f0..=0x83f3) {
        return false;
    }
    let class = view_class(f);
    class != 0 && class == view_class(row.internal)
        && ((row.blocks != 0 && block_bytes(f) == row.blocks)
            || (block_bytes(f) == 0 && model_width(f) == model_width(row.internal)
                && (legacy_base(row.internal) == 0 || row.internal == 0x8058)))
}

pixels!(glTextureView(c, name: u32, target: u32, original: u32, f: u32,
    first: u32, levels: u32, layer: u32, layers: u32), false, {
    if name == 0 { return c.fail(INVALID_VALUE); }
    let names = c.names();
    let slot = names.find(TEX, c.group, name);
    if slot == 0 || names.row(slot).target != 0 { return c.fail(INVALID_OPERATION); }
    let src = names.row(names.find(TEX, c.group, original));
    if src.target == 0 { return c.fail(INVALID_VALUE); }
    let owner = src.serial as u64;
    let s = names.book.setting(owner);
    let base = names.book.source(owner, 0);
    if s.immutable == 0 || base.token == 0 || !view_target(src.target, target)
        || (s.internal(base) != f && (view_class(f) == 0
            || view_class(f) != view_class(s.internal(base))))
    {
        return c.fail(INVALID_OPERATION);
    }
    let n = if s.root == 0 { s.immutable } else { s.levels };
    let m = if s.root == 0 { base.layers() } else { s.layers };
    if first >= n || layer >= m || (levels | layers) > i32::MAX as u32 {
        return c.fail(INVALID_VALUE);
    }
    let count = levels.min(n - first);
    let range = layers.min(m - layer);
    if (target == CUBE && range != 6) || (target == CUBES && range % 6 != 0)
        || (!matches!(target, CUBE | CUBES | ROWS | PLANES | MS_ARRAY) && range != 1)
    {
        return c.fail(INVALID_VALUE);
    }
    if matches!(target, CUBE | CUBES) && base.w != s.height(base) {
        return c.fail(INVALID_OPERATION);
    }
    if count == 0 || range == 0 || !can_reinterpret(base, f)
        || (base.target == CUBE && !matches!(target, CUBE | 0xde1))
    {
        return UNSUPPORTED;
    }
    let root = s.storage(owner) as u32;
    let home = names.by_serial(TEX, root);
    if home == 0 || names.row(home).refs >= SLOTS as u32 * 3 { return BAD_CONTEXT; }
    let first = first + s.first;
    let layer = layer + s.layer;
    for i in 0..count {
        for face in 0..if target == CUBE { 6 } else { 1 } {
            let at = if base.target == CUBE { (layer + face) * 32 } else { 0 };
            let row = names.book.image(root as u64, at + first + i);
            if row.target != base.target || row.internal != base.internal
                || row.blocks != base.blocks || !inside(layer, range, row.layers())
            {
                return BAD_CONTEXT;
            }
        }
    }
    let serial = names.row(slot).serial as u64;
    if names.book.setting(serial).owner != 0 { return BAD_CONTEXT; }
    let settings = &mut names.book.settings;
    let Some(prior) = settings.iter().position(|v| v.owner == owner) else { return BAD_CONTEXT };
    // Slot zero holds the defaults. Keep the free index relative to the whole table.
    let mut free = 1;
    while free < settings.len() && settings[free].owner != 0 { free += 1; }
    if free == settings.len() { return CAPACITY; }
    let pointer = settings.as_mut_ptr();
    core::ptr::copy_nonoverlapping(pointer.add(prior), pointer.add(free), 1);
    let dst = &mut *pointer.add(free);
    dst.owner = serial;
    dst.root = root;
    dst.format = f;
    dst.view = target;
    dst.first = first;
    dst.levels = count;
    dst.layer = layer;
    dst.layers = range;
    dst.samples = 0;
    dst.variable = 0;
    names.edit(home).refs += 1;
    names.edit(slot).target = target;
    0
});

unsafe fn sample_storage(c: &mut Context, owner: u64, target: u32, samples: i32,
    f: u32, w: u32, h: u32, d: u32, fixed: u32, immutable: bool) -> i32
{
    let proxy = matches!(target, 0x9101 | 0x9103);
    let real = target & !1;
    if !multi(real) || (proxy && immutable) || (real == MS_PLANE && d > 1 && d <= i32::MAX as u32)
        || model_type(f) == 0 || compressed_internal(f)
    {
        return c.fail(INVALID_ENUM);
    }
    if samples <= 0 || w == 0 || h == 0 || d == 0 || !fits_image(real, w, h, d) {
        return c.fail(INVALID_VALUE);
    }
    if samples > 4 { return c.fail(INVALID_OPERATION); }
    if proxy { return 0; }
    let book = &mut c.names().book;
    if owner == 0 || book.setting(owner).immutable != 0 { return c.fail(INVALID_OPERATION); }
    let bytes = image_size(real, f, w, h, d);
    let Some(offset) = book.reserve(c.capacity(), bytes, 1) else { return CAPACITY };
    let Some(s) = book.configure(owner) else { return CAPACITY };
    s.immutable = immutable as u32;
    s.samples = samples as u32;
    s.variable = (fixed == 0) as u32;
    blank_image(c.pixel_base() + offset as u64, f, bytes as u32);
    book.erase(owner);
    book.define(owner, 0, real, f, 0, w, h, d, offset, bytes as u32);
    c.names().edit(c.group).first = 1;
    0
}

macro_rules! multisampled {
    ($entry:ident, $immutable:expr) => {
        pixels!($entry(c, target: u32, samples: i32, f: u32, w: u32, h: u32, d: u32,
            fixed: u32), false, {
            let owner = c.texture_id(target);
            sample_storage(c, owner, target, samples, f, w, h, d, fixed, $immutable)
        });
    };
}

multisampled!(glTexImageMultisample, false);
multisampled!(glTexStorageMultisample, true);

pixels!(glTextureStorageMultisample(c, name: u32, samples: i32, f: u32, w: u32,
    h: u32, d: u32, fixed: u32), false, {
    let Some((owner, target)) = c.named_texture(name) else { return c.fail(INVALID_OPERATION) };
    if !multi(target) { return c.fail(INVALID_OPERATION); }
    sample_storage(c, owner, target, samples, f, w, h, d, fixed, true)
});

fn on_blocks(at: u32, length: u32, bound: u32) -> bool {
    at & 3 == 0 && (length & 3 == 0 || at + length == bound)
}

fn block_index(width: u32, height: u32, x: u32, y: u32, z: u32) -> u64 {
    ((z as u64 * height.div_ceil(4) as u64 + (y / 4) as u64) * width.div_ceil(4) as u64)
        + (x / 4) as u64
}

unsafe fn block_rows(base: u64, row: &Image, x: u32, y: u32, z: u32,
    w: u32, h: u32, d: u32, mut packed: u64, read: bool)
{
    let bytes = w.div_ceil(4) * row.blocks;
    for layer in z..z + d {
        for j in 0..h.div_ceil(4) {
            let at = base + block_index(row.w, row.h, x, y + j * 4, layer) * row.blocks as u64;
            if read { duplicate(packed, at, bytes); } else { duplicate(at, packed, bytes); }
            packed += bytes as u64;
        }
    }
}

unsafe fn block_upload(c: &mut Context, dims: u32, target: u32, named: u64, level: u32,
    f: u32, x: u32, y: u32, z: u32, w: u32, h: u32, d: u32, border: u32, size: u32,
    at: u64, room: u32, sub: bool) -> i32
{
    let real = texture_target(target);
    let test = proxy(target);
    let blocks = block_bytes(f);
    let legacy = matches!(f, 0x83f0..=0x83f3);
    if dims == 3 && test && target != 0x900b { return c.fail(INVALID_ENUM); }
    if dims == 3 && !sub && (real == VOLUME || (matches!(real, PLANES | CUBES)
        && (legacy || blocks == 0))) { return c.fail(INVALID_OPERATION); }
    if !block_target(real) || dimensions(real) != dims || target == CUBE || (test && sub)
        || (blocks == 0 && !(sub && dims == 3)) { return c.fail(INVALID_ENUM); }
    let owner = if named != 0 { named } else { c.texture_id(target) };
    if owner == 0 { return c.fail(INVALID_ENUM); }
    let book = &c.catalog().book;
    let key = image_key(target, level);
    let s = book.setting(owner);
    let old = book.source(owner, key);
    if (s.root != 0 && s.view != real) || (s.root == 0 && old.token != 0
        && old.target != if test { target } else { real }) { return BAD_CONTEXT; }
    if sub && (old.token == 0 || s.internal(old) != f || blocks == 0) {
        return c.fail(INVALID_OPERATION);
    }
    let fits = fits_image(real, w, h, d);
    if level >= 14 || border != 0 || (w | h | d | size) > i32::MAX as u32
        || (!fits && !test) || (sub && (!inside(x, w, old.w)
            || !inside(y, h, old.h) || !inside(z, d, s.depth(old))))
    {
        return c.fail(INVALID_VALUE);
    }
    if !fits {
        let slot = book.index(owner, key);
        c.names().book.retire(slot);
        return 0;
    }
    let bytes = stored_bytes(real, f, w, h, d, blocks);
    let whole = on_blocks(x, w, old.w) && on_blocks(y, h, old.h);
    if bytes != size as u64 || (sub && !whole && (!legacy || (x | y) & 3 != 0)) {
        return c.fail(if sub && !legacy { INVALID_OPERATION } else { INVALID_VALUE });
    }
    if !sub && s.immutable != 0 { return c.fail(INVALID_OPERATION); }
    if sub && !legacy && old.blocks == 0 { return c.fail(INVALID_OPERATION); }
    let partial = sub && legacy && (!whole || old.blocks == 0);
    if partial && (s.root != 0 || !legacy_level(real, f) || old.border != 0
        || (old.blocks != 0 && book.settings.iter().any(|v|
            v.owner != 0 && v.root != 0 && v.root as u64 == owner)))
    {
        return UNSUPPORTED;
    }
    let src = if test { 0 } else if c.phase != 0 {
        if at != 0 && room != size { return BAD_CONTEXT; }
        at
    } else {
        let status = c.check_pixels(false, at, room, bytes);
        if status != 0 { return c.pixel_status(status); }
        c.pixel_address(false, at)
    };
    if sub && (src == 0 || bytes == 0) { return 0; }
    if sub && old.device != 0 && (c.list.mode != COMPILE || named != 0) { return NEED_PIXELS; }
    let length = if test { 0 } else if partial { old.w * old.h * 4 }
        else if sub { old.length } else { size };
    let reuse = old.token != 0 && old.held == 0 && old.length == length
        && (!partial || old.blocks == 0);
    let reserve = if reuse { 0 } else { length };
    let width = if sub { old.w } else { w };
    let height = if sub { old.h } else { h };
    let depth = if sub { old.d } else { d };
    let auto = !test && named == 0 && s.get(real, 0x8191) != 0.0
        && s.get(real, 0x813c) == level as f64;
    let steps = if auto { chain_steps(real, width, height, depth)
        .min((s.get(real, 0x813d) - level as f64) as u32) } else { 0 };
    if steps != 0 && (!legacy_level(real, f) || s.root != 0 || book.settings.iter().any(|v|
        v.owner != 0 && v.root != 0 && v.root as u64 == owner)) { return UNSUPPORTED; }
    let total = reserve as u64 + chain_size(real, f, width, height, depth, 1, steps);
    let space = if !test && c.list.mode == COMPILE && named == 0 { 0 } else {
        let Some(next) = book.reserve(c.capacity(), total, 1 + steps) else { return CAPACITY };
        next
    };
    let offset = if reuse { old.offset } else { space };
    let root = s.storage(owner);
    let into = if sub { old.key } else { key };
    let t = if test { target } else if sub { old.target } else { real };
    let stored = if sub { old.internal } else { f };
    let slice = if t == CUBE { 0 } else { s.slice(face_of(target)) };
    if sub && !inside(slice + z, d, old.d) { return BAD_CONTEXT; }
    if !test && c.list.mode != 0 && named == 0 {
        let n = if src == 0 { 0 } else { size };
        let block = c.room_for(n as u64);
        if block < 0 { return block; }
        let saved = c.save_data(Op::Compressed as u32, block as u32, n);
        if saved != 0 {
            let v = c.tail();
            v[0] = dims as f64;
            v[1] = target as f64;
            v[2] = level as f64;
            v[3] = f as f64;
            v[4] = x as f64;
            v[5] = y as f64;
            v[6] = z as f64;
            v[7] = w as f64;
            v[8] = h as f64;
            v[9] = d as f64;
            v[10] = size as f64;
            v[11] = sub as u32 as f64;
            duplicate(saved, src, n);
        }
        if c.list.mode == COMPILE { return 0; }
    }
    if length != 0 && c.phase != TRIAL {
        let dst = c.pixel_base() + offset as u64;
        if sub {
            let row = c.catalog().book.image(root, into);
            let previous = c.pixel_base() + row.offset as u64;
            if partial {
                if row.blocks != 0 { expand_blocks(previous, dst, width, height, f); }
                else if !reuse { duplicate(dst, previous, length); }
                for j in 0..h {
                    for i in 0..w {
                        let p = decoded_at(src, w, h, blocks, f, i, j, 0);
                        put_word(dst, (y + j) * width + x + i, p);
                    }
                }
            } else {
                if !reuse { duplicate(dst, previous, length); }
                block_rows(dst, row, x, y, slice + z, w, h, d, src, false);
            }
        } else if src == 0 { write_bytes(dst as *mut u8, 0, length as usize); }
        else { duplicate(dst, src, length); }
    }
    c.names().book.define_storage(root, into, t, stored, width, height, depth, offset,
        length, if partial { 0 } else { blocks });
    if sub && legacy { c.names().book.alter(root, into); }
    make_chain(c, root, into, t, stored, width, height, depth, 1, steps,
        c.pixel_base() + offset as u64, space + reserve);
    if !test { c.names().edit(c.group).first = 1; }
    0
}

call!(glCompressedTexImage1DARB(c, _target: u32), false, { c.fail(INVALID_ENUM) });
call!(glCompressedTexSubImage1DARB(c, _target: u32), false, { c.fail(INVALID_ENUM) });
pixels!(glCompressedTexImage2DARB(c, t: u32, level: u32, f: u32, w: u32, h: u32,
    border: u32, size: u32, lo: u32, hi: u32, room: u32), false, {
    block_upload(c, 2, t, 0, level, f, 0, 0, 0, w, h, 1, border, size, address(lo, hi),
        room, false)
});
pixels!(glCompressedTexImage3DARB(c, t: u32, level: u32, f: u32, w: u32, h: u32,
    d: u32, border: u32, size: u32, lo: u32, hi: u32, room: u32), false, {
    block_upload(c, 3, t, 0, level, f, 0, 0, 0, w, h, d, border, size, address(lo, hi),
        room, false)
});
pixels!(glCompressedTexSubImage2DARB(c, t: u32, level: u32, x: u32, y: u32,
    w: u32, h: u32, f: u32, size: u32, lo: u32, hi: u32, room: u32), false, {
    block_upload(c, 2, t, 0, level, f, x, y, 0, w, h, 1, 0, size, address(lo, hi), room, true)
});
pixels!(glCompressedTexSubImage3DARB(c, t: u32, level: u32, x: u32, y: u32, z: u32,
    w: u32, h: u32, d: u32, f: u32, size: u32, lo: u32, hi: u32, room: u32), false, {
    block_upload(c, 3, t, 0, level, f, x, y, z, w, h, d, 0, size, address(lo, hi), room, true)
});
pixels!(compressedTextureSubImage(c, dims: u32, name: u32, level: u32, x: u32, y: u32,
    z: u32, w: u32, h: u32, d: u32, f: u32, size: u32, lo: u32, hi: u32, room: u32), false, {
    let Some((owner, mut t)) = c.named_texture(name) else { return c.fail(INVALID_OPERATION) };
    if t == CUBE && dims == 3 {
        if z >= 6 || d == 0 || d > 6 - z { return c.fail(INVALID_VALUE); }
        if d != 1 { return UNSUPPORTED; }
        t = 0x8515 + z;
    } else if !block_target(t) || dimensions(t) != dims || t == CUBE {
        return c.fail(INVALID_OPERATION);
    }
    let dims = dimensions(t);
    block_upload(c, dims, t, owner, level, f, x, y, if dims == 2 { 0 } else { z },
        w, h, if dims == 2 { 1 } else { d }, 0, size, address(lo, hi), room, true)
});

unsafe fn block_read(c: &mut Context, mode: u32, name: u32, level: u32,
    x: u32, y: u32, z: u32, width: u32, height: u32, depth: u32, size: i32,
    at: u64, room: u32) -> i32
{
    let named = mode != BOUND_READ;
    let boxed = mode == BOX_READ;
    let owner;
    let t;
    if named {
        let Some((serial, target)) = c.named_texture(name) else {
            return c.fail(if boxed { INVALID_VALUE } else { INVALID_OPERATION });
        };
        owner = serial;
        t = target;
    } else {
        t = name;
        owner = c.texture_id(t);
        if t == CUBE || proxy(t) { return c.fail(INVALID_OPERATION); }
    }
    if named && level >= 14 { return c.fail(INVALID_VALUE); }
    let book = &c.catalog().book;
    let s = book.setting(owner);
    let base = book.source(owner, image_key(t, level));
    let f = s.internal(base);
    let blocks = block_bytes(f);
    if blocks == 0 || (base.blocks == 0 && !matches!(f, 0x83f0..=0x83f3)) {
        return c.fail(INVALID_OPERATION);
    }
    if (s.root != 0 && s.view != texture_target(t))
        || (s.root == 0 && base.target != texture_target(t)) { return BAD_CONTEXT; }
    let cube = t == CUBE;
    let layers = if cube { 6 } else { s.depth(base) };
    let w = if boxed { width } else { base.w };
    let h = if boxed { height } else { base.h };
    let d = if boxed { depth } else { layers };
    if !inside(x, w, base.w) || !inside(y, h, base.h) || !inside(z, d, layers)
        || !on_blocks(x, w, base.w) || !on_blocks(y, h, base.h)
    {
        return c.fail(INVALID_VALUE);
    }
    let bytes = stored_bytes(t, f, w, h, d, blocks);
    if named && (size < 0 || bytes > size as u64) { return c.fail(INVALID_OPERATION); }
    if bytes == 0 { return 0; }
    let count = if cube { d } else { 1 };
    let face_bytes = bytes / count.max(1) as u64;
    let first = if cube { z } else { face_of(t) };
    for face in first..first + count {
        let row = book.source(owner, face * 32 + level);
        if row.token == 0 || row.blocks != base.blocks || s.internal(row) != f
            || row.w != base.w || row.h != base.h || proxy(row.target)
            || row.target != base.target || row.d != base.d
        {
            return c.fail(INVALID_OPERATION);
        }
        if row.device != 0 { return NEED_PIXELS; }
        if row.altered != 0 && !named { return c.fail(INVALID_OPERATION); }
        if row.blocks == 0 && !named && !legacy_level(row.target, f) { return UNSUPPORTED; }
    }
    let status = c.check_pixels(true, at, room, bytes);
    if status != 0 { return c.pixel_status(status); }
    let mut dst = c.pack_at(at);
    if dst == 0 { return 0; }
    for face in first..first + count {
        let book = &c.catalog().book;
        let row = book.source(owner, face * 32 + level);
        let slice = if row.target == CUBE { 0 } else if cube { book.setting(owner).slice(face) }
            else { book.setting(owner).slice(0) + z };
        let src = c.pixel_base() + row.offset as u64;
        let depth = if cube { 1 } else { d };
        if row.blocks != 0 && row.altered == 0 {
            block_rows(src, row, x, y, slice, w, h, depth, dst, true);
        } else if named {
            write_bytes(dst as *mut u8, 0, face_bytes as usize);
        } else {
            encode_s3tc(src, dst, row.w, row.h, f);
        }
        dst += face_bytes;
    }
    c.mirror_pack(at, bytes);
    bytes as i32
}

pixels!(glGetCompressedTexImageARB(c, t: u32, level: u32, lo: u32, hi: u32,
    room: u32), false, {
    block_read(c, BOUND_READ, t, level, 0, 0, 0, 0, 0, 0, 0, address(lo, hi), room)
});
pixels!(glGetCompressedTextureImage(c, name: u32, level: u32, size: i32, lo: u32,
    hi: u32, room: u32), false, {
    block_read(c, NAMED_READ, name, level, 0, 0, 0, 0, 0, 0, size, address(lo, hi), room)
});
pixels!(glGetCompressedTextureSubImage(c, name: u32, level: u32, x: u32, y: u32,
    z: u32, w: u32, h: u32, d: u32, size: i32, lo: u32, hi: u32, room: u32), false, {
    block_read(c, BOX_READ, name, level, x, y, z, w, h, d, size, address(lo, hi), room)
});

// Keep the palette in scalar lanes. Interpolation precedes the conversion
// to bytes, including for the six-bit green channel.
fn colour565(a: u32, b: u32, lane: u32, index: u32, four: bool) -> u32 {
    let shift = if lane == 0 { 11 } else if lane == 1 { 5 } else { 0 };
    let max = if lane == 1 { 63 } else { 31 };
    let x = (a >> shift) & max;
    let y = (b >> shift) & max;
    let (n, d) = match index {
        0 => (x, max),
        1 => (y, max),
        2 if four => (2 * x + y, 3 * max),
        2 => (x + y, 2 * max),
        _ if four => (x + 2 * y, 3 * max),
        _ => return 0,
    };
    (n * 255 + d / 2) / d.max(1)
}

fn alpha_level(a: i32, b: i32, i: i32, signed: bool) -> u32 {
    let n = if a > b { 7 } else { 5 };
    let v = if i == 0 { a } else if i == 1 { b }
        else if i > n { if i == 6 { 0 } else { return 255 } }
        else { ((n + 1 - i) * a + (i - 1) * b + n / 2) / n };
    if signed { (v.max(0) as u32 * 255 + 63) / 127 } else { v as u32 }
}

fn alpha_byte(bits: u64, i: u32, signed: bool) -> u32 {
    let endpoint = |byte: u8| if signed { (byte as i8 as i32).max(-127) } else { byte as i32 };
    alpha_level(endpoint(bits as u8), endpoint((bits >> 8) as u8),
        ((bits >> (16 + i * 3)) & 7) as i32, signed)
}

unsafe fn decode_block(src: u64, row: &Image, f: u32, x: u32, y: u32, z: u32) -> u32 {
    decoded_at(src, row.w, row.h, row.blocks, f, x, y, z)
}

unsafe fn expand_blocks(src: u64, dst: u64, w: u32, h: u32, f: u32) {
    for y in 0..h {
        for x in 0..w {
            put_word(dst, y * w + x, decoded_at(src, w, h, block_bytes(f), f, x, y, 0));
        }
    }
}

unsafe fn decoded_at(src: u64, w: u32, h: u32, blocks: u32, f: u32,
    x: u32, y: u32, z: u32) -> u32
{
    let block = src + block_index(w, h, x, y, z) * blocks as u64;
    let i = (y & 3) * 4 + (x & 3);
    if matches!(f, 0x8e8c | 0x8e8d) { return bc7(block, i); }
    if matches!(f, 0x8e8e | 0x8e8f) { return bc6(block, i, f == 0x8e8e); }
    let first = read_unaligned(block as *const u64);
    if matches!(f, 0x8dbb..=0x8dbe) {
        let signed = f & 1 == 0;
        let r = alpha_byte(first, i, signed);
        let g = if blocks == 8 { 0 } else {
            alpha_byte(read_unaligned((block + 8) as *const u64), i, signed)
        };
        return 0xff00_0000 | g << 8 | r;
    }
    let bits = if blocks == 8 { first } else { read_unaligned((block + 8) as *const u64) };
    let a = bits as u16 as u32;
    let b = (bits >> 16) as u16 as u32;
    let which = (bits >> (32 + 2 * i)) as u32 & 3;
    let four = blocks == 16 || a > b;
    let alpha = match f {
        0x83f2 | 0x8c4e => ((first >> (4 * i)) as u32 & 15) * 17,
        0x83f3 | 0x8c4f => alpha_byte(first, i, false),
        0x83f0 => 255,
        _ if !four && which == 3 => 0,
        _ => 255,
    };
    colour565(a, b, 0, which, four) | colour565(a, b, 1, which, four) << 8
        | colour565(a, b, 2, which, four) << 16 | alpha << 24
}

unsafe fn block_lane(c: &Context, rgba: u32, k: u32, named: bool) -> f64 {
    let value = ((rgba >> (k * 8)) & 255) as f64 / 255.0;
    if named { value } else { c.transferred(value, k) }
}

// Legacy TexImage stores decoded texels. Its bound compressed getter chooses
// endpoints along the covariance axis, then tries one least-squares adjustment.
fn pack565(r: i32, g: i32, b: i32) -> u32 {
    let field = |v: i32, max: u32| (v.clamp(0, 255) as u32 * max + 127) / 255;
    field(r, 31) << 11 | field(g, 63) << 5 | field(b, 31)
}

unsafe fn block_pixel(src: u64, w: u32, h: u32, x: u32, y: u32, i: u32) -> u32 {
    let col = (x + (i & 3)).min(w - 1);
    let line = (y + i / 4).min(h - 1);
    get_word(src, line * w + col)
}

fn channel_byte(v: u32, k: u32) -> i32 { ((v >> (8 * k)) & 255) as i32 }

unsafe fn endpoints(src: u64, w: u32, h: u32, x: u32, y: u32, punch: bool) -> u32 {
    let mut n = 0i32;
    let (mut r, mut g, mut b) = (0, 0, 0);
    for i in 0..16 {
        let p = block_pixel(src, w, h, x, y, i);
        if punch && p >> 31 == 0 { continue; }
        n += 1;
        r += channel_byte(p, 0);
        g += channel_byte(p, 1);
        b += channel_byte(p, 2);
    }
    if n <= 0 { return 0; }
    r /= n;
    g /= n;
    b /= n;
    let (mut rr, mut gg, mut bb, mut rg, mut rb, mut gb) = (0i32, 0i32, 0i32, 0i32, 0i32, 0i32);
    for i in 0..16 {
        let p = block_pixel(src, w, h, x, y, i);
        if punch && p >> 31 == 0 { continue; }
        let dr = channel_byte(p, 0) - r;
        let dg = channel_byte(p, 1) - g;
        let db = channel_byte(p, 2) - b;
        rr += dr * dr;
        gg += dg * dg;
        bb += db * db;
        rg += dr * dg;
        rb += dr * db;
        gb += dg * db;
    }
    let (mut u, mut v, mut t) = if rr >= gg && rr >= bb { (rr, rg, rb) }
        else if gg >= bb { (rg, gg, gb) } else { (rb, gb, bb) };
    for pass in 0..4 {
        let scale = (u.abs().max(v.abs()).max(t.abs()) / 256 + 1).max(1);
        u /= scale;
        v /= scale;
        t /= scale;
        if pass != 3 {
            (u, v, t) = (u * rr + v * rg + t * rb, u * rg + v * gg + t * gb,
                u * rb + v * gb + t * bb);
        }
    }
    let (mut low, mut high) = (i32::MAX, i32::MIN);
    let mut pair = 0;
    for i in 0..16 {
        let p = block_pixel(src, w, h, x, y, i);
        if punch && p >> 31 == 0 { continue; }
        let r = channel_byte(p, 0);
        let g = channel_byte(p, 1);
        let b = channel_byte(p, 2);
        let along = r * u + g * v + b * t;
        if along < low {
            low = along;
            pair = (pair & 0xffff0000) | pack565(r, g, b);
        }
        if along > high {
            high = along;
            pair = (pair & 65535) | pack565(r, g, b) << 16;
        }
    }
    pair
}

unsafe fn match_indices(src: u64, w: u32, h: u32, x: u32, y: u32, pair: u32,
    four: bool, punch: bool) -> u64
{
    let mut indices = 0u32;
    let mut error = 0;
    for i in 0..16 {
        let p = block_pixel(src, w, h, x, y, i);
        if punch && p >> 31 == 0 { indices |= 3 << (2 * i); continue; }
        let mut least = i32::MAX;
        let mut choice = 0;
        for entry in 0..if four { 4 } else { 3 } {
            let mut distance = 0;
            for k in 0..3 {
                let v = colour565(pair >> 16, pair, k, entry, four) as i32 - channel_byte(p, k);
                distance += v * v;
            }
            if distance < least { least = distance; choice = entry; }
        }
        error += least;
        indices |= choice << (2 * i);
    }
    address(indices, error as u32)
}

unsafe fn refined_pair(src: u64, w: u32, h: u32, x: u32, y: u32, indices: u32) -> u32 {
    let (mut aa, mut ab, mut bb) = (0, 0, 0);
    let (mut r, mut g, mut b, mut u, mut v, mut t) = (0, 0, 0, 0, 0, 0);
    for i in 0..16 {
        let p = block_pixel(src, w, h, x, y, i);
        let index = (indices >> (2 * i)) & 3;
        let left = if index == 0 { 3 } else if index == 1 { 0 } else { 4 - index as i32 };
        let right = 3 - left;
        aa += left * left;
        ab += left * right;
        bb += right * right;
        r += left * channel_byte(p, 0);
        g += left * channel_byte(p, 1);
        b += left * channel_byte(p, 2);
        u += right * channel_byte(p, 0);
        v += right * channel_byte(p, 1);
        t += right * channel_byte(p, 2);
    }
    let det: i32 = aa * bb - ab * ab;
    if det <= 0 { return 0; }
    let fit = |p: i32, q: i32, d: i32| (p * d - q * ab) * 3 / det;
    let a = pack565(fit(r, u, bb), fit(g, v, bb), fit(b, t, bb));
    let b = pack565(fit(u, r, aa), fit(v, g, aa), fit(t, b, aa));
    a.max(b) << 16 | a.min(b)
}

unsafe fn encode_s3tc(src: u64, mut dst: u64, w: u32, h: u32, f: u32) {
    for by in 0..h.div_ceil(4) {
        for bx in 0..w.div_ceil(4) {
            let x = bx * 4;
            let y = by * 4;
            let mut low = 255;
            let mut high = 0;
            for i in 0..16 {
                let alpha = channel_byte(block_pixel(src, w, h, x, y, i), 3);
                low = low.min(alpha);
                high = high.max(alpha);
            }
            let dxt1 = f < 0x83f2;
            let punch = dxt1 && low < 128;
            let mut pair = endpoints(src, w, h, x, y, punch);
            if (pair >> 16 < pair & 65535) != punch { pair = pair.rotate_left(16); }
            let four = !punch && (!dxt1 || pair >> 16 > pair & 65535);
            let mut best = match_indices(src, w, h, x, y, pair, four, punch);
            if four && best >> 32 != 0 {
                let next = refined_pair(src, w, h, x, y, best as u32);
                if next >> 16 != next & 65535 {
                    let trial = match_indices(src, w, h, x, y, next, true, false);
                    if trial >> 32 < best >> 32 { best = trial; pair = next; }
                }
            }
            if !dxt1 {
                let mut bits = if f == 0x83f2 { 0 } else { (low * 256 + high) as u64 };
                for i in 0..16 {
                    let a = channel_byte(block_pixel(src, w, h, x, y, i), 3);
                    if f == 0x83f2 {
                        bits |= (((a * 15 + 127) / 255) as u64) << (4 * i);
                    } else {
                        let mut least = 256;
                        let mut choice = 0;
                        for k in 0..8 {
                            let delta = (a - alpha_level(high, low, k, false) as i32).abs();
                            if delta < least { least = delta; choice = k; }
                        }
                        bits |= (choice as u64) << (16 + i * 3);
                    }
                }
                write_unaligned(dst as *mut u64, bits);
                dst += 8;
            }
            put_word(dst, 0, pair.rotate_left(16));
            put_word(dst, 1, best as u32);
            dst += 8;
        }
    }
}

fn norm3(x: f64, y: f64, z: f64) -> f64 {
    let max = x.abs().max(y.abs()).max(z.abs());
    if max == 0.0 || !max.is_finite() { return max; }
    let x = x / max;
    let y = y / max;
    let z = z / max;
    let a = x * x;
    let b = y * y;
    let sum = a + b;
    core::f64::math::sqrt(sum + (z * z - ((sum - a) - b))) * max
}

fn divisor(x: f64) -> f64 { if x == 0.0 { 1.0 } else { x } }

// Material and spot exponents are nonnegative and bounded by 128. Binary
// fractions use successive square roots, with no imported math functions.
fn light_power(x: f64, exponent: f64) -> f64 {
    if exponent == 0.0 { return 1.0; }
    if x == 0.0 || x == 1.0 { return x; }
    let mut n = exponent as u32;
    let mut v = x;
    let mut result = 1.0;
    while n != 0 {
        if n & 1 != 0 { result *= v; }
        v *= v;
        n >>= 1;
    }
    let mut fraction = exponent - exponent as u32 as f64;
    let mut v = x;
    for _ in 0..64 {
        if fraction == 0.0 { break; }
        v = core::f64::math::sqrt(v);
        fraction *= 2.0;
        if fraction >= 1.0 { result *= v; fraction -= 1.0; }
    }
    result
}

unsafe fn raster_light(s: &mut Server, attr: &Attributes, m: &Matrix, eye: &Vector,
    precise: bool, out: u64)
{
    let (a, b, c) = (m[0], m[4], m[8]);
    let (d, e, f) = (m[1], m[5], m[9]);
    let (g, h, i) = (m[2], m[6], m[10]);
    let det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    let [x, y, z] = attr.normal;
    let (mut nx, mut ny, mut nz) = if det == 0.0 { (x, y, z) } else {
        ((e*i-f*h)/det*x + (f*g-d*i)/det*y + (d*h-e*g)/det*z,
         (c*h-b*i)/det*x + (a*i-c*g)/det*y + (b*g-a*h)/det*z,
         (b*f-c*e)/det*x + (c*d-a*f)/det*y + (a*e-b*d)/det*z)
    };
    if s.lighting == 0 { nx = x; ny = y; nz = z; }
    if s.lighting == 0 || s.normalize | s.rescale != 0 {
        let n = divisor(norm3(nx, ny, nz));
        nx /= n;
        ny /= n;
        nz /= n;
    }
    if out != 0 {
        write_unaligned((out + 32) as *mut f64, nx);
        write_unaligned((out + 40) as *mut f64, ny);
        write_unaligned((out + 48) as *mut f64, nz);
        for i in 0..4 {
            put_word(out, i, (attr.color[i as usize & 3] as f32).to_bits());
            put_word(out, 4 + i, (attr.secondary[i as usize & 3] as f32).to_bits());
        }
        if s.lighting == 0 { return; }
    }
    let w = divisor(eye[3]);
    let (px, py, pz) = (eye[0] / w, eye[1] / w, eye[2] / w);
    let mode = if s.color_material == 0 { 0 } else { s.material_mode };
    let mat = &s.materials[0];
    let amb = if matches!(mode, 0x1200 | 0x1602) { &attr.color } else { &mat.ambient };
    let diff = if matches!(mode, 0x1201 | 0x1602) { &attr.color } else { &mat.diffuse };
    let emit = if mode == 0x1600 { &attr.color } else { &mat.emission };
    let spec = if mode == 0x1202 { &attr.color } else { &mat.specular };
    for k in 0..3 {
        let mut colour = emit[k] + s.model_ambient[k] * amb[k];
        let mut highlight = 0.0;
        for (number, light) in s.sources.iter().enumerate() {
            if s.lights & (1 << number) == 0 { continue; }
            let [x, y, z, w] = light.position;
            let (x, y, z) = if w == 0.0 { (x, y, z) } else { (x/w-px, y/w-py, z/w-pz) };
            let distance = norm3(x, y, z);
            let mut scale = if w == 0.0 { 1.0 } else {
                1.0 / (light.constant + light.linear * distance
                    + light.quadratic * distance * distance)
            };
            let n = divisor(distance);
            let (x, y, z) = (x/n, y/n, z/n);
            if light.cutoff != 180.0 {
                let [u, v, t, _] = light.direction;
                let n = divisor(norm3(u, v, t));
                let cosine = -(x * (u/n) + y * (v/n) + z * (t/n));
                let angle = light.cutoff * core::f64::consts::PI / 180.0;
                let cutoff = circular(angle, precise).1;
                scale *= if cosine < cutoff { 0.0 } else {
                    light_power(cosine.max(0.0), light.exponent)
                };
            }
            let dot = (nx*x + ny*y + nz*z).max(0.0);
            colour += scale * (light.ambient[k] * amb[k] + dot * light.diffuse[k] * diff[k]);
            if dot > 0.0 {
                let n = divisor(norm3(px, py, pz));
                let (u, v, t) = if s.local_viewer == 0 { (x, y, z + 1.0) }
                    else { (x - px/n, y - py/n, z - pz/n) };
                let n = divisor(norm3(u, v, t));
                let cos = (nx * (u/n) + ny * (v/n) + nz * (t/n)).max(0.0);
                highlight += scale * light_power(cos, mat.shininess) * light.specular[k] * spec[k];
            }
        }
        let separate = s.control == 0x81fa;
        let value = unit(if separate { colour } else { colour + highlight });
        if out == 0 { s.raster_color[k] = value; }
        else {
            put_word(out, k as u32, (value as f32).to_bits());
            if separate { put_word(out, k as u32 + 4, (unit(highlight) as f32).to_bits()); }
        }
    }
    if out == 0 { s.raster_color[3] = unit(diff[3]); }
    else {
        put_word(out, 3, (unit(diff[3]) as f32).to_bits());
        if s.control == 0x81fa { put_word(out, 7, 1.0f32.to_bits()); }
    }
}

listed!(glBitmap(c, w: i32, h: i32, _x: f64, _y: f64, dx: f64, dy: f64), true, {
    if w < 0 || h < 0 { return c.fail(INVALID_VALUE); }
    if c.server.raster_valid != 0 {
        c.server.raster[0] += dx;
        c.server.raster[1] += dy;
    }
    0
});
listed!(glAccum(_c, _operation: u32, _value: f64), true, { 0 });

fn compare_pixel(func: u32, a: f64, b: f64) -> bool {
    match func {
        0x200 => false,
        0x201 => a < b,
        0x202 => a == b,
        0x203 => a <= b,
        0x204 => a > b,
        0x205 => a != b,
        0x206 => a >= b,
        _ => true,
    }
}

fn blend_weight(f: u32, a: f64, b: f64, sa: f64, da: f64, alpha: bool) -> f64 {
    match f {
        0 => 0.0,
        0x300 => a,
        0x301 => 1.0 - a,
        0x302 => sa,
        0x303 => 1.0 - sa,
        0x304 => da,
        0x305 => 1.0 - da,
        0x306 => b,
        0x307 => 1.0 - b,
        0x308 if !alpha => sa.min(1.0 - da),
        _ => 1.0,
    }
}

fn logic_byte(op: u32, a: u32, b: u32) -> u32 {
    let bits = op & 15;
    ((0u32.wrapping_sub(bits & 1) & a & b)
        | (0u32.wrapping_sub((bits >> 1) & 1) & a & !b)
        | (0u32.wrapping_sub((bits >> 2) & 1) & !a & b)
        | (0u32.wrapping_sub(bits >> 3) & !a & !b)) & 255
}

fn fog_fraction(s: &Server) -> f64 {
    if s.fog == 0 { return 1.0; }
    if s.fog_mode == 0x2601 {
        if s.fog_start == s.fog_end { return 1.0; }
        return unit((s.fog_end - s.raster_distance) / (s.fog_end - s.fog_start));
    }
    let x = s.fog_density * s.raster_distance;
    let x = if s.fog_mode == 0x801 { x * x } else { x };
    if x > 745.0 { return 0.0; }
    if x <= 0.0 { return 1.0; }
    let n = integer(x * core::f64::consts::LOG2_E) as u32;
    let r = n as f64 * core::f64::consts::LN_2 - x;
    let mut p = 1.0;
    for i in (1..=15).rev() { p = 1.0 + r * p / i as f64; }
    p * f64::from_bits((1023u64.saturating_sub(n as u64)) << 52)
}

fn pixel_mask(s: &Server, x: u32, y: u32) -> bool {
    if s.scissor_test == 0 { return true; }
    let [left, bottom, width, height] = s.scissor;
    let x = x as i64 - left as i64;
    let y = y as i64 - bottom as i64;
    x >= 0 && y >= 0 && x < width as i64 && y < height as i64
}

fn bgra_lane(k: u32) -> u32 { if k == 3 { 3 } else { 2 - k } }

unsafe fn fragment(c: &Context, frame: u64, x: u32, y: u32, rgba: u32) {
    let s = &c.server;
    if !pixel_mask(s, x, y) { return; }
    let index = (c.frame_height - y - 1) * c.frame_width + x;
    let dst = frame + index as u64 * 4;
    if s.depth_test != 0 && c.depth_bits != 0 {
        let depth = dst + c.frame_width as u64 * c.frame_height as u64 * 4;
        let old = read_unaligned(depth as *const f32);
        if !compare_pixel(s.depth_func, s.raster[2], old as f64) { return; }
        if s.depth_mask != 0 { write_unaligned(depth as *mut f32, s.raster[2] as f32); }
    }
    let old = read_unaligned(dst as *const u32);
    let sa = (rgba >> 24) as f64 / 255.0;
    let da = (old >> 24) as f64 / 255.0;
    for k in 0..4 {
        if s.color_mask[k as usize & 3] == 0 { continue; }
        let slot = bgra_lane(k);
        let a = channel_byte(rgba, k) as u32;
        let b = channel_byte(old, slot) as u32;
        let v = if s.color_logic != 0 { logic_byte(s.logic_op, a, b) }
            else if s.blend != 0 {
                let x = a as f64 / 255.0;
                let y = b as f64 / 255.0;
                let src = blend_weight(s.src, x, y, sa, da, k == 3);
                let dst = blend_weight(s.dst, x, y, sa, da, k == 3);
                integer((a as f64 * src + b as f64 * dst).min(255.0)) as u32
            } else { a };
        *((dst + slot as u64) as *mut u8) = v as u8;
    }
}

unsafe fn frame_valid(c: &Context, frame: u64, room: u32, depth: bool) -> i32 {
    let status = check_frame(c, frame, room);
    if status != 0 { return status; }
    let bytes = c.frame_width as u64 * c.frame_height as u64 * 4;
    if depth && c.depth_bits != 0 && !guest_grant(c, frame, room, bytes * 2) {
        return BAD_OUTPUT;
    }
    0
}

unsafe fn draw_pixels(c: &mut Context, x: i32, y: i32, w: u32, h: u32, format: u32,
    ty: u32, src: u64, room: u32, frame: u64, frame_room: u32, copy: bool, raw: bool) -> i32
{
    if c.list.mode != 0 { return UNSUPPORTED; }
    if (w | h) > i32::MAX as u32 { return c.fail(INVALID_VALUE); }
    if copy && format != 0x1800 {
        if matches!(format, 0x1801 | 0x1802) { return 0; }
        return c.fail(INVALID_ENUM);
    }
    if !copy && (matches!(format, 0x1900..=0x1902) || (!raw && src == 0)) { return 0; }
    let s = &c.server;
    if s.raster_valid > 1 { return BAD_CONTEXT; }
    if w == 0 || h == 0 || s.raster_valid == 0 { return 0; }
    if c.objects.draw.serial != 0 { return UNSUPPORTED; }
    let pixel = if raw { pixel_width(format, ty) } else { 4 };
    let general = !legacy_layout(format, ty);
    if raw {
        let error = transfer_error(RGBA, format, ty, !general);
        if error != 0 { return c.fail(error); }
    }
    let bytes = if raw { c.client.extent(false, general, w, h, 1, pixel) }
        else { w as u64 * h as u64 * 4 };
    let src = if raw {
        let check = c.check_pixels(false, src, room, bytes);
        if check != 0 { return c.pixel_status(check); }
        c.pixel_address(false, src)
    } else {
        if !guest_grant(c, src, room, bytes) { return BAD_OUTPUT; }
        src
    };
    if src == 0 { return 0; }
    let status = frame_valid(c, frame, frame_room, s.depth_test != 0);
    if status != 0 { return status; }
    let frame_bytes = c.frame_width as u64 * c.frame_height as u64
        * if s.depth_test != 0 && c.depth_bits != 0 { 8 } else { 4 };
    if src < frame + frame_bytes && frame < src + bytes { return BAD_OUTPUT; }
    let zx = s.transfer[6];
    let zy = s.transfer[7];
    if !zx.is_finite() || !zy.is_finite() || zx == 0.0 || zy == 0.0 { return 0; }
    let fog = fog_fraction(s);
    if copy {
        // Snapshot all the source rows before touching the first destination pixel.
        for j in 0..h {
            for i in 0..w {
                let fx = x as i64 + i as i64;
                let fy = y as i64 + j as i64;
                let mut rgba = 0;
                if fx >= 0 && fy >= 0 && fx < c.frame_width as i64 && fy < c.frame_height as i64 {
                    let p = get_word(frame, (c.frame_height - 1 - fy as u32) * c.frame_width
                        + fx as u32);
                    rgba = (p & 0xff00ff00) | ((p & 255) << 16) | ((p >> 16) & 255);
                }
                put_word(src, j * w + i, rgba);
            }
        }
    }
    let edge = |p: f64, step: f64, i: u32, bound: u32| ((p + i as f64 * step) as u32).min(bound);
    for j in 0..h {
        let y0 = edge(s.raster[1], zy, j, c.frame_height);
        let y1 = edge(s.raster[1], zy, j + 1, c.frame_height);
        if y0 == y1 { continue; }
        let line = src + if raw { c.client.row_start(false, general, w, h, pixel, j, 0) }
            else { (j * w * 4) as u64 };
        for i in 0..w {
            let x0 = edge(s.raster[0], zx, i, c.frame_width);
            let x1 = edge(s.raster[0], zx, i + 1, c.frame_width);
            if x0 == x1 { continue; }
            let p = line + i as u64 * pixel as u64;
            let mut rgba = 0;
            for k in 0..4 {
                let v = if raw { unpack_lane(c, p, format, ty, k, general, false) }
                    else { *((p + k as u64) as *const u8) as f64 / 255.0 };
                let value = c.transferred(v, k) * 255.0;
                let v = if k == 3 || s.fog == 0 { value } else {
                    fog * value + (1.0 - fog) * s.fog_color[k as usize & 3] * 255.0
                };
                rgba |= (integer(v.max(0.0).min(255.0)) as u32) << (8 * k);
            }
            if s.alpha_test != 0 && !compare_pixel(s.alpha_func, (rgba >> 24) as f64,
                rounded(s.alpha_ref * 255.0)) { continue; }
            for fy in y0.min(y1)..y0.max(y1) {
                for fx in x0.min(x1)..x0.max(x1) { fragment(c, frame, fx, fy, rgba); }
            }
        }
    }
    0
}

macro_rules! draw_image {
    ($entry:ident, $raw:expr) => {
        pixels!($entry(c, w: u32, h: u32, format: u32, ty: u32, lo: u32, hi: u32, room: u32,
            fl: u32, fh: u32, frame_room: u32), true, {
            draw_pixels(c, 0, 0, w, h, format, ty, address(lo, hi), room, address(fl, fh),
                frame_room, false, $raw)
        });
    };
}

draw_image!(glDrawPixels, false);
draw_image!(drawClientPixels, true);
pixels!(glCopyPixels(c, x: i32, y: i32, w: u32, h: u32, kind: u32, lo: u32, hi: u32,
    room: u32, fl: u32, fh: u32, frame_room: u32), true, {
    draw_pixels(c, x, y, w, h, kind, U8, address(lo, hi), room, address(fl, fh),
        frame_room, true, false)
});

unsafe fn clear_frame(c: &mut Context, mask: u32, index: u32, kind: u32, values: u64,
    depth: f64, frame: u64, room: u32) -> i32
{
    if mask & !(COLOR | DEPTH | STENCIL | ACCUM) != 0 { return c.fail(INVALID_VALUE); }
    if !c.drawable() { return c.fail(0x506); }
    let colour = mask & COLOR != 0 && index == 0;
    let depth_write = mask & DEPTH != 0 && c.server.depth_mask != 0 && c.depth_bits != 0;
    if !colour && !depth_write { return 0; }
    if c.objects.draw.serial != 0 { return UNSUPPORTED; }
    let status = frame_valid(c, frame, room, depth_write);
    if status != 0 { return status; }
    let plane = c.frame_width as u64 * c.frame_height as u64 * 4;
    if values != 0 && values < frame + plane * (1 + depth_write as u64)
        && frame < values + if colour { 16 } else { 4 } { return BAD_OUTPUT; }
    let s = &c.server;
    let mut bits = 0;
    let mut enabled = 0;
    if colour {
        for k in 0..4 {
            let v = if values == 0 { s.clear_color[k as usize & 3] }
                else { component(values + k as u64 * 4, kind, false) };
            let shift = bgra_lane(k) * 8;
            bits |= quantize(v, 8, false, false) << shift;
            if s.color_mask[k as usize & 3] != 0 { enabled |= 255u32 << shift; }
        }
    }
    for y in 0..c.frame_height {
        for x in 0..c.frame_width {
            if !pixel_mask(s, x, y) { continue; }
            let at = (c.frame_height - y - 1) * c.frame_width + x;
            if colour { put_word(frame, at, (get_word(frame, at) & !enabled) | (bits & enabled)); }
            if depth_write { put_word(frame + plane, at, (depth as f32).to_bits()); }
        }
    }
    0
}

pixels!(glClear(c, mask: u32, lo: u32, hi: u32, room: u32), false, {
    if c.list.mode != 0 { return UNSUPPORTED; }
    let depth = c.server.clear_depth;
    clear_frame(c, mask, 0, F32, 0, depth, address(lo, hi), room)
});
pixels!(clearBuffer(c, buffer: u32, index: u32, kind: u32, lo: u32, hi: u32, room: u32,
    fl: u32, fh: u32, frame_room: u32), false, {
    let mask = match buffer {
        0x1800 if matches!(kind, I32 | U32 | F32) => COLOR,
        0x1801 if kind == F32 => DEPTH,
        0x1802 if kind == I32 => STENCIL,
        _ => return c.fail(INVALID_ENUM),
    };
    if index >= if mask == COLOR { 4 } else { 1 } { return c.fail(INVALID_VALUE); }
    let at = address(lo, hi);
    if !guest_grant(c, at, room, if mask == COLOR { 16 } else { 4 }) { return BAD_OUTPUT; }
    let z = if mask == DEPTH { component(at, F32, false) } else { 0.0 };
    clear_frame(c, mask, index, kind, at, z, address(fl, fh), frame_room)
});
pixels!(glClearBufferfi(c, buffer: u32, index: u32, depth: f32, _stencil: i32,
    lo: u32, hi: u32, room: u32), false, {
    if buffer != Z_STENCIL { return c.fail(INVALID_ENUM); }
    if index != 0 { return c.fail(INVALID_VALUE); }
    clear_frame(c, DEPTH | STENCIL, 0, 0, 0, depth as f64, address(lo, hi), room)
});

// A receipt is private to the engine. A consumer returns a sequence number,
// never a list of tokens to release or a pointer to live context state.
const DIST_LAYOUT: u32 = 0x474c_5401;
const DIST_HEAD: u32 = 128;
const DIST_ROW: u32 = 80;
const DIST_SLOTS: usize = 32;
const DIST_LEVELS: usize = 84;

#[repr(C)]
struct Receipt {
    at: u64,
    length: u32,
    count: u32,
    context: u32,
    operation: u32,
    issue: u32,
    executables: [u32; 3],
    tokens: [u32; DIST_LEVELS],
}

#[repr(C)]
struct Distribution {
    issued: u32,
    played: u32,
    records: [Receipt; DIST_SLOTS],
}

impl Distribution {
    fn valid(&self, contexts: u32) -> bool {
        if self.issued > i32::MAX as u32 || self.played > self.issued
            || self.issued - self.played > DIST_SLOTS as u32 { return false; }
        for step in 0..DIST_SLOTS as u32 {
            let item = &self.records[((self.played + step) as usize) & (DIST_SLOTS - 1)];
            if step < self.issued - self.played {
                if item.length < DIST_HEAD || item.count > DIST_LEVELS as u32 || item.at == 0
                    || item.context == 0 || item.context > contexts
                    || !(1..=21).contains(&item.operation)
                    || (matches!(item.operation, 10..=15 | 17 | 19)
                        && (item.length != DIST_HEAD || item.count != 0))
                    || item.length > i32::MAX as u32 || item.length as u64 > memory_bytes()
                    || item.at > memory_bytes() - item.length as u64
                {
                    return false;
                }
            } else if item.length != 0 || item.count != 0 { return false; }
        }
        true
    }
}

impl Context {
    unsafe fn distribution<'a>(&self) -> &'a mut Distribution {
        &mut (*((self.root as usize * 4) as *mut Directory)).distribution
    }

    unsafe fn can_record(&self, dst: u64, room: u32, length: u32) -> i32 {
        if self.list.mode != 0 { return UNSUPPORTED; }
        if !guest_grant(self, dst, room, length as u64) { return BAD_OUTPUT; }
        let queue = self.distribution();
        if queue.issued == i32::MAX as u32 || queue.issued - queue.played == DIST_SLOTS as u32 {
            return CAPACITY;
        }
        0
    }

    unsafe fn begin_record(&self, dst: u64, room: u32, length: u32, op: u32) -> i32 {
        let status = self.can_record(dst, room, length);
        if status != 0 { return status; }
        self.start_record(dst, length, op);
        0
    }

    unsafe fn start_record(&self, dst: u64, length: u32, op: u32) {
        let queue = self.distribution();
        let item = &mut queue.records[queue.issued as usize & (DIST_SLOTS - 1)];
        item.at = dst;
        item.length = length;
        item.context = self.id;
        item.operation = op;
        item.issue = 0;
        item.executables.fill(0);
        write_bytes(dst as *mut u8, 0, length as usize);
        put_word(dst, 0, DIST_LAYOUT);
        put_word(dst, 1, length);
        put_word(dst, 2, queue.issued + 1);
        put_word(dst, 3, op);
        put_word(dst, 4, self.id);
        put_word(dst, 5, DIST_HEAD);
        put_word(dst, 6, DIST_ROW);
    }

    unsafe fn retain_level(&self, dst: u64, n: u32, token: u32, samples: u32, fixed: u32) {
        let queue = self.distribution();
        let item = &mut queue.records[queue.issued as usize & (DIST_SLOTS - 1)];
        let book = &mut self.names().book;
        let slot = book.token_index(token);
        let row = &mut book.images[slot & (IMAGES - 1)];
        image_descriptor(dst, row);
        put_word(dst, 12, row.blocks);
        put_word(dst, 13, samples);
        put_word(dst, 14, fixed);
        item.tokens[n as usize % DIST_LEVELS] = token;
        item.count = n + 1;
        row.held += 1;
        row.queued += 1;
    }

    unsafe fn publish_record(&self, dst: u64) -> i32 {
        let queue = self.distribution();
        let item = &queue.records[queue.issued as usize & (DIST_SLOTS - 1)];
        put_word(dst, 7, item.count);
        queue.issued += 1;
        item.length as i32
    }
}

#[no_mangle]
pub unsafe extern "C" fn imagePlayed(root: u32, sequence: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    let book = &mut dir.names.book;
    if !book.valid(dir.pixel_bytes) { return BAD_CONTEXT; }
    let queue = &mut dir.distribution;
    if sequence != queue.played + 1 || sequence > queue.issued { return STALE; }
    let item = &mut queue.records[queue.played as usize & (DIST_SLOTS - 1)];
    for (i, &token) in item.tokens.iter().take(item.count as usize).enumerate() {
        let slot = book.token_index(token);
        let prior = item.tokens.iter().take(i).filter(|&&v| v == token).count();
        if slot == 0 || book.images[slot & (IMAGES - 1)].queued <= prior as u32 {
            return BAD_CONTEXT;
        }
    }
    for &token in item.tokens.iter().take(item.count as usize) {
        let slot = book.token_index(token);
        let row = &mut book.images[slot & (IMAGES - 1)];
        row.held -= 1;
        row.queued -= 1;
        if row.held == 0 && row.owner == 0 { book.retire(slot); }
    }
    item.length = 0;
    item.count = 0;
    queue.played = sequence;
    1
}

fn retainable(row: &Image) -> i32 {
    if row.token == 0 { return BAD_BINDING; }
    if row.device != 0 { return NEED_PIXELS; }
    if row.held > i32::MAX as u32 - DIST_LEVELS as u32 { return CAPACITY; }
    0
}

unsafe fn capture_texture(c: &Context, unit: u32, target: u32, dst: u64, room: u32,
    measure: bool) -> i32
{
    let image = target == 0;
    if unit >= if image { 8 } else { 16 } { return BAD_BINDING; }
    let index = (unit & 15) as usize;
    let u = &c.image_units[index & 7];
    let names = c.catalog();
    let slot = texture_slot(target);
    if !image && (slot >= 11 || target == TEX_BUFFER) { return BAD_BINDING; }
    let name = if image { u.texture.name } else { c.server.textures[index][slot % 11] };
    let texture = names.row(names.find(TEX, c.group, name));
    if image && (u.texture.serial == 0 || texture.serial != u.texture.serial
        || u.layered > 1 || !image_format(u.format) || !(0x88b8..=0x88ba).contains(&u.access))
    {
        return BAD_BINDING;
    }
    let target = if image { texture.target } else { target };
    if texture.target != target || texture.serial == 0 { return BAD_BINDING; }
    let book = &names.book;
    let owner = texture.serial as u64;
    let s = book.setting(owner);
    let root = s.storage(owner);
    let sampler = if image { 0 } else { c.objects.samplers[index].serial };
    let settings = size_of::<Sampling>() as u32;
    let environment = size_of::<Environment>() as u32;
    let levels = DIST_HEAD + settings * 2 + environment;
    let mut count = 0;
    for row in book.active() {
        if !selected(row, root, s, image, u) { continue; }
        let status = retainable(row);
        if status != 0 { return status; }
        if image {
            let layers = if s.root != 0 { s.layers } else if target == VOLUME { row.d }
                else { row.layers() };
            if row.blocks != 0 || (u.layered == 0 && u.layer >= layers) { return BAD_BINDING; }
        }
        count += 1;
    }
    if count == 0 { return BAD_BINDING; }
    if count > DIST_LEVELS as u32 { return CAPACITY; }
    let length = levels + count * DIST_ROW;
    if measure { return length as i32; }
    let status = c.begin_record(dst, room, length, if image { 2 } else { 1 });
    if status != 0 { return status; }
    put_word(dst, 5, levels);
    put_word(dst, 8, unit);
    put_word(dst, 9, target);
    put_word(dst, 10, name);
    put_word(dst, 11, texture.serial);
    put_word(dst, 12, sampler);
    put_word(dst, 13, settings);
    put_word(dst, 14, environment);
    put_word(dst, 15, root as u32);
    if image {
        put_word(dst, 16, u.level);
        put_word(dst, 17, u.layered);
        put_word(dst, 18, u.layer);
        put_word(dst, 19, u.access);
        put_word(dst, 20, u.format);
    }
    let start = dst + DIST_HEAD as u64;
    duplicate(start, s as *const Sampling as u64, settings);
    let params = book.setting(sampler as u64);
    duplicate(start + settings as u64, params as *const Sampling as u64, settings);
    let env = &c.environments().rows[c.env[index] as usize & 127];
    duplicate(start + settings as u64 * 2, env as *const Environment as u64, environment);
    let mut n = 0;
    for i in 1..=book.count {
        let book = &c.catalog().book;
        let row = &book.images[i as usize & (IMAGES - 1)];
        if !selected(row, root, book.setting(owner), image, u) { continue; }
        let original = book.setting(root);
        let at = dst + (levels + n * DIST_ROW) as u64;
        c.retain_level(at, n, row.token, original.samples, 1 - original.variable);
        n += 1;
    }
    c.publish_record(dst)
}

fn selected(row: &Image, root: u64, s: &Sampling, image: bool, u: &ImageUnit) -> bool {
    if row.owner != root || row.key == BUFFER_KEY { return false; }
    let level = row.key % 32;
    if s.root != 0 && (level < s.first || level - s.first >= s.levels) { return false; }
    if image && level - s.first != u.level { return false; }
    if row.target == CUBE {
        let face = row.key / 32;
        if s.root != 0 && (face < s.layer || face - s.layer >= s.layers) { return false; }
        if image && u.layered == 0 && face - s.layer != u.layer { return false; }
    }
    true
}

pixels!(textureSnapshotBytes(c, unit: u32, target: u32), false, {
    capture_texture(c, unit, target, 0, 0, true)
});
pixels!(textureSnapshot(c, unit: u32, target: u32, lo: u32, hi: u32, room: u32), false, {
    capture_texture(c, unit, target, address(lo, hi), room, false)
});

// D3D11.3 sections 19.5.13 and 19.5.14. Select the partition masks in registers.
// Two subsets take one bit per texel, three take two. Anchors use four bits each.

fn partition_pair(p: u32) -> u32 {
    let word = if p & 32 == 0 {
        if p & 16 == 0 {
            if p & 8 == 0 {
                if p & 4 == 0 { 0xecc8eeee8888ccccu64 } else { 0xec80fec8feecc880u64 }
            } else {
                if p & 4 == 0 { 0xe800fe80ffecc800u64 } else { 0xf000fff0ff00ffe8u64 }
            }
        } else {
            if p & 8 == 0 {
                if p & 4 == 0 { 0x08ce7100008ef710u64 } else { 0x8cce31007310008cu64 }
            } else {
                if p & 4 == 0 { 0x366c66663110088cu64 } else { 0x399c718e0ff017e8u64 }
            }
        }
    } else {
        if p & 16 == 0 {
            if p & 8 == 0 {
                if p & 4 == 0 { 0x33cc5a5af0f0aaaau64 } else { 0xa55a969655aa3c3cu64 }
            } else {
                if p & 4 == 0 { 0x3bdc324c13c873ceu64 } else { 0x06609966c33c6996u64 }
            }
        } else {
            if p & 8 == 0 {
                if p & 4 == 0 { 0x27204e4004e40272u64 } else { 0x639c39c6936cc936u64 }
            } else {
                if p & 4 == 0 { 0xe718817e9cc69336u64 } else { 0xee2277440fccccf0u64 }
            }
        }
    };
    (word >> ((p & 3) * 16)) as u32 & 0xffff
}

fn partition_triple(p: u32) -> u32 {
    let word = if p & 32 == 0 {
        if p & 16 == 0 {
            if p & 8 == 0 {
                if p & 4 == 0 {
                    if p & 2 == 0 { 0x6a5a5040aa685050u64 } else { 0x5450a0a85a5a4200u64 }
                } else {
                    if p & 2 == 0 { 0xa0a05050a5a50000u64 } else { 0x5a5a50505555a0a0u64 }
                }
            } else {
                if p & 4 == 0 {
                    if p & 2 == 0 { 0xaa555500aa550000u64 } else { 0x90909090aaaa5500u64 }
                } else {
                    if p & 2 == 0 { 0xa4a4a4a494949494u64 } else { 0x2a0a4250a9a59450u64 }
                }
            }
        } else {
            if p & 8 == 0 {
                if p & 4 == 0 {
                    if p & 2 == 0 { 0x0a425054a5945040u64 } else { 0x55a0a0a0a5a5a500u64 }
                } else {
                    if p & 2 == 0 { 0x6a6a4040a8a85454u64 } else { 0x1a1a0500a4a45000u64 }
                }
            } else {
                if p & 4 == 0 {
                    if p & 2 == 0 { 0xaaa590900050a4a4u64 } else { 0x6969140014696914u64 }
                } else {
                    if p & 2 == 0 { 0xaa821414a08585a0u64 } else { 0x6a5a020050a4a450u64 }
                }
            }
        }
    } else {
        if p & 16 == 0 {
            if p & 8 == 0 {
                if p & 4 == 0 {
                    if p & 2 == 0 { 0x5090a0a8a9a58000u64 } else { 0x24242424a8a09050u64 }
                } else {
                    if p & 2 == 0 { 0x2492492400aa5500u64 } else { 0x50a50a5024499224u64 }
                }
            } else {
                if p & 4 == 0 {
                    if p & 2 == 0 { 0xaaaa4444500aa550u64 } else { 0xa5a0a5a066660000u64 }
                } else {
                    if p & 2 == 0 { 0x6928692850a050a0u64 } else { 0x6666660044aaaa44u64 }
                }
            }
        } else {
            if p & 8 == 0 {
                if p & 4 == 0 {
                    if p & 2 == 0 { 0x54a854a8aa444444u64 } else { 0x9696960095809580u64 }
                } else {
                    if p & 2 == 0 { 0x80959580a85454a8u64 } else { 0x96960000aa141414u64 }
                }
            } else {
                if p & 4 == 0 {
                    if p & 2 == 0 { 0xa05050a0aaaa1414u64 } else { 0x96000000a0a5a5a0u64 }
                } else {
                    if p & 2 == 0 { 0xa9a8a9a840804080u64 } else { 0x2a4a5254aaaaaa44u64 }
                }
            }
        }
    };
    (word >> ((p & 1) * 32)) as u32 & 0xffffffff
}

fn pair_anchor(p: u32) -> u32 {
    let word = if p & 32 == 0 {
        if p & 16 == 0 { 0xffffffffffffffffu64 } else { 0x22882282f882282fu64 }
    } else {
        if p & 16 == 0 { 0x6ff22282ff8286ffu64 } else { 0xf22fffff22ff8626u64 }
    };
    (word >> ((p & 15) * 4)) as u32 & 0xf
}

fn triple_a(p: u32) -> u32 {
    let word = if p & 32 == 0 {
        if p & 16 == 0 { 0x33566688ff38ff33u64 } else { 0xff586885a633f833u64 }
    } else {
        if p & 16 == 0 { 0xffff5f3ff8a653f8u64 } else { 0x33cfd8a5a58555f3u64 }
    };
    (word >> ((p & 15) * 4)) as u32 & 0xf
}

fn triple_b(p: u32) -> u32 {
    let word = if p & 32 == 0 {
        if p & 16 == 0 { 0x8fffffff83ff388fu64 } else { 0x8affa6f38f8f3f8fu64 }
    } else {
        if p & 16 == 0 { 0x8663f8f6a98aaf3fu64 } else { 0x8ff3ffffffffff3fu64 }
    };
    (word >> ((p & 15) * 4)) as u32 & 0xf
}

// BC6H modes scatter the high endpoint bits among the low fields. Select
// only the requested channel and endpoint. The last three modes reverse bits.
unsafe fn bc6_field(at: u64, mode: u32, field: u32) -> u32 {
    match mode {
        0 => match field {
            0 => bc_bits(at, 5, 10),
            1 => bc_bits(at, 15, 10),
            2 => bc_bits(at, 25, 10),
            3 => bc_bits(at, 35, 5),
            4 => bc_bits(at, 45, 5),
            5 => bc_bits(at, 55, 5),
            6 => bc_bits(at, 65, 5),
            7 => (bc_bits(at, 2, 1) << 4) | bc_bits(at, 41, 4),
            8 => (bc_bits(at, 3, 1) << 4) | bc_bits(at, 61, 4),
            9 => bc_bits(at, 71, 5),
            10 => (bc_bits(at, 40, 1) << 4) | bc_bits(at, 51, 4),
            11 => (bc_bits(at, 4, 1) << 4)
                | bc_bits(at, 50, 1)
                | (bc_bits(at, 60, 1) << 1)
                | (bc_bits(at, 70, 1) << 2)
                | (bc_bits(at, 76, 1) << 3),
            _ => 0,
        },
        1 => match field {
            0 => bc_bits(at, 5, 7),
            1 => bc_bits(at, 15, 7),
            2 => bc_bits(at, 25, 7),
            3 => bc_bits(at, 35, 6),
            4 => bc_bits(at, 45, 6),
            5 => bc_bits(at, 55, 6),
            6 => bc_bits(at, 65, 6),
            7 => (bc_bits(at, 2, 1) << 5) | (bc_bits(at, 24, 1) << 4) | bc_bits(at, 41, 4),
            8 => (bc_bits(at, 14, 1) << 4) | (bc_bits(at, 22, 1) << 5) | bc_bits(at, 61, 4),
            9 => bc_bits(at, 71, 6),
            10 => (bc_bits(at, 3, 1) << 4) | (bc_bits(at, 4, 1) << 5) | bc_bits(at, 51, 4),
            11 => bc_bits(at, 12, 1)
                | (bc_bits(at, 13, 1) << 1)
                | (bc_bits(at, 23, 1) << 2)
                | (bc_bits(at, 32, 1) << 3)
                | (bc_bits(at, 33, 1) << 5)
                | (bc_bits(at, 34, 1) << 4),
            _ => 0,
        },
        2 => match field {
            0 => bc_bits(at, 5, 10) | (bc_bits(at, 40, 1) << 10),
            1 => bc_bits(at, 15, 10) | (bc_bits(at, 49, 1) << 10),
            2 => bc_bits(at, 25, 10) | (bc_bits(at, 59, 1) << 10),
            3 => bc_bits(at, 35, 5),
            4 => bc_bits(at, 45, 4),
            5 => bc_bits(at, 55, 4),
            6 => bc_bits(at, 65, 5),
            7 => bc_bits(at, 41, 4),
            8 => bc_bits(at, 61, 4),
            9 => bc_bits(at, 71, 5),
            10 => bc_bits(at, 51, 4),
            11 => bc_bits(at, 50, 1)
                | (bc_bits(at, 60, 1) << 1)
                | (bc_bits(at, 70, 1) << 2)
                | (bc_bits(at, 76, 1) << 3),
            _ => 0,
        },
        6 => match field {
            0 => bc_bits(at, 5, 10) | (bc_bits(at, 39, 1) << 10),
            1 => bc_bits(at, 15, 10) | (bc_bits(at, 50, 1) << 10),
            2 => bc_bits(at, 25, 10) | (bc_bits(at, 59, 1) << 10),
            3 => bc_bits(at, 35, 4),
            4 => bc_bits(at, 45, 5),
            5 => bc_bits(at, 55, 4),
            6 => bc_bits(at, 65, 4),
            7 => bc_bits(at, 41, 4) | (bc_bits(at, 75, 1) << 4),
            8 => bc_bits(at, 61, 4),
            9 => bc_bits(at, 71, 4),
            10 => (bc_bits(at, 40, 1) << 4) | bc_bits(at, 51, 4),
            11 => (bc_bits(at, 60, 1) << 1)
                | bc_bits(at, 69, 1)
                | (bc_bits(at, 70, 1) << 2)
                | (bc_bits(at, 76, 1) << 3),
            _ => 0,
        },
        10 => match field {
            0 => bc_bits(at, 5, 10) | (bc_bits(at, 39, 1) << 10),
            1 => bc_bits(at, 15, 10) | (bc_bits(at, 49, 1) << 10),
            2 => bc_bits(at, 25, 10) | (bc_bits(at, 60, 1) << 10),
            3 => bc_bits(at, 35, 4),
            4 => bc_bits(at, 45, 4),
            5 => bc_bits(at, 55, 5),
            6 => bc_bits(at, 65, 4),
            7 => bc_bits(at, 41, 4),
            8 => (bc_bits(at, 40, 1) << 4) | bc_bits(at, 61, 4),
            9 => bc_bits(at, 71, 4),
            10 => bc_bits(at, 51, 4),
            11 => bc_bits(at, 50, 1)
                | (bc_bits(at, 69, 1) << 1)
                | (bc_bits(at, 70, 1) << 2)
                | (bc_bits(at, 75, 1) << 4)
                | (bc_bits(at, 76, 1) << 3),
            _ => 0,
        },
        14 => match field {
            0 => bc_bits(at, 5, 9),
            1 => bc_bits(at, 15, 9),
            2 => bc_bits(at, 25, 9),
            3 => bc_bits(at, 35, 5),
            4 => bc_bits(at, 45, 5),
            5 => bc_bits(at, 55, 5),
            6 => bc_bits(at, 65, 5),
            7 => (bc_bits(at, 24, 1) << 4) | bc_bits(at, 41, 4),
            8 => (bc_bits(at, 14, 1) << 4) | bc_bits(at, 61, 4),
            9 => bc_bits(at, 71, 5),
            10 => (bc_bits(at, 40, 1) << 4) | bc_bits(at, 51, 4),
            11 => (bc_bits(at, 34, 1) << 4)
                | bc_bits(at, 50, 1)
                | (bc_bits(at, 60, 1) << 1)
                | (bc_bits(at, 70, 1) << 2)
                | (bc_bits(at, 76, 1) << 3),
            _ => 0,
        },
        18 => match field {
            0 => bc_bits(at, 5, 8),
            1 => bc_bits(at, 15, 8),
            2 => bc_bits(at, 25, 8),
            3 => bc_bits(at, 35, 6),
            4 => bc_bits(at, 45, 5),
            5 => bc_bits(at, 55, 5),
            6 => bc_bits(at, 65, 6),
            7 => (bc_bits(at, 24, 1) << 4) | bc_bits(at, 41, 4),
            8 => (bc_bits(at, 14, 1) << 4) | bc_bits(at, 61, 4),
            9 => bc_bits(at, 71, 6),
            10 => (bc_bits(at, 13, 1) << 4) | bc_bits(at, 51, 4),
            11 => (bc_bits(at, 23, 1) << 2)
                | (bc_bits(at, 33, 1) << 3)
                | (bc_bits(at, 34, 1) << 4)
                | bc_bits(at, 50, 1)
                | (bc_bits(at, 60, 1) << 1),
            _ => 0,
        },
        22 => match field {
            0 => bc_bits(at, 5, 8),
            1 => bc_bits(at, 15, 8),
            2 => bc_bits(at, 25, 8),
            3 => bc_bits(at, 35, 5),
            4 => bc_bits(at, 45, 6),
            5 => bc_bits(at, 55, 5),
            6 => bc_bits(at, 65, 5),
            7 => (bc_bits(at, 23, 1) << 5) | (bc_bits(at, 24, 1) << 4) | bc_bits(at, 41, 4),
            8 => (bc_bits(at, 14, 1) << 4) | bc_bits(at, 61, 4),
            9 => bc_bits(at, 71, 5),
            10 => (bc_bits(at, 33, 1) << 5) | (bc_bits(at, 40, 1) << 4) | bc_bits(at, 51, 4),
            11 => bc_bits(at, 13, 1)
                | (bc_bits(at, 34, 1) << 4)
                | (bc_bits(at, 60, 1) << 1)
                | (bc_bits(at, 70, 1) << 2)
                | (bc_bits(at, 76, 1) << 3),
            _ => 0,
        },
        26 => match field {
            0 => bc_bits(at, 5, 8),
            1 => bc_bits(at, 15, 8),
            2 => bc_bits(at, 25, 8),
            3 => bc_bits(at, 35, 5),
            4 => bc_bits(at, 45, 5),
            5 => bc_bits(at, 55, 6),
            6 => bc_bits(at, 65, 5),
            7 => (bc_bits(at, 24, 1) << 4) | bc_bits(at, 41, 4),
            8 => (bc_bits(at, 14, 1) << 4) | (bc_bits(at, 23, 1) << 5) | bc_bits(at, 61, 4),
            9 => bc_bits(at, 71, 5),
            10 => (bc_bits(at, 40, 1) << 4) | bc_bits(at, 51, 4),
            11 => (bc_bits(at, 13, 1) << 1)
                | (bc_bits(at, 33, 1) << 5)
                | (bc_bits(at, 34, 1) << 4)
                | bc_bits(at, 50, 1)
                | (bc_bits(at, 70, 1) << 2)
                | (bc_bits(at, 76, 1) << 3),
            _ => 0,
        },
        30 => match field {
            0 => bc_bits(at, 5, 6),
            1 => bc_bits(at, 15, 6),
            2 => bc_bits(at, 25, 6),
            3 => bc_bits(at, 35, 6),
            4 => bc_bits(at, 45, 6),
            5 => bc_bits(at, 55, 6),
            6 => bc_bits(at, 65, 6),
            7 => (bc_bits(at, 21, 1) << 5) | (bc_bits(at, 24, 1) << 4) | bc_bits(at, 41, 4),
            8 => (bc_bits(at, 14, 1) << 4) | (bc_bits(at, 22, 1) << 5) | bc_bits(at, 61, 4),
            9 => bc_bits(at, 71, 6),
            10 => (bc_bits(at, 11, 1) << 4) | (bc_bits(at, 31, 1) << 5) | bc_bits(at, 51, 4),
            11 => bc_bits(at, 12, 1)
                | (bc_bits(at, 13, 1) << 1)
                | (bc_bits(at, 23, 1) << 2)
                | (bc_bits(at, 32, 1) << 3)
                | (bc_bits(at, 33, 1) << 5)
                | (bc_bits(at, 34, 1) << 4),
            _ => 0,
        },
        3 => match field {
            0 => bc_bits(at, 5, 10),
            1 => bc_bits(at, 15, 10),
            2 => bc_bits(at, 25, 10),
            3 => bc_bits(at, 35, 10),
            4 => bc_bits(at, 45, 10),
            5 => bc_bits(at, 55, 10),
            _ => 0,
        },
        7 => match field {
            0 => bc_bits(at, 5, 10) | (bc_bits(at, 44, 1) << 10),
            1 => bc_bits(at, 15, 10) | (bc_bits(at, 54, 1) << 10),
            2 => bc_bits(at, 25, 10) | (bc_bits(at, 64, 1) << 10),
            3 => bc_bits(at, 35, 9),
            4 => bc_bits(at, 45, 9),
            5 => bc_bits(at, 55, 9),
            _ => 0,
        },
        11 => match field {
            0 => bc_bits(at, 5, 10) | ((bc_bits(at, 43, 2).reverse_bits() >> 30) << 10),
            1 => bc_bits(at, 15, 10) | ((bc_bits(at, 53, 2).reverse_bits() >> 30) << 10),
            2 => bc_bits(at, 25, 10) | ((bc_bits(at, 63, 2).reverse_bits() >> 30) << 10),
            3 => bc_bits(at, 35, 8),
            4 => bc_bits(at, 45, 8),
            5 => bc_bits(at, 55, 8),
            _ => 0,
        },
        15 => match field {
            0 => bc_bits(at, 5, 10) | ((bc_bits(at, 39, 6).reverse_bits() >> 26) << 10),
            1 => bc_bits(at, 15, 10) | ((bc_bits(at, 49, 6).reverse_bits() >> 26) << 10),
            2 => bc_bits(at, 25, 10) | ((bc_bits(at, 59, 6).reverse_bits() >> 26) << 10),
            3 => bc_bits(at, 35, 4),
            4 => bc_bits(at, 45, 4),
            5 => bc_bits(at, 55, 4),
            _ => 0,
        },
        _ => 0,
    }
}

#[inline(always)]
unsafe fn bc_bits(at: u64, pos: u32, n: u32) -> u32 {
    let byte = (pos / 8).min(12);
    read_unaligned((at + byte as u64) as *const u32) >> (pos - byte * 8) & ((1 << n) - 1)
}

unsafe fn bc_weight(at: u64, start: u32, bits: u32, i: u32, a: u32, b: u32) -> i32 {
    let prior = (i > 0) as u32 + (i > a) as u32 + (i > b) as u32;
    let fix = (i == 0 || i == a || i == b) as u32;
    let index = bc_bits(at, start + i * bits - prior, bits - fix);
    let max = ((1u32 << bits) - 1).max(1);
    ((index * 64 + max / 2) / max) as i32
}

fn bc_signed(raw: u32, bits: u32) -> i32 {
    ((raw << (32 - bits)) as i32) >> (32 - bits)
}

unsafe fn bc6_end(at: u64, mode: u32, bits: u32, lane: u32, end: u32, signed: bool) -> i32 {
    let mut raw = bc6_field(at, mode, end * 3 + lane);
    if end != 0 && !matches!(mode, 3 | 30) {
        let delta = if mode & 3 == 3 {
            if mode == 7 { 9 } else if mode == 11 { 8 } else { 4 }
        } else if mode == 1 { 6 }
        else if matches!(mode, 2 | 6 | 10) { 4 + (lane == mode / 4) as u32 }
        else { 5 + (mode >= 18 && lane == (mode - 18) / 4) as u32 };
        raw = (bc6_field(at, mode, lane) as i32 + bc_signed(raw, delta)) as u32
            & ((1 << bits) - 1);
    }
    if raw == 0 { return 0; }
    if !signed {
        if bits >= 15 { return raw as i32; }
        if raw == (1 << bits) - 1 { return 65535; }
        return (((raw << 16) + 32768) >> bits) as i32;
    }
    let v = bc_signed(raw, bits);
    if bits >= 16 { return v; }
    let mag = v.abs();
    let value = if mag >= (1 << (bits - 1)) - 1 { 32767 }
        else { ((mag << 15) + 16384) >> (bits - 1) };
    if v < 0 { -value } else { value }
}

unsafe fn bc6(at: u64, i: u32, signed: bool) -> u32 {
    let low = bc_bits(at, 0, 2);
    let mode = if low < 2 { low } else { bc_bits(at, 0, 5) };
    let bits = if low == 3 {
        if mode > 15 { return 0xff00_0000; }
        (0x10_0c_0b_0au32 >> ((mode >> 2) * 8)) & 255
    } else if mode == 0 { 10 } else if mode == 1 { 7 } else if mode < 14 { 11 }
        else if mode == 14 { 9 } else if mode == 30 { 6 } else { 8 };
    let p = bc_bits(at, 77, 5);
    let subset = if low == 3 { 0 } else { (partition_pair(p) >> i) & 1 };
    let weight = if low == 3 { bc_weight(at, 65, 4, i, 16, 16) }
        else { bc_weight(at, 82, 3, i, pair_anchor(p), 16) };
    let mut rgba = 0xff00_0000;
    for k in 0..3 {
        let a = bc6_end(at, mode, bits, k, subset * 2, signed);
        let b = bc6_end(at, mode, bits, k, subset * 2 + 1, signed);
        let v = (a * (64 - weight) + b * weight + 32) >> 6;
        let h = (v.max(0) * 31) >> if signed { 5 } else { 6 };
        rgba |= quantize(half(h as u16), 8, false, false) << (8 * k);
    }
    rgba
}

unsafe fn bc7(at: u64, i: u32) -> u32 {
    let mode = bc_bits(at, 0, 8).trailing_zeros();
    if mode >= 8 { return 0; }
    let sets = if mode == 0 || mode == 2 { 3 }
        else if matches!(mode, 1 | 3 | 7) { 2 } else { 1 };
    let partition = if sets == 1 { 0 } else if mode == 0 { 4 } else { 6 };
    let p = bc_bits(at, mode + 1, partition);
    let two = mode == 4 || mode == 5;
    let rotation = if two { bc_bits(at, mode + 1, 2) } else { 0 };
    let swap = mode == 4 && bc_bits(at, 7, 1) == 1;
    let start = mode + 1 + partition + (two as u32) * 2 + (mode == 4) as u32;
    let rgb = (0x57757564u32 >> (4 * mode)) & 15;
    let alpha = (0x57860000u32 >> (4 * mode)) & 15;
    let extra = matches!(mode, 0 | 1 | 3 | 6 | 7);
    let index = if mode < 2 { 3 } else if mode == 6 { 4 } else { 2 };
    let second = if mode == 4 { 3 } else { 2 };
    let subset = if sets == 1 { 0 } else if sets == 2 { (partition_pair(p) >> i) & 1 }
        else { (partition_triple(p) >> (2 * i)) & 3 };
    let a = if sets == 1 { 16 } else if sets == 2 { pair_anchor(p) } else { triple_a(p) };
    let b = if sets == 3 { triple_b(p) } else { 16 };
    let p_at = start + (rgb * 3 + alpha) * sets * 2;
    let indices = p_at + if !extra { 0 } else if mode == 1 { sets } else { sets * 2 };
    let primary = bc_weight(at, indices, index, i, a, b);
    let other = if two { bc_weight(at, indices + index * 16 - 1, second, i, 16, 16) }
        else { primary };
    let mut rgba = 0;
    for k in 0..4 {
        let n = if k == 3 { alpha } else { rgb };
        let w = if (k == 3) != swap { other } else { primary };
        let mut sum = 32;
        for side in 0..2 {
            let e = subset * 2 + side;
            let mut raw = bc_bits(at, start + k * rgb * sets * 2 + e * n, n);
            if extra { raw = raw * 2 + bc_bits(at, p_at + if mode == 1 { subset } else { e }, 1); }
            let bits = n + extra as u32;
            let wide = raw << (8 - bits);
            let value = if n == 0 { 255 } else { wide | (wide >> bits) };
            sum += value as i32 * if side == 0 { 64 - w } else { w };
        }
        let to = if rotation == 0 { k } else if k == 3 { rotation - 1 }
            else if k + 1 == rotation { 3 } else { k };
        rgba |= (sum as u32 >> 6) << (8 * to);
    }
    rgba
}

// Only a device records blits. The processor reference validates and returns.
// Each end names the image it saw, including the view's absolute layer.
unsafe fn blit_end(c: &Context, frame: u32, read: bool, dst: u64) -> i32 {
    let names = c.catalog();
    if frame == 0 {
        if dst != 0 {
            put_word(dst, 6, c.frame_width);
            put_word(dst, 7, c.frame_height);
            put_word(dst, 8, 1);
            put_word(dst, 15, if read { c.read_dc } else { c.draw_dc });
        }
        return 1;
    }
    let fbo = names.row(names.by_serial(FBO, frame));
    let point = if read { fbo.last } else { fbo.first };
    record_attachment(c, frame, point, dst)
}

unsafe fn record_attachment(c: &Context, frame: u32, point: u32, dst: u64) -> i32 {
    let names = c.catalog();
    let a = names.row(names.attached(frame, point));
    if a.kind != ATTACHMENT { return BAD_BINDING; }
    if dst != 0 { put_word(dst, 19, point); }
    if a.target == 0x8d41 {
        let rb = names.row(names.by_serial(RBO, a.last));
        if rb.samples > 4 || rb.target == 0 { return BAD_CONTEXT; }
        if dst != 0 {
            put_word(dst, 3, a.target);
            put_word(dst, 4, rb.detail);
            put_word(dst, 6, rb.first);
            put_word(dst, 7, rb.last);
            put_word(dst, 8, 1);
            put_word(dst, 9, rb.serial);
            put_word(dst, 13, rb.samples);
            put_word(dst, 15, rb.layers);
        }
        return rb.samples.max(1) as i32;
    }
    let row = names.attachment_level(a);
    if dst == 0 {
        let status = retainable(row);
        if status != 0 { return status; }
    }
    let s = names.book.setting(a.last as u64);
    let root = names.book.setting(row.owner);
    if a.aux >= 256 || a.samples > 1 || a.detail > 13 { return BAD_CONTEXT; }
    if (s.root != 0 && s.view != a.target) || (s.root == 0 && row.target != a.target)
        || (multi(a.target) != (root.samples != 0)) { return BAD_CONTEXT; }
    if s.root != 0 && a.aux >= s.layers { return BAD_BINDING; }
    let layer = if row.target == CUBE { 0 } else { s.layer + a.aux };
    if layer >= row.layers() { return BAD_BINDING; }
    let samples = root.samples;
    if dst != 0 {
        put_word(dst, 15, a.last);
        put_word(dst, 16, s.internal(row));
        put_word(dst, 17, layer);
        put_word(dst, 18, if a.samples == 0 { 0 }
            else if s.root != 0 { s.layers } else { row.layers() });
        let queue = c.distribution();
        let n = queue.records[queue.issued as usize & (DIST_SLOTS - 1)].count;
        c.retain_level(dst, n, row.token, samples, 1 - root.variable);
    }
    samples.max(1) as i32
}

unsafe fn blit(c: &mut Context, read: u32, draw: u32, x0: i32, y0: i32, x1: i32,
    y1: i32, u0: i32, v0: i32, u1: i32, v1: i32, mask: u32, filter: u32,
    dst: u64, room: u32) -> i32
{
    if c.list.mode != 0 { return UNSUPPORTED; }
    if mask & !(COLOR | DEPTH | STENCIL) != 0 { return c.fail(INVALID_VALUE); }
    if !matches!(filter, 0x2600 | 0x2601) { return c.fail(INVALID_ENUM); }
    if filter == 0x2601 && mask & (DEPTH | STENCIL) != 0 { return c.fail(INVALID_OPERATION); }
    if c.catalog().status(draw) != 0x8cd5 || c.catalog().status(read) != 0x8cd5 {
        return c.fail(0x506);
    }
    if mask & COLOR == 0 || (dst == 0 && room == 0) { return 0; }
    let from = blit_end(c, read, true, 0);
    if from < 0 { return from; }
    let into = blit_end(c, draw, false, 0);
    if into < 0 { return into; }
    let kind = if from > 1 && into == 1 { 4 } else { 3 };
    let status = c.begin_record(dst, room, DIST_HEAD + 2 * DIST_ROW, kind);
    if status != 0 { return status; }
    put_word(dst, 8, read);
    put_word(dst, 9, draw);
    put_word(dst, 10, x0 as u32);
    put_word(dst, 11, y0 as u32);
    put_word(dst, 12, x1 as u32);
    put_word(dst, 13, y1 as u32);
    put_word(dst, 14, u0 as u32);
    put_word(dst, 15, v0 as u32);
    put_word(dst, 16, u1 as u32);
    put_word(dst, 17, v1 as u32);
    put_word(dst, 18, filter);
    put_word(dst, 19, c.server.scissor_test);
    for k in 0..4 { put_word(dst, 20 + k, c.server.scissor[k as usize & 3] as u32); }
    blit_end(c, read, true, dst + DIST_HEAD as u64);
    blit_end(c, draw, false, dst + (DIST_HEAD + DIST_ROW) as u64);
    c.publish_record(dst)
}

pixels!(glBlitFramebuffer(c, x0: i32, y0: i32, x1: i32, y1: i32, u0: i32, v0: i32,
    u1: i32, v1: i32, mask: u32, filter: u32, lo: u32, hi: u32, room: u32), false, {
    let (read, draw) = (c.objects.read.serial, c.objects.draw.serial);
    blit(c, read, draw, x0, y0, x1, y1, u0, v0, u1, v1,
        mask, filter, address(lo, hi), room)
});
pixels!(glBlitNamedFramebuffer(c, read: u32, draw: u32, x0: i32, y0: i32, x1: i32,
    y1: i32, u0: i32, v0: i32, u1: i32, v1: i32, mask: u32, filter: u32,
    lo: u32, hi: u32, room: u32), false, {
    let names = c.catalog();
    let a = names.row(names.find(FBO, c.group, read));
    let b = names.row(names.find(FBO, c.group, draw));
    if (read != 0 && a.target == 0) || (draw != 0 && b.target == 0) {
        return c.fail(INVALID_OPERATION);
    }
    let (read, draw) = (a.serial, b.serial);
    blit(c, read, draw, x0, y0, x1, y1, u0, v0, u1, v1, mask, filter,
        address(lo, hi), room)
});

unsafe fn named_sub(c: &mut Context, dims: u32, name: u32, level: u32,
    x: u32, y: u32, z: u32, w: u32, h: u32, d: u32, format: u32, ty: u32,
    src: u64, room: u32, copy: bool, fx: i32, fy: i32) -> i32
{
    let Some((owner, mut t)) = c.named_texture(name) else { return c.fail(INVALID_OPERATION) };
    if c.list.mode != 0 { return UNSUPPORTED; }
    if dims == 3 && t == CUBE {
        if !inside(z, d, 6) { return c.fail(INVALID_VALUE); }
        if d == 0 { return 0; }
        if d != 1 { return UNSUPPORTED; }
        t = 0x8515 + z;
    } else if dimensions(t) != dims || dims == 0 || matches!(t, CUBE | RECTANGLE) {
        return c.fail(INVALID_OPERATION);
    }
    let dims = dimensions(t);
    upload_to(c, owner, dims, t, level, 0, x, if dims == 1 { 0 } else { y },
        if dims == 3 { z } else { 0 }, w, if dims == 1 { 1 } else { h },
        if dims == 3 { d } else { 1 }, 0, format, ty, src, room, true, copy, fx, fy)
}

pixels!(textureSubImage(c, dims: u32, name: u32, level: u32, x: u32, y: u32, z: u32,
    w: u32, h: u32, d: u32, format: u32, ty: u32, lo: u32, hi: u32, room: u32), false, {
    named_sub(c, dims, name, level, x, y, z, w, h, d, format, ty, address(lo, hi),
        room, false, 0, 0)
});
pixels!(copyTextureSubImage(c, dims: u32, name: u32, level: u32, x: u32, y: u32, z: u32,
    fx: i32, fy: i32, w: u32, h: u32, lo: u32, hi: u32, room: u32), false, {
    named_sub(c, dims, name, level, x, y, z, w, h, 1, RGBA, U8, address(lo, hi),
        room, true, fx, fy)
});
pixels!(textureParameterI(c, name: u32, q: u32, kind: u32, get: u32,
    lo: u32, hi: u32, room: u32), false, {
    let Some((owner, t)) = c.named_texture(name) else { return c.fail(INVALID_OPERATION) };
    if !matches!(kind, I32 | U32) || get > 1 { return BAD_OUTPUT; }
    integer_parameter(c, owner, t, q, address(lo, hi), room, kind, get != 0)
});

fn copy_unit(t: u32) -> bool {
    texture_slot(t) < 11 && t != TEX_BUFFER || t == 0x8d41
}

fn copy_fits(row: &Image, view: &Sampling, x: u32, y: u32, z: u32,
    w: u32, h: u32, d: u32) -> bool
{
    inside(x, w, row.w) && inside(y, h, view.height(row)) && inside(z, d, view.depth(row))
        && (row.blocks == 0 || (on_blocks(x, w, row.w) && on_blocks(y, h, row.h)))
}

fn copy_start(row: &Image, s: &Sampling, x: u32, y: u32, z: u32) -> u64 {
    let y = if row.target == ROWS { y + s.layer } else { y };
    let z = if row.target == CUBE { 0 } else { z + s.slice(0) };
    if row.blocks != 0 { block_index(row.w, row.h, x, y, z) * row.blocks as u64 }
    else { (((z * row.h + y) * row.w + x) * model_width(row.internal)) as u64 }
}

pixels!(glCopyImageSubData(c, from: u32, st: u32, sl: u32, sx: u32, sy: u32, sz: u32,
    into: u32, dt: u32, dl: u32, dx: u32, dy: u32, dz: u32, w: u32, h: u32, d: u32), false, {
    if !copy_unit(st) || !copy_unit(dt) { return c.fail(INVALID_ENUM); }
    if c.list.mode != 0 || st == 0x8d41 || dt == 0x8d41 { return UNSUPPORTED; }
    let Some((src, a)) = c.named_texture(from) else { return c.fail(INVALID_VALUE) };
    let Some((dst, b)) = c.named_texture(into) else { return c.fail(INVALID_VALUE) };
    if st != a || dt != b || sl >= 32 || dl >= 32 { return c.fail(INVALID_VALUE); }
    if st == CUBE || dt == CUBE { return UNSUPPORTED; }
    let book = &c.catalog().book;
    let input = book.source(src, sl);
    let output = book.source(dst, dl);
    if input.token == 0 || output.token == 0 { return c.fail(INVALID_VALUE); }
    let s = book.setting(src);
    let t = book.setting(dst);
    if (s.root != 0 && s.view != st) || (s.root == 0 && input.target != st)
        || (t.root != 0 && t.view != dt) || (t.root == 0 && output.target != dt)
    {
        return BAD_CONTEXT;
    }
    if (sl != 0 && s.immutable == 0 && image_complete(book, src, st) == 0)
        || (dl != 0 && t.immutable == 0 && image_complete(book, dst, dt) == 0)
    {
        return c.fail(INVALID_OPERATION);
    }
    if !copy_fits(input, s, sx, sy, sz, w, h, d) { return c.fail(INVALID_VALUE); }
    let from = s.internal(input);
    let into = t.internal(output);
    let source_block = input.blocks != 0;
    let target_block = output.blocks != 0;
    let cols = if source_block { w.div_ceil(4) } else { w };
    let rows = if source_block { h.div_ceil(4) } else { h };
    let width = if !target_block { cols } else if source_block { w }
        else { (w * 4).min(output.w.saturating_sub(dx)) };
    let height = if !target_block { rows } else if source_block { h }
        else { (h * 4).min(output.h.saturating_sub(dy)) };
    if !copy_fits(output, t, dx, dy, dz, width, height, d)
        || (target_block && (width.div_ceil(4) != cols || height.div_ceil(4) != rows))
    {
        return c.fail(INVALID_VALUE);
    }
    let size = if source_block { input.blocks } else { model_width(from) };
    let other = if target_block { output.blocks } else { model_width(into) };
    if from != into && (view_class(from) == 0 || view_class(into) == 0
        || (source_block == target_block && view_class(from) != view_class(into))
        || (source_block != target_block && size != other))
    {
        return c.fail(INVALID_OPERATION);
    }
    if size != other || (block_bytes(from) != input.blocks || block_bytes(into) != output.blocks)
        || (from != into && !source_block && view_class(from) != size * 8)
        || (from != into && !target_block && view_class(into) != size * 8)
    {
        return UNSUPPORTED;
    }
    if cols == 0 || rows == 0 || d == 0 { return 0; }
    if input.device != 0 || output.device != 0 { return NEED_PIXELS; }
    let rename = output.held != 0 || input.token == output.token;
    let need = if rename { output.length } else { 0 };
    let Some(next) = book.reserve(c.capacity(), need as u64, 1) else { return CAPACITY };
    let offset = if rename { next } else { output.offset };
    let base = c.pixel_base() + offset as u64;
    if rename { duplicate(base, c.pixel_base() + output.offset as u64, output.length); }
    for k in 0..d {
        for j in 0..rows {
            let y = sy + if source_block { j * 4 } else { j };
            let v = dy + if target_block { j * 4 } else { j };
            let at = c.pixel_base() + input.offset as u64 + copy_start(input, s, sx, y, sz + k);
            duplicate(base + copy_start(output, t, dx, v, dz + k), at, cols * size);
        }
    }
    let token = output.token;
    c.names().book.replace_store(token, offset);
    0
});

impl ImageBook {
    fn replace_store(&mut self, token: u32, offset: u32) {
        let i = self.token_index(token);
        let row = &self.images[i & (IMAGES - 1)];
        let blocks = row.blocks;
        let owner = row.owner;
        let key = row.key;
        self.define(owner, key, row.target, row.internal, row.border, row.w, row.h,
            row.d, offset, row.length);
        let i = self.index(owner, key);
        self.images[i & (IMAGES - 1)].blocks = blocks;
    }
}

// Draw attachments are in draw-buffer order, followed by depth and stencil.
// Empty rows keep their slot. A shared depth/stencil store takes two holds.
const TARGET_BYTES: u32 = DIST_HEAD + 6 * DIST_ROW;
const SCENE_BYTES: u32 = size_of::<Server>() as u32 + size_of::<[DrawBuffer; 3]>() as u32;

unsafe fn draw_attachments(c: &Context, frame: u32, dst: u64) -> i32 {
    if frame == 0 {
        if c.attached == 0 { return BAD_BINDING; }
        return blit_end(c, 0, false, dst);
    }
    let mut samples = 0;
    let mut fixed = 0;
    for slot in 0..6 {
        let names = c.catalog();
        let fbo = names.row(names.by_serial(FBO, frame));
        let point = match slot {
            0 => fbo.first,
            4 => DEPTH_POINT,
            5 => STENCIL_POINT,
            _ => fbo.draw_rest[(slot - 1) as usize % 3],
        };
        if point == 0 { continue; }
        let attachment = names.attached(frame, point);
        if slot >= 4 && attachment == 0 { continue; }
        let out = if dst == 0 { 0 } else { dst + (slot * DIST_ROW) as u64 };
        let a = names.row(attachment);
        let location = if a.target == 0x8d41 { 1 } else {
            1 + names.book.setting(names.attachment_level(a).owner).variable
        };
        let n = record_attachment(c, frame, point, out);
        if n < 0 { return n; }
        if samples != 0 && (samples != n || fixed != location) { return BAD_BINDING; }
        samples = n;
        fixed = location;
    }
    if samples == 0 { return BAD_BINDING; }
    samples
}

unsafe fn target_extent(c: &Context, frame: u32) -> u64 {
    if frame == 0 { return address(c.frame_width, c.frame_height); }
    let names = c.catalog();
    for i in 1..=names.high {
        let a = names.row(i);
        if a.kind == ATTACHMENT && a.first == frame {
            return address(names.attachment_size(a, false), names.attachment_size(a, true));
        }
    }
    0
}

unsafe fn scene_record(c: &Context, frame: u32, dst: u64, room: u32, op: u32, pixels: u64) -> i32 {
    if c.list.mode != 0 { return UNSUPPORTED; }
    let prefix = TARGET_BYTES + SCENE_BYTES;
    if pixels > (i32::MAX as u32 - prefix) as u64 { return CAPACITY; }
    let length = prefix + pixels as u32;
    let samples = draw_attachments(c, frame, 0);
    if samples < 0 { return samples; }
    if dst == 0 && room == 0 { return length as i32; }
    let extent = target_extent(c, frame);
    let status = c.begin_record(dst, room, length, op);
    if status != 0 { return status; }
    put_word(dst, 8, frame);
    put_word(dst, 9, samples as u32);
    put_word(dst, 10, extent as u32);
    put_word(dst, 11, (extent >> 32) as u32);
    put_word(dst, 12, TARGET_BYTES);
    put_word(dst, 13, TARGET_BYTES + size_of::<Server>() as u32);
    put_word(dst, 14, prefix);
    draw_attachments(c, frame, dst + DIST_HEAD as u64);
    let start = dst + TARGET_BYTES as u64;
    let size = size_of::<Server>() as u32;
    duplicate(start, &c.server as *const Server as u64, size);
    duplicate(start + size as u64, c.indexed.as_ptr() as u64, SCENE_BYTES - size);
    0
}

pixels!(imageClear(c, mask: u32, lo: u32, hi: u32, room: u32), false, {
    if mask & !(COLOR | DEPTH | STENCIL | ACCUM) != 0 { return c.fail(INVALID_VALUE); }
    if !c.drawable() { return c.fail(0x506); }
    let dst = address(lo, hi);
    let status = scene_record(c, c.objects.draw.serial, dst, room, 5, 0);
    if status != 0 { return status; }
    put_word(dst, 15, mask);
    c.publish_record(dst)
});

// The first edge strictly past this visible pixel selects the source texel.
// For a reversed axis, the search ends at the first edge at or below it.
fn source_texel(start: f64, zoom: f64, count: u32, pixel: u32) -> u32 {
    let mut lo = 0;
    let mut hi = count;
    while lo + 1 < hi {
        let mid = lo + (hi - lo) / 2;
        let edge = start + mid as f64 * zoom;
        if (edge < pixel as f64 + 1.0) == (zoom > 0.0) { lo = mid; }
        else { hi = mid; }
    }
    lo
}

pixels!(imageDrawPixels(c, w: u32, h: u32, format: u32, _ty: u32,
    lo: u32, hi: u32, room: u32, out: u32, upper: u32, capacity: u32), true, {
    if (w | h) > i32::MAX as u32 { return c.fail(INVALID_VALUE); }
    let src = address(lo, hi);
    let s = &c.server;
    if s.raster_valid > 1 { return BAD_CONTEXT; }
    if w == 0 || h == 0 || src == 0 || s.raster_valid == 0
        || matches!(format, 0x1900..=0x1902) { return 0; }
    let (zx, zy) = (s.transfer[6], s.transfer[7]);
    if !zx.is_finite() || !zy.is_finite() || zx == 0.0 || zy == 0.0 { return 0; }
    if !c.drawable() { return c.fail(0x506); }
    let extent = target_extent(c, c.objects.draw.serial);
    let fw = extent as u32;
    let fh = (extent >> 32) as u32;
    if fw > i32::MAX as u32 || fh > i32::MAX as u32 { return BAD_CONTEXT; }
    let (rx, ry) = (s.raster[0], s.raster[1]);
    if !rx.is_finite() || !ry.is_finite() { return 0; }
    let (ex, ey) = (rx + w as f64 * zx, ry + h as f64 * zy);
    let x0 = rx.min(ex) as u32;
    let y0 = ry.min(ey) as u32;
    let x1 = fw.min(rx.max(ex) as u32);
    let y1 = fh.min(ry.max(ey) as u32);
    if x0 >= x1 || y0 >= y1 { return 0; }
    let bytes = w as u64 * h as u64 * 4;
    if !guest_grant(c, src, room, bytes) { return BAD_OUTPUT; }
    let direct = zx as i32 as f64 == zx && zy as i32 as f64 == zy
        && rx.min(ex) >= 0.0 && ry.min(ey) >= 0.0
        && rx.max(ex) < fw as f64 + 1.0 && ry.max(ey) < fh as f64 + 1.0;
    let width = if direct { w } else { x1 - x0 };
    let height = if direct { h } else { y1 - y0 };
    let pixels = width as u64 * height as u64 * 4;
    let dst = address(out, upper);
    let end = dst.saturating_add(pixels.saturating_add((TARGET_BYTES + SCENE_BYTES) as u64));
    if dst != 0 && src < end && dst < src + bytes { return BAD_OUTPUT; }
    let status = scene_record(c, c.objects.draw.serial, dst, capacity, 6, pixels);
    if status != 0 { return status; }
    put_word(dst, 15, width);
    put_word(dst, 16, height);
    put_word(dst, 17, if direct && zx < 0.0 { x1 } else { x0 });
    put_word(dst, 18, if direct && zy < 0.0 { y1 } else { y0 });
    put_word(dst, 19, if direct && zx < 0.0 { x0 } else { x1 });
    put_word(dst, 20, if direct && zy < 0.0 { y0 } else { y1 });
    let base = dst + (TARGET_BYTES + SCENE_BYTES) as u64;
    for j in 0..height {
        let y = if direct { j } else { source_texel(ry, zy, h, y0 + j) };
        for i in 0..width {
            let x = if direct { i } else { source_texel(rx, zx, w, x0 + i) };
            let pixel = get_word(src, y * w + x);
            let mut result = 0;
            for k in 0..4 {
                let v = channel_byte(pixel, k) as f64 / 255.0;
                result |= (integer(c.transferred(v, k) * 255.0) as u32) << (8 * k);
            }
            put_word(base, j * width + i, result);
        }
    }
    c.publish_record(dst)
});

// Stage slots follow context-glsl.js, with a fourth reference for uniform writes.
// Executables already submitted are independent of these public GL references.
#[repr(C)]
struct Pipeline {
    serial: u32,
    made: u32,
    slots: [u32; 4],
    validated: u32,
    log_size: u32,
    log: [u8; 2048],
}

impl Pipeline {
    fn replace(&mut self, t: &mut ShaderTable, group: u32, index: usize, serial: u32) {
        let slot = &mut self.slots[index & 3];
        if *slot == serial { return; }
        if let Some(i) = t.serial(group, *slot) {
            if let Some(p) = t.objects.get_mut(i) { p.pins -= 1; }
            t.collect(i);
        }
        if let Some(i) = t.serial(group, serial) {
            if let Some(p) = t.objects.get_mut(i) { p.pins += 1; }
        }
        *slot = serial;
    }

    fn clear(&mut self, t: &mut ShaderTable, group: u32) {
        for k in 0..4 { self.replace(t, group, k, 0); }
        self.validated = 0;
        self.log_size = 0;
        self.made = 0;
        self.serial = 0;
    }
}

impl Context {
    fn capturing(&self) -> bool { self.feedback != 0 && self.paused == 0 }

    fn bound_pipeline(&self) -> Option<&Pipeline> {
        self.pipelines.get(self.pipeline.wrapping_sub(1) as usize)
    }

    fn writer(&self) -> u32 {
        if self.program.serial != 0 { self.program.serial }
        else { self.bound_pipeline().map_or(0, |p| p.slots[3]) }
    }

    fn valid_commands(&self, t: &ShaderTable) -> bool {
        if self.feedback_name > 16 || self.pipeline > 16 || self.generation > i32::MAX as u32
            || self.bound_pipeline().is_some_and(|p| p.made != 1)
            || !matches!(self.feedback, 0 | 1 | 2 | 5) || self.paused > 1
            || self.feedback == 0 && self.paused != 0
            || self.feedback != 0 && (self.capture == 0 || self.capture_program == 0)
        {
            return false;
        }
        for (i, object) in self.feedback_objects.iter().enumerate() {
            if object.made > 1 || object.serial > self.generation
                || (i != 0 && object.serial == 0 && object.made != 0)
                || (i != 0 && self.feedback_name as usize == i && object.made == 0)
                || !matches!(object.feedback, 0 | 1 | 2 | 5)
                || object.feedback != 0 && (object.capture == 0 || object.program == 0)
            {
                return false;
            }
        }
        for pipeline in &self.pipelines {
            if pipeline.serial > self.generation || pipeline.made > 1
                || pipeline.validated > 1 || pipeline.log_size > 2048
                || pipeline.serial == 0 && pipeline.made != 0 { return false; }
            for &serial in &pipeline.slots {
                if serial == 0 { continue; }
                if pipeline.made == 0 || !t.objects.iter().any(|o| o.group == self.group
                    && o.serial == serial && o.stage == 0 && o.executable != 0 && o.pins != 0)
                {
                    return false;
                }
            }
        }
        true
    }
}

shader_call!(pipelineNames(c, t, count: i32, create: u32, lo: u32, hi: u32, room: u32), {
    if count < 0 { return c.fail(INVALID_VALUE); }
    let at = address(lo, hi);
    let count = count as u32;
    if create > 1 || !name_span(c, at, room, count, 4) { return BAD_OUTPUT; }
    if c.pipelines.iter().filter(|p| p.serial == 0).count() < count as usize
        || count > i32::MAX as u32 - c.generation { return CAPACITY; }
    let mut n = 0;
    for (i, p) in c.pipelines.iter_mut().enumerate() {
        if n == count { break; }
        if p.serial != 0 { continue; }
        c.generation += 1;
        p.serial = c.generation;
        p.made = create;
        put_word(at, n, i as u32 + 1);
        n += 1;
    }
    n as i32
});

shader_call!(pipelineDelete(c, t, count: i32, lo: u32, hi: u32, room: u32), {
    if count < 0 { return c.fail(INVALID_VALUE); }
    let at = address(lo, hi);
    if !name_span(c, at, room, count as u32, 4) { return BAD_OUTPUT; }
    for k in 0..count as u32 {
        let name = get_word(at, k);
        if let Some(p) = c.pipelines.get_mut(name.wrapping_sub(1) as usize) {
            p.clear(t, c.group);
            if name == c.pipeline { c.pipeline = 0; }
        }
    }
    0
});

call!(pipelineIs(c, name: u32), false, {
    c.pipelines.get(name.wrapping_sub(1) as usize).map_or(0, |p| p.made as i32)
});

call!(pipelineBind(c, name: u32), false, {
    if c.capturing() { return c.fail(INVALID_OPERATION); }
    if name != 0 {
        let Some(p) = c.pipelines.get_mut(name.wrapping_sub(1) as usize)
            else { return c.fail(INVALID_OPERATION) };
        if p.serial == 0 { return c.fail(INVALID_OPERATION); }
        p.made = 1;
    }
    c.pipeline = name;
    c.reset_choices();
    0
});

shader_call!(pipelineStages(c, t, name: u32, stages: u32, program: u32, active: u32), {
    if active > 1 { return BAD_OUTPUT; }
    if active == 0 && stages != u32::MAX && stages & !63 != 0 { return c.fail(INVALID_VALUE); }
    let mut serial = 0;
    let mut mask = 0;
    if program != 0 {
        let p = object!(t, c, program, PROGRAM);
        if p.success == 0 || (active == 0 && p.separable == 0) {
            return c.fail(INVALID_OPERATION);
        }
        serial = p.serial;
        mask = get_word(p.data(), 4);
    }
    let Some(p) = c.pipelines.get_mut(name.wrapping_sub(1) as usize)
        else { return c.fail(INVALID_OPERATION) };
    if p.serial == 0 { return c.fail(INVALID_OPERATION); }
    p.made = 1;
    if active != 0 { p.replace(t, c.group, 3, serial); }
    else {
        p.validated = 0;
        for k in 0..3 {
            if stages & (1 << k) == 0 { continue; }
            let bit = if k == 0 { 1 } else { 32 >> k };
            p.replace(t, c.group, k, if mask & bit == 0 { 0 } else { serial });
        }
    }
    if active == 0 { c.reset_choices(); }
    0
});

shader_call!(pipelineGet(c, t, name: u32, q: u32, lo: u32, hi: u32, room: u32), {
    let Some(p) = c.pipelines.get(name.wrapping_sub(1) as usize)
        else { return c.fail(INVALID_OPERATION) };
    if p.serial == 0 { return c.fail(INVALID_OPERATION); }
    let index = match q {
        0x8b31 => 0, 0x8b30 => 1, 0x8dd9 => 2, 0x8259 => 3,
        0x8b83 | 0x8b84 => 4,
        _ => return c.fail(INVALID_ENUM),
    };
    let value = if q == 0x8b83 { p.validated } else if q == 0x8b84 { text_size(p.log_size) }
        else { p.slots.get(index).and_then(|&s| t.serial(c.group, s))
            .and_then(|k| t.objects.get(k)).map_or(0, |o| o.name) };
    let n = single(c, INT, address(lo, hi), room, value as f64);
    if n >= 0 { c.pipelines[name.wrapping_sub(1) as usize & 15].made = 1; }
    n
});

// Only the engine reads this directory. The handoff consists of the record span
// and sequence, followed by one receipt after the last reader is finished.
#[no_mangle]
pub unsafe extern "C" fn commandInfo(root: u32, sequence: u32, field: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    let q = &dir.distribution;
    if field == 0 { return q.issued as i32; }
    if field == 1 { return q.played as i32; }
    if sequence <= q.played || sequence > q.issued { return STALE; }
    let r = &q.records[(sequence as usize - 1) & (DIST_SLOTS - 1)];
    match field {
        2 => r.at as i32,
        3 => (r.at >> 32) as i32,
        4 => r.length as i32,
        5 => r.context as i32,
        6 => r.operation as i32,
        7 => r.count as i32,
        8..=10 => r.executables[(field - 8) as usize % 3] as i32,
        11 => r.issue as i32,
        12 => (sequence - 1) as i32,
        16..=99 if field - 16 < r.count => r.tokens[(field - 16) as usize % DIST_LEVELS] as i32,
        _ => BAD_OUTPUT,
    }
}

#[no_mangle]
pub unsafe extern "C" fn commandHolds(root: u32, executable: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    if executable == 0 { return 0; }
    dir.distribution.records.iter().filter(|r| r.length != 0
        && r.executables.contains(&executable)).count() as i32
}

const DRAW_ARRAY: u32 = 7;
const DRAW_END: u32 = 8;
const DRAW_PROGRAM: u32 = 9;
const DRAW_STATE: u32 = TARGET_BYTES + DIST_HEAD;
const DRAW_EXTRA: u32 = DRAW_STATE + SCENE_BYTES;
const DRAW_STENCIL: u32 = DRAW_EXTRA + size_of::<Extra>() as u32;
const DRAW_CURRENT: u32 = DRAW_STENCIL + size_of::<Stencil>() as u32;
const DRAW_MATRICES: u32 = DRAW_CURRENT + size_of::<ImmediateState>() as u32;
const DRAW_ENV: u32 = DRAW_MATRICES + size_of::<[Matrix; STACKS]>() as u32;
const DRAW_LINKS: u32 = DRAW_ENV + size_of::<[Environment; 16]>() as u32;
const LINK_PREFIX: u32 = 48;
const STREAM_ROW: u32 = 80;

impl Context {
    unsafe fn receipt<'a>(&self) -> &'a mut Receipt {
        let q = self.distribution();
        &mut q.records[q.issued as usize & (DIST_SLOTS - 1)]
    }

    unsafe fn stage_token(&self, token: u32) {
        let item = self.receipt();
        item.tokens[item.count as usize % DIST_LEVELS] = token;
        item.count += 1;
    }

    unsafe fn commit_tokens(&self, first: u32) {
        let item = self.receipt();
        let book = &mut self.names().book;
        for i in first..item.count {
            let slot = book.token_index(item.tokens[i as usize % DIST_LEVELS]);
            let row = &mut book.images[slot & (IMAGES - 1)];
            row.queued += 1;
            row.held += 1;
        }
    }

    // One copy per program, including a program supplying several pipeline stages.
    fn stage_owner(&self, k: usize) -> u32 {
        if self.program.serial != 0 { return if k == 0 { self.program.serial } else { 0 }; }
        let Some(p) = self.bound_pipeline() else { return 0 };
        let serial = p.slots[k & 3];
        if p.slots.iter().take(k).any(|&v| v == serial) { 0 } else { serial }
    }

    unsafe fn graphics_state(&self, dst: u64) {
        let server = size_of::<Server>() as u32;
        put_word(dst, 12, DRAW_STATE);
        put_word(dst, 13, DRAW_STATE + server);
        put_word(dst, 14, TARGET_BYTES);
        let at = dst + TARGET_BYTES as u64;
        put_word(at, 0, DRAW_EXTRA);
        put_word(at, 1, DRAW_STENCIL);
        put_word(at, 2, DRAW_CURRENT);
        put_word(at, 3, DRAW_MATRICES);
        put_word(at, 4, DRAW_ENV);
        put_word(at, 5, size_of::<Environment>() as u32);
        put_word(at, 6, DRAW_LINKS);
        put_word(at, 7, self.pipeline);
        put_word(at, 8, self.bound_pipeline().map_or(0, |p| p.serial));
        put_word(at, 9, self.objects.vao);
        let names = self.catalog();
        put_word(at, 10, names.row(names.find(VAO, self.id, self.objects.vao)).serial);
        put_word(at, 11, self.patch_vertices);
        duplicate(at + 48, self.inner.as_ptr() as u64, 16);
        duplicate(at + 64, self.outer.as_ptr() as u64, 32);
        put_word(at, 24, self.feedback);
        put_word(at, 25, self.paused);
        put_word(at, 26, if self.feedback == 0 { 0 } else { self.capture });
        put_word(at, 27, names.row(self.group).serial);
        put_word(at, 28, self.pixel_base() as u32);
        put_word(at, 29, (self.pixel_base() >> 32) as u32);
        put_word(at, 30, self.objects.draw.name);
        put_word(at, 31, self.pixel_format);
        let start = dst + DRAW_STATE as u64;
        duplicate(start, &self.server as *const Server as u64, server);
        duplicate(start + server as u64, self.indexed.as_ptr() as u64, SCENE_BYTES - server);
        duplicate(dst + DRAW_EXTRA as u64, &self.extra as *const Extra as u64,
            size_of::<Extra>() as u32);
        duplicate(dst + DRAW_STENCIL as u64, &self.ext_back as *const Stencil as u64,
            size_of::<Stencil>() as u32);
        duplicate(dst + DRAW_CURRENT as u64, &self.immediate.live as *const ImmediateState as u64,
            size_of::<ImmediateState>() as u32);
        duplicate(dst + DRAW_MATRICES as u64, self.matrices.current.as_ptr() as u64,
            DRAW_ENV - DRAW_MATRICES);
        let env = self.environments();
        for (i, &id) in self.env.iter().enumerate() {
            let from = &env.rows[id as usize & 127];
            let bytes = size_of::<Environment>() as u32;
            duplicate(dst + (DRAW_ENV + i as u32 * bytes) as u64,
                from as *const Environment as u64, bytes);
        }
    }

    fn fixed_target(&self, unit: u32) -> u32 {
        let s = &self.server;
        let bit = 1 << (unit & 15);
        if s.cube & bit != 0 { CUBE }
        else if s.tex3 & bit != 0 { VOLUME }
        else if s.rectangle & bit != 0 { RECTANGLE }
        else if s.tex2 & bit != 0 { 0xde1 }
        else if s.tex1 & bit != 0 { 0xde0 }
        else { 0 }
    }
}

// Internal result packs a byte length and the number of holds. No output or
// queue scratch is needed by the measuring pass, even for a failed last row.
unsafe fn command_resources(c: &Context, t: &ShaderTable, dst: u64, op: u32,
    pending: bool) -> i64
{
    let mut size = DRAW_LINKS;
    for k in 0..2 {
        let enabled = if k == 0 { c.server.vertex_program } else { c.server.fragment_program };
        if enabled == 0 || c.programmed() { continue; }
        let target = if k == 0 { 0x8620 } else { 0x8804 };
        let Some(p) = c.assembly_program(target, false) else { return NEED_COMPILER as i64 };
        if p.artifact == 0 { return NEED_COMPILER as i64; }
        if p.length > 8192 { return BAD_CONTEXT as i64; }
        let n = 24 + 1536 + 4096 + p.length;
        if dst != 0 {
            let row = dst + size as u64;
            put_word(row, 0, n);
            put_word(row, 1, target);
            put_word(row, 2, c.server.assembly[k]);
            put_word(row, 3, p.serial);
            put_word(row, 4, p.artifact);
            put_word(row, 5, p.length);
            duplicate(row + 24, c.env_values[k].as_ptr() as u64, 1536);
            duplicate(row + 1560, p.local.as_ptr() as u64, 4096);
            duplicate(row + 5656, p.text.as_ptr() as u64, p.length);
        }
        size += n;
    }
    if dst != 0 { put_word(dst + TARGET_BYTES as u64, 6, size); }
    let mut holds = 0;
    let mut programs = 0;
    let mut fixed = 0;
    let mut units = 0u64;
    let mut stages = 0;
    for k in 0..3 {
        let serial = c.stage_owner(k);
        if serial == 0 { continue; }
        let Some(p) = t.objects.iter().find(|p| p.group == c.group && p.serial == serial)
            else { return BAD_CONTEXT as i64 };
        let at = p.data();
        let mut mask = get_word(at, 4);
        if c.program.serial == 0 {
            let Some(pipeline) = c.bound_pipeline() else { return BAD_CONTEXT as i64 };
            let mut selected = 0;
            if pipeline.slots[0] == serial { selected |= 1; }
            if pipeline.slots[1] == serial { selected |= 16; }
            if pipeline.slots[2] == serial { selected |= 8; }
            if selected & mask != selected { return BAD_BINDING as i64; }
            mask = selected;
        }
        if mask == 32 && op != DRAW_PROGRAM { return BAD_BINDING as i64; }
        stages |= mask;
        let start = size;
        let link = LINK_PREFIX + p.linked_count * 20;
        size += link + p.length;
        let mut rows = 0;
        for i in 0..get_word(at, 5) {
            let r = resource(at, i);
            let class = get_word(r, 0);
            let ty = get_word(r, 3);
            let used = get_word(r, 6);
            if used != 0 && used & mask == 0 { continue; }
            if class == FEEDBACK && (!c.capturing() || get_word(r, 4) == 0) { continue; }
            let count = if holder(class) { 1 }
                else if class == UNIFORM && get_word(r, 5) != NONE_INDEX
                    && (sampler_type(ty) || image_type(ty)) { get_word(r, 4) }
                else { continue };
            for element in 0..count {
                if sampler_type(ty) {
                    let unit = get_word(store_at(at), get_word(r, 14) + element);
                    let shift = (unit & 15) * 4;
                    let kind = sampler_kind(ty) as u64;
                    let old = (units >> shift) & 15;
                    if old != 0 && old != kind { return BAD_BINDING as i64; }
                    units |= kind << shift;
                }
                let out = if dst == 0 { 0 } else { dst + size as u64 };
                let n = capture_row(c, at, i, element, 0, 0, 0, out, pending, true);
                if n < 0 || (pending && n != 0) { return n as i64; }
                holds += n as u32 >> 24;
                if holds > DIST_LEVELS as u32 { return CAPACITY as i64; }
                size += n as u32 & 0xffffff;
                rows += 1;
            }
        }
        if dst != 0 {
            let out = dst + start as u64;
            put_word(out, 0, size - start);
            put_word(out, 1, mask);
            put_word(out, 2, p.name);
            put_word(out, 3, p.serial);
            put_word(out, 4, p.executable);
            put_word(out, 5, p.version);
            put_word(out, 6, link);
            put_word(out, 7, p.length);
            put_word(out, 8, rows);
            put_word(out, 9, p.linked_count);
            put_word(out, 10, get_word(at, 3));
            put_word(out, 11, LINK_PREFIX);
            duplicate(out + LINK_PREFIX as u64, p.linked_shaders.as_ptr() as u64,
                link - LINK_PREFIX);
            duplicate(out + link as u64, at, p.length);
            c.copy_choices(p, out + link as u64);
            c.receipt().executables[k] = p.executable;
        }
        programs += 1;
    }
    if programs == 0 && op == DRAW_PROGRAM && size == DRAW_LINKS { return 0; }
    if stages & (16 | 32) == 0 {
        for unit in 0..16 {
            let target = c.fixed_target(unit);
            if target == 0 { continue; }
            let out = if dst == 0 { 0 } else { dst + size as u64 };
            let n = capture_row(c, 0, target, unit, 0, 0, 0, out, pending, true);
            if n < 0 || (pending && n != 0) { return n as i64; }
            size += n as u32 & 0xffffff;
            holds += n as u32 >> 24;
            if holds > DIST_LEVELS as u32 { return CAPACITY as i64; }
            fixed += 1;
        }
    }
    if dst != 0 {
        put_word(dst, 27, programs);
        put_word(dst, 28, fixed);
        put_word(dst, 29, size);
    }
    if pending { 0 } else { address(size, holds) as i64 }
}

// A mapping row grants one contiguous interval. The table itself is read only.
// Reject ambiguous translations, even if the overlapping part would go unused.
unsafe fn mappings(c: &Context, table: u64, bytes: u32, dst: u64, length: u32) -> bool {
    if bytes > 48 * 20 || bytes % 20 != 0 || !guest_grant(c, table, bytes, bytes as u64)
        || intersect(table, bytes, dst, length) { return false; }
    for i in 0..bytes / 20 {
        let row = table + (20 * i) as u64;
        let base = address(get_word(row, 0), get_word(row, 1));
        let at = address(get_word(row, 2), get_word(row, 3));
        let n = get_word(row, 4);
        if n == 0 || !guest_range(c.pointer_bytes(), base, n)
            || !guest_grant(c, at, n, n as u64) || intersect(at, n, dst, length)
            || intersect(at, n, table, bytes) { return false; }
        for j in 0..i {
            let other = table + (20 * j) as u64;
            let guest = address(get_word(other, 0), get_word(other, 1));
            if if base < guest { guest - base < n as u64 }
                else { base - guest < get_word(other, 4) as u64 } { return false; }
        }
    }
    true
}

unsafe fn translated(table: u64, bytes: u32, ptr: u64, length: u32) -> u64 {
    for i in 0..bytes / 20 {
        let row = table + (20 * i) as u64;
        let base = address(get_word(row, 0), get_word(row, 1));
        let room = get_word(row, 4);
        if ptr >= base && length <= room && ptr - base <= (room - length) as u64 {
            return address(get_word(row, 2), get_word(row, 3)) + (ptr - base);
        }
    }
    0
}

// Payloads use record offsets for client data, arena offsets for held stores.
// The guest address is identity only and is never dereferenced during playback.
unsafe fn stream_source(c: &Context, name: u32, ptr: u64, n: u32, table: u64, bytes: u32,
    dst: u64, offset: u32, ring: u32, indices: bool) -> i64
{
    let out = dst + offset as u64;
    let src;
    if name == 0 {
        if ring == 0 {
            if !guest_range(c.pointer_bytes(), ptr, n) { return BAD_OUTPUT as i64; }
            src = translated(table, bytes, ptr, n);
        } else {
            src = carried_source(table, ring, ptr, n, indices);
        }
        if src == 0 { return BAD_OUTPUT as i64; }
        if dst != 0 {
            put_word(out, 5, offset + STREAM_ROW);
            duplicate(out + STREAM_ROW as u64, src, n);
        }
    } else {
        let names = c.catalog();
        let buffer = names.row(names.find(BUFFER, c.group, name));
        if buffer.target == 0 || buffer.serial == 0 { return BAD_BINDING as i64; }
        if buffer.mapping.apart() { return BAD_BINDING as i64; }
        let status = c.check_map(buffer.serial as u64, true);
        if status != 0 { return status as i64; }
        let row = names.book.image(buffer.serial as u64, BUFFER_KEY);
        let status = retainable(row);
        if status != 0 { return status as i64; }
        if ptr > row.length as u64 || n > row.length - ptr as u32 { return BAD_BINDING as i64; }
        src = c.pixel_base() + row.offset as u64 + ptr;
        if dst != 0 {
            put_word(out, 3, buffer.serial);
            put_word(out, 4, row.token);
            put_word(out, 5, row.offset + ptr as u32);
            c.stage_token(row.token);
        }
    }
    if dst != 0 {
        put_word(out, 0, STREAM_ROW + if name == 0 { n } else { 0 });
        put_word(out, 2, name);
        put_word(out, 6, n);
        put_word(out, 7, ptr as u32);
        put_word(out, 8, (ptr >> 32) as u32);
    }
    src as i64
}

unsafe fn draw_streams(c: &Context, first: u32, count: u32, ty: u32, ptr: u64,
    instances: u32, bias: i32, base: u32, table: u64, bytes: u32, dst: u64, start: u32,
    ring: u32) -> i64
{
    let mut size = start as u64;
    let mut holds = 0;
    let mut min = first;
    let mut max = first + (count - 1);
    let mut runs = 1u32;
    if ty != 0 {
        let width = component_width(ty);
        if count > i32::MAX as u32 / width { return BAD_OUTPUT as i64; }
        let n = count * width;
        let element = c.client.element;
        let src = stream_source(c, element, ptr, n, table, bytes, dst, start, ring, true);
        if src < 0 { return src; }
        if element == 0 { size += n as u64; } else { holds += 1; }
        size += STREAM_ROW as u64;
        if size > i32::MAX as u64 { return CAPACITY as i64; }
        if dst != 0 {
            let index = dst + start as u64;
            put_word(index, 1, NONE_INDEX);
            put_word(index, 9, ty);
            put_word(index, 10, count);
            put_word(index, 11, width);
            put_word(dst, 30, size as u32);
        }
        let fixed = c.server.fixed_restart != 0;
        let restart = if fixed { u32::MAX >> (32 - width * 8) } else { c.restart_index };
        let split = fixed || c.server.restart != 0;
        if dst != 0 {
            let index = dst + start as u64;
            put_word(index, 12, split as u32 + fixed as u32);
            put_word(index, 13, restart);
        }
        let mut begin = 0;
        runs = 0;
        min = u32::MAX;
        max = 0;
        for i in 0..=count {
            let v = if i == count { 0 } else {
                read_bits(src as u64 + (i * width) as u64, width, false)
            };
            if i == count || (split && v == restart) {
                if i > begin {
                    if dst != 0 {
                        put_word(dst + size, 0, begin);
                        put_word(dst + size, 1, i - begin);
                    }
                    runs += 1;
                    size += 8;
                }
                begin = i + 1;
                continue;
            }
            let vertex = v as i64 + bias as i64;
            if vertex < 0 || vertex > u32::MAX as i64 { return BAD_BINDING as i64; }
            min = min.min(vertex as u32);
            max = max.max(vertex as u32);
        }
        if runs == 0 { return 0; }
    }
    if dst != 0 {
        put_word(dst, 23, min);
        put_word(dst, 24, max);
        put_word(dst, 25, runs);
        put_word(dst, 31, size as u32);
    }
    let mut enabled = 0;
    for slot in 0..16u32 {
        let arrays = &c.immediate.arrays;
        let Some(on) = arrays.query(c.client.arrays, c.client.coordinates, slot, 0x8622)
            else { return BAD_CONTEXT as i64 };
        if on == 0 || (alias(slot).is_none() && !c.programmed()) { continue; }
        enabled |= 1 << slot;
        let Some(p) = arrays.slots.get(generic_slot(slot)) else { return BAD_CONTEXT as i64 };
        let step = if p.literal != 0 { p.literal - 1 }
            else if p.stride != 0 { p.stride } else { p.bytes() };
        let from = if p.divisor == 0 { min } else { base };
        let span = if p.divisor == 0 { max - min } else { (instances - 1) / p.divisor };
        if span > u32::MAX - from { return BAD_BINDING as i64; }
        let Some(at) = p.at.checked_add(from as u64 * step as u64)
            else { return BAD_OUTPUT as i64 };
        let length = span as u64 * step as u64 + p.bytes() as u64;
        if length > i32::MAX as u64 { return BAD_OUTPUT as i64; }
        let offset = size;
        size += STREAM_ROW as u64;
        if p.buffer == 0 { size += length; } else { holds += 1; }
        if size > i32::MAX as u64 { return CAPACITY as i64; }
        let src = stream_source(c, p.buffer, at, length as u32, table, bytes, dst,
            offset as u32, ring, false);
        if src < 0 { return src; }
        if dst != 0 {
            let row = dst + offset;
            put_word(row, 1, slot);
            put_word(row, 9, p.kind);
            put_word(row, 10, p.size);
            put_word(row, 11, step);
            put_word(row, 12, p.flags);
            put_word(row, 13, p.divisor);
            put_word(row, 14, from);
            put_word(row, 15, span);
            put_word(row, 16, p.at as u32);
            put_word(row, 17, (p.at >> 32) as u32);
            let point = &arrays.points[slot as usize & 15];
            put_word(row, 18, point.binding);
            put_word(row, 19, point.relative);
        }
    }
    if dst != 0 { put_word(dst, 26, enabled); }
    address(size as u32, holds) as i64
}

fn primitive_family(mode: u32) -> u32 {
    if (1..=3).contains(&mode) { 1 }
    else if (4..=6).contains(&mode) { 4 }
    else if mode == 11 || mode == 13 { mode - 1 }
    else { mode }
}

unsafe fn accepts_draw(c: &Context, t: &ShaderTable, mode: u32) -> bool {
    let mut family = primitive_family(mode);
    let mut tess = false;
    for k in 0..3 {
        let serial = c.stage_owner(k);
        if serial == 0 { continue; }
        let Some(p) = t.objects.iter().find(|p| p.serial == serial && p.group == c.group)
            else { return false };
        let at = p.data();
        let mask = get_word(at, 4);
        if c.program.serial != 0 && mask & 4 != 0 {
            tess = true;
            family = if get_word(at, 17) != 0 { 0 }
                else if get_word(at, 14) == 0x8e7a { 1 } else { 4 };
        }
        let geometry = c.bound_pipeline().is_some_and(|v| v.slots[2] == serial);
        if mask & 8 != 0 && (c.program.serial != 0 || geometry) {
            if get_word(at, 11) != family { return false; }
            family = primitive_family(get_word(at, 12));
        }
    }
    (mode == 14) == tess && (!c.capturing() || family + 1 == c.feedback)
}

unsafe fn target_holds(c: &Context, pending: bool) -> u32 {
    let frame = c.objects.draw.serial;
    if frame == 0 { return 0; }
    let names = c.catalog();
    let fbo = names.row(names.by_serial(FBO, frame));
    let mut count = 0;
    for slot in 0..6usize {
        let point = match slot {
            0 => fbo.first, 4 => DEPTH_POINT, 5 => STENCIL_POINT,
            _ => fbo.draw_rest[(slot - 1) % 3],
        };
        let a = names.row(names.attached(frame, point));
        if point != 0 && a.kind == ATTACHMENT && a.target != 0x8d41 {
            if pending {
                let row = names.attachment_level(a);
                if row.device != 0 { return row.token; }
            } else { count += 1; }
        }
    }
    count
}

// A successful End copies the completed canonical stream into the same order
// as array draws. Until then the primitive and its reservation remain retryable.
unsafe fn record_graphics(c: &mut Context, op: u32, mode: u32, first: u32, count: u32,
    ty: u32, ptr: u64, instances: u32, bias: i32, base: u32, draw: u32, table: u64,
    bytes: u32, dst: u64, room: u32) -> i32
{
    record_source(c, op, mode, first, count, ty, ptr, instances, bias, base, draw,
        table, bytes, dst, room, 0)
}

unsafe fn record_source(c: &mut Context, op: u32, mode: u32, first: u32, count: u32,
    ty: u32, ptr: u64, instances: u32, bias: i32, base: u32, draw: u32, table: u64,
    bytes: u32, dst: u64, room: u32, ring: u32) -> i32
{
    if c.list.mode != 0 || c.objects.condition != 0 { return UNSUPPORTED; }
    let t = c.shader_table();
    if !t.valid(c) || !c.catalog().book.valid(c.capacity())
        || c.server.restart | c.server.fixed_restart > 1
        || !(1..=32).contains(&c.patch_vertices)
        || c.immediate.arrays.generic_enabled & !0xc2 != 0 { return BAD_CONTEXT; }
    if op == DRAW_ARRAY && !accepts_draw(c, t, mode) { return c.fail(INVALID_OPERATION); }
    let mut holds = 0;
    let mut extent = 0;
    let mut samples = 0;
    if op == DRAW_ARRAY || op == DRAW_END {
        if !c.drawable() {
            if op == DRAW_END { return end_command(c); }
            return c.fail(0x506);
        }
        if op == DRAW_ARRAY && (!c.client.enabled(POSITION) || count == 0 || instances == 0) {
            return 0;
        }
        if op == DRAW_END && count == 0 { return c.end_immediate(); }
        samples = draw_attachments(c, c.objects.draw.serial, 0);
        if samples < 0 { return samples; }
        extent = target_extent(c, c.objects.draw.serial);
        let width = extent as u32;
        let height = (extent >> 32) as u32;
        if width == 0 || height == 0 || (width | height) > i32::MAX as u32 {
            return BAD_BINDING;
        }
        holds = target_holds(c, false);
    }
    if c.capturing() {
        let source = c.feedback_source();
        let mut found = false;
        for p in &t.objects {
            if p.group == c.group && p.serial == source && p.executable == c.capture_program {
                found = true;
                break;
            }
        }
        if !found { return BAD_BINDING; }
    }
    let resource_op = if op >= 20 { DRAW_PROGRAM } else { op };
    let resources = command_resources(c, t, 0, resource_op, false);
    if resources <= 0 { return resources as i32; }
    holds += (resources >> 32) as u32;
    let start = resources as u32;
    let mut length = start;
    if op == DRAW_ARRAY {
        if ring == 0 && !mappings(c, table, bytes, 0, 0) { return BAD_OUTPUT; }
        let streams = draw_streams(c, first, count, ty, ptr, instances, bias, base,
            table, bytes, 0, start, ring);
        if streams <= 0 { return streams as i32; }
        holds += (streams >> 32) as u32;
        length = streams as u32;
    } else if op == DRAW_END {
        let n = immediateBytes(mode, count);
        let status = c.require_record(n);
        if status != 0 { return status; }
        if n as u32 > i32::MAX as u32 - length { return CAPACITY; }
        length += n as u32;
    }
    if op == 21 { holds += 1; }
    if holds > DIST_LEVELS as u32 { return CAPACITY; }
    if dst == 0 && room == 0 { return length as i32; }
    let status = c.can_record(dst, room, length);
    if status != 0 { return status; }
    if ring != 0 {
        if intersect(table, bytes, dst, length) { return BAD_OUTPUT; }
    } else if !mappings(c, table, bytes, dst, length) { return BAD_OUTPUT; }

    c.start_record(dst, length, op);
    if op == DRAW_ARRAY || op == DRAW_END {
        draw_attachments(c, c.objects.draw.serial, dst + DIST_HEAD as u64);
        put_word(dst, 8, c.objects.draw.serial);
        put_word(dst, 9, samples as u32);
        put_word(dst, 10, extent as u32);
        put_word(dst, 11, (extent >> 32) as u32);
    }
    let retained = c.receipt().count;
    c.graphics_state(dst);
    command_resources(c, t, dst, resource_op, false);
    put_word(dst, 15, mode);
    put_word(dst, 16, first);
    put_word(dst, 17, count);
    put_word(dst, 18, ty);
    put_word(dst, 19, instances);
    put_word(dst, 20, bias as u32);
    put_word(dst, 21, base);
    put_word(dst, 22, draw);
    if op == 21 {
        let owner = c.buffer_id(0x90ee);
        let store = c.catalog().book.image(owner, BUFFER_KEY);
        put_word(dst, 18, owner as u32);
        put_word(dst, 19, store.token);
        put_word(dst, 20, store.offset + ptr as u32);
        put_word(dst, 21, ptr as u32);
        c.stage_token(store.token);
    } else if op == DRAW_ARRAY {
        draw_streams(c, first, count, ty, ptr, instances, bias, base, table, bytes, dst,
            start, ring);
    } else if op == DRAW_END {
        let at = c.immediate.at;
        c.immediate.finish(mode, length - start);
        c.primitive = 0;
        duplicate(dst + start as u64, at, length - start);
    }
    c.commit_tokens(retained);
    c.publish_record(dst)
}

call!(recordDraw(c, form: u32, mode: u32, first: i32, count: i32, ty: u32, lo: u32,
    hi: u32, instances: i32, bias: i32, base: u32, draw: u32, lower: u32, upper: u32,
    map_lo: u32, map_hi: u32, bytes: u32, out: u32, high: u32, room: u32), false, {
    if form > 2 || (form == 0 && (lo | hi | ty | bias as u32) != 0)
        || (form != 0 && first != 0) { return BAD_OUTPUT; }
    if form == 2 && upper < lower { return c.fail(INVALID_VALUE); }
    if c.core() {
        if (7..=9).contains(&mode) { return c.fail(INVALID_ENUM); }
        if c.objects.vao == 0 { return c.fail(INVALID_OPERATION); }
    }
    if first < 0 || count < 0 || instances < 0 { return c.fail(INVALID_VALUE); }
    if mode > 14 || (form != 0 && !matches!(ty, U8 | U16 | U32)) {
        return c.fail(INVALID_ENUM);
    }
    let ptr = address(lo, hi);
    if ptr > c.pointer_limit() { return BAD_OUTPUT; }
    record_graphics(c, DRAW_ARRAY, mode, first as u32, count as u32, ty, ptr,
        instances as u32, bias, base, draw, address(map_lo, map_hi), bytes,
        address(out, high), room)
});

#[no_mangle]
pub unsafe extern "C" fn recordImmediate(root: u32, id: u32, lo: u32, hi: u32, room: u32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if c.primitive == 0 { return c.fail(INVALID_OPERATION); }
    let mode = c.primitive - 1;
    let count = c.immediate.count;
    record_graphics(c, DRAW_END, mode, 0, count, 0, 0, 1,
        0, 0, 0, 0, 0, address(lo, hi), room)
}

call!(recordProgram(c, lo: u32, hi: u32, room: u32), false, {
    record_graphics(c, DRAW_PROGRAM, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, address(lo, hi), room)
});

// Queue capacity is checked before invoking the same state transitions used by
// the standalone ABI. A GL error produces no event, even with an older pending error.
call!(recordQuery(c, action: u32, target: u32, stream: u32, name: u32,
    lo: u32, hi: u32, room: u32), false, {
    if action > 2 || (action == 1 && name != 0) || (action == 2 && stream != 0) {
        return BAD_OUTPUT;
    }
    let dst = address(lo, hi);
    let status = c.can_record(dst, room, DIST_HEAD);
    if status != 0 { return status; }
    let index = counter(target).saturating_add(stream) as usize;
    let before = c.objects.active.get(index).copied().unwrap_or(0);
    let issued = c.objects.issued;
    let result = if action == 0 { begin_query(c, target, stream, name) }
        else if action == 1 { end_query(c, target, stream) }
        else { query_counter(c, name, target) };
    if result < 0 { return result; }
    if c.objects.issued == issued && before == c.objects.active.get(index).copied().unwrap_or(0) {
        return 0;
    }
    let name = if action == 1 { before } else { name };
    let names = c.catalog();
    let row = names.row(names.find(QUERY, c.id, name));
    let issue = if c.objects.issued == issued { 0 } else { c.objects.issued };
    c.start_record(dst, DIST_HEAD, 10 + action);
    c.receipt().issue = issue;
    put_word(dst, 8, target);
    put_word(dst, 9, stream);
    put_word(dst, 10, name);
    put_word(dst, 11, row.serial);
    put_word(dst, 12, issue);
    put_word(dst, 13, row.last);
    c.publish_record(dst)
});

call!(recordFence(c, condition: u32, flags: u32, lo: u32, hi: u32, room: u32), false, {
    let dst = address(lo, hi);
    let status = c.can_record(dst, room, DIST_HEAD);
    if status != 0 { return status; }
    let name = new_fence(c, condition, flags);
    if name <= 0 { return name; }
    let names = c.catalog();
    let row = names.row(names.find(SYNC, c.group, name as u32));
    c.start_record(dst, DIST_HEAD, 13);
    c.receipt().issue = row.serial;
    put_word(dst, 8, name as u32);
    put_word(dst, 9, row.serial);
    put_word(dst, 10, condition);
    put_word(dst, 11, flags);
    put_word(dst, 12, c.objects.device);
    c.publish_record(dst);
    name
});

call!(recordWait(c, sync: u32, flags: u32, low: u32, high: u32,
    lo: u32, hi: u32, room: u32), false, {
    let names = c.catalog();
    let row = names.row(names.find(SYNC, c.group, sync));
    if row.serial == 0 || flags != 0
        || !matches!(address(low, high), 0x1f_ffff_ffff_ffff | u64::MAX)
    {
        return c.fail(INVALID_VALUE);
    }
    let dst = address(lo, hi);
    let status = c.begin_record(dst, room, DIST_HEAD, 14);
    if status != 0 { return status; }
    put_word(dst, 8, sync);
    put_word(dst, 9, row.serial);
    put_word(dst, 10, low);
    put_word(dst, 11, high);
    c.publish_record(dst)
});

call!(recordBarrier(c, operation: u32, flags: u32, lo: u32, hi: u32, room: u32), false, {
    if !(1..=5).contains(&operation) { return UNSUPPORTED; }
    if if matches!(operation, 3 | 4) { !valid_barriers(flags, operation == 4) }
        else { flags != 0 } { return c.fail(INVALID_VALUE); }
    let dst = address(lo, hi);
    let status = c.begin_record(dst, room, DIST_HEAD, 15);
    if status != 0 { return status; }
    put_word(dst, 8, operation);
    put_word(dst, 9, flags);
    c.publish_record(dst)
});

// The bound transform feedback object takes its output layout from the
// installed link. The session number is the Begin sequence across all contexts.
shader_call!(recordFeedback(c, t, action: u32, mode: u32, lo: u32, hi: u32, room: u32), {
    if action > 3 || (action != 0 && mode != 0) { return BAD_OUTPUT; }
    let dst = address(lo, hi);
    if action == 0 && !matches!(mode, 0 | 1 | 4) { return c.fail(INVALID_ENUM); }
    if (action == 0) != (c.feedback == 0) || (action == 1 && c.paused != 0)
        || (action == 2 && c.paused == 0) { return c.fail(INVALID_OPERATION); }
    let mut length = DIST_HEAD;
    let mut executable = c.capture_program;
    let mut at = 0;
    if action == 0 || action == 2 {
        let Some(p) = t.serial(c.group, c.feedback_source()).and_then(|i| t.objects.get(i))
            else { return c.fail(INVALID_OPERATION) };
        if action == 2 && executable != p.executable { return BAD_BINDING; }
        if !c.catalog().book.valid(c.capacity()) { return BAD_CONTEXT; }
        at = p.data();
        executable = p.executable;
        let mut points = 0;
        for i in 0..get_word(at, 5) {
            let r = resource(at, i);
            if get_word(r, 0) != FEEDBACK || get_word(r, 4) == 0 { continue; }
            let bit = 1 << (get_word(r, 13) & 3);
            if points & bit != 0 { return BAD_CONTEXT; }
            points |= bit;
            let n = capture_row(c, at, i, 0, 0, 0, 0, 0, false, true);
            if n == BAD_BINDING { return c.fail(INVALID_OPERATION); }
            if n < 0 { return n; }
            if n as u32 >> 24 != 1 { return BAD_CONTEXT; }
            length += n as u32 & 0xffffff;
        }
        if points == 0 { return c.fail(INVALID_OPERATION); }
    }
    let status = c.begin_record(dst, room, length, 16 + action);
    if status != 0 { return status; }
    if action == 0 {
        // The GL bindings may change while paused. The session keeps the
        // original points, including a whole store's extent at Begin.
        let book = &c.names().book;
        let session = &mut c.feedback_objects[c.feedback_name as usize % 17].session;
        core::ptr::copy_nonoverlapping(c.objects.points.as_ptr().add(24), session.as_mut_ptr(), 4);
        for point in session {
            if point.buffer.serial != 0 && point.size == 0.0 {
                let store = point.buffer.serial as u64;
                point.size = book.image(store, BUFFER_KEY).length as f64;
            }
        }
        c.feedback = mode + 1;
        c.capture = c.distribution().issued + 1;
        c.capture_program = executable;
    }
    put_word(dst, 8, c.feedback - 1);
    put_word(dst, 9, c.capture);
    put_word(dst, 10, executable);
    put_word(dst, 11, c.feedback_name);
    put_word(dst, 12, c.feedback_objects[c.feedback_name as usize % 17].serial);
    put_word(dst, 28, c.pixel_base() as u32);
    put_word(dst, 29, (c.pixel_base() >> 32) as u32);
    c.receipt().executables[0] = executable;
    if at != 0 {
        let mut out = dst + DIST_HEAD as u64;
        for i in 0..get_word(at, 5) {
            let r = resource(at, i);
            if get_word(r, 0) != FEEDBACK || get_word(r, 4) == 0 { continue; }
            let n = capture_row(c, at, i, 0, 0, 0, 0, out, false, true);
            put_word(out, 10, get_word(r, 4));
            out += (n as u32 & 0xffffff) as u64;
        }
        c.commit_tokens(0);
    }
    c.paused = (action == 1) as u32;
    if action == 3 {
        let sequence = c.distribution().issued + 1;
        let object = &mut c.feedback_objects[c.feedback_name as usize % 17];
        object.ended = sequence;
        object.vertices = NONE_INDEX;
        c.feedback = 0;
        c.capture_program = 0;
        c.capture = 0;
    }
    c.publish_record(dst)
});

// Validate every indirect command and the combined destination before publishing
// the first one. Indirect arguments and parameter counts are consumed by value.
call!(recordIndirect(c, mode: u32, indexed: u32, ty: u32, lo: u32, hi: u32,
    most: i32, stride: i32, counted: u32, count_lo: u32, count_hi: u32,
    map_lo: u32, map_hi: u32, bytes: u32, out: u32, high: u32, room: u32), false, {
    if indexed | counted > 1 || (indexed == 0 && ty != 0) { return BAD_OUTPUT; }
    if indexed != 0 {
        if !matches!(ty, U8 | U16 | U32) { return c.fail(INVALID_ENUM); }
        if c.client.element == 0 { return c.fail(INVALID_OPERATION); }
    }
    if most < 0 || (counted != 0 && count_lo & 3 != 0) { return c.fail(INVALID_VALUE); }
    if !c.catalog().book.valid(c.capacity()) { return BAD_CONTEXT; }
    let mut draws = most as u32;
    if counted != 0 {
        let offset = address(count_lo, count_hi);
        if offset > c.pointer_limit() { return BAD_OUTPUT; }
        let owner = c.buffer_id(0x80ee);
        if c.catalog().apart(owner) { return c.fail(INVALID_OPERATION); }
        let status = c.check_map(owner, true);
        if status != 0 { return status; }
        let row = c.catalog().book.image(owner, BUFFER_KEY);
        if owner == 0 || offset > row.length.saturating_sub(4) as u64 || row.length < 4
        {
            return c.fail(INVALID_OPERATION);
        }
        if row.device != 0 { return NEED_PIXELS; }
        draws = draws.min(get_word(c.pixel_base() + row.offset as u64 + offset, 0));
    }
    if lo & 3 != 0 || stride < 0 || stride & 3 != 0 { return c.fail(INVALID_VALUE); }
    if draws == 0 { return 0; }
    if draws > DIST_SLOTS as u32 { return CAPACITY; }
    let width = 16 + indexed * 4;
    let step = if stride == 0 { width } else { stride as u32 };
    let length = width as u64 + (draws - 1) as u64 * step as u64;
    let ptr = address(lo, hi);
    let dst = address(out, high);
    let table = address(map_lo, map_hi);
    if ptr > c.pointer_limit() || !mappings(c, table, bytes, 0, 0) { return BAD_OUTPUT; }
    let src = if c.objects.buffers[7] == 0 {
        if length > i32::MAX as u64 { return BAD_OUTPUT; }
        let at = translated(table, bytes, ptr, length as u32);
        if at == 0 { return BAD_OUTPUT; }
        at
    } else {
        let owner = c.buffer_id(0x8f3f);
        if c.catalog().apart(owner) { return c.fail(INVALID_OPERATION); }
        let status = c.check_map(owner, true);
        if status != 0 { return status; }
        let row = c.catalog().book.image(owner, BUFFER_KEY);
        if owner == 0 || ptr > row.length as u64 || length > row.length as u64 - ptr {
            return c.fail(INVALID_OPERATION);
        }
        if row.device != 0 { return NEED_PIXELS; }
        c.pixel_base() + row.offset as u64 + ptr
    };
    record_batch(c, mode, indexed, ty, draws, src, step, 0, 0, table, bytes, dst, room)
});

// The three parallel guest arrays are read where they lie. Only the pointer
// array changes width with the guest process.
call!(recordMulti(c, mode: u32, ty: u32, draws: i32,
    a: u32, ah: u32, an: u32, b: u32, bh: u32, bn: u32, d: u32, dh: u32, dn: u32,
    map_lo: u32, map_hi: u32, bytes: u32, out: u32, high: u32, room: u32), false, {
    if draws < 0 { return c.fail(INVALID_VALUE); }
    if draws == 0 { return 0; }
    if draws > DIST_SLOTS as i32 { return CAPACITY; }
    let draws = draws as u32;
    let counts = address(a, ah);
    let pointers = address(b, bh);
    let biases = address(d, dh);
    let table = address(map_lo, map_hi);
    if !name_span(c, counts, an, draws, 4)
        || !name_span(c, pointers, bn, draws, c.pointer_bytes())
        || !name_span(c, biases, dn, draws, 4)
        || !mappings(c, table, bytes, 0, 0) { return BAD_OUTPUT; }
    if !c.catalog().book.valid(c.capacity()) { return BAD_CONTEXT; }
    for i in 0..draws {
        if get_word(counts, i) > i32::MAX as u32 { return c.fail(INVALID_VALUE); }
    }
    if !matches!(ty, U8 | U16 | U32) { return c.fail(INVALID_ENUM); }
    record_batch(c, mode, 1, ty, draws, counts, 4, pointers, biases, table, bytes,
        address(out, high), room)
});

unsafe fn record_batch(c: &mut Context, mode: u32, indexed: u32, ty: u32,
    draws: u32, src: u64, step: u32, pointers: u64, biases: u64,
    table: u64, bytes: u32, dst: u64, room: u32) -> i32
{
    if c.core() {
        if (7..=9).contains(&mode) { return c.fail(INVALID_ENUM); }
        if c.objects.vao == 0 { return c.fail(INVALID_OPERATION); }
    }
    if mode > 14 { return c.fail(INVALID_ENUM); }
    let t = c.shader_table();
    if !t.valid(c) { return BAD_CONTEXT; }
    if !accepts_draw(c, t, mode) { return c.fail(INVALID_OPERATION); }
    if !c.drawable() { return c.fail(0x506); }
    let reserve = draws * DIST_LEVELS as u32 + 8192;
    if c.catalog().book.active().iter().any(|r| r.held > i32::MAX as u32 - reserve) {
        return CAPACITY;
    }
    let mut total = 0;
    for phase in 0..2 {
        let mut size = 0u32;
        let mut issued = 0;
        for i in 0..draws {
            let at = src + i as u64 * step as u64;
            let count = get_word(at, 0);
            let direct = pointers != 0;
            let instances = if direct { 1 } else { get_word(at, 1) };
            let from = if direct { 0 } else { get_word(at, 2) };
            let first = if indexed == 0 { from } else { 0 };
            if (count | instances | first) > i32::MAX as u32 { return CAPACITY; }
            let bias = if direct { get_word(biases, i) as i32 }
                else if indexed == 0 { 0 } else { get_word(at, 3) as i32 };
            let index = if direct {
                if c.pointer_bytes() == 4 { get_word(pointers, i) as u64 }
                else { read_unaligned((pointers + (8 * i) as u64) as *const u64) }
            } else if indexed == 0 { 0 } else { from as u64 * component_width(ty) as u64 };
            let base = if direct { 0 } else { get_word(at, 3 + indexed) };
            let output = if phase == 0 { 0 } else { dst + size as u64 };
            let space = if phase == 0 { 0 } else { total - size };
            let n = record_graphics(c, DRAW_ARRAY, mode, first, count, ty, index, instances,
                bias, base, i, table, bytes, output, space);
            if n < 0 { return n; }
            if n == 0 { continue; }
            if n as u32 > i32::MAX as u32 - size { return CAPACITY; }
            size += n as u32;
            issued += 1;
        }
        if phase == 0 {
            total = size;
            if total == 0 || (dst == 0 && room == 0) { return total as i32; }
            let status = c.can_record(dst, room, total);
            if status != 0 { return status; }
            if pointers != 0 && (intersect(src, draws * 4, dst, total)
                || intersect(pointers, draws * c.pointer_bytes(), dst, total)
                || intersect(biases, draws * 4, dst, total)) { return BAD_OUTPUT; }
            if !mappings(c, table, bytes, dst, total) { return BAD_OUTPUT; }
            let q = c.distribution();
            if q.issued > i32::MAX as u32 - issued
                || q.issued - q.played + issued > DIST_SLOTS as u32 { return CAPACITY; }
        }
    }
    total as i32
}

#[repr(C)]
struct FeedbackObject {
    serial: u32,
    made: u32,
    feedback: u32,
    capture: u32,
    program: u32,
    points: [BindingPoint; 4],
    session: [BindingPoint; 4],
    ended: u32,
    vertices: u32,
}

impl Context {
    // The indexed getters always see the current four points. Only a paused
    // session can leave the binding without ending first.
    unsafe fn switch_feedback(&mut self, name: u32) {
        if self.feedback_name == name { return; }
        let old = &mut self.feedback_objects[self.feedback_name as usize % 17];
        old.feedback = self.feedback;
        old.capture = self.capture;
        old.program = self.capture_program;
        let points = self.objects.points.as_mut_ptr().add(24);
        core::ptr::copy_nonoverlapping(points, old.points.as_mut_ptr(), 4);
        let object = &mut self.feedback_objects[name as usize % 17];
        core::ptr::copy_nonoverlapping(object.points.as_ptr(), points, 4);
        self.feedback_name = name;
        self.feedback = object.feedback;
        self.paused = (object.feedback != 0) as u32;
        self.capture = object.capture;
        self.capture_program = object.program;
        object.feedback = 0;
    }

    fn feedback_active(&self, name: u32) -> bool {
        if self.feedback_name == name { self.feedback != 0 }
        else { self.feedback_objects.get(name as usize).is_some_and(|o| o.feedback != 0) }
    }
}

call!(feedbackNames(c, count: i32, create: u32, lo: u32, hi: u32, room: u32), false, {
    if count < 0 { return c.fail(INVALID_VALUE); }
    let at = address(lo, hi);
    let count = count as u32;
    if create > 1 || !name_span(c, at, room, count, 4) { return BAD_OUTPUT; }
    let objects = &mut c.feedback_objects;
    if objects.iter().skip(1).filter(|o| o.serial == 0).count() < count as usize
        || count > i32::MAX as u32 - c.generation { return CAPACITY; }
    let mut n = 0;
    for (i, object) in objects.iter_mut().enumerate().skip(1) {
        if n == count { break; }
        if object.serial != 0 { continue; }
        c.generation += 1;
        object.serial = c.generation;
        object.made = create;
        put_word(at, n, i as u32);
        n += 1;
    }
    n as i32
});

call!(feedbackBind(c, target: u32, name: u32), false, {
    if target != 0x8e22 { return c.fail(INVALID_ENUM); }
    if c.capturing() { return c.fail(INVALID_OPERATION); }
    let Some(o) = c.feedback_objects.get_mut(name as usize)
        else { return c.fail(INVALID_OPERATION) };
    if name != 0 && o.serial == 0 { return c.fail(INVALID_OPERATION); }
    o.made = 1;
    c.switch_feedback(name);
    0
});

call!(feedbackIs(c, name: u32), false, {
    (name != 0 && c.feedback_objects.get(name as usize).is_some_and(|o| o.made != 0)) as i32
});

call!(feedbackDelete(c, count: i32, lo: u32, hi: u32, room: u32), false, {
    if count < 0 { return c.fail(INVALID_VALUE); }
    let at = address(lo, hi);
    if !name_span(c, at, room, count as u32, 4) { return BAD_OUTPUT; }
    for i in 0..count as u32 {
        if c.feedback_active(get_word(at, i)) { return c.fail(INVALID_OPERATION); }
    }
    for i in 0..count as u32 {
        let name = get_word(at, i);
        if name == 0 { continue; }
        if name == c.feedback_name { c.switch_feedback(0); }
        if let Some(o) = c.feedback_objects.get_mut(name as usize) {
            write_bytes(o, 0, 1);
        }
    }
    0
});

call!(feedbackBuffer(c, name: u32, index: u32, buffer: u32, range: u32,
    start: u32, start_hi: u32, length: u32, length_hi: u32), false, {
    if range > 1 { return BAD_OUTPUT; }
    if c.feedback_active(name) || !c.feedback_objects.get(name as usize)
        .is_some_and(|o| name == 0 || o.made != 0) { return c.fail(INVALID_OPERATION); }
    let offset = address(start, start_hi);
    let size = address(length, length_hi);
    if index >= 4 || (range != 0 && (size & 3 != 0 || (buffer != 0 && (size == 0
        || offset & 3 != 0 || offset > c.offset_limit() as u64 || size > c.offset_limit() as u64))))
    {
        return c.fail(INVALID_VALUE);
    }
    let names = c.names();
    let row = names.row(names.find(BUFFER, c.group, buffer));
    if buffer != 0 && row.target == 0 { return c.fail(INVALID_VALUE); }
    let point = if name == c.feedback_name { &mut c.objects.points[24 + (index as usize & 3)] }
        else { &mut c.feedback_objects[name as usize % 17].points[index as usize & 3] };
    point.buffer.bind(row);
    point.offset = if buffer == 0 || range == 0 { 0.0 } else { offset as f64 };
    point.size = if buffer == 0 || range == 0 { 0.0 } else { size as f64 };
    0
});

call!(feedbackGet(c, name: u32, q: u32, index: u32, lo: u32, hi: u32, room: u32), false, {
    let Some(object) = c.feedback_objects.get(name as usize)
        else { return c.fail(INVALID_OPERATION) };
    if name != 0 && object.made == 0 { return c.fail(INVALID_OPERATION); }
    let current = name == c.feedback_name;
    let value = if q == 0x8e24 { c.feedback_active(name) as u32 as f64 }
        else if q == 0x8e23 {
            if current { c.paused as f64 } else { (object.feedback != 0) as u32 as f64 }
        } else {
            if !matches!(q, 0x8c8f | 0x8c84 | 0x8c85) { return c.fail(INVALID_ENUM); }
            if index >= 4 { return c.fail(INVALID_VALUE); }
            let point = if current { &c.objects.points[24 + (index as usize & 3)] }
                else { &object.points[index as usize & 3] };
            let names = c.catalog();
            let row = names.row(names.find(BUFFER, c.group, point.buffer.name));
            if row.serial == 0 || row.serial != point.buffer.serial { 0.0 }
            else if q == 0x8c8f { point.buffer.name as f64 }
            else if q == 0x8c84 { point.offset } else { point.size }
        };
    let kind = if matches!(q, 0x8c84 | 0x8c85) { LONG } else { INT };
    single(c, kind, address(lo, hi), room, value)
});

// Repeat the read-only walk after NEED_PIXELS. The missing store can change
// between calls, so a retry never depends on a remembered cursor or token.
#[no_mangle]
pub unsafe extern "C" fn commandPending(root: u32, id: u32, op: u32, indexed: u32,
    indirect: u32, counted: u32) -> i32
{
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if !matches!(op, DRAW_ARRAY | DRAW_END | DRAW_PROGRAM | 16 | 18 | 20 | 21)
        || indexed | indirect | counted > 1 || counted > indirect
        || (op != DRAW_ARRAY && indexed | indirect != 0) { return BAD_OUTPUT; }
    let names = c.catalog();
    let t = c.shader_table();
    if !t.valid(c) || !names.book.valid(c.capacity()) { return BAD_CONTEXT; }
    if op == 16 || op == 18 {
        let Some(p) = t.serial(c.group, c.feedback_source()).and_then(|i| t.objects.get(i))
            else { return BAD_BINDING };
        let at = p.data();
        for i in 0..get_word(at, 5) {
            let r = resource(at, i);
            if get_word(r, 0) == FEEDBACK && get_word(r, 4) != 0 {
                let n = capture_row(c, at, i, 0, 0, 0, 0, 0, true, true);
                if n != 0 { return n; }
            }
        }
        return 0;
    }
    if op == 20 || op == 21 {
        if op == 21 {
            let row = names.book.image(c.buffer_id(0x90ee), BUFFER_KEY);
            if row.device != 0 { return row.token as i32; }
        }
        return command_resources(c, t, 0, DRAW_PROGRAM, true) as i32;
    }
    if counted != 0 {
        let row = names.book.image(c.buffer_id(0x80ee), BUFFER_KEY);
        if row.device != 0 { return row.token as i32; }
    }
    if indirect != 0 {
        let row = names.book.image(c.buffer_id(0x8f3f), BUFFER_KEY);
        if row.device != 0 { return row.token as i32; }
    }
    if op != DRAW_PROGRAM {
        let token = target_holds(c, true);
        if token != 0 { return token as i32; }
    }
    let n = command_resources(c, t, 0, op, true);
    if n != 0 || op != DRAW_ARRAY { return n as i32; }
    if indexed != 0 && c.client.element != 0 {
        let row = names.book.image(c.buffer_id(0x8893), BUFFER_KEY);
        if row.device != 0 { return row.token as i32; }
    }
    let arrays = &c.immediate.arrays;
    for slot in 0..16 {
        let Some(on) = arrays.query(c.client.arrays, c.client.coordinates, slot, 0x8622)
            else { return BAD_CONTEXT };
        if on == 0 || (alias(slot).is_none() && !c.programmed()) { continue; }
        let Some(p) = arrays.slots.get(generic_slot(slot)) else { return BAD_CONTEXT };
        if p.buffer == 0 { continue; }
        let serial = names.row(names.find(BUFFER, c.group, p.buffer)).serial;
        let row = names.book.image(serial as u64, BUFFER_KEY);
        if row.device != 0 { return row.token as i32; }
    }
    0
}

impl Context {
    fn programmed(&self) -> bool {
        self.program.serial != 0 || self.bound_pipeline().is_some_and(|p|
            p.slots[0] | p.slots[1] | p.slots[2] != 0)
    }
}

// Evaluation changes only the vertex being assembled. In particular neither a list
// nor a later CURRENT_BIT pop can observe the mapped attributes as current state.
fn basis(n: i32, i: i32, t: f64) -> f64 {
    if i < 0 || i > n { return 0.0; }
    let mut b = 1.0;
    for k in 1..=i { b = b * (n - i + k) as f64 / k as f64; }
    let mut a = 1.0;
    let mut d = 1.0;
    for _ in 0..i { a *= t; }
    for _ in i..n { d *= 1.0 - t; }
    b * a * d
}

fn weight(n: i32, i: i32, t: f64, slope: bool) -> f64 {
    if !slope { return basis(n, i, t); }
    n as f64 * (basis(n - 1, i - 1, t) - basis(n - 1, i, t))
}

unsafe fn evaluated(c: &Context, target: u32, lane: u32, u: f64, v: f64, slope: u32) -> f64 {
    let dir = &*((c.root as usize * 4) as *const Directory);
    let k = target & 15;
    let lanes = map_lanes(target);
    if lane >= lanes { return (lane == 3 && slope == 0) as u32 as f64; }
    let Some(m) = dir.evaluators.iter().find(|m| m.owner == c.id && m.target == target)
    else {
        return (slope == 0 && (k <= 1 || (k == 2 && lane == 2)
            || ((k == 6 || k == 8) && lane == 3))) as u32 as f64;
    };
    let a = (u - m.domain[0]) / (m.domain[1] - m.domain[0]);
    let b = (v - m.domain[2]) / (m.domain[3] - m.domain[2]);
    let mut sum = 0.0;
    for i in 0..m.u {
        let x = weight(m.u as i32 - 1, i as i32, a, slope == 1);
        for j in 0..m.v {
            let y = weight(m.v as i32 - 1, j as i32, b, slope == 2);
            sum += x * y * m.values[(((i * m.v + j) * lanes + lane) & 255) as usize];
        }
    }
    sum
}

fn grid_value(s: &Server, axis: usize, i: i32) -> f64 {
    let n = s.segments[axis % 3];
    let a = s.grid[2 * (axis % 3)];
    let b = s.grid[2 * (axis % 3) + 1];
    if i == 0 { a } else if i == n { b } else { a + i as f64 * (b - a) / n as f64 }
}

impl Context {
    fn targets(&self, surface: bool) -> u32 {
        if surface { self.server.map2 } else { self.server.map1 }
    }

    unsafe fn valid_nets(&self, surface: bool) -> bool {
        let dir = &*((self.root as usize * 4) as *const Directory);
        for m in &dir.evaluators {
            if m.owner == self.id && (m.target >= 0xdb0) == surface
                && (map_lanes(m.target) == 0 || !(1..=8).contains(&m.u)
                    || !(1..=8).contains(&m.v) || (!surface && m.v != 1))
            {
                return false;
            }
        }
        true
    }

    unsafe fn emit_net(&mut self, surface: bool, u: f64, v: f64) {
        let mask = self.targets(surface);
        let base = if surface { 0xdb0 } else { 0xd90 };
        let pos = base + if mask & 256 != 0 { 8 } else { 7 };
        let x = evaluated(self, pos, 0, u, v, 0);
        let y = evaluated(self, pos, 1, u, v, 0);
        let z = evaluated(self, pos, 2, u, v, 0);
        let w = evaluated(self, pos, 3, u, v, 0);
        let ptr = (self.immediate.at + (HEADER + self.immediate.count * STRIDE) as u64) as *mut f32;
        self.immediate.emit(x, y, z, w);
        if mask & 1 != 0 {
            for i in 0..4 {
                write_unaligned(ptr.add(4 + i), evaluated(self, base, i as u32, u, v, 0) as f32);
            }
        }
        if surface && self.server.auto_normal != 0 {
            let du = evaluated(self, pos, 3, u, v, 1);
            let dv = evaluated(self, pos, 3, u, v, 2);
            let ax = evaluated(self, pos, 0, u, v, 1) * w - x * du;
            let ay = evaluated(self, pos, 1, u, v, 1) * w - y * du;
            let az = evaluated(self, pos, 2, u, v, 1) * w - z * du;
            let bx = evaluated(self, pos, 0, u, v, 2) * w - x * dv;
            let by = evaluated(self, pos, 1, u, v, 2) * w - y * dv;
            let bz = evaluated(self, pos, 2, u, v, 2) * w - z * dv;
            let nx = ay * bz - az * by;
            let ny = az * bx - ax * bz;
            let nz = ax * by - ay * bx;
            let n = norm3(nx, ny, nz);
            let d = if n == 0.0 { 1.0 } else { n };
            write_unaligned(ptr.add(12), (nx / d) as f32);
            write_unaligned(ptr.add(13), (ny / d) as f32);
            write_unaligned(ptr.add(14), (nz / d) as f32);
        } else if mask & 4 != 0 {
            for i in 0..3 {
                write_unaligned(ptr.add(12 + i),
                    evaluated(self, base + 2, i as u32, u, v, 0) as f32);
            }
        }
        if mask & 0x78 != 0 {
            let tex = base + 31 - (mask & 0x78).leading_zeros();
            for i in 0..4 {
                write_unaligned(ptr.add(16 + i), evaluated(self, tex, i as u32, u, v, 0) as f32);
            }
        }
    }

    unsafe fn eval(&mut self, dim: u32, point: u32, a: f64, b: f64) -> i32 {
        if self.core() { return self.fail(INVALID_OPERATION); }
        let surface = dim == 2;
        recorded!(self, eval, (dim, point, a, b), {
            if self.primitive != 0 && self.targets(surface) & 384 != 0 {
                if !self.valid_nets(surface) { return BAD_CONTEXT; }
                let status = self.next_vertex();
                if status < 0 { return status; }
                if self.phase == TRIAL {
                    self.immediate.count += 1;
                } else if point != 0 {
                    self.grid_vertex(surface, a as i32, b as i32);
                } else {
                    self.emit_net(surface, a, b);
                }
            }
            0
        })
    }

    unsafe fn grid_vertex(&mut self, surface: bool, i: i32, j: i32) {
        let u = grid_value(&self.server, surface as usize, i);
        let v = if surface { grid_value(&self.server, 2, j) } else { 0.0 };
        self.emit_net(surface, u, v);
    }

    unsafe fn mesh(&mut self, surface: bool, mode: u32, a: i32, b: i32, d: i32, e: i32) -> i32 {
        if !matches!(mode, 0x1b00 | 0x1b01) && !(surface && mode == 0x1b02) {
            return self.fail(INVALID_ENUM);
        }
        if !self.drawable() { return self.fail(0x506); }
        if !self.valid_nets(surface) { return BAD_CONTEXT; }
        let outer = self.phase == 0;
        if self.targets(surface) & 384 == 0 || b < a || e < d || (mode == 0x1b02 && e == d) {
            if outer { self.produced = 0; }
            return 0;
        }
        let n = (b as i64 - a as i64 + 1) as u64;
        let m = (e as i64 - d as i64 + 1) as u64;
        let points = mode == 0x1b00;
        let fill = mode == 0x1b02;
        if n > MAX_VERTICES as u64 || m > MAX_VERTICES as u64 || n * m > MAX_VERTICES as u64 {
            return BAD_OUTPUT;
        }
        let rows = if points { 1 } else if fill { m - 1 } else { m };
        let cols = if surface && mode == 0x1b01 { n } else { 0 };
        let primitive = if points { 0 } else if fill { 8 } else { 3 };
        let count = if points { n * m } else if fill { n * 2 } else { n };
        let row = immediateBytes(primitive, count as u32);
        let col = immediateBytes(3, m as u32);
        if row < 0 || (cols != 0 && col < 0) { return BAD_OUTPUT; }
        let bytes = rows * row as u64 + cols * col as u64;
        if bytes > i32::MAX as u64 { return BAD_OUTPUT; }
        let status = self.require_record(bytes as i32);
        if status != 0 { return status; }
        if outer { self.produced = 0; }
        if self.phase == TRIAL {
            self.produced += bytes as u32;
            self.immediate.at += bytes;
            self.immediate.room = self.immediate.room.saturating_sub(bytes as u32);
            return 0;
        }
        for r in 0..rows + cols {
            let column = r >= rows;
            let length = (if column { col } else { row }) as u32;
            let start = self.immediate.at;
            let left = self.immediate.room;
            if column {
                for j in d..=e { self.grid_vertex(true, a + (r - rows) as i32, j); }
            } else {
                let j = d + r as i32;
                let last = if points { e } else { j };
                for k in j..=last {
                    for i in a..=b {
                        self.grid_vertex(surface, i, k);
                        if fill { self.grid_vertex(true, i, k + 1); }
                    }
                }
            }
            self.immediate.finish(primitive, length);
            self.immediate.at = start + length as u64;
            self.immediate.room = left - length;
            self.produced += length;
        }
        if outer { self.immediate.clear(); }
        0
    }
}

listed!(glEvalMesh1(c, mode: u32, a: i32, b: i32), true, {
    c.mesh(false, mode, a, b, 0, 0)
});
listed!(glEvalMesh2(c, mode: u32, a: i32, b: i32, d: i32, e: i32), true, {
    c.mesh(true, mode, a, b, d, e)
});

macro_rules! eval_coords {
    ($one:ident, $two:ident, $one_v:ident, $two_v:ident, $ty:ty, $gl:expr, $point:expr) => {
        #[no_mangle]
        pub unsafe extern "C" fn $one(root: u32, id: u32, a: $ty) -> i32 {
            let Some(c) = open(root, id) else { return BAD_CONTEXT };
            c.eval(1, $point, a as f64, 0.0)
        }
        #[no_mangle]
        pub unsafe extern "C" fn $two(root: u32, id: u32, a: $ty, b: $ty) -> i32 {
            let Some(c) = open(root, id) else { return BAD_CONTEXT };
            c.eval(2, $point, a as f64, b as f64)
        }
        #[no_mangle]
        pub unsafe extern "C" fn $one_v(root: u32, id: u32, lo: u32, hi: u32, room: u32) -> i32 {
            let Some(c) = open(root, id) else { return BAD_CONTEXT };
            let at = address(lo, hi);
            if !guest_grant(c, at, room, size_of::<$ty>() as u64) { return BAD_OUTPUT; }
            c.eval(1, $point, component(at, $gl, false), 0.0)
        }
        #[no_mangle]
        pub unsafe extern "C" fn $two_v(root: u32, id: u32, lo: u32, hi: u32, room: u32) -> i32 {
            let Some(c) = open(root, id) else { return BAD_CONTEXT };
            let at = address(lo, hi);
            let step = size_of::<$ty>() as u64;
            if !guest_grant(c, at, room, 2 * step) { return BAD_OUTPUT; }
            c.eval(2, $point, component(at, $gl, false), component(at + step, $gl, false))
        }
    };
}

eval_coords!(glEvalCoord1f, glEvalCoord2f, glEvalCoord1fv, glEvalCoord2fv, f32, F32, 0);
eval_coords!(glEvalCoord1d, glEvalCoord2d, glEvalCoord1dv, glEvalCoord2dv, f64, F64, 0);
eval_coords!(glEvalPoint1, glEvalPoint2, evalPoint1v, evalPoint2v, i32, I32, 1);

// The process allocator owns the aligned guest block. A second grant on writeback
// must designate the very same mapping, even if a different context unmapped it.
#[repr(C)]
struct BufferMap {
    guest: u64,
    at: u64,
    offset: u32,
    length: u32,
    flags: u32,
    access: u32,
}

impl BufferMap {
    fn clear(&mut self) {
        self.guest = 0;
        self.at = 0;
        self.offset = 0;
        self.length = 0;
        self.flags = 0;
    }

    fn apart(&self) -> bool { self.flags != 0 && self.flags & 64 == 0 }
}

impl Names {
    fn apart(&self, owner: u64) -> bool {
        self.row(self.by_serial(BUFFER, owner as u32)).mapping.apart()
    }
}

unsafe fn check_pin(dir: &Directory, root: u32, c: Option<&Context>, store: &Image,
    serial: u32, m: &BufferMap, read: bool) -> i32
{
    if m.flags == 0 { return 0; }
    let extent = m.length.max(1);
    if serial == 0 || m.flags > 255 || m.flags & 3 == 0
        || m.flags & 1 != 0 && m.flags & 44 != 0 || m.flags & 18 == 16
        || m.access != 0x88b7 + (m.flags & 3)
        || !inside(m.offset, m.length, store.length)
        || m.guest & 63 != (m.offset & 63) as u64
        || !guest_range(dir.pointer_bytes(), m.guest, extent)
        || !available_except(dir, root, c, m.at, extent, false, serial)
    {
        return BAD_CONTEXT;
    }
    if read && m.flags & 66 == 66 && store.device == 0 {
        let base = root as u64 * 4 + directoryBytes() as u64;
        let src = base + store.offset as u64 + m.offset as u64;
        if !same_text(src, m.at, m.length) { return NEED_MAP; }
    }
    0
}

impl Context {
    unsafe fn store_id(&self, key: u32, named: bool) -> u64 {
        if !named { return self.buffer_id(key); }
        let names = self.catalog();
        let b = names.row(names.find(BUFFER, self.group, key));
        if b.target == 0 { 0 } else { b.serial as u64 }
    }

    // Validate the pin again before either comparing or updating guest memory.
    // A changed persistent map needs its own COW reservation before a draw.
    unsafe fn check_map(&self, owner: u64, read: bool) -> i32 {
        let names = self.catalog();
        let m = &names.row(names.by_serial(BUFFER, owner as u32)).mapping;
        if m.flags == 0 { return 0; }
        let store = names.book.image(owner, BUFFER_KEY);
        let dir = &*((self.root as usize * 4) as *const Directory);
        check_pin(dir, self.root, Some(self), store, owner as u32, m, read)
    }

    unsafe fn mirror_map(&self, owner: u64, offset: u32, size: u32) {
        let names = self.catalog();
        let m = &names.row(names.by_serial(BUFFER, owner as u32)).mapping;
        if m.flags & 64 == 0 { return; }
        let start = m.offset.max(offset);
        let end = (m.offset + m.length).min(offset + size);
        if end > start {
            let store = names.book.image(owner, BUFFER_KEY);
            let src = self.pixel_base() + store.offset as u64 + start as u64;
            duplicate(m.at + (start - m.offset) as u64, src, end - start);
        }
    }

    unsafe fn mirror_pack(&self, at: u64, bytes: u64) {
        if self.objects.buffers[2] != 0 {
            self.mirror_map(self.buffer_id(0x88eb), at as u32, bytes as u32);
        }
    }
}

const NEED_MAP: i32 = -19;

unsafe fn map_buffer(c: &mut Context, named: bool, key: u32, whole: bool,
    start: i32, size: i32, access: u32, guest: u64, at: u64, room: u32) -> i32
{
    if whole && !(0x88b8..=0x88ba).contains(&access) { return c.fail(INVALID_ENUM); }
    if !named && buffer_slot(key) == 15 { return c.fail(INVALID_ENUM); }
    let owner = c.store_id(key, named);
    if owner == 0 { return c.fail(INVALID_OPERATION); }
    let names = c.catalog();
    let slot = names.by_serial(BUFFER, owner as u32);
    let b = names.row(slot);
    let store = names.book.image(owner, BUFFER_KEY);
    let flags = if whole { access - 0x88b7 } else { access };
    let length = if whole { store.length } else { size as u32 };
    let offset = start as u32;
    if !inside(offset, length, store.length) || flags & !255 != 0 {
        return c.fail(INVALID_VALUE);
    }
    let allowed = if b.fixed == 0 { 3 } else { b.aux };
    if (!whole && length == 0) || b.mapping.flags != 0 || flags & 3 == 0
        || flags & 1 != 0 && flags & 44 != 0 || flags & 18 == 16 || flags & 195 & !allowed != 0
    {
        return c.fail(INVALID_OPERATION);
    }
    if length != 0 && flags & 12 == 0 && store.device != 0 { return NEED_PIXELS; }
    if guest == 0 && at == 0 && room == 0 { return NEED_MAP; }
    let extent = length.max(1);
    if guest & 63 != (offset & 63) as u64 || !guest_range(c.pointer_bytes(), guest, extent)
        || room != extent || !guest_grant(c, at, room, extent as u64) { return BAD_OUTPUT; }
    for other in names.rows.iter().take(names.high as usize + 1) {
        let map = &other.mapping;
        if other.kind == BUFFER && map.flags != 0
            && guest <= map.guest.saturating_add(map.length.saturating_sub(1) as u64)
            && map.guest <= guest + (extent - 1) as u64 { return BAD_OUTPUT; }
    }
    if length != 0 && flags & 12 == 0 {
        duplicate(at, c.pixel_base() + store.offset as u64 + offset as u64, length);
    }
    let map = &mut c.names().edit(slot).mapping;
    map.guest = guest;
    map.at = at;
    map.offset = offset;
    map.length = length;
    map.flags = flags;
    map.access = 0x88b7 + (flags & 3);
    1
}

unsafe fn map_finish(c: &mut Context, named: bool, key: u32, op: u32, start: i32, size: i32,
    guest: u64, at: u64, room: u32) -> i32
{
    if !named && buffer_slot(key) == 15 { return c.fail(INVALID_ENUM); }
    let owner = c.store_id(key, named);
    if owner == 0 { return c.fail(INVALID_OPERATION); }
    let names = c.catalog();
    let slot = names.by_serial(BUFFER, owner as u32);
    let m = &names.row(slot).mapping;
    let store = names.book.image(owner, BUFFER_KEY);
    if op == 1 && !inside(start as u32, size as u32, m.length) { return c.fail(INVALID_VALUE); }
    if m.flags == 0 || op == 1 && m.flags & 16 == 0 || op == 2 && m.flags & 64 == 0 {
        return c.fail(INVALID_OPERATION);
    }
    let status = c.check_map(owner, false);
    if status != 0 { return status; }
    if guest != m.guest || at != m.at || room != m.length.max(1) {
        return BAD_OUTPUT;
    }
    let length = if op == 1 { size as u32 } else { m.length };
    let x = m.offset + start as u32;
    if length != 0 && (op == 1 || op == 2 && m.flags & 2 != 0 || m.flags & 18 == 2) {
        if store.device != 0 { return NEED_PIXELS; }
        let src = c.pixel_base() + store.offset as u64 + x as u64;
        if op == 2 && same_text(src, at, length) { return 0; }
        let base = c.writable_buffer(owner);
        if base == 0 { return CAPACITY; }
        duplicate(base + x as u64, at + start as u64, length);
    }
    if op != 0 { return 0; }
    c.names().edit(slot).mapping.clear();
    1
}

macro_rules! mapped_calls {
    ($whole:ident, $range:ident, $flush:ident, $end:ident, $named:expr) => {
        pixels!($whole(c, key: u32, access: u32, a: u32, b: u32, lo: u32, hi: u32,
            room: u32), false, {
            map_buffer(c, $named, key, true, 0, 0, access, address(a,b), address(lo,hi), room)
        });
        pixels!($range(c, key: u32, offset: i32, size: i32, flags: u32, a: u32, b: u32,
            lo: u32, hi: u32, room: u32), false, {
            map_buffer(c, $named, key, false, offset, size, flags,
                address(a,b), address(lo,hi), room)
        });
        pixels!($flush(c, key: u32, offset: i32, size: i32, a: u32, b: u32,
            lo: u32, hi: u32, room: u32), false, {
            map_finish(c, $named, key, 1, offset, size, address(a,b), address(lo,hi), room)
        });
        pixels!($end(c, key: u32, a: u32, b: u32, lo: u32, hi: u32, room: u32), false, {
            map_finish(c, $named, key, 0, 0, 0, address(a,b), address(lo,hi), room)
        });
    };
}

mapped_calls!(glMapBufferARB, glMapBufferRange, glFlushMappedBufferRange, glUnmapBufferARB, false);
mapped_calls!(glMapNamedBuffer, glMapNamedBufferRange, glFlushMappedNamedBufferRange,
    glUnmapNamedBuffer, true);

pixels!(refreshBufferMap(c, key: u32, a: u32, b: u32, lo: u32, hi: u32, room: u32), false, {
    map_finish(c, true, key, 2, 0, 0, address(a,b), address(lo,hi), room)
});

// Discover the producer to refresh after a draw or another multi-store call
// returned NEED_MAP. The caller still owns each original translation.
pixels!(dirtyBuffer(c), false, {
    let names = c.catalog();
    for row in names.rows.iter().take(names.high as usize + 1) {
        if row.kind != BUFFER || row.owner != c.group || row.mapping.flags & 66 != 66 {
            continue;
        }
        let status = c.check_map(row.serial as u64, true);
        if status == NEED_MAP && row.name != 0 { return row.name as i32; }
        if status != 0 { return status; }
    }
    0
});

pixels!(glCopyNamedBufferSubData(c, from: u32, to: u32, x: u32, x_hi: u32,
    y: u32, y_hi: u32, size: u32), false, {
    let a = c.store_id(from, true);
    let b = c.store_id(to, true);
    if a == 0 || b == 0 { return c.fail(INVALID_OPERATION); }
    copy_stores(c, a, b, address(x, x_hi), address(y, y_hi), size)
});

unsafe fn clear_store(c: &mut Context, key: u32, named: bool, whole: bool, f: u32,
    start: u32, size: u32, format: u32, ty: u32, src: u64, room: u32) -> i32
{
    if !named && buffer_slot(key) == 15 { return c.fail(INVALID_ENUM); }
    let owner = c.store_id(key, named);
    if owner == 0 { return c.fail(INVALID_OPERATION); }
    if !buffer_format(f) { return c.fail(INVALID_ENUM); }
    let store = c.catalog().book.image(owner, BUFFER_KEY);
    let length = if whole { store.length } else { size };
    let element = pixel_width(model_format(f), buffer_type(f));
    if element == 0 { return BAD_CONTEXT; }
    if !inside(start, length, store.length) || start % element != 0 || length % element != 0 {
        return c.fail(INVALID_VALUE);
    }
    if c.catalog().apart(owner) { return c.fail(INVALID_OPERATION); }
    let error = transfer_error(f, format, ty, false);
    if error != 0 { return c.fail(if error == INVALID_ENUM { INVALID_VALUE } else { error }); }
    if (src == 0 && room != 0)
        || src != 0 && !guest_grant(c, src, room, pixel_width(format, ty) as u64)
    {
        return BAD_OUTPUT;
    }
    if length == 0 { return 0; }
    if store.device != 0 { return NEED_PIXELS; }
    let status = c.check_map(owner, true);
    if status != 0 { return status; }
    let base = c.writable_buffer(owner);
    if base == 0 { return CAPACITY; }
    let dst = base + start as u64;
    if src == 0 {
        write_bytes(dst as *mut u8, 0, length as usize);
    } else {
        encode(dst, model_format(f), buffer_type(f), false,
            decode(src, format, ty, 0, false, false), decode(src, format, ty, 1, false, false),
            decode(src, format, ty, 2, false, false), decode(src, format, ty, 3, false, false));
        let mut n = element;
        while n < length {
            let bytes = n.min(length - n);
            duplicate(dst + n as u64, dst, bytes);
            n += bytes;
        }
    }
    c.mirror_map(owner, start, length);
    0
}

macro_rules! clear_stores {
    ($all:ident, $range:ident, $named:expr) => {
        pixels!($all(c, key: u32, f: u32, format: u32, ty: u32,
            lo: u32, hi: u32, room: u32), false, {
            clear_store(c, key, $named, true, f, 0, 0, format, ty, address(lo,hi), room)
        });
        pixels!($range(c, key: u32, f: u32, offset: u32, size: u32, format: u32,
            ty: u32, lo: u32, hi: u32, room: u32), false, {
            clear_store(c, key, $named, false, f, offset, size, format, ty, address(lo,hi), room)
        });
    };
}

clear_stores!(glClearBufferData, glClearBufferSubData, false);
clear_stores!(glClearNamedBufferData, glClearNamedBufferSubData, true);

// Subroutine function indices may have holes. Resource indices instead count
// rows in interface order. A choice belongs to the context using the executable.
#[repr(C)]
struct StageChoices {
    executable: u32,
    values: [u8; 1024],
}

fn sub_uniform(class: u32) -> bool { (0x92ee..=0x92f3).contains(&class) }

unsafe fn compatible(at: u64, r: u64) -> u64 {
    at + get_word(r, 1) as u64 + get_word(r, 2) as u64
}

unsafe fn sub_entry(at: u64, class: u32, index: u32) -> u64 {
    if at == 0 { return 0; }
    for i in 0..get_word(at, 5) {
        let r = resource(at, i);
        if get_word(r, 0) == class && get_word(r, 5) == index { return r; }
    }
    0
}

impl Context {
    fn reset_choices(&mut self) {
        for s in &mut self.choices { s.executable = 0; }
    }

    fn running(&self, t: &ShaderTable, stage: u32) -> Option<usize> {
        let mut serial = self.program.serial;
        if serial == 0 {
            let pipeline = self.bound_pipeline()?;
            serial = match stage {
                1 => pipeline.slots[0], 16 => pipeline.slots[1], 8 => pipeline.slots[2],
                _ => 0,
            };
        }
        t.serial(self.group, serial)
    }

    unsafe fn copy_choices(&self, p: &ShaderObject, at: u64) {
        for i in 0..get_word(at, 5) {
            let r = resource(at, i);
            let class = get_word(r, 0);
            if !sub_uniform(class) { continue; }
            let s = &self.choices[(class - 0x92ee) as usize % 6];
            if s.executable == p.executable {
                put_word(r, 14, s.values[get_word(r, 5) as usize & 1023] as u32 + 1);
            }
        }
    }
}

macro_rules! sub_program {
    ($c:ident, $t:ident, $name:ident, $ty:ident) => {{
        if stage_bit($ty) == 0 { return $c.fail(INVALID_ENUM); }
        let p = object!($t, $c, $name, PROGRAM);
        if p.success != 0 { p.data() } else { 0u64 }
    }};
}

macro_rules! sub_names {
    ($lookup:ident, $get:ident, $base:expr) => {
        shader_call!($lookup(c, t, name: u32, ty: u32, lo: u32, hi: u32, n: u32, room: u32), {
            let at = sub_program!(c, t, name, ty);
            let class = $base + stage_bit(ty).trailing_zeros();
            let src = address(lo, hi);
            if !guest_grant(c, src, room, n as u64) { return BAD_OUTPUT; }
            if at == 0 { return 0; }
            for i in 0..get_word(at, 5) {
                let r = resource(at, i);
                if get_word(r, 0) == class && get_word(r, 2) == n
                    && same_text(src, at + get_word(r, 1) as u64, n)
                {
                    return get_word(r, 5) as i32 + 1;
                }
            }
            0
        });
        shader_call!($get(c, t, name: u32, ty: u32, index: u32, max: i32,
            lo: u32, hi: u32, room: u32), {
            let at = sub_program!(c, t, name, ty);
            let class = $base + stage_bit(ty).trailing_zeros();
            let r = if sub_uniform(class) { locate_row(at, class, index) }
                else { sub_entry(at, class, index) };
            if r == 0 { return c.fail(INVALID_VALUE); }
            string_result(c, at + get_word(r, 1) as u64, get_word(r, 2), max,
                address(lo, hi), room)
        });
    };
}

sub_names!(glGetSubroutineIndex, glGetActiveSubroutineName, 0x92e8);
sub_names!(glGetSubroutineUniformLocation, glGetActiveSubroutineUniformName, 0x92ee);

shader_call!(glGetProgramStageiv(c, t, name: u32, ty: u32, q: u32,
    lo: u32, hi: u32, room: u32), {
    let at = sub_program!(c, t, name, ty);
    let class = 0x92e8 + stage_bit(ty).trailing_zeros();
    let value = match q {
        0x8de5 => resource_stat(at, class, 0x92f5),
        0x8de6 => resource_stat(at, class + 6, 0x92f5),
        0x8e47 => resource_stat(at, class + 6, q),
        0x8e48 => resource_stat(at, class, 0x92f6),
        0x8e49 => resource_stat(at, class + 6, 0x92f6),
        _ => return c.fail(INVALID_ENUM),
    };
    single(c, INT, address(lo, hi), room, value as f64)
});

shader_call!(glGetActiveSubroutineUniformiv(c, t, name: u32, ty: u32, index: u32,
    q: u32, lo: u32, hi: u32, room: u32), {
    let at = sub_program!(c, t, name, ty);
    let r = locate_row(at, 0x92ee + stage_bit(ty).trailing_zeros(), index);
    if r == 0 { return c.fail(INVALID_VALUE); }
    let dst = address(lo, hi);
    let value = match q {
        0x8e4a => get_word(r, 13),
        0x8e4b => {
            let n = get_word(r, 13);
            if !name_span(c, dst, room, n, 4) { return BAD_OUTPUT; }
            if n != 0 { duplicate(dst, compatible(at, r), n * 4); }
            return n as i32;
        }
        0x8a38 => 1,
        0x8a39 => get_word(r, 2) + 1,
        _ => return c.fail(INVALID_ENUM),
    };
    single(c, INT, dst, room, value as f64)
});

shader_call!(glUniformSubroutinesuiv(c, t, ty: u32, count: u32, lo: u32, hi: u32, room: u32), {
    let bit = stage_bit(ty);
    if bit == 0 { return c.fail(INVALID_ENUM); }
    let Some(p) = c.running(t, bit).and_then(|i| t.objects.get(i))
        else { return c.fail(INVALID_OPERATION) };
    let at = p.data();
    let stage = bit.trailing_zeros();
    let class = 0x92ee + stage;
    if count != resource_stat(at, class, 0x8e47) { return c.fail(INVALID_VALUE); }
    let src = address(lo, hi);
    if !name_span(c, src, room, count, 4) { return BAD_OUTPUT; }
    for i in 0..count {
        if sub_entry(at, class - 6, get_word(src, i)) == 0 { return c.fail(INVALID_VALUE); }
    }
    for i in 0..get_word(at, 5) {
        let r = resource(at, i);
        if get_word(r, 0) != class { continue; }
        let choice = get_word(src, get_word(r, 5));
        if !(0..get_word(r, 13)).any(|k| get_word(compatible(at, r), k) == choice) {
            return c.fail(INVALID_OPERATION);
        }
    }
    let s = &mut c.choices[stage as usize % 6];
    s.executable = p.executable;
    for i in 0..count { s.values[i as usize & 1023] = get_word(src, i) as u8; }
    0
});

shader_call!(glGetUniformSubroutineuiv(c, t, ty: u32, index: u32, lo: u32, hi: u32, room: u32), {
    let bit = stage_bit(ty);
    if bit == 0 { return c.fail(INVALID_ENUM); }
    let Some(p) = c.running(t, bit).and_then(|i| t.objects.get(i))
        else { return c.fail(INVALID_OPERATION) };
    let at = p.data();
    let stage = bit.trailing_zeros();
    let class = 0x92ee + stage;
    if index >= resource_stat(at, class, 0x8e47) { return c.fail(INVALID_VALUE); }
    let s = &c.choices[stage as usize % 6];
    let r = sub_entry(at, class, index);
    let value = if s.executable == p.executable { s.values[index as usize & 1023] as u32 }
        else if r == 0 || get_word(r, 13) == 0 { 0 } else { get_word(compatible(at, r), 0) };
    single(c, INT, address(lo, hi), room, value as f64)
});

const NEED_COMPILER: i32 = -20;

impl Context {
    fn feedback_source(&self) -> u32 {
        if self.program.serial != 0 { return self.program.serial; }
        let Some(p) = self.bound_pipeline() else { return 0 };
        if p.slots[2] != 0 { p.slots[2] } else { p.slots[0] }
    }
}

call!(captureCount(c, name: u32, sequence: u32, vertices: u32), false, {
    let played = c.distribution().played;
    let Some(o) = c.feedback_objects.get_mut(name as usize) else { return STALE };
    if sequence == 0 || o.ended != sequence || o.vertices != NONE_INDEX { return STALE; }
    if vertices > i32::MAX as u32 { return BAD_OUTPUT; }
    if played < sequence { return -15; }
    o.vertices = vertices;
    0
});

call!(captureSequence(c, name: u32), false, {
    c.feedback_objects.get(name as usize).map_or(STALE, |o| o.ended as i32)
});

call!(drawTransformFeedback(c, mode: u32, name: u32, stream: u32, instances: i32,
    ml: u32, mh: u32, bytes: u32, lo: u32, hi: u32, room: u32), false, {
    if mode > 14 || c.core() && (7..=9).contains(&mode) { return c.fail(INVALID_ENUM); }
    if c.core() && c.objects.vao == 0 { return c.fail(INVALID_OPERATION); }
    let Some(o) = c.feedback_objects.get(name as usize) else { return c.fail(INVALID_VALUE) };
    if stream >= 4 || (name != 0 && o.made == 0) { return c.fail(INVALID_VALUE); }
    if o.ended == 0 { return c.fail(INVALID_OPERATION); }
    if instances < 0 { return c.fail(INVALID_VALUE); }
    let count = o.vertices;
    if stream != 0 || instances == 0 { return 0; }
    if count == NONE_INDEX { return -15; }
    record_graphics(c, DRAW_ARRAY, mode, 0, count, 0, 0, instances as u32,
        0, 0, 0, address(ml, mh), bytes, address(lo, hi), room)
});

unsafe fn dispatch_grid(c: &mut Context, t: &ShaderTable, indirect: bool, ptr: u64,
    x: u32, y: u32, z: u32, dst: u64, room: u32) -> i32
{
    if ptr & 3 != 0 || ptr > c.offset_limit() as u64 { return c.fail(INVALID_VALUE); }
    let Some(p) = c.running(t, 32).and_then(|i| t.objects.get(i))
        else { return c.fail(INVALID_OPERATION) };
    if get_word(p.data(), 4) != 32 { return c.fail(INVALID_OPERATION); }
    if indirect {
        let names = c.catalog();
        if !names.book.valid(c.capacity()) { return BAD_CONTEXT; }
        let owner = c.buffer_id(0x90ee);
        let row = names.book.image(owner, BUFFER_KEY);
        if owner == 0 || names.apart(owner) || ptr > row.length as u64
            || row.length - (ptr as u32) < 12
        {
            return c.fail(INVALID_OPERATION);
        }
        let status = c.check_map(owner, true);
        if status != 0 { return status; }
        let status = retainable(row);
        if status != 0 { return status; }
    } else {
        if x.max(y).max(z) > 65535 { return c.fail(INVALID_VALUE); }
        if x == 0 || y == 0 || z == 0 { return 0; }
    }
    record_graphics(c, 20 + indirect as u32, x, y, z, 0, ptr, 0, 0, 0, 0, 0, 0, dst, room)
}

shader_call!(glDispatchCompute(c, t, x: u32, y: u32, z: u32, lo: u32, hi: u32, room: u32), {
    dispatch_grid(c, t, false, 0, x, y, z, address(lo, hi), room)
});

shader_call!(glDispatchComputeIndirect(c, t, x: u32, y: u32, lo: u32, hi: u32, room: u32), {
    dispatch_grid(c, t, true, address(x, y), 0, 0, 0, address(lo, hi), room)
});

// A validation reply identifies the pipeline generation and all three executable
// generations. A rebind or relink while the compiler was running invalidates it.
impl Pipeline {
    fn executable(&self, t: &ShaderTable, group: u32, index: usize) -> u32 {
        t.serial(group, self.slots[index & 3]).and_then(|i| t.objects.get(i))
            .map_or(0, |p| p.executable)
    }
}

shader_call!(validationInput(c, t, name: u32, field: u32), {
    let Some(p) = c.pipelines.get(name.wrapping_sub(1) as usize) else { return STALE };
    if p.serial == 0 { return STALE; }
    match field {
        0 => p.serial as i32,
        1..=3 => p.executable(t, c.group, (field - 1) as usize) as i32,
        4..=6 => p.slots[(field - 4) as usize & 3] as i32,
        _ => BAD_OUTPUT,
    }
});

shader_call!(glValidateProgramPipeline(c, t, name: u32, serial: u32, vertex: u32,
    fragment: u32, geometry: u32, success: u32, lo: u32, hi: u32, n: u32, room: u32), {
    let Some(p) = c.pipelines.get(name.wrapping_sub(1) as usize)
        else { return c.fail(INVALID_OPERATION) };
    if p.serial == 0 { return c.fail(INVALID_OPERATION); }
    let empty = p.slots[0] | p.slots[1] | p.slots[2] == 0;
    if serial == 0 && !empty { return NEED_COMPILER; }
    if serial != 0 && (serial != p.serial || vertex != p.executable(t, c.group, 0)
        || fragment != p.executable(t, c.group, 1) || geometry != p.executable(t, c.group, 2))
    {
        return STALE;
    }
    if n > 2048 { return CAPACITY; }
    if success > 1 || !guest_grant(c, address(lo, hi), room, n as u64) { return BAD_OUTPUT; }
    let p = &mut c.pipelines[name.wrapping_sub(1) as usize & 15];
    let dst = p.log.as_mut_ptr() as u64;
    p.made = 1;
    p.validated = if empty { 0 } else { success };
    if !empty {
        if n > 0 { duplicate(dst, address(lo, hi), n); }
        p.log_size = n;
    }
    if p.validated == 0 && p.log_size == 0 {
        log_bytes!(dst, b"ERROR: t", 8);
        log_bytes!(dst + 8, b"he pipel", 8);
        log_bytes!(dst + 16, b"ine has ", 8);
        log_bytes!(dst + 24, b"no stage", 8);
        *((dst + 32) as *mut u8) = 10;
        p.log_size = 33;
    }
    0
});

call!(glGetProgramPipelineInfoLog(c, name: u32, max: i32, lo: u32, hi: u32, room: u32), false, {
    let Some(p) = c.pipelines.get(name.wrapping_sub(1) as usize)
        else { return c.fail(INVALID_OPERATION) };
    if p.serial == 0 { return c.fail(INVALID_OPERATION); }
    let src = p.log.as_ptr() as u64;
    let size = p.log_size;
    let n = string_result(c, src, size, max, address(lo, hi), room);
    if n >= 0 { c.pipelines[name.wrapping_sub(1) as usize & 15].made = 1; }
    n
});

#[no_mangle]
pub unsafe extern "C" fn waitPlayed(root: u32, sequence: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    if sequence > dir.distribution.issued { return STALE; }
    if sequence > dir.distribution.played { -15 } else { 0 }
}

// DC numbers may alias a drawable. Only the drawable carries the pixel format.
#[repr(C)]
struct Windows {
    dcs: [Dc; 256],
    surfaces: [Surface; 128],
    errors: [ThreadError; 256],
}

#[repr(C)]
struct Dc { dc: u32, key: u32 }

#[repr(C)]
struct Surface { key: u32, format: u32, width: i32, height: i32 }

#[repr(C)]
struct ThreadError { thread: u32, code: u32 }

impl Windows {
    fn surface(&self, dc: u32) -> Option<&Surface> {
        if dc == 0 { return None; }
        let key = self.dcs.iter().find(|d| d.dc == dc)?.key;
        self.surfaces.iter().find(|s| s.key == key && key != 0 && s.format <= 20
            && s.width >= 0 && s.height >= 0)
    }

    fn fail(&mut self, thread: u32, code: u32) -> i32 {
        if thread == 0 { return BAD_CONTEXT; }
        let Some(i) = self.errors.iter().position(|e| e.thread == thread)
            .or_else(|| self.errors.iter().position(|e| e.thread == 0)) else { return CAPACITY };
        self.errors[i & 255].thread = thread;
        self.errors[i & 255].code = code;
        0
    }
}

#[no_mangle]
pub unsafe extern "C" fn wglDrawable(root: u32, dc: u32, key: u32, w: i32, h: i32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    let win = &mut dir.windows;
    if dc == 0 || w < 0 || h < 0 { return BAD_OUTPUT; }
    let old = win.dcs.iter().position(|d| d.dc == dc);
    if key == 0 {
        if let Some(i) = old { win.dcs[i & 255].dc = 0; }
        return 0;
    }
    let Some(i) = old.or_else(|| win.dcs.iter().position(|d| d.dc == 0)) else { return CAPACITY };
    let Some(j) = win.surfaces.iter().position(|s| s.key == key)
        .or_else(|| win.surfaces.iter().position(|s| s.key == 0)) else { return CAPACITY };
    win.dcs[i & 255].dc = dc;
    win.dcs[i & 255].key = key;
    let s = &mut win.surfaces[j & 127];
    s.key = key;
    s.width = w;
    s.height = h;
    0
}

#[no_mangle]
pub unsafe extern "C" fn wglForget(root: u32, key: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    if key == 0 { return BAD_OUTPUT; }
    let win = &mut dir.windows;
    for dc in &mut win.dcs {
        if dc.key == key { dc.dc = 0; }
    }
    for s in &mut win.surfaces {
        if s.key == key { write_bytes(s, 0, 1); }
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn wglLastError(root: u32, thread: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    if thread == 0 { return BAD_CONTEXT; }
    dir.windows.errors.iter().find(|e| e.thread == thread).map_or(0, |e| e.code as i32)
}

#[no_mangle]
pub unsafe extern "C" fn wglSetPixelFormat(root: u32, thread: u32, dc: u32, index: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    if thread == 0 { return BAD_CONTEXT; }
    let win = &mut dir.windows;
    let Some(s) = win.surface(dc) else { return win.fail(thread, 6) };
    if !(1..=20).contains(&index) || s.format != 0 && s.format != index {
        return win.fail(thread, 2000);
    }
    let key = s.key;
    let Some(s) = win.surfaces.iter_mut().find(|v| v.key == key) else { return BAD_CONTEXT };
    s.format = index;
    1
}

#[no_mangle]
pub unsafe extern "C" fn wglGetPixelFormat(root: u32, thread: u32, dc: u32) -> i32 {
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    if thread == 0 { return BAD_CONTEXT; }
    let win = &mut dir.windows;
    let format = win.surface(dc).map_or(0, |s| s.format);
    if format == 0 { win.fail(thread, 2000) } else { format as i32 }
}

#[no_mangle]
pub unsafe extern "C" fn wglSelect(root: u32, thread: u32, id: u32, draw: u32, read: u32,
    flushed: u32) -> i32
{
    let old = current_id(root, thread);
    if old == u32::MAX { return BAD_CONTEXT; }
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    let win = &mut dir.windows;
    let mut width = 0;
    let mut height = 0;
    let mut format = 0;
    if id == 0 {
        if old == 0 && win.surface(draw).is_none() { return win.fail(thread, 6); }
    } else {
        let Some(c) = open(root, id) else { return win.fail(thread, 6) };
        let Some(a) = win.surface(draw) else { return win.fail(thread, 6) };
        let Some(b) = win.surface(read) else { return win.fail(thread, 6) };
        if a.format == 0 || a.format != b.format || c.pixel_format != a.format {
            return win.fail(thread, 2000);
        }
        if c.thread != 0 && c.thread != thread { return win.fail(thread, 170); }
        width = a.width;
        height = a.height;
        format = a.format;
    }
    if old != 0 && old != id {
        let Some(c) = open(root, old) else { return BAD_CONTEXT };
        if c.objects.device != 0 {
            if flushed == 0 { return -15; }
            if flushed != old { return STALE; }
        }
    }
    let depth = match format % 5 { 1 => 0, 2 => 16, 0 => 32, _ => 24 };
    let double = (6..=10).contains(&format) as u32;
    let answer = contextSwitch(root, thread, id, draw, read, format, format,
        width, height, double, depth);
    if answer == 0 { 1 } else { answer }
}

#[no_mangle]
pub unsafe extern "C" fn selectedDrawable(root: u32, id: u32, read: u32, field: u32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    if read > 1 { return BAD_OUTPUT; }
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    let dc = if read == 0 { c.draw_dc } else { c.read_dc };
    let Some(s) = dir.windows.surface(dc) else { return STALE };
    match field {
        0 => s.key as i32, 1 => s.width, 2 => s.height, 3 => s.format as i32,
        _ => BAD_OUTPUT,
    }
}

#[no_mangle]
pub unsafe extern "C" fn putError(root: u32, id: u32, code: u32, cause: u32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    c.error = code;
    c.cause = cause;
    0
}

#[no_mangle]
pub unsafe extern "C" fn errorCause(root: u32, id: u32, field: u32) -> i32 {
    let Some(c) = open(root, id) else { return BAD_CONTEXT };
    match field { 0 => c.error as i32, 1 => c.cause as i32, _ => BAD_OUTPUT }
}

#[repr(C)]
struct Message {
    source: u32,
    kind: u32,
    id: u32,
    severity: u32,
    length: u32,
    text: [u8; 1024],
}

#[repr(C)]
struct DebugRule {
    source: u32,
    kind: u32,
    severity: u32,
    id: u32,
    specific: u32,
    enabled: u32,
}

#[repr(C)]
struct DebugState {
    owner: u32,
    log: [Message; 64],
    groups: [Message; 64],
    saved: [u32; 64],
    rules: [DebugRule; 256],
}

#[repr(C)]
struct Label {
    kind: u32,
    context: u32,
    key: u32,
    length: u32,
    text: [u8; 256],
}

impl Context {
    unsafe fn debug_slot(&self) -> usize {
        let dir = &*((self.root as usize * 4) as *const Directory);
        dir.debug.iter().position(|v| v.owner == self.id)
            .or_else(|| dir.debug.iter().position(|v| v.owner == 0)).unwrap_or(4)
    }

    unsafe fn next_message(&self) -> u32 {
        if self.debug_count == 0 { return 0; }
        let dir = &*((self.root as usize * 4) as *const Directory);
        let state = &dir.debug[self.debug_slot() & 3];
        state.log[self.debug_head as usize & 63].length.min(1023) + 1
    }
}

fn debug_type(kind: u32) -> bool { matches!(kind, 0x824c..=0x8251 | 0x8268..=0x826a) }
fn severity(value: u32) -> bool { matches!(value, 0x9146..=0x9148 | 0x826b) }

call!(glDebugMessageCallback(c, a: u32, b: u32, x: u32, y: u32), false, {
    if address(a,b) > c.pointer_limit() || address(x,y) > c.pointer_limit() { return BAD_OUTPUT; }
    c.callback = address(a,b);
    c.parameter = address(x,y);
    0
});

call!(glDebugMessageControl(c, source: u32, kind: u32, level: u32, count: i32,
    lo: u32, hi: u32, room: u32, enabled: u32), false, {
    if !matches!(source, 0x1100 | 0x8246..=0x824b) || kind != 0x1100 && !debug_type(kind)
        || level != 0x1100 && !severity(level) { return c.fail(INVALID_ENUM); }
    if count < 0 { return c.fail(INVALID_VALUE); }
    if count != 0 && (source == 0x1100 || kind == 0x1100 || level != 0x1100) {
        return c.fail(INVALID_OPERATION);
    }
    let at = address(lo, hi);
    if !name_span(c, at, room, count as u32, 4) { return BAD_OUTPUT; }
    let slot = c.debug_slot();
    let n = count.max(1) as u32;
    if slot == 4 || n > 256 - c.debug_rules { return CAPACITY; }
    let d = &mut (*((c.root as usize * 4) as *mut Directory)).debug[slot & 3];
    d.owner = c.id;
    for i in 0..n {
        let rule = &mut d.rules[(c.debug_rules + i) as usize & 255];
        rule.source = source;
        rule.kind = kind;
        rule.severity = level;
        rule.specific = (count != 0) as u32;
        rule.id = if count == 0 { 0 } else { get_word(at, i) };
        rule.enabled = (enabled as u8 != 0) as u32;
    }
    c.debug_rules += n;
    0
});

unsafe fn message_into(dst: u64, source: u32, kind: u32, id: u32, level: u32,
    src: u64, n: u32, text: bool)
{
    put_word(dst, 0, source);
    put_word(dst, 1, kind);
    put_word(dst, 2, id);
    put_word(dst, 3, level);
    put_word(dst, 4, n + 1);
    if text {
        if n != 0 { duplicate(dst + 20, src, n); }
        *((dst + 20 + n as u64) as *mut u8) = 0;
    }
}

// Callback deliveries are handed to the host in the caller's grant. An absent
// grant stops before even the group's stack or filter position has changed.
unsafe fn debug_message(c: &mut Context, op: u32, mut source: u32, kind: u32, mut id: u32,
    level: u32, mut src: u64, mut n: u32, bytes: u32, dst: u64, room: u32) -> i32
{
    if op != 2 {
        if !matches!(source, 0x8249 | 0x824a) || !debug_type(kind) || !severity(level) {
            return c.fail(INVALID_ENUM);
        }
        if n >= 1024 { return c.fail(INVALID_VALUE); }
        if !guest_grant(c, src, bytes, n as u64) { return BAD_OUTPUT; }
        if op == 1 && c.debug_depth == 63 { return c.fail(OVERFLOW); }
    } else if c.debug_depth == 0 { return c.fail(UNDERFLOW); }
    let slot = c.debug_slot();
    if slot == 4 { return CAPACITY; }
    let d = &mut (*((c.root as usize * 4) as *mut Directory)).debug[slot & 3];
    let depth = c.debug_depth as usize;
    let mut rules = c.debug_rules;
    if op == 2 {
        let m = &d.groups[depth & 63];
        source = m.source;
        id = m.id;
        n = m.length;
        src = m.text.as_ptr() as u64;
        rules = d.saved[depth & 63];
        if n >= 1024 || rules > c.debug_rules { return BAD_CONTEXT; }
    }
    let mut enabled = level != 0x9148;
    for rule in d.rules.iter().take(rules as usize) {
        if (rule.source == 0x1100 || source == rule.source)
            && (rule.kind == 0x1100 || kind == rule.kind)
            && (rule.severity == 0x1100 || level == rule.severity)
            && (rule.specific == 0 || rule.id == id) { enabled = rule.enabled != 0; }
    }
    let send = enabled && c.server.debug_output != 0;
    let mut result = 0;
    if send && c.callback != 0 {
        if dst == 0 && room == 0 { return -21; }
        if !guest_grant(c, dst, room, 37 + n as u64) || intersect(src, n, dst, 37 + n) {
            return BAD_OUTPUT;
        }
        write_unaligned(dst as *mut u64, c.callback);
        write_unaligned((dst + 8) as *mut u64, c.parameter);
        message_into(dst + 16, source, kind, id, level, src, n, true);
        result = 37 + n as i32;
    } else if send && c.debug_count < 64 {
        d.owner = c.id;
        let m = &mut d.log[(c.debug_head + c.debug_count) as usize & 63];
        m.source = source;
        m.kind = kind;
        m.id = id;
        m.severity = level;
        m.length = n;
        if n != 0 { duplicate(m.text.as_mut_ptr() as u64, src, n); }
        c.debug_count += 1;
    }
    if op == 1 {
        d.owner = c.id;
        c.debug_depth += 1;
        d.saved[c.debug_depth as usize & 63] = rules;
        let m = &mut d.groups[c.debug_depth as usize & 63];
        m.source = source;
        m.id = id;
        m.length = n;
        if n != 0 { duplicate(m.text.as_mut_ptr() as u64, src, n); }
    } else if op == 2 {
        c.debug_depth -= 1;
        c.debug_rules = rules;
    }
    result
}

call!(glDebugMessageInsert(c, source: u32, kind: u32, id: u32, level: u32,
    x: u32, y: u32, length: u32, bytes: u32, lo: u32, hi: u32, room: u32), false, {
    debug_message(c, 0, source, kind, id, level, address(x,y), length, bytes, address(lo,hi), room)
});
call!(glPushDebugGroup(c, source: u32, id: u32, x: u32, y: u32, length: u32,
    bytes: u32, lo: u32, hi: u32, room: u32), false, {
    debug_message(c, 1, source, 0x8269, id, 0x826b, address(x, y), length, bytes,
        address(lo, hi), room)
});
call!(glPopDebugGroup(c, lo: u32, hi: u32, room: u32), false, {
    debug_message(c, 2, 0, 0x826a, 0, 0x826b, 0, 0, 0, address(lo,hi), room)
});

call!(glGetDebugMessageLog(c, count: u32, max: i32, lo: u32, hi: u32, room: u32), false, {
    if max < -1 { return c.fail(INVALID_VALUE); }
    if c.debug_count == 0 { return 0; }
    let d = &(*((c.root as usize * 4) as *const Directory)).debug[c.debug_slot() & 3];
    let mut total = 0;
    let mut taken = 0;
    let mut left = max;
    for i in 0..count.min(c.debug_count) {
        let n = d.log[(c.debug_head + i) as usize & 63].length;
        if n >= 1024 { return BAD_CONTEXT; }
        if left >= 0 {
            if left <= n as i32 { break; }
            left -= n as i32 + 1;
            total += n + 1;
        }
        total += 20;
        taken += 1;
    }
    let mut dst = address(lo, hi);
    if !guest_grant(c, dst, room, total as u64) { return BAD_OUTPUT; }
    for _ in 0..taken {
        let m = &d.log[c.debug_head as usize & 63];
        message_into(dst, m.source, m.kind, m.id, m.severity, m.text.as_ptr() as u64,
            m.length, max >= 0);
        dst += 20 + if max < 0 { 0 } else { m.length as u64 + 1 };
        c.debug_head = (c.debug_head + 1) & 63;
        c.debug_count -= 1;
    }
    taken
});

unsafe fn label(c: &mut Context, t: &ShaderTable, kind: u32, name: u32, get: bool,
    max: i32, at: u64, room: u32) -> i32
{
    let names = c.catalog();
    let object = match kind {
        0x82e0 => BUFFER, 0x1702 => TEX, 0x8d40 => FBO, 0x8d41 => RBO,
        0x82e3 => QUERY, 0x82e6 => SAMPLER, 0x8074 => VAO, 0x9116 => SYNC,
        0x82e1 | 0x82e2 | 0x82e4 | 0x8e22 => 0,
        _ => return c.fail(if get { INVALID_VALUE } else { INVALID_ENUM }),
    };
    let mut context = c.id;
    let mut key = name;
    let valid = if object != 0 {
        let o = names.row(names.find(object, c.owner(object), name));
        if matches!(object, BUFFER | TEX | FBO) {
            key = o.serial;
            context = 0;
        }
        o.target != 0
    } else if kind == 0x8e22 {
        c.feedback_objects.get(name as usize).is_some_and(|o| o.made != 0)
    } else if kind == 0x82e1 || kind == 0x82e2 {
        t.named(c.group, name).and_then(|i| t.objects.get(i))
            .is_some_and(|p| (p.stage == 0) == (kind == 0x82e2))
    } else { false };
    if !valid || max < 0 || !get && max >= 256 { return c.fail(INVALID_VALUE); }
    let dir = (c.root as usize * 4) as *mut Directory;
    let rows = &mut (*dir).labels;
    let old = rows.iter().position(|v| v.context == context && v.kind == kind && v.key == key);
    if get {
        let v = &rows[old.unwrap_or(0) & 255];
        let n = if old.is_none() { 0 } else { v.length };
        if n >= 256 { return BAD_CONTEXT; }
        return string_result(c, v.text.as_ptr() as u64, n, max, at, room);
    }
    if !guest_grant(c, at, room, max as u64) { return BAD_OUTPUT; }
    if max == 0 {
        if let Some(i) = old { rows[i & 255].kind = 0; }
        return 0;
    }
    let Some(i) = old.or_else(|| rows.iter().position(|v| v.kind == 0
        || v.context == 0 && !names.rows.iter().take(names.high as usize + 1)
            .any(|o| o.kind != 0 && o.serial == v.key && o.name != 0)))
        else { return CAPACITY };
    let v = &mut rows[i & 255];
    v.kind = kind;
    v.key = key;
    v.context = context;
    v.length = max as u32;
    duplicate(v.text.as_mut_ptr() as u64, at, max as u32);
    0
}

shader_call!(glObjectLabel(c, t, kind: u32, name: u32, lo: u32, hi: u32, n: i32, room: u32), {
    label(c, t, kind, name, false, n, address(lo,hi), room)
});
shader_call!(glGetObjectLabel(c, t, kind: u32, name: u32, max: i32,
    lo: u32, hi: u32, room: u32), {
    label(c, t, kind, name, true, max, address(lo,hi), room)
});

// The parser owns SPIR-V validation and translation. Its ticket covers every
// named shader, including deletion and reuse during a binary upload.
shader_call!(glShaderBinary(c, t, count: i32, a: u32, b: u32, bytes: u32, format: u32,
    lo: u32, hi: u32, length: i32, room: u32, ticket: u32, accepted: u32), {
    if length < 0 || count < 0 { return c.fail(INVALID_VALUE); }
    if format != 0x9551 { return c.fail(INVALID_ENUM); }
    let names = address(a,b);
    let at = address(lo,hi);
    let n = count as u32;
    let length = length as u32;
    if !name_span(c, names, bytes, n, 4) || !guest_grant(c, at, room, length as u64)
        || intersect(names, n * 4, at, length) || accepted > 1 { return BAD_OUTPUT; }
    if length > MAX_LINK as u32 || t.issued >= i32::MAX as u32 - 1 { return CAPACITY; }
    if ticket != 0 && ticket != t.issued + 1 { return STALE; }
    let mut mask = 0u64;
    for k in 0..n {
        let Some(i) = t.lookup(c, get_word(names,k), SHADER) else { return 0 };
        mask |= 1u64 << (i & 63);
    }
    if ticket == 0 { return NEED_COMPILER; }
    if accepted == 0 || length < 20 || length & 3 != 0 || get_word(at, 0) != 0x07230203 {
        return c.fail(INVALID_VALUE);
    }
    let next = t.next();
    for i in 0..GLSL_OBJECTS {
        if mask & (1u64 << (i & 63)) == 0 { continue; }
        let s = &mut t.objects[i];
        let serial = s.serial;
        s.revision = next;
        s.success = 0;
        s.binary = 1;
        s.version = 0;
        s.executable = 0;
        s.log_size = 0;
        s.strings = 1;
        s.lengths[0] = length;
        s.length = length;
        duplicate(s.bytes.as_mut_ptr() as u64, at, length);
        for p in &mut t.objects {
            if p.group == c.group && p.holds(serial) { p.revision = next; }
        }
    }
    0
});

shader_call!(glSpecializeShader(c, t, name: u32, el: u32, eh: u32, n: u32, er: u32,
    count: u32, il: u32, ih: u32, ir: u32, vl: u32, vh: u32, vr: u32, revision: u32,
    error: u32, artifact: u32, lo: u32, hi: u32, length: u32, room: u32), {
    let s = object!(t, c, name, SHADER);
    if revision != 0 && s.revision != revision { return STALE; }
    if s.binary == 0 || s.success != 0 { return c.fail(INVALID_OPERATION); }
    let entry = address(el,eh);
    let ids = address(il,ih);
    let values = address(vl,vh);
    let log = address(lo,hi);
    if !guest_grant(c, entry, er, n as u64) || !name_span(c, ids, ir, count, 4)
        || !name_span(c, values, vr, count, 4) || !guest_grant(c, log, room, length as u64)
        || intersect(entry, n, ids, count * 4) || intersect(entry, n, values, count * 4)
        || intersect(ids, count * 4, values, count * 4) || intersect(entry, n, log, length)
        || intersect(ids, count * 4, log, length) || intersect(values, count * 4, log, length)
    {
        return BAD_OUTPUT;
    }
    if revision == 0 { return NEED_COMPILER; }
    if !matches!(error, 0 | INVALID_VALUE | INVALID_OPERATION) { return BAD_OUTPUT; }
    if error != 0 { return c.fail(error); }
    compile_result(c, t, name, revision, artifact, lo, hi, length, room, true)
});

// Named operations use the same serial and COW path without borrowing a binding.
pixels!(glNamedBufferData(c, name: u32, size: i32, lo: u32, hi: u32, room: u32,
    usage: u32), false, {
    if !matches!(usage, 0x88e0..=0x88e2 | 0x88e4..=0x88e6 | 0x88e8..=0x88ea) {
        return c.fail(INVALID_ENUM);
    }
    if size < 0 { return c.fail(INVALID_VALUE); }
    let owner = c.store_id(name, true);
    define_store(c, owner, size as u32, address(lo, hi), room, usage, false, 0x103)
});

pixels!(glNamedBufferStorage(c, name: u32, size: i32, lo: u32, hi: u32, room: u32,
    flags: u32), false, {
    if size <= 0 || flags & !0x3c3 != 0 || (flags & 64 != 0 && flags & 3 == 0)
        || (flags & 128 != 0 && flags & 64 == 0) { return c.fail(INVALID_VALUE); }
    let owner = c.store_id(name, true);
    define_store(c, owner, size as u32, address(lo, hi), room, 0x88e8, true, flags)
});

pixels!(glNamedBufferSubData(c, name: u32, x: u32, y: u32, size: u32,
    lo: u32, hi: u32, room: u32), false, {
    let owner = c.store_id(name, true);
    update_store(c, owner, address(x,y), size, address(lo,hi), room, false)
});

pixels!(glGetNamedBufferSubData(c, name: u32, x: u32, y: u32, size: u32,
    lo: u32, hi: u32, room: u32), false, {
    let owner = c.store_id(name, true);
    update_store(c, owner, address(x,y), size, address(lo,hi), room, true)
});

#[repr(C)]
struct Assembly {
    target: u32,
    group: u32,
    context: u32,
    serial: u32,
    artifact: u32,
    length: u32,
    counts: [u32; 7],
    local: [f32; 1024],
    text: [u8; 8192],
}

fn assembly_slot(target: u32) -> usize { (target == 0x8804) as usize }

impl Context {
    unsafe fn assembly_serial(&self, target: u32) -> u32 {
        let name = self.server.assembly[assembly_slot(target)];
        let names = self.catalog();
        names.row(names.find(ASSEMBLY, self.group, name)).serial
    }

    unsafe fn assembly_program<'a>(&self, target: u32, make: bool) -> Option<&'a mut Assembly> {
        let serial = self.assembly_serial(target);
        let context = if serial == 0 { self.id } else { 0 };
        let dir = (self.root as usize * 4) as *mut Directory;
        let mut free = None;
        for p in &mut (*dir).assembly {
            if p.target == target && p.serial == serial && p.context == context {
                return Some(p);
            }
            if p.target == 0 { free = Some(p); }
        }
        if !make { return None; }
        let p = free?;
        write_bytes(p, 0, 1);
        p.target = target;
        p.serial = serial;
        p.context = context;
        p.group = self.group;
        Some(p)
    }
}

objects!(ASSEMBLY, glGenProgramsARB, glDeleteProgramsARB, glIsProgramARB, 0);

call!(glBindProgramARB(c, target: u32, name: u32), false, {
    if !matches!(target, 0x8620 | 0x8804) { return c.fail(INVALID_ENUM); }
    let slot = realize(c, ASSEMBLY, name, target, true);
    if slot <= 0 && name != 0 { return slot; }
    c.server.assembly[assembly_slot(target)] = name;
    0
});

unsafe fn assembly_parameter(c: &mut Context, local: bool, target: u32, index: u32,
    x: f64, y: f64, z: f64, w: f64) -> i32
{
    if !matches!(target, 0x8620 | 0x8804) { return c.fail(INVALID_ENUM); }
    if index >= (if local { 256 } else { 96 }) { return c.fail(INVALID_VALUE); }
    if local && c.phase == TRIAL {
        if c.assembly_program(target, false).is_some() { return 0; }
        let dir = (c.root as usize * 4) as *mut Directory;
        let free = (*dir).assembly.iter().filter(|p| p.target == 0).count();
        let key = address(c.assembly_serial(target), target);
        for id in (*dir).trial_assembly.iter_mut().take(free) {
            if *id == key || *id == 0 { *id = key; return 0; }
        }
        return CAPACITY;
    }
    let file = if local {
        let Some(p) = c.assembly_program(target, true) else { return CAPACITY };
        p.local.as_mut_ptr()
    } else { c.env_values[assembly_slot(target)].as_mut_ptr() };
    let slot = file.add(index as usize * 4);
    *slot = x as f32;
    *slot.add(1) = y as f32;
    *slot.add(2) = z as f32;
    *slot.add(3) = w as f32;
    0
}

listed!(glProgramEnvParameter4fARB(c, target: u32, index: u32,
    x: f64, y: f64, z: f64, w: f64), false, {
    assembly_parameter(c, false, target, index, x, y, z, w)
});
listed!(glProgramLocalParameter4fARB(c, target: u32, index: u32,
    x: f64, y: f64, z: f64, w: f64), false, {
    assembly_parameter(c, true, target, index, x, y, z, w)
});

macro_rules! assembly_vector {
    ($entry:ident, $set:ident, $ty:expr, $size:expr) => {
        call!($entry(c, target: u32, index: u32, lo: u32, hi: u32, room: u32), false, {
            let at = address(lo,hi);
            if !guest_grant(c, at, room, 4 * $size) { return BAD_OUTPUT; }
            Context::$set(c, target, index, component(at, $ty, false),
                component(at + $size, $ty, false), component(at + 2 * $size, $ty, false),
                component(at + 3 * $size, $ty, false))
        });
    };
}

macro_rules! assembly_inputs {
    ($set:ident, $double:ident, $fv:ident, $dv:ident) => {
        call!($double(c, target: u32, index: u32, x: f64, y: f64, z: f64, w: f64), false, {
            Context::$set(c, target, index, x, y, z, w)
        });
        assembly_vector!($fv, $set, F32, 4);
        assembly_vector!($dv, $set, F64, 8);
    };
}

assembly_inputs!(glProgramEnvParameter4fARB, glProgramEnvParameter4dARB,
    glProgramEnvParameter4fvARB, glProgramEnvParameter4dvARB);
assembly_inputs!(glProgramLocalParameter4fARB, glProgramLocalParameter4dARB,
    glProgramLocalParameter4fvARB, glProgramLocalParameter4dvARB);

macro_rules! assembly_get {
    ($name:ident, $local:expr, $wide:expr) => {
        call!($name(c, target: u32, index: u32, lo: u32, hi: u32, room: u32), false, {
            if !matches!(target, 0x8620 | 0x8804) { return c.fail(INVALID_ENUM); }
            if index >= (if $local { 256 } else { 96 }) { return c.fail(INVALID_VALUE); }
            let at = address(lo, hi);
            let bytes = if $wide { 32 } else { 16 };
            if !guest_grant(c, at, room, bytes) { return BAD_OUTPUT; }
            let file = if $local {
                let Some(p) = c.assembly_program(target, false) else {
                    write_bytes(at as *mut u8, 0, bytes as usize);
                    return 4;
                };
                p.local.as_ptr()
            } else { c.env_values[assembly_slot(target)].as_ptr() };
            let src = file.add(index as usize * 4);
            if $wide {
                for i in 0..4 {
                    write_unaligned((at as *mut f64).add(i), *src.add(i) as f64);
                }
            } else {
                duplicate(at, src as u64, 16);
            }
            4
        });
    };
}

assembly_get!(glGetProgramEnvParameterfvARB, false, false);
assembly_get!(glGetProgramLocalParameterfvARB, true, false);
assembly_get!(glGetProgramEnvParameterdvARB, false, true);
assembly_get!(glGetProgramLocalParameterdvARB, true, true);

fn assembly_limit(k: u32, target: u32) -> u32 {
    if k == 1 { 32 } else if k == 2 { 256 } else if k == 3 { 16 }
    else if k == 4 { (target == 0x8620) as u32 } else { 512 }
}

call!(assemblyInput(c, target: u32, field: u32), false, {
    if !matches!(target, 0x8620 | 0x8804) { return BAD_OUTPUT; }
    let dir = (c.root as usize * 4) as *const Directory;
    match field {
        0 if (*dir).assembly_ticket < i32::MAX as u32 => (*dir).assembly_ticket as i32 + 1,
        0 => CAPACITY,
        1 => c.assembly_serial(target) as i32,
        _ => BAD_OUTPUT,
    }
});

// A successful reply carries the seven parser counts. A rejected load changes
// only the error and diagnostics, never the program or its local parameters.
call!(glProgramStringARB(c, target: u32, format: u32, lo: u32, hi: u32, length: i32,
    room: u32, ticket: u32, serial: u32, artifact: u32, position: u32,
    a: u32, b: u32, n: u32), false, {
    if !matches!(target, 0x8620 | 0x8804) || format != 0x8875 { return c.fail(INVALID_ENUM); }
    if length < 0 { return c.fail(INVALID_VALUE); }
    if length > 8192 { return CAPACITY; }
    let length = length as u32;
    let src = address(lo, hi);
    if !guest_grant(c, src, room, length as u64) { return BAD_OUTPUT; }
    let dir = (c.root as usize * 4) as *mut Directory;
    if (*dir).assembly_ticket >= i32::MAX as u32 { return CAPACITY; }
    if ticket == 0 { return NEED_COMPILER; }
    if ticket != (*dir).assembly_ticket + 1 || serial != c.assembly_serial(target) {
        return STALE;
    }
    let reply = address(a,b);
    if !guest_grant(c, reply, n, n as u64) || intersect(src, length, reply, n) {
        return BAD_OUTPUT;
    }
    if artifact == 0 {
        if n > 1024 { return CAPACITY; }
        if n != 0 { duplicate(c.error_text.as_mut_ptr() as u64, reply, n); }
        c.error_length = n;
        c.assembly_error = position.min(length) + 1;
        (*dir).assembly_ticket = ticket;
        return c.fail(INVALID_OPERATION);
    }
    if n != 28 { return BAD_OUTPUT; }
    for k in 0..7 {
        if get_word(reply,k) > assembly_limit(k, target) { return BAD_OUTPUT; }
    }
    let Some(p) = c.assembly_program(target, true) else { return CAPACITY };
    p.length = length;
    p.artifact = artifact;
    duplicate(p.counts.as_mut_ptr() as u64, reply, 28);
    if length != 0 { duplicate(p.text.as_mut_ptr() as u64, src, length); }
    c.error_length = 0;
    c.assembly_error = 0;
    (*dir).assembly_ticket = ticket;
    0
});

call!(glGetProgramivARB(c, target: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
    if !matches!(target, 0x8620 | 0x8804) { return c.fail(INVALID_ENUM); }
    let p = c.assembly_program(target, false);
    let value = match q {
        0x8627 => p.map_or(0, |row| row.length),
        0x8876 => p.map_or(0, |row| if row.artifact == 0 { 0 } else { 0x8875 }),
        0x8677 => c.server.assembly[assembly_slot(target)],
        0x88a0..=0x88b3 => {
            let k = (q - 0x88a0) / 4;
            if q & 1 == 1 { assembly_limit(k, target) }
            else { p.map_or(0, |row| row.counts[k as usize % 5]) }
        }
        0x88b4 => 256,
        0x88b5 => 96,
        0x88b6 => 1,
        0x8805..=0x880a => p.map_or(0, |row| row.counts[5 + ((q - 0x8805) % 3 != 0) as usize]),
        0x880b..=0x8810 => if (q - 0x880b) % 3 == 2 { 8 } else { 512 },
        _ => return c.fail(INVALID_ENUM),
    };
    single(c, INT, address(lo,hi), room, value as f64)
});

call!(glGetProgramStringARB(c, target: u32, q: u32, lo: u32, hi: u32, room: u32), false, {
    if !matches!(target, 0x8620 | 0x8804) || q != 0x8628 { return c.fail(INVALID_ENUM); }
    let Some(p) = c.assembly_program(target, false) else { return 0 };
    if p.length > 8192 { return BAD_CONTEXT; }
    let at = address(lo,hi);
    if !guest_grant(c, at, room, p.length as u64) { return BAD_OUTPUT; }
    if p.length != 0 { duplicate(at, p.text.as_ptr() as u64, p.length); }
    p.length as i32
});

// Direct state access never rebinds the caller's framebuffer or renderbuffer.
macro_rules! named_serial {
    ($c:ident, $kind:expr, $name:expr) => {{
        let names = $c.catalog();
        let row = names.row(names.find($kind, $c.group, $name));
        if row.target == 0 && ($name != 0 || $kind != FBO) {
            return $c.fail(INVALID_OPERATION);
        }
        row.serial
    }};
}

call!(glNamedRenderbufferStorage(c, name: u32, format: u32, w: i32, h: i32), false, {
    let serial = named_serial!(c, RBO, name);
    render_storage(c, serial, 0, format, w, h)
});
call!(glNamedRenderbufferStorageMultisample(c, name: u32, samples: i32, format: u32,
    w: i32, h: i32), false, {
    let serial = named_serial!(c, RBO, name);
    render_storage(c, serial, samples, format, w, h)
});
call!(glGetNamedRenderbufferParameteriv(c, name: u32, q: u32, lo: u32, hi: u32,
    room: u32), false, {
    let serial = named_serial!(c, RBO, name);
    render_query(c, serial, q, lo, hi, room)
});

call!(glNamedFramebufferRenderbuffer(c, name: u32, point: u32, target: u32,
    render: u32), false, {
    let serial = named_serial!(c, FBO, name);
    attach_named(c, serial, point, RBO, target, render, 0, 0, false)
});
call!(glNamedFramebufferTexture(c, name: u32, point: u32, texture: u32, level: i32), false, {
    let serial = named_serial!(c, FBO, name);
    attach_named(c, serial, point, TEX, 0, texture, level, 0, true)
});
call!(glNamedFramebufferTextureLayer(c, name: u32, point: u32, texture: u32,
    level: i32, layer: i32), false, {
    let serial = named_serial!(c, FBO, name);
    let names = c.catalog();
    let mut image = 0;
    if names.row(names.find(TEX, c.group, texture)).target == CUBE {
        if !(0..6).contains(&layer) { return c.fail(INVALID_VALUE); }
        image = 0x8515 + layer as u32;
    }
    attach_named(c, serial, point, TEX, image, texture, level, layer, false)
});
call!(glGetNamedFramebufferAttachmentParameteriv(c, name: u32, point: u32, q: u32,
    lo: u32, hi: u32, room: u32), false, {
    let serial = named_serial!(c, FBO, name);
    attachment_query(c, serial, point, q, lo, hi, room)
});
call!(glNamedFramebufferDrawBuffer(c, name: u32, mode: u32), false, {
    let serial = named_serial!(c, FBO, name);
    select_named(c, serial, true, mode)
});
call!(glNamedFramebufferReadBuffer(c, name: u32, mode: u32), false, {
    let serial = named_serial!(c, FBO, name);
    select_named(c, serial, false, mode)
});
call!(glNamedFramebufferDrawBuffers(c, name: u32, count: i32, lo: u32, hi: u32,
    room: u32), false, {
    let serial = named_serial!(c, FBO, name);
    let n = count.max(0) as u32;
    if n > 4 { return c.fail(INVALID_VALUE); }
    let at = address(lo,hi);
    if !name_span(c, at, room, n, 4) { return BAD_OUTPUT; }
    let read = |i: u32| if i < n { get_word(at, i) } else { 0 };
    named_targets(c, serial, n, read(0), read(1), read(2), read(3))
});

call!(framebufferNamed(c, name: u32), false, {
    let names = c.catalog();
    let row = names.row(names.find(FBO, c.group, name));
    if row.target == 0 { 0 } else { row.serial as i32 }
});
call!(framebufferBoundTo(c, target: u32), false, {
    c.frame(target).map_or(BAD_OUTPUT, |serial| serial as i32)
});

// The bound VAO lives in the context. Inactive ones keep the very same pointer
// layout in the directory. All six setters address one of these two places.
impl Context {
    unsafe fn inactive_array<'a>(&self, name: u32) -> Option<&'a mut VertexArray> {
        if name == 0 { return None; }
        let names = self.catalog();
        if names.row(names.find(VAO, self.id, name)).target == 0 { return None; }
        self.vaos().iter_mut().find(|v| v.owner == self.id && v.name == name)
    }

    unsafe fn named_pointers(&mut self, name: u32) -> Option<&mut Pointers> {
        if name == self.objects.vao { Some(&mut self.immediate.arrays) }
        else if name == 0 { Some(&mut self.objects.default_array.pointers) }
        else { Some(&mut self.inactive_array(name)?.pointers) }
    }
}

unsafe fn named_format(c: &mut Context, vao: u32, index: u32, size: u32, kind: u32,
    norm: u32, class: u32, relative: u32) -> i32
{
    let Some(a) = c.named_pointers(vao) else { return c.fail(INVALID_OPERATION) };
    if index >= 16 || !(1..=4).contains(&size) || relative > 2047 {
        return c.fail(INVALID_VALUE);
    }
    if !generic_type(kind, class) { return c.fail(INVALID_ENUM); }
    if !packed_size(POSITION, size, kind) { return c.fail(INVALID_OPERATION); }
    let Some(p) = a.slots.get_mut(generic_slot(index)) else { return BAD_CONTEXT };
    p.kind = kind;
    p.size = size;
    p.flags = 8 | boolean_byte(norm) | (class << 1);
    let place = &mut a.points[index as usize & 15];
    place.relative = relative;
    place.via = 1;
    let binding = place.binding;
    a.resync(binding);
    0
}

call!(glVertexArrayAttribFormat(c, vao: u32, i: u32, n: u32, ty: u32,
    norm: u32, offset: u32), false, {
    named_format(c, vao, i, n, ty, norm, 0, offset)
});
call!(glVertexArrayAttribIFormat(c, vao: u32, i: u32, n: u32, ty: u32, offset: u32), false, {
    named_format(c, vao, i, n, ty, 0, 1, offset)
});
call!(glVertexArrayAttribLFormat(c, vao: u32, i: u32, n: u32, ty: u32, offset: u32), false, {
    named_format(c, vao, i, n, ty, 0, 2, offset)
});
call!(glVertexArrayAttribBinding(c, vao: u32, index: u32, binding: u32), false, {
    let Some(a) = c.named_pointers(vao) else { return c.fail(INVALID_OPERATION) };
    if index >= 16 || binding >= 16 { return c.fail(INVALID_VALUE); }
    let place = &mut a.points[index as usize & 15];
    place.binding = binding;
    place.via = 1;
    a.resync(binding);
    0
});
call!(glVertexArrayBindingDivisor(c, vao: u32, index: u32, divisor: u32), false, {
    let Some(a) = c.named_pointers(vao) else { return c.fail(INVALID_OPERATION) };
    if index >= 16 { return c.fail(INVALID_VALUE); }
    let place = &mut a.points[index as usize & 15];
    place.divisor = divisor;
    if place.binding == index { place.via = 1; }
    a.resync(index);
    0
});

unsafe fn named_enable(c: &mut Context, vao: u32, index: u32, on: bool) -> i32 {
    if vao == c.objects.vao { return enable_generic(c, index, on); }
    let a = if vao == 0 { &mut c.objects.default_array }
        else if let Some(v) = c.inactive_array(vao) { v }
        else { return c.fail(INVALID_OPERATION) };
    if index >= 16 { return c.fail(INVALID_VALUE); }
    let (bits, shift) = match alias(index) {
        Some(i) if i >= TEX_COORD => (&mut a.coordinates, i - TEX_COORD),
        Some(i) => (&mut a.arrays, i),
        None => (&mut a.pointers.generic_enabled, index),
    };
    *bits = (*bits & !(1 << shift)) | ((on as u32) << shift);
    0
}

call!(glEnableVertexArrayAttrib(c, vao: u32, index: u32), false, {
    named_enable(c, vao, index, true)
});
call!(glDisableVertexArrayAttrib(c, vao: u32, index: u32), false, {
    named_enable(c, vao, index, false)
});

unsafe fn named_vertex(c: &mut Context, vao: u32, index: u32, buffer: u32,
    offset: u64, stride: u32) -> i32
{
    if c.named_pointers(vao).is_none() { return c.fail(INVALID_OPERATION); }
    if index >= 16 || offset > c.offset_limit() as u64 || stride > 2048 {
        return c.fail(INVALID_VALUE);
    }
    let slot = realize(c, BUFFER, buffer, 1, false);
    if slot <= 0 && buffer != 0 { return slot; }
    let Some(a) = c.named_pointers(vao) else { return BAD_CONTEXT };
    let p = &mut a.points[index as usize & 15];
    p.buffer = buffer;
    p.offset = offset;
    p.stride = stride;
    if p.binding == index { p.via = 1; }
    a.resync(index);
    0
}

call!(glVertexArrayVertexBuffer(c, vao: u32, index: u32, buffer: u32, lo: u32,
    hi: u32, stride: u32), false, {
    named_vertex(c, vao, index, buffer, address(lo,hi), stride)
});
call!(glVertexArrayVertexBuffers(c, vao: u32, first: u32, count: u32, bl: u32, bh: u32,
    bn: u32, ol: u32, oh: u32, on: u32, sl: u32, sh: u32, sn: u32), false, {
    if c.named_pointers(vao).is_none() { return c.fail(INVALID_OPERATION); }
    if first > 16 || count > 16 - first { return c.fail(INVALID_OPERATION); }
    let b = address(bl,bh);
    let o = address(ol,oh);
    let s = address(sl,sh);
    let width = c.pointer_bytes();
    if b != 0 && (!name_span(c,b,bn,count,4) || !name_span(c,o,on,count,width)
        || !name_span(c,s,sn,count,4)) { return BAD_OUTPUT; }
    for k in 0..count {
        if b == 0 { named_vertex(c, vao, first + k, 0, 0, 16); }
        else {
            let at = if width == 4 { get_word(o,k) as u64 }
                else { read_unaligned((o + 8 * k as u64) as *const u64) };
            named_vertex(c, vao, first + k, get_word(b,k), at, get_word(s,k));
        }
    }
    0
});

// Matrix selectors 0..17 follow the stack numbers. 18 is projection times
// modelview, 19 is the 3x3 normal matrix. Use the dormant replay workspace.
call!(builtinMatrix(c, stack: u32, flags: u32, lo: u32, hi: u32, room: u32), false, {
    if stack > 19 || flags > 3 || stack == 19 && flags != 0 { return BAD_OUTPUT; }
    let at = address(lo,hi);
    let count = if stack == 19 { 9 } else { 16 };
    if !guest_grant(c, at, room, 4 * count) { return BAD_OUTPUT; }
    let m = &c.matrices.current;
    if stack == 19 {
        let v = &m[0];
        let det = v[0] * (v[5]*v[10] - v[9]*v[6]) - v[4] * (v[1]*v[10] - v[9]*v[2])
            + v[8] * (v[1]*v[6] - v[5]*v[2]);
        for i in 0..9 {
            let r = i % 3;
            let col = i / 3;
            let a = 4 * ((col + 1) % 3);
            let b = 4 * ((col + 2) % 3);
            let x = (r + 1) % 3;
            let y = (r + 2) % 3;
            let value = if det == 0.0 { (r == col) as u32 as f64 }
                else { (v[a+x] * v[b+y] - v[b+x] * v[a+y]) / det };
            put_word(at, i as u32, (value as f32).to_bits());
        }
        return 9;
    }
    let dir = (c.root as usize * 4) as *mut Directory;
    let work = &mut (*dir).trial.matrices;
    if stack == 18 { multiply(&m[1], &m[0], &mut work.current[0]); }
    else { work.current[0] = m[stack as usize % STACKS]; }
    if flags & 2 != 0 { plane_transform(work); }
    let v = if flags & 2 != 0 { &work.product } else { &work.current[0] };
    for i in 0..16 {
        let j = if matches!(flags, 1 | 2) { (i % 4) * 4 + i / 4 } else { i };
        put_word(at, i as u32, (v[j] as f32).to_bits());
    }
    work.current[0].fill(0.0);
    work.product.fill(0.0);
    work.operand.fill(0.0);
    16
});

// Fixed-function scene evaluation for one current vertex. Preserve the two
// colours including separate specular and the full-precision generated normal.
call!(generatedVertex(c, texture: u32, x: f64, y: f64, z: f64, w: f64,
    lo: u32, hi: u32, room: u32), false, {
    if texture >= 16 { return BAD_OUTPUT; }
    let dst = address(lo,hi);
    if !guest_grant(c, dst, room, 104) { return BAD_OUTPUT; }
    let dir = (c.root as usize * 4) as *mut Directory;
    let profile = (*dir).rotation;
    if c.server.lighting != 0 && !matches!(profile, MATCHED | PRECISE)
        && c.server.sources.iter().enumerate().any(|(i, v)|
            c.server.lights & (1 << i) != 0 && v.cutoff != 180.0) { return UNSUPPORTED; }
    let eye = &mut (*dir).trial.eye;
    let uv = &mut (*dir).trial.clip;
    let m = &c.matrices.current;
    let attr = &c.immediate.live.attributes;
    transform(&m[0], eye, x, y, z, w, false);
    raster_light(&mut c.server, attr, &m[0], eye, profile == PRECISE, dst);
    let s = &c.server;
    let i = texture as usize & 15;
    let env = &(*dir).environments.rows[c.env[i] as usize & 127];
    let nx = read_unaligned((dst + 32) as *const f64);
    let ny = read_unaligned((dst + 40) as *const f64);
    let nz = read_unaligned((dst + 48) as *const f64);
    let ew = divisor(eye[3]);
    let (a,b,d) = (eye[0] / ew, eye[1] / ew, eye[2] / ew);
    let n = divisor(norm3(a,b,d));
    let dot = a/n * nx + b/n * ny + d/n * nz;
    let rx = a/n - 2.0 * nx * dot;
    let ry = b/n - 2.0 * ny * dot;
    let rz = d/n - 2.0 * nz * dot;
    let scale = 2.0 * core::f64::math::sqrt(rx*rx + ry*ry + (rz+1.0)*(rz+1.0));
    let mut reflection = 0;
    for k in 0..4 {
        let enabled = match k { 0 => s.gen_s, 1 => s.gen_t, 2 => s.gen_r, _ => s.gen_q };
        let mode = if enabled & (1 << i) != 0 { env.modes[k] } else { 0 };
        let given = if i < 8 { attr.coords[i & 7][k] } else { (k == 3) as u32 as f64 };
        uv[k] = match mode {
            0x2401 => {
                let p = &env.object[k];
                p[0]*x + p[1]*y + p[2]*z + p[3]*w
            }
            0x2400 => {
                let p = &env.eye[k];
                p[0]*eye[0] + p[1]*eye[1] + p[2]*eye[2] + p[3]*eye[3]
            }
            0x2402 if k < 2 => {
                if scale == 0.0 { 0.5 } else { (if k == 0 { rx } else { ry }) / scale + 0.5 }
            }
            0x8511 | 0x8512 if k < 3 => {
                if reflection == 0 { reflection = mode; }
                if reflection == 0x8511 { match k { 0 => nx, 1 => ny, _ => nz } }
                else { match k { 0 => rx, 1 => ry, _ => rz } }
            }
            _ => given,
        };
    }
    for k in 0..4 {
        let p = &m[1];
        let t = &m[2 + i];
        let clip = p[k]*eye[0] + p[k+4]*eye[1] + p[k+8]*eye[2] + p[k+12]*eye[3];
        let tex = t[k]*uv[0] + t[k+4]*uv[1] + t[k+8]*uv[2] + t[k+12]*uv[3];
        put_word(dst, 14 + k as u32, (eye[k] as f32).to_bits());
        put_word(dst, 18 + k as u32, (clip as f32).to_bits());
        put_word(dst, 22 + k as u32, (tex as f32).to_bits());
    }
    eye.fill(0.0);
    uv.fill(0.0);
    104
});


#[repr(C)]
struct Measurement {
    issue: u32,
    result: f64,
}

impl Context {
    fn measurement(&mut self, issue: u32, result: f64) {
        if self.collect == 0 { return; }
        let m = &mut self.results[self.known as usize & 63];
        m.issue = issue;
        m.result = result;
        self.known += 1;
    }
}

call!(collectCounts(c, on: u32), false, {
    if on > 1 { return BAD_OUTPUT; }
    c.collect = on;
    0
});

call!(countsKnown(c, lo: u32, hi: u32, room: u32), false, {
    let dst = address(lo,hi);
    let count = c.known;
    if dst == 0 && room == 0 { return count as i32; }
    if !name_span(c, dst, room, count, 12) { return BAD_OUTPUT; }
    for i in 0..count {
        let m = &c.results[i as usize & 63];
        put_word(dst, i * 3, m.issue);
        write_unaligned((dst + i as u64 * 12 + 4) as *mut f64, m.result);
    }
    c.known = 0;
    count as i32
});

#[no_mangle]
pub extern "C" fn compare(func: u32, value: f64, reference: f64) -> i32 {
    compare_pixel(func, value, reference) as i32
}

#[no_mangle]
pub unsafe extern "C" fn prepare(root: u32, id: u32) -> i32 {
    if open(root, id).is_some() { 0 } else { BAD_CONTEXT }
}

#[no_mangle]
pub unsafe extern "C" fn raised(root: u32, id: u32, _code: u32) -> i32 {
    prepare(root, id)
}

shader_call!(activeExecutable(c, t, index: u32, field: u32), {
    if index > 2 || field > 4 { return BAD_OUTPUT; }
    let serial = c.stage_owner(index as usize);
    if serial == 0 { return 0; }
    let Some(p) = t.serial(c.group, serial).and_then(|i| t.objects.get(i))
        else { return BAD_CONTEXT };
    match field {
        0 => p.name as i32, 1 => serial as i32, 2 => p.executable as i32,
        3 => p.version as i32, _ => get_word(p.data(),4) as i32,
    }
});

pixels!(storeVersion(c, name: u32), false, {
    let names = c.catalog();
    names.row(names.find(BUFFER, c.group, name)).layers as i32
});

// Capture a readback request as scalar fields. Use the store's token and the
// write version together. Redefinition, reuse and a later write invalidate it.
pixels!(storesAsked(c, key: u32, named: u32, field: u32), false, {
    if named > 1 || field > 5 { return BAD_OUTPUT; }
    let owner = c.store_id(key, named != 0);
    if owner == 0 { return 0; }
    let names = c.catalog();
    let b = names.row(names.by_serial(BUFFER, owner as u32));
    let image = names.book.image(owner, BUFFER_KEY);
    match field {
        0 => if image.device == 0 { 0 } else { image.token as i32 },
        1 => image.token as i32,
        2 => b.name as i32,
        3 => image.length as i32,
        4 => b.layers as i32,
        _ => owner as i32,
    }
});

pixels!(bufferStore(c, name: u32, token: u32, version: u32, lo: u32, hi: u32,
    room: u32), false, {
    let owner = c.store_id(name, true);
    let names = c.catalog();
    let b = names.row(names.by_serial(BUFFER, owner as u32));
    let row = names.book.image(owner, BUFFER_KEY);
    if owner == 0 || version != b.layers || token != row.token { return STALE; }
    if row.device != 0 { return NEED_PIXELS; }
    let status = c.check_map(owner, true);
    if status != 0 { return status; }
    let dst = address(lo,hi);
    if !guest_grant(c, dst, room, row.length as u64) { return BAD_OUTPUT; }
    if row.length != 0 { duplicate(dst, c.pixel_base() + row.offset as u64, row.length); }
    row.length as i32
});

pixels!(takeStore(c, name: u32, token: u32, version: u32, lo: u32, hi: u32,
    room: u32), false, {
    let owner = c.store_id(name, true);
    let names = c.catalog();
    let b = names.row(names.by_serial(BUFFER, owner as u32));
    let row = names.book.image(owner, BUFFER_KEY);
    if owner == 0 || version != b.layers || token != row.token || row.device == 0 {
        return STALE;
    }
    let src = address(lo,hi);
    if room != row.length || !guest_grant(c, src, room, room as u64) { return BAD_OUTPUT; }
    if row.held != 0 { return BAD_CONTEXT; }
    let status = c.check_map(owner, false);
    if status != 0 { return status; }
    if room != 0 { duplicate(c.pixel_base() + row.offset as u64, src, room); }
    c.mirror_map(owner, 0, room);
    let book = &mut c.names().book;
    let slot = book.token_index(token);
    book.images[slot & (IMAGES - 1)].device = 0;
    1
});

call!(flushDevice(c), false, {
    if c.attached == 0 { 0 } else { submission(c, 1, 0) }
});

// A drawable read is ordered after all records captured when the host asked.
// A resize, DC reassignment or intervening submission requires a new request.
call!(readDrawable(c, dc: u32, key: u32, width: u32, height: u32, sequence: u32,
    a: u32, b: u32, bytes: u32, lo: u32, hi: u32, room: u32), false, {
    if c.attached == 0 || c.objects.device == 0 { return 0; }
    let dir = &*((c.root as usize * 4) as *const Directory);
    let Some(s) = dir.windows.surface(dc) else { return STALE };
    if s.key != key || s.width as u32 != width || s.height as u32 != height
        || sequence != dir.distribution.issued { return STALE; }
    let size = width as u64 * height as u64 * 4;
    if size > i32::MAX as u64 { return BAD_OUTPUT; }
    if size == 0 { return 0; }
    if sequence > dir.distribution.played { return PENDING; }
    let src = address(a,b);
    let dst = address(lo,hi);
    if src == 0 && bytes == 0 { return NEED_PIXELS; }
    if bytes as u64 != size || !guest_grant(c, src, bytes, size)
        || !guest_grant(c, dst, room, size) || intersect(src, bytes, dst, bytes)
    {
        return BAD_OUTPUT;
    }
    duplicate(dst, src, bytes);
    bytes as i32
});

// These OPENGL32 entries are loss stubs even with no current context. An
// acknowledgement belongs to this invocation only. No selection buffer is pinned.
macro_rules! loss_entry {
    ($entry:ident($($arg:ident: $ty:ty),*)) => {
        #[no_mangle]
        pub unsafe extern "C" fn $entry(root: u32, id: u32, $($arg: $ty,)* heard: u32) -> i32 {
            if directory(root).is_none() || id != 0 && open(root,id).is_none() {
                return BAD_CONTEXT;
            }
            match heard { 0 => -22, 1 => 0, _ => BAD_OUTPUT }
        }
    };
}

loss_entry!(glInitNames());
loss_entry!(glPushName(_name: u32));
loss_entry!(glPopName());
loss_entry!(glLoadName(_name: u32));
loss_entry!(glPassThrough(_token: f32));
loss_entry!(glSelectBuffer(_count: i32, _lo: u32, _hi: u32));
loss_entry!(glFeedbackBuffer(_count: i32, _ty: u32, _lo: u32, _hi: u32));

// Resolve by receipt, never through the mutable binding or the current store.
// Both kinds of copy leave the reader's hold intact until imagePlayed.
unsafe fn read_held(root: u32, sequence: u32, token: u32, offset: u32,
    bytes: u32, dst: u64, room: u32) -> i32
{
    let Some(dir) = directory(root) else { return BAD_CONTEXT };
    let q = &dir.distribution;
    if sequence <= q.played || sequence > q.issued { return STALE; }
    let item = &q.records[(sequence as usize - 1) & (DIST_SLOTS - 1)];
    if overlaps(item.at, item.at + item.length as u64, root, directoryBytes() + dir.pixel_bytes)
        || bytes > room || room > i32::MAX as u32 { return BAD_OUTPUT; }
    if get_word(item.at, 0) != DIST_LAYOUT || get_word(item.at, 1) != item.length
        || get_word(item.at, 2) != sequence || get_word(item.at, 3) != item.operation
        || get_word(item.at, 4) != item.context { return BAD_CONTEXT; }
    let mut src = item.at;
    let mut size = item.length;
    if token != 0 {
        if !item.tokens.iter().take(item.count as usize).any(|&v| v == token) { return STALE; }
        let book = &dir.names.book;
        if !book.valid(dir.pixel_bytes) { return BAD_CONTEXT; }
        let i = book.token_index(token);
        let store = &book.images[i & (IMAGES - 1)];
        if i == 0 || store.queued == 0 || store.device != 0 { return BAD_CONTEXT; }
        src = root as u64 * 4 + directoryBytes() as u64 + store.offset as u64;
        size = store.length;
    }
    if !inside(offset, bytes, size) { return BAD_OUTPUT; }
    if bytes == 0 { return 0; }
    if !available(dir, root, None, dst, bytes, false) { return BAD_OUTPUT; }
    duplicate(dst, src + offset as u64, bytes);
    bytes as i32
}

#[no_mangle]
pub unsafe extern "C" fn readCommand(root: u32, sequence: u32, offset: u32,
    bytes: u32, lo: u32, hi: u32, room: u32) -> i32
{
    read_held(root, sequence, 0, offset, bytes, address(lo,hi), room)
}

#[no_mangle]
pub unsafe extern "C" fn readGeneration(root: u32, sequence: u32, token: u32, offset: u32,
    bytes: u32, lo: u32, hi: u32, room: u32) -> i32
{
    if token == 0 { return STALE; }
    read_held(root, sequence, token, offset, bytes, address(lo,hi), room)
}

call!(ringArrays(c), false, {
    let a = &c.immediate.arrays;
    let mut mask = 0;
    for slot in 0..16 {
        let Some(on) = a.query(c.client.arrays, c.client.coordinates, slot, 0x8622)
            else { return BAD_CONTEXT };
        let Some(p) = a.slots.get(generic_slot(slot)) else { return BAD_CONTEXT };
        if on != 0 && p.buffer == 0 && (c.programmed() || alias(slot).is_some()) {
            mask |= 1 << slot;
        }
    }
    mask
});

call!(ringIndices(c, count: i32, ty: u32, copied: u32), false, {
    if c.client.element != 0 { return 0; }
    let size = if matches!(ty, U8 | U16 | U32) { component_width(ty) } else { 0 };
    (copied != 0 && copied as u64 >= count.max(0) as u64 * size as u64) as i32
});

shader_call!(ringByAddress(c, t, mode: u32, ty: u32, lo: u32, hi: u32, flat: u32), {
    if flat > 1 || address(lo,hi) > c.pointer_limit() { return BAD_OUTPUT; }
    if !matches!(ty, U16 | U32) || lo % component_width(ty) != 0
        || !matches!(mode, 0 | 1 | 4) || c.server.restart | c.server.fixed_restart != 0
        || c.immediate.live.provoking == 0x8e4e && (c.server.shade == 0x1d00 || flat != 0)
    {
        return 0;
    }
    for k in 0..3 {
        let serial = c.stage_owner(k);
        if serial == 0 { continue; }
        let Some(p) = t.serial(c.group, serial).and_then(|i| t.objects.get(i))
            else { return BAD_CONTEXT };
        if get_word(p.data(),4) & 12 != 0 { return 0; }
    }
    1
});

shader_call!(passedOn(c, t, twin: u32, mode: u32, count: i32, ty: u32), {
    if twin > 1 { return BAD_OUTPUT; }
    if twin == 0 || count < 0 || mode > 14 || !matches!(ty, U8 | U16 | U32)
        || !accepts_draw(c, t, mode) || !c.drawable() { return 0; }
    let names = c.catalog();
    for b in names.rows.iter().take(names.high as usize + 1) {
        if b.kind == BUFFER && b.owner == c.group && b.mapping.flags & 64 != 0 { return 0; }
    }
    1
});

// GL_BLOCK, relative to ARRAY_BUFFER. A run can only refer to already realised
// names. Revalidate the whole block before applying its first changed pointer.
const BLOCK_POINTERS: u32 = 306;
const POINTER_BYTES: u32 = 18 * 32;

unsafe fn block_pointer(c: &mut Context, bit: u32, at: u64, apply: bool) -> bool {
    let kind = get_word(at, 0);
    if kind == 0 { return true; }
    let target = match kind {
        1 if bit == 0 => POSITION,
        2 if bit == 2 => NORMAL,
        3 if bit == 3 => PRIMARY,
        4 if (8..16).contains(&bit) => TEX_COORD,
        5 if bit < 16 && get_word(at, 1) == bit => POSITION,
        _ => return false,
    };
    let buffer = get_word(at, 7);
    let names = c.catalog();
    if buffer != 0 && names.row(names.find(BUFFER, c.group, buffer)).target == 0 {
        return false;
    }
    let generic = kind == 5;
    let size = if kind == 2 { 3 } else { get_word(at, 1 + generic as u32) };
    let ty = get_word(at, if generic { 3 } else if kind == 2 { 1 } else { 2 });
    let pos = if generic { 5 } else if kind == 2 { 2 } else { 3 };
    let stride = get_word(at, pos) as i32;
    let address = get_word(at, pos + 1) as u64;
    if stride < 0 || !packed_size(target, size, ty) { return false; }
    if generic {
        if !(1..=4).contains(&size) || !generic_type(ty, 0) { return false; }
    } else if !accepts_type(target, ty) || !accepts_size(target, size) { return false; }
    if apply {
        c.client.array = buffer;
        if generic {
            vertex_format(c, bit, size, ty, get_word(at, 4), 0, 0, true, address, stride);
        } else {
            if kind == 4 { c.client.active = bit - 8; }
            set_pointer(c, target, size, ty, stride, address);
        }
    }
    true
}

call!(takeBound(c, lo: u32, hi: u32, room: u32, pl: u32, ph: u32, bytes: u32), false, {
    let block = address(lo,hi);
    let old = address(pl,ph);
    let n = 4 * BLOCK_POINTERS + POINTER_BYTES;
    if !guest_grant(c, block, room, n as u64) || !guest_grant(c, old, bytes, POINTER_BYTES as u64)
        || intersect(block, n, old, POINTER_BYTES) { return BAD_OUTPUT; }
    let pointers = block + 4 * BLOCK_POINTERS as u64;
    let active = get_word(block, 24);
    let client = get_word(block, 2);
    let enabled = get_word(block, 3);
    if active >= UNITS || client >= COORDS || enabled & 0x7ffc0000 != 0 { return BAD_OUTPUT; }
    let names = c.catalog();
    for k in 0..2 {
        let b = get_word(block, k);
        let p = get_word(block, 25 + k);
        let target = if k == 0 { 0x8620 } else { 0x8804 };
        if b != 0 && names.row(names.find(BUFFER, c.group, b)).target == 0
            || p != 0 && names.row(names.find(ASSEMBLY, c.group, p)).target != target
        {
            return STALE;
        }
    }
    for unit in 0..16 {
        for k in 0..11 {
            let name = get_word(block, 50 + unit * 16 + k);
            if name == 0 { continue; }
            let target = names.row(names.find(TEX, c.group, name)).target;
            if texture_slot(target) != block_texture(k) { return STALE; }
        }
    }
    for pass in 0..2 {
        for bit in 0..18 {
            let delta = 32 * bit as u64;
            let at = pointers + delta;
            if !same_text(at, old + delta, 32) && !block_pointer(c, bit, at, pass != 0) {
                return STALE;
            }
        }
    }
    for bit in 0..16 { enable_generic(c, bit, enabled & (1 << bit) != 0); }
    c.client.arrays = (c.client.arrays & !((1 << INDEX) | (1 << EDGE)))
        | (((enabled >> 16) & 1) << EDGE) | (((enabled >> 17) & 1) << INDEX);
    c.client.array = get_word(block, 0);
    c.client.element = get_word(block, 1);
    c.client.active = client;
    c.server.active = active;
    c.server.assembly[0] = get_word(block, 25);
    c.server.assembly[1] = get_word(block, 26);
    for unit in 0..16 {
        for k in 0..11 {
            c.server.textures[unit as usize & 15][block_texture(k) % 11] =
                get_word(block, 50 + unit * 16 + k);
        }
    }
    duplicate(old, pointers, POINTER_BYTES);
    0
});

// GL_TEXTURE_SLOTS in the routine block, one owner slot per nibble.
fn block_texture(k: u32) -> usize {
    ((0x0a98_7563_0241u64 >> (4 * k)) & 15) as usize
}

// The clear values are command arguments. The copied server row still holds
// the context's clear defaults, including for a named framebuffer.
unsafe fn named_clear(c: &mut Context, name: u32, buffer: u32, index: u32, kind: u32,
    src: u64, bytes: u32, depth: f32, stencil: i32, dst: u64, room: u32) -> i32
{
    let frame = named_serial!(c, FBO, name);
    let mask = match buffer {
        0x1800 if matches!(kind, I32 | U32 | F32) => COLOR,
        0x1801 if kind == F32 => DEPTH,
        0x1802 if kind == I32 => STENCIL,
        Z_STENCIL if kind == Z_STENCIL => DEPTH | STENCIL,
        _ => return c.fail(INVALID_ENUM),
    };
    if index >= if mask == COLOR { 4 } else { 1 } { return c.fail(INVALID_VALUE); }
    let n = if kind == Z_STENCIL { 0 } else if mask == COLOR { 16 } else { 4 };
    if !guest_grant(c, src, bytes, n as u64) || room > i32::MAX as u32
        || dst > u64::MAX - room as u64 || intersect(src, n, dst, room) { return BAD_OUTPUT; }
    if frame != 0 && c.names().status(frame) != 0x8cd5 { return c.fail(0x506); }
    let status = scene_record(c, frame, dst, room, 5, 0);
    if status != 0 { return status; }
    put_word(dst, 15, mask);
    put_word(dst, 16, kind);
    put_word(dst, 17, index);
    if kind == Z_STENCIL {
        put_word(dst, 18, depth.to_bits());
        put_word(dst, 19, stencil as u32);
    } else {
        duplicate(dst + 72, src, n);
    }
    let names = c.catalog();
    let fbo = names.row(names.by_serial(FBO, frame));
    let out = (dst + TARGET_BYTES as u64) as *mut Server;
    write_unaligned(core::ptr::addr_of_mut!((*out).draw_buffer),
        if frame == 0 { c.objects.window_draw } else { fbo.first });
    for i in 0..3 {
        let v = if frame == 0 { c.objects.window_rest[i] } else { fbo.draw_rest[i] };
        write_unaligned(core::ptr::addr_of_mut!((*out).draw_rest).cast::<u32>().add(i), v);
    }
    c.publish_record(dst)
}

macro_rules! named_clears {
    ($entry:ident, $kind:expr) => {
        pixels!($entry(c, name: u32, buffer: u32, index: u32, a: u32, b: u32, bytes: u32,
            lo: u32, hi: u32, room: u32), false, {
            named_clear(c, name, buffer, index, $kind, address(a,b), bytes, 0.0, 0,
                address(lo,hi), room)
        });
    };
}

named_clears!(glClearNamedFramebufferiv, I32);
named_clears!(glClearNamedFramebufferuiv, U32);
named_clears!(glClearNamedFramebufferfv, F32);
pixels!(glClearNamedFramebufferfi(c, name: u32, buffer: u32, index: u32,
    depth: f32, stencil: i32, lo: u32, hi: u32, room: u32), false, {
    named_clear(c, name, buffer, index, Z_STENCIL, 0, 0, depth, stencil, address(lo,hi), room)
});

// The routine slots below are numbered from three, in commands.js order.
// A deferred unit selector is only played when another local call follows.
call!(leaves(c, twin: u32, lo: u32, hi: u32, n: u32), false, {
    if twin > 1 || n > 512 { return BAD_OUTPUT; }
    let at = address(lo,hi);
    if !guest_grant(c, at, n, n as u64) { return BAD_OUTPUT; }
    for i in 0..n {
        let v = *((at + i as u64) as *const u8);
        if v > 2 || v == 2 && i != 8 { return BAD_OUTPUT; }
    }
    c.passed.fill(0);
    if twin != 0 && n != 0 { duplicate(c.passed.as_mut_ptr() as u64, at, n); }
    0
});

fn routine_args(slot: u32) -> u32 {
    if !(3..=52).contains(&slot) { return 0; }
    if matches!(slot, 7 | 10 | 11 | 21 | 22 | 28 | 30 | 31) { return 2; }
    if matches!(slot, 23 | 24 | 32 | 45) { return 3; }
    if matches!(slot, 20 | 27 | 29 | 34 | 35 | 42..=44 | 48 | 49 | 51 | 52) { return 4; }
    if slot == 47 { return 5; }
    if slot == 46 || slot == 50 { return 6; }
    if slot == 41 { return 8; }
    1
}

unsafe fn routine(c: &mut Context, slot: u32, args: u64) -> i32 {
    let a = get_word(args, 0);
    let b = if routine_args(slot) >= 2 { get_word(args, 1) } else { 0 };
    let d = if routine_args(slot) >= 3 { get_word(args, 2) } else { 0 };
    let e = if routine_args(slot) >= 4 { get_word(args, 3) } else { 0 };
    let f = |word| f32::from_bits(word) as f64;
    match slot {
        3 => Context::glEnable(c, a),
        4 => Context::glDisable(c, a),
        5 | 6 | 9 | 42..=45 if c.core() => c.fail(INVALID_OPERATION),
        5 | 6 => client_flag(&mut c.client, a, (slot == 5) as u32)
            .unwrap_or_else(|| c.fail(INVALID_ENUM)),
        7 => Context::glBindTexture(c, a, b),
        8 => Context::glActiveTextureARB(c, a),
        9 => {
            if !(TEXTURE0..TEXTURE0 + COORDS).contains(&a) { return c.fail(INVALID_ENUM); }
            c.client.active = a - TEXTURE0;
            0
        }
        10 => {
            match buffer_slot(a) {
                15 => return c.fail(INVALID_ENUM),
                0 => c.client.array = b,
                1 => c.client.element = b,
                k => c.objects.buffers[k % 15] = b,
            }
            0
        }
        11 => {
            if !matches!(a, 0x8620 | 0x8804) { return c.fail(INVALID_ENUM); }
            c.server.assembly[assembly_slot(a)] = b;
            0
        }
        12 => Context::glMatrixMode(c, a),
        13 | 14 => enable_generic(c, a, slot == 13),
        15 => Context::glActiveStencilFaceEXT(c, a),
        16 => Context::glCullFace(c, a),
        17 => Context::glFrontFace(c, a),
        18 => Context::glDepthFunc(c, a),
        19 => Context::glDepthMask(c, a),
        20 => Context::glColorMask(c, a, b, d, e),
        21 => Context::glBlendFunc(c, a, b),
        22 => Context::glAlphaFunc(c, a, f(b)),
        23 => Context::glStencilOp(c, a, b, d),
        24 => Context::glStencilFunc(c, a, b as i32, d),
        25 => Context::glStencilMask(c, a),
        26 => Context::glClearStencil(c, a as i32),
        27 => Context::glClearColor(c, f(a), f(b), f(d), f(e)),
        28 => Context::glClearDepth(c, f64::from_bits(address(a,b))),
        29 => Context::glDepthRange(c, f64::from_bits(address(a,b)), f64::from_bits(address(d,e))),
        30 => Context::glPolygonMode(c, a, b),
        31 => Context::glPolygonOffset(c, f(a), f(b)),
        32 => Context::glPolygonOffsetClamp(c, f(a), f(b), f(d)),
        33 => Context::glShadeModel(c, a),
        34 => Context::glScissor(c, a as i32, b as i32, d as i32, e as i32),
        35 => Context::glViewport(c, a as i32, b as i32, d as i32, e as i32),
        36 => Context::glDrawBuffer(c, a),
        37 => Context::glReadBuffer(c, a),
        38 => Context::glLineWidth(c, f(a)),
        39 => Context::glPointSize(c, f(a)),
        42 => set_pointer(c, POSITION, a,b,d as i32,e as u64),
        43 => set_pointer(c, TEX_COORD, a,b,d as i32,e as u64),
        44 => set_pointer(c, PRIMARY, a,b,d as i32,e as u64),
        45 => set_pointer(c, NORMAL, 3,a,b as i32,d as u64),
        46 => vertex_format(c, a,b,d,e,0,0,true,get_word(args,5) as u64,get_word(args,4) as i32),
        _ => UNSUPPORTED,
    }
}

// One contiguous run. Every locally executed slot has a fixed signature and
// cannot need a grant or a new object after the first pass.
call!(commands(c, lo: u32, hi: u32, bytes: u32), false, {
    if c.list.mode != 0 { return UNSUPPORTED; }
    let src = address(lo,hi);
    if bytes & 3 != 0 || !guest_grant(c, src, bytes, bytes as u64) { return BAD_OUTPUT; }
    let end = src + bytes as u64;
    let mut at = src;
    let mut count = 0;
    while at < end {
        if end - at < 8 { return BAD_OUTPUT; }
        let slot = get_word(at, 0);
        let length = get_word(at, 1);
        let words = routine_args(slot);
        if words == 0 { return UNSUPPORTED; }
        if length & 3 != 0 || length < 8 + 4 * words || length as u64 > end - at {
            return BAD_OUTPUT;
        }
        let how = c.passed[slot as usize & 511];
        if how > 2 || how == 2 && slot != 8 { return BAD_CONTEXT; }
        if how == 0 && !matches!(slot, 3..=39 | 42..=46) { return UNSUPPORTED; }
        if how == 0 && matches!(slot, 7 | 10 | 11) {
            let name = get_word(at, 3);
            let kind = if slot == 7 { TEX } else if slot == 10 { BUFFER } else { ASSEMBLY };
            let names = c.catalog();
            let row = names.row(names.find(kind, c.group, name));
            if name != 0 && (row.target == 0 || slot != 10 && row.target != get_word(at, 2)) {
                return STALE;
            }
        }
        at += length as u64;
        count += 1;
    }
    let mut waiting = 0;
    at = src;
    while at < end {
        let slot = get_word(at, 0);
        let how = c.passed[slot as usize & 511];
        if how == 2 { waiting = at + 8; }
        if how == 0 {
            if waiting != 0 {
                routine(c, 8, waiting);
                waiting = 0;
            }
            let status = routine(c, slot, at + 8);
            if status < 0 { return status; }
        }
        at += get_word(at, 1) as u64;
    }
    count
});

// One complete draw record per lookup. For a mark the caller supplies the
// write-watch verdict for exactly this interval at the run's initial epoch.
unsafe fn index_copy(c: &Context, at: u64, bytes: u32, mark: bool, verdict: u32,
    dst: u64, room: u32) -> i32
{
    if bytes < 24 || bytes & 3 != 0 || !guest_grant(c, at, bytes, bytes as u64)
        || get_word(at, 1) != bytes { return BAD_OUTPUT; }
    let head = match get_word(at, 0) {
        48 => 24,
        50 if bytes >= 32 => 32,
        _ => return UNSUPPORTED,
    };
    let tail = at + head as u64;
    let count = get_word(tail - 12, 0);
    let ty = get_word(tail - 8, 0);
    let ptr = get_word(tail - 4, 0);
    if count == 0 || count > i32::MAX as u32 || !matches!(ty, U8 | U16 | U32) { return 0; }
    let width = component_width(ty);
    if count > (bytes - head) / width { return 0; }
    let n = count * width;
    if mark && (bytes < 2048 || ty == U8 || ptr % width != 0
        || !matches!(get_word(at, 2), 0 | 1 | 4)) { return 0; }
    if !guest_range(c.pointer_bytes(), ptr as u64, n) { return BAD_OUTPUT; }
    if mark {
        return match verdict { 0 => -23, 1..=3 => verdict as i32, 4 => 0, _ => BAD_OUTPUT };
    }
    if dst == 0 && room == 0 { return (n + 20) as i32; }
    if !guest_grant(c, dst, room, (n + 20) as u64) || intersect(at, bytes, dst, n + 20) {
        return BAD_OUTPUT;
    }
    let copy = dst + 20;
    put_word(dst, 0, ptr);
    put_word(dst, 1, 0);
    put_word(dst, 2, copy as u32);
    put_word(dst, 3, (copy >> 32) as u32);
    put_word(dst, 4, n);
    duplicate(copy, tail, n);
    (n + 20) as i32
}

call!(ringMarks(c, lo: u32, hi: u32, bytes: u32, verdict: u32), false, {
    index_copy(c, address(lo,hi), bytes, true, verdict, 0, 0)
});
call!(keepRing(c, lo: u32, hi: u32, bytes: u32, a: u32, b: u32, room: u32), false, {
    index_copy(c, address(lo,hi), bytes, false, 0, address(a,b), room)
});

// The producer writes the record length last. Only accept a complete record,
// including all aligned runs in glDrawElementsCopied, before decoding a stream.
unsafe fn carried_runs(at: u64, bytes: u32) -> bool {
    if bytes < 4 { return false; }
    let count = get_word(at, 0);
    if count > 16 || 4 + 8 * count > bytes { return false; }
    let mut left = bytes - 4 - 8 * count;
    for k in 0..count {
        let start = get_word(at, 1 + 2*k) as u64;
        let size = get_word(at, 2 + 2*k);
        if size == 0 || size > left || !guest_range(4, start, size) { return false; }
        for j in 0..k {
            let other = get_word(at, 1 + 2*j) as u64;
            if intersect(start, size, other, get_word(at, 2 + 2*j)) { return false; }
        }
        left -= (size + 3) & !3;
    }
    left == 0
}

unsafe fn carried_source(at: u64, slot: u32, ptr: u64, n: u32, indices: bool) -> u64 {
    if indices { return at + if slot == 50 { 32 } else { 24 }; }
    if !guest_range(4, ptr, n) { return 0; }
    let table = if slot == 47 { at + 20 }
        else if slot == 49 { at + 28 + get_word(at, 5) as u64 }
        else { return 0 };
    let count = if slot == 47 { 1 } else { get_word(table - 4, 0) };
    let mut src = table + 8 * count as u64;
    for i in 0..count {
        let start = get_word(table, 2*i) as u64;
        let length = get_word(table, 2*i + 1);
        if ptr >= start && n <= length && ptr - start <= (length - n) as u64 {
            return src + (ptr - start);
        }
        src += ((length + 3) & !3) as u64;
    }
    0
}

call!(drawRing(c, lo: u32, hi: u32, bytes: u32, draw: u32, out: u32, high: u32,
    room: u32), false, {
    let at = address(lo,hi);
    if bytes < 24 || bytes & 3 != 0 || !guest_grant(c, at, bytes, bytes as u64)
        || get_word(at, 1) != bytes { return BAD_OUTPUT; }
    let slot = get_word(at, 0);
    if !(47..=50).contains(&slot) { return UNSUPPORTED; }
    let head = if slot == 47 { 28 } else if slot == 50 { 32 } else { 24 };
    if bytes < head { return BAD_OUTPUT; }
    let mode = get_word(at, 2);
    let tail = at + head as u64;
    let first = if slot == 47 { get_word(at, 3) } else { 0 };
    let count = get_word(tail - 12, 0);
    let ty = if slot == 47 { 0 } else { get_word(tail - 8, 0) };
    let last = get_word(tail - 4, 0);
    let ptr = if slot == 48 || slot == 50 { last as u64 } else { 0 };
    if slot == 50 && get_word(at, 4) < get_word(at, 3) { return c.fail(INVALID_VALUE); }
    if c.core() {
        if (7..=9).contains(&mode) { return c.fail(INVALID_ENUM); }
        if c.objects.vao == 0 { return c.fail(INVALID_OPERATION); }
    }
    if first | count > i32::MAX as u32 { return c.fail(INVALID_VALUE); }
    if mode > 14 || slot != 47 && !matches!(ty, U8 | U16 | U32) { return c.fail(INVALID_ENUM); }
    let payload = bytes - head;
    if slot == 47 {
        if last > payload || payload - last > 3
            || !guest_range(4, get_word(at, 5) as u64, last) { return BAD_OUTPUT; }
    } else if c.client.element == 0 {
        let size = count as u64 * component_width(ty) as u64;
        if size > payload as u64 { return BAD_OUTPUT; }
        let padded = (size as u32 + 3) & !3;
        if slot == 49 {
            if last != padded || !carried_runs(tail + last as u64, payload - padded) {
                return BAD_OUTPUT;
            }
        } else if payload != padded { return BAD_OUTPUT; }
    } else if slot == 49 || payload != 0 { return BAD_BINDING; }
    record_source(c, DRAW_ARRAY, mode, first, count, ty, ptr, 1, 0, 0, draw, at, bytes,
        address(out,high), room, slot)
});

pixels!(uploadRing(c, lo: u32, hi: u32, bytes: u32), false, {
    let at = address(lo,hi);
    if bytes < 24 || bytes & 3 != 0 || !guest_grant(c, at, bytes, bytes as u64)
        || get_word(at, 1) != bytes { return BAD_OUTPUT; }
    let slot = get_word(at, 0);
    if !matches!(slot, 51 | 52) { return UNSUPPORTED; }
    let target = get_word(at, 2);
    let size = get_word(at, if slot == 51 { 3 } else { 4 });
    let present = slot == 52 || get_word(at, 4) != 0;
    let usage = get_word(at, 5);
    if slot == 51 && !matches!(usage, 0x88e0..=0x88e2 | 0x88e4..=0x88e6 | 0x88e8..=0x88ea) {
        return c.fail(INVALID_ENUM);
    }
    if size > i32::MAX as u32 { return c.fail(INVALID_VALUE); }
    let n = if present { size } else { 0 };
    if n > bytes - 24 || bytes - 24 - n > 3 { return BAD_OUTPUT; }
    if slot == 52 {
        buffer_sub(c, target, get_word(at, 3) as u64, size, at + 24, n, false)
    } else {
        let src = if present { at + 24 } else { 0 };
        buffer_store(c, target, size, src, n, usage, false, 0x103)
    }
});
