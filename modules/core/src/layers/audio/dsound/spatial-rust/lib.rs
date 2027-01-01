/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! One engine writer. Each device owns its listener and a bank of mono secondary buffers.

#![no_std]
#![allow(internal_features)]
#![feature(core_intrinsics)]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::f64::consts::{LN_10, LN_2, PI};
use core::intrinsics::sqrtf64;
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
    NEED_FIRST: i32 = -4, NEED_SECOND: i32 = -5, UNSUPPORTED: i32 = -6,
    INVALID: i32 = 0x80070057u32 as i32,
    HEADER: usize = 16, LISTENER: usize = 128, VOICE: usize = 172,
    ID: usize = FRAMES + 4, FRAME: usize = ID + 4, FRACTION: usize = FRAME + 4,
    SIZE: usize = 64, POSITION: usize = 4, VELOCITY: usize = 16,
    FRONT: usize = 28, TOP: usize = 40, DISTANCE: usize = 52,
    ROLLOFF: usize = 56, DOPPLER: usize = 60,
    INSIDE: usize = 28, OUTSIDE: usize = 32, CONE: usize = 36,
    VOLUME: usize = 48, MINIMUM: usize = 52, MAXIMUM: usize = 56, MODE: usize = 60,
    DEFERRED: u32 = 1, HEAD: u32 = 1, DISABLE: u32 = 2, MUTE: u32 = 0x20000,
    ENGINE_WORDS: usize = 24, RATE: usize = 3, CHANNELS: usize = 4, BITS: usize = 5,
    GAIN: usize = 6, LEFT_CUT: usize = 9, RIGHT_CUT: usize = 10,
    GAIN_SCALE: u32 = 65536, FLOAT_SAMPLES: u32 = 0x10000,
}

// Offsets below are bytes. The two parameter records have the exact guest layout.
const SIGNATURE: u32 = 0x44335300 | VERSION;
const ACTIVE: usize = SIZE;
const ORIGINAL: usize = LISTENER;
const DRY: usize = ORIGINAL + 4;
const LEVEL: usize = DRY + 4;
const PAN: usize = LEVEL + 4;
const FLAGS: usize = PAN + 4;
const FORMAT: usize = FLAGS + 4;
const FRAMES: usize = FORMAT + 4;
const _: () = assert!(FRACTION + 8 == VOICE);
const FLOAT32: u32 = FLOAT_SAMPLES | 32;
const ONE: u32 = 1.0f32.to_bits();

#[inline]
fn address(lo: u32, hi: u32) -> u64 {
    (hi as u64) << 32 | lo as u64
}

#[inline]
fn valid(at: u64, bytes: u32) -> bool {
    let end = (wasm::memory_size::<0>() as u64) << 16;
    at != 0 && at as usize as u64 == at && at <= end && bytes as u64 <= end - at
}

#[inline]
fn overlaps(a: u64, n: u32, b: u64, m: u32) -> bool {
    n != 0 && m != 0 && a < b + m as u64 && b < a + n as u64
}

fn span(word: u32, bytes: u32, at: u64, grant: u32, need: u32, short: i32) -> i32 {
    if !valid(at, grant) || overlaps(at, grant, word as u64 * 4, bytes) {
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
fn real(bits: u32) -> f64 {
    f32::from_bits(bits) as f64
}

#[inline]
unsafe fn float(at: usize) -> f64 {
    real(get(at))
}

#[inline]
unsafe fn transfer(from: usize, to: usize, bytes: usize) {
    copy_nonoverlapping(from as *const u8, to as *mut u8, bytes);
}

#[no_mangle]
pub extern "C" fn state_bytes(devices: u32, voices: u32) -> i32 {
    let stride = LISTENER as u64 + voices as u64 * VOICE as u64;
    let limit = i32::MAX as u64 - HEADER as u64;
    if devices == 0 || stride > limit || devices as u64 * stride > limit {
        return BAD_STATE;
    }
    (HEADER as u64 + devices as u64 * stride) as i32
}

unsafe fn defaults(at: usize, listener: bool) {
    put(at, SIZE as u32);
    if listener {
        put(at + FRONT + 8, ONE);
        put(at + TOP + 4, ONE);
        put(at + DISTANCE, ONE);
        put(at + ROLLOFF, ONE);
        put(at + DOPPLER, ONE);
    } else {
        put(at + INSIDE, 360);
        put(at + OUTSIDE, 360);
        put(at + CONE + 8, ONE);
        put(at + MINIMUM, ONE);
        put(at + MAXIMUM, 1e9f32.to_bits());
    }
    transfer(at, at + ACTIVE, SIZE);
}

#[no_mangle]
pub unsafe extern "C" fn init(word: u32, bytes: u32, devices: u32, voices: u32) -> i32 {
    let need = state_bytes(devices, voices);
    let at = word as u64 * 4;
    if need < 0 || !valid(at, bytes) {
        return BAD_STATE;
    }
    if bytes < need as u32 {
        return NEED_STATE;
    }
    let base = at as usize;
    write_bytes(base as *mut u8, 0, need as usize);
    put(base, SIGNATURE);
    put(base + 4, word ^ devices.rotate_left(16) ^ voices);
    put(base + 8, devices);
    put(base + 12, voices);
    for device in 0..devices as usize {
        defaults(base + HEADER + device * (LISTENER + voices as usize * VOICE), true);
    }
    0
}

#[inline]
fn orientable(x: f64, y: f64, z: f64, u: f64, v: f64, w: f64) -> bool {
    !x.is_nan() && !y.is_nan() && !z.is_nan() && !u.is_nan() && !v.is_nan() && !w.is_nan()
        && (y * w - z * v != 0.0 || z * u - x * w != 0.0 || x * v - y * u != 0.0)
}

unsafe fn parameters(at: usize, listener: bool) -> bool {
    if get(at) != SIZE as u32 {
        return false;
    }
    if listener {
        orientable(float(at + FRONT), float(at + FRONT + 4), float(at + FRONT + 8),
            float(at + TOP), float(at + TOP + 4), float(at + TOP + 8))
    } else {
        get(at + INSIDE) <= 360 && get(at + OUTSIDE) <= 360 && get(at + MODE) <= DISABLE
    }
}

fn width(code: u32) -> u32 {
    if code == FLOAT32 {
        4
    } else if code > 0 && code <= 32 && code & 7 == 0 {
        code / 8
    } else {
        0
    }
}

unsafe fn voice_valid(at: usize, id: u32) -> bool {
    let frames = get(at + FRAMES);
    let frame = get(at + FRAME);
    let fraction = read_unaligned((at + FRACTION) as *const f64);
    let size = width(get(at + FORMAT));
    get(at + ID) == id && get(at + ORIGINAL) != 0 && get(at + DRY) != 0
        && (-10000..=0).contains(&(get(at + LEVEL) as i32))
        && (-10000..=10000).contains(&(get(at + PAN) as i32))
        && size > 0 && frames > 0 && frames as u64 * size as u64 <= u32::MAX as u64
        && frame <= frames && (0.0..1.0).contains(&fraction)
        && (frame != frames || fraction == 0.0)
        && parameters(at, false) && parameters(at + ACTIVE, false)
}

// The owner grants the full table on every call. No row address depends on unchecked state.
unsafe fn check(word: u32, bytes: u32, device: u32, voice: u32, opening: bool) -> i32 {
    let at = word as u64 * 4;
    if !valid(at, bytes) || device == 0 {
        return BAD_STATE;
    }
    if bytes < HEADER as u32 {
        return NEED_STATE;
    }
    let base = at as usize;
    let devices = get(base + 8);
    let voices = get(base + 12);
    let need = state_bytes(devices, voices);
    if get(base) != SIGNATURE || get(base + 4) != (word ^ devices.rotate_left(16) ^ voices)
        || need < 0
        || device > devices || voice > voices {
        return BAD_STATE;
    }
    if bytes < need as u32 {
        return NEED_STATE;
    }
    let listener = primary(word, device);
    if !parameters(listener, true) || !parameters(listener + ACTIVE, true) {
        return BAD_STATE;
    }
    if voice != 0 {
        let at = secondary(listener, voice);
        if opening {
            if !vacant(at) {
                return BAD_STATE;
            }
        } else if !voice_valid(at, voice) {
            return BAD_STATE;
        }
    }
    0
}

#[inline]
unsafe fn primary(word: u32, device: u32) -> usize {
    let base = word as usize * 4;
    base + HEADER + (device - 1) as usize * (LISTENER + get(base + 12) as usize * VOICE)
}

#[inline]
fn secondary(listener: usize, voice: u32) -> usize {
    listener + LISTENER + (voice - 1) as usize * VOICE
}

#[inline]
unsafe fn vacant(row: usize) -> bool {
    get(row + ID) == 0 && get(row) == 0 && get(row + ACTIVE) == 0
}

macro_rules! require {
    ($result:expr) => {{
        let status = $result;
        if status != 0 {
            return status;
        }
    }};
}

macro_rules! checked_voice {
    ($word:ident, $bytes:ident, $device:ident, $voice:ident, $opening:expr) => {{
        if $voice == 0 {
            return BAD_STATE;
        }
        require!(check($word, $bytes, $device, $voice, $opening));
        secondary(primary($word, $device), $voice)
    }};
}

#[no_mangle]
pub unsafe extern "C" fn open_voice(
    word: u32, bytes: u32, device: u32, voice: u32, hz: u32, channels: u32, code: u32,
    frames: u32, flags: u32,
) -> i32 {
    let at = checked_voice!(word, bytes, device, voice, true);
    let size = width(code);
    if channels != 1 || size == 0 {
        return UNSUPPORTED;
    }
    if hz == 0 || frames == 0 || frames as u64 * size as u64 > u32::MAX as u64 {
        return INVALID;
    }
    write_bytes(at as *mut u8, 0, VOICE);
    defaults(at, false);
    put(at + ORIGINAL, hz);
    put(at + DRY, hz);
    put(at + FLAGS, flags);
    put(at + FORMAT, code);
    put(at + FRAMES, frames);
    put(at + ID, voice);
    0
}

#[no_mangle]
pub unsafe extern "C" fn close_voice(word: u32, bytes: u32, device: u32, voice: u32) -> i32 {
    let at = checked_voice!(word, bytes, device, voice, false);
    write_bytes(at as *mut u8, 0, VOICE);
    0
}

#[no_mangle]
pub unsafe extern "C" fn reset_device(word: u32, bytes: u32, device: u32) -> i32 {
    require!(check(word, bytes, device, 0, false));
    let at = primary(word, device);
    let voices = get(word as usize * 4 + 12);
    for id in 1..=voices {
        if !vacant(secondary(at, id)) {
            return BAD_STATE;
        }
    }
    write_bytes(at as *mut u8, 0, LISTENER);
    defaults(at, true);
    0
}

// The fields of each interface in vtable order, packed as four-bit word offsets.
// Setters follow the getters in exactly the same order. Field zero denotes the whole record.
const LISTENER_FIELDS: usize = (DISTANCE / 4) << 4 | (DOPPLER / 4) << 8 | (FRONT / 4) << 12
    | (POSITION / 4) << 16 | (ROLLOFF / 4) << 20 | (VELOCITY / 4) << 24;
const BUFFER_FIELDS: usize = (INSIDE / 4) << 4 | (CONE / 4) << 8 | (VOLUME / 4) << 12
    | (MAXIMUM / 4) << 16 | (MINIMUM / 4) << 20 | (MODE / 4) << 24 | (POSITION / 4) << 28;

#[inline]
fn field(listener: bool, index: u32) -> usize {
    if index == 8 {
        return VELOCITY;
    }
    let offsets = if listener { LISTENER_FIELDS } else { BUFFER_FIELDS };
    (offsets >> (index * 4) & 15) * 4
}

// DataView reads a float as a Number before writing it back. Quiet signalling NaNs too.
fn quiet(value: u32) -> u32 {
    if value & 0x7fff_ffff > 0x7f80_0000 { value | 0x0040_0000 } else { value }
}

unsafe fn commit(listener: usize, voices: u32) -> i32 {
    for id in 1..=voices {
        let row = secondary(listener, id);
        if !vacant(row) && !voice_valid(row, id) {
            return BAD_STATE;
        }
    }
    transfer(listener, listener + ACTIVE, SIZE);
    for id in 1..=voices {
        let row = secondary(listener, id);
        if get(row + ID) != 0 {
            transfer(row, row + ACTIVE, SIZE);
        }
    }
    0
}

unsafe fn all(
    word: u32, bytes: u32, row: usize, listener: bool, set: bool, at: u64, grant: u32,
    apply: u32,
) -> i32 {
    if at == 0 {
        return INVALID;
    }
    require!(span(word, bytes, at, grant, 4, NEED_FIRST));
    let source = at as usize;
    if get(source) != SIZE as u32 {
        return INVALID;
    }
    if grant < SIZE as u32 {
        return NEED_FIRST;
    }
    if !set {
        transfer(row + 4, source + 4, SIZE - 4);
        return 0;
    }
    if !parameters(source, listener) {
        return INVALID;
    }
    for i in 1..16 {
        let offset = i * 4;
        let raw = get(source + offset);
        let integer = !listener && matches!(offset, INSIDE | OUTSIDE | VOLUME | MODE);
        put(row + offset, if integer { raw } else { quiet(raw) });
    }
    if apply != DEFERRED {
        transfer(row, row + ACTIVE, SIZE);
    }
    0
}

unsafe fn read_field(
    word: u32, bytes: u32, row: usize, offset: usize, length: u32, pair: bool,
    first: u64, n: u32, second: u64, m: u32,
) -> i32 {
    let optional = pair && length == 4;
    if (first == 0 && (!optional || second == 0)) || (pair && !optional && second == 0) {
        return INVALID;
    }
    if first != 0 {
        require!(span(word, bytes, first, n, length, NEED_FIRST));
    }
    if pair && second != 0 {
        require!(span(word, bytes, second, m, length, NEED_SECOND));
    }
    // Both grants are clear of the row. Where the outputs overlap, the second write wins.
    if first != 0 {
        transfer(row + offset, first as usize, length as usize);
    }
    if pair && second != 0 {
        transfer(row + offset + length as usize, second as usize, length as usize);
    }
    0
}

unsafe fn method(
    word: u32, bytes: u32, row: usize, listener: bool, slot: u32,
    a: u32, b: u32, c: u32, d: u32, e: u32, f: u32, apply: u32,
) -> i32 {
    let count = if listener { 7 } else { 9 };
    if slot < 3 || slot >= 3 + count * 2 {
        return UNSUPPORTED;
    }
    let set = slot >= 3 + count;
    let index = slot - 3 - if set { count } else { 0 };
    if index == 0 {
        return all(word, bytes, row, listener, set, address(a, b), c, apply);
    }
    let offset = field(listener, index);
    let angles = !listener && offset == INSIDE;
    let orientation = listener && offset == FRONT;
    let vector = offset == POSITION || offset == VELOCITY || (!listener && offset == CONE);
    if !set {
        let length = if vector || orientation { 12 } else { 4 };
        return read_field(word, bytes, row, offset, length, angles || orientation,
            address(a, b), c, address(d, e), f);
    }
    let to = row + offset;
    let changed = if orientation || vector {
        if orientation {
            if !orientable(real(a), real(b), real(c), real(d), real(e), real(f)) {
                return INVALID;
            }
            put(to + 12, quiet(d));
            put(to + 16, quiet(e));
            put(to + 20, quiet(f));
        }
        put(to, quiet(a));
        put(to + 4, quiet(b));
        put(to + 8, quiet(c));
        if orientation { 24 } else { 12 }
    } else if angles {
        if a > 360 || b > 360 {
            return INVALID;
        }
        put(to, a);
        put(to + 4, b);
        8
    } else {
        if !listener && offset == MODE && a > DISABLE {
            return INVALID;
        }
        let integer = !listener && (offset == VOLUME || offset == MODE);
        put(to, if integer { a } else { quiet(a) });
        4
    };
    // Only the fields of this call become audible. Other deferred changes remain pending.
    if apply != DEFERRED {
        transfer(to, to + ACTIVE, changed);
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn listener(
    word: u32, bytes: u32, device: u32, slot: u32,
    a: u32, b: u32, c: u32, d: u32, e: u32, f: u32, apply: u32,
) -> i32 {
    require!(check(word, bytes, device, 0, false));
    let row = primary(word, device);
    if slot == 17 {
        return commit(row, get(word as usize * 4 + 12));
    }
    method(word, bytes, row, true, slot, a, b, c, d, e, f, apply)
}

#[no_mangle]
pub unsafe extern "C" fn buffer(
    word: u32, bytes: u32, device: u32, voice: u32, slot: u32,
    a: u32, b: u32, c: u32, d: u32, e: u32, f: u32, apply: u32,
) -> i32 {
    let row = checked_voice!(word, bytes, device, voice, false);
    method(word, bytes, row, false, slot, a, b, c, d, e, f, apply)
}

// IDirectSoundBuffer slots 6-8 and 15-17. Capability checks belong to the COM seam.
#[no_mangle]
pub unsafe extern "C" fn control(
    word: u32, bytes: u32, device: u32, voice: u32, slot: u32,
    value: u32, hi: u32, grant: u32,
) -> i32 {
    let row = checked_voice!(word, bytes, device, voice, false);
    if (6..=8).contains(&slot) {
        let at = address(value, hi);
        if at == 0 {
            return INVALID;
        }
        require!(span(word, bytes, at, grant, 4, NEED_FIRST));
        let offset = if slot == 8 { DRY } else { LEVEL + (slot - 6) as usize * 4 };
        put(at as usize, get(row + offset));
    } else if slot == 17 {
        put(row + DRY, if value == 0 { get(row + ORIGINAL) } else { value });
    } else if slot == 15 || slot == 16 {
        let limit = if slot == 15 { 0 } else { 10000 };
        let level = (value as i32).max(-10000).min(limit);
        put(row + LEVEL + (slot - 15) as usize * 4, level as u32);
    } else {
        return UNSUPPORTED;
    }
    0
}

// All geometry is in f64. Finite f32 inputs and even their cross products can be squared here.
#[inline]
unsafe fn finite(at: usize, fallback: f64) -> f64 {
    let v = float(at);
    if v.is_finite() { v } else { fallback }
}

#[inline]
unsafe fn component(at: usize) -> f64 {
    finite(at, 0.0)
}

#[inline]
fn length(x: f64, y: f64, z: f64) -> f64 {
    sqrtf64(x * x + y * y + z * z)
}

// Only attenuation is needed. Below this floor even a full-scale voice rounds to zero.
fn attenuation(log_gain: f64) -> f64 {
    if log_gain <= -18.0 * LN_2 {
        return 0.0;
    }
    let shifts = (-log_gain / LN_2 + 0.5) as u64;
    let x = log_gain + shifts as f64 * LN_2;
    let mut sum = 1.0;
    for k in (1..=13).rev() {
        sum = 1.0 + sum * x / k as f64;
    }
    sum * f64::from_bits((1023 - shifts) << 52)
}

fn decibels(hundredths: f64) -> f64 {
    if hundredths <= -10000.0 {
        0.0
    } else if hundredths >= 0.0 {
        1.0
    } else {
        attenuation(hundredths * (LN_10 / 2000.0))
    }
}

// ln(ratio), ratio >= 1. The odd series after range reduction has |x| <= 1/3.
fn log_ratio(ratio: f64) -> f64 {
    let exponent = (ratio.to_bits() >> 52) - 1023;
    let fraction = f64::from_bits(ratio.to_bits() - (exponent << 52));
    let x = (fraction - 1.0) / (fraction + 1.0);
    let mut sum = 0.0;
    for i in (0..17).rev() {
        sum = 1.0 / (2 * i + 1) as f64 + x * x * sum;
    }
    exponent as f64 * LN_2 + 2.0 * x * sum
}

unsafe fn range_gain(listener: usize, source: usize, distance: f64) -> f64 {
    let near = finite(source + MINIMUM, 1.0);
    let near = if near > 0.0 { near } else { 1.0 };
    let far = finite(source + MAXIMUM, 1e9).max(near);
    if distance >= far && get(source - ACTIVE + FLAGS) & MUTE != 0 {
        return 0.0;
    }
    let rolloff = finite(listener + ROLLOFF, 1.0).clamp(0.0, 10.0);
    if distance <= near || rolloff == 0.0 {
        return 1.0;
    }
    let ratio = distance.min(far) / near;
    if rolloff == 1.0 { 1.0 / ratio } else { attenuation(-rolloff * log_ratio(ratio)) }
}

// acos by two half angles. atan's argument is at most tan(pi/8).
fn degrees(cosine: f64) -> f64 {
    if cosine == 0.0 {
        return 90.0;
    }
    let c = cosine.abs().min(1.0);
    let t = sqrtf64((1.0 - c) / (1.0 + c));
    let x = t / (1.0 + sqrtf64(1.0 + t * t));
    let mut sum = 0.0;
    for i in (0..21).rev() {
        sum = 1.0 / (2 * i + 1) as f64 - x * x * sum;
    }
    let angle = (4.0 * 180.0 / PI) * x * sum;
    if cosine < 0.0 { 180.0 - angle } else { angle }
}

unsafe fn cone_gain(source: usize, x: f64, y: f64, z: f64) -> f64 {
    let outside = (get(source + VOLUME) as i32).clamp(-10000, 0);
    let inner = get(source + INSIDE) as f64 * 0.5;
    if outside == 0 || inner == 180.0 {
        return 1.0;
    }
    let a = component(source + CONE);
    let b = component(source + CONE + 4);
    let c = component(source + CONE + 8);
    let size = length(a, b, c);
    if size == 0.0 {
        return 1.0;
    }
    // The direction to the listener is the negative of the ray used for pan.
    let angle = degrees(-(a * x + b * y + c * z) / size);
    let outer = get(source + OUTSIDE) as f64 * 0.5;
    if angle <= inner {
        1.0
    } else if angle >= outer {
        decibels(outside as f64)
    } else {
        decibels(outside as f64 * ((angle - inner) / (outer - inner)))
    }
}

unsafe fn lateral(listener: usize, x: f64, y: f64, z: f64) -> f64 {
    let a = component(listener + FRONT);
    let b = component(listener + FRONT + 4);
    let c = component(listener + FRONT + 8);
    let u = component(listener + TOP);
    let v = component(listener + TOP + 4);
    let w = component(listener + TOP + 8);
    let rx = v * c - w * b;
    let ry = w * a - u * c;
    let rz = u * b - v * a;
    let size = length(rx, ry, rz);
    if size == 0.0 { x } else { (rx * x + ry * y + rz * z) / size }
}

unsafe fn radial(at: usize, x: f64, y: f64, z: f64) -> f64 {
    component(at + VELOCITY) * x + component(at + VELOCITY + 4) * y
        + component(at + VELOCITY + 8) * z
}

unsafe fn doppler(
    listener: usize, source: usize, head: bool, x: f64, y: f64, z: f64,
) -> f64 {
    const SPEED: f64 = 343.0;
    let units = finite(listener + DISTANCE, 1.0);
    let units = if units > 0.0 { units } else { 1.0 };
    let scale = finite(listener + DOPPLER, 1.0).clamp(0.0, 10.0) * units;
    let observer = if head { 0.0 } else { radial(listener, x, y, z) * scale };
    let emitter = radial(source, x, y, z) * scale;
    let limit = SPEED * 0.99;
    (SPEED + observer.clamp(-limit, limit)) / (SPEED + emitter.clamp(-limit, limit))
}

#[inline]
fn fixed(unit: f64) -> u32 {
    (unit * GAIN_SCALE as f64 + 0.5) as u32
}

// Recompute from the active pair even when the ordinary buffer controls haven't changed.
#[inline(always)]
unsafe fn mix(primary: usize, row: usize) -> (u32, u32, u32, u32) {
    let listener = primary + ACTIVE;
    let source = row + ACTIVE;
    let mut gain = decibels(get(row + LEVEL) as i32 as f64);
    let pan = get(row + PAN) as i32;
    let mut left = decibels(-pan.max(0) as f64);
    let mut right = decibels(pan.min(0) as f64);
    let mut rate = get(row + DRY) as f64;
    let mode = get(source + MODE);
    if mode != DISABLE {
        let head = mode == HEAD;
        let mut x = component(source + POSITION);
        let mut y = component(source + POSITION + 4);
        let mut z = component(source + POSITION + 8);
        if !head {
            x -= component(listener + POSITION);
            y -= component(listener + POSITION + 4);
            z -= component(listener + POSITION + 8);
        }
        let distance = length(x, y, z);
        gain *= range_gain(listener, source, distance);
        if distance > 0.0 {
            x /= distance;
            y /= distance;
            z /= distance;
            let side = if head { x } else { lateral(listener, x, y, z) };
            left *= 1.0 - side.clamp(0.0, 1.0);
            right *= 1.0 + side.clamp(-1.0, 0.0);
            gain *= cone_gain(source, x, y, z);
            rate *= doppler(listener, source, head, x, y, z);
        }
    }
    (((rate + 0.5) as u32).max(1), fixed(gain), fixed(1.0 - left), fixed(1.0 - right))
}

// The engine owns this private slot image. Only the seqlock's writer may publish it.
#[no_mangle]
pub unsafe extern "C" fn project(
    word: u32, bytes: u32, device: u32, voice: u32, lo: u32, hi: u32, grant: u32,
) -> i32 {
    let row = checked_voice!(word, bytes, device, voice, false);
    let at = address(lo, hi);
    require!(span(word, bytes, at, grant, (ENGINE_WORDS * 4) as u32, NEED_FIRST));
    let at = at as usize;
    if get(at + CHANNELS * 4) != 1 || get(at + BITS * 4) != get(row + FORMAT) {
        return UNSUPPORTED;
    }
    let (rate, gain, left, right) = mix(primary(word, device), row);
    put(at + RATE * 4, rate);
    put(at + GAIN * 4, gain);
    put(at + LEFT_CUT * 4, left);
    put(at + RIGHT_CUT * 4, right);
    0
}

#[no_mangle]
pub unsafe extern "C" fn seek(
    word: u32, bytes: u32, device: u32, voice: u32, frame: u32,
) -> i32 {
    let row = checked_voice!(word, bytes, device, voice, false);
    if frame >= get(row + FRAMES) {
        return INVALID;
    }
    put(row + FRAME, frame);
    write_unaligned((row + FRACTION) as *mut f64, 0.0);
    0
}

#[inline(always)]
unsafe fn sample(at: usize, code: u32) -> f64 {
    match code {
        8 => (*(at as *const u8) as f64 - 128.0) / 128.0,
        16 => read_unaligned(at as *const i16) as f64 / 32768.0,
        24 => {
            let low = read_unaligned(at as *const u16) as i32;
            let high = *((at + 2) as *const i8) as i32;
            (low | high << 16) as f64 / 8388608.0
        }
        32 => get(at) as i32 as f64 / 2147483648.0,
        _ => component(at),
    }
}

// One complete, pinned mono buffer. The output is interleaved stereo f32.
// A short one-shot returns the number of frames made, leaving the suffix untouched.
#[no_mangle]
pub unsafe extern "C" fn render(
    word: u32, bytes: u32, device: u32, voice: u32, lo: u32, hi: u32, available: u32,
    out_lo: u32, out_hi: u32, capacity: u32, count: u32, output_rate: u32, looping: u32,
) -> i32 {
    let row = checked_voice!(word, bytes, device, voice, false);
    let fraction = (row + FRACTION) as *mut f64;
    let frames = get(row + FRAMES);
    let mut first = get(row + FRAME);
    if count == 0 || (first == frames && looping == 0) {
        return 0;
    }
    if output_rate == 0 || looping > 1 || count > u32::MAX / 8 {
        return INVALID;
    }
    let source = address(lo, hi);
    let dest = address(out_lo, out_hi);
    let code = get(row + FORMAT);
    let stride = width(code);
    require!(span(word, bytes, source, available, frames * stride, NEED_FIRST));
    require!(span(word, bytes, dest, capacity, count * 8, NEED_SECOND));
    if overlaps(source, available, dest, capacity) {
        return BAD_RANGE;
    }
    let (rate, gain, left, right) = mix(primary(word, device), row);
    let step = rate as f64 / output_rate as f64;
    let advance = step as u32;
    let residual = step - advance as f64;
    let mut blend = read_unaligned(fraction);
    let level = gain as f64 / GAIN_SCALE as f64;
    let l = level * (1.0 - left as f64 / GAIN_SCALE as f64);
    let r = level * (1.0 - right as f64 / GAIN_SCALE as f64);
    if first == frames {
        first = 0;
    }
    let mut made = 0;
    while made < count {
        let mut value = 0.0;
        if gain != 0 {
            value = sample(source as usize + (first * stride) as usize, code);
            if blend != 0.0 {
                let next = if first + 1 < frames { first + 1 }
                    else if looping != 0 { 0 } else { first };
                let other = sample(source as usize + (next * stride) as usize, code);
                value = value * (1.0 - blend) + other * blend;
            }
        }
        let out = dest as usize + (made * 8) as usize;
        write_unaligned(out as *mut f32, (value * l) as f32);
        write_unaligned((out + 4) as *mut f32, (value * r) as f32);
        made += 1;
        // Keep sub-frame precision even near the last frame of a long buffer.
        blend += residual;
        let carry = blend as u32;
        blend -= carry as f64;
        let next = first as u64 + advance as u64 + carry as u64;
        if next >= frames as u64 {
            if looping == 0 {
                first = frames;
                blend = 0.0;
                break;
            }
            // Even the largest DWORD rate can span many laps in one output frame.
            first = (next % frames as u64) as u32;
        } else {
            first = next as u32;
        }
    }
    put(row + FRAME, first);
    write_unaligned(fraction, blend);
    made as i32
}
