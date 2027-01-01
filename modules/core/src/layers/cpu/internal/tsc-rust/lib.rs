/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The time-stamp counter's arithmetic (`tsc.js`): in JavaScript each fraction on the way was a
//! number made on the heap, at every read of a program's. Ticks of the guest's clock as it was last
//! moved, gone on with the host's since, and past every count any thread of the process was told.
//! Places are told by 32-bit words of the run's memory: an executor's own cells, doubles, and what
//! the process's executors share, 0 for one that is alone.

#![no_std]
#![feature(wasm_numeric_instr)]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32::{f64_ceil as ceil, f64_floor as floor};
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64::{f64_ceil as ceil, f64_floor as floor};
use core::ptr::{read, write};
use core::sync::atomic::{AtomicI32, AtomicI64, Ordering::SeqCst};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

/// An executor's cells. The guest's clock as it was last moved and the host's then, in
/// microseconds; the count last told, and the ticks it is past; the host's clock as it was last
/// read, in milliseconds, where that counts from, and where it stood as the counter began; the
/// ticks a millisecond has; and the move being told: uptime and the host's moment, NaN for now.
const GUEST_US: u32 = 0;
const HOST_US: u32 = 1;
const LAST: u32 = 2;
const SAMPLED: u32 = 3;
const AT: u32 = 4;
const ORIGIN: u32 = 5;
const BASE: u32 = 6;
const TICKS: u32 = 7;
const UPTIME: u32 = 8;
const MACHINE: u32 = 9;

/// What is shared: the last count told to any; then the clock as the process last moved it, in a
/// turn, which is odd as it is written and 0 before it ever was.
const TOLD: u32 = 0;
const MOVED_GUEST: u32 = 2;
const MOVED_HOST: u32 = 4;
const TURN: u32 = 6;

/// The most the counter goes on by itself (`CLOCK_CREDIT_CAP_MS`).
const CREDIT_MS: f64 = 250.0;
/// Looks at a turn being written, a few stores long, before the executor goes by what it knew.
const LOOKS: u32 = 10000;

#[inline(always)]
fn place(word: u32) -> usize {
    word as usize * 4
}
#[inline(always)]
unsafe fn get(cells: u32, which: u32) -> f64 {
    read((place(cells) + which as usize * 8) as *const f64)
}
#[inline(always)]
unsafe fn set(cells: u32, which: u32, value: f64) {
    write((place(cells) + which as usize * 8) as *mut f64, value)
}
#[inline(always)]
unsafe fn long<'a>(word: u32) -> &'a AtomicI64 {
    AtomicI64::from_ptr(place(word) as *mut i64)
}
#[inline(always)]
unsafe fn turn<'a>(shared: u32) -> &'a AtomicI32 {
    AtomicI32::from_ptr(place(shared + TURN) as *mut i32)
}

/// The clock as the process last moved it, whole, into the cells; false before it ever did.
#[inline(always)]
unsafe fn learn(cells: u32, shared: u32) -> bool {
    for _ in 0..LOOKS {
        let began = turn(shared).load(SeqCst);
        if began == 0 {
            return false;
        }
        let guest = long(shared + MOVED_GUEST).load(SeqCst);
        let host = long(shared + MOVED_HOST).load(SeqCst);
        if began & 1 == 0 && turn(shared).load(SeqCst) == began {
            set(cells, GUEST_US, guest as f64);
            set(cells, HOST_US, host as f64);
            return true;
        }
    }
    get(cells, HOST_US) > 0.0
}

/// The count past `ticks` and past every one told before, told.
#[inline(always)]
unsafe fn past(cells: u32, shared: u32, ticks: f64) {
    if shared == 0 {
        set(cells, LAST, (get(cells, LAST) + 1.0).max(ticks));
        return;
    }
    let told = long(shared + TOLD);
    let mut seen = told.load(SeqCst);
    loop {
        let next = (seen + 1).max(ticks as i64);
        match told.compare_exchange(seen, next, SeqCst, SeqCst) {
            Ok(_) => {
                set(cells, LAST, next as f64);
                return;
            }
            Err(now) => seen = now,
        }
    }
}

/// Whether the guest's clock is another millisecond on by the host's, read into `AT`.
#[no_mangle]
pub unsafe extern "C" fn due(cells: u32) -> i32 {
    let guest = get(cells, GUEST_US) / 1000.0;
    let now = guest + get(cells, ORIGIN) + get(cells, AT) - get(cells, HOST_US) / 1000.0;
    (floor(now) > floor(guest)) as i32
}

/// The ticks at the moment in `AT`: of the guest's clock, the executor's `own` or the one it is
/// told of, or of the host's before there is one.
#[no_mangle]
pub unsafe extern "C" fn sample(cells: u32, shared: u32, own: i32) {
    let at = get(cells, AT);
    let ticks = if own != 0 || shared != 0 && learn(cells, shared) {
        let since = (get(cells, ORIGIN) + at - get(cells, HOST_US) / 1000.0).max(0.0);
        get(cells, GUEST_US) / 1000.0 + since.min(CREDIT_MS)
    } else {
        at - get(cells, BASE)
    };
    set(cells, SAMPLED, floor(ticks * get(cells, TICKS)));
}

/// The next count, into `LAST`, and its millisecond's low dword.
#[no_mangle]
pub unsafe extern "C" fn count(cells: u32, shared: u32) -> i32 {
    past(cells, shared, get(cells, SAMPLED));
    floor(get(cells, LAST) / get(cells, TICKS)) as i64 as i32
}

/// The guest's clock moved to `UPTIME` at `MACHINE`. The counter is there with it, a tick short,
/// which the next read adds: a read right after a call is not told a time before the call's.
#[no_mangle]
pub unsafe extern "C" fn moved(cells: u32, shared: u32) {
    let machine = get(cells, MACHINE);
    let moment = if machine >= 0.0 { machine } else { get(cells, ORIGIN) + get(cells, AT) };
    let host = floor(moment * 1000.0 + 0.5);
    let guest = floor(get(cells, UPTIME) * 1000.0);
    set(cells, HOST_US, host);
    set(cells, GUEST_US, guest);
    let ticks = ceil(guest / 1000.0 * get(cells, TICKS)) - 1.0;
    set(cells, SAMPLED, ticks);
    if shared == 0 {
        set(cells, LAST, get(cells, LAST).max(ticks));
        return;
    }
    let began = turn(shared).fetch_add(1, SeqCst);
    long(shared + MOVED_GUEST).store(guest as i64, SeqCst);
    long(shared + MOVED_HOST).store(host as i64, SeqCst);
    // Never 0 again, which says it was not moved yet.
    let ends = began.wrapping_add(2);
    turn(shared).store(if ends == 0 { 2 } else { ends }, SeqCst);
    past(cells, shared, ticks);
}
