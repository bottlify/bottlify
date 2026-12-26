/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The most of the host's time the guest's clock is credited with at once, and so the most
 * its time-stamp counter goes on by itself between two credits. More is a stall, not the
 * program's time: generous next to a turn, a few milliseconds and tens of them while its
 * code is translated, and short next to what a person would notice as the page hanging.
 */
export const CLOCK_CREDIT_CAP_MS = 250;

/**
 * The kernel clock's live milliseconds at a move. Its mirrors read uptime
 * since boot and time since 1970 in place, before the next move. MACHINE_MS
 * is the performance clock reading since 1970 that moved the clock, or
 * NaN for an explicit advance or a clock with its own time base.
 * @typedef {Readonly<ArrayLike<number>>} ClockReading
 */
export const UPTIME_MS = 0;
export const SYSTEM_MS = 1;
export const MACHINE_MS = 2;

/**
 * When an interval a program asks for from `now` is over: so long after the last whole
 * millisecond of its clock, and at one, as Windows adds a relative time to a clock that moves in
 * ticks and looks for what is over at a tick. By that clock never sooner than asked, and no later
 * than asked where nothing holds it up: counted from between two, a loop that sleeps lost one
 * each time, and a thread woken a little late read the millisecond after or not by chance.
 * Nothing asked for is over now.
 *
 * @param {number} now @param {number} milliseconds
 */
export const dueAfter = (now, milliseconds)=>(milliseconds > 0
    ? Math.ceil(Math.floor(now) + milliseconds) : now);

/**
 * Moves a count of milliseconds in shared memory forward, never back: threads on several
 * executors and the process each bring it up to the time they know.
 *
 * @param {Int32Array} words @param {number} at @param {number} milliseconds  its low dword
 */
export function countForward(words, at, milliseconds){
    const now = milliseconds | 0;
    for (let seen = Atomics.load(words, at); (now - seen | 0) > 0;)
    {
        const was = Atomics.compareExchange(words, at, seen, now);
        if (was === seen)
        {
            return;
        }
        seen = was;
    }
}
