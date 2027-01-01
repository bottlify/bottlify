/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Blits and DIB transfers over the run's bytes. The drawing thread owns the command, surfaces
//! and the scratch space for the duration of a call. Only a successful draw may write.

#![no_std]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::mem::{offset_of, size_of};
use core::ptr::{copy, read_unaligned, write_bytes, write_unaligned};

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
    (@field Dib $field:ident) => {
        #[no_mangle]
        pub extern "C" fn $field(base: u32) -> u32 {
            let offset = offset_of!(Call, rop) + offset_of!(Dib, $field);
            base.wrapping_add((offset / 4) as u32)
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

// DIB commands use the blit command's brush and ROP space. Both surfaces stay in place.
record!(Dib {
    compression: i32, red_mask: u32, green_mask: u32, blue_mask: u32,
    bits_offset: u32, start_scan: u32, scan_lines: u32, no_alpha: u32,
    surface_masked: u32, surface_red: u32, surface_green: u32, surface_blue: u32,
});
const _: () = assert!(offset_of!(Call, rop) + size_of::<Dib>() <= size_of::<Call>());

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
    MONO_DDB = MONO as i32, RGB_565 = RGB565 as i32, DECODED = 0x10000,
    // Use EMR record numbers for device commands.
    BIT_BLT = 76, STRETCH_BLT = 77, ALPHA_BLEND = 114, TRANSPARENT_BLT = 116,
    SET_DIBITS_TO_DEVICE = 80, DECODE_DIB = 0x200, ENCODE_DIB = 0x201,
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
const BI_RGB: i32 = 0;
const BI_RLE8: i32 = 1;
const BI_RLE4: i32 = 2;
const BI_BITFIELDS: i32 = 3;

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

    // A decoded surface has ordinary 32-bit words. Its original depth only affects
    // the colour lookup when a blit goes to an eight-bit palette.
    fn storage(&self) -> u32 {
        match self.format.wrapping_sub(DECODED as u32) {
            1 | 4 | 8 | 16 | 24 => 32,
            _ => self.format,
        }
    }

    fn picture_depth(&self) -> u32 {
        if self.format != self.storage() { self.format - DECODED as u32 } else { self.depth() }
    }

    fn depth(&self) -> u32 {
        match self.storage() {
            MONO => 1,
            RGB565 => 16,
            other => other,
        }
    }

    fn storage_valid(&self, command: u64) -> bool {
        let size = size_of::<Call>() as u32;
        self.ready <= 1 && valid(self.start(), self.bytes)
            && !overlap(self.start(), self.bytes, command, size)
            && (self.entries == 0 || self.entries <= 256
                && valid(self.palette(), self.entries * 4) && !self.hits_palette(command, size))
            && (self.matches == 0 || valid(self.cache(), MATCH_BYTES as u32)
                && !self.hits_cache(command, size))
    }

    fn check(&self, command: u64, read_only: bool) -> i32 {
        let bits = self.depth();
        if !matches!(bits, 1 | 4 | 8 | 16 | 24 | 32) {
            return UNSUPPORTED;
        }
        if self.columns <= 0 || self.rows <= 0 || self.bottom_up > 1
            || self.pitch as u64 * 8 < self.columns as u64 * bits as u64
            || self.pitch.checked_mul(self.rows as u32).is_none_or(|n| n > self.bytes)
            || !self.storage_valid(command)
        {
            return BAD_RECORD;
        }
        if self.format <= 8 {
            if self.entries > 1 << bits || !read_only && (self.entries == 0 || self.matches == 0) {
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
        self.raw_at(self.row(y), x as usize)
    }

    unsafe fn raw_at(&self, base: usize, x: usize) -> u32 {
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
        self.put_at(self.row(y), x as usize, value)
    }

    unsafe fn put_at(&self, base: usize, x: usize, value: u32) {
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

    // The first entry wins equal RGB distances. DIB export always starts a fresh search.
    #[inline(always)]
    unsafe fn nearest(&self, pixel: u32) -> (u32, bool) {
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
        (best, score == 0)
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

        let (best, exact) = self.nearest(pixel);
        if *count >= SLOTS as u32 || free == SLOTS {
            write_bytes(count, 0, MATCH_BYTES as usize / 4);
            free = home;
            known = false;
        }
        let slot = slots.add(free * 2);
        if exact {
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
        self.storage() == other.storage() && self.entries == other.entries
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
        let cut = self.dest.format == 8 && self.src.picture_depth() > 8;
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

    fn conflict(&self, command: u64, room: u64, capacity: u32, present: bool) -> bool {
        let dst = &self.dest;
        let src = &self.src;
        dst.hits_palette(dst.start(), dst.bytes) || dst.cache_hits(dst)
            || present && (src.hits_palette(dst.start(), dst.bytes)
                || src.cache_hits(src) || src.cache_hits(dst) || dst.cache_hits(src)
                || src.matches != 0 && dst.hits_cache(src.cache(), MATCH_BYTES as u32)
                    && (src.matches != dst.matches || src.id != dst.id))
            || capacity > 0 && (capacity > i32::MAX as u32
                || !valid(room, capacity)
                || overlap(room, capacity, command, size_of::<Call>() as u32)
                || dst.hits_data(room, capacity) || dst.hits_cache(room, capacity)
                || present && (src.hits_data(room, capacity) || src.hits_cache(room, capacity)))
    }

    unsafe fn execute(&mut self, command: u64, room: u64, capacity: u32, measure: bool) -> i32 {
        if self.version != VERSION as u32 || self.clipped > 1 {
            return BAD_RECORD;
        }
        if matches!(self.operation, DECODE_DIB | ENCODE_DIB | SET_DIBITS_TO_DEVICE) {
            let at = core::ptr::from_ref(self).byte_add(offset_of!(Call, rop));
            let dib = &*at.cast::<Dib>();
            let result = dib.execute(self, command, room, capacity, measure);
            if !measure && result == 1 && self.operation == DECODE_DIB {
                // decodeRle returns a plain surface. Only decodeDib adds the source depth.
                let plain = matches!(dib.compression, BI_RLE4 | BI_RLE8) || self.src.format == 32;
                self.dest.format = if plain { 32 } else { DECODED as u32 + self.src.format };
            }
            return result;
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
        let ok = dst.check(command, false);
        if ok < 0 {
            return ok;
        }
        if present {
            let ok = src.check(command, false);
            if ok < 0 {
                return ok;
            }
        }
        if self.conflict(command, room, capacity, present) {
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
        let aligned = dst.storage() == 32 && (dst.lo | dst.pitch) & 3 == 0;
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
    let call = &mut *(at as *mut Call);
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

// channels.js counts the first run of set bits, then repeats a narrow field to fill a byte.
#[derive(Clone, Copy)]
struct Channel {
    mask: u32,
    shift: u32,
    bits: u32,
}

impl Channel {
    #[inline(always)]
    fn new(mask: u32) -> Self {
        let shift = mask.trailing_zeros();
        Self { mask, shift, bits: mask.wrapping_shr(shift).trailing_ones() }
    }

    #[inline(always)]
    fn widen(self, word: u32) -> u32 {
        if self.bits == 0 {
            return 0;
        }
        let field = (word & self.mask) >> self.shift;
        let mut wide = field;
        let mut filled = self.bits;
        while filled < 8 {
            wide = (wide << self.bits) | field;
            filled += self.bits;
        }
        (wide >> (filled - 8)) & 255
    }

    #[inline(always)]
    fn narrow(self, byte: u32) -> u32 {
        if self.bits == 0 {
            return 0;
        }
        let field = if self.bits < 8 { byte >> (8 - self.bits) } else { byte << (self.bits - 8) };
        (field << self.shift) & self.mask
    }
}

#[derive(Clone, Copy)]
struct Channels(Channel, Channel, Channel);

impl Channels {
    #[inline(always)]
    fn unpack(self, word: u32) -> u32 {
        self.0.widen(word) << 16 | self.1.widen(word) << 8 | self.2.widen(word)
    }

    #[inline(always)]
    fn pack(self, pixel: u32) -> u32 {
        self.0.narrow(pixel >> 16 & 255) | self.1.narrow(pixel >> 8 & 255)
            | self.2.narrow(pixel & 255)
    }
}

impl Dib {
    // Strides locate the last row touched. Only its last addressed byte must be resident.
    fn extent(&self, pitch: u32, past: u32, right: u32, depth: u32) -> u64 {
        self.bits_offset as u64 + (past - 1) as u64 * pitch as u64
            + (right as u64 * depth as u64).div_ceil(8)
    }

    #[inline(always)]
    fn preflight(call: &Call, extent: u64, scratch: u64, capacity: u32, measure: bool)
        -> Option<i32>
    {
        let encode = call.operation == ENCODE_DIB;
        if extent > u32::MAX as u64 {
            Some(BAD_RECORD)
        } else if scratch > i32::MAX as u64 {
            Some(UNSUPPORTED)
        } else if measure {
            Some(scratch as i32)
        } else if call.src.ready == 0 || !encode && extent > call.src.bytes as u64 {
            Some(NEED_SRC)
        } else if call.dest.ready == 0 || encode && extent > call.dest.bytes as u64 {
            Some(NEED_DEST)
        } else if scratch > capacity as u64 {
            Some(NEED_ROOM)
        } else {
            None
        }
    }

    #[inline(always)]
    fn channels(&self) -> Channels {
        Channels(Channel::new(self.red_mask), Channel::new(self.green_mask),
            Channel::new(self.blue_mask))
    }

    #[inline(always)]
    fn surface_channels(&self) -> Channels {
        Channels(Channel::new(self.surface_red), Channel::new(self.surface_green),
            Channel::new(self.surface_blue))
    }

    unsafe fn execute(&self, call: &Call, command: u64, room: u64, capacity: u32,
        measure: bool) -> i32
    {
        let encode = call.operation == ENCODE_DIB;
        let set = call.operation == SET_DIBITS_TO_DEVICE;
        let (image, surface) = if encode { (&call.dest, &call.src) } else {
            (&call.src, &call.dest)
        };
        let depth = image.format;
        let rle = matches!((self.compression, depth), (BI_RLE4, 4) | (BI_RLE8, 8))
            && image.rows > 0;
        // A nonconvertible header is a defined failure in dib.js, as is exporting RLE.
        if image.columns <= 0 || image.rows == 0 || !matches!(depth, 1 | 4 | 8 | 16 | 24 | 32)
            || !(self.compression == BI_RGB || self.compression == BI_BITFIELDS
                && matches!(depth, 16 | 32) || rle)
            || encode && (rle || depth <= 8 && image.entries == 0)
        {
            return 0;
        }
        if image.rows == i32::MIN || image.id == 0 || surface.id == 0
            || image.bottom_up != 0 || image.matches != 0 || !image.storage_valid(command)
            || self.no_alpha > 1 || self.surface_masked > 1
            || self.surface_masked != 0 && !matches!(surface.format, 16 | 32)
        {
            return BAD_RECORD;
        }
        let height = image.rows.unsigned_abs();
        let ok = surface.check(command, encode);
        if ok < 0 {
            return ok;
        }
        if call.operation == DECODE_DIB && (surface.storage() != 32 || self.surface_masked != 0
            || surface.columns < image.columns || (surface.rows as u32) < height)
            || call.conflict(command, room, capacity, true)
            || overlap(image.start(), image.bytes, surface.start(), surface.bytes)
            || call.dest.hits_palette(call.src.start(), call.src.bytes)
            || call.src.hits_palette(call.src.start(), call.src.bytes)
        {
            return BAD_RECORD;
        }
        if encode && call.clipped != 0 || set && self.scan_lines > i32::MAX as u32 {
            return UNSUPPORTED;
        }

        // SetDIBitsToDevice counts the supplied rows from the bottom in both orders.
        let lines = if set { self.scan_lines } else {
            self.scan_lines.min(height.saturating_sub(self.start_scan))
        };
        let row_bits = image.columns as u64 * depth as u64;
        if !rle && row_bits + 31 > u32::MAX as u64 {
            return BAD_RECORD;
        }
        let pitch = if rle { 0 } else { row_bits.div_ceil(32) as u32 * 4 };
        if image.pitch != 0 && image.pitch != pitch {
            return BAD_RECORD;
        }
        if !encode {
            return self.decode(call, pitch, lines, rle, room, capacity, measure);
        }
        let width = image.columns.min(surface.columns) as u32;
        // A shorter export source can skip either end of the buffer. Keep the row indices.
        let rows = surface.rows as u32;
        let first = if image.rows > 0 {
            height.saturating_sub(rows).saturating_sub(self.start_scan)
        } else {
            0
        };
        let past = if image.rows < 0 { lines.min(rows.saturating_sub(self.start_scan)) } else {
            lines
        };
        let slots = if depth <= 8 && first < past {
            width.saturating_mul(lines).clamp(2, 4093)
        } else {
            0
        };
        let end = if first < past { self.extent(pitch, past, width, depth) } else { 0 };
        if let Some(result) = Self::preflight(call, end, slots as u64 * 4, capacity, measure) {
            return result;
        }
        self.encode(surface, image, pitch, first, past, width, room as *mut u32, slots)
    }

    // Only the low 24 bits participate in a palette lookup. The top byte holds the index.
    unsafe fn encode(&self, src: &Surface, image: &Surface, pitch: u32, first: u32, past: u32,
        width: u32, cache: *mut u32, slots: u32) -> i32
    {
        let channels = self.channels();
        let source = self.surface_channels();
        let whole = image.format == 32 && self.compression == BI_RGB
            && src.storage() == 32 && self.no_alpha == 0 && self.surface_masked == 0;
        if slots != 0 {
            write_bytes(cache, 0, slots as usize);
            *cache = 1; // An empty slot must miss on black too.
        }
        for i in first..past {
            let scan = self.start_scan + i;
            let y = if image.rows < 0 { scan } else { image.rows as u32 - 1 - scan };
            let offset = self.bits_offset + i * pitch;
            let row = image.start() as usize + offset as usize;
            let from = src.row(y as i64);
            if whole {
                copy(from as *const u8, row as *mut u8, width as usize * 4);
                continue;
            }
            if image.format < 8 {
                // Uint8Array.fill stops at the buffer's end, even in the final row's padding.
                write_bytes(row as *mut u8, 0, pitch.min(image.bytes - offset) as usize);
            }
            for x in 0..width as usize {
                let raw = src.raw_at(from, x);
                let pixel = if self.surface_masked != 0 { source.unpack(raw) } else {
                    src.pixel(raw)
                };
                let word = if slots != 0 {
                    let rgb = pixel & 0xffffff;
                    let slot = cache.add((rgb % slots) as usize);
                    if *slot & 0xffffff != rgb {
                        *slot = image.nearest(rgb).0 << 24 | rgb;
                    }
                    *slot >> 24
                } else if self.compression == BI_BITFIELDS {
                    channels.pack(pixel)
                } else {
                    image.pack(pixel & 0xffffff)
                };
                image.put_at(row, x, word);
            }
        }
        past.saturating_sub(first) as i32
    }

    unsafe fn decode(&self, call: &Call, pitch: u32, lines: u32, rle: bool,
        room: u64, capacity: u32, measure: bool) -> i32
    {
        let image = &call.src;
        let dst = &call.dest;
        let set = call.operation == SET_DIBITS_TO_DEVICE;
        let height = (image.rows as i64).abs();
        let first = self.start_scan as i64;
        let count = lines as i64;
        let answer = if !set {
            1
        } else if lines == 0 {
            0
        } else if rle {
            height as i32
        } else if image.rows < 0 {
            lines as i32
        } else {
            (call.src_y as i64 + call.height as i64 - first).clamp(0, count) as i32
        };
        // Work in top-down source coordinates. A decode also writes the unsupplied rows.
        let mut left = 0;
        let mut top = 0;
        let mut right = image.columns as i64;
        let mut bottom = height;
        let mut dx = 0;
        let mut dy = 0;
        if set {
            let origin = height - call.src_y as i64 - call.height as i64;
            top = if rle { 0 } else { height - first - count }.max(origin);
            bottom = if rle { height } else { height - first }.min(height - call.src_y as i64);
            left = left.max(call.src_x as i64);
            right = right.min(call.src_x as i64 + call.width as i64);
            dx = call.x as i64 - call.src_x as i64;
            let y = call.y as i64 + top - origin;
            // bitBlt takes the adjusted destination origin as a signed DWORD.
            dy = (if rle { y } else { y as i32 as i64 }) - top;
        }
        left = left.max(-dx);
        top = top.max(0).max(-dy);
        right = right.min(dst.columns as i64 - dx);
        bottom = bottom.min(dst.rows as i64 - dy);
        if call.clipped != 0 {
            left = left.max(call.left as i64 - dx);
            top = top.max(call.top as i64 - dy);
            right = right.min(call.right as i64 - dx);
            bottom = bottom.min(call.bottom as i64 - dy);
        }
        let start = if set && image.rows < 0 { height - first - count } else { first };
        let empty = left >= right || top >= bottom || set && lines == 0;
        let end = if empty {
            0
        } else if rle {
            self.bits_offset as u64
        } else {
            let low = if image.rows < 0 { top } else { height - bottom };
            let high = if image.rows < 0 { bottom } else { height - top };
            let past = (high - start).min(count);
            if past > (low - start).max(0) {
                self.extent(pitch, past as u32, right as u32, image.format)
            } else {
                0
            }
        };
        let ordered = !empty && rle && dst.format <= 8 && bottom - top > 1;
        let scratch = if ordered { (bottom - top) as u64 * 8 } else { 0 };
        if let Some(result) = Self::preflight(call, end, scratch, capacity, measure) {
            return result;
        }
        if empty {
            return answer;
        }

        let channels = self.channels();
        let target = self.surface_channels();
        let direct = image.format == 32 && self.compression == BI_RGB
            && dst.storage() == 32 && self.surface_masked == 0;
        if !rle || !set {
            for y in top..bottom {
                let scan = if image.rows < 0 { y } else { height - 1 - y };
                let i = scan - start;
                let to = dst.row(y + dy);
                if rle || i < 0 || i >= count {
                    if !set {
                        let dest = to + left as usize * 4;
                        write_bytes(dest as *mut u8, 0, (right - left) as usize * 4);
                    }
                    continue;
                }
                let row = image.start() as usize + (self.bits_offset + i as u32 * pitch) as usize;
                if direct {
                    let from = row + left as usize * 4;
                    let dest = to + (left + dx) as usize * 4;
                    copy(from as *const u8, dest as *mut u8, (right - left) as usize * 4);
                    continue;
                }
                for x in left..right {
                    let raw = image.raw_at(row, x as usize);
                    let pixel = if self.compression == BI_BITFIELDS { channels.unpack(raw) } else {
                        image.pixel(raw)
                    };
                    let word = if self.surface_masked != 0 { target.pack(pixel) } else {
                        call.source_word(pixel)
                    };
                    dst.put_at(to, (x + dx) as usize, word);
                }
            }
        }
        if rle {
            let at = self.bits_offset as u64;
            if ordered {
                // copyWritten visits the top row first. A palette miss there can clear
                // the match table before a duplicate colour on a lower row is looked up.
                let rows = room as *mut u32;
                write_bytes(rows, 0xff, scratch as usize / 4);
                self.runs(call, at, 0, height - 1, top, bottom, left, right, dx, dy, rows);
                for y in top..bottom {
                    let entry = rows.add((y - top) as usize * 2);
                    if *entry != u32::MAX {
                        let x = *entry.add(1) as i64;
                        self.runs(call, *entry as u64, x, y, y, bottom, left, right, dx, dy,
                            core::ptr::null_mut());
                    }
                }
            } else {
                self.runs(call, at, 0, height - 1, top, bottom, left, right, dx, dy,
                    core::ptr::null_mut());
            }
        }
        answer
    }

    // Keep the run arguments scalar so neither pass needs a closure on a linear stack.
    unsafe fn paint_run(&self, call: &Call, left: i64, right: i64,
        dx: i64, dy: i64, x: i64, y: i64, at: u64, count: u64, value: u64)
    {
        let image = &call.src;
        let dst = &call.dest;
        let four = self.compression == BI_RLE4;
        let target = self.surface_channels();
        let literal = count == 0;
        let n = if literal { value } else { count };
        for i in (left - x).max(0) as u64..n.min((right - x) as u64) {
            let p = at + if four { i / 2 } else { i };
            if literal && p >= image.bytes as u64 {
                break;
            }
            let v = if literal { *((image.start() + p) as *const u8) as u64 } else {
                value
            };
            let index = if !four { v } else if i & 1 == 0 { v >> 4 } else { v & 15 };
            let pixel = image.pixel(index as u32);
            let word = if self.surface_masked != 0 { target.pack(pixel) } else {
                dst.pack(pixel)
            };
            dst.put(x + i as i64 + dx, y + dy, word);
        }
    }

    // Both the row index and the painter follow the same escapes and WORD-aligned literals.
    #[inline(always)]
    unsafe fn runs(&self, call: &Call, mut at: u64, mut x: i64, mut y: i64, top: i64,
        bottom: i64, left: i64, right: i64, dx: i64, dy: i64, rows: *mut u32)
    {
        let image = &call.src;
        let four = self.compression == BI_RLE4;
        let end = image.bytes as u64;
        let byte = |i: u64| *((image.start() + i) as *const u8) as u64;
        while at + 2 <= end && y >= top {
            let count = byte(at);
            let value = byte(at + 1);
            at += 2;
            match (count, value) {
                (0, 0) => {
                    x = 0;
                    y -= 1;
                }
                (0, 1) => break,
                (0, 2) => {
                    if at + 2 > end {
                        break;
                    }
                    x += byte(at) as i64;
                    y -= byte(at + 1) as i64;
                    at += 2;
                }
                _ => {
                    if y < bottom && x < right {
                        if rows.is_null() {
                            self.paint_run(call, left, right, dx, dy, x, y, at, count, value);
                        } else {
                            let entry = rows.add((y - top) as usize * 2);
                            if *entry == u32::MAX {
                                *entry = (at - 2) as u32;
                                *entry.add(1) = x as u32;
                            }
                        }
                    }
                    let n = if count == 0 { value } else { count };
                    x += n as i64;
                    if count == 0 {
                        let bytes = if four { n.div_ceil(2) } else { n };
                        at += (bytes + 1) & !1;
                    }
                }
            }
        }
    }
}
