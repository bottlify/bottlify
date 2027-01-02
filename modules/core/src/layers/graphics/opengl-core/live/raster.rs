/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Stencil records retain guest precision. Only the device plan uses stencil8.
use super::*;

pub const EXT_BACK: usize = 5824;
pub const CLAMP: usize = 5832;
const FRONT_FACE: u32 = 0x404;
const BACK_FACE: u32 = 0x405;
const BOTH: u32 = 0x408;

pub fn stencil(s: &mut State, op: u32, p: &[u32]) -> bool {
    let separate = matches!(
        op,
        glStencilFuncSeparate | glStencilMaskSeparate | glStencilOpSeparate
    );
    let face = if separate { p[0] } else { BOTH };
    if !matches!(face, FRONT_FACE | BACK_FACE | BOTH) {
        return fail(s, 0x500);
    }
    let params = &p[separate as usize..];
    let (offset, len) = match op {
        glStencilFunc | glStencilFuncSeparate if (0x200..=0x207).contains(&params[0]) => (0, 3),
        glStencilMask | glStencilMaskSeparate => (3, 1),
        glStencilOp | glStencilOpSeparate
            if params[..3]
                .iter()
                .all(|&v| matches!(v, 0 | 0x150a | 0x1e00..=0x1e03 | 0x8507 | 0x8508)) =>
        {
            (4, 3)
        }
        _ => return fail(s, 0x500),
    };
    let selected = s[FRONT] != 0;
    let mut store =
        |base: usize| s[base + offset..base + offset + len].copy_from_slice(&params[..len]);
    if !separate && selected {
        store(EXT_BACK);
    } else {
        if face != BACK_FACE {
            store(ST);
        }
        if face != FRONT_FACE {
            store(ST + 8);
        }
    }
    true
}

pub fn value(s: &State, key: u32) -> Option<f64> {
    let active = if s[FRONT] == 0 { ST } else { EXT_BACK };
    let (at, k) = match key {
        0x8911 => return Some(if active == ST { FRONT_FACE } else { BACK_FACE } as f64),
        0xb91 => return Some(s[CLEARS] as i32 as f64),
        0xb92..=0xb98 => (active, [0, 2, 4, 5, 6, 1, 3][(key - 0xb92) as usize]),
        0x8800..=0x8803 => (ST + 8, [0, 4, 5, 6][(key - 0x8800) as usize]),
        0x8ca3..=0x8ca5 => (ST + 8, (key - 0x8ca2) as usize),
        _ => return None,
    };
    Some(if k == 1 {
        s[at + k] as i32 as f64
    } else {
        s[at + k] as f64
    })
}

pub fn capability(s: &State, key: u32) -> Option<bool> {
    if let Some(mask) = flag(key) {
        return Some(s[BITS] & mask != 0);
    }
    if let Some(mask) = texture_flag(key, s[UNIT]) {
        return Some(s[extra_bits(s[UNIT])] & mask != 0);
    }
    let unit = s[UNIT] as usize;
    let flag = match key {
        0xd90..=0xd98 | 0xdb0..=0xdb8 => return Some(s[eval::ENABLED] & eval::bit(key) != 0),
        0xd10 | 0xd11 => return Some(buffer::pixels::value(s, key) != 0.),
        0xb51 => return Some(s[lighting::VIEWER] != 0),
        0xb52 => return Some(s[lighting::SIDES] != 0),
        0xb72 => return Some(s[ZWRITE] != 0),
        0xc23 => return Some(s[MASK] & 1 != 0),
        0x80ab => return Some(s[INVERT] != 0),
        0xcf0 | 0xcf1 | 0xd00 | 0xd01 => {
            return unsafe { buffer::pixels::query(s, key).map(|v| v != 0) };
        }
        0xb71 => Z,
        0xbe2 => BLEND,
        0xb44 => CULLING,
        0xb90 => STENCIL,
        0xc11 => SCISSOR,
        0x8458 => COLOR_SUM,
        0x8077 => return Some(s[vao::EXTRA] & (1 << 17) != 0),
        0x8079 => return Some(s[vao::EXTRA] & (1 << 16) != 0),
        0x8f9d => return Some(s[instances::RESTART] & 1 != 0),
        0x8d69 => return Some(s[instances::RESTART] & 2 != 0),
        0x8074 => return Some(s[VERTEX_MASK] & 1 != 0),
        0x8075 => return Some(s[VERTEX_MASK] & (1 << 2) != 0),
        0x8076 => return Some(s[VERTEX_MASK] & (1 << 3) != 0),
        0x8078 => return Some(s[VERTEX_MASK] & (1 << (8 + s[CLIENT])) != 0),
        0x845e => return Some(s[VERTEX_MASK] & (1 << 4) != 0),
        0x8457 => return Some(s[VERTEX_MASK] & (1 << 5) != 0),
        0xb60 => fog::ON,
        0xbc0 => ALPHA_TEST,
        0x8910 => TWO,
        0x8037 => OFFSET,
        0x8620 => VERT,
        0x8804 => FRAG,
        0x3000..=0x3005 => return Some(s[generation::MASK] & (1 << (key - 0x3000)) != 0),
        0xc60..=0xc63 => return Some(s[generators(unit)] & (1 << (4 * (unit & 7) + key as usize - 0xc60)) != 0),
        0xde1 | 0x8513 => {
            return Some(s[unit_at(unit) + 2] & (if key == 0xde1 { 1 } else { 2 }) != 0)
        }
        _ => return lighting::enabled(s, key),
    };
    Some(s[FLAGS] & flag != 0)
}

#[no_mangle]
pub unsafe extern "C" fn enabled(s: &mut State, key: u32) -> u32 {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return 0;
    }
    match capability(s, key) {
        Some(on) => on as u32,
        None => {
            fail(s, 0x500);
            0
        }
    }
}

// Slot zero lives in the original records, including for glPopAttrib.
// The other draw buffers retain their own values across a colour group pop.
const BLENDS: usize = BLEND_ALPHA + 1;
pub const SCISSORS: usize = BLENDS + 1;
const MASKS: usize = framebuffer::SLOTS + 1;
const _: () = assert!(SCISSORS < EXT_BACK && MASKS < N);

// Other indices' bitset, slot zero's flag, and number of valid indices.
fn indexed_layout(key: u32) -> Option<(usize, u32, u32)> {
    match key {
        0xbe2 => Some((BLENDS, BLEND, 4)),
        0xc11 => Some((SCISSORS, SCISSOR, VIEWPORTS as u32)),
        _ => None,
    }
}

pub fn enable_all(s: &mut State, key: u32, on: bool) -> bool {
    let Some((at, flag, limit)) = indexed_layout(key) else { return false };
    toggle(s, FLAGS, flag, on);
    if at == SCISSORS {
        s[APART + 3] = 0;
    }
    s[at] = if on { (1 << limit) - 2 } else { 0 };
    true
}

pub fn indexed_cap(s: &mut State, key: u32, i: u32) -> Option<(usize, u32)> {
    let Some((at, flag, limit)) = indexed_layout(key) else {
        fail(s, 0x500);
        return None;
    };
    if i >= limit {
        fail(s, 0x501);
        return None;
    }
    Some(if i == 0 { (FLAGS, flag) } else { (at, 1 << i) })
}

#[no_mangle]
pub extern "C" fn enabled_at(s: &mut State, key: u32, i: u32) -> u32 {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return 0;
    }
    indexed_cap(s, key, i).is_some_and(|(at, bit)| s[at] & bit != 0) as u32
}

pub fn all_masks(s: &mut State, mask: u32) {
    s[MASK] = mask;
    s[MASKS] = mask * 0x1110;
}

pub fn set_mask(s: &mut State, i: u32, mask: u32) {
    if i >= 4 {
        fail(s, 0x501);
    } else if i == 0 {
        s[MASK] = mask;
    } else {
        let shift = i * 4;
        s[MASKS] = (s[MASKS] & !(15 << shift)) | (mask << shift);
    }
}

pub fn masks(s: &State) -> u32 {
    s[MASKS] | s[MASK]
}

pub fn blends(s: &State) -> u32 {
    s[BLENDS] | (s[FLAGS] & BLEND != 0) as u32
}

pub unsafe fn clear(s: &mut State, p: &[u32]) -> bool {
    let mut mask = p[0];
    if mask & !0x4700 != 0 {
        return fail(s, 0x501);
    }
    if !framebuffer::ready(s) {
        return true;
    }
    mask &= 0x4500;
    if !framebuffer::has(s, 1) {
        mask &= !0x4000;
    }
    if !framebuffer::has(s, 2) {
        mask &= !0x100;
    }
    if !framebuffer::has(s, 4) {
        mask &= !0x400;
    }
    let color = if mask & 0x4000 != 0 {
        framebuffer::color_plan(s) & 0xffff
    } else {
        0
    };
    let stencil = if mask & 0x400 != 0 {
        s[ST + 3] & 255
    } else {
        0
    };
    if color == 0 {
        mask &= !0x4000;
    }
    if stencil == 0 {
        mask &= !0x400;
    }
    if s[ZWRITE] == 0 {
        mask &= !0x100;
    }
    if mask == 0 || queries::skip(s) {
        return true;
    }
    scissors(s);
    if s[RECT + 6] == 0 || s[RECT + 7] == 0 { return true; }
    drain(s);
    let whole: [u32; 4] = core::array::from_fn(|k| s[CLEAR + k]);
    // A target of whole numbers takes them so, and every other as floats.
    let given = s[framebuffer::CLEARS_WHOLE];
    let takes = framebuffer::takes_whole(s);
    if (given != 0) != takes {
        for k in CLEAR..CLEAR + 4 {
            s[k] = if takes { f32::from_bits(s[k]) as i32 as u32 }
                else if given == 1 { (s[k] as i32 as f32).to_bits() } else { (s[k] as f32).to_bits() };
        }
    }
    let held: [f32; 4] = core::array::from_fn(|k| f32::from_bits(s[CLEAR + k]).clamp(0., 1.));
    s[framebuffer::CLEAR_WORD] = if color == 0 { 0 } else {
        held.iter().rev().fold(0, |word, v| word << 8 | (v * 255. + 0.5) as u32)
    };
    if s[framebuffer::FORMATS] == 0 { s[CLEAR..CLEAR + 4].copy_from_slice(&held.map(f32::to_bits)); }
    framebuffer::clear(s, p, mask | ((color & 15) << 16) | (stencil << 20));
    s[CLEAR..CLEAR + 4].copy_from_slice(&whole);
    true
}

fn face(s: &mut State, from: usize, to: usize) {
    s.copy_within(from..from + 7, to);
    s[to + 1] = a_ref(s[to + 1]);
    s[to + 2] &= 255;
    s[to + 3] &= 255;
}

fn reads_reference(s: &State, at: usize) -> bool {
    !matches!(s[at], 0x200 | 0x207) || (s[at + 3] != 0 && s[at + 4..at + 7].contains(&0x1e01))
}

// WebGPU has independent front and back operations but one reference and
// one pair of masks. Cull one side per draw only when sharing is impossible.
pub fn plan(s: &mut State, triangles: bool) -> bool {
    let f = s[FLAGS];
    let a = PIPE + 8;
    let b = PIPE + 16;
    if !triangles {
        s[PIPE + 3] = 0;
    }
    if triangles && f & OFFSET != 0 {
        s[PIPE + 5] = read_state::rounded(f32::from_bits(s[BIAS]) as f64) as i32 as u32;
        s[PIPE + 6] = s[SLOPE];
        s[PIPE + 23] = s[CLAMP];
    } else {
        s[PIPE + 5] = 0;
        s[PIPE + 6] = 0;
        s[PIPE + 23] = 0;
    }
    if f & STENCIL == 0 || !framebuffer::has(s, 4) {
        s[a..a + 7].fill(0);
        s[b..b + 7].fill(0);
        return false;
    }
    let back = if f & TWO != 0 { EXT_BACK } else { ST + 8 };
    if s[PIPE + 3] == FRONT_FACE || s[PIPE + 7] & polygon::BACK != 0 {
        face(s, back, a);
        face(s, back, b);
        return false;
    }
    face(s, ST, a);
    if !triangles || s[PIPE + 3] == BACK_FACE {
        face(s, ST, b);
        return false;
    }
    face(s, back, b);
    let different = s[a + 2] != s[b + 2]
        || s[a + 3] != s[b + 3]
        || (s[a + 1] != s[b + 1] && reads_reference(s, a) && reads_reference(s, b));
    if different {
        s[PIPE + 3] = BACK_FACE;
    } else if s[a + 1] != s[b + 1] && reads_reference(s, b) {
        s[a + 1] = s[b + 1];
    }
    different
}

pub unsafe fn second(s: &mut State) -> Option<(usize, usize, u32)> {
    s[PIPE + 3] = FRONT_FACE;
    s.copy_within(PIPE + 17..PIPE + 20, PIPE + 9);
    let pipe = pipeline(s)?;
    let slots = pipelines::slots(s, pipe);
    let group = bindings(s, pipe, slots.add(shader::TEXTURES_AT))?;
    Some((pipe, group, s[PIPE + 9]))
}

// Keep the original primitive order even for overlapping triangles. Both
// pipelines use the same vertex layout, indices and one uniform interval.
pub unsafe fn split(s: &mut State, at: usize, end: usize, back: (usize, usize, u32)) -> Option<()> {
    let mut packet = [0u32; 48];
    let n = end - at;
    packet[..n].copy_from_slice(&s[at..end]);
    let first = packet[3];
    let count = packet[4];
    first.checked_add(count)?;
    let source = packet[0] >> 16;
    let front = (packet[0] & 65535, packet[1], packet[5]);
    packet[4] = 3;
    for k in 0..count / 3 {
        packet[3] = first + 3 * k;
        for (pipe, group, reference) in [front, (back.0 as u32, back.1 as u32, back.2)] {
            if s[N] == 0 {
                if source != 0 && source != NON_INDEXED {
                    let e = s[encoder::buffer::PLAN] as *const encoder::Encoder;
                    mark_buffer(s, (*e).element_name(source));
                }
                for j in (16..n).step_by(2) {
                    mark_buffer(s, packet[j]);
                }
            }
            packet[0] = (source << 16) | pipe;
            packet[1] = group;
            packet[5] = reference;
            let out = LIST + 48 * s[N] as usize;
            s[out..out + n].copy_from_slice(&packet[..n]);
            if s[instances::NATIVE] != 0 {
                instances::packet(s, out)?;
            }
            s[N] += 1;
            if s[N] == 512 {
                drain(s);
            }
        }
    }
    Some(())
}

// Point, line and single-sample state live between lighting and texgen.
// Keep the full integer point parameters for glGetDoublev.
pub(super) const SIZE: usize = lighting::END;
pub(super) const WIDTH_LINE: usize = SIZE + 1;
const PATTERN: usize = SIZE + 2;
const REPEAT: usize = SIZE + 3;
pub(super) const BITS: usize = SIZE + 4;
pub(super) const PARAM: usize = SIZE + 5; // min, max, fade and three attenuation coefficients, f64
const ORIGIN: usize = PARAM + 12;
pub(super) const COVERAGE: usize = ORIGIN + 1;
const INVERT: usize = ORIGIN + 2;
const SAMPLE_MASK: usize = ORIGIN + 3;
const SHADING: usize = ORIGIN + 4;
pub(super) const PROVOKE: usize = ORIGIN + 5;
const LIMITED: usize = ORIGIN + 6;
pub const POINT: usize = ORIGIN + 7; // viewport size, point size, lower limit
pub const DISTANCE: usize = POINT + 4; // attenuation and upper limit
const _: () = assert!(DISTANCE + 4 <= generation::EYE);
const MULTISAMPLE: u32 = 1 << 8;
const DITHER: u32 = 1 << 15;
const COLOR_LOGIC_OP: u32 = 1 << 17;
const DISCARD: u32 = 1 << 24;
// One bit per unit and target, outside the shader-visible 2D and cube map
// mask. Binding/upload for the extra targets is independent of these enables.
pub(super) const TEXTURE_BITS: usize = read_state::RESULT + 38;

fn extra_bits(unit: u32) -> usize {
    if unit < 8 { TEXTURE_BITS } else { HIGH_TEXTURES }
}

/// Says once that a unit's texture is not sampled, where a draw without a shader has one of a
/// target it has no sampler for, and no other that goes before it (2.1 section 3.8.16).
pub unsafe fn unsampled(s: &mut State) {
    const SAID: u32 = 1 << 19;
    if s[TEXTURE_BITS] & 0xff_ffff == 0 || s[REPORTED] & SAID != 0 { return; }
    for unit in 0..8 {
        let on = s[unit_at(unit) + 2];
        let enabled = s[TEXTURE_BITS] >> unit;
        let target = match () {
            _ if on & 2 != 0 => continue,
            _ if enabled & 1 << 8 != 0 => 0x806f,
            _ if enabled & 1 << 16 != 0 => 0x84f5,
            _ if on & 1 == 0 && enabled & 1 != 0 => 0xde0,
            _ => continue,
        };
        let id = s[texture::binding(unit, texture::target(target).unwrap())] as usize;
        if encoder::complete(s, id, false) {
            s[REPORTED] |= SAID;
            glsl::lose("a texture of one dimension, a rectangle or a volume enabled without a shader is not sampled");
            return;
        }
    }
}
fn texture_flag(key: u32, unit: u32) -> Option<u32> {
    let offset = match key {
        0xde0 => 0,
        0x806f => 8,
        0x84f5 => 16,
        _ => return None,
    };
    Some(1 << (offset + (unit & 7)))
}

pub fn discard(s: &State) -> bool {
    s[BITS] & DISCARD != 0
}

pub fn init(s: &mut State) {
    depth_range(s, 0., 1.);
    s[CLIP_ORIGIN] = LOWER_LEFT;
    s[CLIP_DEPTH_MODE] = NEGATIVE_ONE_TO_ONE;
    store(s, POSITION, &[0., 0., 0., 1.]);
    store(s, RASTER_COLOR, &[1.; 4]);
    store(s, RASTER_UV, &[0., 0., 0., 1.]);
    s[SIZE] = 1f32.to_bits();
    s[WIDTH_LINE] = 1f32.to_bits();
    s[PATTERN] = 65535;
    s[REPEAT] = 1;
    // Dithering, shader compiler, RGBA mode and initial raster validity.
    s[BITS] = MULTISAMPLE | DITHER | (1 << 25) | (1 << 26) | VALID;
    s[ORIGIN] = 0x8ca2;
    s[COVERAGE] = 1f32.to_bits();
    s[SAMPLE_MASK] = u32::MAX;
    s[COLOR_CLAMPS..COLOR_CLAMPS + 3].copy_from_slice(&[1, FIXED_ONLY, FIXED_ONLY]);
    s[PROVOKE] = 0x8e4e;
    s[RENDER_MODE] = 0x1c00; // GL_RENDER
    s[LOGIC_OP_MODE] = 0x1503; // GL_COPY
    for (i, v) in [0f64, 64., 1., 1., 0., 0.].iter().enumerate() {
        s[PARAM + 2 * i] = v.to_bits() as u32;
        s[PARAM + 2 * i + 1] = (v.to_bits() >> 32) as u32;
    }
    s[DISTANCE] = 1f32.to_bits();
    s[DISTANCE + 3] = 64f32.to_bits();
}

fn flag(key: u32) -> Option<u32> {
    Some(match key {
        0xb10 => 1,
        0xb20 => 2,
        0xb24 => 4,
        0xb41 => 8,
        0xb42 => 16384,
        0x8861 => 16,
        0x8642 => 32,
        0x2a01 => 64,
        0x2a02 => 128,
        0x809d..=0x80a0 => MULTISAMPLE << (key - 0x809d),
        0x8e51 => 4096,
        0x8c36 => 8192,
        0xbd0 => DITHER,
        0xbf1 => 1 << 16,
        0xbf2 => COLOR_LOGIC_OP,
        0xd80 => 1 << 18,
        0x864f => 1 << 19,
        0x884f => 1 << 20,
        0x92e0 => 1 << 21,
        0x8242 => 1 << 22,
        0x8643 => 1 << 23,
        0x8c89 => DISCARD,
        // The reference checks boolean state in glIsEnabled. Its drawable
        // query for DOUBLEBUFFER lives separately in glGet*.
        0x8dfa => 1 << 25,
        0xc31 => 1 << 26,
        0xc30 => 1 << 27,
        0xb08 => VALID,
        0xc32 => 1 << 29,
        0xc33 => 1 << 30,
        _ => return None,
    })
}
/// Whether a switch kept as a bit here is on.
pub fn switched(s: &State, key: u32) -> bool {
    flag(key).is_some_and(|bit| s[BITS] & bit != 0)
}
pub fn set_enabled(s: &mut State, key: u32, on: bool) -> bool {
    if let Some(mask) = texture_flag(key, s[UNIT]) {
        toggle(s, extra_bits(s[UNIT]), mask, on);
        return true;
    }
    let scalar = match key {
        0xb51 => Some(lighting::VIEWER),
        0xb52 => Some(lighting::SIDES),
        0xb72 => Some(ZWRITE),
        0xc23 => Some(MASK),
        0x80ab => Some(INVERT),
        _ => None,
    };
    if let Some(at) = scalar {
        toggle(s, at, 1, on);
        return true;
    }
    let Some(mask) = flag(key) else {
        return false;
    };
    toggle(s, BITS, mask, on);
    true
}

pub fn parameter(s: &mut State, key: u32, p: &[u32]) -> bool {
    let value = |i: usize| f64::from_bits(p[i] as u64 | (p[i + 1] as u64) << 32);
    if p.len() < 2 {
        return false;
    }
    match key {
        0x8126..=0x8129 => {
            let n = if key == 0x8129 { 6 } else { 2 };
            if n == 2 && !(value(0) >= 0.) {
                return fail(s, 0x501);
            }
            let at = PARAM + 2 * (key as usize - 0x8126);
            if key == 0x8129 && p.len() == 2 {
                // Scalar f/i exports supply just the constant. JS replaces the
                // other slots with undefined, which becomes NaN in numeric queries.
                store(s, at, &[value(0), f64::NAN, f64::NAN]);
                // Keep incomplete coefficients out of the distance calculation.
                s[DISTANCE..DISTANCE + 3].copy_from_slice(&[1f32.to_bits(), 0, 0]);
                return true;
            }
            if p.len() < n {
                return fail(s, 0x501);
            }
            s[at..at + n].copy_from_slice(&p[..n]);
            match key {
                0x8126 => s[POINT + 3] = (value(0) as f32).to_bits(),
                0x8127 => s[DISTANCE + 3] = (value(0) as f32).to_bits(),
                0x8129 => {
                    for j in 0..3 {
                        s[DISTANCE + j] = (value(2 * j) as f32).to_bits();
                    }
                }
                _ => (),
            }
        }
        0x8ca0 if value(0) == 0x8ca1 as f64 || value(0) == 0x8ca2 as f64 => {
            s[ORIGIN] = value(0) as u32
        }
        _ => return fail(s, 0x500),
    }
    true
}

const FIXED_ONLY: u32 = 0x891d;

// Like the JS renderer, retain these settings without changing single-sample
// draws or device colour conversion. Report each distinct limitation once.
pub(super) fn report(s: &mut State, bit: u32, target: u32, value: u32) {
    if s[REPORTED] & bit == 0 {
        s[REPORTED] |= bit;
        let packet = [target, value];
        unsafe { emit(91, packet.as_ptr(), 2, 0); }
    }
}

// Like JS, selection and feedback leave draws enabled and collect no hits.
// Render mode is context state outside the server attribute stack.
#[no_mangle]
pub extern "C" fn render_mode(s: &mut State, mode: u32) -> i32 {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
    } else if !(0x1c00..=0x1c02).contains(&mode) {
        fail(s, 0x500);
    } else {
        if mode != 0x1c00 {
            report(s, 1 << 11, 0xc40, mode);
        }
        s[RENDER_MODE] = mode;
    }
    0
}

pub fn apply(s: &mut State, op: u32, a: u32, b: u32) -> bool {
    match op {
        // JS accepts every operation without accumulation storage. Report
        // only on execution, including when a compiled list is replayed.
        glAccum => report(s, 1 << 12, 0x0200, a), // GL_ACCUM_BUFFER_BIT
        glLineWidth | glPointSize => {
            if !(f32::from_bits(a) > 0.) {
                return fail(s, 0x501);
            }
            s[if op == glLineWidth { WIDTH_LINE } else { SIZE }] = a;
        }
        1037 => {
            s[REPEAT] = (a as i32).clamp(1, 256) as u32;
            s[PATTERN] = b & 65535;
        }
        1039 => {
            s[COVERAGE] = f32::from_bits(a).clamp(0., 1.).to_bits();
            s[INVERT] = (b != 0) as u32;
        }
        1040 => s[SHADING] = f32::from_bits(a).clamp(0., 1.).to_bits(),
        1041 if a == 0 => {
            s[SAMPLE_MASK] = b;
            if b & 1 == 0 {
                report(s, 1, 0x8e52, b);
            }
        }
        glClampColor => {
            if !(0x891a..=0x891c).contains(&a) || !matches!(b, 0 | 1 | FIXED_ONLY) {
                return fail(s, 0x500);
            }
            let index = a - 0x891a;
            s[COLOR_CLAMPS + index as usize] = b;
            let default = if index == 0 { 1 } else { FIXED_ONLY };
            if b != default {
                let mode = if b == FIXED_ONLY { 2 } else { b };
                report(s, 2 << (3 * index + mode), a, b);
            }
        }
        1041 => return fail(s, 0x501),
        glLogicOp if (0x1500..=0x150f).contains(&a) => s[LOGIC_OP_MODE] = a,
        1042 if matches!(a, 0x8e4d | 0x8e4e) => s[PROVOKE] = a,
        _ => return fail(s, 0x500),
    }
    true
}

pub fn query(s: &State, key: u32, out: &mut [f64; 16]) -> usize {
    out[0] = match key {
        0xb11 => f32::from_bits(s[SIZE]) as f64,
        0xb21 => f32::from_bits(s[WIDTH_LINE]) as f64,
        0xb12 | 0x846d | 0xb22 | 0x846e => {
            out[0] = 1.;
            out[1] = if matches!(key, 0xb12 | 0x846d) {
                64.
            } else {
                1.
            };
            return 2;
        }
        0xb13 | 0xb23 | 0x8e59 => 1.,
        0xb25 => s[PATTERN] as f64,
        0xb26 => s[REPEAT] as f64,
        0x8126..=0x8129 => {
            let start = PARAM + 2 * (key as usize - 0x8126);
            let n = if key == 0x8129 { 3 } else { 1 };
            for (i, v) in out[..n].iter_mut().enumerate() {
                let at = start + 2 * i;
                *v = f64::from_bits(s[at] as u64 | (s[at + 1] as u64) << 32);
            }
            return n;
        }
        0x8ca0 => s[ORIGIN] as f64,
        0x80a8 | 0x80a9 | 0x8e4c => 0.,
        0x80aa => f32::from_bits(s[COVERAGE]) as f64,
        0x80ab => s[INVERT] as f64,
        0x891a..=0x891c => s[COLOR_CLAMPS + (key - 0x891a) as usize] as f64,
        0x8e52 => s[SAMPLE_MASK] as i32 as f64,
        0x8c37 => f32::from_bits(s[SHADING]) as f64,
        0xc40 => s[RENDER_MODE] as f64,
        0xbf0 => s[LOGIC_OP_MODE] as f64,
        0x8e4f => s[PROVOKE] as f64,
        0x825e | 0x825f => 0x8260 as f64,
        _ => return 0,
    };
    1
}

#[no_mangle]
pub extern "C" fn sample_position(s: &mut State, key: u32, index: u32) -> usize {
    let code = if s[immediate::ACTIVE] != 0 {
        0x502
    } else if key != 0x8e50 {
        0x500
    } else if index != 0 {
        0x501
    } else {
        0
    };
    if code != 0 {
        fail(s, code);
        return 0;
    }
    for j in [read_state::RESULT, read_state::RESULT + 2] {
        s[j] = 0;
        s[j + 1] = (0.5f64.to_bits() >> 32) as u32;
    }
    2
}

/// Whether flat values are a primitive's last vertex's, where anything is flat.
pub fn last(s: &State) -> bool {
    s[PROVOKE] == 0x8e4e && (s[FLAGS] & FLAT != 0 || glsl::flat(s))
}
pub fn large(s: &State) -> bool {
    f32::from_bits(s[SIZE]) >= 1.5
        || f32::from_bits(s[POINT + 3]) >= 1.5
        || s[BITS] & 32 != 0 && (s[FLAGS] & VERT != 0 || glsl::sizes_points(s))
        || s[DISTANCE..DISTANCE + 3] != [1f32.to_bits(), 0, 0]
}

#[no_mangle]
pub extern "C" fn limited_raster_draws(s: &State) -> u32 {
    s[LIMITED]
}

pub fn primitive(s: &mut State, mode: u32) {
    let flags = s[BITS];
    // JS WebGPU writes fragments normally and warns on the first affected draw.
    if flags & COLOR_LOGIC_OP != 0 {
        report(s, 1 << 10, 0xbf2, s[LOGIC_OP_MODE]);
    }
    if mode == 4 && flags & 16384 != 0 {
        s[PIPE + 7] |= polygon::STIPPLE;
    }
    let limited = match mode {
        0 => {
            if large(s) {
                s[PIPE + 7] |= 8;
                s[POINT] = (s[RECT + 2] as f32).to_bits();
                s[POINT + 1] = (s[RECT + 3] as f32).to_bits();
                s[POINT + 2] = s[SIZE];
                if flags & 32 != 0 && (s[FLAGS] & VERT != 0 || glsl::sizes_points(s)) {
                    s[PIPE + 7] |= 16;
                }
                if s[DISTANCE..DISTANCE + 3] != [1f32.to_bits(), 0, 0] && s[FLAGS] & VERT == 0 {
                    s[PIPE + 7] |= 32;
                }
            }
            flags & (1 | 16) != 0
        }
        1 => flags & 6 != 0 || s[WIDTH_LINE] != 1f32.to_bits(),
        _ => flags & 8 != 0,
    };
    let offset =
        s[PIPE + 7] & polygon::BOUNDARY != 0 && flags & (if mode == 0 { 64 } else { 128 }) != 0;
    // State is queryable even for effects not implemented by this adapter.
    if offset || limited || flags & (512 | 1024 | 2048 | 4096 | 8192 | 0x9f0000) != 0
        || s[TEXTURE_BITS] | s[HIGH_TEXTURES] != 0
    {
        s[LIMITED] += 1;
    }
}

// Raster attributes are snapshots, independent of subsequent vertex state.
// Preserve doubles for glGetDoublev and narrow the depth range only for draws.
pub(super) const VALID: u32 = 1 << 28;
pub(super) const POSITION: usize = polygon::PATTERN + 64;
const RASTER_COLOR: usize = POSITION + 8;
const RASTER_UV: usize = RASTER_COLOR + 8;
const RASTER_DISTANCE: usize = RASTER_UV + 8;
pub(super) const POSITION_WORDS: usize = RASTER_DISTANCE + 2 - POSITION;
pub(super) const RANGE: usize = POSITION + POSITION_WORDS;
pub(super) const CLIP_ORIGIN: usize = RANGE + 4;
pub(super) const CLIP_DEPTH_MODE: usize = CLIP_ORIGIN + 1;
pub(super) const REMAP: usize = CLIP_DEPTH_MODE + 1;
// Slot zero stays in the draw ABI. The other slots occupy unused space
// before the texgen planes and before the high texture units.
pub const VIEWPORTS: usize = 16;
pub const EXTRA_WORDS: usize = (VIEWPORTS - 1) * 4;
pub const VIEWS: usize = REMAP + 4;
pub const RANGES: usize = VIEWS + EXTRA_WORDS;
pub const BOXES: usize = framebuffer::ONLY + 1;
// Integral draw rectangles lose the sign of Math.round(-0.5). Keep it
// for floating-point viewport queries, one bit per component.
pub const NEG_ZERO: usize = RANGES + EXTRA_WORDS;
pub(super) const COLOR_CLAMPS: usize = NEG_ZERO + 2;
const REPORTED: usize = COLOR_CLAMPS + 3;
pub(super) const LOGIC_OP_MODE: usize = REPORTED + 1;
const RENDER_MODE: usize = LOGIC_OP_MODE + 1;
const _: () = assert!(RENDER_MODE < generation::EYE);
const _: () = assert!(BOXES + EXTRA_WORDS <= HIGH_UNITS);

pub fn slot(base: usize, index: usize) -> usize {
    if index == 0 {
        return base;
    }
    let start = match base {
        VIEW => VIEWS,
        BOX => BOXES,
        _ => RANGES,
    };
    start + 4 * (index - 1)
}

pub fn rectangle_value(s: &State, base: usize, i: usize, j: usize) -> f64 {
    let bit = 4 * i + j;
    if base == VIEW && s[NEG_ZERO + bit / 32] & (1 << (bit % 32)) != 0 {
        return -0.;
    }
    s[slot(base, i) + j] as i32 as f64
}

// The model keeps indexed overrides separately from the base record.
// WGL copies the base, while glPushAttrib/glPopAttrib save both.
pub(super) const APART: usize = matrix::INDEXED_VIEWPORTS;
fn apart(base: usize) -> usize {
    APART + match base {
        VIEW => 0,
        RANGE => 1,
        BOX => 2,
        _ => 3,
    }
}

pub(super) fn set_apart(s: &mut State, base: usize, i: usize) {
    // Writing slot zero detaches all followers at their existing values.
    s[apart(base)] |= if i == 0 { (1 << VIEWPORTS) - 2 } else { 1 << i };
}

pub(super) fn copy_base(s: &mut State, base: usize) {
    let own = s[apart(base)];
    for i in 1..VIEWPORTS {
        if own & (1 << i) != 0 {
            continue;
        }
        if base == SCISSORS {
            toggle(s, SCISSORS, 1 << i, s[FLAGS] & SCISSOR != 0);
        } else {
            s.copy_within(base..base + 4, slot(base, i));
            if base == VIEW {
                let at = NEG_ZERO + i / 8;
                let shift = (i % 8) * 4;
                s[at] = (s[at] & !(15 << shift)) | ((s[NEG_ZERO] & 15) << shift);
            }
        }
    }
}

/// Another viewport, its depth range and its scissor in the place of the first's, and back by the
/// same call.
pub fn swap_viewport(s: &mut State, i: usize) {
    if i == 0 { return; }
    for base in [VIEW, RANGE, BOX] {
        for j in 0..4 { s.swap(base + j, slot(base, i) + j); }
    }
    let (first, own) = (s[FLAGS] & SCISSOR != 0, s[SCISSORS] & 1 << i != 0);
    toggle(s, FLAGS, SCISSOR, own);
    toggle(s, SCISSORS, 1 << i, first);
    let (near, far) = (matrix::double(&s[RANGE..], 0), matrix::double(&s[RANGE..], 1));
    set_range(s, RANGE, near, far);
}

pub fn broadcast(s: &mut State, base: usize) {
    s[apart(base)] = 0;
    if base == VIEW {
        s[NEG_ZERO..NEG_ZERO + 2].fill(0);
    }
    for i in 1..VIEWPORTS {
        s.copy_within(base..base + 4, slot(base, i));
    }
}

pub fn viewport_array(s: &mut State, base: usize, first: usize, count: usize, data: &[u32]) -> bool {
    if first > VIEWPORTS || count > VIEWPORTS - first {
        return fail(s, 0x501);
    }
    let Some(words) = data.get(..4 * count) else { return false };
    // Validate the entire call before changing even the first rectangle.
    if words.chunks_exact(4).any(|p| match base {
        VIEW => f32::from_bits(p[2]) < 0. || f32::from_bits(p[3]) < 0.,
        BOX => (p[2] as i32) < 0 || (p[3] as i32) < 0,
        _ => false,
    }) {
        return fail(s, 0x501);
    }
    for (i, p) in (first..).zip(words.chunks_exact(4)) {
        set_apart(s, base, i);
        let at = slot(base, i);
        match base {
            VIEW => {
                for j in 0..4 {
                    let input = f32::from_bits(p[j]);
                    let v = read_state::rounded(input as f64);
                    let bit = 4 * i + j;
                    toggle(s, NEG_ZERO + bit / 32, 1 << (bit % 32), v == 0. && input.is_sign_negative());
                    let bounded = if j < 2 { v.clamp(-32768., 32767.) } else { v.min(4096.) };
                    s[at + j] = bounded as i32 as u32;
                }
            }
            BOX => s[at..at + 4].copy_from_slice(p),
            _ => {
                // Array calls use Math.max(0, v), turning negative zero positive.
                let value = |k| matrix::double(p, k) + 0.;
                set_range(s, at, value(0), value(1));
            }
        }
    }
    true
}

const LOWER_LEFT: u32 = 0x8ca1;
const UPPER_LEFT: u32 = 0x8ca2;
const NEGATIVE_ONE_TO_ONE: u32 = 0x935e;
const ZERO_TO_ONE: u32 = 0x935f;

pub fn clip_control(s: &mut State, origin: u32, depth: u32) -> bool {
    if !matches!(origin, LOWER_LEFT | UPPER_LEFT)
        || !matches!(depth, NEGATIVE_ONE_TO_ONE | ZERO_TO_ONE)
    {
        return fail(s, 0x500);
    }
    s[CLIP_ORIGIN] = origin;
    s[CLIP_DEPTH_MODE] = depth;
    true
}

pub fn upper_left(s: &State) -> bool {
    s[CLIP_ORIGIN] == UPPER_LEFT
}

pub fn zero_to_one(s: &State) -> bool {
    s[CLIP_DEPTH_MODE] == ZERO_TO_ONE
}

// The viewport always has ascending bounds. Reverse clip Z in the vertex
// shader, using the original doubles even when both bounds round to one f32.
pub fn clip_remap(s: &mut State) {
    let reversed = matrix::double(&s[RANGE..], 0) > matrix::double(&s[RANGE..], 1);
    let flip = framebuffer::offscreen(s) ^ upper_left(s);
    let (z, w) = match (zero_to_one(s), reversed) {
        (false, false) => (0.5f32, 0.5f32),
        (false, true) => (-0.5, 0.5),
        (true, false) => (1., 0.),
        (true, true) => (-1., 1.),
    };
    s[REMAP] = if flip { -1f32 } else { 1f32 }.to_bits();
    s[REMAP + 1] = z.to_bits();
    s[REMAP + 2] = w.to_bits();
}

fn store(s: &mut State, at: usize, values: &[f64]) {
    for (i, v) in values.iter().enumerate() {
        s[at + 2 * i] = v.to_bits() as u32;
        s[at + 2 * i + 1] = (v.to_bits() >> 32) as u32;
    }
}

pub fn depth_range(s: &mut State, near: f64, far: f64) {
    set_range(s, RANGE, near, far);
    broadcast(s, RANGE);
}

fn set_range(s: &mut State, at: usize, near: f64, far: f64) {
    let range = [near.clamp(0., 1.), far.clamp(0., 1.)];
    store(s, at, &range);
    if at != RANGE {
        return;
    }
    let [near, far] = range;
    s[MINZ] = (near.min(far) as f32).to_bits();
    s[MAXZ] = (near.max(far) as f32).to_bits();
}

pub fn position_query(s: &State, key: u32, values: &mut [f64; 16]) -> usize {
    let (at, count) = match key {
        0xb04 => (RASTER_COLOR, 4),
        0xb06 => (RASTER_UV, 4),
        0xb07 => (POSITION, 4),
        0xb09 => (RASTER_DISTANCE, 1),
        0xb70 => (RANGE, 2),
        _ => return 0,
    };
    for (i, v) in values[..count].iter_mut().enumerate() {
        *v = matrix::double(&s[at..], i);
    }
    count
}

fn transform(m: [f64; 16], [x, y, z, w]: [f64; 4]) -> [f64; 4] {
    core::array::from_fn(|i| m[i] * x + m[i + 4] * y + m[i + 8] * z + m[i + 12] * w)
}

pub fn position(s: &mut State, op: u32, p: &[u32]) -> bool {
    if s[read_state::CORE] != 0 {
        return fail(s, 0x502);
    }
    let x = matrix::double(p, 0);
    let y = matrix::double(p, 1);
    let z = if op == glRasterPos2f { 0. } else { matrix::double(p, 2) };
    let near = matrix::double(&s[RANGE..], 0);
    let far = matrix::double(&s[RANGE..], 1);
    let mut color = core::array::from_fn(|i| matrix::double(&s[wide(COLOR)..], i));
    let (pos, distance) = if op == glWindowPos3f {
        let depth = near + z.clamp(0., 1.) * (far - near);
        ([x, y, depth, 1.], matrix::double(&s[fog::WIDE..], 3))
    } else {
        let w = if op == glRasterPos4f { matrix::double(p, 3) } else { 1. };
        let eye = transform(matrix::current(s, 0), [x, y, z, w]);
        let [cx, cy, cz, cw] = transform(matrix::current(s, 1), eye);
        // context-pixels.js accepts offscreen X/Y. Clipping only clears validity.
        if !(cw > 0. && cz >= -cw && cz <= cw) {
            s[BITS] &= !VALID;
            return true;
        }
        let view = |i: usize| s[VIEW + i] as i32 as f64;
        let pos = [
            (cx / cw * 0.5 + 0.5) * view(2) + view(0),
            (cy / cw * 0.5 + 0.5) * view(3) + view(1),
            (far + near) / 2. + (far - near) / 2. * (cz / cw),
            cw,
        ];
        let ew = if eye[3] == 0. { 1. } else { eye[3] };
        color = lighting::raster_color(s, color, [eye[0] / ew, eye[1] / ew, eye[2] / ew]);
        (pos, (eye[2] / ew).abs())
    };
    s[BITS] |= VALID;
    store(s, POSITION, &pos);
    store(s, RASTER_COLOR, &color);
    store(s, RASTER_DISTANCE, &[distance]);
    let uv = wide(CURRENT_UV);
    s.copy_within(uv..uv + 8, RASTER_UV);
    true
}

// Like context-pixels.js, glBitmap advances the valid raster position even
// for an empty bitmap. The JS guest adapter supplies no glyph data.
pub(super) fn pixel_args(s: &mut State, width: i32, height: i32) -> bool {
    if s[immediate::ACTIVE] != 0 || s[read_state::CORE] != 0 {
        fail(s, 0x502);
        return false;
    }
    if width < 0 || height < 0 {
        fail(s, 0x501);
        return false;
    }
    true
}

pub(super) fn pixel_rect(s: &mut State, width: i32, height: i32) -> bool {
    pixel_args(s, width, height) && s[BITS] & VALID != 0
}

#[no_mangle]
pub unsafe extern "C" fn bitmap_move(s: &mut State, w: i32, h: i32, dx: f64, dy: f64) -> bool {
    let [[a, b], [c, d]] = [dx, dy].map(listed::halves);
    if listed::keep_words(s, Listed::Bitmap, &[w as u32, h as u32, a, b, c, d]) { return false; }
    if pixel_rect(s, w, h) {
        let x = matrix::double(&s[POSITION..], 0);
        let y = matrix::double(&s[POSITION..], 1);
        store(s, POSITION, &[x + dx, y + dy]);
        return w > 0 && h > 0;
    }
    false
}

// Use the same six-vertex instance expansion as large points, with an
// independent shader and already clipped window-space rectangles.
pub(super) const PIXELS: u32 = 512;
pub(super) const COPY_PIXELS: u32 = 1024;
/// No draw at all: a compute program's.
pub(super) const COMPUTES: u32 = 2048;
/// Of them, the vertices of a draw transform feedback captures.
pub(super) const CAPTURES: u32 = 4096;
/// A geometry shader's: with `CAPTURES` the vertices it takes, else the draw of what it made.
pub(super) const THROUGH: u32 = 8192;
/// Its own pass, and the two after it (`shader-core/passes.rs`).
pub(super) const GEOMETRY: u32 = 1 << 14;
pub(super) const SUMS: u32 = 1 << 15;
pub(super) const LISTS: u32 = 1 << 16;
/// With `THROUGH` alone the draw of what the tessellator made, with `GEOMETRY` a shader that takes it.
pub(super) const TESSELLATED: u32 = 1 << 17;
pub(super) const THROUGH_TESSELLATED: u32 = THROUGH | TESSELLATED;
pub(super) const GEOMETRY_TESSELLATED: u32 = GEOMETRY | TESSELLATED;
/// The passes round the tessellator (`glsl_tessellation.rs`).
pub(super) const CONTROL: u32 = 1 << 18;
pub(super) const EVALUATION: u32 = 1 << 19;
pub(super) const LEVELS: u32 = 1 << 20;
pub(super) const DIVIDE: u32 = 1 << 21;
pub(super) const DIVIDED: u32 = 1 << 22;
/// What those stages made, captured (`glsl_keep.rs`): a buffer's, by its number in the bits below 4;
/// where the vertices are a tessellator's, by no list; the count of it; and a draw of what was.
pub(super) const KEEPS: u32 = 1 << 23;
pub(super) const KEEPS_TESSELLATED: u32 = KEEPS | TESSELLATED;
pub(super) const TOLD: u32 = 1 << 24;
pub(super) const RECALLS: u32 = 1 << 25;
/// Its triangles are two a quad, or all one polygon, to a program that counts primitives.
pub(super) const QUADS: u32 = 1 << 26;
pub(super) const POLYGON: u32 = 1 << 27;
/// Those whose text has nothing of a program's stages.
pub(super) const FIXED: u32 = SUMS | LISTS | LEVELS | DIVIDE | DIVIDED | KEEPS | TOLD | RECALLS;

pub(super) fn pixel_plan(s: &mut State) {
    prepare_fragment(s);
    s[instances::IDS] = 0;
    s[instances::MASK] = 0;
    s[ATTR..ATTR + 16 * 8].fill(0);
    s[RECT] = 0;
    s[RECT + 1] = 0;
    s[RECT + 2] = s[framebuffer::W];
    s[RECT + 3] = s[framebuffer::H];
    s[PIPE + 7] = PIXELS | 8;
    plan(s, false);
    // Reuse the viewport scratch words reserved for point expansion.
    s[POINT] = (matrix::double(&s[POSITION..], 2) as f32).to_bits();
    s[POINT + 1] = (matrix::double(&s[RASTER_DISTANCE..], 0) as f32).to_bits();
}
