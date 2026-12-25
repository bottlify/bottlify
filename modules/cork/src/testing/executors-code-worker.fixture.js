/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One executor of the threads' gate of stores into code (`executors-code.itest.js`): it patches
 * the functions it owns, writes the data beside the others', and runs what it has translated,
 * judging every answer against what the owners said they had written before it looked.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { random } from './sequences.js';
import { placeTestWorkspace } from './workspace.fixture.js';
import { FUNCTIONS, PAGES, openExecutor } from './executors-code.js';

/** `said`: by function, the number its owner wrote last; `met`: who came to each meeting.
 * @type {{ placed: import('./executors-code.js').Placed, index: number, threads: number,
 *     seed: number, steps: number, said: Int32Array, met: Int32Array }} */
const { placed, index, threads, seed, steps, said, met } = workerData;
await placeTestWorkspace();
const own = openExecutor(placed, index);
const next = random(seed * 16 + index);
const pick = (/** @type {number} */ n)=>Math.floor(next() * n);

/** Every executor waits here for the others. @param {number} at */
const meet = at=>{
    Atomics.add(met, at, 1);
    // Spun, not slept: they begin together.
    let here = 0;
    while (here < threads)
    {
        here = Atomics.load(met, at);
    }
};
/** @type {string[]} */
const wrong = [];
const counts = { ran: 0, patched: 0, same: 0, data: 0, translated: 0 };

/** Looks, and runs the functions translated here. @param {boolean} [last] */
const judge = last=>{
    const before = Array.from({ length: FUNCTIONS }, (_, i)=>Atomics.load(said, i));
    own.look();
    for (let i = 0; i < FUNCTIONS; i++)
    {
        if (!own.translated(i))
        {
            continue;
        }
        counts.ran++;
        const answer = own.run(i);
        // An owner's numbers only grow. Its own function an executor knows exactly.
        if (typeof answer !== 'number' || answer < before[i]
            || ((last || i % threads === index) && answer !== before[i]))
        {
            wrong.push(`${last ? 'at the end, ' : ''}function ${i} answered ${answer}, written`
                + ` ${before[i]} before the look`);
        }
    }
};

meet(0);
for (let step = 0; step < steps && wrong.length < 5; step++)
{
    const what = next();
    const mine = index + threads * pick(Math.floor(FUNCTIONS / threads));
    if (what < 0.3)
    {
        const value = Atomics.load(said, mine) + (what < 0.15 ? 1 : 0);
        own.patch(mine, value);
        Atomics.store(said, mine, value);
        counts[what < 0.15 ? 'patched' : 'same']++;
    }
    else if (what < 0.5)
    {
        own.data(pick(FUNCTIONS), step);
        counts.data++;
    }
    else if (what < 0.65)
    {
        await own.translate(pick(PAGES));
        counts.translated++;
    }
    else
    {
        judge();
    }
}
meet(1);
judge(true);
parentPort?.postMessage({ wrong, counts });
