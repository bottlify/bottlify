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
use core::ptr::{read_unaligned, write_unaligned};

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
const BC1: u32 = 71;
const BC1_SRGB: u32 = 72;
const BC2: u32 = 74;
const BC2_SRGB: u32 = 75;
const BC3: u32 = 77;
const BC3_SRGB: u32 = 78;
const BC4U: u32 = 80;
const BC4S: u32 = 81;
const BC5U: u32 = 83;
const BC5S: u32 = 84;
const BC6U: u32 = 95;
const BC6S: u32 = 96;
const BC7: u32 = 98;
const BC7_SRGB: u32 = 99;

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

// Byte offsets in one room. The scratch holds BC6H's twelve components or BC7's six colours.
const LAYOUT: u32 = 0x4243_0001;
const SCRATCH: usize = 4;
const SHAPES: usize = SCRATCH + 12 * 4;
const SHAPE_BYTES: usize = 12;

#[no_mangle]
pub extern "C" fn room_bytes() -> u32 {
    (SHAPES + 64 * SHAPE_BYTES) as u32
}

unsafe fn get<T: Copy>(at: usize) -> T {
    read_unaligned(at as *const T)
}

unsafe fn put<T>(at: usize, value: T) {
    write_unaligned(at as *mut T, value);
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
    init_shapes(room + SHAPES);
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
        let step = converted_texel_bytes(format) as usize;
        for by in 0..h.div_ceil(4) as usize {
            for bx in 0..w.div_ceil(4) as usize {
                let at = src + by * from + bx * block as usize;
                let tile = Tile {
                    dst: dst + by * 4 * to + bx * 4 * step,
                    pitch: to,
                    cols: (w as usize - bx * 4).min(4),
                    rows: (h as usize - by * 4).min(4),
                };
                match format {
                    BC6U | BC6S => bc6(room as usize, at, tile, format == BC6S),
                    BC7 | BC7_SRGB => bc7(room as usize, at, tile),
                    BC4U | BC4S | BC5U | BC5S => channels(at, tile, step,
                        format == BC4S || format == BC5S),
                    _ => s3tc(at, tile, block == 8, format == BC2 || format == BC2_SRGB),
                }
            }
        }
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

#[derive(Clone, Copy)]
struct Tile {
    dst: usize,
    pitch: usize,
    cols: usize,
    rows: usize,
}

impl Tile {
    #[inline(always)]
    fn pixels(self, stride: usize, mut write: impl FnMut(usize, u32)) {
        for y in 0..self.rows {
            for x in 0..self.cols {
                write(self.dst + y * self.pitch + x * stride, (y * 4 + x) as u32);
            }
        }
    }
}

// Eight bytes of palette in a register. Both divisors are odd, so there are no half ties.
fn levels(block: u64, signed: bool) -> u64 {
    let endpoint = |v: u8| if signed { (v as i8).max(-127) as i32 } else { v as i32 };
    let a = endpoint(block as u8);
    let b = endpoint((block >> 8) as u8);
    let mut table = a as u8 as u64 | ((b as u8 as u64) << 8);
    let steps = if a > b { 7 } else { 5 };
    if steps == 5 {
        table |= if signed { 0x7f81 } else { 0xff00 } << 48;
    }
    for k in 1..steps {
        let value = (steps - k) * a + k * b;
        let rounded = (value + value.signum() * (steps / 2)) / steps;
        table |= (rounded as u8 as u64) << ((k + 1) * 8);
    }
    table
}

fn channel(table: u64, block: u64, i: u32) -> u8 {
    let index = (block >> (16 + 3 * i)) & 7;
    (table >> (index * 8)) as u8
}

#[inline(always)]
unsafe fn channels(at: usize, tile: Tile, stride: usize, signed: bool) {
    for c in 0..stride {
        let block = get::<u64>(at + c * 8);
        let table = levels(block, signed);
        tile.pixels(stride, |dst, i| put(dst + c, channel(table, block, i)));
    }
}

// Blend the original RGB565 fields before rounding to the nearest byte.
#[inline(always)]
fn colour(a: u32, b: u32, wa: u32, wb: u32) -> u32 {
    #[inline(always)]
    fn field(a: u32, b: u32, wa: u32, wb: u32, shift: u32, mask: u32) -> u32 {
        let sum = ((a >> shift) & mask) * wa + ((b >> shift) & mask) * wb;
        let divisor = ((wa + wb) * mask).max(1);
        (sum * 255 + divisor / 2) / divisor
    }
    field(a, b, wa, wb, 11, 31) | field(a, b, wa, wb, 5, 63) << 8
        | field(a, b, wa, wb, 0, 31) << 16
}

#[inline(always)]
unsafe fn s3tc(at: usize, tile: Tile, bc1: bool, explicit: bool) {
    let rgb = get::<u64>(if bc1 { at } else { at + 8 });
    let a = rgb as u32 & 0xffff;
    let b = (rgb >> 16) as u32 & 0xffff;
    let four = !bc1 || a > b;
    let first = colour(a, b, 1, 0);
    let second = colour(a, b, 0, 1);
    let third = colour(a, b, if four { 2 } else { 1 }, 1);
    let fourth = if four { colour(a, b, 1, 2) } else { 0 };
    let alpha = if bc1 { 0 } else { get::<u64>(at) };
    let table = if !bc1 && !explicit { levels(alpha, false) } else { 0 };
    tile.pixels(4, |dst, i| {
        let index = (rgb >> (32 + 2 * i)) & 3;
        let colour = match index {
            0 => first,
            1 => second,
            2 => third,
            _ => fourth,
        };
        let opacity = if bc1 {
            if four || index != 3 { 255 } else { 0 }
        } else if explicit {
            ((alpha >> (4 * i)) as u32 & 15) * 17
        } else {
            channel(table, alpha, i) as u32
        };
        put(dst, colour | opacity << 24);
    });
}

// D3D11.3 19.5.14, in texel order as in bc67.js. Each row gives the two-subset
// mask and fix-up, then the three-subset pairs of bits and both fix-ups.
// Initialise once from immediate operands so no data segment needs relocating.
unsafe fn init_shapes(base: usize) {
    let shape = |index: usize, two: u32, a: u32, three: u32, b: u32, c: u32| {
        let at = base + index * SHAPE_BYTES;
        put(at, two | ((1 | (1 << a)) << 16));
        put(at + 4, three);
        put(at + 8, 1u32 | (1 << b) | (1 << c));
    };
    shape(0, 0xcccc, 15, 0xaa685050, 3, 15);
    shape(1, 0x8888, 15, 0x6a5a5040, 3, 8);
    shape(2, 0xeeee, 15, 0x5a5a4200, 15, 8);
    shape(3, 0xecc8, 15, 0x5450a0a8, 15, 3);
    shape(4, 0xc880, 15, 0xa5a50000, 8, 15);
    shape(5, 0xfeec, 15, 0xa0a05050, 3, 15);
    shape(6, 0xfec8, 15, 0x5555a0a0, 15, 3);
    shape(7, 0xec80, 15, 0x5a5a5050, 15, 8);
    shape(8, 0xc800, 15, 0xaa550000, 8, 15);
    shape(9, 0xffec, 15, 0xaa555500, 8, 15);
    shape(10, 0xfe80, 15, 0xaaaa5500, 6, 15);
    shape(11, 0xe800, 15, 0x90909090, 6, 15);
    shape(12, 0xffe8, 15, 0x94949494, 6, 15);
    shape(13, 0xff00, 15, 0xa4a4a4a4, 5, 15);
    shape(14, 0xfff0, 15, 0xa9a59450, 3, 15);
    shape(15, 0xf000, 15, 0x2a0a4250, 3, 8);
    shape(16, 0xf710, 15, 0xa5945040, 3, 15);
    shape(17, 0x008e, 2, 0x0a425054, 3, 8);
    shape(18, 0x7100, 8, 0xa5a5a500, 8, 15);
    shape(19, 0x08ce, 2, 0x55a0a0a0, 15, 3);
    shape(20, 0x008c, 2, 0xa8a85454, 3, 15);
    shape(21, 0x7310, 8, 0x6a6a4040, 3, 8);
    shape(22, 0x3100, 8, 0xa4a45000, 6, 15);
    shape(23, 0x8cce, 15, 0x1a1a0500, 10, 8);
    shape(24, 0x088c, 2, 0x0050a4a4, 5, 3);
    shape(25, 0x3110, 8, 0xaaa59090, 8, 15);
    shape(26, 0x6666, 2, 0x14696914, 8, 6);
    shape(27, 0x366c, 2, 0x69691400, 6, 10);
    shape(28, 0x17e8, 8, 0xa08585a0, 8, 15);
    shape(29, 0x0ff0, 8, 0xaa821414, 5, 15);
    shape(30, 0x718e, 2, 0x50a4a450, 15, 10);
    shape(31, 0x399c, 2, 0x6a5a0200, 15, 8);
    shape(32, 0xaaaa, 15, 0xa9a58000, 8, 15);
    shape(33, 0xf0f0, 15, 0x5090a0a8, 15, 3);
    shape(34, 0x5a5a, 6, 0xa8a09050, 3, 15);
    shape(35, 0x33cc, 8, 0x24242424, 5, 10);
    shape(36, 0x3c3c, 2, 0x00aa5500, 6, 10);
    shape(37, 0x55aa, 8, 0x24924924, 10, 8);
    shape(38, 0x9696, 15, 0x24499224, 8, 9);
    shape(39, 0xa55a, 15, 0x50a50a50, 15, 10);
    shape(40, 0x73ce, 2, 0x500aa550, 15, 6);
    shape(41, 0x13c8, 8, 0xaaaa4444, 3, 15);
    shape(42, 0x324c, 2, 0x66660000, 15, 8);
    shape(43, 0x3bdc, 2, 0xa5a0a5a0, 5, 15);
    shape(44, 0x6996, 2, 0x50a050a0, 15, 3);
    shape(45, 0xc33c, 15, 0x69286928, 15, 6);
    shape(46, 0x9966, 15, 0x44aaaa44, 15, 6);
    shape(47, 0x0660, 6, 0x66666600, 15, 8);
    shape(48, 0x0272, 6, 0xaa444444, 3, 15);
    shape(49, 0x04e4, 2, 0x54a854a8, 15, 3);
    shape(50, 0x4e40, 6, 0x95809580, 5, 15);
    shape(51, 0x2720, 8, 0x96969600, 5, 15);
    shape(52, 0xc936, 15, 0xa85454a8, 5, 15);
    shape(53, 0x936c, 15, 0x80959580, 8, 15);
    shape(54, 0x39c6, 2, 0xaa141414, 5, 15);
    shape(55, 0x639c, 2, 0x96960000, 10, 15);
    shape(56, 0x9336, 15, 0xaaaa1414, 5, 15);
    shape(57, 0x9cc6, 15, 0xa05050a0, 10, 15);
    shape(58, 0x817e, 15, 0xa0a5a5a0, 8, 15);
    shape(59, 0xe718, 15, 0x96000000, 13, 15);
    shape(60, 0xccf0, 15, 0x40804080, 15, 3);
    shape(61, 0x0fcc, 2, 0xa9a8a9a8, 12, 15);
    shape(62, 0x7744, 2, 0xaaaaaa44, 3, 15);
    shape(63, 0xee22, 15, 0x2a4a5254, 3, 8);
}

#[derive(Clone, Copy)]
struct Bits {
    low: u64,
    high: u64,
}

impl Bits {
    #[inline(always)]
    unsafe fn load(at: usize) -> Self {
        Self { low: get(at), high: get(at + 8) }
    }

    // Fields have at most 10 bits. Only those near bit 64 need both words.
    #[inline(always)]
    fn field(self, start: u32, count: u32) -> u32 {
        let bits = if start >= 64 {
            self.high >> (start - 64)
        } else if start > 54 {
            (self.low >> start) | (self.high << (64 - start))
        } else {
            self.low >> start
        };
        bits as u32 & ((1 << count) - 1)
    }
}

#[derive(Clone, Copy)]
struct Partition {
    subsets: u32,
    mask: u32,
    anchors: u32,
}

impl Partition {
    #[inline(always)]
    unsafe fn new(room: usize, subsets: u32, index: u32) -> Self {
        let at = room + SHAPES + index as usize * SHAPE_BYTES;
        if subsets == 1 {
            Self { subsets, mask: 0, anchors: 1 }
        } else if subsets == 2 {
            let pair = get::<u32>(at);
            Self { subsets, mask: pair & 65535, anchors: pair >> 16 }
        } else {
            Self { subsets, mask: get(at + 4), anchors: get(at + 8) }
        }
    }

    #[inline(always)]
    fn subset(self, i: u32) -> usize {
        if self.subsets == 3 {
            ((self.mask >> (2 * i)) & 3) as usize
        } else {
            ((self.mask >> i) & 1) as usize
        }
    }
}

// Fix-up texels omit their selector's high bit. Count earlier omissions even at clipped edges.
#[inline(always)]
fn weight(block: Bits, start: u32, bits: u32, anchors: u32, i: u32) -> i32 {
    let before = (anchors & ((1 << i) - 1)).count_ones();
    let index = block.field(start + i * bits - before, bits - ((anchors >> i) & 1));
    // The interpolation weights are the nearest sixty-fourths of the selected fraction.
    let max = ((1u32 << bits) - 1).max(1);
    ((index * 64 + max / 2) / max) as i32
}

fn interpolate(a: i32, b: i32, w: i32) -> i32 {
    (a * (64 - w) + b * w + 32) >> 6
}

#[inline(always)]
unsafe fn bc7(room: usize, at: usize, tile: Tile) {
    let block = Bits::load(at);
    let mode = (block.low as u8).trailing_zeros();
    if mode == 8 {
        tile.pixels(4, |dst, _| put(dst, 0u32));
        return;
    }
    // One nibble per mode, mode zero first in the low bits.
    let entry = |table: u32| (table >> (4 * mode)) & 15;
    let subsets = entry(0x2111_2323);
    let colour = entry(0x5775_7564);
    let alpha = entry(0x5786_0000);
    let primary = entry(0x2422_2233);
    let secondary = entry(0x0023_0000);
    let part_bits = entry(0x6000_6664);
    let has_p = matches!(mode, 0 | 1 | 3 | 6 | 7);
    let header = mode + 1;
    let partition = Partition::new(room, subsets, block.field(header, part_bits));
    let rotation_bits = if secondary != 0 { 2 } else { 0 };
    let rotation = block.field(header, rotation_bits);
    let swap = mode == 4 && block.field(header + 2, 1) != 0;
    let first = header + part_bits + rotation_bits + (mode == 4) as u32;
    let ends = subsets * 2;
    let p_at = first + ends * (3 * colour + alpha);
    let indices = p_at + if mode == 1 { subsets } else if has_p { ends } else { 0 };
    let scratch = room + SCRATCH;
    for e in 0..ends {
        let p = if has_p { block.field(p_at + if mode == 1 { e / 2 } else { e }, 1) } else { 0 };
        let mut rgba = if alpha == 0 { 0xff00_0000 } else { 0 };
        for c in 0..if alpha == 0 { 3 } else { 4 } {
            let bits = if c == 3 { alpha } else { colour };
            let field = block.field(first + c * ends * colour + e * bits, bits);
            let precision = bits + has_p as u32;
            let wide = ((field << has_p as u32) | p) << (8 - precision);
            rgba |= (wide | (wide >> precision)) << (8 * c);
        }
        put(scratch + e as usize * 4, rgba);
    }
    tile.pixels(4, |dst, i| {
        let pair = scratch + partition.subset(i) * 8;
        let a = get::<u32>(pair);
        let b = get::<u32>(pair + 4);
        let one = weight(block, indices, primary, partition.anchors, i);
        let two = if secondary == 0 { one } else {
            weight(block, indices + primary * 16 - 1, secondary, 1, i)
        };
        let mut rgba = 0u32;
        for c in 0..4 {
            let w = if (c == 3) ^ swap { two } else { one };
            let value = interpolate(((a >> (8 * c)) & 255) as i32,
                ((b >> (8 * c)) & 255) as i32, w);
            let dest = if rotation == 0 { c } else if c == 3 { rotation - 1 }
                else if c + 1 == rotation { 3 } else { c };
            rgba |= (value as u32) << (8 * dest);
        }
        put(dst, rgba);
    });
}

fn extend(raw: u32, bits: u32) -> i32 {
    ((raw << (32 - bits)) as i32) >> (32 - bits)
}

// Unquantize a base or a reconstructed endpoint before interpolation (D3D11.3 19.5.13).
fn endpoint(raw: u32, precision: u32, signed: bool) -> i32 {
    let code = if signed { extend(raw, precision) } else { raw as i32 };
    if code == 0 || precision == 16 {
        return code;
    }
    let bits = precision - signed as u32;
    let limit = 16 - signed as u32;
    let magnitude = if code.abs() >= (1 << bits) - 1 {
        (1 << limit) - 1
    } else {
        ((2 * code.abs() + 1) << (limit - 1)) >> bits
    };
    code.signum() * magnitude
}

fn half(value: i32, signed: bool) -> u16 {
    if !signed {
        return ((value * 31) >> 6) as u16;
    }
    let magnitude = ((value.abs() * 31) >> 5) as u16;
    if value < 0 && magnitude != 0 { magnitude | 0x8000 } else { magnitude }
}

// The four endpoints of a channel, already unquantized. Only transformed modes add deltas.
#[inline(always)]
unsafe fn ends(at: usize, signed: bool, precision: u32, delta: u32,
    base: u32, x: u32, y: u32, z: u32) {
    #[inline(always)]
    fn next(base: u32, field: u32, delta: u32, precision: u32, signed: bool) -> i32 {
        let raw = if delta == precision {
            field
        } else {
            ((base as i32 + extend(field, delta)) as u32) & ((1 << precision) - 1)
        };
        endpoint(raw, precision, signed)
    }
    put(at, endpoint(base, precision, signed));
    put(at + 4, next(base, x, delta, precision, signed));
    put(at + 8, next(base, y, delta, precision, signed));
    put(at + 12, next(base, z, delta, precision, signed));
}

#[inline(always)]
unsafe fn one_region(scratch: usize, block: Bits, mode: u32, signed: bool) {
    // Modes 3, 7, 11 and 15 give the base 0, 1, 2 and 6 extra bits.
    let extra = (0x6210u32 >> (mode & 12)) & 15;
    let delta = 10 - extra;
    for c in 0..3 {
        let mut base = block.field(5 + 10 * c, 10);
        let x = block.field(35 + 10 * c, delta);
        // The extra high bits of the base follow the delta, most significant first.
        for bit in 0..extra {
            base |= block.field(35 + 10 * c + delta + bit, 1) << (9 + extra - bit);
        }
        ends(scratch + c as usize * 16, signed, 10 + extra, delta, base, x, 0, 0);
    }
}

#[inline(always)]
unsafe fn two_regions(scratch: usize, block: Bits, mode: u32, signed: bool) {
    // The ten two-region headers share their low fields. Mode 0 and 1 use two mode bits,
    // the others five. Precision and delta widths in that order, one nibble per mode.
    let index = if mode < 2 { mode } else { 2 + mode / 4 };
    let width = |table: u64| ((table >> (4 * index)) & 15) as u32;
    let precision = width(0x68_889b_bb7a);
    let dr = width(0x65_5654_4565);
    let dg = width(0x65_6554_5465);
    let db = width(0x66_5555_4465);
    let bit = |pos| block.field(pos, 1);
    #[inline(always)]
    fn base(block: Bits, precision: u32, pos: u32, delta: u32) -> u32 {
        let low = block.field(pos, precision.min(10));
        if precision == 11 { low | block.field(pos + 30 + delta, 1) << 10 } else { low }
    }
    let mut gy = block.field(41, 4);
    let mut gz = block.field(51, 4);
    let mut by = block.field(61, 4);
    let mut bz = 0;
    // The blue endpoint Z and the high bits of green and blue occupy the remaining holes.
    if mode == 1 || mode == 30 {
        gy |= bit(24) << 4 | bit(if mode == 1 { 2 } else { 21 }) << 5;
        gz |= bit(if mode == 1 { 3 } else { 11 }) << 4 | bit(if mode == 1 { 4 } else { 31 }) << 5;
        by |= bit(14) << 4 | bit(22) << 5;
        bz = block.field(12, 2) | bit(23) << 2 | bit(32) << 3 | bit(34) << 4 | bit(33) << 5;
    } else {
        if dg >= 5 {
            gy |= bit(if mode == 0 { 2 } else if mode == 6 { 75 } else { 24 }) << 4;
            gz |= bit(if mode == 18 { 13 } else { 40 }) << 4;
        }
        if db >= 5 {
            by |= bit(if mode == 0 { 3 } else if mode == 10 { 40 } else { 14 }) << 4;
            bz |= bit(if mode == 0 { 4 } else if mode == 10 { 75 } else { 34 }) << 4;
        }
        if mode == 22 {
            gy |= bit(23) << 5;
            gz |= bit(33) << 5;
        }
        if mode == 26 {
            by |= bit(23) << 5;
            bz |= bit(33) << 5;
        }
        bz |= bit(if mode == 6 { 69 } else if mode == 22 { 13 } else { 50 });
        bz |= bit(if mode == 10 { 69 } else if mode == 26 { 13 } else { 60 }) << 1;
        bz |= bit(if mode == 18 { 23 } else { 70 }) << 2;
        bz |= bit(if mode == 18 { 33 } else { 76 }) << 3;
    }
    ends(scratch, signed, precision, dr, base(block, precision, 5, dr), block.field(35, dr),
        block.field(65, dr), block.field(71, dr));
    ends(scratch + 16, signed, precision, dg, base(block, precision, 15, dg),
        block.field(45, dg), gy, gz);
    ends(scratch + 32, signed, precision, db, base(block, precision, 25, db),
        block.field(55, db), by, bz);
}

#[inline(always)]
unsafe fn bc6(room: usize, at: usize, tile: Tile, signed: bool) {
    let block = Bits::load(at);
    let short = block.field(0, 2);
    let mode = if short < 2 { short } else { block.field(0, 5) };
    let scratch = room + SCRATCH;
    let single = short == 3;
    let partition = if single {
        if mode > 15 {
            tile.pixels(8, |dst, _| put(dst, 0x3c00_0000_0000_0000u64));
            return;
        }
        one_region(scratch, block, mode, signed);
        Partition::new(room, 1, 0)
    } else {
        two_regions(scratch, block, mode, signed);
        Partition::new(room, 2, block.field(77, 5))
    };
    tile.pixels(8, |dst, i| {
        let w = weight(block, if single { 65 } else { 82 }, if single { 4 } else { 3 },
            partition.anchors, i);
        let pair = scratch + partition.subset(i) * 8;
        for c in 0..3 {
            let at = pair + c * 16;
            put(dst + c * 2, half(interpolate(get(at), get(at + 4), w), signed));
        }
        put(dst + 6, 0x3c00u16);
    });
}
