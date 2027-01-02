/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Fixed function fog. Keep original doubles for guest queries and two
//! contiguous vec4s for the shader. Hints are advisory state only.
use super::*;

pub const ON: u32 = 1024;
pub const PARAM: usize = 5856; // density, start, end, current coordinate
pub const COLOUR: usize = PARAM + 4;
const INDEX: usize = PARAM + 8;
pub const MODE: usize = PARAM + 9;
pub(super) const SOURCE: usize = PARAM + 10;
pub(super) const WIDE: usize = 5868; // nine doubles
pub(super) const HINT: usize = 5886; // eight enums
const COORDINATE: u32 = 0x8451;

fn put(s: &mut State, at: usize, v: f64) {
    let j = WIDE + (at - PARAM) * 2;
    s[j] = v.to_bits() as u32;
    s[j + 1] = (v.to_bits() >> 32) as u32;
    s[at] = (v as f32).to_bits();
}
fn number(s: &State, at: usize) -> f64 {
    let j = WIDE + (at - PARAM) * 2;
    f64::from_bits(s[j] as u64 | (s[j + 1] as u64) << 32)
}
pub fn init(s: &mut State) {
    s[HINT..HINT + 8].fill(0x1100);
    s[SOURCE] = 0x8452;
    s[MODE] = 0x800;
    put(s, PARAM, 1.);
    put(s, PARAM + 2, 1.);
}
fn hint(key: u32) -> Option<usize> {
    Some(
        HINT + match key {
            0xc50..=0xc54 => (key - 0xc50) as usize,
            0x8192 => 5,
            0x84ef => 6,
            0x8b8b => 7,
            _ => return None,
        },
    )
}
pub fn set_hint(s: &mut State, key: u32, value: u32) -> bool {
    if let Some(at) = hint(key) {
        if (0x1100..=0x1102).contains(&value) {
            s[at] = value;
            return true;
        }
    }
    fail(s, 0x500)
}
pub fn query(s: &State, key: u32, values: &mut [f64; 16]) -> Option<usize> {
    values[0] = match key {
        0xb61 => number(s, INDEX),
        0xb62..=0xb64 => number(s, PARAM + (key - 0xb62) as usize),
        0xb65 => s[MODE] as f64,
        0xb66 => {
            for i in 0..4 {
                values[i] = number(s, COLOUR + i);
            }
            return Some(4);
        }
        0x8450 => s[SOURCE] as f64,
        0x8453 => number(s, PARAM + 3),
        _ => s[hint(key)?] as f64,
    };
    Some(1)
}
pub fn coordinate(s: &State) -> bool {
    assembly::fog_input(s)
        || glsl::reads_fog(s)
        || (s[FLAGS] & (ON | FRAG) != 0 && s[SOURCE] == COORDINATE)
}
pub fn key(s: &State) -> u32 {
    let alpha = if s[FLAGS] & ALPHA_TEST != 0 {
        s[ALPHA]
    } else {
        0x207
    };
    if s[FLAGS] & ON == 0 {
        return alpha | ((coordinate(s) as u32) << 31);
    }
    alpha | (s[MODE] << 12) | ((coordinate(s) as u32) << 31)
}
pub fn set(s: &mut State, op: u32, p: &[u32]) -> bool {
    let (start, width) = match op {
        glFogf => (1, 1),
        glFogfv => (2, 1),
        1022 => (1, 2),
        1023 => (0, 2),
        _ => return false,
    };
    if p.len() < start + width {
        return false;
    }
    let get = |i: usize| {
        let j = start + width * i;
        if width == 1 {
            f32::from_bits(p[j]) as f64
        } else {
            f64::from_bits(p[j] as u64 | (p[j + 1] as u64) << 32)
        }
    };
    let value = get(0);
    if op == 1023 {
        put(s, PARAM + 3, value);
        return true;
    }
    match p[0] {
        0xb61 => put(s, INDEX, value),
        0xb62 if value < 0. => return fail(s, 0x501),
        0xb62..=0xb64 => put(s, PARAM + (p[0] - 0xb62) as usize, value),
        0xb65 if matches!(value, 2048. | 2049. | 9729.) => s[MODE] = value as u32,
        0xb66 if p.len() >= start + width * 4 => {
            for i in 0..4 {
                put(s, COLOUR + i, get(i).clamp(0., 1.));
            }
        }
        0x8450 if value == COORDINATE as f64 || value == 0x8452 as f64 => s[SOURCE] = value as u32,
        _ => return fail(s, 0x500),
    }
    true
}
