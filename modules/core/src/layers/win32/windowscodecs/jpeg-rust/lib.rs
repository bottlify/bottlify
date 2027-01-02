/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A JPEG's picture data, written: a strip of pixel rows to luma and colour differences (JFIF's),
//! each eight by eight block through the discrete cosine transform, divided by the quantization
//! table and put in Huffman's codes (ITU-T T.81, baseline). `jpeg.js` writes the file around it,
//! and the tables into `Work`, which is at the head of one place of the run's memory: the pixels
//! of a row, the strip's planes and the bytes made of it follow.

#![no_std]

use core::mem::{offset_of, size_of};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

/// The picture, as `jpeg.js` tells it.
#[repr(C)]
#[derive(Clone, Copy)]
struct Shape {
    width: u32,
    /// Bytes of a pixel: 1 grey, 3 or 4 blue, green and red.
    step: u32,
    /// Blocks of luma beside and above one another for one of each colour difference, one or two:
    /// what is divided by them is shifted, for a division by nothing would want a text to say.
    across: u32,
    down: u32,
}

/// What `jpeg.js` fills, the state of the bits between two strips, and a block being made.
#[repr(C)]
struct Work {
    shape: Shape,
    held: u32,
    bits: u32,
    /// Bytes of the strip made.
    made: u32,
    /// The last block's first value, by kind.
    dc: [i32; 4],
    /// The codes of a class of table: luma's and the differences', `code << 8 | bits`.
    dc_codes: [[u32; 16]; 2],
    ac_codes: [[u32; 256]; 2],
    /// One over each divisor, the transform's own scale in it, in the block's own order.
    divisors: [[f32; 64]; 2],
    /// Where the block's coefficients lie in the order they are written.
    order: [u32; 64],
    block: [f32; 64],
}

macro_rules! fields {
    ($($name:ident),*) => {
        $(#[no_mangle]
        pub extern "C" fn $name() -> u32 {
            (offset_of!(Work, $name) / 4) as u32
        })*
    };
}
fields!(shape, dc_codes, ac_codes, divisors, order);

/// A block's longest: 64 codes of 26 bits, each byte of them followed by a zero.
const LONGEST: usize = 64 * 26 / 8 * 2;

impl Shape {
    fn blocks(&self) -> usize {
        (self.width as usize + 8 * self.across as usize - 1) >> (2 + self.across)
    }

    /// Points of a plane's row.
    fn stride(&self) -> usize {
        self.blocks() * 8 * self.across as usize
    }

    fn kinds(&self) -> usize {
        if self.step == 1 { 1 } else { 3 }
    }

    fn row(&self) -> usize {
        size_of::<Work>()
    }

    fn planes(&self) -> usize {
        self.row() + (self.width as usize * self.step as usize).next_multiple_of(4)
    }

    fn rows(&self) -> usize {
        8 * self.down as usize
    }

    fn strip(&self) -> usize {
        self.planes() + self.stride() * self.rows() * 4 * self.kinds()
    }

    fn room(&self) -> usize {
        self.strip() + LONGEST * self.blocks()
            * ((self.across * self.down) as usize + self.kinds() - 1) + 8
    }
}

/// The bytes the place of a picture of this shape takes.
#[no_mangle]
pub extern "C" fn room(width: u32, step: u32, across: u32, down: u32) -> u32 {
    Shape { width, step, across, down }.room() as u32
}

#[inline(always)]
fn work(place: u32) -> &'static mut Work {
    unsafe { &mut *((place as usize * 4) as *mut Work) }
}

/// Where the row of pixels goes, in bytes from the place.
#[no_mangle]
pub extern "C" fn row(place: u32) -> u32 {
    work(place).shape.row() as u32
}

/// Where a strip's bytes are, in bytes from the place.
#[no_mangle]
pub extern "C" fn strip(place: u32) -> u32 {
    work(place).shape.strip() as u32
}

/// A row of pixels into the strip's planes, the last pixel again to the blocks' edge. A colour
/// difference is gathered over the points that share it, from nothing at the first of their rows.
#[no_mangle]
pub extern "C" fn take(place: u32, y: u32) {
    let w = work(place);
    let base = place as usize * 4;
    let s = w.shape;
    let (stride, step, y) = (s.stride(), s.step as usize, y as usize);
    let last = s.width as usize - 1;
    let source = (base + s.row()) as *const u8;
    let plane = stride * s.rows();
    let luma = (base + s.planes()) as *mut f32;
    let (across, down) = (s.across as usize, s.down as usize);
    let share = 1.0 / (across * down) as f32;
    unsafe {
        let shade = luma.add(y * stride);
        if step == 1 {
            for x in 0..stride {
                *shade.add(x) = *source.add(x.min(last)) as f32 - 128.0;
            }
            return;
        }
        let blue = luma.add(plane + (y >> (s.down - 1)) * stride);
        let red = blue.add(plane);
        if y & (down - 1) == 0 {
            for x in 0..stride {
                *blue.add(x) = 0.0;
                *red.add(x) = 0.0;
            }
        }
        for x in 0..stride {
            let at = source.add(x.min(last) * step);
            let (b, g, r) = (*at as f32, *at.add(1) as f32, *at.add(2) as f32);
            *shade.add(x) = 0.299 * r + 0.587 * g + 0.114 * b - 128.0;
            *blue.add(x >> (s.across - 1)) += share * (0.5 * b - 0.168_735_9 * r - 0.331_264_1 * g);
            *red.add(x >> (s.across - 1)) += share * (0.5 * r - 0.418_687_6 * g - 0.081_312_4 * b);
        }
    }
}

/// The strip's planes as codes: how many bytes they are.
#[no_mangle]
pub extern "C" fn code(place: u32) -> u32 {
    let w = work(place);
    let base = place as usize * 4;
    let s = w.shape;
    let (stride, plane) = (s.stride(), s.stride() * s.rows());
    let luma = (base + s.planes()) as *const f32;
    let to = base + s.strip();
    w.made = 0;
    for n in 0..s.blocks() {
        for v in 0..s.down as usize {
            for u in 0..s.across as usize {
                let x = (n * s.across as usize + u) * 8;
                block(w, unsafe { luma.add(v * 8 * stride + x) }, 0, to);
            }
        }
        for kind in 1..s.kinds() {
            block(w, unsafe { luma.add(plane * kind + n * 8) }, kind, to);
        }
    }
    w.made
}

/// The last byte's other bits, ones: how many bytes were left to write.
#[no_mangle]
pub extern "C" fn finish(place: u32) -> u32 {
    let w = work(place);
    let to = place as usize * 4 + w.shape.strip();
    w.made = 0;
    put(w, 0x7f, 7, to);
    w.made
}

#[inline(always)]
fn put(w: &mut Work, value: u32, count: u32, to: usize) {
    // Fewer than eight bits are held, and a code or a value has sixteen at most.
    w.held = w.held << count | value;
    w.bits += count;
    while w.bits >= 8 {
        w.bits -= 8;
        let byte = (w.held >> w.bits) as u8;
        // After a byte of ones a zero, or it would be a marker.
        unsafe {
            *((to + w.made as usize) as *mut u8) = byte;
            *((to + w.made as usize + 1) as *mut u8) = 0;
        }
        w.made += 1 + (byte == 0xff) as u32;
    }
}

/// A value's own bits after the code that says how many they are.
#[inline(always)]
fn put_value(w: &mut Work, entry: u32, value: i32, size: u32, to: usize) {
    put(w, entry >> 8, entry & 0xff, to);
    let bits = (if value < 0 { value - 1 } else { value }) as u32;
    put(w, bits & ((1 << size) - 1), size, to);
}

#[inline(always)]
fn size_of_value(value: i32) -> u32 {
    32 - value.unsigned_abs().leading_zeros()
}

/// The transform of eight values `step` apart, scaled as Arai, Agui and Nakajima's is: the
/// divisors take the scale back.
#[inline(always)]
fn transform(d: &mut [f32; 64], at: usize, step: usize) {
    let of = |i: usize| at + i * step;
    let (s0, d0) = (d[of(0)] + d[of(7)], d[of(0)] - d[of(7)]);
    let (s1, d1) = (d[of(1)] + d[of(6)], d[of(1)] - d[of(6)]);
    let (s2, d2) = (d[of(2)] + d[of(5)], d[of(2)] - d[of(5)]);
    let (s3, d3) = (d[of(3)] + d[of(4)], d[of(3)] - d[of(4)]);
    let (a, b) = (s0 + s3, s0 - s3);
    let (c, e) = (s1 + s2, s1 - s2);
    d[of(0)] = a + c;
    d[of(4)] = a - c;
    let z = (e + b) * 0.707_106_77;
    d[of(2)] = b + z;
    d[of(6)] = b - z;
    let (p, q, r) = (d3 + d2, d2 + d1, d1 + d0);
    let turn = (p - r) * 0.382_683_43;
    let low = 0.541_196_1 * p + turn;
    let high = 1.306_563 * r + turn;
    let middle = q * 0.707_106_77;
    let (f, g) = (d0 + middle, d0 - middle);
    d[of(5)] = g + low;
    d[of(3)] = g - low;
    d[of(1)] = f + high;
    d[of(7)] = f - high;
}

/// One block: `kind` is luma, 0, or a colour difference.
fn block(w: &mut Work, samples: *const f32, kind: usize, to: usize) {
    let stride = w.shape.stride();
    let class = (kind != 0) as usize;
    for y in 0..8 {
        for x in 0..8 {
            w.block[y * 8 + x] = unsafe { *samples.add(y * stride + x) };
        }
        transform(&mut w.block, y * 8, 1);
    }
    for x in 0..8 {
        transform(&mut w.block, x, 8);
    }
    let first = coefficient(w, class, 0, 2047);
    let change = first - w.dc[kind & 3];
    w.dc[kind & 3] = first;
    let size = size_of_value(change);
    let entry = w.dc_codes[class][size as usize & 15];
    put_value(w, entry, change, size, to);
    let mut zeros = 0;
    for i in 1..64 {
        let value = coefficient(w, class, i, 1023);
        if value == 0 {
            zeros += 1;
            continue;
        }
        while zeros > 15 {
            let entry = w.ac_codes[class][0xf0];
            put(w, entry >> 8, entry & 0xff, to);
            zeros -= 16;
        }
        let size = size_of_value(value);
        let entry = w.ac_codes[class][(zeros << 4 | size) as usize & 255];
        put_value(w, entry, value, size, to);
        zeros = 0;
    }
    if zeros > 0 {
        let entry = w.ac_codes[class][0];
        put(w, entry >> 8, entry & 0xff, to);
    }
}

#[inline(always)]
fn coefficient(w: &Work, class: usize, i: usize, most: i32) -> i32 {
    let at = w.order[i] as usize & 63;
    let value = w.block[at] * w.divisors[class][at];
    ((if value < 0.0 { value - 0.5 } else { value + 0.5 }) as i32).clamp(-most, most)
}
