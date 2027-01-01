/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! One exclusive player. A call runs up to the next synchronous effect of player.js.

#![no_std]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::f64::consts::{LN_10, LN_2};
use core::mem::size_of;
use core::ptr::{copy, copy_nonoverlapping, read_unaligned, write_bytes, write_unaligned};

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
    BAD_STATE: i32 = -1, BAD_RANGE: i32 = -2, INVALID: i32 = -3, NEED_STATE: i32 = -4,
    NEED_ITEMS: i32 = -5, NEED_PCM: i32 = -6, NEED_OUTPUT: i32 = -7, BUSY: i32 = -8,
    BAD_REPLY: i32 = -9, FULL: i32 = -10, DUPLICATE: i32 = -11,
    DONE: i32 = 0, WORK: i32 = 1, THREW: i32 = 2,
    OK: u32 = 0, RETRY: u32 = 1, THROW: u32 = 2,
    START: u32 = 1, TICK: u32 = 2, ADVANCE: u32 = 3, STOP: u32 = 4,
    DISCARD: u32 = 5, PAUSE: u32 = 6, RESUME: u32 = 7,
    ALL: u32 = 0, BY_ID: u32 = 1, BY_STATE: u32 = 2, BY_SEGMENT: u32 = 3, BY_OBJECT: u32 = 4,
    CLOCK: u32 = 1, BEGIN: u32 = 2, LOOP: u32 = 3, ALMOST: u32 = 4, END: u32 = 5,
    OPEN: u32 = 6, ON_VOICE: u32 = 7, PENDING: u32 = 8, FEED: u32 = 9,
    FINISH: u32 = 10, CANCEL: u32 = 11, RELEASE: u32 = 12, RETAIN: u32 = 13,

    HEADER: usize = 112, USED: usize = 16, PLAYING: usize = 20, OPENED: usize = 24,
    FED_BYTES: usize = 32, ENDED: usize = 40, OBSERVER: usize = 48, PAUSED: usize = 52,
    SERIAL: usize = 56, WAIT: usize = 60, CURRENT: usize = 64, ACTION: usize = 68,
    SELECT: usize = 72, TARGET: usize = 76, OUTPUT: usize = 80, INDEX: usize = 84,
    NOW: usize = 88, OFFER: usize = 96, STOPPING: usize = 100, FAILED: usize = 104,

    VOICE: usize = 96, ID: usize = 0, STATE: usize = 4, SEGMENT: usize = 8,
    LISTENER: usize = 12, COUNT: usize = 16, TRACKS: usize = 20,
    NOTIFIED: usize = 24, ALMOST_ENDED: usize = 28, STARTED_AT: usize = 32,
    DELAY: usize = 40, PLAYS: usize = 48, VOLUME: usize = 56, PREPARE: usize = 64,
    LENGTH: usize = 72, CYCLE: usize = 80, HELD: usize = 88,

    DESCRIPTOR: usize = 44, TIME: usize = 0, GAIN: usize = 8, RATE: usize = 16,
    CHANNELS: usize = 20, WAVE: usize = 24, SAMPLES: usize = 28, BYTES: usize = 36,
    GRANT: usize = 40, ITEM: usize = 72, STARTED: usize = 44, TRACK: usize = 48,
    AT: usize = 52, ORDER: usize = 56, POSITION: usize = 60, MIXER: usize = 64,

    COMMAND: usize = 96, KIND: usize = 0, TOKEN: usize = 4, WHO: usize = 8,
    OBJECT: usize = 12, SOURCE: usize = 16, CALLBACK: usize = 20,
    CLOCK_MS: usize = 24, PASS: usize = 32, WHICH: usize = 40, HANDLE: usize = 44,
    DEVICE: usize = 48, RESOURCE: usize = 52, HZ: usize = 56, LANES: usize = 60,
    LEVEL: usize = 64, PCM: usize = 72, SIZE: usize = 80, OFFSET: usize = 84,
    AMOUNT: usize = 88, BITS: usize = 92, WHOLE: usize = 94,
}

const MAGIC: u32 = 0x444d5000 | VERSION;
const SEAL: usize = 108;
const NEXT: u32 = 14;
const TURN: u32 = 15;
const RESET: u32 = 16;
const CHECK: u32 = 17;
const SCAN: u32 = 18;
const REMOVE: u32 = 19;

#[inline]
fn address(lo: u32, hi: u32) -> u64 {
    lo as u64 | (hi as u64) << 32
}

#[inline]
fn valid(a: u64, n: u32) -> bool {
    let end = (wasm::memory_size::<0>() as u64) << 16;
    a != 0 && a as usize as u64 == a && a <= end && n as u64 <= end - a
}

#[inline]
fn overlaps(a: u64, n: u32, b: u64, m: u32) -> bool {
    n != 0 && m != 0 && a < b + m as u64 && b < a + n as u64
}

#[inline]
unsafe fn get(a: usize) -> u32 {
    read_unaligned(a as *const u32)
}

#[inline]
unsafe fn put(a: usize, n: u32) {
    write_unaligned(a as *mut u32, n);
}

#[inline]
unsafe fn number(a: usize) -> f64 {
    read_unaligned(a as *const f64)
}

#[inline]
unsafe fn save(a: usize, n: f64) {
    write_unaligned(a as *mut f64, n);
}

#[inline]
unsafe fn clear(a: usize, n: usize) {
    write_bytes(a as *mut u8, 0, n);
}

#[inline]
unsafe fn samples(item: usize) -> u64 {
    address(get(item + SAMPLES), get(item + SAMPLES + 4))
}

#[inline]
unsafe fn item(v: usize, i: u32) -> usize {
    v + VOICE + i as usize * ITEM
}

#[inline]
unsafe fn ordered(v: usize, i: u32) -> u32 {
    get(item(v, i) + ORDER)
}

#[inline]
unsafe fn row(v: usize) -> usize {
    VOICE + get(v + COUNT) as usize * ITEM
}

#[inline]
fn whole(x: f64) -> f64 {
    if x < 4503599627370496.0 { x as u64 as f64 } else { x }
}

// Reduce to half a binary exponent. Only the final scaling can overflow.
#[no_mangle]
pub extern "C" fn volume_to_gain(volume: f64) -> f64 {
    if volume <= -9600.0 {
        return 0.0;
    }
    let x = volume / 2000.0;
    if x > 309.0 {
        return f64::INFINITY;
    }
    let z = x * LN_10;
    let k = (z / LN_2 + if z < 0.0 { -0.5 } else { 0.5 }) as i32;
    let r = z - k as f64 * LN_2;
    let mut y = 1.0;
    let mut n = 15;
    while n > 0 {
        y = 1.0 + r * y / n as f64;
        n -= 1;
    }
    if k > 1023 {
        y *= 2.0;
    }
    y * f64::from_bits(((k.min(1023) + 1023) as u64) << 52)
}

#[no_mangle]
pub extern "C" fn state_bytes(voices: u32, items: u32) -> i32 {
    let n = HEADER as u64 + voices as u64 * VOICE as u64 + items as u64 * ITEM as u64;
    if n > i32::MAX as u64 { BAD_RANGE } else { n as i32 }
}

// Guard the continuation and the IDs it addresses. Check USED before following it.
unsafe fn seal(p: usize) -> u32 {
    let mut value = MAGIC;
    let mut i = 0;
    while i < SEAL {
        value = value.rotate_left(7) ^ get(p + i);
        i += 4;
    }
    let used = get(p + USED) as usize;
    i = HEADER;
    while i < used {
        value = value.rotate_left(7).wrapping_add(get(p + i));
        i += 4;
    }
    value
}

#[no_mangle]
pub unsafe extern "C" fn init(lo: u32, hi: u32, bytes: u32, observer: u32) -> i32 {
    let a = address(lo, hi);
    if !valid(a, bytes) || bytes > i32::MAX as u32 {
        return BAD_RANGE;
    }
    if bytes < HEADER as u32 {
        return NEED_STATE;
    }
    let p = a as usize;
    clear(p, bytes as usize);
    put(p, MAGIC);
    put(p + 4, lo);
    put(p + 8, hi);
    put(p + 12, bytes);
    put(p + USED, HEADER as u32);
    put(p + OBSERVER, observer);
    put(p + SEAL, seal(p));
    DONE
}

unsafe fn descriptor(d: usize) -> bool {
    number(d + TIME).is_finite() && number(d + GAIN).is_finite()
        && get(d + RATE) > 0 && (1..=65535).contains(&get(d + CHANNELS))
}

unsafe fn binding(p: usize, d: usize, out: u64, grant: u32) -> bool {
    let a = samples(d);
    let n = get(d + GRANT);
    (a == 0 && n == 0 || valid(a, n))
        && !overlaps(a, n, p as u64, get(p + 12)) && !overlaps(a, n, out, grant)
}

unsafe fn voice_ok(v: usize) -> bool {
    let cycle = number(v + CYCLE);
    let plays = number(v + PLAYS);
    let length = number(v + LENGTH);
    get(v + ID) != 0 && get(v + TRACKS) <= get(v + COUNT)
        && get(v + HELD) <= get(v + COUNT) && get(v + NOTIFIED) <= 1
        && get(v + ALMOST_ENDED) <= 1 && number(v + STARTED_AT).is_finite()
        && number(v + DELAY).is_finite() && number(v + DELAY) >= 0.0
        && number(v + PREPARE).is_finite() && number(v + PREPARE) >= 0.0
        && number(v + VOLUME).is_finite() && plays > 0.0 && length.is_finite()
        && (cycle == -1.0 || cycle >= 0.0 && cycle < plays && whole(cycle) == cycle)
        && (get(v + ALMOST_ENDED) == 0 || plays.is_finite() && cycle == plays - 1.0)
}

unsafe fn items_ok(v: usize) -> bool {
    let count = get(v + COUNT);
    let tracks = get(v + TRACKS);
    for i in 0..count {
        let d = item(v, i);
        let pos = get(d + POSITION);
        if !descriptor(d) || get(d + STARTED) > 1 || get(d + AT) > get(d + BYTES)
            || get(d + BYTES) > get(d + GRANT)
            || (i < tracks && (ordered(v, i) >= count
                || get(item(v, ordered(v, i)) + POSITION) != i + 1))
            || (i >= tracks && ordered(v, i) != 0)
            || (pos == 0 && (get(d + TRACK) != 0 || get(d + AT) != 0 || get(d + MIXER) != 0))
            || (pos != 0 && (pos > tracks || ordered(v, pos - 1) != i
                || get(d + TRACK) == 0 || get(d + MIXER) == 0))
        {
            return false;
        }
    }
    true
}

unsafe fn validate(a: u64, bytes: u32, out: u64, grant: u32, writing: bool) -> i32 {
    if !valid(a, bytes) || bytes > i32::MAX as u32 {
        return BAD_RANGE;
    }
    if bytes < HEADER as u32 {
        return NEED_STATE;
    }
    let p = a as usize;
    if get(p) != MAGIC || address(get(p + 4), get(p + 8)) != a {
        return BAD_STATE;
    }
    if bytes < get(p + 12) {
        return NEED_STATE;
    }
    let used = get(p + USED) as usize;
    let wait = get(p + WAIT);
    if bytes != get(p + 12) || used < HEADER || used > bytes as usize || used & 7 != 0
        || get(p + SEAL) != seal(p) || wait > RETAIN
        || get(p + PAUSED) > 1 || get(p + STOPPING) > 1 || get(p + FAILED) > 2
    {
        return BAD_STATE;
    }
    if writing {
        if !valid(out, grant) || overlaps(a, bytes, out, grant) {
            return BAD_RANGE;
        }
        if grant < COMMAND as u32 {
            return NEED_OUTPUT;
        }
    }
    let mut cursor = HEADER;
    let mut voices = 0;
    let mut current = false;
    while cursor < used {
        let v = p + cursor;
        if used - cursor < VOICE || get(v + COUNT) as usize > (used - cursor - VOICE) / ITEM
            || !voice_ok(v) || !items_ok(v)
        {
            return BAD_STATE;
        }
        let count = get(v + COUNT);
        for i in 0..count {
            let d = item(v, i);
            if !binding(p, d, 0, 0) {
                return BAD_STATE;
            }
            if overlaps(samples(d), get(d + GRANT), out, grant) {
                return BAD_RANGE;
            }
        }
        if cursor == get(p + CURRENT) as usize {
            current = true;
            let index = get(p + INDEX);
            if (matches!(wait, OPEN | ON_VOICE | RETAIN | RELEASE) && index >= count)
                || (matches!(wait, PENDING | FEED | FINISH | CANCEL) && index >= get(v + TRACKS))
            {
                return BAD_STATE;
            }
            if matches!(wait, OPEN | ON_VOICE) {
                let d = item(v, index);
                if get(v + TRACKS) >= count || get(d + STARTED) == 0 || get(d + TRACK) != 0
                    || get(p + OUTPUT) == 0 || (wait == ON_VOICE && get(p + OFFER) == 0)
                {
                    return BAD_STATE;
                }
            }
            if wait == FEED {
                let d = item(v, ordered(v, index));
                if get(p + OFFER) == 0 || get(p + OFFER) > get(d + BYTES) - get(d + AT) {
                    return BAD_STATE;
                }
            }
        }
        cursor += row(v);
        voices += 1;
    }
    if voices != get(p + PLAYING) + get(p + STOPPING) || current != (wait != 0) {
        return BAD_STATE;
    }
    DONE
}

#[inline]
unsafe fn matches_voice(v: usize, select: u32, target: u32) -> bool {
    select == ALL || select == BY_ID && get(v + ID) == target
        || (select == BY_STATE || select == BY_OBJECT) && get(v + STATE) == target
        || (select == BY_SEGMENT || select == BY_OBJECT) && get(v + SEGMENT) == target
}

unsafe fn find(p: usize, select: u32, target: u32, mut skip: u32) -> i32 {
    let mut at = HEADER;
    while at < get(p + USED) as usize {
        let v = p + at;
        if (at != get(p + CURRENT) as usize || get(p + STOPPING) == 0)
            && matches_voice(v, select, target)
        {
            if skip == 0 {
                return at as i32;
            }
            skip -= 1;
        }
        at += row(v);
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn voice(
    lo: u32, hi: u32, bytes: u32, select: u32, target: u32, skip: u32,
) -> i32 {
    let a = address(lo, hi);
    let status = validate(a, bytes, 0, 0, false);
    if status != DONE {
        return status;
    }
    if select > BY_OBJECT {
        return INVALID;
    }
    find(a as usize, select, target, skip)
}

unsafe fn in_use(p: usize, track: u32) -> bool {
    let mut at = HEADER;
    while at < get(p + USED) as usize {
        let v = p + at;
        for i in 0..get(v + TRACKS) {
            if get(item(v, ordered(v, i)) + TRACK) == track {
                return true;
            }
        }
        at += row(v);
    }
    false
}

unsafe fn attach(v: usize, i: u32, track: u32, mixer: u32) {
    let d = item(v, i);
    let n = get(v + TRACKS);
    put(d + TRACK, track);
    put(d + MIXER, mixer);
    put(d + POSITION, n + 1);
    put(item(v, n) + ORDER, i);
    put(v + TRACKS, n + 1);
}

// The order vector shares storage with the item rows but follows actual open order.
unsafe fn detach(v: usize) {
    for i in 0..get(v + COUNT) {
        clear(item(v, i) + TRACK, ITEM - TRACK);
    }
    put(v + TRACKS, 0);
}

unsafe fn remove(p: usize, at: usize) {
    let used = get(p + USED) as usize;
    let size = row(p + at);
    let tail = used - at - size;
    if tail != 0 {
        copy((p + at + size) as *const u8, (p + at) as *mut u8, tail);
    }
    clear(p + (used - size), size);
    put(p + USED, (used - size) as u32);
}

unsafe fn done(p: usize, answer: i32) -> i32 {
    clear(p + WAIT, SEAL - WAIT);
    put(p + SEAL, seal(p));
    answer
}

unsafe fn command(p: usize, out: usize, v: usize, kind: u32, index: u32) -> i32 {
    let token = get(p + SERIAL).wrapping_add(1).max(1);
    put(p + SERIAL, token);
    put(p + WAIT, kind);
    put(p + INDEX, index);
    put(p + SEAL, seal(p));

    clear(out, COMMAND);
    put(out + KIND, kind);
    put(out + TOKEN, token);
    put(out + WHO, get(v + ID));
    put(out + OBJECT, get(v + STATE));
    put(out + SOURCE, get(v + SEGMENT));
    save(out + CLOCK_MS, number(p + NOW));
    save(out + PASS, number(v + CYCLE));
    if matches!(kind, BEGIN | LOOP | ALMOST | END) {
        put(out + CALLBACK, get(v + LISTENER));
    } else if kind != CLOCK {
        let i = if matches!(kind, PENDING | FEED | FINISH | CANCEL) {
            ordered(v, index)
        } else {
            index
        };
        let d = item(v, i);
        put(out + WHICH, i);
        put(out + RESOURCE, get(d + WAVE));
        if !matches!(kind, RELEASE | RETAIN) {
            let opening = matches!(kind, OPEN | ON_VOICE);
            put(out + DEVICE, if opening { get(p + OUTPUT) } else { get(d + MIXER) });
            if kind == ON_VOICE {
                put(out + CALLBACK, get(p + OBSERVER));
                put(out + HANDLE, get(p + OFFER));
            } else {
                put(out + HANDLE, get(d + TRACK));
            }
            put(out + HZ, get(d + RATE));
            put(out + LANES, get(d + CHANNELS));
            save(out + LEVEL, number(d + GAIN) * number(v + VOLUME));
            put(out + PCM, get(d + SAMPLES));
            put(out + PCM + 4, get(d + SAMPLES + 4));
            put(out + SIZE, get(d + BYTES));
            put(out + OFFSET, get(d + AT));
            if kind == FEED {
                put(out + AMOUNT, get(p + OFFER));
            }
            put(out + BITS, 16 | (1 << 16));
        }
    }
    WORK
}

#[inline]
unsafe fn elapsed(p: usize, v: usize) -> f64 {
    number(p + NOW) - number(v + STARTED_AT) - number(v + DELAY)
}

#[inline]
unsafe fn into(p: usize, v: usize) -> f64 {
    elapsed(p, v) - number(v + CYCLE) * number(v + LENGTH)
}

unsafe fn stopping(p: usize) {
    put(p + STOPPING, 1);
    put(p + PLAYING, get(p + PLAYING) - 1);
}

// Internal phases never escape. Only a command which needs another owner suspends the turn.
unsafe fn drive(p: usize, out: usize, mut phase: u32, mut i: u32) -> i32 {
    let action = get(p + ACTION);
    loop {
        let cursor = get(p + CURRENT) as usize;
        if cursor == get(p + USED) as usize {
            return done(p, DONE);
        }
        let v = p + cursor;
        if phase == NEXT {
            if action == START || action == ADVANCE {
                return done(p, DONE);
            }
            put(p + CURRENT, (cursor + row(v)) as u32);
            phase = CHECK;
            continue;
        }
        if phase == CHECK {
            if !matches_voice(v, get(p + SELECT), get(p + TARGET)) {
                phase = NEXT;
                continue;
            }
            i = 0;
            if action == STOP {
                stopping(p);
                phase = CANCEL;
            } else {
                save(p + NOW, 0.0);
                return command(p, out, v, CLOCK, 0);
            }
        }
        if phase == RETAIN {
            while i < get(v + COUNT) {
                if get(item(v, i) + WAVE) != 0 {
                    return command(p, out, v, RETAIN, i);
                }
                i += 1;
            }
            put(v + HELD, i);
            phase = CHECK;
            continue;
        }
        let length = number(v + LENGTH);
        let plays = number(v + PLAYS);
        if phase == TURN {
            let age = elapsed(p, v);
            if age < 0.0 {
                phase = NEXT;
                continue;
            }
            if length > 0.0 {
                let cycle = whole(age / length);
                if cycle >= plays {
                    phase = END;
                } else if cycle != number(v + CYCLE) {
                    if number(v + CYCLE) >= 0.0 && get(v + LISTENER) != 0 {
                        return command(p, out, v, LOOP, 0);
                    }
                    phase = RESET;
                } else {
                    phase = BEGIN;
                }
            } else {
                save(v + CYCLE, 0.0);
                phase = BEGIN;
            }
        }
        if phase == RESET {
            save(v + CYCLE, whole(elapsed(p, v) / length));
            put(v + ALMOST_ENDED, 0);
            for j in 0..get(v + COUNT) {
                put(item(v, j) + STARTED, 0);
            }
            phase = CANCEL;
            i = 0;
        }
        if matches!(phase, FINISH | CANCEL) {
            if i < get(v + TRACKS) {
                return command(p, out, v, phase, i);
            }
            detach(v);
            i = 0;
            phase = if get(p + STOPPING) != 0 { RELEASE } else { BEGIN };
        }
        if phase == BEGIN {
            if get(v + NOTIFIED) == 0 {
                put(v + NOTIFIED, 1);
                if get(v + LISTENER) != 0 {
                    return command(p, out, v, BEGIN, 0);
                }
            }
            phase = ALMOST;
        }
        if phase == ALMOST {
            if length <= 0.0 {
                phase = END;
            } else {
                if plays.is_finite() && number(v + CYCLE) == plays - 1.0
                    && length - into(p, v) <= number(v + PREPARE) && get(v + ALMOST_ENDED) == 0
                {
                    put(v + ALMOST_ENDED, 1);
                    if get(v + LISTENER) != 0 {
                        return command(p, out, v, ALMOST, 0);
                    }
                }
                phase = SCAN;
                i = 0;
            }
        }
        if phase == END {
            if get(v + LISTENER) != 0 {
                return command(p, out, v, END, 0);
            }
            stopping(p);
            phase = FINISH;
            i = 0;
            continue;
        }
        if phase == SCAN {
            let time = into(p, v);
            while i < get(v + COUNT) {
                let d = item(v, i);
                if get(d + STARTED) == 0 && time >= number(d + TIME) {
                    put(d + STARTED, 1);
                    if get(p + OUTPUT) != 0 {
                        return command(p, out, v, OPEN, i);
                    }
                }
                i += 1;
            }
            phase = PENDING;
            i = 0;
        }
        if phase == PENDING {
            while i < get(v + TRACKS) {
                let d = item(v, ordered(v, i));
                if get(d + AT) < get(d + BYTES) {
                    return command(p, out, v, PENDING, i);
                }
                i += 1;
            }
            phase = NEXT;
            continue;
        }
        if phase == RELEASE {
            while i < get(v + HELD) {
                if get(item(v, i) + WAVE) != 0 {
                    return command(p, out, v, RELEASE, i);
                }
                i += 1;
            }
            phase = REMOVE;
        }
        if phase == REMOVE {
            if get(p + FAILED) != 2 {
                save(p + ENDED, number(p + ENDED) + 1.0);
            }
            remove(p, cursor);
            put(p + STOPPING, 0);
            if get(p + FAILED) != 0 {
                return done(p, THREW);
            }
            if action != TICK && action != STOP {
                return done(p, DONE);
            }
            phase = CHECK;
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn start(
    lo: u32, hi: u32, bytes: u32, id: u32, state: u32, segment: u32, listener: u32,
    started_at: f64, delay: f64, plays: f64, volume: f64, prepare: f64, length: f64,
    src_lo: u32, src_hi: u32, size: u32, count: u32, retain: u32,
    dst_lo: u32, dst_hi: u32, grant: u32,
) -> i32 {
    let a = address(lo, hi);
    let list = address(src_lo, src_hi);
    let out = address(dst_lo, dst_hi);
    let status = validate(a, bytes, out, grant, true);
    if status != DONE {
        return status;
    }
    let p = a as usize;
    if get(p + WAIT) != 0 {
        return BUSY;
    }
    if id == 0 || !started_at.is_finite() || !delay.is_finite() || !volume.is_finite()
        || !prepare.is_finite() || !length.is_finite() || retain > 1
    {
        return INVALID;
    }
    if find(p, BY_ID, id, 0) != 0 {
        return DUPLICATE;
    }
    let used = get(p + USED);
    if used as u64 + VOICE as u64 + count as u64 * ITEM as u64 > bytes as u64 {
        return FULL;
    }
    if (!(list == 0 && size == 0) && !valid(list, size))
        || overlaps(list, size, a, bytes) || overlaps(list, size, out, grant)
    {
        return BAD_RANGE;
    }
    if (size as u64) < count as u64 * DESCRIPTOR as u64 {
        return NEED_ITEMS;
    }
    for i in 0..count {
        let d = list as usize + i as usize * DESCRIPTOR;
        if !descriptor(d) {
            return INVALID;
        }
        if !binding(p, d, out, grant) {
            return BAD_RANGE;
        }
        if get(d + GRANT) < get(d + BYTES) {
            return NEED_PCM;
        }
    }

    let v = p + used as usize;
    clear(v, VOICE + count as usize * ITEM);
    put(v + ID, id);
    put(v + STATE, state);
    put(v + SEGMENT, segment);
    put(v + LISTENER, listener);
    put(v + COUNT, count);
    save(v + STARTED_AT, started_at);
    save(v + DELAY, delay.max(0.0));
    save(v + PLAYS, if plays > 0.0 { plays } else { 1.0 });
    save(v + VOLUME, volume);
    save(v + PREPARE, prepare.max(0.0));
    save(v + LENGTH, length);
    save(v + CYCLE, -1.0);
    for i in 0..count {
        let d = list as usize + i as usize * DESCRIPTOR;
        copy_nonoverlapping(d as *const u8, item(v, i) as *mut u8, DESCRIPTOR);
    }
    put(p + USED, used + row(v) as u32);
    put(p + PLAYING, get(p + PLAYING) + 1);
    put(p + CURRENT, used);
    put(p + ACTION, START);
    if retain == 0 {
        put(v + HELD, count);
    }
    drive(p, out as usize, if retain == 0 { CHECK } else { RETAIN }, 0)
}

#[inline]
unsafe fn clock_ok(v: usize, now: f64) -> bool {
    let age = now - number(v + STARTED_AT) - number(v + DELAY);
    now.is_finite() && age.is_finite()
}

#[no_mangle]
pub unsafe extern "C" fn run(
    lo: u32, hi: u32, bytes: u32, action: u32, select: u32, target: u32, mixer: u32, now: f64,
    dst_lo: u32, dst_hi: u32, grant: u32,
) -> i32 {
    let a = address(lo, hi);
    let out = address(dst_lo, dst_hi);
    let status = validate(a, bytes, out, grant, true);
    if status != DONE {
        return status;
    }
    let p = a as usize;
    if get(p + WAIT) != 0 {
        return BUSY;
    }
    if !(TICK..=RESUME).contains(&action) || select > BY_OBJECT
        || (action == ADVANCE && select != BY_ID)
        || (action != ADVANCE && action != STOP && select != ALL)
        || (select == ALL && target != 0) || (action != ADVANCE && (mixer != 0 || now != 0.0))
    {
        return INVALID;
    }
    if action == DISCARD {
        let rows = get(p + USED) as usize - HEADER;
        if rows != 0 {
            clear(p + HEADER, rows);
        }
        put(p + USED, HEADER as u32);
        put(p + PLAYING, 0);
        return done(p, DONE);
    }
    if action == PAUSE || action == RESUME {
        put(p + PAUSED, (action == PAUSE) as u32);
        return done(p, DONE);
    }
    if action == TICK && get(p + PAUSED) != 0 {
        return DONE;
    }
    let mut at = HEADER as u32;
    if action == ADVANCE {
        at = find(p, BY_ID, target, 0) as u32;
        if at == 0 || !clock_ok(p + at as usize, now) {
            return INVALID;
        }
    }
    put(p + ACTION, action);
    put(p + SELECT, select);
    put(p + TARGET, target);
    put(p + CURRENT, at);
    put(p + OUTPUT, mixer);
    save(p + NOW, now);
    drive(p, out as usize, if action == ADVANCE { TURN } else { CHECK }, 0)
}

// Opening may throw partway through start. Its catch stops only the new voice.
// A failed keep has acquired just a prefix and has not yet started a voice.
unsafe fn failed(p: usize, out: usize, kind: u32) -> i32 {
    if get(p + STOPPING) != 0 {
        remove(p, get(p + CURRENT) as usize);
        return done(p, THREW);
    }
    if get(p + ACTION) != START {
        return done(p, THREW);
    }
    put(p + FAILED, if kind == RETAIN { 2 } else { 1 });
    stopping(p);
    drive(p, out, CANCEL, 0)
}

#[no_mangle]
pub unsafe extern "C" fn reply(
    lo: u32, hi: u32, bytes: u32, token: u32, kind: u32, result: u32,
    x: u32, y: u32, now: f64, dst_lo: u32, dst_hi: u32, grant: u32,
) -> i32 {
    let a = address(lo, hi);
    let out = address(dst_lo, dst_hi);
    let status = validate(a, bytes, out, grant, true);
    if status != DONE {
        return status;
    }
    let p = a as usize;
    if kind == 0 || kind != get(p + WAIT) || token != get(p + SERIAL) || result > THROW {
        return BAD_REPLY;
    }
    if result == RETRY {
        return BUSY;
    }
    let v = p + get(p + CURRENT) as usize;
    let i = get(p + INDEX);
    let dest = out as usize;
    if result == THROW {
        if kind == CANCEL && get(p + STOPPING) == 0 {
            return BAD_REPLY;
        }
        return failed(p, dest, kind);
    }
    if (kind != CLOCK && now != 0.0) || (kind != PENDING && y != 0)
        || (!matches!(kind, CLOCK | OPEN | PENDING | FEED) && x != 0)
    {
        return BAD_REPLY;
    }
    if kind == CLOCK {
        if !clock_ok(v, now) {
            return BAD_REPLY;
        }
        put(p + OUTPUT, x);
        save(p + NOW, now);
        return drive(p, dest, TURN, 0);
    }
    if kind == RETAIN {
        put(v + HELD, i + 1);
        return drive(p, dest, RETAIN, i + 1);
    }
    if kind == LOOP {
        return drive(p, dest, RESET, 0);
    }
    if kind == BEGIN {
        return drive(p, dest, ALMOST, 0);
    }
    if kind == ALMOST {
        return drive(p, dest, SCAN, 0);
    }
    if kind == END {
        stopping(p);
        return drive(p, dest, FINISH, 0);
    }
    if kind == OPEN {
        if x == 0 || in_use(p, x) {
            return BAD_REPLY;
        }
        let d = item(v, i);
        save(p + OPENED, number(p + OPENED) + 1.0);
        save(p + FED_BYTES, number(p + FED_BYTES) + get(d + BYTES) as f64);
        if get(p + OBSERVER) != 0 {
            put(p + OFFER, x);
            return command(p, dest, v, ON_VOICE, i);
        }
        attach(v, i, x, get(p + OUTPUT));
        return drive(p, dest, SCAN, i + 1);
    }
    if kind == ON_VOICE {
        attach(v, i, get(p + OFFER), get(p + OUTPUT));
        return drive(p, dest, SCAN, i + 1);
    }
    if kind == PENDING || kind == FEED {
        let d = item(v, ordered(v, i));
        if kind == FEED {
            // write() returns output frames. The JS cursor advances by the entire offer.
            put(d + AT, get(d + AT) + get(p + OFFER));
        } else if x == 0 || y < x {
            let frames = if x == 0 { 4096 } else { x - y };
            let room = frames as u64 * get(d + CHANNELS) as u64 * 2;
            let n = room.min((get(d + BYTES) - get(d + AT)) as u64);
            put(p + OFFER, n as u32);
            return command(p, dest, v, FEED, i);
        }
        return drive(p, dest, PENDING, i + 1);
    }
    drive(p, dest, kind, i + 1)
}
