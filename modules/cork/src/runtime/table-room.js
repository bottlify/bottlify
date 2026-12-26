/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * table-room - what a thread that translates itself does where its run has no page left for the
 * tables a translation works in (`emit/workspace.js`): the code is interpreted meanwhile, and is
 * asked for again when a page may have come. Every way this thread has into forming or emitting
 * goes through `withTables`; a translator's range is given it whole and never grows.
 */

import { NoTables } from '../emit/workspace.js';
import { keyOf } from './entries.js';

/** How soon what found no room is asked for again, twice as late each time it finds none, and
 * (`SHUT_MS`) how long nothing is tried after a refusal: each may have waited milliseconds for a
 * page. */
export const AGAIN_MS = 100;
const LATEST_MS = 3200;
const SHUT_MS = 50;
/** As how hot it is asked for: a thread may be interpreting it meanwhile. */
const HOTTEST = 255;

/**
 * @param {object} state  the runtime's state (`state.js`)
 * @param {(why: string) => void} [onNoTables]  told of the run's first refusal
 */
export function createTableRoom(state, onNoTables){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { candidates, counts, enqueue, entries } = rt;
    /** 0 while none was: a turn that asks makes no number of the clock's. */
    let refusedAt = 0;
    let pause = AGAIN_MS;
    let refusedBefore = 0;
    let armed = false;
    /** The addresses that wait, by their keys. @type {Map<number, number>} */
    const waiting = new Map();
    const askAgain = ()=>{
        armed = false;
        if (rt.workerClosed)
        {
            return;
        }
        const asked = [...waiting];
        waiting.clear();
        pause = counts.noTables > refusedBefore ? Math.min(2 * pause, LATEST_MS) : AGAIN_MS;
        refusedBefore = counts.noTables;
        for (const [key, eip] of asked)
        {
            const top = key % 16;
            if (entries.entryOf(eip, top) < 0 && !candidates.flying(eip, top)
                && candidates.heatOf(eip, top) < 0)
            {
                enqueue(eip, top, HOTTEST);
            }
        }
        rt.runtimeApi?.translatePending().catch(()=>{});
    };
    /** Whether a refusal is long enough ago to try for tables again. */
    const mayHaveTables = ()=>refusedAt === 0 || performance.now() - refusedAt >= SHUT_MS;
    return {
        mayHaveTables,
        /**
         * What `work`, which takes tables, answers; where the run has no page for them, or had
         * none a moment ago, what `without` does. Both are given what they work on: a closure
         * a call is garbage on a path that is nearly never short of room.
         * @template T, N, A, B, C, D, E
         * @param {(a: A, b: B, c: C, d: D, last: E) => T} work @param {(a: A, b: B) => N} without
         * @param {A} [a] @param {B} [b] @param {C} [c] @param {D} [d] @param {E} [last]
         * @returns {T | N}
         */
        withTables(work, without, a, b, c, d, last){
            if (mayHaveTables())
            {
                try
                {
                    return work(/** @type {A} */ (a), /** @type {B} */ (b),
                        /** @type {C} */ (c), /** @type {D} */ (d), /** @type {E} */ (last));
                }
                catch (e){
                    if (!(e instanceof NoTables))
                    {
                        throw e;
                    }
                    refusedAt = performance.now();
                    if (counts.noTables++ === 0)
                    {
                        onNoTables?.(e.message);
                    }
                }
            }
            return without(/** @type {A} */ (a), /** @type {B} */ (b));
        },
        /** What waits is asked for once more, though it be no candidate of its own. */
        lookWithRoom(){
            counts.noTables++;
            if (!armed)
            {
                armed = true;
                setTimeout(askAgain, pause);
            }
        },
        /** A candidate waits for room, in no batch. @param {number} eip @param {number} top */
        askWithRoom(eip, top){
            candidates.land(eip, top);
            if (!armed)
            {
                armed = true;
                setTimeout(askAgain, pause);
            }
            waiting.set(keyOf(eip, top), eip);
        },
    };
}
