/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Column-major stacks. Keep doubles for the application, mirror the current
//! matrices as f32 only at the shader boundary. No allocation on push/pop.
use super::*;

const DEPTHS: usize = 6144;
const CELLS: usize = 6160; // 32 modelview, 2 projection, 2 per texture unit
// The ten low matrix stacks leave six words before the matrix cells.
pub(super) const INDEXED_VIEWPORTS: usize = DEPTHS + 10;
const _: () = assert!(INDEXED_VIEWPORTS + 4 <= CELLS);
type Mat = [f64; 16];

fn unit() -> Mat {
    core::array::from_fn(|i| if i % 5 == 0 { 1. } else { 0. })
}
fn cell(id: usize, depth: usize) -> usize {
    if id >= 10 {
        HIGH_MATRICES + 32 * (2 * (id - 10) + depth)
    } else {
        CELLS + 32 * (if id == 0 { 0 } else { 30 + 2 * id } + depth)
    }
}
fn depth_at(id: usize) -> usize {
    if id < 10 { DEPTHS + id } else { HIGH_DEPTHS + id - 10 }
}
pub(super) fn depth(s: &State, id: usize) -> usize {
    s[depth_at(id)] as usize
}
pub(super) fn limit(id: usize) -> usize {
    if id == 0 {
        32
    } else {
        2
    }
}
pub(super) fn double(p: &[u32], i: usize) -> f64 {
    f64::from_bits(p[2 * i] as u64 | (p[2 * i + 1] as u64) << 32)
}
pub(super) fn current(s: &State, id: usize) -> Mat {
    let at = cell(id, depth(s, id));
    core::array::from_fn(|i| double(&s[at..], i))
}
fn store(s: &mut State, id: usize, m: &Mat) {
    if id == 0 {
        lighting::invalidate_normal(s);
    }
    let at = cell(id, depth(s, id));
    let out = match id {
        0 => MV,
        1 => PROJ,
        _ => TEX + 16 * (id - 2),
    };
    for (i, &v) in m.iter().enumerate() {
        let bits = v.to_bits();
        s[at + 2 * i] = bits as u32;
        s[at + 2 * i + 1] = (bits >> 32) as u32;
        if id < 10 {
            s[out + i] = (v as f32).to_bits();
        }
    }
}
pub(super) fn init(s: &mut State) {
    for id in 0..18 {
        store(s, id, &unit());
    }
    identity(s, MVP);
}
pub(super) fn multiply(a: &Mat, b: &Mat) -> Mat {
    core::array::from_fn(|i| {
        let mut v = 0.;
        for k in 0..4 {
            v += a[(i % 4) + 4 * k] * b[(i / 4) * 4 + k];
        }
        v
    })
}

// no_std on stable wasm32. Reduce degrees to the nearest quadrant, then
// evaluate the sine and cosine series on [-pi/4, pi/4].
pub(super) fn sin_cos(angle: f64) -> (f64, f64) {
    if !angle.is_finite() {
        return (f64::NAN, f64::NAN);
    }
    // Binary long division keeps even very large represented angles in range
    // without pulling in the compiler's floating remainder runtime.
    let mut reduced = angle.abs();
    if reduced >= 360. {
        let mut turn = 360.;
        while turn <= reduced * 0.5 {
            turn *= 2.;
        }
        while turn >= 360. {
            if reduced >= turn {
                reduced -= turn;
            }
            turn *= 0.5;
        }
    }
    reduced = reduced.copysign(angle);
    let q = (reduced / 90. + 0.5_f64.copysign(reduced)) as i32;
    let x = (reduced - 90. * q as f64) * (core::f64::consts::PI / 180.);
    let (mut sin, mut cos) = (1., 1.);
    for n in (1..=9).rev() {
        let k = (2 * n) as f64;
        sin = 1. - x * x * sin / (k * (k + 1.));
        cos = 1. - x * x * cos / (k * (k - 1.));
    }
    sin *= x;
    match q & 3 {
        0 => (sin, cos),
        1 => (cos, -sin),
        2 => (-sin, -cos),
        _ => (-cos, sin),
    }
}
pub(super) fn normalized(x: f64, y: f64, z: f64) -> [f64; 3] {
    let scale = x.abs().max(y.abs()).max(z.abs());
    if scale == 0. {
        return [0.; 3];
    }
    let (x, y, z) = (x / scale, y / scale, z / scale);
    let square = x * x + y * y + z * z;
    let mut length = 1.;
    for _ in 0..6 {
        length = (length + square / length) * 0.5;
    }
    [x / length, y / length, z / length]
}
fn rotation(angle: f64, x: f64, y: f64, z: f64) -> Mat {
    // matrix.js computes the unscaled squared length first. Double inputs
    // can underflow to a zero-length axis or divide by an infinite length.
    let square = x * x + y * y + z * z;
    if square == 0. {
        return unit();
    }
    let [x, y, z] = if square.is_infinite() {
        [x / square, y / square, z / square]
    } else {
        normalized(x, y, z)
    };
    let (sin, cos) = sin_cos(angle);
    let t = 1. - cos;
    [
        t * x * x + cos,
        t * x * y + sin * z,
        t * x * z - sin * y,
        0.,
        t * x * y - sin * z,
        t * y * y + cos,
        t * y * z + sin * x,
        0.,
        t * x * z + sin * y,
        t * y * z - sin * x,
        t * z * z + cos,
        0.,
        0.,
        0.,
        0.,
        1.,
    ]
}

pub(super) fn apply(s: &mut State, op: u32, p: &[u32]) -> bool {
    let id = match s[MATRIX] {
        0x1700 => 0,
        0x1701 => 1,
        _ => 2 + s[UNIT] as usize,
    };
    let depth = depth(s, id);
    let mut m = unit();
    let f = |i: usize| f32::from_bits(p[i]) as f64;
    match op {
        glMatrixMode if !p.is_empty() => {
            if !(0x1700..=0x1702).contains(&p[0]) {
                return fail(s, 0x500);
            }
            s[MATRIX] = p[0];
            return true;
        }
        glPushMatrix => {
            if depth + 1 >= limit(id) {
                return fail(s, 0x503);
            }
            let at = cell(id, depth);
            s.copy_within(at..at + 32, at + 32);
            s[depth_at(id)] += 1;
            return true;
        }
        glPopMatrix => {
            if depth == 0 {
                return fail(s, 0x504);
            }
            s[depth_at(id)] -= 1;
            m = current(s, id);
        }
        glLoadIdentity => (),
        glLoadMatrixf | glMultMatrixf if p.len() >= 17 => m = core::array::from_fn(|i| f(i + 1)),
        1010 | 1011 if p.len() >= 32 => m = core::array::from_fn(|i| double(p, i)),
        1045 | 1046 if p.len() >= 32 => {
            m = core::array::from_fn(|i| double(p, (i % 4) * 4 + i / 4))
        }
        glTranslatef if p.len() >= 3 => {
            m[12] = f(0);
            m[13] = f(1);
            m[14] = f(2);
        }
        glScalef if p.len() >= 3 => {
            m[0] = f(0);
            m[5] = f(1);
            m[10] = f(2);
        }
        glRotatef if p.len() >= 4 => m = rotation(f(0), f(1), f(2), f(3)),
        1012 if p.len() >= 6 => {
            m[12] = double(p, 0);
            m[13] = double(p, 1);
            m[14] = double(p, 2);
        }
        1013 if p.len() >= 6 => {
            m[0] = double(p, 0);
            m[5] = double(p, 1);
            m[10] = double(p, 2);
        }
        1014 if p.len() >= 8 => {
            m = rotation(double(p, 0), double(p, 1), double(p, 2), double(p, 3))
        }
        glFrustum | glOrtho if p.len() >= 12 => {
            let [l, r, b, t, n, f] = core::array::from_fn(|i| double(p, i));
            if l == r || b == t || n == f {
                return fail(s, 0x501);
            }
            if op == glFrustum {
                if n <= 0. || f <= 0. {
                    return fail(s, 0x501);
                }
                m[0] = 2. * n / (r - l);
                m[5] = 2. * n / (t - b);
                m[8] = (r + l) / (r - l);
                m[9] = (t + b) / (t - b);
                m[10] = -(f + n) / (f - n);
                m[11] = -1.;
                m[14] = -2. * f * n / (f - n);
                m[15] = 0.;
            } else {
                m[0] = 2. / (r - l);
                m[5] = 2. / (t - b);
                m[10] = -2. / (f - n);
                m[12] = -(r + l) / (r - l);
                m[13] = -(t + b) / (t - b);
                m[14] = -(f + n) / (f - n);
            }
        }
        _ => return false,
    }
    if !matches!(op, glLoadIdentity | glPopMatrix | glLoadMatrixf | 1010 | 1045) {
        m = multiply(&current(s, id), &m);
    }
    store(s, id, &m);
    if id <= 1 {
        let product = multiply(&current(s, 1), &current(s, 0));
        for (i, v) in product.iter().enumerate() {
            s[MVP + i] = (*v as f32).to_bits();
        }
    }
    true
}
