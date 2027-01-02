/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A thread's slice on the process's own executor begins, and any slice is over: all that is told of
//! its thread at once, and who stood ready beside it meanwhile, where JavaScript told it in some
//! twenty calls and writes (`scheduling.js`, `slices.opens` and `slices.closes`).

use super::stops::{AT, BLOCKED_AT};
use super::among::{stays_here, STAYING};
use super::{
    add, asked, called_in, cell, changed, ended, flag, get, is, least, least_u, number, put, ran, rated,
    set, set_number, settle, soonest, AWAY, BLOCKED, BOOSTED, CLEAR, GAVE_TURN, HELD_MS, LISTS,
    RAISED_ONE, READY, READY_SINCE, REJOINED, RESUMED, RUNNING, STANDING, STATE, TAKES_TURN, TAKING,
    TERMINATED,
};

/// Of `how`: it ran on another executor; it lives on one and was a guest on this; it has called the
/// host ever; whether others could run what stood beside it is looked at anew.
const ELSEWHERE: u32 = 1;
const DWELLS: u32 = 2;
const CALLS: u32 = 4;
const LOOKS: u32 = 8;
/// Of what `closes` answers: it was a long one; the time others stood before it is told, and that
/// with it, each with whether another executor would have freed one of them.
const LONG: u32 = 1;
const TOLD: u32 = 2;
const TOLD_WITH_IT: u32 = 8;
const NEEDED: u32 = 2;
/// Of `how` as one begins: others' threads do not wait for its end, and there are others at all.
const OTHERS: u32 = 1;
const SHARED: u32 = 2;

/// Of the head, by word: who stood ready as the slice began, the first and how many; the time such
/// stood, in ms, not told yet, beside how many, and whether another executor was needed; the two
/// times told; and whether the slice is one alone on the machine.
const STOOD: u32 = 2298;
const STAND: u32 = 2299;
const STOOD_FOR: u32 = 2300;
const STOOD_BESIDE: u32 = 2302;
const NEEDS: u32 = 2303;
const TELLS: u32 = 2304;
const SOLO: u32 = 2308;
/// One that waited for a visit and ended (`among.js`).
const GONE: u32 = u32::MAX;
/// Of a place, the next of those; of a row, the ms it stood so.
const STOOD_NEXT: u32 = 42;
const READY_MS: u32 = 15;
/// Of the turn's block: who lives on another executor is never one that stays (`among.rs`).
const WALL: u32 = 16;
/// The ms told at once, not a slice at a time.
const TOLD_MS: f64 = 10.0;
/// How far off, in guest ms, the soonest deadline must be for a turn alone.
const SOLO_CLEAR_MS: f64 = 16.0;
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

/// The slice of `place` begins at `now` of the guest's time; `before` had the processor, or 0. The
/// instructions it is given, by its rate and the soonest of the deadlines at `waits` and `timers`.
#[no_mangle]
pub unsafe extern "C" fn opens(
    head: u32,
    place: u32,
    before: u32,
    waits: u32,
    timers: u32,
    now: f64,
    how: u32,
) -> f64 {
    if before != 0 && get(before + STATE) == RUNNING {
        changed(head, before, 0, READY);
        set_number(cell(before, READY_SINCE), now);
    }
    if is(place, AWAY) {
        settle(head);
    }
    changed(head, place, 0, RUNNING);
    stands(head);
    let clear = least(soonest(waits), soonest(timers)) - now;
    set_number(head + CLEAR, clear);
    let others = how & OTHERS != 0;
    let solo = (how & SHARED == 0 || others) && get(head + STANDING) == 0 && clear > SOLO_CLEAR_MS;
    set(head + SOLO, solo as u32);
    asked(head, place, solo as u32, others as u32)
}

/// Lists who stands ready: none that gave its turn away.
unsafe fn stands(head: u32) {
    let mut link = head + STOOD;
    let mut many = 0;
    let mut at = get(head + LISTS);
    while at != 0 {
        if get(at + STATE) == READY && !is(at, GAVE_TURN) {
            set(link, at);
            link = at + STOOD_NEXT;
            many += 1;
        }
        at = get(at + TAKING + 1);
    }
    set(link, 0);
    set(head + STAND, many);
}

/// The time others stood till now is told, in the `which`th of TELLS: 0, or `told` and whether an
/// executor was needed.
unsafe fn tells(head: u32, which: u32, told: u32) -> u32 {
    let stood = number(head + STOOD_FOR);
    if !(stood > 0.0) {
        return 0;
    }
    set_number(head + TELLS + which * 2, stood);
    set_number(head + STOOD_FOR, 0.0);
    told * if get(head + NEEDS) != 0 { 1 + NEEDED } else { 1 }
}

/// Those that stood ready beside the slice of `place` stood for the `held` ms it took.
unsafe fn stood_by(head: u32, block: u32, place: u32, held: f64, looks: bool) -> u32 {
    let mut at = get(head + STOOD);
    while at != 0 {
        add(cell(at, READY_MS), held);
        at = get(at + STOOD_NEXT);
    }
    // One that gave its turn away did not compute beside them.
    if is(place, GAVE_TURN) {
        return 0;
    }
    let many = get(head + STAND);
    let mut said = 0;
    // Another executor frees neither of two that run on this one alone. Which are so changes over a
    // million instructions: looked at now and then, and the time summed till then.
    if many != get(head + STOOD_BESIDE) || looks {
        said = tells(head, 0, TOLD);
        set(head + STOOD_BESIDE, many);
        set_number(block + WALL, number(head + AT));
        let mut needs = !stays(block, place);
        at = get(head + STOOD);
        while at != 0 {
            needs |= !stays(block, at);
            at = get(at + STOOD_NEXT);
        }
        set(head + NEEDS, needs as u32);
    }
    add(head + STOOD_FOR, held);
    if number(head + STOOD_FOR) >= TOLD_MS {
        said |= tells(head, 1, TOLD_WITH_IT);
    }
    said
}

/// Whether it runs on this executor and no other: one that ended could have run on any.
unsafe fn stays(block: u32, thread: u32) -> bool {
    get(thread + STATE) != TERMINATED && stays_here(block, thread) != 0
}

/// The slice of `place` told in the head's numbers ended at `now` of the guest's time, `did`
/// instructions with its work past the `instructions` of ASKED, in which it called the host
/// `crossed` times. `block`: the turn's (`among.rs`), where who waits on this executor for its
/// visit to end is. What is to be told.
#[no_mangle]
pub unsafe extern "C" fn closes(
    head: u32,
    block: u32,
    place: u32,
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
    let staying = get(block + STAYING);
    if away == 0 && staying != 0 && staying != GONE && staying != place {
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
    let many = get(head + STAND);
    let could = if is(place, GAVE_TURN) { 0 } else { least_u(many, 3) };
    let long = ended(head, place, instructions, away, runs as u32, could) * LONG;
    if away != 0 || many == 0 {
        return long;
    }
    long | stood_by(head, block, place, held, how & LOOKS != 0)
}
