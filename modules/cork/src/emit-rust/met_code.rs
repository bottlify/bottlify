/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! met_code - what the interpreter runs and why it is not translated, counted for a report
//! (`interpretedBy`): by the address a stretch begins at, how much ran and how often, what that
//! start was to the counts (`class_of`), and over how many of their halvings. Nothing without it.

use crate::hot_starts;
use core::ptr::null_mut;

/// Four words a row, in pages of the run's memory that each have as many.
const PAGE_ROWS: u32 = 4096;
const PAGES: usize = 4;
const BITS: u32 = 14;
const LOOKS: u32 = 8;
/// The first rows are the sums', a double each: by class what ran and in how many stretches, what
/// ran from starts there was no row for, and the instructions read by why there was no record.
const SUMS: u32 = 8;
/// After two sums for each class.
const LEFT_OUT: usize = 10;
/// Read for the first time; again, its record another's by then; again, other bytes there now.
const READ: usize = 11;
/// A page more: a bit for each instruction read, by its address.
const SEEN_BITS: u32 = 19;
/// Above the class, the halvings before the first stretch and before the last, so many bits each.
const FIRST: u32 = 4;
const LAST: u32 = 18;
const HALVINGS: u32 = (1 << 14) - 1;

#[repr(C)]
struct Row {
    at: u32,
    ran: u32,
    times: u32,
    class_when: u32,
}

static mut MET: [*mut Row; PAGES] = [null_mut(); PAGES];
static mut SEEN: *mut u8 = null_mut();

/// Where its pages lie, all zero; or none, and nothing is counted.
#[no_mangle]
pub unsafe extern "C" fn configureMet(one: usize, two: usize, three: usize, four: usize,
    seen: usize) {
    MET = [one as _, two as _, three as _, four as _];
    SEEN = seen as _;
}

/// Whether a stretch is to be told of.
#[inline(always)]
pub unsafe fn counts() -> bool {
    !MET[0].is_null()
}

/// An instruction is read, there being no record of it: `rewritten` where its own is of other bytes.
#[cold]
#[inline(never)]
pub unsafe fn read(at: u32, rewritten: bool) {
    let bit = at.wrapping_mul(0x9e37_79b1) >> (32 - SEEN_BITS);
    let byte = &mut *SEEN.add((bit >> 3) as usize);
    let seen = *byte >> (bit & 7) & 1 != 0;
    *byte |= 1 << (bit & 7);
    *(MET[0] as *mut f64).add(READ + if rewritten { 2 } else { seen as usize }) += 1.0;
}

/// A stretch from `at` ran so much.
#[cold]
#[inline(never)]
pub unsafe fn note(at: u32, ran: u32) {
    let class = hot_starts::class_of(at);
    let now = hot_starts::HALVED & HALVINGS;
    let sums = MET[0] as *mut f64;
    *sums.add(2 * class as usize) += ran as f64;
    *sums.add(2 * class as usize + 1) += 1.0;
    let first = at.wrapping_mul(0x9e37_79b1) >> (32 - BITS);
    for k in 0..LOOKS {
        let place = ((first + k) & ((1 << BITS) - 1)).max(SUMS);
        let row = &mut *MET[(place / PAGE_ROWS) as usize].add((place % PAGE_ROWS) as usize);
        if row.at == at || row.times == 0 {
            row.at = at;
            row.ran = row.ran.saturating_add(ran);
            row.times += 1;
            let first = if row.times == 1 { now } else { row.class_when >> FIRST & HALVINGS };
            row.class_when = class | first << FIRST | now << LAST;
            return;
        }
    }
    *sums.add(LEFT_OUT) += ran as f64;
}
