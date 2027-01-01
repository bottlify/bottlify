/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The time-stamp counter's arithmetic in JavaScript, what `tsc-rust` is held to: a process's
 * counter and the executors that read it, each given the time it looks at.
 */

import { CLOCK_CREDIT_CAP_MS } from '../../../system/guest-time.js';

/** What a process's executors share: the last count read, and the clock as it was last moved.
 * @typedef {{ last: number, moved: [number, number] | null }} SharedCount */

/**
 * @param {{ shared: SharedCount | null, originMs: number, baseMs: number, ticksPerMs: number }} of
 */
export function countInJavaScript({ shared, originMs, baseMs, ticksPerMs }){
    let [guestUs, hostUs, last, sampled] = [0, 0, 0, 0];
    /** @param {number} ticks */
    const later = ticks=>{
        const seen = shared === null ? last : shared.last;
        last = Math.max(seen + 1, ticks);
        if (shared !== null)
        {
            shared.last = last;
        }
    };
    return {
        last: ()=>last,
        /** Whether the clock is a millisecond on by what the host's says. @param {number} at */
        due: at=>Math.floor(guestUs / 1000 + originMs + at - hostUs / 1000)
            > Math.floor(guestUs / 1000),
        /** @param {number} at  the host's milliseconds @param {boolean} own  has the clock */
        sample(at, own){
            if (!own && shared?.moved)
            {
                [guestUs, hostUs] = shared.moved;
            }
            const since = Math.max(0, originMs + at - hostUs / 1000);
            sampled = own || shared?.moved
                ? Math.floor((guestUs / 1000 + Math.min(since, CLOCK_CREDIT_CAP_MS)) * ticksPerMs)
                : Math.floor((at - baseMs) * ticksPerMs);
        },
        count: ()=>later(sampled),
        /** The clock moved. @param {number} uptime @param {number} machine  NaN: as of `at`
         * @param {number} at */
        move(uptime, machine, at){
            hostUs = Math.round((machine >= 0 ? machine : originMs + at) * 1000);
            guestUs = Math.floor(uptime * 1000);
            if (shared !== null)
            {
                shared.moved = [guestUs, hostUs];
            }
            sampled = Math.ceil(guestUs / 1000 * ticksPerMs) - 1;
            const seen = shared === null ? last : shared.last;
            if (shared !== null)
            {
                later(sampled);
            }
            else if (seen < sampled)
            {
                last = sampled;
            }
        },
    };
}
