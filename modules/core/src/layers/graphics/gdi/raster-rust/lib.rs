/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Blits, DIB transfers, shapes, regions and paths over the run's bytes. The drawing thread
//! owns the bindings for each call. Only completed calls may write, including guest errors.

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
    (@field Vector $field:ident) => {
        #[no_mangle]
        pub extern "C" fn $field() -> u32 {
            ((size_of::<Call>() + offset_of!(Vector, $field)) / 4) as u32
        }
    };
    (@field Path $field:ident) => {
        #[no_mangle]
        pub extern "C" fn $field() -> u32 { (offset_of!(Path, $field) / 4) as u32 }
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

// The optional tail leaves the original command, including both surfaces, intact.
record!(Vector {
    path_lo: u32, path_hi: u32, path_bytes: u32, path_ready: u32,
    area_lo: u32, area_hi: u32, area_bytes: u32, area_ready: u32,
    other_lo: u32, other_hi: u32, other_bytes: u32, other_ready: u32,
    result_lo: u32, result_hi: u32, result_bytes: u32, result_ready: u32,
    clip_lo: u32, clip_hi: u32, clip_bytes: u32, clip_ready: u32,
    combine: u32, advanced: u32, last_error: u32,
});

record!(Path {
    path_version: u32, path_state: u32, path_count: u32, phase: u32, start_index: u32,
    position_x: i32, position_y: i32,
});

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
    types_lo = counts_lo, types_hi = counts_hi, types_bytes = counts_bytes,
    flood_color = key,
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
    VECTOR_VERSION = 0x5645_4301, VECTOR_WORDS = WORDS + (size_of::<Vector>() / 4) as i32,
    PATH_VERSION = 0x5041_5401, PATH_BYTES = size_of::<Path>() as i32,
    NODE_BYTES = 12, REGION_BYTES = 32, RECT_BYTES = 16,
    NEED_PATH = -6, NEED_AREA = -7, NEED_OTHER = -8, NEED_RESULT = -9, NEED_CLIP = -10,
    POLY_BEZIER = 2, POLY_BEZIER_TO = 5, MOVE_TO = 27, FLOOD_FILL = 53, POLY_DRAW = 56,
    BEGIN_PATH = 59, END_PATH = 60, CLOSE_FIGURE = 61, FILL_PATH = 62,
    STROKE_AND_FILL_PATH = 63, STROKE_PATH = 64, FLATTEN_PATH = 65, WIDEN_PATH = 66,
    SELECT_CLIP_PATH = 67, ABORT_PATH = 68, FILL_RGN = 71, FRAME_RGN = 72,
    INVERT_RGN = 73, PAINT_RGN = 74, GRADIENT_FILL = 118,
    INIT_PATH = 0x210, COPY_PATH = 0x211, GET_PATH = 0x212, PATH_TO_REGION = 0x213,
    RECT_RGN = 0x220, ROUND_RGN = 0x221, ELLIPTIC_RGN = 0x222, POLYGON_RGN = 0x223,
    IMPORT_RGN = 0x224, COMBINE_RGN = 0x225, OFFSET_RGN = 0x226, EQUAL_RGN = 0x227,
    PT_IN_RGN = 0x228, RECT_IN_RGN = 0x229, RGN_BOX = 0x22a, REGION_DATA = 0x22b,
    INTERSECT_CLIP = 0x22c, EXCLUDE_CLIP = 0x22d, SELECT_CLIP = 0x22e,
    AREA_OF = 0x22f, SET_RECT_RGN = 0x230,
    RGN_AND = 1, RGN_OR = 2, RGN_XOR = 3, RGN_DIFF = 4, RGN_COPY = 5,
    PT_MOVE = 6, PT_LINE = 2, PT_CURVE = 4, PT_CLOSE = 1,
    ALTERNATE = 1, WINDING = 2,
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
        let mask = if self.masked() { self.extra().clip() } else { 0 };
        let pieces = if mask == 0 { 1 } else { load(mask, 2) as usize };
        if mask != 0 {
            let mut visible = false;
            for i in 0..pieces {
                let p = mask + 32 + i * 16;
                let l = load(p, 0).max(0) as i64;
                let t = load(p, 1).max(0) as i64;
                let r = load(p, 2).min(dst.columns) as i64;
                let b = load(p, 3).min(dst.rows) as i64;
                if l >= r || t >= b {
                    continue;
                }
                if l < h.to && r > h.from && t < v.to && b > v.from {
                    visible = true;
                } else if missed && !bit {
                    // eachPiece takes the greatest answer. A hidden stretch succeeds.
                    return nothing;
                }
            }
            if !visible {
                return nothing;
            }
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
        // context.js orders a moving copy by band and then by span. A stretch
        // snapshots the current source for each piece, including earlier writes.
        let up = boolean && self.y > self.src_y;
        let back = boolean && self.x > self.src_x;
        let mut i = 0;
        while i < pieces {
            let mut end = i + 1;
            if mask != 0 && up != back {
                let start = if up { pieces - 1 - i } else { i };
                let y = load(mask + 32 + start * 16, 1);
                while end < pieces {
                    let index = if up { pieces - 1 - end } else { end };
                    if load(mask + 32 + index * 16, 1) != y {
                        break;
                    }
                    end += 1;
                }
            }
            for j in i..end {
                let mut across = h;
                let mut down = v;
                if mask != 0 {
                    let k = if up == back { j } else { end - 1 - (j - i) };
                    let p = mask + 32 + (if up { pieces - 1 - k } else { k }) * 16;
                    across.clip(load(p, 0) as i64, load(p, 2) as i64);
                    down.clip(load(p, 1) as i64, load(p, 3) as i64);
                    if across.from >= across.to || down.from >= down.to {
                        continue;
                    }
                }
                if save {
                    for y in v.first..v.past {
                        for x in h.first..h.past {
                            *(source.offset(x, y) as *mut u32) = src.raw(x, y);
                        }
                    }
                }
                self.transfer(across, down, source, bit, movable, use_src, use_pattern, table);
            }
            i = end;
        }
        1
    }
}

unsafe fn run(word: u32, scratch: u32, bytes: u32, query: u32) -> i32 {
    let at = word as u64 * 4;
    if !valid(at, size_of::<Call>() as u32) {
        return BAD_RECORD;
    }
    let call = &mut *(at as *mut Call);
    if call.clipped > 1 {
        return BAD_RECORD;
    }
    if call.version == VECTOR_VERSION as u32 {
        if !valid(at, VECTOR_WORDS as u32 * 4) {
            return BAD_RECORD;
        }
        return call.vector_call(at, scratch as u64 * 4, bytes, query);
    }
    if call.version != VERSION as u32 {
        return BAD_RECORD;
    }
    if query == 2 { 0 } else { call.execute(at, scratch as u64 * 4, bytes, query != 0) }
}

#[no_mangle]
pub unsafe extern "C" fn draw(word: u32, scratch: u32, bytes: u32) -> i32 {
    run(word, scratch, bytes, 0)
}

#[no_mangle]
pub unsafe extern "C" fn room_bytes(word: u32) -> i32 {
    run(word, 0, 0, 1)
}

#[no_mangle]
pub unsafe extern "C" fn output_bytes(word: u32) -> i32 {
    run(word, 0, 0, 2)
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
                if direct && !call.masked() {
                    let from = row + left as usize * 4;
                    let dest = to + (left + dx) as usize * 4;
                    copy(from as *const u8, dest as *mut u8, (right - left) as usize * 4);
                    continue;
                }
                for x in left..right {
                    if !call.admits((x + dx) as i32, (y + dy) as i32) {
                        continue;
                    }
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
            if !call.admits((x + i as i64 + dx) as i32, (y + dy) as i32) {
                continue;
            }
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
        let multi = matches!(call.operation, POLY_POLYGON | POLY_POLYLINE)
            || call.operation == POLYGON_RGN && self.ring_count != 0;
        let array = multi || matches!(call.operation, POLYLINE | POLYLINE_TO | POLYGON
            | POLYGON_RGN | POLY_BEZIER | POLY_BEZIER_TO | POLY_DRAW);
        let typed = call.operation == POLY_DRAW;
        let curves = matches!(call.operation, POLY_BEZIER | POLY_BEZIER_TO);
        let custom = call.style() == USER_STYLE && call.geometric();
        if self.inputs_ready > 1 || self.dash_count > 16 || custom != (self.dash_count != 0)
            || !array && self.point_count != 0 || !multi && self.ring_count != 0
            || self.point_count > u32::MAX / 8
        {
            return BAD_RECORD;
        }
        if multi && (self.ring_count == 0 || self.ring_count > 65536 || self.counts() == 0)
            || array && self.points() == 0 && !(typed && self.point_count == 0)
            || typed && self.point_count > 0 && self.counts() == 0
            || curves && (self.point_count == 0
                || self.point_count % 3 != (call.operation == POLY_BEZIER) as u32)
            || array && !multi && !typed && !curves && call.operation != POLYLINE_TO
                && (self.point_count as i32) < 2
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
        if (array && !(typed && self.point_count == 0) || custom || tile) && self.inputs_ready == 0
            || self.point_count * 8 > pb
            || self.ring_count * 4 > cb || self.dash_count * 4 > db
            || typed && self.point_count > cb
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
            && !overlap(at, bytes, command, self.command_bytes())
            && (self.version != VECTOR_VERSION as u32 || !self.extra().hits(at, bytes))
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
        if self.geometric() && (self.operation != WIDEN_PATH || self.wide()) {
            self.constant_alpha & 0xf00
        } else { 0 }
    }

    fn join(&self) -> u32 {
        if self.geometric() && (self.operation != WIDEN_PATH || self.wide()) {
            self.constant_alpha & 0xf000
        } else { 0 }
    }

    fn miter(&self) -> f64 {
        if self.src_background == 0 { 10.0 } else { f32::from_bits(self.src_background) as f64 }
    }

    fn clip_l(&self) -> i32 {
        if self.operation == WIDEN_PATH { return self.left; }
        if self.clipped == 0 { 0 } else { self.left.max(0) }
    }

    fn clip_t(&self) -> i32 {
        if self.operation == WIDEN_PATH { return self.top; }
        if self.clipped == 0 { 0 } else { self.top.max(0) }
    }

    fn clip_r(&self) -> i32 {
        if self.operation == WIDEN_PATH { return self.right; }
        if self.clipped == 0 { self.dest.columns } else { self.right.min(self.dest.columns) }
    }

    fn clip_b(&self) -> i32 {
        if self.operation == WIDEN_PATH { return self.bottom; }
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

    unsafe fn check_ink(&self, command: u64, room: u64, capacity: u32, pixels: bool) -> i32 {
        if pixels {
            if self.dest.id == 0 {
                return 0;
            }
            let ok = self.dest.check(command, false);
            if ok < 0 {
                return ok;
            }
            if self.conflict(command, room, capacity, false) {
                return BAD_RECORD;
            }
        }
        if self.opaque > 1
            || self.per_pixel > i32::MAX as u32 || !self.miter().is_finite()
            || self.miter() < 1.0 || pixels && self.rop == 0 || self.rop > 16 || self.mode > 2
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
        if pixels && self.dest.ready != 0 && self.dest.matches != 0
            && *(self.dest.cache() as *const u32) > SLOTS as u32
        {
            return BAD_RECORD;
        }
        1
    }

    unsafe fn draw_shape(&mut self, command: u64, room: u64, capacity: u32, measure: bool) -> i32 {
        let ok = self.check_ink(command, room, capacity, true);
        if ok != 1 {
            return ok;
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
        if self.node_source() {
            return point(node(base, index));
        }
        let shape = self.shape();
        if self.moving() && index == 0 {
            return self.current();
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
        if !self.admits(x, y) {
            return;
        }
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
        if !solid || self.masked() {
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
            let distance = y as f64 + 0.5 - ay;
            let crossing = if self.operation == WIDEN_PATH {
                ax + distance * (bx - ax) / (by - ay)
            } else {
                ax + distance / (by - ay) * (bx - ax)
            };
            let x = ceiling(crossing - 0.5).max(left_edge);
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
        let winding = stroke || self.mode == 2 && (self.node_source()
            || matches!(self.operation, POLYGON | POLY_POLYGON));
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
            } else if self.node_source() {
                let mut first = start;
                while first < start + n {
                    let end = figure_end(base, first, start + n);
                    let mut a = point(node(base, end - 1));
                    for j in first..end {
                        let z = point(node(base, j));
                        self.edge(band, top, a.x, a.y, z.x, z.y);
                        a = z;
                    }
                    first = end;
                }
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

// A region in memory is also its GetRegionData answer. All word access except the
// aligned command and path header may be unaligned, including a guest's POINT array.
#[inline(always)]
unsafe fn load(at: usize, offset: usize) -> i32 {
    read_unaligned(at.wrapping_add(offset * 4) as *const i32)
}

#[inline(always)]
unsafe fn store(at: usize, offset: usize, value: i32) {
    write_unaligned(at.wrapping_add(offset * 4) as *mut i32, value);
}

unsafe fn rect(at: usize, l: i32, t: i32, r: i32, b: i32) {
    store(at, 0, l);
    store(at, 1, t);
    store(at, 2, r);
    store(at, 3, b);
}

unsafe fn region_end(at: usize) -> usize {
    at + REGION_BYTES as usize + load(at, 2) as usize * RECT_BYTES as usize
}

unsafe fn same_band(a: usize, b: usize, count: usize) -> bool {
    for i in 0..count {
        if load(a, i * 4) != load(b, i * 4) || load(a, i * 4 + 2) != load(b, i * 4 + 2) {
            return false;
        }
    }
    true
}

// Every band has strictly separated runs. Neighbouring bands must differ, even
// when the number of intervals agrees. This makes byte comparison sufficient.
unsafe fn region_check(at: usize, bytes: u32, need: i32) -> i32 {
    if bytes < 32 {
        return need;
    }
    let count = load(at, 2) as u32;
    if load(at, 0) != 32 || load(at, 1) != 1 || count > (i32::MAX as u32 - 32) / 16
        || load(at, 3) as u32 != count * 16
    {
        return BAD_RECORD;
    }
    if bytes < 32 + count * 16 {
        return need;
    }
    let mut l = if count == 0 { 0 } else { i32::MAX };
    let mut r = if count == 0 { 0 } else { i32::MIN };
    let mut b = 0;
    let t = if count == 0 { 0 } else { load(at, 9) };
    let mut p = at + 32;
    let end = region_end(at);
    let mut previous = p;
    while p < end {
        let start = p;
        let y = load(p, 1);
        let past = load(p, 3);
        if y >= past || start != at + 32 && y < b {
            return BAD_RECORD;
        }
        let mut last = i32::MIN;
        l = l.min(load(p, 0));
        while p < end && load(p, 1) == y {
            let from = load(p, 0);
            let to = load(p, 2);
            if from >= to || p != start && from <= last || load(p, 3) != past {
                return BAD_RECORD;
            }
            last = to;
            p += 16;
        }
        if b == y && start - previous == p - start && same_band(previous, start, (p - start) / 16) {
            return BAD_RECORD;
        }
        previous = start;
        r = r.max(last);
        b = past;
    }
    if load(at, 4) == l && load(at, 5) == t && load(at, 6) == r && load(at, 7) == b {
        1
    } else {
        BAD_RECORD
    }
}

unsafe fn containing_rect(at: usize, x: i32, y: i32) -> usize {
    let mut low = 0;
    let n = load(at, 2) as usize;
    let mut high = n;
    while low < high {
        let mid = (low + high) / 2;
        let p = at + 32 + mid * 16;
        if load(p, 3) <= y || load(p, 1) <= y && load(p, 2) <= x {
            low = mid + 1;
        } else {
            high = mid;
        }
    }
    let p = at + 32 + low * 16;
    if low < n && load(p, 1) <= y && load(p, 0) <= x { p } else { 0 }
}

unsafe fn contains(at: usize, x: i32, y: i32) -> bool {
    containing_rect(at, x, y) != 0
}

// FrameRgn intersects four translated copies. A run straddling signed
// overflow is inverted by offsetArea and disappears when converted to bands.
unsafe fn shifted(at: usize, x: i32, y: i32, dx: i32, dy: i32) -> bool {
    let p = containing_rect(at, x.wrapping_sub(dx), y.wrapping_sub(dy));
    p != 0 && load(p, 0).wrapping_add(dx) < load(p, 2).wrapping_add(dx)
        && load(p, 1).wrapping_add(dy) < load(p, 3).wrapping_add(dy)
}

impl Vector {
    fn path(&self) -> usize { address(self.path_lo, self.path_hi) as usize }
    fn area(&self) -> usize { address(self.area_lo, self.area_hi) as usize }
    fn other(&self) -> usize { address(self.other_lo, self.other_hi) as usize }
    fn result(&self) -> usize { address(self.result_lo, self.result_hi) as usize }
    fn clip(&self) -> usize { address(self.clip_lo, self.clip_hi) as usize }

    #[inline(always)]
    fn binding(&self, index: usize) -> usize {
        self as *const Self as usize + index * 16
    }

    fn hits(&self, at: u64, size: u32) -> bool {
        unsafe {
            for i in 0..5 {
                let p = self.binding(i);
                let bytes = load(p, 2) as u32;
                let start = read_unaligned(p as *const u64);
                if bytes != 0 && overlap(at, size, start, bytes) {
                    return true;
                }
            }
        }
        false
    }

    fn needs(&self, n: u32) -> bool {
        self.result_ready == 0 || self.result_bytes < n
    }
}

impl Call {
    fn command_bytes(&self) -> u32 {
        if self.version == VECTOR_VERSION as u32 { VECTOR_WORDS as u32 * 4 }
        else { WORDS as u32 * 4 }
    }

    // Only run can enter a vector call, after checking the whole extended record.
    fn extra(&self) -> &Vector {
        unsafe { &*((self as *const Self as usize + size_of::<Call>()) as *const Vector) }
    }

    fn masked(&self) -> bool {
        self.version == VECTOR_VERSION as u32 && self.extra().clip() != 0
    }

    unsafe fn admits(&self, x: i32, y: i32) -> bool {
        !self.masked() || contains(self.extra().clip(), x, y)
    }

    fn transfer_call(&self) -> bool {
        matches!(self.operation, BIT_BLT | STRETCH_BLT | TRANSPARENT_BLT | ALPHA_BLEND
            | DECODE_DIB | ENCODE_DIB | SET_DIBITS_TO_DEVICE)
    }

    fn recordable(&self) -> bool {
        matches!(self.operation, MOVE_TO | LINE_TO | POLYLINE_TO | POLYLINE | POLY_POLYLINE
            | POLYGON | POLY_POLYGON | POLY_BEZIER | POLY_BEZIER_TO | POLY_DRAW | RECTANGLE
            | ELLIPSE | ROUND_RECT | ARC | ARC_TO | ANGLE_ARC | PIE | CHORD)
    }

    // The full declared ranges are exclusive. Combine and offset may replace an
    // input region exactly, since the sweep finishes in scratch before publication.
    unsafe fn bindings(&self, at: u64, room: u64, capacity: u32, query: u32) -> i32 {
        let v = self.extra();
        let size = self.command_bytes();
        let transfer = self.transfer_call();
        if v.advanced > 1 || capacity > i32::MAX as u32 || capacity != 0
            && (!valid(room, capacity) || overlap(at, size, room, capacity))
        {
            return BAD_RECORD;
        }
        for i in 0..5 {
            let p = v.binding(i);
            let base = read_unaligned(p as *const u64);
            let n = load(p, 2) as u32;
            let ready = load(p, 3) as u32;
            if base == 0 && n == 0 && ready == 0 {
                continue;
            }
            if ready > 1 || !valid(base, n) || base + n as u64 > usize::MAX as u64
                || i == 0 && base & 3 != 0
                || overlap(base, n, at, size) || capacity != 0 && overlap(base, n, room, capacity)
            {
                return BAD_RECORD;
            }
            for j in 0..i {
                let q = v.binding(j);
                let start = read_unaligned(q as *const u64);
                let len = load(q, 2) as u32;
                if len == 0 || !overlap(base, n, start, len) {
                    continue;
                }
                let same = base == start && n == len && j > 0;
                let replaces = i == 3 && matches!(self.operation, COMBINE_RGN | OFFSET_RGN
                    | SELECT_CLIP_PATH | INTERSECT_CLIP | EXCLUDE_CLIP | SELECT_CLIP);
                if !same || j == 3 || i == 3 && !replaces {
                    return BAD_RECORD;
                }
            }
        }
        for i in 0..(if transfer { 2 } else { 1 }) {
            let s = if i == 0 { &self.dest } else { &self.src };
            if s.id == 0 {
                if s.bytes != 0 || s.entries != 0 || s.matches != 0 {
                    return BAD_RECORD;
                }
                continue;
            }
            if !s.storage_valid(at) || s.hits_data(at, size) || s.hits_cache(at, size)
                || capacity != 0 && (s.hits_data(room, capacity) || s.hits_cache(room, capacity))
                || v.hits(s.start(), s.bytes) || s.entries != 0 && v.hits(s.palette(), s.entries * 4)
                || s.matches != 0 && v.hits(s.cache(), MATCH_BYTES as u32)
            {
                return BAD_RECORD;
            }
        }
        if !transfer {
            let s = self.shape();
            let mut last = 0;
            while last < 3 {
                let p = s as *const Shape as usize + last * 16;
                let base = read_unaligned(p as *const u64);
                let n = load(p, 2) as u32;
                if !self.input_clear(at, room, capacity, base, n) {
                    return BAD_RECORD;
                }
                for j in 0..last {
                    let q = s as *const Shape as usize + j * 16;
                    let len = load(q, 2) as u32;
                    if !(self.operation == GET_PATH && last == 1) && len != 0 && n != 0
                        && overlap(base, n, read_unaligned(q as *const u64), len)
                    {
                        return BAD_RECORD;
                    }
                }
                last += 1;
            }
        }
        if v.path() != 0 {
            if v.path_ready == 0 || v.path_bytes < PATH_BYTES as u32 {
                return NEED_PATH;
            }
            if self.operation != INIT_PATH {
                let ok = (*(v.path() as *const Path)).check(v.path_bytes);
                if ok != 1 {
                    return ok;
                }
            }
        }
        if v.area() != 0 {
            if v.area_ready == 0 {
                return NEED_AREA;
            }
            if !matches!(self.operation, IMPORT_RGN | AREA_OF) {
                let ok = region_check(v.area(), v.area_bytes, NEED_AREA);
                if ok != 1 {
                    return ok;
                }
            }
        }
        if v.other() != 0 {
            if v.other_ready == 0 {
                return NEED_OTHER;
            }
            let ok = region_check(v.other(), v.other_bytes, NEED_OTHER);
            if ok != 1 {
                return ok;
            }
        }
        if v.clip() != 0 {
            if v.clip_ready == 0 {
                return NEED_CLIP;
            }
            let ok = region_check(v.clip(), v.clip_bytes, NEED_CLIP);
            if ok != 1 {
                return ok;
            }
            if matches!(self.operation, DECODE_DIB | ENCODE_DIB) {
                return UNSUPPORTED;
            }
        }
        if query == 0 && v.result() != 0 && v.result_ready == 0 {
            return NEED_RESULT;
        }
        1
    }

    unsafe fn vector_call(&mut self, at: u64, room: u64, capacity: u32, query: u32) -> i32 {
        let ok = self.bindings(at, room, capacity, query);
        if ok != 1 {
            return ok;
        }
        let op = self.operation;
        let state = self.extra().path() as *mut Path;
        let open = !state.is_null() && op != INIT_PATH && (*state).path_state == 1;
        if matches!(op, INIT_PATH | COPY_PATH | GET_PATH | BEGIN_PATH..=ABORT_PATH
            | PATH_TO_REGION | MOVE_TO) || open && self.recordable()
        {
            if state.is_null() {
                return NEED_PATH;
            }
            return self.path_call(at, room, capacity, query, &mut *state);
        }
        if matches!(op, RECT_RGN..=SET_RECT_RGN) {
            return self.region_call(at, room, capacity, query);
        }
        if matches!(op, FILL_RGN..=PAINT_RGN | FLOOD_FILL | GRADIENT_FILL) {
            return self.paint_area(at, room, capacity, query);
        }
        if matches!(op, POLY_BEZIER | POLY_BEZIER_TO | POLY_DRAW) {
            return self.direct_curve(at, room, capacity, query);
        }
        if query == 2 {
            return 0;
        }
        let answer = self.execute(at, room, capacity, query != 0);
        if answer == 1 && query == 0 && !state.is_null() && self.moving() {
            (*state).position_x = self.shape().current_x;
            (*state).position_y = self.shape().current_y;
        }
        answer
    }
}

#[inline(always)]
unsafe fn point(at: usize) -> Point {
    Point { x: load(at, 0) as f64, y: load(at, 1) as f64 }
}

#[inline(always)]
fn node(base: usize, i: u32) -> usize {
    base + i as usize * NODE_BYTES as usize
}

unsafe fn emit(base: usize, i: u32, x: f64, y: f64, kind: i32) {
    if base != 0 {
        let p = node(base, i);
        store(p, 0, rounded(x) as i64 as i32);
        store(p, 1, rounded(y) as i64 as i32);
        store(p, 2, kind);
    }
}

unsafe fn close_node(base: usize, count: u32) {
    if base != 0 {
        let last = node(base, count - 1);
        store(last, 2, load(last, 2) | PT_CLOSE);
    }
}

fn path_size(n: u32) -> u32 {
    PATH_BYTES as u32 + n * NODE_BYTES as u32
}

impl Path {
    fn nodes(&self) -> usize {
        self as *const Path as usize + PATH_BYTES as usize
    }

    fn reset(&mut self, state: u32) {
        self.path_version = PATH_VERSION as u32;
        self.path_state = state;
        self.path_count = 0;
        self.phase = 0;
        self.start_index = 0;
    }

    unsafe fn check(&self, bytes: u32) -> i32 {
        let n = self.path_count;
        if self.path_version != PATH_VERSION as u32 || self.path_state > 2
            || self.phase > 2 || n > MAX_VERTICES || self.path_state == 0 && n != 0
            || self.phase == 0 && self.start_index != 0
            || self.phase != 0 && self.start_index >= n
        {
            return BAD_RECORD;
        }
        if path_size(n) > bytes {
            return NEED_PATH;
        }
        let mut i = 0;
        let mut start = 0;
        let mut active = false;
        let mut restart = false;
        let base = self.nodes();
        while i < n {
            let kind = load(node(base, i), 2);
            if kind == PT_MOVE {
                start = i;
                active = true;
            } else if !active {
                return BAD_RECORD;
            } else if kind == PT_CURVE && i + 2 < n
                && load(node(base, i + 1), 2) == PT_CURVE
                && load(node(base, i + 2), 2) & !1 == PT_CURVE
            {
                i += 2;
            } else if kind & !1 != PT_LINE {
                return BAD_RECORD;
            }
            if load(node(base, i), 2) & PT_CLOSE != 0 {
                active = false;
                restart |= start == self.start_index;
            }
            i += 1;
        }
        if self.phase == 1 && (!active || self.start_index != start || start + 1 >= n)
            || self.phase == 2 && !restart
        {
            return BAD_RECORD;
        }
        1
    }

    unsafe fn flatten(&self, out: usize) -> i32 {
        self.walk(out, false).0
    }

    // Measure the exact polygon range while counting the rounded samples. A
    // control point is not an edge, and every filled figure closes implicitly.
    #[inline(always)]
    unsafe fn walk(&self, out: usize, region: bool) -> (i32, u64) {
        let base = self.nodes();
        let mut start = 0;
        let mut first = base;
        let mut range = 0;
        let mut n = 0;
        let mut i = 0;
        while i < self.path_count {
            let p = node(base, i);
            let kind = load(p, 2) & !1;
            if kind == PT_CURVE {
                let (added, span) = walk_cubic(out, n, point(p - 12), point(p), point(p + 12),
                    point(p + 24), region, range);
                if added < 0 {
                    return (added, 0);
                }
                range = span;
                n += added as u32;
                i += 2;
            } else {
                if n == MAX_VERTICES {
                    return (UNSUPPORTED, 0);
                }
                if kind == PT_MOVE {
                    start = n;
                    first = p;
                } else if region {
                    range = edge_range(range, point(p - 12), point(p));
                }
                emit(out, n, load(p, 0) as f64, load(p, 1) as f64, kind);
                n += 1;
            }
            if region {
                if i + 1 == self.path_count || load(node(base, i + 1), 2) == PT_MOVE {
                    range = edge_range(range, point(node(base, i)), point(first));
                }
                if range == u64::MAX {
                    return (0, 0);
                }
            }
            if load(node(base, i), 2) & PT_CLOSE != 0 && n > start + 1 {
                close_node(out, n);
            }
            i += 1;
        }
        (n as i32, range)
    }
}

// Both passes omit the first point and consecutive duplicates. In particular a
// degenerate cubic can contribute no line at all, even if its last type closes.
#[inline(always)]
unsafe fn cubic(out: usize, n: u32, a: Point, b: Point, c: Point, d: Point) -> i32 {
    walk_cubic(out, n, a, b, c, d, false, 0).0
}

#[inline(always)]
unsafe fn walk_cubic(out: usize, n: u32, a: Point, b: Point, c: Point, d: Point,
    region: bool, mut range: u64) -> (i32, u64)
{
    let reach = hypotenuse(b.x - a.x, b.y - a.y) + hypotenuse(c.x - b.x, c.y - b.y)
        + hypotenuse(d.x - c.x, d.y - c.y);
    let steps = ceiling(reach / 2.0).max(1) as u32;
    if steps > MAX_VERTICES {
        return (UNSUPPORTED, 0);
    }
    let mut prev = a;
    let mut next = n;
    for i in 1..=steps {
        let t = i as f64 / steps as f64;
        let u = 1.0 - t;
        let w = u * u * u;
        let x = 3.0 * u * u * t;
        let y = 3.0 * u * t * t;
        let z = t * t * t;
        let p = Point {
            x: rounded(w * a.x + x * b.x + y * c.x + z * d.x),
            y: rounded(w * a.y + x * b.y + y * c.y + z * d.y),
        };
        if !p.same(prev) {
            if next == MAX_VERTICES {
                return (UNSUPPORTED, 0);
            }
            if region {
                range = edge_range(range, prev, p);
                if range == u64::MAX {
                    return (0, range);
                }
            }
            emit(out, next, p.x, p.y, PT_LINE);
            next += 1;
            prev = p;
        }
    }
    ((next - n) as i32, range)
}

impl Call {
    #[inline(always)]
    unsafe fn current(&self) -> Point {
        if self.version == VECTOR_VERSION as u32 && self.extra().path() != 0 {
            let path = &*(self.extra().path() as *const Path);
            Point { x: path.position_x as f64, y: path.position_y as f64 }
        } else {
            Point { x: self.shape().current_x as f64, y: self.shape().current_y as f64 }
        }
    }

    unsafe fn position(&mut self, x: i32, y: i32) {
        let shape = &mut *core::ptr::from_mut(&mut self.src).cast::<Shape>();
        shape.current_x = x;
        shape.current_y = y;
    }

    unsafe fn failure(&self, query: u32, code: u32) -> i32 {
        if query != 0 {
            return 0;
        }
        let tail = (self as *const Call as usize + size_of::<Call>()) as *mut Vector;
        (*tail).last_error = code;
        if self.operation == GET_PATH { -1 } else { 0 }
    }

    unsafe fn path_call(&mut self, at: u64, room: u64, capacity: u32, query: u32,
        path: &mut Path) -> i32
    {
        let op = self.operation;
        let v = self.extra();
        if op == COPY_PATH {
            let len = path_size(path.path_count);
            if query != 0 {
                return if query == 2 { len as i32 } else { 0 };
            }
            if v.needs(len) {
                return NEED_RESULT;
            }
            copy(path as *const Path as *const u8, v.result() as *mut u8, len as usize);
            return 1;
        }
        if matches!(op, INIT_PATH | BEGIN_PATH | ABORT_PATH | MOVE_TO | END_PATH | CLOSE_FIGURE) {
            if matches!(op, END_PATH | CLOSE_FIGURE) && path.path_state != 1 {
                return self.failure(query, 1003);
            }
            let previous = op == MOVE_TO && v.result() != 0;
            if query != 0 {
                return if query == 2 && previous { 8 } else { 0 };
            }
            if previous && v.needs(8) {
                return NEED_RESULT;
            }
            if op == INIT_PATH {
                path.reset(0);
                path.position_x = self.shape().current_x;
                path.position_y = self.shape().current_y;
            } else if op == MOVE_TO {
                if previous {
                    store(v.result(), 0, path.position_x);
                    store(v.result(), 1, path.position_y);
                }
                path.position_x = self.x;
                path.position_y = self.y;
                if path.path_state == 1 {
                    path.phase = 0;
                    path.start_index = 0;
                }
                self.position(self.x, self.y);
            } else if op == END_PATH {
                path.path_state = 2;
            } else if op == CLOSE_FIGURE {
                if path.phase == 1 {
                    close_node(path.nodes(), path.path_count);
                    path.phase = 2;
                }
            } else {
                path.reset((op == BEGIN_PATH) as u32);
            }
            return 1;
        }
        if self.recordable() {
            if op == ANGLE_ARC && (self.width < 0 || !f32::from_bits(self.src_x as u32).is_finite()
                || !f32::from_bits(self.src_y as u32).is_finite())
            {
                return 0;
            }
            let ok = self.shape().check(self, at, room, capacity);
            if ok != 1 {
                return ok;
            }
            if self.mode > 2 || self.shape().point_count > MAX_VERTICES {
                return UNSUPPORTED;
            }
            let n = self.record(path, 0, false);
            if n < 0 {
                return n;
            }
            let size = path_size(n as u32);
            if query != 0 {
                return if query == 2 { size as i32 } else { 0 };
            }
            if size > self.extra().path_bytes {
                return NEED_PATH;
            }
            let out = path.nodes();
            let answer = self.record(path, out, false);
            self.position(path.position_x, path.position_y);
            return answer;
        }
        if path.path_state != 2 {
            return self.failure(query, 1003);
        }
        if op == GET_PATH {
            let s = self.shape();
            let n = path.path_count;
            if s.point_count == 0 {
                return if query == 0 { n as i32 } else { 0 };
            }
            if (s.point_count as i32) < n as i32 || s.points() == 0 || s.counts() == 0 {
                return self.failure(query, 87);
            }
            if s.inputs_ready > 1 {
                return BAD_RECORD;
            }
            if query != 0 {
                return if query == 2 { n as i32 * 9 } else { 0 };
            }
            if s.inputs_ready == 0 || s.points_bytes < n * 8 || s.counts_bytes < n {
                return NEED_DEST;
            }
            for i in 0..n {
                let p = node(path.nodes(), i);
                copy(p as *const u8, (s.points() + i as u64 * 8) as *mut u8, 8);
            }
            // GetPath writes the types last even when the guest buffers overlap.
            for i in 0..n {
                let p = node(path.nodes(), i);
                *((s.counts() + i as u64) as *mut u8) = load(p, 2) as u8;
            }
            return n as i32;
        }
        if op == SELECT_CLIP_PATH && !(1..=5).contains(&v.combine) {
            return self.failure(query, 87);
        }
        if matches!(op, PATH_TO_REGION | SELECT_CLIP_PATH) {
            if path.path_count == 0 {
                if query == 0 {
                    path.reset(0);
                }
                return 0;
            }
            return self.path_region(path, room, capacity, query);
        }
        let flat = path.flatten(0);
        if flat < 0 {
            return flat;
        }
        let n = flat as u32;
        let bytes = n * NODE_BYTES as u32;
        if op == FLATTEN_PATH {
            if query != 0 {
                return if query == 2 { path_size(n) as i32 } else { bytes as i32 };
            }
            if path_size(n) > v.path_bytes {
                return NEED_PATH;
            }
            if capacity < bytes {
                return NEED_ROOM;
            }
            if n != 0 {
                path.flatten(room as usize);
                copy(room as *const u8, path.nodes() as *mut u8, bytes as usize);
            }
            path.reset(2);
            path.path_count = n;
            return 1;
        }
        let ok = self.check_ink(at, room, capacity, op != WIDEN_PATH);
        if ok != 1 {
            return ok;
        }
        if op == WIDEN_PATH {
            return self.widen(path, n, room, capacity, query);
        }
        let need = self.figure_room(n);
        if need < 0 {
            return need;
        }
        if query != 0 {
            return if query == 2 { 0 } else { need };
        }
        if self.dest.ready == 0 {
            return NEED_DEST;
        }
        if capacity < need as u32 {
            return NEED_ROOM;
        }
        if n != 0 {
            path.flatten(room as usize);
            self.paint_nodes(room as usize, n);
        }
        path.reset(0);
        1
    }
}

impl Call {
    // A move is lazy. phase 1 continues the last figure, 2 uses the last closed
    // figure's start. PolyDraw failure can restore a restart from an older figure.
    unsafe fn record(&mut self, state: *mut Path, out: usize, direct: bool) -> i32 {
        let op = self.operation;
        let s = self.shape();
        let mut n = if direct { 0 } else { (*state).path_count };
        let mut phase = if direct { 0 } else { (*state).phase };
        let mut start = if direct { 0 } else { (*state).start_index };
        let began = if direct { self.current() } else {
            Point { x: (*state).position_x as f64, y: (*state).position_y as f64 }
        };
        let mut pos = began;
        let mut answer = 1;
        if matches!(op, RECTANGLE | ELLIPSE | ROUND_RECT) {
            let count = self.record_box(out, n);
            if count > 0 {
                n += count;
                phase = 0;
            }
        } else if matches!(op, ARC | CHORD | PIE | ANGLE_ARC | ARC_TO) {
            let joined = matches!(op, ARC_TO | ANGLE_ARC);
            if joined && phase != 1 {
                let p = if phase == 2 { point(node((*state).nodes(), start)) } else { pos };
                start = n;
                emit(out, n, p.x, p.y, PT_MOVE);
                n += 1;
            }
            let count = self.record_arc(out, n, joined);
            if count < 0 {
                return count;
            }
            if count > 0 {
                n += count as u32;
                phase = joined as u32;
                if joined && out != 0 {
                    pos = point(node(out, n - 1));
                }
            }
        } else if matches!(op, POLYGON | POLY_POLYGON | POLYLINE | POLY_POLYLINE | POLY_BEZIER) {
            let mut first = 0;
            let closed = matches!(op, POLYGON | POLY_POLYGON);
            for ring in 0..s.ring_count.max(1) {
                let count = if s.ring_count == 0 { s.point_count } else { s.ring_size(ring) };
                if count > 1 {
                    let p = s.points() as usize + first * 8;
                    emit(out, n, load(p, 0) as f64, load(p, 1) as f64, PT_MOVE);
                    n += 1;
                    if direct {
                        let mut i = 1;
                        while i < count {
                            let q = p + i as usize * 8;
                            let added = cubic(out, n, point(q - 8), point(q), point(q + 8),
                                point(q + 16));
                            if added < 0 {
                                return added;
                            }
                            n += added as u32;
                            i += 3;
                        }
                    } else {
                        let kind = if op == POLY_BEZIER { PT_CURVE } else { PT_LINE };
                        for i in 1..count {
                            let q = point(p + i as usize * 8);
                            emit(out, n, q.x, q.y, kind);
                            n += 1;
                        }
                        if closed {
                            close_node(out, n);
                        }
                    }
                }
                first += count as usize;
            }
            phase = 0;
        } else {
            let mut figure = began;
            let count = if op == LINE_TO { 1 } else { s.point_count };
            let mut i = 0;
            while i < count {
                let p = s.points() as usize + i as usize * 8;
                let kind = if op == POLY_DRAW { *((s.counts() + i as u64) as *const u8) as i32 }
                    else if op == POLY_BEZIER_TO { PT_CURVE } else { PT_LINE };
                if kind == PT_MOVE {
                    pos = point(p);
                    figure = pos;
                    phase = 0;
                    i += 1;
                    continue;
                }
                let curve = kind == PT_CURVE && i + 2 < count && (op == POLY_BEZIER_TO
                    || *((s.counts() + i as u64 + 1) as *const u8) == PT_CURVE as u8
                    && *((s.counts() + i as u64 + 2) as *const u8) & !1 == PT_CURVE as u8);
                if kind & !1 != PT_LINE && !curve {
                    pos = began;
                    phase = 0;
                    if !direct && (*state).phase == 2 {
                        phase = 2;
                        start = (*state).start_index;
                    }
                    answer = 0;
                    break;
                }
                if phase != 1 {
                    // This call can itself have started and closed the figure.
                    // A dry run has neither the new point nor space for it yet.
                    let a = if phase == 2 && out != 0 { point(node(out, start)) } else { pos };
                    start = n;
                    emit(out, n, a.x, a.y, PT_MOVE);
                    n += 1;
                    phase = 1;
                }
                if curve {
                    if direct {
                        if n > MAX_VERTICES {
                            return UNSUPPORTED;
                        }
                        let added = cubic(out, n, pos, point(p), point(p + 8), point(p + 16));
                        if added < 0 {
                            return added;
                        }
                        n += added as u32;
                    } else {
                        for j in 0..3 {
                            let a = point(p + j * 8);
                            emit(out, n, a.x, a.y, PT_CURVE);
                            n += 1;
                        }
                    }
                    pos = point(p + 16);
                    i += 2;
                } else {
                    pos = if op == LINE_TO { Point { x: self.x as f64, y: self.y as f64 } }
                        else { point(p) };
                    emit(out, n, pos.x, pos.y, PT_LINE);
                    n += 1;
                }
                if op == POLY_DRAW && *((s.counts() + i as u64) as *const u8) & 1 != 0 {
                    if direct {
                        emit(out, n, figure.x, figure.y, PT_LINE);
                        n += 1;
                        phase = 0;
                    } else {
                        close_node(out, n);
                        phase = 2;
                    }
                }
                i += 1;
            }
        }
        if n > MAX_VERTICES {
            return UNSUPPORTED;
        }
        if out == 0 {
            return n as i32;
        }
        if !direct {
            (*state).phase = phase;
            (*state).start_index = if phase == 0 { 0 } else { start };
            (*state).path_count = n;
        }
        if !state.is_null() {
            (*state).position_x = pos.x as i32;
            (*state).position_y = pos.y as i32;
        }
        if direct {
            self.position(pos.x as i32, pos.y as i32);
        }
        answer
    }

    unsafe fn record_box(&self, out: usize, n: u32) -> u32 {
        let (l, t, mut r, mut b) = self.corners();
        if self.extra().advanced == 0 {
            if l == r || t == b {
                return 0;
            }
            r -= 1;
            b -= 1;
        }
        let ellipse = self.operation == ELLIPSE;
        let round = self.operation == ROUND_RECT && self.src_x != 0 && self.src_y != 0;
        let count = if ellipse { 13 } else if round { 16 } else { 4 };
        if out == 0 {
            return count;
        }
        let rx = if ellipse { (r - l) as f64 / 2.0 }
            else { ((self.src_x as i64).abs().min(r - l) / 2) as f64 };
        let ry = if ellipse { (b - t) as f64 / 2.0 }
            else { ((self.src_y as i64).abs().min(b - t) / 2) as f64 };
        let quarter = 4.0 * (core::f64::consts::SQRT_2 - 1.0) / 3.0;
        for i in 0..count {
            let j = if self.mode == 2 { count - i - 1 } else { i };
            if !ellipse && !round {
                let x = if j == 0 || j == 3 { r } else { l };
                let y = if j < 2 { t } else { b };
                emit(out, n + i, x as f64, y as f64, if i == 0 { PT_MOVE } else { PT_LINE });
                continue;
            }
            let corner = if round { j / 4 } else { (j / 3).min(3) };
            let step = j - corner * if round { 4 } else { 3 };
            let k = if corner & 1 == 0 { step } else { 3 - step };
            let right = corner == 0 || corner == 3;
            let upper = corner < 2;
            let x = if right { r } else { l } as f64;
            let y = if upper { t } else { b } as f64;
            let dx = if right { -rx } else { rx };
            let dy = if upper { ry } else { -ry };
            let px = if k < 2 { x } else if k == 2 { x + dx - dx * quarter } else { x + dx };
            let py = if k > 1 { y } else if k == 1 { y + dy - dy * quarter } else { y + dy };
            let kind = if i == 0 { PT_MOVE } else if round && i % 4 == 0 { PT_LINE }
                else { PT_CURVE };
            emit(out, n + i, px, py, kind);
        }
        close_node(out, n + count);
        count
    }

    unsafe fn record_arc(&self, out: usize, n: u32, joined: bool) -> i32 {
        let (l, t, r, b) = self.corners();
        let closed = matches!(self.operation, CHORD | PIE);
        if closed && (l == r || t == b) {
            return 0;
        }
        let (cx, cy, rx, ry, from, to) = if self.operation == ANGLE_ARC {
            let a = f32::from_bits(self.src_x as u32) as f64 * PI / 180.0;
            let sweep = f32::from_bits(self.src_y as u32) as f64 * PI / 180.0;
            if a.abs() + sweep.abs() > 1_000_000.0 {
                return UNSUPPORTED;
            }
            (self.x as f64, self.y as f64, self.width as f64, self.width as f64, -a, -(a + sweep))
        } else {
            let cx = (l + r - 1) as f64 / 2.0;
            let cy = (t + b - 1) as f64 / 2.0;
            let rx = ((r - l - 1) as f64 / 2.0).max(0.5);
            let ry = ((b - t - 1) as f64 / 2.0).max(0.5);
            let a = radial((self.src_y as f64 - cy) / ry, (self.src_x as f64 - cx) / rx);
            let mut z = radial((self.src_height as f64 - cy) / ry,
                (self.src_width as f64 - cx) / rx);
            if self.mode == 2 && z <= a {
                z += TAU;
            } else if self.mode != 2 && z >= a {
                z -= TAU;
            }
            (cx, cy, rx, ry, a, z)
        };
        let (s, c) = circular(from);
        emit(out, n, cx + rx * c, cy + ry * s, if joined { PT_LINE } else { PT_MOVE });
        let mut next = n + 1;
        let way = if to >= from { 1 } else { -1 };
        let mut cut = if way > 0 { 1 - ceiling(-from / FRAC_PI_2) }
            else { ceiling(from / FRAC_PI_2) - 1 };
        let mut a = from;
        loop {
            let q = cut as f64 * FRAC_PI_2;
            let last = if way > 0 { q > to + 1e-9 } else { q < to - 1e-9 };
            let z = if last { to } else { q };
            if out != 0 {
                let (s, c) = circular((z - a) / 4.0);
                let k = 4.0 / 3.0 * (s / c);
                let (u, v) = circular(a);
                let (w, h) = circular(z);
                emit(out, next, cx + rx * v + k * (-rx * u), cy + ry * u + k * (ry * v), PT_CURVE);
                emit(out, next + 1, cx + rx * h - k * (-rx * w),
                    cy + ry * w - k * (ry * h), PT_CURVE);
                emit(out, next + 2, cx + rx * h, cy + ry * w, PT_CURVE);
            }
            next += 3;
            if last {
                break;
            }
            cut += way;
            a = z;
        }
        if self.operation == PIE {
            emit(out, next, cx, cy, PT_LINE);
            next += 1;
        }
        if closed {
            close_node(out, next);
        }
        (next - n) as i32
    }
}

unsafe fn figure_end(base: usize, first: u32, n: u32) -> u32 {
    let mut i = first + 1;
    while i < n && load(node(base, i), 2) != PT_MOVE {
        i += 1;
    }
    i
}

impl Call {
    fn node_source(&self) -> bool {
        matches!(self.operation, POLY_BEZIER | POLY_BEZIER_TO | POLY_DRAW | FILL_PATH
            | STROKE_PATH | STROKE_AND_FILL_PATH | WIDEN_PATH)
    }

    fn figure_room(&self, n: u32) -> i32 {
        let fill = matches!(self.operation, FILL_PATH | STROKE_AND_FILL_PATH) && self.brush != 1;
        let mut bytes = n as u64 * NODE_BYTES as u64;
        if n > 0 && (fill || self.wide()) && self.clip_l() < self.clip_r()
            && self.clip_t() < self.clip_b()
        {
            bytes += (self.clip_r() - self.clip_l()) as u64
                * (self.clip_b() - self.clip_t()).min(BAND_ROWS) as u64 * 4;
        }
        if bytes > i32::MAX as u64 { UNSUPPORTED } else { bytes as i32 }
    }

    unsafe fn paint_nodes(&self, base: usize, n: u32) {
        if self.clip_l() >= self.clip_r() || self.clip_t() >= self.clip_b() || self.rop == 11 {
            return;
        }
        let band = node(base, n);
        if matches!(self.operation, FILL_PATH | STROKE_AND_FILL_PATH) && self.brush != 1 {
            self.scan(base, band, 0, n, false, true);
        }
        if self.operation == FILL_PATH || self.style() == NULL_PEN {
            return;
        }
        let mut first = 0;
        while first < n {
            let end = figure_end(base, first, n);
            let closed = load(node(base, end - 1), 2) & PT_CLOSE != 0;
            if self.wide() {
                if end > first + 1 || matches!(self.operation, STROKE_PATH | STROKE_AND_FILL_PATH) {
                    self.scan(base, band, first, end - first, true, closed);
                }
            } else {
                let mut a = point(node(base, first));
                let mut phase = 0;
                for i in first + 1..end + closed as u32 {
                    let z = point(node(base, if i == end { first } else { i }));
                    phase = self.hairline(a.x as i64, a.y as i64, z.x as i64, z.y as i64, phase);
                    a = z;
                }
            }
            first = end;
        }
    }

    unsafe fn direct_curve(&mut self, at: u64, room: u64, capacity: u32, query: u32) -> i32 {
        let ok = self.check_ink(at, room, capacity, true);
        if ok != 1 {
            return ok;
        }
        if self.shape().point_count > MAX_VERTICES {
            return UNSUPPORTED;
        }
        let state = self.extra().path() as *mut Path;
        let n = self.record(state, 0, true);
        if n < 0 {
            return n;
        }
        let need = self.figure_room(n as u32);
        if need < 0 {
            return need;
        }
        if query != 0 {
            return if query == 2 { 0 } else { need };
        }
        if self.dest.ready == 0 {
            return NEED_DEST;
        }
        if capacity < need as u32 {
            return NEED_ROOM;
        }
        let answer = self.record(state, if n == 0 { at } else { room } as usize, true);
        if n > 0 {
            self.paint_nodes(room as usize, n as u32);
        }
        answer
    }
}

// Region sweeps keep two signed coverage counts. Sort by x, then apply all changes
// at the same coordinate together. Meeting intervals never leave a seam.
const LIMIT: i32 = 1 << 27;

unsafe fn event(base: usize, i: u32, x: i32, flags: i64) {
    if base != 0 {
        write_unaligned((base + i as usize * 8) as *mut i64, ((x as i64) << 2) | flags);
    }
}

unsafe fn event_at(base: usize, i: u32) -> i64 {
    read_unaligned((base + i as usize * 8) as *const i64)
}

unsafe fn sift(base: usize, mut i: u32, end: u32, value: i64) {
    while i < end / 2 {
        let mut child = 2 * i + 1;
        if child + 1 < end && event_at(base, child) < event_at(base, child + 1) {
            child += 1;
        }
        let next = event_at(base, child);
        if next <= value {
            break;
        }
        write_unaligned((base + i as usize * 8) as *mut i64, next);
        i = child;
    }
    write_unaligned((base + i as usize * 8) as *mut i64, value);
}

unsafe fn spans(base: usize, count: u32, mode: i32, alternate: bool,
    out: usize, y: i32, past: i32) -> usize
{
    for i in (0..count / 2).rev() {
        sift(base, i, count, event_at(base, i));
    }
    for i in (1..count).rev() {
        let last = event_at(base, i);
        write_unaligned((base + i as usize * 8) as *mut i64, event_at(base, 0));
        sift(base, 0, i, last);
    }
    let mut a = 0;
    let mut b = 0;
    let mut i = 0;
    let mut inside = false;
    let mut l = 0;
    let mut next = out;
    while i < count {
        let x = event_at(base, i) >> 2;
        while i < count && event_at(base, i) >> 2 == x {
            let code = event_at(base, i);
            let delta = if code & 1 == 0 { 1 } else { -1 };
            if code & 2 == 0 {
                a += delta;
            } else {
                b += delta;
            }
            i += 1;
        }
        let first = a != 0;
        let second = if alternate { b & 1 != 0 } else { b != 0 };
        let keep = match mode {
            RGN_AND => first && second,
            RGN_OR => first || second,
            RGN_XOR => first != second,
            RGN_DIFF => first && !second,
            _ => second,
        };
        if keep != inside {
            if keep {
                l = x as i32;
            } else {
                rect(next, l, y, x as i32, past);
                next += 16;
            }
            inside = keep;
        }
    }
    next
}

// The returned pair packs the previous band's start and the cursor as byte
// offsets. The producer may immediately reuse the tail of a merged band.
unsafe fn join_band(base: usize, previous: usize, start: usize, end: usize) -> u64 {
    let n = end - start;
    let mut last = previous;
    let mut next = end;
    if n > 0 {
        if start - previous == n && load(previous, 3) == load(start, 1)
            && same_band(previous, start, n / 16)
        {
            for i in 0..n / 16 {
                store(previous, 4 * i + 3, load(start, 3));
            }
            next = start;
        } else {
            last = start;
        }
    }
    ((last - base) as u64) << 32 | (next - base) as u64
}

unsafe fn finish_region(base: usize, end: usize) -> i32 {
    let count = ((end - base - 32) / 16) as i32;
    rect(base, 32, 1, count, count * 16);
    if count == 0 {
        rect(base + 16, 0, 0, 0, 0);
    } else {
        let mut l = i32::MAX;
        let mut r = i32::MIN;
        for i in 0..count as usize {
            l = l.min(load(base, 8 + 4 * i));
            r = r.max(load(base, 10 + 4 * i));
        }
        rect(base + 16, l, load(base, 9), r, load(end - 16, 3));
    }
    1 + count.min(2)
}

// Canonical inputs can skip all preceding bands. An offset may wrap a signed
// coordinate. Like a raw import it must then be swept in the new order.
unsafe fn area_events(area: usize, y: i32, events: usize, flags: i64,
    input: i32, dx: i32, dy: i32, mut count: u32, mut past: i32) -> u64
{
    let sorted = !matches!(input, IMPORT_RGN | AREA_OF) && dx == 0 && dy == 0;
    let n = load(area, 2) as usize;
    let mut first = 0;
    if sorted {
        let mut end = n;
        while first < end {
            let mid = (first + end) / 2;
            if load(area, 11 + mid * 4) <= y {
                first = mid + 1;
            } else {
                end = mid;
            }
        }
    }
    for i in first..n {
        let p = area + 32 + 16 * i;
        let x0 = load(p, 0).wrapping_add(dx);
        let y0 = load(p, 1).wrapping_add(dy);
        let x1 = load(p, 2).wrapping_add(dx);
        let y1 = load(p, 3).wrapping_add(dy);
        let (l, t, r, b) = if input == IMPORT_RGN {
            (x0.min(x1), y0.min(y1), x0.max(x1), y0.max(y1))
        } else {
            (x0, y0, x1, y1)
        };
        if l >= r || t >= b || y >= b {
            continue;
        }
        if y < t {
            past = past.min(t);
            if sorted {
                break;
            }
        } else {
            past = past.min(b);
            event(events, count, l, flags);
            event(events, count + 1, r, flags | 1);
            count += 2;
        }
    }
    address(count, past as u32)
}

fn outside(x: i32, y: i32) -> bool {
    x.unsigned_abs() >= LIMIT as u32 || y.unsigned_abs() >= LIMIT as u32
}

// Pack top and bottom in two words. Equal endpoints cannot be a live
// interval, so zero means no edges and MAX invalidates the whole polygon.
#[inline(always)]
fn edge_range(range: u64, a: Point, z: Point) -> u64 {
    if range == u64::MAX || a.y == z.y {
        return range;
    }
    let y = a.y as i32;
    let next = z.y as i32;
    if outside(a.x as i32, y) || outside(z.x as i32, next) {
        return u64::MAX;
    }
    let mut t = y.min(next);
    let mut b = y.max(next);
    if range != 0 {
        t = t.min(range as i32);
        b = b.max((range >> 32) as i32);
    }
    address(t as u32, b as u32)
}

unsafe fn coefficient(at: usize, i: usize) -> f64 {
    f32::from_bits(load(at, i) as u32) as f64
}

// orderedRect takes the low word after rounding. From 2^84 on, even the
// distance between neighbouring doubles is a multiple of 2^32.
fn mapped_word(value: f64) -> i32 {
    if value.abs() >= f64::from_bits((1023 + 84) << 52) {
        return 0;
    }
    let turns = (value / 4294967296.0) as i64;
    rounded(value - turns as f64 * 4294967296.0) as i64 as i32
}

#[inline(always)]
unsafe fn mapped(at: usize, x: i32, y: i32) -> Point {
    let u = coefficient(at, 0) * x as f64 + coefficient(at, 2) * y as f64 + coefficient(at, 4);
    let v = coefficient(at, 1) * x as f64 + coefficient(at, 3) * y as f64 + coefficient(at, 5);
    // Out-of-domain vertices only participate in the coordinate-limit check.
    Point { x: rounded(u.clamp(-1e18, 1e18)), y: rounded(v.clamp(-1e18, 1e18)) }
}

// With a shear, ExtCreateRegion unions the separate polygons. Opposite
// sides have the same vertical step before rounding, so the four rounded
// y coordinates still have a monotone chain on each side of the extrema.
unsafe fn transformed_events(area: usize, matrix: usize, shear: bool, y: i32,
    events: usize) -> u64
{
    let mut count = 0;
    let mut past = i32::MAX;
    for i in 0..load(area, 2) as usize {
        let p = area + 32 + 16 * i;
        let l = load(p, 0).min(load(p, 2));
        let r = load(p, 0).max(load(p, 2));
        let t = load(p, 1).min(load(p, 3));
        let b = load(p, 1).max(load(p, 3));
        if l == r || t == b {
            continue;
        }
        let mut left = i32::MAX;
        let mut right = i32::MIN;
        let top;
        let bottom;
        if shear {
            let mut a = mapped(matrix, l, b);
            let mut first = i32::MAX;
            let mut end = i32::MIN;
            let mut invalid = false;
            for j in 0..4 {
                let z = mapped(matrix, if j == 0 || j == 3 { l } else { r },
                    if j < 2 { t } else { b });
                if a.y != z.y {
                    if a.x.abs().max(a.y.abs()).max(z.x.abs()).max(z.y.abs()) >= LIMIT as f64 {
                        invalid = true;
                        break;
                    }
                    first = first.min(a.y.min(z.y) as i32);
                    end = end.max(a.y.max(z.y) as i32);
                    let sample = y as f64 + 0.5;
                    if events != 0 && (a.y <= sample) != (z.y <= sample) {
                        let x = ceiling(a.x + (sample - a.y) * (z.x - a.x) / (z.y - a.y) - 0.5);
                        left = left.min(x);
                        right = right.max(x);
                    }
                }
                a = z;
            }
            if invalid {
                continue;
            }
            top = first;
            bottom = end;
        } else {
            let x0 = mapped_word(coefficient(matrix, 0) * l as f64 + coefficient(matrix, 4));
            let x1 = mapped_word(coefficient(matrix, 0) * r as f64 + coefficient(matrix, 4));
            let y0 = mapped_word(coefficient(matrix, 3) * t as f64 + coefficient(matrix, 5));
            let y1 = mapped_word(coefficient(matrix, 3) * b as f64 + coefficient(matrix, 5));
            left = x0.min(x1);
            right = x0.max(x1);
            top = y0.min(y1);
            bottom = y0.max(y1);
        }
        if top >= bottom || y >= bottom {
            continue;
        }
        if y < top {
            past = past.min(top);
            continue;
        }
        past = past.min(bottom);
        if events == 0 || left <= right {
            event(events, count, left, 2);
            event(events, count + 1, right, 3);
            count += 2;
        }
    }
    address(count, past as u32)
}

impl Call {
    unsafe fn region_call(&self, at: u64, room: u64, capacity: u32, query: u32) -> i32 {
        let op = self.operation;
        let v = self.extra();
        let a = v.area();
        let b = v.other();
        if matches!(op, IMPORT_RGN..=AREA_OF) && a == 0
            && !(op == SELECT_CLIP && v.combine == RGN_COPY as u32)
        {
            return NEED_AREA;
        }
        if matches!(op, IMPORT_RGN | AREA_OF) && (v.area_bytes < 32 || load(a, 0) != 32
            || load(a, 2) as u32 > (v.area_bytes - 32) / 16)
        {
            return 0;
        }
        if op == IMPORT_RGN && self.shape().points() != 0 {
            let s = self.shape();
            if s.inputs_ready > 1 {
                return BAD_RECORD;
            }
            if s.inputs_ready == 0 || s.points_bytes < 24 {
                return NEED_SRC;
            }
            for i in 0..6 {
                if !coefficient(s.points() as usize, i).is_finite() {
                    return BAD_RECORD;
                }
            }
        }
        if matches!(op, COMBINE_RGN | SELECT_CLIP) && !(1..=5).contains(&v.combine) {
            return 0;
        }
        if (op == EQUAL_RGN || op == COMBINE_RGN && v.combine != RGN_COPY as u32) && b == 0 {
            return NEED_OTHER;
        }
        if op == SELECT_CLIP && b == 0 && v.combine != RGN_COPY as u32 {
            return 0;
        }
        if matches!(op, EQUAL_RGN..=REGION_DATA) {
            let bytes = (region_end(a) - a) as u32;
            if matches!(op, REGION_DATA | RGN_BOX) {
                let box_only = op == RGN_BOX;
                let need = if box_only { 16 } else { bytes };
                if query != 0 {
                    return if query == 2 { need as i32 } else { 0 };
                }
                if !box_only && (v.result() == 0 || (self.width as u32) < bytes) {
                    return bytes as i32;
                }
                if v.needs(need) {
                    return NEED_RESULT;
                }
                copy((a + if box_only { 16 } else { 0 }) as *const u8, v.result() as *mut u8,
                    need as usize);
                return if box_only { 1 + load(a, 2).min(2) } else { bytes as i32 };
            }
            if query != 0 {
                return 0;
            }
            if op == EQUAL_RGN {
                return (load(a, 2) == load(b, 2)
                    && (8..bytes as usize / 4).all(|i| load(a, i) == load(b, i))) as i32;
            }
            if op == PT_IN_RGN {
                return contains(a, self.x, self.y) as i32;
            }
            let (l, t, r, bottom) = self.corners();
            if l < r && t < bottom {
                for i in 0..load(a, 2) as usize {
                    let p = a + 32 + i * 16;
                    if load(p, 0) < r as i32 && load(p, 2) > l as i32
                        && load(p, 1) < bottom as i32 && load(p, 3) > t as i32
                    {
                        return 1;
                    }
                }
            }
            return 0;
        }
        let mut top = 0;
        let mut bottom = 0;
        let mut n = 0;
        if op == POLYGON_RGN {
            let ok = self.shape().check(self, at, room, capacity);
            if ok < 0 {
                return ok;
            }
            if ok == 0 || !(1..=2).contains(&self.mode) {
                return self.failure(query, 87);
            }
            n = self.shape().point_count;
            let range = self.polygon_range(self.shape().points() as usize, n);
            top = range as i32;
            bottom = (range >> 32) as i32;
        } else if matches!(op, RECT_RGN | SET_RECT_RGN | ELLIPTIC_RGN | ROUND_RGN | INTERSECT_CLIP
            | EXCLUDE_CLIP)
        {
            let (l, t, r, b) = self.corners();
            let rounded = matches!(op, ROUND_RGN | ELLIPTIC_RGN);
            if l < r && (!rounded || !outside(l as i32, t as i32) && !outside(r as i32, b as i32)) {
                top = t as i32;
                bottom = b as i32;
            }
        } else if op == SELECT_CLIP && b == 0 {
            bottom = self.dest.rows.max(0);
        }
        self.make_region(core::ptr::null_mut(), n, top, bottom, room, capacity, query)
    }

    // Only non-horizontal edges participate in regions.js's coordinate check.
    unsafe fn polygon_range(&self, base: usize, n: u32) -> u64 {
        let mut range = 0;
        let mut first = 0;
        let mut ring = 0;
        while first < n {
            let end = if self.shape().ring_count == 0 { n }
                else { first + self.shape().ring_size(ring) };
            let mut a = point(base + (end - 1) as usize * 8);
            for i in first..end {
                let z = point(base + i as usize * 8);
                range = edge_range(range, a, z);
                if range == u64::MAX {
                    return 0;
                }
                a = z;
            }
            first = end;
            ring += 1;
        }
        range
    }

    unsafe fn polygon_events(&self, base: usize, n: u32, path: bool, y: i32,
        events: usize, mut count: u32) -> u32
    {
        let mut first = 0;
        let mut ring = 0;
        let step = if path { 12 } else { 8 };
        while first < n {
            let end = if path { figure_end(base, first, n) }
                else if self.shape().ring_count == 0 { n }
                else { first + self.shape().ring_size(ring) };
            let mut a = point(base + (end - 1) as usize * step);
            for i in first..end {
                let z = point(base + i as usize * step);
                let sample = y as f64 + 0.5;
                if (a.y <= sample) != (z.y <= sample) {
                    let x = a.x + (sample - a.y) * (z.x - a.x) / (z.y - a.y);
                    event(events, count, ceiling(x - 0.5), 2 | (z.y < a.y) as i64);
                    count += 1;
                }
                a = z;
            }
            first = end;
            ring += 1;
        }
        count
    }

    unsafe fn path_region(&self, path: &mut Path, room: u64, capacity: u32, query: u32) -> i32 {
        if self.mode > 2 {
            return BAD_RECORD;
        }
        if self.operation == SELECT_CLIP_PATH && self.extra().combine != RGN_COPY as u32
            && self.extra().area() == 0
        {
            return NEED_AREA;
        }
        let (flat, range) = path.walk(0, true);
        if flat < 0 {
            return flat;
        }
        // A nonempty path can produce a valid empty region. No flattened
        // nodes are needed then, even when combining with an existing clip.
        let n = if range == 0 { 0 } else { flat as u32 };
        self.make_region(path, n, range as i32, (range >> 32) as i32, room, capacity, query)
    }

    unsafe fn make_region(&self, path: *mut Path, n: u32, t: i32, b: i32,
        room: u64, capacity: u32, query: u32) -> i32
    {
        let v = self.extra();
        let plan = self.sweep(0, 0, 0, n, t, b);
        if plan == u64::MAX {
            return UNSUPPORTED;
        }
        let bytes = plan as u32;
        let events = plan >> 32;
        let flat = if path.is_null() { 0 } else { n * 12 };
        let need = bytes as u64 + events + flat as u64;
        if need > i32::MAX as u64 {
            return UNSUPPORTED;
        }
        if query != 0 {
            return if query == 2 { bytes as i32 } else { need as i32 };
        }
        if v.needs(bytes) {
            return NEED_RESULT;
        }
        if need > capacity as u64 {
            return NEED_ROOM;
        }
        let base = if !path.is_null() {
            if n != 0 {
                (*path).flatten(room as usize);
            }
            room as usize
        } else {
            self.shape().points() as usize
        };
        let work = (room + flat as u64) as usize;
        let staged = work + events as usize;
        let kind = self.sweep(work, staged, base, n, t, b) as i32;
        copy(staged as *const u8, v.result() as *mut u8, region_end(staged) - staged);
        if !path.is_null() {
            (*path).reset(0);
            return 1;
        }
        if self.operation == SET_RECT_RGN { 1 } else { kind }
    }

    // Dry runs skip whole intervals of rows, charging at most one output rectangle
    // per pair of crossings before coalescing. Only accepted commands use scratch.
    unsafe fn sweep(&self, events: usize, out: usize, base: usize, n: u32,
        t: i32, b: i32) -> u64
    {
        let v = self.extra();
        let op = self.operation;
        let mode = match op {
            COMBINE_RGN | SELECT_CLIP | SELECT_CLIP_PATH => v.combine as i32,
            INTERSECT_CLIP => RGN_AND,
            EXCLUDE_CLIP => RGN_DIFF,
            _ => RGN_COPY,
        };
        let polygon = matches!(op, POLYGON_RGN | PATH_TO_REGION | SELECT_CLIP_PATH);
        let curved = matches!(op, ROUND_RGN | ELLIPTIC_RGN);
        let (l, _, r, _) = self.corners();
        let (w, h) = if op == ELLIPTIC_RGN { (r - l, b as i64 - t as i64) }
            else { self.round_radii() };
        let rounded = curved && w >= 2 && h >= 2;
        let mut peak = 0u64;
        let mut bytes = 32u64;
        let mut next = out + 32;
        let mut previous = next;
        let mut y = i32::MIN;
        while y < i32::MAX {
            let mut count = 0;
            let mut past = i32::MAX;
            if mode != RGN_COPY {
                let info = area_events(v.area(), y, events, 0, 0, 0, 0, 0, past);
                count = info as u32;
                past = (info >> 32) as i32;
            }
            let mut rows = 1u64;
            if op == IMPORT_RGN && self.shape().points() != 0 {
                let matrix = self.shape().points() as usize;
                let shear = coefficient(matrix, 1) != 0.0 || coefficient(matrix, 2) != 0.0;
                let info = transformed_events(v.area(), matrix, shear, y, events);
                count = info as u32;
                past = (info >> 32) as i32;
                if shear && out == 0 {
                    rows = (past as i64 - y as i64) as u64;
                } else if shear && count != 0 {
                    past = y + 1;
                }
            } else if matches!(op, IMPORT_RGN | AREA_OF | COMBINE_RGN | OFFSET_RGN)
                || op == SELECT_CLIP && v.other() != 0
            {
                let a = if op == SELECT_CLIP || mode != RGN_COPY { v.other() } else { v.area() };
                let (dx, dy) = if op == OFFSET_RGN { (self.x, self.y) } else { (0, 0) };
                let info = area_events(a, y, events, 2, op, dx, dy, count, past);
                count = info as u32;
                past = (info >> 32) as i32;
            } else if t < b && y < b {
                if y < t {
                    past = past.min(t);
                } else {
                    past = past.min(b);
                    if rounded || polygon {
                        if out == 0 {
                            rows = (past as i64 - y as i64) as u64;
                        } else {
                            past = y + 1;
                        }
                    }
                    if polygon {
                        count = if out == 0 { count + n } else {
                            self.polygon_events(base, n, op != POLYGON_RGN, y, events, count)
                        };
                    } else {
                        let (mut from, mut to) = if op == SELECT_CLIP { (0, self.dest.columns) }
                            else { (l as i32, r as i32) };
                        if rounded && out != 0 {
                            let rx = w as f64 / 2.0;
                            let ry = h as f64 / 2.0;
                            let sample = y as f64 + 0.5;
                            let d = (t as f64 + ry - sample).max(sample - (b as f64 - ry)).max(0.0);
                            let ratio = d / ry;
                            let inset = rx - rx * sqrtf64(1.0 - ratio * ratio);
                            from = ceiling(l as f64 + inset - 0.5);
                            to = ceiling(r as f64 - inset - 0.5);
                        }
                        if from < to {
                            event(events, count, from, 2);
                            event(events, count + 1, to, 3);
                            count += 2;
                        }
                    }
                }
            }
            if out == 0 {
                peak = peak.max(count as u64 * 8);
                if rows > i32::MAX as u64 / 16 && count >= 2 {
                    return u64::MAX;
                }
                bytes += rows * (count / 2) as u64 * 16;
                if bytes + peak > i32::MAX as u64 {
                    return u64::MAX;
                }
            } else if count > 0 {
                let end = spans(events, count, mode, polygon && self.mode != 2, next, y, past);
                let joined = join_band(out, previous, next, end);
                previous = out + (joined >> 32) as usize;
                next = out + joined as u32 as usize;
            }
            y = past;
        }
        if out == 0 { (peak << 32) | bytes } else { finish_region(out, next) as u64 }
    }
}

impl Call {
    // All the widened figures share one winding sum. As in paths.js each
    // rectangle of the resulting region becomes one closed four-point figure.
    unsafe fn widen(&mut self, path: &mut Path, n: u32, room: u64,
        capacity: u32, query: u32) -> i32
    {
        if n == 0 {
            return if query == 0 { 1 } else { 0 };
        }
        let mut l = i32::MAX;
        let mut t = i32::MAX;
        let mut r = i32::MIN;
        let mut b = i32::MIN;
        for i in 0..path.path_count {
            let p = node(path.nodes(), i);
            l = l.min(load(p, 0));
            t = t.min(load(p, 1));
            r = r.max(load(p, 0));
            b = b.max(load(p, 1));
        }
        let miter = if self.join() == MITER { self.miter().max(2.0) } else { 2.0 };
        let margin = ceiling(miter * self.nib_width() as f64 / 2.0 + 2.0);
        l = l.saturating_sub(margin);
        t = t.saturating_sub(margin);
        r = r.saturating_add(margin);
        b = b.saturating_add(margin);
        if outside(l, t) || outside(r, b) {
            return UNSUPPORTED;
        }
        let stride = (r - l) as u64;
        let rows = (b - t) as u64;
        let rects = stride.div_ceil(2) * rows;
        if rects > MAX_VERTICES as u64 / 4 {
            return UNSUPPORTED;
        }
        let size = path_size(rects as u32 * 4);
        let cells = stride * rows.min(BAND_ROWS as u64);
        let need = n as u64 * 12 + cells * 4 + rects * 16;
        if query != 0 {
            return if query == 2 { size as i32 } else { need as i32 };
        }
        if size > self.extra().path_bytes {
            return NEED_PATH;
        }
        if need > capacity as u64 {
            return NEED_ROOM;
        }
        let base = room as usize;
        path.flatten(base);
        let band = node(base, n);
        let out = band + cells as usize * 4;
        let mut previous = out;
        let mut next = out;
        let old_l = self.left;
        let old_t = self.top;
        let old_r = self.right;
        let old_b = self.bottom;
        self.left = l;
        self.top = t;
        self.right = r;
        self.bottom = b;
        while t < b {
            let past = (t + BAND_ROWS).min(b);
            write_bytes(band as *mut i32, 0, (past - t) as usize * stride as usize);
            let mut first = 0;
            while first < n {
                let end = figure_end(base, first, n);
                let closed = load(node(base, end - 1), 2) & PT_CLOSE != 0;
                self.stroke(base, band, t, first, end - first, closed);
                first = end;
            }
            let mut cell = band as *const i32;
            for y in t..past {
                let mut sum = 0i32;
                let mut from = l;
                let mut end = next;
                for x in l..r {
                    let before = sum;
                    sum = sum.wrapping_add(*cell);
                    cell = cell.add(1);
                    if sum != 0 && before == 0 {
                        from = x;
                    } else if sum == 0 && before != 0 {
                        rect(end, from, y, x, y + 1);
                        end += 16;
                    }
                }
                if sum != 0 {
                    rect(end, from, y, r, y + 1);
                    end += 16;
                }
                let joined = join_band(out, previous, next, end);
                previous = out + (joined >> 32) as usize;
                next = out + joined as u32 as usize;
            }
            t = past;
        }
        self.left = old_l;
        self.top = old_t;
        self.right = old_r;
        self.bottom = old_b;
        path.reset(2);
        let mut p = out;
        while p < next {
            let base = path.nodes();
            let i = path.path_count;
            let l = load(p, 0) as f64;
            let t = load(p, 1) as f64;
            let r = load(p, 2) as f64;
            let b = load(p, 3) as f64;
            emit(base, i, r, t, PT_MOVE);
            emit(base, i + 1, l, t, PT_LINE);
            emit(base, i + 2, l, b, PT_LINE);
            emit(base, i + 3, r, b, PT_LINE | PT_CLOSE);
            path.path_count += 4;
            p += 16;
        }
        1
    }
}

impl Call {
    unsafe fn paint_area(&self, at: u64, room: u64, capacity: u32, query: u32) -> i32 {
        if self.operation == GRADIENT_FILL {
            return self.gradient(at, room, capacity, query);
        }
        let flood = self.operation == FLOOD_FILL;
        if flood && self.mode > 1 {
            return 0;
        }
        let ok = self.check_ink(at, room, capacity, true);
        if ok != 1 {
            return ok;
        }
        let a = self.extra().area();
        if !flood && a == 0 {
            return NEED_AREA;
        }
        let w = self.clip_r().saturating_sub(self.clip_l()).max(0);
        let h = self.clip_b().saturating_sub(self.clip_t()).max(0);
        let size = if flood { w as u64 * h as u64 * 4 } else { 0 };
        if size > i32::MAX as u64 {
            return UNSUPPORTED;
        }
        if query != 0 {
            return if query == 1 { size as i32 } else { 0 };
        }
        if self.dest.ready == 0 {
            return NEED_DEST;
        }
        if size > capacity as u64 {
            return NEED_ROOM;
        }
        if flood {
            return self.flood(room as *mut u32, w as u32, h as u32);
        }
        let dx = self.width.wrapping_abs();
        let dy = self.height.wrapping_abs();
        let mut p = a + 32;
        while p < region_end(a) {
            let l = load(p, 0).max(self.clip_l());
            let t = load(p, 1).max(self.clip_t());
            let r = load(p, 2).min(self.clip_r());
            let b = load(p, 3).min(self.clip_b());
            if self.operation == INVERT_RGN {
                for y in t..b {
                    for x in l..r {
                        if self.admits(x, y) {
                            let raw = self.dest.raw(x as i64, y as i64);
                            self.dest.put(x as i64, y as i64, !raw);
                        }
                    }
                }
            } else if self.operation == FRAME_RGN && self.brush != 1 {
                for y in t..b {
                    for x in l..r {
                        if !shifted(a, x, y, dx, 0) || !shifted(a, x, y, dx.wrapping_neg(), 0)
                            || !shifted(a, x, y, 0, dy) || !shifted(a, x, y, 0, dy.wrapping_neg())
                        {
                            self.plot(x, y, BRUSH_INK);
                        }
                    }
                }
            } else {
                self.fill_box(l as i64, t as i64, r as i64, b as i64);
            }
            p += 16;
        }
        1
    }

    unsafe fn covered(&self, x: i32, y: i32, target: u32) -> bool {
        let pixel = self.dest.pixel(self.dest.raw(x as i64, y as i64));
        ((pixel ^ target) & 0xffffff == 0) == (self.mode == 1)
    }

    // The queue is also the visited map. A zero link has never been enqueued,
    // a positive link is the next index plus one, and MAX is the current tail.
    unsafe fn flood(&self, links: *mut u32, w: u32, h: u32) -> i32 {
        let l = self.clip_l();
        let t = self.clip_t();
        if self.x < l || self.x >= self.clip_r() || self.y < t || self.y >= self.clip_b()
            || !self.admits(self.x, self.y)
        {
            return 0;
        }
        let dst = &self.dest;
        let color = dst.shape_pixel(self.key);
        let target = if dst.format <= 8 { dst.pixel(dst.nearest(color).0) }
            else { dst.pixel(dst.pack(color)) };
        if !self.covered(self.x, self.y, target) {
            return 0;
        }
        if dst.format <= 8 {
            dst.pack(color);
        }
        let stride = w.max(1);
        let start = (self.y - t) as u32 * stride + (self.x - l) as u32;
        write_bytes(links, 0, (w * h) as usize);
        let mut tail = start;
        *links.add(start as usize) = u32::MAX;
        let mut i = start;
        while i != u32::MAX {
            let col = i % stride;
            let row = i / stride;
            for k in 0..4 {
                let x = col.wrapping_add((k == 1) as u32).wrapping_sub((k == 0) as u32);
                let y = row.wrapping_add((k == 3) as u32).wrapping_sub((k == 2) as u32);
                if x >= w || y >= h {
                    continue;
                }
                let index = y * stride + x;
                let px = l + x as i32;
                let py = t + y as i32;
                if *links.add(index as usize) == 0 && self.admits(px, py)
                    && self.covered(px, py, target)
                {
                    *links.add(tail as usize) = index + 1;
                    *links.add(index as usize) = u32::MAX;
                    tail = index;
                }
            }
            let next = *links.add(i as usize);
            if next == u32::MAX {
                break;
            }
            i = next - 1;
        }
        if self.brush != 1 {
            i = start;
            loop {
                self.plot(l + (i % stride) as i32, t + (i / stride) as i32, BRUSH_INK);
                let next = *links.add(i as usize);
                if next == u32::MAX {
                    break;
                }
                i = next - 1;
            }
        }
        1
    }

    unsafe fn gradient(&self, at: u64, room: u64, capacity: u32, query: u32) -> i32 {
        let s = self.shape();
        if self.mode > 2 || s.point_count == 0 || s.ring_count == 0 || s.points() == 0
            || s.counts() == 0 || self.dest.id == 0
        {
            return self.failure(query, 87);
        }
        let ok = self.dest.check(at, false);
        if ok != 1 {
            return ok;
        }
        if self.conflict(at, room, capacity, false) || s.inputs_ready > 1 || self.hatch > 1
            || self.dest.ready != 0 && self.dest.matches != 0
                && *(self.dest.cache() as *const u32) > SLOTS as u32
        {
            return BAD_RECORD;
        }
        let corners = if self.mode == 2 { 3 } else { 2 };
        let indices = s.ring_count as u64 * corners;
        if indices * 4 > u32::MAX as u64 {
            return BAD_RECORD;
        }
        if s.inputs_ready == 0 || indices * 4 > s.counts_bytes as u64 {
            return NEED_SRC;
        }
        let mut highest = 0;
        for i in 0..indices as u32 {
            highest = highest.max(s.ring_size(i));
        }
        if highest >= s.point_count {
            return 0;
        }
        if (highest as u64 + 1) * 16 > s.points_bytes as u64 {
            return NEED_SRC;
        }
        if corners == 3 {
            for i in 0..s.ring_count {
                let a = point(s.vertex_at(3 * i));
                let b = point(s.vertex_at(3 * i + 1));
                let c = point(s.vertex_at(3 * i + 2));
                if (b.x - a.x) * (c.y - a.y) == (c.x - a.x) * (b.y - a.y)
                    && !(a.same(b) && a.same(c))
                {
                    return 0;
                }
            }
        }
        if query != 0 {
            return 0;
        }
        if self.dest.ready == 0 {
            return NEED_DEST;
        }
        if self.dest.format != MONO {
            for i in 0..s.ring_count {
                if self.mode == 2 {
                    self.triangle(s.vertex_at(i * 3), s.vertex_at(i * 3 + 1),
                        s.vertex_at(i * 3 + 2));
                } else {
                    self.shade_box(s.vertex_at(i * 2), s.vertex_at(i * 2 + 1));
                }
            }
        }
        1
    }

    unsafe fn shade(&self, x: i32, y: i32, a: usize, b: usize, c: usize,
        wa: f64, wb: f64, wc: f64, denominator: f64)
    {
        if !self.admits(x, y) {
            return;
        }
        let dithered = self.dest.depth() == 16;
        let count = if dithered || self.hatch != 0 { 3 } else { 4 };
        let rank = ((x ^ y) & 1) * 8 + (y & 1) * 4 + ((x ^ y) & 2) + ((y & 2) >> 1);
        let mut pixel = 0;
        for i in 0..count {
            let offset = 8 + if i == 3 { 6 } else { 4 - 2 * i };
            let first = read_unaligned((a + offset) as *const u16) as f64;
            let second = read_unaligned((b + offset) as *const u16) as f64;
            let third = read_unaligned((c + offset) as *const u16) as f64;
            let value = (wa * first + wb * second + wc * third) / denominator;
            let raw = ceiling(-value).wrapping_neg() as u32;
            let five = (raw.wrapping_add(rank as u32 * 128) >> 11).min(31);
            let byte = if dithered { (five << 3) | (five >> 2) } else { raw >> 8 & 255 };
            pixel |= byte << (i * 8);
        }
        self.dest.put(x as i64, y as i64, self.dest.pack(pixel));
    }

    unsafe fn shade_box(&self, first: usize, second: usize) {
        let a = point(first);
        let b = point(second);
        let vertical = self.mode == 1;
        let from = if vertical { a.y } else { a.x };
        let to = if vertical { b.y } else { b.x };
        for y in self.clip_t().max(a.y.min(b.y) as i32)..self.clip_b().min(a.y.max(b.y) as i32) {
            for x in self.clip_l().max(a.x.min(b.x) as i32)..self.clip_r().min(a.x.max(b.x) as i32) {
                let at = if vertical { y } else { x } as f64;
                self.shade(x, y, first, second, first, to - at, at - from, 0.0, to - from);
            }
        }
    }

    unsafe fn triangle(&self, first: usize, second: usize, third: usize) {
        let a = point(first);
        let b = point(second);
        let c = point(third);
        let det = (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y);
        if det == 0.0 {
            return;
        }
        let t = self.clip_t().max(a.y.min(b.y).min(c.y) as i32);
        let end = self.clip_b().min(a.y.max(b.y).max(c.y) as i32);
        for y in t..end {
            let mut l = i32::MAX;
            let mut r = i32::MIN;
            let mut p = a;
            for i in 0..3 {
                let q = if i == 0 { b } else if i == 1 { c } else { a };
                if (p.y <= y as f64) != (q.y <= y as f64) {
                    let x = ceiling(p.x + (y as f64 - p.y) * (q.x - p.x) / (q.y - p.y));
                    l = l.min(x);
                    r = r.max(x);
                }
                p = q;
            }
            for x in self.clip_l().max(l)..self.clip_r().min(r) {
                let dx = x as f64 - c.x;
                let dy = y as f64 - c.y;
                let u = (b.y - c.y) * dx + (c.x - b.x) * dy;
                let v = (c.y - a.y) * dx + (a.x - c.x) * dy;
                self.shade(x, y, first, second, third, u, v, det - u - v, det);
            }
        }
    }
}

impl Shape {
    unsafe fn vertex_at(&self, i: u32) -> usize {
        self.points() as usize + self.ring_size(i) as usize * 16
    }
}
