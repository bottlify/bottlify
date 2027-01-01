/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! run_turn - a turn of translated code: a region entered from the host through the table every
//! region is in, and what it retired counted. The counter passes 2^30 within a second of a program,
//! and a number so large is an object in JavaScript: the host is told of the turn alone, and reads
//! the sums where it asks for them.

use crate::places::call_stack;
use crate::run_machine::*;
use crate::run_step::ENTERED_AT;
use core::ptr::{addr_of, null_mut, read_volatile};

/// How a region left where it went to the address its caller waits at itself (`Exit` in
/// `emit/module.js`), and as code that is not translated does.
const RETURNED: u32 = 7;
const UNTRANSLATED: u32 = 0;
/// No code lies there (`NOWHERE` in `runtime.js`).
const NOWHERE: u32 = 0xffff_ffff;

/// What the host reads (`Turn` in `interp-wasm.js`, in this order).
#[repr(C)]
struct Words {
    /// What translated code retired in all, and what the counter counted, all told: whole numbers
    /// the host reads at once, exact to 2^53.
    translated: f64,
    all: f64,
    /// The counter as it was last added to `all`, and as the last turn left it.
    last: u32,
    left: u32,
    /// What this turn retired, and whether anything ran between the last one and it.
    retired: u32,
    moved: u32,
    turns: u32,
}

struct Turn {
    words: *mut Words,
    origin: *mut u32,
    /// What a region's last parameter carries where that is no register's.
    #[cfg(not(long))]
    range: Option<u32>,
}

static mut TURN: Turn = Turn { words: null_mut(), origin: null_mut(),
    #[cfg(not(long))]
    range: None };

#[no_mangle]
pub unsafe extern "C" fn configureTurn(words: usize, origin: usize) {
    TURN.words = words as _;
    TURN.origin = origin as _;
    (*TURN.words).last = read_volatile(machine().counter);
}

/// The process's range, where its regions carry it.
#[cfg(not(long))]
#[no_mangle]
pub unsafe extern "C" fn configureRange(at: u32) {
    TURN.range = Some(at);
}

/// A region's function at its place in the table: its label and budget, and the registers it
/// carries.
#[cfg(not(long))]
unsafe fn enter_region(m: &Machine, turn: &Turn, index: u32, label: u32, budget: u32) -> u32 {
    let region: unsafe extern "C" fn(u32, u32, u32, u32, u32, u32) -> u32 =
        core::mem::transmute(index as usize);
    region(label, budget, m.reg(0), m.reg(1), m.reg(2), turn.range.unwrap_or(m.reg(3)))
}

#[cfg(long)]
unsafe fn enter_region(m: &Machine, _: &Turn, index: u32, label: u32, budget: u32) -> u32 {
    let region: unsafe extern "C" fn(u32, u32, u64, u64, u64, u64) -> u32 =
        core::mem::transmute(index as usize);
    region(label, budget, m.reg(1), m.reg(2), m.reg(8), m.reg(9))
}

/// What the last turn retired.
pub unsafe fn retired() -> u32 {
    (*TURN.words).retired
}

/// A word of the state page past the registers (`call_stack`).
unsafe fn stacked(m: &Machine, at: u32) -> *mut u32 {
    (m.regs as *mut u8).add(at as usize) as *mut u32
}

/// Enters the region at `index` of the table above the guest calls that wait now, as `enterAbove`
/// of `runtime.js` does: its way out.
#[no_mangle]
pub unsafe extern "C" fn turn(label: u32, budget: u32, index: u32) -> u32 {
    let m = machine();
    let turn = &*addr_of!(TURN);
    let entered = m.starts.add(ENTERED_AT);
    let before = read_volatile(m.counter);
    let tier_before = read_volatile(entered);
    let depth = stacked(m, call_stack::DEPTH);
    let waiting = *depth;
    if waiting as i32 > 0 {
        *stacked(m, call_stack::STACK + waiting * 4) = NOWHERE;
        *depth = waiting + 1;
    }
    *turn.origin = budget;
    let mut code = enter_region(m, turn, index, label, budget);
    if code == RETURNED {
        // It went there itself: answered as a call is, it leaves as code that is not translated
        // does.
        let rest = read_volatile(stacked(m, call_stack::BUDGET));
        let origin = read_volatile(turn.origin);
        *m.counter = read_volatile(m.counter).wrapping_add(origin).wrapping_sub(rest);
        *turn.origin = rest;
        *(m.eip as *mut u32) = NOWHERE;
        code = UNTRANSLATED;
    }
    *depth = waiting;
    let after = read_volatile(m.counter);
    let retired = after.wrapping_sub(before);
    let in_tier = read_volatile(entered).wrapping_sub(tier_before);
    // The words are read anew: a trap on the way may have entered a turn of its own.
    let words = &mut *turn.words;
    words.moved = (before != words.left) as u32;
    words.all += after.wrapping_sub(words.last) as f64;
    words.last = after;
    words.left = after;
    words.retired = retired;
    words.translated += retired as f64 - in_tier as f64;
    words.turns = words.turns.wrapping_add(1);
    code
}
