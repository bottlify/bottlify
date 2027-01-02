/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What the write watch keeps of the pages found written (`write-clock.js`), a block of 256 pages
//! at a time: the tick each was last found written at, and whose run of guest code may have tested
//! it before it was armed. Every place is the number of a 32-bit word of the run's memory. One
//! thread alone reads and writes them.

#![no_std]

use core::ptr::{read, write, write_bytes};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

/// A clock's words (`write-clock.js` lays out the same): the place of the newest snapshot, how
/// many pages are not settled, each executor's count now, a look's pages in and out, snapshots.
const NEWEST: u32 = 0;
const WAITING: u32 = 1;
const COUNTS: u32 = 2;
const EXECUTORS: u32 = 32;
const PAGES: u32 = COUNTS + EXECUTORS;
const SNAPSHOTS: u32 = PAGES + BLOCK_PAGES;
const SNAPSHOTS_KEPT: i32 = 64;

/// A block's words: the latest of its ticks, how many of its pages are not settled, a tick a page;
/// then a byte a page, its snapshot's place, -1 once settled.
const BLOCK_PAGES: u32 = 256;
const LATEST: u32 = 0;
const UNSETTLED: u32 = 1;
const TICKS: u32 = 2;
const PLACES: u32 = TICKS + BLOCK_PAGES;

#[inline(always)]
unsafe fn get(word: u32) -> i32 {
    read((word as usize * 4) as *const i32)
}
#[inline(always)]
unsafe fn set(word: u32, value: i32) {
    write((word as usize * 4) as *mut i32, value)
}
#[inline(always)]
unsafe fn place_of(block: u32, index: u32) -> i32 {
    read(((block + PLACES) as usize * 4 + index as usize) as *const i8) as i32
}

/// The page's snapshot from now on, -1: settled.
#[inline(always)]
unsafe fn unsettle(clock: u32, block: u32, index: u32, place: i32) {
    let change = (place >= 0) as i32 - (place_of(block, index) >= 0) as i32;
    write(((block + PLACES) as usize * 4 + index as usize) as *mut i8, place as i8);
    if change != 0 {
        set(block + UNSETTLED, get(block + UNSETTLED) + change);
        set(clock + WAITING, get(clock + WAITING) + change);
    }
}

/// Whether every executor that ran guest code at the snapshot in `place` has ended that run. One
/// the ring came round to reads as the later one there: settled a look or two later, never sooner.
#[inline(always)]
unsafe fn settled(clock: u32, place: i32) -> bool {
    let then = clock + SNAPSHOTS + place as u32 * EXECUTORS;
    for index in 0..EXECUTORS {
        let count = get(then + index);
        if count & 1 != 0 && get(clock + COUNTS + index) == count {
            return false;
        }
    }
    true
}

/// A clock begun: no snapshot yet.
#[no_mangle]
pub unsafe extern "C" fn begin(clock: u32) {
    set(clock + NEWEST, -1);
    set(clock + WAITING, 0);
}

/// The place of the counts' snapshot now: the newest again while they are the same, as they are at
/// every look within one run of guest code.
#[no_mangle]
pub unsafe extern "C" fn noted(clock: u32) -> i32 {
    let newest = get(clock + NEWEST);
    if newest >= 0 {
        let last = clock + SNAPSHOTS + newest as u32 * EXECUTORS;
        if (0..EXECUTORS).all(|index| get(last + index) == get(clock + COUNTS + index)) {
            return newest;
        }
    }
    let place = (newest + 1) % SNAPSHOTS_KEPT;
    let into = clock + SNAPSHOTS + place as u32 * EXECUTORS;
    for index in 0..EXECUTORS {
        set(into + index, get(clock + COUNTS + index));
    }
    set(clock + NEWEST, place);
    place
}

/// A block of zeros begun: all its pages last written at `tick`, and waiting for snapshot `during`.
#[no_mangle]
pub unsafe extern "C" fn block(clock: u32, block: u32, tick: i32, during: i32) {
    write_bytes(((block + PLACES) as usize * 4) as *mut u8, 0xff, BLOCK_PAGES as usize);
    written(block, tick);
    for index in 0..if during < 0 { 0 } else { BLOCK_PAGES } {
        unsettle(clock, block, index, during);
    }
}

/// Every page of the block last written at `tick`.
#[no_mangle]
pub unsafe extern "C" fn written(block: u32, tick: i32) {
    for index in 0..BLOCK_PAGES {
        set(block + TICKS + index, tick);
    }
    set(block + LATEST, tick);
}

/// A look at the block's pages `from` to `to`: the `count` the engine found written, their numbers
/// in `PAGES`, and those unsettled still, are written at `tick`. Then `PAGES` has those last
/// written after tick `since`, how many is answered; with `seen` not 0, a word a page from the
/// block's first on, those written after the tick there, which is `tick` from then on.
#[no_mangle]
pub unsafe extern "C" fn look(
    clock: u32, block: u32, from: u32, to: u32, count: u32, tick: i32, during: i32, since: i32,
    seen: u32,
) -> u32 {
    let pages = clock + PAGES;
    for k in 0..count {
        let index = get(pages + k) as u32;
        set(block + TICKS + index, tick);
        unsettle(clock, block, index, during);
    }
    let mut met = count > 0;
    if get(block + UNSETTLED) > 0 {
        for index in from..=to {
            let then = place_of(block, index);
            if then >= 0 && get(block + TICKS + index) != tick {
                set(block + TICKS + index, tick);
                met = true;
                if settled(clock, then) {
                    unsettle(clock, block, index, -1);
                }
            }
        }
    }
    if met {
        set(block + LATEST, tick);
    }
    if get(block + LATEST) <= since {
        return 0;
    }
    let mut found = 0;
    for index in from..=to {
        let last = get(block + TICKS + index);
        if last <= since {
            continue;
        }
        if seen != 0 {
            if last <= get(seen + index) {
                continue;
            }
            set(seen + index, tick);
        }
        set(pages + found, index as i32);
        found += 1;
    }
    found
}

/// The latest tick of the block's pages `from` to `to`, `latest` where none is later.
#[no_mangle]
pub unsafe extern "C" fn latest(block: u32, from: u32, to: u32, latest: i32) -> i32 {
    if get(block + LATEST) <= latest {
        return latest;
    }
    (from..=to).fold(latest, |most, index| most.max(get(block + TICKS + index)))
}
