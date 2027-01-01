/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Which of the voices that play need a look of the engine's now. The engine looks after its sounds
//! at each turn, a thousand times a second, and at most of them nothing has happened: here each
//! voice's own words (`output/table.js`) and its row (`buffer-rows.js`) are read where they lie, and
//! only those with something to do are named. What a watch holds was written as the voice was last
//! looked at (`looks.js`). Places are told by 32-bit words of the run's memory.

#![no_std]

use core::ptr::{read, write};
use core::sync::atomic::{AtomicI32, Ordering::SeqCst};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

const SLOTS: u32 = 64;
/// A slot of the table: the engine's words of it that are read, and the device's.
const SLOT: u32 = 48;
const OWN: u32 = 32;
const GENERATION: u32 = 2; // Cellar: src/seqlock.js GENERATION
const BLOCK: u32 = 4; // Cellar: src/seqlock.js HEAD_WORDS
const SEEK: u32 = 17;
const POSITION: u32 = 2;
const LAPS: u32 = 3;
const ENDED: u32 = 6;
const SOUGHT: u32 = 7;

/// A watch, one for each slot: whether it is one, whether the guest reads its row, and whether the
/// voice goes round; the device's generation as last seen, the Play under way, and where the voice
/// was; how far it may go on by itself and how long its lap is, in bytes; its row, 0 for none; the
/// bytes of a frame, and how far the write cursor is past a report. Then doubles: when the row was
/// written, in milliseconds, the bytes a second, and the cursor's own (`buffers.js`).
const WATCH: u32 = 32;
const FLAGS: u32 = 0;
const SEEN: u32 = 1;
const PLAY: u32 = 2;
const WAS_LAPS: u32 = 3;
const WAS_AT: u32 = 4;
const REACH: u32 = 5;
const LENGTH: u32 = 6;
const ROW: u32 = 7;
const FRAME: u32 = 8;
const LEAD: u32 = 9;
const SINCE: u32 = 10;
const RATE: u32 = 12;
const REPORTED_AT: u32 = 14;
const SHOWN: u32 = 18;
const FOLLOWED: u32 = 20;
const FOLLOWED_AT: u32 = 22;
const LAST: u32 = 24;
const WATCHED: i32 = 1;
const READ: i32 = 2;
const LOOPING: i32 = 4;
/// After the watches: the slots named.
const NAMED: u32 = SLOTS * WATCH;

/// A buffer's row, by word (`buffer-rows.js`): a place a range unlocked in the guest is kept in is
/// 0 free, and TAKEN while a thread writes there.
const TURN: u32 = 0;
const ANSWERS: u32 = 1;
const ASKED: u32 = 2;
const AT: u32 = 3;
const ROW_PLAY: u32 = 4;
const ROW_WRITE: u32 = 5;
const FLOOR: u32 = 6;
const CARRIED: u32 = 7;
const PLACES: u32 = 15;
const PLACE_COUNT: u32 = 8;
const PLACE: u32 = 3;
const TAKEN: i32 = 2;
const POLLED: u32 = 40;
/// The looks since the guest last read it, and its two counts as they were.
const IDLE: u32 = 41;
const HEARD: u32 = 42;
/// What ANSWERS keeps of a row let be: the locks, and a status only a call changes.
const LASTING: i32 = 2 | 4;
/// `KEPT_FOR`, and `DEVICE_BURST_MS`.
const KEPT_FOR: i32 = 64;
const BURST_MS: f64 = 40.0;

/// A row is good for 10 ms after it was written: it is written again well before.
const ROW_MS: f64 = 5.0;

#[inline(always)]
fn word(at: u32) -> *mut i32 {
    (at as usize * 4) as *mut i32
}

#[inline(always)]
fn shared<'a>(at: u32) -> &'a AtomicI32 {
    unsafe { AtomicI32::from_ptr(word(at)) }
}

#[inline(always)]
fn load(at: u32) -> i32 {
    shared(at).load(SeqCst)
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

/// How far the clock carries the cursor past a report made at `from`, in bytes.
#[inline(always)]
fn carried(now: f64, from: f64, rate: f64) -> f64 {
    let on = ((now - from) * rate / 1000.0).max(0.0);
    (on.min(rate * BURST_MS / 1000.0) as i32) as f64
}

/// The row written for a voice as its device has it now: `cursorLine` (`buffers.js`), and what
/// follows from it in the row. The play cursor is the device's; the write cursor goes on with the
/// clock between its reports, never past a burst of them, and never back. False where the guest
/// has not read the row for long, and it is let be.
#[inline(always)]
unsafe fn write_row(watch: u32, told: u32, now: f64, ticks: f64) -> bool {
    let row = get(watch + ROW) as u32;
    let read = get(row + ASKED).wrapping_add(get(row + POLLED));
    let idle = if read == get(row + HEARD) { get(row + IDLE) + 1 } else { 1 };
    set(row + HEARD, read);
    set(row + IDLE, idle);
    if idle >= KEPT_FOR {
        set(row + ANSWERS, get(row + ANSWERS) & LASTING);
        set(watch + FLAGS, get(watch + FLAGS) & !READ);
        return false;
    }
    // None is 0; said, a division has nothing to refuse.
    let frame = (get(watch + FRAME) as i64).max(1);
    let length = (get(watch + LENGTH) as i64).max(1);
    let lead = get(watch + LEAD) as i64;
    // The two are one moment: a lap between their reads is read again.
    let (mut laps, mut position) = (load(told + LAPS), load(told + POSITION));
    if laps != load(told + LAPS) {
        laps = load(told + LAPS);
        position = load(told + POSITION);
    }
    let play = position as i64 - position as i64 % frame;
    let turn = get(row + TURN);
    shared(row + TURN).store(turn.wrapping_add(1), SeqCst);
    set(row + AT, (now * ticks) as i64 as i32);
    set(row + ROW_PLAY, play as i32);
    if get(watch + FLAGS) & LOOPING == 0 {
        let ahead = (play + lead) % length;
        set(row + ROW_WRITE, (ahead - ahead % frame) as i32);
    } else {
        let rate = real(watch + RATE);
        let reported = (laps as i64 * length + position as i64) as f64;
        if reported != real(watch + LAST) {
            set_real(watch + LAST, reported);
            set_real(watch + REPORTED_AT, now);
        }
        let since = real(watch + REPORTED_AT);
        let on = carried(now, since, rate);
        let mut shown = real(watch + SHOWN).max(reported + on);
        // Whoever follows an older report was shown as far as the clock has taken that one.
        let (followed, at) = (real(watch + FOLLOWED), real(watch + FOLLOWED_AT));
        if followed >= 0.0 && at != since {
            shown = shown.max(followed + carried(now, at, rate));
        }
        set_real(watch + SHOWN, shown);
        set_real(watch + FOLLOWED, reported);
        set_real(watch + FOLLOWED_AT, since);
        let reported = reported as i64;
        let whole = reported - reported % frame;
        set(row + ROW_WRITE, ((whole + lead) % length) as i32);
        set(row + FLOOR, ((shown as i64 - whole) / frame) as i32);
        set(row + CARRIED, (on as i64 / frame) as i32);
    }
    shared(row + TURN).store(turn.wrapping_add(2), SeqCst);
    true
}

/// Names the slots to be looked at at `now`, in milliseconds, after the watches, and watches those
/// no more: how many. `watches` is the first watch, and `slots` the table's first slot; `ticks`
/// are those a millisecond of the counter the guest reads.
#[no_mangle]
pub unsafe extern "C" fn due(watches: u32, slots: u32, now: f64, ticks: f64) -> i32 {
    let mut named = 0;
    for slot in 0..SLOTS {
        let watch = watches + slot * WATCH;
        let flags = get(watch + FLAGS);
        if flags & WATCHED == 0 {
            continue;
        }
        let engine = slots + slot * SLOT;
        let told = engine + OWN + BLOCK;
        let seen = load(engine + OWN + GENERATION);
        let moved = seen != get(watch + SEEN);
        let row = get(watch + ROW) as u32;
        let mut look = row != 0
            && (0..PLACE_COUNT).any(|place| {
                let state = load(row + PLACES + place * PLACE);
                state != 0 && state != TAKEN
            });
        if moved {
            set(watch + SEEN, seen);
            let laps = load(told + LAPS).wrapping_sub(get(watch + WAS_LAPS)) as i64;
            let on = laps * get(watch + LENGTH) as i64
                + (load(told + POSITION) - get(watch + WAS_AT)) as i64;
            look |= load(told + ENDED) == get(watch + PLAY)
                || on < 0
                || on >= get(watch + REACH) as i64;
        }
        if !look && flags & READ != 0 && (moved || now - real(watch + SINCE) >= ROW_MS) {
            // A cursor the engine moved and the device has not yet is the engine's to say.
            if load(told + SOUGHT) != load(engine + BLOCK + SEEK) {
                look = true;
            } else if write_row(watch, told, now, ticks) {
                set_real(watch + SINCE, now);
            }
        }
        if look {
            set(watch + FLAGS, 0);
            set(watches + NAMED + named, slot as i32);
            named += 1;
        }
    }
    named as i32
}
