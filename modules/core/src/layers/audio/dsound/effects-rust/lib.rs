/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! DirectSound standard DMOs in source-frame order. One exclusive owner per voice.

#![no_std]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::f64::consts::{LN_10, LN_2, PI};
use core::mem::size_of;
use core::ptr::{copy_nonoverlapping, read_unaligned, write_bytes, write_unaligned};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

macro_rules! numbers {
    ($($name:ident: $kind:ty = $value:expr),* $(,)?) => {
        $(const $name: $kind = $value;)*
        mod exported {
            $(
                #[allow(non_snake_case)]
                #[no_mangle]
                pub extern "C" fn $name() -> i32 { super::$name as i32 }
            )*
        }
    };
}

numbers! {
    VERSION: u32 = 1, ADDRESS_BYTES: u32 = size_of::<usize>() as u32,
    BAD_STATE: i32 = -1, NEED_STATE: i32 = -2, BAD_RANGE: i32 = -3,
    NEED_FIRST: i32 = -4, NEED_SECOND: i32 = -5, UNSUPPORTED: i32 = -6, NEED_THIRD: i32 = -7,
    INVALID: i32 = 0x80070057u32 as i32, POINTER: i32 = 0x80004003u32 as i32,
    STREAM: i32 = 0x80040201u32 as i32, NOT_SET: i32 = 0x80040203u32 as i32,
    REJECTED: i32 = 0x80040205u32 as i32, NOT_IMPL: i32 = 0x80004001u32 as i32,
    GARGLE: u32 = 1, CHORUS: u32 = 2, FLANGER: u32 = 3, ECHO: u32 = 4,
    DISTORTION: u32 = 5, COMPRESSOR: u32 = 6, PARAM_EQ: u32 = 7,
    I3DL2: u32 = 8, WAVES: u32 = 9,
    PLAY: u32 = 1, PAUSE: u32 = 2, SEEK: u32 = 3, RESET: u32 = 4, DISCONTINUITY: u32 = 5,
    TAIL: u32 = 1, FLOAT_OUT: u32 = 2,
    HEADER: usize = 48, RATE: usize = 12, FORMAT: usize = 16, FRAMES: usize = 20,
    COUNT: usize = 24, CURSOR: usize = 28, PLAYING: usize = 32, LOOPING: usize = 36,
    KIND: usize = 0, STRIDE: usize = 4, INPUT: usize = 8, OUTPUT: usize = 16,
    PRESET: usize = 24, QUALITY: usize = 28, BYPASS: usize = 32, PARAMS: usize = 40,
    HISTORY: usize = 88, PHASE: usize = 96, COEFF: usize = 104, CHANNEL: usize = 296,
}

// A channel holds filter memories then its own circular lines. COEFF holds 24 doubles.
const LINE: usize = 48;
const MAGIC: u32 = 0x46584e00 | VERSION;

#[inline]
fn address(lo: u32, hi: u32) -> u64 {
    (hi as u64) << 32 | lo as u64
}

#[inline]
fn valid(at: u64, bytes: u32) -> bool {
    let end = (wasm::memory_size::<0>() as u64) << 16;
    at > 0 && at as usize as u64 == at && at <= end && bytes as u64 <= end - at
}

#[inline]
fn overlap(a: u64, n: u32, b: u64, m: u32) -> bool {
    n != 0 && m != 0 && a < b + m as u64 && b < a + n as u64
}

fn span(word: u32, bytes: u32, at: u64, grant: u32, need: u32, short: i32) -> i32 {
    if !valid(at, grant) || overlap(word as u64 * 4, bytes, at, grant) {
        BAD_RANGE
    } else if grant < need {
        short
    } else {
        0
    }
}

#[inline]
unsafe fn get(at: usize) -> u32 {
    read_unaligned(at as *const u32)
}

#[inline]
unsafe fn put(at: usize, value: u32) {
    write_unaligned(at as *mut u32, value);
}

#[inline]
unsafe fn float(at: usize) -> f64 {
    f32::from_bits(get(at)) as f64
}

#[inline]
unsafe fn save(at: usize, x: f64) {
    write_unaligned(at as *mut f64, x);
}

#[inline]
unsafe fn load(at: usize) -> f64 {
    read_unaligned(at as *const f64)
}

#[inline]
unsafe fn clear(at: usize, bytes: usize) {
    write_bytes(at as *mut u8, 0, bytes);
}

#[inline]
fn pack(channels: u32, bits: u32, block: u32) -> u32 {
    bits | (channels << 8) | (block << 16)
}

fn format_ok(rate: u32, format: u32) -> bool {
    rate > 0 && matches!(format & 255, 8 | 16 | 32) && matches!(format >> 8 & 255, 1 | 2)
}

fn voice_ok(rate: u32, format: u32, frames: u32) -> bool {
    let block = (format & 255) * (format >> 8 & 255) / 8;
    format_ok(rate, format) && format >> 16 == block
        && frames > 0 && frames as u64 * block as u64 <= u32::MAX as u64
}

// Two guard samples keep fractional reads behind the write head even at maximum delay.
fn period(kind: u32, hz: u32) -> u64 {
    let rate = hz as u64;
    if kind == ECHO {
        rate * 2 + 2
    } else if kind == CHORUS {
        rate * 40 / 1000 + 2
    } else if kind == FLANGER {
        rate * 8 / 1000 + 2
    } else if kind == COMPRESSOR {
        rate * 4 / 1000 + 2
    } else if kind == I3DL2 || kind == WAVES {
        rate / 20 + 2
    } else {
        0
    }
}

#[no_mangle]
pub extern "C" fn stage_bytes(kind: u32, rate: u32, channels: u32) -> i32 {
    if !(GARGLE..=WAVES).contains(&kind) {
        return UNSUPPORTED;
    }
    if rate == 0 || !matches!(channels, 1 | 2) {
        return INVALID;
    }
    let lines = if kind == I3DL2 { 14 } else if kind == WAVES { 6 } else { 1 };
    let channel = LINE as u64 + period(kind, rate) * lines * 8;
    let bytes = CHANNEL as u64 + channels as u64 * channel;
    if bytes > i32::MAX as u64 { BAD_RANGE } else { bytes as i32 }
}

#[no_mangle]
pub extern "C" fn parameter_bytes(kind: u32) -> i32 {
    if !(GARGLE..=WAVES).contains(&kind) {
        return UNSUPPORTED;
    }
    // Field counts, one nibble per kind.
    ((0x4c3655772u64 >> ((kind - 1) * 4)) as i32 & 15) * 4
}

#[inline]
unsafe fn integer(p: usize, min: i32, max: i32) -> bool {
    let x = get(p) as i32;
    x >= min && x <= max
}

#[inline]
unsafe fn within(p: usize, min: f64, max: f64) -> bool {
    let x = float(p);
    x >= min - 1e-6 && x <= max + 1e-6
}

unsafe fn parameters_ok(kind: u32, p: usize) -> bool {
    match kind {
        GARGLE => (1..=1000).contains(&get(p)) && get(p + 4) <= 1,
        CHORUS | FLANGER => within(p, 0.0, 100.0) && within(p + 4, 0.0, 100.0)
            && within(p + 8, -99.0, 99.0) && within(p + 12, 0.0, 10.0)
            && integer(p + 16, 0, 1)
            && within(p + 20, 0.0, if kind == CHORUS { 20.0 } else { 4.0 })
            && integer(p + 24, 0, 4),
        ECHO => within(p, 0.0, 100.0) && within(p + 4, 0.0, 100.0)
            && within(p + 8, 1.0, 2000.0) && within(p + 12, 1.0, 2000.0)
            && integer(p + 16, 0, 1),
        DISTORTION => within(p, -60.0, 0.0) && within(p + 4, 0.0, 100.0)
            && within(p + 8, 100.0, 8000.0) && within(p + 12, 100.0, 8000.0)
            && within(p + 16, 100.0, 8000.0),
        COMPRESSOR => within(p, -60.0, 60.0) && within(p + 4, 0.01, 500.0)
            && within(p + 8, 50.0, 3000.0) && within(p + 12, -60.0, 0.0)
            && within(p + 16, 1.0, 100.0) && within(p + 20, 0.0, 4.0),
        PARAM_EQ => within(p, 80.0, 16000.0) && within(p + 4, 1.0, 36.0)
            && within(p + 8, -15.0, 15.0),
        I3DL2 => integer(p, -10000, 0) && integer(p + 4, -10000, 0)
            && within(p + 8, 0.0, 10.0) && within(p + 12, 0.1, 20.0)
            && within(p + 16, 0.1, 2.0) && integer(p + 20, -10000, 1000)
            && within(p + 24, 0.0, 0.3) && integer(p + 28, -10000, 2000)
            && within(p + 32, 0.0, 0.1) && within(p + 36, 0.0, 100.0)
            && within(p + 40, 0.0, 100.0) && within(p + 44, 20.0, 20000.0),
        WAVES => within(p, -96.0, 0.0) && within(p + 4, -96.0, 0.0)
            && within(p + 8, 0.001, 3000.0) && within(p + 12, 0.001, 0.999),
        _ => false,
    }
}

#[inline(never)]
unsafe fn environment<const VERIFY: bool>(
    p: usize, hf: i32, time: f32, ratio: f32, early: i32, first: f32,
    late: i32, second: f32, diffusion: f32, density: f32,
) -> bool {
    let field = |offset: usize, bits: u32| {
        if VERIFY {
            get(p + offset) == bits
        } else {
            put(p + offset, bits);
            true
        }
    };
    field(0, (-1000i32) as u32) && field(4, hf as u32) && field(8, 0)
        && field(12, time.to_bits()) && field(16, ratio.to_bits()) && field(20, early as u32)
        && field(24, first.to_bits()) && field(28, late as u32) && field(32, second.to_bits())
        && field(36, diffusion.to_bits()) && field(40, density.to_bits())
        && field(44, 5000f32.to_bits())
}

// Preset 17 alone exceeds SetAllParameters' lReverb limit. A manual set retains the ID,
// so the exception requires every word of the original preset, including float bits.
unsafe fn preset_17<const VERIFY: bool>(p: usize) -> bool {
    environment::<VERIFY>(p, -800, 1.49, 0.67, -2273, 0.007, 2217, 0.011, 50.0, 100.0)
}

unsafe fn stored_parameters_ok(stage: usize, kind: u32) -> bool {
    let p = stage + PARAMS;
    parameters_ok(kind, p)
        || (kind == I3DL2 && get(stage + PRESET) == 17 && preset_17::<true>(p))
}

// Keep the dsound.h environments as immediates. No linear memory belongs to this module.
unsafe fn preset(stage: usize, choice: u32) {
    put(stage + PRESET, choice);
    let p = stage + PARAMS;
    if choice == 17 {
        preset_17::<false>(p);
        return;
    }
    macro_rules! select {
        ($id:literal, $($arg:expr),+) => {
            if core::ptr::read_volatile((stage + PRESET) as *const u32) == $id {
                environment::<false>(p, $($arg),+);
                return;
            }
        };
    }
    select!(2, -6000, 0.17, 0.10, -1204, 0.001, 207, 0.002, 100.0, 100.0);
    select!(3, -454, 0.40, 0.83, -1646, 0.002, 53, 0.003, 100.0, 100.0);
    select!(4, -1200, 1.49, 0.54, -370, 0.007, 1030, 0.011, 100.0, 60.0);
    select!(5, -6000, 0.50, 0.10, -1376, 0.003, -1104, 0.004, 100.0, 100.0);
    select!(6, -300, 2.31, 0.64, -711, 0.012, 83, 0.017, 100.0, 100.0);
    select!(7, -476, 4.32, 0.59, -789, 0.020, -289, 0.030, 100.0, 100.0);
    select!(8, -500, 3.92, 0.70, -1230, 0.020, -2, 0.029, 100.0, 100.0);
    select!(9, 0, 2.91, 1.30, -602, 0.015, -302, 0.022, 100.0, 100.0);
    select!(10, -698, 7.24, 0.33, -1166, 0.020, 16, 0.030, 100.0, 100.0);
    select!(11, -1000, 10.05, 0.23, -602, 0.020, 198, 0.030, 100.0, 100.0);
    select!(12, -4000, 0.30, 0.10, -1831, 0.002, -1630, 0.030, 100.0, 100.0);
    select!(13, -300, 1.49, 0.59, -1219, 0.007, 441, 0.011, 100.0, 100.0);
    select!(14, -237, 2.70, 0.79, -1214, 0.013, 395, 0.020, 100.0, 100.0);
    select!(15, -270, 1.49, 0.86, -1204, 0.007, -4, 0.011, 100.0, 100.0);
    select!(16, -3300, 1.49, 0.54, -2560, 0.162, -613, 0.088, 79.0, 100.0);
    select!(18, -2500, 1.49, 0.21, -2780, 0.300, -2014, 0.100, 27.0, 100.0);
    select!(19, -1000, 1.49, 0.83, -10000, 0.061, 500, 0.025, 100.0, 100.0);
    select!(20, -2000, 1.49, 0.50, -2466, 0.179, -2514, 0.100, 21.0, 100.0);
    select!(21, 0, 1.65, 1.50, -1363, 0.008, -1153, 0.012, 100.0, 100.0);
    select!(22, -1000, 2.81, 0.14, 429, 0.014, 648, 0.011, 80.0, 60.0);
    select!(23, -4000, 1.49, 0.10, -449, 0.007, 1700, 0.011, 100.0, 100.0);
    select!(24, -600, 1.10, 0.83, -400, 0.005, 500, 0.010, 100.0, 100.0);
    select!(25, -600, 1.30, 0.83, -1000, 0.010, -200, 0.020, 100.0, 100.0);
    select!(26, -600, 1.50, 0.83, -1600, 0.020, -1000, 0.040, 100.0, 100.0);
    select!(27, -600, 1.80, 0.70, -1300, 0.015, -800, 0.030, 100.0, 100.0);
    select!(28, -600, 1.80, 0.70, -2000, 0.030, -1400, 0.060, 100.0, 100.0);
    select!(29, -200, 1.30, 0.90, 0, 0.002, 0, 0.010, 100.0, 75.0);
    environment::<false>(p, -100, 1.49, 0.83, -2602, 0.007, 200, 0.011, 100.0, 100.0);
}

unsafe fn defaults(stage: usize, kind: u32) {
    let p = stage + PARAMS;
    let field = |i: usize, x: f32| put(p + 4 * i, x.to_bits());
    match kind {
        GARGLE => put(p, 20),
        CHORUS | FLANGER => {
            let chorus = kind == CHORUS;
            field(0, 50.0);
            field(1, if chorus { 10.0 } else { 100.0 });
            field(2, if chorus { 25.0 } else { -50.0 });
            field(3, if chorus { 1.1 } else { 0.25 });
            put(p + 16, 1);
            field(5, if chorus { 16.0 } else { 2.0 });
            put(p + 24, if chorus { 3 } else { 2 });
        }
        ECHO => {
            field(0, 50.0);
            field(1, 50.0);
            field(2, 500.0);
            field(3, 500.0);
        }
        DISTORTION => {
            field(0, -18.0);
            field(1, 15.0);
            field(2, 2400.0);
            field(3, 2400.0);
            field(4, 8000.0);
        }
        COMPRESSOR => {
            field(1, 10.0);
            field(2, 200.0);
            field(3, -20.0);
            field(4, 3.0);
            field(5, 4.0);
        }
        PARAM_EQ => {
            field(0, 8000.0);
            field(1, 12.0);
        }
        I3DL2 => {
            put(stage + QUALITY, 2);
            preset(stage, 0);
        }
        _ => {
            field(2, 1000.0);
            field(3, 0.001);
        }
    }
}

unsafe fn set_format(at: usize, hz: u32, format: u32) {
    put(at, hz);
    put(at + 4, format);
}

fn seal(word: u32, bytes: u32, rate: u32, format: u32, frames: u32, count: u32) -> u32 {
    word ^ bytes.rotate_left(5) ^ rate.rotate_left(9) ^ format.rotate_left(14)
        ^ frames.rotate_left(19) ^ count.rotate_left(27)
}

#[no_mangle]
pub unsafe extern "C" fn state_bytes(
    rate: u32, channels: u32, lo: u32, hi: u32, grant: u32, count: u32,
) -> i32 {
    if rate == 0 || !matches!(channels, 1 | 2) {
        return INVALID;
    }
    let list = address(lo, hi);
    if (count != 0 || grant != 0) && !valid(list, grant) {
        return BAD_RANGE;
    }
    if grant < count {
        return NEED_FIRST;
    }
    let mut total = HEADER as u64;
    for i in 0..count {
        let kind = *((list + i as u64) as *const u8) as u32;
        let size = stage_bytes(kind, rate, channels);
        if size < 0 {
            return size;
        }
        total += size as u64;
        if total > i32::MAX as u64 {
            return BAD_RANGE;
        }
    }
    total as i32
}

#[no_mangle]
pub unsafe extern "C" fn init(
    word: u32, bytes: u32, rate: u32, channels: u32, bits: u32, frames: u32,
    lo: u32, hi: u32, grant: u32, count: u32, typed: u32,
) -> i32 {
    let at = word as u64 * 4;
    if !valid(at, bytes) || bytes > i32::MAX as u32 {
        return BAD_RANGE;
    }
    if !matches!(bits, 8 | 16 | 32) || !matches!(channels, 1 | 2) {
        return REJECTED;
    }
    let format = pack(channels, bits, channels * bits / 8);
    if !voice_ok(rate, format, frames) || typed > 1 {
        return INVALID;
    }
    let list = address(lo, hi);
    if grant != 0 && (!valid(list, grant) || overlap(at, bytes, list, grant)) {
        return BAD_RANGE;
    }
    let need = state_bytes(rate, channels, lo, hi, grant, count);
    if need < 0 {
        return need;
    }
    if need as u32 > bytes {
        return NEED_STATE;
    }
    let base = at as usize;
    clear(base, bytes as usize);
    put(base, MAGIC);
    put(base + 4, bytes);
    put(base + 8, seal(word, bytes, rate, format, frames, count));
    set_format(base + RATE, rate, format);
    put(base + FRAMES, frames);
    put(base + COUNT, count);
    let mut stage = base + HEADER;
    for i in 0..count {
        let kind = *((list + i as u64) as *const u8) as u32;
        let size = stage_bytes(kind, rate, channels) as u32;
        put(stage + KIND, kind);
        put(stage + STRIDE, size);
        put(stage + 36, kind ^ i.rotate_left(8));
        if typed != 0 {
            set_format(stage + INPUT, rate, format);
            set_format(stage + OUTPUT, rate, format);
        }
        defaults(stage, kind);
        stage += size as usize;
    }
    0
}

unsafe fn type_ok(at: usize) -> bool {
    let hz = get(at);
    let format = get(at + 4);
    (hz == 0 && format == 0) || format_ok(hz, format)
}

unsafe fn matches_voice(at: usize, hz: u32, format: u32) -> bool {
    get(at) == hz && get(at + 4) == format
}

// A positive answer is a byte offset. Check the last stage before accepting even the first.
unsafe fn check(word: u32, bytes: u32, index: u32, rendering: bool) -> i32 {
    let at = word as u64 * 4;
    if !valid(at, bytes) {
        return BAD_RANGE;
    }
    if bytes < HEADER as u32 {
        return NEED_STATE;
    }
    let base = at as usize;
    if get(base) != MAGIC {
        return BAD_STATE;
    }
    let size = get(base + 4);
    let rate = get(base + RATE);
    let format = get(base + FORMAT);
    let frames = get(base + FRAMES);
    let count = get(base + COUNT);
    let cursor = get(base + CURSOR);
    let looping = get(base + LOOPING);
    if size > i32::MAX as u32 || size < HEADER as u32
        || get(base + 8) != seal(word, size, rate, format, frames, count)
        || !voice_ok(rate, format, frames) || cursor > frames || looping > 1
        || (cursor == frames && looping != 0) || get(base + PLAYING) > 1 || index > count
    {
        return BAD_STATE;
    }
    if bytes < size {
        return NEED_STATE;
    }
    let channels = format >> 8 & 255;
    let mut offset = HEADER;
    let mut result = 0;
    for i in 0..count {
        if size as usize - offset < CHANNEL {
            return BAD_STATE;
        }
        let stage = base + offset;
        let kind = get(stage);
        let stride = stage_bytes(kind, rate, channels);
        if stride <= 0 || stride as usize > size as usize - offset
            || get(stage + STRIDE) != stride as u32 || get(stage + 36) != (kind ^ i.rotate_left(8))
            || get(stage + BYPASS) > 1 || get(stage + QUALITY) > 3 || get(stage + PRESET) > 29
            || (kind != I3DL2 && (get(stage + QUALITY) != 0 || get(stage + PRESET) != 0))
            || !stored_parameters_ok(stage, kind)
            || !type_ok(stage + INPUT) || !type_ok(stage + OUTPUT)
        {
            return BAD_STATE;
        }
        let length = period(kind, rate);
        let cached = get(stage + HISTORY + 4) as u64;
        let cycle = length * if kind == I3DL2 { 8 } else { 1 };
        if (cached != 0 && cached != length) || get(stage + HISTORY) as u64 >= cycle.max(1)
            || !(0.0..rate as f64).contains(&load(stage + PHASE))
        {
            return BAD_STATE;
        }
        if rendering {
            if get(stage + INPUT) == 0 || get(stage + OUTPUT) == 0 {
                return NOT_SET;
            }
            if !matches_voice(stage + INPUT, rate, format)
                || !matches_voice(stage + OUTPUT, rate, format)
            {
                return REJECTED;
            }
        }
        if i + 1 == index {
            result = offset as i32;
        }
        offset += stride as usize;
    }
    result
}

macro_rules! locate {
    ($word:expr, $bytes:expr, $index:expr) => {{
        let offset = check($word, $bytes, $index, false);
        if offset <= 0 {
            return if offset == 0 { BAD_STATE } else { offset };
        }
        $word as usize * 4 + offset as usize
    }};
}

#[no_mangle]
pub unsafe extern "C" fn parameters(
    word: u32, bytes: u32, index: u32, slot: u32, lo: u32, hi: u32, grant: u32,
) -> i32 {
    let stage = locate!(word, bytes, index);
    let kind = get(stage);
    if slot < 3 || slot > 8 || (slot > 4 && kind != I3DL2) {
        return UNSUPPORTED;
    }
    if slot == 5 || slot == 7 {
        if hi != 0 || grant != 0 || lo > if slot == 5 { 29 } else { 3 } {
            return INVALID;
        }
        if slot == 5 {
            preset(stage, lo);
        } else {
            put(stage + QUALITY, lo);
        }
        return 0;
    }
    let at = address(lo, hi);
    if at == 0 {
        return POINTER;
    }
    let need = if slot <= 4 { parameter_bytes(kind) as u32 } else { 4 };
    let status = span(word, bytes, at, grant, need, NEED_FIRST);
    if status != 0 {
        return status;
    }
    let p = stage + PARAMS;
    let a = at as usize;
    if slot == 3 {
        if !parameters_ok(kind, a) {
            return INVALID;
        }
        copy_nonoverlapping(a as *const u8, p as *mut u8, need as usize);
    } else if slot == 4 {
        copy_nonoverlapping(p as *const u8, a as *mut u8, need as usize);
    } else {
        put(a, get(stage + if slot == 6 { PRESET } else { QUALITY }));
    }
    0
}

unsafe fn audio_guid(at: usize, code: u32) -> bool {
    get(at) == code && get(at + 4) == 0x00100000
        && get(at + 8) == 0xaa000080 && get(at + 12) == 0x719b3800
}

unsafe fn reset_stage(stage: usize) {
    clear(stage + HISTORY, get(stage + STRIDE) as usize - HISTORY);
}

unsafe fn replace_type(stage: usize, side: usize, hz: u32, format: u32) {
    if !matches_voice(side, hz, format) {
        set_format(side, hz, format);
        reset_stage(stage);
    }
}

#[no_mangle]
pub unsafe extern "C" fn set_type(
    word: u32, bytes: u32, index: u32, slot: u32, stream: u32, flags: u32,
    lo: u32, hi: u32, grant: u32, wave_grant: u32, width: u32,
) -> i32 {
    let stage = locate!(word, bytes, index);
    if slot != 8 && slot != 9 {
        return UNSUPPORTED;
    }
    if stream != 0 {
        return STREAM;
    }
    let side = stage + if slot == 8 { INPUT } else { OUTPUT };
    if flags & 2 != 0 {
        replace_type(stage, side, 0, 0);
        return 0;
    }
    let at = address(lo, hi);
    if at == 0 {
        return REJECTED;
    }
    if !matches!(width, 4 | 8) {
        return INVALID;
    }
    let wide = width == 8;
    let status = span(word, bytes, at, grant, if wide { 88 } else { 72 }, NEED_FIRST);
    if status != 0 {
        return status;
    }
    let p = at as usize;
    let wave = if wide {
        address(get(p + 80), get(p + 84))
    } else {
        get(p + 68) as u64
    };
    if !audio_guid(p, 0x73647561) || get(p + 44) != 0x05589f81 || get(p + 48) != 0x11cec356
        || get(p + 52) != 0xaa0001bf || get(p + 56) != 0x5a595500
        || get(p + if wide { 72 } else { 64 }) < 16 || wave == 0
    {
        return REJECTED;
    }
    let status = span(word, bytes, wave, wave_grant, 16, NEED_SECOND);
    if status != 0 {
        return status;
    }
    let w = wave as usize;
    let tag = get(w) & 65535;
    let channels = get(w) >> 16;
    let hz = get(w + 4);
    let block = get(w + 12) & 65535;
    let bits = get(w + 12) >> 16;
    if !audio_guid(p + 16, tag) || hz == 0 || !matches!(channels, 1 | 2)
        || !((tag == 1 && matches!(bits, 8 | 16)) || (tag == 3 && bits == 32))
    {
        return REJECTED;
    }
    let format = pack(channels, bits, block);
    if slot == 9 && !matches_voice(stage + INPUT, hz, format) {
        return REJECTED;
    }
    if flags & 1 == 0 {
        replace_type(stage, side, hz, format);
    }
    0
}

// Remaining IMediaObject slots. Slot 25 is the in-place interface's GetLatency.
#[no_mangle]
pub unsafe extern "C" fn media(
    word: u32, bytes: u32, index: u32, slot: u32, stream: u32,
    a: u32, ah: u32, an: u32, b: u32, bh: u32, bn: u32, c: u32, ch: u32, cn: u32,
) -> i32 {
    let stage = locate!(word, bytes, index);
    if stream != 0 && matches!(slot, 4..=7 | 10..=13 | 17 | 20) {
        return STREAM;
    }
    if matches!(slot, 6 | 7) {
        return 0x80040206u32 as i32;
    }
    if matches!(slot, 14 | 15 | 21 | 22 | 24) {
        return NOT_IMPL;
    }
    if matches!(slot, 16 | 17) {
        reset_stage(stage);
        return 0;
    }
    if matches!(slot, 18 | 19 | 23) {
        return 0;
    }
    let side = stage + if slot & 1 == 0 { INPUT } else { OUTPUT };
    if matches!(slot, 10..=13) {
        if get(side) == 0 {
            return NOT_SET;
        }
        if slot <= 11 {
            return NOT_IMPL;
        }
    } else if !matches!(slot, 3..=5 | 20 | 25) {
        return UNSUPPORTED;
    }
    let first = address(a, ah);
    let second = address(b, bh);
    let third = address(c, ch);
    let pair = matches!(slot, 3 | 12 | 13);
    if first == 0 || (pair && second == 0) || (slot == 12 && third == 0) {
        return POINTER;
    }
    let status = span(word, bytes, first, an, if slot == 25 { 8 } else { 4 }, NEED_FIRST);
    if status != 0 {
        return status;
    }
    if pair {
        let status = span(word, bytes, second, bn, 4, NEED_SECOND);
        if status != 0 {
            return status;
        }
    }
    if slot == 12 {
        let status = span(word, bytes, third, cn, 4, NEED_THIRD);
        if status != 0 {
            return status;
        }
    }
    if slot == 25 {
        save(first as usize, 0.0);
    } else if slot == 12 || slot == 13 {
        put(first as usize, get(side + 4) >> 16);
        put(second as usize, (slot == 13) as u32);
        if slot == 12 {
            put(third as usize, 1);
        }
    } else {
        put(first as usize, (slot == 3 || slot == 20) as u32);
        if slot == 3 {
            put(second as usize, 1);
        }
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn bypass(word: u32, bytes: u32, index: u32, value: u32) -> i32 {
    let stage = locate!(word, bytes, index);
    if value > 1 {
        return INVALID;
    }
    put(stage + BYPASS, value);
    0
}

#[no_mangle]
pub unsafe extern "C" fn control(word: u32, bytes: u32, command: u32, value: u32) -> i32 {
    let status = check(word, bytes, 0, false);
    if status < 0 {
        return status;
    }
    let base = word as usize * 4;
    let frames = get(base + FRAMES);
    let restart = command == PLAY && get(base + CURSOR) == frames;
    match command {
        PLAY if value <= 1 => {
            put(base + PLAYING, 1);
            put(base + LOOPING, value);
            if !restart {
                return 0;
            }
            put(base + CURSOR, 0);
        }
        PAUSE if value == 0 => {
            put(base + PLAYING, 0);
            return 0;
        }
        SEEK if value < frames => put(base + CURSOR, value),
        RESET if value == 0 => {
            put(base + PLAYING, 0);
            put(base + LOOPING, 0);
            put(base + CURSOR, 0);
        }
        DISCONTINUITY if value == 0 => {}
        _ => return INVALID,
    }
    let mut stage = base + HEADER;
    for _ in 0..get(base + COUNT) {
        reset_stage(stage);
        stage += get(stage + STRIDE) as usize;
    }
    0
}

// Reduced arguments keep the series short. No host math or coefficient tables.
fn exp(x: f64) -> f64 {
    if x < -700.0 {
        return 0.0;
    }
    let n = (x / LN_2 + if x < 0.0 { -0.5 } else { 0.5 }) as i32;
    let r = x - n as f64 * LN_2;
    let mut y = 1.0;
    for k in (1..=12).rev() {
        y = 1.0 + r * y / k as f64;
    }
    y * f64::from_bits(((1023 + n) as u64) << 52)
}

fn db(x: f64) -> f64 {
    exp(x * (LN_10 / 20.0))
}

// Only for ratios above one.
fn log_ratio(x: f64) -> f64 {
    let n = (x.to_bits() >> 52) - 1023;
    let m = f64::from_bits(x.to_bits() - (n << 52));
    let r = (m - 1.0) / (m + 1.0);
    let mut y = 0.0;
    for k in (0..10).rev() {
        y = 1.0 / (2 * k + 1) as f64 + r * r * y;
    }
    n as f64 * LN_2 + 2.0 * r * y
}

#[inline]
fn wrap(x: f64) -> f64 {
    let y = x - (x as i32) as f64;
    if y < 0.0 { (1.0 + y).min(1.0 - f64::EPSILON) } else { y }
}

fn sine(turn: f64) -> f64 {
    let t = wrap(turn);
    let x = 2.0 * PI * if t < 0.25 { t } else if t < 0.75 { 0.5 - t } else { t - 1.0 };
    let mut y = 1.0;
    for k in (1..=9).rev() {
        y = 1.0 - x * x * y / (2 * k * (2 * k + 1)) as f64;
    }
    x * y
}

fn pole(hz: f64, rate: f64) -> f64 {
    1.0 - exp(-2.0 * PI * (hz / rate).min(0.49))
}

unsafe fn filter_coefficients(p: usize, c: usize, rate: f64, distortion: bool) {
    let shape = if distortion { p + 8 } else { p };
    let turn = (float(shape) / rate).min(0.49);
    let bandwidth = float(shape + 4);
    let sin = sine(turn);
    let cos = sine(turn + 0.25);
    if distortion {
        let alpha = sin * bandwidth / (2.0 * float(shape));
        let scale = 1.0 / (1.0 + alpha);
        save(c, alpha * scale);
        save(c + 8, 0.0);
        save(c + 16, -alpha * scale);
        save(c + 24, -2.0 * cos * scale);
        save(c + 32, (1.0 - alpha) * scale);
        save(c + 40, pole(float(p + 16), rate));
        save(c + 48, float(p + 4).max(0.0) * 0.3);
        save(c + 56, db(float(p)));
    } else {
        let a = db(float(p + 8) * 0.5);
        let width = exp(LN_2 * bandwidth / 24.0);
        let alpha = 0.5 * sin * (width - 1.0 / width);
        let scale = 1.0 / (1.0 + alpha / a);
        save(c, (1.0 + alpha * a) * scale);
        save(c + 8, -2.0 * cos * scale);
        save(c + 16, (1.0 - alpha * a) * scale);
        save(c + 24, -2.0 * cos * scale);
        save(c + 32, (1.0 - alpha / a) * scale);
    }
}

#[inline]
fn nearest(samples: f64) -> usize {
    (samples + 0.5) as usize
}

unsafe fn reverb_coefficients(stage: usize, rate: f64, distance: f64) {
    let p = stage + PARAMS;
    let c = stage + COEFF;
    let room = get(stage) == I3DL2;
    let time = if room { float(p + 12) } else { float(p + 8) * 0.001 };
    let ratio = float(p + if room { 16 } else { 12 });
    let density = if room { float(p + 40) * 0.01 } else { 1.0 };
    let hf = if room { float(p + 44) } else { 5000.0 };
    save(c, pole(hf, rate));
    if room {
        let gain = db(get(p) as i32 as f64 / 100.0)
            / (1.0 + float(p + 8).max(0.0) * (distance - 1.0));
        let first = float(p + 24).clamp(0.0, 0.3);
        let late = first + float(p + 32).clamp(0.0, 0.1);
        save(c + 8, db(get(p + 4) as i32 as f64 / 100.0));
        save(c + 16, gain * db(get(p + 20) as i32 as f64 / 100.0));
        save(c + 24, gain * db(get(p + 28) as i32 as f64 / 100.0));
        save(c + 32, nearest(first * rate) as f64);
        save(c + 40, nearest(late * rate) as f64);
        save(c + 48, float(p + 36).max(0.0) * 0.007);
    } else {
        save(c + 8, db(float(p)));
        save(c + 24, if float(p + 4) <= -96.0 { 0.0 } else { db(float(p + 4)) });
        save(c + 48, 0.63);
    }
    // At RT60 the pressure amplitude has fallen by a factor of a thousand.
    for i in 0..4 {
        let line = c + 56 + 24 * i;
        let seconds = (0.023 + i as f64 * 0.0061) * (1.0 - 0.35 * density);
        let delay = nearest(seconds * rate).max(1);
        let decay = -3.0 * LN_10 * delay as f64 / (rate * time);
        save(line, delay as f64);
        save(line + 8, exp(decay));
        save(line + 16, exp(decay / ratio));
    }
    save(c + 152, nearest(rate * 0.00473).max(1) as f64);
    save(c + 160, nearest(rate * 0.00191).max(1) as f64);
}

unsafe fn prepare(stage: usize, hz: u32, distance: f64) -> bool {
    let kind = get(stage);
    let p = stage + PARAMS;
    let c = stage + COEFF;
    let rate = hz as f64;
    let ms = rate / 1000.0;
    match kind {
        GARGLE => save(c, get(p) as f64),
        CHORUS | FLANGER => {
            save(c, float(p + 12).max(0.0));
            save(c + 8, float(p + 20).max(0.0) * ms);
            save(c + 16, float(p + 4).max(0.0) * 0.01);
            save(c + 24, float(p + 8) * 0.01);
            save(c + 32, float(p).max(0.0) * 0.01);
        }
        ECHO => {
            save(c, (float(p + 8) * ms).max(1.0));
            save(c + 8, (float(p + 12) * ms).max(1.0));
            save(c + 16, float(p + 4).max(0.0) * 0.01);
            save(c + 24, float(p).max(0.0) * 0.01);
        }
        DISTORTION | PARAM_EQ => filter_coefficients(p, c, rate, kind == DISTORTION),
        COMPRESSOR => {
            save(c, db(float(p)));
            save(c + 8, 1.0 - exp(-1.0 / (ms * float(p + 4))));
            save(c + 16, 1.0 - exp(-1.0 / (ms * float(p + 8))));
            save(c + 24, db(float(p + 12)));
            save(c + 32, 1.0 / float(p + 16).max(1.0) - 1.0);
            save(c + 40, ms * float(p + 20).max(0.0));
        }
        _ => reverb_coefficients(stage, rate, distance),
    }
    if kind <= FLANGER {
        save(c + 40, rate);
    }
    put(stage + HISTORY + 4, period(kind, hz) as u32);
    // A fully dry chain must preserve even the sign of zero and the payload of a float NaN.
    match kind {
        CHORUS | FLANGER | ECHO => float(p) <= 0.0,
        PARAM_EQ => float(p + 8) == 0.0,
        COMPRESSOR => float(p) == 0.0 && float(p + 16) == 1.0 && float(p + 20) == 0.0,
        WAVES => float(p) == 0.0 && float(p + 4) <= -96.0,
        _ => false,
    }
}

#[inline]
fn finite(x: f64) -> f64 {
    if x.is_finite() { x } else { 0.0 }
}

#[inline]
unsafe fn memory(at: usize) -> f64 {
    finite(load(at))
}

#[inline]
unsafe fn lowpass(at: usize, x: f64, amount: f64) -> f64 {
    let last = memory(at);
    let next = last + amount * (x - last);
    save(at, next);
    next
}

unsafe fn biquad(h: usize, c: usize, x: f64) -> f64 {
    let y = load(c) * x + load(c + 8) * memory(h) + load(c + 16) * memory(h + 8)
        - load(c + 24) * memory(h + 16) - load(c + 32) * memory(h + 24);
    save(h + 8, memory(h));
    save(h, x);
    save(h + 24, memory(h + 16));
    save(h + 16, y);
    y
}

#[inline]
unsafe fn tap(line: usize, n: usize, head: usize, delay: usize) -> f64 {
    let back = delay.min(n - 1);
    let slot = if head >= back { head - back } else { n - back + head };
    memory(line + slot * 8)
}

#[inline]
unsafe fn delayed(line: usize, n: usize, head: usize, samples: f64, x: f64) -> f64 {
    let whole = samples as usize;
    let fraction = samples - whole as f64;
    let a = if whole == 0 { x } else { tap(line, n, head, whole) };
    let b = tap(line, n, head, whole + 1);
    a + (b - a) * fraction
}

#[inline]
fn mix(dry: f64, wet: f64, amount: f64) -> f64 {
    if amount == 0.0 {
        dry
    } else if amount == 1.0 {
        wet
    } else {
        dry * (1.0 - amount) + wet * amount
    }
}

unsafe fn reverb(
    stage: usize, h: usize, mut line: usize, n: usize, head: usize, x: f64,
) -> f64 {
    let room = get(stage) == I3DL2;
    let c = stage + COEFF;
    let mut dry = x;
    let drive;
    if room {
        let low = lowpass(h, x, load(c));
        let input = low + (x - low) * load(c + 8);
        save(line + head * 8, input);
        dry += load(c + 16) * tap(line, n * 8, head, load(c + 32) as usize);
        drive = tap(line, n * 8, head, load(c + 40) as usize);
        line += n * 64;
    } else {
        dry *= load(c + 8);
        drive = dry;
    }
    let pos = head % n;
    let count = if room { get(stage + QUALITY) as usize + 1 } else { 4 };
    let mut body = 0.0;
    for i in 0..4 {
        let params = c + 56 + 24 * i;
        let old = tap(line, n, pos, load(params) as usize);
        let low = lowpass(h + 8 + i * 8, old, load(c));
        let echo = low * load(params + 8) + (old - low) * load(params + 16);
        // Keep the other lines warm so changing quality does not resurrect stale samples.
        save(line + pos * 8, drive + echo);
        if i < count {
            body += echo;
        }
        line += n * 8;
    }
    let mut wet = body / count as f64;
    if room {
        wet += drive;
    }
    let diffusion = load(c + 48);
    for i in 0..2 {
        let old = tap(line, n, pos, load(c + 152 + i * 8) as usize);
        let y = old - diffusion * wet;
        save(line + pos * 8, wet + diffusion * y);
        if diffusion != 0.0 {
            wet = y;
        }
        line += n * 8;
    }
    dry + load(c + 24) * wet
}

unsafe fn sample(stage: usize, h: usize, right: bool, x: f64) -> f64 {
    let kind = get(stage);
    let p = stage + PARAMS;
    let c = stage + COEFF;
    let head = get(stage + HISTORY) as usize;
    let n = get(stage + HISTORY + 4) as usize;
    let line = h + LINE;
    match kind {
        GARGLE => {
            let phase = load(stage + PHASE) / load(c + 40);
            if get(p + 4) == 0 {
                x * (2.0 * phase - 1.0).abs()
            } else if phase < 0.5 {
                x
            } else {
                0.0
            }
        }
        CHORUS | FLANGER => {
            let shift = if right { (get(p + 24) as f64 - 2.0) * 0.25 } else { 0.0 };
            let t = wrap(load(stage + PHASE) / load(c + 40) + shift);
            let wave = if get(p + 16) == 0 {
                1.0 - 4.0 * (wrap(t + 0.25) - 0.5).abs()
            } else {
                sine(t)
            };
            let delay = load(c + 8) * (1.0 + wave * load(c + 16));
            let wet = delayed(line, n, head, delay.max(0.0), x);
            save(line + head * 8, x + wet * load(c + 24));
            mix(x, wet, load(c + 32))
        }
        DISTORTION => {
            let low = lowpass(h + 32, x, load(c + 40));
            let drive = load(c + 48);
            let shaped = low * (1.0 + drive) / (1.0 + drive * low.abs());
            biquad(h, c, shaped) * load(c + 56)
        }
        COMPRESSOR => {
            let speed = if x.abs() > memory(h) { load(c + 8) } else { load(c + 16) };
            let envelope = lowpass(h, x.abs(), speed);
            let threshold = load(c + 24);
            let mut gain = load(c);
            if envelope > threshold && load(c + 32) != 0.0 {
                gain *= exp(load(c + 32) * log_ratio(envelope / threshold));
            }
            let dry = delayed(line, n, head, load(c + 40), x);
            save(line + head * 8, x);
            dry * gain
        }
        PARAM_EQ => {
            let y = biquad(h, c, x);
            if float(p + 8) == 0.0 {
                save(h + 16, x);
                x
            } else {
                y
            }
        }
        _ => reverb(stage, h, line, n, head, x),
    }
}

// Read both taps before writing either side. A panned reflection crosses on every bounce.
unsafe fn echo_tap(stage: usize, channel: usize, side: usize) -> f64 {
    let line = channel + LINE;
    let n = get(stage + HISTORY + 4) as usize;
    let head = get(stage + HISTORY) as usize;
    delayed(line, n, head, load(stage + COEFF + side * 8), 0.0)
}

unsafe fn advance(stage: usize) {
    let kind = get(stage);
    if kind <= FLANGER {
        // Accumulate Hz to hit both boundaries of a square wave exactly at integral rates.
        let rate = load(stage + COEFF + 40);
        let next = load(stage + PHASE) + load(stage + COEFF);
        let turns = (next / rate) as u32;
        save(stage + PHASE, next - turns as f64 * rate);
    }
    let n = get(stage + HISTORY + 4) * if kind == I3DL2 { 8 } else { 1 };
    if n > 0 {
        let next = get(stage + HISTORY) + 1;
        put(stage + HISTORY, if next == n { 0 } else { next });
    }
}

unsafe fn decode(at: usize, bits: u32) -> f64 {
    if bits == 8 {
        (*(at as *const u8) as f64 - 128.0) / 128.0
    } else if bits == 16 {
        read_unaligned(at as *const i16) as f64 / 32768.0
    } else {
        finite(float(at))
    }
}

#[inline]
fn rounded(x: f64) -> i32 {
    (x + if x < 0.0 { -0.5 } else { 0.5 }) as i32
}

unsafe fn encode(at: usize, bits: u32, x: f64) {
    if bits == 8 {
        *(at as *mut u8) = (rounded(x * 128.0).clamp(-128, 127) + 128) as u8;
    } else if bits == 16 {
        let y = rounded(x * 32768.0).clamp(-32768, 32767);
        write_unaligned(at as *mut i16, y as i16);
    } else {
        put(at, (x as f32).to_bits());
    }
}

unsafe fn frame(
    base: usize, source: usize, dest: usize, bits: u32, out: u32, stereo: bool, dry: bool,
) {
    let x = if source == 0 { 0.0 } else { decode(source, bits) };
    let y = if source != 0 && stereo { decode(source + bits as usize / 8, bits) } else { 0.0 };
    let mut left = x;
    let mut right = y;
    let mut stage = base + HEADER;
    for _ in 0..get(base + COUNT) {
        let size = get(stage + STRIDE) as usize;
        if get(stage + BYPASS) == 0 {
            let l = stage + CHANNEL;
            let r = l + (size - CHANNEL) / 2;
            if get(stage) == ECHO {
                let c = stage + COEFF;
                let feedback = load(c + 16);
                let amount = load(c + 24);
                let a = echo_tap(stage, l, 0);
                let b = if stereo { echo_tap(stage, r, 1) } else { 0.0 };
                let head = LINE + get(stage + HISTORY) as usize * 8;
                if stereo && get(stage + PARAMS + 16) != 0 {
                    save(l + head, right + feedback * b);
                    save(r + head, left + feedback * a);
                } else {
                    save(l + head, left + feedback * a);
                    if stereo {
                        save(r + head, right + feedback * b);
                    }
                }
                left = mix(left, a, amount);
                right = mix(right, b, amount);
            } else {
                left = sample(stage, l, false, left);
                if stereo {
                    right = sample(stage, r, true, right);
                }
            }
            advance(stage);
        }
        stage += size;
    }
    if dry && bits == 32 && source != 0 {
        put(dest, get(source));
    } else {
        encode(dest, out, left);
    }
    if stereo {
        let second = dest + out as usize / 8;
        if dry && bits == 32 && source != 0 {
            put(second, get(source + 4));
        } else {
            encode(second, out, right);
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn render(
    word: u32, bytes: u32, lo: u32, hi: u32, grant: u32,
    dest_lo: u32, dest_hi: u32, capacity: u32, count: u32, flags: u32,
    distance: f32, minimum: f32,
) -> i32 {
    let status = check(word, bytes, 0, true);
    if status < 0 {
        return status;
    }
    let base = word as usize * 4;
    let format = get(base + FORMAT);
    let frames = get(base + FRAMES);
    let channels = format >> 8 & 255;
    let bits = format & 255;
    let block = format >> 16;
    let out = if flags & FLOAT_OUT != 0 { 32 } else { bits };
    let width = out / 8 * channels;
    let looping = get(base + LOOPING) != 0;
    let tail = flags & TAIL != 0;
    let mut cursor = get(base + CURSOR);
    if flags & !(TAIL | FLOAT_OUT) != 0 || count > i32::MAX as u32
        || !distance.is_finite() || !minimum.is_finite() || distance < 0.0 || minimum < 0.0
        || (minimum == 0.0 && distance != 0.0) || (minimum != 0.0 && channels != 1)
    {
        return INVALID;
    }
    if get(base + PLAYING) == 0 || count == 0 {
        return 0;
    }
    let take = if looping || tail { count } else { count.min(frames - cursor) };
    if take == 0 {
        return 0;
    }
    let source = address(lo, hi);
    let dest = address(dest_lo, dest_hi);
    if tail {
        if source != 0 || grant != 0 {
            return BAD_RANGE;
        }
    } else {
        let status = span(word, bytes, source, grant, frames * block, NEED_FIRST);
        if status != 0 {
            return status;
        }
    }
    if take as u64 * width as u64 > u32::MAX as u64 {
        return BAD_RANGE;
    }
    let status = span(word, bytes, dest, capacity, take * width, NEED_SECOND);
    if status != 0 {
        return status;
    }
    if overlap(source, grant, dest, capacity)
        && !(source == dest && width == block && cursor == 0 && !looping)
    {
        return BAD_RANGE;
    }
    let ratio = if minimum > 0.0 { (distance as f64 / minimum as f64).max(1.0) } else { 1.0 };
    let mut dry = bits == 32 && !tail;
    let mut stage = base + HEADER;
    for _ in 0..get(base + COUNT) {
        if get(stage + BYPASS) == 0 {
            dry &= prepare(stage, get(base + RATE), ratio);
        }
        stage += get(stage + STRIDE) as usize;
    }
    for i in 0..take {
        let input = if tail { 0 } else { source as usize + (cursor * block) as usize };
        frame(base, input, dest as usize + (i * width) as usize, bits, out, channels == 2, dry);
        if !tail {
            cursor += 1;
            if looping && cursor == frames {
                cursor = 0;
            }
        }
    }
    put(base + CURSOR, cursor);
    take as i32
}
