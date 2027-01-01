/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Block transfers over the run's bytes. The drawing thread owns the command, both surfaces
//! and the scratch space for the duration of a call. Only a successful draw may write.

#![no_std]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::mem::{offset_of, size_of};
use core::ptr::{copy, read_unaligned, write_unaligned};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

// Expose the offsets of the very fields we read, in words on either build.
macro_rules! record {
    ($name:ident { $($field:ident: $kind:ty),* $(,)? }) => {
        #[repr(C)]
        struct $name { $($field: $kind),* }
        $(record!(@field $name $field);)*
    };
    (@field Call $field:ident) => {
        #[no_mangle]
        pub extern "C" fn $field() -> u32 {
            (offset_of!(Call, $field) / 4) as u32
        }
    };
    (@field Surface $field:ident) => {
        #[no_mangle]
        pub extern "C" fn $field(base: u32) -> u32 {
            base.wrapping_add((offset_of!(Surface, $field) / 4) as u32)
        }
    };
}

record!(Surface {
    id: u32, lo: u32, hi: u32, bytes: u32, ready: u32,
    columns: i32, rows: i32, pitch: u32, bottom_up: u32, format: u32,
    palette_lo: u32, palette_hi: u32, entries: u32, view: u32, matches: u32,
});

record!(Call {
    version: u32, operation: i32, dest: Surface, src: Surface,
    x: i32, y: i32, width: i32, height: i32,
    src_x: i32, src_y: i32, src_width: i32, src_height: i32,
    clipped: u32, left: i32, top: i32, right: i32, bottom: i32,
    rop: u32, mode: u32, constant_alpha: u32, per_pixel: u32, key: u32,
    brush: u32, color: u32, hatch: u32, origin_x: i32, origin_y: i32,
    opaque: u32, background: u32, text: u32, src_background: u32,
});

macro_rules! numbers {
    ($($name:ident = $value:expr),* $(,)?) => {
        $(const $name: i32 = $value;)*
        mod values {
            $(
                #[allow(non_snake_case)]
                #[no_mangle]
                pub extern "C" fn $name() -> i32 { super::$name }
            )*
        }
    }
}

numbers! {
    VERSION = 0x5241_5302, WORDS = (size_of::<Call>() / 4) as i32,
    SURFACE_WORDS = (size_of::<Surface>() / 4) as i32,
    ADDRESS_BYTES = size_of::<usize>() as i32, MATCH_BYTES = (1 + 2 * SLOTS) as i32 * 4,
    MONO_DDB = MONO as i32, RGB_565 = RGB565 as i32,
    // Use the corresponding EMR record numbers.
    BIT_BLT = 76, STRETCH_BLT = 77, ALPHA_BLEND = 114, TRANSPARENT_BLT = 116,
    BAD_RECORD = -1, UNSUPPORTED = -2, NEED_SRC = -3, NEED_DEST = -4, NEED_ROOM = -5,
}

// The per-surface map of exact hits in surface.js clears on a miss after 4096 entries.
const SLOTS: usize = 4096;
const DELETED: u32 = u32::MAX;
const MONO: u32 = 0x101;
const RGB565: u32 = 565;
const BLACK_ON_WHITE: u32 = 1;
const WHITE_ON_BLACK: u32 = 2;
const COLOR_ON_COLOR: u32 = 3;
const HALFTONE: u32 = 4;

fn address(low: u32, high: u32) -> u64 {
    (high as u64) << 32 | low as u64
}

fn valid(at: u64, length: u32) -> bool {
    let end = (wasm::memory_size::<0>() as u64) << 16;
    at > 0 && at.checked_add(length as u64).is_some_and(|past| past <= end)
}

// Both ranges have already been checked against the memory's end.
fn overlap(a: u64, n: u32, b: u64, m: u32) -> bool {
    a < b + m as u64 && b < a + n as u64
}

impl Surface {
    fn start(&self) -> u64 {
        address(self.lo, self.hi)
    }

    fn palette(&self) -> u64 {
        address(self.palette_lo, self.palette_hi)
    }

    fn view_id(&self) -> u32 {
        if self.view == 0 { self.id } else { self.view }
    }

    fn cache(&self) -> u64 {
        self.matches as u64 * 4
    }

    fn depth(&self) -> u32 {
        match self.format {
            MONO => 1,
            RGB565 => 16,
            other => other,
        }
    }

    fn check(&self, command: u64) -> i32 {
        let bits = self.depth();
        if !matches!(bits, 1 | 4 | 8 | 16 | 24 | 32) {
            return UNSUPPORTED;
        }
        if self.columns <= 0 || self.rows <= 0 || self.bottom_up > 1 || self.ready > 1
            || self.pitch as u64 * 8 < self.columns as u64 * bits as u64
            || self.pitch.checked_mul(self.rows as u32).is_none_or(|n| n > self.bytes)
            || !valid(self.start(), self.bytes)
            || overlap(self.start(), self.bytes, command, size_of::<Call>() as u32)
        {
            return BAD_RECORD;
        }
        if self.format <= 8 {
            if self.entries == 0 || self.entries > 1 << bits
                || !valid(self.cache(), MATCH_BYTES as u32)
                || overlap(self.cache(), MATCH_BYTES as u32, command, size_of::<Call>() as u32)
                || !valid(self.palette(), self.entries * 4)
                || overlap(self.palette(), self.entries * 4, command, size_of::<Call>() as u32)
            {
                return BAD_RECORD;
            }
        } else if self.entries != 0 || self.matches != 0 {
            return BAD_RECORD;
        }
        1
    }

    fn hits_palette(&self, at: u64, length: u32) -> bool {
        self.entries != 0 && overlap(at, length, self.palette(), self.entries * 4)
    }

    fn hits_cache(&self, at: u64, length: u32) -> bool {
        self.matches != 0 && overlap(at, length, self.cache(), MATCH_BYTES as u32)
    }

    fn hits_data(&self, at: u64, length: u32) -> bool {
        overlap(at, length, self.start(), self.bytes) || self.hits_palette(at, length)
    }

    fn cache_hits(&self, other: &Self) -> bool {
        self.matches != 0 && other.hits_data(self.cache(), MATCH_BYTES as u32)
    }

    // A row-wise BitBlt can move between views only if each logical row of one is
    // disjoint from all other rows of the other. The gap may include horizontal padding.
    fn shares_rows(&self, other: &Self) -> bool {
        if self.pitch != other.pitch || self.bottom_up != other.bottom_up
            || self.rows != other.rows
        {
            return false;
        }
        let (first, last) = if self.start() <= other.start() {
            (self, other)
        } else {
            (other, self)
        };
        let row_bytes = (last.columns as u64 * last.depth() as u64).div_ceil(8);
        last.start() - first.start() <= first.pitch as u64 - row_bytes
    }

    // Only clipped coordinates reach here. Validation bounds each byte offset by pitch * rows.
    fn row(&self, y: i64) -> usize {
        let line = if self.bottom_up == 0 { y } else { self.rows as i64 - 1 - y };
        self.start() as usize + line as usize * self.pitch as usize
    }

    unsafe fn raw(&self, x: i64, y: i64) -> u32 {
        let base = self.row(y);
        let x = x as usize;
        match self.depth() {
            1 => (*((base + x / 8) as *const u8) >> (7 - (x & 7)) & 1) as u32,
            4 => (*((base + x / 2) as *const u8) >> (4 - (x & 1) * 4) & 15) as u32,
            8 => *((base + x) as *const u8) as u32,
            16 => read_unaligned((base + x * 2) as *const u16) as u32,
            24 => {
                let p = base + x * 3;
                read_unaligned(p as *const u16) as u32 | (*((p + 2) as *const u8) as u32) << 16
            }
            _ => read_unaligned((base + x * 4) as *const u32),
        }
    }

    unsafe fn put(&self, x: i64, y: i64, value: u32) {
        let base = self.row(y);
        let x = x as usize;
        match self.depth() {
            bits @ (1 | 4) => {
                let n: usize = if bits == 1 { 8 } else { 2 };
                let shift = (n - 1 - x % n) * bits as usize;
                let mask = (((1 << bits) - 1) << shift) as u8;
                let p = (base + x / n) as *mut u8;
                *p = (*p & !mask) | ((value << shift) as u8 & mask);
            }
            8 => *((base + x) as *mut u8) = value as u8,
            16 => write_unaligned((base + x * 2) as *mut u16, value as u16),
            24 => {
                let p = base + x * 3;
                write_unaligned(p as *mut u16, value as u16);
                *((p + 2) as *mut u8) = (value >> 16) as u8;
            }
            _ => write_unaligned((base + x * 4) as *mut u32, value),
        }
    }

    unsafe fn pixel(&self, word: u32) -> u32 {
        match self.format {
            MONO => word * 0xffffff,
            1 | 4 | 8 => {
                if word < self.entries {
                    read_unaligned((self.palette() as usize + word as usize * 4) as *const u32)
                } else {
                    0
                }
            }
            16 | RGB565 => {
                let green = if self.format == RGB565 { 6 } else { 5 };
                expand(word >> (5 + green), 5) << 16 | expand(word >> 5, green) << 8
                    | expand(word, 5)
            }
            _ => word,
        }
    }

    // Each slot holds the full requested pixel and index + 1. Probe past deleted keys.
    // A cached exact match wins ties only while its entry still holds that pixel.
    unsafe fn index(&self, pixel: u32) -> u32 {
        let count = self.cache() as *mut u32;
        let slots = count.add(1);
        let home = (pixel.wrapping_mul(0x9e37_79b1) >> 20) as usize;
        let mut free = SLOTS;
        let mut known = false;
        for step in 0..SLOTS {
            let at = (home + step) & (SLOTS - 1);
            let slot = slots.add(at * 2);
            let code = *slot.add(1);
            if code == 0 || code == DELETED {
                free = free.min(at);
                if code == 0 {
                    break;
                }
            } else if *slot == pixel {
                if code <= self.entries && self.pixel(code - 1) == pixel {
                    return code - 1;
                }
                known = true;
                free = at;
                break;
            }
        }

        let mut best = 0;
        let mut score = i32::MAX;
        for i in 0..self.entries {
            let d = distance(pixel, self.pixel(i));
            if d < score {
                score = d;
                best = i;
                if d == 0 {
                    break;
                }
            }
        }
        if *count >= SLOTS as u32 || free == SLOTS {
            core::ptr::write_bytes(count, 0, MATCH_BYTES as usize / 4);
            free = home;
            known = false;
        }
        let slot = slots.add(free * 2);
        if score == 0 {
            *slot = pixel;
            *slot.add(1) = best + 1;
            *count += (!known) as u32;
        } else if known {
            *slot.add(1) = DELETED;
            *count = (*count).saturating_sub(1);
        }
        best
    }

    unsafe fn pack(&self, pixel: u32) -> u32 {
        match self.format {
            MONO => (distance(pixel, 0) > distance(pixel, 0xffffff)) as u32,
            1 | 4 | 8 => self.index(pixel),
            16 => ((pixel >> 9) & 0x7c00) | ((pixel >> 6) & 0x3e0) | ((pixel >> 3) & 31),
            RGB565 => ((pixel >> 8) & 0xf800) | ((pixel >> 5) & 0x7e0) | ((pixel >> 3) & 31),
            24 => pixel & 0xffffff,
            _ => pixel,
        }
    }

    unsafe fn same_words(&self, other: &Self) -> bool {
        self.format == other.format && self.entries == other.entries
            && (self.palette() == other.palette()
                || (0..self.entries).all(|i| self.pixel(i) == other.pixel(i)))
    }
}

fn expand(value: u32, bits: u32) -> u32 {
    let v = value & ((1 << bits) - 1);
    (v << (8 - bits)) | (v >> (2 * bits - 8))
}

fn distance(a: u32, b: u32) -> i32 {
    let square = |shift: u32| {
        let d = ((a >> shift) & 255) as i32 - ((b >> shift) & 255) as i32;
        d * d
    };
    square(0) + square(8) + square(16)
}

fn color_ref(value: u32) -> u32 {
    (value & 255) << 16 | (value & 0xff00) | (value >> 16 & 255)
}

fn five_bits(pixel: u32) -> u32 {
    (pixel & 0xf8f8f8) | 0x040404
}

// Choose a bit for each plane using (pattern, source, destination) as its table index.
fn ternary(table: u32, p: u32, s: u32, d: u32) -> u32 {
    let pair = |i: u32| {
        let zero = 0u32.wrapping_sub((table >> i) & 1);
        let one = 0u32.wrapping_sub((table >> (i + 1)) & 1);
        (zero & !d) | (one & d)
    };
    let half = |i| (pair(i) & !s) | (pair(i + 2) & s);
    (half(0) & !p) | (half(4) & p)
}

fn blend(s: u32, d: u32, constant: u32, per_pixel: bool) -> u32 {
    let scaled = |v, a| (v * a + 127u32) / 255;
    let alpha = if per_pixel { scaled(s >> 24, constant) } else { constant };
    let mut result = 0;
    for i in 0..4 {
        let shift = i * 8;
        let a = (s >> shift) & 255;
        let b = (d >> shift) & 255;
        let channel = if per_pixel {
            (scaled(a, constant) + scaled(b, 255 - alpha)).min(255)
        } else {
            (a * constant + b * (255 - constant) + 127) / 255
        };
        result |= channel << shift;
    }
    result
}

// An axis keeps the original mapping when either end is clipped. Signed i32 origins plus
// extents fit i64, and the product in a sample is at most 2^62.
#[derive(Clone, Copy)]
struct Axis {
    from: i64,
    to: i64,
    first: i64,
    past: i64,
    dest_start: i64,
    src_start: i64,
    extent: i64,
    source_extent: i64,
    mirrored: bool,
}

impl Axis {
    #[inline(always)]
    fn new(pos: i32, size: i32, origin: i32, span: i32, limit: i32, bound: i32) -> Self {
        let start = pos as i64 + (size as i64).min(0);
        let source = origin as i64 + (span as i64).min(0);
        let extent = (size as i64).abs();
        let source_extent = (span as i64).abs();
        Self {
            from: start.max(0),
            to: (start + extent).min(limit as i64),
            first: source.max(0),
            past: (source + source_extent).min(bound as i64),
            dest_start: start,
            src_start: source,
            extent,
            source_extent,
            mirrored: (size < 0) != (span < 0),
        }
    }

    #[inline(always)]
    fn clip(&mut self, low: i64, high: i64) {
        self.from = self.from.max(low);
        self.to = self.to.min(high);
    }

    #[inline(always)]
    fn sample(self, at: i64) -> (i64, i64) {
        let offset = at - self.dest_start;
        let i = if self.mirrored { self.extent - 1 - offset } else { offset };
        // Match the reference's Number rounding even past 53 significant bits.
        let edge = |k: i64| {
            self.src_start + ((k * self.source_extent) as f64 / self.extent as f64) as i64
        };
        let low = edge(i);
        (low.max(self.first), edge(i + 1).max(low + 1).min(self.past))
    }
}

// An overlap with no safe traversal uses only the visible source box, as native words.
// A packed index and the unused high bit of a 555 word both survive.
#[derive(Clone, Copy)]
struct Source<'a> {
    surface: &'a Surface,
    saved: usize,
    left: i64,
    top: i64,
    width: i64,
}

impl Source<'_> {
    #[inline(always)]
    fn offset(self, x: i64, y: i64) -> usize {
        self.saved + (((y - self.top) * self.width + x - self.left) as usize) * 4
    }

    #[inline(always)]
    unsafe fn raw(self, x: i64, y: i64) -> u32 {
        if self.saved == 0 {
            self.surface.raw(x, y)
        } else {
            *(self.offset(x, y) as *const u32)
        }
    }

    #[inline(always)]
    unsafe fn pixel(self, i: i64, j: i64) -> u32 {
        self.surface.pixel(self.raw(i, j))
    }

    #[inline(always)]
    unsafe fn fold(self, l: i64, t: i64, r: i64, b: i64, mode: u32) -> u32 {
        if mode == COLOR_ON_COLOR {
            return self.pixel(l, t);
        }
        if mode == HALFTONE {
            let (mut red, mut green, mut blue) = (0u64, 0u64, 0u64);
            for j in t..b {
                for i in l..r {
                    let p = self.pixel(i, j);
                    red += (p >> 16 & 255) as u64;
                    green += (p >> 8 & 255) as u64;
                    blue += (p & 255) as u64;
                }
            }
            // Even a one-bit surface holds at most 8 * u32::MAX pixels.
            let count = ((r - l) * (b - t)) as u64;
            if count == 0 {
                wasm::unreachable();
            }
            let mean = |sum| ((sum + count / 2) / count) as u32;
            return mean(red) << 16 | mean(green) << 8 | mean(blue);
        }
        let dark = mode == BLACK_ON_WHITE;
        let mut result = if dark { u32::MAX } else { 0 };
        for j in t..b {
            for i in l..r {
                let p = self.pixel(i, j);
                result = if dark { result & p } else { result | p };
            }
        }
        result
    }
}

// The 4x4 ranks of brush.js are two successive quadrants, most significant pair first.
fn dither(pixel: u32, x: u32, y: u32) -> u32 {
    let pair = |i: u32| (((x ^ y) >> i & 1) << 1) | (y >> i & 1);
    let threshold = (pair(0) << 4) | (pair(1) << 2) | pair(2);
    let light = (pixel >> 16) * 77 + (pixel >> 8 & 255) * 151 + (pixel & 255) * 28;
    ((light + 256) >> 10 > threshold) as u32
}

impl Call {
    #[inline(always)]
    unsafe fn pattern(&self, x: i64, y: i64, solid: &mut Option<u32>) -> Option<u32> {
        let col = ((x - self.origin_x as i64) & 7) as u32;
        let row = ((y - self.origin_y as i64) & 7) as u32;
        if self.brush == 1 {
            return None;
        }
        if self.brush == 2 {
            let line = match self.hatch {
                0 => row == 3,
                1 => col == 4,
                2 => col == row,
                3 => col + row == 7,
                4 => row == 3 || col == 4,
                _ => col == row || col + row == 7,
            };
            if !line {
                return (self.opaque != 0).then(|| self.dest.pack(color_ref(self.background)));
            }
        } else if self.dest.format == MONO {
            return Some(dither(color_ref(self.color), col, row));
        }
        // A transparent gap must not seed a preferred index for a later palette update.
        if solid.is_none() {
            *solid = Some(self.dest.pack(color_ref(self.color)));
        }
        *solid
    }

    fn converted(&self, pixel: u32, background: u32) -> u32 {
        if self.src.format == MONO && self.dest.format != MONO {
            color_ref(if pixel & 0xffffff == 0 { self.text } else { self.background })
        } else if self.src.format != MONO && self.dest.format == MONO {
            if pixel == background { 0xffffff } else { 0 }
        } else {
            pixel
        }
    }

    unsafe fn source_word(&self, pixel: u32) -> u32 {
        let cut = self.dest.format == 8 && self.src.depth() > 8;
        self.dest.pack(if cut { five_bits(pixel) } else { pixel })
    }

    #[inline(always)]
    unsafe fn transfer(&self, horizontal: Axis, vertical: Axis, source: Source, bit: bool,
        backward: bool, use_src: bool, use_pattern: bool, table: u32)
    {
        let dst = &self.dest;
        let src = &self.src;
        let shift_x = self.src_x as i64 - self.x as i64;
        let shift_y = self.src_y as i64 - self.y as i64;
        let same = bit && use_src && src.same_words(dst);
        let mut solid = None;
        let mono = use_src && dst.format == MONO && src.format != MONO;
        let match_word = if mono { src.pack(color_ref(self.src_background)) } else { 0 };
        let background = if mono { src.pixel(match_word) } else { 0 };
        let mode = if self.operation == STRETCH_BLT { self.mode } else { COLOR_ON_COLOR };
        for j in vertical.from..vertical.to {
            let y = if backward && shift_y < 0 { vertical.to - 1 - (j - vertical.from) } else { j };
            let (t, b) = if bit { (y + shift_y, y + shift_y + 1) } else { vertical.sample(y) };
            if t >= b {
                continue;
            }
            // An unconverted byte-aligned copy is one memory.copy per row, including self moves.
            if same && table == 0xcc && src.depth() >= 8 && source.saved == 0 {
                let size = (src.depth() / 8) as usize;
                let to = dst.row(y) + horizontal.from as usize * size;
                let from = src.row(t) + (horizontal.from + shift_x) as usize * size;
                copy(from as *const u8, to as *mut u8,
                    (horizontal.to - horizontal.from) as usize * size);
                continue;
            }
            for i in horizontal.from..horizontal.to {
                let x = if backward && shift_x < 0 {
                    horizontal.to - 1 - (i - horizontal.from)
                } else {
                    i
                };
                let (l, r) = if bit {
                    (x + shift_x, x + shift_x + 1)
                } else {
                    horizontal.sample(x)
                };
                if l >= r {
                    continue;
                }
                let p = if use_pattern {
                    let Some(word) = self.pattern(x, y, &mut solid) else { continue };
                    word
                } else {
                    0
                };
                let d = dst.raw(x, y);
                let out = if bit {
                    let s = if !use_src {
                        0
                    } else {
                        let word = source.raw(l, t);
                        if same {
                            word
                        } else if mono {
                            (word == match_word) as u32
                        } else {
                            self.source_word(self.converted(src.pixel(word), background))
                        }
                    };
                    ternary(table, p, s, d)
                } else if !use_src {
                    ternary(table, p, 0, d)
                } else {
                    let read = source.fold(l, t, r, b, mode);
                    let shown = self.converted(read, background);
                    if self.operation == ALPHA_BLEND {
                        let spare = if src.depth() < 32 { 0xff000000 } else { 0 };
                        let mixed = blend(shown | spare, dst.pixel(d), self.constant_alpha & 255,
                            self.per_pixel != 0);
                        dst.pack(if matches!(dst.format, 4 | 8) { five_bits(mixed) } else { mixed })
                    } else if self.operation == TRANSPARENT_BLT {
                        if (read ^ self.key) & 0xffffff == 0 {
                            continue;
                        }
                        dst.pack(shown)
                    } else {
                        ternary(table, p, self.source_word(shown), d)
                    }
                };
                dst.put(x, y, out);
            }
        }
    }

    unsafe fn execute(&self, command: u64, room: u64, capacity: u32, measure: bool) -> i32 {
        if self.version != VERSION as u32 || self.clipped > 1 {
            return BAD_RECORD;
        }
        let bit_blt = self.operation == BIT_BLT;
        let stretch = self.operation == STRETCH_BLT;
        let boolean = bit_blt || stretch;
        if !boolean && !matches!(self.operation, ALPHA_BLEND | TRANSPARENT_BLT)
            || stretch && !matches!(self.mode, BLACK_ON_WHITE | WHITE_ON_BLACK
                | COLOR_ON_COLOR | HALFTONE)
            || self.operation == ALPHA_BLEND && self.per_pixel > 1
        {
            return UNSUPPORTED;
        }

        let table = self.rop >> 16 & 255;
        let use_pattern = boolean && table & 15 != table >> 4;
        let use_src = !boolean || (table ^ (table >> 2)) & 0x33 != 0;
        if use_pattern && (self.brush > 2 || self.brush == 2 && self.hatch > 5) {
            return UNSUPPORTED;
        }
        let dst = &self.dest;
        let src = &self.src;
        let present = src.id != 0;
        if dst.id == 0 || !present && (!bit_blt || use_src)
            || bit_blt && (self.width < 0 || self.height < 0)
        {
            return 0;
        }
        let ok = dst.check(command);
        if ok < 0 {
            return ok;
        }
        if present {
            let ok = src.check(command);
            if ok < 0 {
                return ok;
            }
        }
        if dst.hits_palette(dst.start(), dst.bytes) || dst.cache_hits(dst)
            || present && (src.hits_palette(dst.start(), dst.bytes)
                || src.cache_hits(src) || src.cache_hits(dst) || dst.cache_hits(src)
                || src.matches != 0 && dst.hits_cache(src.cache(), MATCH_BYTES as u32)
                    && (src.matches != dst.matches || src.id != dst.id))
            || !measure && capacity > 0 && (capacity > i32::MAX as u32
                || !valid(room, capacity)
                || overlap(room, capacity, command, size_of::<Call>() as u32)
                || dst.hits_data(room, capacity) || dst.hits_cache(room, capacity)
                || present && (src.hits_data(room, capacity) || src.hits_cache(room, capacity)))
        {
            return BAD_RECORD;
        }

        let nothing = if measure { 0 } else { 1 };
        let sw = if bit_blt { self.width } else { self.src_width };
        let sh = if bit_blt { self.height } else { self.src_height };
        if self.width == 0 || self.height == 0 || sw == 0 || sh == 0 {
            return nothing;
        }
        let same_view = present && src.view_id() == dst.view_id();
        let alias = present && overlap(dst.start(), dst.bytes, src.start(), src.bytes);
        let mut h = Axis::new(self.x, self.width, self.src_x, sw, dst.columns, src.columns);
        let mut v = Axis::new(self.y, self.height, self.src_y, sh, dst.rows, src.rows);
        if self.clipped != 0 {
            h.clip(self.left as i64, self.right as i64);
            v.clip(self.top as i64, self.bottom as i64);
        }

        // stretchBlt's equal-size pixel path uses BitBlt's raw words. It checks the source
        // before the destination clip, unlike the path that folds rows into aligned words.
        let aligned = dst.format == 32 && (dst.lo | dst.pitch) & 3 == 0;
        let converts = (dst.format == MONO) != (src.format == MONO);
        let direct = stretch && self.width == sw && self.height == sh && sw > 0 && sh > 0
            && self.mode != HALFTONE && (!aligned || same_view || converts || use_pattern);
        let missed = h.first >= h.past || v.first >= v.past;
        if direct && missed {
            return 0;
        }
        let bit = bit_blt || direct;
        if bit && present {
            let dx = self.x as i64 - self.src_x as i64;
            let dy = self.y as i64 - self.src_y as i64;
            h.clip(h.first + dx, h.past + dx);
            v.clip(v.first + dy, v.past + dy);
        }
        if h.from >= h.to || v.from >= v.to {
            return nothing;
        }
        if !bit && missed {
            return 0;
        }
        if boolean && table == 0xaa || use_pattern && self.brush == 1 {
            return nothing;
        }

        // Distinct views can feed newly written pixels back into a later read in blit.js.
        // Never repeat such a write or silently substitute snapshot semantics for it.
        if alias && use_src && (!same_view || bit && !src.shares_rows(dst)) {
            return UNSUPPORTED;
        }
        let movable = alias && bit && src.start() == dst.start() && src.depth() == dst.depth();
        let save = alias && !movable && use_src;
        let required = if save {
            let count = (h.past - h.first) * (v.past - v.first);
            if count > i32::MAX as i64 / 4 {
                return UNSUPPORTED;
            }
            count as u32 * 4
        } else {
            0
        };
        if measure {
            return required as i32;
        }
        if use_src && src.ready == 0 {
            return NEED_SRC;
        }
        if dst.ready == 0 {
            return NEED_DEST;
        }
        if capacity < required {
            return NEED_ROOM;
        }

        let source = Source {
            surface: src,
            saved: if save { room as usize } else { 0 },
            left: h.first,
            top: v.first,
            width: h.past - h.first,
        };
        if save {
            for j in v.first..v.past {
                for i in h.first..h.past {
                    *(source.offset(i, j) as *mut u32) = src.raw(i, j);
                }
            }
        }
        self.transfer(h, v, source, bit, movable, use_src, use_pattern, table);
        1
    }
}

unsafe fn run(word: u32, scratch: u32, bytes: u32, measure: bool) -> i32 {
    let at = word as u64 * 4;
    if !valid(at, size_of::<Call>() as u32) {
        return BAD_RECORD;
    }
    let call = &*(at as *const Call);
    call.execute(at, scratch as u64 * 4, bytes, measure)
}

#[no_mangle]
pub unsafe extern "C" fn draw(word: u32, scratch: u32, bytes: u32) -> i32 {
    run(word, scratch, bytes, false)
}

#[no_mangle]
pub unsafe extern "C" fn room_bytes(word: u32) -> i32 {
    run(word, 0, 0, true)
}
