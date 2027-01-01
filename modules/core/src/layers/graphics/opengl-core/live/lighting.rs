/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Fixed-function lights and materials. Keep guest precision for queries
//! alongside the f32 lanes gathered by the existing draw encoder.
use super::*;

pub(super) const START: usize = SAMPLERS + 8192;
pub const GLOBAL: usize = START + 16;
pub const FRONT_MAT: usize = GLOBAL + 4;
pub const BACK_MAT: usize = FRONT_MAT + 20;
pub const LIGHTS: usize = BACK_MAT + 20;
pub const NORMAL: usize = LIGHTS + 8 * 24;
pub(super) const WIDE: usize = NORMAL + 12;
pub const END: usize = WIDE + 2 * (NORMAL - GLOBAL);
const _: () = assert!(END <= generation::EYE);
const MASK: usize = START;
const FACE: usize = START + 1;
const PARAMETER: usize = START + 2;
pub(super) const VIEWER: usize = START + 3;
pub(super) const SIDES: usize = START + 4;
const CONTROL: usize = START + 5;
const DIRTY: usize = START + 6;

const LIGHTING: u32 = 256;
const TRACK: u32 = 512;
const NORMALIZE: u32 = 1024;
const RESCALE: u32 = 2048;
pub fn capability(k: u32) -> Option<u32> {
    Some(match k {
        0xb50 => LIGHTING,
        0xb57 => TRACK,
        0xba1 => NORMALIZE,
        0x803a => RESCALE,
        0x4000..=0x4007 => 1 << (k - 0x4000),
        _ => return None,
    })
}
pub fn enabled(s: &State, k: u32) -> Option<bool> {
    Some(s[MASK] & capability(k)? != 0)
}
pub fn set_enabled(s: &mut State, k: u32, on: bool) -> bool {
    let Some(f) = capability(k) else {
        return false;
    };
    toggle(s, MASK, f, on);
    true
}
fn put(s: &mut State, i: usize, v: f64) {
    let at = WIDE + 2 * (i - GLOBAL);
    s[at] = v.to_bits() as u32;
    s[at + 1] = (v.to_bits() >> 32) as u32;
    s[i] = (v as f32).to_bits();
}
fn read(s: &State, i: usize) -> f64 {
    let at = WIDE + 2 * (i - GLOBAL);
    f64::from_bits(s[at] as u64 | (s[at + 1] as u64) << 32)
}
fn set(s: &mut State, at: usize, values: &[f64]) {
    for (i, &v) in values.iter().enumerate() {
        put(s, at + i, v);
    }
}
pub fn init(s: &mut State) {
    s[FACE] = 0x408;
    s[PARAMETER] = 0x1602;
    s[CONTROL] = 0x81f9;
    set(s, GLOBAL, &[0.2, 0.2, 0.2, 1.]);
    for at in [FRONT_MAT, BACK_MAT] {
        set(
            s,
            at,
            &[
                0.2, 0.2, 0.2, 1., 0.8, 0.8, 0.8, 1., 0., 0., 0., 1., 0., 0., 0., 1.,
            ],
        );
    }
    for i in 0..8 {
        let b = LIGHTS + i * 24;
        let c = if i == 0 { 1. } else { 0. };
        set(
            s,
            b,
            &[
                0., 0., 0., 1., c, c, c, 1., c, c, c, 1., 0., 0., 1., 0., 0., 0., -1., 0., 180.,
                1., 0., 0.,
            ],
        );
        s[b + 20] = (-2f32).to_bits();
    }
    s[DIRTY] = 1;
}
fn light_field(id: u32, k: u32) -> Option<(usize, usize)> {
    if !(0x4000..=0x4007).contains(&id) {
        return None;
    }
    let base = LIGHTS + (id - 0x4000) as usize * 24;
    let (i, n) = match k {
        0x1200..=0x1203 => (4 * (k - 0x1200) as usize, 4),
        0x1204 => (16, 3),
        0x1205..=0x1209 => (19 + (k - 0x1205) as usize, 1),
        _ => return None,
    };
    Some((base + i, n))
}
fn material_field(face: u32, k: u32) -> Option<(usize, usize)> {
    let base = match face {
        0x404 => FRONT_MAT,
        0x405 => BACK_MAT,
        _ => return None,
    };
    let (i, n) = match k {
        0x1200..=0x1202 => (4 * (k - 0x1200) as usize, 4),
        0x1600 => (12, 4),
        0x1601 => (16, 1),
        0x1603 => (17, 3),
        _ => return None,
    };
    Some((base + i, n))
}
fn values(p: &[u32], double: bool) -> Option<([f64; 4], usize)> {
    let step = if double { 2 } else { 1 };
    if p.is_empty() || p.len() % step != 0 || p.len() > 4 * step {
        return None;
    }
    let mut v = [0.; 4];
    for (i, word) in p.chunks_exact(step).enumerate() {
        v[i] = if double {
            f64::from_bits(word[0] as u64 | (word[1] as u64) << 32)
        } else {
            f32::from_bits(word[0]) as f64
        };
    }
    Some((v, p.len() / step))
}
pub fn apply(s: &mut State, op: u32, p: &[u32]) -> bool {
    const ENUM: u32 = 0x500;
    const VALUE: u32 = 0x501;
    if op == 1030 {
        if p.len() != 2 {
            return false;
        }
        if !matches!(p[0], 0x404 | 0x405 | 0x408)
            || !matches!(p[1], 0x1200..=0x1202 | 0x1600 | 0x1602)
        {
            return fail(s, ENUM);
        }
        s[FACE] = p[0];
        s[PARAMETER] = p[1];
        return true;
    }
    let model = matches!(op, glLightModelfv | LIGHT_MODEL_DIRECT);
    let header = if model { 1 } else { 2 };
    let start = header + matches!(op, glLightfv | glLightModelfv | glMaterialfv) as usize;
    let Some((mut v, n)) = p.get(start..).and_then(|x| values(x, op >= 1027)) else {
        return false;
    };
    let k = p[header - 1];
    let x = v[0];
    if model {
        match k {
            0xb53 if n == 4 => set(s, GLOBAL, &v),
            0xb51 | 0xb52 => {
                s[if k == 0xb51 { VIEWER } else { SIDES }] = (x != 0. && !x.is_nan()) as u32
            }
            0x81f8 if x == 0x81f9 as f64 || x == 0x81fa as f64 => s[CONTROL] = x as u32,
            _ => return fail(s, ENUM),
        }
    } else if matches!(op, glMaterialfv | 1029) {
        if !matches!(p[0], 0x404 | 0x405 | 0x408) {
            return fail(s, ENUM);
        }
        let Some((_, need)) = material_field(0x404, if k == 0x1602 { 0x1200 } else { k }) else {
            return fail(s, ENUM);
        };
        if n < need {
            return fail(s, ENUM);
        }
        if k == 0x1601 && (x < 0. || x > 128.) {
            return fail(s, VALUE);
        }
        // The reference is RGBA-only and always reports the default colour indexes.
        if k == 0x1603 {
            return true;
        }
        for face in [0x404, 0x405] {
            if p[0] == face || p[0] == 0x408 {
                if k == 0x1602 {
                    let at = material_field(face, 0x1200).unwrap().0;
                    set(s, at, &v);
                    set(s, at + 4, &v);
                } else {
                    let at = material_field(face, k).unwrap().0;
                    set(s, at, &v[..need]);
                }
            }
        }
    } else {
        let Some((at, need)) = light_field(p[0], k) else {
            return fail(s, ENUM);
        };
        if n < need {
            return if op == glLightfv {
                false
            } else {
                fail(s, ENUM)
            };
        }
        match k {
            0x1203 | 0x1204 => {
                let m = matrix::current(s, 0);
                let src = v;
                for r in 0..need {
                    v[r] = m[r] * src[0] + m[r + 4] * src[1] + m[r + 8] * src[2];
                    if need == 4 {
                        v[r] += m[r + 12] * src[3];
                    }
                }
            }
            0x1205 if x < 0. || x > 128. => return fail(s, VALUE),
            0x1206 if x != 180. && (x < 0. || x > 90.) => return fail(s, VALUE),
            0x1207..=0x1209 if x < 0. => return fail(s, VALUE),
            _ => {}
        }
        set(s, at, &v[..need]);
        if k == 0x1206 {
            let limit = if x == 180. { -2. } else { matrix::sin_cos(x).1 };
            s[at] = (limit as f32).to_bits();
        }
        if k == 0x1204 {
            let direction = matrix::normalized(v[0], v[1], v[2]);
            for i in 0..3 {
                s[at + i] = (direction[i] as f32).to_bits();
            }
        }
    }
    true
}
#[no_mangle]
pub extern "C" fn get_lighting(s: &mut State, material: u32, id: u32, k: u32) -> usize {
    if s[immediate::ACTIVE] != 0 {
        fail(s, 0x502);
        return 0;
    }
    let field = if material == 0 {
        light_field(id, k)
    } else {
        material_field(id, k)
    };
    let Some((at, n)) = field else {
        fail(s, 0x500);
        return 0;
    };
    for i in 0..n {
        let val = if material != 0 && k == 0x1603 {
            [0., 1., 1.][i]
        } else {
            read(s, at + i)
        };
        let b = val.to_bits();
        s[read_state::RESULT + 2 * i] = b as u32;
        s[read_state::RESULT + 2 * i + 1] = (b >> 32) as u32;
    }
    n
}
pub fn query(s: &State, k: u32, v: &mut [f64; 16]) -> usize {
    v[0] = match k {
        0xb53 => {
            for i in 0..4 {
                v[i] = read(s, GLOBAL + i);
            }
            return 4;
        }
        0xb51 => s[VIEWER],
        0xb52 => s[SIDES],
        0x81f8 => s[CONTROL],
        0xb55 => s[FACE],
        0xb56 => s[PARAMETER],
        0xd31 => 8,
        _ => return 0,
    } as f64;
    1
}
pub fn active(s: &State) -> bool {
    s[MASK] & LIGHTING != 0 && s[FLAGS] & VERT == 0
}
pub fn normalise(s: &State) -> bool {
    s[MASK] & (NORMALIZE | RESCALE) != 0
}
pub fn local(s: &State) -> bool {
    s[VIEWER] != 0
}
pub fn two(s: &State) -> bool {
    s[SIDES] != 0 && (s[PIPE + 7] & 3 == 0 || s[PIPE + 7] & polygon::BACK != 0)
}
pub fn separate(s: &State) -> bool {
    s[CONTROL] == 0x81fa
}
pub fn lights(s: &State) -> u32 {
    s[MASK] & 255
}
pub fn tracks(s: &State, back: bool) -> u32 {
    if s[MASK] & TRACK == 0 || s[FACE] == if back { 0x404 } else { 0x405 } {
        return 0;
    }
    tracked_fields(s)
}
fn tracked_fields(s: &State) -> u32 {
    match s[PARAMETER] {
        0x1200 => 1,
        0x1201 => 2,
        0x1202 => 4,
        0x1600 => 8,
        0x1602 => 3,
        _ => 0,
    }
}
pub fn key(s: &State) -> u32 {
    if !active(s) {
        return 0;
    }
    lights(s)|LIGHTING|((normalise(s) as u32)<<9)|(s[VIEWER]<<10)
 // Bit eleven is FLAT.
 |((two(s) as u32)<<12)|((separate(s) as u32)<<13)|(tracks(s,false)<<14)
 |(if two(s){tracks(s,true)<<18}else{0})
}
pub fn invalidate_normal(s: &mut State) {
    s[DIRTY] = 1;
}
pub fn prepare(s: &mut State) {
    if s[DIRTY] == 0 || (!active(s) && !generation::normal(s)) {
        return;
    }
    s[DIRTY] = 0;
    for (j, x) in normal_matrix(s).into_iter().enumerate() {
        s[NORMAL + j / 3 * 4 + j % 3] = (x as f32).to_bits();
    }
}

pub(super) fn normal_matrix(s: &State) -> [f64; 9] {
    let [a, d, g, _, b, e, h, _, c, f, i, _, ..] = matrix::current(s, 0);
    let co = [
        e * i - f * h,
        c * h - b * i,
        b * f - c * e,
        f * g - d * i,
        a * i - c * g,
        c * d - a * f,
        d * h - e * g,
        b * g - a * h,
        a * e - b * d,
    ];
    let det = a * co[0] + b * co[3] + c * co[6];
    if det == 0. {
        [1., 0., 0., 0., 1., 0., 0., 0., 1.]
    } else {
        co.map(|v| v / det)
    }
}

// Raster colours are observable synchronously, before any GPU submission.
type Vec3 = [f64; 3];
fn dot(a: Vec3, b: Vec3) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn unit([x, y, z]: Vec3) -> Vec3 {
    matrix::normalized(x, y, z)
}

// no_std: Newton iteration starting at half the binary exponent.
fn root(x: f64) -> f64 {
    if x == 0. || !x.is_finite() {
        return x;
    }
    let mut r = f64::from_bits((x.to_bits() >> 1) + (1023 << 51));
    for _ in 0..6 {
        r = (r + x / r) * 0.5;
    }
    r
}

// Spot and specular exponents are in [0,128]. Use successive squares
// for integer bits and successive square roots for fractional bits.
fn power(mut x: f64, exponent: f64) -> f64 {
    let mut n = exponent as u32;
    let mut fraction = exponent - n as f64;
    let mut factor = x;
    let mut result = 1.;
    while n != 0 {
        if n & 1 != 0 {
            result *= factor;
        }
        factor *= factor;
        n >>= 1;
    }
    while fraction > 0. && x != 1. {
        x = root(x);
        fraction *= 2.;
        if fraction >= 1. {
            result *= x;
            fraction -= 1.;
        }
    }
    result
}

pub fn raster_color(s: &State, color: [f64; 4], position: Vec3) -> [f64; 4] {
    if s[MASK] & LIGHTING == 0 {
        return color;
    }
    let m = normal_matrix(s);
    let n: Vec3 = core::array::from_fn(|i| matrix::double(&s[wide(CURRENT_NORMAL)..], i));
    let mut normal = core::array::from_fn(|i| dot([m[i], m[i + 3], m[i + 6]], n));
    if normalise(s) {
        normal = unit(normal);
    }
    // The JS scene always uses the front material for raster positions.
    let tracked = if s[MASK] & TRACK != 0 { tracked_fields(s) } else { 0 };
    let material = |field: usize, k: usize| {
        if tracked & (1 << field) != 0 { color[k] } else { read(s, FRONT_MAT + field * 4 + k) }
    };
    let mut rgb: Vec3 = core::array::from_fn(|k| material(3, k) + read(s, GLOBAL + k) * material(0, k));
    let mut specular = [0.; 3];
    for i in 0..8 {
        if lights(s) & (1 << i) == 0 {
            continue;
        }
        let light = |j: usize| read(s, LIGHTS + i * 24 + j);
        let w = light(15);
        let mut scale = 1.;
        let direction = if w == 0. {
            unit([light(12), light(13), light(14)])
        } else {
            let delta = core::array::from_fn(|k| light(12 + k) / w - position[k]);
            let d = root(dot(delta, delta));
            scale = 1. / (light(21) + light(22) * d + light(23) * d * d);
            unit(delta)
        };
        if light(20) != 180. {
            let cosine = -dot(direction, unit([light(16), light(17), light(18)]));
            scale *= if cosine < matrix::sin_cos(light(20)).1 {
                0.
            } else {
                power(cosine.max(0.), light(19))
            };
        }
        let diffuse = dot(normal, direction).max(0.);
        for k in 0..3 {
            rgb[k] += scale * (light(k) * material(0, k) + diffuse * light(4 + k) * material(1, k));
        }
        if diffuse > 0. && !separate(s) {
            let view = if local(s) { unit(position.map(|v| -v)) } else { [0., 0., 1.] };
            let half = unit(core::array::from_fn(|k| direction[k] + view[k]));
            let shine = power(dot(normal, half).max(0.), read(s, FRONT_MAT + 16));
            for k in 0..3 {
                specular[k] += scale * shine * light(8 + k) * material(2, k);
            }
        }
    }
    core::array::from_fn(|k| {
        let v = if k == 3 { material(1, 3) } else { rgb[k] + specular[k] };
        v.clamp(0., 1.)
    })
}
