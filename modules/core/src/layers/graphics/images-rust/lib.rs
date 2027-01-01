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
            let width0 = bits(f) / if padded { 4 } else { n };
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
        exp = 1.0 + r * exp / i as f64;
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
        let row = line(c.src.at(), c.pitch, c.rows, c.bottom_up, v);
        let wy = bottom.min(v as f64 + 1.0) - top.max(v as f64);
        let mut u = left as u32;
        while u < c.columns && (u as f64) < right {
            let w = wy * (right.min(u as f64 + 1.0) - left.max(u as f64));
            let opacity = sample(c, row, u, 3);
            r += sample(c, row, u, 2) * w * opacity;
            g += sample(c, row, u, 1) * w * opacity;
            b += sample(c, row, u, 0) * w * opacity;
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

fn inside(first: u32, extent: u32, bound: u32) -> bool {
    first <= bound && extent <= bound - first
}

fn source_check(c: &Call) -> i32 {
    if c.columns == 0 || c.rows == 0 || (c.pitch as u64) < packed_bytes(c.columns, bits(c.from)) {
        return BAD_RECORD;
    }
    let crop = matches!(c.operation, WIC_CONVERT | PREMULTIPLY);
    let last = if !crop { c.rows } else if c.bottom_up == 0 { c.y + c.height }
        else { c.rows - c.y };
    let end = if crop { c.x + c.width } else { c.columns };
    if !c.src.has(span(packed_bytes(end, bits(c.from)), c.pitch, last)) {
        return NEED_SRC;
    }
    if c.entries > 256 || c.count > 256 { return BAD_RECORD; }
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
    let turns = if rotate { c.mode & 3 } else { 0 };
    let swap = turns & 1 != 0;
    if c.operation == PREMULTIPLY && (f != 17 || to0 != 17)
        || (rotate || scale) && f != to0 || rotate && c.mode & !27 != 0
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
    let status = source_check(c);
    if status != 0 { return status; }
    if !c.dest.has(span(active, c.stride, c.height)) { return NEED_DEST; }
    let staged = c.src.touches(&c.dest);
    let needed = if staged { active * c.height as u64 } else { 0 };
    let status = space(needed, room, capacity);
    if status != 0 || room == QUERY { return status; }

    let reverse_x = rotate && ((c.mode & 8 != 0) != matches!(turns, 1 | 2));
    let reverse_y = rotate && ((c.mode & 16 != 0) != (turns >= 2));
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
            if scale && c.mode != 0 && !indexed(f) && codec(f) {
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
        if c.entries > 256 { return BAD_RECORD; }
        if !c.palette.has(c.entries as u64 * 4) { return NEED_PALETTE; }
        if room == QUERY { return 0; }
        if c.operation == NEAREST {
            c.result = nearest(c.palette.at(), c.entries, c.key);
            return 0;
        }
        let mut grey = c.entries > 0;
        let mut black = false;
        let mut white = false;
        let mut transparent = false;
        for i in 0..c.entries {
            let v = word(c.palette.at() + i as u64 * 4);
            black |= v == 0xff000000;
            white |= v == u32::MAX;
            grey &= (v & 0xffffff) == (v & 255) * 0x10101;
            transparent |= v >> 24 != 255;
        }
        let bw = c.mode == 2 || c.mode == 0 && c.entries == 2 && black && white;
        c.result = bw as u32 | (grey as u32) << 1 | (transparent as u32) << 2;
        return 0;
    }
    let t = c.mode;
    if !(2..=12).contains(&t) || c.alpha > 1 { return INVALID; }
    let grey = t == 2 || t >= 10;
    // t >= 2 gives both radices at least one, including the monochrome case.
    let rb = if t < 8 { t - 1 } else if t == 8 { 6 } else { 4 };
    let g = if t == 8 { 7 } else if t == 9 { 8 } else { rb };
    let r = if t == 9 { 8 } else { rb };
    let cube = r * g * rb;
    let colors = if grey { if t == 2 { 2 } else { 1 << (2 << (t - 10)) } }
        else { cube + if t >= 8 { 0 } else if t & 1 == 0 { 1 } else { 8 } };
    let len = (colors + if grey { 0 } else { c.alpha }).min(256);
    if c.count != 0 && len > c.count { return INVALID; }
    if !c.dest.has(4 * len as u64) { return NEED_DEST; }
    if room != QUERY {
        for i in 0..len {
            let v = if grey {
                0xff000000 | expand(i, colors - 1) * 0x10101
            } else if i == colors || (i == 255 && c.alpha != 0) {
                0
            } else if i >= cube {
                0xff000000 | system_color(i - cube)
            } else {
                let upper = i / rb;
                argb(expand(upper / g, r - 1), expand(upper % g, g - 1),
                    expand(i % rb, rb - 1), 255)
            };
            put(c.dest.at() + i as u64 * 4, v);
        }
        c.result = len;
    }
    0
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

fn texel(f: u32) -> u64 {
    if compressed(f) { return if f == BC1 { 8 } else { 16 }; }
    if floating(f) { return (if f <= 113 { 2 } else { 4 }) << ((f - 111) % 3); }
    if f == 20 { return 3; }
    if f == 36 { return 8; }
    if matches!(f, 28 | 41 | 50) { return 1; }
    if matches!(f, 23..=26 | 30 | 51 | 60 | 81) { return 2; }
    4
}

fn units(f: u32, n: u32) -> u32 {
    if compressed(f) { n / 4 + (n & 3 != 0) as u32 } else { n }
}

fn dx_row(f: u32, w: u32) -> u64 { units(f, w) as u64 * texel(f) }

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

fn halve(p: u64, w: u32, h: u32, picked: bool, color_key: u32) {
    let dw = half_size(w);
    let dh = half_size(h);
    for v in 0..dh {
        for u in 0..dw {
            let mut value = 0;
            if picked {
                value = word(p + (point(v, h, dh) as u64 * w as u64 + point(u, w, dw) as u64) * 4);
            } else {
                let at = p + (v as u64 * w as u64 + u as u64) * 8;
                let right = if w > 1 { 4 } else { 0 };
                let down = if h > 1 { w as u64 * 4 } else { 0 };
                for k in 0..4 {
                    let a = at + k;
                    let sum = byte(a) + byte(a + right) + byte(a + down) + byte(a + right + down);
                    value |= ((sum + 2) >> 2) << (8 * k);
                }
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

fn dds_format(p: u64) -> u32 {
    let flags = word(p + 80);
    let bpp = word(p + 88);
    let r = word(p + 92);
    let g = word(p + 96);
    let b = word(p + 100);
    let a = word(p + 104);
    let has = flags & 1 != 0;
    if flags & 4 != 0 { return word(p + 84); }
    if flags & 64 != 0 {
        if bpp == 32 {
            if g == 0xff00 && (a == 0 || a == 0xff000000) {
                if r == 0xff0000 && b == 255 { return 22 - (has && a != 0) as u32; }
                if r == 255 && b == 0xff0000 { return 33 - (has && a != 0) as u32; }
            }
            if r == 65535 && g == 0xffff0000 && b == 0 && a == 0 { return 34; }
        }
        if bpp == 24 && r == 0xff0000 && g == 0xff00 && b == 255 && a == 0 { return 20; }
        if bpp == 16 {
            if r == 0xf800 && g == 0x7e0 && b == 31 && a == 0 { return 23; }
            if r == 0x7c00 && g == 0x3e0 && b == 31 && (a == 0 || a == 0x8000) {
                return 24 + (has && a != 0) as u32;
            }
            if r == 0xf00 && g == 0xf0 && b == 15 && (a == 0 || a == 0xf000) {
                return if has && a != 0 { 26 } else { 30 };
            }
        }
    }
    if flags & 0x80000 != 0 {
        if bpp == 16 && r == 255 && g == 0xff00 && b == 0 && a == 0 { return 60; }
        if bpp == 32 && r == 255 && g == 0xff00 && b == 0xff0000 && a == 0xff000000 {
            return 63;
        }
        if bpp == 32 && r == 65535 && g == 0xffff0000 && b == 0 && a == 0 { return 64; }
    }
    if flags & 0x20000 != 0 {
        if bpp == 8 { return 50; }
        if bpp == 16 && has { return 51; }
        if bpp == 16 && r == 65535 && g == 0 && b == 0 && a == 0 { return 81; }
    }
    if bpp == 8 && flags & 2 != 0 { return 28; }
    if bpp == 8 && flags & 32 != 0 { return 41; }
    0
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
    let flags = word(p + 8);
    let caps2 = word(p + 112);
    let mips = if flags & 0x20000 != 0 { word(p + 28).max(1) } else { 1 };
    let cube = caps2 & 0x200 != 0;
    let d = if caps2 & 0x200000 != 0 { word(p + 24).max(1) } else { 1 };
    let volume = d > 1;
    let f = dds_format(p);
    if cube && caps2 & 0xfc00 != 0xfc00 || f == 0 || f == 0x30315844
        || !volume && !supported(f) && f != 41
    {
        return INVALID_DATA;
    }
    if w == 0 || h == 0 || w.max(h).max(d) > i32::MAX as u32 || mips > 32 {
        return UNSUPPORTED;
    }
    let faces = if cube && !volume { 6 } else { 1 };
    let copy_level = c.operation == IMAGE_LEVEL;
    let t = if volume || kept(f) { f } else { 21 };
    let mut at = if f == 41 && !volume { 1152 } else { 128 };
    let mut start = 0;
    let mut retained = 0;
    if supported(f) || !volume {
        for face0 in 0..faces {
            for l in 0..mips {
                let lw = (w >> l).max(1);
                let lh = (h >> l).max(1);
                let slices = (d >> l).max(1);
                let size0 = plane(f, lw, lh);
                let total = product(size0, slices);
                if at > len || total > len - at {
                    if l == 0 || faces == 6 { return INVALID_DATA; }
                    break;
                }
                if face0 == c.face && c.level == l && c.slice < slices {
                    start = at + size0 * c.slice as u64;
                }
                if face0 == 0 { retained += 1; }
                at += total;
            }
        }
    } else if copy_level {
        return UNSUPPORTED;
    }
    if copy_level && start == 0 { return INVALID_CALL; }
    let l = if copy_level { c.level } else { 0 };
    let lw = (w >> l).max(1);
    let lh = (h >> l).max(1);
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
        c.stored = retained;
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

fn map_offset(pos: i64, bound: u64) -> u64 {
    if pos < 0 { (pos + bound as i64).max(0) as u64 } else { (pos as u64).min(bound) }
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
    if !rle && at + samples * step > len { return INVALID_DATA; }
    let info = c.operation == IMAGE_INFO;
    if !info && !c.dest.has(samples * 4) { return NEED_DEST; }
    if room == QUERY { return 0; }
    let has = desc & 15 != 0;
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
                let ix = optional_byte(p, len, pos) as i64 - first as i64;
                let bound = len.saturating_sub(table_start).min(map_len);
                let start = ix * entry as i64;
                pos = table_start + map_offset(start, bound);
                end = table_start + if ix < 0 || entry < 3 && !matches!(map_bits, 15 | 16) {
                    map_offset(start + entry as i64, bound)
                } else { bound };
            }
            let b = optional_byte(p, end, pos);
            let g = optional_byte(p, end, pos + 1);
            let color = if base == 3 {
                b * 0x10101 | 0xff000000
            } else if matches!(bits0, 15 | 16) {
                let v0 = b | g << 8;
                let a = if bits0 == 16 && v0 & 0x8000 == 0 && has { 0 } else { 255 };
                argb(expand(v0 >> 10 & 31, 31), expand(v0 >> 5 & 31, 31),
                    expand(v0 & 31, 31), a)
            } else {
                argb(optional_byte(p, end, pos + 2), g, b,
                    if bits0 == 32 { optional_byte(p, end, pos + 3) } else { 255 })
            };
            let u = (i % w as u64) as u32;
            let v = (i / w as u64) as u32;
            let dst = line(c.dest.at(), w * 4, h, (desc & 32 == 0) as u32, v);
            let dx = if desc & 16 != 0 { w - 1 - u } else { u };
            put(dst + dx as u64 * 4, color);
        }
    }
    let f = if base == 3 { 50 } else if base == 1 { 41 }
        else if n == 32 { 22 - has as u32 } else if n == 24 { 20 }
        else { 24 + (n == 16 && has) as u32 };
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
        else if color == 0 { 50 } else if color == 2 { 20 } else { 21 };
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
    publish(c, w, h, if n == 1 { 50 } else { 20 }, 1, t);
    0
}
