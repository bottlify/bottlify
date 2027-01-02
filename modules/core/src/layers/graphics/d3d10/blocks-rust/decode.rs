/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Blocks of BC1 to BC7 as texels, by DXGI's numbers of the formats. Places are addresses of this
//! memory, which the caller owns.
use core::ptr::{read_unaligned, write_unaligned};

pub const BC1: u32 = 71;
pub const BC1_SRGB: u32 = 72;
pub const BC2: u32 = 74;
pub const BC2_SRGB: u32 = 75;
pub const BC3: u32 = 77;
pub const BC3_SRGB: u32 = 78;
pub const BC4U: u32 = 80;
pub const BC4S: u32 = 81;
pub const BC5U: u32 = 83;
pub const BC5S: u32 = 84;
pub const BC6U: u32 = 95;
pub const BC6S: u32 = 96;
pub const BC7: u32 = 98;
pub const BC7_SRGB: u32 = 99;

/// Byte offsets in one room, past the word that is the caller's.
// The scratch holds BC6H's twelve components or BC7's six colours.
const SCRATCH: usize = 4;
const SHAPES: usize = SCRATCH + 12 * 4;
const SHAPE_BYTES: usize = 12;
/// The bytes of a room, whose tables `open` makes.
pub const ROOM: usize = SHAPES + 64 * SHAPE_BYTES;

pub unsafe fn get<T: Copy>(at: usize) -> T {
    read_unaligned(at as *const T)
}

pub unsafe fn put<T>(at: usize, value: T) {
    write_unaligned(at as *mut T, value);
}

pub unsafe fn open(room: usize) {
    init_shapes(room + SHAPES);
}

/// Every block of so many texels: `block` and `step`, the bytes of a block and of a texel it makes;
/// where the blocks and the texels are, and how far apart a row is from the next.
pub unsafe fn blocks(room: usize, format: u32, block: usize, step: usize, [w, h]: [usize; 2],
    (src, from): (usize, usize), (dst, to): (usize, usize))
{
    for by in 0..h.div_ceil(4) {
        for bx in 0..w.div_ceil(4) {
            let at = src + by * from + bx * block;
            let tile = Tile {
                dst: dst + by * 4 * to + bx * 4 * step,
                pitch: to,
                cols: (w - bx * 4).min(4),
                rows: (h - by * 4).min(4),
            };
            match format {
                BC6U | BC6S => bc6(room, at, tile, format == BC6S),
                BC7 | BC7_SRGB => bc7(room, at, tile),
                BC4U | BC4S | BC5U | BC5S => channels(at, tile, step,
                    format == BC4S || format == BC5S),
                _ => s3tc(at, tile, block == 8, format == BC2 || format == BC2_SRGB),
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
