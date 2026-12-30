/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// IDirect3DDevice9::ProcessVertices. The CPU reference uses doubles
// between reading input floats and storing output floats.
use super::*;
type Matrix64 = [f64; 16];
type Vec3 = [f64; 3];
type Vec4 = [f64; 4];
extern "C" {
    fn pv_sqrt(x: f64) -> f64;
    fn pv_pow(x: f64, y: f64) -> f64;
    fn pv_exp(x: f64) -> f64;
    fn pv_cos(x: f64) -> f64;
}

fn number(x: u32) -> f64 { f32::from_bits(x) as f64 }
fn bits(x: f64) -> u32 { (x as f32).to_bits() }
fn dot(a: Vec3, b: Vec3) -> f64 { a[0] * b[0] + a[1] * b[1] + a[2] * b[2] }
fn length(a: Vec3) -> f64 { unsafe { pv_sqrt(dot(a, a)) } }
fn unit(v: Vec3) -> Vec3 {
    let len = length(v);
    let scale = if len < 1e-8 { 1e-8 } else { len };
    v.map(|c| c / scale)
}

fn rgba(x: u32) -> Vec4 { [16, 8, 0, 24].map(|b| ((x >> b) & 255) as f64 / 255.) }
fn argb(x: Vec3, a: f64) -> u32 {
    fn byte(x: f64) -> u32 {
        let v = x.clamp(0., 1.) * 255.;
        let lo = v as u32;
        lo + u32::from(v - lo as f64 >= 0.5)
    }
    byte(a) << 24 | byte(x[0]) << 16 | byte(x[1]) << 8 | byte(x[2])
}

fn transform(v: Vec4, m: &Matrix64) -> Vec4 {
    core::array::from_fn(|i| v[0] * m[i] + v[1] * m[i + 4] + v[2] * m[i + 8] + v[3] * m[i + 12])
}

fn product(a: Matrix64, b: &Matrix64) -> Matrix64 {
    core::array::from_fn(|i| {
        let mut v = 0.;
        for k in 0..4 { v += a[(i / 4) * 4 + k] * b[k * 4 + i % 4]; }
        v
    })
}
// Full inverse for non-affine transforms. Singular matrices contribute no normal.
fn inverse(m: &Matrix64) -> Option<Matrix64> {
    let mut a = [[0.; 8]; 4];
    for i in 0..4 {
        a[i][..4].copy_from_slice(&m[4 * i..4 * i + 4]);
        a[i][i + 4] = 1.;
    }
    for i in 0..4 {
        let mut pivot = i;
        for r in i + 1..4 {
            if a[r][i].abs() > a[pivot][i].abs() { pivot = r; }
        }
        if a[pivot][i].abs() < 1e-12 { return None; }
        a.swap(pivot, i);
        let divisor = a[i][i];
        for v in &mut a[i] { *v /= divisor; }
        let row = a[i];
        for (r, values) in a.iter_mut().enumerate() {
            if r != i {
                let f = values[i];
                for j in 0..8 { values[j] -= f * row[j]; }
            }
        }
    }
    Some(core::array::from_fn(|i| a[i / 4][4 + i % 4]))
}

fn matrix(id: u32) -> Matrix64 {
    // fixed_words supplies identity for an unset transform.
    unsafe { (*fixed::fixed_words(0, id).cast::<[u32; 16]>()).map(number) }
}

#[derive(Clone, Copy, Default)]
struct Light {
    kind: u32, position: Vec3, direction: Vec3, diffuse: Vec3, specular: Vec3, ambient: Vec3,
    range: f64, attenuation: Vec3, inner: f64, outer: f64, falloff: f64,
}

impl Light {
    fn load(raw: &[u32; 27], view: &Matrix64) -> Self {
        let rgb = |at: usize | [raw[at], raw[at + 1], raw[at + 2]].map(number);
        let camera = |at, w| { let [x, y, z] = rgb(at); let [u, v, t, _] = transform([x, y, z, w], view); [u, v, t] };
        Self {
            kind: raw[0], diffuse: rgb(1), specular: rgb(5), ambient: rgb(9),
            position: camera(13, 1.), direction: unit(camera(16, 0.)),
            range: number(raw[19]), falloff: number(raw[20]), attenuation: rgb(21),
            inner: if raw[0] == 2 { unsafe { pv_cos(number(raw[24]) / 2.) } } else { 0. },
            outer: if raw[0] == 2 { unsafe { pv_cos(number(raw[25]) / 2.) } } else { 0. },
        }
    }
    fn reach(&self, p: Vec3) -> (Vec3, f64) {
        if self.kind == 3 { return (self.direction.map(|c|-c), 1.); }
        let offset = core::array::from_fn(|i| self.position[i] - p[i]);
        let d = length(offset);
        let to = unit(offset);
        let mut scale = 0.;
        if d <= self.range {
            let [a, b, c] = self.attenuation;
            let f = a + b * d + c * d * d;
            scale = if f <= 0. { 1. } else { 1. / f };
        }
        if self.kind == 2 {
            let rho = -dot(self.direction, to);
            scale *= if rho > self.inner { 1. } else if rho <= self.outer { 0. }
                else { unsafe { pv_pow((rho - self.outer) / (self.inner - self.outer), self.falloff) } };
        }
        (to, scale)
    }
}
// Match Math.hypot's scaled, compensated sum for range fog.
fn hypot(p: Vec3) -> f64 {
    let max = p[0].abs().max(p[1].abs()).max(p[2].abs());
    if max == 0. || max.is_infinite() { return max; }
    let mut sum = 0.;
    let mut correction = 0.;
    for c in p {
        let x = c / max;
        let y = x * x - correction;
        let next = sum + y;
        correction = (next - sum) - y;
        sum = next;
    }
    unsafe { pv_sqrt(sum) * max }
}

struct Lighting<'a> {
    lights: &'a [Light],
    render: &'a [u32; N_RS],
    material: [f64; 17],
}

impl Lighting<'_> {
    fn fog(&self, p: Vec3, alpha: f64) -> f64 {
        let rs = |id: u32 | self.render[id as usize];
        if rs(FOGENABLE) == 0 { return alpha; }
        let d = if rs(RANGEFOGENABLE) != 0 { hypot(p) } else { p[2] };
        let x = number(rs(FOGDENSITY)) * d;
        match rs(FOGVERTEXMODE) {
            1 => unsafe { pv_exp(-x) },
            2 => unsafe { pv_exp(-(x * x)) },
            3 => {
                let start = number(rs(FOGSTART)); let end = number(rs(FOGEND));
                if start == end { if d < end { 1. } else { 0. } } else { (end - d) / (end - start) }
            }
            _ => alpha,
        }
    }
    fn color(&self, camera: Vec4, mut n: Vec3, colors: [Option< u32>; 2]) -> [u32; 2] {
        let rs = |id: u32 | self.render[id as usize];
        if rs(NORMALIZENORMALS) != 0 { n = unit(n); }
        let [x, y, z, w] = camera;
        let p = if w != 0. && w != 1. { [x / w, y / w, z / w] } else { [x, y, z] };
        let eye = if rs(LOCALVIEWER) != 0 { unit(p.map(|x|-x)) } else { [0., 0., -1.] };
        let specular = rs(SPECULARENABLE) != 0;
        let mut amb = [0.; 3]; let mut diff = [0.; 3]; let mut spec = [0.; 3];
        let positive = |x: f64| if x < 0. { 0. } else { x };
        for light in self.lights {
            let (to, scale) = light.reach(p);
            let lambert = positive(dot(n, to)) * scale;
            let high = if specular {
                let halfway = unit(core::array::from_fn(|i| to[i] + eye[i]));
                unsafe { pv_pow(positive(dot(n, halfway)), self.material[16]) * scale }
            } else { 0. };
            for i in 0..3 {
                amb[i] += light.ambient[i] * scale;
                diff[i] += light.diffuse[i] * lambert;
                spec[i] += light.specular[i] * high;
            }
        }
        let source = |kind, at: usize| -> Vec4 {
            if rs(COLORVERTEX) != 0 {
                if let value @ 1..=2 = rs(kind) {
                    if let Some(color) = colors[value as usize - 1] { return rgba(color); }
                }
            }
            core::array::from_fn(|i| self.material[at + i])
        };
        let cd = source(DIFFUSEMATERIALSOURCE, 0);
        let ca = source(AMBIENTMATERIALSOURCE, 4);
        let cs = source(SPECULARMATERIALSOURCE, 8);
        let ce = source(EMISSIVEMATERIALSOURCE, 12);
        let scene = rgba(rs(AMBIENT));
        let color = core::array::from_fn(|i| ce[i] + ca[i] * (scene[i] + amb[i]) + cd[i] * diff[i]);
        let highlight = core::array::from_fn(|i| cs[i] * spec[i]);
        [argb(color, cd[3]), if specular { argb(highlight, self.fog([x, y, z], cs[3])) } else { 0 }]
    }
}

// Attribute table in the reusable command arena: source byte offset (0
// means absent), byte step, destination word offset plus one, component
// count. Slots 0..4 are position, blend weights, normal, diffuse, specular.
// The remaining slots hold texture sets in order. Never accept guest pointers.
const FIELDS: usize = 20;
const HEADER: usize = 4 * FIELDS;
#[derive(Clone, Copy)]
struct Field { base: usize, step: usize, dest: usize, n: usize }
impl Field {
    fn valid(self, count: usize, stride: usize, source: usize) -> bool {
        if self.n > 4 || (self.dest != 0 && (self.dest > stride || self.n > stride - (self.dest - 1))) { return false; }
        if self.base == 0 { return true; }
        self.base >= HEADER * 4 && self.base <= source && self.n * 4 <= source - self.base
            && (count - 1).checked_mul(self.step).is_some_and(|n| n <= source - self.base - self.n * 4)
    }
    fn word(self, src: &[u8], k: usize, i: usize) -> u32 {
        let at = self.base + k * self.step + i * 4;
        u32::from_le_bytes(src[at..at + 4].try_into().unwrap())
    }
    fn vector(self, src: &[u8], k: usize) -> Vec3 {
        if self.base == 0 { [0.; 3] } else { core::array::from_fn(|i| number(self.word(src, k, i))) }
    }
    fn copy(self, src: &[u8], k: usize, dst: &mut [u32]) {
        if self.base != 0 && self.dest != 0 {
            for i in 0..self.n { dst[self.dest - 1 + i] = self.word(src, k, i); }
        }
    }
}
/// Process one complete chunk synchronously. All source and destination
/// bytes are within input(). Its first word receives the last reciprocal W.
#[no_mangle]
pub unsafe extern "C" fn process_vertices(count: usize, stride: usize, output: usize, flags: u32, rhw: u32) -> i32 {
    if count == 0 || rhw > 1 || stride < 3 + rhw as usize || output < HEADER || output > MAX_INPUT
        || count > (MAX_INPUT - output) / stride || stages::bound_shader(0) != 0 { return INVALID; }
    let arena = &mut *addr_of_mut!(WORD_ARENA);
    let (source, rest) = arena.split_at_mut(output);
    let fields: [Field; FIELDS] = core::array::from_fn(|i| Field {
        base: source[i * 4] as usize, step: source[i * 4 + 1] as usize,
        dest: source[i * 4 + 2] as usize, n: source[i * 4 + 3] as usize,
    });
    let render = &(*addr_of!(NUMERIC)).render;
    let blend = render[VERTEXBLEND as usize] as usize;
    let weights = if (1..=3).contains(&blend) { fields[1].n.min(blend) } else { 0 };
    if !fields.iter().all(|f| f.valid(count, stride, output * 4))
        || fields[0].base == 0 || fields[0].n != 3
        || (weights != 0 && fields[1].base == 0) || fields[2].n != 3
        || fields[3].n != 1 || fields[4].n != 1 { return INVALID; }
    let view = matrix(2);
    let projection = matrix(3);
    let mut worlds = [[0.; 16]; 4];
    let mut normals = [None; 4];
    let lit = render[LIGHTING as usize] != 0;
    for i in 0..=weights {
        worlds[i] = product(matrix(256 + i as u32), &view);
        if lit { normals[i] = inverse(&worlds[i]); }
    }
    let viewport = DEVICE.view;
    let min = number(viewport[4]);
    let max = number(viewport[5]);
    let range = if max > min { max - min } else { 0.001 };
    let mut lights = [Light::default(); 512];
    let mut enabled = 0;
    if lit {
        let total = fixed::fixed_count(1);
        let mut keys = [0; 512];
        if total > keys.len() { return FULL; }
        keys[..total].copy_from_slice(core::slice::from_raw_parts(fixed::fixed_keys(1), total));
        keys[..total].sort_unstable();
        for &id in &keys[..total] {
            let raw = &*fixed::fixed_words(3, id).cast::<[u32; 27]>();
            if raw[26] != 0 {
                lights[enabled] = Light::load(raw, &view);
                enabled += 1;
            }
        }
    }
    let lighting = Lighting { lights: &lights[..enabled], render,
        material: (*fixed::fixed_words(2, 0).cast::<[u32; 17]>()).map(number) };
    let src = core::slice::from_raw_parts(source.as_ptr().cast::<u8>(), output * 4);
    let mut last = 0;
    for (k, dst) in rest[..count * stride].chunks_exact_mut(stride).enumerate() {
        let [x, y, z] = fields[0].vector(src, k);
        let normal = if lit { fields[2].vector(src, k) } else { [0.; 3] };
        let mut sum = 0.;
        let mut camera = [0.; 4];
        let mut n = [0.; 3];
        for i in 0..=weights {
            let share = if i == weights { 1. - sum } else {
                let w = number(fields[1].word(src, k, i)); sum += w; w
            };
            let carried = transform([x, y, z, 1.], &worlds[i]);
            for j in 0..4 { camera[j] += share * carried[j]; }
            if let Some(inverse) = &normals[i] {
                for j in 0..3 {
                    n[j] += share * (normal[0] * inverse[4 * j] + normal[1] * inverse[4 * j + 1]
                        +normal[2] * inverse[4 * j + 2]);
                }
            }
        }
        let clip = transform(camera, &projection);
        let inv = 1. / clip[3];
        last = bits(inv);
        dst[0] = bits(viewport[0] as f64 + (1. + clip[0] * inv) * viewport[2] as f64 / 2.);
        dst[1] = bits(viewport[1] as f64 + (1. - clip[1] * inv) * viewport[3] as f64 / 2.);
        dst[2] = bits(min + clip[2] * inv * range);
        if rhw != 0 { dst[3] = last; }
        if lit || flags & 1 == 0 {
            let colors = [fields[3], fields[4]].map(|f| (f.base != 0).then(||f.word(src, k, 0)));
            let result = if lit { lighting.color(camera, n, colors) } else {
                [colors[0].unwrap_or(u32::MAX), colors[1].unwrap_or(0)]
            };
            for i in 0..2 {
                let offset = fields[3 + i].dest;
                if offset != 0 { dst[offset - 1] = result[i]; }
            }
        }
        if flags & 1 == 0 {
            fields[2].copy(src, k, dst);
            for f in &fields[5..] { f.copy(src, k, dst); }
        }
    }
    source[0] = last;
    0
}
