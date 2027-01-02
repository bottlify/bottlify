/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A thread stops to wait, and is woken: its state, its place in the queue and its times together,
//! where each was a write of its own from JavaScript (`scheduling.js`, `choice`).

use super::{
    cell, changed, due_remove, due_set, get, give_way, number, put, rejoin, set_number, BLOCKED,
    GAVE_TURN, LEVEL, READY, READY_SINCE, REJOINED,
};

/// Of the head, by word: the host's moment of what is told, and until when a wait lasts.
pub const AT: u32 = 2294;
const DUE: u32 = 2296;
/// Of a thread's row: when it last began to wait, and when that was ended.
pub const BLOCKED_AT: u32 = 11;
const WOKEN_AT: u32 = 12;
/// Of its flags: it works in short periods, and it was woken and has not run since.
const SHORT_WAIT: u32 = 1 << 17;
const STOOD_WOKEN: u32 = 1 << 18;
/// A wait of no more guest ms than this is such a period's.
const SHORT_WAIT_MS: f64 = 20.0;
/// Of `wakes`, past the count's number: it is of higher priority than who woke it.
const OUTRANKS: u32 = 16;

/// It waits from AT till DUE of the guest's time, without end for infinity; `gives` its turn away
/// as it does. `wait`: its id in `dues`; below 0 where that is nobody's.
#[no_mangle]
pub unsafe extern "C" fn blocks(
    head: u32,
    place: u32,
    dues: u32,
    wait: u32,
    now: f64,
    gives: u32,
) -> i32 {
    changed(head, place, 0, BLOCKED);
    let due = number(head + DUE);
    put(place, SHORT_WAIT, due - now <= SHORT_WAIT_MS);
    set_number(cell(place, BLOCKED_AT), number(head + AT));
    put(place, REJOINED, false);
    put(place, GAVE_TURN, gives != 0);
    if gives != 0 {
        give_way(head, place);
    }
    if due == f64::INFINITY {
        due_remove(dues, wait)
    } else {
        due_set(dues, wait, due, 0)
    }
}

/// Its wait was ended at AT, by the thread at `by` or by none: which count its length is of
/// (`BLOCKED_BOUNDS`), and OUTRANKS.
#[no_mangle]
pub unsafe extern "C" fn wakes(
    head: u32,
    place: u32,
    dues: u32,
    wait: u32,
    now: f64,
    by: u32,
) -> u32 {
    changed(head, place, 0, READY);
    rejoin(head, place);
    set_number(cell(place, READY_SINCE), now);
    due_remove(dues, wait);
    let at = number(head + AT);
    set_number(cell(place, WOKEN_AT), at);
    put(place, STOOD_WOKEN, true);
    let lasted = at - number(cell(place, BLOCKED_AT));
    // Said as it is, and not by a list: a list would be a static, which has no room here.
    let past = |bound: f64| (lasted >= bound) as u32;
    let count = past(0.02) + past(0.05) + past(0.1) + past(0.2) + past(0.5) + past(1.0) + past(5.0)
        + past(20.0);
    let outranks = by != 0 && by != place && get(place + LEVEL) > get(by + LEVEL);
    count | if outranks { OUTRANKS } else { 0 }
}
