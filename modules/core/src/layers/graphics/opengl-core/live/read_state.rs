/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Reusable typed replies in the context. The caller copies them to guest
//! memory before making the next query. Zero length leaves the caller untouched.
use super::*;

pub(super) const RESULT: usize = 6104;
// Six words after the 16-double reply area and before matrix depths at 6144.
// The platform supplies version information once when the drawable is attached.
const VERSION: usize = RESULT + 32;
const NUM_EXTENSIONS: usize = VERSION + 2;
pub(super) const CORE: usize = VERSION + 5;
#[no_mangle]
pub extern "C" fn context_version(
    s: &mut State, major: u32, minor: u32, extensions: u32, flags: u32, profile: u32,
) {
    s[VERSION..CORE].copy_from_slice(&[major, minor, extensions, flags, profile]);
    s[CORE] = (profile | flags) & 1;
    raster::set_enabled(s, 0x92e0, flags & 2 != 0);
}

// JS owns the strings. Rust validates the enumeration before JS looks it up.
#[no_mangle]
pub extern "C" fn string_query(s: &mut State, key: u32, index: u32, indexed: bool) -> bool {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return false;
    }
    let error = if indexed {
        match key {
            0x1f03 if index < s[NUM_EXTENSIONS] => return true,
            0x1f03 | 0x9553 => 0x501,
            _ => 0x500,
        }
    } else {
        match key {
            0x1f00..=0x1f02 | 0x8874 | 0x8b8c => return true,
            0x1f03 if s[CORE] == 0 => return true,
            _ => 0x500,
        }
    };
    fail(s, error);
    false
}

#[no_mangle]
pub extern "C" fn reset_status(s: &mut State) -> u32 {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
    }
    0
}

pub fn rounded(x: f64) -> f64 {
    if !x.is_finite() || x.abs() >= 4503599627370496. {
        return x;
    }
    let i = (x as i64) as f64;
    let f = x - i;
    if f >= 0.5 {
        i + 1.
    } else if f < -0.5 {
        i - 1.
    } else {
        i
    }
}

#[no_mangle]
pub unsafe extern "C" fn read_state(state: *mut State, key: u32, kind: u32) -> usize {
    read_typed(state, key, kind).max(0) as usize
}

// Context callers distinguish an empty list (PROGRAM_BINARY_FORMATS)
// from a rejected query. Both leave guest memory untouched.
#[no_mangle]
pub unsafe extern "C" fn read_typed(state: *mut State, key: u32, kind: u32) -> i32 {
    let s = &mut *state;
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return -1;
    }
    let unit = s[UNIT] as usize;
    let mut values = [0.; 16];
    let mut count = 1;
    let mut floats = None;
    let id = |k: u32| if k == 2 { 2 + unit } else { k as usize };
    match key {
        0x821b..=0x821e if s[VERSION] >= 3 => values[0] = s[VERSION + key as usize - 0x821b] as f64,
        0x9126 if s[VERSION] > 3 || (s[VERSION] == 3 && s[VERSION + 1] >= 2) => {
            values[0] = s[VERSION + 4] as f64
        }
        0x8df8 => values[0] = 0x9551 as f64,
        0x8df9 => values[0] = 1.,
        0x9554 | 0x87fe => values[0] = 0.,
        0x87ff => count = 0,
        0xdd0 => floats = Some((eval::GRID + 1, 2)),
        0xdd2 => {
            count = 4;
            for i in 0..count { values[i] = matrix::double(&s[eval::DOMAIN..], i); }
        }
        0xdd3 => {
            count = 2;
            for i in 0..count { values[i] = s[eval::SEGMENTS + i] as f64; }
        }
        0x0d35 => values[0] = 16.,
        0x825b => values[0] = raster::VIEWPORTS as f64,
        0x825c => values[0] = 0.,
        0xd3a | 0x825d => {
            count = 2;
            values[..2].copy_from_slice(if key == 0xd3a { &[4096., 4096.] } else { &[-32768., 32767.] });
        }
        0x0bb0 => values[0] = server::depth(s) as f64,
        0x8e72 => values[0] = s[PATCH_VERTICES] as f64,
        0x8e73 => floats = Some((PATCH_INNER, 2)),
        0x8e74 => floats = Some((PATCH_OUTER, 4)),
        0x8e7d => values[0] = MAX_PATCH_VERTICES as f64,
        0x8f9e => values[0] = s[instances::MARKER] as f64,
        0x825a => values[0] = glsl::pipeline_binding(s) as f64,
        0x8b49 | 0x8b4a => values[0] = glsl::UNIFORM_COMPONENTS as f64,
        0x8dfb | 0x8dfd => values[0] = (glsl::UNIFORM_COMPONENTS / 4) as f64,
        0x8a2b | 0x8a2d => values[0] = glsl::BLOCKS_PER_STAGE as f64,
        0x8a2e => values[0] = glsl::COMBINED_BLOCKS as f64,
        0x8a30 => values[0] = glsl::BLOCK_BYTES as f64,
        0x8a31 | 0x8a33 => {
            values[0] = (glsl::UNIFORM_COMPONENTS
                + glsl::BLOCKS_PER_STAGE * glsl::BLOCK_BYTES / 4) as f64;
        }
        0x8b8d => values[0] = s[glsl::CURRENT] as f64,
        0xc32
        | 0xc33
        | 0xd52..=0xd57
        | 0x8ca6
        | 0x8ca7
        | 0x8caa
        | 0x8cdf
        | 0x84e8
        | 0x8d57
        | 0xc01
        | 0xc02
        | 0x8824..=0x8828 => values[0] = framebuffer::query(s, key) as f64,
        0x8919 => values[0] = sampler::bound(s, unit) as f64,
        0x8c2b => values[0] = (1 << 23) as f64,
        0x919f => values[0] = texture::BUFFER_ALIGNMENT as f64,
        0x9104 | 0x9105 => {
            let slot = texture::MS_SLOT + (key - 0x9104) as usize;
            values[0] = texture::bound_name(s, unit, slot) as f64;
        }
        0x806a | 0x8c1c | 0x8c1d | 0x900a | 0x8c2c => {
            let slot = match key { 0x806a => 3, 0x8c1c => texture::ROWS_SLOT, 0x8c1d => 4, 0x900a => 5, _ => texture::BUFFER_SLOT };
            values[0] = texture::bound_name(s, unit, slot) as f64;
        }
        0x84f6 => values[0] = texture::bound_name(s, unit, texture::RECTANGLE_SLOT) as f64,
        0x84f8 => values[0] = 8192.,
        0x8068 => values[0] = texture::bound_name(s, unit, 2) as f64,
        0x8069 | 0x8514 => {
            values[0] = texture::bound_name(s, unit, (key == 0x8514) as usize) as f64;
        }
        0xb51..=0xb53 | 0xb55 | 0xb56 | 0x81f8 | 0xd31 => {
            count = lighting::query(s, key, &mut values)
        }
        0x9111 if kind == 3 => values[0] = 0., // MAX_SERVER_WAIT_TIMEOUT
        0xd10..=0xd1f => values[0] = buffer::pixels::value(s, key),
        0xd32 => values[0] = 6.,
        0xb40 => {
            values[0] = s[polygon::FRONT_MODE] as f64;
            values[1] = s[polygon::BACK_MODE] as f64;
            count = 2;
        }
        0xb54 => values[0] = if s[FLAGS] & FLAT != 0 { 0x1d00 } else { 0x1d01 } as f64,
        0xb61..=0xb66 | 0x8450 | 0x8453 | 0xc50..=0xc54 | 0x8192 | 0x84ef | 0x8b8b => {
            count = fog::query(s, key, &mut values).unwrap();
        }
        0x8459 => floats = Some((SECONDARY, 4)),
        0x845a => values[0] = s[ARRAYS + 4 * 8 + 3] as f64,
        0x845b => {
            values[0] = match s[ARRAYS + 4 * 8 + 4] {
                0 => 0x1406,
                n => n,
            } as f64
        }
        0x845c => values[0] = s[ARRAYS + 4 * 8 + 6] as f64,
        0x8454 => {
            values[0] = match s[ARRAYS + 5 * 8 + 4] {
                0 => 0x1406,
                n => n,
            } as f64
        }
        0x8455 => values[0] = s[ARRAYS + 5 * 8 + 6] as f64,
        0xb11..=0xb13
        | 0xb21..=0xb23
        | 0xb25
        | 0xb26
        | 0x846d
        | 0x846e
        | 0x8126..=0x8129
        | 0x8ca0
        | 0x80a8..=0x80ab
        | 0x891a..=0x891c
        | 0x8e52
        | 0x8e59
        | 0x8c37
        | 0x8e4c
        | 0xbf0
        | 0xc40
        | 0x8e4f
        | 0x825e
        | 0x825f => count = raster::query(s, key, &mut values),
        0xb00 => floats = Some((COLOR, 4)),
        0xb01 => values[0] = matrix::double(&s[CURRENT_INDEX..], 0),
        0xb02 => floats = Some((CURRENT_NORMAL, 3)),
        0xb03 => floats = Some((CURRENT_UV + 4 * unit, 4)),
        0xb05 => values[0] = 1.,
        0xb04 | 0xb06 | 0xb07 | 0xb09 | 0xb70 => count = raster::position_query(s, key, &mut values),
        0x8038 => floats = Some((SLOPE, 1)),
        0x2a00 => floats = Some((BIAS, 1)),
        0x8e1b => floats = Some((raster::CLAMP, 1)),
        0xbc2 => floats = Some((REF, 1)),
        0xb91..=0xb98 | 0x8800..=0x8803 | 0x8ca3..=0x8ca5 | 0x8911 => {
            values[0] = raster::value(s, key).unwrap();
        }
        0xb73 => values[0] = matrix::double(&s[CLEAR_DEPTH..], 0),
        0x8005 => floats = Some((CONSTANT, 4)),
        0xc23 => {
            count = 4;
            for i in 0..4 {
                values[i] = ((s[MASK] >> i) & 1) as f64;
            }
        }
        0xb80 => floats = Some((ACCUM_CLEAR, 4)),
        0xc22 => floats = Some((CLEAR, 4)),
        0xba0 => values[0] = s[MATRIX] as f64,
        0xba3..=0xba5 => values[0] = (1 + matrix::depth(s, id(key - 0xba3))) as f64,
        0xd36 | 0xd38 | 0xd39 => values[0] = matrix::limit(if key == 0xd36 { 0 } else { 1 }) as f64,
        0xba6..=0xba8 => {
            values = matrix::current(s, id(key - 0xba6));
            count = 16;
        }
        0xba2 | 0xc10 => {
            let at = if key == 0xba2 { VIEW } else { BOX };
            count = 4;
            for i in 0..4 {
                values[i] = raster::rectangle_value(s, at, 0, i);
            }
        }
        _ => {
            let before = s[GL_ERROR];
            let v = scalar(s, key);
            if v != i32::MIN {
                values[0] = v as f64;
            } else if let Ok(at) = LIMITS.binary_search_by_key(&(key as i32), |row| row[0]) {
                s[GL_ERROR] = before;
                count = LIMITS[at][1] as usize;
                for i in 0..count { values[i] = LIMITS[at][2 + i] as f64; }
            } else {
                return -1;
            }
        }
    }
    if let Some((at, len)) = floats {
        count = len;
        if matches!(key, 0x8459 | 0xb00 | 0xb02 | 0xb03) {
            for i in 0..len {
                let j = wide(at) + 2 * i;
                values[i] = f64::from_bits(s[j] as u64 | (s[j + 1] as u64) << 32);
            }
        } else {
            for i in 0..len {
                values[i] = f32::from_bits(s[at + i]) as f64;
            }
        }
    }
    let scale = if matches!(key, 0x8459 | 0xb00 | 0xb02 | 0xb04 | 0xb80 | 0xc22 | 0x8005 | 0xb66 | 0xb53) {
        i32::MAX as f64
    } else {
        1.
    };
    for (i, &v) in values[..count].iter().enumerate() {
        let bits = match kind {
            0 => {
                if v != 0. {
                    1f64
                } else {
                    0.
                }
            }
            1 | 3 => rounded(v * scale),
            _ => v,
        }
        .to_bits();
        s[RESULT + i * 2] = bits as u32;
        s[RESULT + i * 2 + 1] = (bits >> 32) as u32;
    }
    count as i32
}

#[no_mangle]
pub extern "C" fn read_pointer(s: &mut State, key: u32) -> usize {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return 0;
    }
    let value = if matches!(key, 0x8244 | 0x8245) {
        debug::debug_pointer(s, key == 0x8245)
    } else {
        let (at, origin) = match key {
            0x8091 => (vao::INDEX, INDEX_FAR),
            0x8093 => (vao::EDGE, EDGE_FAR),
            0x808e => client::record(0),
            0x808f => client::record(2),
            0x8090 => client::record(3),
            0x8092 => client::record(8 + s[CLIENT] as usize),
            0x845d => client::record(4),
            0x8456 => client::record(5),
            _ => {
                fail(s, 0x500);
                return 0;
            }
        };
        whole(s[origin], s[at + 1])
    }.to_bits();
    s[RESULT] = value as u32;
    s[RESULT + 1] = (value >> 32) as u32;
    1
}
