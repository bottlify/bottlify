/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! MPEG audio layer III, ISO/IEC 11172-3 and 13818-3: one frame from its bytes where they lie into
//! 16-bit samples where they go. `layer3.fixture.js` is the reference it is held to, sample for
//! sample: the sums are made in its order. What a stream carries from frame to frame and what a
//! frame is worked in lie in one region the caller gives (`STATE` on), and the numbers decoding is
//! defined by in another that every stream reads (`layer3-tables.js` lays it out). Section numbers
//! are 11172-3's.

#![no_std]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::ptr::{copy, copy_nonoverlapping, read_unaligned, write_bytes, write_unaligned};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

/// The tables' place, in bytes from its start: words, then doubles, then the trees and the plans,
/// whose places from the start are among the words.
const TREES: usize = 0;
const SIZES: usize = TREES + 32 * 4;
const LINBITS: usize = SIZES + 32 * 4;
const QUAD_TREES: usize = LINBITS + 32 * 4;
const PLANS: usize = QUAD_TREES + 2 * 4;
const PLAN_ENTRIES: usize = PLANS + 27 * 4;
const LONG_BANDS: usize = PLAN_ENTRIES + 27 * 4;
const SLEN: usize = LONG_BANDS + 9 * 23 * 4;
const LSF_COUNTS: usize = SLEN + 2 * 16 * 4;
const PRETAB: usize = LSF_COUNTS + 6 * 3 * 4 * 4;
const POWERS: usize = PRETAB + 22 * 4 + 4;
const COS36: usize = POWERS + 8207 * 8;
const COS12: usize = COS36 + 18 * 18 * 8;
const WINDOWS: usize = COS12 + 6 * 6 * 8;
const ALIAS: usize = WINDOWS + 4 * 36 * 8;
const MATRIX: usize = ALIAS + 2 * 8 * 8;
const SYNTHESIS: usize = MATRIX + 32 * ROWS * 8;
const GAINS: usize = SYNTHESIS + 512 * 8;
const INTENSITY: usize = GAINS + GAIN_STEPS * 8;
const LSF_INTENSITY: usize = INTENSITY + 2 * 16 * 8;
/// The rows of the synthesis matrixing that are computed, 0 to 16 and 48 to 63, and one of zeros.
const ROWS: usize = 34;
/// Two to the power of quarters, from the least a granule's gains come to.
const LEAST_GAIN: i32 = -402;
const GAIN_STEPS: usize = 448;

/// A stream's region, in bytes from its start: what it carries - the bytes held back and each
/// channel's place in the synthesis buffer, the overlap, that buffer and the reservoir - and what
/// a frame is worked in.
const HELD: usize = 0;
const SYNTH_AT: usize = 4;
const RAW: usize = 32;
const SCALE: usize = RAW + 576 * 4;
const LIMIT: usize = SCALE + 2 * 40 * 4;
const OVERLAP: usize = LIMIT + 40 * 4;
const SYNTH: usize = OVERLAP + 2 * 576 * 4;
const LINES: usize = SYNTH + 2 * 1024 * 4;
const RESERVOIR: usize = LINES + 2 * 576 * 4;
const SIDE: usize = RESERVOIR + RESERVOIR_BYTES;
const NONZERO: usize = SIDE + 4 * GRANULE_WORDS * 4;
/// Over the coded lines, which are done with by then: what the steps after them work in.
const INPUT: usize = RAW;
const OUTPUT: usize = INPUT + 18 * 8;
const SUBBANDS: usize = OUTPUT + 36 * 8;
const TAKEN: usize = SUBBANDS + 32 * 8;
/// Over the lines: the frame's bytes, which are in the reservoir before the first line is made.
const FRAME: usize = LINES;
const FRAME_BYTES: usize = 2 * 576 * 4;
/// The most main data one frame carries, and 511 bytes held back: as far as 2.4.1.7 reaches.
const RESERVOIR_BYTES: usize = 2048;
const RESERVOIR_REACH: usize = 511;

/// A granule of a channel, as the side information says it, by word.
const GRANULE_WORDS: usize = 20;
const PART23: usize = 0;
const BIG_VALUES: usize = 1;
const GLOBAL_GAIN: usize = 2;
const COMPRESS: usize = 3;
const BLOCK_TYPE: usize = 4;
const MIXED: usize = 5;
const SELECTS: usize = 6;
const WINDOW_GAIN: usize = 9;
/// The first lines of regions 1 and 2, in coded order.
const REGION1: usize = 12;
const REGION2: usize = 13;
const PREFLAG: usize = 14;
const SCALE_SHIFT: usize = 15;
const QUAD_TABLE: usize = 16;
/// Which plan of the rate's its lines are coded by, and the channel's scfsi bits.
const PLAN: usize = 17;
const SCFSI: usize = 18;

const LONG: i32 = 0;
const SHORT: i32 = 1;
const MIX: i32 = 2;

#[inline(always)]
unsafe fn int(at: *const u8, index: usize) -> i32 {
    read_unaligned((at as *const i32).add(index))
}

#[inline(always)]
unsafe fn set_int(at: *mut u8, index: usize, value: i32) {
    write_unaligned((at as *mut i32).add(index), value)
}

#[inline(always)]
unsafe fn single(at: *const u8, index: usize) -> f64 {
    read_unaligned((at as *const f32).add(index)) as f64
}

#[inline(always)]
unsafe fn set_single(at: *mut u8, index: usize, value: f64) {
    write_unaligned((at as *mut f32).add(index), value as f32)
}

#[inline(always)]
unsafe fn double(at: *const u8, index: usize) -> f64 {
    read_unaligned((at as *const f64).add(index))
}

#[inline(always)]
unsafe fn set_double(at: *mut u8, index: usize, value: f64) {
    write_unaligned((at as *mut f64).add(index), value)
}

/// `2 * PAIRS` sums at once, each of `terms` products in their order, so each is what it is made
/// alone: `pair(term, n)` gives the products of pair `n`. Answers through `each`, by pair.
#[inline(always)]
unsafe fn sums<const PAIRS: usize>(
    terms: usize, pair: impl Fn(usize, usize) -> wasm::v128, mut each: impl FnMut(usize, wasm::v128),
) {
    // Each a variable of its own: a list of them would lie on a stack, which there is none of.
    let zero = wasm::f64x2_splat(0.0);
    let (mut first, mut second, mut third, mut fourth) = (zero, zero, zero, zero);
    for term in 0..terms {
        first = wasm::f64x2_add(first, pair(term, 0));
        if PAIRS > 1 {
            second = wasm::f64x2_add(second, pair(term, 1));
        }
        if PAIRS > 2 {
            third = wasm::f64x2_add(third, pair(term, 2));
        }
        if PAIRS > 3 {
            fourth = wasm::f64x2_add(fourth, pair(term, 3));
        }
    }
    each(0, first);
    if PAIRS > 1 {
        each(1, second);
    }
    if PAIRS > 2 {
        each(2, third);
    }
    if PAIRS > 3 {
        each(3, fourth);
    }
}

/// The rows from `row` on, `2 * PAIRS` of them, of a matrix times `terms` doubles at `input`, a
/// `step` apart: into `output`. The matrix lies a column after another, each `height` long.
#[inline(always)]
unsafe fn rows_times<const PAIRS: usize>(
    matrix: *const u8, height: usize, row: usize, input: *const u8, step: usize, terms: usize,
    output: *mut u8,
) {
    sums::<PAIRS>(
        terms,
        |term, n| {
            let column = (matrix as *const f64).add(term * height + row + n * 2);
            let value = wasm::v128_load64_splat((input as *const u64).add(term * step));
            wasm::f64x2_mul(wasm::v128_load(column as *const wasm::v128), value)
        },
        |n, sum| wasm::v128_store((output as *mut f64).add(row + n * 2) as *mut wasm::v128, sum),
    );
}

/// A stream of bits, the high one of a byte first; past its end, zeros.
#[derive(Clone, Copy)]
struct Bits {
    bytes: *const u8,
    length: usize,
    at: usize,
}

impl Bits {
    /// The next 25 bits at the least, from the top of the word.
    #[inline(always)]
    unsafe fn ahead(&self) -> u32 {
        let from = self.at >> 3;
        let word = if from + 4 <= self.length {
            u32::from_be(read_unaligned(self.bytes.add(from) as *const u32))
        } else {
            let mut word = 0;
            for index in from..from + 4 {
                let byte = if index < self.length { *self.bytes.add(index) } else { 0 };
                word = word << 8 | byte as u32;
            }
            word
        };
        word << (self.at & 7)
    }

    #[inline(always)]
    unsafe fn read(&mut self, count: u32) -> i32 {
        if count == 0 {
            return 0;
        }
        let value = self.ahead() >> (32 - count);
        self.at += count as usize;
        value as i32
    }

    /// The symbol a prefix code names: `tree` has a node's children at twice its number and after,
    /// a leaf below zero, by one less than the symbol's number.
    #[inline(always)]
    unsafe fn code(&mut self, tree: *const u8) -> i32 {
        let mut ahead = self.ahead();
        let mut node = 0;
        loop {
            node = int(tree, node * 2 + (ahead >> 31) as usize) as usize;
            ahead <<= 1;
            self.at += 1;
            if node as i32 <= 0 {
                return (-(node as i32) - 1).max(0);
            }
        }
    }

    /// A value of a pair: past 15 by `linbits` more, and its sign.
    #[inline(always)]
    unsafe fn signed(&mut self, mut value: i32, linbits: u32) -> i32 {
        if linbits > 0 && value == 15 {
            value += self.read(linbits);
        }
        if value != 0 && self.read(1) == 1 { -value } else { value }
    }
}

/// The side information, 2.4.1.7, into the region's granules: how far back the main data begins.
#[inline(always)]
unsafe fn read_side(
    tables: *const u8, side: *mut u8, bits: &mut Bits, lsf: bool, channels: usize, rate: usize,
) -> usize {
    let begin = bits.read(if lsf { 8 } else { 9 }) as usize;
    bits.read(if lsf { channels as u32 } else if channels == 1 { 5 } else { 3 });
    if !lsf {
        for channel in 0..channels {
            let scfsi = bits.read(4);
            set_int(side, channel * GRANULE_WORDS + SCFSI, scfsi);
            set_int(side, (2 + channel) * GRANULE_WORDS + SCFSI, scfsi);
        }
    }
    let long = tables.add(LONG_BANDS + rate * 23 * 4);
    for granule in 0..if lsf { 1 } else { 2 } {
        for channel in 0..channels {
            let g = side.add((granule * 2 + channel) * GRANULE_WORDS * 4);
            set_int(g, PART23, bits.read(12));
            set_int(g, BIG_VALUES, bits.read(9));
            set_int(g, GLOBAL_GAIN, bits.read(8));
            set_int(g, COMPRESS, bits.read(if lsf { 9 } else { 4 }));
            let (mut kind, mut mixed, mut plan) = (0, 0, LONG);
            let (region1, region2);
            if bits.read(1) == 1 {
                kind = bits.read(2);
                mixed = bits.read(1);
                set_int(g, SELECTS, bits.read(5));
                set_int(g, SELECTS + 1, bits.read(5));
                set_int(g, SELECTS + 2, 0);
                for window in 0..3 {
                    set_int(g, WINDOW_GAIN + window, bits.read(3));
                }
                if kind == 2 {
                    plan = if mixed != 0 { MIX } else { SHORT };
                }
                // region0_count's defaults, 2.4.2.7: 8 for a short block and 7 otherwise, of the
                // plan's entries, a short band's once for each window; region 1 runs to the end.
                let entries = tables.add(int(tables.add(PLANS), rate * 3 + plan as usize) as usize);
                let mut first = 0;
                for entry in 0..if plan == SHORT { 9 } else { 8 } {
                    first += int(entries, entry * 5);
                }
                region1 = first;
                region2 = 576;
            } else {
                for region in 0..3 {
                    set_int(g, SELECTS + region, bits.read(5));
                    set_int(g, WINDOW_GAIN + region, 0);
                }
                let count0 = bits.read(4) as usize;
                let count1 = bits.read(3) as usize;
                region1 = int(long, (count0 + 1).min(22));
                region2 = int(long, (count0 + count1 + 2).min(22));
            }
            set_int(g, BLOCK_TYPE, kind);
            set_int(g, MIXED, mixed);
            set_int(g, PLAN, rate as i32 * 3 + plan);
            set_int(g, REGION1, region1);
            set_int(g, REGION2, region2);
            set_int(g, PREFLAG, if lsf { 0 } else { bits.read(1) });
            set_int(g, SCALE_SHIFT, bits.read(1));
            set_int(g, QUAD_TABLE, bits.read(1));
        }
    }
    begin
}

/// MPEG-1's scalefactors, 2.4.2.7, by the plan's order: granule 1 keeps granule 0's of a group of
/// bands its scfsi bit names.
#[inline(always)]
unsafe fn read_scale(tables: *const u8, g: *const u8, scale: *mut u8, bits: &mut Bits, second: bool) {
    let compress = int(g, COMPRESS) as usize;
    let widths = [int(tables.add(SLEN), compress) as u32, int(tables.add(SLEN), 16 + compress) as u32];
    if int(g, BLOCK_TYPE) == 2 {
        let mixed = int(g, MIXED) != 0;
        // Of short bands' windows, those below band 6 have the first width, and a mixed block's
        // eight long bands before them.
        let (lower, all) = if mixed { (8 + 3 * 3, 8 + 9 * 3) } else { (6 * 3, 12 * 3) };
        for index in 0..all {
            let width = if index < lower { widths[0] } else { widths[1] };
            set_int(scale, index, bits.read(width));
        }
        return;
    }
    let scfsi = int(g, SCFSI);
    let mut group = 0;
    for band in 0..21 {
        group += (band == 6 || band == 11 || band == 16) as i32;
        if !(second && scfsi >> (3 - group) & 1 != 0) {
            let width = if group < 2 { widths[0] } else { widths[1] };
            set_int(scale, band, bits.read(width));
        }
    }
}

/// MPEG-2's scalefactors, 13818-3 2.4.3.2: four groups by the plan's order; `limit` has the
/// largest value of each, which is no intensity position, and -1 where it was read with no bits
/// and stands at the centre. Answers the right channel's intensity scale.
#[inline(always)]
unsafe fn read_lsf_scale(
    tables: *const u8, g: *mut u8, scale: *mut u8, limit: *mut u8, bits: &mut Bits, right: bool,
) -> bool {
    let compress = int(g, COMPRESS);
    // The widths of the groups in one word, a byte each, the first lowest.
    let widths = |a: i32, b: i32, c: i32, d: i32| a | b << 8 | c << 16 | d << 24;
    let (slen, row) = if right {
        match compress >> 1 {
            sfc @ 0..=179 => (widths(sfc / 36, sfc % 36 / 6, sfc % 6, 0), 3),
            sfc @ 180..=243 => {
                let sfc = sfc - 180;
                (widths(sfc >> 4, sfc >> 2 & 3, sfc & 3, 0), 4)
            }
            sfc => (widths((sfc - 244) / 3, (sfc - 244) % 3, 0, 0), 5),
        }
    } else if compress < 400 {
        (widths((compress >> 4) / 5, (compress >> 4) % 5, compress >> 2 & 3, compress & 3), 0)
    } else if compress < 500 {
        let sfc = compress - 400;
        (widths((sfc >> 2) / 5, (sfc >> 2) % 5, sfc & 3, 0), 1)
    } else {
        set_int(g, PREFLAG, 1);
        (widths((compress - 500) / 3, (compress - 500) % 3, 0, 0), 2)
    };
    let block = if int(g, BLOCK_TYPE) != 2 {
        0
    } else if int(g, MIXED) != 0 {
        2
    } else {
        1
    };
    let counts = tables.add(LSF_COUNTS + (row * 3 + block) * 4 * 4);
    let mut index = 0;
    for group in 0..4 {
        let width = (slen >> (group * 8) & 255) as u32;
        for _ in 0..int(counts, group) {
            set_int(scale, index, bits.read(width));
            set_int(limit, index, if width > 0 { (1 << width) - 1 } else { -1 });
            index += 1;
        }
    }
    while index < 40 {
        set_int(scale, index, 0);
        set_int(limit, index, 0);
        index += 1;
    }
    compress & 1 != 0
}

/// Huffman decoding, 2.4.2.7 and 2.4.3.4.6, into `raw` in coded order: pairs, then quadruples of
/// ones, until the granule's code ends at bit `end`.
#[inline(always)]
unsafe fn read_spectrum(tables: *const u8, g: *const u8, raw: *mut u8, bits: &mut Bits, end: usize) {
    write_bytes(raw, 0, 576 * 4);
    let big = (int(g, BIG_VALUES) as usize * 2).min(576);
    let regions = [int(g, REGION1) as usize, int(g, REGION2) as usize];
    let mut line = 0;
    while line < big {
        let region = if line < regions[0] { 0 } else if line < regions[1] { 1 } else { 2 };
        let select = int(g, SELECTS + region) as usize;
        let tree = int(tables.add(TREES), select) as usize;
        if tree != 0 {
            let linbits = int(tables.add(LINBITS), select) as u32;
            let symbol = bits.code(tables.add(tree)) as u32;
            let size = int(tables.add(SIZES), select) as u32;
            let first = bits.signed((symbol / size) as i32, linbits);
            set_int(raw, line, first);
            set_int(raw, line + 1, bits.signed((symbol % size) as i32, linbits));
        }
        line += 2;
    }
    let tree = tables.add(int(tables.add(QUAD_TREES), int(g, QUAD_TABLE) as usize) as usize);
    while line < 576 && bits.at < end {
        let quad = bits.code(tree);
        let values =
            [bits.signed(quad >> 3 & 1, 0), bits.signed(quad >> 2 & 1, 0),
                bits.signed(quad >> 1 & 1, 0), bits.signed(quad & 1, 0)];
        // One that runs past the granule's bits is not part of it.
        if bits.at > end {
            break;
        }
        // An odd count of pairs leaves the last quadruple half past line 575.
        for value in values {
            if line < 576 {
                set_int(raw, line, value);
                line += 1;
            }
        }
    }
}

/// Requantization, 2.4.3.4.7, and reordering, 2.4.3.4.8: to frequency lines, a short band's
/// windows interleaved. `nonzero` says of each entry of the plan whether it has a line.
#[inline(always)]
unsafe fn requantize(
    tables: *const u8, g: *const u8, raw: *const u8, lines: *mut u8, scale: *const u8,
    nonzero: *mut u8,
) {
    write_bytes(lines, 0, 576 * 4);
    let (plan, entries) = plan_of(tables, g);
    let shift = if int(g, SCALE_SHIFT) != 0 { 4 } else { 2 };
    let mut line = 0;
    for entry in 0..entries {
        let band = plan.add(entry * 5 * 4);
        let (width, first) = (int(band, 0) as usize, int(band, 1) as usize);
        let (window, index) = (int(band, 2), int(band, 3));
        let mut factor = if index < 0 { 0 } else { int(scale, index as usize) };
        // In quarters of a power of two, which is all a gain can be.
        let mut power = int(g, GLOBAL_GAIN) - 210;
        if window >= 0 {
            power -= 8 * int(g, WINDOW_GAIN + window as usize);
        } else if int(g, PREFLAG) != 0 {
            factor += int(tables.add(PRETAB), int(band, 4) as usize);
        }
        let gain = double(tables.add(GAINS), (power - shift * factor - LEAST_GAIN) as usize);
        let (step, offset) = if window < 0 { (1, 0) } else { (3, window as usize) };
        let mut any = 0;
        for index in 0..width {
            let value = int(raw, line);
            line += 1;
            if value != 0 {
                any = 1;
                let scaled = double(tables.add(POWERS), value.unsigned_abs() as usize) * gain;
                let to = step * (first + index) + offset;
                set_single(lines, to, if value < 0 { -scaled } else { scaled });
            }
        }
        *nonzero.add(entry) = any;
    }
}

/// A granule's plan, five words a band: its width, its first line, its window, its scalefactor
/// and its number, in the order its lines are coded; and how many bands.
#[inline(always)]
unsafe fn plan_of(tables: *const u8, g: *const u8) -> (*const u8, usize) {
    let plan = int(g, PLAN) as usize;
    (tables.add(int(tables.add(PLANS), plan) as usize),
        int(tables.add(PLAN_ENTRIES), plan) as usize)
}

/// Stereo processing, 2.4.3.4.9.2-3: intensity stereo above the right channel's last band with
/// anything in it, by window for short bands, and mid/side below it.
#[inline(always)]
#[allow(clippy::too_many_arguments)]
unsafe fn stereo(
    tables: *const u8, state: *mut u8, g: *const u8, mid_side: bool, intensity: bool, lsf: bool,
    lsf_scale: bool,
) {
    let (left, taken) = (state.add(LINES), state.add(TAKEN));
    let right = left.add(576 * 4);
    write_bytes(taken, 0, 576);
    if intensity {
        let (plan, entries) = plan_of(tables, g);
        // The last entry with a line in it, of long bands and of each window, a byte each, by one
        // more than its number.
        let mut last = 0u32;
        for entry in 0..entries {
            if *state.add(NONZERO + 40 + entry) != 0 {
                let slot = (int(plan, entry * 5 + 2) + 1) * 8;
                last = last & !(255 << slot) | (entry as u32 + 1) << slot;
            }
        }
        // The last band has no scalefactor: it takes the position of the band below where that is
        // intensity coded too, else the centre. A byte each, 255 for none.
        let centre = if lsf { 0 } else { 3u32 };
        let mut previous = centre * 0x0101_0101;
        for entry in 0..entries {
            let band = plan.add(entry * 5 * 4);
            let (width, first) = (int(band, 0) as usize, int(band, 1) as usize);
            let (window, index) = (int(band, 2), int(band, 3));
            let slot = (window + 1) * 8;
            // A mixed block's long part is intensity coded only where its short part has nothing
            // in the right channel.
            let coded = entry as u32 + 1 > last >> slot & 255 && !(window < 0 && last >> 8 != 0);
            let mut position = previous >> slot & 255;
            if index >= 0 {
                let said = int(state.add(SCALE), 40 + index as usize);
                let illegal =
                    said == if lsf { int(state.add(LIMIT), index as usize) } else { 7 };
                position = if illegal { 255 } else { said as u32 };
                let kept = if coded { position } else { centre };
                previous = previous & !(255 << slot) | kept << slot;
            }
            if !coded || position == 255 {
                continue;
            }
            let (to_left, to_right);
            if lsf {
                let powers = tables.add(LSF_INTENSITY + lsf_scale as usize * 17 * 8);
                let power = double(powers, (position as usize + 1) / 2);
                (to_left, to_right) = if position & 1 != 0 { (power, 1.0) } else { (1.0, power) };
            } else {
                to_left = double(tables.add(INTENSITY), position as usize);
                to_right = double(tables.add(INTENSITY), 16 + position as usize);
            }
            let (step, offset) = if window < 0 { (1, 0) } else { (3, window as usize) };
            for index in 0..width {
                let line = step * (first + index) + offset;
                let value = single(left, line);
                set_single(left, line, value * to_left);
                set_single(right, line, value * to_right);
                *taken.add(line) = 1;
            }
        }
    }
    if mid_side {
        for line in 0..576 {
            if *taken.add(line) == 0 {
                let (mid, side) = (single(left, line), single(right, line));
                set_single(left, line, (mid + side) * core::f64::consts::FRAC_1_SQRT_2);
                set_single(right, line, (mid - side) * core::f64::consts::FRAC_1_SQRT_2);
            }
        }
    }
}

/// Alias reduction, the IMDCT, the overlap and frequency inversion, 2.4.3.4.9-10: a channel's lines
/// become 18 samples of each of 32 subbands, in place.
#[inline(always)]
unsafe fn hybrid(tables: *const u8, state: *mut u8, g: *const u8, channel: usize) {
    let lines = state.add(LINES + channel * 576 * 4);
    let overlap = state.add(OVERLAP + channel * 576 * 4);
    let (kind, mixed) = (int(g, BLOCK_TYPE), int(g, MIXED) != 0);
    let boundaries = if kind != 2 { 32 } else if mixed { 2 } else { 0 };
    let (cs, ca) = (tables.add(ALIAS), tables.add(ALIAS + 8 * 8));
    for subband in 1..boundaries {
        for index in 0..8 {
            let (lower, upper) = (subband * 18 - 1 - index, subband * 18 + index);
            let (a, b) = (single(lines, lower), single(lines, upper));
            set_single(lines, lower, a * double(cs, index) - b * double(ca, index));
            set_single(lines, upper, b * double(cs, index) + a * double(ca, index));
        }
    }
    let (input, output, middle) = (state.add(INPUT), state.add(OUTPUT), state.add(SUBBANDS));
    for subband in 0..32 {
        let lines = lines.add(subband * 18 * 4);
        let overlap = overlap.add(subband * 18 * 4);
        let mut any = false;
        for index in 0..18 {
            let value = single(lines, index);
            set_double(input, index, value);
            any |= value != 0.0;
        }
        write_bytes(output, 0, 36 * 8);
        let kind = if mixed && subband < 2 { 0 } else { kind };
        let window = tables.add(WINDOWS + kind as usize * 36 * 8);
        // An IMDCT's first half is odd about its middle and its second half even: the middle half
        // is all there is to compute. A subband with nothing in it gives what overlaps alone.
        if any && kind == 2 {
            for each in 0..3 {
                let output = output.add((6 + 6 * each) * 8);
                rows_times::<3>(tables.add(COS12), 6, 0, input.add(each * 8), 3, 6, middle);
                for index in 3..9 {
                    let sum = double(middle, index - 3);
                    let (mirror, mirrored) = if index < 6 { (5 - index, -sum) } else { (17 - index, sum) };
                    let here = double(output, index) + sum * double(window, index);
                    set_double(output, index, here);
                    let there = double(output, mirror) + mirrored * double(window, mirror);
                    set_double(output, mirror, there);
                }
            }
        } else if any {
            for row in (0..18).step_by(6) {
                rows_times::<3>(tables.add(COS36), 18, row, input, 1, 18, middle);
            }
            for index in 9..27 {
                let sum = double(middle, index - 9);
                let (mirror, mirrored) = if index < 18 { (17 - index, -sum) } else { (53 - index, sum) };
                set_double(output, index, sum * double(window, index));
                set_double(output, mirror, mirrored * double(window, mirror));
            }
        }
        for index in 0..18 {
            let sample = double(output, index) + single(overlap, index);
            set_single(overlap, index, double(output, 18 + index));
            set_single(lines, index, if subband & index & 1 != 0 { -sample } else { sample });
        }
    }
}

/// Polyphase synthesis, Annex A's Figure A.2: a channel's 18 samples of 32 subbands into 576 of
/// its samples, `channels` apart.
#[inline(always)]
unsafe fn synthesize(
    tables: *const u8, state: *mut u8, channel: usize, channels: usize, pcm: *mut i16,
) {
    let lines = state.add(LINES + channel * 576 * 4);
    let synth = state.add(SYNTH + channel * 1024 * 4);
    let (subbands, rows) = (state.add(SUBBANDS), state.add(OUTPUT));
    let mut offset = int(state.add(SYNTH_AT), channel) as usize;
    for time in 0..18 {
        let mut top = 0;
        for subband in 0..32 {
            let sample = single(lines, subband * 18 + time);
            set_double(subbands, subband, sample);
            if sample != 0.0 {
                top = subband + 1;
            }
        }
        offset = offset.wrapping_sub(64) & 1023;
        let made = synth.add(offset * 4);
        // Rows 0 to 16 and 48 to 63 are all there is to compute: N[32 - i] = -N[i] and
        // N[96 - i] = N[i]. Subbands above the last that is not zero add nothing.
        let matrix = tables.add(MATRIX);
        for row in (0..32).step_by(8) {
            rows_times::<4>(matrix, ROWS, row, subbands, 1, top, rows);
        }
        rows_times::<1>(matrix, ROWS, 32, subbands, 1, top, rows);
        for row in 0..33 {
            set_single(made, if row < 17 { row } else { row + 31 }, double(rows, row));
        }
        for row in 17..33 {
            set_single(made, row, -single(made, 32 - row));
        }
        for row in 33..48 {
            set_single(made, row, single(made, 96 - row));
        }
        let window = tables.add(SYNTHESIS) as *const f64;
        for index in (0..32).step_by(8) {
            sums::<4>(
                16,
                |part, n| {
                    // Thirty-two samples in a row never lie round the buffer's end.
                    let from = (offset + 128 * (part >> 1) + (part & 1) * 96) & 1023;
                    let at = index + n * 2;
                    let held = (synth as *const f32).add(from + at) as *const u64;
                    wasm::f64x2_mul(
                        wasm::v128_load(window.add(32 * part + at) as *const wasm::v128),
                        wasm::f64x2_promote_low_f32x4(wasm::v128_load64_zero(held)),
                    )
                },
                |n, sum| unsafe {
                    let to = pcm.add((time * 32 + index + n * 2) * channels + channel);
                    write_unaligned(to, rounded(wasm::f64x2_extract_lane::<0>(sum) * 32768.0));
                    let next = rounded(wasm::f64x2_extract_lane::<1>(sum) * 32768.0);
                    write_unaligned(to.add(channels), next);
                },
            );
        }
    }
    set_int(state.add(SYNTH_AT), channel, offset as i32);
}

/// The nearest whole number a sample holds, a half going up. Held to what a sample holds before it
/// is a whole number: a broken frame's is past any.
#[inline(always)]
fn rounded(value: f64) -> i16 {
    let value = value.clamp(-32769.0, 32768.0);
    let whole = value as i32;
    let floor = whole - (whole as f64 > value) as i32;
    (floor + (value - floor as f64 >= 0.5) as i32).clamp(-32768, 32767) as i16
}

/// A byte of the run's memory, told by its word and its place in it.
#[inline(always)]
fn place(word: u32, byte: u32) -> *mut u8 {
    (word as usize * 4 + byte as usize) as *mut u8
}

/// The whole frame at FRAME, its header too, of `length` bytes, into samples of each channel in
/// turn at byte `pcm_byte` of word `pcm`: 1, or 0 where it cannot be decoded and silence is written. The bytes its main data reaches back
/// to are not held after a seek; its own are kept for the frames after it all the same.
#[no_mangle]
pub unsafe extern "C" fn decode(
    tables: u32, state: u32, length: u32, pcm: u32, pcm_byte: u32,
) -> i32 {
    let (tables, state) = (place(tables, 0) as *const u8, place(state, 0));
    let frame = state.add(FRAME) as *const u8;
    let pcm = place(pcm, pcm_byte) as *mut i16;
    let length = (length as usize).min(FRAME_BYTES);
    let header = Bits { bytes: frame, length, at: 0 }.ahead();
    let version = header >> 19 & 3;
    let lsf = version != 3;
    let rate_index = (header >> 10 & 3) as usize;
    let rate = match version { 3 => 0, 2 => 3, _ => 6 } + rate_index.min(2);
    let (mode, extension) = (header >> 6 & 3, header >> 4 & 3);
    let channels = if mode == 3 { 1 } else { 2 };
    let granules = if lsf { 1 } else { 2 };
    let silence = || unsafe { write_bytes(pcm, 0, granules * 576 * channels) };

    let crc = if header >> 16 & 1 == 0 { 2 } else { 0 };
    let side = state.add(SIDE);
    let mut bits = Bits { bytes: frame, length, at: (4 + crc) * 8 };
    let begin = read_side(tables, side, &mut bits, lsf, channels, rate);
    let main = bits.at >> 3;
    let held = int(state.add(HELD), 0) as usize;
    if main > length || held + length - main > RESERVOIR_BYTES || rate_index == 3 {
        silence();
        return 0;
    }
    let reservoir = state.add(RESERVOIR);
    copy_nonoverlapping(frame.add(main), reservoir.add(held), length - main);
    let end = held + length - main;
    let mut ok = begin <= held;
    let mut bits = Bits { bytes: reservoir, length: end, at: held.wrapping_sub(begin) * 8 };
    let joint = mode == 1;
    let (mid_side, intensity) = (joint && extension & 2 != 0, joint && extension & 1 != 0);
    let mut granule = 0;
    while ok && granule < granules {
        let mut lsf_scale = false;
        for channel in 0..channels {
            let g = side.add((granule * 2 + channel) * GRANULE_WORDS * 4);
            let scale = state.add(SCALE + channel * 40 * 4);
            let start = bits.at;
            if lsf {
                let right = intensity && channel == 1;
                lsf_scale =
                    read_lsf_scale(tables, g, scale, state.add(LIMIT), &mut bits, right);
            } else {
                read_scale(tables, g, scale, &mut bits, granule == 1);
            }
            let to = start + int(g, PART23) as usize;
            if to < bits.at || to > end * 8 {
                ok = false;
                break;
            }
            read_spectrum(tables, g, state.add(RAW), &mut bits, to);
            bits.at = to;
            let lines = state.add(LINES + channel * 576 * 4);
            let nonzero = state.add(NONZERO + channel * 40);
            requantize(tables, g, state.add(RAW), lines, scale, nonzero);
        }
        if !ok {
            break;
        }
        if mid_side || intensity {
            let right = side.add((granule * 2 + 1) * GRANULE_WORDS * 4);
            stereo(tables, state, right, mid_side, intensity, lsf, lsf_scale);
        }
        for channel in 0..channels {
            let g = side.add((granule * 2 + channel) * GRANULE_WORDS * 4);
            hybrid(tables, state, g, channel);
            synthesize(tables, state, channel, channels, pcm.add(granule * 576 * channels));
        }
        granule += 1;
    }
    let kept = end.min(RESERVOIR_REACH);
    copy(reservoir.add(end - kept), reservoir, kept);
    set_int(state.add(HELD), 0, kept as i32);
    if !ok {
        silence();
    }
    ok as i32
}
