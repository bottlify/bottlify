/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! GL command processor of the opt-in worker. All offsets are words in a context's
//! own Cellar allocation. Guest pointers in the stream are addresses, never Rust pointers.
//! The sink consumes each packet synchronously and never retains a pointer across a call.
#![no_std]
#![allow(non_upper_case_globals, dead_code)]
extern crate alloc;
include!("slots.rs");
mod heap;
extern crate shader_language;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! { core::arch::wasm32::unreachable() }

extern "C" {
    fn emit(op: u32, packet: *const u32, words: u32, mode: u32) -> u32;
}

// Memory of the program is named by an offset and the origin it is counted
// from, in units of 64 KiB: zero, and the offset the address itself, below
// 4 GiB (`far.mjs`). Only the host adds them. `FAR` is the origin of the
// pointer the call was given.
const EDGE_FAR: usize = FAR + 1; // of the two arrays that have no binding
const INDEX_FAR: usize = FAR + 2;
// The run of the program's memory the record of the draw being made carries:
// its address, its bytes, and where they lie.
const CARRIED: usize = FAR - 3;
const _: () = assert!(PLANES + 32 <= CARRIED && INDEX_FAR < CURRENT_NORMAL);

unsafe fn read_guest(origin: u32, from: u32, bytes: u32, to: u32) {
    emit(43, [from, origin].as_ptr(), bytes, to);
}
unsafe fn write_guest(origin: u32, to: u32, bytes: u32, from: u32) {
    emit(48, [to, origin].as_ptr(), bytes, from);
}
/// The address itself, for a query.
fn whole(origin: u32, offset: u32) -> f64 { origin as f64 * 65536. + offset as f64 }

// Header, state of a draw, texture units, attributes, matrices, program registers.
const WIDTH: usize = 0;
const HEIGHT: usize = 1;
const UNIT: usize = 2;
const CLIENT: usize = 3;
const ARRAY: usize = 4;
const ELEMENT: usize = 5;
const MATRIX: usize = 6;
const FRONT: usize = 7;
const VP: usize = 8;
const FP: usize = 9;
const FLAGS: usize = 10;
const DEPTH: usize = 11;
const ZWRITE: usize = 12;
const MASK: usize = 13;
const SRC: usize = 14;
const DST: usize = SRC + 1;
const CULL: usize = 16;
const ALPHA: usize = 17;
const REF: usize = 18;
const BIAS: usize = 19;
const SLOPE: usize = 20;
const CLEARS: usize = 21;
const CLEARZ: usize = 22;
const UNIT_TEX: usize = 23;
const CLEAR: usize = 24;
const COLOR: usize = 28;
const VIEW: usize = 32;
const BOX: usize = 36;
const ST: usize = 40; // func, reference, read mask, write mask, fail, zfail, pass, spare
const MINZ: usize = 56;
const MAXZ: usize = 57;
const VERTEX_MASK: usize = 58;
const GENERIC_MASK: usize = 59;
const PROGRAM_V: usize = 60;
const PROGRAM_F: usize = 61;
const DRAWS: usize = 62;
const SWAPS: usize = 63;
const UNITS: usize = 64; // 8 units x 32
const ARRAYS: usize = 320; // 16 array records + 16 binding points, 8 words each
const MV: usize = 576;
const PROJ: usize = 592;
const MVP: usize = 608;
const TEX: usize = 624;
const ENV: usize = 768; // 2 stages x 256 vec4
const LOCAL: usize = 2816; // ARB descriptors, logical local uniform addresses
const RECT: usize = 4864;
const ATTR: usize = 4880;
const PIPE: usize = 5024;
// The first eight units retain their shader ABI. The other eight image
// units have state, matrices and texture-coordinate generation of their own.
const HIGH_UNITS: usize = 264320;
const HIGH_COLOURS: usize = HIGH_UNITS + 256;
const HIGH_GENERATED: usize = HIGH_COLOURS + 64;
const HIGH_TEXTURES: usize = HIGH_GENERATED + 1;
const HIGH_PLANES: usize = HIGH_TEXTURES + 1;
const HIGH_DEPTHS: usize = HIGH_PLANES + 512;
const HIGH_MATRICES: usize = HIGH_DEPTHS + 8;
// Patch state belongs to no attribute group.
const PATCHES: u32 = 0x000e;
const MAX_PATCH_VERTICES: u32 = 32;
const PATCH_VERTICES: usize = HIGH_UNITS + 2048;
const PATCH_INNER: usize = PATCH_VERTICES + 1;
const PATCH_OUTER: usize = PATCH_INNER + 2;
const ACCUM_CLEAR: usize = PATCH_VERTICES + 8;
// As with equations, only the unindexed factors belong to the attribute stack.
const FACTOR_OVERRIDES: usize = ACCUM_CLEAR + 4;
const SLOT_FACTORS: usize = FACTOR_OVERRIDES + 1; // four enums per slot, slots 1..3
const PIXEL_REPORTS: usize = SLOT_FACTORS + 12;
const CLEAR_DEPTH: usize = PIXEL_REPORTS + 1;
/// What the evaluation shader of a draw of patches is told (`glsl_tessellation.rs`).
const TESSELLATION: usize = CLEAR_DEPTH + 2;
/// Each array's last pointer call, as the command ring's block has them (`ring_words.rs`).
const POINTED: usize = TESSELLATION + 8;
/// The table of what a run leaves to the context that draws, 0 for none.
const LEAVES: usize = POINTED + ring_words::POINTED_WORDS;
/// The viewport and the layer a repeated draw is for, as whole numbers; negative for any.
const ROUTE: usize = LEAVES + 4; // the last of its four words is `assembly::WRONG_AT`
/// What the triangles of a draw being made are of: `raster::QUADS`, `raster::POLYGON` or 0.
pub const MADE_OF: usize = ROUTE + 2;
const WORDS: usize = ROUTE + 4; // keep the following scratch space aligned
const _: () = assert!(WORDS * 4 == 1041 * 1024 + 240); // as bridge.mjs places it
const _: () = assert!(HIGH_MATRICES + 512 < assembly::WORDS_END);
fn unit_at(unit: usize) -> usize {
    if unit < 8 { UNITS + unit * 32 } else { HIGH_UNITS + (unit - 8) * 32 }
}
fn generators(unit: usize) -> usize {
    if unit < 8 { GENERATED } else { HIGH_GENERATED }
}
#[no_mangle]
pub extern "C" fn context_words() -> usize { WORDS }
type State = [u32; WORDS];

const Z: u32 = 1;
const BLEND: u32 = 2;
const CULLING: u32 = 4;
const STENCIL: u32 = 8;
const SCISSOR: u32 = 16;
const ALPHA_TEST: u32 = 32;
const TWO: u32 = 64;
const OFFSET: u32 = 128;
const VERT: u32 = 256;
const FRAG: u32 = 512;
const FLAT: u32 = 2048;
const COLOR_SUM: u32 = 4096;
const SECONDARY: usize = PATCH_VERTICES - 12; // vec4 shader colour followed by the f64 guest value

// Whether a program and the capture of its vertices take a mode's primitives.
fn takes(s: &State, mode: u32) -> bool {
    buffer::feedback_accepts(s, mode) && glsl::accepts(s, mode)
}

fn native_order(s: &State, primitive: u32) -> bool {
    // A geometry shader has each primitive's vertices in the order they were given.
    if glsl::through(s) { return matches!(primitive, 0 | 1 | 4 | PATCHES); }
    primitive == 0 || (!raster::last(s) && matches!(primitive, 1 | 4))
}

fn identity(s: &mut State, at: usize) {
    for k in 0..16 { s[at+k] = if k % 5 == 0 { 1f32.to_bits() } else { 0 }; }
}
mod matrix;
mod immediate;
use immediate::eval;
mod client;
mod read_state;
mod raster;
mod reads;
mod server;
mod polygon;
mod fog;
mod lighting;
mod generation;
mod environment;
mod named;
mod shared;
mod paged;
mod pipelines;
mod assembly;
mod assembly_text;
mod glsl;
mod vao;
mod instances;
mod ring_words;
mod listed;
use listed::Listed;
mod texture;
mod texels;
mod sampler;
mod sync;
mod debug;
mod queries;
mod framebuffer;

fn fail(s: &mut State, code: u32) -> bool {
    if s[GL_ERROR] == 0 { s[GL_ERROR] = code; }
    true
}

// First attachment of a context that was already used by wglCopyContext.
// Settle only the state whose defaults depend on the drawable.
#[no_mangle]
pub extern "C" fn attach_drawable(s: &mut State, w: u32, h: u32) {
    s[WIDTH] = w;
    s[HEIGHT] = h;
    s[framebuffer::W] = w;
    s[framebuffer::H] = h;
    for r in [VIEW, BOX] {
        s[r..r + 4].copy_from_slice(&[0, 0, w, h]);
        raster::broadcast(s, r);
    }
}

#[no_mangle]
pub unsafe extern "C" fn init(state: *mut State, w: u32, h: u32) {
    let s = &mut *state;
    s.fill(0);
    attach_drawable(s, w, h);
    s[PATCH_VERTICES] = 3;
    s[PATCH_INNER..PATCH_OUTER+4].fill(1f32.to_bits());
    eval::init(s);
    texture::init(s);
    framebuffer::init(s);
    s[CURRENT_INDEX+1] = (1f64.to_bits() >> 32) as u32;
    attribute(s,SECONDARY,3,1.);
    attribute(s,CURRENT_NORMAL,2,1.);
    s[CURRENT_NORMAL+3] = 1f32.to_bits();
    for i in 0..16 { attribute(s,CURRENT_UV+4*i,3,1.); }
    s[MATRIX] = 0x1700;
    s[DEPTH] = 0x201; s[ZWRITE] = 1; raster::all_masks(s,15);
    s[SRC] = 1; s[CULL] = 0x405; s[ALPHA] = 0x207;
    s[WINDING] = 0x901;
    s[SRC_ALPHA] = 1;
    s[EQ_RGB] = 0x8006;
    s[EQ_ALPHA] = 0x8006;
    blend_plan(s);
    set_clear_depth(s, 1.);
    for i in 0..4 { attribute(s,COLOR,i,1.); }
    for i in [ST, ST+8, raster::EXT_BACK] {
        s[i] = 0x207; s[i+2] = u32::MAX; s[i+3] = u32::MAX; s[i+4..i+7].fill(0x1e00);
    }
    lighting::init(s);
    generation::init(s);
    fog::init(s);
    raster::init(s);
    buffer::pixels::init_mode(s);
    polygon::init(s);
    matrix::init(s);
    assembly::init(s);
    vao::init(s);
    for n in 0..16 {
        let t = unit_at(n);
        s[t+3] = 0x2100; s[t+4] = 0x2100; s[t+5] = 0x2100;
        s[t+6] = 1; s[t+7] = 1;
        s[t+8] = 0x1702; s[t+9] = 0x8578; s[t+10] = 0x8576;
        s[t+11] = 0x1702; s[t+12] = 0x8578; s[t+13] = 0x8576;
        s[t+14] = 0x300; s[t+15] = 0x300;
        s[t+16..t+20].fill(0x302);
    }
}

fn clipped(s: &mut State, from: usize, to: usize) {
    let w = s[framebuffer::W] as i32;
    let h = s[framebuffer::H] as i32;
    let x = s[from] as i32;
    let y = s[from+1] as i32;
    let right = x.saturating_add(s[from+2] as i32).max(0).min(w);
    let top = y.saturating_add(s[from+3] as i32).max(0).min(h);
    let left = x.max(0).min(w);
    s[to] = left as u32;
    s[to+1] = if framebuffer::offscreen(s) {y.max(0).min(h) as u32} else {(h-top) as u32};
    s[to+2] = (right-left).max(0) as u32;
    s[to+3] = (top-y.max(0).min(h)).max(0) as u32;
}

fn scissors(s: &mut State) {
    if s[FLAGS] & SCISSOR != 0 { clipped(s, BOX, RECT+4); }
    else { s[RECT+4] = 0; s[RECT+5] = 0; s[RECT+6] = s[framebuffer::W]; s[RECT+7] = s[framebuffer::H]; }
}

fn array(s: &mut State, index: usize, size: u32, ty: u32, stride: u32, offset: u32, norm: u32) {
    let at = ARRAYS+index*8;
    // No buffer reaches past 4 GiB: such an offset stays outside of any.
    let (offset, origin) = if s[ARRAY] != 0 && s[FAR] != 0 { (u32::MAX, 0) } else { (offset, s[FAR]) };
    s[at] = s[ARRAY]; s[at+1] = offset;
    s[client::record(index).1] = origin;
    s[at+2] = if stride != 0 { stride } else { client::span(size,ty) };
    s[at+3] = size; s[at+4] = ty; s[at+5] = norm; s[at+6] = stride;
    vao::pointer(s,index);
}

fn toggle(s: &mut State, at: usize, mask: u32, on: bool) {
    if on { s[at] |= mask; } else { s[at] &= !mask; }
}

fn factor(v: u32) -> bool {
    matches!(v, 0|1|0x300..=0x308|0x8001..=0x8004|0x88f9..=0x88fb|0x8589)
}

fn equation(v: u32) -> bool {
    matches!(v,0x8006..=0x8008|0x800a|0x800b)
}

fn equations(s: &State, slot: usize) -> (u32, u32) {
    let pair = (s[EQ_OVERRIDES] >> (8 * slot)) & 255;
    if pair == 0 { (s[EQ_RGB], s[EQ_ALPHA]) }
    else { (0x8000 | (pair & 15), 0x8000 | (pair >> 4)) }
}

fn set_equations(s: &mut State, slot: usize, rgb: u32, alpha: u32) {
    let pack = |r: u32, a: u32| ((r & 15) | ((a & 15) << 4)) as u8;
    let mut overrides = s[EQ_OVERRIDES].to_le_bytes();
    if slot == 0 {
        // Freeze inherited values before changing the first buffer alone.
        for pair in &mut overrides[1..] {
            if *pair == 0 { *pair = pack(s[EQ_RGB], s[EQ_ALPHA]); }
        }
        s[EQ_RGB] = rgb;
        s[EQ_ALPHA] = alpha;
    } else {
        overrides[slot] = pack(rgb, alpha);
    }
    s[EQ_OVERRIDES] = u32::from_le_bytes(overrides);
}

fn slot_factors(s: &State, slot: usize) -> [u32; 4] {
    if s[FACTOR_OVERRIDES] & (1 << slot) == 0 {
        [s[SRC], s[DST], s[SRC_ALPHA], s[DST_ALPHA]]
    } else {
        let at = SLOT_FACTORS + 4 * (slot - 1);
        [s[at], s[at+1], s[at+2], s[at+3]]
    }
}

fn override_factors(s: &mut State, slot: usize, values: [u32; 4]) {
    let at = SLOT_FACTORS + 4 * (slot - 1);
    s[at..at+4].copy_from_slice(&values);
    s[FACTOR_OVERRIDES] |= 1 << slot;
}

fn set_factors(s: &mut State, slot: Option<usize>, values: [u32; 4]) -> bool {
    if !values.iter().copied().all(factor) || values[1] == 0x308 || values[3] == 0x308 {
        return fail(s, 0x500);
    }
    match slot {
        None => s[FACTOR_OVERRIDES] = 0,
        Some(0) => {
            let old = slot_factors(s, 0);
            for i in 1..4 {
                if s[FACTOR_OVERRIDES] & (1 << i) == 0 {
                    override_factors(s, i, old);
                }
            }
        }
        Some(i) => {
            override_factors(s, i, values);
            return true;
        }
    }
    s[SRC..SRC+2].copy_from_slice(&values[..2]);
    s[SRC_ALPHA..SRC_ALPHA+2].copy_from_slice(&values[2..]);
    blend_plan(s);
    true
}

// Cache the shared factors in the low byte. The high byte selects the
// dynamic constant. The factors of a second source, 13 to 16, have their fifth bit in bits 8 and 9:
// such a blend has one target, whose word has no others beside it.
fn factors(src: u32, dst: u32, alpha: bool) -> u32 {
    let factor = |v| match v {
        0 | 1 => v,
        0x300..=0x307 => v-0x300+2,
        0x308 if alpha => 1,
        0x308 => 10,
        0x8001..=0x8004 => 11+((v-0x8001)&1),
        0x88f9 | 0x88fa => 13 + (v - 0x88f9),
        0x8589 => 15,
        0x88fb => 16,
        _ => 255,
    };
    let constant = |v| match v {
        0x8001|0x8002=>1, 0x8003|0x8004=>2, _=>0,
    };
    let kind = if alpha {0} else {constant(src)|constant(dst)};
    let from = factor(src);
    let to = factor(dst);
    if kind==3 || from==255 || to==255 { return u32::MAX; }
    (from & 15) | ((to & 15) << 4) | (from >> 4 << 8) | (to >> 4 << 9) | (kind << 24)
}

/// A draw's blend that its device or its targets cannot do, told from one that is refused.
const LEFT: u32 = u32::MAX - 1;

fn of_second(plan: u32) -> bool {
    plan & 0x300 != 0 || plan & 15 >= 13 || plan >> 4 & 15 >= 13
}

/// Whether the one target of a draw is blended by the shader's second output (GL_SRC1_*).
pub fn second_source(s: &State) -> bool {
    s[framebuffer::OUTPUTS] <= 1 && s[PIPE] >> 16 & 1 != 0
        && (of_second(s[PIPE + 4]) || of_second(s[PIPE + 15]))
}

fn blend_plan(s: &mut State) {
    s[BLEND_RGB] = factors(s[SRC], s[DST], false);
    s[BLEND_ALPHA] = factors(s[SRC_ALPHA], s[DST_ALPHA], true);
}

// Each compacted target gets one factor byte per component. Store its
// two three-bit operations above the depth-write bit in the pipeline key.
fn blend_component(plan: u32, op: u32) -> (u32, u32) {
    match op {
        // MIN/MAX ignore even unsupported factors. WebGPU requires ONE.
        0x8007 | 0x8008 => (0x11, op - 0x8005),
        0x800a => (plan, 4),
        0x800b => (plan, 5),
        _ => (plan, 1),
    }
}

// A target with no alpha has one of one, whatever lies in its storage (OpenGL 3.0, 4.1.8).
fn by_whole_alpha(plan: u32) -> u32 {
    if plan == u32::MAX { return plan; }
    let factor = |code| match code { 6 => 1, 7 | 10 => 0, _ => code };
    (plan & !255) | factor(plan & 15) | factor(plan >> 4 & 15) << 4
}

fn blend_targets(s: &mut State, mut enabled: u32) {
    let (mut rgb, mut alpha, mut ops, mut constant) = (0, 0, 0, 0);
    let mut alpha_constant = false;
    while enabled != 0 {
        let k = enabled.trailing_zeros() as usize;
        enabled &= enabled - 1;
        let slot = ((s[framebuffer::SLOTS] >> (2 * k)) & 3) as usize;
        let (color_op, alpha_op) = equations(s, slot);
        let (color_plan, alpha_plan) = if s[FACTOR_OVERRIDES] & (1 << slot) == 0 {
            (s[BLEND_RGB], s[BLEND_ALPHA])
        } else {
            let [sr, dr, sa, da] = slot_factors(s, slot);
            (factors(sr, dr, false), factors(sa, da, true))
        };
        let (color_plan, alpha_plan) = if framebuffer::opaque_target(s, k) {
            (by_whole_alpha(color_plan), by_whole_alpha(alpha_plan))
        } else { (color_plan, alpha_plan) };
        let (color, co) = blend_component(color_plan, color_op);
        let (opacity, ao) = blend_component(alpha_plan, alpha_op);
        // WebGPU has one blend constant across all targets. Reject conflicting
        // RGB requirements just as for conflicting factors on one target.
        constant |= color >> 24;
        let second = color != u32::MAX && opacity != u32::MAX && (of_second(color) || of_second(opacity));
        if second && (s[framebuffer::OUTPUTS] > 1 || !texels::blends_second() || !glsl::gives_colours(s)) {
            s[PIPE + 4] = LEFT;
            return;
        }
        if color == u32::MAX || opacity == u32::MAX || constant == 3 {
            s[PIPE + 4] = u32::MAX;
            return;
        }
        alpha_constant |= matches!(opacity & 15, 11 | 12) || matches!(opacity >> 4 & 15, 11 | 12);
        rgb |= (color & 0x3ff) << (8 * k);
        alpha |= opacity << (8 * k);
        ops |= (co | (ao << 3)) << (1 + 6 * k);
    }
    if constant == 0 && alpha_constant { constant = 1; }
    s[PIPE + 2] |= ops | (constant << 25);
    s[PIPE + 4] = rgb;
    s[PIPE + 15] = alpha;
}

fn prepare(s: &mut State) -> bool {
    let mut clients=false;
    clipped(s, VIEW, RECT);
    let f = s[FLAGS];

    let generic = if glsl::running(s) || f & VERT != 0 { s[GENERIC_MASK] } else { 0 };
    let enabled = s[VERTEX_MASK] | generic;
    s[instances::IDS]=0;
    s[instances::MASK]=0;
    for i in 0..16 {
        let from = ARRAYS + 8*i;
        let at = ATTR+i*8;
        if enabled & (1<<i) == 0 { s[at+3] = 0; continue; }
        clients |= client::needs_stage(s,from);
        s.copy_within(from..from+6, at);
        if s[from+7]!=0 { s[instances::MASK] |= 1<<i; }
    }
    if s[immediate::ACTIVE]!=0 { s[instances::MASK]=0; immediate::layout(s); }
    prepare_fragment(s);
    clients && s[immediate::ACTIVE]==0
}

fn prepare_fragment(s: &mut State) {
    scissors(s);
    let f = s[FLAGS];
    // A compact device key. Omit disabled state from it.
    s[PIPE] = framebuffer::color_plan(s);
    let depth = f & Z != 0 && framebuffer::has(s,2);
    s[PIPE+1] = if depth { s[DEPTH] } else { 0x207 };
    s[PIPE+2] = if depth { s[ZWRITE] } else { 0 };
    blend_targets(s, s[PIPE] >> 16);
    s[PIPE+3] = if f & CULLING != 0 { s[CULL] } else { 0 };
    s[DRAWS] += 1;
}

#[inline(always)]
// Queries retain the guest double. Indexed clears temporarily override only
// the device value at CLEARZ, leaving this state intact.
fn set_clear_depth(s: &mut State, value: f64) {
    let depth = value.clamp(0., 1.);
    let bits = depth.to_bits();
    s[CLEAR_DEPTH] = bits as u32;
    s[CLEAR_DEPTH + 1] = (bits >> 32) as u32;
    s[CLEARZ] = (depth as f32).to_bits();
}

// Per-context tables. A hash finds a candidate, a word comparison decides a hit.
// The last word of each pipeline is the translator's uniform/texture layout address.
const PIPELINES: usize = 8192; // 512 x 256 words
const GROUPS: usize = PIPELINES + 512 * 256; // MAX_GROUPS of these, then texture names
/// A group's pipeline and the revision of each of its textures.
const GROUP_WORDS: usize = 1 + shader::TEXTURES;
const MAX_GROUPS: usize = 4096;
const REVISIONS: usize = GROUPS + 8192 * 10; // 8192 texture names
const LIST: usize = REVISIONS + 8192; // 512 x 48 words
const SAMPLERS: usize = LIST + 512 * 48; // 8192 sampler descriptions
const N: usize = 5050;
const FIRST: usize = N + 1;
const PARAMS: usize = N + 2;
const INDICES: usize = N + 3;
const BATCH: usize = N + 4;
const SERIAL: usize = N + 5;
const UNIFORM_CAPACITY: usize = N + 6;
const KEPT_INDICES: usize = N + 7;
const KEPT_AT_START: usize = N + 8;
const REUSED_INDICES: usize = N + 9;
const KEY: usize = 5120;
const SAMPLED: usize = 5376;
const WINDING: usize = 5810;
const SRC_ALPHA: usize = 5811;
const DST_ALPHA: usize = SRC_ALPHA + 1;
const EQ_RGB: usize = 5813;
const EQ_ALPHA: usize = 5814;
// Slots 1..3 each hold two low GL enum nibbles. Zero inherits slot zero.
// Like JS, glPopAttrib restores only the unindexed equations.
const EQ_OVERRIDES: usize = 5815;
const CONSTANT: usize = 5816;
const BLEND_RGB: usize = 5820;
const BLEND_ALPHA: usize = 5821;
const CURRENT_NORMAL: usize = 6032;
const CURRENT_UV: usize = 6036; // vec4 per combined unit, only eight vertex inputs
// All glIndex variants share one double, independent of the index array.
const CURRENT_INDEX: usize = CURRENT_UV + 4*16;
const _: () = assert!(CURRENT_INDEX + 2 <= read_state::RESULT);
const GENERATED: usize = 5900; // four enables per unit
const PLANES: usize = 5904; // eight sets of four object planes

#[no_mangle]
pub unsafe extern "C" fn targets(state: *mut State, uniforms: u32, indices: u32) {
    // The adapter allocates this first page at the first bind group.
    (*state)[UNIFORM_CAPACITY] = 512 * 256;
    (*state)[PARAMS] = uniforms;
    (*state)[INDICES] = indices;
}

// Keep a list across direct ring segments until an operation can see its
// results. All client indices, bindings and uniform values are already owned.
const DEFER: usize = 5806;
const BUFFER_READS: usize = 7904; // one bit per name, 8192 bits: names apart by that share one

#[no_mangle]
pub unsafe extern "C" fn defer_draws(state: *mut State, enabled: bool) {
    (*state)[DEFER] = enabled as u32;
}

#[no_mangle]
pub unsafe extern "C" fn finish_list(state: *mut State) {
    drain(&mut *state);
}

fn mark_buffer(s: &mut State, id: u32) {
    if !named::own(id as usize) { s[BUFFER_READS+(id%8192/32) as usize] |= 1<<(id%32); }
}

/// Whether a draw not sent yet reads a buffer, or may.
fn read_by_queued(s: &State, id: usize) -> bool {
    s[BUFFER_READS + id % 8192 / 32] & (1 << (id % 32)) != 0
}

unsafe fn drain(s: &mut State) {
    if s[N] != 0 {
        let measurements = queries::record(s);
        // None waits any more, whatever becomes of them: one that stops the core stops it once.
        let count = core::mem::take(&mut s[N]);
        emit(5, s.as_ptr().add(LIST), count, measurements);
        s[BUFFER_READS..BUFFER_READS+256].fill(0);
    }
}

fn hash(key: &[u32]) -> usize {
    let mut value = 2166136261u32;
    for &word in key {
        value = (value ^ word).wrapping_mul(16777619);
    }
    (value ^ (value >> 16)) as usize
}

// A shader recompiles only on a new layout, never for a new model matrix or VBO address.
unsafe fn pipeline(s: &mut State) -> Option<usize> {
    if s[PROGRAM_F] != 0 || s[buffer::PLAN] == 0 {
        return pipeline_for_draw(s);
    }
    raster::unsampled(s);
    // An incomplete unit is disabled for this fixed-function draw only.
    let mut skipped = 0u32;
    for unit in 0..8 {
        let at = unit_at(unit);
        let mask = s[at+2];
        if mask == 0 { continue; }
        let cube = mask & 2 != 0;
        let id = s[at+cube as usize] as usize;
        if texture::numbers(s, id) != texels::FLOATS || !encoder::complete(s, id, cube) {
            skipped |= mask << (unit*2);
            s[at+2] = 0;
        }
    }
    let result = pipeline_for_draw(s);
    while skipped != 0 {
        let unit = skipped.trailing_zeros() as usize / 2;
        s[unit_at(unit)+2] = (skipped >> (unit*2)) & 3;
        skipped &= !(3 << (unit*2));
    }
    result
}

unsafe fn pipeline_for_draw(s: &mut State) -> Option<usize> {
    s[KEY] = s[PROGRAM_V];
    s[KEY+1] = s[PROGRAM_F];
    s[KEY+2] = fog::key(s);
    s[KEY+3] = framebuffer::key(s);
    s.copy_within(PIPE..PIPE+24, KEY+4);
    // Stencil reference is dynamic. Use its spare key word for fixed texgen.
    s[KEY+4+9] = generation::key(s,0);
    s[KEY+4+17] = (s[FLAGS] & FLAT) | lighting::key(s) | ((s[FLAGS]&COLOR_SUM)<<10)
        | (s[generation::MASK]<<23);
    let mut end = KEY+28;
    for i in 0..16 {
        let a = ATTR + i*8;
        if s[a+3] != 0 {
            let per_instance=s[instances::MASK] & (1<<i)!=0;
            // The key describes the interleaving, not the VBO name or base address.
            let mut root = i;
            let mut relative = 0;
            let bytes = if s[a+4] == 0x1401 { 4 } else { s[a+3]*4 };
            for j in 0..i {
                let b = ATTR + j*8;
                if s[b+3] == 0 || s[b+6] != j as u32 || s[b] != s[a] || s[b+2] != s[a+2] {
                    continue;
                }
                if per_instance != (s[instances::MASK] & (1<<j)!=0) { continue; }
                if let Some(delta) = s[a+1].checked_sub(s[b+1]) {
                    if delta <= 2048 && delta + bytes <= s[a+2] {
                        relative = delta;
                        root = j;
                        break;
                    }
                }
            }
            s[a+6] = root as u32;
            s[a+7] = relative;
            s.copy_within(a+2..a+5,end);
            // Pack normalization with the binding flags to leave room for
            // vertex subroutine indices even with eight fixed texture units.
            s[end+3] = relative*16 + root as u32 + ((per_instance as u32)<<24)
                + (s[a+5]<<25);
        } else {
            s[end..end+4].fill(0);
        }
        end += 4;
    }
    if s[PROGRAM_F] == 0 {
        for unit in 0..8 {
            let at = UNITS+32*unit;
            let words = if s[at+2] == 0 { 1 } else { 18 };
            s.copy_within(at+2..at+2+words,end);
            if words>1 {
                let binding=at+((s[at+2]&2)!=0) as usize;
                s[at+28]=encoder::base_kind(s,s[binding] as usize);
                s[end]|=s[at+28]<<8;
            }
            end += words;
        }
    }
    // Three bits per enabled coordinate. At most 254 key words fit in one slot.
    if s[GENERATED]!=0 && s[PROGRAM_V]==0 {
        s[end]=generation::key(s,1);
        s[end+1]=generation::key(s,2);
        end+=2;
    }
    // Colours kept in more than eight bits, told from a word of the same place by its top bit.
    if s[framebuffer::FORMATS] != 0 {
        s[end] = s[framebuffer::FORMATS] | 1 << 31;
        end += 1;
    }
    if glsl::running(s) {
        end = glsl::choice_key(s, end);
    }
    pipelines::find(s,end)
}

// The linked layout records only samplers the shader actually reads.
// Check their channel maps on cache hits, including texture rebinding and
// changes of base level. A fixed-function key can already fill all 254 words.
unsafe fn same_channels(s: &State, slots: *const u32) -> bool {
    if slots.is_null() { return false; }
    if slots as u32 == LOST { return true; }
    for k in 0..shader::TEXTURES {
        let word = *slots.add(shader::TEXTURES_AT + k);
        if word == 0 { continue; }
        if shader::made_for(word) != shader::key(s, shader::unit_of(k, word), word) {
            return false;
        }
    }
    true
}

/// What stands for the table of a pipeline that could not be made: its draws are not, each said
/// as it was asked for, and the program goes on.
const LOST: u32 = 1;

fn lost(s: &State, pipe: usize) -> bool {
    unsafe { pipelines::slots(s, pipe) as u32 == LOST }
}

/// The image a slot's draw reads, none of an incomplete texture. One with its levels apart is put
/// together here, which may draw what waits.
unsafe fn sampled_image(s: &mut State, k: usize, word: u32) -> Option<(usize, usize, u32)> {
    let (logical, slot) = (shader::unit_of(k, word), shader::target(word));
    let id = s[texture::binding(logical, slot)] as usize;
    let fed = s[PIPE + 7] & raster::COMPUTES == 0 && framebuffer::feeds_back(s, id);
    if fed { raster::report(s, 1 << 14, 0x8d40, id as u32); }
    if word >> 8 & (texture::DEPTH_KEY | texture::COMPARE_KEY) == texture::DEPTH_KEY
        && sampler::comparison(s, logical, id, false) != 0
    {
        raster::report(s, 1 << 13, 0x884c, 0);
    }
    let other = texture::numbers(s, id) != shader::numbers(word);
    if other { raster::report(s, 1 << 17, 0x1004, 0); }
    if slot == texture::BUFFER_SLOT && !other {
        return texture::buffer_image(s, id).map(|image| (logical, id, image));
    }
    if fed || other || (shader::shadow(word) && !texture::holds_depth(s, id))
        || (s[PROGRAM_F] != 0 && !encoder::complete(s, id, slot == 1))
    {
        return None;
    }
    if !texture::apart(s, id) { return Some((logical, id, id as u32)); }
    let mips = sampler::mips(s, logical, id) && texture::last_level(s, id, true).is_some();
    let image = texture::whole(s, id, mips);
    if image.is_none() { glsl::lose("a texture a shader reads is not held by the device"); }
    image.map(|image| (logical, id, image))
}

unsafe fn bindings(s: &mut State, pipeline: usize, layout: *const u32) -> Option<usize> {
    if s[PIPE+2] & 1 != 0 { framebuffer::hold_depth(s, false); }
    let mut read = [None; shader::TEXTURES];
    for (k, image) in read.iter_mut().enumerate() {
        let word = *layout.add(k);
        if word != 0 { *image = sampled_image(s, k, word); }
    }
    s[KEY] = pipeline as u32+1;
    for (k, one) in read.into_iter().enumerate() {
        let shadow = shader::shadow(*layout.add(k));
        s[SAMPLED+k] = one.map_or(u32::MAX, |(_, _, image)| image);
        s[KEY+1+k] = one.map_or(0, |(logical, id, _)| sampler::revision(s, k, logical, id, shadow));
    }
    let h = hash(&s[KEY..KEY+GROUP_WORDS]);
    for step in 0..MAX_GROUPS {
        let id = (h + step) & (MAX_GROUPS - 1);
        let base = GROUPS + id*GROUP_WORDS;
        if s[base] == 0 {
            s.copy_within(KEY..KEY+GROUP_WORDS,base);
            s[texture::BOUND_GROUPS] = 1;
            emit(14, s.as_ptr().add(SAMPLED), pipeline as u32, id as u32);
            return Some(id);
        }
        if s[base..base+GROUP_WORDS] == s[KEY..KEY+GROUP_WORDS] { return Some(id); }
    }
    drain(s);
    s[GROUPS..texture::NAMES].fill(0);
    emit(15, s.as_ptr(), 0, 0);
    bindings(s,pipeline,layout)
}

// The high half of the pipeline word is the vertex source. Zero selects
// the streaming u32 index arena. Nonzero names select native element buffers.
const NON_INDEXED: u32 = 0x8000;
const SHORT_INDEX: u32 = 0x2000;
const FAR_ELEMENT: u32 = 0x4000; // with a place in the encoder's list, not a name (`element`)
const INDEX_CAPACITY: u32 = 2097152;

unsafe fn reserve(s: &mut State, count: u32) -> Option<()> {
    if count > INDEX_CAPACITY || s[INDICES] == 0 || s[PARAMS] == 0 { return None; }
    if s[FIRST] + count > INDEX_CAPACITY || s[BATCH] > 8388608-2048 {
        drain(s);
        emit(16, s.as_ptr(), 0, 0);
        s[FIRST] = 0;
        s[KEPT_INDICES..=REUSED_INDICES].fill(0);
        s[BATCH] = 0;
    }
    Some(())
}

/// The mode of a call the graphics worker plays by itself, not out of a ring:
/// what it reads of the program's memory is lent for it.
const LENT: u32 = 3;
/// What `client_indices` answers for a list neither handed over nor kept: the
/// host has asked for it again, and this draw of it is lost.
const LACKED: u32 = u32::MAX;

/// Of a list's indices: they follow its words, and are the list's own.
const HERE: u32 = 5;

unsafe fn client_indices(s: &mut State, p: &[u32], mode: u32, width: u32) -> Option<u32> {
    let count = p[1];
    if mode > HERE || p.len() < 4 { return None; }
    reserve(s,count)?;
    let mut first = s[FIRST];
    let base = s[INDICES] as *mut u32;
    let dest = base.add(first as usize);
    let bytes = (count*width) as usize;
    if matches!(mode, 0 | 2 | HERE) {
        if (p.len()-4)*4 < bytes { return None; }
        if mode == 0 && width == 4 && s[5804]!=0 {
            first = encoder::resident(&mut *(s[5804] as *mut encoder::Encoder),p.as_ptr(),
                base,first);
        } else {
            core::ptr::copy_nonoverlapping(p.as_ptr().add(4) as *const u8,dest as *mut u8,bytes);
        }
    }
    if mode == 4 {
        emit(18,p.as_ptr(),first,bytes as u32);
    } else if !matches!(mode, 0 | HERE) {
        first = emit(17,p.as_ptr(),first,mode) as u32;
        if first == LACKED { return Some(first); }
        if first > s[FIRST] { return None; }
    }
    // A hit in the retained cache already names expanded indices.
    if first < s[KEPT_AT_START] { s[REUSED_INDICES] = 1; }
    if first == s[FIRST] {
        if width != 4 {
            for i in (0..count as usize).rev() {
                let v = if width==2 { *(dest as *const u16).add(i) as u32 }
                    else { *(dest as *const u8).add(i) as u32 };
                *dest.add(i) = v;
            }
        }
        s[FIRST] += count;
        // The transport can issue a later packet that names this exact
        // interval. The in-thread u32 cache also reuses matching bytes.
        if (1..=3).contains(&mode) || (mode == 0 && width == 4 && s[5804] != 0) {
            s[KEPT_INDICES] = s[FIRST];
        }
    }
    Some(first)
}

unsafe fn elements(s: &mut State, primitive: u32, p: &[u32], mode: u32) -> bool {
    let mut taken = false;
    let done = draw_elements(s, primitive, p, mode, &mut taken);
    if !taken { leave_elements(s, p, mode); }
    done
}

// The sender counts a list it handed over as kept here whether or not its
// draw is made, and only names it at the next one.
unsafe fn leave_elements(s: &State, p: &[u32], mode: u32) {
    let width = instances::index_size(p[2]);
    if !matches!(mode, 0 | HERE) && s[ELEMENT] == 0 && width != 0 && (p[1] as i32) > 0 {
        emit(62, p.as_ptr(), p[1] * width, mode);
    }
}

unsafe fn draw_elements(s: &mut State, primitive: u32, p: &[u32], mode: u32, taken: &mut bool)
    -> bool {
    let count = p[1];
    if (count as i32) < 0 { return fail(s,0x501); }
    let width = match p[2] {
        0x1401 => 1, 0x1403 => 2, 0x1405 => 4, _ => return fail(s,0x500),
    };
    if primitive>PATCHES {return fail(s,0x500);}
    if !takes(s,primitive) {return fail(s,0x502);}
    if count==0 {return true;}
    // With no vertex array nothing is drawn, and a list of the program's memory is not lent.
    if s[ELEMENT]==0 && mode==LENT && s[VERTEX_MASK]&1==0 {return true;}
    if !buffer::mapped::draw_ready(s,true){return true;}
    if encoder::modelled(s) {
        framebuffer::ready(s);
        return client::lend_elements(s,p,mode,width,taken);
    }
    let rings=polygon::needed(s,primitive);
    let expanded=if rings || native_order(s,primitive){0}else{
        let Some(n)=glsl::spread(s,primitive,count) else{return false;};
        if n==0{return true;}
        n
    };
    let mut source=s[ELEMENT];
    // Preserve native aligned lists. Legacy order, unaligned/byte indices and
    // CPU vertex inputs all need the actual index values during this call.
    let capturing = buffer::feedback_running(s) || glsl::through(s);
    if source!=0 && !capturing && s[instances::RESTART]==0 && !rings && expanded==0 && width!=1 && p[3]%width==0
        && (s[instances::IDS+1] as i32)>=0 && !(primitive==0 && raster::large(s)) && !client::enabled(s){
        s[instances::NATIVE]=s[instances::IDS+1];
        source=encoder::element(s,source);
        if reserve(s,0).is_none(){return false;}
        if width==2 {source|=SHORT_INDEX;}
        return draw(s,primitive,p[3]/width,count,source).is_some();
    }
    if reserve(s,count+expanded*(1+capturing as u32)).is_none(){return false;}
    let first=if source==0{
        let Some(at)=client_indices(s,p,mode,width) else{return false;};
        *taken=true;
        if at==LACKED{return true;}
        at
    }else{
        let address=buffer::read_current(s,source as usize,p[3],count*width);
        if address==0{return false;}
        let start=s[FIRST];
        let dest=(s[INDICES] as *mut u32).add(start as usize);
        for k in 0..count {
            let src=(address+k*width) as *const u8;
            dest.add(k as usize).write(match width {
                1=>*src as u32,
                2=>src.cast::<u16>().read_unaligned() as u32,
                _=>src.cast::<u32>().read_unaligned(),
            });
        }
        s[FIRST]+=count;
        source=0;
        start
    };
    if s[instances::RESTART]!=0 {
        if let Some(ok)=instances::restart(s,primitive,width,first,count){return ok;}
    }
    if s[instances::IDS+1]!=0 {
        // Extended indexed calls use private indices (mode 4) or a fresh
        // copy from the GL store. Never mutate a retained ring interval.
        let base=s[instances::IDS+1] as i32;
        let dest=(s[INDICES] as *mut u32).add(first as usize);
        for id in core::slice::from_raw_parts_mut(dest,count as usize){
            let Some(v)=id.checked_add_signed(base) else {return fail(s,0x501);};
            *id=v;
        }
    }
    if expanded!=0{return immediate::sequence(s,primitive,first,count,true);}
    draw(s,primitive,first,count,source).is_some()
}

unsafe fn arrays(s: &mut State, primitive: u32, first: u32, count: u32) -> bool {
    if (count as i32)<0 || (first as i32)<0 { return fail(s,0x501); }
    if primitive>PATCHES {return fail(s,0x500);}
    if !takes(s,primitive) {return fail(s,0x502);}
    if count!=0 && !buffer::mapped::draw_ready(s,false){return true;}
    if encoder::modelled(s) {
        if count!=0 {
            framebuffer::ready(s);
            client::lend(s,first,first.saturating_add(count-1));
        }
        return true;
    }
    if !native_order(s,primitive) && !polygon::needed(s,primitive) { return immediate::sequence(s,primitive,first,count,false); }
    if count == 0 { return true; }
    if reserve(s,0).is_none() { return false; }
    draw(s,primitive,first,count,NON_INDEXED).is_some()
}

unsafe fn draw(s: &mut State, primitive: u32, mut first: u32, mut count: u32, source: u32) -> Option<()> {
    if !framebuffer::ready(s) || !framebuffer::has(s,7) {return Some(());}
    pipelines::make_room(s);
    if framebuffer::takes_whole(s) && !glsl::gives_colours(s) {
        raster::report(s, 1 << 18, 0x1005, 0);
        return Some(());
    }
    if glsl::running(s) {
        // Polygon CPU clipping only knows fixed positions.
        if polygon::needed(s,primitive) { return None; }
        if !glsl::select(s) { return Some(()); }
        // A draw that writes buffers has a pass of its own: no other may read them in it.
        if !glsl::kept(s).is_empty() {
            alone(s);
            buffer::mapped::refresh_all(s);
            glsl::ready_kept(s);
        }
    } else if !assembly::select(s,0,s[FLAGS]&VERT!=0) || !assembly::select(s,1,s[FLAGS]&FRAG!=0) {
        return None;
    }
    if queries::skip(s) { return Some(()); }
    let phase = buffer::feedback_phase(s);
    let through = glsl::through(s);
    let recalled = !through && buffer::recalled(s).is_some();
    if !through && buffer::feedback_running(s) && glsl::running(s) && phase != buffer::Phase::Drawn {
        if recalled {
            glsl::lose("a capture of what was captured after a geometry shader, through none: how many \
                vertices that is only the device knows");
        } else {
            glsl::capture(s, first, count, source != NON_INDEXED)?;
        }
    }
    if phase == buffer::Phase::Captured { return Some(()); }
    if !through { queries::generated(s, primitive, count); }
    if raster::discard(s) && !(through && glsl::wanted(s)) { return Some(()); }
    if recalled && glsl::recall(s, first).is_none() { return None; }
    let (primitive, source) = if through {
        let Some(kind) = glsl::made(s, first, count, source != NON_INDEXED) else { return Some(()) };
        if raster::discard(s) { return Some(()); }
        (first, count) = (0, 1);
        (kind, NON_INDEXED)
    } else { (primitive, source) };
    let clients=prepare(s);
    if through {
        // Its vertices are none of the program's arrays, and the instances are made already.
        for k in 0..16 { s[ATTR + k * 8 + 3] = 0; }
        s[instances::MASK] = 0;
    }
    let clients = clients && !through;
    // Pipeline key and adapter both use 0 for triangle lists.
    if s[PIPE+4]==LEFT {
        glsl::lose("a draw blending by the fragment shader's second output (GL_SRC1_*): it has more than one draw buffer, no program of GLSL or a device without dual-source-blending");
        return Some(());
    }
    if s[PIPE+4]==u32::MAX || s[PIPE+15]==u32::MAX { return None; }
    s[PIPE+7] = (if (s[WINDING]==0x900)!=framebuffer::offscreen(s) { 4 } else { 0 })
        | match primitive { 0 => 1, 1 => 2, _ => 0 } | if !through { 0 } else if glsl::made_by_tessellator(s) { raster::THROUGH_TESSELLATED } else { raster::THROUGH };
    if s[MADE_OF] != 0 && glsl::counts_primitives(s) { s[PIPE+7] |= s[MADE_OF]; }
    if primitive>=4 && s[PIPE+3]==0x408 { return Some(()); }
    if through {
        let times = core::mem::take(&mut s[instances::COUNT]);
        let drawn = routed(s, primitive);
        s[instances::COUNT] = times;
        return drawn;
    }
    if nowhere(s) { return Some(()); }
    let rings=polygon::needed(s,primitive);
    let count=if rings {
        // Ignore an incomplete tail before inspecting client or buffer indices.
        let n=match primitive {4=>count-count%3,7=>count&!3,8=>count&!1,_=>count};
        if n<3 {return Some(());}
        n
    } else {count};
    immediate::rewind(s);
    if s[instances::MASK]!=0 {client::instance_inputs(s)?;}
    if clients {client::stage(s,&mut first,count,source)?;}
    if recalled && (rings || clients) {
        glsl::lose("a draw of what was captured after a geometry shader: as outlines, or with arrays in the \
            program's own memory");
        return Some(());
    }
    if rings {
        return polygon::draw_rings(s,primitive,first,count,source);
    }
    if primitive==0 && source==0 && raster::large(s) && glsl::reads_vertex_id(s) {
        // Point sprites consume the native instance index as a vertex ID.
        // Keep the original index for shaders that observe it. These
        // non-indexed submits cannot overwrite the remaining index words.
        if first.checked_add(count)?>s[FIRST] {return None;}
        let ids=(s[INDICES] as *const u32).add(first as usize);
        for k in 0..count {
            reserve(s,0)?;
            submit(s,0,*ids.add(k as usize),1,NON_INDEXED)?;
        }
        return Some(());
    }
    submit(s,primitive,first,count,source)
}

/// Whether a draw has no part of its target, which is counted.
fn nowhere(s: &mut State) -> bool {
    let none = s[RECT+2] == 0 || s[RECT+3] == 0 || s[RECT+6] == 0 || s[RECT+7] == 0;
    s[5805] += none as u32;
    none
}

/// The draw of what a geometry shader or a tessellator made: once, or where the geometry shader
/// chooses, once for each viewport and each layer, each keeping the primitives sent to it.
unsafe fn routed(s: &mut State, primitive: u32) -> Option<()> {
    let (viewports, layers) = glsl::routes(s);
    let layers = if layers { framebuffer::layers(s) } else { 0 };
    let mut drawn = Some(());
    for viewport in 0..if viewports { raster::VIEWPORTS } else { 1 } {
        raster::swap_viewport(s, viewport);
        clipped(s, VIEW, RECT);
        scissors(s);
        if !nowhere(s) {
            for layer in 0..layers.max(1) {
                if layer != 0 { framebuffer::select_layer(s, layer); }
                s[ROUTE] = if viewports { viewport as u32 } else { u32::MAX };
                s[ROUTE+1] = if layers != 0 { layer } else { u32::MAX };
                drawn = drawn.and_then(|_| submit(s, primitive, 0, 1, NON_INDEXED));
            }
            if layers > 1 { framebuffer::select_layer(s, 0); }
        }
        raster::swap_viewport(s, viewport);
    }
    clipped(s, VIEW, RECT);
    scissors(s);
    drawn
}

unsafe fn submit(s:&mut State,primitive:u32,mut first:u32,count:u32,mut source:u32)->Option<()> {
    raster::primitive(s,primitive);
    if s[PIPE+7]&8!=0 && source!=NON_INDEXED {
        if source!=0 {return None;}
        immediate::point_instances(s,first,count)?;
        source=NON_INDEXED;
        first=0;
    }
    lighting::prepare(s);
    let split=raster::plan(s,primitive==4);
    let pipe = pipeline(s)?;
    if lost(s, pipe) { return Some(()); }
    // The device takes the count from where `glsl::recall` left it.
    let recalled = s[PIPE+7] & raster::THROUGH == 0 && buffer::recalled(s).is_some();
    queue_draw(s,pipe,split,first,count,source)?;
    if recalled {
        s[LIST + 48*(s[N] as usize - 1) + 1] |= instances::RECALLED;
        alone(s);
    }
    if s[PIPE+7] & raster::THROUGH != 0 || !glsl::kept(s).is_empty() {
        glsl::bind_kept(s, pipe);
        alone(s);
    }
    Some(())
}

// What was drawn before is sent, and what comes is another pass.
unsafe fn alone(s: &mut State) {
    drain(s);
    emit(45, core::ptr::null(), 0, 0);
}

// Where a draw's uniforms go in the parameters, and where the next one's do.
unsafe fn uniform_room(s: &mut State, bytes: u32) -> (u32, u32) {
    let end = s[BATCH] + ((bytes + 255) & !255);
    if end > s[UNIFORM_CAPACITY] {
        // Every native bind group captures the exact parameter buffer.
        // Consume queued packets before the old bindings disappear.
        drain(s);
        s[GROUPS..texture::NAMES].fill(0);
        s[texture::BOUND_GROUPS] = 0;
        let capacity = end.next_power_of_two();
        emit(93, s.as_ptr(), capacity, 0);
        s[UNIFORM_CAPACITY] = capacity;
    }
    (s[BATCH], end)
}

unsafe fn queue_draw(s:&mut State,pipe:usize,split:bool,first:u32,count:u32,source:u32)->Option<()> {
    let slots = pipelines::slots(s,pipe);
    let vectors = *slots.add(shader::COUNT_AT);
    if vectors == 0 || vectors > shader::VECTORS as u32 { return None; }
    // A program of GLSL has its own before them.
    let lead = *slots.add(shader::LEAD_AT);
    let whole = lead + vectors;
    let (_, end) = uniform_room(s, whole*16);
    let stride = end - s[BATCH];
    let mut group = bindings(s,pipe,slots.add(shader::TEXTURES_AT))?;
    let reference = s[PIPE+9];
    let other = if split {
        let back = raster::second(s)?;
        // The second binding can wrap the group table, invalidating the first.
        group = bindings(s,pipe,slots.add(shader::TEXTURES_AT))?;
        Some(back)
    } else {None};
    let at = LIST + 48*s[N] as usize;
    s[at] = pipe as u32 | (source<<16);
    s[at+1] = group as u32;
    s[at+2] = s[BATCH];
    s[at+3] = first;
    s[at+4] = count;
    s[at+5] = reference;
    if s[PIPE+7] & raster::PIXELS != 0 {
        // Raster Z has already passed through the depth range.
        s[at+6] = 0;
        s[at+7] = 1f32.to_bits();
    } else {
        raster::clip_remap(s);
        s.copy_within(MINZ..MAXZ+1,at+6);
    }
    s.copy_within(RECT..RECT+8,at+8);
    reads::draw(s,source,first,count);
    let mut out = at+16;
    for i in 0..16 {
        let a = ATTR+i*8;
        if s[a+3] != 0 && s[a+6] == i as u32 {
            s[out] = s[a];
            s[out+1] = s[a+1];
            out += 2;
        }
    }
    let block = s[at+2];
    let written = (s[PARAMS]+block) as *mut u32;
    if lead != 0 { glsl::fill(s, written); }
    uniforms(s, slots, vectors as usize, written.add(4 * lead as usize));
    // A surface lit twice, a shadow volume's two faces: the draw before had
    // the same bits. What lies ahead of the cursor is this arena's own, so
    // equal words there are the block, whichever draw wrote them.
    let words = whole as usize * 4;
    if block >= stride
        && core::slice::from_raw_parts(written, words)
            == core::slice::from_raw_parts(written.sub(stride as usize / 4), words)
    {
        s[at+2] = block - stride;
    } else {
        s[BATCH] = end;
    }
    if let Some(back)=other {return raster::split(s,at,out,back);}
    if s[instances::COUNT]|s[instances::NATIVE]!=0 {instances::packet(s,at)?;}
    s[N] += 1;
    if s[N] == 512 { drain(s); }
    Some(())
}

fn changed(s: &mut State) -> bool {
    let name = s[UNIT_TEX] as usize;
    if name > texture::LINE { return false; }
    *texture::field(s, texture::revision(name)) = texture::serial(s);
    true
}


// Preserve the original value for typed queries. Shader uniforms use the f32 mirror.
const WIDE: usize = 7760;
fn wide(at: usize) -> usize {
    if at==SECONDARY { return SECONDARY+4; }
    WIDE + if at == COLOR { 0 } else { 8+2*(at-CURRENT_NORMAL) }
}
fn attribute(s: &mut State, at: usize, i: usize, value: f64) {
    let dst = wide(at)+2*i;
    s[dst] = value.to_bits() as u32;
    s[dst+1] = (value.to_bits()>>32) as u32;
    s[at+i] = (value as f32).to_bits();
}
fn coordinates(s: &mut State, target: u32, p: &[u32], start: usize, n: usize) -> bool {
    if p.len() < start+n { return false; }
    let unit = target.wrapping_sub(0x84c0) as usize;
    if unit >= 16 {
        if s[GL_ERROR] == 0 { s[GL_ERROR] = 0x500; }
        return true;
    }
    let at = CURRENT_UV+4*unit;
    for i in 0..4 {
        let v = if i<n { f32::from_bits(p[start+i]) as f64 } else if i==3 { 1. } else { 0. };
        attribute(s,at,i,v);
    }
    true
}

// The bridge packs both scalar and vector light model arguments as doubles.
const LIGHT_MODEL_DIRECT: u32 = 1028;

// Scalar context methods without shared command slots (bridge.mjs).
const glVertex4f: u32 = 1047;
const glTexCoord3f: u32 = 1048;
const glEnablei: u32 = 1049;
const glDisablei: u32 = 1050;
const glColorMaski: u32 = 1051;
const glRasterPos2f: u32 = 1052;
const glRasterPos3f: u32 = 1053;
const glRasterPos4f: u32 = 1054;
const glWindowPos3f: u32 = 1055;
const glClipControl: u32 = 1056;
const glTexImage1D: u32 = 1057;
const glTexSubImage1D: u32 = 1058;
const glViewportArrayv: u32 = 1059;
const glScissorArrayv: u32 = 1060;
const glDepthRangeArrayv: u32 = 1061;

const glCallList: u32 = 1062;
const glListBase: u32 = 1063;
const glCallLists: u32 = 1064;
const glPushAttrib: u32 = 1065;
const glPopAttrib: u32 = 1066;
const glMap1f: u32 = 1067;
const glMapGrid1f: u32 = 1068;
const glEvalCoord1f: u32 = 1069;
const glEvalPoint1: u32 = 1070;
const glEvalMesh1: u32 = 1071;
const glIndexi: u32 = 1072;
const glCopyTexSubImage3D: u32 = 1073;
const glClampColor: u32 = 1074;
const glPatchParameteri: u32 = 1075;
const glPatchParameterfv: u32 = 1076;
const glLogicOp: u32 = 1077;
const glClearAccum: u32 = 1078;
const glBlendEquationSeparatei: u32 = 1079;
const glMap2f: u32 = 1080;
const glBlendFuncSeparatei: u32 = 1081;
const glEvalCoord2f: u32 = 1082;
const glMapGrid2f: u32 = 1083;
const glEvalPoint2: u32 = 1084;
const glAccum: u32 = 1085;
const glEvalMesh2: u32 = 1086;
const glEdgeFlag: u32 = 1087;
const COMPRESSED_1D: u32 = 1088;

// Display lists own copies of packet operands. The sorted directory and the
// pending definition have separate allocations so a replacement can still
// call its old definition until EndList publishes the new one.
mod lists {
    use super::*;
    use listed::Instances;

    pub const BASE: usize = assembly::WORDS_END - 10;
    pub const INDEX: usize = BASE + 1;
    pub const MODE: usize = BASE + 2;
    const DEPTH: usize = BASE + 3;
    pub(super) const TABLE: usize = BASE + 4;
    const PENDING: usize = TABLE + 3;
    const _: () = assert!(PENDING + 3 <= assembly::WORDS_END);
    pub const LIMIT: u32 = 64;

    // A group owns the directory and its published command packets. The
    // pending body, compilation mode, list base and call stack remain local.
    fn directory(s: &State) -> &[u32] {
        match texture::list_directory(s) {
            Some(ptr) => unsafe { &*ptr },
            None => &s[TABLE..TABLE+3],
        }
    }

    fn edit_directory(s: &mut State) -> &mut [u32] {
        match texture::list_directory(s) {
            Some(ptr) => unsafe { &mut *ptr },
            None => &mut s[TABLE..TABLE+3],
        }
    }

    // Each growable buffer uses three state words: address, length and
    // capacity in words. Directory entries are [name, packet address, length].
    unsafe fn extend(buf: &mut [u32], extra: usize) -> Option<&mut [u32]> {
        let old = buf[1] as usize;
        let len = old.checked_add(extra)?;
        if len > buf[2] as usize {
            let cap = len.max(32).checked_next_power_of_two()?;
            if cap > isize::MAX as usize / 4 { return None; }
            let ptr = emit(38, core::ptr::null(), (cap * 4) as u32, 0);
            if ptr == 0 { return None; }
            if old != 0 {
                core::ptr::copy_nonoverlapping(buf[0] as *const u32, ptr as *mut u32, old);
            }
            vao::give(buf[0]);
            buf[0] = ptr;
            buf[2] = cap as u32;
        }
        buf[1] = len as u32;
        Some(core::slice::from_raw_parts_mut(buf[0] as *mut u32, len))
    }

    unsafe fn entries(s: &State) -> &[[u32; 3]] {
        let dir = directory(s);
        if dir[1] == 0 { return &[]; }
        core::slice::from_raw_parts(dir[0] as *const [u32; 3], dir[1] as usize / 3)
    }

    unsafe fn lookup(s: &State, name: u32) -> Option<[u32; 3]> {
        let table = entries(s);
        table.binary_search_by_key(&name, |row| row[0]).ok().map(|i| table[i])
    }

    unsafe fn insert(s: &mut State, first: u32, count: usize) -> bool {
        let pos = entries(s).partition_point(|row| row[0] < first) * 3;
        let Some(n) = count.checked_mul(3) else { return false; };
        let Some(table) = extend(edit_directory(s), n) else { return false; };
        table.copy_within(pos..table.len()-n, pos+n);
        for (i, row) in table[pos..pos+n].chunks_exact_mut(3).enumerate() {
            row.copy_from_slice(&[first + i as u32, 0, 0]);
        }
        true
    }

    fn allowed(s: &mut State) -> bool {
        if s[read_state::CORE] != 0 || s[immediate::ACTIVE] != 0 {
            fail(s, 0x502);
            return false;
        }
        true
    }

    #[no_mangle]
    pub unsafe extern "C" fn gen_lists(s: &mut State, count: i32) -> u32 {
        if !allowed(s) || count == 0 { return 0; }
        if count < 0 { fail(s, 0x501); return 0; }
        let mut first = 1u64;
        for &[name, ..] in entries(s) {
            if first + count as u64 <= name as u64 { break; }
            first = name as u64 + 1;
        }
        if first + count as u64 > 1u64 << 32 || !insert(s, first as u32, count as usize) {
            fail(s, 0x505);
            return 0;
        }
        texture::mark_group_used(s);
        first as u32
    }

    #[no_mangle]
    pub unsafe extern "C" fn is_list(s: &mut State, name: u32) -> bool {
        allowed(s) && lookup(s, name).is_some()
    }

    #[no_mangle]
    pub unsafe extern "C" fn delete_lists(s: &mut State, first: u32, count: i32) {
        if !allowed(s) || count == 0 { return; }
        if count < 0 { fail(s, 0x501); return; }
        let table = entries(s);
        let start = table.partition_point(|row| row[0] < first);
        let end = table.partition_point(|row| (row[0] as u64) < first as u64 + count as u64);
        if start == end { return; }
        for row in &table[start..end] { vao::give(row[1]); }
        let ptr = directory(s)[0] as *mut [u32; 3];
        core::ptr::copy(ptr.add(end), ptr.add(start), table.len()-end);
        edit_directory(s)[1] -= ((end-start)*3) as u32;
    }

    pub(super) unsafe fn release_directory(dir: &[u32]) {
        let p = dir[0] as *const [u32; 3];
        for i in 0..dir[1] as usize / 3 { vao::give((*p.add(i))[1]); }
        vao::give(dir[0]);
    }

    #[no_mangle]
    pub unsafe extern "C" fn release_lists(s: &mut State) {
        // Promotion moved a shared directory out of these local words.
        release_directory(&s[TABLE..TABLE+3]);
        vao::give(s[PENDING]);
        s[INDEX..PENDING+3].fill(0);
    }

    #[no_mangle]
    pub extern "C" fn new_list(s: &mut State, name: u32, mode: u32) {
        if !allowed(s) { return; }
        if s[INDEX] != 0 { fail(s, 0x502); return; }
        if name == 0 { fail(s, 0x501); return; }
        if !matches!(mode, 0x1300 | 0x1301) { fail(s, 0x500); return; }
        texture::mark_group_used(s);
        s[INDEX] = name;
        s[MODE] = mode;
    }

    #[no_mangle]
    pub unsafe extern "C" fn end_list(s: &mut State) {
        if !allowed(s) { return; }
        let name = s[INDEX];
        if name == 0 { fail(s, 0x502); return; }
        if lookup(s, name).is_none() && !insert(s, name, 1) {
            fail(s, 0x505);
            vao::give(s[PENDING]);
        } else {
            let i = entries(s).partition_point(|row| row[0] < name);
            let row = &mut *(directory(s)[0] as *mut [u32; 3]).add(i);
            vao::give(row[1]);
            *row = [name, s[PENDING], s[PENDING+1]];
        }
        s[PENDING..PENDING+3].fill(0);
        s[INDEX] = 0;
        s[MODE] = 0;
    }

    // Only the list interpreter can pass private pixel bytes to image().
    // An ordinary command stream always contains guest addresses.
    pub(super) fn playing(s: &State) -> bool { s[DEPTH] != 0 }

    /// A call of a list's that is the core's own: an image of layers, and its texels as they were.
    const VOLUME: u32 = 1100;

    /// Keeps the image of such a call in the list being made, in the program's own format and with
    /// no room between its rows; false where none is. `args` as `texture::listed_volume` reads them.
    pub unsafe fn save_volume(s: &mut State, args: [u32; 11], pixels: u32) -> bool {
        if s[INDEX] == 0 || playing(s) { return false; }
        let [_, t, _, _, _, _, w, h, d, format, ty] = args;
        // What the call has wrong it is refused for when the list is called.
        let (source, rows, stride) = buffer::pixels::volume_upload(s, w, h, d, t == 0x8c18, format, ty, pixels)
            .unwrap_or_default();
        let row = if source == 0 { 0 } else { rows.bytes_of(w, format, ty) };
        let Some(bytes) = h.checked_mul(d).and_then(|n| n.checked_mul(row)).filter(|&n| n < 1 << 30) else {
            fail(s, 0x505);
            return true;
        };
        let start = s[PENDING + 1] as usize;
        let len = 12 + bytes.div_ceil(4) as usize;
        let (from_store, origin) = (s[buffer::pixels::UNPACK] != 0, s[FAR]);
        let Some(words) = extend(&mut s[PENDING..PENDING + 3], len + 3) else { fail(s, 0x505); return true; };
        let packet = &mut words[start..];
        packet[..3].copy_from_slice(&[VOLUME, 0, len as u32]);
        packet[3..14].copy_from_slice(&args);
        packet[14] = if row == 0 { 0 } else { 1 + rows.swap as u32 };
        let payload = packet[3..].as_ptr();
        let to = payload.add(12) as u32;
        for k in 0..if row == 0 { 0 } else { h * d } {
            let from = source + k / h * stride + k % h * rows.stride;
            if from_store { core::ptr::copy_nonoverlapping(from as *const u8, (to + k * row) as *mut u8, row as usize); }
            else { read_guest(origin, from, row, to + k * row); }
        }
        if s[MODE] == 0x1301 {
            s[DEPTH] += 1;
            run(s, VOLUME, 0, core::slice::from_raw_parts(payload, len));
            s[DEPTH] -= 1;
        }
        true
    }

    unsafe fn save_image(s: &mut State, op: u32, p: &[u32]) -> Result<bool, u32> {
        let compressed = matches!(op, 1001 | 1021);
        let update = matches!(op, 1008 | 1021);
        let n = if op == 1001 { 8 } else { 9 };
        let target = p[0];
        if target == 0x8c18 {
            let args = if update { [1, target, p[1], p[2], 0, p[3], p[4], 1, p[5], p[6], p[7]] }
                else { [0, target, p[1], p[2], p[5], 0, p[3], 1, p[4], p[6], p[7]] };
            save_volume(s, args, p[8]);
            return Ok(true);
        }
        if !update && matches!(target, 0x8064 | 0x851b | 0x84f7 | 0x8c19) {
            // Proxy queries execute now, without reading any image.
            return Ok(false);
        }
        let face = match target {
            0xde1 | 0x84f5 => 0,
            0x8515..=0x851a => (target - 0x8515) as usize,
            _ => return Err(0x500),
        };
        if texture::missing(s, target) { return Err(0x500); }
        let id = texture::flat(s, target)
            .unwrap_or_else(|| s[unit_at(s[UNIT] as usize) + 1] as usize);
        let (w, h) = if update { (p[4], p[5]) } else { (p[3], p[4]) };
        if p[1] >= 14 || w > 8192 || h > 8192 || (!update && p[5] != 0) {
            return Err(0x501);
        }
        if !update && encoder::immutable(s, id) != 0 { return Err(0x502); }
        let internal = if update {
            if !encoder::validate_update(s, id, p, compressed) { return Ok(true); }
            encoder::image_level(s, id, face, p[1]).2
        } else { p[2] };
        let fmt = buffer::pixels::rgba_bytes(internal, p[6], p[7]);
        let ty = p[7];
        let size = if compressed {
            if !(0x83f0..=0x83f3).contains(&internal) { return Err(0x500); }
            if update && (p[2] | p[3]) & 3 != 0 { return Err(0x501); }
            let bytes = w.div_ceil(4) * h.div_ceil(4) * if internal <= 0x83f1 { 8 } else { 16 };
            if p[n-2] != bytes { return Err(0x501); }
            Some(bytes)
        } else { None };
        let (source, rows) = if w == 0 || h == 0 || p[n-1] == 0 && s[buffer::pixels::UNPACK] == 0 {
            (0, buffer::pixels::Rows::default())
        } else {
            buffer::pixels::unpack(s, w, h, fmt, ty, p[n-1], size, false)?
        };
        // Embed the bytes in the list. Never save a pointer into this growing
        // allocation or retain a guest view, a PBO, or any of its padding.
        let count = if source == 0 { 0 } else { size.unwrap_or(w*h*4) / 4 } as usize;
        let start = s[PENDING+1] as usize;
        let len = n + count;
        let from_store = s[buffer::pixels::UNPACK] != 0;
        let colour = if compressed { None } else { buffer::pixels::Colour::capture(s, internal) };
        let origin = s[FAR];
        let words = extend(&mut s[PENDING..PENDING+3], len + 3).ok_or(0x505u32)?;
        let packet = &mut words[start..];
        packet[..3].copy_from_slice(&[op, 0, len as u32]);
        let (args, texels) = packet[3..].split_at_mut(n);
        args.copy_from_slice(&p[..n]);
        args[n-1] = 0;
        if count != 0 {
            let dst = texels.as_mut_ptr();
            if compressed || (fmt == 0x1908 && ty == 0x1401 && rows.stride == w*4 && colour.is_none()) {
                if from_store {
                    core::ptr::copy_nonoverlapping(source as *const u8, dst.cast(), count*4);
                } else {
                    read_guest(origin, source, (count*4) as u32, dst as u32);
                }
            } else {
                // A single temporary row is enough even for sparse UNPACK layouts.
                let bytes = w * buffer::pixels::texel_layout(fmt, ty)?.0;
                let scratch = if from_store { 0 } else { emit(38, core::ptr::null(), bytes, 0) };
                if !from_store && scratch == 0 { return Err(0x505); }
                for y in 0..h {
                    let mut row = source + y*rows.stride;
                    if !from_store {
                        read_guest(origin, row, bytes, scratch);
                        row = scratch;
                    }
                    buffer::pixels::unpack_colour(row as *const u8, dst.add((w*y) as usize),
                        w as usize, 1, fmt, 0x8058, ty, bytes as usize, rows.swap,
                        colour.as_ref().map_or(core::ptr::null(), |c| c));
                }
                vao::give(scratch);
            }
            if !compressed { args[6] = 0x1908; args[7] = 0x1401; }
        }
        let payload = packet[3..].as_ptr();
        if s[MODE] == 0x1301 {
            // No list edits during synchronous replay. Use the same frozen
            // data for the first execution and for every later glCallList.
            s[DEPTH] += 1;
            let ok = run(s, op, 0, core::slice::from_raw_parts(payload, len));
            s[DEPTH] -= 1;
            if !ok { return Err(0x502); }
        }
        Ok(true)
    }

    // Only array draw packets in a compiled list use this internal payload.
    // The wire format of glDrawArrays and glDrawElements remains unchanged.
    unsafe fn run(s: &mut State, op: u32, mode: u32, p: &[u32]) -> bool {
        if op == listed::CALL { return listed::again(s, mode, p); }
        if op == listed::DRAW { return listed::drawn(s, mode, p); }
        if op == VOLUME {
            s[framebuffer::IMAGE_HERE] = p[11];
            texture::listed_volume(s, p, if p[11] == 0 { 0 } else { p[12..].as_ptr() as u32 });
            s[framebuffer::IMAGE_HERE] = 0;
            return true;
        }
        if matches!(op, 1000 | 1001 | 1008 | 1021) {
            let n = if op == 1001 { 8 } else { 9 };
            let mut args = [0; 9];
            args[..n].copy_from_slice(&p[..n]);
            if p.len() > n { args[n-1] = p[n..].as_ptr() as u32; }
            return apply(s, op, &args[..n], 0);
        }
        if op == glDrawArrays { return immediate::assembled(s, mode, p); }
        if op != 1035 { return apply(s, op, p, mode); }
        // glArrayElement changes the conventional current state as well.
        let mut values = [[0., 0., 0., 1.]; 16];
        let mut bits = mode;
        for value in p.chunks_exact(8) {
            let dst = &mut values[bits.trailing_zeros() as usize];
            bits &= bits - 1;
            for k in 0..4 { dst[k] = matrix::double(value, k); }
        }
        client::emit_element(s, mode, &values)
    }

    unsafe fn single(s: &mut State, index: u32) -> Result<(), u32> {
        if (index as i32) < 0 { return Err(0x501); }
        let mut mask = s[VERTEX_MASK];
        if mask == 0 { return Ok(()); }
        let mut values = [[0., 0., 0., 1.]; 16];
        client::gather(s, index, mask, false, &mut values)?;
        // Preserve the host values for glGetDoublev.
        let len = 8 * mask.count_ones() as usize;
        let words = extend(&mut s[PENDING..PENDING+3], len + 3).ok_or(0x505u32)?;
        let at = words.len() - (len + 3);
        words[at..at+3].copy_from_slice(&[1035, mask, len as u32]);
        for dst in words[at+3..].chunks_exact_mut(8) {
            let src = &values[mask.trailing_zeros() as usize];
            mask &= mask - 1;
            for (v, pair) in src.iter().zip(dst.chunks_exact_mut(2)) {
                let b = v.to_bits();
                pair.copy_from_slice(&[b as u32, (b >> 32) as u32]);
            }
        }
        Ok(())
    }

    /// A packet's room in the list being made.
    pub unsafe fn packet(s: &mut State, op: u32, mode: u32, len: usize) -> Option<&mut [u32]> {
        let at = s[PENDING + 1] as usize;
        let words = extend(&mut s[PENDING..PENDING + 3], 3 + len)?;
        words[at..at + 3].copy_from_slice(&[op, mode, len as u32]);
        Some(&mut words[at + 3..])
    }

    unsafe fn capture(s: &mut State, op: u32, p: &[u32], mode: u32, how: Option<Instances>) -> Result<(), u32> {
        if op == 1035 { return single(s, *p.first().ok_or(0x501u32)?); }
        let range = matches!(op, glDrawRangeElementsEXT | glDrawRangeElements);
        let indexed = op != glDrawArrays;
        if p.len() < (if range { 6 } else if indexed { 4 } else { 3 }) { return Err(0x501); }
        if range && p[2] < p[1] { return Err(0x501); }
        let primitive = p[0];
        let args = if range { &p[2..] } else { p };
        let count = args[if indexed { 1 } else { 2 }];
        if (count as i32) < 0 || (!indexed && (p[1] as i32) < 0) { return Err(0x501); }
        let width = if indexed {
            match args[2] {
                0x1401 => 1, 0x1403 => 2, 0x1405 => 4, _ => return Err(0x500),
            }
        } else { 0 };
        if primitive > PATCHES { return Err(0x500); }
        if !takes(s, primitive) { return Err(0x502); }
        if !framebuffer::ready(s) { return Err(0x506); }
        let mask = s[VERTEX_MASK];
        if count == 0 || how.is_some_and(|how| how.count == 0) { return Ok(()); }
        if count > INDEX_CAPACITY { return Err(0x505); }
        buffer::mapped::refresh_all(s);
        if !buffer::mapped::draw_ready(s, indexed) { return Err(0x502); }
        if encoder::modelled(s) {
            // Made again, it is only checked: a packet of no vertices of a position.
            let packet = packet(s, glDrawArrays, primitive, 65).ok_or(0x505u32)?;
            packet.fill(0);
            packet[0] = 1;
            return Ok(());
        }
        // At compile time keep only the assembled values. On ordinary client
        // calls the recorder lent the index bytes explicitly, not by address key.
        let mut step = width;
        let mut scratch = None;
        let ptr = if !indexed { 0 } else if s[ELEMENT] != 0 {
            let p = buffer::read_element(s, s[ELEMENT] as usize, args[3], count * width);
            if p == 0 { return Err(0x502); }
            p
        } else {
            let how = if mode == 3 { 4 } else { mode };
            let first = client_indices(s, args, how, width).filter(|&at| at != LACKED)
                .ok_or(0x502u32)?;
            if how == 4 { scratch = Some(first); }
            step = 4;
            s[INDICES] + first * 4
        };
        let index = |k: u32| {
            let a = ptr + k * step;
            match step {
                0 => p[1] + k,
                1 => *(a as *const u8) as u32,
                2 => (a as *const u16).read_unaligned() as u32,
                _ => (a as *const u32).read_unaligned(),
            }
        };
        if let Some(first) = scratch { s[FIRST] = first; }
        let restart = indexed && s[instances::RESTART] != 0;
        let marker = if restart && s[instances::RESTART] & 2 != 0 {
            u32::MAX >> (32 - width * 8)
        } else { s[instances::MARKER] };
        if how.is_some() || listed::own_arrays(s) {
            let index: Option<&dyn Fn(u32) -> u32> = if indexed { Some(&index) } else { None };
            return listed::draw(s, primitive, if indexed { 0 } else { p[1] }, count, index,
                restart.then_some(marker), how.unwrap_or(listed::ONE));
        }
        let mut start = 0;
        while start < count {
            let mut end = count;
            if restart {
                end = start;
                while end < count && index(end) != marker { end += 1; }
            }
            if end > start {
                // Inactive attributes are shared by all vertices in the packet.
                let len = 65 + (end - start) * 4 * mask.count_ones();
                let at = s[PENDING + 1] as usize;
                extend(&mut s[PENDING..PENDING+3], 3 + len as usize).ok_or(0x505u32)?;
                let packet = core::slice::from_raw_parts_mut(
                    (s[PENDING] as *mut u32).add(at), 3 + len as usize);
                packet[..4].copy_from_slice(&[glDrawArrays, primitive, len, mask]);
                packet[4..68].fill(0);
                packet[12..16].copy_from_slice(&s[CURRENT_NORMAL..CURRENT_NORMAL + 4]);
                packet[16..20].copy_from_slice(&s[COLOR..COLOR + 4]);
                packet[20..24].copy_from_slice(&s[SECONDARY..SECONDARY + 4]);
                packet[24] = s[fog::PARAM + 3];
                packet[36..68].copy_from_slice(&s[CURRENT_UV..CURRENT_UV + 32]);
                let mut values = [[0., 0., 0., 1.]; 16];
                let stride = mask.count_ones() as usize * 4;
                for (k, row) in (start..end).zip(packet[68..].chunks_exact_mut(stride)) {
                    client::gather(s, index(k), mask, true, &mut values)?;
                    let mut bits = mask;
                    for dst in row.chunks_exact_mut(4) {
                        let src = values[bits.trailing_zeros() as usize];
                        bits &= bits - 1;
                        dst.copy_from_slice(&src.map(|v| (v as f32).to_bits()));
                    }
                }
            }
            start = end + 1;
        }
        Ok(())
    }

    pub unsafe fn save_instances(s: &mut State, indexed: bool, list: &[u32; 4], how: Instances) -> bool {
        let [primitive, count, _, first] = *list;
        if indexed { save_draw(s, glDrawElements, list, 4, Some(how)) }
            else { save_draw(s, glDrawArrays, &[primitive, first, count], 0, Some(how)) }
    }

    unsafe fn save_draw(s: &mut State, op: u32, p: &[u32], mode: u32, how: Option<Instances>) -> bool {
        let start = s[PENDING + 1];
        if let Err(code) = capture(s, op, p, mode, how) {
            // A failed conversion must never expose a partially written list.
            s[PENDING + 1] = start;
            return fail(s, code);
        }
        if s[MODE] == 0x1301 && s[PENDING + 1] > start {
            let mut body = core::slice::from_raw_parts(
                (s[PENDING] as *const u32).add(start as usize), (s[PENDING + 1] - start) as usize);
            while !body.is_empty() {
                let next = 3 + body[2] as usize;
                if !run(s, body[0], body[1], &body[3..next]) { return fail(s, 0x502); }
                body = &body[next..];
            }
        }
        true
    }

    pub unsafe fn record(s: &mut State, op: u32, p: &[u32], mode: u32) -> bool {
        // Client state, buffer and program object management, readback and
        // transport operations execute immediately in both compilation modes.
        if matches!(op, glClientActiveTexture | glClientActiveTextureARB
            | glVertexPointer | glNormalPointer | glColorPointer | glTexCoordPointer
            | glEnableClientState | glDisableClientState | glVertexAttribPointerARB
            | glEnableVertexAttribArrayARB | glDisableVertexAttribArrayARB
            | glBindBufferARB | glBufferDataARB | glBufferSubDataARB | glBindProgramARB
            | glBindFramebuffer | glBindFramebufferEXT | 1002 | 1005..=1007
            | glLockArraysEXT | glUnlockArraysEXT | glPixelStorei
            | 1025 | 1032 | 1036 | 1043) { return false; }
        if matches!(op, glDrawArrays | glDrawElements | glDrawRangeElements
            | glDrawRangeElementsEXT | 1035) { return save_draw(s, op, p, mode, None); }
        if matches!(op, 1000 | 1001 | 1008 | 1021) {
            let start = s[PENDING+1];
            return save_image(s, op, p).unwrap_or_else(|code| {
                s[PENDING+1] = start;
                fail(s, code)
            });
        }
        // Right, and not done.
        if matches!(op, glTexImage1D | glTexSubImage1D) { left_out(s, op); return true; }
        let Some(words) = extend(&mut s[PENDING..PENDING+3], 3+p.len()) else { return fail(s, 0x505); };
        let start = words.len()-3-p.len();
        words[start..start+3].copy_from_slice(&[op, mode, p.len() as u32]);
        words[start+3..].copy_from_slice(p);
        s[MODE] == 0x1300
    }

    pub unsafe fn call(s: &mut State, name: u32) -> bool {
        if s[DEPTH] >= LIMIT { return true; }
        let Some([_, address, len]) = lookup(s, name) else { return true; };
        if len == 0 { return true; }
        // List management is never recorded, so the body stays live across
        // nested calls. Re-enter apply for primitive checks and late binding.
        let mut body = core::slice::from_raw_parts(address as *const u32, len as usize);
        s[DEPTH] += 1;
        while !body.is_empty() {
            let next = 3 + body[2] as usize;
            if !run(s, body[0], body[1], &body[3..next]) {
                s[DEPTH] -= 1;
                return false;
            }
            body = &body[next..];
        }
        s[DEPTH] -= 1;
        true
    }
}

unsafe fn apply(s: &mut State, op: u32, p: &[u32], mode: u32) -> bool {
    if op == glTexSubImage2D {
        // A small image with its bytes in the record, which are read there.
        if p.len() < 9 || (p.len() - 9) * 4 < p[8] as usize { return false; }
        let mut args = [0; 9];
        args[..8].copy_from_slice(&p[..8]);
        args[8] = p[9..].as_ptr() as u32;
        s[framebuffer::IMAGE_HERE] = 1;
        let done = apply_call(s, 1008, &args, 0);
        s[framebuffer::IMAGE_HERE] = 0;
        return done;
    }
    if op == glDrawElementsCopied {
        // Its indices, as a draw has them in its record, then the runs of memory.
        let Some(list) = p.get(3).map(|bytes| 4 + *bytes as usize / 4) else { return false; };
        let Some(&runs) = p.get(list) else { return false; };
        let data = list + 1 + 2 * runs as usize;
        if runs > 16 || data > p.len() { return false; }
        let bytes: u64 = (0..runs as usize).map(|k| (p[list + 2 + 2 * k] as u64 + 3) & !3).sum();
        if (p.len() - data) as u64 * 4 < bytes { return false; }
        return carried(s, runs, p[list + 1..].as_ptr(), p[data..].as_ptr(), |s|
            apply_call(s, glDrawElements, &p[..list], 0));
    }
    if op != glDrawArrays || p.len() < 5 || p[4] == 0 { return apply_call(s, op, p, mode); }
    if (p.len() - 5) * 4 < p[4] as usize { return false; }
    carried(s, 1, p[3..].as_ptr(), p[5..].as_ptr(), |s| apply_call(s, op, p, mode))
}

// A draw whose record has the program's arrays as they were at the call: runs of
// memory, each an address and its bytes, and the bytes one run after another.
unsafe fn carried(s: &mut State, runs: u32, table: *const u32, data: *const u32,
    draw: impl FnOnce(&mut State) -> bool) -> bool {
    s[CARRIED..CARRIED + 3].copy_from_slice(&[runs, table as u32, data as u32]);
    let done = draw(s);
    s[CARRIED] = 0;
    done
}

unsafe fn apply_call(s: &mut State, op: u32, p: &[u32], mode: u32) -> bool {
    let op = match op {
        glPolygonOffsetClampEXT => glPolygonOffsetClamp,
        glBlendColorEXT => glBlendColor,
        glBlendEquationEXT => glBlendEquation,
        glBlendFuncSeparateEXT => glBlendFuncSeparate,
        glBindBuffer => glBindBufferARB,
        glBufferData => glBufferDataARB,
        glBufferSubData => glBufferSubDataARB,
        glVertexAttribPointer => glVertexAttribPointerARB,
        glEnableVertexAttribArray => glEnableVertexAttribArrayARB,
        glDisableVertexAttribArray => glDisableVertexAttribArrayARB,
        glCopyTexSubImage2DEXT => glCopyTexSubImage2D,
        _ => op,
    };
    // Check variable-size payloads before taking their slices.
    let minimum = match op {
        glPatchParameteri | glPatchParameterfv => 2,
        glMap1f => 8,
        glMap2f => 14,
        glMapGrid2f => 10,
        glMapGrid1f | glEvalMesh1 => 3,
        glEvalCoord1f | glEvalPoint1 | glCallList | glListBase | glCallLists | glPushAttrib => 1,
        glAccum | glIndexi | glEvalPoint2 | glViewportArrayv | glScissorArrayv | glDepthRangeArrayv => 2,
        glRasterPos2f | glEvalCoord2f => 4,
        glRasterPos3f | glWindowPos3f => 6,
        glRasterPos4f => 8,
        glViewport | glScissor | glColor3fv | glColor4f | glClearColor | glDepthRange | glDrawElements
        | glBufferDataARB | glBufferSubDataARB | 1002 => 4,
        glClearAccum | glBlendColor | glBlendFuncSeparate | glColorMask
        | glStencilFuncSeparate | glStencilOpSeparate => 4,
        glStencilFunc | glStencilOp | glPolygonOffsetClamp | glBlendEquationSeparatei => 3,
        glStencilMaskSeparate | glPolygonMode | glPolygonOffset | glClearDepth | glAlphaFunc => 2,
        glActiveStencilFaceEXT | glStencilMask | glClearStencil | glClear | glCullFace
        | glEnable | glDisable | glDepthFunc | glDepthMask => 1,
        glClipControl | glBlendEquationSeparate | glBlendFunc | glEnablei | glDisablei => 2,
        glColorMaski | glBlendFuncSeparatei | glEvalMesh2 => 5,
        glBlendEquation | glFrontFace | glShadeModel | glLogicOp | glPointSize | glLineWidth | 1040 | 1042 => 1,
        glClampColor | 1007 | 1037 | 1039 | 1041 => 2, 1038 => 3,
        glColor3f => 3, glColor4fv => 5, glLoadMatrixf => 17, glVertexAttribPointerARB => 6,
        glProgramEnvParameter4fvARB | glProgramLocalParameter4fvARB => 7,
        glProgramEnvParameter4fARB | glProgramLocalParameter4fARB => 6,
        glBindProgramARB | glBindBufferARB | glBindTexture | glBindFramebuffer | glBindFramebufferEXT => 2,
        glReadBuffer | glDrawBuffer => 1,
        glTexParameterf | glTexParameteri | glPrioritizeTextures => 3, 1004 => 7,
        glTexSubImage1D => 7, glTexImage1D | glCopyTexSubImage2D | 1001 | 1003 => 8,
        glCopyTexSubImage3D | 1000 | 1008 | 1021 => 9, 1006 => 6,
        _ => 0,
    };
    if p.len() < minimum { return false; }
    let a = p.first().copied().unwrap_or(0);
    let b = p.get(1).copied().unwrap_or(0);
    let c = p.get(2).copied().unwrap_or(0);
    let d = p.get(3).copied().unwrap_or(0);
    let t = unit_at(s[UNIT] as usize);
    let unit = s[CLIENT] as usize + 8;
    macro_rules! send {
        ($code:expr) => {{
            drain(s);
            emit($code, p.as_ptr(), p.len() as u32, mode);
        }};
    }
    // No list holds one, and between Begin and End it says so itself.
    if matches!(op, glPushDebugGroup | glPopDebugGroup | glDebugMessageInsert | glObjectLabel) {
        return debug::command(s, op, p);
    }
    // Like context.js, accept edge flags even inside Begin/End and save
    // their values in display lists. Line mode always draws every edge.
    if op == glEdgeFlag {
        if p.len() != 1 { return false; }
        if s[read_state::CORE] != 0 { return fail(s, 0x502); }
        if s[lists::INDEX] != 0 { lists::record(s, op, p, mode); }
        return true;
    }
    if s[immediate::ACTIVE]!=0 && !matches!(op,
        glIndexi | glCallList | glCallLists | glEnd | 1035 | 1031 | 1023 | 1029 | glMaterialfv
        | glVertex2f | glVertex3f | glVertex2fv | glVertex3fv | 1020
        | glEvalCoord1f | glEvalCoord2f | glEvalPoint1 | glEvalPoint2 | glVertex4f | glTexCoord3f
        | glColor3f | glColor4f | glColor3ub | glColor4ub | glColor4ubv | glColor3fv | glColor4fv
        | glNormal3f | glNormal3fv | glTexCoord2f | glTexCoord2fv | 1009 | 1015..=1018
        | glMultiTexCoord2f | glMultiTexCoord2fARB | glMultiTexCoord2fv | glMultiTexCoord2fvARB
        | glMultiTexCoord3f | glMultiTexCoord3fARB | glMultiTexCoord3fv | glMultiTexCoord3fvARB
        | glMultiTexCoord4f | glMultiTexCoord4fARB | glMultiTexCoord4fv | glMultiTexCoord4fvARB) {
        return fail(s,0x502);
    }
    if s[read_state::CORE]!=0 && matches!(op, glAccum | glIndexi | glCallList | glCallLists | glListBase
        | glEnableClientState | glDisableClientState
        | glLightModelfv | LIGHT_MODEL_DIRECT
        | glMap1f | glMap2f | glMapGrid1f | glMapGrid2f | glEvalCoord1f | glEvalCoord2f
        | glEvalPoint1 | glEvalPoint2 | glEvalMesh1 | glEvalMesh2) {
        return fail(s,0x502);
    }
    // Both compressed 1D calls enter with just the target. JS records it
    // but rejects every target even in COMPILE mode, then again on replay.
    if op == COMPRESSED_1D {
        if p.len() != 1 { return false; }
        if s[lists::INDEX] != 0 { lists::record(s, op, p, mode); }
        return fail(s, 0x500);
    }
    if s[lists::INDEX]!=0 && !lists::playing(s) && lists::record(s,op,p,mode) { return true; }
    match op {
        glPatchParameteri => {
            if a != 0x8e72 { return fail(s, 0x500); }
            if !(1..=MAX_PATCH_VERTICES).contains(&b) { return fail(s, 0x501); }
            s[PATCH_VERTICES] = b;
        }
        glPatchParameterfv => {
            let (at, count) = match a {
                0x8e73 => (PATCH_INNER, 2),
                0x8e74 => (PATCH_OUTER, 4),
                _ => return fail(s, 0x500),
            };
            // The vector packet has a pointer word followed by inline floats.
            // A null guest pointer supplies an empty vector, zero-filled like the JS renderer.
            if p.len() == 2 { s[at..at+count].fill(0); }
            else if p.len() < 2+count { return false; }
            else { s[at..at+count].copy_from_slice(&p[2..2+count]); }
        }
        glIndexi => s[CURRENT_INDEX..CURRENT_INDEX+2].copy_from_slice(&p[..2]),
        glMap1f | glMap2f => return eval::define(s, p, op == glMap2f),
        glMapGrid1f => return eval::grid(s, a as i32, b, c),
        glMapGrid2f => return eval::grid2(s, p),
        glEvalPoint2 => {
            let (u, v) = eval::point2(s, a as i32, b as i32);
            return eval::vertex(s, u, Some(v));
        }
        glEvalCoord1f => return eval::vertex(s, f32::from_bits(a) as f64, None),
        glEvalCoord2f => return eval::vertex(s, matrix::double(p, 0), Some(matrix::double(p, 1))),
        glEvalPoint1 => return eval::vertex(s, eval::point(s, a as i32), None),
        glEvalMesh1 => return eval::mesh(s, a, b as i32, c as i32),
        glEvalMesh2 => return eval::mesh2(s, a, b as i32, c as i32, d as i32, p[4] as i32),
        glCallList => return lists::call(s,a),
        glListBase => s[lists::BASE] = a,
        glCallLists => {
            if (a as i32)<0 { return fail(s,0x501); }
            if (p.len()-1)%2!=0 { return false; }
            let base = s[lists::BASE] as f64;
            for pair in p[1..].chunks_exact(2) {
                let name = base + matrix::double(pair,0);
                if name == name as u32 as f64 && !lists::call(s,name as u32) { return false; }
            }
        }
        glPushAttrib | glPopAttrib => server::server_stack(s,a,op==glPopAttrib),
        glBegin if !p.is_empty() => return immediate::begin(s,a),
        glEnd => return immediate::end(s),
        glAccum | glClampColor | glLogicOp | glLineWidth | glPointSize | 1037 | 1039..=1042 => {
            return raster::apply(s,op,a,b);
        }
        1038 => return raster::parameter(s,a,&p[1..]),
        1036 if p.len()==3 => return client::interleaved(s,a,b,c),
        1035 if p.len()==1 => return client::element(s,a),
        glRasterPos2f | glRasterPos3f | glRasterPos4f | glWindowPos3f => {
            return raster::position(s, op, p);
        }
        glVertex4f => return immediate::vertex(s,p,4),
        glVertex2f | glVertex3f => return immediate::vertex(s,p,if op==glVertex2f {2}else{3}),
        glVertex2fv | glVertex3fv | 1020 if !p.is_empty() => {
            let n = match op { glVertex2fv=>2, glVertex3fv=>3, _=>4 };
            return immediate::vertex(s,&p[1..],n);
        }
        glViewportArrayv | glScissorArrayv | glDepthRangeArrayv => {
            let base = match op { glViewportArrayv => VIEW, glScissorArrayv => BOX, _ => raster::RANGE };
            return raster::viewport_array(s, base, a as usize, b as usize, &p[2..]);
        }
        glViewport | glScissor => {
            if (c as i32) < 0 || (d as i32) < 0 { return fail(s,0x501); }
            let at = if op == glViewport { VIEW } else { BOX };
            s[at..at+4].copy_from_slice(&p[..4]);
            raster::broadcast(s, at);
        }
        glEnablei | glDisablei => {
            if let Some((at, bit)) = raster::indexed_cap(s,a,b) {
                if a == 0xc11 { raster::set_apart(s, raster::SCISSORS, b as usize); }
                toggle(s,at,bit,op==glEnablei);
            }
        }
        glEnable | glDisable => {
            let on = op == glEnable;
            match a {
                0xd90..=0xd98 | 0xdb0..=0xdb8 => toggle(s, eval::ENABLED, eval::bit(a), on),
                0x8f9d => toggle(s,instances::RESTART,1,on),
                0x8d69 => toggle(s,instances::RESTART,2,on),
                0x3000..=0x3005 => toggle(s,generation::MASK,1<<(a-0x3000),on),
                0xc60..=0xc63 => {
                    let which = s[UNIT] as usize;
                    let bit = 4 * (s[UNIT] & 7) + (a-0xc60);
                    toggle(s, generators(which), 1 << bit, on);
                }
                0xde1 => toggle(s,t+2,1,on),
                0x8513 => toggle(s,t+2,2,on),
                0xb71 => toggle(s,FLAGS,Z,on),
                0xb44 => toggle(s,FLAGS,CULLING,on),
                0xb90 => toggle(s,FLAGS,STENCIL,on),
                0x8458 => toggle(s,FLAGS,COLOR_SUM,on),
                0xb60 => toggle(s,FLAGS,fog::ON,on),
                0xbc0 => toggle(s,FLAGS,ALPHA_TEST,on),
                0x8910 => toggle(s,FLAGS,TWO,on),
                0x8037 => toggle(s,FLAGS,OFFSET,on),
                0x8620 => toggle(s,FLAGS,VERT,on),
                0x8804 => toggle(s,FLAGS,FRAG,on),
                k if raster::enable_all(s,k,on) => (),
                k if raster::set_enabled(s,k,on) => (),
                k if lighting::set_enabled(s,k,on) => (),
                _ => return fail(s,0x500),
            }
        }
        glMatrixMode | glPushMatrix | glPopMatrix | glLoadIdentity | glLoadMatrixf
        | glMultMatrixf | glTranslatef | glScalef | glRotatef | glOrtho | glFrustum
        | 1010..=1014 | 1045 | 1046 => return matrix::apply(s,op,p),
        // Flush the draw list and queue the host encoder, without a swap.
        1043 => send!(45),
        1044 if p.len()==4 => {
            if !immediate::begin(s,9) { return false; }
            for xy in [[a,b], [c,b], [c,d], [a,d]] {
                if !immediate::vertex(s,&xy,2) { return false; }
            }
            return immediate::end(s);
        }
        glColor3f | glColor3fv | glColor4f | glColor4fv => {
            let i = matches!(op, glColor3fv | glColor4fv) as usize;
            let rgb = matches!(op, glColor3f | glColor3fv);
            for k in 0..4 {
                let v = if rgb && k==3 { 1. } else { f32::from_bits(p[i+k]) as f64 };
                attribute(s,COLOR,k,v);
            }
        }
        1015..=1018 | glTexCoord3f => {
            let start = (op == 1018) as usize;
            let unit = if op == 1018 { a.wrapping_sub(0x84c0) as usize } else { 0 };
            let n = if matches!(op,1016 | glTexCoord3f) { 3 } else { 4 };
            if p.len() < start+2*n { return false; }
            if unit>=16 { return fail(s,0x500); }
            let at = match op { 1015 => COLOR, 1016 => CURRENT_NORMAL, _ => CURRENT_UV+4*unit };
            for i in 0..n {
                let j = start+2*i;
                attribute(s,at,i,f64::from_bits(p[j] as u64 | (p[j+1] as u64)<<32));
            }
            if op == glTexCoord3f { attribute(s,at,3,1.); }
        }
        glColor3ub | glColor4ub | glColor4ubv => {
            let count = if op == glColor3ub { 3 } else { 4 };
            if p.len() < (if op == glColor4ubv { 2 } else { count }) { return false; }
            attribute(s,COLOR,3,1.);
            for i in 0..count {
                let v = if op == glColor4ubv { b >> (8*i) } else { p[i] };
                attribute(s,COLOR,i,(v & 255) as f64 / 255.);
            }
        }
        glNormal3f | glNormal3fv => {
            let start = (op == glNormal3fv) as usize;
            if p.len() < start+3 { return false; }
            for i in 0..3 { attribute(s,CURRENT_NORMAL,i,f32::from_bits(p[start+i]) as f64); }
        }
        glTexCoord2f | glTexCoord2fv | 1009 => {
            let n = if op == 1009 { 4 } else { 2 };
            return coordinates(s, 0x84c0, p, (op != glTexCoord2f) as usize, n);
        }
        glMultiTexCoord2f | glMultiTexCoord2fARB => return coordinates(s, a, p, 1, 2),
        glMultiTexCoord2fv | glMultiTexCoord2fvARB => return coordinates(s, a, p, 2, 2),
        glMultiTexCoord3f | glMultiTexCoord3fARB => return coordinates(s, a, p, 1, 3),
        glMultiTexCoord3fv | glMultiTexCoord3fvARB => return coordinates(s, a, p, 2, 3),
        glMultiTexCoord4f | glMultiTexCoord4fARB => return coordinates(s, a, p, 1, 4),
        glMultiTexCoord4fv | glMultiTexCoord4fvARB => return coordinates(s, a, p, 2, 4),
        glClearColor | glClearAccum => {
            // A colour is its target's to hold: one of floats takes it whole.
            if op == glClearColor { s[CLEAR..CLEAR+4].copy_from_slice(&[a,b,c,d]); }
            else { s[ACCUM_CLEAR..ACCUM_CLEAR+4].copy_from_slice(
                &[a,b,c,d].map(|v| f32::from_bits(v).clamp(0.,1.).to_bits())); }
        }
        glClearStencil => s[CLEARS] = a,
        glClearDepth => set_clear_depth(s, matrix::double(p, 0)),
        glClear => return raster::clear(s,p),
        glColorMask | glColorMaski => {
            let v = &p[(op==glColorMaski) as usize..];
            let bit=|v:u32| (v&255!=0) as u32;
            let mask=bit(v[0]) | (bit(v[1])<<1) | (bit(v[2])<<2) | (bit(v[3])<<3);
            if op==glColorMask { raster::all_masks(s,mask); }
            else { raster::set_mask(s,a,mask); }
        }
        glDepthMask => s[ZWRITE] = (a&255!=0) as u32,
        glDepthFunc => {
            if !(0x200..=0x207).contains(&a) {return fail(s,0x500);}
            s[DEPTH]=a;
        }
        glClipControl => return raster::clip_control(s, a, b),
        glDepthRange => raster::depth_range(s, matrix::double(p,0), matrix::double(p,1)),
        glCullFace => {
            if !matches!(a,0x404|0x405|0x408) {return fail(s,0x500);}
            s[CULL]=a;
        }
        glFrontFace => {
            if !matches!(a,0x900|0x901) { return fail(s,0x500); }
            s[WINDING]=a;
        }
        glBlendFunc => return set_factors(s, None, [a,b,a,b]),
        glBlendFuncSeparate => return set_factors(s, None, [a,b,c,d]),
        glBlendFuncSeparatei => {
            if a >= 4 { return fail(s, 0x501); }
            return set_factors(s, Some(a as usize), [b,c,d,p[4]]);
        }
        glBlendEquation | glBlendEquationSeparate => {
            let alpha=if op==glBlendEquation {a} else {b};
            if !equation(a) || !equation(alpha) { return fail(s,0x500); }
            s[EQ_RGB]=a; s[EQ_ALPHA]=alpha;
            s[EQ_OVERRIDES] = 0;
        }
        glBlendEquationSeparatei => {
            if a >= 4 { return fail(s, 0x501); }
            if !equation(b) || !equation(c) { return fail(s, 0x500); }
            set_equations(s, a as usize, b, c);
        }
        glBlendColor => {
            let color=[a,b,c,d].map(|v| f32::from_bits(v).clamp(0.,1.).to_bits());
            if color!=s[CONSTANT..CONSTANT+4] {
                drain(s);
                s[CONSTANT..CONSTANT+4].copy_from_slice(&color);
                emit(37,s.as_ptr().add(CONSTANT),0,0);
            }
        }
        glPolygonOffset | glPolygonOffsetClamp => {
            s[SLOPE] = a; s[BIAS] = b;
            if op==glPolygonOffsetClamp {s[raster::CLAMP]=c;}
        }
        glLightf | glLightfv | glLightModelfv | glMaterialfv | 1027..=1030 => return lighting::apply(s,op,p),
        glFogf | glFogfv | 1022 | 1023 => return fog::set(s,op,p),
        1024 if p.len()==2 => return fog::set_hint(s,a,b),
        glAlphaFunc => {
            if !(0x200..=0x207).contains(&a) {return fail(s,0x500);}
            s[ALPHA]=a; s[REF]=f32::from_bits(b).clamp(0.,1.).to_bits();
        }
        glActiveStencilFaceEXT => {
            if !matches!(a,0x404|0x405) {return fail(s,0x500);}
            s[FRONT]=(a==0x405) as u32;
        }
        glStencilMask | glStencilFunc | glStencilOp | glStencilFuncSeparate
        | glStencilMaskSeparate | glStencilOpSeparate => return raster::stencil(s,op,p),
        glLockArraysEXT if p.len() >= 2 => vao::lock_arrays(s, p[0] as i32, p[1] as i32, false),
        glPixelStorei if p.len() >= 2 => buffer::pixels::pixel_store(s, p[0], p[1] as i32),
        glUnlockArraysEXT => vao::lock_arrays(s, 0, 0, true),
        glActiveTexture | glClientActiveTexture | glActiveTextureARB | glClientActiveTextureARB => {
            let client = matches!(op, glClientActiveTexture | glClientActiveTextureARB);
            let unit = a.wrapping_sub(0x84c0);
            if unit >= if client { 8 } else { 16 } { return fail(s,0x500); }
            s[if client { CLIENT } else { UNIT }] = unit;
        }
        glBindFramebuffer | glBindFramebufferEXT =>
            framebuffer::bind_target(s,false,a,b,op==glBindFramebufferEXT),
        glBindTexture => return texture::bind(s,a,b),
        glPrioritizeTextures => return texture::prioritize(s,p),
        glTexParameterf | glTexParameteri | 1004 => return texture::parameter(s,op,p),
        glTexEnvi | glTexEnvf | glTexEnvfv | 1026 => return environment::set(s,op,p),
        1034 => return generation::clip(s,p),
        glTexGenf | glTexGeni | glTexGenfv | 1033 => return generation::apply(s,op,p),
        glBindBufferARB => return buffer::bind(s,a,b),
        glBufferDataARB | glBufferSubDataARB => {
            let Some(slot)=buffer::binding(a) else{return fail(s,0x500);};
            let id=s[slot] as usize;
            if !buffer::validate(s,id,p,op==glBufferSubDataARB){return true;}
            s[UNIT_TEX]=id as u32;
            // A part may lie past all they read: `given` asks.
            if op==glBufferDataARB && read_by_queued(s,id) { drain(s); }
            return encoder::given(s, if op == glBufferDataARB { 3 } else { 4 }, p.as_ptr(), p.len());
        }
        glBindProgramARB => return assembly::bind(s,a,b),
        glProgramEnvParameter4fvARB | glProgramLocalParameter4fvARB
        | glProgramEnvParameter4fARB | glProgramLocalParameter4fARB =>
            return assembly::parameter(s,op,p),
        1031 if p.len()==6 => {
            for i in 0..3 {
                let v=f64::from_bits(p[i*2] as u64 | (p[i*2+1] as u64)<<32);
                attribute(s,SECONDARY,i,v);
            }
        }
        1032 if p.len()==4 => {
            if client::width(b)==0 {return fail(s,0x500);}
            if a!=3 || (c as i32)<0 {return fail(s,0x501);}
            array(s,4,3,b,c,d,1);
        }
        1025 if p.len()==3 => {
            if !matches!(a,0x1406|0x140a|0x140b){return fail(s,0x500);}
            if (b as i32)<0{return fail(s,0x501);}
            array(s,5,1,a,b,c,0);
        }
        glVertexPointer => return client::pointer(s,0,a,b,c,d),
        glColorPointer => return client::pointer(s,3,a,b,c,d),
        glTexCoordPointer => return client::pointer(s,unit,a,b,c,d),
        glNormalPointer => return client::pointer(s,2,3,a,b,c),
        glVertexAttribPointerARB => return vao::attrib_pointer(s,a as usize,b,c,d,p[4],p[5],0),
        glEnableClientState | glDisableClientState => {
            let slot = match a { 0x8074 => 0, 0x8075 => 2, 0x8076 => 3, 0x8078 => unit,
                0x845e => 4, 0x8457 => 5, 0x8079 => 16, 0x8077 => 17,
                _ => return fail(s,0x500) };
            toggle(s,if slot<16 {VERTEX_MASK}else{vao::EXTRA},1 << slot,op == glEnableClientState);
        }
        glEnableVertexAttribArrayARB | glDisableVertexAttribArrayARB =>
            return vao::enable(s,a as usize,op == glEnableVertexAttribArrayARB),
        glDrawArrays if p.len()>=3 => {
            buffer::mapped::refresh_all(s);
            // With no vertex array nothing is drawn, and the other arrays of the program's
            // memory are not lent. Asked here: glEnd and lists come to `arrays` with their own.
            if mode==LENT && s[VERTEX_MASK]&1==0 && !glsl::running(s)
                && (b as i32)>=0 && (c as i32)>=0 && a<PATCHES {return true;}
            return arrays(s,a,b,c);
        }
        glDrawElements => {
            buffer::mapped::refresh_all(s);
            return elements(s,a,p,mode);
        }
        glDrawRangeElementsEXT | glDrawRangeElements if p.len()>=6 => {
            if c<b { return fail(s,0x501); }
            buffer::mapped::refresh_all(s);
            return elements(s,a,&p[2..],mode);
        }
        glCopyTexSubImage3D | glCopyTexSubImage2D | 1003 | glTexImage1D | glTexSubImage1D
        | 1000 | 1001 | 1008 | 1021 if texture::missing(s, a) => return fail(s, 0x500),
        glCopyTexSubImage3D => encoder::copy_layer(s,p),
        glCopyTexSubImage2D | 1003 => encoder::copy_bound(s,t,p,op==1003),
        glTexImage1D | glTexSubImage1D => {
            let update = op == glTexSubImage1D;
            if a != 0xde0 && (update || a != 0x8063) { return fail(s, 0x500); }
            let id = texture::bound_line(s);
            if !update && a == 0xde0 && encoder::immutable(s, id) != 0 {
                return fail(s, 0x502);
            }
            let args = if update {
                [a, b, c, 0, d, 1, p[4], p[5], p[6]]
            } else {
                [a, b, c, d, 1, p[4], p[5], p[6], p[7]]
            };
            // A depth of one dimension is right, and not done: it is left out.
            if texture::depth_format(args[2]) && args[6] == 0x1902 { return false; }
            if let Err(code) = buffer::pixels::given_texel(args[6], args[7]) {
                return fail(s, code);
            }
            if update && !encoder::validate_update(s, id, &args, false) { return true; }
            drain(s);
            s[UNIT_TEX] = id as u32;
            return encoder::given(s, if update { 19 } else { 8 }, args.as_ptr(), 9);
        }
        1000 | 1008 if matches!(a, 0x8c18) || (op == 1000 && a == 0x8c19) =>
            return texture::rows_image(s, p, op == 1008),
        1000 | 1001 => {
            if matches!(a, 0xde0 | 0x8063) { return fail(s, 0x500); }
            s[UNIT_TEX] = texture::flat(s, a).map_or(s[t + 1], |id| id as u32);
            drain(s);
            return encoder::given(s, if op == 1000 { 8 } else { 9 }, p.as_ptr(), p.len());
        }
        1008 | 1021 => {
            if a == 0xde0 { return fail(s, 0x500); }
            s[UNIT_TEX] = texture::flat(s, a).map_or(s[t + 1], |id| id as u32);
            if !encoder::validate_update(s, s[UNIT_TEX] as usize, p, op == 1021) { return true; }
            drain(s);
            return encoder::given(s, if op == 1021 { 49 } else { 19 }, p.as_ptr(), p.len());
        }
        1002 => return assembly::upload(s,p),
        1005 => {
            s[SWAPS] += 1;
            // The worker can retain even a one-shot transfer. When a
            // second full page of fresh data arrives with no hits from
            // previous frames, roll the cache over at the existing submit.
            // A later reference can still reload its transport copy.
            let previous = s[KEPT_AT_START];
            let recycle = previous >= 4096 && s[KEPT_INDICES] >= previous + 4096
                && s[REUSED_INDICES] == 0;
            drain(s);
            emit(11, p.as_ptr(), p.len() as u32, recycle as u32 | framebuffer::double(s) << 1);
            s[BATCH] = 0;
            encoder::fit_some(s);
            immediate::present(s);
            // Presentation has submitted all reads. Reuse a full page of
            // private indices without discarding the retained prefix. Tiny
            // draws still append until they have filled the first 16 KiB.
            if recycle {
                s[FIRST] = 0;
                s[KEPT_INDICES] = 0;
            }
            let keep = s[KEPT_INDICES];
            s[KEPT_AT_START] = keep;
            s[REUSED_INDICES] = 0;
            if s[FIRST] >= keep + 4096 && s[buffer::PLAN] != 0 {
                encoder::reclaim_indices(&mut *(s[buffer::PLAN] as *mut encoder::Encoder),keep);
                s[FIRST] = keep;
            }
        }
        1006 => return buffer::pixels::read(s,p),
        1007 => {
            if s[WIDTH] != a || s[HEIGHT] != b {
                send!(58);
                s[WIDTH] = a;
                s[HEIGHT] = b;
                if !framebuffer::offscreen(s) {
                    s[framebuffer::W] = a;
                    s[framebuffer::H] = b;
                }
            }
        }
        glShadeModel => {
            if !matches!(a, 0x1d00 | 0x1d01) { return fail(s,0x500); }
            toggle(s,FLAGS,FLAT,a==0x1d00);
        }
        glPolygonMode => return polygon::set(s,a,b),
        glReadBuffer | glDrawBuffer => return framebuffer::buffers(s,&p[..1],op==glReadBuffer,false),
        _ => return glsl::command(s,op,p),
    }
    true
}

fn a_ref(b: u32) -> u32 { (b as i32).clamp(0,255) as u32 }

// A kept piece names indices by address. Its length on the wire excludes the
// copy that the original GL header still accounts for.
/// A command this cannot do is left out, and what it was for is not drawn: the host
/// says so, and the program is drawn on.
fn left_out(s: &mut State, op: u32) {
    s[framebuffer::LEFT_OUT] = op + 1;
}
#[no_mangle]
pub extern "C" fn take_left_out(s: &mut State) -> u32 {
    core::mem::take(&mut s[framebuffer::LEFT_OUT])
}

/// The words of a run up to the call after the one being made.
static PLAYED: core::sync::atomic::AtomicU32 = core::sync::atomic::AtomicU32::new(0);

/// After a call of a run that stopped the core: where the next one is, as `play` counts, and 0
/// where it stopped before the first.
#[no_mangle]
pub extern "C" fn played() -> u32 { PLAYED.swap(0, core::sync::atomic::Ordering::Relaxed) }

/// After something the device refused: no bind group is known to be there.
#[no_mangle]
pub unsafe extern "C" fn forget_groups(s: &mut State) {
    s[GROUPS..texture::NAMES].fill(0);
    s[texture::BOUND_GROUPS] = 0;
}

#[no_mangle]
pub unsafe extern "C" fn play(state: *mut State, data: *const u32, words: u32, mode: u32) -> i32 {
    let input = core::slice::from_raw_parts(data, words as usize);
    let mut at = 0;
    let mut calls = 0;
    let mut waiting = None;
    while at < input.len() {
        if at+2 > input.len() { return -1; }
        let length = input[at+1] as usize;
        let next = if mode == 1 { input.len() } else { at+length/4 };
        if length < 8 || length & 3 != 0 || next > input.len() { return -1; }
        PLAYED.store(next as u32, core::sync::atomic::Ordering::Relaxed);
        let op = input[at];
        // A call made by itself is made, whatever the ring's last run left.
        let left = if mode < LENT { ring_words::left(&*state, op) } else { 0 };
        if left == ring_words::UNDONE { waiting = Some(at); }
        if left == 0 {
            // Of what the next one undoes, the last before a call that is made.
            if let Some(from) = waiting.take() {
                let to = from + input[from + 1] as usize / 4;
                // Lost alone, if it stops the core: this one is still to be made.
                PLAYED.store(at as u32, core::sync::atomic::Ordering::Relaxed);
                apply(&mut *state, input[from], &input[from + 2..to], mode);
                PLAYED.store(next as u32, core::sync::atomic::Ordering::Relaxed);
            }
        }
        if (left == 0 || ring_words::checked(op)) && !apply(&mut *state,op,&input[at+2..next],mode) {
            left_out(&mut *state, op);
        }
        at = next; calls += 1;
    }
    if (*state)[DEFER]==0 { drain(&mut *state); }
    PLAYED.store(0, core::sync::atomic::Ordering::Relaxed);
    calls
}

// S3TC level decompression for adapters without BC support, including the
// alpha palettes in BC2/BC3. The destination contains logical rows only.
fn rgb565(c: u32) -> u32 {
    let r = c >> 11;
    let g = c >> 5 & 63;
    let b = c & 31;
    (r << 3 | r >> 2) | ((g << 2 | g >> 4) << 8) | ((b << 3 | b >> 2) << 16)
}

fn mix(a: u32, b: u32, u: u32, v: u32) -> u32 {
    let mut c = 0;
    for z in [0,8,16] {
        c |= ((((a >> z) & 255)*u + ((b >> z) & 255)*v)/(u+v)) << z;
    }
    c
}

#[no_mangle]
pub unsafe extern "C" fn unpack(src: *const u8, pixels: *mut u32, w: usize, h: usize, fmt: u32) {
    let mut next = src;
    for y in (0..h).step_by(4) {
        for x in (0..w).step_by(4) {
            let extended = fmt >= 0x83f2;
            let alpha = if extended {
                let v = (next as *const u64).read_unaligned();
                next = next.add(8); v
            } else { 0 };
            let data = (next as *const u64).read_unaligned();
            next = next.add(8);
            let u = (data & 65535) as u32;
            let v = ((data >> 16) & 65535) as u32;
            let a = rgb565(u);
            let b = rgb565(v);
            let four = extended || u > v;
            let c = if four { mix(a,b,2,1) } else { mix(a,b,1,1) };
            let d = if four { mix(a,b,1,2) } else { 0 };
            let l = alpha as u32 & 255;
            let r = (alpha >> 8) as u32 & 255;
            for k in 0..16 {
                let i = x + k%4; let j = y + k/4;
                if i >= w || j >= h { continue; }
                let index = (data >> (32+2*k)) & 3;
                let rgb = match index { 0 => a, 1 => b, 2 => c, _ => d };
                let al = match fmt {
                    0x83f2 => ((alpha >> (k*4)) as u32 & 15)*17,
                    0x83f3 => match (alpha >> (16+k*3)) as u32 & 7 {
                        0 => l, 1 => r,
                        n if l > r => ((8-n)*l+(n-1)*r)/7,
                        6 => 0, 7 => 255, n => ((6-n)*l+(n-1)*r)/5,
                    },
                    0x83f1 if !four && index == 3 => 0,
                    _ => 255,
                };
                pixels.add(j*w+i).write(rgb | (al << 24));
            }
        }
    }
}

// One shader translator slot describes each vec4 a program reads. Copy registers,
// matrix rows and literal vectors into a single dynamic uniform allocation.
#[no_mangle]
pub unsafe extern "C" fn uniforms(state: *const State, slots: *const u32, count: usize,
                                 out: *mut u32) {
    let s = &*state;
    let mut derived = None;
    for i in 0..count {
        let from = slots.add(shader::VECTORS_AT + i*5);
        let source = *from as usize;
        for k in 0..4 {
            let value = if *from >= shader::DERIVED {
                    derived.get_or_insert_with(glsl::Derived::new)
                        .word(s, *from - shader::DERIVED, *from.add(1+k))
                } else if source == 0 { *from.add(1+k) }
                else if (LOCAL..RECT).contains(&source) {
                    assembly::local_word(s,source-LOCAL+k)
                } else if source>=vao::CURRENT_BASE {
                    vao::word(s,source-vao::CURRENT_BASE+k)
                } else { s[source + k * *from.add(1) as usize] };
            out.add(i*4+k).write(value);
        }
    }
}

// Host-facing ABI for a single in-thread GL context. This spare part of State
// is separate from the pipeline key and the 512-entry draw list.
const MIRROR: usize = 5504;
const GL_ERROR: usize = 5800;
const NEXT_NAME: usize = 5801;

#[no_mangle]
pub unsafe extern "C" fn names(state: *mut State, kind: u32, count: i32) -> u32 {
    let s = &mut *state;
    if count < 0 || kind > 1 {
        if s[GL_ERROR] == 0 { s[GL_ERROR] = 0x501; }
        return 0;
    }
    if kind == 0 { return texture::reserve_textures(s,count,core::ptr::null_mut()); }
    let at = NEXT_NAME+kind as usize;
    let first = s[at]+1;
    if count as u32 > 8191-s[at] {
        if s[GL_ERROR] == 0 { s[GL_ERROR] = 0x505; }
        return 0;
    }
    s[at] += count as u32;
    first
}

#[no_mangle]
pub unsafe extern "C" fn error(state: *mut State, value: u32, take: bool) -> u32 {
    let s = &mut *state;
    if s[GL_ERROR] == 0 { s[GL_ERROR] = value; }
    let result = s[GL_ERROR];
    if take { s[GL_ERROR] = 0; }
    result
}

// Limits exposed by the demo path, in the same units as the GL queries.
#[no_mangle]
pub unsafe extern "C" fn query(state: *mut State, key: u32) -> i32 {
    scalar(&mut *state,key)
}
fn scalar(s: &mut State, key: u32) -> i32 {
    if let Some(v)=raster::capability(s,key) {return v as i32;}
    if let Some(v)=raster::value(s,key) {return v as i64 as i32;}
    if let Some(v)=vao::query(s,key) {return v;}
    if let Some(v)=client::query(s,key) {return v;}
    if let Some(v)=buffer::bound_value(s,key) {return v;}
    if let Some(v)=unsafe{buffer::pixels::query(s,key)} {return v;}
    match key {
        0x935c => s[raster::CLIP_ORIGIN] as i32, 0x935d => s[raster::CLIP_DEPTH_MODE] as i32,
        0xb45=>s[CULL] as i32, 0xb74=>s[DEPTH] as i32, 0xbc1=>s[ALPHA] as i32,
        0xd30 => eval::MAX_ORDER as i32,
        0xdd1 => s[eval::GRID] as i32,
        0xb30 => s[lists::MODE] as i32,
        0xb32 => s[lists::BASE] as i32,
        0xb33 => s[lists::INDEX] as i32,
        0xb37 => lists::LIMIT as i32,
        0x9143 => 1024,
        0x9144 | 0x826c | 0x90bc => 64,
        0x82e8 => 256,
        0x9145 => s[debug::COUNT] as i32,
        0x8243 => debug::next_length(s) as i32,
        0x826d => 1 + s[debug::DEPTH] as i32,
        0x8f38 => texture::IMAGE_UNITS as i32,
        0x906d | 0x90ca..=0x90cd => 0,
        0x90ce | 0x90cf | 0x91bd => 4,
        0x90eb => 256,
        0x8262 => 16384,
        0x91bb => 10,
        0x91bc => 16,
        0x8263 => 1024,
        0x8266 => 1024 + 10 * 4096,
        0x90db => 8,
        0x910e..=0x9110 => texture::MAX_SAMPLES,
        0x88ff => 256,
        0xd33 => 8192, 0x84e2 | 0x8e71 => 4, 0x8871 => 8, 0x8b4d | 0x8872 | 0x84ff => 16,
        0x864b => s[assembly::WRONG_AT] as i32 - 1,
        0xb46 => s[WINDING] as i32, 0xbe2 => (s[FLAGS] & BLEND != 0) as i32,
        0xbe0 | 0x80c8 => s[DST] as i32, 0xbe1 | 0x80c9 => s[SRC] as i32,
        0x80ca => s[DST_ALPHA] as i32, 0x80cb => s[SRC_ALPHA] as i32,
        0x8009 => s[EQ_RGB] as i32, 0x883d => s[EQ_ALPHA] as i32,
        0xb72 => s[ZWRITE] as i32,
        0x84e0 => 0x84c0+s[UNIT] as i32, 0x84e1 => 0x84c0+s[CLIENT] as i32,
        _ => { fail(s, 0x500); i32::MIN }
    }
}
mod shader;
mod encoder;
use encoder::buffer;

/// Gives back what a context holds in the run but its buffers, which a group may keep: lists name
/// attributes, and what a program is current for goes before the programs.
#[no_mangle]
pub unsafe extern "C" fn release_context(s: &mut State) {
    instances::release_runs(s);
    immediate::eval::release_curves(s);
    lists::release_lists(s);
    server::release_attributes(s);
    vao::release_vaos(s);
    glsl::release_glsl(s);
    shared::leave(s);
    assembly::release_programs(s);
    queries::release_queries(s);
    debug::release_debug(s);
    sync::release_syncs(s);
    texture::release_textures(s);
    framebuffer::release_framebuffers(s);
    polygon::release_polygons(s);
}

#[no_mangle]
pub unsafe extern "C" fn direct_encoder(state:*mut State, encoder:u32) {
    (*state)[5804]=encoder;
}
