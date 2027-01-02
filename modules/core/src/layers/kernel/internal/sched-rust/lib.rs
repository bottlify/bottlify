/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The threads of a process by what a turn asks of them: who can run, in the queue's order, the
//! most any has had of the processors, and the processors their masks name; and which of them runs
//! next, for how long, and what its slice is counted as. `run-queue.js`, `turn-choice.js` and
//! `slice-account.js` are the reference, and `system/deadlines.js` that of the deadlines at the
//! end, a list of due times by ids their owner keeps. A thread's place and the queue's head lie in the run's memory, each told by the
//! number of its first 32-bit word, 0 for none; only the process's own thread calls. Every live
//! thread has its place in the order, which one suspended keeps; one that ended is in no list, and
//! its place is read till the next `pick`, and written till its slice, on whichever executor, is
//! accounted for: given back only after both, which ON_SLICE says of the second.

#![no_std]

use core::ptr::{read, write};

mod among;
mod lock;
mod owned;
mod posts;
mod sleeps;
mod waits;

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}

/// A place, by word. ORDER is a number of 64 bits that orders any two. ROW: the word its row of
/// numbers of 64 bits begins at. BOOSTS: the turns it had for having starved. The links after it are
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
const ROW: u32 = 9;
const TAKING: u32 = 10;
const HELD_LIST: u32 = 12;
const PASSED_LIST: u32 = 14;
const BOOSTS: u32 = 16;
/// Its time in slices by second: the last it had any in and 1, 0 for none, then SECONDS numbers of
/// 64 bits, a second's at its number's remainder; those not since are of no second of the window.
const ID: u32 = 17;
const BUSY: u32 = 18;

/// Of a row's numbers (`threadFields`): when its last slice ended, since when it is ready, what it
/// used of its quantum, ran since its last wait and runs between two, its instructions a ms, its
/// processor time, its calls an instruction, its instructions, those on other executors, and what
/// it has had of the processors.
const LAST_RAN: u32 = 0;
const READY_SINCE: u32 = 1;
const USED: u32 = 2;
const SINCE_WAIT: u32 = 3;
const BETWEEN_WAITS: u32 = 4;
const RATE: u32 = 5;
const CPU: u32 = 6;
const CROSSED: u32 = 7;
const RETIRED: u32 = 8;
const ELSEWHERE: u32 = 9;
const HAD: u32 = 14;

/// What a place's flags say. MASKED: it has a mask. From RESUMED on they are told (`flag`), and
/// those of `turn-choice.js` changed here too: AWAY, back and not settled; GAVE_TURN; TAKES_TURN,
/// owed one; BOOSTED; OFFERED, one of those a turn chooses from.
const HELD: u32 = 1;
const SUSPENDED: u32 = 2;
const TAKES: u32 = 4;
const LISTED_HELD: u32 = 8;
const LISTED_PASSED: u32 = 16;
const MASKED: u32 = 32;
const RESUMED: u32 = 64;
const REJOINED: u32 = 128;
const CONTINUES: u32 = 256;
const AWAY: u32 = 512;
const GAVE_TURN: u32 = 1024;
const TAKES_TURN: u32 = 2048;
const BOOSTED: u32 = 4096;
const OFFERED: u32 = 8192;
/// From its slice's start to its account, whatever its state in between.
const ON_SLICE: u32 = 16384;

const READY: u32 = 0;
const RUNNING: u32 = 1;
const BLOCKED: u32 = 2;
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
/// The place of the starved thread whose boost lasts, or 0; what became of boosts and of turns
/// an answer could have continued, each counted; then, of 64 bits, the rules' settings in ms and
/// what is left of the boost and was had of boosts.
const RAISED_ONE: u32 = PINNED + PROCESSORS;
const ALL_BOOSTS: u32 = RAISED_ONE + 1;
const USED_UP: u32 = RAISED_ONE + 2;
const WAITED: u32 = RAISED_ONE + 3;
const REPLACED: u32 = RAISED_ONE + 4;
const CONTINUED: u32 = RAISED_ONE + 5;
const OUTRANKED: u32 = RAISED_ONE + 6;
const STARVED_TURNS: u32 = RAISED_ONE + 7;
const LATE: u32 = RAISED_ONE + 8;
/// Whether `read_least` met one back and not settled.
const MET: u32 = RAISED_ONE + 9;
const STARVATION: u32 = RAISED_ONE + 10;
const QUANTUM_MS: u32 = STARVATION + 2;
const LEAD_MS: u32 = STARVATION + 4;
const BOOST_MS: u32 = STARVATION + 6;
const BOOST_LEFT: u32 = STARVATION + 8;
const RAISED_MS: u32 = STARVATION + 10;
/// More settings, and the numbers of a slice (`of` of `slice-account.js`).
const QUANTUM: u32 = STARVATION + 12;
const SOLO_QUANTUM: u32 = STARVATION + 14;
const TURN_MS: u32 = STARVATION + 16;
const CLEAR: u32 = STARVATION + 18;
const HELD_MS: u32 = STARVATION + 20;
const BEGAN: u32 = STARVATION + 22;
const FROM: u32 = STARVATION + 24;
const TO: u32 = STARVATION + 26;
const ASKED: u32 = STARVATION + 28;
const LAST_RATE: u32 = STARVATION + 30;
/// What slices came to, for the report: when the last of any ended and the processor time of all;
/// their number, and of those past their length, the longest, where it ended and began and whose
/// (its id and 1, 0 for none); the one of most instructions since the figures were published, and
/// where it began; by how many others stood ready beside, to three, the time and instructions.
const LAST_END: u32 = LAST_RATE + 2;
const CPU_ALL: u32 = LAST_RATE + 4;
const TURNS: u32 = LAST_RATE + 6;
const OVERRUNS: u32 = LAST_RATE + 8;
const WORST: u32 = LAST_RATE + 10;
const WORST_AT: u32 = LAST_RATE + 12;
const WORST_FROM: u32 = LAST_RATE + 14;
const WORST_ON: u32 = LAST_RATE + 16;
const HEAVIEST: u32 = LAST_RATE + 18;
const HEAVIEST_FROM: u32 = LAST_RATE + 20;
const BESIDE_MS: u32 = LAST_RATE + 22;
const BESIDE_RAN: u32 = BESIDE_MS + 8;
/// The last turns, written over in turn: the next one's place, then of each its thread's id and
/// how long it took, when it ended and the time since the one before.
const RECENT_AT: u32 = BESIDE_RAN + 8;
const RECENT: u32 = RECENT_AT + 2;
const RECENT_TURNS: u32 = 256;
/// The time between slices by second of the last SECONDS, as BUSY of a place.
const BETWEEN: u32 = RECENT + RECENT_TURNS * 8;

/// The seconds a BUSY keeps, and a slice's length in ms that `ended` tells of.
const SECONDS: u32 = 10;
const LONG_MS: f64 = 5.0;

/// The instructions a thread's rate of calls forgets half over, the fewest of a slice cut short by
/// a deadline, and how many turns of TURN_MS one must be beyond for a turn to take as long.
const CROSS_HALF: f64 = 1_000_000.0;
const DEADLINE_SLICE: f64 = 1000.0;
const TURN_CLEAR: f64 = 4.0;
/// The terms of `halved`.
const TERMS: u32 = 17;

/// Above anything a thread can ask for: what a starved thread is raised to for its next turn; and
/// for the rest of its boost, level with time-critical threads.
const STARVED: u32 = 16;
const RAISED: u32 = 15;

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

unsafe fn set_number(at: u32, value: f64) {
    write(word(at) as *mut f64, value)
}

unsafe fn count(at: u32) {
    set(at, get(at).wrapping_add(1))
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
    set_number(place + ORDER, order)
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

/// Where a place's row has a number.
unsafe fn cell(place: u32, column: u32) -> u32 {
    get(place + ROW) + column * 2
}

unsafe fn had(place: u32) -> f64 {
    number(cell(place, HAD))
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
        0 => {
            set(place + STATE, value);
            if value == RUNNING {
                put(place, ON_SLICE, true);
            }
        }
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

/// To the back of the queue, its quantum whole again: what it had is used, or given away.
#[no_mangle]
pub unsafe extern "C" fn give_way(head: u32, place: u32) {
    set_number(cell(place, USED), 0.0);
    to_back(head, place);
}

/// It has had at least `least` ms of the processors.
unsafe fn has_least(head: u32, place: u32, least: f64) {
    if had(place) < least {
        set_number(cell(place, HAD), least);
    }
    count_had(head, place);
}

/// The least that one that can run, of `place`'s priority or above and not it, has had, less those
/// back and not settled (MET); where there is none, the most that any such thread has had.
unsafe fn read_least(head: u32, place: u32) -> f64 {
    let level = get(place + LEVEL);
    let mut least = f64::INFINITY;
    let mut at = get(head + LISTS);
    while at != 0 {
        if at != place {
            if is(at, AWAY) {
                set(head + MET, 1);
            } else if get(at + LEVEL) >= level && had(at) < least {
                least = had(at);
            }
        }
        at = get(at + TAKING + 1);
    }
    if least == f64::INFINITY {
        let most = had_most(head, place, level);
        least = if most == 0 { 0.0 } else { had(most) };
    }
    least
}

/// Those that are back have had as much as the least of their equals that stayed.
#[no_mangle]
pub unsafe extern "C" fn settle(head: u32) {
    let mut at = get(head + LISTS);
    while at != 0 {
        if is(at, AWAY) {
            has_least(head, at, read_least(head, at));
        }
        at = get(at + TAKING + 1);
    }
    set(head + MET, 0);
    // Those that came back together are none of the ones that stayed.
    at = get(head + LISTS);
    while at != 0 {
        put(at, AWAY, false);
        at = get(at + TAKING + 1);
    }
}

/// A new thread has had as much as its equals.
#[no_mangle]
pub unsafe extern "C" fn begins(head: u32, place: u32) {
    has_least(head, place, read_least(head, place));
}

/// The place of a thread whose wait has ended: before those that compute and behind those woken
/// before it; at the back where it has had LEAD_MS more than the one that had the least.
#[no_mangle]
pub unsafe extern "C" fn rejoin(head: u32, place: u32) {
    if number(head + QUANTUM_MS) == 0.0 {
        return;
    }
    if is(place, GAVE_TURN) {
        // Behind its equals since then; the slice that gave the turn was counted after.
        set_number(cell(place, USED), 0.0);
        return;
    }
    let mut least = read_least(head, place);
    if get(head + MET) != 0 {
        settle(head);
        least = read_least(head, place);
    }
    put(place, AWAY, false);
    has_least(head, place, least);
    let used = had(place) - least;
    set_number(cell(place, USED), used);
    if used >= number(head + LEAD_MS) {
        give_way(head, place);
        return;
    }
    to_front(head, place);
    put(place, REJOINED, true);
}

/// What a thread ranks at time `at`: starved, raised since, or its priority.
unsafe fn rank(head: u32, place: u32, at: f64) -> u32 {
    let raised = get(head + RAISED_ONE);
    if place == raised {
        return RAISED;
    }
    if (raised == 0 || is(raised, HELD | SUSPENDED) || is(place, TAKES_TURN))
        && at - number(cell(place, READY_SINCE)) >= number(head + STARVATION)
    {
        return STARVED;
    }
    get(place + LEVEL)
}

/// The next of those offered from `place` on, or 0.
unsafe fn offered(mut place: u32) -> u32 {
    while place != 0 && !is(place, OFFERED) {
        place = get(place + TAKING + 1);
    }
    place
}

/// The one whose host call's answer lets it go on ahead of the others, unless one of them has
/// starved or outranks it; 0 for none.
unsafe fn goes_on(head: u32, first: u32, at: f64) -> u32 {
    let mut resumed = 0;
    let mut one = first;
    while one != 0 {
        // Of several, the one answered first: their places are from before they asked.
        if is(one, CONTINUES) && (resumed == 0 || answered_before(one, resumed) != 0) {
            resumed = one;
        }
        one = offered(get(one + TAKING + 1));
    }
    if resumed == 0 {
        if continues_late(head) != 0 {
            count(head + LATE);
        }
        return 0;
    }
    put(resumed, CONTINUES, false);
    let mine = rank(head, resumed, at);
    let mut starved = false;
    let mut outranked = false;
    one = first;
    while one != 0 {
        if one != resumed {
            let its = rank(head, one, at);
            starved |= its == STARVED;
            outranked |= its > mine;
        }
        one = offered(get(one + TAKING + 1));
    }
    if starved {
        count(head + STARVED_TURNS);
    } else if outranked {
        count(head + OUTRANKED);
    } else {
        count(head + CONTINUED);
        return resumed;
    }
    0
}

/// A boost ends with a wait, of whatever kind, but a call its host answers later.
unsafe fn end_raise(head: u32) {
    let raised = get(head + RAISED_ONE);
    if raised != 0 && (get(raised + STATE) != READY || is(raised, SUSPENDED)) {
        set(head + RAISED_ONE, 0);
        count(head + WAITED);
    }
}

/// And where nobody is chosen, that of one that ended: its place is another's after this.
unsafe fn end_raise_of_ended(head: u32) {
    let raised = get(head + RAISED_ONE);
    if raised != 0 && get(raised + STATE) == TERMINATED {
        end_raise(head);
    }
}

/// The thread to run of those OFFERED, which it is no more: the highest priority, the queue's order
/// among equals, one passed over too long first of all. 0 where none is. `at`: the guest's time.
#[no_mangle]
pub unsafe extern "C" fn pick(head: u32, at: f64) -> u32 {
    end_raise(head);
    let first = offered(get(head + LISTS));
    let mut next = first;
    if first != 0 && offered(get(first + TAKING + 1)) != 0 {
        next = goes_on(head, first, at);
        if next == 0 {
            next = ranked(head, first, at);
        }
    }
    if next != 0 {
        put(next, OFFERED, false);
    }
    next
}

/// `next`'s answer where the choice is not the queue's alone: no place begins there.
const ASK: u32 = 1;

/// The thread to run of all that are ready, as `pick` has it, on `processor` where no other is
/// open: 0 where none is ready, ASK where a mask keeps one of them from it, or with `asks` more
/// than one is ready, one of which may have another executor asked for.
#[no_mangle]
pub unsafe extern "C" fn next(head: u32, processor: u32, asks: u32, at: f64) -> u32 {
    let mut ready = 0;
    let mut one = get(head + LISTS);
    while one != 0 {
        if get(one + STATE) == READY {
            if is(one, MASKED) && get(one + MASK) >> processor & 1 == 0 {
                offer_none(head);
                return ASK;
            }
            put(one, OFFERED, true);
            ready += 1;
        }
        one = get(one + TAKING + 1);
    }
    if asks != 0 && ready > 1 {
        offer_none(head);
        return ASK;
    }
    if ready == 0 {
        // Chosen of none, a boost would end a turn early.
        return 0;
    }
    let chosen = pick(head, at);
    if ready > 1 {
        offer_none(head);
    }
    chosen
}

unsafe fn offer_none(head: u32) {
    let mut one = get(head + LISTS);
    while one != 0 {
        put(one, OFFERED, false);
        one = get(one + TAKING + 1);
    }
}

/// Of several, the first of the highest rank; one that starved is raised.
unsafe fn ranked(head: u32, first: u32, at: f64) -> u32 {
    let mut next = first;
    let mut best = rank(head, first, at);
    let mut one = offered(get(first + TAKING + 1));
    while one != 0 {
        let its = rank(head, one, at);
        if its > best {
            best = its;
            next = one;
        }
        one = offered(get(one + TAKING + 1));
    }
    if best == STARVED {
        put(next, BOOSTED, true);
        count(next + BOOSTS);
        count(head + ALL_BOOSTS);
        if number(head + BOOST_MS) > 0.0 && !is(next, TAKES_TURN) {
            if get(head + RAISED_ONE) != 0 {
                count(head + REPLACED);
            }
            set(head + RAISED_ONE, next);
            set_number(head + BOOST_LEFT, number(head + BOOST_MS));
        }
    }
    next
}

/// A slice of it on the process's own executor took `held` ms, its boost's.
#[no_mangle]
pub unsafe extern "C" fn ran(head: u32, place: u32, held: f64) {
    if place != get(head + RAISED_ONE) {
        return;
    }
    set_number(head + RAISED_MS, number(head + RAISED_MS) + held);
    let left = number(head + BOOST_LEFT) - held;
    set_number(head + BOOST_LEFT, left);
    if left <= 0.0 {
        count(head + USED_UP);
        set(head + RAISED_ONE, 0);
    }
}

/// Whether a ready thread would be chosen before the one that runs.
#[no_mangle]
pub unsafe extern "C" fn outranked(head: u32, place: u32, at: f64) -> u32 {
    let mine = if place == get(head + RAISED_ONE) { RAISED } else { get(place + LEVEL) };
    let mut other = get(head + LISTS);
    while other != 0 {
        if other != place && get(other + STATE) == READY && rank(head, other, at) >= mine {
            return 1;
        }
        other = get(other + TAKING + 1);
    }
    0
}

fn least(one: f64, other: f64) -> f64 {
    if other < one { other } else { one }
}

fn most(one: f64, other: f64) -> f64 {
    if other > one { other } else { one }
}

/// A number of 0 or more without its fraction.
fn whole(of: f64) -> f64 {
    of as u64 as f64
}

/// The instructions its slice is given. `solo`: nobody is ready beside it; `others`: other
/// executors' threads do not wait for its end.
#[no_mangle]
pub unsafe extern "C" fn asked(head: u32, place: u32, solo: u32, others: u32) -> f64 {
    let its = number(cell(place, RATE));
    let per_ms = if its == 0.0 { number(head + LAST_RATE) } else { its };
    let clear = number(head + CLEAR);
    let turn = number(head + TURN_MS);
    let mut given = number(head + QUANTUM);
    if solo != 0 {
        given = number(head + SOLO_QUANTUM);
    } else if turn > 0.0 && others != 0 && clear > turn * TURN_CLEAR {
        given = least(number(head + SOLO_QUANTUM), most(given, whole(per_ms * turn)));
    }
    // No turn past the soonest deadline, at that rate.
    if clear == f64::INFINITY || per_ms == 0.0 {
        return given;
    }
    least(given, most(DEADLINE_SLICE, whole(per_ms * most(0.0, clear))))
}

/// An average that takes a quarter of what is new.
fn nearer(was: f64, new: f64) -> f64 {
    was * 0.75 + new * 0.25
}

/// Its rate, of a slice that ran its length: `did` instructions of `asked` in HELD_MS.
#[no_mangle]
pub unsafe extern "C" fn rated(head: u32, place: u32, did: f64, asked: f64) {
    let held = number(head + HELD_MS);
    let turn = number(head + TURN_MS);
    if held > 0.0 && (did >= asked || turn > 0.0 && held >= turn) {
        let at = cell(place, RATE);
        let was = number(at);
        let rate = if was == 0.0 { did / held } else { nearer(was, did / held) };
        set_number(at, rate);
        set_number(head + LAST_RATE, rate);
    }
}

/// 0.5 to the power of `x`, at least 0, by the sums and products of its reference.
fn halved(x: f64) -> f64 {
    let wholes = whole(x);
    if wholes > 1023.0 {
        return 0.0;
    }
    let part = (x - wholes) * core::f64::consts::LN_2;
    let mut sum = 1.0;
    let mut term = TERMS;
    while term > 0 {
        sum = 1.0 - part / term as f64 * sum;
        term -= 1;
    }
    for _ in 0..wholes as u32 {
        sum *= 0.5;
    }
    sum
}

/// Its rate of calls, once it ran `instructions` more and called `calls` times in them: before the
/// slice is counted.
#[no_mangle]
pub unsafe extern "C" fn called_in(place: u32, instructions: f64, calls: f64) {
    let ran = if instructions > 0.0 { instructions } else { 1.0 };
    let kept = halved(ran / CROSS_HALF);
    // The part of the window it had filled before, and has now.
    let filled = 1.0 - halved(number(cell(place, RETIRED)) / CROSS_HALF);
    let known = filled * kept + 1.0 - kept;
    let at = cell(place, CROSSED);
    set_number(at, (number(at) * filled * kept + calls * (1.0 - kept) / ran) / known);
}

unsafe fn add(at: u32, more: f64) {
    set_number(at, number(at) + more);
}

/// `ms` more in a second of a BUSY, those it skipped emptied; one before its window is let go.
unsafe fn busy(at: u32, second: u32, ms: f64) {
    let last = get(at);
    let now = second + 1;
    if now > last {
        let from = if last == 0 || now - last > SECONDS { now - least_u(now, SECONDS) } else { last };
        for empty in from..now {
            set_number(at + 2 + empty % SECONDS * 2, 0.0);
        }
        set(at, now);
    } else if last - now >= SECONDS {
        return;
    }
    add(at + 2 + second % SECONDS * 2, ms);
}

fn least_u(one: u32, other: u32) -> u32 {
    if other < one { other } else { one }
}

/// A slice of `place` among the machine's, before the thread's own account.
unsafe fn sum(head: u32, place: u32, instructions: f64, could: u32) {
    let held = number(head + HELD_MS);
    let began = number(head + BEGAN);
    add(head + TURNS, 1.0);
    add(head + CPU_ALL, held);
    add(head + BESIDE_MS + could * 2, held);
    add(head + BESIDE_RAN + could * 2, instructions);
    let last = number(head + LAST_END);
    let ended = began + held;
    // Slices on several executors overlap: none of that is time between them.
    let outside = if last == 0.0 || began < last { 0.0 } else { began - last };
    let at = get(head + RECENT_AT);
    set(head + RECENT_AT, (at + 1) % RECENT_TURNS);
    let turn = head + RECENT + at * 8;
    set_number(turn, get(place + ID) as f64);
    set_number(turn + 2, held);
    set_number(turn + 4, ended);
    set_number(turn + 6, outside);
    let second = (began / 1000.0) as u32;
    busy(place + BUSY, second, held);
    // Only the part of the gap inside the window.
    let window = (second as f64 - SECONDS as f64 + 1.0) * 1000.0;
    let since = most(last, window);
    busy(head + BETWEEN, second, if last == 0.0 || began < since { 0.0 } else { began - since });
    set_number(head + LAST_END, most(last, ended));
    if instructions > number(head + HEAVIEST) {
        set_number(head + HEAVIEST, instructions);
        set_number(head + HEAVIEST_FROM, number(head + FROM));
    }
    if instructions > number(head + ASKED) {
        add(head + OVERRUNS, 1.0);
        if instructions > number(head + WORST) {
            set_number(head + WORST, instructions);
            set_number(head + WORST_AT, number(head + TO));
            set_number(head + WORST_FROM, number(head + FROM));
            set_number(head + WORST_ON, get(place + ID) as f64 + 1.0);
        }
    }
}

/// Its slice began at BEGAN, took HELD_MS, ran from FROM to TO and was given ASKED instructions;
/// one that `runs` on and used its quantum gives way. `away`: it ran on another executor; `could`:
/// how many stood ready beside it. Whether it took LONG_MS.
#[no_mangle]
pub unsafe extern "C" fn ended(
    head: u32,
    place: u32,
    instructions: f64,
    away: u32,
    runs: u32,
    could: u32,
) -> u32 {
    sum(head, place, instructions, could);
    let held = number(head + HELD_MS);
    set_number(cell(place, LAST_RAN), number(head + LAST_END));
    add(cell(place, RETIRED), instructions);
    if away != 0 {
        add(cell(place, ELSEWHERE), instructions);
    }
    add(cell(place, CPU), held);
    add(cell(place, USED), held);
    add(cell(place, HAD), held);
    let state = get(place + STATE);
    if state != TERMINATED {
        count_had(head, place);
    }
    put(place, AWAY, !is(place, TAKES));
    put(place, ON_SLICE, false);
    add(cell(place, SINCE_WAIT), held);
    // A turn given away is no wait.
    if state == BLOCKED && !is(place, GAVE_TURN) {
        let ran = number(cell(place, SINCE_WAIT));
        let at = cell(place, BETWEEN_WAITS);
        let was = number(at);
        set_number(at, if was < 0.0 { ran } else { nearer(was, ran) });
        set_number(cell(place, SINCE_WAIT), 0.0);
    }
    if runs != 0 && number(cell(place, USED)) >= number(head + QUANTUM_MS) {
        give_way(head, place);
    }
    (held >= LONG_MS) as u32
}

/// Deadlines, by word of their place: how many are due some time, how many ids there ever were
/// and are free, for how many there is room, and the next rank, a number of 64 bits. After them
/// by id when each is due and its rank, 64 bits; the ids by place in the heap; each id's place
/// there or what it is instead; the ids free, the last given back last; and those `due_taken`
/// took out, in order. Of two due together the one of the lesser rank is first.
const SIZE: u32 = 0;
const CLAIMED: u32 = 1;
const FREED: u32 = 2;
const ROOM: u32 = 3;
const RANK: u32 = 4;
const DUES: u32 = 8;
/// What an id's place says instead: claimed and not due, taken and not visited, nobody's.
const IDLE: u32 = u32::MAX;
const TAKEN: u32 = u32::MAX - 1;
const FREE: u32 = u32::MAX - 2;

unsafe fn due_at(of: u32, id: u32) -> u32 {
    of + DUES + id * 2
}

unsafe fn rank_at(of: u32, id: u32) -> u32 {
    of + DUES + (get(of + ROOM) + id) * 2
}

/// The `which`th of the lists of ids, from 0: HEAP, WHERE, SPARE and OUT.
unsafe fn ids(of: u32, which: u32) -> u32 {
    of + DUES + get(of + ROOM) * (4 + which)
}

const HEAP: u32 = 0;
const WHERE: u32 = 1;
const SPARE: u32 = 2;
const OUT: u32 = 3;

unsafe fn sooner(of: u32, one: u32, other: u32) -> bool {
    let (mine, its) = (number(due_at(of, one)), number(due_at(of, other)));
    mine < its || mine == its && number(rank_at(of, one)) < number(rank_at(of, other))
}

unsafe fn sit(of: u32, at: u32, id: u32) {
    set(ids(of, HEAP) + at, id);
    set(ids(of, WHERE) + id, at);
}

unsafe fn up(of: u32, mut at: u32) {
    let heap = ids(of, HEAP);
    let id = get(heap + at);
    while at > 0 {
        let parent = (at - 1) / 2;
        if !sooner(of, id, get(heap + parent)) {
            break;
        }
        sit(of, at, get(heap + parent));
        at = parent;
    }
    sit(of, at, id);
}

unsafe fn down(of: u32, mut at: u32) {
    let heap = ids(of, HEAP);
    let id = get(heap + at);
    let size = get(of + SIZE);
    loop {
        let mut child = at * 2 + 1;
        if child >= size {
            break;
        }
        if child + 1 < size && sooner(of, get(heap + child + 1), get(heap + child)) {
            child += 1;
        }
        if !sooner(of, get(heap + child), id) {
            break;
        }
        sit(of, at, get(heap + child));
        at = child;
    }
    sit(of, at, id);
}

unsafe fn is_scheduled(of: u32, id: u32) -> bool {
    get(ids(of, WHERE) + id) < FREE
}

unsafe fn insert(of: u32, id: u32) {
    let at = get(of + SIZE);
    set(of + SIZE, at + 1);
    sit(of, at, id);
    up(of, at);
}

/// Out of the heap, where it is in it.
unsafe fn withdraw(of: u32, id: u32) {
    let at = get(ids(of, WHERE) + id);
    if at >= FREE {
        return;
    }
    set(ids(of, WHERE) + id, IDLE);
    let last = get(of + SIZE) - 1;
    set(of + SIZE, last);
    if at == last {
        return;
    }
    let moved = get(ids(of, HEAP) + last);
    sit(of, at, moved);
    up(of, at);
    down(of, get(ids(of, WHERE) + moved));
}

/// Whether an id is its owner's.
unsafe fn held(of: u32, id: u32) -> bool {
    id < get(of + ROOM) && get(ids(of, WHERE) + id) != FREE
}

/// A place of words, zeros, made ready for `room` ids: DUES and eight words an id.
#[no_mangle]
pub unsafe extern "C" fn due_open(of: u32, room: u32) {
    set(of + ROOM, room);
    for id in 0..room {
        set(ids(of, WHERE) + id, FREE);
    }
}

/// All of `from` in `to`, opened with more room.
#[no_mangle]
pub unsafe extern "C" fn due_grown(from: u32, to: u32) {
    for at in [SIZE, CLAIMED, FREED] {
        set(to + at, get(from + at));
    }
    set_number(to + RANK, number(from + RANK));
    for id in 0..get(from + ROOM) {
        set_number(due_at(to, id), number(due_at(from, id)));
        set_number(rank_at(to, id), number(rank_at(from, id)));
        for which in [HEAP, WHERE, SPARE, OUT] {
            set(ids(to, which) + id, get(ids(from, which) + id));
        }
    }
}

/// An id, the last given back first; -1 where there is no room for another.
#[no_mangle]
pub unsafe extern "C" fn due_claim(of: u32) -> i32 {
    let freed = get(of + FREED);
    let id = if freed > 0 {
        set(of + FREED, freed - 1);
        get(ids(of, SPARE) + freed - 1)
    } else {
        let id = get(of + CLAIMED);
        if id >= get(of + ROOM) {
            return -1;
        }
        set(of + CLAIMED, id + 1);
        id
    };
    set(ids(of, WHERE) + id, IDLE);
    set_number(rank_at(of, id), -1.0);
    id as i32
}

/// The id is nobody's. -1 where it was already, as each of the next three answers.
#[no_mangle]
pub unsafe extern "C" fn due_release(of: u32, id: u32) -> i32 {
    if !held(of, id) {
        return -1;
    }
    withdraw(of, id);
    set(ids(of, WHERE) + id, FREE);
    set(ids(of, SPARE) + get(of + FREED), id);
    count(of + FREED);
    0
}

/// Due at `due`, ranked after every one added before; with `keeps`, at the rank it has.
#[no_mangle]
pub unsafe extern "C" fn due_set(of: u32, id: u32, due: f64, keeps: u32) -> i32 {
    if !held(of, id) {
        return -1;
    }
    if keeps == 0 || number(rank_at(of, id)) < 0.0 {
        let rank = number(of + RANK);
        set_number(rank_at(of, id), rank);
        set_number(of + RANK, rank + 1.0);
    }
    set_number(due_at(of, id), due);
    if is_scheduled(of, id) {
        up(of, get(ids(of, WHERE) + id));
        down(of, get(ids(of, WHERE) + id));
    } else {
        insert(of, id);
    }
    0
}

/// Due no more.
#[no_mangle]
pub unsafe extern "C" fn due_remove(of: u32, id: u32) -> i32 {
    if !held(of, id) {
        return -1;
    }
    withdraw(of, id);
    set(ids(of, WHERE) + id, IDLE);
    0
}

/// Takes out all due by `now`, in order: how many, each then asked of `due_visit`.
#[no_mangle]
pub unsafe extern "C" fn due_taken(of: u32, now: f64) -> u32 {
    let mut taken = 0;
    while get(of + SIZE) > 0 {
        let id = get(ids(of, HEAP));
        if number(due_at(of, id)) > now {
            break;
        }
        withdraw(of, id);
        set(ids(of, WHERE) + id, TAKEN);
        set(ids(of, OUT) + taken, id);
        taken += 1;
    }
    taken
}

/// The `at`th of those taken, to be visited; -1 where a visit before removed it, moved it or added
/// it again.
#[no_mangle]
pub unsafe extern "C" fn due_visit(of: u32, at: u32) -> i32 {
    let id = get(ids(of, OUT) + at);
    if get(ids(of, WHERE) + id) != TAKEN {
        return -1;
    }
    set(ids(of, WHERE) + id, IDLE);
    id as i32
}

/// Those taken from the `at`th to `count` and not visited go back as they were.
#[no_mangle]
pub unsafe extern "C" fn due_back(of: u32, mut at: u32, count: u32) {
    while at < count {
        let id = get(ids(of, OUT) + at);
        if get(ids(of, WHERE) + id) == TAKEN {
            insert(of, id);
        }
        at += 1;
    }
}
