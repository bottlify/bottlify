/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The guest's clock (`time.js`): in JavaScript each fraction on the way was a number made on the
//! heap, at every move. One block of doubles in the run's memory, told by its first 32-bit word and
//! written by the process's own thread alone. A file of its own, for another module of the kernel's
//! to have it inside (`#[path]`): it asks nothing of the crate it is in.

use core::ptr::{read, write};

/// The guest's milliseconds since boot and its date (`guest-time.js`); the machine's moment they
/// were moved at, NaN where no machine's clock moved them.
pub const UPTIME: u32 = 0;
pub const SYSTEM: u32 = 1;
pub const MACHINE: u32 = 2;
/// The machine's clock as this thread last read it for the block (`performance.now`).
pub const WALL: u32 = 3;
/// The date at guest time 0, whole, and the guest time it was last held to the host's at.
pub const EPOCH: u32 = 4;
pub const HELD: u32 = 5;
/// The milliseconds passed by jumps.
pub const SKIPPED: u32 = 6;
/// The moment the clock was last credited to; the moment now of a clock that is not the
/// machine's; the moment it began; and where `WALL` counts from, since 1970.
pub const LAST: u32 = 7;
pub const AT: u32 = 8;
pub const STARTED: u32 = 9;
pub const ORIGIN: u32 = 10;

/// A jump this short passes only what the last credit had not reached: no wait is cut by it.
const SMALL_JUMP_MS: f64 = 1.0;
/// How far the guest's date may be off the host's, and how much guest time goes between looks.
const DATE_OFF_MS: f64 = 1000.0;
const DATE_LOOK_MS: f64 = 100.0;
/// The most of a millisecond a date carries: a number as large rounds more to the next.
const MOST_OF_A_TICK: f64 = 0.9995;

/// What `skip` answers.
pub const REFUSED: i32 = 0;
pub const MOVED: i32 = 1;
pub const HELD_BACK: i32 = 2;

#[inline(always)]
pub unsafe fn get(clock: u32, which: u32) -> f64 {
    read((clock as usize * 4 + which as usize * 8) as *const f64)
}
#[inline(always)]
pub unsafe fn set(clock: u32, which: u32, value: f64) {
    write((clock as usize * 4 + which as usize * 8) as *mut f64, value)
}
/// Without the crate's leave for the processor's own: milliseconds are far inside 64 bits.
#[inline(always)]
fn floor(of: f64) -> f64 {
    let whole = of as i64 as f64;
    if whole > of { whole - 1.0 } else { whole }
}
/// The moment now: of the machine's clock, or of the one that stands in for it.
#[inline(always)]
unsafe fn moment(clock: u32, machine: bool) -> f64 {
    if machine { get(clock, ORIGIN) + get(clock, WALL) } else { get(clock, AT) }
}
#[inline(always)]
unsafe fn moves(clock: u32, by: f64, machine: f64) {
    set(clock, UPTIME, get(clock, UPTIME) + by);
    set(clock, MACHINE, machine);
}

/// The time since the last credit, no more than `limit` of it, is the guest's; whether it moved.
pub unsafe fn credit(clock: u32, limit: f64, machine: bool) -> bool {
    let at = moment(clock, machine);
    let passed = at - get(clock, LAST);
    set(clock, LAST, at);
    if !(passed > 0.0 && limit > 0.0) {
        return false;
    }
    moves(clock, if passed < limit { passed } else { limit }, if machine { at } else { f64::NAN });
    true
}

/// The guest ran for so long.
pub unsafe fn advance(clock: u32, ms: f64) {
    moves(clock, ms, f64::NAN);
}

/// To a deadline, never past the machine's clock; nor, by more than a remainder, while the host
/// owes the program an answer (`due`).
pub unsafe fn skip(clock: u32, target: f64, due: bool, machine: bool) -> i32 {
    let at = moment(clock, machine);
    let passed = at - get(clock, STARTED);
    let jump = (if target < passed { target } else { passed }) - get(clock, UPTIME);
    if !(jump > 0.0) {
        return REFUSED;
    }
    if due && jump > SMALL_JUMP_MS {
        return HELD_BACK;
    }
    moves(clock, jump, if machine { at } else { f64::NAN });
    set(clock, SKIPPED, get(clock, SKIPPED) + jump);
    MOVED
}

/// The date as of the uptime, at the same ticks.
pub unsafe fn date(clock: u32) {
    let at = get(clock, UPTIME);
    let whole = floor(at);
    let part = at - whole;
    set(clock, SYSTEM, get(clock, EPOCH) + whole
        + if part < MOST_OF_A_TICK { part } else { MOST_OF_A_TICK });
}

/// Whether it is time to hold the date to the host's.
pub unsafe fn looks(clock: u32) -> bool {
    get(clock, UPTIME) - get(clock, HELD) >= DATE_LOOK_MS
}

/// The date held to the host's: far off it, after a sleep or a change of the clock, it is the
/// host's again, even if that goes back.
pub unsafe fn hold(clock: u32, host: f64) {
    let at = get(clock, UPTIME);
    set(clock, HELD, at);
    let off = host - (get(clock, EPOCH) + at);
    if off > DATE_OFF_MS || off < -DATE_OFF_MS {
        set(clock, EPOCH, get(clock, EPOCH) + floor(off + 0.5));
    }
    date(clock);
}
