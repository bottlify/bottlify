/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

#![no_std]

use core::ptr::{addr_of, addr_of_mut};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

#[link(wasm_import_module = "guest")]
extern "C" {
    fn instruction(offset: usize) -> u32;
    fn issue(op: u32, stride: u32, count: u32, at: usize) -> i32;
    fn status() -> u32;
    fn read(stream: usize, k: usize, offset: usize) -> u32;
    fn write(k: usize, at: usize, bits: u32);
    fn sqrt(x: f64) -> f64;
    fn power(x: f64, y: f64) -> f64;
    fn fog(x: f64, y: f64, z: f64) -> f64;
}

// Fetch operands after preceding instructions have completed. A fault in the
// host unwinds immediately, leaving earlier operations and their ordering intact.
#[no_mangle]
pub unsafe extern "C" fn execute(mut at: usize, stop: usize, end: usize) -> i32 {
    let mut hr = 0;
    while at <= stop && stop - at >= 4 && stop <= end {
        let header = instruction(at);
        let op = header & 255;
        let size = (header >> 8) & 255;
        let count = header >> 16;
        let bytes = (size * count) as usize;
        let start = at + 4;
        if op == 11 || bytes > end - start {
            break;
        }
        if op == 12 {
            if bytes < 16 {
                break;
            }
            let hit = status() & instruction(start) == instruction(start + 4);
            if hit != (instruction(start + 8) != 0) {
                let offset = instruction(start + 12) as usize;
                if offset == 0 || offset > end - at {
                    break;
                }
                at += offset;
                continue;
            }
        } else {
            let code = issue(op, size, count, start);
            if hr == 0 {
                hr = code;
            }
        }
        at = start + bytes;
    }
    hr
}

// Matrices and lighting state are shared across a run. No guest address is
// dereferenced in the module's own memory.
type Parameters = [f64; 256 + 32 * 32];
static mut PARAMS: Parameters = [0.; 256 + 32 * 32];
#[no_mangle]
pub extern "C" fn parameters() -> *mut f64 {
    addr_of_mut!(PARAMS).cast()
}

type Vector = [f64; 3];

fn dot(a: Vector, b: Vector) -> f64 {
    a[0]*b[0] + a[1]*b[1] + a[2]*b[2]
}

fn unit(v: Vector) -> Vector {
    let length = unsafe { sqrt(dot(v, v)) }.max(1e-8);
    v.map(|x| x / length)
}

fn colour(word: u32) -> [f64; 4] {
    [16, 8, 0, 24].map(|shift| ((word >> shift) & 255u32) as f64 / 255.)
}

fn pack(rgb: Vector, alpha: f64) -> u32 {
    let byte = |v: f64| (v.clamp(0., 1.) * 255. + 0.5) as u32;
    byte(alpha) << 24 | byte(rgb[0]) << 16 | byte(rgb[1]) << 8 | byte(rgb[2])
}

fn illuminate(l: &[f64], p: Vector) -> (Vector, f64) {
    let direction = || unit([l[4], l[5], l[6]]);
    if l[0] == 3. {
        return (direction().map(|v| -v), 1.);
    }
    let delta = [0, 1, 2].map(|i| l[1+i] - p[i]);
    let distance = unsafe { sqrt(dot(delta, delta)) };
    let to = unit(delta);
    let mut scale = 0.;
    if distance <= l[7] {
        let old = l[8] != 0.;
        let d = if old { (l[7] - distance) / l[7] } else { distance };
        let a = l[9] + l[10]*d + l[11]*d*d;
        scale = if old { a } else if a <= 0. { 1. } else { 1. / a };
    }
    if l[0] == 2. {
        let rho = -dot(direction(), to);
        if rho <= l[12] {
            scale *= if rho <= l[13] { 0. } else {
                unsafe { power((rho-l[13])/(l[12]-l[13]), l[14]) }
            };
        }
    }
    (to, scale)
}

unsafe fn scalar(stream: usize, k: usize, i: usize) -> f64 {
    f32::from_bits(read(stream, k, i * 4)) as f64
}

unsafe fn vertex(a: &Parameters, k: usize, out: &mut [u32]) {
    let xyz = [0, 1, 2].map(|i| scalar(0, k, i));
    let mut share = [1., f64::NAN, f64::NAN, f64::NAN];
    let weights = a[144] as usize;
    if weights > 0 && a[145] != 0. {
        let mut sum = 0.;
        for i in 0..weights {
            share[i] = scalar(1, k, i);
            sum += share[i];
        }
        share[weights] = 1. - sum;
    }
    let mut c = [0.; 4];
    for i in 0..=weights {
        let m = &a[i*16..];
        for j in 0..4 {
            c[j] += share[i] * (xyz[0]*m[j] + xyz[1]*m[j+4] + xyz[2]*m[j+8] + m[j+12]);
        }
    }
    let p = &a[128..];
    let clip = [0, 1, 2, 3].map(|j| c[0]*p[j] + c[1]*p[j+4] + c[2]*p[j+8] + c[3]*p[j+12]);
    let w = 1. / clip[3];
    let screen = [a[146] + (1. + clip[0]*w)*a[148]/2.,
                  a[147] + (1. - clip[1]*w)*a[149]/2., a[150] + clip[2]*w*a[151], w];
    for i in 0..4 {
        out[i] = (screen[i] as f32).to_bits();
    }
    if a[152] == 0. {
        out[4] = if a[153] != 0. { read(2, k, 0) } else { u32::MAX };
        out[5] = if a[154] != 0. { read(3, k, 0) } else { 0 };
        return;
    }
    let mut n = [0.; 3];
    if a[155] != 0. {
        let normal = [0, 1, 2].map(|j| scalar(4, k, j));
        for i in 0..=weights {
            if a[220+i] != 0. {
                for j in 0..3 {
                    let m = &a[64+i*16+j*4..];
                    n[j] += share[i] * dot(normal, [m[0], m[1], m[2]]);
                }
            }
        }
    }
    if a[156] != 0. {
        n = unit(n);
    }
    let point = [0, 1, 2].map(|j| if c[3] != 0. && c[3] != 1. { c[j]/c[3] } else { c[j] });
    let eye = if a[157] != 0. { unit(point.map(|v| -v)) } else { [0., 0., -1.] };
    let mut ambient = [0.; 3];
    let mut diffuse = [0.; 3];
    let mut specular = [0.; 3];
    for i in 0..a[158] as usize {
        let l = &a[256+32*i..];
        let (to, scale) = illuminate(l, point);
        let lambert = dot(n, to).max(0.) * scale;
        let half = unit([0, 1, 2].map(|j| to[j]+eye[j]));
        let high = if a[159] != 0. { power(dot(n, half).max(0.), a[160])*scale } else { 0. };
        for j in 0..3 {
            ambient[j] += l[15+j]*scale;
            diffuse[j] += l[18+j]*lambert;
            specular[j] += l[21+j]*high;
        }
    }
    let mut colors = [[0.; 4]; 4];
    let first = if a[153] != 0. { colour(read(2, k, 0)) } else { [0.; 4] };
    let second = if a[154] != 0. { colour(read(3, k, 0)) } else { [0.; 4] };
    for i in 0..4 {
        colors[i] = match a[161+i] as usize {
            1 if a[153] != 0. => first,
            2 if a[154] != 0. => second,
            _ => [0, 1, 2, 3].map(|j| a[168+i*4+j]),
        };
    }
    let [cd, ca, cs, ce] = colors;
    out[4] = pack([0, 1, 2].map(|j| ce[j]+ca[j]*(a[165+j]+ambient[j])+cd[j]*diffuse[j]), cd[3]);
    out[5] = if a[159] != 0. {
        let alpha = if a[184] != 0. { fog(c[0], c[1], c[2]) } else { cs[3] };
        pack([0, 1, 2].map(|j| cs[j]*specular[j]), alpha)
    } else { 0 };
}

const WORDS: usize = 6 + 3 + 8 * 4;

unsafe fn fill(a: &Parameters, k: usize, out: &mut [u32]) {
    vertex(a, k, out);
    let mut at = 6;
    for i in 0..a[185] as usize {
        for j in 0..a[188+i*3] as usize {
            out[at] = read(a[186+i*3] as usize, k, j*4);
            at += 1;
        }
    }
}

unsafe fn emit(a: &Parameters, k: usize, out: &[u32]) {
    for j in 0..a[213] as usize {
        write(k, j*4, out[j]);
    }
    for i in 0..2 {
        if a[214+i] >= 0. {
            write(k, a[214+i] as usize, out[4+i]);
        }
    }
    let mut at = 6;
    for i in 0..a[185] as usize {
        for j in 0..a[188+i*3] as usize {
            write(k, a[187+i*3] as usize + j*4, out[at]);
            at += 1;
        }
    }
}

// Only aliased buffers require deferred stores. Reuse the high pages on
// later calls, without staging any input or output in the JS heap.
#[no_mangle]
pub unsafe extern "C" fn process(n: usize, alias: bool, trailing: bool) -> i32 {
    let a = &*addr_of!(PARAMS);
    if a[144] > 3. || a[158] > 32. || a[185] > 9. || a[213] > 4. {
        return -1;
    }
    let mut row = [0; WORDS];
    let mut last = 0;
    if alias {
        extern "C" {
            static __heap_base: u8;
        }
        let start = addr_of!(__heap_base) as usize;
        // Overlap is common for in-place transforms. Reserve the actual fields
        // rather than the largest layout with eight four-component streams.
        let mut words = 6;
        for i in 0..a[185] as usize {
            words += a[188+i*3] as usize;
        }
        let Some(total) = n.checked_mul(words) else { return -1 };
        if total > (isize::MAX as usize - start) / 4 {
            return -1;
        }
        let end = start + total * 4;
        let pages = end.div_ceil(65536);
        let held = core::arch::wasm32::memory_size::<0>();
        if pages > held && core::arch::wasm32::memory_grow::<0>(pages-held) == usize::MAX {
            return -1;
        }
        let rows = core::slice::from_raw_parts_mut(start as *mut u32, total);
        for (k, r) in rows.chunks_exact_mut(words).enumerate() {
            fill(a, k, r);
        }
        for (k, r) in rows.chunks_exact(words).enumerate() {
            emit(a, k, r);
            last = r[3];
        }
    } else {
        for k in 0..n {
            fill(a, k, &mut row);
            emit(a, k, &row);
            last = row[3];
        }
    }
    if n > 0 && trailing {
        write(n, 0, last);
    }
    0
}
