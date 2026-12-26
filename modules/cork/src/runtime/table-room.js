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

/** How soon room is looked for again where there was none, however often: a look asks nobody to
 * wait, and the code that waits is interpreted by the thread that runs the program. Twice as late
 * each time, a new scene in a full run stood for a second and a half. */
export const AGAIN_MS = 10;
/** How long this thread's own tables are not tried for after a refusal, which may have waited
 * milliseconds for a page. */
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
    let armed = false;
    /** The addresses that wait, by their keys. @type {Map<number, number>} */
    const waiting = new Map();
    const arm = ()=>{
        if (!armed)
        {
            armed = true;
            setTimeout(askAgain, AGAIN_MS);
        }
    };
    const askAgain = ()=>{
        armed = false;
        if (rt.workerClosed)
        {
            return;
        }
        // What a batch lacked is here, or nobody asks a translator to make it again in vain.
        if (!mayHaveTables() || !rt.batchRooms.came())
        {
            arm();
            return;
        }
        const asked = [...waiting];
        waiting.clear();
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
         * @template T, N, A, B, C, D
         * @param {(a: A, b: B, c: C, d: D) => T} work @param {(a: A, b: B) => N} without
         * @param {A} [a] @param {B} [b] @param {C} [c] @param {D} [d] @returns {T | N}
         */
        withTables(work, without, a, b, c, d){
            if (mayHaveTables())
            {
                try
                {
                    return work(/** @type {A} */ (a), /** @type {B} */ (b),
                        /** @type {C} */ (c), /** @type {D} */ (d));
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
            arm();
        },
        /** A candidate waits for room, in no batch. @param {number} eip @param {number} top */
        askWithRoom(eip, top){
            candidates.land(eip, top);
            arm();
            waiting.set(keyOf(eip, top), eip);
        },
    };
}
