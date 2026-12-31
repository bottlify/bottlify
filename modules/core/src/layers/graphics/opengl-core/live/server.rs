/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Compatibility server state. Only the groups requested at push participate
//! in a pop. Never copy draw queues, matrices, client arrays, cache pointers
//! or device ownership. Keep one reusable frame per reached nesting level.
use super::*;

const STACK: usize = read_state::RESULT + 39;
const LIMIT: usize = 16;
const CURRENT: u32 = 1;
const POINT: u32 = 2;
const LINE: u32 = 4;
const POLYGON: u32 = 8;
const PIXEL: u32 = 0x20;
const LIGHT: u32 = 0x40;
const FOG: u32 = 0x80;
const DEPTH_BIT: u32 = 0x100;
const ACCUM_BIT: u32 = 0x200;
const STENCIL_BIT: u32 = 0x400;
const VIEWPORT: u32 = 0x800;
const TRANSFORM: u32 = 0x1000;
const ENABLE: u32 = 0x2000;
const COLOUR: u32 = 0x4000;
const HINT: u32 = 0x8000;
const EVAL: u32 = 0x10000;
const LIST: u32 = 0x20000;
const TEXTURE: u32 = 0x40000;
const SCISSOR_BIT: u32 = 0x80000;
const MULTISAMPLE: u32 = 0x20000000;

struct Stack {
    depth: usize,
    frames: [u32; LIMIT],
}
struct Frame {
    mask: u32,
    words: [u32; 4096],
    textures: [[u32; texture::TARGET_COUNT]; 16],
    programs: [u32; 2],
    draw: [u32; 4],
    read: u32,
    generic: [[f64; 4]; 16],
}

pub fn depth(s: &State) -> usize {
    if s[STACK] == 0 {
        0
    } else {
        unsafe { (*(s[STACK] as *const Stack)).depth }
    }
}

#[no_mangle]
pub unsafe extern "C" fn release_attributes(s: &mut State) {
    if s[STACK] != 0 {
        for p in (*(s[STACK] as *const Stack)).frames {
            vao::give(p);
        }
        vao::give(s[STACK]);
        s[STACK] = 0;
    }
}

#[no_mangle]
pub unsafe extern "C" fn server_stack(s: &mut State, mask: u32, pop: bool) {
    if s[immediate::ACTIVE] != 0 || s[read_state::CORE] != 0 {
        fail(s, 0x502);
        return;
    }
    let n = depth(s);
    if pop && n == 0 {
        fail(s, 0x504);
        return;
    }
    if !pop && n == LIMIT {
        fail(s, 0x503);
        return;
    }
    if s[STACK] == 0 {
        s[STACK] = vao::zeroed::<Stack>(s);
        if s[STACK] == 0 {
            return;
        }
    }
    let stack = &mut *(s[STACK] as *mut Stack);
    let at = &mut stack.frames[n - pop as usize];
    if *at == 0 {
        *at = vao::zeroed::<Frame>(s);
        if *at == 0 {
            return;
        }
    }
    let f = &mut *(*at as *mut Frame);
    if !pop {
        f.mask = mask;
    }
    transfer(s, f, pop, false);
    stack.depth = if pop { n - 1 } else { n + 1 };
}

// WGL uses the same pointer-free image but has no dependency on either
// context's GL attribute stack, currentness, begin/end, or profile.
#[no_mangle]
pub extern "C" fn attribute_bytes() -> usize {
    core::mem::size_of::<Frame>()
}

#[no_mangle]
pub unsafe extern "C" fn copy_attributes(s: &mut State, image: *mut u8, mask: u32) {
    image.write_bytes(0, attribute_bytes());
    let f = &mut *image.cast::<Frame>();
    f.mask = mask;
    transfer(s, f, false, true);
}

#[no_mangle]
pub unsafe extern "C" fn paste_attributes(s: &mut State, image: *mut u8) {
    transfer(s, &mut *image.cast::<Frame>(), true, true);
}

unsafe fn transfer(s: &mut State, f: &mut Frame, pop: bool, wgl: bool) {
    let mask = f.mask;
    let mut cursor = 0;
    // Masked enables can share words with unrelated state. Snapshot only
    // scalar ranges here, and deal with object references separately below.
    let mut block = |group: u32, start: usize, n: usize, bits: u32| {
        if mask & group == 0 {
            return;
        }
        let saved = &mut f.words[cursor..cursor + n];
        let current = &mut s[start..start + n];
        if !pop {
            saved.copy_from_slice(current);
        } else if bits == u32::MAX {
            current.copy_from_slice(saved);
        } else {
            current[0] = (current[0] & !bits) | (saved[0] & bits);
        }
        cursor += n;
    };
    macro_rules! copy {
        ($group:expr, $start:expr, $n:expr) => {
            block($group, $start, $n, u32::MAX)
        };
    }
    let enable = mask & ENABLE != 0;
    let mut flags = if enable {
        Z | BLEND
            | CULLING
            | STENCIL
            | SCISSOR
            | ALPHA_TEST
            | TWO
            | OFFSET
            | VERT
            | FRAG
            | fog::ON
            | COLOR_SUM
    } else {
        0
    };
    let mut bits = if enable { 0x1ffffff } else { 0 };
    for (group, state, raster) in [
        (DEPTH_BIT, Z, 0),
        (STENCIL_BIT, STENCIL | TWO, 0),
        (SCISSOR_BIT, SCISSOR, 0),
        (COLOUR, ALPHA_TEST | BLEND, 7 << 15),
        (FOG, fog::ON, 0),
        (POLYGON, CULLING | OFFSET, 8 | 64 | 128 | 16384),
        (CURRENT, 0, raster::VALID),
        (POINT, 0, 1 | 16),
        (LINE, 0, 2 | 4),
        (LIGHT, FLAT, 0),
        (TEXTURE, COLOR_SUM, 0),
        (EVAL, 0, 1 << 18),
        (MULTISAMPLE, 0, 0x3f00),
    ] {
        if mask & group != 0 {
            flags |= state;
            bits |= raster;
        }
    }
    block(mask, FLAGS, 1, flags);
    block(mask, raster::BITS, 1, bits);
    copy!(EVAL | ENABLE, eval::ENABLED, 1);
    copy!(EVAL, eval::GRID, eval::GRID_WORDS);
    copy!(LIST, lists::BASE, 1);
    copy!(ENABLE, instances::RESTART, 1);
    copy!(PIXEL, buffer::pixels::MODE, buffer::pixels::MODE_WORDS);
    copy!(CURRENT, raster::POSITION, raster::POSITION_WORDS);
    copy!(CURRENT, COLOR, 4);
    copy!(CURRENT, CURRENT_NORMAL, 68);
    copy!(CURRENT, CURRENT_INDEX, 2);
    copy!(CURRENT, WIDE, BUFFER_READS - WIDE);
    copy!(CURRENT, SECONDARY, 12);
    copy!(CURRENT, fog::PARAM + 3, 1);
    copy!(CURRENT, fog::WIDE + 6, 2);
    copy!(POINT, raster::SIZE, 1);
    copy!(POINT, raster::PARAM, 13);
    copy!(POINT, raster::POINT + 3, 5);
    copy!(MULTISAMPLE, raster::COVERAGE, 4);
    copy!(LINE, raster::WIDTH_LINE, 3);
    copy!(POLYGON, CULL, 1);
    copy!(POLYGON, WINDING, 1);
    copy!(POLYGON, polygon::FRONT_MODE, 2);
    copy!(POLYGON, BIAS, 2);
    copy!(POLYGON, raster::CLAMP, 1);
    block(LIGHT | ENABLE, lighting::START, 1, 0x3ff);
    block(TRANSFORM | ENABLE, lighting::START, 1, 0xc00);
    copy!(LIGHT, lighting::START + 1, 5);
    copy!(LIGHT, lighting::GLOBAL, lighting::NORMAL - lighting::GLOBAL);
    copy!(LIGHT, lighting::WIDE, lighting::END - lighting::WIDE);
    copy!(LIGHT, raster::PROVOKE, 1);
    copy!(LIGHT, raster::COLOR_CLAMPS, 1);
    copy!(COLOUR, raster::COLOR_CLAMPS + 1, 2);
    copy!(COLOUR, raster::LOGIC_OP_MODE, 1);
    copy!(FOG, fog::PARAM, 3);
    copy!(FOG, fog::COLOUR, 7);
    copy!(FOG, fog::WIDE, 6);
    copy!(FOG, fog::WIDE + 8, 10);
    copy!(DEPTH_BIT, DEPTH, 2);
    copy!(DEPTH_BIT, CLEARZ, 1);
    copy!(DEPTH_BIT, CLEAR_DEPTH, 2);
    copy!(ACCUM_BIT, ACCUM_CLEAR, 4);
    copy!(STENCIL_BIT, FRONT, 1);
    copy!(STENCIL_BIT, ST, 16);
    copy!(STENCIL_BIT, raster::EXT_BACK, 8);
    copy!(STENCIL_BIT, CLEARS, 1);
    copy!(VIEWPORT, VIEW, 4);
    if wgl {
        block(VIEWPORT, raster::NEG_ZERO, 1, 15);
    } else {
        copy!(VIEWPORT, raster::NEG_ZERO, 2);
        copy!(VIEWPORT, raster::VIEWS, raster::EXTRA_WORDS);
        copy!(VIEWPORT, raster::RANGES, raster::EXTRA_WORDS);
        copy!(SCISSOR_BIT, raster::BOXES, raster::EXTRA_WORDS);
        copy!(SCISSOR_BIT | ENABLE, raster::SCISSORS, 1);
        copy!(VIEWPORT, raster::APART, 2);
        copy!(SCISSOR_BIT, raster::APART + 2, 1);
        copy!(SCISSOR_BIT | ENABLE, raster::APART + 3, 1);
    }
    copy!(VIEWPORT, MINZ, 2);
    copy!(VIEWPORT, raster::RANGE, 4);
    copy!(TRANSFORM, MATRIX, 1);
    copy!(TRANSFORM, raster::CLIP_ORIGIN, 2);
    copy!(
        TRANSFORM,
        generation::CLIP,
        generation::MASK - generation::CLIP
    );
    copy!(TRANSFORM | ENABLE, generation::MASK, 1);
    copy!(COLOUR, MASK, 3);
    copy!(COLOUR, ALPHA, 2);
    copy!(COLOUR, CLEAR, 4);
    copy!(COLOUR, SRC_ALPHA, 4);
    copy!(COLOUR, CONSTANT, 6);
    copy!(HINT, fog::HINT, 8);
    copy!(SCISSOR_BIT, BOX, 4);
    copy!(TEXTURE, UNIT, 1);
    copy!(TEXTURE, environment::COLOURS, 64);
    copy!(TEXTURE | ENABLE, GENERATED, 1);
    copy!(TEXTURE | ENABLE, raster::TEXTURE_BITS, 1);
    copy!(TEXTURE, GENERATED + 1, 3 + 128);
    copy!(TEXTURE, generation::EYE, generation::CLIP - generation::EYE);
    copy!(TEXTURE, HIGH_COLOURS, 64);
    copy!(TEXTURE | ENABLE, HIGH_GENERATED, 2);
    copy!(TEXTURE, HIGH_PLANES, 512);
    for unit in 0..16 {
        copy!(TEXTURE | ENABLE, unit_at(unit) + 2, 1);
        copy!(TEXTURE, unit_at(unit) + 3, 29);
    }
    if pop && wgl {
        if mask & VIEWPORT != 0 {
            raster::copy_base(s, VIEW);
            raster::copy_base(s, raster::RANGE);
        }
        if mask & SCISSOR_BIT != 0 {
            raster::copy_base(s, BOX);
        }
        if mask & (SCISSOR_BIT | ENABLE) != 0 {
            raster::copy_base(s, raster::SCISSORS);
        }
    }
    if mask & CURRENT != 0 {
        vao::server_values(s, &mut f.generic, pop);
    }
    if mask & TRANSFORM != 0 {
        for (stage, target) in [0x8620, 0x8804].into_iter().enumerate() {
            if pop && wgl {
                assembly::copy_binding(s, stage, target, f.programs[stage]);
            } else if pop {
                let name = f.programs[stage];
                let live = name != 0 && assembly::is_program(s, name) != 0;
                assembly::bind(s, target, if live { name } else { 0 });
            } else {
                f.programs[stage] = s[VP + stage];
            }
        }
    }
    if mask & TEXTURE != 0 {
        for (unit, pair) in f.textures.iter_mut().enumerate() {
            for (slot, name) in pair.iter_mut().enumerate() {
                let at = texture::binding(unit, slot);
                if pop && wgl {
                    texture::copy_binding(s, unit, slot, *name);
                } else if pop {
                    // Names survive slot reuse. Never refer to a recycled slot.
                    let live =
                        texture::live(s, *name).filter(|&id| texture::slot(s, id) == slot);
                    s[at] = live.map_or(texture::default_id(slot), |id| id as u32);
                } else {
                    *name = texture::bound_name(s, unit, slot);
                }
            }
        }
    }
    if mask & COLOUR != 0 {
        if pop && wgl {
            framebuffer::restore_buffers(s, &f.draw, false);
        } else if pop {
            let many = f.draw[1..].iter().any(|&v| v != 0);
            framebuffer::buffers(s, &f.draw, false, many);
        } else {
            f.draw = core::array::from_fn(|i| framebuffer::query(s, 0x8825 + i as u32));
        }
    }
    if mask & PIXEL != 0 {
        if pop && wgl {
            framebuffer::restore_buffers(s, &[f.read], true);
        } else if pop {
            framebuffer::buffers(s, &[f.read], true, false);
        } else {
            f.read = framebuffer::query(s, 0xc02);
        }
    }
}
