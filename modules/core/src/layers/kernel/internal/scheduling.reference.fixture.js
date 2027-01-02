/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The product's scheduling (`scheduling.js`) of its parts in JavaScript, which it was made
 * from and is held to. The columns are a row's, in the order Rust reads them by.
 */

import { ROW } from './sched-kernel.js';
import { createReferenceAmong } from './among.reference.fixture.js';
import { createDeadlines } from '../../../system/deadlines.js';
import { createRunQueue } from './run-queue.reference.fixture.js';
import { createSliceAccount } from './slice-account.reference.fixture.js';
import { createTurnChoice } from './turn-choice.reference.fixture.js';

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
    };
    const among = createReferenceAmong({ ...how, queue, choice, joined });
    return { queue, choice, slices, among, waits: createDeadlines(), timers: createDeadlines() };
};
export const referenceScheduling = referenceOver(createRunQueue);
