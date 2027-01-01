/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The sound device: every open slot of the track tables (`table.js`) decoded, resampled, gained
//! and added into a block, on the audio thread. `mix.fixture.js` is the reference it is held to,
//! sample for sample. All it keeps lies in the run's memory and is told by 32-bit words: a slot's
//! own state at the end of its table, and one room for the device (`device.js`) with the frames
//! a slot decodes and the block. It waits for nobody: a word it finds mid-write it reads as the
//! last whole copy, and a list mid-write is a block of silence.

#![no_std]
#![allow(unexpected_cfgs)]
#![feature(stdarch_wasm_atomic_wait)]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::ptr::{read, read_unaligned, write, write_bytes};
use core::sync::atomic::{AtomicI32, Ordering::SeqCst};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

/// What `play`, `open` and `mix` refuse with: memory laid out by another version, and a write of
/// the device's own begun within another.
const WRONG_LAYOUT: i32 = -1;
const MID_WRITE: i32 = -2;

/// A seqlock of Cellar's: its head, and the looks a read takes before it gives up.
const LAYOUT: u32 = 0; // Cellar: src/seqlock.js LAYOUT
const COUNT: u32 = 1; // Cellar: src/seqlock.js WORDS
const GENERATION: u32 = 2; // Cellar: src/seqlock.js GENERATION
const SLEEPS: u32 = 3; // Cellar: src/seqlock.js SLEEPS
const BLOCK: u32 = 4; // Cellar: src/seqlock.js HEAD_WORDS
const SEQLOCK: i32 = 0x5351_4c01; // Cellar: src/seqlock.js SEQLOCK_LAYOUT
const TRIES: u32 = 64; // Cellar: src/seqlock.js TRIES

/// A ring of bytes of Cellar's: the words of its control block, its bytes after them, and the
/// counts of bytes written and read, each in two words (`PARTS`).
const ROOM_SLEEPS: u32 = 1; // Cellar: src/ring.js ROOM_SLEEPS
const RING_LAYOUT: u32 = 5; // Cellar: src/ring.js LAYOUT
const WRITTEN: u32 = 16; // Cellar: src/ring.js WRITTEN
const READ: u32 = 32; // Cellar: src/ring.js READ
const ROOM: u32 = 33; // Cellar: src/ring.js ROOM
const PARTS: u32 = 5; // Cellar: src/ring.js PARTS
const CONTROL: u32 = 48; // Cellar: src/ring.js CONTROL_WORDS
const QUARTER: i32 = 1 << 30; // Cellar: src/ring.js QUARTER
const BYTES_RING: i32 = 0x524e_4747; // Cellar: src/ring.js BYTES_LAYOUT
const RING_MASK: u32 = 65535;

/// The table's own words: the engine's seqlock, then the device's at `COUNTS`.
const OUTPUT_RATE: u32 = 0;
const SLOTS_AT: u32 = 4;
const STATES_AT: u32 = 5;
const COUNTS: u32 = 16;
const BLOCKS: u32 = 0;
const STARVED_BLOCKS: u32 = 1;
const STARVED_FRAMES: u32 = 2;
const SLOTS: u32 = 64;
/// A slot: the engine's seqlock, and the device's at `OWN`.
const SLOT: u32 = 48;
const OWN: u32 = 32;
const ARENA_UNIT_WORDS: u32 = 128;

/// The engine's words of a slot.
const STATE: u32 = 0;
const OPENING: u32 = 1;
const TAKE: u32 = 2;
const RATE: u32 = 3;
const CHANNELS: u32 = 4;
const BITS: u32 = 5;
const GAIN: u32 = 6;
const PAUSED: u32 = 7;
const DROP_TO: u32 = 8;
const LEFT_CUT: u32 = 9;
const RIGHT_CUT: u32 = 10;
const KIND: u32 = 11;
const BASE: u32 = 12;
const LENGTH: u32 = 13;
const LOOPING: u32 = 14;
const PLAY: u32 = 15;
const SEEK: u32 = 17;
const SEEK_TO: u32 = 18;
const FRESH: u32 = 19;
const STREAM: u32 = 20;
const WHOLE: u32 = 23;
const ENGINE_WORDS: u32 = 24;
const OPEN: i32 = 1;
const QUEUE: i32 = 0;
const DMA: i32 = 1;
const FLOATS: u32 = 0x10000;

/// The device's words of a slot.
const FREED: u32 = 0;
const MIXED_FRAMES: u32 = 1;
const POSITION: u32 = 2;
const LAPS: u32 = 3;
const ENDS: u32 = 4;
const HELD: u32 = 5;
const ENDED: u32 = 6;
const SOUGHT: u32 = 7;
const GAVE_UP: u32 = 8;

/// What the device keeps of a slot from block to block, for itself. SEEN: the generation of its
/// copy of the engine's words, which lie at COPY. OPENED: the opening it plays. SEAM: the slot's
/// `TAKE` its position is of; CARRIED: whether TAIL holds the last stereo frame of what ran dry.
/// LED: its lead is behind it. The rest are doubles: AT, the next read position in input frames,
/// below zero reaching into the tail; WAITED, output frames it has had and not led; SILENT, those
/// a stream was waited for, unbroken.
const SEEN: u32 = 0;
const OPENED: u32 = 1;
const SEAM: u32 = 2;
const CARRIED: u32 = 3;
const LED: u32 = 4;
const AT: u32 = 6;
const TAIL: u32 = 8;
const WAITED: u32 = 12;
const SILENT: u32 = 14;
const COPY: u32 = 16;
const STATE_WORDS: u32 = 48;

/// The device's room: the word of the list of tables (`directory.js`) and of a table given beside
/// it, the list's generation as last taken, the words of a copy being made, the frames a slot
/// decodes, and the block, its left side and then its right. After it, a list's copy, and the
/// opening and the word of each table it names.
const LIST: u32 = 0;
const FIXED: u32 = 1;
const TAKEN: u32 = 2;
const SCRATCH: u32 = 8;
const FRAMES: u32 = 32;
const SIDES: u32 = FRAMES + DECODED * 4;
const ENTRIES: u32 = SIDES + 2 * MOST_FRAMES;
const ENTRY: u32 = 3;
/// Output frames of a block at the most, and input frames decoded at once.
const MOST_FRAMES: u32 = 1024;
const DECODED: u32 = 256;

/// A centre or surround channel's share of a front one when folded to stereo: -3 dB.
const FOLD: f64 = core::f64::consts::FRAC_1_SQRT_2;
const GAIN_SCALE: f64 = 65536.0;
/// The last frame of what never ends.
const ENDLESS: i64 = 0x7fff_ffff;
/// `DEVICE_LEAD_MS`, and how long a stream is waited for at the least, in seconds (`table.js`).
const LEAD_MS: f64 = 80.0;
const GIVE_UP_SECONDS: f64 = 0.25;

#[inline(always)]
fn word(at: u32) -> *mut i32 {
    (at as usize * 4) as *mut i32
}

#[inline(always)]
fn shared<'a>(at: u32) -> &'a AtomicI32 {
    unsafe { AtomicI32::from_ptr(word(at)) }
}

/// Every access to a word others write goes past here: in the build a test makes the engine's
/// moves in, anywhere within a block (`--cfg gate`), it calls that test.
#[inline(always)]
fn passes() {
    #[cfg(gate)]
    {
        #[link(wasm_import_module = "env")]
        extern "C" {
            fn between();
        }
        unsafe { between() }
    }
}

#[inline(always)]
fn load(at: u32) -> i32 {
    passes();
    shared(at).load(SeqCst)
}

#[inline(always)]
fn store(at: u32, value: i32) {
    passes();
    shared(at).store(value, SeqCst)
}

#[inline(always)]
unsafe fn get(at: u32) -> i32 {
    read(word(at))
}

#[inline(always)]
unsafe fn set(at: u32, value: i32) {
    write(word(at), value)
}

#[inline(always)]
unsafe fn real(at: u32) -> f64 {
    read(word(at) as *const f64)
}

#[inline(always)]
unsafe fn set_real(at: u32, value: f64) {
    write(word(at) as *mut f64, value)
}

/// The whole number at or below `value`, which is far inside 63 bits.
#[inline(always)]
fn floor(value: f64) -> i64 {
    let whole = value as i64;
    whole - (whole as f64 > value) as i64
}

fn notify(at: u32) {
    unsafe { wasm::memory_atomic_notify(word(at), u32::MAX) };
}

/// A copy of a seqlock's `count` words at `to`, whole: its generation, or -1.
#[inline(always)]
unsafe fn copy_whole(lock: u32, to: u32, count: u32) -> i32 {
    for _ in 0..TRIES {
        let before = load(lock + GENERATION);
        if before & 1 != 0 {
            continue;
        }
        for index in 0..count {
            set(to + index, load(lock + BLOCK + index));
        }
        if load(lock + GENERATION) == before {
            return before;
        }
    }
    -1
}

/// A write of the device's own words, which nobody else writes: begun, and ended.
#[inline(always)]
fn begin(lock: u32) -> bool {
    let even = load(lock + GENERATION);
    passes();
    even & 1 == 0
        && shared(lock + GENERATION)
            .compare_exchange(even, even.wrapping_add(1), SeqCst, SeqCst)
            .is_ok()
}

#[inline(always)]
fn end(lock: u32) {
    store(lock + GENERATION, load(lock + GENERATION).wrapping_add(1));
    if load(lock + SLEEPS) != 0 {
        notify(lock + GENERATION);
    }
}

/// Bytes there to read in the ring at `ring`.
#[inline(always)]
fn available(ring: u32) -> u32 {
    load(ring + WRITTEN).wrapping_sub(load(ring + READ)) as u32 & 0x7fff_ffff
}

/// The low 32 bits of all the bytes ever read of it.
#[inline(always)]
fn consumed(ring: u32) -> i32 {
    let low = load(ring + READ);
    let quarter = load(ring + READ + PARTS);
    let its = if (low >> 30) & 1 == quarter & 1 { quarter } else { quarter + 3 };
    ((its & 3) << 30) | (low & (QUARTER - 1))
}

/// Gives back its first `length` bytes, and tells a writer asleep for room.
#[inline(always)]
fn consume(ring: u32, length: u32) {
    let from = load(ring + READ);
    let to = ((from.wrapping_add(length as i32) & 0x7fff_ffff) ^ QUARTER).wrapping_sub(QUARTER);
    if (from ^ to) & QUARTER != 0 {
        store(ring + READ + PARTS, (load(ring + READ + PARTS) + 1) & 3);
    }
    store(ring + READ, to);
    passes();
    shared(ring + ROOM).fetch_add(1, SeqCst);
    if load(ring + ROOM_SLEEPS) != 0 {
        notify(ring + ROOM);
    }
}

/// Where a slot's frames are read from: a queue's ring from byte `origin`, round its end, or a
/// voice's mirror from frame `start`, round `wrap` frames (0 for a queue).
#[derive(Clone, Copy)]
struct Source {
    bytes: *const u8,
    origin: u32,
    start: i64,
    wrap: i64,
    stride: u32,
    width: u32,
    code: u32,
    channels: u32,
}

/// A sample of one kind as a double around zero: eight bits unsigned with silence at 128, the
/// wider ones signed, or floats.
trait Sample {
    const WIDTH: u32;
    unsafe fn read(at: *const u8) -> f64;
    fn of(bits: u32) -> f64;
}

struct Eight;
struct Sixteen;
struct TwentyFour;
struct ThirtyTwo;
struct Float;

impl Sample for Eight {
    const WIDTH: u32 = 1;
    #[inline(always)]
    unsafe fn read(at: *const u8) -> f64 {
        Self::of(read(at) as u32)
    }
    #[inline(always)]
    fn of(bits: u32) -> f64 {
        (bits as i32 - 128) as f64 / 128.0
    }
}

impl Sample for Sixteen {
    const WIDTH: u32 = 2;
    #[inline(always)]
    unsafe fn read(at: *const u8) -> f64 {
        read_unaligned(at as *const i16) as f64 / 32768.0
    }
    #[inline(always)]
    fn of(bits: u32) -> f64 {
        bits as i16 as f64 / 32768.0
    }
}

impl Sample for TwentyFour {
    const WIDTH: u32 = 3;
    #[inline(always)]
    unsafe fn read(at: *const u8) -> f64 {
        Self::of(read_unaligned(at as *const u16) as u32 | (read(at.add(2)) as u32) << 16)
    }
    #[inline(always)]
    fn of(bits: u32) -> f64 {
        ((bits << 8) as i32 >> 8) as f64 / 8388608.0
    }
}

impl Sample for ThirtyTwo {
    const WIDTH: u32 = 4;
    #[inline(always)]
    unsafe fn read(at: *const u8) -> f64 {
        Self::of(read_unaligned(at as *const u32))
    }
    #[inline(always)]
    fn of(bits: u32) -> f64 {
        bits as i32 as f64 / 2147483648.0
    }
}

impl Sample for Float {
    const WIDTH: u32 = 4;
    #[inline(always)]
    unsafe fn read(at: *const u8) -> f64 {
        Self::of(read_unaligned(at as *const u32))
    }
    #[inline(always)]
    fn of(bits: u32) -> f64 {
        f32::from_bits(bits) as f64
    }
}

/// Bytes `at` on of a ring's, round its end, lowest first.
#[inline(always)]
unsafe fn bits_round(bytes: *const u8, at: u32, width: u32) -> u32 {
    let mut bits = 0;
    for index in (0..width).rev() {
        bits = bits << 8 | read(bytes.add((at.wrapping_add(index) & RING_MASK) as usize)) as u32;
    }
    bits
}

/// Which side takes a channel of a surround frame from the third on, and that it is folded: the
/// centre both, each surround its own, the LFE neither (ITU-R BS.775). The orders are the
/// WAVEFORMATEXTENSIBLE default masks': 3 FL FR FC, 4 FL FR BL BR, 5 FL FR FC BL BR, 6 FL FR FC
/// LFE BL BR, 8 the six and SL SR.
#[inline(always)]
fn surround_of(channels: u32) -> u32 {
    match channels {
        4 => 2,
        5 => 3,
        6.. => 4,
        _ => 0,
    }
}

/// One frame as stereo, `sample` giving its channel by number.
#[inline(always)]
unsafe fn fold(channels: u32, to: *mut f64, sample: impl Fn(u32) -> f64) {
    let mut left = sample(0);
    if channels == 1 {
        write(to, left);
        write(to.add(1), left);
        return;
    }
    let mut right = sample(1);
    if channels > 2 {
        if channels != 4 {
            let centre = sample(2) * FOLD;
            left += centre;
            right += centre;
        }
        let surround = surround_of(channels);
        if surround > 0 {
            left += sample(surround) * FOLD;
            right += sample(surround + 1) * FOLD;
        }
        if channels >= 8 {
            left += sample(6) * FOLD;
            right += sample(7) * FOLD;
        }
    }
    write(to, left);
    write(to.add(1), right);
}

/// `count` frames that lie in one run at `at`, as stereo at `to`.
#[inline(always)]
unsafe fn run_of<S: Sample>(
    stride: u32, channels: u32, at: *const u8, count: u32, to: *mut f64,
) {
    let stride = stride as usize;
    // The two kinds nearly every sound is have a loop each, with nothing asked a frame.
    match channels {
        1 => {
            for frame in 0..count as usize {
                fold(1, to.add(frame * 2), |_| S::read(at.add(frame * stride)));
            }
        }
        2 => {
            for frame in 0..count as usize {
                let first = at.add(frame * stride);
                fold(2, to.add(frame * 2), |channel| {
                    S::read(first.add((channel * S::WIDTH) as usize))
                });
            }
        }
        channels => {
            for frame in 0..count as usize {
                let first = at.add(frame * stride);
                fold(channels, to.add(frame * 2), |channel| {
                    S::read(first.add((channel * S::WIDTH) as usize))
                });
            }
        }
    }
}

/// Wider than 32 bits: DirectSound takes any whole number of bytes. `byte` gives one by number.
#[inline(always)]
unsafe fn wide(width: u32, byte: impl Fn(u32) -> u8) -> f64 {
    let mut value = 0.0;
    let mut half = 0.5;
    for index in (0..width).rev() {
        value = value * 256.0 + byte(index) as f64;
        half *= 256.0;
    }
    (if value >= half { value - 2.0 * half } else { value }) / half
}

/// `count` frames of `source` from `first` as stereo at `to`.
#[inline(always)]
unsafe fn decode(source: &Source, first: i64, count: u32, to: *mut f64) {
    let &Source { bytes, origin, start, wrap, stride, width, code, channels } = source;
    decode_of(bytes, origin, start, wrap, stride, width, code, channels, first, count, to)
}

/// `decode`, a source told by its parts: one by its place would need a stack to lie on.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
unsafe fn decode_of(
    bytes: *const u8, origin: u32, start: i64, wrap: i64, stride: u32, width: u32, code: u32,
    channels: u32, first: i64, count: u32, to: *mut f64,
) {
    let float = code & FLOATS != 0;
    let mut done = 0;
    while done < count {
        let to = to.add(done as usize * 2);
        let left = count - done;
        // Round a mirror's end a run begins again at its first frame.
        let (at, run) = if wrap > 0 {
            let frame = (start + first + done as i64) % wrap;
            let run = (wrap - frame).min(left as i64) as u32;
            (frame as usize * stride as usize, run)
        } else {
            let at = origin.wrapping_add((first as u32 + done).wrapping_mul(stride)) & RING_MASK;
            (at as usize, ((RING_MASK + 1 - at) / stride).min(left))
        };
        if run == 0 {
            // A frame that lies round the ring's end, a byte at a time.
            let at = at as u32;
            fold(channels, to, |channel| {
                let at = at.wrapping_add(channel * width);
                let bits = bits_round(bytes, at, width.min(4));
                match (width, float) {
                    (1, _) => Eight::of(bits),
                    (2, _) => Sixteen::of(bits),
                    (3, _) => TwentyFour::of(bits),
                    (4, true) => Float::of(bits),
                    (4, false) => ThirtyTwo::of(bits),
                    _ => wide(width, |index| {
                        read(bytes.add((at.wrapping_add(index) & RING_MASK) as usize))
                    }),
                }
            });
            done += 1;
            continue;
        }
        let at = bytes.add(at);
        match (width, float) {
            (1, _) => run_of::<Eight>(stride, channels, at, run, to),
            (2, _) => run_of::<Sixteen>(stride, channels, at, run, to),
            (3, _) => run_of::<TwentyFour>(stride, channels, at, run, to),
            (4, true) => run_of::<Float>(stride, channels, at, run, to),
            (4, false) => run_of::<ThirtyTwo>(stride, channels, at, run, to),
            _ => {
                for frame in 0..run as usize {
                    let first = at.add(frame * stride as usize);
                    fold(channels, to.add(frame * 2), |channel| {
                        let at = first.add((channel * width) as usize);
                        wide(width, |index| read(at.add(index as usize)))
                    });
                }
            }
        }
        done += run;
    }
}

/// What each side of the block takes of a voice, from its words: its gain, and what that side loses
/// of it. Where a voice is placed in space, this and its rate are what the place changes.
#[inline(always)]
unsafe fn sides_of(engine: u32) -> (f64, f64) {
    let gain = get(engine + GAIN) as f64 / GAIN_SCALE;
    let side = |cut: u32| unsafe { gain * (1.0 - get(engine + cut) as f64 / GAIN_SCALE) };
    (side(LEFT_CUT), side(RIGHT_CUT))
}

/// A slot's frames into the block, from its position on at its step, each output frame between two
/// input frames: while the first of them is `last` at most, the second held at `held`. What a
/// queue carried over is its frame -1. How many it made; its position is moved on.
#[inline(always)]
unsafe fn add_frames(
    device: u32, slot: u32, source: &Source, engine: u32, rate: f64, output_rate: f64, last: i64,
    held: i64, frames: u32,
) -> u32 {
    let (left_gain, right_gain) = sides_of(engine);
    let step = rate / output_rate;
    let decoded = word(device + FRAMES) as *mut f64;
    let left = word(device + SIDES) as *mut f32;
    let right = left.add(MOST_FRAMES as usize);
    let reach = (((DECODED - 4) as f64 / step) as u32).max(1);
    let mut at = real(slot + AT);
    let mut made = 0;
    while made < frames && floor(at) <= last {
        let first = floor(at);
        let until = frames.min(made.saturating_add(reach));
        let count = (held - first + 1)
            .min(floor(at - first as f64 + (until - made - 1) as f64 * step) + 3) as u32;
        let before = (first < 0) as u32;
        decode(source, first.max(0), count - before, decoded.add(before as usize * 2));
        if before != 0 {
            let carried = get(slot + CARRIED) != 0;
            for side in 0..2 {
                let tail = real(slot + TAIL + side * 2);
                let side = decoded.add(side as usize);
                write(side, if carried { tail } else { read(side.add(2)) });
            }
        }
        // The voice's own frames as stereo, before its gains: where an effect of its own would go.
        while made < until {
            let whole = floor(at);
            if whole > last {
                break;
            }
            let blend = at - whole as f64;
            let one = decoded.add((whole - first) as usize * 2);
            let (mut to_left, mut to_right) = (read(one), read(one.add(1)));
            if blend != 0.0 {
                let two = decoded.add(((whole + 1).min(held) - first) as usize * 2);
                to_left = to_left * (1.0 - blend) + read(two) * blend;
                to_right = to_right * (1.0 - blend) + read(two.add(1)) * blend;
            }
            let (left, right) = (left.add(made as usize), right.add(made as usize));
            write(left, (read(left) as f64 + to_left * left_gain) as f32);
            write(right, (read(right) as f64 + to_right * right_gain) as f32);
            made += 1;
            at += step;
        }
    }
    set_real(slot + AT, at);
    made
}

/// The engine's words of a slot as last seen whole, in the slot's own copy.
#[inline(always)]
unsafe fn look(device: u32, lock: u32, slot: u32) {
    if load(lock + GENERATION) == get(slot + SEEN) {
        return;
    }
    let seen = copy_whole(lock, device + SCRATCH, ENGINE_WORDS);
    if seen != -1 {
        core::ptr::copy_nonoverlapping(
            word(device + SCRATCH),
            word(slot + COPY),
            ENGINE_WORDS as usize,
        );
        set(slot + SEEN, seen);
    }
}

/// The format of a slot: its source with no place yet, and the bytes of a frame, 0 for none.
#[inline(always)]
unsafe fn format_of(engine: u32) -> Source {
    let code = get(engine + BITS) as u32;
    let channels = get(engine + CHANNELS) as u32;
    let width = ((code & 0xffff) >> 3).max(1);
    Source {
        bytes: core::ptr::null(),
        origin: 0,
        start: 0,
        wrap: 0,
        stride: width * channels,
        width,
        code,
        channels,
    }
}

/// A queue's part of a block: resampled off its ring, and consumed by what was read.
///
/// What arrives at an empty one is played once the adapter's lead is behind it, or that long after
/// it came: played at once, a stream had no lead until its program had written ahead, and the
/// engine's first slow turns were heard as gaps. A sound at hand whole waits for nothing.
#[inline(always)]
unsafe fn play_queue(
    device: u32, slot: u32, own: u32, frames: u32, output_rate: f64,
) -> Result<u32, i32> {
    let engine = slot + COPY;
    if get(engine + PAUSED) != 0 {
        return Ok(0);
    }
    let ring = get(engine + BASE) as u32 * ARENA_UNIT_WORDS;
    if get(engine + TAKE) != get(slot + SEAM) {
        set(slot + SEAM, get(engine + TAKE));
        set(slot + CARRIED, 0);
        set_real(slot + AT, 0.0);
        set(slot + LED, 0);
        set_real(slot + WAITED, 0.0);
        // Counts that wrap at 2^32, so the difference is formed in 32 bits.
        let behind = get(engine + DROP_TO).wrapping_sub(consumed(ring));
        if behind > 0 {
            consume(ring, (behind as u32).min(available(ring)));
        }
    }
    let mut source = format_of(engine);
    if source.stride == 0 {
        return Ok(0);
    }
    let rate = get(engine + RATE) as u32 as f64;
    let there = (available(ring) / source.stride) as i64;
    if there == 0 {
        set(slot + LED, 0);
        set_real(slot + WAITED, 0.0);
        return Ok(0);
    }
    if get(slot + LED) == 0 {
        let waited = real(slot + WAITED);
        let led = get(engine + WHOLE) != 0
            || there as f64 * 1000.0 >= rate * LEAD_MS
            || waited * 1000.0 >= output_rate * LEAD_MS;
        set_real(slot + WAITED, if led { 0.0 } else { waited + frames as f64 });
        if !led {
            return Ok(0);
        }
    }
    source.bytes = word(ring + CONTROL) as *const u8;
    source.origin = load(ring + READ) as u32 & RING_MASK;
    let last = there - 1;
    let read;
    // At the output's own rate there is no seam to carry: blocks already concatenate exactly.
    let exact = rate == output_rate;
    if exact {
        set_real(slot + AT, 0.0);
    }
    let until = last - !exact as i64;
    let produced =
        add_frames(device, slot, &source, engine, rate, output_rate, until, last, frames);
    if exact {
        read = produced;
        set_real(slot + AT, 0.0);
        set(slot + CARRIED, 0);
    } else {
        let at = real(slot + AT);
        if at < last as f64 {
            // The block filled before the ring ran dry: only the whole input frames behind the
            // read position are done with. Before the first frame none is, and the tail is still
            // to be read.
            let done = floor(at).max(0);
            read = done as u32;
            set_real(slot + AT, at - done as f64);
        } else {
            // The ring ran dry first: everything is retired, and the last frame carried over, so
            // the interpolation across the seam is not lost.
            read = there as u32;
            set_real(slot + AT, at - there as f64);
            let decoded = word(device + FRAMES) as *mut f64;
            decode(&source, last, 1, decoded);
            set_real(slot + TAIL, *decoded as f32 as f64);
            set_real(slot + TAIL + 2, *decoded.add(1) as f32 as f64);
            set(slot + CARRIED, 1);
        }
    }
    if read > 0 {
        consume(ring, read * source.stride);
    }
    // Run dry inside the block: what comes next waits for a lead again.
    set(slot + LED, (produced == frames) as i32);
    if produced > 0 {
        if !begin(own) {
            return Err(MID_WRITE);
        }
        let mixed = own + BLOCK + MIXED_FRAMES;
        store(mixed, load(mixed).wrapping_add(produced as i32));
        end(own);
    }
    Ok(produced)
}

/// A voice's part of a block: its mirror read from the cursor at its rate, and the cursor moved by
/// what was read, round the mirror while it loops, and its Play ended at the end where it does
/// not. A Play or a cursor move the engine makes meanwhile is a number of its own, which the next
/// block answers.
#[inline(always)]
unsafe fn play_voice(
    device: u32, slot: u32, own: u32, frames: u32, output_rate: f64,
) -> Result<u32, i32> {
    let engine = slot + COPY;
    let told = own + BLOCK;
    let playing = get(engine + PLAY);
    if playing == 0 || playing == load(told + ENDED) {
        return Ok(0);
    }
    let mut position = load(told + POSITION);
    let sought = get(engine + SEEK);
    if sought != load(told + SOUGHT) {
        position = get(engine + SEEK_TO);
        set(slot + SEAM, -1);
    }
    if get(engine + TAKE) != get(slot + SEAM) {
        set(slot + SEAM, get(engine + TAKE));
        set(slot + CARRIED, 0);
        set_real(slot + AT, 0.0);
    }
    let mut source = format_of(engine);
    let rate = get(engine + RATE) as u32 as f64;
    let length = get(engine + LENGTH) as u32;
    let size = if source.stride == 0 { 0 } else { (length / source.stride) as i64 };
    let mut produced = 0;
    let (mut laps, mut ends, mut waited) = (0, 0, 0);
    let (mut ended, mut gave_up) = (false, false);
    if rate > 0.0 && size > 0 {
        let stride = source.stride as i64;
        let start = (position as u32 / source.stride) as i64 % size;
        source.bytes = word(get(engine + BASE) as u32 * ARENA_UNIT_WORDS) as *const u8;
        source.start = start;
        source.wrap = size;
        // Past the last frame a voice that does not loop has nothing: the interpolation holds that
        // frame rather than reading round to the first.
        let last = if get(engine + LOOPING) != 0 { ENDLESS } else { size - 1 - start };
        // And a stream has nothing past what was written of it.
        let stream = get(engine + STREAM);
        let streaming = stream != 0 && stream != load(told + GAVE_UP);
        let mut until = last;
        if streaming {
            let read_at = (load(told + LAPS) as i64 * size + start) * stride;
            let ahead = get(engine + FRESH).wrapping_sub(read_at as i32);
            until = until.min(ahead.max(0) as i64 / stride - 1);
        }
        produced =
            add_frames(device, slot, &source, engine, rate, output_rate, until, until, frames);
        let at = real(slot + AT);
        let read = floor(at);
        // A block can fill on a one-shot's last frame. The next frame to read is then past the end
        // as surely as if the loop had come round to it, and read as a lap it starts the sound
        // again from the beginning.
        ended = read > last;
        let mut silent = 0.0;
        if !ended && produced < frames {
            waited = (frames - produced) as i32;
            // A writer gone this long has stopped streaming, not fallen behind: the buffer plays
            // on round the circle, as the hardware would.
            silent = real(slot + SILENT) + waited as f64;
            if streaming && silent > output_rate * GIVE_UP_SECONDS.max(size as f64 / rate) {
                gave_up = true;
                silent = 0.0;
            }
        }
        set_real(slot + SILENT, silent);
        if ended {
            set_real(slot + AT, 0.0);
            position = 0;
            ends = 1;
        } else {
            set_real(slot + AT, at - read as f64);
            let reached = start + read;
            position = (reached % size * stride) as i32;
            laps = (reached / size) as i32;
        }
    }
    if !begin(own) {
        return Err(MID_WRITE);
    }
    store(told + POSITION, position);
    store(told + SOUGHT, sought);
    for (index, more) in
        [(MIXED_FRAMES, produced as i32), (LAPS, laps), (ENDS, ends), (HELD, waited)]
    {
        if more != 0 {
            store(told + index, load(told + index).wrapping_add(more));
        }
    }
    if gave_up {
        store(told + GAVE_UP, get(engine + STREAM));
    }
    if ended {
        store(told + ENDED, playing);
    }
    end(own);
    Ok(produced)
}

/// One slot's part of a block. One closed is said freed once: its claim and its span are the
/// engine's to give back from then on, as a span given back while it was still read would be
/// played as another's bytes.
#[inline(always)]
unsafe fn play_slot(
    device: u32, slot: u32, lock: u32, frames: u32, output_rate: f64,
) -> Result<u32, i32> {
    look(device, lock, slot);
    let engine = slot + COPY;
    let own = lock + OWN;
    let opening = get(engine + OPENING);
    if get(engine + STATE) != OPEN {
        if load(own + BLOCK + FREED) != opening {
            set(slot + OPENED, 0);
            set(slot + SEAM, -1);
            if !begin(own) {
                return Err(MID_WRITE);
            }
            store(own + BLOCK + FREED, opening);
            end(own);
        }
        return Ok(0);
    }
    let kind = get(engine + KIND);
    if get(slot + OPENED) != opening {
        let ring = get(engine + BASE) as u32 * ARENA_UNIT_WORDS;
        if kind == QUEUE && load(ring + RING_LAYOUT) != BYTES_RING {
            return Err(WRONG_LAYOUT);
        }
        set(slot + OPENED, opening);
    }
    match kind {
        QUEUE => play_queue(device, slot, own, frames, output_rate),
        DMA => play_voice(device, slot, own, frames, output_rate),
        // A kind this reader does not know is left silent.
        _ => Ok(0),
    }
}

/// Whether any slot is to be heard: a queue open and not paused, a voice whose Play has not come
/// to its end.
unsafe fn any_asked(device: u32, slots: u32, states: u32) -> bool {
    (0..SLOTS).any(|index| {
        let (lock, slot) = (slots + index * SLOT, states + index * STATE_WORDS);
        look(device, lock, slot);
        let engine = slot + COPY;
        get(engine + STATE) == OPEN
            && if get(engine + KIND) == DMA {
                let play = get(engine + PLAY);
                play != 0 && play != load(lock + OWN + BLOCK + ENDED)
            } else {
                get(engine + PAUSED) == 0
            }
    })
}

/// A seqlock of `count` words at `lock`, no write of it under way.
fn is_lock(lock: u32, count: u32) -> bool {
    load(lock + LAYOUT) == SEQLOCK && load(lock + COUNT) == count as i32
}

/// Takes a table up, as a device that never played it: 0, or why not.
#[no_mangle]
#[inline(never)]
pub unsafe extern "C" fn open(table: u32) -> i32 {
    if !is_lock(table, 6) || !is_lock(table + COUNTS, 3) {
        return WRONG_LAYOUT;
    }
    if load(table + COUNTS + GENERATION) & 1 != 0 {
        return MID_WRITE;
    }
    let slots = load(table + BLOCK + SLOTS_AT) as u32;
    let states = load(table + BLOCK + STATES_AT) as u32;
    for index in 0..SLOTS {
        let lock = table + slots + index * SLOT;
        if !is_lock(lock, ENGINE_WORDS) || !is_lock(lock + OWN, 9) {
            return WRONG_LAYOUT;
        }
        if load(lock + OWN + GENERATION) & 1 != 0 {
            return MID_WRITE;
        }
        let slot = table + states + index * STATE_WORDS;
        write_bytes(word(slot), 0, STATE_WORDS as usize);
        set(slot + SEEN, -1);
        set(slot + SEAM, -1);
    }
    0
}

/// One slot's part of a block alone, as `mix` has it, for a test of it: output frames it gave.
#[no_mangle]
pub unsafe extern "C" fn mix_slot(device: u32, table: u32, index: u32, frames: u32) -> i32 {
    let lock = table + load(table + BLOCK + SLOTS_AT) as u32 + index * SLOT;
    let slot = table + load(table + BLOCK + STATES_AT) as u32 + index * STATE_WORDS;
    let output_rate = load(table + BLOCK + OUTPUT_RATE) as f64;
    match play_slot(device, slot, lock, frames, output_rate) {
        Ok(produced) => produced as i32,
        Err(why) => why,
    }
}

/// One table's part of a block of `frames`, `MOST_FRAMES` at the most, added to the room's two
/// sides: the most any one slot gave, or below zero why not.
///
/// A block is starved - what a person hears as a click - when a sound was asked for and no slot
/// had enough to fill it. With nothing open, or every voice stopped or played out, the silence is
/// the program's.
#[no_mangle]
#[inline(never)]
pub unsafe extern "C" fn mix(device: u32, table: u32, frames: u32) -> i32 {
    let output_rate = load(table + BLOCK + OUTPUT_RATE) as f64;
    let slots = table + load(table + BLOCK + SLOTS_AT) as u32;
    let states = table + load(table + BLOCK + STATES_AT) as u32;
    let counts = table + COUNTS;
    let told = counts + BLOCK;
    // The first block is counted before a slot is read: until then the engine frees what it
    // closes itself (`settle`, `mixer.js`).
    let first = load(told + BLOCKS) == 0;
    if first {
        if !begin(counts) {
            return MID_WRITE;
        }
        store(told + BLOCKS, 1);
        end(counts);
    }
    let mut most = 0;
    for index in 0..SLOTS {
        let (lock, slot) = (slots + index * SLOT, states + index * STATE_WORDS);
        match play_slot(device, slot, lock, frames, output_rate) {
            Ok(produced) => most = most.max(produced),
            Err(why) => return why,
        }
    }
    let starved = most < frames && any_asked(device, slots, states);
    if !begin(counts) {
        return MID_WRITE;
    }
    store(told + BLOCKS, load(told + BLOCKS).wrapping_add(!first as i32));
    if starved {
        store(told + STARVED_BLOCKS, load(told + STARVED_BLOCKS).wrapping_add(1));
        let short = (frames - most) as i32;
        store(told + STARVED_FRAMES, load(told + STARVED_FRAMES).wrapping_add(short));
    }
    end(counts);
    most as i32
}

/// The tables the list names now, each opened as it comes: false where it is being written, and
/// this block plays none of them, as one may be on its way out.
#[inline(always)]
unsafe fn take_list(device: u32) -> Result<bool, i32> {
    let list = get(device + LIST) as u32;
    if load(list + GENERATION) == get(device + TAKEN) {
        return Ok(true);
    }
    let count = load(list + COUNT) as u32;
    let seen = copy_whole(list, device + ENTRIES, count);
    if seen == -1 {
        return Ok(false);
    }
    for index in 0..count / ENTRY {
        let named = device + ENTRIES + index * ENTRY;
        let held = device + ENTRIES + count + index * 2;
        let opening = get(named);
        if opening != 0 && opening != get(held) {
            // Its byte in 64 bits, as the number of its word.
            let table = (get(named + 1) as u32) >> 2 | (get(named + 2) as u32) << 30;
            let why = open(table);
            if why < 0 {
                return Err(why);
            }
            set(held + 1, table as i32);
        }
        set(held, opening);
    }
    set(device + TAKEN, seen);
    Ok(true)
}

/// Makes the room at `device` that of a device which has played nothing, over the list of tables
/// at `list` and the table at `fixed` (0 for none): 0, or why not.
#[no_mangle]
pub unsafe extern "C" fn start(device: u32, list: u32, fixed: u32) -> i32 {
    if load(list + LAYOUT) != SEQLOCK {
        return WRONG_LAYOUT;
    }
    set(device + LIST, list as i32);
    set(device + FIXED, fixed as i32);
    set(device + TAKEN, -1);
    let count = load(list + COUNT) as u32;
    write_bytes(word(device + ENTRIES + count), 0, (count / ENTRY * 2) as usize);
    if fixed == 0 { 0 } else { open(fixed) }
}

/// A block of `frames`, `MOST_FRAMES` at the most, of every table, on the room's two sides: 0, or
/// why not.
#[no_mangle]
pub unsafe extern "C" fn play(device: u32, frames: u32) -> i32 {
    clear(device, frames);
    let fixed = get(device + FIXED) as u32;
    if fixed != 0 {
        let why = mix(device, fixed, frames);
        if why < 0 {
            return why;
        }
    }
    match take_list(device) {
        Ok(true) => {}
        Ok(false) => return 0,
        Err(why) => return why,
    }
    let count = load(get(device + LIST) as u32 + COUNT) as u32;
    for index in 0..count / ENTRY {
        let held = device + ENTRIES + count + index * 2;
        if get(held) != 0 {
            let why = mix(device, get(held + 1) as u32, frames);
            if why < 0 {
                return why;
            }
        }
    }
    0
}

/// Silence on both sides, for `frames`.
#[no_mangle]
pub unsafe extern "C" fn clear(device: u32, frames: u32) {
    for side in [SIDES, SIDES + MOST_FRAMES] {
        write_bytes(word(device + side), 0, frames as usize);
    }
}
