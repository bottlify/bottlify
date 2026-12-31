/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Preserve the original boundary until it has been clipped and classified.
//! Only non-fill polygon state takes this path. Ordinary triangles, including
//! indexed buffers, stay on the native WebGPU submission path.
use super::*;

pub const FRONT_MODE: usize = raster::DISTANCE + 4;
pub const BACK_MODE: usize = FRONT_MODE + 1;
const STORAGE: usize = BACK_MODE + 1;
const CAPACITY: usize = STORAGE + 1;
// Exact 16-bit integers in f32 slots avoid NaN payloads on GPU backends.
// Two rows per vector, bottom first. Values stay out of the pipeline key.
pub const PATTERN: usize = CAPACITY + 1;
const _: () = assert!(PATTERN + 64 <= generation::EYE);
pub const STIPPLE: u32 = 256;
const POINT: u32 = 0x1b00;
const LINE: u32 = 0x1b01;
const FILL: u32 = 0x1b02;
// PIPE+7 also carries the winding, primitive and point expansion bits.
pub const BACK: u32 = 64;
pub const BOUNDARY: u32 = 128;

pub fn init(s: &mut State) {
    s[PATTERN..PATTERN + 64].fill(65535f32.to_bits());
    s[FRONT_MODE] = FILL;
    s[BACK_MODE] = FILL;
}
pub fn set(s: &mut State, face: u32, mode: u32) -> bool {
    if !matches!(face, 0x404 | 0x405 | 0x408) || !matches!(mode, POINT | LINE | FILL) {
        return fail(s, 0x500);
    }
    if face != 0x405 {
        s[FRONT_MODE] = mode;
    }
    if face != 0x404 {
        s[BACK_MODE] = mode;
    }
    true
}
pub fn needed(s: &State, mode: u32) -> bool {
    (4..=9).contains(&mode) && (s[FRONT_MODE] != FILL || s[BACK_MODE] != FILL)
}

type Vector = [f32; 4];
type Matrix = [Vector; 4];
fn matrix(s: &State, at: usize) -> Matrix {
    core::array::from_fn(|r| core::array::from_fn(|c| f32::from_bits(s[at + 4 * c + r])))
}
fn dot(a: Vector, b: Vector) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]
}
fn transform(matrix: &Matrix, p: Vector) -> Vector {
    matrix.map(|r| dot(r, p))
}

#[derive(Clone, Copy, Default)]
struct Vertex {
    clip: Vector,
    values: [Vector; 16],
}
impl Vertex {
    fn distance(&self, plane: usize, user: &[Vector; 6], zero_to_one: bool) -> f32 {
        match plane {
            4 if zero_to_one => self.clip[2],
            0..=5 => {
                self.clip[3]
                    + if plane % 2 == 0 {
                        self.clip[plane / 2]
                    } else {
                        -self.clip[plane / 2]
                    }
            }
            _ => dot(user[plane - 6], self.values[0]),
        }
    }
    fn lerp(&self, b: &Self, t: f32, fields: usize) -> Self {
        let mix = |a: Vector, b: Vector| core::array::from_fn(|i| a[i] + t * (b[i] - a[i]));
        let mut v = *self;
        v.clip = mix(self.clip, b.clip);
        for i in 0..fields {
            v.values[i] = mix(self.values[i], b.values[i]);
        }
        v
    }
}

// One pair of working rings per context. A convex boundary gains at most one
// vertex per clipping plane. Repeated calls reuse the same Cellar allocation.
#[no_mangle]
pub unsafe extern "C" fn release_polygons(s: &mut State) {
    if s[STORAGE] != 0 {
        emit(39, core::ptr::null(), s[STORAGE], 0);
        s[STORAGE] = 0;
        s[CAPACITY] = 0;
    }
}
unsafe fn storage(s: &mut State, n: usize) -> Option<*mut Vertex> {
    let want = n.checked_add(12)?;
    if want > s[CAPACITY] as usize {
        let capacity = want.checked_next_power_of_two()?;
        let size = capacity.checked_mul(2 * core::mem::size_of::<Vertex>())?;
        if size > 32 * 1024 * 1024 {
            return None;
        }
        let addr = emit(38, core::ptr::null(), size as u32, 0);
        if addr == 0 || addr % 4 != 0 {
            return None;
        }
        release_polygons(s);
        (addr as *mut u8).write_bytes(0, size);
        s[STORAGE] = addr;
        s[CAPACITY] = capacity as u32;
    }
    Some(s[STORAGE] as *mut Vertex)
}

fn clip<'a>(
    mut a: &'a mut [Vertex],
    mut b: &'a mut [Vertex],
    mut n: usize,
    mask: u32,
    user: &[Vector; 6],
    fields: usize,
    zero_to_one: bool,
) -> Option<&'a [Vertex]> {
    for plane in 0..12 {
        if plane >= 6 && mask & (1 << (plane - 6)) == 0 {
            continue;
        }
        if n < 3 {
            return Some(&[]);
        }
        if a[..n].iter().all(|v| v.distance(plane, user, zero_to_one) >= 0.) {
            continue;
        }
        let mut end = 0;
        for i in 0..n {
            let v = &a[i];
            let next = &a[(i + 1) % n];
            let da = v.distance(plane, user, zero_to_one);
            let db = next.distance(plane, user, zero_to_one);
            if da >= 0. {
                *b.get_mut(end)? = *v;
                end += 1;
            }
            if (da > 0. && db < 0.) || (da < 0. && db > 0.) {
                *b.get_mut(end)? = v.lerp(next, da / (da - db), fields);
                end += 1;
            }
        }
        n = end;
        core::mem::swap(&mut a, &mut b);
    }
    Some(&a[..n])
}

fn orientation(ring: &[Vertex]) -> Option<bool> {
    if ring.len() < 3 {
        return None;
    }
    let mut previous = ring.last()?.clip;
    let mut area = 0f64;
    for v in ring {
        let p = v.clip;
        if !(p[3] > 0.) {
            return None;
        }
        area += (previous[0] as f64 * p[1] as f64 - previous[1] as f64 * p[0] as f64)
            / (previous[3] as f64 * p[3] as f64);
        previous = p;
    }
    (area != 0. && area.is_finite()).then_some(area > 0.)
}

#[derive(Clone, Copy, Default)]
struct Input {
    slot: usize,
    base: u32,
    stride: u32,
    size: u32,
    bytes: bool,
    transient: bool,
}
impl Input {
    unsafe fn read(&self, s: &State, index: u32) -> Vector {
        // The temporary stream may move while the output grows. Resolve its
        // offset afresh. Native VBOs retain their CPU store across submissions.
        let start = if self.transient {
            s[immediate::ADDRESS]
        } else {
            0
        };
        let at = start + self.base + self.stride * index;
        if self.bytes {
            return (*(at as *const [u8; 4])).map(|b| b as f32 / 255.);
        }
        let mut result = [0., 0., 0., 1.];
        core::ptr::copy_nonoverlapping(
            at as *const u8,
            result.as_mut_ptr().cast::<u8>(),
            self.size as usize * 4,
        );
        result
    }
}
unsafe fn streams(s: &mut State, inputs: &mut [Input; 16], hi: u32) -> Option<usize> {
    let mut n = 0;
    for slot in 0..16 {
        let at = ATTR + slot * 8;
        let size = s[at + 3];
        if size == 0 {
            continue;
        }
        let ty = s[at + 4];
        if !matches!((ty, size), (0x1406, 2..=4) | (0x1401, 4)) {
            return None;
        }
        let stride = s[at + 2];
        let offset = s[at + 1];
        let span = hi
            .checked_mul(stride)?
            .checked_add(client::span(size, ty))?;
        let transient = s[at] == immediate::NAME;
        let base = if transient {
            if offset.checked_add(span)? > s[immediate::END] {
                return None;
            }
            offset
        } else {
            let address = buffer::read_store(s, s[at] as usize, offset, span);
            if address == 0 {
                return None;
            }
            address
        };
        inputs[n] = Input {
            slot,
            base,
            stride,
            size,
            bytes: ty == 0x1401,
            transient,
        };
        n += 1;
    }
    Some(n)
}

// Adjacent polygons with identical sidedness and topology become one draw.
// Keep the original order when the face changes (blending and stencil).
#[derive(Default)]
struct Run {
    start: u32,
    count: u32,
    mode: u32,
    back: bool,
}
impl Run {
    unsafe fn finish(&mut self, s: &mut State, inputs: &[Input]) -> Option<()> {
        if self.count == 0 {
            return Some(());
        }
        reserve(s, 0)?;
        immediate::publish(s, s[immediate::END]);
        let stride = inputs.len() as u32 * 16;
        for (i, input) in inputs.iter().enumerate() {
            let at = ATTR + 8 * input.slot;
            s[at..at + 6].copy_from_slice(&[
                immediate::NAME,
                self.start + 16 * i as u32,
                stride,
                4,
                0x1406,
                0,
            ]);
        }
        let topology = match self.mode {
            POINT => 0,
            LINE => 1,
            _ => 4,
        };
        s[PIPE + 7] &= 4;
        if topology == 4 {
            // The CPU already decided which side is visible.
            s[PIPE + 3] = if self.back { 0x404 } else { 0x405 };
        } else {
            s[PIPE + 3] = 0;
            s[PIPE + 7] |= BOUNDARY | (topology + 1) | if self.back { BACK } else { 0 };
        }
        submit(s, topology, 0, self.count, NON_INDEXED)?;
        self.count = 0;
        Some(())
    }
    unsafe fn append(
        &mut self,
        s: &mut State,
        inputs: &[Input],
        ring: &[Vertex],
        provoking: &Vertex,
        mode: u32,
        back: bool,
    ) -> Option<()> {
        if mode != self.mode || back != self.back {
            self.finish(s, inputs)?;
            self.mode = mode;
            self.back = back;
        }
        let n = ring.len();
        let count = match mode {
            POINT => n,
            LINE => n * 2,
            _ => (n - 2) * 3,
        };
        let bytes = (count * inputs.len() * 16) as u32;
        let (start, address) = immediate::space(s, bytes)?;
        if self.count == 0 {
            self.start = start;
        }
        let mut dest = address as *mut Vector;
        let flat = s[FLAGS] & FLAT != 0;
        for k in 0..count {
            let i = match mode {
                POINT => k,
                LINE => (k.div_ceil(2)) % n,
                _ => {
                    if k % 3 == 0 {
                        0
                    } else {
                        k / 3 + k % 3
                    }
                }
            };
            for (j, input) in inputs.iter().enumerate() {
                let v = if flat && matches!(input.slot, 3 | 4) {
                    provoking
                } else {
                    &ring[i]
                };
                dest.write(v.values[j]);
                dest = dest.add(1);
            }
        }
        self.count += count as u32;
        s[immediate::END] = start + bytes;
        Some(())
    }
}

pub unsafe fn draw_rings(
    s: &mut State,
    mode: u32,
    first: u32,
    count: u32,
    source: u32,
) -> Option<()> {
    let count = count as usize;
    let (width, step) = match mode {
        4 => (3, 3),
        5 | 6 => (3, 1),
        7 => (4, 4),
        8 => (4, 2),
        9 => (count, count),
        _ => return None,
    };
    if count < width || count < 3 {
        return Some(());
    }
    if !assembly::invariant(s) {
        return None;
    }
    let indices = match source {
        NON_INDEXED => None,
        0 if first.checked_add(count as u32)? <= s[FIRST] => Some(core::slice::from_raw_parts(
            (s[INDICES] as *const u32).add(first as usize),
            count,
        )),
        _ => return None,
    };
    let hi = match indices {
        None => first.checked_add(count as u32 - 1)?,
        Some(ids) => *ids.iter().max()?,
    };
    let mut fields = [Input::default(); 16];
    let length = streams(s, &mut fields, hi)?;
    let inputs = &fields[..length];
    if length == 0 || inputs[0].slot != 0 {
        return Some(());
    }
    let storage = storage(s, width)?;
    let capacity = s[CAPACITY] as usize;
    let (a, b) = core::slice::from_raw_parts_mut(storage, 2 * capacity).split_at_mut(capacity);
    let matrix = matrix(s, MVP);
    let mask = s[generation::MASK];
    let mut user = [[0.; 4]; 6];
    if mask != 0 {
        let mv = self::matrix(s, MV);
        for (i, plane) in user.iter_mut().enumerate() {
            let equation =
                core::array::from_fn(|j| f32::from_bits(s[generation::CLIP + 4 * i + j]));
            for j in 0..4 {
                plane[j] = dot(equation, core::array::from_fn(|k| mv[k][j]));
            }
        }
    }
    let cull = s[PIPE + 3];
    let mut run = Run::default();
    for start in (0..=count - width).step_by(step) {
        for (k, v) in a[..width].iter_mut().enumerate() {
            let src = match mode {
                5 if start % 2 == 1 && k < 2 => start + 1 - k,
                6 if k == 0 => 0,
                8 if k >= 2 => start + 5 - k,
                _ => start + k,
            };
            let id = match indices {
                Some(ids) => ids[src],
                None => first + src as u32,
            };
            for (j, input) in inputs.iter().enumerate() {
                v.values[j] = input.read(s, id);
            }
            v.clip = transform(&matrix, v.values[0]);
        }
        let provoking = a[if !raster::last(s) || mode == 9 {
            0
        } else if mode == 8 {
            2
        } else {
            width - 1
        }];
        let ring = clip(a, b, width, mask, &user, length, raster::zero_to_one(s))?;
        let Some(ccw) = orientation(ring) else {
            continue;
        };
        // Match the vertex shader's Y inversion. The target flip is
        // already compensated by the pipeline's front-face convention.
        let back = (ccw ^ raster::upper_left(s)) != (s[WINDING] == 0x901);
        if (back && cull == 0x405) || (!back && cull == 0x404) {
            continue;
        }
        let raster = s[FRONT_MODE + back as usize];
        run.append(s, inputs, ring, &provoking, raster, back)?;
    }
    run.finish(s, inputs)
}
