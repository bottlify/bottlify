/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Blits, DIB transfers and shapes over the run's bytes. The drawing thread owns the command,
//! surfaces and scratch for the duration of a call. Only a successful draw may write.

#![no_std]
// The shared builder enables intrinsics on both targets. sqrtf64 lowers to f64.sqrt.
#![allow(internal_features)]
#![feature(core_intrinsics)]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::f64::consts::{FRAC_PI_2, FRAC_PI_4, PI, TAU};
use core::intrinsics::sqrtf64;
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
    (@field Shape $field:ident) => {
        #[no_mangle]
        pub extern "C" fn $field() -> u32 {
            ((offset_of!(Call, src) + offset_of!(Shape, $field)) / 4) as u32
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

// Shapes borrow the source slot. The last two words are also the result of a *To call.
record!(Shape {
    points_lo: u32, points_hi: u32, points_bytes: u32, point_count: u32,
    counts_lo: u32, counts_hi: u32, counts_bytes: u32, ring_count: u32,
    dashes_lo: u32, dashes_hi: u32, dashes_bytes: u32, dash_count: u32,
    inputs_ready: u32, current_x: i32, current_y: i32,
});
const _: () = assert!(size_of::<Shape>() == size_of::<Surface>());

#[repr(C)]
struct Tile {
    bitmap: Surface,
    foreground: u32,
}

macro_rules! aliases {
    ($($name:ident = $field:ident),* $(,)?) => {
        $(
            #[no_mangle]
            pub extern "C" fn $name() -> u32 { $field() }
        )*
    }
}

aliases! {
    end_x = width, end_y = height, rop2 = rop, fill_mode = mode, direction = mode,
    pen_style = constant_alpha, pen_width = per_pixel, pen_color = key,
    pen_hatch = text, miter_limit = src_background,
}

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
    POLYGON = 3, POLYLINE = 4, POLYLINE_TO = 6, POLY_POLYLINE = 7, POLY_POLYGON = 8,
    ANGLE_ARC = 41, ELLIPSE = 42, RECTANGLE = 43, ROUND_RECT = 44, ARC = 45,
    CHORD = 46, PIE = 47, LINE_TO = 54, ARC_TO = 55,
    FILL_RECT = 0x202, FRAME_RECT = 0x203,
    BITMAP_BRUSH = 3, BITMAP_INK = 0x100, TILE_BYTES = size_of::<Tile>() as i32,
    TILE_TEXT = (offset_of!(Tile, foreground) / 4) as i32,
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
            if !covers_hatch(self.hatch, col, row) {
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
        if matches!(self.operation, POLYGON | POLYLINE | POLYLINE_TO | POLY_POLYLINE
            | POLY_POLYGON | ANGLE_ARC | ELLIPSE | RECTANGLE | ROUND_RECT | ARC | CHORD
            | PIE | LINE_TO | ARC_TO | FILL_RECT | FRAME_RECT)
        {
            return self.draw_shape(command, room, capacity, measure);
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

// Device figures. A band holds signed changes of winding at pixel centres. This lets
// neighbouring bands, joins and caps of a single stroke share one application of ROP2.
const BAND_ROWS: i32 = 32;
const MAX_VERTICES: u32 = 1 << 20;
const GEOMETRIC: u32 = 0x10000;
const SQUARE: u32 = 0x100;
const FLAT: u32 = 0x200;
const BEVEL: u32 = 0x1000;
const MITER: u32 = 0x2000;
const NULL_PEN: u32 = 5;
const INSIDE_FRAME: u32 = 6;
const USER_STYLE: u32 = 7;

impl Shape {
    fn overlaps(&self, at: u64, bytes: u32) -> bool {
        self.points_bytes != 0 && overlap(at, bytes, self.points(), self.points_bytes)
            || self.counts_bytes != 0 && overlap(at, bytes, self.counts(), self.counts_bytes)
            || self.dashes_bytes != 0 && overlap(at, bytes, self.dashes(), self.dashes_bytes)
    }

    fn points(&self) -> u64 {
        address(self.points_lo, self.points_hi)
    }

    fn counts(&self) -> u64 {
        address(self.counts_lo, self.counts_hi)
    }

    fn dashes(&self) -> u64 {
        address(self.dashes_lo, self.dashes_hi)
    }

    unsafe fn ring_size(&self, index: u32) -> u32 {
        read_unaligned((self.counts() as usize + index as usize * 4) as *const u32)
    }

    unsafe fn dash(&self, index: u32) -> i32 {
        read_unaligned((self.dashes() as usize + index as usize * 4) as *const i32)
    }

    unsafe fn check(&self, call: &Call, command: u64, room: u64, capacity: u32) -> i32 {
        let multi = matches!(call.operation, POLY_POLYGON | POLY_POLYLINE);
        let array = multi || matches!(call.operation, POLYLINE | POLYLINE_TO | POLYGON);
        let custom = call.style() == USER_STYLE && call.geometric();
        if self.inputs_ready > 1 || self.dash_count > 16 || custom != (self.dash_count != 0)
            || !array && self.point_count != 0 || !multi && self.ring_count != 0
            || self.point_count > u32::MAX / 8
        {
            return BAD_RECORD;
        }
        if multi && (self.ring_count == 0 || self.ring_count > 65536 || self.counts() == 0)
            || array && (self.points() == 0 || !multi && call.operation != POLYLINE_TO
                && (self.point_count as i32) < 2)
        {
            return 0;
        }
        let p = self.points();
        let c = self.counts();
        let d = self.dashes();
        let pb = self.points_bytes;
        let cb = self.counts_bytes;
        let db = self.dashes_bytes;
        if !call.input_clear(command, room, capacity, p, pb)
            || !call.input_clear(command, room, capacity, c, cb)
            || !call.input_clear(command, room, capacity, d, db)
            || pb != 0 && cb != 0 && overlap(p, pb, c, cb)
            || pb != 0 && db != 0 && overlap(p, pb, d, db)
            || cb != 0 && db != 0 && overlap(c, cb, d, db)
            || custom && d == 0
        {
            return BAD_RECORD;
        }
        let tile = call.brush == BITMAP_BRUSH as u32 || call.text == BITMAP_INK as u32;
        if (array || custom || tile) && self.inputs_ready == 0 || self.point_count * 8 > pb
            || self.ring_count * 4 > cb || self.dash_count * 4 > db
        {
            return NEED_SRC;
        }
        if multi {
            let mut total = 0u64;
            for i in 0..self.ring_count {
                let n = self.ring_size(i);
                if !(2..=MAX_VERTICES).contains(&n) {
                    return 0;
                }
                total += n as u64;
            }
            if total != self.point_count as u64 {
                return BAD_RECORD;
            }
        }
        if custom {
            let mut positive = false;
            for i in 0..self.dash_count {
                let n = self.dash(i);
                if n < 0 {
                    return BAD_RECORD;
                }
                positive |= n > 0;
            }
            if !positive {
                return BAD_RECORD;
            }
        }
        1
    }
}

impl Call {
    fn input_clear(&self, command: u64, room: u64, capacity: u32, at: u64, bytes: u32) -> bool {
        bytes == 0 || valid(at, bytes)
            && !overlap(at, bytes, command, size_of::<Call>() as u32)
            && !self.dest.hits_data(at, bytes) && !self.dest.hits_cache(at, bytes)
            && (capacity == 0 || !overlap(at, bytes, room, capacity))
    }

    fn shape(&self) -> &Shape {
        unsafe { &*core::ptr::from_ref(&self.src).cast::<Shape>() }
    }

    fn style(&self) -> u32 {
        self.constant_alpha & 15
    }

    fn geometric(&self) -> bool {
        self.constant_alpha & GEOMETRIC != 0
    }

    fn wide(&self) -> bool {
        self.style() != NULL_PEN && (self.per_pixel > 1 || self.geometric()
            && (self.text > 0 || matches!(self.style(), 1..=4 | USER_STYLE)))
    }

    fn nib_width(&self) -> i64 {
        self.per_pixel.max(1) as i64
    }

    fn cap(&self) -> u32 {
        if self.geometric() { self.constant_alpha & 0xf00 } else { 0 }
    }

    fn join(&self) -> u32 {
        if self.geometric() { self.constant_alpha & 0xf000 } else { 0 }
    }

    fn miter(&self) -> f64 {
        if self.src_background == 0 { 10.0 } else { f32::from_bits(self.src_background) as f64 }
    }

    fn clip_l(&self) -> i32 {
        if self.clipped == 0 { 0 } else { self.left.max(0) }
    }

    fn clip_t(&self) -> i32 {
        if self.clipped == 0 { 0 } else { self.top.max(0) }
    }

    fn clip_r(&self) -> i32 {
        if self.clipped == 0 { self.dest.columns } else { self.right.min(self.dest.columns) }
    }

    fn clip_b(&self) -> i32 {
        if self.clipped == 0 { self.dest.rows } else { self.bottom.min(self.dest.rows) }
    }

    #[inline(always)]
    fn corners(&self) -> (i64, i64, i64, i64) {
        (self.x.min(self.width) as i64, self.y.min(self.height) as i64,
            self.x.max(self.width) as i64, self.y.max(self.height) as i64)
    }

    #[inline(always)]
    fn stroke_box(&self) -> (i64, i64, i64, i64) {
        let (l, t, r, b) = self.corners();
        let w = if self.style() == INSIDE_FRAME { self.nib_width() } else { 1 };
        (l + w / 2, t + w / 2, r - (w + 1) / 2, b - (w + 1) / 2)
    }

    fn polygonal(&self) -> bool {
        matches!(self.operation, POLYGON | POLY_POLYGON | CHORD | PIE)
            || self.operation == ROUND_RECT && self.round_steps() != 0
    }

    fn moving(&self) -> bool {
        matches!(self.operation, LINE_TO | POLYLINE_TO | ARC_TO | ANGLE_ARC)
    }

    unsafe fn draw_shape(&mut self, command: u64, room: u64, capacity: u32, measure: bool) -> i32 {
        if self.dest.id == 0 {
            return 0;
        }
        let ok = self.dest.check(command, false);
        if ok < 0 {
            return ok;
        }
        if self.conflict(command, room, capacity, false) || self.opaque > 1
            || self.per_pixel > i32::MAX as u32 || !self.miter().is_finite()
            || self.miter() < 1.0 || self.rop == 0 || self.rop > 16 || self.mode > 2
        {
            return BAD_RECORD;
        }
        if self.brush > BITMAP_BRUSH as u32 || self.brush == 2 && self.hatch > 5
            || self.text > 6 && self.text != BITMAP_INK as u32
            || self.text != 0 && !self.geometric() || self.style() > 8
            || self.constant_alpha & !0x1330f != 0 || self.cap() > FLAT || self.join() > MITER
            || self.geometric() && self.style() == 8
        {
            return UNSUPPORTED;
        }
        let ok = self.shape().check(self, command, room, capacity);
        if ok != 1 {
            return ok;
        }
        if self.brush == BITMAP_BRUSH as u32 {
            let ok = self.check_tile(command, room, capacity, self.color);
            if ok != 1 {
                return ok;
            }
        }
        if self.text == BITMAP_INK as u32 {
            let ok = self.check_tile(command, room, capacity, self.key);
            if ok != 1 {
                return ok;
            }
        }
        let (l, t, r, b) = self.corners();
        let empty = matches!(self.operation, ARC | CHORD | PIE | RECTANGLE | ROUND_RECT | ELLIPSE)
            && (l == r || t == b);
        if empty {
            return if measure { 0 } else { 1 };
        }
        let generated = self.curve(0);
        if generated < 0 || generated == 0 && self.operation == ANGLE_ARC {
            return generated;
        }
        let visible = self.clip_l() < self.clip_r() && self.clip_t() < self.clip_b()
            && self.rop != 11;
        let frame = matches!(self.operation, FILL_RECT | FRAME_RECT);
        let bands = visible && (self.polygonal() && self.brush != 1 || !frame && self.wide());
        let cells = if bands {
            (self.clip_r() - self.clip_l()) as u64
                * (self.clip_b() - self.clip_t()).min(BAND_ROWS) as u64
        } else {
            0
        };
        let required = generated as u64 * 16 + cells * 4;
        if required > i32::MAX as u64 {
            return UNSUPPORTED;
        }
        if self.dest.ready != 0 && self.dest.matches != 0
            && *(self.dest.cache() as *const u32) > SLOTS as u32
        {
            return BAD_RECORD;
        }
        if measure {
            return required as i32;
        }
        if self.dest.ready == 0 {
            return NEED_DEST;
        }
        if required > capacity as u64 {
            return NEED_ROOM;
        }

        let points = room as usize;
        if generated != 0 {
            self.curve(points);
        }
        let n = match self.operation {
            LINE_TO => 2,
            RECTANGLE | ROUND_RECT if generated == 0 => 4,
            POLYLINE_TO => self.shape().point_count + 1,
            _ if generated != 0 => generated as u32 + self.moving() as u32,
            _ => self.shape().point_count,
        };
        if visible {
            self.figure(points, points + generated as usize * 16, n);
        }
        if self.moving() {
            let last = self.vertex(points, n - 1);
            let shape = &mut *core::ptr::from_mut(&mut self.src).cast::<Shape>();
            shape.current_x = last.x as i64 as i32;
            shape.current_y = last.y as i64 as i32;
        }
        1
    }
}

#[derive(Clone, Copy)]
struct Point {
    x: f64,
    y: f64,
}

impl Point {
    #[inline(always)]
    fn centre(self) -> Self {
        Self { x: self.x + 0.5, y: self.y + 0.5 }
    }

    #[inline(always)]
    fn same(self, other: Self) -> bool {
        self.x == other.x && self.y == other.y
    }
}

// Math.round breaks ties upwards, including for negative coordinates.
fn rounded(value: f64) -> f64 {
    let whole = value as i64;
    let floor = whole - (whole as f64 > value) as i64;
    (floor + (value - floor as f64 >= 0.5) as i64) as f64
}

fn ceiling(value: f64) -> i32 {
    let whole = value as i32;
    whole.saturating_add((value > whole as f64) as i32)
}

// Reduce by a split pi/2. Keeping its tail matters at the axes of a half-integral ellipse.
#[inline(always)]
fn circular(angle: f64) -> (f64, f64) {
    let q = rounded(angle / FRAC_PI_2);
    let x = (angle - q * 1.5707963267341256) - q * 6.077100506506192e-11;
    let z = x * x;
    let mut sine = 1.0;
    let mut cosine = 1.0;
    for i in (2..=10).rev() {
        let k = (2 * i) as f64;
        sine = 1.0 - z * sine / (k * (k + 1.0));
        cosine = 1.0 - z * cosine / (k * (k - 1.0));
    }
    let s = x - x * z * sine / 6.0;
    let c = 1.0 - z * cosine / 2.0;
    match q as i32 & 3 {
        0 => (s, c),
        1 => (c, -s),
        2 => (-s, -c),
        _ => (-c, s),
    }
}

// Divide the octant once more around pi/4 before summing the arctangent series.
fn radial(y: f64, x: f64) -> f64 {
    let a = x.abs();
    let b = y.abs();
    let r = if a == 0.0 && b == 0.0 { 0.0 } else { a.min(b) / a.max(b) };
    let near = r > 0.41421356237309503;
    let v = if near { (r - 1.0) / (r + 1.0) } else { r };
    let mut sum = 0.0;
    for i in (1..=21).rev() {
        sum = 1.0 / (2 * i + 1) as f64 - v * v * sum;
    }
    let mut angle = v - v * v * v * sum;
    if near {
        angle += FRAC_PI_4;
    }
    if b > a {
        angle = FRAC_PI_2 - angle;
    }
    if x.is_sign_negative() {
        angle = PI - angle;
    }
    angle.copysign(y)
}

fn sides(radius: f64) -> u32 {
    ceiling(PI * sqrtf64(radius / 0.1) / 4.0).max(4) as u32 * 4
}

unsafe fn save_vertex(base: usize, index: u32, x: f64, y: f64) {
    let at = base + index as usize * 16;
    write_unaligned(at as *mut f64, x);
    write_unaligned((at + 8) as *mut f64, y);
}

impl Call {
    #[inline(always)]
    unsafe fn vertex(&self, base: usize, index: u32) -> Point {
        let shape = self.shape();
        if self.moving() && index == 0 {
            return Point { x: shape.current_x as f64, y: shape.current_y as f64 };
        }
        let i = index - self.moving() as u32;
        if self.operation == LINE_TO {
            return Point { x: self.x as f64, y: self.y as f64 };
        }
        if self.operation == RECTANGLE || self.operation == ROUND_RECT && self.round_steps() == 0 {
            let (l, t, r, b) = self.stroke_box();
            return Point {
                x: (if i == 0 || i == 3 { r } else { l }) as f64,
                y: (if i < 2 { t } else { b }) as f64,
            };
        }
        if shape.point_count != 0 {
            let at = shape.points() as usize + i as usize * 8;
            return Point {
                x: read_unaligned(at as *const i32) as f64,
                y: read_unaligned((at + 4) as *const i32) as f64,
            };
        }
        let at = base + i as usize * 16;
        Point {
            x: read_unaligned(at as *const f64),
            y: read_unaligned((at + 8) as *const f64),
        }
    }

    #[inline(always)]
    fn round_radii(&self) -> (i64, i64) {
        let (l, t, r, b) = self.corners();
        ((self.src_x as i64).abs().min(r - l), (self.src_y as i64).abs().min(b - t))
    }

    fn round_steps(&self) -> u32 {
        let (w, h) = self.round_radii();
        if w.min(h) < 2 { 0 } else { ((w.max(h) + 3) / 4).max(2) as u32 }
    }

    // The sizing pass does no tessellation. Keep fractional vertices for wide ellipses,
    // but round the points gdi32 would have passed to Polygon or strokeTo.
    unsafe fn curve(&self, base: usize) -> i32 {
        if self.operation == ELLIPSE && self.wide() {
            let (l, t, r, b) = self.stroke_box();
            let cx = (l + r) as f64 / 2.0;
            let cy = (t + b) as f64 / 2.0;
            let rx = (r - l).abs() as f64 / 2.0;
            let ry = (b - t).abs() as f64 / 2.0;
            let n = sides(rx.max(ry));
            if base != 0 {
                for i in 0..n {
                    let (s, c) = circular(TAU * i as f64 / n as f64);
                    save_vertex(base, i, cx + rx * c, cy + ry * s);
                }
            }
            return n as i32;
        }
        let (l, t, r, b) = self.corners();
        if self.operation == ROUND_RECT {
            let steps = self.round_steps();
            if steps == 0 {
                return 0;
            }
            if steps >= MAX_VERTICES / 4 {
                return UNSUPPORTED;
            }
            if base != 0 {
                let (w, h) = self.round_radii();
                let rx = w as f64 / 2.0;
                let ry = h as f64 / 2.0;
                for corner in 0..4 {
                    let cx = if corner < 2 { (r - 1) as f64 - rx } else { l as f64 + rx };
                    let cy = if corner == 0 || corner == 3 { t as f64 + ry }
                        else { (b - 1) as f64 - ry };
                    for i in 0..=steps {
                        let angle = (1.0 - corner as f64) * FRAC_PI_2
                            - FRAC_PI_2 * i as f64 / steps as f64;
                        let (s, c) = circular(angle);
                        save_vertex(base, corner * (steps + 1) + i,
                            rounded(cx + rx * c), rounded(cy - ry * s));
                    }
                }
            }
            return (4 * (steps + 1)) as i32;
        }
        if !matches!(self.operation, ARC | ARC_TO | CHORD | PIE | ANGLE_ARC) {
            return 0;
        }
        let circle = self.operation == ANGLE_ARC;
        let reverse = !circle && self.mode == 2;
        let (cx, cy, rx, ry, from, turn, steps) = if circle {
            let from = f32::from_bits(self.src_x as u32) as f64 * PI / 180.0;
            let turn = f32::from_bits(self.src_y as u32) as f64 * PI / 180.0;
            if self.width < 0 || !from.is_finite() || !turn.is_finite() {
                return 0;
            }
            if from.abs() + turn.abs() > 1_000_000.0 {
                return UNSUPPORTED;
            }
            let radius = self.width as f64;
            let turns = ceiling(turn.abs() / TAU + 1.0);
            if turns < 1 || turns > i32::MAX / 4096 {
                return UNSUPPORTED;
            }
            let limit = turns * 4096;
            let n = ceiling(turn.abs() * radius / 2.0).max(1).min(limit);
            (self.x as f64, self.y as f64, radius, radius, from, turn, n)
        } else {
            let cx = (l + r - 1) as f64 / 2.0;
            let cy = (t + b - 1) as f64 / 2.0;
            let rx = (r - 1 - l).abs() as f64 / 2.0;
            let ry = (b - 1 - t).abs() as f64 / 2.0;
            let a = radial((cy - self.src_y as f64) * rx, (self.src_x as f64 - cx) * ry);
            let z = radial((cy - self.src_height as f64) * rx,
                (self.src_width as f64 - cx) * ry);
            let (from, to) = if reverse { (z, a) } else { (a, z) };
            let turn = (if to <= from { to + TAU } else { to }) - from;
            (cx, cy, rx, ry, from, turn, ceiling(turn * rx.max(ry) / 2.0).max(8))
        };
        let pie = (self.operation == PIE) as u32;
        if steps as u32 + pie >= MAX_VERTICES {
            return UNSUPPORTED;
        }
        if base != 0 {
            if pie != 0 {
                save_vertex(base, 0, rounded(cx), rounded(cy));
            }
            for i in 0..=steps {
                let angle = from + turn * i as f64 / steps as f64;
                let (s, c) = circular(angle);
                let x = rounded(cx + rx * c);
                let y = rounded(cy - ry * s);
                let at = if reverse { steps - i } else { i };
                save_vertex(base, at as u32 + pie, x as i64 as i32 as f64, y as i64 as i32 as f64);
            }
        }
        steps + 1 + pie as i32
    }
}

// Keep one hatch convention for PatBlt, figure brushes and geometric pens.
fn covers_hatch(style: u32, col: u32, row: u32) -> bool {
    match style {
        0 => row == 3,
        1 => col == 4,
        2 => col == row,
        3 => col + row == 7,
        4 => row == 3 || col == 4,
        _ => col == row || col + row == 7,
    }
}

fn thin_dash(style: u32, phase: u32) -> bool {
    match style {
        1 => phase < 18,
        2 => phase % 6 < 3,
        3 => phase < 9 || (15..18).contains(&phase),
        4 => phase < 9 || phase % 6 < 3,
        _ => true,
    }
}

const BRUSH_INK: u32 = 0;
const PEN_INK: u32 = 1;
const GAP_INK: u32 = 2;

impl Surface {
    // resolveColor needs the RGB behind a DIBINDEX, including the implicit DDB table.
    // A missing entry is black even on a surface with no colour table at all.
    unsafe fn shape_pixel(&self, value: u32) -> u32 {
        if value >> 16 != 0x10ff {
            return color_ref(value);
        }
        let index = value & 0xffff;
        if index < self.entries || self.format == MONO && index < 2 {
            self.pixel(index) & 0xffffff
        } else {
            0
        }
    }
}

impl Call {
    unsafe fn ink_word(&self, value: u32) -> u32 {
        let dst = &self.dest;
        // exactColor keeps the index itself for a DIB, even past a short palette.
        if value >> 16 == 0x10ff && dst.format <= 8 {
            let index = value & 65535;
            return if index < 1 << dst.format { index } else { 0 };
        }
        let pixel = dst.shape_pixel(value);
        if dst.depth() != 1 {
            return dst.pack(pixel);
        }
        // On one bit an inexact colour contrasts with the background. The background
        // itself takes the nearer bit, including between dashes and in opaque hatches.
        let bg = dst.shape_pixel(self.background);
        if dst.format == MONO {
            return if pixel == 0 || pixel == 0xffffff { pixel & 1 }
                else { dst.pack(bg) ^ (value != self.background) as u32 };
        }
        if dst.nearest(pixel).1 {
            return dst.pack(pixel);
        }
        let index = dst.nearest(bg).0 ^ (value != self.background) as u32;
        dst.pack(dst.pixel(index) & 0xffffff)
    }

    // Only clipped pixels arrive here. Gaps are transparent even for R2_BLACK and R2_NOT.
    unsafe fn plot(&self, x: i32, y: i32, ink: u32) {
        let col = (x.wrapping_sub(self.origin_x) & 7) as u32;
        let row = (y.wrapping_sub(self.origin_y) & 7) as u32;
        let brush = ink == BRUSH_INK;
        let hatched = if brush { self.brush == 2 } else { (1..=6).contains(&self.text) };
        let bitmap = if brush { self.brush == BITMAP_BRUSH as u32 }
            else { self.text == BITMAP_INK as u32 };
        let hatch_style = if brush { self.hatch } else { self.text.wrapping_sub(1) };
        let gap = ink == GAP_INK || hatched && !covers_hatch(hatch_style, col, row);
        if gap && self.opaque == 0 {
            return;
        }
        let table = self.rop - 1;
        let dst = &self.dest;
        let p = if table & 3 == table >> 2 {
            0
        } else if gap {
            self.ink_word(self.background)
        } else if bitmap {
            self.tile_word(if brush { self.color } else { self.key }, x, y)
        } else if brush && !hatched && dst.format == MONO {
            dither(dst.shape_pixel(self.color), col, row)
        } else {
            self.ink_word(if brush { self.color } else { self.key })
        };
        self.mark(x, y, p);
    }

    #[inline(always)]
    unsafe fn mark(&self, x: i32, y: i32, p: u32) {
        let out = if self.rop == 13 {
            p
        } else {
            ternary(self.rop - 1, 0, p, self.dest.raw(x as i64, y as i64))
        };
        self.dest.put(x as i64, y as i64, out);
    }

    // Query a palette once per solid span, including colours without an exact match.
    unsafe fn span(&self, l: i32, r: i32, y: i32, ink: u32) {
        if l >= r {
            return;
        }
        let brush = ink == BRUSH_INK;
        let solid = if brush { self.brush == 0 && self.dest.format != MONO }
            else { self.text == 0 };
        if !solid {
            for x in l..r {
                self.plot(x, y, ink);
            }
            return;
        }
        let table = self.rop - 1;
        let word = if table & 3 == table >> 2 { 0 }
            else { self.ink_word(if brush { self.color } else { self.key }) };
        if self.rop == 13 && self.dest.format == 8 {
            let start = self.dest.row(y as i64) + l as usize;
            write_bytes(start as *mut u8, word as u8, (r - l) as usize);
        } else {
            for x in l..r {
                self.mark(x, y, word);
            }
        }
    }

    // Start the Bresenham remainder at the first visible major coordinate. The skipped
    // steps still count in a dash and the half-pixel bias follows the minor direction.
    unsafe fn hairline(&self, x0: i64, y0: i64, x1: i64, y1: i64, phase: u32) -> u32 {
        let dx = x1.abs_diff(x0);
        let dy = y1.abs_diff(y0);
        let flat = dx >= dy;
        let major = dx.max(dy);
        let minor = dx.min(dy);
        let (a, b, da, db, lo, hi, low, high) = if flat {
            (x0, y0, x1 - x0, y1 - y0, self.clip_l(), self.clip_r(), self.clip_t(), self.clip_b())
        } else {
            (y0, x0, y1 - y0, x1 - x0, self.clip_t(), self.clip_b(), self.clip_l(), self.clip_r())
        };
        let (start, end) = if da > 0 {
            (lo as i64 - a, hi as i64 - a)
        } else {
            (a - hi as i64 + 1, a - lo as i64 + 1)
        };
        let first = start.max(0) as u64;
        let past = (end.max(0) as u64).min(major);
        if first < past {
            let bias = (major - (db >= 0) as u64) / 2;
            let initial = first * minor + bias;
            let mut err = initial % major;
            let mut small = b + db.signum() * (initial / major) as i64;
            let mut large = a + da.signum() * first as i64;
            let mut at = ((phase as u64 + first) % 24) as u32;
            for _ in first..past {
                if small >= low as i64 && small < high as i64 {
                    let (x, y) = if flat { (large, small) } else { (small, large) };
                    let ink = if thin_dash(self.style(), at) { PEN_INK } else { GAP_INK };
                    self.plot(x as i32, y as i32, ink);
                }
                at = (at + 1) % 24;
                err += minor;
                if err >= major {
                    err -= major;
                    small += db.signum();
                }
                large += da.signum();
            }
        }
        ((phase as u64 + major) % 24) as u32
    }

    unsafe fn fill_box(&self, l: i64, t: i64, r: i64, b: i64) {
        if self.brush == 1 {
            return;
        }
        let first = l.max(self.clip_l() as i64);
        let past = r.min(self.clip_r() as i64);
        if first >= past {
            return;
        }
        for y in t.max(self.clip_t() as i64)..b.min(self.clip_b() as i64) {
            self.span(first as i32, past as i32, y as i32, BRUSH_INK);
        }
    }

    unsafe fn oval(&self, l: i64, t: i64, r: i64, b: i64, border: bool) {
        let cx = (l + r - 1) as f64 / 2.0;
        let cy = (t + b - 1) as f64 / 2.0;
        let rx = (r - 1 - l).max(1) as f64 / 2.0;
        let ry = (b - 1 - t).max(1) as f64 / 2.0;
        let inside = |x: i64, y: i64| {
            let dx = (x as f64 - cx) / rx;
            let dy = (y as f64 - cy) / ry;
            dx * dx + dy * dy <= 1.0
        };
        for y in t.max(self.clip_t() as i64)..b.min(self.clip_b() as i64) {
            for x in l.max(self.clip_l() as i64)..r.min(self.clip_r() as i64) {
                if inside(x, y) && (!border || !inside(x - 1, y) || !inside(x + 1, y)
                    || !inside(x, y - 1) || !inside(x, y + 1))
                {
                    self.plot(x as i32, y as i32, if border { PEN_INK } else { BRUSH_INK });
                }
            }
        }
    }

    unsafe fn figure(&self, base: usize, band: usize, n: u32) {
        let (l, t, r, b) = self.corners();
        let outline = self.style() != NULL_PEN;
        let polygon = self.polygonal();
        let closed = polygon || matches!(self.operation, RECTANGLE | ELLIPSE | ROUND_RECT);
        match self.operation {
            FILL_RECT | FRAME_RECT => {
                if self.x >= self.width || self.y >= self.height {
                    return;
                }
                if self.operation == FILL_RECT {
                    self.fill_box(l, t, r, b);
                } else {
                    self.fill_box(l, t, r, t + 1);
                    self.fill_box(l, b - 1, r, b);
                    self.fill_box(l, t, l + 1, b);
                    self.fill_box(r - 1, t, r, b);
                }
                return;
            }
            RECTANGLE | ROUND_RECT if !polygon => {
                self.fill_box(l + outline as i64, t + outline as i64, r - 1, b - 1);
            }
            ELLIPSE => {
                if self.brush != 1 {
                    self.oval(l, t, r, b, false);
                }
                if !self.wide() {
                    if outline {
                        self.oval(l, t, r, b, true);
                    }
                    return;
                }
            }
            _ if polygon && self.brush != 1 => self.scan(base, band, 0, n, false, true),
            _ => {}
        }
        if !outline {
            return;
        }
        let mut first = 0;
        for i in 0..self.shape().ring_count.max(1) {
            let count = if self.shape().ring_count == 0 { n } else { self.shape().ring_size(i) };
            if self.wide() {
                self.scan(base, band, first, count, true, closed);
            } else {
                let mut a = self.vertex(base, first);
                let mut phase = 0;
                for j in 1..count + closed as u32 {
                    let z = self.vertex(base, first + if j == count { 0 } else { j });
                    phase = self.hairline(a.x as i64, a.y as i64, z.x as i64, z.y as i64, phase);
                    a = z;
                }
            }
            first += count;
        }
    }
}

// The cell at x receives every crossing whose first covered centre is x. Crossings at
// the same x commute, so no edge list or sort is needed, even for nested polygons.
impl Call {
    unsafe fn edge(&self, band: usize, top: i32, ax: f64, ay: f64, bx: f64, by: f64) {
        if ay == by {
            return;
        }
        let first = top.max(ceiling(ay.min(by) - 0.5));
        let past = self.clip_b().min(top.saturating_add(BAND_ROWS)).min(ceiling(ay.max(by) - 0.5));
        let left_edge = self.clip_l();
        let stride = self.clip_r() - left_edge;
        let delta = if by > ay { 1 } else { -1 };
        for y in first..past {
            let ratio = (y as f64 + 0.5 - ay) / (by - ay);
            let x = ceiling(ax + ratio * (bx - ax) - 0.5).max(left_edge);
            if x < self.clip_r() {
                let index = (y - top) * stride + (x - left_edge);
                let cell = (band as *mut i32).add(index as usize);
                *cell = (*cell).wrapping_add(delta);
            }
        }
    }

    unsafe fn scan(&self, base: usize, band: usize, start: u32, n: u32,
        stroke: bool, closed: bool)
    {
        let winding = stroke || self.mode == 2 && matches!(self.operation, POLYGON | POLY_POLYGON);
        let stride = self.clip_r() - self.clip_l();
        // A short stroke on a full-screen DC should only visit the bands it can reach.
        let reach = if !stroke {
            0.0
        } else {
            let limit = if self.join() == MITER { self.miter().max(2.0) } else { 2.0 };
            limit * self.nib_width() as f64 / 2.0 + 2.0
        };
        let mut low = f64::INFINITY;
        let mut high = f64::NEG_INFINITY;
        for i in start..start + n {
            let point = self.vertex(base, i);
            low = low.min(point.y);
            high = high.max(point.y);
        }
        let mut top = self.clip_t().max(ceiling(low - reach - 0.5));
        let bottom_edge = self.clip_b().min(ceiling(high + reach - 0.5));
        while top < bottom_edge {
            let past = top.saturating_add(BAND_ROWS).min(self.clip_b());
            write_bytes(band as *mut i32, 0, ((past - top) * stride) as usize);
            if stroke {
                self.stroke(base, band, top, start, n, closed);
            } else {
                let mut first = start;
                for i in 0..self.shape().ring_count.max(1) {
                    let count = if self.shape().ring_count == 0 { n }
                        else { self.shape().ring_size(i) };
                    let mut a = self.vertex(base, first + count - 1);
                    for j in first..first + count {
                        let z = self.vertex(base, j);
                        self.edge(band, top, a.x, a.y, z.x, z.y);
                        a = z;
                    }
                    first += count;
                }
            }
            let mut cells = band as *const i32;
            let ink = if stroke { PEN_INK } else { BRUSH_INK };
            for y in top..past {
                let mut sum = 0i32;
                let mut from = self.clip_l();
                for x in self.clip_l()..self.clip_r() {
                    let delta = *cells;
                    cells = cells.add(1);
                    if delta != 0 {
                        if sum != 0 {
                            self.span(from, x, y, ink);
                        }
                        sum = sum.wrapping_add(delta);
                        if !winding {
                            sum &= 1;
                        }
                        from = x;
                    }
                }
                if sum != 0 {
                    self.span(from, self.clip_r(), y, ink);
                }
            }
            top = past;
        }
    }

    // Orient every piece alike, including the order of the endpoints in interpolation.
    unsafe fn piece(&self, band: usize, top: i32, ax: f64, ay: f64, bx: f64, by: f64,
        cx: f64, cy: f64, dx: f64, dy: f64)
    {
        let area = ax * by - bx * ay + bx * cy - cx * by + cx * dy - dx * cy
            + dx * ay - ax * dy;
        if area < 0.0 {
            self.edge(band, top, ax, ay, dx, dy);
            self.edge(band, top, dx, dy, cx, cy);
            self.edge(band, top, cx, cy, bx, by);
            self.edge(band, top, bx, by, ax, ay);
        } else {
            self.edge(band, top, ax, ay, bx, by);
            self.edge(band, top, bx, by, cx, cy);
            self.edge(band, top, cx, cy, dx, dy);
            self.edge(band, top, dx, dy, ax, ay);
        }
    }

    unsafe fn disc(&self, band: usize, top: i32, x: f64, y: f64) {
        let h = self.nib_width() as f64 / 2.0;
        if y + h < top as f64 || y - h > top as f64 + BAND_ROWS as f64
            || x + h < self.clip_l() as f64 || x - h > self.clip_r() as f64
        {
            return;
        }
        let n = sides(h);
        let mut ax = x + h;
        let mut ay = y;
        for i in 1..n {
            let (s, c) = circular(TAU * i as f64 / n as f64);
            let bx = x + h * c;
            let by = y + h * s;
            self.edge(band, top, ax, ay, bx, by);
            ax = bx;
            ay = by;
        }
        self.edge(band, top, ax, ay, x + h, y);
    }

    unsafe fn turn(&self, band: usize, top: i32, x: f64, y: f64,
        ix: f64, iy: f64, ox: f64, oy: f64)
    {
        let h = self.nib_width() as f64 / 2.0;
        let cosine = sqrtf64(((1.0 + (ix * ox + iy * oy) / (h * h)) / 2.0).max(0.0));
        let round = self.join() == 0;
        if round && h * (1.0 - cosine) > 0.05 {
            self.disc(band, top, x, y);
            return;
        }
        let side = if ix * oy - iy * ox > 0.0 { 1.0 } else { -1.0 };
        let ax = x + side * iy;
        let ay = y - side * ix;
        let bx = x + side * oy;
        let by = y - side * ox;
        if self.join() == BEVEL || !round && cosine * self.miter() < 1.0 {
            self.piece(band, top, x, y, ax, ay, bx, by, bx, by);
        } else {
            let reach = 1.0 / (2.0 * (cosine * cosine));
            let tx = x + (ax + bx - 2.0 * x) * reach;
            let ty = y + (ay + by - 2.0 * y) * reach;
            self.piece(band, top, x, y, ax, ay, tx, ty, bx, by);
        }
    }

    // A user table with an odd number of runs repeats twice before ink and gaps line up.
    fn runs(&self) -> u32 {
        if !self.geometric() {
            return 0;
        }
        let n = self.shape().dash_count;
        let style = self.style();
        if style == USER_STYLE { n + (n & 1) * n }
        else if (1..=4).contains(&style) { (style.max(2) - 1) * 2 }
        else { 0 }
    }

    unsafe fn run_length(&self, i: u32) -> f64 {
        if self.style() == USER_STYLE {
            let n = self.shape().dash_count;
            self.shape().dash(if i >= n { i - n } else { i }) as f64
        } else {
            let widths = if i == 0 && self.style() != 2 { 3.0 } else { 1.0 };
            widths * self.nib_width() as f64
        }
    }

    unsafe fn stroke(&self, base: usize, band: usize, top: i32, first: u32, count: u32,
        closed: bool)
    {
        let h = self.nib_width() as f64 / 2.0;
        let begin = self.vertex(base, first).centre();
        let mut n = count;
        while n > 1 {
            let z = self.vertex(base, first + n - 1).centre();
            let prev = self.vertex(base, first + n - 2).centre();
            if !z.same(prev) && !(closed && z.same(begin)) {
                break;
            }
            n -= 1;
        }
        if n == 1 {
            let Point { x, y } = begin;
            if self.cap() == SQUARE {
                self.piece(band, top, x - h, y - h, x + h, y - h, x + h, y + h, x - h, y + h);
            } else if self.cap() != FLAT {
                self.disc(band, top, x, y);
            }
            return;
        }
        let runs = self.runs();
        let looped = closed && runs == 0;
        let mut period = 0.0;
        for i in 0..runs {
            period += self.run_length(i);
        }
        let mut which = 0;
        let mut left_in_run = if runs == 0 { f64::INFINITY } else { self.run_length(0) };
        let mut fresh = true;
        let mut into = Point { x: 0.0, y: 0.0 };
        let mut initial = into;
        let mut a = begin;
        let past = n + closed as u32;
        for i in 1..past {
            let z = if i == n { begin } else { self.vertex(base, first + i).centre() };
            if a.same(z) {
                continue;
            }
            let dx = z.x - a.x;
            let dy = z.y - a.y;
            let length = hypotenuse(dx, dy);
            let (enters, leaves) = if runs != 0 {
                let by = 4.0 * h + period;
                let (u, v) = interval(a.x, dx, self.clip_l() as f64 - by,
                    self.clip_r() as f64 + by);
                let (s, t) = interval(a.y, dy, self.clip_t() as f64 - by,
                    self.clip_b() as f64 + by);
                let enter = u.max(s).max(0.0);
                let leave = v.min(t).min(1.0);
                if enter < leave { (enter * length, leave * length) } else { (length, length) }
            } else {
                (0.0, length)
            };
            let mut done = 0.0;
            let mut p = a;
            loop {
                let split = length - done > left_in_run;
                if split {
                    let limit = if done < enters { enters }
                        else if done >= leaves { length } else { done };
                    let rounds = ((limit - done - left_in_run) / period) as i64;
                    if rounds > 0 {
                        done += rounds as f64 * period;
                        p = Point { x: a.x + dx * done / length, y: a.y + dy * done / length };
                        fresh = true;
                        continue;
                    }
                }
                let end = done + left_in_run;
                let q = if split {
                    Point { x: a.x + dx * end / length, y: a.y + dy * end / length }
                } else {
                    z
                };
                if which & 1 == 0 {
                    let distance = if runs == 0 { length }
                        else { hypotenuse(q.x - p.x, q.y - p.y) };
                    let out = if distance == 0.0 {
                        Point { x: 0.0, y: 0.0 }
                    } else {
                        Point { x: (q.x - p.x) / distance * h, y: (q.y - p.y) / distance * h }
                    };
                    let last = split || i + 1 == past;
                    if fresh {
                        initial = out;
                        if !looped && self.cap() == 0 {
                            self.disc(band, top, p.x, p.y);
                        }
                    } else {
                        self.turn(band, top, p.x, p.y, into.x, into.y, out.x, out.y);
                    }
                    if last && !looped && self.cap() == 0 {
                        self.disc(band, top, q.x, q.y);
                    }
                    let square = self.cap() == SQUARE && !looped;
                    let before = (square && fresh) as u32 as f64;
                    let after = (square && last) as u32 as f64;
                    let ax = p.x - before * out.x;
                    let ay = p.y - before * out.y;
                    let bx = q.x + after * out.x;
                    let by = q.y + after * out.y;
                    self.piece(band, top, ax - out.y, ay + out.x, bx - out.y, by + out.x,
                        bx + out.y, by - out.x, ax + out.y, ay - out.x);
                    into = out;
                }
                fresh = split;
                if !split {
                    left_in_run -= length - done;
                    break;
                }
                p = q;
                done = end;
                which = if which + 1 == runs { 0 } else { which + 1 };
                left_in_run = self.run_length(which);
            }
            a = z;
        }
        if looped {
            self.turn(band, top, begin.x, begin.y, into.x, into.y, initial.x, initial.y);
        }
    }
}

fn hypotenuse(x: f64, y: f64) -> f64 {
    let high = x.abs().max(y.abs());
    if high == 0.0 {
        return 0.0;
    }
    let low = x.abs().min(y.abs()) / high;
    high * sqrtf64(1.0 + low * low)
}

#[inline(always)]
fn interval(at: f64, by: f64, low: f64, high: f64) -> (f64, f64) {
    if by == 0.0 {
        return if at < low || at > high { (1.0, 0.0) } else { (0.0, 1.0) };
    }
    let one = (low - at) / by;
    let other = (high - at) / by;
    (one.min(other), one.max(other))
}

impl Call {
    // Brush and pen can share a read-only tile. No borrowed part can be written by this draw.
    unsafe fn check_tile(&self, command: u64, room: u64, capacity: u32, word: u32) -> i32 {
        let at = word as u64 * 4;
        let size = TILE_BYTES as u32;
        if !self.input_clear(command, room, capacity, at, size) || self.shape().overlaps(at, size) {
            return BAD_RECORD;
        }
        let tile = &(*(at as *const Tile)).bitmap;
        let ok = tile.check(command, true);
        if ok < 0 {
            return ok;
        }
        if tile.id == 0 || tile.matches != 0 || tile.format <= 8 && tile.entries == 0
            || tile.hits_data(at, size) || tile.hits_palette(tile.start(), tile.bytes)
            || !self.input_clear(command, room, capacity, tile.start(), tile.bytes)
            || !self.input_clear(command, room, capacity, tile.palette(), tile.entries * 4)
            || self.shape().overlaps(tile.start(), tile.bytes)
            || tile.entries != 0 && self.shape().overlaps(tile.palette(), tile.entries * 4)
        {
            return BAD_RECORD;
        }
        if tile.ready == 0 { NEED_SRC } else { 1 }
    }

    unsafe fn tile_word(&self, word: u32, x: i32, y: i32) -> u32 {
        let tile = &*((word as usize * 4) as *const Tile);
        let bitmap = &tile.bitmap;
        // check_tile rejects nonpositive dimensions before drawing. Keep the divisors
        // provably positive here too so neither remainder needs a panic branch.
        let columns = i64::from(bitmap.columns).max(1);
        let rows = i64::from(bitmap.rows).max(1);
        let col = (x as i64 - self.origin_x as i64).rem_euclid(columns);
        let row = (y as i64 - self.origin_y as i64).rem_euclid(rows);
        let raw = bitmap.raw(col, row);
        let dst = &self.dest;
        if bitmap.format == MONO {
            return if dst.format == MONO { raw }
                else { self.ink_word(if raw == 0 { tile.foreground } else { self.background }) };
        }
        if dst.depth() == 16 && dst.format == bitmap.format {
            return raw;
        }
        let pixel = bitmap.pixel(raw);
        if dst.depth() == 1 && bitmap.depth() > 8 {
            let bit = 1 - dither(!pixel & 0xffffff, col as u32, row as u32);
            return if dst.format == MONO { bit }
                else { self.ink_word(if bit == 0 { tile.foreground } else { self.background }) };
        }
        dst.pack(if dst.format == 8 && bitmap.depth() > 8 { five_bits(pixel) } else { pixel })
    }
}
