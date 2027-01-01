/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The threads of a process by what a turn asks of them: who can run, in the queue's order, the
//! most any has had of the processors, and the processors their masks name. `run-queue.js` is the
//! reference. A thread's place and the queue's head lie in the run's memory, each told by the
//! number of its first 32-bit word, 0 for none; only the process's own thread calls. Every live
//! thread has its place in the order, which one suspended keeps; one that ended is in no list.

#![no_std]

use core::ptr::{read, write};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

/// A place, by word. ORDER is a number of 64 bits that orders any two. HAD: the word of the
/// number of 64 bits its row has for what it has had of the processors. The links after it are
/// of the lists it is in: those that can run, in order; those a host call holds; those resumed
/// and suspended again.
const BEFORE: u32 = 0;
const AFTER: u32 = 1;
const ORDER: u32 = 2;
const STATE: u32 = 4;
const FLAGS: u32 = 5;
const ANSWERED: u32 = 6;
const LEVEL: u32 = 7;
const MASK: u32 = 8;
const HAD: u32 = 9;
const TAKING: u32 = 10;
const HELD_LIST: u32 = 12;
const PASSED_LIST: u32 = 14;

/// What a place's flags say. MASKED: it has a mask. The last three are told (`flag`).
const HELD: u32 = 1;
const SUSPENDED: u32 = 2;
const TAKES: u32 = 4;
const LISTED_HELD: u32 = 8;
const LISTED_PASSED: u32 = 16;
const MASKED: u32 = 32;
const RESUMED: u32 = 64;
const REJOINED: u32 = 128;
const CONTINUES: u32 = 256;

const READY: u32 = 0;
const RUNNING: u32 = 1;
const TERMINATED: u32 = 3;

/// The head, by word: the order's ends, the lists' (first and last of each), the counts, and by
/// priority the two that have had the most, then by processor how many name it, and it alone.
const FIRST: u32 = 0;
const LAST: u32 = 1;
const LISTS: u32 = 2;
const READIES: u32 = 8;
const STANDING: u32 = 9;
const ANSWERS: u32 = 10;
const MOST: u32 = 16;
const SECOND: u32 = MOST + LEVELS;
const NAMED: u32 = SECOND + LEVELS;
const PINNED: u32 = NAMED + PROCESSORS;
const LEVELS: u32 = 32;
const PROCESSORS: u32 = 32;

/// Between two places given at the queue's back, for the ones put between them later.
const STEP: f64 = 1048576.0;
/// The bits an answer's number has: what the JavaScript holds without an object.
const ANSWER_BITS: u32 = 30;

fn word(at: u32) -> *mut u32 {
    (at as usize * 4) as *mut u32
}

unsafe fn get(at: u32) -> u32 {
    read(word(at))
}

unsafe fn set(at: u32, value: u32) {
    write(word(at), value)
}

unsafe fn number(at: u32) -> f64 {
    read(word(at) as *const f64)
}

unsafe fn is(place: u32, flag: u32) -> bool {
    get(place + FLAGS) & flag != 0
}

unsafe fn put(place: u32, flag: u32, on: bool) {
    let was = get(place + FLAGS);
    set(place + FLAGS, if on { was | flag } else { was & !flag });
}

/// Takes what has its links at `links` out of a list with its ends at `ends`.
unsafe fn unlink(ends: u32, links: u32, place: u32) {
    let before = get(place + links);
    let after = get(place + links + 1);
    set(if before == 0 { ends } else { before + links + 1 }, after);
    set(if after == 0 { ends + 1 } else { after + links }, before);
}

/// Puts it there before `next`, at the back for 0.
unsafe fn link(ends: u32, links: u32, place: u32, next: u32) {
    let last = get(if next == 0 { ends + 1 } else { next + links });
    set(place + links, last);
    set(place + links + 1, next);
    set(if last == 0 { ends } else { last + links + 1 }, place);
    set(if next == 0 { ends + 1 } else { next + links }, place);
}

unsafe fn order_of(place: u32) -> f64 {
    number(place + ORDER)
}

unsafe fn set_order(place: u32, order: f64) {
    write(word(place + ORDER) as *mut f64, order)
}

/// Into the whole order, before `next`, with a number between its neighbours'.
unsafe fn stand(head: u32, place: u32, next: u32) {
    link(head + FIRST, BEFORE, place, next);
    let last = get(place + BEFORE);
    set_order(
        place,
        if last == 0 {
            if next == 0 { 0.0 } else { order_of(next) - STEP }
        } else if next == 0 {
            order_of(last) + STEP
        } else {
            order_of(last) + 1.0
        },
    );
    if next != 0 && order_of(place) >= order_of(next) {
        // No number left between: all numbered anew, in the order they are in.
        let mut order = 0.0;
        let mut at = get(head + FIRST);
        while at != 0 {
            set_order(at, order);
            order += STEP;
            at = get(at + AFTER);
        }
    }
}

/// Into those that can run, at its place.
unsafe fn enlist(head: u32, place: u32) {
    let mut next = 0;
    let mut at = get(head + LISTS + 1);
    while at != 0 && order_of(at) > order_of(place) {
        next = at;
        at = get(at + TAKING);
    }
    link(head + LISTS, TAKING, place, next);
}

unsafe fn relocate(head: u32, place: u32, next: u32) {
    unlink(head + FIRST, BEFORE, place);
    stand(head, place, next);
    if is(place, TAKES) {
        unlink(head + LISTS, TAKING, place);
        enlist(head, place);
    }
}

unsafe fn had(place: u32) -> f64 {
    number(get(place + HAD))
}

unsafe fn count_had(head: u32, place: u32) {
    let level = get(place + LEVEL);
    let first = get(head + MOST + level);
    if first == place {
        return;
    }
    let second = get(head + SECOND + level);
    if first == 0 || had(place) > had(first) {
        set(head + SECOND + level, first);
        set(head + MOST + level, place);
    } else if second == 0 || had(place) > had(second) {
        set(head + SECOND + level, place);
    }
}

/// One of a priority's two gone, by its end or another priority: looked for anew.
unsafe fn forget_had(head: u32, place: u32, level: u32) {
    if get(head + MOST + level) != place && get(head + SECOND + level) != place {
        return;
    }
    set(head + MOST + level, 0);
    set(head + SECOND + level, 0);
    let mut at = get(head + FIRST);
    while at != 0 {
        if get(at + LEVEL) == level && at != place {
            count_had(head, at);
        }
        at = get(at + AFTER);
    }
}

unsafe fn count_mask(head: u32, place: u32, by: u32) {
    if !is(place, MASKED) {
        return;
    }
    let mask = get(place + MASK);
    for index in 0..PROCESSORS {
        let at = head + NAMED + index;
        set(at, get(at).wrapping_add((mask >> index & 1).wrapping_mul(by)));
    }
    if mask != 0 && mask & (mask - 1) == 0 {
        let at = head + PINNED + mask.trailing_zeros();
        set(at, get(at).wrapping_add(by));
    }
}

unsafe fn listed(head: u32, place: u32, which: u32, flag: u32, links: u32, on: bool) {
    if on != is(place, flag) {
        put(place, flag, on);
        let ends = head + LISTS + which * 2;
        if on {
            link(ends, links, place, 0);
        } else {
            unlink(ends, links, place);
        }
    }
}

/// Its lists, as its record stands now.
unsafe fn follow(head: u32, place: u32) {
    let state = get(place + STATE);
    let takes = !is(place, HELD | SUSPENDED) && (state == READY || state == RUNNING);
    if takes != is(place, TAKES) {
        put(place, TAKES, takes);
        if takes {
            enlist(head, place);
        } else {
            unlink(head + LISTS, TAKING, place);
        }
    }
    listed(head, place, 1, LISTED_HELD, HELD_LIST, is(place, HELD));
    let passed = is(place, SUSPENDED) && state == READY && is(place, RESUMED);
    listed(head, place, 2, LISTED_PASSED, PASSED_LIST, passed);
}

unsafe fn count_ready(head: u32, place: u32, by: u32) {
    if get(place + STATE) == READY {
        set(head + STANDING, get(head + STANDING).wrapping_add(by));
        if !is(place, HELD | SUSPENDED) {
            set(head + READIES, get(head + READIES).wrapping_add(by));
        }
    }
}

const LESS: u32 = u32::MAX;

/// A new thread at the back, its place filled but for links, order and the lists' flags.
#[no_mangle]
pub unsafe extern "C" fn join(head: u32, place: u32) {
    stand(head, place, 0);
    count_ready(head, place, 1);
    follow(head, place);
    count_had(head, place);
    count_mask(head, place, 1);
}

unsafe fn leave(head: u32, place: u32) {
    put(place, HELD | SUSPENDED, false);
    follow(head, place);
    unlink(head + FIRST, BEFORE, place);
    forget_had(head, place, get(place + LEVEL));
    count_mask(head, place, LESS);
}

/// Another state, whether a host call holds it, whether it is suspended: as `field`, 0 to 2.
/// One that ended leaves. Whether it did.
#[no_mangle]
pub unsafe extern "C" fn changed(head: u32, place: u32, field: u32, value: u32) -> u32 {
    count_ready(head, place, LESS);
    match field {
        0 => set(place + STATE, value),
        1 => {
            if is(place, HELD) && value == 0 {
                let answers = get(head + ANSWERS).wrapping_add(1) & ((1 << ANSWER_BITS) - 1);
                set(head + ANSWERS, answers);
                set(place + ANSWERED, answers);
            }
            put(place, HELD, value != 0);
        }
        _ => put(place, SUSPENDED, value != 0),
    }
    if get(place + STATE) == TERMINATED {
        leave(head, place);
        return 1;
    }
    count_ready(head, place, 1);
    follow(head, place);
    0
}

/// It runs at another priority.
#[no_mangle]
pub unsafe extern "C" fn level(head: u32, place: u32, to: u32) {
    let was = get(place + LEVEL);
    if was != to {
        set(place + LEVEL, to);
        forget_had(head, place, was);
        count_had(head, place);
    }
}

/// It may run on the processors of `mask`, or on every one.
#[no_mangle]
pub unsafe extern "C" fn mask(head: u32, place: u32, masked: u32, mask: u32) {
    count_mask(head, place, LESS);
    put(place, MASKED, masked != 0);
    set(place + MASK, mask);
    count_mask(head, place, 1);
}

/// What its record says beside: RESUMED since it ran, REJOINED from a wait, or CONTINUES, its
/// host call owing it the processor.
#[no_mangle]
pub unsafe extern "C" fn flag(head: u32, place: u32, which: u32, on: u32) {
    put(place, which, on != 0);
    if which == RESUMED {
        follow(head, place);
    }
}

#[no_mangle]
pub unsafe extern "C" fn to_back(head: u32, place: u32) {
    if get(head + LAST) != place {
        relocate(head, place, 0);
    }
}

/// Behind the ones back from a wait at the queue's front, before every other.
#[no_mangle]
pub unsafe extern "C" fn to_front(head: u32, place: u32) {
    let mut next = get(head + FIRST);
    while next != place && is(next, REJOINED) {
        next = get(next + AFTER);
    }
    if next != place {
        relocate(head, place, next);
    }
}

/// What it has had has grown.
#[no_mangle]
pub unsafe extern "C" fn had_more(head: u32, place: u32) {
    count_had(head, place);
}

/// The live thread of a priority or above, other than `place`, that has had the most; 0 where
/// there is none that had any.
#[no_mangle]
pub unsafe extern "C" fn had_most(head: u32, place: u32, level: u32) -> u32 {
    let mut ms = 0.0;
    let mut found = 0;
    for at in level..LEVELS {
        let first = get(head + MOST + at);
        let by = if first == place { get(head + SECOND + at) } else { first };
        if by != 0 && had(by) > ms {
            ms = had(by);
            found = by;
        }
    }
    found
}

/// Whether the host answered `one`'s last call before `other`'s, the count past its end or not.
#[no_mangle]
pub unsafe extern "C" fn answered_before(one: u32, other: u32) -> u32 {
    let apart = get(one + ANSWERED).wrapping_sub(get(other + ANSWERED));
    ((apart << (32 - ANSWER_BITS)) as i32).is_negative() as u32
}

/// Whether a thread's host call, still to answer, owes it the processor.
#[no_mangle]
pub unsafe extern "C" fn continues_late(head: u32) -> u32 {
    let mut at = get(head + LISTS + 2);
    while at != 0 {
        if is(at, CONTINUES) {
            return 1;
        }
        at = get(at + HELD_LIST + 1);
    }
    0
}
