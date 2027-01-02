/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Texture generation. Equations are frozen under the modelview at specification time.
//! All query state stays f64. The shader receives f32 copies at draw time.
use super::*;

pub const EYE: usize = 262144 + 1024;
const WIDE: usize = EYE + 128;
const _: () = assert!(WIDE + 512 <= assembly::WORDS_END);
const MODE: usize = GENERATED + 1; // three bit planes, one bit per coordinate

pub fn transform_plane(m: [f64; 16], v: [f64; 4]) -> [f64; 4] {
    let mut a = [[0.; 8]; 4];
    for r in 0..4 {
        for c in 0..4 {
            a[r][c] = m[c * 4 + r];
        }
        a[r][4 + r] = 1.;
    }
    for c in 0..4 {
        let mut pivot = c;
        for r in c + 1..4 {
            if a[r][c].abs() > a[pivot][c].abs() {
                pivot = r;
            }
        }
        let scale = a[pivot][c];
        if scale == 0. {
            return v;
        }
        a.swap(c, pivot);
        for x in &mut a[c] {
            *x /= scale;
        }
        for r in 0..4 {
            if r == c {
                continue;
            }
            let f = a[r][c];
            for j in 0..8 {
                a[r][j] -= f * a[c][j];
            }
        }
    }
    core::array::from_fn(|i| (0..4).fold(0., |acc, k| acc + a[k][4 + i] * v[k]))
}
fn store(s: &mut State, coord: usize, eye: bool, v: [f64; 4]) {
    let at = (if eye { EYE } else { PLANES }) + coord * 4;
    let wide = if coord < 32 { WIDE } else { HIGH_PLANES }
        + eye as usize * 256 + (coord % 32) * 8;
    for (i, x) in v.iter().enumerate() {
        if coord < 32 {
            s[at + i] = (*x as f32).to_bits();
        }
        let b = x.to_bits();
        s[wide + 2 * i] = b as u32;
        s[wide + 2 * i + 1] = (b >> 32) as u32;
    }
}
pub fn init(s: &mut State) {
    s[MODE] = u32::MAX;
    for coord in 0..64 {
        s[unit_at(coord / 4) + 24 + coord % 4] = 0x2400;
        if coord % 4 >= 2 {
            continue;
        }
        let mut v = [0.; 4];
        v[coord % 4] = 1.;
        store(s, coord, false, v);
        store(s, coord, true, v);
    }
}
pub fn key(s: &State, k: usize) -> u32 {
    if s[PROGRAM_V] != 0 {
        0
    } else {
        s[MODE + k] & s[GENERATED]
    }
}
pub fn normal(s: &State) -> bool {
    // codes 3, 4 and 5 use the normal matrix
    (key(s, 0) & key(s, 1)) | key(s, 2) != 0
}
pub fn apply(s: &mut State, op: u32, p: &[u32]) -> bool {
    if p.len() < 3 {
        return false;
    }
    if !(0x2000..=0x2003).contains(&p[0]) {
        return fail(s, 0x500);
    }
    let axis = (p[0] - 0x2000) as usize;
    let unit = s[UNIT] as usize;
    let coord = unit * 4 + axis;
    let wide = op == 1033;
    if p[1] == 0x2500 {
        let value = match op {
            glTexGenf => f32::from_bits(p[2]) as f64,
            glTexGeni => p[2] as f64,
            glTexGenfv if p.len() >= 4 => f32::from_bits(p[3]) as f64,
            1033 if p.len() >= 4 => matrix::double(&p[2..], 0),
            _ => return false,
        };
        let code = match value {
            9216. => 1,
            9217. => 2,
            9218. if axis < 2 => 3,
            34065. if axis < 3 => 4,
            34066. if axis < 3 => 5,
            _ => return fail(s, 0x500),
        };
        s[unit_at(unit) + 24 + axis] = value as u32;
        if coord < 32 {
            for bit in 0..3 {
                toggle(s, MODE + bit, 1 << coord, code & (1 << bit) != 0);
            }
        }
        return true;
    }
    let eye = p[1] == 0x2502;
    if !eye && p[1] != 0x2501 {
        return fail(s, 0x500);
    }
    let mut v = if wide && p.len() >= 10 {
        core::array::from_fn(|i| matrix::double(&p[2..], i))
    } else if op == glTexGenfv && p.len() >= 7 {
        core::array::from_fn(|i| f32::from_bits(p[3 + i]) as f64)
    } else if op == glTexGenfv {
        return false;
    } else {
        return fail(s, 0x500);
    };
    if eye {
        v = transform_plane(matrix::current(s, 0), v);
    }
    store(s, coord, eye, v);
    true
}
#[no_mangle]
pub extern "C" fn get_tex_gen(s: &mut State, id: u32, key: u32) -> usize {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return 0;
    }
    if !(0x2000..=0x2003).contains(&id) || !(0x2500..=0x2502).contains(&key) {
        fail(s, 0x500);
        return 0;
    }
    let unit = s[UNIT] as usize;
    let axis = (id - 0x2000) as usize;
    let result = read_state::RESULT;
    if key == 0x2500 {
        let b = (s[unit_at(unit) + 24 + axis] as f64).to_bits();
        s[result] = b as u32;
        s[result + 1] = (b >> 32) as u32;
        return 1;
    }
    let at = if unit < 8 { WIDE } else { HIGH_PLANES }
        + ((key == 0x2502) as usize) * 256 + 8 * (4 * (unit % 8) + axis);
    s.copy_within(at..at + 8, result);
    4
}

pub const CLIP: usize = WIDE + 512;
const EQUATIONS: usize = CLIP + 24;
pub const MASK: usize = EQUATIONS + 48;
const _: () = assert!(MASK < assembly::WORDS_END);
pub fn clip(s: &mut State, p: &[u32]) -> bool {
    if p.len() != 9 {
        return false;
    }
    if !(0x3000..=0x3005).contains(&p[0]) {
        return fail(s, 0x500);
    }
    let id = (p[0] - 0x3000) as usize;
    let v = core::array::from_fn(|i| matrix::double(&p[1..], i));
    for (i, x) in transform_plane(matrix::current(s, 0), v)
        .into_iter()
        .enumerate()
    {
        s[CLIP + 4 * id + i] = (x as f32).to_bits();
        let at = EQUATIONS + 8 * id + 2 * i;
        s[at] = x.to_bits() as u32;
        s[at + 1] = (x.to_bits() >> 32) as u32;
    }
    true
}
#[no_mangle]
pub extern "C" fn get_clip(s: &mut State, plane: u32) -> usize {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return 0;
    }
    if !(0x3000..=0x3005).contains(&plane) {
        fail(s, 0x500);
        return 0;
    }
    let at = EQUATIONS + 8 * (plane - 0x3000) as usize;
    s.copy_within(at..at + 8, read_state::RESULT);
    4
}
