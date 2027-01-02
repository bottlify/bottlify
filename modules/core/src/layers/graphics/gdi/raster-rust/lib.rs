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
    (@field Gdi $field:ident) => {
        #[no_mangle]
        pub extern "C" fn $field() -> u32 {
            VECTOR_WORDS as u32 + (offset_of!(Gdi, $field) / 4) as u32
        }
    };
    (@field $name:ident $field:ident) => {
        #[no_mangle]
        pub extern "C" fn $field() -> u32 { (offset_of!($name, $field) / 4) as u32 }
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

record!(Mapping {
    mapped_dc: u32, rtl: u32, window_x: i32, window_y: i32, window_cx: i32, window_cy: i32,
    viewport_x: i32, viewport_y: i32, viewport_cx: i32, viewport_cy: i32,
    world: u32, m11: f32, m12: f32, m21: f32, m22: f32, translate_x: f32, translate_y: f32,
});

record!(Masks {
    custom: u32, red: u32, green: u32, blue: u32,
});

record!(Glyph {
    coverage_lo: u32, coverage_hi: u32, coverage_bytes: u32, coverage_ready: u32,
    glyph_width: i32, glyph_height: i32, glyph_pitch: u32, glyph_left: i32, glyph_top: i32,
    advance: i32,
});

record!(Gdi {
    dc: Mapping, source_dc: Mapping, dest_masks: Masks, src_masks: Masks, tile_masks: Masks,
    mask_bitmap: Surface, mask_x: i32, mask_y: i32,
    logical_lo: u32, logical_hi: u32, logical_bytes: u32, logical_ready: u32,
    source_pal_lo: u32, source_pal_hi: u32, source_pal_bytes: u32, source_pal_ready: u32,
    info_lo: u32, info_hi: u32, info_bytes: u32, info_ready: u32,
    logical_count: u32, source_pal_count: u32, stock: u32, usage: u32,
    dib_mode: i32, dib_red: u32, dib_green: u32, dib_blue: u32, dib_offset: u32,
    dib_size: u32, tile_indices: u32, cosmetic: u32, same_dc: u32, blend_function: u32,
    text_align: u32, text_flags: u32, has_rect: u32, cell_height: i32, ascent: i32,
    tile_bytes: u32, tile_ready: u32, pen_tile_bytes: u32, pen_tile_ready: u32,
    text_width: i32, value: i32,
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
    pen_tile_masks = dib_mode, pen_tile_indices = dib_offset, mask_is_dest = dib_size,
}

const _: () = assert!(offset_of!(Gdi, dib_offset)
    == offset_of!(Gdi, dib_mode) + size_of::<Masks>());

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
    GDI_V1_VERSION = 0x4744_4901, GDI_VERSION = 0x4744_4902,
    GDI_WORDS = VECTOR_WORDS + (size_of::<Gdi>() / 4) as i32,
    GLYPH_BYTES = size_of::<Glyph>() as i32, MAP_WORDS = (size_of::<Mapping>() / 4) as i32,
    MASK_BLT = 78, PLG_BLT = 79, STRETCH_DIBITS = 81, GLYPHS = 84, SET_PIXEL = 15,
    GET_PIXEL = 0x240, NEAREST_COLOR = 0x241, DRAW_PICTURE = 0x242, PARSE_DIB = 0x243,
    SET_TABLE = 0x244, GET_TABLE = 0x245, GET_PALETTE = 0x246, SET_PALETTE = 0x247,
    RESIZE_PALETTE = 0x248, ANIMATE_PALETTE = 0x249, NEAREST_INDEX = 0x24a,
    REALIZE_PALETTE = 0x24b, REFRESH_TABLE = 0x24c, TEXT_EXTENT = 0x24d,
    CLIP_BOX = 0x24e, PT_VISIBLE = 0x24f, RECT_VISIBLE = 0x250,
    CHECKER_BRUSH = 4, NEED_MASK = -11, NEED_PALETTE = -12, NEED_INFO = -13,
    NEED_GLYPH = -14,
    HALFTONE_PALETTE = 0x251, SYSTEM_PALETTE = 0x252, DEFAULT_TABLE = 0x253,
    SET_DIBITS = 0x254, GET_DIBITS = 0x255, LINE_DDA = 0x256, SECTION_TABLE = 0x257,
    LOAD_PALETTE = 0x258, PAT_BLT = 0x259,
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
        Self::write_at(self.depth(), base, x, value);
    }

    unsafe fn write_at(depth: u32, base: usize, x: usize, value: u32) {
        match depth {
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

    // A row's pixels from l to r made one word, for a depth of whole bytes.
    unsafe fn fill(&self, l: i64, r: i64, y: i64, word: u32) {
        if l >= r {
            return;
        }
        let row = self.row(y);
        let n = (r - l) as usize;
        match self.depth() {
            8 => write_bytes((row + l as usize) as *mut u8, word as u8, n),
            32 => {
                let at = row + l as usize * 4;
                let pair = word as u64 * 0x1_0000_0001;
                for k in 0..n / 2 {
                    write_unaligned((at + k * 8) as *mut u64, pair);
                }
                if n & 1 != 0 {
                    write_unaligned((at + (n - 1) * 4) as *mut u32, word);
                }
            }
            depth => for x in l as usize..r as usize {
                Self::write_at(depth, row, x, word);
            },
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

    // Every sample is of the source's own pixels, and `Steps` can take them.
    #[inline(always)]
    fn inside(self) -> bool {
        Steps::small(self) && self.first == self.src_start
            && self.past == self.src_start + self.source_extent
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

// The low edges of `Axis::sample` one after another, without a division for each. Below 2^20 the
// reference's Number quotient and the exact one have the same whole part.
struct Steps {
    low: i64,
    rest: i64,
    whole: i64,
    part: i64,
    extent: i64,
    mirrored: bool,
}

impl Steps {
    #[inline(always)]
    fn small(axis: Axis) -> bool {
        axis.extent < 1 << 20 && axis.source_extent < 1 << 20 && axis.extent > 0
    }

    #[inline(always)]
    fn new(axis: Axis) -> Self {
        let offset = axis.from - axis.dest_start;
        let i = if axis.mirrored { axis.extent - 1 - offset } else { offset };
        let scaled = i * axis.source_extent;
        Self { low: axis.src_start + scaled / axis.extent, rest: scaled % axis.extent,
            whole: axis.source_extent / axis.extent, part: axis.source_extent % axis.extent,
            extent: axis.extent, mirrored: axis.mirrored }
    }

    // The box of this pixel before the source's edges are met, and a step to the next.
    #[inline(always)]
    fn next(&mut self) -> (i64, i64) {
        let low = self.low;
        let up = (self.rest + self.part >= self.extent) as i64;
        let high = low + self.whole + up;
        if self.mirrored {
            let down = (self.rest < self.part) as i64;
            self.low -= self.whole + down;
            self.rest += down * self.extent - self.part;
        } else {
            self.low = high;
            self.rest += self.part - up * self.extent;
        }
        (low, high.max(low + 1))
    }
}

// Words in a row of a 32-bit surface under one operation and one pattern word.
unsafe fn combine_row(to: usize, from: usize, n: usize, table: u32, p: u32, back: bool) {
    for k in 0..n {
        let i = if back { n - 1 - k } else { k } * 4;
        let d = (to + i) as *mut u32;
        let s = read_unaligned((from + i) as *const u32);
        write_unaligned(d, ternary(table, p, s, read_unaligned(d)));
    }
}

// An overlap with no safe traversal uses only the visible source box, as native words.
// A packed index and the unused high bit of a 555 word both survive.
#[derive(Clone, Copy)]
struct Source<'a> {
    call: &'a Call,
    bits: u64,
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
            let s = &self.call.src;
            if self.call.operation == STRETCH_DIBITS {
                let pitch = (s.columns as u64 * s.format as u64).div_ceil(32) * 4;
                let scan = if s.rows < 0 { y } else { s.rows as i64 - 1 - y };
                let at = self.bits + self.call.device().dib_offset as u64 + scan as u64 * pitch;
                return s.raw_at(at as usize, x as usize);
            }
            s.raw(x, y)
        } else {
            *(self.offset(x, y) as *const u32)
        }
    }

    #[inline(always)]
    unsafe fn pixel(self, i: i64, j: i64) -> u32 {
        let word = self.raw(i, j);
        if self.call.operation == STRETCH_DIBITS {
            let g = self.call.device();
            if self.saved != 0 {
                return if word == 0 { 0 } else { self.call.src.pixel(word - 1) };
            }
            if g.dib_mode == BI_BITFIELDS {
                return Channels(Channel::new(g.dib_red), Channel::new(g.dib_green),
                    Channel::new(g.dib_blue)).unpack(word);
            }
            return self.call.src.pixel(word);
        }
        self.call.source_pixel(word)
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
    unsafe fn pattern(&self, x: i64, y: i64, solid: &mut Option<u32>, rgb: bool) -> Option<u32> {
        let col = ((x - self.origin_x as i64) & 7) as u32;
        let row = ((y - self.origin_y as i64) & 7) as u32;
        if self.brush == 1 {
            return None;
        }
        if self.brush == BITMAP_BRUSH as u32 {
            return Some(self.tile_word(self.color, x as i32, y as i32, rgb, false));
        }
        if self.brush == CHECKER_BRUSH as u32 {
            let pixel = 0u32.wrapping_sub((col ^ row) & 1);
            return Some(if rgb { pixel } else { self.packed(pixel) });
        }
        if self.brush == 2 {
            if !covers_hatch(self.hatch, col, row) {
                if self.gdi() {
                    return (self.opaque != 0).then(|| self.pattern_ink(self.background, rgb));
                }
                return (self.opaque != 0).then(|| self.dest.pack(color_ref(self.background)));
            }
        } else if self.dest.format == MONO {
            let pixel = if self.gdi() { self.resolve(self.color, false) }
                else { color_ref(self.color) };
            let bit = dither(pixel, col, row);
            return Some(if rgb { bit * 0xffffff } else { bit });
        }
        // A transparent gap must not seed a preferred index for a later palette update.
        if solid.is_none() {
            *solid = Some(if self.gdi() { self.pattern_ink(self.color, rgb) }
                else { self.dest.pack(color_ref(self.color)) });
        }
        *solid
    }

    // The one word of a solid brush, or nothing where the operation has no pattern.
    #[inline(always)]
    unsafe fn brush_word(&self, used: bool, solid: &mut Option<u32>) -> u32 {
        if used { self.pattern(0, 0, solid, false).unwrap_or(0) } else { 0 }
    }

    unsafe fn converted(&self, pixel: u32, background: u32) -> u32 {
        if self.src.format == MONO && self.dest.format != MONO {
            let value = if pixel & 0xffffff == 0 { self.text } else { self.background };
            if self.gdi() { self.resolve(value, false) } else { color_ref(value) }
        } else if self.src.format != MONO && self.dest.format == MONO {
            if pixel == background { 0xffffff } else { 0 }
        } else {
            pixel
        }
    }

    unsafe fn source_word(&self, pixel: u32) -> u32 {
        let cut = self.dest.format == 8 && self.src.picture_depth() > 8;
        self.packed(if cut { five_bits(pixel) } else { pixel })
    }

    unsafe fn converted_word(&self, pixel: u32, background: u32, cut: bool) -> u32 {
        if self.gdi() && self.src.format == MONO && self.dest.format != MONO {
            return self.exact_word(if pixel & 0xffffff == 0 { self.text } else { self.background });
        }
        let shown = self.converted(pixel, background);
        if cut { self.source_word(shown) } else { self.packed(shown) }
    }

    #[inline(always)]
    unsafe fn transfer(&self, horizontal: Axis, vertical: Axis, mut source: Source, bit: bool,
        backward: bool, use_src: bool, use_pattern: bool, table: u32, rows: bool)
    {
        let dst = &self.dest;
        let src = &self.src;
        let shift_x = horizontal.src_start - horizontal.dest_start;
        let shift_y = vertical.src_start - vertical.dest_start;
        let same = bit && use_src && src.same_words(dst)
            && (!self.gdi() || self.device().dest_masks.same(&self.device().src_masks));
        let masked = self.operation == MASK_BLT && self.device().mask_bitmap.id != 0;
        let live = self.live_mask();
        let bounds = if self.tracks_pixels() { self.extra().result() } else { 0 };
        let transparent = if self.gdi() && self.operation == TRANSPARENT_BLT {
            self.source_pixel(self.source_match(self.key))
        } else { self.key };
        let mut solid = None;
        let mono = use_src && dst.format == MONO && src.format != MONO;
        let match_word = if mono { self.source_match(self.src_background) } else { 0 };
        let background = if mono { self.source_pixel(match_word) } else { 0 };
        let mode = if self.operation == STRETCH_BLT { self.mode } else { COLOR_ON_COLOR };
        // One word of a brush and no mask: whole rows, where both sides are words as well.
        let even = !masked && (!use_pattern || self.brush == 0 && dst.format != MONO);
        if even && bit && !use_src && dst.depth() >= 8 && horizontal.from < horizontal.to {
            let p = self.brush_word(use_pattern, &mut solid);
            let constant = table & 0x55 == table >> 1 & 0x55;
            for y in vertical.from..vertical.to {
                if constant {
                    dst.fill(horizontal.from, horizontal.to, y, ternary(table, p, 0, 0));
                } else if dst.storage() == 32 {
                    let to = dst.row(y) + horizontal.from as usize * 4;
                    let n = (horizontal.to - horizontal.from) as usize;
                    combine_row(to, to, n, table, p, false);
                } else {
                    for x in horizontal.from..horizontal.to {
                        dst.put(x, y, ternary(table, p, 0, dst.raw(x, y)));
                    }
                }
            }
            if bounds != 0 && vertical.from < vertical.to {
                grow_bounds(bounds, horizontal.from as i32, vertical.from as i32,
                    horizontal.to as i32, vertical.to as i32);
            }
            return;
        }
        let words = even && use_src && source.saved == 0 && !rows && dst.format == 32
            && src.storage() == 32 && (!self.gdi() || self.device().dest_masks.custom == 0
                && self.device().src_masks.custom == 0);
        if words && !bit && Steps::small(horizontal) {
            let p = self.brush_word(use_pattern, &mut solid);
            self.stretch_words(horizontal, vertical, table, p, mode, transparent, bounds);
            return;
        }
        let word = self.brush_word(words && use_pattern, &mut solid);
        let mut loaded = -1;
        let mut past = -1;
        for j in vertical.from..vertical.to {
            let y = if backward && shift_y < 0 { vertical.to - 1 - (j - vertical.from) } else { j };
            let (t, b) = if bit { (y + shift_y, y + shift_y + 1) } else { vertical.sample(y) };
            if t >= b {
                continue;
            }
            // An unconverted byte-aligned copy is one memory.copy per row, including self moves.
            if rows && (t != loaded || b != past) {
                loaded = t;
                past = b;
                source.top = t;
                for sy in t..b {
                    for sx in horizontal.first..horizontal.past {
                        *(source.offset(sx, sy) as *mut u32) = src.raw(sx, sy);
                    }
                }
            }
            if same && !masked && table == 0xcc && src.depth() >= 8 && source.saved == 0 {
                let size = (src.depth() / 8) as usize;
                let to = dst.row(y) + horizontal.from as usize * size;
                let from = src.row(t) + (horizontal.from + shift_x) as usize * size;
                copy(from as *const u8, to as *mut u8,
                    (horizontal.to - horizontal.from) as usize * size);
                if bounds != 0 && horizontal.from < horizontal.to {
                    grow_bounds(bounds, horizontal.from as i32, y as i32, horizontal.to as i32,
                        y as i32 + 1);
                }
                continue;
            }
            if words && bit {
                let to = dst.row(y) + horizontal.from as usize * 4;
                let from = src.row(t) + (horizontal.from + shift_x) as usize * 4;
                combine_row(to, from, (horizontal.to - horizontal.from) as usize, table, word,
                    backward && shift_x < 0);
                if bounds != 0 && horizontal.from < horizontal.to {
                    grow_bounds(bounds, horizontal.from as i32, y as i32, horizontal.to as i32,
                        y as i32 + 1);
                }
                continue;
            }
            let mut end = horizontal.from;
            let mut pending = 0;
            let mut active = 0;
            for i in horizontal.from..horizontal.to {
                let x = if backward && !rows && shift_x < 0 {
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
                if live && i == end {
                    // blitRows samples the first pixel of the next run before
                    // storing this one. A shifted mask can see earlier runs.
                    active = if i == horizontal.from {
                        self.mask_operation(i, y, horizontal.dest_start, vertical.dest_start,
                            table, use_pattern)
                    } else { pending };
                    end += 1;
                    while end < horizontal.to {
                        pending = self.mask_operation(end, y, horizontal.dest_start,
                            vertical.dest_start, table, use_pattern);
                        if pending != active { break; }
                        end += 1;
                    }
                }
                let p = if use_pattern {
                    let Some(word) = self.pattern(x, y, &mut solid, false) else { continue };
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
                            self.converted_word(self.source_pixel(word), background, true)
                        }
                    };
                    let op = if live { active }
                        else if masked && !self.mask_set(x - horizontal.dest_start,
                            y - vertical.dest_start) { self.rop >> 24 } else { table };
                    ternary(op, p, s, d)
                } else if !use_src {
                    ternary(table, p, 0, d)
                } else {
                    let read = source.fold(l, t, r, b, mode);
                    if self.operation == ALPHA_BLEND {
                        let spare = if src.depth() < 32 { 0xff000000 } else { 0 };
                        let shown = self.converted(read, background);
                        let alpha = if self.gdi() { self.device().blend_function >> 16 }
                            else { self.constant_alpha & 255 | self.per_pixel << 8 };
                        let mixed = blend(shown | spare, self.shown(d), alpha & 255, alpha > 255);
                        self.packed(if matches!(dst.format, 4 | 8) { five_bits(mixed) }
                            else { mixed })
                    } else if self.operation == TRANSPARENT_BLT {
                        if (read ^ transparent) & 0xffffff == 0 {
                            continue;
                        }
                        self.converted_word(read, background, false)
                    } else {
                        ternary(table, p, self.converted_word(read, background, true), d)
                    }
                };
                dst.put(x, y, out);
                if bounds != 0 {
                    grow_bounds(bounds, x as i32, y as i32, x as i32 + 1, y as i32 + 1);
                }
            }
        }
    }

    // A stretch between two surfaces whose words are their pixels: `transfer`'s loop without what
    // the others need at each of them.
    #[inline(always)]
    unsafe fn stretch_words(&self, across: Axis, down: Axis, table: u32, p: u32, mode: u32,
        transparent: u32, bounds: usize)
    {
        let dst = &self.dest;
        let src = &self.src;
        let blends = self.operation == ALPHA_BLEND;
        let keyed = self.operation == TRANSPARENT_BLT;
        let alpha = if !blends { 0 } else if self.gdi() { self.device().blend_function >> 16 }
            else { self.constant_alpha & 255 | self.per_pixel << 8 };
        let n = (across.to - across.from) as usize;
        if across.from >= across.to {
            return;
        }
        let copies = table == 0xcc && !blends && !keyed
            && !overlap(src.start(), src.bytes, dst.start(), dst.bytes);
        let mut last = (-1, -1, 0);
        for y in down.from..down.to {
            let (t, b) = down.sample(y);
            if t >= b {
                continue;
            }
            let to = dst.row(y) + across.from as usize * 4;
            // A row made of the same source rows is the last one again, but for what no source
            // pixel reached.
            if copies && (t, b) == (last.0, last.1) && across.first <= across.src_start
                && across.past >= across.src_start + across.source_extent
            {
                copy(last.2 as *const u8, to as *mut u8, n * 4);
                if bounds != 0 {
                    grow_bounds(bounds, across.from as i32, y as i32, across.to as i32,
                        y as i32 + 1);
                }
            } else {
                let row = src.row(t);
                let mut steps = Steps::new(across);
                for k in 0..n {
                    let (low, high) = steps.next();
                    let l = low.max(across.first);
                    let r = high.min(across.past);
                    if l >= r {
                        continue;
                    }
                    let read = if mode == COLOR_ON_COLOR || mode != HALFTONE && r - l == 1
                        && b - t == 1
                    {
                        read_unaligned((row + l as usize * 4) as *const u32)
                    } else {
                        self.fold_words(l, t, r, b, mode)
                    };
                    let at = (to + k * 4) as *mut u32;
                    let out = if blends {
                        let spare = if src.depth() < 32 { 0xff000000 } else { 0 };
                        blend(read | spare, read_unaligned(at), alpha & 255, alpha > 255)
                    } else if keyed {
                        if (read ^ transparent) & 0xffffff == 0 {
                            continue;
                        }
                        read
                    } else if table == 0xcc {
                        read
                    } else {
                        ternary(table, p, read, read_unaligned(at))
                    };
                    write_unaligned(at, out);
                    if bounds != 0 {
                        let x = across.from as i32 + k as i32;
                        grow_bounds(bounds, x, y as i32, x + 1, y as i32 + 1);
                    }
                }
            }
            last = (t, b, to);
        }
    }

    // `Source::fold` of a box of words.
    unsafe fn fold_words(&self, l: i64, t: i64, r: i64, b: i64, mode: u32) -> u32 {
        let (mut red, mut green, mut blue) = (0u64, 0u64, 0u64);
        let dark = mode == BLACK_ON_WHITE;
        let mut result = if dark { u32::MAX } else { 0 };
        for j in t..b {
            let row = self.src.row(j);
            for i in l..r {
                let p = read_unaligned((row + i as usize * 4) as *const u32);
                if mode == HALFTONE {
                    red += (p >> 16 & 255) as u64;
                    green += (p >> 8 & 255) as u64;
                    blue += (p & 255) as u64;
                } else {
                    result = if dark { result & p } else { result | p };
                }
            }
        }
        if mode != HALFTONE {
            return result;
        }
        let count = ((r - l) * (b - t)) as u64;
        if count <= 1 {
            return (red << 16 | green << 8 | blue) as u32;
        }
        let mean = |sum| ((sum + count / 2) / count) as u32;
        mean(red) << 16 | mean(green) << 8 | mean(blue)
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
        if matches!(self.operation, DECODE_DIB | ENCODE_DIB | SET_DIBITS_TO_DEVICE)
            || self.gdi() && self.operation == SET_DIBITS
        {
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
        if self.gdi() && self.operation == STRETCH_DIBITS {
            return self.stretch_dib(command, room, capacity, measure);
        }
        let pat = self.operation == PAT_BLT;
        let bit_blt = self.operation == BIT_BLT || pat || self.gdi() && self.operation == MASK_BLT;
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
        let masked = self.operation == MASK_BLT && self.device().mask_bitmap.id != 0;
        let other = if masked { self.rop >> 24 } else { table };
        let use_pattern = boolean && (table & 15 != table >> 4 || other & 15 != other >> 4);
        let use_src = !boolean || ((table ^ (table >> 2)) | (other ^ (other >> 2))) & 0x33 != 0;
        if use_pattern {
            let ok = self.pattern_check(command, room, capacity);
            if ok != 1 {
                return ok;
            }
        }
        let dst = &self.dest;
        let src = &self.src;
        let present = src.id != 0;
        if pat && present {
            return BAD_RECORD;
        }
        if dst.id == 0 || !present && (!bit_blt || use_src) {
            return 0;
        }
        let legacy_pat = self.version == GDI_V1_VERSION as u32 && !present
            && self.operation == BIT_BLT;
        let blend_call = self.gdi() && !boolean;
        let (mut x, mut y, mut w, mut height) = if blend_call {
            (0, 0, 0, 0)
        } else { self.destination_box(pat || legacy_pat) };
        if bit_blt && (w < 0 || height < 0) {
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
        let (mut sx, mut sy, mut sw, mut sh) = if blend_call {
            let alpha = self.operation == ALPHA_BLEND;
            let g = self.device();
            let blend = g.blend_function;
            // spanOf sees Number-sized positions and extents. Only stretchEach
            // narrows the accepted rectangles to signed words.
            let (dx, dy, dw, dh) = self.device_rect(false);
            let (u, v, du, dv) = self.device_rect(true);
            let left = u.min(u + du);
            let top = v.min(v + dv);
            let right = u.max(u + du);
            let bottom = v.max(v + dv);
            let shared = g.same_dc == 1
                && left.max(dx.min(dx + dw)) < right.min(dx.max(dx + dw))
                && top.max(dy.min(dy + dh)) < bottom.min(dy.max(dy + dh));
            if self.width < 0 || self.height < 0 || self.src_width < 0 || self.src_height < 0
                || left < 0.0 || top < 0.0 || right > src.columns as f64 || bottom > src.rows as f64
                || alpha && (shared || blend & 0xfe00ffff != 0 || blend >> 24 != 0
                    && (src.storage() != 32 || g.src_masks.custom != 0))
            {
                return if alpha { self.failure(measure as u32, 87) } else { 0 };
            }
            x = mapped_word(dx);
            y = mapped_word(dy);
            w = mapped_word(dw);
            height = mapped_word(dh);
            (mapped_word(u), mapped_word(v), mapped_word(du), mapped_word(dv))
        } else { self.source_box() };
        if bit_blt {
            // BitBlt clips against srcX - (x | 0), without truncating srcX.
            if self.gdi() && present {
                let (u, v, _, _) = self.device_rect(true);
                if u >= src.columns as f64 || v >= src.rows as f64
                    || u + w as f64 <= 0.0 || v + height as f64 <= 0.0
                {
                    return nothing;
                }
            }
            sw = w;
            sh = height;
        } else if stretch && self.gdi() {
            x = x.wrapping_add((w < 0) as i32);
            y = y.wrapping_add((height < 0) as i32);
            sx = sx.wrapping_add((sw < 0) as i32);
            sy = sy.wrapping_add((sh < 0) as i32);
            if matches!(self.mode, BLACK_ON_WHITE | WHITE_ON_BLACK) {
                sw -= (w.unsigned_abs() == 1 && sw > 1) as i32;
                sh -= (height.unsigned_abs() == 1 && sh > 1) as i32;
            }
        }
        if w == 0 || height == 0 || sw == 0 || sh == 0 {
            return nothing;
        }
        let same_view = present && src.view_id() == dst.view_id();
        let alias = present && overlap(dst.start(), dst.bytes, src.start(), src.bytes);
        let mut h = Axis::new(x, w, sx, sw, dst.columns, src.columns);
        let mut v = Axis::new(y, height, sy, sh, dst.rows, src.rows);
        if self.clipped != 0 {
            h.clip(self.left as i64, self.right as i64);
            v.clip(self.top as i64, self.bottom as i64);
        }

        // stretchBlt's equal-size pixel path uses BitBlt's raw words. It checks the source
        // before the destination clip, unlike the path that folds rows into aligned words.
        let aligned = dst.storage() == 32 && (dst.lo | dst.pitch) & 3 == 0
            && (!self.gdi() || self.device().dest_masks.custom == 0);
        let converts = (dst.format == MONO) != (src.format == MONO);
        let direct = stretch && w == sw && height == sh && sw > 0 && sh > 0
            && self.mode != HALFTONE && (!aligned || same_view || converts || use_pattern);
        let missed = h.first >= h.past || v.first >= v.past;
        if direct && missed {
            return 0;
        }
        let bit = bit_blt || direct;
        if bit && present {
            let dx = x as i64 - sx as i64;
            let dy = y as i64 - sy as i64;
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
        if boolean && table == 0xaa && other == 0xaa || use_pattern && self.brush == 1 {
            return nothing;
        }

        if !self.gdi() && alias && use_src && (!same_view || bit && !src.shares_rows(dst)) {
            return UNSUPPORTED;
        }
        let movable = alias && bit && same_view && !self.live_mask() && src.start() == dst.start()
            && src.depth() == dst.depth() && src.shares_rows(dst);
        // A distinct view can see earlier writes. readRow into aligned destination words
        // streams in place except when the source itself has a Uint32Array.
        let row_path = aligned && !same_view && !converts && !use_pattern && !masked;
        let stream = bit && table == 0xcc && row_path && (src.storage() != 32
            || (src.lo | src.pitch) & 3 != 0 || self.gdi() && self.device().src_masks.custom != 0);
        let rows = self.gdi() && alias && use_src && !movable
            && (bit && !stream || stretch && row_path);
        let save = alias && !movable && use_src && (!self.gdi() || !bit && same_view);
        let required = if save || rows {
            let lines = if !rows { v.past - v.first } else if bit { 1 } else {
                // Allow one extra row when Number rounding moves a sample boundary.
                (v.past - v.first).min(2 + v.source_extent / v.extent.max(1))
            };
            let count = (h.past - h.first) * lines;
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
            call: self,
            bits: src.start(),
            saved: if save || rows { room as usize } else { 0 },
            left: h.first,
            top: v.first,
            width: h.past - h.first,
        };
        // context.js orders a moving copy by band and then by span. A stretch
        // snapshots the current source for each piece, including earlier writes.
        let up = boolean && y > sy;
        let back = boolean && x > sx;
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
                self.transfer(across, down, source, bit, movable || rows && bit && same_view,
                    use_src, use_pattern, table, rows);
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
    if call.version == VECTOR_VERSION as u32 || call.gdi() {
        if !valid(at, call.command_bytes()) {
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
        let set = matches!(call.operation, SET_DIBITS_TO_DEVICE | SET_DIBITS);
        let (image, surface) = if encode { (&call.dest, &call.src) } else {
            (&call.src, &call.dest)
        };
        let depth = image.format;
        if call.operation == SET_DIBITS && (call.device().usage > 2
            || call.device().usage == 2 && surface.format != MONO
            || self.compression == BI_BITFIELDS
                && (self.red_mask == 0 || self.green_mask == 0 || self.blue_mask == 0))
        {
            return 0;
        }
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
            || !call.gdi() && overlap(image.start(), image.bytes, surface.start(), surface.bytes)
            || call.dest.hits_palette(call.src.start(), call.src.bytes)
            || call.src.hits_palette(call.src.start(), call.src.bytes)
        {
            return BAD_RECORD;
        }
        if encode && call.clipped != 0 && !call.gdi() || set && self.scan_lines > i32::MAX as u32 {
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
        let alias = end != 0 && overlap(image.start(), image.bytes, surface.start(), surface.bytes);
        let snapshot = if alias { surface.bytes as u64 } else { 0 };
        let cache_bytes = slots as u64 * 4;
        if let Some(result) = Self::preflight(call, end, cache_bytes + snapshot, capacity, measure)
        {
            return result;
        }
        let base = if alias {
            let saved = room + cache_bytes;
            copy(surface.start() as *const u8, saved as *mut u8, surface.bytes as usize);
            saved
        } else { surface.start() };
        self.encode(call, pitch, first, past, width, room as *mut u32, slots, base as usize)
    }

    // Only the low 24 bits participate in a palette lookup. The top byte holds the index.
    unsafe fn encode(&self, call: &Call, pitch: u32, first: u32, past: u32,
        width: u32, cache: *mut u32, slots: u32, base: usize) -> i32
    {
        let src = &call.src;
        let image = &call.dest;
        let clipped = call.clipped != 0 || call.masked();
        let channels = self.channels();
        let source = self.surface_channels();
        let whole = image.format == 32 && self.compression == BI_RGB
            && src.storage() == 32 && self.no_alpha == 0 && self.surface_masked == 0
            && (!call.gdi() || call.device().src_masks.custom == 0);
        if slots != 0 {
            write_bytes(cache, 0, slots as usize);
            *cache = 1; // An empty slot must miss on black too.
        }
        for i in first..past {
            let scan = self.start_scan + i;
            let y = if image.rows < 0 { scan } else { image.rows as u32 - 1 - scan };
            let offset = self.bits_offset + i * pitch;
            let row = image.start() as usize + offset as usize;
            let from = base + (src.row(y as i64) - src.start() as usize);
            if whole && !clipped {
                copy(from as *const u8, row as *mut u8, width as usize * 4);
                continue;
            }
            if image.format < 8 && !clipped {
                // Uint8Array.fill stops at the buffer's end, even in the final row's padding.
                write_bytes(row as *mut u8, 0, pitch.min(image.bytes - offset) as usize);
            }
            for x in 0..width as usize {
                if clipped && (!call.admits(x as i32, y as i32)
                    || call.clipped != 0 && ((x as i32) < call.left || x as i32 >= call.right
                        || (y as i32) < call.top || y as i32 >= call.bottom))
                {
                    continue;
                }
                let raw = src.raw_at(from, x);
                let pixel = if self.surface_masked != 0 { source.unpack(raw) } else {
                    call.source_pixel(raw)
                };
                let word = if slots != 0 {
                    let rgb = pixel & 0xffffff;
                    let slot = cache.add((rgb % slots) as usize);
                    if *slot & 0xffffff != rgb {
                        *slot = image.nearest(rgb).0 << 24 | rgb;
                    }
                    *slot >> 24
                } else if whole {
                    pixel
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
        let bitmap = call.operation == SET_DIBITS;
        let set = call.operation == SET_DIBITS_TO_DEVICE || bitmap;
        let height = (image.rows as i64).abs();
        let first = self.start_scan as i64;
        let count = lines as i64;
        let answer = if !set {
            1
        } else if lines == 0 {
            0
        } else if rle {
            height as i32
        } else if bitmap || image.rows < 0 {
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
        if bitmap {
            top = if rle { 0 } else { height - first - count };
            bottom = if rle { height } else { height - first };
        } else if set {
            let origin = height - call.src_y as i64 - call.height as i64;
            top = if rle { 0 } else { height - first - count }.max(origin);
            bottom = if rle { height } else { height - first }.min(height - call.src_y as i64);
            left = left.max(call.src_x as i64);
            right = right.min(call.src_x as i64 + call.width as i64);
            let p = call.at_device(call.x, call.y);
            let shift = if call.gdi() && call.device().dc.rtl == 1 { call.width as f64 - 1.0 }
                else { 0.0 };
            dx = mapped_word(p.x - shift) as i64 - call.src_x as i64;
            let y = mapped_word(p.y) as i64 + top - origin;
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
        let save = !empty && overlap(image.start(), image.bytes, dst.start(), dst.bytes);
        let snapshot = if save { (image.bytes as u64 + 3) & !3 } else { 0 };
        let index_size = if ordered { (bottom - top) as u64 * 8 } else { 0 };
        let scratch = snapshot + index_size;
        if let Some(result) = Self::preflight(call, end, scratch, capacity, measure) {
            return result;
        }
        if empty {
            return answer;
        }
        let bits = if save {
            copy(image.start() as *const u8, room as *mut u8, image.bytes as usize);
            room
        } else { image.start() };

        let channels = self.channels();
        let target = self.surface_channels();
        let direct = image.format == 32 && self.compression == BI_RGB
            && dst.storage() == 32 && self.surface_masked == 0
            && (!call.gdi() || call.device().dest_masks.custom == 0);
        if !rle || !set {
            for y in top..bottom {
                let scan = if image.rows < 0 { y } else { height - 1 - y };
                let i = scan - start;
                let to = dst.row(y + dy);
                if rle || i < 0 || i >= count {
                    if !set && call.masked() {
                        for x in left..right {
                            if call.admits(x as i32, y as i32) {
                                dst.put_at(to, x as usize, 0);
                            }
                        }
                    } else if !set {
                        let dest = to + left as usize * 4;
                        write_bytes(dest as *mut u8, 0, (right - left) as usize * 4);
                    }
                    continue;
                }
                let row = bits as usize + (self.bits_offset + i as u32 * pitch) as usize;
                if direct && !call.masked() {
                    let from = row + left as usize * 4;
                    let dest = to + (left + dx) as usize * 4;
                    copy(from as *const u8, dest as *mut u8, (right - left) as usize * 4);
                    call.wrote((left + dx) as i32, (y + dy) as i32, (right + dx) as i32,
                        (y + dy) as i32 + 1);
                    continue;
                }
                for x in left..right {
                    if !call.admits((x + dx) as i32, (y + dy) as i32) {
                        continue;
                    }
                    let raw = image.raw_at(row, x as usize);
                    let pixel = if self.compression == BI_BITFIELDS { channels.unpack(raw) }
                        else { call.dib_pixel(raw) };
                    let word = if self.surface_masked != 0 { target.pack(pixel) } else {
                        call.source_word(pixel)
                    };
                    dst.put_at(to, (x + dx) as usize, word);
                    call.wrote((x + dx) as i32, (y + dy) as i32, (x + dx) as i32 + 1,
                        (y + dy) as i32 + 1);
                }
            }
        }
        if rle {
            let at = self.bits_offset as u64;
            if ordered {
                // copyWritten visits the top row first. A palette miss there can clear
                // the match table before a duplicate colour on a lower row is looked up.
                let rows = (room + snapshot) as *mut u32;
                write_bytes(rows, 0xff, index_size as usize / 4);
                Self::runs(call, bits, self.compression, at, 0, height - 1, top, bottom,
                    left, right, dx, dy, rows);
                for y in top..bottom {
                    let entry = rows.add((y - top) as usize * 2);
                    if *entry != u32::MAX {
                        let x = *entry.add(1) as i64;
                        Self::runs(call, bits, self.compression, *entry as u64, x, y, y,
                            bottom, left, right, dx, dy, core::ptr::null_mut());
                    }
                }
            } else {
                Self::runs(call, bits, self.compression, at, 0, height - 1, top, bottom,
                    left, right, dx, dy, core::ptr::null_mut());
            }
        }
        answer
    }

    // Keep the run arguments scalar so neither pass needs a closure on a linear stack.
    unsafe fn paint_run(call: &Call, bits: u64, four: bool, left: i64, right: i64,
        dx: i64, dy: i64, x: i64, y: i64, at: u64, count: u64, value: u64,
        decoded: *mut u32)
    {
        let image = &call.src;
        let dst = &call.dest;
        let literal = count == 0;
        let n = if literal { value } else { count };
        for i in (left - x).max(0) as u64..n.min((right - x) as u64) {
            if decoded.is_null() && !call.admits((x + i as i64 + dx) as i32, (y + dy) as i32) {
                continue;
            }
            let p = at + if four { i / 2 } else { i };
            if literal && p >= image.bytes as u64 {
                break;
            }
            let v = if literal { *((bits + p) as *const u8) as u64 } else {
                value
            };
            let index = if !four { v } else if i & 1 == 0 { v >> 4 } else { v & 15 };
            if !decoded.is_null() {
                let offset = y * image.columns as i64 + x + i as i64;
                *decoded.add(offset as usize) = index as u32 + 1;
                continue;
            }
            let pixel = call.dib_pixel(index as u32);
            let dib = &*core::ptr::addr_of!(call.rop).cast::<Dib>();
            let word = if dib.surface_masked != 0 { dib.surface_channels().pack(pixel) }
                else { call.packed(pixel) };
            dst.put(x + i as i64 + dx, y + dy, word);
            let (to_x, to_y) = ((x + i as i64 + dx) as i32, (y + dy) as i32);
            call.wrote(to_x, to_y, to_x + 1, to_y + 1);
        }
    }

    // Both the row index and the painter follow the same escapes and WORD-aligned literals.
    #[inline(always)]
    unsafe fn runs(call: &Call, bits: u64, compression: i32, mut at: u64, mut x: i64,
        mut y: i64, top: i64,
        bottom: i64, left: i64, right: i64, dx: i64, dy: i64, rows: *mut u32)
    {
        let image = &call.src;
        let four = compression == BI_RLE4;
        let end = image.bytes as u64;
        let byte = |i: u64| *((bits + i) as *const u8) as u64;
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
                        if rows.is_null() || call.operation == STRETCH_DIBITS {
                            Self::paint_run(call, bits, four, left, right, dx, dy, x, y, at,
                                count, value, rows);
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
const MAX_PATH_NODES: u32 = (i32::MAX as u32 - PATH_BYTES as u32) / NODE_BYTES as u32;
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
            && (self.version == VERSION as u32 || !self.extra().hits(at, bytes))
            && (!self.gdi() || !self.device().hits(at, bytes))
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
        self.style() != NULL_PEN && (self.nib_width() > 1 || self.geometric()
            && (self.text > 0 || matches!(self.style(), 1..=4 | USER_STYLE)))
    }

    fn nib_width(&self) -> i64 {
        if self.gdi() {
            if self.device().cosmetic != 0 { return 1; }
            return (rounded(self.per_pixel as f64 * self.device().dc.unit()) as i64)
                .clamp(1, i32::MAX as i64);
        }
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
        if self.gdi() && (matches!(self.operation, FILL_RECT | FRAME_RECT | RECTANGLE | ELLIPSE
            | INTERSECT_CLIP | EXCLUDE_CLIP)
            || self.operation == ROUND_RECT && self.round_steps() == 0)
        {
            let a = self.at_device(self.x, self.y);
            let b = self.at_device(self.width, self.height);
            if matches!(self.operation, INTERSECT_CLIP | EXCLUDE_CLIP) {
                // Every input span is inside the signed RGNDATA domain. An edge
                // beyond either end of that domain can only cover or miss it.
                return (a.x.min(b.x) as i32 as i64, a.y.min(b.y) as i32 as i64,
                    a.x.max(b.x) as i32 as i64, a.y.max(b.y) as i32 as i64);
            }
            let edge = self.device().dc.rtl as f64;
            return ((a.x.min(b.x) + edge) as i64, a.y.min(b.y) as i64,
                (a.x.max(b.x) + edge) as i64, a.y.max(b.y) as i64);
        }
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
        if self.gdi() && (self.device().cosmetic != 0 && self.geometric()
            || self.geometric() && self.style() == USER_STYLE && self.device().dc.unit() < 0.001
            || self.per_pixel as f64 * self.device().dc.unit() > i32::MAX as f64)
        {
            return UNSUPPORTED;
        }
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
        if self.brush > BITMAP_BRUSH as u32 && !(self.gdi() && self.brush == CHECKER_BRUSH as u32)
            || self.brush == 2 && self.hatch > 5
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
            let ok = self.check_tile(command, room, capacity, self.color, false);
            if ok != 1 {
                return ok;
            }
        }
        if self.text == BITMAP_INK as u32 {
            let ok = self.check_tile(command, room, capacity, self.key, true);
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
        if self.gdi() && self.device().dc.mapped_dc != 0
            && !matches!(self.operation, FILL_RECT | FRAME_RECT)
            && !self.shape_range(l, t, r, b)
        {
            return UNSUPPORTED;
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
            let clip = (self.clipped, self.left, self.top, self.right, self.bottom);
            if matches!(self.operation, POLYGON | POLY_POLYGON | POLYLINE | POLY_POLYLINE) {
                self.narrow(points, n);
            }
            self.figure(points, points + generated as usize * 16, n);
            (self.clipped, self.left, self.top, self.right, self.bottom) = clip;
        }
        if self.moving() {
            let last = self.stroke_vertex(points, 0, n - 1);
            let before = self.current();
            let origin = self.device_point(before);
            let shape = &mut *core::ptr::from_mut(&mut self.src).cast::<Shape>();
            shape.current_x = mapped_word(before.x + (last.x - origin.x));
            shape.current_y = mapped_word(before.y + (last.y - origin.y));
        }
        1
    }

    // The clip as far as the figure and its pen reach: each row of cells is as long as the clip is
    // wide, and a small polygon on a whole screen paid for the screen.
    unsafe fn narrow(&mut self, points: usize, n: u32) {
        let limit = if self.join() == MITER { self.miter().max(2.0) } else { 2.0 };
        let reach = limit * self.nib_width() as f64 / 2.0 + 2.0;
        let (mut l, mut t) = (f64::INFINITY, f64::INFINITY);
        let (mut r, mut b) = (f64::NEG_INFINITY, f64::NEG_INFINITY);
        for i in 0..n {
            let at = self.vertex(points, i);
            l = l.min(at.x);
            r = r.max(at.x);
            t = t.min(at.y);
            b = b.max(at.y);
        }
        let (left, top) = (self.clip_l(), self.clip_t());
        let (right, bottom) = (self.clip_r(), self.clip_b());
        self.left = left.max((l - reach) as i32).min(right);
        self.top = top.max((t - reach) as i32).min(bottom);
        self.right = right.min((r + reach) as i32).max(self.left);
        self.bottom = bottom.min((b + reach) as i32).max(self.top);
        self.clipped = 1;
    }

    // At 2^52 a half pixel no longer fits in a Number. Check mapped stroke
    // centres before generating curves or adding pen offsets to device edges.
    unsafe fn shape_range(&self, l: i64, t: i64, r: i64, b: i64) -> bool {
        const LIMIT: i64 = 1 << 52;
        let dc = &self.device().dc;
        if dc.world == 0 && dc.viewport_cx.unsigned_abs() < 1 << 19
            && dc.viewport_cy.unsigned_abs() < 1 << 19
        {
            return true;
        }
        if self.moving() && !self.device_point(self.current()).in_range() {
            return false;
        }
        if matches!(self.operation, RECTANGLE | ELLIPSE)
            || self.operation == ROUND_RECT && self.round_steps() == 0
        {
            return l > -LIMIT && t > -LIMIT && r < LIMIT && b < LIMIT;
        }
        if self.style() == NULL_PEN || matches!(self.operation, LINE_TO | POLYLINE_TO
            | ANGLE_ARC | ARC_TO)
        {
            return true;
        }
        if self.shape().point_count != 0 {
            let points = self.shape().points() as usize;
            for i in 0..self.shape().point_count {
                if !self.device_point(point(points + i as usize * 8)).in_range() {
                    return false;
                }
            }
            return true;
        }
        self.at_device(l as i32, t as i32).in_range()
            && self.at_device(l as i32, b as i32).in_range()
            && self.at_device(r as i32, t as i32).in_range()
            && self.at_device(r as i32, b as i32).in_range()
    }
}

#[derive(Clone, Copy)]
struct Point {
    x: f64,
    y: f64,
}

impl Point {
    #[inline(always)]
    fn in_range(self) -> bool {
        self.x.abs() < 4503599627370496.0 && self.y.abs() < 4503599627370496.0
    }

    // Use only where the reference takes a signed word, e.g. strokeTo's
    // endpoints and the POINT records written back to guest memory.
    #[inline(always)]
    fn signed(self) -> Self {
        Self { x: mapped_word(self.x) as f64, y: mapped_word(self.y) as f64 }
    }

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
    if value.abs() >= 4503599627370496.0 {
        return value;
    }
    let whole = value as i64;
    let floor = whole - (whole as f64 > value) as i64;
    (floor + (value - floor as f64 >= 0.5) as i64) as f64
}

fn ceiling(value: f64) -> i32 {
    let whole = value as i32;
    whole.saturating_add((value > whole as f64) as i32)
}

// Multiply the significand by the first 192 fractional bits of 2/pi, low byte
// first. Keep two quadrant bits and the signed fraction, even when the integer
// part no longer fits a double. A FLOAT angle in radians has exponent below 123.
#[inline(always)]
fn large_quadrant(angle: f64) -> (i32, f64) {
    let bits = angle.abs().to_bits();
    let mantissa = (bits & ((1 << 52) - 1)) | (1 << 52);
    let shift = 192 + 52 + 1023 - (bits >> 52) as u32;
    let mut high = 0xa2f9_836e_4e44_1529u64;
    let mut mid = 0xfc27_57d1_f534_ddc0u64;
    let mut low = 0xdb62_9599_3c43_9041u64;
    let mut carry = 0;
    let mut window = 0u64;
    let mut used = 0;
    while used < shift + 2 {
        let product = (low & 255) * mantissa + carry;
        window = (window >> 8) | (product << 56);
        carry = product >> 8;
        low = (low >> 8) | (mid << 56);
        mid = (mid >> 8) | (high << 56);
        high >>= 8;
        used += 8;
    }
    window <<= used - shift - 2;
    let quadrant = (window.wrapping_add(1 << 61) >> 62) as i32;
    let rest = (window << 2) as i64 as f64 * (FRAC_PI_2 / 18446744073709551616.0);
    if angle < 0.0 { (-quadrant, -rest) } else { (quadrant, rest) }
}

// Keeping the tail of pi/2 matters at the axes of a half-integral ellipse.
#[inline(always)]
fn circular(angle: f64) -> (f64, f64) {
    let (quadrant, x) = if angle.abs() > 1_000_000.0 {
        large_quadrant(angle)
    } else {
        let q = rounded(angle / FRAC_PI_2);
        (q as i32, (angle - q * 1.5707963267341256) - q * 6.077100506506192e-11)
    };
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
    match quadrant & 3 {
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
            return self.device_point(self.current());
        }
        let i = index - self.moving() as u32;
        if self.operation == LINE_TO {
            return self.at_device(self.x, self.y);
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
            return self.device_point(point(at));
        }
        let at = base + i as usize * 16;
        let p = Point {
            x: read_unaligned(at as *const f64),
            y: read_unaligned((at + 8) as *const f64),
        };
        if self.operation == ELLIPSE { p } else { self.device_point(p) }
    }

    // strokeTo prepends the mapped current position unchanged. It takes only
    // the following points as signed words. Polygon has no such coercion.
    #[inline(always)]
    unsafe fn stroke_vertex(&self, base: usize, first: u32, i: u32) -> Point {
        let p = self.vertex(base, i);
        if self.gdi() && i != first && (self.moving()
            || matches!(self.operation, ARC | POLYLINE | POLY_POLYLINE))
        {
            p.signed()
        } else { p }
    }

    #[inline(always)]
    fn round_radii(&self) -> (i64, i64) {
        let w = self.x.abs_diff(self.width) as i64;
        let h = self.y.abs_diff(self.height) as i64;
        ((self.src_x as i64).abs().min(w), (self.src_y as i64).abs().min(h))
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
    // RLE combines on an RGB surface. Resolve explicit indices and one-bit
    // contrast there, deferring all other quantization to the final write.
    unsafe fn pattern_ink(&self, value: u32, rgb: bool) -> u32 {
        if !rgb { return self.ink_word(value); }
        if self.dest.depth() == 1 || value >> 16 == 0x10ff {
            return self.shown(self.ink_word(value));
        }
        self.resolve(value, false)
    }

    unsafe fn ink_word(&self, value: u32) -> u32 {
        let dst = &self.dest;
        // exactColor keeps the index itself for a DIB, even past a short palette.
        if value >> 16 == 0x10ff && dst.format <= 8 {
            let index = value & 65535;
            return if index < 1 << dst.format { index } else { 0 };
        }
        let pixel = self.resolve(value, false);
        if dst.depth() != 1 {
            return self.packed(pixel);
        }
        // On one bit an inexact colour contrasts with the background. The background
        // itself takes the nearer bit, including between dashes and in opaque hatches.
        let bg = self.resolve(self.background, false);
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
            self.tile_word(if brush { self.color } else { self.key }, x, y, false, !brush)
        } else if brush && self.brush == CHECKER_BRUSH as u32 {
            self.packed(0u32.wrapping_sub((col ^ row) & 1))
        } else if brush && !hatched && dst.format == MONO {
            dither(self.resolve(self.color, false), col, row)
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
        self.wrote(x, y, x + 1, y + 1);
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
        self.mark_row(l, r, y, word);
    }

    // `mark` along a row.
    unsafe fn mark_row(&self, l: i32, r: i32, y: i32, word: u32) {
        if l >= r {
            return;
        }
        if self.rop == 13 {
            self.dest.fill(l as i64, r as i64, y as i64, word);
            self.wrote(l, y, r, y + 1);
        } else if self.dest.storage() == 32 {
            // The pen of an R2 code in the place of the pattern of a ROP3, its source unused.
            let code = self.rop - 1;
            let to = self.dest.row(y as i64) + l as usize * 4;
            combine_row(to, to, (r - l) as usize, (code & 3) * 5 | (code >> 2) * 0x50, word, false);
            self.wrote(l, y, r, y + 1);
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
            let major = major.max(1);
            let bias = (major - (db >= 0) as u64) / 2;
            let mut err;
            let mut skipped;
            if major <= u32::MAX as u64 {
                let initial = first * minor + bias;
                err = initial % major;
                skipped = initial / major;
            } else {
                // A mapped segment can span more than a DWORD. Divide each
                // prefix of first * minor without materializing the full product.
                err = 0;
                skipped = 0;
                for bit in (0..64 - first.leading_zeros()).rev() {
                    err = err * 2 + ((first >> bit) & 1) * minor;
                    skipped = skipped * 2 + err / major;
                    err %= major;
                }
                err += bias;
                skipped += err / major;
                err %= major;
            }
            let mut small = b + db.signum() * skipped as i64;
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
                if l >= r || t >= b || (!self.gdi() || self.device().dc.mapped_dc == 0)
                    && (self.x >= self.width || self.y >= self.height)
                {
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
                    let index = first + if j == count { 0 } else { j };
                    let z = self.stroke_vertex(base, first, index);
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
            let crossing = ax + distance / (by - ay) * (bx - ax);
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
            let point = self.stroke_vertex(base, start, i);
            low = low.min(point.y);
            high = high.max(point.y);
        }
        let mut top = self.clip_t().max(ceiling(low - reach - 0.5));
        let bottom_edge = self.clip_b().min(ceiling(high + reach - 0.5));
        while top < bottom_edge {
            let past = top.saturating_add(BAND_ROWS).min(self.clip_b());
            write_bytes(band as *mut i32, 0, ((past - top) * stride) as usize);
            if stroke {
                self.stroke(base, band, top, start, n, closed, 0);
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

    // WidenPath has no device clip. Charge just the crossings, in the same
    // traversal that emits them. A non-horizontal edge outside the region
    // domain empties the entire polygon, including the other figures.
    unsafe fn stroke_edge(&self, band: usize, top: i32, count: u32,
        ax: f64, ay: f64, bx: f64, by: f64) -> u32
    {
        if self.operation != WIDEN_PATH {
            self.edge(band, top, ax, ay, bx, by);
            return count;
        }
        if ay == by || count == u32::MAX { return count; }
        if ax.abs().max(ay.abs()).max(bx.abs()).max(by.abs()) >= LIMIT as f64 {
            return u32::MAX;
        }
        let first = ceiling(ay.min(by) - 0.5);
        let past = ceiling(ay.max(by) - 0.5);
        if band != 0 {
            for y in first..past {
                let crossing = ax + (y as f64 + 0.5 - ay) * (bx - ax) / (by - ay);
                let x = ceiling(crossing - 0.5);
                let key = (y as i64) << 32 | ((x + LIMIT) as i64) << 1 | (by < ay) as i64;
                let i = count + (y - first) as u32;
                write_unaligned((band + i as usize * 8) as *mut i64, key);
            }
        }
        count.saturating_add((past - first) as u32).min(u32::MAX - 1)
    }

    // Orient every piece alike, including the order of the endpoints in interpolation.
    unsafe fn piece(&self, band: usize, top: i32, mut count: u32,
        ax: f64, ay: f64, bx: f64, by: f64, cx: f64, cy: f64, dx: f64, dy: f64) -> u32
    {
        let area = ax * by - bx * ay + bx * cy - cx * by + cx * dy - dx * cy
            + dx * ay - ax * dy;
        if area < 0.0 {
            count = self.stroke_edge(band, top, count, ax, ay, dx, dy);
            count = self.stroke_edge(band, top, count, dx, dy, cx, cy);
            count = self.stroke_edge(band, top, count, cx, cy, bx, by);
            self.stroke_edge(band, top, count, bx, by, ax, ay)
        } else {
            count = self.stroke_edge(band, top, count, ax, ay, bx, by);
            count = self.stroke_edge(band, top, count, bx, by, cx, cy);
            count = self.stroke_edge(band, top, count, cx, cy, dx, dy);
            self.stroke_edge(band, top, count, dx, dy, ax, ay)
        }
    }

    unsafe fn disc(&self, band: usize, top: i32, mut count: u32, x: f64, y: f64) -> u32 {
        let h = self.nib_width() as f64 / 2.0;
        if self.operation != WIDEN_PATH && (y + h < top as f64
            || y - h > top as f64 + BAND_ROWS as f64
            || x + h < self.clip_l() as f64 || x - h > self.clip_r() as f64)
        {
            return count;
        }
        let n = sides(h);
        let mut ax = x + h;
        let mut ay = y;
        for i in 1..n {
            let (s, c) = circular(TAU * i as f64 / n as f64);
            let bx = x + h * c;
            let by = y + h * s;
            count = self.stroke_edge(band, top, count, ax, ay, bx, by);
            ax = bx;
            ay = by;
        }
        self.stroke_edge(band, top, count, ax, ay, x + h, y)
    }

    unsafe fn turn(&self, band: usize, top: i32, count: u32, x: f64, y: f64,
        ix: f64, iy: f64, ox: f64, oy: f64) -> u32
    {
        let h = self.nib_width() as f64 / 2.0;
        let cosine = sqrtf64(((1.0 + (ix * ox + iy * oy) / (h * h)) / 2.0).max(0.0));
        let round = self.join() == 0;
        if round && h * (1.0 - cosine) > 0.05 {
            return self.disc(band, top, count, x, y);
        }
        let side = if ix * oy - iy * ox > 0.0 { 1.0 } else { -1.0 };
        let ax = x + side * iy;
        let ay = y - side * ix;
        let bx = x + side * oy;
        let by = y - side * ox;
        if self.join() == BEVEL || !round && cosine * self.miter() < 1.0 {
            self.piece(band, top, count, x, y, ax, ay, bx, by, bx, by)
        } else {
            let reach = 1.0 / (2.0 * (cosine * cosine));
            let tx = x + (ax + bx - 2.0 * x) * reach;
            let ty = y + (ay + by - 2.0 * y) * reach;
            self.piece(band, top, count, x, y, ax, ay, tx, ty, bx, by)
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
            let unit = if self.gdi() { self.device().dc.unit() } else { 1.0 };
            self.shape().dash(if i >= n { i - n } else { i }) as f64 * unit
        } else {
            let widths = if i == 0 && self.style() != 2 { 3.0 } else { 1.0 };
            widths * self.nib_width() as f64
        }
    }

    unsafe fn stroke(&self, base: usize, band: usize, top: i32, first: u32, count: u32,
        closed: bool, mut events: u32) -> u32
    {
        let h = self.nib_width() as f64 / 2.0;
        let begin = self.vertex(base, first).centre();
        let mut n = count;
        let widen = self.operation == WIDEN_PATH;
        let mut cursor = (first + 1) as u64;
        if widen {
            let mut at = cursor;
            let mut prev = begin;
            let mut distinct = 1;
            n = 1;
            while at != 0 {
                (at, prev) = next_centre(base, first + count, at, prev);
                if at != 0 {
                    distinct += 1;
                    if !closed || !prev.same(begin) { n = distinct; }
                }
            }
        }
        while !widen && n > 1 {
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
                return self.piece(band, top, events, x - h, y - h, x + h, y - h,
                    x + h, y + h, x - h, y + h);
            } else if self.cap() != FLAT {
                return self.disc(band, top, events, x, y);
            }
            return events;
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
            let z = if i == n { begin }
                else if widen {
                    let (next, z) = next_centre(base, first + count, cursor, a);
                    cursor = next;
                    z
                }
                else { self.stroke_vertex(base, first, first + i).centre() };
            if a.same(z) {
                continue;
            }
            let dx = z.x - a.x;
            let dy = z.y - a.y;
            let length = hypotenuse(dx, dy);
            let (enters, leaves) = if runs != 0 && !widen {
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
                            events = self.disc(band, top, events, p.x, p.y);
                        }
                    } else {
                        events = self.turn(band, top, events, p.x, p.y, into.x, into.y,
                            out.x, out.y);
                    }
                    if last && !looped && self.cap() == 0 {
                        events = self.disc(band, top, events, q.x, q.y);
                    }
                    let square = self.cap() == SQUARE && !looped;
                    let before = (square && fresh) as u32 as f64;
                    let after = (square && last) as u32 as f64;
                    let ax = p.x - before * out.x;
                    let ay = p.y - before * out.y;
                    let bx = q.x + after * out.x;
                    let by = q.y + after * out.y;
                    events = self.piece(band, top, events, ax - out.y, ay + out.x,
                        bx - out.y, by + out.x, bx + out.y, by - out.x, ax + out.y, ay - out.x);
                    if events == u32::MAX { return events; }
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
            events = self.turn(band, top, events, begin.x, begin.y, into.x, into.y,
                initial.x, initial.y);
        }
        events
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
    unsafe fn check_tile(&self, command: u64, room: u64, capacity: u32, word: u32,
        pen: bool) -> i32
    {
        let at = word as u64 * 4;
        let mut size = TILE_BYTES as u32;
        if self.gdi() {
            let g = self.device();
            let ready = if pen { g.pen_tile_ready } else { g.tile_ready };
            size = if pen { g.pen_tile_bytes } else { g.tile_bytes };
            if ready > 1 { return BAD_RECORD; }
            if ready == 0 || size < TILE_BYTES as u32 { return NEED_SRC; }
        }
        if !self.tile_clear(command, room, capacity, at, size) {
            return BAD_RECORD;
        }
        let tile = &(*(at as *const Tile)).bitmap;
        let ok = tile.check(command, true);
        if ok < 0 {
            return ok;
        }
        if tile.id == 0 || tile.matches != 0 || tile.format <= 8 && tile.entries == 0
            || tile.hits_data(at, size) || tile.hits_palette(tile.start(), tile.bytes)
            || !self.tile_clear(command, room, capacity, tile.start(), tile.bytes)
            || !self.tile_clear(command, room, capacity, tile.palette(), tile.entries * 4)
            || self.gdi() && (!self.ink_masks(pen).valid_for(tile.format)
                || self.ink_indices(pen) > 1)
        {
            return BAD_RECORD;
        }
        if tile.ready == 0 { NEED_SRC } else { 1 }
    }

    // Shapes have no DIB input. V2 uses that part of the command for the pen.
    fn ink_masks(&self, pen: bool) -> &Masks {
        let g = self.device();
        if pen && self.version == GDI_VERSION as u32 {
            unsafe { &*core::ptr::addr_of!(g.dib_mode).cast::<Masks>() }
        } else { &g.tile_masks }
    }

    fn ink_indices(&self, pen: bool) -> u32 {
        if pen && self.version == GDI_VERSION as u32 { self.device().dib_offset }
        else { self.device().tile_indices }
    }

    unsafe fn tile_word(&self, word: u32, x: i32, y: i32, rgb: bool, pen: bool) -> u32 {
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
            if dst.format == MONO { return if rgb { raw * 0xffffff } else { raw }; }
            let value = if raw == 0 { tile.foreground } else { self.background };
            return self.pattern_ink(value, rgb);
        }
        if dst.depth() == 16 && dst.format == bitmap.format
            && (!self.gdi() || self.device().dest_masks.same(self.ink_masks(pen)))
        {
            return if rgb { self.shown(raw) } else { raw };
        }
        let pixel = if self.gdi() && self.ink_masks(pen).custom != 0 {
            self.ink_masks(pen).channels().unpack(raw)
        } else if self.gdi() && self.ink_indices(pen) != 0 && bitmap.format <= 8 {
            if raw < bitmap.entries { self.device().entry(false, bitmap.pixel(raw), true) }
            else { 0 }
        } else { bitmap.pixel(raw) };
        if dst.depth() == 1 && bitmap.depth() > 8 {
            let bit = 1 - dither(!pixel & 0xffffff, col as u32, row as u32);
            if dst.format == MONO { return if rgb { bit * 0xffffff } else { bit }; }
            let value = if bit == 0 { tile.foreground } else { self.background };
            return self.pattern_ink(value, rgb);
        }
        let cut = dst.format == 8 && bitmap.depth() > 8;
        let shown = if cut { five_bits(pixel) } else { pixel };
        if rgb { shown } else { self.packed(shown) }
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
        if self.gdi() { GDI_WORDS as u32 * 4 }
        else if self.version == VECTOR_VERSION as u32 { VECTOR_WORDS as u32 * 4 }
        else { WORDS as u32 * 4 }
    }

    // Only run can enter a vector call, after checking the whole extended record.
    fn extra(&self) -> &Vector {
        unsafe { &*((self as *const Self as usize + size_of::<Call>()) as *const Vector) }
    }

    fn masked(&self) -> bool {
        self.version != VERSION as u32 && self.extra().clip() != 0
    }

    unsafe fn admits(&self, x: i32, y: i32) -> bool {
        !self.masked() || contains(self.extra().clip(), x, y)
    }

    fn transfer_call(&self) -> bool {
        matches!(self.operation, BIT_BLT | PAT_BLT | STRETCH_BLT | TRANSPARENT_BLT | ALPHA_BLEND
            | DECODE_DIB | ENCODE_DIB | SET_DIBITS_TO_DEVICE)
            || self.gdi() && matches!(self.operation, MASK_BLT | PLG_BLT | STRETCH_DIBITS
                | DRAW_PICTURE | PARSE_DIB | SET_DIBITS | GET_DIBITS | SECTION_TABLE)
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
                || self.gdi() && n != 0 && self.device().hits(base, n)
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
                || self.gdi() && (self.surface_conflict(s)
                    || s.matches != 0 && self.device().hits(s.cache(), MATCH_BYTES as u32))
                || capacity != 0 && (s.hits_data(room, capacity) || s.hits_cache(room, capacity))
                || v.hits(s.start(), s.bytes)
                || s.entries != 0 && v.hits(s.palette(), s.entries * 4)
                || s.matches != 0 && v.hits(s.cache(), MATCH_BYTES as u32)
            {
                return BAD_RECORD;
            }
            if self.gdi() && s.matches != 0 && s.ready != 0
                && *(s.cache() as *const u32) > SLOTS as u32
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
            if matches!(self.operation, DECODE_DIB | ENCODE_DIB) && !self.gdi() {
                return UNSUPPORTED;
            }
        }
        if query == 0 && v.result() != 0 && v.result_ready == 0 {
            return NEED_RESULT;
        }
        if self.tracks_pixels() && v.result() != 0 && query == 0 {
            if v.result_bytes < 16 { return NEED_RESULT; }
            let p = v.result();
            if load(p, 0) > load(p, 2) || load(p, 1) > load(p, 3) {
                return BAD_RECORD;
            }
        }
        1
    }

    unsafe fn vector_call(&mut self, at: u64, room: u64, capacity: u32, query: u32) -> i32 {
        if self.gdi() {
            let ok = self.device_bindings(at, room, capacity);
            if ok != 1 {
                return ok;
            }
        }
        let ok = self.bindings(at, room, capacity, query);
        if ok != 1 {
            return ok;
        }
        let op = self.operation;
        let state = self.extra().path() as *mut Path;
        let open = !state.is_null() && op != INIT_PATH && (*state).path_state == 1;
        if self.gdi() {
            match op {
                GLYPHS | TEXT_EXTENT => return self.glyphs(at, room, capacity, query, open),
                SET_PIXEL | GET_PIXEL | NEAREST_COLOR =>
                    return self.single(at, room, capacity, query),
                SET_TABLE..=REFRESH_TABLE | HALFTONE_PALETTE..=DEFAULT_TABLE | LOAD_PALETTE =>
                    return self.palette_call(at, room, capacity, query),
                PARSE_DIB | GET_DIBITS | SECTION_TABLE =>
                    return self.parse_dib(at, room, capacity, query),
                CLIP_BOX..=RECT_VISIBLE => return self.visible_call(query),
                LINE_DDA => return self.line_dda(query),
                PLG_BLT | DRAW_PICTURE => return self.picture(at, room, capacity, query),
                _ => {}
            }
        }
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
            return if self.tracks_pixels() && self.extra().result() != 0 { 16 } else { 0 };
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
            || self.phase > 2 || n > MAX_PATH_NODES || self.path_state == 0 && n != 0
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
                if n == MAX_PATH_NODES {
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
fn cubic_steps(a: Point, b: Point, c: Point, d: Point) -> u32 {
    let reach = hypotenuse(b.x - a.x, b.y - a.y) + hypotenuse(c.x - b.x, c.y - b.y)
        + hypotenuse(d.x - c.x, d.y - c.y);
    ceiling(reach / 2.0).max(1) as u32
}

#[inline(always)]
fn cubic_point(a: Point, b: Point, c: Point, d: Point, i: u32, steps: u32) -> Point {
    let t = i as f64 / steps as f64;
    let u = 1.0 - t;
    let w = u * u * u;
    let x = 3.0 * u * u * t;
    let y = 3.0 * u * t * t;
    let z = t * t * t;
    Point {
        x: rounded(w * a.x + x * b.x + y * c.x + z * d.x),
        y: rounded(w * a.y + x * b.y + y * c.y + z * d.y),
    }
}

// WidenPath's read-only sizing pass cannot stage flattened nodes. Replay the
// same samples on both passes, with the cubic step in the cursor's high word.
#[inline(always)]
unsafe fn next_centre(base: usize, end: u32, mut cursor: u64, previous: Point) -> (u64, Point) {
    while (cursor as u32) < end {
        let i = cursor as u32;
        let p = node(base, i);
        let next = if load(p, 2) == PT_CURVE {
            let a = point(p - 12);
            let b = point(p);
            let c = point(p + 12);
            let d = point(p + 24);
            let steps = cubic_steps(a, b, c, d);
            let step = (cursor >> 32) as u32 + 1;
            cursor = if step == steps { (i + 3) as u64 } else { address(i, step) };
            cubic_point(a, b, c, d, step, steps)
        } else {
            cursor += 1;
            point(p)
        }.centre();
        if !previous.same(next) { return (cursor, next); }
    }
    (0, previous)
}

#[inline(always)]
unsafe fn walk_cubic(out: usize, n: u32, a: Point, b: Point, c: Point, d: Point,
    region: bool, mut range: u64) -> (i32, u64)
{
    let steps = cubic_steps(a, b, c, d);
    if steps > MAX_VERTICES {
        return (UNSUPPORTED, 0);
    }
    let mut prev = a;
    let mut next = n;
    for i in 1..=steps {
        let p = cubic_point(a, b, c, d, i, steps);
        if !p.same(prev) {
            if next == MAX_PATH_NODES {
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
        if self.version != VERSION as u32 && self.extra().path() != 0 {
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
                let q = self.logical_point(point(p));
                let to = s.points() as usize + i as usize * 8;
                store(to, 0, mapped_word(q.x));
                store(to, 1, mapped_word(q.y));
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
            return self.widen(path, room, capacity, query);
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
        if n > MAX_PATH_NODES {
            return UNSUPPORTED;
        }
        if out == 0 {
            return n as i32;
        }
        if self.gdi() && self.device().dc.mapped_dc != 0
            && !matches!(op, RECTANGLE | ELLIPSE | ROUND_RECT)
        {
            let first = if direct { 0 } else { (*state).path_count };
            for i in first..n {
                let p = node(out, i);
                if !direct && i == first && (*state).phase == 2 && load(p, 2) == PT_MOVE
                    && matches!(op, LINE_TO | POLYLINE_TO | POLY_BEZIER_TO | ARC_TO | ANGLE_ARC
                        | POLY_DRAW) && (op != POLY_DRAW || *(s.counts() as *const u8) != 6)
                {
                    continue;
                }
                let placed = self.device_point(point(p));
                store(p, 0, mapped_word(placed.x));
                store(p, 1, mapped_word(placed.y));
            }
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
        let a = self.at_device(self.x, self.y).signed();
        let z = self.at_device(self.width, self.height).signed();
        let (l, t) = (a.x.min(z.x) as i64, a.y.min(z.y) as i64);
        let (mut r, mut b) = (a.x.max(z.x) as i64, a.y.max(z.y) as i64);
        if self.extra().advanced == 0 {
            if l == r || t == b {
                return 0;
            }
            r -= 1;
            b -= 1;
        }
        let ellipse = self.operation == ELLIPSE;
        let corner = self.at_device(self.x.wrapping_add(self.src_x),
            self.y.wrapping_add(self.src_y)).signed();
        let dx = if self.gdi() { (corner.x - a.x).abs() as i64 } else { (self.src_x as i64).abs() };
        let dy = if self.gdi() { (corner.y - a.y).abs() as i64 } else { (self.src_y as i64).abs() };
        let round = self.operation == ROUND_RECT && dx != 0 && dy != 0;
        let count = if ellipse { 13 } else if round { 16 } else { 4 };
        if out == 0 {
            return count;
        }
        let rx = if ellipse { (r - l) as f64 / 2.0 }
            else { (dx.min(r - l) / 2) as f64 };
        let ry = if ellipse { (b - t) as f64 / 2.0 }
            else { (dy.min(b - t) / 2) as f64 };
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
        let way = if to >= from { 1.0 } else { -1.0 };
        let quarter = way * from / FRAC_PI_2;
        if quarter.abs() >= 9007199254740992.0
            || (to - from).abs() / FRAC_PI_2 > (MAX_PATH_NODES / 3 + 2) as f64
        {
            return UNSUPPORTED;
        }
        let whole = quarter as i64;
        let mut cut = (whole - (whole as f64 > quarter) as i64 + 1) as f64 * way;
        let mut a = from;
        loop {
            if next > MAX_PATH_NODES - 3 || cut + way == cut {
                return UNSUPPORTED;
            }
            let q = cut * FRAC_PI_2;
            let last = if way > 0.0 { q > to + 1e-9 } else { q < to - 1e-9 };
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

unsafe fn sort_events(base: usize, count: u32) {
    for i in (0..count / 2).rev() {
        sift(base, i, count, event_at(base, i));
    }
    for i in (1..count).rev() {
        let last = event_at(base, i);
        write_unaligned((base + i as usize * 8) as *mut i64, event_at(base, 0));
        sift(base, 0, i, last);
    }
}

unsafe fn spans(base: usize, count: u32, mode: i32, alternate: bool,
    out: usize, y: i32, past: i32) -> usize
{
    sort_events(base, count);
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
            FRAME_RGN => first && b != 4,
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
            FRAME_RGN => FRAME_RGN,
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
            if op == FRAME_RGN {
                // Each translated copy has disjoint runs even after dropping
                // inverted ones. Four simultaneous hits identify the interior.
                for i in 0..4 {
                    let dx = if i < 2 { self.width } else { 0 };
                    let dy = if i >= 2 { self.height } else { 0 };
                    let info = area_events(v.area(), y, events, 2, op,
                        if i & 1 == 0 { dx } else { dx.wrapping_neg() },
                        if i & 1 == 0 { dy } else { dy.wrapping_neg() }, count, past);
                    count = info as u32;
                    past = (info >> 32) as i32;
                }
            } else if op == IMPORT_RGN && self.shape().points() != 0 {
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
    unsafe fn stroke_events(&self, path: &Path, out: usize) -> u32 {
        let base = path.nodes();
        let mut count = 0;
        let mut first = 0;
        while first < path.path_count {
            let end = figure_end(base, first, path.path_count);
            let closed = load(node(base, end - 1), 2) & PT_CLOSE != 0;
            count = self.stroke(base, out, 0, first, end - first, closed, count);
            if count == u32::MAX { break; }
            first = end;
        }
        count
    }

    // Sort by row, column and winding. Two consumed crossings pay for
    // each RECT, so the sorted array can become the bands in place.
    unsafe fn widen(&self, path: &mut Path, room: u64, capacity: u32, query: u32) -> i32 {
        let count = self.stroke_events(path, 0);
        if count == u32::MAX || count == 0 {
            if query != 0 { return 0; }
            path.reset(2);
            return 1;
        }
        if count / 2 > MAX_PATH_NODES / 4 {
            return UNSUPPORTED;
        }
        let size = path_size(count / 2 * 4);
        let need = count * 8;
        if query != 0 {
            return if query == 2 { size as i32 } else { need as i32 };
        }
        if size > self.extra().path_bytes { return NEED_PATH; }
        if need > capacity { return NEED_ROOM; }
        // join_band uses the exclusive end as a native cursor.
        if room + need as u64 > usize::MAX as u64 { return BAD_RECORD; }

        let out = room as usize;
        self.stroke_events(path, out);
        sort_events(out, count);
        let mut previous = out;
        let mut next = out;
        let mut i = 0;
        while i < count {
            let y = (event_at(out, i) >> 32) as i32;
            let mut end = next;
            let mut winding = 0;
            let mut left = 0;
            while i < count && (event_at(out, i) >> 32) as i32 == y {
                let key = event_at(out, i) & !1;
                let x = (key as u32 >> 1) as i32 - LIMIT;
                let before = winding;
                while i < count && event_at(out, i) & !1 == key {
                    winding += if event_at(out, i) & 1 == 0 { 1 } else { -1 };
                    i += 1;
                }
                if before == 0 {
                    left = x;
                } else if winding == 0 {
                    rect(end, left, y, x, y + 1);
                    end += 16;
                }
            }
            let joined = join_band(out, previous, next, end);
            previous = out + (joined >> 32) as usize;
            next = out + joined as u32 as usize;
        }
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
        let frame = self.operation == FRAME_RGN && self.gdi() && self.device().dc.mapped_dc != 0;
        let plan = if frame { self.sweep(0, 0, 0, 0, 0, 0) } else { 0 };
        if plan == u64::MAX { return UNSUPPORTED; }
        let w = self.clip_r().saturating_sub(self.clip_l()).max(0);
        let h = self.clip_b().saturating_sub(self.clip_t()).max(0);
        let size = if flood {
            // A word per queue entry, or two seed words and a visited byte
            // per pixel plus the initial seed. Bound the product before scaling.
            let cells = w as u64 * h as u64;
            if self.gdi() {
                if cells > ((i32::MAX - 4) / 9) as u64 { return UNSUPPORTED; }
                cells as u32 * 9 + 4
            } else {
                if cells > (i32::MAX / 4) as u64 { return UNSUPPORTED; }
                cells as u32 * 4
            }
        } else { (plan >> 32) as u32 + plan as u32 };
        if query != 0 {
            return if query == 1 { size as i32 } else { 0 };
        }
        if self.dest.ready == 0 {
            return NEED_DEST;
        }
        if size > capacity {
            return NEED_ROOM;
        }
        if flood {
            if self.gdi() {
                return self.flood_runs(room as *mut u32, w as u32, h as u32);
            }
            return self.flood(room as *mut u32, w as u32, h as u32);
        }
        let dx = self.width.wrapping_abs();
        let dy = self.height.wrapping_abs();
        let a = if frame {
            if room + size as u64 > usize::MAX as u64 { return BAD_RECORD; }
            let out = (room + (plan >> 32)) as usize;
            self.sweep(room as usize, out, 0, 0, 0, 0);
            out
        } else { a };
        let mut p = a + 32;
        while p < region_end(a) {
            // regionPieces explicitly calls orderedRect, which coerces both corners.
            let first = self.device_point(point(p)).signed();
            let last = self.device_point(point(p + 8)).signed();
            let l = (first.x.min(last.x) as i32).max(self.clip_l());
            let t = (first.y.min(last.y) as i32).max(self.clip_t());
            let r = (first.x.max(last.x) as i32).min(self.clip_r());
            let b = (first.y.max(last.y) as i32).min(self.clip_b());
            if self.operation == INVERT_RGN {
                for y in t..b {
                    for x in l..r {
                        if self.admits(x, y) {
                            let raw = self.dest.raw(x as i64, y as i64);
                            self.dest.put(x as i64, y as i64, !raw);
                        }
                    }
                }
            } else if self.operation == FRAME_RGN && !frame && self.brush != 1 {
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
        let pixel = self.read_dest(x, y);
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
        let color = self.resolve(self.key, false);
        let target = if dst.format <= 8 { dst.pixel(dst.nearest(color).0) }
            else { self.shown(self.packed(color)) };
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
                let a = self.device_point(point(s.vertex_at(3 * i)));
                let b = self.device_point(point(s.vertex_at(3 * i + 1)));
                let c = self.device_point(point(s.vertex_at(3 * i + 2)));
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
        if self.dest.format == MONO {
            return 1;
        }
        for k in 0..self.piece_count() {
            for i in 0..s.ring_count {
                if self.mode == 2 {
                    self.triangle(s.vertex_at(i * 3), s.vertex_at(i * 3 + 1),
                        s.vertex_at(i * 3 + 2), k);
                } else {
                    self.shade_box(s.vertex_at(i * 2), s.vertex_at(i * 2 + 1), k);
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
        self.dest.put(x as i64, y as i64, self.packed(pixel));
    }

    unsafe fn shade_box(&self, first: usize, second: usize, k: usize) {
        let a = self.device_point(point(first));
        let b = self.device_point(point(second));
        let (l, t, r, end) = self.clip_piece(k);
        let vertical = self.mode == 1;
        let from = if vertical { a.y } else { a.x };
        let to = if vertical { b.y } else { b.x };
        for y in (t as i32).max(a.y.min(b.y) as i32)..(end as i32).min(a.y.max(b.y) as i32) {
            for x in (l as i32).max(a.x.min(b.x) as i32)..(r as i32).min(a.x.max(b.x) as i32) {
                let at = if vertical { y } else { x } as f64;
                self.shade(x, y, first, second, first, to - at, at - from, 0.0, to - from);
            }
        }
    }

    unsafe fn triangle(&self, first: usize, second: usize, third: usize, k: usize) {
        let a = self.device_point(point(first));
        let b = self.device_point(point(second));
        let c = self.device_point(point(third));
        let (left, top, right, bottom) = self.clip_piece(k);
        let det = (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y);
        if det == 0.0 {
            return;
        }
        let t = (top as i32).max(a.y.min(b.y).min(c.y) as i32);
        let end = (bottom as i32).min(a.y.max(b.y).max(c.y) as i32);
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
            for x in (left as i32).max(l)..(right as i32).min(r) {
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

// GDI commands add the resolved DC bindings. Neither handles nor callbacks enter the raster.
impl Masks {
    fn valid_for(&self, format: u32) -> bool {
        self.custom == 0 || self.custom == 1 && matches!(format, 16 | 32)
    }

    #[inline(always)]
    fn channels(&self) -> Channels {
        Channels(Channel::new(self.red), Channel::new(self.green), Channel::new(self.blue))
    }

    fn same(&self, b: &Self) -> bool {
        self.custom == b.custom && (self.custom == 0
            || self.red == b.red && self.green == b.green && self.blue == b.blue)
    }
}

impl Mapping {
    fn valid(&self) -> bool {
        self.mapped_dc <= 1 && self.rtl <= self.mapped_dc && self.world <= self.mapped_dc
            && (self.mapped_dc == 0 || self.window_cx != 0 && self.window_cy != 0
                && self.viewport_cx != 0 && self.viewport_cy != 0)
            && (self.world == 0 || self.m11.is_finite() && self.m12.is_finite()
                && self.m21.is_finite() && self.m22.is_finite() && self.translate_x.is_finite()
                && self.translate_y.is_finite() && self.determinant() != 0.0)
    }

    fn determinant(&self) -> f64 {
        self.m11 as f64 * self.m22 as f64 - self.m12 as f64 * self.m21 as f64
    }

    fn unit(&self) -> f64 {
        if self.mapped_dc == 0 {
            return 1.0;
        }
        let x = (self.viewport_cx as f64 / self.window_cx as f64).abs();
        if self.world == 0 {
            return x;
        }
        let y = self.viewport_cy as f64 / self.window_cy as f64;
        hypotenuse(self.m11 as f64 * x, self.m12 as f64 * y)
    }

    // Preserve Number-sized edges for intersection. Page mapping rounds separately
    // from the world transform. RTL is last on the way out.
    #[inline(always)]
    fn map(&self, p: Point, columns: i32, inverse: bool) -> Point {
        if self.mapped_dc == 0 {
            return p;
        }
        let (mut x, mut y) = (p.x, p.y);
        if inverse {
            if self.rtl != 0 { x = columns as f64 - 1.0 - x; }
        } else if self.world != 0 {
            x = rounded(self.m11 as f64 * p.x + self.m21 as f64 * p.y + self.translate_x as f64);
            y = rounded(self.m12 as f64 * p.x + self.m22 as f64 * p.y + self.translate_y as f64);
        }
        if inverse {
            x = Self::page(x, self.viewport_x, self.window_x, self.viewport_cx, self.window_cx);
            y = Self::page(y, self.viewport_y, self.window_y, self.viewport_cy, self.window_cy);
        } else {
            x = Self::page(x, self.window_x, self.viewport_x, self.window_cx, self.viewport_cx);
            y = Self::page(y, self.window_y, self.viewport_y, self.window_cy, self.viewport_cy);
            if self.rtl != 0 { x = columns as f64 - 1.0 - x; }
        }
        if inverse && self.world != 0 {
            let a = x - self.translate_x as f64;
            let b = y - self.translate_y as f64;
            let det = self.determinant();
            x = rounded((self.m22 as f64 * a - self.m21 as f64 * b) / det);
            y = rounded((self.m11 as f64 * b - self.m12 as f64 * a) / det);
        }
        Point { x, y }
    }

    #[inline(always)]
    fn page(value: f64, from: i32, to: i32, src: i32, dst: i32) -> f64 {
        rounded((value - from as f64) * dst as f64 / src as f64) + to as f64
    }
}

impl Gdi {
    fn logical(&self) -> usize { address(self.logical_lo, self.logical_hi) as usize }
    fn info(&self) -> usize { address(self.info_lo, self.info_hi) as usize }

    fn binding(&self, i: usize) -> usize {
        core::ptr::addr_of!(self.logical_lo) as usize + i * 16
    }

    fn hits(&self, at: u64, n: u32) -> bool {
        self.hits_inputs(at, n) || self.mask_bitmap.id != 0 && self.mask_bitmap.hits_data(at, n)
    }

    fn hits_inputs(&self, at: u64, n: u32) -> bool {
        unsafe {
            for i in 0..3 {
                let p = self.binding(i);
                let len = load(p, 2) as u32;
                if len != 0 && overlap(at, n, read_unaligned(p as *const u64), len) {
                    return true;
                }
            }
        }
        false
    }

    unsafe fn entry(&self, source: bool, index: u32, wrap: bool) -> u32 {
        let n = if source { self.source_pal_count } else { self.logical_count };
        if n == 0 {
            return 0;
        }
        let at = if source { address(self.source_pal_lo, self.source_pal_hi) as usize }
            else { self.logical() };
        let i = if wrap { index % n } else if index < n { index } else { 0 };
        color_ref(load(at, i as usize) as u32)
    }
}

unsafe fn grow_bounds(p: usize, left: i32, top: i32, right: i32, bottom: i32) {
    let l = load(p, 0);
    let t = load(p, 1);
    let r = load(p, 2);
    let b = load(p, 3);
    if l == r || t == b {
        rect(p, left, top, right, bottom);
    } else {
        rect(p, l.min(left), t.min(top), r.max(right), b.max(bottom));
    }
}

impl Call {
    // The calls whose bounds are the pixels they write. Those of a line, a box or a gradient are
    // its shape's, which the caller knows.
    fn tracks_pixels(&self) -> bool {
        self.version == GDI_VERSION as u32 && matches!(self.operation, BIT_BLT | STRETCH_BLT
            | MASK_BLT | PLG_BLT | PAT_BLT | ALPHA_BLEND | TRANSPARENT_BLT | FILL_RECT | FRAME_RECT
            | POLYGON | POLY_POLYGON | GLYPHS | SET_DIBITS_TO_DEVICE | DRAW_PICTURE)
    }

    // The bounds asked for, if any, take in a rectangle that is being written.
    #[inline(always)]
    unsafe fn wrote(&self, l: i32, t: i32, r: i32, b: i32) {
        if self.version == GDI_VERSION as u32 && self.extra().result() != 0
            && self.tracks_pixels()
        {
            grow_bounds(self.extra().result(), l, t, r, b);
        }
    }

    fn live_mask(&self) -> bool {
        self.version == GDI_VERSION as u32 && self.operation == MASK_BLT
            && self.device().dib_size == 1
    }

    fn mask_view(&self, surface: &Surface) -> bool {
        let mask = &self.device().mask_bitmap;
        surface.id != 0 && surface.start() == mask.start() && surface.bytes == mask.bytes
            && surface.columns == mask.columns && surface.rows == mask.rows
            && surface.pitch == mask.pitch && surface.bottom_up == mask.bottom_up
            && surface.format == mask.format && surface.entries == mask.entries
            && (mask.entries == 0 || surface.palette() == mask.palette())
    }

    fn surface_conflict(&self, s: &Surface) -> bool {
        let g = self.device();
        if self.live_mask() && self.mask_view(s) {
            return g.hits_inputs(s.start(), s.bytes)
                || s.entries != 0 && g.hits_inputs(s.palette(), s.entries * 4);
        }
        g.hits(s.start(), s.bytes) || s.entries != 0 && g.hits(s.palette(), s.entries * 4)
    }

    fn gdi(&self) -> bool {
        self.version == GDI_VERSION as u32 || self.version == GDI_V1_VERSION as u32
    }

    fn device(&self) -> &Gdi {
        unsafe { &*((self as *const Self as usize + VECTOR_WORDS as usize * 4) as *const Gdi) }
    }

    unsafe fn device_mut(&mut self) -> &mut Gdi {
        &mut *((self as *mut Self as usize + VECTOR_WORDS as usize * 4) as *mut Gdi)
    }

    unsafe fn device_bindings(&self, at: u64, room: u64, capacity: u32) -> i32 {
        let g = self.device();
        let mask = &g.mask_bitmap;
        if self.version == GDI_VERSION as u32 && self.operation == MASK_BLT
            && (g.dib_size > 1 || self.live_mask() && (mask.id == 0 || !self.mask_view(&self.dest)))
        {
            return BAD_RECORD;
        }
        if !g.dc.valid() || !g.source_dc.valid() || g.stock > 1 || g.same_dc > 1
            || g.cosmetic > 1 || g.tile_indices > 1 || g.tile_masks.custom > 1
            || !g.dest_masks.valid_for(self.dest.format) || !g.src_masks.valid_for(self.src.format)
            || g.logical_count > 65535 || g.source_pal_count > 65535
            || capacity != 0 && !valid(room, capacity)
        {
            return BAD_RECORD;
        }
        if mask.id == 0 && (mask.bytes != 0 || mask.entries != 0 || mask.matches != 0
            || mask.ready != 0)
        {
            return BAD_RECORD;
        }
        if mask.id != 0 {
            if !matches!(self.operation, MASK_BLT | PLG_BLT) || mask.matches != 0 {
                return BAD_RECORD;
            }
            if mask.depth() != 1 {
                return 0;
            }
            let ok = mask.check(at, true);
            if ok != 1 {
                return ok;
            }
            if mask.hits_palette(mask.start(), mask.bytes) {
                return BAD_RECORD;
            }
        }
        for i in 0..5 {
            let base;
            let n;
            if i < 3 {
                let p = g.binding(i);
                base = read_unaligned(p as *const u64);
                n = load(p, 2) as u32;
                let ready = load(p, 3) as u32;
                if ready > 1 || base == 0 && (n != 0 || ready != 0) {
                    return BAD_RECORD;
                }
                if base != 0 && ready == 0 {
                    return if i == 2 { NEED_INFO } else { NEED_PALETTE };
                }
            } else if mask.id == 0 {
                break;
            } else if i == 3 {
                base = mask.start();
                n = mask.bytes;
            } else {
                base = mask.palette();
                n = mask.entries * 4;
            }
            if n == 0 {
                continue;
            }
            if !valid(base, n) || overlap(base, n, at, self.command_bytes())
                || capacity != 0 && overlap(base, n, room, capacity)
            {
                return BAD_RECORD;
            }
            for j in 0..i.min(3) {
                let q = g.binding(j);
                let before = read_unaligned(q as *const u64);
                let len = load(q, 2) as u32;
                if len != 0 && overlap(base, n, before, len)
                    && !(i == 1 && base == before && len == n && !self.palette_op())
                {
                    return BAD_RECORD;
                }
            }
        }
        if g.logical_bytes < g.logical_count * 4 || g.source_pal_bytes < g.source_pal_count * 4 {
            return NEED_PALETTE;
        }
        if mask.id != 0 && mask.ready == 0 { NEED_MASK } else { 1 }
    }

    fn palette_op(&self) -> bool {
        matches!(self.operation, SET_TABLE..=REFRESH_TABLE | HALFTONE_PALETTE | LOAD_PALETTE)
    }

    #[inline(always)]
    fn device_point(&self, p: Point) -> Point {
        if self.gdi() { self.device().dc.map(p, self.dest.columns, false) } else { p }
    }

    #[inline(always)]
    fn logical_point(&self, p: Point) -> Point {
        if self.gdi() { self.device().dc.map(p, self.dest.columns, true) } else { p }
    }

    #[inline(always)]
    fn at_device(&self, x: i32, y: i32) -> Point {
        self.device_point(Point { x: x as f64, y: y as f64 })
    }

    unsafe fn resolve(&self, value: u32, source: bool) -> u32 {
        let surface = if source { &self.src } else { &self.dest };
        if self.gdi() && value & 0x01000000 != 0 {
            self.device().entry(source, value & 65535, false)
        } else {
            surface.shape_pixel(value)
        }
    }

    unsafe fn packed(&self, pixel: u32) -> u32 {
        if self.gdi() && self.device().dest_masks.custom != 0 {
            self.device().dest_masks.channels().pack(pixel)
        } else {
            self.dest.pack(pixel)
        }
    }

    unsafe fn shown(&self, word: u32) -> u32 {
        if self.gdi() && self.device().dest_masks.custom != 0 {
            self.device().dest_masks.channels().unpack(word)
        } else {
            self.dest.pixel(word)
        }
    }

    unsafe fn read_dest(&self, x: i32, y: i32) -> u32 {
        self.shown(self.dest.raw(x as i64, y as i64))
    }

    unsafe fn source_pixel(&self, word: u32) -> u32 {
        if self.gdi() && self.device().src_masks.custom != 0 {
            self.device().src_masks.channels().unpack(word)
        } else {
            self.src.pixel(word)
        }
    }

    unsafe fn source_match(&self, value: u32) -> u32 {
        let pixel = if self.gdi() { self.resolve(value, true) } else { color_ref(value) };
        if self.gdi() && self.device().src_masks.custom != 0 {
            self.device().src_masks.channels().pack(pixel)
        } else {
            self.src.pack(pixel)
        }
    }
}

impl Call {
    unsafe fn destination(&self, at: u64, room: u64, capacity: u32, query: u32) -> i32 {
        if self.dest.id == 0 {
            return 0;
        }
        let ok = self.dest.check(at, false);
        if ok != 1 {
            return ok;
        }
        if self.conflict(at, room, capacity, false) {
            return BAD_RECORD;
        }
        if query == 0 && self.dest.ready == 0 { NEED_DEST } else { 1 }
    }

    // COLORREF and signed scan counts have no spare values for delivery failures.
    unsafe fn answer(&mut self, value: i32) -> i32 {
        self.device_mut().value = value;
        1
    }

    unsafe fn single(&mut self, at: u64, room: u64, capacity: u32, query: u32) -> i32 {
        let ok = self.destination(at, room, capacity, query);
        if ok != 1 {
            return ok;
        }
        if self.operation == SET_PIXEL && !(1..=16).contains(&self.rop) {
            return BAD_RECORD;
        }
        if query != 0 {
            return 0;
        }
        let p = self.at_device(self.x, self.y);
        // SetPixel coerces before checking the clip. GetPixel tests the mapped
        // location against the bounds before it takes its integer coordinates.
        let (x, y) = if self.operation == SET_PIXEL {
            (mapped_word(p.x), mapped_word(p.y))
        } else { (p.x as i32, p.y as i32) };
        let found = if self.operation == NEAREST_COLOR {
            self.shown(self.packed(self.resolve(self.color, false)))
        } else if x < 0 || y < 0 || x >= self.dest.columns || y >= self.dest.rows {
            return self.answer(-1);
        } else if self.operation == GET_PIXEL {
            self.read_dest(x, y)
        } else {
            if x < self.clip_l() || y < self.clip_t() || x >= self.clip_r()
                || y >= self.clip_b() || !self.admits(x, y)
            {
                return self.answer(-1);
            }
            let word = self.exact_word(self.color);
            if self.rop != 11 {
                self.mark(x, y, word);
            }
            self.shown(word)
        };
        self.answer(color_ref(found) as i32)
    }

    unsafe fn exact_word(&self, value: u32) -> u32 {
        if self.dest.format <= 8 && value >> 16 == 0x10ff {
            let index = value & 65535;
            if index < 1 << self.dest.format { index } else { 0 }
        } else {
            self.packed(self.resolve(value, false))
        }
    }

    #[inline(always)]
    unsafe fn glyph(&self, index: u32) -> usize {
        self.shape().points() as usize + index as usize * size_of::<Glyph>()
    }

    unsafe fn glyphs(&mut self, at: u64, room: u64, capacity: u32, query: u32, open: bool) -> i32 {
        let g = self.device();
        let s = self.shape();
        let paint = self.operation == GLYPHS;
        if paint && open {
            // The recording DC acknowledges text without adding outlines.
            return (query == 0) as i32;
        }
        if paint {
            let ok = self.destination(at, room, capacity, query);
            if ok != 1 {
                return ok;
            }
        }
        if g.has_rect > 1 || self.opaque > 1 || g.cell_height < 0 || s.inputs_ready > 1
            || paint && !(1..=16).contains(&self.rop) || s.ring_count > s.point_count
            || s.point_count > u32::MAX / GLYPH_BYTES as u32
        {
            return BAD_RECORD;
        }
        if s.point_count != 0 && (s.inputs_ready == 0
            || s.points_bytes < s.point_count * GLYPH_BYTES as u32
            || s.counts_bytes < s.ring_count * 4)
        {
            return NEED_SRC;
        }
        let mut width = 0i64;
        for i in 0..s.point_count {
            let glyph = self.glyph(i);
            width += if i < s.ring_count { s.ring_size(i) as i32 }
                else { load(glyph, advance() as usize) } as i64;
            if !paint {
                continue;
            }
            let base = read_unaligned(glyph as *const u64);
            let len = load(glyph, coverage_bytes() as usize) as u32;
            let w = load(glyph, glyph_width() as usize);
            let h = load(glyph, glyph_height() as usize);
            let pitch = load(glyph, glyph_pitch() as usize) as u32;
            let ready = load(glyph, coverage_ready() as usize) as u32;
            if w < 0 || h < 0 || ready > 1
                || !self.input_clear(at, room, capacity, base, len)
                || len != 0 && s.overlaps(base, len)
            {
                return BAD_RECORD;
            }
            if w == 0 || h == 0 {
                continue;
            }
            let needed = (h - 1) as u64 * pitch as u64 + w as u64;
            if pitch < w as u32 || needed > u32::MAX as u64 {
                return BAD_RECORD;
            }
            if ready == 0 || needed > len as u64 {
                return NEED_GLYPH;
            }
        }
        if query != 0 {
            return 0;
        }
        if paint {
            let update = g.text_align & 1 != 0;
            let start = if update { self.current() }
                else { Point { x: self.x as f64, y: self.y as f64 } };
            let origin = self.device_point(start).signed();
            let left = origin.x as i64 - match g.text_align & 6 {
                2 => width, 6 => width >> 1, _ => 0,
            };
            let top = origin.y as i64 - match g.text_align & 24 {
                8 => g.cell_height as i64, 24 => g.ascent as i64, _ => 0,
            };
            let a = self.at_device(self.src_x, self.src_y);
            let b = self.at_device(self.src_width, self.src_height);
            let flip = g.dc.rtl as f64;
            let ordered = g.dc.mapped_dc != 0;
            let l = if ordered { a.x.min(b.x) + flip } else { a.x };
            let r = if ordered { a.x.max(b.x) + flip } else { b.x };
            let t = if ordered { a.y.min(b.y) } else { a.y };
            let bottom = if ordered { a.y.max(b.y) } else { b.y };
            let narrow = g.has_rect != 0 && g.text_flags & 4 != 0;
            let boxed = g.has_rect != 0 && g.text_flags & 2 != 0;
            let ink = self.resolve(self.text, false);
            let bg = self.resolve(self.background, false);
            let words = self.rop == 13 && self.dest.format == 32 && g.dest_masks.custom == 0;
            for k in 0..self.piece_count() {
                let (mut x0, mut y0, mut x1, mut y1) = self.clip_piece(k);
                // ExtTextOut takes x and y as signed words, but compares the
                // mapped rectangle with the painter's clip at full precision.
                if narrow || boxed {
                    let from_x = l.max(x0 as f64);
                    let to_x = r.min(x1 as f64);
                    let from_y = t.max(y0 as f64);
                    let to_y = bottom.min(y1 as f64);
                    if from_x < to_x && from_y < to_y {
                        if boxed {
                            for y in from_y as i32..to_y as i32 {
                                self.text_row(from_x as i32, to_x as i32, y, bg);
                            }
                        }
                        if narrow {
                            x0 = from_x as i64;
                            x1 = to_x as i64;
                            y0 = from_y as i64;
                            y1 = to_y as i64;
                        }
                    } else if narrow {
                        continue;
                    }
                }
                if !boxed && self.opaque != 0 {
                    for y in y0.max(top)..y1.min(top + g.cell_height as i64) {
                        let (from, to) = (x0.max(left), x1.min(left + width));
                        self.text_row(from as i32, to as i32, y as i32, bg);
                    }
                }
                let mut pen = left;
                for i in 0..s.point_count {
                    let glyph = self.glyph(i);
                    let x = pen + load(glyph, glyph_left() as usize) as i64;
                    let y = top + load(glyph, glyph_top() as usize) as i64;
                    pen += if i < s.ring_count { s.ring_size(i) as i32 }
                        else { load(glyph, advance() as usize) } as i64;
                    let w = load(glyph, glyph_width() as usize) as i64;
                    if w == 0 { continue; }
                    let h = load(glyph, glyph_height() as usize) as i64;
                    let pitch = load(glyph, glyph_pitch() as usize) as u32;
                    let base = read_unaligned(glyph as *const u64) as usize;
                    for py in y0.max(y)..y1.min(y + h) {
                        let row = base + (py - y) as usize * pitch as usize;
                        if words {
                            let to = self.dest.row(py);
                            for px in x0.max(x)..x1.min(x + w) {
                                let alpha = *((row + (px - x) as usize) as *const u8) as u32;
                                if alpha == 0 { continue; }
                                let at = (to + px as usize * 4) as *mut u32;
                                let pixel = if alpha == 255 { ink }
                                    else { blend(ink, read_unaligned(at), alpha, false) };
                                write_unaligned(at, pixel & 0xffffff);
                                self.wrote(px as i32, py as i32, px as i32 + 1, py as i32 + 1);
                            }
                            continue;
                        }
                        for px in x0.max(x)..x1.min(x + w) {
                            let alpha = *((row + (px - x) as usize) as *const u8) as u32;
                            if alpha != 0 {
                                let under = self.read_dest(px as i32, py as i32);
                                let pixel = blend(ink, under, alpha, false) & 0xffffff;
                                self.text_pixel(px as i32, py as i32, pixel);
                            }
                        }
                    }
                }
            }
            if update {
                let x = (start.x as i64 + width) as i32;
                let path = self.extra().path() as *mut Path;
                if !path.is_null() {
                    (*path).position_x = x;
                }
                self.position(x, start.y as i32);
            }
        }
        self.device_mut().text_width = width as i32;
        1
    }

    // `text_pixel` along a row.
    unsafe fn text_row(&self, l: i32, r: i32, y: i32, pixel: u32) {
        if self.rop != 11 {
            let code = self.rop - 1;
            let p = if code & 3 == code >> 2 { 0 } else { self.packed(pixel) };
            self.mark_row(l, r, y, p);
        }
    }

    unsafe fn text_pixel(&self, x: i32, y: i32, pixel: u32) {
        if self.rop != 11 {
            let code = self.rop - 1;
            let p = if code & 3 == code >> 2 { 0 } else { self.packed(pixel) };
            self.mark(x, y, p);
        }
    }

    unsafe fn piece_count(&self) -> usize {
        if self.masked() { load(self.extra().clip(), 2) as usize } else { 1 }
    }

    #[inline(always)]
    unsafe fn clip_piece(&self, i: usize) -> (i64, i64, i64, i64) {
        let (mut l, mut t, mut r, mut b) =
            (self.clip_l(), self.clip_t(), self.clip_r(), self.clip_b());
        if self.masked() {
            let at = self.extra().clip() + 32 + i * 16;
            l = l.max(load(at, 0));
            t = t.max(load(at, 1));
            r = r.min(load(at, 2));
            b = b.min(load(at, 3));
        }
        (l as i64, t as i64, r as i64, b as i64)
    }
}

fn fixed_entry(i: u32) -> u32 {
    // Keep the six exceptional PALETTEENTRYs in immediates. A switch on
    // consecutive colours can put a lookup table in the run's linear memory.
    if (7..=12).contains(&i) {
        let shift = (i - 7) * 8;
        let r = (0x80a0_ffa6_c0c0u64 >> shift) as u32 & 255;
        let g = (0x80a0_fbca_dcc0u64 >> shift) as u32 & 255;
        let b = (0x80a4_f0f0_c0c0u64 >> shift) as u32 & 255;
        return r | g << 8 | b << 16;
    }
    let bits = if i < 7 { i } else { i - 12 };
    let level = if i < 7 { 128 } else { 255 };
    ((bits & 1) | ((bits & 2) << 7) | ((bits & 4) << 14)) * level
}

fn halftone_entry(i: u32) -> u32 {
    if i < 8 || i >= 248 {
        fixed_entry(if i < 8 { i } else { i - 236 })
    } else if i < 224 {
        let n = i - 8;
        ((n / 36) | (n / 6 % 6) << 8 | (n % 6) << 16) * 51
    } else {
        ((i - 223) * 255 + 12) / 25 * 0x10101
    }
}

fn default_pixel(depth: u32, i: u32) -> u32 {
    if depth == 1 {
        i * 0xffffff
    } else if depth == 4 {
        color_ref(fixed_entry(if i < 7 { i } else if i == 7 { 12 }
            else if i == 8 { 7 } else { i + 4 }))
    } else if i < 10 || i >= 246 {
        color_ref(fixed_entry(if i < 10 { i } else { i - 236 }))
    } else {
        (i & 7) << 21 | (i & 56) << 10 | (i & 192)
    }
}

impl Call {
    unsafe fn palette_call(&mut self, at: u64, room: u64, capacity: u32, query: u32) -> i32 {
        let op = self.operation;
        let g = self.device();
        let v = self.extra();
        let first = self.x as u32;
        let wanted = self.width as u32;
        let table = matches!(op, SET_TABLE | GET_TABLE | REFRESH_TABLE);
        if table {
            let ok = self.destination(at, room, capacity, query);
            if ok != 1 || self.dest.format > 8 {
                return if ok < 0 { ok } else { 0 };
            }
        }
        let total = if table { self.dest.entries } else if op == SYSTEM_PALETTE { 256 }
            else { g.logical_count };
        let n = wanted.min(total.saturating_sub(first));
        if op == REALIZE_PALETTE {
            return 0;
        }
        if op == LOAD_PALETTE {
            if g.info() == 0 || g.stock != 0 { return 0; }
            if g.info_bytes < 4 { return NEED_INFO; }
            let header = load(g.info(), 0) as u32;
            let count = header >> 16;
            let size = count * 4;
            if count == 0 { return 0; }
            if g.info_bytes < size + 4 { return NEED_INFO; }
            if query != 0 { return if query == 2 { size as i32 } else { 0 }; }
            if g.logical_bytes < size { return NEED_PALETTE; }
            copy((g.info() + 4) as *const u8, g.logical() as *mut u8, size as usize);
            self.device_mut().logical_count = count;
            return self.answer((header & 65535) as i32);
        }
        if op == NEAREST_INDEX {
            if query != 0 {
                return 0;
            }
            let mut best = -1;
            let mut nearest = i32::MAX;
            for i in 0..total {
                let score = distance(load(g.logical(), i as usize) as u32, self.color);
                if score < nearest {
                    best = i as i32;
                    nearest = score;
                }
            }
            return self.answer(best);
        }
        if op == RESIZE_PALETTE || op == HALFTONE_PALETTE {
            let count = if op == HALFTONE_PALETTE { 256 } else { wanted };
            if g.stock != 0 || count == 0 || count > 1024 {
                return 0;
            }
            if query != 0 {
                return if query == 2 { count as i32 * 4 } else { 0 };
            }
            if g.logical_bytes < count * 4 {
                return NEED_PALETTE;
            }
            if op == HALFTONE_PALETTE {
                for i in 0..256 {
                    store(g.logical(), i, halftone_entry(i as u32) as i32);
                }
            } else {
                for i in total..count {
                    store(g.logical(), i as usize, 0);
                }
            }
            self.device_mut().logical_count = count;
            return 1;
        }
        if matches!(op, GET_TABLE | GET_PALETTE | SYSTEM_PALETTE | DEFAULT_TABLE) {
            let count = if op == DEFAULT_TABLE {
                if !matches!(self.width, 1 | 4 | 8) { return 0; }
                1 << self.width
            } else { n };
            if query != 0 {
                return if query == 2 { count as i32 * 4 } else { 0 };
            }
            if v.result() == 0 {
                return if op == GET_PALETTE { total as i32 } else { 0 };
            }
            if v.needs(count * 4) {
                return NEED_RESULT;
            }
            for i in 0..count {
                let j = first.wrapping_add(i);
                let value = if op == SYSTEM_PALETTE {
                    if j < 10 { fixed_entry(j) } else if j >= 246 { fixed_entry(j - 236) }
                    else { 0 }
                } else if op == DEFAULT_TABLE {
                    default_pixel(wanted, i)
                } else if table {
                    self.dest.pixel(j) & 0xffffff
                } else {
                    load(g.logical(), j as usize) as u32
                };
                store(v.result(), i as usize, value as i32);
            }
            return if op == SYSTEM_PALETTE { 0 } else { count as i32 };
        }
        if g.info() == 0 || !table && g.stock != 0 || op == ANIMATE_PALETTE && first >= total {
            return 0;
        }
        let refresh = op == REFRESH_TABLE;
        if g.info_bytes < n * if refresh { 2 } else { 4 } {
            return NEED_INFO;
        }
        if query != 0 {
            return 0;
        }
        let target = if table { self.dest.palette() as usize } else { g.logical() };
        for i in 0..n as usize {
            let j = first as usize + i;
            if op == ANIMATE_PALETTE && load(target, j) & 0x01000000 == 0 {
                continue;
            }
            let entry = if refresh {
                let index = read_unaligned((g.info() + i * 2) as *const u16) as u32;
                if index < g.logical_count { g.entry(false, index, false) } else { 0 }
            } else {
                let word = load(g.info(), i) as u32;
                if table { word & 0xffffff } else { word }
            };
            store(target, j, entry as i32);
        }
        if op == ANIMATE_PALETTE { 1 } else { n as i32 }
    }

    // Parse once on binding. The same palette is usable for stretch, decode and device copy.
    unsafe fn parse_dib(&mut self, command: u64, room: u64, capacity: u32, query: u32) -> i32 {
        let g = self.device();
        let v = self.extra();
        let at = g.info();
        if at == 0 || g.usage > 2 {
            return 0;
        }
        if g.info_bytes < 4 {
            return NEED_INFO;
        }
        let size = load(at, 0) as u32;
        let small = size == 12;
        if !small && size < 40 {
            return 0;
        }
        if g.info_bytes < size {
            return NEED_INFO;
        }
        let short = |i: usize| read_unaligned((at + i) as *const u16) as u32;
        let w = if small { short(4) as i32 } else { load(at, 1) };
        let h = if small { short(6) as i32 } else { load(at, 2) };
        let planes = short(if small { 8 } else { 12 });
        let depth = short(if small { 10 } else { 14 });
        let mode = if small { BI_RGB } else { load(at, 4) };
        let bytes = if small { 0 } else { load(at, 5) as u32 };
        let used = if small { 0 } else { load(at, 8) as u32 };
        let masked = mode == BI_BITFIELDS && matches!(depth, 16 | 32);
        let rle = matches!((mode, depth), (BI_RLE4, 4) | (BI_RLE8, 8));
        if self.operation == GET_DIBITS {
            return self.get_dibits(command, room, capacity, query, size, w, h, depth, planes,
                mode, masked, rle);
        }
        let section = self.operation == SECTION_TABLE;
        if section && (rle || g.usage == 2 || planes > 1 && planes * depth > 16
            || masked && g.usage != 0)
        {
            return 0;
        }
        if rle && h < 0 {
            return self.failure(query, 87);
        }
        if w <= 0 || h == 0 || h == i32::MIN || !matches!(depth, 1 | 4 | 8 | 16 | 24 | 32)
            || rle && bytes == 0 || !rle && planes == 0 || mode != BI_RGB && !rle && !masked
        {
            return 0;
        }
        let limit = if depth <= 8 { 1 << depth } else { 0 };
        let n = if used == 0 || g.usage == 2 { limit } else { used.min(limit) };
        let stride = if g.usage == 2 { 0 } else if g.usage == 1 { 2 }
            else if small { 3 } else { 4 };
        if size as u64 + (n * stride) as u64 > g.info_bytes as u64 || masked && g.info_bytes < 52 {
            return NEED_INFO;
        }
        if section && masked && (load(at, 10) == 0 || load(at, 11) == 0 || load(at, 12) == 0) {
            return 0;
        }
        let entries = if section { limit } else { n };
        let linked = section && g.usage == 1;
        let result = entries * 4 + if linked { n * 2 } else { 0 };
        if query != 0 {
            return if query == 2 { result as i32 } else { 0 };
        }
        if result != 0 && v.needs(result) {
            return NEED_RESULT;
        }
        for i in 0..n {
            let pos = at + size as usize + (i * stride) as usize;
            let pixel = if g.usage != 0 {
                let index = if g.usage == 2 { i } else { read_unaligned(pos as *const u16) as u32 };
                if linked {
                    let slot = (entries * 4 + i * 2) as usize;
                    write_unaligned((v.result() + slot) as *mut u16,
                        (index % g.logical_count.max(1)) as u16);
                }
                g.entry(false, index, true)
            } else {
                read_unaligned(pos as *const u16) as u32 | (*((pos + 2) as *const u8) as u32) << 16
            };
            store(v.result(), i as usize, pixel as i32);
        }
        for i in n..entries {
            store(v.result(), i as usize, 0);
        }
        self.src.columns = w;
        self.src.rows = h;
        self.src.format = depth;
        self.src.entries = entries;
        let tail = self.device_mut();
        if section { tail.value = if linked { n as i32 } else { 0 }; }
        tail.dib_mode = mode;
        tail.dib_size = bytes;
        tail.dib_red = if masked { load(at, 10) as u32 } else { 0 };
        tail.dib_green = if masked { load(at, 11) as u32 } else { 0 };
        tail.dib_blue = if masked { load(at, 12) as u32 } else { 0 };
        1
    }

    // Enumerate the callback arguments in order. The endpoint is excluded and
    // the initial bias rounds a half-step towards the starting point.
    unsafe fn line_dda(&self, query: u32) -> i32 {
        let dx = self.width as i64 - self.x as i64;
        let dy = self.height as i64 - self.y as i64;
        let major = dx.abs().max(dy.abs());
        let minor = dx.abs().min(dy.abs());
        let bytes = major * 8;
        if bytes > i32::MAX as i64 { return UNSUPPORTED; }
        if query != 0 { return if query == 2 { bytes as i32 } else { 0 }; }
        let v = self.extra();
        if major != 0 && v.needs(bytes as u32) { return NEED_RESULT; }
        let mut offset = 0;
        let mut rem = (major - 1) / 2;
        for i in 0..major {
            let x = if dx.abs() >= dy.abs() { i } else { offset };
            let y = if dx.abs() >= dy.abs() { offset } else { i };
            store(v.result(), i as usize * 2, (self.x as i64 + x * dx.signum()) as i32);
            store(v.result(), i as usize * 2 + 1, (self.y as i64 + y * dy.signum()) as i32);
            rem += minor;
            if rem >= major {
                rem -= major;
                offset += 1;
            }
        }
        1
    }

    unsafe fn visible_call(&self, query: u32) -> i32 {
        let v = self.extra();
        let region = v.area();
        if region == 0 {
            return NEED_AREA;
        }
        let n = load(region, 2);
        if self.operation == CLIP_BOX {
            if query != 0 {
                return if query == 2 { 16 } else { 0 };
            }
            if v.needs(16) {
                return NEED_RESULT;
            }
            let a = self.logical_point(point(region + 16));
            let b = self.logical_point(point(region + 24));
            rect(v.result(), mapped_word(a.x.min(b.x)), mapped_word(a.y.min(b.y)),
                mapped_word(a.x.max(b.x)), mapped_word(a.y.max(b.y)));
            return n.min(2) + 1;
        }
        if query != 0 {
            return 0;
        }
        let a = self.at_device(self.x, self.y);
        if self.operation == PT_VISIBLE {
            if a.x < i32::MIN as f64 || a.x >= i32::MAX as f64
                || a.y < i32::MIN as f64 || a.y >= i32::MAX as f64
            {
                return 0;
            }
            return contains(region, a.x as i32, a.y as i32) as i32;
        }
        let b = self.at_device(self.width, self.height);
        if a.x != b.x && a.y != b.y {
            for i in 0..n as usize {
                let p = region + 32 + i * 16;
                if (load(p, 0) as f64) < a.x.max(b.x) && load(p, 2) as f64 > a.x.min(b.x)
                    && (load(p, 1) as f64) < a.y.max(b.y) && load(p, 3) as f64 > a.y.min(b.y)
                {
                    return 1;
                }
            }
        }
        0
    }
}

impl Call {
    fn tile_clear(&self, at: u64, room: u64, capacity: u32, base: u64, n: u32) -> bool {
        if n == 0 { return true; }
        self.input_clear(at, room, capacity, base, n) && if self.transfer_call() {
            self.src.id == 0 || !self.src.hits_data(base, n) && !self.src.hits_cache(base, n)
        } else { !self.shape().overlaps(base, n) }
    }

    unsafe fn pattern_check(&self, at: u64, room: u64, capacity: u32) -> i32 {
        if self.gdi() && self.brush == BITMAP_BRUSH as u32 {
            return self.check_tile(at, room, capacity, self.color, false);
        }
        if self.brush > 2 && !(self.gdi() && self.brush == CHECKER_BRUSH as u32)
            || self.brush == 2 && self.hatch > 5
        {
            return UNSUPPORTED;
        }
        if self.gdi() && self.opaque > 1 { BAD_RECORD } else { 1 }
    }

    #[inline(always)]
    fn device_rect(&self, source: bool) -> (f64, f64, f64, f64) {
        let g = self.device();
        let (dc, columns, x, y, w, h) = if source {
            (&g.source_dc, self.src.columns, self.src_x, self.src_y, self.src_width, self.src_height)
        } else {
            (&g.dc, self.dest.columns, self.x, self.y, self.width, self.height)
        };
        let p = Point { x: x as f64, y: y as f64 };
        let a = dc.map(p, columns, false);
        let b = dc.map(Point { x: p.x + w as f64, y: p.y + h as f64 }, columns, false);
        (a.x, a.y, b.x - a.x, b.y - a.y)
    }

    #[inline(always)]
    fn destination_box(&self, ordered: bool) -> (i32, i32, i32, i32) {
        if !self.gdi() || self.device().dc.mapped_dc == 0 {
            return (self.x, self.y, self.width, self.height);
        }
        let a = self.at_device(self.x, self.y);
        let b = self.at_device(self.x.wrapping_add(self.width), self.y.wrapping_add(self.height));
        if ordered {
            let flip = self.device().dc.rtl as f64;
            return (mapped_word(a.x.min(b.x) + flip), mapped_word(a.y.min(b.y)),
                mapped_word((a.x - b.x).abs()), mapped_word((a.y - b.y).abs()));
        }
        (mapped_word(a.x), mapped_word(a.y), mapped_word(b.x - a.x), mapped_word(b.y - a.y))
    }

    #[inline(always)]
    fn source_box(&self) -> (i32, i32, i32, i32) {
        if !self.gdi() || self.device().source_dc.mapped_dc == 0 {
            return (self.src_x, self.src_y, self.src_width, self.src_height);
        }
        let (x, y, w, h) = self.device_rect(true);
        (mapped_word(x), mapped_word(y), mapped_word(w), mapped_word(h))
    }

    unsafe fn mask_operation(&self, x: i64, y: i64, left: i64, top: i64, table: u32,
        pattern: bool) -> u32
    {
        if pattern && self.brush == 2 && self.opaque == 0
            && !covers_hatch(self.hatch, (x - self.origin_x as i64) as u32 & 7,
                (y - self.origin_y as i64) as u32 & 7)
        {
            return 256;
        }
        if self.mask_set(x - left, y - top) { table } else { self.rop >> 24 }
    }

    unsafe fn mask_set(&self, u: i64, v: i64) -> bool {
        let g = self.device();
        let mask = &g.mask_bitmap;
        if mask.id == 0 { return true; }
        let x = u + g.mask_x as i64;
        let y = v + g.mask_y as i64;
        let one = if mask.entries > 1 { mask.pixel(1) } else { 0xffffff };
        x >= 0 && y >= 0 && x < mask.columns as i64 && y < mask.rows as i64
            && (mask.pixel(mask.raw(x, y)) ^ one) & 0xffffff == 0
    }

    unsafe fn picture(&self, at: u64, room: u64, capacity: u32, query: u32) -> i32 {
        let g = self.device();
        let src = &self.src;
        let plg = self.operation == PLG_BLT;
        if src.id == 0 || plg && g.info() == 0 {
            return 0;
        }
        let ok = self.destination(at, room, capacity, query);
        if ok != 1 { return ok; }
        let ok = src.check(at, false);
        if ok != 1 { return ok; }
        if self.conflict(at, room, capacity, true) || !plg && src.storage() != 32 {
            return BAD_RECORD;
        }
        if plg && g.info_bytes < 24 {
            return NEED_INFO;
        }
        let (x, y, w, h) = self.destination_box(false);
        let (sx, sy, sw, sh) = self.source_box();
        let a = if plg { self.device_point(point(g.info())) }
            else { Point { x: x as f64, y: y as f64 } };
        let b = if plg { self.device_point(point(g.info() + 8)) }
            else { Point { x: a.x + w as f64, y: a.y } };
        let c = if plg { self.device_point(point(g.info() + 16)) }
            else { Point { x: a.x, y: a.y + h as f64 } };
        let ax = b.x - a.x;
        let ay = b.y - a.y;
        let bx = c.x - a.x;
        let by = c.y - a.y;
        let det = ax * by - ay * bx;
        if det == 0.0 || plg && (sw == 0 || sh == 0) || !plg && (w <= 0 || h <= 0) {
            return 0;
        }
        if query != 0 { return 0; }
        if src.ready == 0 { return NEED_SRC; }
        let bg = if self.dest.format == MONO && src.format != MONO && plg {
            self.source_pixel(self.source_match(self.src_background))
        } else { 0 };
        for k in 0..self.piece_count() {
            let (l, t, r, bottom) = self.clip_piece(k);
            let first = t.max(a.y.min(b.y).min(c.y).min(b.y + by) as i64);
            let last = bottom.min(a.y.max(b.y).max(c.y).max(b.y + by) as i64);
            let left = l.max(a.x.min(b.x).min(c.x).min(b.x + bx) as i64);
            let right = r.min(a.x.max(b.x).max(c.x).max(b.x + bx) as i64);
            for j in first..last {
                for i in left..right {
                    let word = if plg {
                        let dx = i as f64 + 0.5 - a.x;
                        let dy = j as f64 + 0.5 - a.y;
                        let across = (dx * by - dy * bx) / det;
                        let down = (ax * dy - ay * dx) / det;
                        if across < 0.0 || across >= 1.0 || down < 0.0 || down >= 1.0 {
                            continue;
                        }
                        let u = (across * sw.unsigned_abs() as f64) as i64;
                        let v = (down * sh.unsigned_abs() as f64) as i64;
                        let px = sx as i64 + if sw < 0 { -1 - u } else { u };
                        let py = sy as i64 + if sh < 0 { -1 - v } else { v };
                        if px < 0 || py < 0 || px >= src.columns as i64 || py >= src.rows as i64
                            || !self.mask_set(u, v)
                        {
                            continue;
                        }
                        self.converted_word(self.source_pixel(src.raw(px, py)), bg, false)
                    } else {
                        let px = ((i - x as i64) as f64 * src.columns as f64 / w as f64) as i64;
                        let py = ((j - y as i64) as f64 * src.rows as f64 / h as f64) as i64;
                        let over = self.source_pixel(src.raw(px, py));
                        if over >> 24 == 0 { continue; }
                        let under = self.read_dest(i as i32, j as i32);
                        self.packed(blend(over, under, over >> 24, false) & 0xffffff)
                    };
                    self.dest.put(i, j, word);
                    self.wrote(i as i32, j as i32, i as i32 + 1, j as i32 + 1);
                }
            }
        }
        1
    }
}

impl Call {
    unsafe fn stretch_dib(&mut self, at: u64, room: u64, capacity: u32, measure: bool) -> i32 {
        const COPY: u32 = 0x00cc0020;
        let g = self.device();
        let image = &self.src;
        let dst = &self.dest;
        let depth = image.format;
        let rle = matches!((g.dib_mode, depth), (BI_RLE4, 4) | (BI_RLE8, 8)) && image.rows > 0;
        if image.id == 0 || image.columns <= 0 || image.rows == 0
            || !matches!(depth, 1 | 4 | 8 | 16 | 24 | 32)
            || !(g.dib_mode == BI_RGB || g.dib_mode == BI_BITFIELDS && matches!(depth, 16 | 32)
                || rle)
            || self.src_x as i64 + (self.src_width as i64).min(0) < 0
            || self.src_y as i64 + (self.src_height as i64).min(0) < 0
        {
            return 0;
        }
        let ok = self.destination(at, room, capacity, measure as u32);
        if ok != 1 { return ok; }
        let pitch = if rle { 0 } else { (image.columns as u64 * depth as u64).div_ceil(32) * 4 };
        if image.rows == i32::MIN || image.bottom_up != 0 || image.matches != 0
            || pitch > u32::MAX as u64 || image.pitch != 0 && image.pitch as u64 != pitch
            || self.conflict(at, room, capacity, true)
            || dst.hits_palette(image.start(), image.bytes)
            || image.hits_palette(image.start(), image.bytes)
        {
            return BAD_RECORD;
        }
        if !(1..=4).contains(&self.mode) { return UNSUPPORTED; }
        let table = self.rop >> 16 & 255;
        let pattern = table & 15 != table >> 4;
        if pattern {
            let ok = self.pattern_check(at, room, capacity);
            if ok != 1 { return ok; }
        }
        let (x, y, w, h) = self.destination_box(false);
        let height = image.rows.abs();
        let sw = self.src_width;
        let sh = self.src_height;
        let unscaled_copy = self.rop == COPY && sw > 0 && sh > 0 && w == sw && h == sh;
        let top = if unscaled_copy && image.rows < 0 { self.src_y }
            else { height.wrapping_sub(self.src_y).wrapping_sub(sh) };
        let horizontal = Axis::new(x, w, self.src_x, sw, dst.columns, image.columns);
        let vertical = Axis::new(y, h, top, sh, dst.rows, height);
        let answer = if unscaled_copy {
            (self.src_y as i64 + sh as i64).min(height as i64) as i32
        } else if self.rop == COPY { height } else { image.rows };
        let mut hidden = false;
        let mut visible = false;
        for i in 0..self.piece_count() {
            let (l, t, r, b) = self.clip_piece(i);
            if l >= r || t >= b { continue; }
            if horizontal.from.max(l) < horizontal.to.min(r)
                && vertical.from.max(t) < vertical.to.min(b)
            {
                visible = true;
            } else {
                hidden = true;
            }
        }
        if !visible || sw == 0 || sh == 0 {
            return if measure { 0 } else { self.answer(answer) };
        }
        if horizontal.first >= horizontal.past || vertical.first >= vertical.past {
            return if !measure && hidden && answer > 0 { self.answer(answer) } else { 0 };
        }
        let count = image.columns as u64 * height as u64;
        let alias = overlap(image.start(), image.bytes, dst.start(), dst.bytes);
        let size = if rle { count * 4 } else if alias { image.bytes as u64 } else { 0 };
        if size > i32::MAX as u64 { return UNSUPPORTED; }
        let end = g.dib_offset as u64 + if rle { g.dib_size as u64 } else {
            (height - 1) as u64 * pitch + (image.columns as u64 * depth as u64).div_ceil(8)
        };
        if end > u32::MAX as u64 || rle && g.dib_size != 0 && end < image.bytes as u64 {
            return BAD_RECORD;
        }
        if measure { return size as i32; }
        if image.ready == 0 || end > image.bytes as u64 { return NEED_SRC; }
        if size > capacity as u64 { return NEED_ROOM; }
        if rle {
            let indices = room as *mut u32;
            write_bytes(indices, 0, count as usize);
            Dib::runs(self, image.start(), g.dib_mode, g.dib_offset as u64, 0, height as i64 - 1,
                0, height as i64, 0, image.columns as i64, 0, 0, indices);
        }
        let bits = if alias && !rle {
            copy(image.start() as *const u8, room as *mut u8, image.bytes as usize);
            room
        } else { image.start() };
        let source = Source { call: self, bits, saved: if rle { room as usize } else { 0 },
            left: 0, top: 0, width: image.columns as i64 };
        let mono = dst.format == MONO;
        let raw_white = if depth <= 8 { image.nearest(0xffffff).0 }
            else if g.dib_mode == BI_BITFIELDS { g.dib_red | g.dib_green | g.dib_blue }
            else if depth == 16 { 0x7fff } else { 0xffffff };
        let own = sw == w && sh == h && sw > 0 && sh > 0 && self.mode != HALFTONE;
        // A picture of whole colours on a 32-bit surface, each pixel one of the source's.
        let plain = self.rop == COPY && !rle && g.dib_mode == BI_RGB && matches!(depth, 24 | 32)
            && dst.format == 32 && g.dest_masks.custom == 0 && (own || self.mode == COLOR_ON_COLOR)
            && horizontal.inside() && vertical.inside();
        for k in 0..self.piece_count() {
            let (l, t, r, b) = self.clip_piece(k);
            if plain {
                let mut across = horizontal;
                across.clip(l, r);
                let mut down = vertical;
                down.clip(t, b);
                self.picture_rows(bits as usize + g.dib_offset as usize, pitch as usize, across,
                    down);
                continue;
            }
            let mut solid = None;
            for j in vertical.from.max(t)..vertical.to.min(b) {
                let (y0, y1) = vertical.sample(j);
                if y0 >= y1 { continue; }
                for i in horizontal.from.max(l)..horizontal.to.min(r) {
                    let (x0, x1) = horizontal.sample(i);
                    if x0 >= x1 || rle && source.raw(x0, y0) == 0 { continue; }
                    let p = if pattern { self.pattern(i, j, &mut solid, rle) } else { Some(0) };
                    let d = dst.raw(i, j);
                    let pixel = source.fold(x0, y0, x1, y1, self.mode);
                    let word = if rle {
                        // The RLE reference combines RGB on a temporary 32-bit surface.
                        let under = self.shown(d);
                        let rgb = if let Some(ink) = p {
                            ternary(table, ink, pixel, under)
                        } else { under };
                        self.packed(rgb)
                    } else {
                        let Some(pat) = p else { continue };
                        let s = if mono {
                            if own { (source.raw(x0, y0) == raw_white) as u32 }
                            else { (pixel == 0xffffff) as u32 }
                        } else if (table ^ (table >> 2)) & 0x33 != 0 {
                            self.source_word(pixel)
                        } else { 0 };
                        ternary(table, pat, s, d)
                    };
                    dst.put(i, j, word);
                }
            }
        }
        self.answer(answer)
    }

    // The rows of `stretch_dib` where nothing is mixed. A picture made taller has rows alike one
    // after another, and those are copied.
    #[inline(always)]
    unsafe fn picture_rows(&self, bits: usize, pitch: usize, across: Axis, down: Axis) {
        if across.from >= across.to { return; }
        let image = &self.src;
        let n = (across.to - across.from) as usize;
        let wide = image.format == 32;
        let even = across.extent == across.source_extent && !across.mirrored;
        let mut last = (-1, 0);
        for j in down.from..down.to {
            let y = down.sample(j).0;
            let to = self.dest.row(j) + across.from as usize * 4;
            if y == last.0 {
                copy(last.1 as *const u8, to as *mut u8, n * 4);
                continue;
            }
            last = (y, to);
            let scan = if image.rows < 0 { y } else { image.rows as i64 - 1 - y };
            let from = bits + scan as usize * pitch;
            let mut steps = Steps::new(across);
            let out = to as *mut u32;
            if even && wide {
                copy((from + steps.low as usize * 4) as *const u8, to as *mut u8, n * 4);
            } else if even {
                let first = (from + steps.low as usize * 3) as *const u8;
                for i in 0..n {
                    write_unaligned(out.add(i), colour(first.add(i * 3)));
                }
            } else {
                for i in 0..n {
                    let x = steps.next().0 as usize;
                    let word = if wide {
                        read_unaligned((from + x * 4) as *const u32)
                    } else { colour((from + x * 3) as *const u8) };
                    write_unaligned(out.add(i), word);
                }
            }
        }
    }
}

#[inline(always)]
unsafe fn colour(at: *const u8) -> u32 {
    read_unaligned(at as *const u16) as u32 | (*at.add(2) as u32) << 16
}

impl Call {
    #[inline(always)]
    fn flood_index(x: i32, y: i32, l: i32, t: i32, stride: u32) -> u32 {
        (y - t) as u32 * stride + (x - l) as u32
    }

    #[inline(always)]
    unsafe fn flood_open(&self, x: i32, y: i32, l: i32, t: i32, stride: u32,
        seen: *const u8, target: u32) -> bool
    {
        x >= l && y >= t && x < self.clip_r() && y < self.clip_b()
            && *seen.add(Self::flood_index(x, y, l, t, stride) as usize) == 0
            && self.admits(x, y) && self.covered(x, y, target)
    }

    // Each newly visited pixel can push at most two seeds. Once a run is marked,
    // none of its pixels is read again, so it can be painted immediately in JS order.
    unsafe fn flood_runs(&self, stack: *mut u32, width: u32, height: u32) -> i32 {
        let start = self.at_device(self.x, self.y).signed();
        let x = start.x as i32;
        let y = start.y as i32;
        let l = self.clip_l();
        let t = self.clip_t();
        if x < l || y < t || x >= self.clip_r() || y >= self.clip_b() || !self.admits(x, y) {
            return 0;
        }
        let color = self.resolve(self.key, false);
        let target = if self.dest.format <= 8 { self.shown(self.dest.nearest(color).0) }
            else { self.shown(self.packed(color)) };
        if !self.covered(x, y, target) {
            return 0;
        }
        self.packed(color);
        let n = (width * height) as usize;
        let seen = stack.add(2 * n + 1) as *mut u8;
        write_bytes(seen, 0, n);
        let stride = width.max(1);
        *stack = Self::flood_index(x, y, l, t, stride);
        let mut count = 1;
        while count != 0 {
            count -= 1;
            let seed = *stack.add(count);
            let col = l + (seed % stride) as i32;
            let row = t + (seed / stride) as i32;
            if !self.flood_open(col, row, l, t, stride, seen, target) { continue; }
            let mut first = col;
            let mut past = col + 1;
            while self.flood_open(first - 1, row, l, t, stride, seen, target) { first -= 1; }
            while self.flood_open(past, row, l, t, stride, seen, target) { past += 1; }
            let start = Self::flood_index(first, row, l, t, stride);
            write_bytes(seen.add(start as usize), 1, (past - first) as usize);
            for side in 0..2 {
                let next = row - 1 + side * 2;
                let mut inside = false;
                for px in first..past {
                    let now = self.flood_open(px, next, l, t, stride, seen, target);
                    if now && !inside {
                        *stack.add(count) = Self::flood_index(px, next, l, t, stride);
                        count += 1;
                    }
                    inside = now;
                }
            }
            if self.brush != 1 {
                self.span(first, past, row, BRUSH_INK);
            }
        }
        1
    }
}

impl Call {
    unsafe fn dib_pixel(&self, raw: u32) -> u32 {
        if self.operation == SET_DIBITS && self.device().usage == 2 && self.src.format <= 8 {
            (raw & 1) * 0xffffff
        } else {
            self.src.pixel(raw)
        }
    }

    unsafe fn export_color(&self, depth: u32, i: u32) -> u32 {
        if self.src.format == depth { self.src.pixel(i) } else { default_pixel(depth, i) }
    }

    // GetDIBits publishes the description even when the requested scans miss the image.
    // In-place output stages complete rows so no scan can overwrite a later input row.
    unsafe fn get_dibits(&self, command: u64, room: u64, capacity: u32, query: u32,
        size: u32, w: i32, h: i32, depth: u32, planes: u32, mode: i32, masked: bool,
        rle: bool) -> i32
    {
        let g = self.device();
        let s = &self.src;
        let d = &self.dest;
        let at = g.info();
        let small = size == 12;
        let count = self.height as u32;
        let start = self.y as u32;
        let describe = d.id == 0 || count == 0;
        if s.id == 0 || g.usage > 1 || depth == 0 && !describe {
            return 0;
        }
        let ok = s.check(command, true);
        if ok != 1 { return ok; }
        if self.conflict(command, room, capacity, true) || d.entries != 0 || d.matches != 0
            || self.clipped != 0 || self.masked() || self.no_alpha_flag() > 1
        {
            return BAD_RECORD;
        }
        if depth == 0 {
            if query != 0 { return 0; }
            let bits = s.depth();
            if small {
                store(at, 1, (s.columns & 65535) | s.rows << 16);
                store(at, 2, 1 | (bits << 16) as i32);
            } else {
                let pitch = (s.columns as u64 * bits as u64).div_ceil(32) * 4;
                store(at, 1, s.columns);
                store(at, 2, s.rows);
                store(at, 3, 1 | (bits << 16) as i32);
                store(at, 4, if matches!(bits, 16 | 32) { BI_BITFIELDS } else { BI_RGB });
                store(at, 5, (pitch * s.rows as u64) as i32);
                write_bytes((at + 24) as *mut u8, 0, 16);
            }
            return 1;
        }
        if !matches!(depth, 1 | 4 | 8 | 16 | 24 | 32) || w <= 0 || h == 0 || h == i32::MIN
            || mode != BI_RGB && !masked && !(rle && describe) || planes == 0 && count != 0
        {
            return 0;
        }
        let entries = if depth > 8 { 0 } else if s.format == depth { s.entries }
            else { 1 << depth };
        let step = if g.usage == 1 { 2 } else if small { 3 } else { 4 };
        if size as u64 + (entries * step) as u64 > g.info_bytes as u64
            || masked && g.info_bytes < 52
        {
            return NEED_INFO;
        }
        let height = h.unsigned_abs();
        let pitch = (w as u64 * depth as u64).div_ceil(32) * 4;
        let rows = if describe { 0 } else { count.min(height.saturating_sub(start)) };
        let bytes = pitch * rows as u64;
        if bytes > u32::MAX as u64 { return BAD_RECORD; }
        let alias = rows != 0 && overlap(s.start(), s.bytes, d.start(), d.bytes);
        let stage = if alias { bytes } else { 0 };
        let width = w.min(s.columns) as u32;
        let slots = if depth <= 8 && rows > 0 { width.saturating_mul(rows).clamp(2, 4093) }
            else { 0 };
        let required = stage + slots as u64 * 4;
        if required.max(bytes) > i32::MAX as u64 { return UNSUPPORTED; }
        if query != 0 {
            return if query == 2 { bytes as i32 } else { required as i32 };
        }
        if (entries != 0 || rows != 0) && s.ready == 0 { return NEED_SRC; }
        if rows != 0 && (d.ready == 0 || bytes > d.bytes as u64) { return NEED_DEST; }
        if required > capacity as u64 { return NEED_ROOM; }

        if !small && !rle {
            store(at, 5, (pitch * height as u64) as i32);
            store(at, 8, 0);
        }
        let own = s.depth() == depth && g.src_masks.custom == 1;
        let five = s.format == 16 && self.mode == 0;
        let red = if own { g.src_masks.red } else if depth == 32 { 0xff0000 }
            else if five { 0x7c00 } else { 0xf800 };
        let green = if own { g.src_masks.green } else if depth == 32 { 0xff00 }
            else if five { 0x3e0 } else { 0x7e0 };
        let blue = if own { g.src_masks.blue } else if depth == 32 { 255 } else { 31 };
        if masked {
            store(at, 10, red as i32);
            store(at, 11, green as i32);
            store(at, 12, blue as i32);
        }
        for i in 0..entries {
            let dst = at + size as usize + (i * step) as usize;
            if step == 2 {
                write_unaligned(dst as *mut u16, i as u16);
            } else {
                let p = self.export_color(depth, i);
                write_unaligned(dst as *mut u16, p as u16);
                *((dst + 2) as *mut u8) = (p >> 16) as u8;
                if step == 4 { *((dst + 3) as *mut u8) = (p >> 24) as u8; }
            }
        }
        if rows == 0 { return 1; }
        let target = if alias { room } else { d.start() } as usize;
        write_bytes(target as *mut u8, 0, bytes as usize);
        let cache = (room + stage) as *mut u32;
        if slots != 0 {
            write_bytes(cache, 0, slots as usize);
            *cache = 1;
        }
        let channels = Channels(Channel::new(red), Channel::new(green), Channel::new(blue));
        let whole = depth == 32 && s.storage() == 32 && self.no_alpha_flag() == 0;
        let mut written = 0;
        for i in 0..rows {
            let y = if h < 0 { height - start - rows + i } else { height - start - 1 - i };
            if y >= s.rows as u32 { continue; }
            let row = target + i as usize * pitch as usize;
            for x in 0..width {
                let pixel = self.source_pixel(s.raw(x as i64, y as i64));
                let word = if slots != 0 {
                    let rgb = pixel & 0xffffff;
                    let slot = cache.add((rgb % slots) as usize);
                    if *slot & 0xffffff != rgb {
                        let mut best = 0;
                        let mut score = i32::MAX;
                        for j in 0..entries {
                            let delta = distance(rgb, self.export_color(depth, j));
                            if delta < score {
                                best = j;
                                score = delta;
                                if score == 0 { break; }
                            }
                        }
                        *slot = best << 24 | rgb;
                    }
                    *slot >> 24
                } else if masked { channels.pack(pixel) }
                else if depth == 16 {
                    ((pixel >> 9) & 0x7c00) | ((pixel >> 6) & 0x3e0) | ((pixel >> 3) & 31)
                } else if whole { pixel } else { pixel & 0xffffff };
                Surface::write_at(depth, row, x as usize, word);
            }
            written += 1;
        }
        if alias { copy(target as *const u8, d.start() as *mut u8, bytes as usize); }
        written
    }

    fn no_alpha_flag(&self) -> u32 { self.hatch }
}
