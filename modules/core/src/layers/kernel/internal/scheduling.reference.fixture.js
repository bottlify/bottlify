/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The product's scheduling (`scheduling.js`) of its parts in JavaScript, which it was made
 * from and is held to. The columns are a row's, in the order Rust reads them by.
 */

import { UPTIME_MS } from '../../../system/guest-time.js';
import { ASKED, HELD } from './scheduling.js';
import { ENDS, OUTRANKS, ROW } from './sched-kernel.js';
import { createReferenceAmong } from './among.reference.fixture.js';
import { ThreadState, absolutePriority } from './thread-state.js';
import { createDeadlines } from '../../../system/deadlines.js';
import { createRunQueue } from './run-queue.reference.fixture.js';
import { createSliceAccount } from './slice-account.reference.fixture.js';
import { createTurnChoice } from './turn-choice.reference.fixture.js';

/** A row's: when its thread last began to wait, and when that was ended. */
const [BLOCKED_AT, WOKEN_AT] = [11, 12];
const VISIT_MS = 2;
const BOUNDS = [0.02, 0.05, 0.1, 0.2, 0.5, 1, 5, 20];

/** @param {typeof createRunQueue} makeQueue  the queue: a gate has another
 * @returns {(how: any) => any} */
export const referenceOver = makeQueue=>how=>{
    const { numbers } = how;
    const queue = makeQueue(numbers, ROW.had);
    const choice = createTurnChoice({ ...how, queue, columns: { had: ROW.had, used: ROW.quantumUsed,
        readySince: ROW.readySince } });
    const slices = createSliceAccount({ ...how, queue, choice, columns: { used: ROW.quantumUsed,
        sinceWait: ROW.sinceWait, betweenWaits: ROW.betweenWaits, rate: ROW.perMs, cpu: ROW.cpuMs,
        crossed: ROW.crossRate, retired: ROW.instructions, elsewhere: ROW.elsewhere, had: ROW.had,
        lastRan: ROW.lastRanAt } });
    /** @type {any[]} */
    const joined = [];
    const { join } = queue;
    queue.join = (/** @type {any} */ thread)=>{
        joined.push(thread);
        join.call(queue, thread);
        // Told of each state by whoever sets it, as a place is.
        let { state } = thread;
        Object.defineProperty(thread, 'state', { configurable: true, enumerable: true,
            get: ()=>state, set(/** @type {string} */ to){
                state = to;
                queue.changed(thread, 'state', to);
            } });
    };
    const waits = createDeadlines();
    /** @param {any} thread @param {number} due @param {number} at @param {boolean} gives */
    const blocks = (thread, due, at, gives)=>{
        thread.state = ThreadState.BLOCKED;
        thread.shortWait = due - how.clock[UPTIME_MS] <= 20;
        numbers(thread)[BLOCKED_AT] = at;
        thread.rejoined = false;
        thread.gaveTurn = gives;
        gives && choice.giveWay(thread);
        due === Infinity ? waits.remove(thread.waitId) : waits.add(due, thread.waitId);
    };
    /** @param {any} thread @param {number} at @param {any} current */
    const wakes = (thread, at, current)=>{
        thread.state = ThreadState.READY;
        choice.rejoin(thread);
        numbers(thread)[ROW.readySince] = how.clock[UPTIME_MS];
        waits.remove(thread.waitId);
        numbers(thread)[WOKEN_AT] = at;
        thread.stoodWoken = true;
        const ms = at - numbers(thread)[BLOCKED_AT];
        const count = BOUNDS.filter(bound=>ms >= bound).length;
        const outranks = current !== null && current !== thread
            && absolutePriority(thread.priority) > absolutePriority(current.priority);
        return count | (outranks ? OUTRANKS : 0);
    };
    const among = createReferenceAmong({ ...how, queue, choice, joined });
    /** @param {any} thread @param {number} instructions @param {number} did
     * @param {number} crossed @param {number} told @param {number} at */
    const closes = (thread, instructions, did, crossed, told, at)=>{
        const held = slices.of[HELD];
        const away = (told & ENDS.ELSEWHERE) !== 0;
        if (!away)
        {
            slices.rated(thread, did, slices.of[ASKED]);
            choice.isRaised(thread) && choice.ran(thread, held);
        }
        thread.ranHere = (told & (ENDS.ELSEWHERE | ENDS.DWELLS)) === 0;
        queue.resumed(thread, false);
        if (instructions > 0 || crossed > 0)
        {
            thread.crossSeen = true;
            (told & ENDS.CALLS) !== 0 && slices.calledIn(thread, instructions, crossed);
        }
        thread.boosted = false;
        thread.takesTurn = false;
        const row = numbers(thread);
        row[ROW.patience] = Math.min(row[ROW.patience] + held / 10, VISIT_MS);
        const staying = away ? null : among.staying();
        if (staying !== null && staying !== thread)
        {
            numbers(staying)[ROW.patience] -= held;
        }
        if (queue.state(thread) === ThreadState.BLOCKED)
        {
            row[BLOCKED_AT] = at;
        }
        const runs = queue.state(thread) === ThreadState.RUNNING;
        if (runs)
        {
            thread.state = ThreadState.READY;
            row[ROW.readySince] = how.clock[UPTIME_MS];
            thread.rejoined = false;
        }
        return slices.ended(thread, instructions, away, runs, Math.floor(told / ENDS.COULD));
    };
    return { queue, choice: Object.assign(choice, { blocks, wakes }),
        slices: Object.assign(slices, { closes }), among, waits,
        timers: createDeadlines() };
};
export const referenceScheduling = referenceOver(createRunQueue);
