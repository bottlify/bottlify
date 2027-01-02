/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! One subresource of a typed DXGI format, between the program's layout and its sampled one.
//! The caller owns both spans and lends them exclusively for the call. Only open and a
//! successful conversion write anything. The room belongs to one thread.

#![no_std]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
mod decode;
use decode::{get, put, *};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

const UNSUPPORTED: i32 = -1;
const INVALID: i32 = -2;
const WRONG_ROOM: i32 = -3;
const NEED_INPUT: i32 = 1;
const NEED_OUTPUT: i32 = 2;

const RGB_FLOAT: u32 = 6;
const RGB_UINT: u32 = 7;
const RGB_SINT: u32 = 8;
const RGBA16U: u32 = 11;
const RGBA16S: u32 = 13;
const RG16U: u32 = 35;
const RG16S: u32 = 37;
const R16U: u32 = 56;
const R16S: u32 = 58;
const A8: u32 = 65;

#[no_mangle]
pub extern "C" fn program_texel_bytes(format: u32) -> u32 {
    // Combining predicates keeps the format table out of linear memory.
    12 * matches!(format, RGB_FLOAT | RGB_UINT | RGB_SINT) as u32
        + 8 * matches!(format, RGBA16U | RGBA16S) as u32
        + 4 * matches!(format, RG16U | RG16S) as u32
        + 2 * matches!(format, R16U | R16S) as u32
        + (format == A8) as u32
}

#[no_mangle]
pub extern "C" fn block_bytes(format: u32) -> u32 {
    const fn bit(format: u32) -> u32 {
        1 << (format - BC1)
    }
    const SHORT: u32 = bit(BC1) | bit(BC1_SRGB) | bit(BC4U) | bit(BC4S);
    const LONG: u32 = bit(BC2) | bit(BC2_SRGB) | bit(BC3) | bit(BC3_SRGB)
        | bit(BC5U) | bit(BC5S) | bit(BC6U) | bit(BC6S) | bit(BC7) | bit(BC7_SRGB);
    if !(BC1..=BC7_SRGB).contains(&format) {
        return 0;
    }
    8 * ((bit(format) & SHORT) != 0) as u32 + 16 * ((bit(format) & LONG) != 0) as u32
}

#[no_mangle]
pub extern "C" fn converted_texel_bytes(format: u32) -> u32 {
    match format {
        BC4U | BC4S => 1,
        BC5U | BC5S => 2,
        BC6U | BC6S => 8,
        A8 => 4,
        RGB_FLOAT | RGB_UINT | RGB_SINT => 16,
        _ if block_bytes(format) != 0 => 4,
        _ => program_texel_bytes(format) * 2,
    }
}

const LAYOUT: u32 = 0x4243_0001;

#[no_mangle]
pub extern "C" fn room_bytes() -> u32 {
    decode::ROOM as u32
}

fn fits(at: u64, bytes: u32) -> bool {
    let limit = (wasm::memory_size::<0>() as u64).saturating_mul(65536);
    (bytes == 0 || at != 0) && at.checked_add(bytes as u64).is_some_and(|end| end <= limit)
}

fn valid_room(word: u32) -> bool {
    word != 0 && fits(word as u64 * 4, room_bytes())
}

#[no_mangle]
pub unsafe extern "C" fn open(word: u32) -> i32 {
    if !valid_room(word) {
        return WRONG_ROOM;
    }
    let room = word as usize * 4;
    decode::open(room);
    put(room, LAYOUT);
    0
}

#[inline(always)]
fn row_bytes(format: u32, sampled: bool, width: u32) -> Option<u32> {
    let block = block_bytes(format);
    if sampled {
        width.checked_mul(converted_texel_bytes(format))
    } else if block != 0 {
        width.div_ceil(4).checked_mul(block)
    } else {
        width.checked_mul(program_texel_bytes(format))
    }
}

// Only the used part of the final row needs to be present.
#[inline(always)]
fn span(format: u32, sampled: bool, w: u32, h: u32, pitch: u32) -> Option<u32> {
    if w == 0 || h == 0 {
        return Some(0);
    }
    let row = row_bytes(format, sampled, w)?;
    if row == 0 || (pitch != 0 && pitch < row) {
        return None;
    }
    let rows = if !sampled && block_bytes(format) != 0 { h.div_ceil(4) } else { h };
    (rows - 1).checked_mul(pitch.max(row))?.checked_add(row)
}

#[no_mangle]
pub extern "C" fn required(format: u32, sampled: u32, w: u32, h: u32, pitch: u32) -> u32 {
    span(format, sampled != 0, w, h, pitch).unwrap_or(0)
}

// Both ends have already passed fits, including the complete declared lengths.
fn overlaps(a: u64, n: u32, b: u64, m: u32) -> bool {
    n != 0 && m != 0 && a < b + m as u64 && b < a + n as u64
}

#[no_mangle]
pub unsafe extern "C" fn convert(
    word: u32, format: u32, reverse: u32, w: u32, h: u32,
    src_lo: u32, src_hi: u32, src_len: u32, src_pitch: u32,
    dst_lo: u32, dst_hi: u32, dst_len: u32, dst_pitch: u32,
) -> i32 {
    let room = word as u64 * 4;
    if !valid_room(word) || get::<u32>(room as usize) != LAYOUT {
        return WRONG_ROOM;
    }
    let program = program_texel_bytes(format);
    let block = block_bytes(format);
    if (program | block) == 0 || reverse > 1 || (reverse == 1 && program <= 1) {
        return UNSUPPORTED;
    }
    let back = reverse == 1;
    let Some(input) = span(format, back, w, h, src_pitch) else { return INVALID };
    let Some(output) = span(format, !back, w, h, dst_pitch) else { return INVALID };
    let src = src_lo as u64 | ((src_hi as u64) << 32);
    let dst = dst_lo as u64 | ((dst_hi as u64) << 32);
    if !fits(src, src_len) || !fits(dst, dst_len)
        || overlaps(src, src_len, dst, dst_len)
        || overlaps(room, room_bytes(), src, src_len)
        || overlaps(room, room_bytes(), dst, dst_len)
    {
        return INVALID;
    }
    if src_len < input {
        return NEED_INPUT;
    }
    if dst_len < output {
        return NEED_OUTPUT;
    }
    if input == 0 {
        return 0;
    }

    // The checked last row and the row sizes bound every offset below, including on wasm32.
    let from = src_pitch.max(required(format, reverse, w, 1, 0)) as usize;
    let to = dst_pitch.max(required(format, 1 - reverse, w, 1, 0)) as usize;
    let src = src as usize;
    let dst = dst as usize;
    if block == 0 {
        for y in 0..h as usize {
            packed(format, back, program, w as usize, src + y * from, dst + y * to);
        }
    } else {
        decode::blocks(room as usize, format, block as usize, converted_texel_bytes(format) as usize,
            [w as usize, h as usize], (src, from), (dst, to));
    }
    0
}

unsafe fn packed(format: u32, back: bool, program: u32, width: usize, src: usize, dst: usize) {
    if program == 1 {
        for x in 0..width {
            put(dst + x * 4, (get::<u8>(src + x) as u32) << 24);
        }
    } else if program == 12 {
        let alpha: u32 = if format == RGB_FLOAT { 0x3f80_0000 } else { 1 };
        for x in 0..width {
            let input = src + x * if back { 16 } else { 12 };
            let output = dst + x * if back { 12 } else { 16 };
            put(output, get::<u64>(input));
            put(output + 8, get::<u32>(input + 8));
            if !back {
                put(output + 12, alpha);
            }
        }
    } else {
        let signed = matches!(format, R16S | RG16S | RGBA16S);
        let scale = if signed { 32767.0 } else { 65535.0 };
        for i in 0..width * (program as usize / 2) {
            if back {
                let value = get::<f32>(src + i * 4) as f64;
                // Math.round takes a negative tie towards zero. NaN casts to zero.
                let clamped = value.clamp(if signed { -1.0 } else { 0.0 }, 1.0);
                let biased = clamped * scale + 0.5;
                let truncated = biased as i32;
                let code = truncated - (biased < truncated as f64) as i32;
                put(dst + i * 2, code as u16);
            } else {
                let raw = get::<u16>(src + i * 2);
                let code = if signed { (raw as i16).max(-32767) as f64 } else { raw as f64 };
                put(dst + i * 4, (code / scale) as f32);
            }
        }
    }
}
