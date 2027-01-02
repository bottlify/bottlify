/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The loops of D3DX's conversions over planes of four floats a texel: a format's texels and its
//! blocks read into them, a plane made another size along one side, and texels written from them.
//! What a format is, which filter takes what and in which order it all goes is `../levels.js`'s.
//! An address is a byte's, as a float: every one of either memory is a whole number there.

#![no_std]

use core::ptr::{read_unaligned, write_unaligned};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

const UNORM: u32 = 1;
const SNORM: u32 = 2;
const HALF: u32 = 3;
const FLOAT: u32 = 4;

#[inline(always)]
unsafe fn get<T: Copy>(at: usize) -> T {
    read_unaligned(at as *const T)
}
#[inline(always)]
unsafe fn put<T>(at: usize, value: T) {
    write_unaligned(at as *mut T, value)
}

/// Bits of a texel: words of the form, each channel's four (see `FORM` in `../levels.js`).
#[derive(Clone, Copy)]
struct Field {
    from: u32,
    count: u32,
    stored: u32,
}

impl Field {
    #[inline(always)]
    unsafe fn of(form: usize, channel: usize) -> Self {
        let at = form + channel * 16;
        Field { from: get(at), count: get(at + 4), stored: get(at + 8) }
    }
    #[inline(always)]
    fn most(self) -> u64 {
        (1 << self.count) - 1
    }
}

/// A texel of up to eight bytes.
#[inline(always)]
unsafe fn texel(at: usize, size: u32) -> u64 {
    match size {
        1 => get::<u8>(at) as u64,
        2 => get::<u16>(at) as u64,
        3 => get::<u16>(at) as u64 | (get::<u8>(at + 2) as u64) << 16,
        4 => get::<u32>(at) as u64,
        _ => get::<u64>(at),
    }
}

#[inline(always)]
unsafe fn put_texel(at: usize, size: u32, bits: u64) {
    match size {
        1 => put(at, bits as u8),
        2 => put(at, bits as u16),
        3 => {
            put(at, bits as u16);
            put(at + 2, (bits >> 16) as u8);
        }
        4 => put(at, bits as u32),
        _ => put(at, bits),
    }
}

/// D3DX's half: an exponent of 31 is one like the others.
#[inline(always)]
fn half_value(h: u32) -> f32 {
    let (exponent, fraction) = (h >> 10 & 31, h & 0x3ff);
    let size = if exponent == 0 {
        fraction as f32 * f32::from_bits(0x3380_0000)
    } else {
        f32::from_bits((exponent + 112) << 23 | fraction << 13)
    };
    if h & 0x8000 != 0 { -size } else { size }
}

/// To the nearest half, a tie to the even one; what none holds is an infinity.
#[inline(always)]
fn half_of(value: f32) -> u32 {
    if value.is_nan() {
        return 0x7e00;
    }
    let bits = value.to_bits();
    let sign = bits >> 16 & 0x8000;
    let exponent = (bits >> 23 & 255) as i32 - 112;
    if exponent >= 31 {
        return sign | 0x7c00;
    }
    let shift = if exponent <= 0 { 14 - exponent } else { 13 } as u32;
    if shift > 24 {
        return sign;
    }
    let full = bits & 0x7f_ffff | 0x80_0000;
    let (kept, rest, middle) = (full >> shift, full & ((1 << shift) - 1), 1 << (shift - 1));
    let rounded = kept + (rest > middle || rest == middle && kept & 1 != 0) as u32;
    sign | if exponent <= 0 { rounded } else { ((exponent as u32 - 1) << 10) + rounded }
}

#[inline(always)]
unsafe fn value_at(at: usize, raw: u64, field: Field, lacking: f32) -> f32 {
    let bits = raw >> (field.from & 63) & field.most();
    match field.stored {
        UNORM => (bits as f64 / field.most() as f64) as f32,
        SNORM => {
            let half = 1i64 << (field.count - 1);
            let signed = if bits as i64 >= half { bits as i64 - 2 * half } else { bits as i64 };
            (signed as f64 / (half - 1) as f64).max(-1.0) as f32
        }
        HALF => half_value(bits as u32),
        FLOAT => get(at + field.from as usize / 8),
        _ => lacking,
    }
}

#[no_mangle]
pub unsafe extern "C" fn read_texels(form: f64, size: u32, source: f64, rgba: f64, count: u32) {
    let (form, source, rgba) = (form as usize, source as usize, rgba as usize);
    for channel in 0..4 {
        let field = Field::of(form, channel);
        let lacking: f32 = get(form + channel * 16 + 12);
        for i in 0..count as usize {
            let at = source + i * size as usize;
            let raw = if field.stored == FLOAT { 0 } else { texel(at, size) };
            put(rgba + i * 16 + channel * 4, value_at(at, raw, field, lacking));
        }
    }
}

/// Held to what a normalized channel has; no number is one.
#[inline(always)]
fn held(value: f64, least: f64) -> f64 {
    if value < least { least } else if value <= 1.0 { value } else { 1.0 }
}

/// An ordered dither over four by four texels, in steps of a channel: rows of signed bytes, each a
/// thirty-second.
#[inline(always)]
fn nudge_at(x: u32, y: u32, z: u32) -> f64 {
    let row: u32 = match y & 3 {
        0 => 0xfb0b_ff0f,
        1 => 0x03f3_07f7,
        2 => 0xfd0d_f909,
        _ => 0x05f5_01f1,
    };
    (row >> (((x + z) & 3) * 8)) as u8 as i8 as f64 / 32.0
}

/// `width` and `height`: a slice's, where the texels are dithered; zeros where they are not.
#[no_mangle]
pub unsafe extern "C" fn write_texels(form: f64, size: u32, grey: u32, spare: f64, rgba: f64,
    out: f64, count: u32, width: u32, height: u32) {
    let (form, rgba, out) = (form as usize, rgba as usize, out as usize);
    let fields = (Field::of(form, 0), Field::of(form, 1), Field::of(form, 2), Field::of(form, 3));
    for i in 0..count {
        let from = rgba + i as usize * 16;
        let at = out + i as usize * size as usize;
        let nudge = if width == 0 { 0.0 } else {
            let line = i / width;
            nudge_at(i % width, line % height, line / height)
        };
        let mut raw = spare as u64;
        for channel in grey * 2..4 {
            let field = match channel { 0 => fields.0, 1 => fields.1, 2 => fields.2, _ => fields.3 };
            let value = if grey != 0 && channel == 2 {
                0.2125 * held(get::<f32>(from) as f64, 0.0)
                    + 0.7154 * held(get::<f32>(from + 4) as f64, 0.0)
                    + 0.0721 * held(get::<f32>(from + 8) as f64, 0.0)
            } else {
                get::<f32>(from + channel as usize * 4) as f64
            };
            let bits = match field.stored {
                UNORM => (held(value, 0.0) * field.most() as f64 + 0.5 + nudge) as u64,
                // Half added, then cut towards zero on either side.
                SNORM => (held(value, -1.0) * (field.most() >> 1) as f64 + 0.5) as i64 as u64
                    & field.most(),
                HALF => half_of(value as f32) as u64,
                FLOAT => {
                    put(at + field.from as usize / 8, get::<u32>(from + channel as usize * 4));
                    continue;
                }
                _ => continue,
            };
            raw |= bits << field.from;
        }
        if fields.0.stored != FLOAT {
            put_texel(at, size, raw);
        }
    }
}

/// A colour of R5G6B5, one channel of it.
#[inline(always)]
fn of565(color: u32, channel: u32) -> f64 {
    match channel {
        0 => (color >> 11) as f64 / 31.0,
        1 => (color >> 5 & 63) as f64 / 63.0,
        _ => (color & 31) as f64 / 31.0,
    }
}

/// `kind`: 1, 3 or 5, the DXT format's number with the colours as they are held.
#[no_mangle]
pub unsafe extern "C" fn read_blocks(kind: u32, source: f64, rgba: f64, width: u32, height: u32) {
    let (source, rgba) = (source as usize, rgba as usize);
    let size = if kind == 1 { 8 } else { 16 };
    let across = (width + 3) / 4;
    for y in 0..height {
        for x in 0..width {
            let block = source + (y / 4 * across + x / 4) as usize * size;
            let i = (y & 3) * 4 + (x & 3);
            let colors = block + size - 8;
            let (a, b) = (get::<u16>(colors) as u32, get::<u16>(colors + 2) as u32);
            let chosen = get::<u32>(colors + 4) >> (2 * i) & 3;
            let four = kind != 1 || a > b;
            let clear = !four && chosen == 3;
            let to = rgba + (y * width + x) as usize * 16;
            for channel in 0..3 {
                let (p, q) = (of565(a, channel), of565(b, channel));
                let share = if four { (chosen.max(1) - 1) as f64 / 3.0 } else { 0.5 };
                let value = if clear { 0.0 } else if chosen == 0 { p } else if chosen == 1 { q }
                    else { p * (1.0 - share) + q * share };
                put(to + channel as usize * 4, value as f32);
            }
            let alpha = if kind == 1 { !clear as u32 as f64 } else if kind == 3 {
                (get::<u8>(block + i as usize / 2) >> (4 * (i & 1)) & 15) as f64 / 15.0
            } else {
                alpha_of(get(block), i)
            };
            put(to + 12, alpha as f32);
        }
    }
}

#[inline(always)]
fn alpha_of(bits: u64, i: u32) -> f64 {
    let (a, b) = ((bits & 255) as u32, (bits >> 8 & 255) as u32);
    let chosen = (bits >> (16 + 3 * i)) as u32 & 7;
    let steps = if a > b { 7 } else { 5 };
    let value = if chosen == 0 { a as f64 } else if chosen == 1 { b as f64 }
        else if a <= b && chosen >= 6 { (chosen - 6) as f64 * 255.0 }
        else { (a * (steps + 1 - chosen) + b * (chosen - 1)) as f64 / steps as f64 };
    value / 255.0
}

/// One channel of every texel scaled and moved.
#[no_mangle]
pub unsafe extern "C" fn scale(rgba: f64, count: u32, channel: u32, by: f64, more: f64) {
    for i in 0..count as usize {
        let at = rgba as usize + i * 16 + channel as usize * 4;
        put(at, (get::<f32>(at) as f64 * by + more) as f32);
    }
}

/// A plane made another size along one side: `run` floats go together, `had` runs along the side
/// become `wanted`, and `above` such sides follow one another. Where each new run is taken from is
/// at `starts` (a word each, and one past the last) and then `picks`: a source's number and how much
/// of it, a double each.
#[no_mangle]
pub unsafe extern "C" fn weigh(source: f64, out: f64, starts: f64, picks: f64, run: u32, had: u32,
    wanted: u32, above: u32) {
    let (source, out, starts, picks) = (source as usize, out as usize, starts as usize,
        picks as usize);
    let bytes = run as usize * 4;
    for side in 0..above as usize {
        for to in 0..wanted as usize {
            let at = out + (side * wanted as usize + to) * bytes;
            let (first, last) = (get::<u32>(starts + to * 4), get::<u32>(starts + to * 4 + 4));
            if first == last {
                for i in 0..run as usize {
                    put(at + i * 4, 0.0f32);
                }
            }
            for pick in first..last {
                let entry = picks + pick as usize * 16;
                let weight: f64 = get(entry + 8);
                let from = source + (side * had as usize + get::<f64>(entry) as usize) * bytes;
                for i in 0..run as usize {
                    let sum = if pick == first { 0.0 } else { get::<f32>(at + i * 4) };
                    let more = get::<f32>(from + i * 4) as f64 * weight;
                    put(at + i * 4, (sum as f64 + more) as f32);
                }
            }
        }
    }
}
