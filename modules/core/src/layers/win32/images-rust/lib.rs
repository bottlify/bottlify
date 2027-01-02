/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! WIC row codecs and D3DX9 texture operations over one run's memory.
//! A query walks the same validation as the operation, through the last input read.

#![no_std]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::mem::{offset_of, size_of};
use core::num::NonZeroI32;
use core::ptr::{copy, read_unaligned, write_bytes, write_unaligned};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

macro_rules! record {
    ($name:ident { $($field:ident: $kind:ty),* $(,)? }) => {
        #[repr(C)]
        struct $name { $($field: $kind),* }
        $(
            #[no_mangle]
            pub extern "C" fn $field() -> u32 {
                (offset_of!($name, $field) / 4) as u32
            }
        )*
    };
}

record!(Binding { lo: u32, hi: u32, bytes: u32, present: u32 });

record!(Call {
    version: u32, operation: u32,
    src: Binding, dest: Binding, palette: Binding, table: Binding,
    from: u32, to: u32, columns: u32, rows: u32, pitch: u32, stride: u32,
    x: u32, y: u32, width: u32, height: u32, scaled_width: u32, scaled_height: u32,
    bottom_up: u32, reversed: u32, mode: u32, dither: u32, entries: u32, count: u32,
    key: u32, alpha: u32, offset: u32, size: u32, depth: u32, levels: u32, usage: u32,
    caps: u32, max_width: u32, max_height: u32, max_depth: u32, kind: u32,
    level: u32, face: u32, slice: u32, file: u32, stored: u32,
    requested_depth: u32, adjusted: u32, representation: u32, result: u32,
});

macro_rules! numbers {
    ($($name:ident: $kind:ty = $value:expr),* $(,)?) => {
        $(const $name: $kind = $value;)*
        mod exported {
            $(
                #[allow(non_snake_case)]
                #[no_mangle]
                pub extern "C" fn $name() -> $kind { super::$name }
            )*
        }
    };
}

numbers! {
    VERSION: u32 = 1, WORDS: u32 = (size_of::<Call>() / 4) as u32,
    ADDRESS_BYTES: u32 = size_of::<usize>() as u32,
    BAD_RECORD: i32 = -1, UNSUPPORTED: i32 = -2, NEED_SRC: i32 = -3,
    NEED_DEST: i32 = -4, NEED_PALETTE: i32 = -5, NEED_TABLE: i32 = -6, NEED_ROOM: i32 = -7,
    WIC_FORMAT: u32 = 1, WIC_CONVERT: u32 = 2, WIC_FLIP: u32 = 3, WIC_SCALE: u32 = 4,
    SCAN_ALPHA: u32 = 5, PREMULTIPLY: u32 = 6, PREDEFINED: u32 = 7, MEDIAN: u32 = 8,
    PALETTE_INFO: u32 = 9, NEAREST: u32 = 10, WIC_BITMAP: u32 = 11, WIC_PNG: u32 = 12,
    TEXELS: u32 = 13, SURFACE: u32 = 14, FILTER: u32 = 15, REQUIREMENTS: u32 = 16,
    CANDIDATES: u32 = 17, FILL_PLAN: u32 = 18, FILL_PACK: u32 = 19,
    IMAGE_INFO: u32 = 20, IMAGE_LEVEL: u32 = 21, D3DX_PNG: u32 = 22,
    JPEG_SAMPLES: u32 = 23, TEXTURE: u32 = 24, PROFILE: u32 = 25, WIC_MASK: u32 = 26,
    WIC_JPEG: u32 = 27, WIC_CAN_CONVERT: u32 = 28, WIC_INITIALIZE: u32 = 29,
    FILTER_TEXTURE: u32 = 30,
    SURFACE_WORDS: u32 = (size_of::<Surface>() / 4) as u32,
    EVENT_WORDS: u32 = (size_of::<Event>() / 4) as u32,
    WIC_OPEN: u32 = 31, WIC_NEW: u32 = 32, WIC_ADDREF: u32 = 33, WIC_RELEASE: u32 = 34,
    WIC_CUSTOM: u32 = 35, WIC_FIXED: u32 = 36, WIC_FROM_BITMAP: u32 = 37,
    WIC_FROM_PALETTE: u32 = 38, WIC_GET_COLORS: u32 = 39, WIC_PALETTE_INFO: u32 = 40,
    WIC_SET_PALETTE: u32 = 41, WIC_SET_RESOLUTION: u32 = 42, WIC_LOCK: u32 = 43,
    WIC_DESCRIBE: u32 = 44, WIC_INIT: u32 = 45, WIC_COPY_PALETTE: u32 = 46,
    WIC_COPY_PIXELS: u32 = 47, WIC_CLONE: u32 = 48, WIC_FOREIGN: u32 = 49,
    WIC_PALETTE: u32 = 1, WIC_SOURCE: u32 = 2, WIC_FRAME: u32 = 3,
    WIC_CONVERTER: u32 = 4, WIC_SCALER: u32 = 5, WIC_CLIPPER: u32 = 6,
    WIC_ROTATOR: u32 = 7, WIC_BITMAP_LOCK: u32 = 8,
    HEADER_WORDS: u32 = (size_of::<Arena>() / 4) as u32,
    SLOT_WORDS: u32 = (size_of::<Slot>() / 4) as u32,
    READY_GIF: u32 = 50, READY_TIFF: u32 = 51, READY_ICON: u32 = 52,
    WIC_CONVERT_SOURCE: u32 = 53,
}

const INVALID: i32 = 0x80070057u32 as i32;
const INVALID_CALL: i32 = 0x8876086cu32 as i32;
const INVALID_DATA: i32 = 0x88760b59u32 as i32;
const NOT_IMPL: i32 = 0x80004001u32 as i32;
const LIMIT: u64 = i32::MAX as u64;
const DEFAULT: u32 = u32::MAX;
const QUERY: u64 = 0;

#[inline]
fn range(at: u64, n: u64) -> bool {
    let end = (wasm::memory_size::<0>() as u64) << 16;
    at != 0 && at as usize as u64 == at && at <= end && n <= end - at
}

#[inline]
fn overlaps(a: u64, n: u64, b: u64, m: u64) -> bool {
    n != 0 && m != 0 && a < b + m && b < a + n
}

impl Binding {
    #[inline]
    fn at(&self) -> u64 {
        (self.hi as u64) << 32 | self.lo as u64
    }

    fn valid(&self, command: u64, scratch: u64, capacity: u64) -> bool {
        let p = self.at();
        let n = self.bytes as u64;
        self.present <= self.bytes && ((p == 0 && n == 0) || range(p, n))
            && !overlaps(p, n, command, size_of::<Call>() as u64)
            && !overlaps(p, n, scratch, capacity)
    }

    fn touches(&self, other: &Self) -> bool {
        overlaps(self.at(), self.bytes as u64, other.at(), other.bytes as u64)
    }

    fn has(&self, n: u64) -> bool {
        n <= self.present as u64
    }
}

// Byte addresses stay wide through validation and row arithmetic. No pointer is formed
// for a missing binding, including one whose low word is zero in memory64.
#[inline]
fn byte(p: u64) -> u32 {
    unsafe { *(p as *const u8) as u32 }
}

#[inline]
fn short(p: u64) -> u32 {
    unsafe { read_unaligned(p as *const u16) as u32 }
}

#[inline]
fn word(p: u64) -> u32 {
    unsafe { read_unaligned(p as *const u32) }
}

#[inline]
fn put8(p: u64, n: u32) {
    unsafe { *(p as *mut u8) = n as u8 }
}

#[inline]
fn put16(p: u64, n: u32) {
    unsafe { write_unaligned(p as *mut u16, n as u16) }
}

#[inline]
fn put(p: u64, n: u32) {
    unsafe { write_unaligned(p as *mut u32, n) }
}

#[inline]
fn clear(p: u64, n: u64) {
    let mut at = 0;
    while at < n {
        let part = (n - at).min(LIMIT);
        unsafe { write_bytes((p + at) as *mut u8, 0, part as usize); }
        at += part;
    }
}

#[inline]
fn move_bytes(dst: u64, source: u64, n: u64) {
    // Keep individual copies within isize::MAX even for a multi-GiB memory32 binding.
    let mut left = n;
    while left != 0 {
        let part = left.min(LIMIT);
        let at = if source < dst { left - part } else { n - left };
        unsafe { copy((source + at) as *const u8, (dst + at) as *mut u8, part as usize); }
        left -= part;
    }
}

#[inline]
fn space(need: u64, room: u64, available: u32) -> i32 {
    if need > LIMIT {
        UNSUPPORTED
    } else if room == QUERY {
        need as i32
    } else if need > available as u64 {
        NEED_ROOM
    } else {
        0
    }
}

#[no_mangle]
pub extern "C" fn room_bytes(place: u32) -> i32 {
    run(place, QUERY, 0)
}

#[no_mangle]
pub extern "C" fn execute(place: u32, scratch: u32, capacity: u32) -> i32 {
    let start = scratch as u64 * 4;
    if capacity != 0 && !range(start, capacity as u64) {
        return BAD_RECORD;
    }
    run(place, start.max(1), capacity)
}

fn run(place: u32, room: u64, capacity: u32) -> i32 {
    let p = place as u64 * 4;
    let n = size_of::<Call>() as u64;
    let cap = capacity as u64;
    if !range(p, n) || overlaps(p, n, room, cap) {
        return BAD_RECORD;
    }
    let c = unsafe { &mut *(p as *mut Call) };
    if c.version != VERSION || c.bottom_up > 1 || c.reversed > 1
        || !c.src.valid(p, room, cap) || !c.dest.valid(p, room, cap)
        || !c.palette.valid(p, room, cap) || !c.table.valid(p, room, cap)
        || c.dest.touches(&c.palette) || c.dest.touches(&c.table)
        || c.src.touches(&c.table) || c.palette.touches(&c.table)
    {
        return BAD_RECORD;
    }
    match c.operation {
        WIC_FORMAT | WIC_CAN_CONVERT | WIC_INITIALIZE => formats(c, room),
        WIC_MASK => mask_of(c, room),
        WIC_CONVERT | WIC_FLIP | WIC_SCALE | PREMULTIPLY => transform(c, room, capacity),
        SCAN_ALPHA => scan(c, room),
        PREDEFINED | PALETTE_INFO | NEAREST => palettes(c, room),
        MEDIAN => median(c, room, capacity),
        TEXELS | SURFACE | FILL_PACK => transfer(c, room, capacity),
        TEXTURE if c.kind == 4 => volume_chain(c, room, capacity),
        FILTER | TEXTURE => chain(c, room, capacity),
        REQUIREMENTS => requirements(c, room),
        CANDIDATES => candidates(c, room),
        PROFILE => profile(c, room),
        FILL_PLAN => plan(c, room),
        WIC_BITMAP | IMAGE_INFO | IMAGE_LEVEL => image(c, room),
        WIC_PNG | D3DX_PNG => png(c, room),
        JPEG_SAMPLES | WIC_JPEG => jpeg(c, room),
        FILTER_TEXTURE => filter_texture(c, room, capacity),
        WIC_OPEN..=WIC_FOREIGN | WIC_CONVERT_SOURCE => wic(c, room, capacity),
        READY_GIF..=READY_ICON => ready(c, room),
        _ => UNSUPPORTED,
    }
}

#[inline]
fn span(active: u64, step: u32, h: u32) -> u64 {
    if h == 0 { 0 } else { (h - 1) as u64 * step as u64 + active }
}

#[inline]
fn line(at: u64, step: u32, h: u32, flip: u32, y0: u32) -> u64 {
    at + (if flip == 0 { y0 } else { h - 1 - y0 }) as u64 * step as u64
}

fn scan(c: &mut Call, room: u64) -> i32 {
    if c.alpha > 1 {
        return BAD_RECORD;
    }
    if !c.src.has(c.size as u64) {
        return NEED_SRC;
    }
    if room != QUERY {
        let mut i = (3 - (c.offset & 3)) as u64;
        while i < c.size as u64 && c.alpha == 0 {
            c.alpha = (byte(c.src.at() + i) != 0) as u32;
            i += 4;
        }
    }
    0
}

// WIC format numbers follow FORMATS in formats.js, starting at one. Use arithmetic
// for families so the compiler needs no addressable format table.
fn bits(f: u32) -> u32 {
    if f == 0 || f > 49 {
        0
    } else if f <= 8 {
        1 << ((f - 1) & 3)
    } else if f == 10 {
        8
    } else if f <= 13 || matches!(f, 30 | 48) {
        16
    } else if f <= 15 {
        24
    } else if matches!(f, 22 | 23 | 35 | 45) {
        48
    } else if matches!(f, 24..=28 | 36..=38 | 40 | 46) {
        64
    } else if matches!(f, 32..=34 | 47) {
        128
    } else if f == 31 {
        96
    } else if f == 41 || f == 42 {
        (f - 40) * 40
    } else {
        32
    }
}

fn indexed(f: u32) -> bool { (1..=4).contains(&f) }
fn linear(f: u32) -> bool { matches!(f, 29..=38 | 44..=49) }
fn codec(f: u32) -> bool { matches!(f, 1..=39 | 43) }
fn standard(f: u32) -> bool { matches!(f, 1..=29 | 31..=34 | 43) }
fn premul(f: u32) -> bool { matches!(f, 18 | 21 | 27 | 28 | 34 | 38) }
fn blue_first(f: u32) -> bool { matches!(f, 14 | 16..=18 | 23 | 26 | 28) }
fn carries_alpha(f: u32) -> bool {
    matches!(f, 10 | 13 | 17 | 18 | 20 | 21 | 25..=28 | 33 | 34 | 37 | 38 | 41 | 42 | 46 | 47)
}

fn conversion(a: u32, b: u32) -> i32 {
    if bits(b) == 0 {
        0x88982f50u32 as i32
    } else if a == b || codec(a) && codec(b) {
        0
    } else {
        0x88982f81u32 as i32
    }
}

fn channel_count(f: u32) -> u32 {
    if bits(f) == 0 { 0 }
    else if f <= 10 || matches!(f, 29 | 30 | 48 | 49) { 1 }
    else if matches!(f, 41 | 42) { 5 }
    else if carries_alpha(f) || matches!(f, 32 | 36 | 39 | 40 | 44) { 4 }
    else { 3 }
}

fn mask_of(c: &mut Call, room: u64) -> i32 {
    let f = c.from;
    let k = c.mode;
    let n = channel_count(f);
    if k >= n { return INVALID; }
    let length = packed_bytes(1, bits(f));
    let short_buffer = c.dest.at() != 0 && (c.size as u64) < length;
    if !short_buffer && c.dest.at() != 0 && !c.dest.has(length) { return NEED_DEST; }
    if room != QUERY {
        c.result = length as u32;
        if c.dest.at() != 0 && !short_buffer {
            let padded = n == 3 && bits(f) % 3 != 0;
            let packed = matches!(f, 11..=13 | 43);
            let width0 = bits(f) / if padded { 4 } else { n.max(1) };
            let start = if packed { component_bits(f, 0) * k + (f == 12 && k == 2) as u32 }
                else { width0 * k };
            let len = if packed { component_bits(f, k) } else { width0 };
            clear(c.dest.at(), length);
            for bit in start..start + len {
                let at = c.dest.at() + (bit / 8) as u64;
                put8(at, byte(at) | 1 << (bit & 7));
            }
        }
    }
    if short_buffer { INVALID } else { 0 }
}

fn formats(c: &mut Call, room: u64) -> i32 {
    let f = c.from;
    let can = standard(f) && standard(c.to);
    // CanConvert always publishes its BOOL, even for an unknown format GUID.
    if c.operation == WIC_CAN_CONVERT {
        if room != QUERY { c.result = can as u32; }
        return if can { 0 } else { 0x88982f80u32 as i32 };
    }
    let status = conversion(f, c.to);
    // Format info exists independently of a converter for every known pair.
    // Initialize may publish the same fields only after accepting the pair.
    if room == QUERY || bits(f) == 0 || bits(c.to) == 0
        || (c.operation == WIC_INITIALIZE && status != 0)
    {
        return status;
    }
    c.result = can as u32;
    c.size = bits(f);
    c.count = channel_count(f);
    c.alpha = carries_alpha(f) as u32;
    c.mode = indexed(f) as u32 | (linear(f) as u32) << 1;
    c.representation = if indexed(f) { 1 } else if f >= 45 { 4 }
        else if linear(f) { 5 } else { 2 };
    status
}

#[inline]
fn packed_bytes(w: u32, n: u32) -> u64 {
    (w as u64 * n as u64 + 7) >> 3
}

#[inline]
fn index_at(p: u64, x0: u32, n: u32) -> u32 {
    let bit = x0 as u64 * n as u64;
    (byte(p + (bit >> 3)) >> (8 - n - (bit as u32 & 7))) & ((1 << n) - 1)
}

#[inline]
fn append(p: u64, x0: u32, n: u32, v: u32) {
    let bit = x0 as u64 * n as u64;
    let at = p + (bit >> 3);
    put8(at, byte(at) | v << (8 - n - (bit as u32 & 7)));
}

#[inline]
fn channel(color: u32, k: u32) -> u32 { (color >> (8 * k)) & 255 }

#[inline]
fn argb(r: u32, g: u32, b: u32, a: u32) -> u32 {
    b | g << 8 | r << 16 | a << 24
}

#[inline]
fn distance(a: u32, b: u32, channels: u32) -> u32 {
    let mut d = 0;
    for k in 0..channels {
        let v = channel(a, k) as i32 - channel(b, k) as i32;
        d += v * v;
    }
    d as u32
}

fn nearest(p: u64, n: u32, color: u32) -> u32 {
    let mut best = 0;
    let mut least = u32::MAX;
    for i in 0..n {
        let d = distance(word(p + i as u64 * 4), color, 4);
        if d < least {
            best = i;
            least = d;
            if d == 0 { break; }
        }
    }
    best
}

// Only the two nonlinear sRGB branches reach here. Reduce log to |z| < .172 and
// exp to half a binary octave. The argument stays in [.0031308, 1].
fn power(v: f64, exponent: f64) -> f64 {
    let mut e = (v.to_bits() >> 52) as i32 - 1023;
    let mut m = f64::from_bits((v.to_bits() & ((1u64 << 52) - 1)) | (1023u64 << 52));
    if m > core::f64::consts::SQRT_2 {
        m *= 0.5;
        e += 1;
    }
    let z = (m - 1.0) / (m + 1.0);
    let mut sum = 0.0;
    for i in (0..12).rev() {
        sum = 1.0 / (2 * i + 1) as f64 + z * z * sum;
    }
    let ln2 = core::f64::consts::LN_2;
    let t = (e as f64 * ln2 + 2.0 * z * sum) * exponent;
    let shift = (t / ln2 - 0.5) as i32;
    let r = t - shift as f64 * ln2;
    let mut exp = 1.0;
    for i in (1..=14).rev() {
        exp = 1.0 + r * exp * (1.0 / i as f64);
    }
    exp * f64::from_bits(((1023 + shift) as u64) << 52)
}

fn curve(value: f64, have: bool, want: bool) -> f64 {
    if have == want { return value; }
    let v = value.max(0.0).min(1.0);
    if want {
        if v <= 0.04045 { v / 12.92 } else { power((v + 0.055) / 1.055, 2.4) }
    } else if v <= 0.0031308 {
        v * 12.92
    } else {
        1.055 * power(v, 1.0 / 2.4) - 0.055
    }
}

fn from_half(v: u32) -> f64 {
    let exp = (v >> 10) & 31;
    let m = v & 1023;
    let sign = if v & 0x8000 == 0 { 1.0 } else { -1.0 };
    if exp == 31 {
        if m != 0 { f64::NAN } else { sign * f64::INFINITY }
    } else if exp == 0 {
        sign * m as f64 / 16777216.0
    } else {
        sign * (1024 + m) as f64 * f64::from_bits(((998 + exp) as u64) << 52)
    }
}

// D3DX treats exponent 31 as finite and truncates subnormals. WIC uses IEEE binary16.
fn half(raw: u32, dx: bool) -> u32 {
    let sign = (raw >> 16) & 0x8000;
    let e = ((raw >> 23) & 255) as i32 - 112;
    if raw & 0x7fffffff > 0x7f800000 {
        return if dx { 0xffff } else { 0x7e00 };
    }
    if e >= 31 + dx as i32 {
        return sign | if dx { 0x7fff } else { 0x7c00 };
    }
    let shift = if e <= 0 { 14 - e } else { 13 };
    if shift > 24 { return sign; }
    let full = (raw & 0x7fffff) | 0x800000;
    let kept = full >> shift;
    if dx && e <= 0 { return sign | kept; }
    let rest = full & ((1 << shift) - 1);
    let mid = 1 << (shift - 1);
    let rounded = kept + (rest > mid || rest == mid && kept & 1 != 0) as u32;
    sign | (((e - 1).max(0) as u32 * 1024) + rounded).min(0x7fff)
}

#[inline]
fn quant(v: f64, max: u32) -> u32 {
    (v.max(0.0).min(1.0) * max as f64 + 0.5) as u32
}

fn unit(f: u32) -> u64 {
    if matches!(f, 29 | 31..=34) { 4 }
    else if matches!(f, 22..=28 | 30 | 35..=38) { 2 }
    else { 1 }
}

fn component(f: u32, p: u64) -> f64 {
    let n = unit(f);
    if n == 4 { f32::from_bits(word(p)) as f64 }
    else if n == 1 { byte(p) as f64 / 255.0 }
    else if linear(f) { from_half(short(p)) }
    else { short(p) as f64 / 65535.0 }
}

fn emit(f: u32, p: u64, v: f64) {
    let n = unit(f);
    if n == 4 { put(p, (v as f32).to_bits()); }
    else if n == 1 { put8(p, quant(v, 255)); }
    else if linear(f) { put16(p, half((v as f32).to_bits(), false)); }
    else { put16(p, quant(v, 65535)); }
}

fn component_bits(f: u32, k: u32) -> u32 {
    if f == 43 { 10 }
    else if k == 3 { 1 }
    else { 5 + (f == 12 && k == 1) as u32 }
}

// Components are numbered in B,G,R,A order. RGB is straight in the input's curve.
fn read_wic(f: u32, row: u64, x0: u32, pal: u64, n: u32, k: u32) -> f64 {
    let b = bits(f);
    if indexed(f) {
        let i = index_at(row, x0, b);
        let v = if i < n { word(pal + i as u64 * 4) } else { 0xff000000 };
        return channel(v, k) as f64 / 255.0;
    }
    if k == 3 && !carries_alpha(f) { return 1.0; }
    let p = row + x0 as u64 * (b / 8) as u64;
    if f <= 8 {
        return index_at(row, x0, b) as f64 / ((1 << b) - 1) as f64;
    }
    if f == 9 { return short(p) as f64 / 65535.0; }
    if f == 10 { return if k == 3 { byte(p) as f64 / 255.0 } else { 0.0 }; }
    if matches!(f, 11..=13 | 43) {
        let v = if b == 16 { short(p) } else { word(p) };
        let shift = if f == 43 { k * 10 } else { k * 5 + (k == 2 && f == 12) as u32 };
        let max = (1 << component_bits(f, k)) - 1;
        return ((v >> shift) & max) as f64 / max as f64;
    }
    if f == 39 {
        return (1.0 - component(f, p + (2 - k) as u64)) * (1.0 - component(f, p + 3));
    }
    if f == 29 || f == 30 { return component(f, p); }
    let at = if k == 3 || blue_first(f) { k } else { 2 - k };
    let v = component(f, p + at as u64 * unit(f));
    if k != 3 && premul(f) {
        let a = component(f, p + 3 * unit(f));
        if a > 0.0 { return v / a; }
    }
    v
}

fn luminance(r: f64, g: f64, b: f64) -> f64 {
    0.2125 * r + 0.7154 * g + 0.0721 * b
}

fn bgra(r: f64, g: f64, b: f64, a: f64) -> u32 {
    argb(quant(r, 255), quant(g, 255), quant(b, 255), quant(a, 255))
}

fn field(v: f64, n: u32) -> u32 {
    if n <= 8 { quant(v, 255) >> (8 - n) } else { quant(v, (1 << n) - 1) }
}

fn ink(v: f64, black: f64) -> u32 {
    if black >= 1.0 { 0 } else { quant((1.0 - v - black) / (1.0 - black), 255) }
}

fn write_wic(f: u32, row: u64, x0: u32, pal: u64, n: u32, have: bool,
             r: f64, g: f64, b: f64, a: f64) {
    let depth0 = bits(f);
    let p = row + x0 as u64 * (depth0 / 8) as u64;
    if matches!(f, 5..=9 | 29 | 30) {
        let grey = luminance(curve(r, have, true), curve(g, have, true), curve(b, have, true));
        if linear(f) {
            emit(f, p, grey);
        } else {
            let v = quant(curve(grey, true, false), (1 << depth0) - 1);
            if depth0 == 16 { put16(p, v); } else { append(row, x0, depth0, v); }
        }
        return;
    }
    if f == 10 { put8(p, quant(a, 255)); return; }
    let want = linear(f);
    let r = curve(r, have, want);
    let g = curve(g, have, want);
    let b = curve(b, have, want);
    if indexed(f) {
        append(row, x0, depth0, nearest(pal, n, bgra(r, g, b, a)));
    } else if matches!(f, 11..=13 | 43) {
        let nb = component_bits(f, 0);
        let ng = component_bits(f, 1);
        let v = field(b, nb) | field(g, ng) << nb | field(r, nb) << (nb + ng);
        if f == 43 { put(p, v); }
        else { put16(p, v | if f == 13 { field(a, 1) << 15 } else { 0 }); }
    } else if f == 39 {
        let r = r.max(0.0).min(1.0);
        let g = g.max(0.0).min(1.0);
        let b = b.max(0.0).min(1.0);
        let black = 1.0 - r.max(g).max(b);
        put(p, argb(ink(b, black), ink(g, black), ink(r, black), quant(black, 255)));
    } else {
        let step = unit(f);
        let factor = if premul(f) { a } else { 1.0 };
        emit(f, p, (if blue_first(f) { b } else { r }) * factor);
        emit(f, p + step, g * factor);
        emit(f, p + 2 * step, (if blue_first(f) { r } else { b }) * factor);
        if depth0 as u64 == 32 * step {
            emit(f, p + 3 * step, if carries_alpha(f) { a } else { 1.0 });
        }
    }
}

fn sample(c: &Call, row: u64, x0: u32, k: u32) -> f64 {
    read_wic(c.from, row, x0, c.palette.at(), c.entries, k)
}

fn pixel(c: &Call, row: u64, x0: u32) -> u32 {
    let lin = linear(c.from);
    bgra(curve(sample(c, row, x0, 2), lin, false),
         curve(sample(c, row, x0, 1), lin, false),
         curve(sample(c, row, x0, 0), lin, false), sample(c, row, x0, 3))
}

fn area_pixel(c: &Call, target: u64, dx: u32, dy: u32) {
    let sx = c.columns as f64 / c.scaled_width as f64;
    let sy = c.rows as f64 / c.scaled_height as f64;
    let left = (c.x + dx) as f64 * sx;
    let top = (c.y + dy) as f64 * sy;
    let right = left + sx;
    let bottom = top + sy;
    let mut total = 0.0;
    let mut a = 0.0;
    let mut r = 0.0;
    let mut g = 0.0;
    let mut b = 0.0;
    let mut v = top as u32;
    while v < c.rows && (v as f64) < bottom {
        // The source may be the rows this target reaches alone, from `offset` on.
        let row = line(c.src.at(), c.pitch, c.rows, c.bottom_up, v - c.offset);
        let wy = bottom.min(v as f64 + 1.0) - top.max(v as f64);
        let mut u = left as u32;
        while u < c.columns && (u as f64) < right {
            let w = wy * (right.min(u as f64 + 1.0) - left.max(u as f64));
            let opacity;
            if c.from == 17 {
                // Straight bytes, the kind most pictures are.
                let color = word(row + u as u64 * 4);
                let value = |k| channel(color, k) as f64 / 255.0;
                opacity = value(3);
                r += value(2) * w * opacity;
                g += value(1) * w * opacity;
                b += value(0) * w * opacity;
            } else {
                opacity = sample(c, row, u, 3);
                r += sample(c, row, u, 2) * w * opacity;
                g += sample(c, row, u, 1) * w * opacity;
                b += sample(c, row, u, 0) * w * opacity;
            }
            a += opacity * w;
            total += w;
            u += 1;
        }
        v += 1;
    }
    write_wic(c.from, target, dx, 0, 0, linear(c.from),
        if a > 0.0 { r / a } else { 0.0 }, if a > 0.0 { g / a } else { 0.0 },
        if a > 0.0 { b / a } else { 0.0 }, if total > 0.0 { a / total } else { 0.0 });
}

// The linear value of each of the 256 a channel of eight bits has, given in `table` by who converts
// such a format into one that is linear or is made of the luminance.
fn linear_steps(c: &Call) -> u64 {
    let eight = indexed(c.from) || matches!(c.from, 8 | 14..=17 | 19 | 20);
    let wanted = matches!(c.to, 5..=9) || linear(c.to);
    if c.operation == WIC_CONVERT && eight && wanted && c.table.has(2048) && c.table.at() != 0 {
        c.table.at()
    } else { 0 }
}

#[inline(always)]
fn step_of(c: &Call, steps: u64, row: u64, x0: u32, k: u32) -> f64 {
    let at = steps + quant(sample(c, row, x0, k), 255) as u64 * 8;
    unsafe { read_unaligned(at as *const f64) }
}

fn inside(first: u32, extent: u32, bound: u32) -> bool {
    first <= bound && extent <= bound - first
}

// A target that averages its source, which may be told from the row `offset` on and as far as is
// averaged.
fn averages(c: &Call) -> bool {
    c.operation == WIC_SCALE && c.mode != 0 && !indexed(c.from) && codec(c.from)
}

// Past the last row of the source that an area under the target takes in.
fn reached(c: &Call) -> u32 {
    let bottom = (c.y + c.height) as f64 * (c.rows as f64 / c.scaled_height as f64);
    let whole = bottom as u32;
    whole.saturating_add(((whole as f64) < bottom) as u32).min(c.rows)
}

fn source_check(c: &Call) -> i32 {
    if c.columns == 0 || c.rows == 0 || (c.pitch as u64) < packed_bytes(c.columns, bits(c.from)) {
        return BAD_RECORD;
    }
    let crop = matches!(c.operation, WIC_CONVERT | PREMULTIPLY);
    let last = if !crop { c.rows } else if c.bottom_up == 0 { c.y + c.height }
        else { c.rows - c.y };
    let end = if crop { c.x + c.width } else { c.columns };
    let last = if averages(c) { reached(c).saturating_sub(c.offset) } else { last };
    if !c.src.has(span(packed_bytes(end, bits(c.from)), c.pitch, last)) {
        return NEED_SRC;
    }
    if !c.palette.has(c.entries as u64 * 4) { return NEED_PALETTE; }
    // Only WIC_CONVERT declares a second table. MEDIAN's count is its output limit.
    if c.operation == WIC_CONVERT && !c.table.has(c.count as u64 * 4) { return NEED_TABLE; }
    0
}

fn transform(c: &Call, room: u64, capacity: u32) -> i32 {
    let f = c.from;
    let to0 = c.to;
    let rotate = c.operation == WIC_FLIP;
    let scale = c.operation == WIC_SCALE;
    let options = if rotate { c.mode & 0x1b } else { 0 };
    let turns = options & 3;
    let swap = turns & 1 != 0;
    if c.operation == PREMULTIPLY && (f != 17 || to0 != 17)
        || (rotate || scale) && f != to0
    {
        return INVALID;
    }
    let status = conversion(f, to0);
    if status != 0 { return status; }
    let w = if scale { c.scaled_width } else if swap { c.rows } else { c.columns };
    let h = if scale { c.scaled_height } else if swap { c.columns } else { c.rows };
    let n = bits(f);
    let active = packed_bytes(c.width, bits(to0));
    if !inside(c.x, c.width, w) || !inside(c.y, c.height, h)
        || c.dest.at() == 0 || (c.stride as u64) < active
        || (c.size as u64) < span(active, c.stride, c.height)
    {
        return INVALID;
    }
    if c.width == 0 || c.height == 0 { return 0; }
    if scale && c.offset != 0 && (!averages(c) || c.bottom_up != 0
        || c.offset as f64 > c.y as f64 * (c.rows as f64 / c.scaled_height as f64))
    {
        return BAD_RECORD;
    }
    let status = source_check(c);
    if status != 0 { return status; }
    if !c.dest.has(span(active, c.stride, c.height)) { return NEED_DEST; }
    let staged = c.src.touches(&c.dest);
    let needed = if staged { active * c.height as u64 } else { 0 };
    let status = space(needed, room, capacity);
    if status != 0 || room == QUERY { return status; }

    let reverse_x = rotate && ((options & 8 != 0) != matches!(turns, 1 | 2));
    let reverse_y = rotate && ((options & 16 != 0) != (turns >= 2));
    let steps = linear_steps(c);
    let direct = c.operation == WIC_CONVERT && f == to0 && (c.x as u64 * n as u64) & 7 == 0;
    for dy in 0..c.height {
        let dst = if staged { room + dy as u64 * active }
            else { line(c.dest.at(), c.stride, c.height, c.reversed, dy) };
        if direct {
            let row = line(c.src.at(), c.pitch, c.rows, c.bottom_up, c.y + dy);
            move_bytes(dst, row + c.x as u64 * n as u64 / 8, active);
            continue;
        }
        if bits(to0) <= 8 { clear(dst, active); }
        for dx in 0..c.width {
            if averages(c) {
                area_pixel(c, dst, dx, dy);
                continue;
            }
            let mut u = c.x + dx;
            let mut v = c.y + dy;
            if scale {
                u = (((u as f64 + 0.5) * (c.columns as f64 / w as f64)) as u32)
                    .min(c.columns - 1);
                v = (((v as f64 + 0.5) * (c.rows as f64 / h as f64)) as u32).min(c.rows - 1);
            } else {
                if reverse_x { u = w - 1 - u; }
                if reverse_y { v = h - 1 - v; }
                if swap { (u, v) = (v, u); }
            }
            let row = line(c.src.at(), c.pitch, c.rows, c.bottom_up, v);
            if c.operation == PREMULTIPLY {
                let color = word(row + u as u64 * 4);
                let a = color >> 24;
                let mut out = a << 24;
                for k in 0..3 {
                    out |= ((channel(color, k) * a + 127) / 255) << (k * 8);
                }
                put(dst + dx as u64 * 4, out);
            } else if steps != 0 {
                write_wic(to0, dst, dx, 0, 0, true, step_of(c, steps, row, u, 2),
                    step_of(c, steps, row, u, 1), step_of(c, steps, row, u, 0),
                    sample(c, row, u, 3));
            } else if f != to0 {
                write_wic(to0, dst, dx, c.table.at(), c.count, linear(f),
                    sample(c, row, u, 2), sample(c, row, u, 1),
                    sample(c, row, u, 0), sample(c, row, u, 3));
            } else if n < 8 {
                append(dst, dx, n, index_at(row, u, n));
            } else {
                let bytes0 = (n / 8) as u64;
                move_bytes(dst + dx as u64 * bytes0, row + u as u64 * bytes0, bytes0);
            }
        }
    }
    if staged {
        for dy in 0..c.height {
            move_bytes(line(c.dest.at(), c.stride, c.height, c.reversed, dy),
                room + dy as u64 * active, active);
        }
    }
    0
}

fn expand(v: u32, max: u32) -> u32 {
    // Channel maxima and palette ramps have at least one step.
    (v * 255 + max / 2).checked_div(max).unwrap_or(0)
}

fn reduce(v: u32, max: u32) -> u32 {
    (v * max + 127) / 255
}

fn system_color(i: u32) -> u32 {
    if i == 0 { return 0xc0c0c0; }
    let mask = (0x35612470u32 >> (4 * i)) & 7;
    argb((mask & 4) * 32, (mask & 2) * 64, (mask & 1) * 128, 0)
}

fn palettes(c: &mut Call, room: u64) -> i32 {
    if c.operation != PREDEFINED {
        if !c.palette.has(c.entries as u64 * 4) { return NEED_PALETTE; }
        if room == QUERY { return 0; }
        if c.operation == NEAREST {
            c.result = nearest(c.palette.at(), c.entries, c.key);
            return 0;
        }
        c.result = palette_flags(c.palette.at(), c.entries, c.mode);
        return 0;
    }
    if c.alpha > 1 { return INVALID; }
    let len = predefined(c.mode, c.alpha, 0);
    if len == 0 || c.count != 0 && len > c.count { return INVALID; }
    if !c.dest.has(4 * len as u64) { return NEED_DEST; }
    if room != QUERY { c.result = predefined(c.mode, c.alpha, c.dest.at()); }
    0
}

fn palette_flags(at: u64, n: u32, t: u32) -> u32 {
    let mut grey = n > 0;
    let mut black = false;
    let mut white = false;
    let mut transparent = false;
    for i in 0..n {
        let v = word(at + i as u64 * 4);
        black |= v == 0xff000000;
        white |= v == u32::MAX;
        grey &= (v & 0xffffff) == (v & 255) * 0x10101;
        transparent |= v >> 24 != 255;
    }
    let bw = t == 2 || t == 0 && n == 2 && black && white;
    bw as u32 | (grey as u32) << 1 | (transparent as u32) << 2
}

fn predefined(t: u32, transparent: u32, at: u64) -> u32 {
    if !(2..=12).contains(&t) { return 0; }
    let grey = t == 2 || t >= 10;
    // Keep the nonzero bounds local so wasm needs no division panic paths.
    let rb = (if t < 8 { t - 1 } else if t == 8 { 6 } else { 4 }).max(1);
    let g = (if t == 8 { 7 } else if t == 9 { 8 } else { rb }).max(1);
    let r = if t == 9 { 8 } else { rb };
    let cube = r * g * rb;
    let colors = if grey { if t == 2 { 2 } else { 1 << (2 << (t - 10)) } }
        else { cube + if t >= 8 { 0 } else if t & 1 == 0 { 1 } else { 8 } };
    let len = (colors + if grey { 0 } else { transparent }).min(256);
    if at != 0 {
        for i in 0..len {
            let v = if grey {
                0xff000000 | expand(i, colors - 1) * 0x10101
            } else if i == colors || (i == 255 && transparent != 0) {
                0
            } else if i >= cube {
                0xff000000 | system_color(i - cube)
            } else {
                let upper = i / rb;
                argb(expand(upper / g, r - 1), expand(upper % g, g - 1),
                    expand(i % rb, rb - 1), 255)
            };
            put(at + i as u64 * 4, v);
        }
    }
    len
}

// Five words per box: start, end, spread, shift, rounded average. Each split keeps
// its parent's order among the other boxes and sorts equal samples stably.
const BOX: u64 = 20;

fn describe(p: u64, data: u64, start: u32, end: u32) {
    // Only nonempty boxes are described. A positive spread requires at least two samples.
    let len = (end - start) as u64;
    let mut color = 0xff000000;
    let mut spread = 0;
    let mut shift = 0;
    for k in (0..3).rev() {
        let mut low = 255;
        let mut high = 0;
        let mut sum = 0u64;
        for i in start..end {
            let v = channel(word(data + i as u64 * 4), k);
            low = low.min(v);
            high = high.max(v);
            sum += v as u64;
        }
        if high - low > spread {
            spread = high - low;
            shift = k;
        }
        let average = (sum + len / 2).checked_div(len).unwrap_or(0);
        color |= (average as u32) << (8 * k);
    }
    put(p, start);
    put(p + 4, end);
    put(p + 8, spread);
    put(p + 12, shift);
    put(p + 16, color);
}

fn median(c: &mut Call, room: u64, capacity: u32) -> i32 {
    if c.count == 0 || c.count > 256 || c.alpha > 2 || c.alpha == 2 && c.count < 2 {
        return INVALID;
    }
    if !codec(c.from) { return UNSUPPORTED; }
    let status = source_check(c);
    if status != 0 { return status; }
    let slots = c.count + (c.alpha == 1 && c.count == 1) as u32;
    if !c.dest.has(slots as u64 * 4) { return NEED_DEST; }
    let pixels = c.columns as u64 * c.rows as u64;
    let need = 1024 + BOX * c.count as u64 + pixels * 8;
    let status = space(need, room, capacity);
    if status != 0 || room == QUERY { return status; }
    let boxes = room + 1024;
    let data = boxes + BOX * c.count as u64;
    let sorted = data + pixels * 4;
    let mut used = 0;
    let mut transparent = c.alpha == 2;
    for v in 0..c.rows {
        let row = line(c.src.at(), c.pitch, c.rows, c.bottom_up, v);
        for u in 0..c.columns {
            let color = pixel(c, row, u);
            if c.alpha == 1 && color >> 24 < 128 {
                transparent = true;
            } else {
                put(data + used as u64 * 4, color);
                used += 1;
            }
        }
    }
    let mut len = 0;
    if used != 0 {
        describe(boxes, data, 0, used);
        len = 1;
    }
    while len > 0 && len < c.count - transparent as u32 {
        let mut p = boxes;
        for i in 1..len {
            let q = boxes + i as u64 * BOX;
            if word(q + 8) > word(p + 8) { p = q; }
        }
        if word(p + 8) == 0 { break; }
        let start = word(p);
        let end = word(p + 4);
        let k = word(p + 12);
        clear(room, 1024);
        for i in start..end {
            let slot = room + channel(word(data + i as u64 * 4), k) as u64 * 4;
            put(slot, word(slot) + 1);
        }
        let mut sum = start;
        for i in 0..256 {
            let slot = room + i * 4;
            let n = word(slot);
            put(slot, sum);
            sum += n;
        }
        for i in start..end {
            let v = word(data + i as u64 * 4);
            let slot = room + channel(v, k) as u64 * 4;
            put(sorted + word(slot) as u64 * 4, v);
            put(slot, word(slot) + 1);
        }
        move_bytes(data + start as u64 * 4, sorted + start as u64 * 4, (end - start) as u64 * 4);
        let half0 = (start + end) / 2;
        move_bytes(p + BOX, p, boxes + len as u64 * BOX - p);
        describe(p, data, start, half0);
        describe(p + BOX, data, half0, end);
        len += 1;
    }
    for i in 0..len {
        put(c.dest.at() + i as u64 * 4, word(boxes + i as u64 * BOX + 16));
    }
    if transparent { put(c.dest.at() + len as u64 * 4, 0); }
    c.result = len + transparent as u32;
    0
}

// D3DFORMAT numbers are the guest's. DXT2/4 share DXT3/5's block codecs.
const BC1: u32 = 0x31545844;
const BC2: u32 = 0x33545844;
const BC3: u32 = 0x35545844;

fn compressed(f: u32) -> bool {
    f & 0xffffff == BC1 & 0xffffff && f >= BC1 && f <= BC3
}

fn supported(f: u32) -> bool {
    matches!(f, 20..=26 | 28 | 30 | 32..=34 | 36 | 50 | 51 | 60 | 63 | 64 | 81)
        || compressed(f)
}

fn kept(f: u32) -> bool { matches!(f, 34 | 36 | 60 | 63 | 64 | 81) || compressed(f) }
fn floating(f: u32) -> bool { (111..=116).contains(&f) }
fn palette_index(f: u32) -> bool { f == 40 || f == 41 }

// UYVY, YUY2, R8G8_B8G8 and G8R8_G8B8: two texels in four bytes.
fn paired(f: u32) -> bool { matches!(f, 0x59565955 | 0x32595559 | 0x47424752 | 0x42475247) }

// Every format whose texels have a size here.
fn sized(f: u32) -> bool {
    supported(f) || floating(f) || palette_index(f) || paired(f)
        || matches!(f, 27 | 29 | 31 | 35 | 52 | 61 | 62 | 67 | 110 | 117)
}

// A level's side.
fn side(n: u32, l: u32) -> u32 { (n >> l.min(31)).max(1) }

fn texel(f: u32) -> u64 {
    if compressed(f) { return if f == BC1 { 8 } else { 16 }; }
    if floating(f) { return (if f <= 113 { 2 } else { 4 }) << ((f - 111) % 3); }
    if f == 20 { return 3; }
    if matches!(f, 36 | 110) { return 8; }
    if matches!(f, 27 | 28 | 41 | 50 | 52) { return 1; }
    if matches!(f, 23..=26 | 29 | 30 | 40 | 51 | 60 | 61 | 81 | 117) { return 2; }
    4
}

fn units(f: u32, n: u32) -> u32 {
    if compressed(f) { n / 4 + (n & 3 != 0) as u32 } else { n }
}

fn dx_row(f: u32, w: u32) -> u64 {
    (if paired(f) { w / 2 + (w & 1) } else { units(f, w) }) as u64 * texel(f)
}

// Every binding has a u32 byte count. Beyond it only the fact of overflow matters.
fn product(a: u64, b: u32) -> u64 {
    a.min(1u64 << 32) * b as u64
}

fn plane(f: u32, w: u32, h: u32) -> u64 {
    product(dx_row(f, w), units(f, h))
}

fn swap_rb(v: u32) -> u32 {
    (v & 0xff00ff00) | ((v & 255) << 16) | ((v >> 16) & 255)
}

fn pack565(r: u32, g: u32, b: u32) -> u32 {
    reduce(r, 31) << 11 | reduce(g, 63) << 5 | reduce(b, 31)
}

fn as565(color: u32) -> u32 {
    pack565(channel(color, 2), channel(color, 1), color & 255)
}

fn interpolate(a: u32, b: u32, i: u32) -> u32 {
    if i == 0 { return a; }
    if i == 1 { return b; }
    if a <= b && i >= 6 { return (i - 6) * 255; }
    let n = if a > b { 7 } else { 5 };
    ((n + 1 - i) * a + (i - 1) * b + n / 2) / n
}

fn bc_color(ends: u32, i: u32, four: bool) -> u32 {
    if !four && i == 3 { return 0; }
    let mut v = 0xff000000;
    for k in 0..3 {
        let shift = 5 * k + (k == 2) as u32;
        let max = if k == 1 { 63 } else { 31 };
        let a = (ends >> (16 + shift)) & max;
        let b = (ends >> shift) & max;
        let value = if i == 0 { expand(a, max) }
            else if i == 1 { expand(b, max) }
            else if !four { expand(a + b, 2 * max) }
            else { expand((4 - i) * a + (i - 1) * b, 3 * max) };
        v |= value << (8 * k);
    }
    v
}

fn decode_block(f: u32, block: u64, i: u32) -> u32 {
    let at = block + if f == BC1 { 0 } else { 8 };
    let ends = word(at).rotate_left(16);
    let four = f != BC1 || ends >> 16 > ends & 65535;
    let color = bc_color(ends, word(at + 4) >> (2 * i) & 3, four);
    if f == BC1 { return color; }
    let a = if f <= BC2 {
        (byte(block + (i / 2) as u64) >> (4 * (i & 1)) & 15) * 17
    } else {
        let packed = unsafe { read_unaligned(block as *const u64) };
        interpolate(byte(block), byte(block + 1), (packed >> (16 + i * 3)) as u32 & 7)
    };
    (color & 0xffffff) | a << 24
}

fn decode(f: u32, row: u64, x0: u32, y0: u32, pal: u64, keep_alpha: bool) -> u32 {
    if compressed(f) {
        return decode_block(f, row + (x0 / 4) as u64 * texel(f), (y0 & 3) * 4 + (x0 & 3));
    }
    let p = row + x0 as u64 * texel(f);
    match f {
        20 => 0xff000000 | short(p) | byte(p + 2) << 16,
        21 => word(p),
        22 => word(p) | 0xff000000,
        23 => bc_color(short(p), 1, true),
        24 | 25 => {
            let v = short(p);
            argb(expand(v >> 10 & 31, 31), expand(v >> 5 & 31, 31), expand(v & 31, 31),
                if f == 24 { 255 } else { (v >> 15) * 255 })
        }
        26 | 30 => {
            let v = short(p);
            argb((v >> 8 & 15) * 17, (v >> 4 & 15) * 17, (v & 15) * 17,
                if f == 30 { 255 } else { (v >> 12) * 17 })
        }
        28 => byte(p) << 24,
        32 | 33 => swap_rb(word(p)) | if f == 33 { 0xff000000 } else { 0 },
        34 | 36 => argb(expand(short(p), 65535), expand(short(p + 2), 65535),
            if f == 36 { expand(short(p + 4), 65535) } else { 0 },
            if f == 36 { expand(short(p + 6), 65535) } else { 255 }),
        41 => swap_rb(word(pal + byte(p) as u64 * 4)) | if keep_alpha { 0 } else { 0xff000000 },
        50 | 51 => byte(p) * 0x10101 | if f == 51 { byte(p + 1) << 24 } else { 0xff000000 },
        60 => argb(byte(p) ^ 128, byte(p + 1) ^ 128, 0, 255),
        63 => swap_rb(word(p)) ^ 0x80808080,
        64 => argb(byte(p + 1) ^ 128, byte(p + 3) ^ 128, 0, 255),
        81 => expand(short(p), 65535) * 0x10101 | 0xff000000,
        _ => 0,
    }
}

fn encode(f: u32, p: u64, color: u32) {
    let r = channel(color, 2);
    let g = channel(color, 1);
    let b = color & 255;
    let a = color >> 24;
    match f {
        20 => { put16(p, color); put8(p + 2, r); }
        21 => put(p, color),
        22 => put(p, color | 0xff000000),
        23 => put16(p, pack565(r, g, b)),
        24 | 25 => put16(p, ((f == 24 || a >= 128) as u32) << 15
            | reduce(r, 31) << 10 | reduce(g, 31) << 5 | reduce(b, 31)),
        26 | 30 => put16(p, (if f == 30 { 15 } else { reduce(a, 15) }) << 12
            | reduce(r, 15) << 8 | reduce(g, 15) << 4 | reduce(b, 15)),
        28 => put8(p, a),
        32 | 33 => put(p, swap_rb(color) | if f == 33 { 0xff000000 } else { 0 }),
        34 | 36 => {
            put(p, (r | g << 16) * 257);
            if f == 36 { put(p + 4, (b | a << 16) * 257); }
        }
        50 | 51 | 81 => {
            let l = (luminance(r as f64, g as f64, b as f64) + 0.5) as u32;
            if f == 50 { put8(p, l); }
            else { put16(p, if f == 51 { l | a << 8 } else { l * 257 }); }
        }
        60 => put16(p, (r | g << 8) ^ 0x8080),
        63 => put(p, swap_rb(color) ^ 0x80808080),
        64 => put(p, (r << 8 | g << 24) ^ 0x80008000),
        _ => {}
    }
}

// The covariance and least squares passes use the same integer arithmetic as s3tc.js.
// The 16 edge-replicated BGRA samples live in caller scratch.
fn ends_of(p: u64, punch: bool) -> u32 {
    let (mut n, mut r, mut g, mut b) = (0i32, 0i32, 0i32, 0i32);
    for i in 0..16 {
        let v = word(p + i * 4);
        if punch && v >> 24 < 128 { continue; }
        n += 1;
        r += channel(v, 2) as i32;
        g += channel(v, 1) as i32;
        b += (v & 255) as i32;
    }
    if n == 0 { return 0; }
    r = r.wrapping_div(n);
    g = g.wrapping_div(n);
    b = b.wrapping_div(n);
    let (mut rr, mut gg, mut bb) = (0i32, 0i32, 0i32);
    let (mut rg, mut rb, mut gb) = (0i32, 0i32, 0i32);
    for i in 0..16 {
        let v = word(p + i * 4);
        if punch && v >> 24 < 128 { continue; }
        let dr = channel(v, 2) as i32 - r;
        let dg = channel(v, 1) as i32 - g;
        let db = (v & 255) as i32 - b;
        rr += dr * dr;
        gg += dg * dg;
        bb += db * db;
        rg += dr * dg;
        rb += dr * db;
        gb += dg * db;
    }
    let (mut vr, mut vg, mut vb) = if rr >= gg && rr >= bb { (rr, rg, rb) }
        else if gg >= bb { (rg, gg, gb) } else { (rb, gb, bb) };
    for step in 0..4 {
        // Even i32::MIN scales to a positive divisor. Signed division truncates toward zero.
        let norm = vr.unsigned_abs().max(vg.unsigned_abs()).max(vb.unsigned_abs());
        let scale = (norm / 256 + 1) as i32;
        vr = vr.wrapping_div(scale);
        vg = vg.wrapping_div(scale);
        vb = vb.wrapping_div(scale);
        if step == 3 { break; }
        (vr, vg, vb) = (vr * rr + vg * rg + vb * rb, vr * rg + vg * gg + vb * gb,
            vr * rb + vg * gb + vb * bb);
    }
    let (mut low, mut high, mut least, mut most) = (0, 0, i32::MAX, i32::MIN);
    for i in 0..16 {
        let v = word(p + i * 4);
        if punch && v >> 24 < 128 { continue; }
        let along = channel(v, 2) as i32 * vr + channel(v, 1) as i32 * vg + (v & 255) as i32 * vb;
        if along < least { least = along; low = v; }
        if along > most { most = along; high = v; }
    }
    as565(high) << 16 | as565(low)
}

fn matched(p: u64, ends: u32, four: bool, punch: bool) -> u64 {
    let mut error = 0u64;
    let mut indices = 0;
    let entries0 = if four { 4 } else { 3 };
    for j in 0..entries0 {
        put(p + 64 + j as u64 * 4, bc_color(ends, j, four));
    }
    for i in 0..16 {
        let color = word(p + i * 4);
        if punch && color >> 24 < 128 {
            indices |= 3u64 << (2 * i);
            continue;
        }
        let mut least = u32::MAX;
        let mut best = 0;
        for j in 0..entries0 {
            let d = distance(word(p + 64 + j as u64 * 4), color, 3);
            if d < least { least = d; best = j; }
        }
        error += least as u64;
        indices |= (best as u64) << (2 * i);
    }
    (error << 32) | indices
}

fn fit(a: i32, b: i32, bb: i32, ab: i32, whole: NonZeroI32) -> u32 {
    let numerator = (a * bb - b * ab) * 3;
    numerator.wrapping_div(whole.get()).clamp(0, 255) as u32
}

fn refined(p: u64, indices: u32, ends: u32) -> u32 {
    let (mut aa, mut ab, mut bb) = (0, 0, 0);
    let (mut r0, mut g0, mut b0, mut r1, mut g1, mut b1) = (0, 0, 0, 0, 0, 0);
    for i in 0..16 {
        let ix = (indices >> (2 * i)) as i32 & 3;
        let a = if ix == 0 { 3 } else if ix == 1 { 0 } else { 4 - ix };
        let b = 3 - a;
        aa += a * a;
        ab += a * b;
        bb += b * b;
        let v = word(p + i * 4);
        r0 += a * channel(v, 2) as i32;
        g0 += a * channel(v, 1) as i32;
        b0 += a * (v & 255) as i32;
        r1 += b * channel(v, 2) as i32;
        g1 += b * channel(v, 1) as i32;
        b1 += b * (v & 255) as i32;
    }
    let Some(whole) = NonZeroI32::new(aa * bb - ab * ab) else { return ends; };
    pack565(fit(r0, r1, bb, ab, whole), fit(g0, g1, bb, ab, whole),
        fit(b0, b1, bb, ab, whole)) << 16
        | pack565(fit(r1, r0, aa, ab, whole), fit(g1, g0, aa, ab, whole),
            fit(b1, b0, aa, ab, whole))
}

fn block(p: u64, out: u64, f: u32) {
    let mut lo0 = 255;
    let mut hi0 = 0;
    for i in 0..16 {
        let a = byte(p + i * 4 + 3);
        lo0 = lo0.min(a);
        hi0 = hi0.max(a);
    }
    let punch = f == BC1 && lo0 < 128;
    let mut ends = ends_of(p, punch);
    if (ends >> 16 < ends & 65535) != punch { ends = ends.rotate_left(16); }
    let four = !punch && (f != BC1 || ends >> 16 != ends & 65535);
    let mut chosen = matched(p, ends, four, punch);
    if four && chosen >> 32 != 0 {
        let mut better = refined(p, chosen as u32, ends);
        if better >> 16 < better & 65535 { better = better.rotate_left(16); }
        if better >> 16 != better & 65535 {
            let next = matched(p, better, true, false);
            if next >> 32 < chosen >> 32 {
                ends = better;
                chosen = next;
            }
        }
    }
    let at = out + if f == BC1 { 0 } else { 8 };
    put(at, ends.rotate_left(16));
    put(at + 4, chosen as u32);
    if f == BC1 { return; }
    let mut packed = if f <= BC2 { 0 } else { (hi0 | lo0 << 8) as u64 };
    for i in 0..16 {
        let a = byte(p + i * 4 + 3);
        if f <= BC2 {
            packed |= (reduce(a, 15) as u64) << (i * 4);
        } else {
            let mut best = 0;
            let mut least = 256;
            for k in 0..8 {
                let d = interpolate(hi0, lo0, k).abs_diff(a);
                if d < least { least = d; best = k; }
            }
            packed |= (best as u64) << (16 + i * 3);
        }
    }
    unsafe { write_unaligned(out as *mut u64, packed); }
}

fn point(i: u32, src_len: u32, dest_len: u32) -> u32 {
    (((i as f64 + 0.5) * src_len as f64 / dest_len as f64) as u32).min(src_len - 1)
}

fn filled(p: u64) -> u32 {
    bgra(f32::from_bits(word(p)) as f64, f32::from_bits(word(p + 4)) as f64,
        f32::from_bits(word(p + 8)) as f64, f32::from_bits(word(p + 12)) as f64)
}

fn pack_plane(data: u64, out: u64, f: u32, w: u32, h: u32, step: u32, flip: u32, temp: u64) {
    for v in 0..units(f, h) {
        let row = line(out, step, units(f, h), flip, v);
        if compressed(f) {
            for u in 0..units(f, w) {
                for k in 0..16 {
                    let x0 = (u * 4 + k % 4).min(w - 1);
                    let y0 = (v * 4 + k / 4).min(h - 1);
                    put(temp + k as u64 * 4, word(data + (y0 as u64 * w as u64 + x0 as u64) * 4));
                }
                block(temp, row + u as u64 * texel(f), f);
            }
        } else if f == 21 {
            move_bytes(row, data + v as u64 * w as u64 * 4, w as u64 * 4);
        } else {
            for u in 0..w {
                let v0 = word(data + (v as u64 * w as u64 + u as u64) * 4);
                encode(f, row + u as u64 * texel(f), v0);
            }
        }
    }
}

// A block's sixteen texels, its colours and alphas made once: those of a row a pitch apart, as far
// as the level goes.
fn open_block(f: u32, block: u64, out: u64, step: u64, w: u32, h: u32) {
    let at = block + if f == BC1 { 0 } else { 8 };
    let ends = word(at).rotate_left(16);
    let four = f != BC1 || ends >> 16 > ends & 65535;
    let mask = if f == BC1 { u32::MAX } else { 0xffffff };
    let first = bc_color(ends, 0, four) as u64 | (bc_color(ends, 1, four) as u64) << 32;
    let second = bc_color(ends, 2, four) as u64 | (bc_color(ends, 3, four) as u64) << 32;
    let colors = word(at + 4);
    let alphas = if f == BC1 { 0 } else { unsafe { read_unaligned(block as *const u64) } };
    let mut ramp = 0u64;
    if f > BC2 {
        for i in 0..8 {
            ramp |= (interpolate(byte(block), byte(block + 1), i) as u64) << (8 * i);
        }
    }
    for y in 0..h {
        for x in 0..w {
            let i = y * 4 + x;
            let k = colors >> (2 * i) & 3;
            let pair = if k < 2 { first } else { second };
            let alpha = if f == BC1 { 0 }
                else if f <= BC2 { (alphas >> (4 * i)) as u32 & 15 | ((alphas >> (4 * i)) as u32 & 15) << 4 }
                else { (ramp >> (((alphas >> (16 + 3 * i)) as u32 & 7) * 8)) as u32 & 255 };
            put(out + y as u64 * step + x as u64 * 4,
                (pair >> (32 * (k & 1))) as u32 & mask | alpha << 24);
        }
    }
}

// A level into the working form at its own size, without what a stretch needs at each texel.
fn plain(c: &Call, row: u64, rows: u32) -> bool {
    let f = c.from;
    if c.to > 22 || c.to < 21 || c.key != 0 || c.reversed != 0
        || !(compressed(f) && c.to == 21 || matches!(f, 21 | 22))
    {
        return false;
    }
    let dest = c.dest.at();
    let step = c.stride as u64;
    if compressed(f) {
        for v in 0..rows {
            let blocks = line(row, c.pitch, rows, c.bottom_up, v);
            for u in 0..units(f, c.width) {
                open_block(f, blocks + u as u64 * texel(f),
                    dest + v as u64 * 4 * step + u as u64 * 16, step,
                    (c.width - u * 4).min(4), (c.height - v * 4).min(4));
            }
        }
        return true;
    }
    let opaque = if f == 22 || c.to == 22 { 0xff000000 } else { 0 };
    for v in 0..rows {
        let from = line(row, c.pitch, rows, c.bottom_up, v);
        let to = dest + v as u64 * step;
        for u in 0..c.width as u64 { put(to + u * 4, word(from + u * 4) | opaque); }
    }
    true
}

fn transfer(c: &Call, room: u64, capacity: u32) -> i32 {
    let fill = c.operation == FILL_PACK;
    let f = if fill { 116 } else { c.from };
    let t = c.to;
    let sw = c.columns;
    let sh = c.rows;
    let w = c.width;
    let h = c.height;
    let same = w == sw && h == sh;
    let raw = c.operation == SURFACE && f == t && same && c.key == 0;
    let copyable = supported(f) || floating(f) || matches!(f, 31 | 35);
    let allowed = if raw { copyable }
        else if fill { same && (supported(t) || floating(t)) && c.key == 0 }
        else { (supported(f) || c.operation == TEXELS && f == 41) && supported(t) };
    if !allowed || sw == 0 || sh == 0 || w == 0 || h == 0 { return INVALID_CALL; }
    if f == 41 && !c.palette.has(1024) { return NEED_PALETTE; }
    let block_shift = if compressed(f) { 2 } else { 0 };
    if fill && !matches!(c.mode, 0 | 32 | 40) { return INVALID_CALL; }
    let input_step = if fill && c.mode != 0 { c.mode as u64 } else { texel(f) };
    let skip = (c.x >> block_shift) as u64 * input_step;
    let bytes0 = dx_row(t, w);
    let source_end = skip + (units(f, sw) - 1) as u64 * input_step + texel(f);
    if (c.pitch as u64) < source_end || (c.stride as u64) < bytes0 { return BAD_RECORD; }
    let off = (c.y >> block_shift) as u64 * c.pitch as u64;
    let in_rows = units(f, sh);
    let out_rows = units(t, h);
    if !c.src.has(off.saturating_add(span(source_end, c.pitch, in_rows))) { return NEED_SRC; }
    if !c.dest.has(span(bytes0, c.stride, out_rows)) { return NEED_DEST; }
    let stage = c.src.touches(&c.dest);
    let native = raw || floating(t);
    let temp = if native && stage { plane(t, w, h) }
        else if !native && (compressed(t) || stage) { plane(21, w, h) }
        else { 0 };
    if temp > LIMIT { return UNSUPPORTED; }
    let need = temp + if compressed(t) && !raw { 80 } else { 0 };
    let status = space(need, room, capacity);
    if status != 0 || room == QUERY { return status; }
    let start = c.src.at() + off + skip;
    let separate = temp != 0;
    if same && !separate && !raw && !fill && c.x == 0 && plain(c, start, in_rows) { return 0; }
    let step = if native { bytes0 } else { w as u64 * 4 };
    for v in 0..if raw { out_rows } else { h } {
        let dst = if separate { room + v as u64 * step }
            else { line(c.dest.at(), c.stride, out_rows, c.reversed, v) };
        let sy = if raw { v } else { point(v, sh, h) };
        let index = if raw { sy } else { sy >> block_shift };
        let row = line(start, c.pitch, in_rows, c.bottom_up, index);
        if raw {
            move_bytes(dst, row, bytes0);
            continue;
        }
        for u in 0..w {
            let at = dst + u as u64 * texel(t);
            if floating(t) {
                let source = row + u as u64 * input_step;
                if t >= 114 {
                    move_bytes(at, source, texel(t));
                } else {
                    for k in 0..texel(t) / 2 {
                        put16(at + k * 2, half(word(source + k * 4), true));
                    }
                }
                continue;
            }
            let color = if fill { filled(row + u as u64 * input_step) }
                else { decode(f, row, point(u, sw, w), sy, c.palette.at(), false) };
            let value = if c.key == color { 0 } else { color };
            if separate { put(dst + u as u64 * 4, value); } else { encode(t, at, value); }
        }
    }
    if separate && native {
        for v in 0..out_rows {
            move_bytes(line(c.dest.at(), c.stride, out_rows, c.reversed, v),
                room + v as u64 * bytes0, bytes0);
        }
    } else if separate {
        pack_plane(room, c.dest.at(), t, w, h, c.stride, c.reversed, room + temp);
    }
    0
}

fn half_size(n: u32) -> u32 { (n >> 1).max(1) }

// Four texels averaged, each channel rounded: two of them at a time, in halves of a word.
fn mean(a: u32, b: u32, c: u32, d: u32) -> u32 {
    let half = |s: u32| (a >> s & 0xff00ff) + (b >> s & 0xff00ff) + (c >> s & 0xff00ff)
        + (d >> s & 0xff00ff) + 0x20002;
    (half(0) >> 2 & 0xff00ff) | (half(8) >> 2 & 0xff00ff) << 8
}

// The level below one of plain BGRA. It may go over the start of its source: each texel is written
// behind the last one read.
fn halved(p: u64, step: u64, w: u32, h: u32, out: u64) {
    let (dw, dh) = (half_size(w), half_size(h));
    let right = if w > 1 { 4 } else { 0 };
    let down = if h > 1 { step } else { 0 };
    for v in 0..dh as u64 {
        for u in 0..dw as u64 {
            let at = p + v * 2 * step + u * 8;
            put(out + (v * dw as u64 + u) * 4,
                mean(word(at), word(at + right), word(at + down), word(at + right + down)));
        }
    }
}

fn halve(p: u64, w: u32, h: u32, picked: bool, color_key: u32) {
    let dw = half_size(w);
    let dh = half_size(h);
    for v in 0..dh {
        for u in 0..dw {
            let value;
            if picked {
                value = word(p + (point(v, h, dh) as u64 * w as u64 + point(u, w, dw) as u64) * 4);
            } else {
                let at = p + (v as u64 * w as u64 + u as u64) * 8;
                let right = if w > 1 { 4 } else { 0 };
                let down = if h > 1 { w as u64 * 4 } else { 0 };
                value = mean(word(at), word(at + right), word(at + down), word(at + right + down));
            }
            put(p + (v as u64 * dw as u64 + u as u64) * 4,
                if value == color_key { 0 } else { value });
        }
    }
}

fn unpack(p: u64, f: u32, sw: u32, sh: u32, step: u32, flip: u32,
          out: u64, w: u32, h: u32, color_key: u32) {
    for v in 0..h {
        let sy = point(v, sh, h);
        let row = line(p, step, units(f, sh), flip, if compressed(f) { sy / 4 } else { sy });
        for u in 0..w {
            let value = decode(f, row, point(u, sw, w), sy, 0, false);
            put(out + (v as u64 * w as u64 + u as u64) * 4,
                if value == color_key { 0 } else { value });
        }
    }
}

fn file_extent(n: u32, actual: u32) -> u32 {
    if n == DEFAULT { actual.checked_next_power_of_two().unwrap_or(0) }
    else if n == 0 || n >= DEFAULT - 2 { actual } else { n }
}

// FILTER starts with a locked top level. TEXTURE consumes packed levels from images.js.
// A copied level breaks the sequence of decoded planes in convertLevels.
fn chain(c: &mut Call, room: u64, capacity: u32) -> i32 {
    let filter = c.operation == FILTER;
    let f = c.from;
    let top = if c.level == DEFAULT { 0 } else { c.level };
    if filter && c.mode != DEFAULT && !(1..=5).contains(&(c.mode & 255)) {
        return INVALID_CALL;
    }
    if filter && c.kind == 4 { return NOT_IMPL; }
    if !matches!(c.kind, 3 | 5) || filter && top >= c.levels { return INVALID_CALL; }
    if filter && !supported(f) { return NOT_IMPL; }
    if c.columns == 0 || c.rows == 0 || !supported(f) { return INVALID_CALL; }
    let original = c.file;
    let target = if filter { f }
        else if c.to == 0 || c.to == DEFAULT - 2 {
            if original == 20 { 22 } else if supported(original) { original } else { 21 }
        } else { c.to };
    // textureOf reports a divergence and chooses A8R8G8B8 for an unwritable target.
    let t = if supported(target) { target } else { 21 };
    let w = if filter { c.columns } else { file_extent(c.width, c.columns) };
    let h = if filter { c.rows } else if c.kind == 5 { w } else { file_extent(c.height, c.rows) };
    if w == 0 || h == 0 || w > i32::MAX as u32 || h > i32::MAX as u32 { return UNSUPPORTED; }
    let full = 32 - w.max(h).leading_zeros();
    let n = if filter { c.levels - top }
        else if c.levels == 0 || c.levels == DEFAULT { full }
        else if c.levels == DEFAULT - 2 { full.min(c.count) } else { full.min(c.levels) };
    if n == 0 || n > full || !filter && !(1..=32).contains(&c.stored) { return INVALID_CALL; }
    let mut required = 0u64;
    let mut output = 0u64;
    if filter {
        let active = dx_row(f, w);
        if (c.pitch as u64) < active { return BAD_RECORD; }
        required = span(active, c.pitch, units(f, h));
    } else {
        for l in 0..c.stored {
            required = required.saturating_add(plane(f, (c.columns >> l).max(1),
                (c.rows >> l).max(1)));
        }
    }
    if !c.src.has(required) { return NEED_SRC; }
    for l in (filter as u32)..n {
        output = output.saturating_add(plane(t, (w >> l).max(1), (h >> l).max(1)));
    }
    if !c.dest.has(output) { return NEED_DEST; }
    if c.reversed != 0 || !filter && (c.src.touches(&c.dest) || c.bottom_up != 0) {
        return BAD_RECORD;
    }
    // Neither a native chain nor a filter without descendants needs a decode plane.
    let copy_all = !filter && n <= c.stored && f == t && c.key == 0
        && w == c.columns && h == c.rows;
    if copy_all || filter && n == 1 {
        if room != QUERY {
            if copy_all { move_bytes(c.dest.at(), c.src.at(), output); }
            c.width = w;
            c.height = h;
            c.to = t;
            c.adjusted = (target != t) as u32;
            c.result = n;
            c.size = output as u32;
        }
        return 0;
    }
    if filter && n == 2 && f == 21 && c.bottom_up == 0
        && !(c.mode != DEFAULT && c.mode & 255 <= 2)
        && (c.dest.at() <= c.src.at() || !c.src.touches(&c.dest))
    {
        if room == QUERY { return 0; }
        halved(c.src.at(), c.pitch as u64, w, h, c.dest.at());
        c.width = w;
        c.height = h;
        c.to = t;
        c.adjusted = 0;
        c.result = n;
        c.size = output as u32;
        return 0;
    }
    let temp = plane(21, w, h);
    if temp > LIMIT { return UNSUPPORTED; }
    let status = space(temp + if compressed(t) { 80 } else { 0 }, room, capacity);
    if status != 0 || room == QUERY { return status; }
    let mut previous = false;
    let mut source = c.src.at();
    let mut dst = c.dest.at();
    let picked = filter && c.mode != DEFAULT && c.mode & 255 <= 2;
    let color_key = if filter { 0 } else { c.key };
    for l in 0..n {
        let lw = (w >> l).max(1);
        let lh = (h >> l).max(1);
        let sw = (c.columns >> l).max(1);
        let sh = (c.rows >> l).max(1);
        let fits = !filter && l < c.stored && lw == sw && lh == sh;
        if fits && f == t && color_key == 0 {
            move_bytes(dst, source, plane(f, lw, lh));
            previous = false;
        } else {
            if fits {
                unpack(source, f, sw, sh, dx_row(f, sw) as u32, 0, room, lw, lh, color_key);
            } else if previous {
                halve(room, (w >> (l - 1)).max(1), (h >> (l - 1)).max(1), picked, color_key);
            } else {
                let step = if filter { c.pitch } else { dx_row(f, c.columns) as u32 };
                unpack(c.src.at(), f, c.columns, c.rows, step, c.bottom_up,
                    room, lw, lh, color_key);
            }
            previous = true;
            if !filter || l != 0 {
                pack_plane(room, dst, t, lw, lh, dx_row(t, lw) as u32, 0, room + temp);
            }
        }
        if !filter && l < c.stored { source += plane(f, sw, sh); }
        if !filter || l != 0 { dst += plane(t, lw, lh); }
    }
    c.width = w;
    c.height = h;
    c.to = t;
    c.adjusted = (target != t) as u32;
    c.result = n;
    c.size = output as u32;
    0
}

fn changed_extent(asked: u32, actual: u32) -> bool {
    asked != 0 && asked != actual && asked < DEFAULT - 2
}

// Volume DDS levels are consecutive, with the front slice first. The loader keeps
// the dimensions and does not synthesize missing levels or apply a colour key.
fn volume_chain(c: &mut Call, room: u64, capacity: u32) -> i32 {
    let w = c.columns;
    let h = c.rows;
    let d = c.depth;
    let f = c.from;
    if w == 0 || h == 0 || d <= 1 || !supported(f) || !(1..=32).contains(&c.stored) {
        return INVALID_DATA;
    }
    if c.src.touches(&c.dest) || c.bottom_up != 0 || c.reversed != 0 { return BAD_RECORD; }
    let t = if c.to == 0 || c.to == DEFAULT - 2 { f } else { c.to };
    if !supported(t) { return INVALID_CALL; }
    let n = if c.levels == 0 || c.levels >= DEFAULT - 2 { c.stored }
        else { c.stored.min(c.levels) };
    let mut required = 0u64;
    let mut output = 0u64;
    for l in 0..n {
        let lw = (w >> l).max(1);
        let lh = (h >> l).max(1);
        let slices = (d >> l).max(1);
        required = required.saturating_add(product(plane(f, lw, lh), slices));
        output = output.saturating_add(product(plane(t, lw, lh), slices));
    }
    if !c.src.has(required) { return NEED_SRC; }
    if !c.dest.has(output) { return NEED_DEST; }
    let temp = if t == f { 0 } else { plane(21, w, h) };
    if temp > LIMIT { return UNSUPPORTED; }
    let need = temp + if t != f && compressed(t) { 80 } else { 0 };
    let status = space(need, room, capacity);
    if status != 0 || room == QUERY { return status; }
    let mut source = c.src.at();
    let mut dst = c.dest.at();
    if f == t {
        move_bytes(dst, source, output);
    } else {
        for l in 0..n {
            let lw = (w >> l).max(1);
            let lh = (h >> l).max(1);
            for _ in 0..(d >> l).max(1) {
                unpack(source, f, lw, lh, dx_row(f, lw) as u32, 0, room, lw, lh, 0);
                pack_plane(room, dst, t, lw, lh, dx_row(t, lw) as u32, 0, room + temp);
                source += plane(f, lw, lh);
                dst += plane(t, lw, lh);
            }
        }
    }
    c.adjusted = (changed_extent(c.width, w) || changed_extent(c.height, h)
        || changed_extent(c.requested_depth, d)) as u32;
    c.width = w;
    c.height = h;
    c.to = t;
    c.result = n;
    c.size = output as u32;
    0
}

fn plan(c: &mut Call, room: u64) -> i32 {
    if !matches!(c.kind, 3 | 4) || !(supported(c.to) || floating(c.to))
        || c.width == 0 || c.height == 0 || c.kind == 4 && (c.depth == 0 || c.slice >= c.depth)
    {
        return INVALID_CALL;
    }
    let volume = c.kind == 4;
    let record = if volume { 40 } else { 32 };
    let len = product(c.width as u64 * record, c.height);
    if !c.dest.has(len) { return NEED_DEST; }
    if room != QUERY {
        let mut p = c.dest.at();
        for v in 0..c.height {
            for u in 0..c.width {
                clear(p, 16);
                for k in 0..if volume { 3 } else { 2 } {
                    let extent = if k == 0 { c.width } else if k == 1 { c.height } else { c.depth };
                    let at = if k == 0 { u } else if k == 1 { v } else { c.slice };
                    let center = (at as f64 + 0.5) / extent as f64;
                    put(p + 16 + k * 4, (center as f32).to_bits());
                    put(p + record / 2 + 8 + k * 4, ((1.0 / extent as f64) as f32).to_bits());
                }
                p += record;
            }
        }
        c.result = record as u32;
    }
    0
}

fn power_of_two(n: u64) -> u64 { 1u64 << (64 - (n - 1).leading_zeros()) }

fn requirements(c: &mut Call, room: u64) -> i32 {
    let volume = c.kind == 4;
    let cube = c.kind == 5;
    let usage0 = if c.usage == DEFAULT { 0 } else { c.usage };
    if !matches!(c.kind, 3..=5) || usage0 & 0x1e8 != 0 { return INVALID_CALL; }
    let f = if c.to == 0 || c.to == DEFAULT { 21 } else { c.to };
    let single = c.levels == 1 || usage0 & 0x400 != 0;
    let pow = if volume { c.caps & 0x40000 != 0 } else if cube { c.caps & 0x20000 != 0 }
        else { c.caps & 2 != 0 && (c.caps & 0x100 == 0 || !single) };
    let mut w = c.width.max(1) as u64;
    let mut h = if cube { w } else { c.height.max(1) as u64 };
    if w == DEFAULT as u64 { w = if h == DEFAULT as u64 { 256 } else { h }; }
    if h == DEFAULT as u64 { h = w; }
    let mut d = if volume && c.depth != DEFAULT { c.depth.max(1) as u64 } else { 1 };
    if pow {
        w = power_of_two(w);
        h = power_of_two(h);
        if c.max_depth != 0 { d = power_of_two(d); }
    }
    if c.kind == 3 && c.caps & 32 != 0 {
        w = w.max(h);
        h = w;
    }
    let mw = if volume { c.max_depth } else { c.max_width };
    let mh = if volume { c.max_depth } else { c.max_height };
    if mw != 0 { w = w.min(mw as u64); }
    if mh != 0 { h = h.min(mh as u64); }
    if volume && c.max_depth != 0 { d = d.min(c.max_depth as u64); }
    if compressed(f) {
        w = (w + 3) & !3;
        h = (h + 3) & !3;
        if w > LIMIT || h > LIMIT { return UNSUPPORTED; }
    }
    if w > u32::MAX as u64 || h > u32::MAX as u64 { return UNSUPPORTED; }
    let full = 64 - w.max(h).max(d).leading_zeros();
    if room != QUERY {
        c.width = w as u32;
        c.height = h as u32;
        c.depth = d as u32;
        c.usage = usage0;
        c.to = f;
        c.levels = if usage0 & 0x400 != 0 && !volume { 1 }
            else if c.levels == 0 { full } else { full.min(c.levels) };
    }
    0
}

fn profile(c: &mut Call, room: u64) -> i32 {
    if c.kind > 1 { return BAD_RECORD; }
    let v = c.from & 65535;
    let known = (0x101..=0x104).contains(&v) && (c.kind == 1 || v == 0x101) || v == 0x300;
    if room != QUERY {
        c.result = if v >> 8 == 2 { 0x200 } else if known { v } else { 0 };
    }
    0
}

// Stable order of equal candidates. Eight byte-sized format numbers per immediate.
fn candidate(i: u32) -> u32 {
    let group: u64 = if i < 8 { 0x1e1a191817141615 }
        else if i < 16 { 0x221f2321201c1d1b }
        else if i < 24 { 0x0028293433513224 }
        else if i < 28 { 0x04020503 }
        else if i < 36 { 0x403c74737271706f }
        else { 63 };
    if (23..28).contains(&i) {
        let digit = if i == 23 { 1 } else { (group >> (8 * (i - 24))) as u32 & 255 };
        0x00545844 | (48 + digit) << 24
    } else {
        let start = if i < 24 { i & 7 } else if i < 36 { i - 28 } else { 0 };
        (group >> (8 * start)) as u32 & 255
    }
}

fn family(f: u32) -> u32 {
    if compressed(f) { 1 }
    else if floating(f) { 2 }
    else if matches!(f, 60 | 63 | 64) { 3 }
    else if matches!(f, 50..=52 | 81) { 4 }
    else if f == 40 || f == 41 { 5 }
    else { 0 }
}

fn precision(f: u32, k: u32) -> i32 {
    if compressed(f) {
        if k == 3 { return if f == BC1 { 1 } else if f <= BC2 { 4 } else { 8 }; }
        return if k == 1 { 6 } else { 5 };
    }
    if floating(f) {
        if k >= 1 << ((f - 111) % 3) { return 0; }
        return if f < 114 { 16 } else { 32 };
    }
    if k == 3 {
        if matches!(f, 21 | 28 | 29 | 32 | 40 | 41 | 51 | 63) { return 8; }
        if f == 25 { return 1; }
        if matches!(f, 31 | 35) { return 2; }
        if matches!(f, 26 | 52) { return 4; }
        return if f == 36 { 16 } else { 0 };
    }
    if f == 28 || (k >= 1 && family(f) == 4) || (k == 2 && matches!(f, 34 | 60 | 64)) {
        return 0;
    }
    if matches!(f, 34 | 36 | 64 | 81) { return 16; }
    if matches!(f, 31 | 35) { return 10; }
    if matches!(f, 23..=25) { return 5 + (f == 23 && k == 1) as i32; }
    if matches!(f, 26 | 30 | 52) { return 4; }
    if matches!(f, 27 | 29) { return 3 - (k == 2) as i32; }
    8
}

fn rank(a: u32, b: u32) -> u32 {
    let mut score = ((family(a) != family(b)) as u32) << 12;
    for k in 0..4 {
        let asked = precision(a, k);
        let given = precision(b, k);
        score += ((asked - given).max(0) as u32) << 16;
        score += ((asked == 0 && given != 0) as u32) << 8;
        score += (given - asked).max(0) as u32;
    }
    score
}

fn candidates(c: &mut Call, room: u64) -> i32 {
    let f = c.from;
    let mut known = false;
    for i in 0..37 { known |= candidate(i) == f; }
    let signed = family(f) == 3;
    let mut len = 1u64;
    let out = c.dest.at();
    for pass in 0..2 {
        if pass != 0 {
            if !c.dest.has(len * 4) { return NEED_DEST; }
            if room == QUERY { return 0; }
            put(out, f);
            len = 1;
        }
        if !known { continue; }
        for i in 0..37 {
            let other = candidate(i);
            if other == f || (family(other) == 3) != signed || other == 20 { continue; }
            if pass != 0 {
                let key0 = rank(f, other);
                let mut j = len;
                while j > 1 && rank(f, word(out + j * 4 - 4)) > key0 {
                    put(out + j * 4, word(out + j * 4 - 4));
                    j -= 1;
                }
                put(out + j * 4, other);
            }
            len += 1;
        }
    }
    c.result = len as u32;
    0
}

// The masks a kind's formats are told apart by: a field the kind has no use for may hold
// anything. Ten bits a channel are named by each other's masks, as D3DX names them.
fn dds_format(p: u64) -> u32 {
    let flags = word(p + 80);
    let bpp = word(p + 88);
    let rgb = (word(p + 92), word(p + 96), word(p + 100));
    let fourth = word(p + 104);
    let a = if flags & 1 != 0 { fourth } else { 0 };
    if flags & 4 != 0 { return word(p + 84); }
    let mut f = 0;
    if flags & 64 != 0 {
        f = match (bpp, rgb, a) {
            (24, (0xff0000, 0xff00, 0xff), 0) => 20,
            (32, (0xff0000, 0xff00, 0xff), 0xff000000) => 21,
            (32, (0xff0000, 0xff00, 0xff), 0) => 22,
            (32, (0xff, 0xff00, 0xff0000), 0xff000000) => 32,
            (32, (0xff, 0xff00, 0xff0000), 0) => 33,
            (16, (0xf800, 0x7e0, 0x1f), 0) => 23,
            (16, (0x7c00, 0x3e0, 0x1f), 0) => 24,
            (16, (0x7c00, 0x3e0, 0x1f), 0x8000) => 25,
            (16, (0xf00, 0xf0, 0xf), 0xf000) => 26,
            (16, (0xf00, 0xf0, 0xf), 0) => 30,
            (8, (0xe0, 0x1c, 3), 0) => 27,
            (16, (0xe0, 0x1c, 3), 0xff00) => 29,
            (32, (0x3ff00000, 0xffc00, 0x3ff), 0xc0000000) => 31,
            (32, (0x3ff, 0xffc00, 0x3ff00000), 0xc0000000) => 35,
            (32, (0xffff, 0xffff0000, 0), 0) => 34,
            _ => 0,
        };
    }
    if f == 0 && flags & 2 != 0 && bpp == 8 && fourth == 255 { f = 28; }
    if f == 0 && flags & 0x20000 != 0 {
        f = match (bpp, rgb.0, a) {
            (8, 0xff, 0) => 50,
            (16, 0xffff, 0) => 81,
            (8 | 16, 0xff, 0xff00) => 51,
            (8, 0xf, 0xf0) => 52,
            _ => 0,
        };
    }
    if f == 0 && flags & 0x80000 != 0 {
        f = match (bpp, rgb, a) {
            (16, (0xff, 0xff00, 0), 0) => 60,
            (32, (0xffff, 0xffff0000, 0), 0) => 64,
            (32, (0xff, 0xff00, 0xff0000), _) if fourth == 0xff000000 => 63,
            (32, (0x3ff00000, 0xffc00, 0x3ff), 0xc0000000) => 67,
            _ => 0,
        };
    }
    if f == 0 && flags & 0x40000 != 0 {
        f = match (bpp, rgb, a) {
            (16, (0x1f, 0x3e0, 0xfc00), 0) => 61,
            (32, (0xff, 0xff00, 0xff0000), 0) => 62,
            _ => 0,
        };
    }
    if f == 0 && flags & 32 != 0 {
        f = match (bpp, a) { (8, 0) => 41, (16, 0xff00) => 40, _ => 0 };
    }
    f
}

fn publish(c: &mut Call, w: u32, h: u32, f: u32, file0: u32, stored_format: u32) {
    c.columns = w;
    c.rows = h;
    c.width = w;
    c.height = h;
    c.from = f;
    c.to = stored_format;
    c.file = file0;
    c.levels = 1;
    c.stored = 1;
    c.depth = 1;
    c.kind = 3;
}

fn dds(c: &mut Call, room: u64) -> i32 {
    let p = c.src.at();
    let len = c.src.bytes as u64;
    if len < 128 { return INVALID_DATA; }
    if !c.src.has(128) { return NEED_SRC; }
    let h = word(p + 12);
    let w = word(p + 16);
    let caps2 = word(p + 112);
    let mips = word(p + 28).max(1);
    let volume = word(p + 8) & 0x800000 != 0;
    let cube = !volume && caps2 & 0x200 != 0;
    let d = if volume { word(p + 24).max(1) } else { 1 };
    let f = dds_format(p);
    let copy_level = c.operation == IMAGE_LEVEL;
    if cube && caps2 & 0xfc00 != 0xfc00 || !sized(f) || mips > 32
        || copy_level && !supported(f) && f != 41
    {
        return INVALID_DATA;
    }
    if w == 0 || h == 0 || w.max(h).max(d) > i32::MAX as u32 {
        return UNSUPPORTED;
    }
    let faces = if cube { 6 } else { 1 };
    let t = if volume || kept(f) { f } else { 21 };
    let mut at = if palette_index(f) { 1152 } else { 128 };
    let mut start = 0;
    for face0 in 0..faces {
        for l in 0..mips {
            let size0 = plane(f, side(w, l), side(h, l));
            let slices = side(d, l);
            let total = product(size0, slices);
            if at > len || total > len - at { return INVALID_DATA; }
            if face0 == c.face && c.level == l && c.slice < slices {
                start = at + size0 * c.slice as u64;
            }
            at += total;
        }
    }
    if copy_level && start == 0 { return INVALID_CALL; }
    let l = if copy_level { c.level } else { 0 };
    let lw = side(w, l);
    let lh = side(h, l);
    let size0 = plane(t, lw, lh);
    if copy_level {
        if !c.src.has(start + plane(f, lw, lh)) { return NEED_SRC; }
        if !c.dest.has(size0) { return NEED_DEST; }
    }
    if room != QUERY {
        if copy_level {
            if f == t {
                move_bytes(c.dest.at(), p + start, size0);
            } else {
                for i in 0..lw as u64 * lh as u64 {
                    let color = decode(f, p + start + texel(f) * i, 0, 0, p + 128, true);
                    put(c.dest.at() + i * 4, color);
                }
            }
        }
        publish(c, w, h, f, 4, t);
        c.width = lw;
        c.height = lh;
        c.levels = mips;
        c.stored = mips;
        c.kind = if volume { 4 } else if cube { 5 } else { 3 };
        c.depth = d;
        c.offset = if copy_level { start as u32 } else { 0 };
        c.result = if copy_level { size0 as u32 } else { 0 };
    }
    0
}

fn masked(value: u32, mask: u32) -> u32 {
    if mask == 0 { return 255; }
    let shift = mask.trailing_zeros();
    let max = (mask >> shift) as u64;
    let scaled = ((value & mask) >> shift) as u64 * 255 + max / 2;
    scaled.checked_div(max).unwrap_or(255) as u32
}

fn table_color(p: u64, step: u64, n: u32, ix: u32, clamp: bool) -> u32 {
    if n == 0 || ix >= n && !clamp { return 0xff000000; }
    let pos = p + ix.min(n - 1) as u64 * step;
    0xff000000 | short(pos) | byte(pos + 2) << 16
}

fn optional_byte(p: u64, len: u64, at: u64) -> u32 {
    if at < len { byte(p + at) } else { 0 }
}

fn bmp_rle(c: &Call, mut at: u64, w: u32, h: u32, n: u32, flip: u32,
           pal: u64, colors: u32) {
    let p = c.src.at();
    let len = c.src.bytes as u64;
    let out = c.dest.at();
    let mut u = 0u64;
    let mut v = 0u64;
    clear(out, w as u64 * h as u64 * 4);
    while at + 1 < len && v < h as u64 {
        let run0 = byte(p + at);
        let value = byte(p + at + 1);
        at += 2;
        if run0 == 0 && value <= 2 {
            if value == 1 { break; }
            if value == 0 {
                u = 0;
                v += 1;
            } else {
                u += optional_byte(p, len, at) as u64;
                v += optional_byte(p, len, at + 1) as u64;
                at += 2;
            }
            continue;
        }
        let row = line(out, w * 4, h, flip, v as u32);
        let count0 = if run0 == 0 { value } else { run0 };
        for i in 0..count0 {
            let code = if run0 != 0 { value }
                else { optional_byte(p, len, at + (i * n / 8) as u64) };
            let ix = if n == 8 { code } else { code >> (4 - (i & 1) * 4) & 15 };
            if u < w as u64 { put(row + u * 4, ix); }
            u += 1;
        }
        if run0 == 0 {
            let used = packed_bytes(value, n);
            at += used + (used & 1);
        }
    }
    for i in 0..w as u64 * h as u64 {
        let dst = out + i * 4;
        put(dst, table_color(pal, 4, colors, word(dst), false) & 0xffffff);
    }
}

fn bitmap(c: &mut Call, room: u64, dib: bool) -> i32 {
    let wic = c.operation == WIC_BITMAP;
    let bad = if wic { 0x88982f60u32 as i32 } else { INVALID_DATA };
    let p = c.src.at();
    let len = c.src.bytes as u64;
    let base = if dib { 0 } else { 14 };
    if len < base + 12 { return bad; }
    let head = p + base;
    let header = word(head) as u64;
    let core = header == 12;
    if !core && header < 40 || base + header > len { return bad; }
    let w = if core { short(head + 4) } else { word(head + 4) };
    let signed = if core { short(head + 6) as i16 as i32 } else { word(head + 8) as i32 };
    let h = signed.unsigned_abs();
    let n = short(head + if core { 10 } else { 14 });
    let comp = if core { 0 } else { word(head + 16) };
    if w == 0 || w > i32::MAX as u32 || h == 0 || !matches!(n, 1 | 2 | 4 | 8 | 16 | 24 | 32)
        || comp > 3 || comp == 3 && !matches!(n, 16 | 32)
        || comp == 1 && n != 8 || comp == 2 && n != 4
        || !wic && (n == 2 || comp == 1 || comp == 2)
    {
        return bad;
    }
    let mut r = if n == 16 { 0x7c00 } else { 0xff0000 };
    let mut g = if n == 16 { 0x3e0 } else { 0xff00 };
    let mut b = if n == 16 { 31 } else { 255 };
    let mut a = 0;
    if comp == 3 {
        if len < base + 52 { return bad; }
        r = word(head + 40);
        g = word(head + 44);
        b = word(head + 48);
        if header >= 56 { a = word(head + 52); }
    }
    let step = if core { 3 } else { 4 };
    let mut declared = if core { 0 } else { word(head + 32) };
    if n <= 8 && declared == 0 { declared = 1 << n; }
    let pal = base + header + if header == 40 && comp == 3 { 12 } else { 0 };
    let colors = if pal + 3 > len { 0 }
        else { declared.min(256).min(((len - pal - 3) / step + 1) as u32) };
    let start = if dib { pal + declared as u64 * step } else { word(p + 10) as u64 };
    let rle = comp == 1 || comp == 2;
    let native = if rle { 0 }
        else if n <= 8 { 1 + n.trailing_zeros() }
        else if n == 24 { 14 }
        else if n == 16 && b == 31 && a == 0 && r == 0x7c00 && g == 0x3e0 { 11 }
        else if n == 16 && b == 31 && a == 0 && r == 0xf800 && g == 0x7e0 { 12 }
        else if n == 32 && b == 255 && g == 0xff00 && r == 0xff0000 && a == 0 { 16 }
        else if n == 32 && b == 255 && g == 0xff00 && r == 0xff0000 && a == 0xff000000 { 17 }
        else { 0 };
    let f = if n <= 8 { 41 } else if n == 24 { 20 }
        else if n == 16 { if g == 0x7e0 { 23 } else { 24 } }
        else if a == 0 { 22 } else { 21 };
    let row = packed_bytes(w, n);
    let aligned = (row + 3) & !3;
    if !rle && (aligned > u32::MAX as u64 || start > len
        || span(row, aligned as u32, h) > len - start) { return bad; }
    // D3DX wants the last row's padding too.
    if !wic && !dib && !rle && aligned * h as u64 > len - start { return bad; }
    let copy_raw = wic && native != 0;
    let dest_row = if copy_raw { row } else { w as u64 * 4 };
    let size0 = product(dest_row, h);
    let entries0 = if wic && n <= 8 { colors } else { 0 };
    let info = c.operation == IMAGE_INFO;
    if !info && !c.dest.has(size0) { return NEED_DEST; }
    if !c.table.has(entries0 as u64 * 4) { return NEED_TABLE; }
    if room == QUERY { return 0; }
    for i in 0..entries0 {
        put(c.table.at() + i as u64 * 4, table_color(p + pal, step, colors, i, false));
    }
    let flip = (signed > 0) as u32;
    if rle {
        bmp_rle(c, start, w, h, n, flip, p + pal, colors);
    } else if !info {
        for v in 0..h {
            let src0 = p + start + v as u64 * aligned;
            let dst = line(c.dest.at(), dest_row as u32, h, flip, v);
            if copy_raw { move_bytes(dst, src0, row); continue; }
            for u in 0..w {
                let at = src0 + u as u64 * (n / 8) as u64;
                let value = if n <= 8 {
                    table_color(p + pal, step, colors, index_at(src0, u, n), true)
                } else if n == 24 {
                    decode(20, src0, u, 0, 0, false)
                } else {
                    let raw = if n == 16 { short(at) } else { word(at) };
                    argb(masked(raw, r), masked(raw, g), masked(raw, b),
                        if wic { 0 } else { masked(raw, a) })
                };
                put(dst + u as u64 * 4, value);
            }
        }
    }
    let t = if !wic { 21 } else if native == 0 { 16 } else { native };
    publish(c, w, h, f, 0, t);
    c.entries = entries0;
    c.result = if info { 0 } else { size0 as u32 };
    0
}

// Whether the file holds every texel: no packet past its end, and none past its row's.
fn tga_whole(p: u64, len: u64, start: u64, w: u64, samples: u64, step: u64, rle: bool) -> bool {
    let mut at = start;
    if !rle { return at + samples * step <= len; }
    let mut i = 0;
    while i < samples {
        if at >= len { return false; }
        let packet = byte(p + at);
        let run0 = (packet & 127) as u64 + 1;
        at += 1 + if packet & 128 != 0 { step } else { run0 * step };
        if at > len || i % w + run0 > w { return false; }
        i += run0;
    }
    true
}

fn tga(c: &mut Call, room: u64) -> i32 {
    let len = c.src.bytes as u64;
    let p = c.src.at();
    if len < 18 { return INVALID_DATA; }
    let map = byte(p + 1);
    let code = byte(p + 2);
    let base = code & !8;
    let first = short(p + 3);
    let colors = short(p + 5);
    let map_bits = byte(p + 7);
    let w = short(p + 12);
    let h = short(p + 14);
    let n = byte(p + 16);
    let desc = byte(p + 17);
    if !matches!(base, 1..=3) || map > 1 || w == 0 || h == 0
        || base == 1 && (map == 0 || n != 8) || base == 3 && n != 8
        || base == 2 && !matches!(n, 15 | 16 | 24 | 32)
        // The map's size counts into the header's whether the file says it has a map or not.
        || 18 + byte(p) as u64 + packed_bytes(1, map_bits) * colors as u64 > len
        || map == 1 && (colors == 0 || !matches!(map_bits, 15 | 16 | 24 | 32))
    {
        return INVALID_DATA;
    }
    let table_start = 18 + byte(p) as u64;
    let entry = packed_bytes(1, map_bits);
    let map_len = entry * colors as u64;
    let mut at = table_start + map as u64 * map_len;
    let samples = w as u64 * h as u64;
    let step = packed_bytes(1, n);
    let rle = code & 8 != 0;
    let info = c.operation == IMAGE_INFO;
    if !info && !tga_whole(p, len, at, w as u64, samples, step, rle) { return INVALID_DATA; }
    if !info && !c.dest.has(samples * 4) { return NEED_DEST; }
    if room == QUERY { return 0; }
    let bits0 = if base == 1 { map_bits } else { n };
    let mut left = if rle { 0 } else { samples };
    let mut repeat = false;
    if !info {
        for i in 0..samples {
            if left == 0 {
                let packet = optional_byte(p, len, at);
                at += 1;
                left = (packet & 127) as u64 + 1;
                repeat = packet & 128 != 0;
            }
            let mut pos = at;
            let mut end = len;
            left -= 1;
            if left == 0 || !repeat { at += step; }
            if base == 1 {
                // An index past either end of the map is no colour: zero.
                let ix = byte(p + pos) as u64;
                let inside = ix >= first as u64 && ix - (first as u64) < colors as u64;
                pos = table_start + if inside { (ix - first as u64) * entry } else { map_len };
                end = table_start + map_len;
            }
            let b = optional_byte(p, end, pos);
            let g = optional_byte(p, end, pos + 1);
            let color = if base == 3 {
                b * 0x10101 | 0xff000000
            } else if matches!(bits0, 15 | 16) {
                let v0 = b | g << 8;
                let a = if bits0 == 16 && v0 & 0x8000 == 0 { 0 } else { 255 };
                argb(expand(v0 >> 10 & 31, 31), expand(v0 >> 5 & 31, 31),
                    expand(v0 & 31, 31), a)
            } else {
                argb(optional_byte(p, end, pos + 2), g, b,
                    if bits0 == 32 { optional_byte(p, end, pos + 3) } else { 255 })
            };
            let color = if pos == end { 0 } else { color };
            let u = (i % w as u64) as u32;
            let v = (i / w as u64) as u32;
            let dst = line(c.dest.at(), w * 4, h, (desc & 32 == 0) as u32, v);
            let dx = if desc & 16 != 0 { w - 1 - u } else { u };
            put(dst + dx as u64 * 4, color);
        }
    }
    let f = if base == 3 { 50 } else if base == 1 { 41 }
        else if n == 32 { 21 } else if n == 24 { 20 } else { 24 + (n == 16) as u32 };
    publish(c, w, h, f, 2, 21);
    c.result = if info { 0 } else { (samples * 4) as u32 };
    0
}

fn image(c: &mut Call, room: u64) -> i32 {
    if c.src.touches(&c.dest) || c.mode > 1 { return BAD_RECORD; }
    let p = c.src.at();
    let n = c.src.bytes;
    let dib = c.mode == 1;
    if !dib && c.operation != WIC_BITMAP && n >= 4 {
        if !c.src.has(4) { return NEED_SRC; }
        if word(p) == 0x20534444 { return dds(c, room); }
    }
    if c.src.present != n { return NEED_SRC; }
    if dib || c.operation == WIC_BITMAP || n >= 2 && short(p) == 0x4d42 {
        return bitmap(c, room, dib);
    }
    if n >= 2 && short(p) == 0xd8ff
        || n >= 8 && word(p) == 0x474e5089 && word(p + 4) == 0x0a1a0a0d
    {
        return UNSUPPORTED;
    }
    tga(c, room)
}

fn be16(p: u64) -> u32 { (short(p) as u16).swap_bytes() as u32 }

fn png_sample(row: u64, i: u64, n: u32) -> u32 {
    if n == 16 { be16(row + i * 2) }
    else if n == 8 { byte(row + i) } else { index_at(row, i as u32, n) }
}

fn png_byte(v: u32, n: u32) -> u32 {
    if n == 16 { v >> 8 } else { expand(v, (1 << n) - 1) }
}

fn png_entry(c: &Call, ix: u32) -> u32 {
    let p = c.palette.at() + ix as u64 * 3;
    let alpha0 = optional_byte(c.table.at(), c.size as u64, ix as u64);
    let a = if ix < c.size { alpha0 } else { 255 };
    if ix >= c.entries { a << 24 } else { argb(byte(p), byte(p + 1), byte(p + 2), a) }
}

// The PNG codec supplies unfiltered native samples and the two optional chunk bodies.
// Compare colour keys at the file depth, before narrowing or swapping channels.
fn png(c: &mut Call, room: u64) -> i32 {
    let wic = c.operation == WIC_PNG;
    let w = c.columns;
    let h = c.rows;
    let n = c.depth;
    let color = c.mode;
    if c.src.touches(&c.dest) || w == 0 || h == 0 || c.entries > 256 { return BAD_RECORD; }
    if !matches!(color, 0 | 2 | 3 | 4 | 6) || !matches!(n, 1 | 2 | 4 | 8 | 16)
        || color == 3 && (n == 16 || c.entries == 0) || n < 8 && color != 0 && color != 3
    {
        return if wic { 0x88982f07u32 as i32 } else { INVALID_DATA };
    }
    let channels = if color == 6 { 4 } else if color == 4 { 2 } else if color == 2 { 3 } else { 1 };
    let row = packed_bytes(w, n * channels);
    if row > c.pitch as u64 { return BAD_RECORD; }
    if !c.src.has(span(row, c.pitch, h)) { return NEED_SRC; }
    if !c.palette.has(c.entries as u64 * 3) { return NEED_PALETTE; }
    if !c.table.has(c.size as u64) { return NEED_TABLE; }
    let key0 = color == 0 && c.size >= 2 || color == 2 && c.size >= 6;
    let gray_key = key0 && color == 0;
    let f = if n == 16 { 36 } else if color == 3 { 41 } else if key0 { 21 }
        else if color == 0 { 50 } else if color == 2 { 22 } else { 21 };
    let t = if !wic { 21 }
        else if color == 3 || gray_key && n != 16 { 1 + n.trailing_zeros() }
        else if color == 0 && !gray_key { 5 + n.trailing_zeros() }
        else if color == 2 { if n == 16 { 22 } else { 14 } }
        else if n == 16 { 25 } else { 17 };
    let out_row = if wic { packed_bytes(w, bits(t)) } else { w as u64 * 4 };
    let pixels = product(out_row, h);
    let colors = if !wic || !indexed(t) { 0 } else if color == 3 { c.entries } else { 1 << n };
    if pixels > u32::MAX as u64 || !c.dest.has(pixels + colors as u64 * 4) { return NEED_DEST; }
    if room == QUERY { return 0; }
    let trns = c.table.at();
    for i in 0..colors {
        let v = if color == 3 { png_entry(c, i) }
            else { expand(i, colors - 1) * 0x10101 | if i == be16(trns) { 0 } else { 0xff000000 } };
        put(c.dest.at() + pixels + i as u64 * 4, v);
    }
    for v in 0..h {
        let src0 = line(c.src.at(), c.pitch, h, c.bottom_up, v);
        let dst = line(c.dest.at(), out_row as u32, h, c.reversed, v);
        if wic && (indexed(t) || color == 0 && !key0 && n < 16) {
            move_bytes(dst, src0, row);
            continue;
        }
        for u in 0..w {
            let at = u as u64 * channels as u64;
            let r = png_sample(src0, at, n);
            if color == 3 {
                put(dst + u as u64 * 4, png_entry(c, r));
                continue;
            }
            let rgb = color == 2 || color == 6;
            let g = if rgb { png_sample(src0, at + 1, n) } else { r };
            let b = if rgb { png_sample(src0, at + 2, n) } else { r };
            let a = if color == 4 || color == 6 {
                png_sample(src0, at + channels as u64 - 1, n)
            } else if key0 && r == be16(trns)
                && (!rgb || g == be16(trns + 2) && b == be16(trns + 4))
            {
                0
            } else {
                (1 << n) - 1
            };
            if wic && n == 16 {
                let dest0 = dst + u as u64 * (bits(t) / 8) as u64;
                put16(dest0, r);
                if t != 9 {
                    put16(dest0 + 2, g);
                    put16(dest0 + 4, b);
                    if t == 25 { put16(dest0 + 6, a); }
                }
            } else if wic && color == 2 {
                encode(20, dst + u as u64 * 3, argb(r, g, b, 0));
            } else {
                put(dst + u as u64 * 4, argb(png_byte(r, n), png_byte(g, n),
                    png_byte(b, n), png_byte(a, n)));
            }
        }
    }
    publish(c, w, h, f, 3, t);
    c.result = pixels as u32;
    c.count = colors;
    0
}

fn rounded(v: f64) -> u32 { ((v + 0.5) as u32).min(255) }

fn jpeg(c: &mut Call, room: u64) -> i32 {
    let n = c.count;
    let w = c.columns;
    let h = c.rows;
    let wic = c.operation == WIC_JPEG;
    let t = if !wic { 21 } else if n == 1 { 8 } else if n == 4 { 39 } else { 14 };
    let step = if wic { bits(t) as u64 / 8 } else { 4 };
    if c.src.touches(&c.dest) || !(1..=4).contains(&n) || c.alpha > 1 || w == 0 || h == 0
        || w as u64 * n as u64 > c.pitch as u64 || w as u64 * step > c.stride as u64
    {
        return BAD_RECORD;
    }
    if !c.src.has(span(w as u64 * n as u64, c.pitch, h)) { return NEED_SRC; }
    if !c.dest.has(span(w as u64 * step, c.stride, h)) { return NEED_DEST; }
    if room == QUERY { return 0; }
    let ycc = n == 3 && (c.alpha == 0 || c.mode == 1) || n == 4 && c.mode == 2;
    for v in 0..h {
        let src0 = line(c.src.at(), c.pitch, h, c.bottom_up, v);
        let dst = line(c.dest.at(), c.stride, h, c.reversed, v);
        for u in 0..w {
            let at = src0 + u as u64 * n as u64;
            let mut r = byte(at);
            let mut g = if n < 3 { r } else { byte(at + 1) };
            let mut b = if n < 3 { r } else { byte(at + 2) };
            if ycc {
                let cb = g as f64 - 128.0;
                let cr = b as f64 - 128.0;
                let y0 = r as f64;
                r = rounded(y0 + 1.402 * cr);
                g = rounded(y0 - 0.344136 * cb - 0.714136 * cr);
                b = rounded(y0 + 1.772 * cb);
            }
            let out = dst + u as u64 * step;
            if wic {
                if n == 1 {
                    put8(out, r);
                } else if n == 4 {
                    let invert = if ycc { 0 } else { 255 };
                    put(out, argb(b ^ invert, g ^ invert, r ^ invert, 255 - byte(at + 3)));
                } else {
                    encode(20, out, argb(r, g, b, 0));
                }
                continue;
            }
            if n == 4 {
                let k = byte(at + 3);
                r = reduce(if ycc { 255 - r } else { r }, k);
                g = reduce(if ycc { 255 - g } else { g }, k);
                b = reduce(if ycc { 255 - b } else { b }, k);
            }
            put(out, argb(r, g, b, 255));
        }
    }
    publish(c, w, h, if n == 1 { 50 } else { 22 }, 1, t);
    0
}

// Description results belong to face zero. Locks and their backing spans belong
// to the individual surfaces. A failed lock never supplies a pointer.
record!(Surface {
    surface_bytes: Binding, surface_pitch: u32, surface_width: u32, surface_height: u32,
    surface_format: u32, desc_hr: u32, lock_hr: u32, work_hr: u32, unlock_hr: u32,
});
record!(Event {
    method: u32, which_face: u32, which_level: u32, lock_flags: u32, answer: u32,
});

const NO_MEMORY: i32 = 0x8007000eu32 as i32;

fn surface_at(c: &Call, index: u32) -> &Surface {
    let at = c.table.at() + index as u64 * size_of::<Surface>() as u64;
    unsafe { &*(at as *const Surface) }
}

fn event(c: &Call, index: u32, slot: u32, side: u32, mip: u32, flags: u32, hr: u32) {
    let at = c.dest.at() + index as u64 * size_of::<Event>() as u64;
    let e = unsafe { &mut *(at as *mut Event) };
    e.method = slot;
    e.which_face = side;
    e.which_level = mip;
    e.lock_flags = flags;
    e.answer = hr;
}

fn finish_filter(c: &mut Call, room: u64, capacity: u32, events: u32, need: u64,
                 hr: i32) -> i32 {
    // A guest result must never look like a retry after publishing earlier levels.
    if (NEED_ROOM..=BAD_RECORD).contains(&hr) { return BAD_RECORD; }
    if !c.dest.has(events as u64 * size_of::<Event>() as u64) { return NEED_DEST; }
    let status = space(need, room, capacity);
    if room == QUERY || status != 0 { return status; }
    c.result = events;
    hr
}

// Run the very same walk without emitting anything first. Transport failures
// cannot commit even a prefix. A guest failure commits exactly the calls made.
fn filter_texture(c: &mut Call, room: u64, capacity: u32) -> i32 {
    if c.key == 0 || c.mode != DEFAULT && !(1..=5).contains(&(c.mode & 255)) {
        return INVALID_CALL;
    }
    if (c.table.at() | c.dest.at()) & 3 != 0 || c.src.bytes != 0 || c.palette.bytes != 0 {
        return BAD_RECORD;
    }
    let need = filter_walk(c, QUERY, room, capacity);
    if room == QUERY || need < 0 { return need; }
    if need as u32 > capacity { return NEED_ROOM; }
    filter_walk(c, room, room, capacity)
}

fn filter_walk(c: &mut Call, room: u64, scratch: u64, capacity: u32) -> i32 {
    let emit_calls = room != QUERY;
    if emit_calls { event(c, 0, 10, DEFAULT, DEFAULT, 0, c.kind); }
    if !matches!(c.kind, 3 | 5) {
        let hr = if c.kind == 4 { NOT_IMPL } else { INVALID_CALL };
        return finish_filter(c, room, capacity, 1, 0, hr);
    }
    let top = if c.level == DEFAULT { 0 } else { c.level };
    if emit_calls { event(c, 1, 13, DEFAULT, DEFAULT, 0, c.levels); }
    if top >= c.levels || c.adjusted != 0 {
        let hr = if top >= c.levels { INVALID_CALL } else { NO_MEMORY };
        return finish_filter(c, room, capacity, 2, 0, hr);
    }
    if c.levels > 32 { return UNSUPPORTED; }
    let faces = if c.kind == 5 { 6 } else { 1 };
    let record = size_of::<Surface>() as u64;
    let mut calls = 2;
    for mip in top..c.levels {
        if !c.table.has(record * (mip + 1) as u64) { return NEED_TABLE; }
        let hr = surface_at(c, mip).desc_hr;
        if emit_calls { event(c, calls, 17, DEFAULT, mip, 0, hr); }
        calls += 1;
        if hr != 0 { return finish_filter(c, room, capacity, calls, 0, hr as i32); }
    }
    let f = surface_at(c, top).surface_format;
    if !supported(f) { return finish_filter(c, room, capacity, calls, 0, NOT_IMPL); }
    let picked = c.mode != DEFAULT && c.mode & 255 <= 2;
    let mut need = 0;
    for side in 0..faces {
        let which = if faces == 1 { DEFAULT } else { side };
        let mut sw = 0;
        let mut sh = 0;
        for mip in top..c.levels {
            let index = side * c.levels + mip;
            if !c.table.has(record * (index + 1) as u64) { return NEED_TABLE; }
            let desc = surface_at(c, mip);
            let w = desc.surface_width;
            let h = desc.surface_height;
            let s = surface_at(c, index);
            let flags = if mip == top { 16 } else { 0 };
            let hr = if s.lock_hr == 0 && s.surface_bytes.at() == 0
                && s.surface_bytes.bytes == 0 && s.surface_bytes.present == 0
            {
                INVALID_CALL as u32
            } else { s.lock_hr };
            if emit_calls { event(c, calls, 19, which, mip, flags, hr); }
            calls += 1;
            if hr != 0 { return finish_filter(c, room, capacity, calls, need, hr as i32); }
            let work_error = s.work_hr;
            if work_error == 0 {
                let b = &s.surface_bytes;
                let step = s.surface_pitch;
                let row = dx_row(f, w);
                if w == 0 || h == 0 || row > step as u64
                    || !b.valid(c as *const Call as u64, scratch, capacity as u64)
                    || b.touches(&c.table) || b.touches(&c.dest)
                {
                    return BAD_RECORD;
                }
                if !b.has(span(row, step, units(f, h))) {
                    return if mip == top { NEED_SRC } else { NEED_DEST };
                }
                if !emit_calls {
                    for face0 in 0..=side {
                        let base = face0 * c.levels;
                        let end = if face0 == side { mip } else { c.levels };
                        for level0 in top..end {
                            if b.touches(&surface_at(c, base + level0).surface_bytes) {
                                return BAD_RECORD;
                            }
                        }
                    }
                }
                if mip == top {
                    let bytes0 = plane(21, w, h);
                    if bytes0 > LIMIT { return UNSUPPORTED; }
                    need = bytes0 + if compressed(f) { 80 } else { 0 };
                    if emit_calls {
                        unpack(b.at(), f, w, h, step, 0, room, w, h, 0);
                    }
                } else {
                    if w > sw || h > sh
                        || !picked && (w != half_size(sw) || h != half_size(sh))
                    {
                        return BAD_RECORD;
                    }
                    if emit_calls {
                        if picked {
                            unpack(room, 21, sw, sh, sw * 4, 0, room, w, h, 0);
                        } else {
                            halve(room, sw, sh, false, 0);
                        }
                        let temp = if compressed(f) { room + need - 80 } else { 0 };
                        pack_plane(room, b.at(), f, w, h, step, 0, temp);
                    }
                }
                sw = w;
                sh = h;
            }
            if emit_calls { event(c, calls, 20, which, mip, 0, s.unlock_hr); }
            calls += 1;
            if work_error != 0 {
                return finish_filter(c, room, capacity, calls, need, work_error as i32);
            }
        }
    }
    finish_filter(c, room, capacity, calls, need, 0)
}

// GIF has packed indices and an RGB table, TIFF supplies RGBA. Icon input
// is a top-down BGRA plane and the optional bottom-up AND mask after its DIB.
fn ready(c: &mut Call, room: u64) -> i32 {
    let gif = c.operation == READY_GIF;
    let icon = c.operation == READY_ICON;
    let w = c.columns;
    let h = c.rows;
    let row = w as u64 * if gif { 1 } else { 4 };
    if w == 0 || h == 0 || row > c.pitch as u64 || c.src.touches(&c.dest)
        || gif && (!(1..=256).contains(&c.entries) || c.mode > 255)
    {
        return BAD_RECORD;
    }
    let pixels = row * h as u64;
    let entries0 = if gif { c.entries } else { 0 };
    if !c.src.has(span(row, c.pitch, h)) { return NEED_SRC; }
    if !c.palette.has(entries0 as u64 * 3) { return NEED_PALETTE; }
    if !c.dest.has(pixels + entries0 as u64 * 4) { return NEED_DEST; }
    let mask_step = ((w as u64 + 31) >> 5) * 4;
    let mut own = false;
    if icon && c.depth == 32 {
        for v in 0..h {
            let at = line(c.src.at(), c.pitch, h, c.bottom_up, v);
            for u in 0..w {
                own |= byte(at + u as u64 * 4 + 3) != 0;
            }
            if own { break; }
        }
    }
    let mask_bytes = (c.table.bytes as u64).min(mask_step * h as u64);
    if icon && !own && !c.table.has(mask_bytes) { return NEED_TABLE; }
    if room == QUERY { return 0; }
    for i in 0..entries0 {
        let p = c.palette.at() + i as u64 * 3;
        let a = if i == c.alpha { 0 } else { 255 };
        put(c.dest.at() + pixels + i as u64 * 4, argb(byte(p), byte(p + 1), byte(p + 2), a));
    }
    for v in 0..h {
        let src0 = line(c.src.at(), c.pitch, h, c.bottom_up, v);
        let dst = c.dest.at() + v as u64 * row;
        if gif || own {
            move_bytes(dst, src0, row);
            continue;
        }
        for u in 0..w {
            let value = word(src0 + u as u64 * 4);
            let out = if icon {
                let pos = (h - 1 - v) as u64 * mask_step + (u >> 3) as u64;
                let mask = optional_byte(c.table.at(), mask_bytes, pos);
                let a = if mask & (128 >> (u & 7)) == 0 { 255 } else { 0 };
                value & 0xffffff | a << 24
            } else { swap_rb(value) };
            put(dst + u as u64 * 4, out);
        }
    }
    c.width = w;
    c.height = h;
    c.to = if gif { 4 } else { 17 };
    c.count = entries0;
    c.result = pixels as u32;
    let dpi = if gif && c.mode != 0 { 6144.0 / (c.mode + 15) as f64 } else { 96.0 };
    c.max_width = dpi.to_bits() as u32;
    c.max_height = (dpi.to_bits() >> 32) as u32;
    c.max_depth = 0;
    c.requested_depth = (96.0f64.to_bits() >> 32) as u32;
    0
}

// A slot owns its colour snapshot. Only live source and lock edges retain
// objects. The bitmap pool is separate so CopyPixels can target a locked row.
record!(Arena {
    signature: u32, slots: u32, colours: u32, pool_lo: u32, pool_hi: u32, pool_bytes: u32,
});
record!(Slot {
    class: u32, references: u32, parent: u32, distance_to_root: u32,
    pixel_format: u32, wide: u32, tall: u32, left: u32, top_row: u32,
    options: u32, start_byte: u32, row_pitch: u32, color_type: u32, color_count: u32,
    has_colors: u32, dpi_x_low: u32, dpi_x_high: u32, dpi_y_low: u32, dpi_y_high: u32,
});

const SIGNATURE: u32 = 0x57494301;
const WRONG_STATE: i32 = 0x88982f04u32 as i32;
const NOT_READY: i32 = 0x88982f0cu32 as i32;
const LOCKED: i32 = 0x88982f0du32 as i32;
const NO_PALETTE: i32 = 0x88982f45u32 as i32;
const BAD_FORMAT: i32 = 0x88982f80u32 as i32;
const SHORT_BUFFER: i32 = 0x88982f8cu32 as i32;
const COMMAND: u64 = size_of::<Call>() as u64;

fn slot_size(colors: u32) -> u64 { size_of::<Slot>() as u64 + colors as u64 * 4 }

fn arena_fits(c: &Call, slots0: u32, colors: u32) -> bool {
    slots0 != 0 && slot_size(colors) <= u32::MAX as u64
        && c.table.has(size_of::<Arena>() as u64 + slots0 as u64 * slot_size(colors))
}

fn arena(c: &Call) -> &Arena { unsafe { &*(c.table.at() as *const Arena) } }

fn slot_at(c: &Call, id: u32) -> u64 {
    c.table.at() + size_of::<Arena>() as u64 + (id - 1) as u64 * slot_size(arena(c).colours)
}

fn slot(c: &Call, id: u32) -> &Slot {
    unsafe { &*(slot_at(c, id) as *const Slot) }
}

fn edit_slot(c: &mut Call, id: u32) -> &mut Slot {
    unsafe { &mut *(slot_at(c, id) as *mut Slot) }
}

fn colors_at(c: &Call, id: u32) -> u64 { slot_at(c, id) + size_of::<Slot>() as u64 }

fn known(c: &Call, id: u32) -> bool { id != 0 && id <= arena(c).slots }

fn available(c: &Call, id: u32) -> bool {
    known(c, id) && slot(c, id).references != 0
}

fn root_class(class0: u32) -> bool { matches!(class0, WIC_SOURCE | WIC_FRAME) }

fn source_class(class0: u32) -> bool { (WIC_SOURCE..=WIC_ROTATOR).contains(&class0) }

fn holds(c: &Call, id: u32) -> u32 {
    let mut count0 = 0;
    for i in 1..=arena(c).slots {
        if slot(c, i).parent == id { count0 += 1; }
    }
    count0
}

fn pool_end(s: &Slot) -> u64 {
    let active = if s.options == 0 { s.row_pitch as u64 }
        else { packed_bytes(s.wide, bits(s.pixel_format)) };
    s.start_byte as u64 + span(active, s.row_pitch, s.tall)
}

fn pool_conflict(c: &Call, before: u32, pos: u64, end: u64) -> bool {
    for i in 1..before {
        let p = slot(c, i);
        if root_class(p.class) && pos < pool_end(p) && (p.start_byte as u64) < end {
            return true;
        }
    }
    false
}

fn lock_conflict(c: &Call, before: u32, id: u32, flags: u32) -> bool {
    for i in 1..before {
        let s = slot(c, i);
        if s.class == WIC_BITMAP_LOCK && s.parent == id && (s.options | flags) & 2 != 0 {
            return true;
        }
    }
    false
}

fn valid_slot(c: &Call, id: u32) -> bool {
    let s = slot(c, id);
    let kind0 = s.class;
    if kind0 == 0 {
        return s.references == 0 && s.parent == 0 && s.has_colors == 0 && s.color_count == 0;
    }
    if kind0 > WIC_BITMAP_LOCK || s.color_count > arena(c).colours || s.has_colors > 1
        || s.has_colors == 0 && s.color_count != 0
        || s.references > u32::MAX - arena(c).slots
        || s.references == 0 && holds(c, id) == 0
    {
        return false;
    }
    if s.parent == 0 {
        if s.distance_to_root != 0 { return false; }
        if kind0 == WIC_PALETTE { return s.has_colors == 1; }
        if root_class(kind0) {
            return s.options <= 1 && s.wide != 0 && s.tall != 0 && bits(s.pixel_format) != 0
                && packed_bytes(s.wide, bits(s.pixel_format)) <= s.row_pitch as u64
                && pool_end(s) <= c.src.bytes as u64
                && !pool_conflict(c, id, s.start_byte as u64, pool_end(s));
        }
        return kind0 != WIC_BITMAP_LOCK && s.pixel_format == 0 && s.has_colors == 0;
    }
    if !known(c, s.parent) || s.distance_to_root == 0 || s.distance_to_root >= arena(c).slots {
        return false;
    }
    let p = slot(c, s.parent);
    if !source_class(p.class) || bits(p.pixel_format) == 0
        || p.distance_to_root != s.distance_to_root - 1
    {
        return false;
    }
    if kind0 != WIC_CONVERTER && s.has_colors != 0 { return false; }
    let same = p.pixel_format == s.pixel_format;
    match kind0 {
        WIC_CONVERTER => conversion(p.pixel_format, s.pixel_format) == 0
            && s.wide == p.wide && s.tall == p.tall
            && s.has_colors == indexed(s.pixel_format) as u32,
        WIC_SCALER => same && s.wide != 0 && s.tall != 0 && p.wide != 0 && p.tall != 0,
        WIC_CLIPPER | WIC_BITMAP_LOCK => same && inside(s.left, s.wide, p.wide)
            && inside(s.top_row, s.tall, p.tall)
            && (kind0 != WIC_BITMAP_LOCK || p.class == WIC_SOURCE && s.options & 3 != 0
                && s.wide != 0 && s.tall != 0 && !lock_conflict(c, id, s.parent, s.options)),
        WIC_ROTATOR => same && s.options & !0x1b == 0
            && if s.options & 1 == 0 { s.wide == p.wide && s.tall == p.tall }
                else { s.wide == p.tall && s.tall == p.wide },
        _ => false,
    }
}

fn wic(c: &mut Call, room: u64, capacity: u32) -> i32 {
    let frame = c.operation == WIC_NEW && c.kind == WIC_FRAME;
    if c.table.at() & 3 != 0 || c.src.touches(&c.palette) && !frame
        || c.src.touches(&c.dest) && c.operation != WIC_COPY_PIXELS
    {
        return BAD_RECORD;
    }
    if !c.table.has(size_of::<Arena>() as u64) { return NEED_TABLE; }
    if c.operation == WIC_OPEN {
        if arena(c).signature != 0 || c.levels == 0 { return BAD_RECORD; }
        if !arena_fits(c, c.levels, c.entries) { return NEED_TABLE; }
        if room != QUERY {
            clear(c.table.at(), size_of::<Arena>() as u64 + c.levels as u64 * slot_size(c.entries));
            let a = unsafe { &mut *(c.table.at() as *mut Arena) };
            a.signature = SIGNATURE;
            a.slots = c.levels;
            a.colours = c.entries;
            a.pool_lo = c.src.lo;
            a.pool_hi = c.src.hi;
            a.pool_bytes = c.src.bytes;
        }
        return 0;
    }
    let a = arena(c);
    if a.signature != SIGNATURE || a.pool_lo != c.src.lo || a.pool_hi != c.src.hi
        || a.pool_bytes != c.src.bytes || a.slots == 0
    {
        return BAD_RECORD;
    }
    if !arena_fits(c, a.slots, a.colours) { return NEED_TABLE; }
    for i in 1..=a.slots {
        if !valid_slot(c, i) { return BAD_RECORD; }
    }
    let id = c.key;
    if !known(c, id) { return INVALID; }
    if c.operation == WIC_CONVERT_SOURCE { return convert_source(c, room, capacity); }
    let kind0 = slot(c, id).class;
    if matches!(c.operation, WIC_NEW | WIC_CLONE) {
        if kind0 != 0 { return WRONG_STATE; }
        return new_object(c, room, capacity);
    }
    if !available(c, id) { return WRONG_STATE; }
    let other = c.level;
    match c.operation {
        WIC_ADDREF | WIC_RELEASE => reference(c, room),
        WIC_INIT => init_transform(c, room, capacity),
        WIC_DESCRIBE => describe_source(c, room),
        WIC_COPY_PIXELS | WIC_COPY_PALETTE => copy_source(c, room, capacity),
        WIC_LOCK if kind0 == WIC_SOURCE => lock_bitmap(c, room),
        WIC_SET_RESOLUTION if kind0 == WIC_SOURCE => {
            if room != QUERY { set_dpi(c, id); }
            0
        }
        WIC_SET_PALETTE if kind0 == WIC_SOURCE => set_palette(c, id, other, false, room),
        _ if kind0 == WIC_PALETTE => palette_method(c, room, capacity),
        _ => INVALID,
    }
}

fn reference(c: &mut Call, room: u64) -> i32 {
    let mut id = c.key;
    let refs = slot(c, id).references;
    let add = c.operation == WIC_ADDREF;
    if add && refs == u32::MAX - arena(c).slots { return BAD_RECORD; }
    if room == QUERY { return 0; }
    let external = if add { refs + 1 } else { refs - 1 };
    edit_slot(c, id).references = external;
    c.result = external + holds(c, id);
    while id != 0 && slot(c, id).references == 0 && holds(c, id) == 0 {
        let next = slot(c, id).parent;
        clear(slot_at(c, id), size_of::<Slot>() as u64);
        id = next;
    }
    0
}

fn set_dpi(c: &mut Call, id: u32) {
    let xl = c.max_width;
    let xh = c.max_height;
    let yl = c.max_depth;
    let yh = c.requested_depth;
    let s = edit_slot(c, id);
    s.dpi_x_low = xl;
    s.dpi_x_high = xh;
    s.dpi_y_low = yl;
    s.dpi_y_high = yh;
}

fn source_status(c: &Call, id: u32, direct: bool) -> i32 {
    if !available(c, id) { return INVALID; }
    let s = slot(c, id);
    if !source_class(s.class) { return INVALID; }
    if s.pixel_format != 0 { return 0; }
    if direct && s.class == WIC_CONVERTER { WRONG_STATE } else { NOT_READY }
}

fn give_dpi(c: &mut Call, mut id: u32) {
    let mut swap = false;
    while slot(c, id).parent != 0 {
        let s = slot(c, id);
        swap ^= s.class == WIC_ROTATOR && s.options & 1 != 0;
        id = s.parent;
    }
    let s = slot(c, id);
    let xl = s.dpi_x_low;
    let xh = s.dpi_x_high;
    let yl = s.dpi_y_low;
    let yh = s.dpi_y_high;
    c.max_width = if swap { yl } else { xl };
    c.max_height = if swap { yh } else { xh };
    c.max_depth = if swap { xl } else { yl };
    c.requested_depth = if swap { xh } else { yh };
}

fn describe_source(c: &mut Call, room: u64) -> i32 {
    let id = c.key;
    let s = slot(c, id);
    let lock = s.class == WIC_BITMAP_LOCK;
    if !lock {
        let status = source_status(c, id, true);
        if status != 0 { return status; }
    }
    if room == QUERY { return 0; }
    let w = s.wide;
    let h = s.tall;
    let f = s.pixel_format;
    if lock {
        let p = slot(c, s.parent);
        let bit = s.left as u64 * bits(f) as u64;
        let first = c.src.at() + p.start_byte as u64 + s.top_row as u64 * p.row_pitch as u64;
        let address = first + bit / 8;
        let length = ((bit & 7) + w as u64 * bits(f) as u64 + 7) / 8;
        let step = p.row_pitch;
        c.stride = step;
        c.size = span(length, step, h) as u32;
        c.offset = address as u32;
        c.stored = (address >> 32) as u32;
    } else {
        give_dpi(c, id);
    }
    c.width = w;
    c.height = h;
    c.from = f;
    0
}

fn link(c: &mut Call, id: u32, parent0: u32, kind0: u32, w: u32, h: u32, f: u32) {
    let depth0 = slot(c, parent0).distance_to_root + 1;
    let x0 = c.x;
    let y0 = c.y;
    let mode0 = c.mode;
    let s = edit_slot(c, id);
    s.class = kind0;
    s.parent = parent0;
    s.distance_to_root = depth0;
    s.wide = w;
    s.tall = h;
    s.pixel_format = f;
    if kind0 == WIC_BITMAP_LOCK || kind0 == WIC_CLIPPER {
        s.left = x0;
        s.top_row = y0;
    }
    s.options = if kind0 == WIC_ROTATOR { mode0 & 0x1b } else { mode0 };
}

fn lock_bitmap(c: &mut Call, room: u64) -> i32 {
    let p = slot(c, c.key);
    let id = c.level;
    if !known(c, id) || c.mode & 3 == 0 || c.width == 0 || c.height == 0
        || !inside(c.x, c.width, p.wide) || !inside(c.y, c.height, p.tall)
    {
        return INVALID;
    }
    let f = p.pixel_format;
    let end = p.start_byte as u64 + span(packed_bytes(c.x + c.width, bits(f)),
        p.row_pitch, c.y + c.height);
    if lock_conflict(c, arena(c).slots + 1, c.key, c.mode) { return LOCKED; }
    if slot(c, id).class != 0 { return WRONG_STATE; }
    if c.adjusted != 0 { return NO_MEMORY; }
    if !c.src.has(end) { return NEED_SRC; }
    if room != QUERY {
        let parent0 = c.key;
        let w = c.width;
        let h = c.height;
        link(c, id, parent0, WIC_BITMAP_LOCK, w, h, f);
        edit_slot(c, id).references = 1;
    }
    0
}

fn assign_colors(c: &mut Call, id: u32, at: u64, n: u32, t: u32) {
    if at != 0 { move_bytes(colors_at(c, id), at, n as u64 * 4); }
    let s = edit_slot(c, id);
    s.has_colors = 1;
    s.color_count = n;
    s.color_type = t;
}

fn set_palette(c: &mut Call, id: u32, other: u32, typed: bool, room: u64) -> i32 {
    if !available(c, other) || slot(c, other).class != WIC_PALETTE { return INVALID; }
    if room != QUERY {
        let n = slot(c, other).color_count;
        let t = if typed { slot(c, other).color_type } else { 0 };
        let at = colors_at(c, other);
        assign_colors(c, id, at, n, t);
    }
    0
}

fn fixed(c: &mut Call, id: u32, limit: u32, transparent: bool, room: u64) -> i32 {
    let t = c.mode;
    let n = predefined(t, transparent as u32, 0);
    if n == 0 || n > limit { return INVALID; }
    if n > arena(c).colours { return NEED_TABLE; }
    if room != QUERY {
        predefined(t, transparent as u32, colors_at(c, id));
        assign_colors(c, id, 0, n, t);
    }
    0
}

fn palette_method(c: &mut Call, room: u64, capacity: u32) -> i32 {
    let id = c.key;
    let other = c.level;
    let n = slot(c, id).color_count;
    let t = slot(c, id).color_type;
    match c.operation {
        WIC_PALETTE_INFO => {
            if room != QUERY {
                c.result = palette_flags(colors_at(c, id), n, t);
                c.mode = t;
                c.count = n;
            }
        }
        WIC_GET_COLORS => {
            let given = c.count.min(n);
            if c.dest.at() == 0 { return INVALID; }
            if !c.dest.has(given as u64 * 4) { return NEED_DEST; }
            if room != QUERY {
                move_bytes(c.dest.at(), colors_at(c, id), given as u64 * 4);
                c.result = given;
            }
        }
        WIC_CUSTOM | WIC_FOREIGN => {
            let foreign = c.operation == WIC_FOREIGN;
            let len = if foreign { c.entries.min(256).min(c.count) } else { c.entries };
            if c.palette.at() == 0 && len != 0 { return INVALID; }
            if !c.palette.has(len as u64 * 4) { return NEED_PALETTE; }
            if len > arena(c).colours { return NEED_TABLE; }
            if room != QUERY {
                let at = c.palette.at();
                let kind0 = if foreign { c.mode } else { 0 };
                assign_colors(c, id, at, len, kind0);
            }
        }
        WIC_FROM_BITMAP => {
            if !(2..=256).contains(&c.count) { return INVALID; }
            let status = source_status(c, other, false);
            if status != 0 { return status; }
            let n = c.count;
            let transparent = c.alpha != 0;
            return make_median(c, id, other, n, transparent, room, capacity);
        }
        WIC_FROM_PALETTE => return set_palette(c, id, other, true, room),
        WIC_FIXED => {
            let transparent = c.alpha != 0;
            return fixed(c, id, 256, transparent, room);
        }
        _ => return INVALID,
    }
    0
}

fn convert_source(c: &mut Call, room: u64, capacity: u32) -> i32 {
    let other = c.level;
    let status = source_status(c, other, false);
    if status != 0 { return status; }
    if slot(c, other).pixel_format == c.to {
        if slot(c, other).references == u32::MAX - arena(c).slots { return BAD_RECORD; }
        if room != QUERY {
            edit_slot(c, other).references += 1;
            c.result = other;
        }
        return 0;
    }
    if slot(c, c.key).class != 0 { return WRONG_STATE; }
    let hr = init_transform(c, room, capacity);
    if hr == 0 && room != QUERY {
        let id = c.key;
        edit_slot(c, id).references = 1;
        c.result = id;
    }
    hr
}

fn init_transform(c: &mut Call, room: u64, capacity: u32) -> i32 {
    let id = c.key;
    let other = c.level;
    let automatic = c.operation == WIC_CONVERT_SOURCE;
    let kind0 = if automatic { WIC_CONVERTER } else { slot(c, id).class };
    if !(WIC_CONVERTER..=WIC_ROTATOR).contains(&kind0) { return INVALID; }
    if slot(c, id).parent != 0 { return WRONG_STATE; }
    if kind0 == WIC_SCALER && (c.width == 0 || c.height == 0) { return INVALID; }
    let status = source_status(c, other, false);
    if status != 0 { return status; }
    let p = slot(c, other);
    let mut w = p.wide;
    let mut h = p.tall;
    let mut f = p.pixel_format;
    if kind0 == WIC_CONVERTER {
        let hr = conversion(f, c.to);
        if hr != 0 { return hr; }
        f = c.to;
        if indexed(f) {
            let max = 1 << bits(f);
            let pal = if automatic { 0 } else { c.face };
            let status = if pal != 0 {
                set_palette(c, id, pal, false, room)
            } else if automatic || c.mode == 1 {
                make_median(c, id, other, max, false, room, capacity)
            } else {
                fixed(c, id, max, false, room)
            };
            if status != 0 { return status; }
        }
    } else if kind0 == WIC_ROTATOR {
        if c.mode & 1 != 0 { (w, h) = (h, w); }
    } else {
        if kind0 == WIC_CLIPPER && (!inside(c.x, c.width, w) || !inside(c.y, c.height, h)) {
            return INVALID;
        }
        if kind0 == WIC_SCALER && (w == 0 || h == 0) { return UNSUPPORTED; }
        w = c.width;
        h = c.height;
    }
    if room != QUERY { link(c, id, other, kind0, w, h, f); }
    0
}

// CopyPalette on a non-indexed converter forwards to the source object.
// A transform asking for a source palette sees only the source's own table.
fn source_colors(c: &Call, mut id: u32, mut forward: bool) -> u32 {
    loop {
        let s = slot(c, id);
        if s.has_colors != 0 { return id; }
        if s.parent == 0 || s.class == WIC_CONVERTER && !forward { return 0; }
        forward &= s.class == WIC_CONVERTER;
        id = s.parent;
    }
}

fn copy_source(c: &mut Call, room: u64, capacity: u32) -> i32 {
    let id = c.key;
    if c.operation == WIC_COPY_PALETTE && c.level == 0 && slot(c, id).class != WIC_CONVERTER {
        return INVALID;
    }
    let status = source_status(c, id, true);
    if status != 0 { return status; }
    if c.operation == WIC_COPY_PALETTE {
        let other = c.level;
        if !available(c, other) || slot(c, other).class != WIC_PALETTE { return INVALID; }
        let source = source_colors(c, id, true);
        if source == 0 { return NO_PALETTE; }
        if room != QUERY {
            let n = slot(c, source).color_count;
            let at = colors_at(c, source);
            assign_colors(c, other, at, n, 0);
        }
        return 0;
    }
    let s = slot(c, id);
    let row = packed_bytes(c.width, bits(s.pixel_format));
    if c.dest.at() == 0 || !inside(c.x, c.width, s.wide) || !inside(c.y, c.height, s.tall)
        || row > c.stride as u64 || span(row, c.stride, c.height) > c.size as u64
    {
        return INVALID;
    }
    if c.width == 0 || c.height == 0 { return 0; }
    if !c.dest.has(span(row, c.stride, c.height)) { return NEED_DEST; }
    if c.src.touches(&c.dest) {
        let length = span(row, c.stride, c.height);
        if overlaps(c.dest.at(), length, c.src.at() + c.src.present as u64,
            (c.src.bytes - c.src.present) as u64)
        {
            return NEED_SRC;
        }
        for i in 1..=arena(c).slots {
            let frame = slot(c, i);
            if frame.class == WIC_FRAME {
                let at = frame.start_byte as u64;
                if overlaps(c.dest.at(), length, c.src.at() + at, pool_end(frame) - at) {
                    return BAD_RECORD;
                }
            }
        }
    }
    render(c, id, c.x, c.y, c.width, c.height, c.dest.at(), c.stride, room, capacity)
}

fn new_object(c: &mut Call, room: u64, capacity: u32) -> i32 {
    let id = c.key;
    let clone = c.operation == WIC_CLONE;
    let kind0 = if clone { WIC_SOURCE } else { c.kind };
    if !(WIC_PALETTE..=WIC_ROTATOR).contains(&kind0) { return INVALID; }
    if !root_class(kind0) {
        if room != QUERY {
            clear(slot_at(c, id), size_of::<Slot>() as u64);
            let s = edit_slot(c, id);
            s.class = kind0;
            s.references = 1;
            s.has_colors = (kind0 == WIC_PALETTE) as u32;
        }
        return 0;
    }
    let frame = kind0 == WIC_FRAME;
    let mapped = frame || !clone && c.mode == 2;
    let memory = !frame && !clone && c.mode == 1;
    let other = c.level;
    let mut w = c.width;
    let mut h = c.height;
    let mut f = c.from;
    if clone {
        let hr = source_status(c, other, false);
        if hr != 0 { return hr; }
        let p = slot(c, other);
        w = w.min(p.wide.saturating_sub(c.x));
        h = h.min(p.tall.saturating_sub(c.y));
        f = p.pixel_format;
    } else if !frame && c.mode > 2 { return INVALID; }
    if w == 0 || h == 0 || memory && c.palette.at() == 0 { return INVALID; }
    if bits(f) == 0 { return BAD_FORMAT; }
    let row = packed_bytes(w, bits(f));
    let step = if mapped { c.pitch as u64 } else { (row + 3) & !3 };
    if step < row || memory && (c.pitch as u64) < row { return INVALID; }
    if step > u32::MAX as u64 { return UNSUPPORTED; }
    if memory {
        if c.pitch as u64 * h as u64 > c.size as u64 { return SHORT_BUFFER; }
        if !c.palette.has(span(row, c.pitch, h)) { return NEED_PALETTE; }
    }
    if frame {
        if c.entries > arena(c).colours { return NEED_TABLE; }
        if !c.palette.has(c.entries as u64 * 4) { return NEED_PALETTE; }
    }
    let len = if mapped { span(row, c.pitch, h) } else { step * h as u64 };
    let pos = c.offset as u64;
    if pos + len > c.src.bytes as u64 || !mapped && !c.src.has(pos + len) { return NEED_SRC; }
    if pool_conflict(c, arena(c).slots + 1, pos, pos + len) { return BAD_RECORD; }
    let at = c.src.at() + pos;
    if frame && overlaps(at, len, c.palette.at(), c.palette.bytes as u64) {
        return BAD_RECORD;
    }
    if clone {
        let status = render(c, other, c.x, c.y, w, h, at, step as u32, room, capacity);
        if status != 0 { return status; }
    }
    if room == QUERY { return 0; }
    if !mapped {
        for v in 0..h {
            let dst = at + v as u64 * step;
            if memory { move_bytes(dst, c.palette.at() + v as u64 * c.pitch as u64, row); }
            if memory || clone { clear(dst + row, step - row); } else { clear(dst, step); }
        }
    }
    clear(slot_at(c, id), size_of::<Slot>() as u64);
    let start = c.offset;
    let s = edit_slot(c, id);
    s.class = kind0;
    s.references = 1;
    s.pixel_format = f;
    s.wide = w;
    s.tall = h;
    s.row_pitch = step as u32;
    s.start_byte = start;
    s.options = mapped as u32;
    if clone {
        give_dpi(c, other);
        let source = source_colors(c, other, false);
        if source != 0 {
            let n = slot(c, source).color_count;
            let src0 = colors_at(c, source);
            assign_colors(c, id, src0, n, 0);
        }
    } else if frame && c.palette.at() != 0 {
        let src0 = c.palette.at();
        let n = c.entries;
        assign_colors(c, id, src0, n, 0);
    }
    if frame || clone { set_dpi(c, id); }
    0
}

fn bind_span(b: &mut Binding, at: u64, n: u64) {
    b.lo = at as u32;
    b.hi = (at >> 32) as u32;
    b.bytes = n as u32;
    b.present = n as u32;
}

// Walk towards the bitmap with the requested rectangle. Only a scaler or
// rotator pulls the entire input. Conversion and clipping preserve the crop.
// On the second walk leave commands for the forward pass in caller scratch.
fn plan_rows(c: &Call, mut id: u32, mut x0: u32, mut y0: u32, mut w: u32, mut h: u32,
             room: u64, planes: u64, stride0: u64) -> i32 {
    let mut largest = 0;
    loop {
        let s = slot(c, id);
        let stage = s.distance_to_root as u64;
        let f = s.pixel_format;
        let row = packed_bytes(w, bits(f));
        let len = product(row, h);
        if len > LIMIT { return UNSUPPORTED; }
        largest = largest.max(len);
        let root = s.parent == 0;
        let geometry = matches!(s.class, WIC_SCALER | WIC_ROTATOR);
        let input = if root { id } else { s.parent };
        let p = slot(c, input);
        if root {
            if s.class == WIC_FRAME && (c.usage as i32) < 0 { return c.usage as i32; }
            let last = span(packed_bytes(x0 + w, bits(f)), s.row_pitch, y0 + h);
            if !c.src.has(s.start_byte as u64 + last) { return NEED_SRC; }
        }
        if room != QUERY {
            let at = room + stage * COMMAND;
            clear(at, COMMAND);
            let pass = unsafe { &mut *(at as *mut Call) };
            pass.operation = if s.class == WIC_ROTATOR { WIC_FLIP }
                else if s.class == WIC_SCALER { WIC_SCALE } else { WIC_CONVERT };
            pass.from = p.pixel_format;
            pass.to = f;
            pass.mode = s.options;
            pass.width = w;
            pass.height = h;
            pass.scaled_width = s.wide;
            pass.scaled_height = s.tall;
            if root || geometry {
                pass.x = x0;
                pass.y = y0;
            }
            pass.columns = if root || geometry { p.wide } else { w };
            pass.rows = if root || geometry { p.tall } else { h };
            if root {
                pass.pitch = s.row_pitch;
                bind_span(&mut pass.src, c.src.at() + s.start_byte as u64,
                    (c.src.present - s.start_byte) as u64);
            } else {
                pass.pitch = packed_bytes(pass.columns, bits(pass.from)) as u32;
                bind_span(&mut pass.src, planes + (1 - (stage & 1)) * stride0, stride0);
            }
            if indexed(pass.from) && pass.from != f {
                let pal = source_colors(c, input, false);
                if pal != 0 {
                    pass.entries = slot(c, pal).color_count;
                    bind_span(&mut pass.palette, colors_at(c, pal), pass.entries as u64 * 4);
                }
            }
            if indexed(f) && pass.from != f {
                pass.count = s.color_count;
                bind_span(&mut pass.table, colors_at(c, id), pass.count as u64 * 4);
            }
            pass.stride = row as u32;
            pass.size = len as u32;
            bind_span(&mut pass.dest, planes + (stage & 1) * stride0, len);
        }
        if root { return largest as i32; }
        if geometry {
            x0 = 0;
            y0 = 0;
            w = p.wide;
            h = p.tall;
        } else if s.class == WIC_CLIPPER {
            x0 += s.left;
            y0 += s.top_row;
        }
        id = input;
    }
}

fn render(c: &Call, id: u32, x0: u32, y0: u32, w: u32, h: u32, dst: u64, step: u32,
          room: u64, capacity: u32) -> i32 {
    let size0 = plan_rows(c, id, x0, y0, w, h, QUERY, 0, 0);
    if size0 < 0 { return size0; }
    let stride0 = size0 as u64;
    let s = slot(c, id);
    let count0 = s.distance_to_root as u64 + 1;
    let records = count0 * COMMAND;
    let need = records + stride0 * count0.min(2);
    let status = space(need, room, capacity);
    if room == QUERY || status != 0 { return status; }
    let planes = room + records;
    plan_rows(c, id, x0, y0, w, h, room, planes, stride0);
    for i in 0..count0 {
        let pass = unsafe { &*((room + i * COMMAND) as *const Call) };
        let hr = transform(pass, 1, 0);
        if hr != 0 { return hr; }
    }
    let source = planes + ((count0 - 1) & 1) * stride0;
    let row = packed_bytes(w, bits(s.pixel_format));
    for v in 0..h {
        move_bytes(dst + v as u64 * step as u64, source + v as u64 * row, row);
    }
    0
}

fn make_median(c: &mut Call, id: u32, other: u32, n: u32, transparent: bool,
               room: u64, capacity: u32) -> i32 {
    let p = slot(c, other);
    let w = p.wide;
    let h = p.tall;
    let f = p.pixel_format;
    if !codec(f) { return BAD_FORMAT; }
    if n > arena(c).colours { return NEED_TABLE; }
    if w == 0 || h == 0 {
        if room != QUERY {
            if transparent { put(colors_at(c, id), 0); }
            assign_colors(c, id, 0, transparent as u32, 0);
        }
        return 0;
    }
    let row = packed_bytes(w, bits(f));
    let bytes0 = product(row, h);
    let pixels = w as u64 * h as u64;
    if bytes0 > LIMIT || pixels > LIMIT / 8 { return UNSUPPORTED; }
    let drawing = render(c, other, 0, 0, w, h, 0, row as u32, QUERY, 0);
    if drawing < 0 { return drawing; }
    let offset0 = (bytes0 + 3) & !3;
    let sorting = COMMAND + 1024 + BOX * n as u64 + pixels * 8;
    let need = offset0 + sorting.max(drawing as u64);
    let status = space(need, room, capacity);
    if room == QUERY || status != 0 { return status; }
    let temp = room + offset0;
    let left = capacity - offset0 as u32;
    let hr = render(c, other, 0, 0, w, h, room, row as u32, temp, left);
    if hr != 0 { return hr; }
    clear(temp, COMMAND);
    let job = unsafe { &mut *(temp as *mut Call) };
    job.operation = MEDIAN;
    job.columns = w;
    job.rows = h;
    job.pitch = row as u32;
    job.from = f;
    job.count = n;
    job.alpha = if transparent { 2 } else { 0 };
    bind_span(&mut job.src, room, bytes0);
    let pal = source_colors(c, other, false);
    if pal != 0 {
        job.entries = slot(c, pal).color_count;
        bind_span(&mut job.palette, colors_at(c, pal), job.entries as u64 * 4);
    }
    bind_span(&mut job.dest, colors_at(c, id), n as u64 * 4);
    let hr = median(job, temp + COMMAND, left - COMMAND as u32);
    if hr == 0 { assign_colors(c, id, 0, job.result, 0); }
    hr
}
