/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! How the GPU keeps a texture's texels: each format of OpenGL in one that holds what it holds,
//! by a number of the adapter's list (`formats.mjs`), and a program's texels on their way there
//! and back. Zero is eight bits a channel from nought to one, and has shorter roads of its own.
use super::*;
use buffer::clear_buffer;

const UNORM: u8 = 0;
const SNORM: u8 = 1;
const FLOAT: u8 = 2;
const UINT: u8 = 3;
const SINT: u8 = 4;
const RGB10A2: u8 = 5;
const RGB9E5: u8 = 6;
const RG11B10: u8 = 7;

const FILTERED: u8 = 1;
const DRAWN: u8 = 2;
const BLENDED: u8 = 4;

/// Depths are this one's.
pub const DEPTH: u32 = 4;

/// What not every device has: drawing into packed floats, filtering and blending those of 32 bits.
const DRAWS_PACKED: u32 = 1;
const FILTERS_WHOLE: u32 = 2;
const BLENDS_WHOLE: u32 = 4;
const BLENDS_SECOND: u32 = 8;
/// Blocks as they are, which are texels where a device has none.
pub const BLOCKS: u32 = 16;
/// A fragment's primitive is counted.
pub const COUNTS_PRIMITIVES: u32 = 32;
/// Of the one device this memory's pictures are on.
static CAN: core::sync::atomic::AtomicU32 = core::sync::atomic::AtomicU32::new(0);
/// The widest texture it has.
static WIDEST: core::sync::atomic::AtomicU32 = core::sync::atomic::AtomicU32::new(8192);

pub fn can(what: u32) -> bool {
    CAN.load(core::sync::atomic::Ordering::Relaxed) & what != 0
}

/// Whether the device blends by a fragment's second output.
pub fn blends_second() -> bool {
    can(BLENDS_SECOND)
}

#[no_mangle]
pub extern "C" fn device_can(what: u32, widest: u32) {
    CAN.store(what, core::sync::atomic::Ordering::Relaxed);
    WIDEST.store(widest, core::sync::atomic::Ordering::Relaxed);
}

pub fn widest() -> u32 {
    WIDEST.load(core::sync::atomic::Ordering::Relaxed)
}

/// What a format of OpenGL's is kept in; blocks are their own functions'.
pub fn stored(internal: u32) -> u32 {
    let kept = SIZED_LEVELS.binary_search_by_key(&internal, |row| row[0] as u32)
        .map_or(0, |at| KEPT[at] as u32);
    if kept == PACKED && !can(DRAWS_PACKED) { HALVES } else { kept }
}

/// Whether a colour has no alpha, which is one then whatever its storage holds.
pub fn opaque(internal: u32) -> bool {
    matches!(internal, 3 | 0x1907 | 0x2a10 | 0x804f..=0x8054) || SIZED_LEVELS
        .binary_search_by_key(&internal, |row| row[0] as u32)
        .is_ok_and(|at| SIZED_LEVELS[at][1] != 0 && SIZED_LEVELS[at][4] == 0)
}

/// Whether a format's colours are floats, which nothing holds from nought to one.
pub fn floats(internal: u32) -> bool {
    SIZED_LEVELS.binary_search_by_key(&internal, |row| row[0] as u32)
        .is_ok_and(|at| SIZED_LEVELS[at][8] as u32 == 0x1406)
}

/// Whether an image kept so holds colours or numbers, not a depth or blocks.
pub fn plain(format: u32) -> bool {
    TEXELS[format as usize][0] != 0
}

/// Whether a texel is four bytes from nought to one, for the roads made for those.
pub fn four_bytes(format: u32) -> bool {
    matches!(format, 0 | CURVED)
}

pub fn bytes(format: u32) -> u32 {
    TEXELS[format as usize][2] as u32
}

pub fn filtered(format: u32) -> bool {
    let [_, bits, _, kind, flags] = TEXELS[format as usize];
    flags & FILTERED != 0 || (kind == FLOAT && bits == 32 && can(FILTERS_WHOLE))
}

pub fn drawn(format: u32) -> bool {
    TEXELS[format as usize][4] & DRAWN != 0
}

pub fn blended(format: u32) -> bool {
    TEXELS[format as usize][4] & BLENDED != 0 || (bytes(format) != 0 && drawn(format)
        && !whole_numbers(format) && can(BLENDS_WHOLE))
}

/// Its place among the page's names, with a bit more where a pass draws into it.
pub fn named(format: u32) -> u32 {
    NAMED[format as usize] | ((format == DEPTH || drawn(format)) as u32) << 7
}

/// The name a pass draws into it by: what of sRGB is written as it is given, as
/// GL_FRAMEBUFFER_SRGB is off.
pub fn drawn_as(format: u32) -> u32 {
    NAMED[if format == CURVED { 0 } else { format as usize }]
}

pub fn whole_numbers(format: u32) -> bool {
    numbers(format) != FLOATS
}

/// What numbers a shader reads of a format, or writes into it.
pub fn numbers(format: u32) -> u32 {
    match TEXELS[format as usize][3] {
        UINT | RGB10A2 => UNSIGNED,
        SINT => SIGNED,
        _ => FLOATS,
    }
}
pub const FLOATS: u32 = 0;
pub const UNSIGNED: u32 = 1;
pub const SIGNED: u32 = 2;

/// A program's texels as an image keeps them. `internal` is the format asked for, which says what
/// of four channels there is.
#[no_mangle]
pub unsafe extern "C" fn unpack_texels(
    src: *const u8, dst: *mut u8, w: usize, h: usize, format: u32, internal: u32, ty: u32,
    pitch: usize, swap: bool, kept: u32,
) {
    let (colour, integer) = buffer::pixels::colour_of(format);
    let slots = buffer::pixels::components(colour).unwrap_or(&[0]);
    let size = buffer::pixels::texture_width(ty).unwrap_or(0) as usize;
    let packed = clear_buffer::fields(ty);
    let row = TEXELS[kept as usize];
    let step = row[2] as usize;
    let given = SIZED_LEVELS.binary_search_by_key(&internal, |one| one[0] as u32)
        .map_or([8; 4], |at| core::array::from_fn(|k| SIZED_LEVELS[at][k + 1]));
    for y in 0..h {
        let mut p = src.add(y * pitch);
        for x in 0..w {
            let mut c = [0., 0., 0., 1.];
            if let Some((bytes, fields)) = packed {
                let v = buffer::pixels::word(p, bytes, swap);
                for (i, &(shift, bits)) in fields.iter().enumerate() {
                    let mask = (1u32 << bits) - 1;
                    let field = (v >> shift) & mask;
                    c[slots[i]] = if matches!(ty, 0x8c3b | 0x8c3e) {
                        clear_buffer::packed_float(v, ty, field, bits)
                    } else if integer { field as f64 } else { field as f64 / mask as f64 };
                }
                p = p.add(bytes);
            } else {
                for &k in slots {
                    c[k] = clear_buffer::scalar(buffer::pixels::word(p, size, swap), ty, integer);
                    p = p.add(size);
                }
            }
            if matches!(colour, 0x1909 | 0x190a | 0x8049) {
                (c[1], c[2]) = (c[0], c[0]);
                if colour == 0x8049 { c[3] = c[0]; }
            }
            for k in 0..4 {
                if given[k] == 0 { c[k] = if k == 3 { 1. } else { 0. }; }
            }
            pack(dst.add((y * w + x) * step), c, &row);
        }
    }
}

unsafe fn pack(to: *mut u8, c: [f64; 4], row: &[u8; 5]) {
    let [channels, bits, _, kind, _] = *row;
    match kind {
        RGB10A2 => {
            let [r, g, b, a] = [(c[0], 1023.), (c[1], 1023.), (c[2], 1023.), (c[3], 3.)]
                .map(|(v, most)| v.clamp(0., most) as u32);
            (to as *mut u32).write_unaligned(r | g << 10 | b << 20 | a << 30);
        }
        RGB9E5 => (to as *mut u32).write_unaligned(shared_exponent(c)),
        RG11B10 => (to as *mut u32).write_unaligned(small_float(c[0], 11)
            | small_float(c[1], 11) << 11 | small_float(c[2], 10) << 22),
        _ => for k in 0..channels as usize {
            let v = c[k];
            match (kind, bits) {
                (UNORM, _) => *to.add(k) = (v.clamp(0., 1.) * 255. + 0.5) as u8,
                (SNORM, _) => *to.add(k) = read_state::rounded(v.clamp(-1., 1.) * 127.) as i8 as u8,
                (FLOAT, 16) => (to as *mut u16).add(k)
                    .write_unaligned(clear_buffer::half(v as f32) as u16),
                (FLOAT, _) => (to as *mut f32).add(k).write_unaligned(v as f32),
                // A cast holds a number to its type's ends.
                (UINT, 8) => *to.add(k) = v as u8,
                (UINT, 16) => (to as *mut u16).add(k).write_unaligned(v as u16),
                (UINT, _) => (to as *mut u32).add(k).write_unaligned(v as u32),
                (_, 8) => *to.add(k) = v as i8 as u8,
                (_, 16) => (to as *mut i16).add(k).write_unaligned(v as i16),
                _ => (to as *mut i32).add(k).write_unaligned(v as i32),
            }
        },
    }
}

/// A texel as it lies in an image: what has no channel is as a shader reads it.
pub unsafe fn fetch(row: *const u8, x: usize, kept: u32) -> [f64; 4] {
    let [channels, bits, step, kind, _] = TEXELS[kept as usize];
    let at = row.add(x * step as usize);
    let word = (at as *const u32).read_unaligned();
    let mut c = [0., 0., 0., 1.];
    match kind {
        RGB10A2 => for k in 0..4 {
            c[k] = ((word >> (10 * k)) & if k == 3 { 3 } else { 1023 }) as f64;
        },
        RGB9E5 => for k in 0..3 {
            c[k] = clear_buffer::packed_float(word, 0x8c3e, (word >> (9 * k)) & 511, 9);
        },
        RG11B10 => for (k, (low, bits)) in [(0, 11), (11, 11), (22, 10)].into_iter().enumerate() {
            c[k] = clear_buffer::packed_float(word, 0x8c3b, (word >> low) & ((1 << bits) - 1), bits);
        },
        _ => {
            let size = bits as usize / 8;
            let ty = match (kind, bits) {
                (FLOAT, 16) => 0x140b,
                (FLOAT, _) => 0x1406,
                (UNORM | UINT, 8) => 0x1401,
                (UINT, 16) => 0x1403,
                (UINT, _) => 0x1405,
                (_, 8) => 0x1400,
                (_, 16) => 0x1402,
                _ => 0x1404,
            };
            for k in 0..channels as usize {
                let v = buffer::pixels::word(at.add(k * size), size, false);
                c[k] = clear_buffer::scalar(v, ty, kind >= UINT);
            }
        }
    }
    c
}

// OpenGL 3.0, section 3.8.1: nine bits of each, and an exponent they share.
pub fn shared_exponent(c: [f64; 4]) -> u32 {
    const MOST: f64 = 65408.;
    let [r, g, b] = [c[0], c[1], c[2]].map(|v| if v > 0. { v.min(MOST) } else { 0. });
    let largest = r.max(g).max(b);
    if largest == 0. { return 0; }
    let power = ((largest.to_bits() >> 52) as i32 - 1023).max(-16) + 16;
    let unit = |exponent: i32| f64::from_bits(((1023 + exponent - 24) as u64) << 52);
    let power = if (largest / unit(power) + 0.5) as u32 == 512 { power + 1 } else { power };
    let [r, g, b] = [r, g, b].map(|v| (v / unit(power) + 0.5) as u32);
    r | g << 9 | b << 18 | (power as u32) << 27
}

/// An unsigned float of eleven bits or ten, with five of exponent as a half has.
pub fn small_float(v: f64, bits: u32) -> u32 {
    let cut = 10 - (bits - 5);
    let most = (31 << (bits - 5)) - 1;
    if v.is_nan() { return most + 2; }
    if v <= 0. { return 0; }
    // A half of the same exponent, its last bits rounded away.
    let half = clear_buffer::half(v as f32);
    if v.is_infinite() { most + 1 } else { ((half + (1 << (cut - 1))) >> cut).min(most) }
}

/// A channel as a program's own type, as glReadPixels gives it (OpenGL 3.0, table 4.9).
pub fn as_type(v: f64, ty: u32, integer: bool) -> u32 {
    if integer {
        return match ty {
            0x1400 => v as i8 as u32,
            0x1401 => v as u8 as u32,
            0x1402 => v as i16 as u32,
            0x1403 => v as u16 as u32,
            0x1404 => v as i32 as u32,
            0x1405 => v as u32,
            _ => 0,
        };
    }
    let scaled = |most: f64, least: f64| read_state::rounded(v.clamp(least, 1.) * most);
    match ty {
        0x1400 => scaled(127., -1.) as i8 as u32,
        0x1401 => scaled(255., 0.) as u32,
        0x1402 => scaled(32767., -1.) as i16 as u32,
        0x1403 => scaled(65535., 0.) as u32,
        0x1404 => scaled(2147483647., -1.) as i32 as u32,
        0x1405 => scaled(4294967295., 0.) as u32,
        0x140b => clear_buffer::half(v as f32),
        _ => (v as f32).to_bits(),
    }
}
