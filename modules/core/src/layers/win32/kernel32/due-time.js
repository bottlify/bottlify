/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A due time as Windows gives one: a LARGE_INTEGER in hundreds of nanoseconds,
 * negative for an interval from now and positive for a moment in system time
 * (a FILETIME). SetWaitableTimer, the thread pool's timers and every native
 * timeout read it, the port's i64; one conversion serves them all.
 */

import { dueAfter } from '../../../system/guest-time.js';

/** Milliseconds from FILETIME's epoch (1601) to the Unix epoch (1970). */
export const FILETIME_EPOCH_MS = 11644473600000;

/**
 * How many milliseconds from now a due time is, never negative.
 *
 * @param {bigint} raw  the LARGE_INTEGER
 * @param {number} wallClockMs  the system time now, in milliseconds since 1970
 * @returns {number}
 */
export function dueInMs(raw, wallClockMs){
    if (raw <= 0n)
    {
        return Number(-raw) / 10000;
    }
    return Math.max(0, Number(raw / 10000n) - FILETIME_EPOCH_MS - wallClockMs);
}

const INFINITE = 0xffffffff;
const WAIT_TIMEOUT = 0x102;

/**
 * What a wait of so many milliseconds hands the kernel: when it ends and what it then answers,
 * nothing for INFINITE. One record, as the kernel reads it before the wait begins.
 *
 * @param {() => number} timeNow  the kernel's clock
 * @returns {(wait: number) => { deadline: number, result: number } | undefined}
 */
export function createTimed(timeNow){
    const timed = { deadline: 0, result: WAIT_TIMEOUT };
    return wait=>{
        if (wait === INFINITE)
        {
            return undefined;
        }
        timed.deadline = dueAfter(timeNow(), wait);
        return timed;
    };
}
