/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A slice is over: all that is told of its thread at once, where JavaScript told it in ten calls
//! and writes (`scheduling.js`, `slices.closes`).

use super::stops::{AT, BLOCKED_AT};
use super::{
    add, called_in, cell, changed, ended, flag, get, is, number, put, ran, rated,
    set_number, BLOCKED, BOOSTED, HELD_MS, RAISED_ONE, READY, READY_SINCE, REJOINED, RESUMED, RUNNING, STATE,
    TAKES_TURN,
};

/// Of `how`: it ran on another executor; it lives on one and was a guest on this; it has called the
/// host ever. From COULD up, how many stood ready beside it.
const ELSEWHERE: u32 = 1;
const DWELLS: u32 = 2;
const CALLS: u32 = 4;
const COULD: u32 = 8;
/// Of a thread's flags: its last slice was on the process's own executor; its rate of calls is of
/// something.
const RAN_HERE: u32 = 32768;
const CROSS_SEEN: u32 = 65536;
/// Of a thread's row: what visits may still cost it, in ms (`waitsHere`), and the most of it.
const PATIENCE: u32 = 25;
const VISIT_MS: f64 = 2.0;
/// The share of what a thread runs that it stands for visitors before it goes to another executor
/// after all: one ms for ten. Short visits can fill an executor: beside a thread of 0.5 ms of work
/// and 0.25 of wait the one that stayed had a fifth of it, and the other executor idled. A game's
/// sound thread takes a hundredth. Chosen, not measured.
const VISIT_SHARE: f64 = 1.0 / 10.0;

/// The slice of `place` told in the head's numbers ended at `now` of the guest's time, `did`
/// instructions with its work past the `instructions` of ASKED, in which it called the host
/// `crossed` times. `staying`: who waits on this executor for its visit to end, or 0. Whether it
/// was a long one.
#[no_mangle]
pub unsafe extern "C" fn closes(
    head: u32,
    place: u32,
    staying: u32,
    instructions: f64,
    did: f64,
    asked: f64,
    crossed: f64,
    now: f64,
    how: u32,
) -> u32 {
    let held = number(head + HELD_MS);
    let away = how & ELSEWHERE;
    if away == 0 {
        rated(head, place, did, asked);
        if place == get(head + RAISED_ONE) {
            ran(head, place, held);
        }
    }
    put(place, RAN_HERE, how & (ELSEWHERE | DWELLS) == 0);
    if is(place, RESUMED) {
        flag(head, place, RESUMED, 0);
    }
    if instructions > 0.0 || crossed > 0.0 {
        // Each call adds its share of the window, the slice's instructions age what was there: a
        // short slice ending in a call weighs as little as its few instructions.
        put(place, CROSS_SEEN, true);
        if how & CALLS != 0 {
            called_in(place, instructions, crossed);
        }
    }
    put(place, BOOSTED, false);
    put(place, TAKES_TURN, false);
    let patience = number(cell(place, PATIENCE)) + held * VISIT_SHARE;
    set_number(cell(place, PATIENCE), if patience < VISIT_MS { patience } else { VISIT_MS });
    if away == 0 && staying != 0 && staying != place {
        add(cell(staying, PATIENCE), -held);
    }
    let state = get(place + STATE);
    if state == BLOCKED {
        // It waits since the slice's end; what it was told as it began was the last look before.
        set_number(cell(place, BLOCKED_AT), number(head + AT));
    }
    let runs = state == RUNNING;
    if runs {
        changed(head, place, 0, READY);
        set_number(cell(place, READY_SINCE), now);
        put(place, REJOINED, false);
    }
    ended(head, place, instructions, away, runs as u32, how / COULD)
}
