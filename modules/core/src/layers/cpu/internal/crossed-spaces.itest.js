/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two threads, each inside a slice of a process of its own whose host call runs the other's
 * process, both short of a page at once and every page a frame of the two. Each waited for
 * the frames the other thread's outer slice held, and one was refused: the program's read
 * of its own memory faulted.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';

const RAM = 96 << 20;
const engineUrl = new URL('../../../../../cork/src/index.js', import.meta.url).href;

test('two threads inside each other\'s processes, both short of a page, have one each', async()=>{
    const run = await createMemory({ memory: { hot: RAM, limit: RAM + (64 << 20) }, threads: 6 });
    const inside = new SharedArrayBuffer(4);
    /** @param {Worker} worker @returns {Promise<any>} */
    const heard = worker=>new Promise((resolve, reject)=>{
        worker.once('message', resolve);
        worker.once('error', reject);
    });
    /** @type {Worker[]} */
    const workers = [];
    /** @param {number} at @param {string} what @param {...any} args */
    const ask = (at, what, ...args)=>{
        const answer = heard(workers[at]);
        workers[at].postMessage([what, ...args]);
        return answer;
    };
    try
    {
        for (let at = 0; at < 2; at++)
        {
            const worker = new Worker(new URL('./crossed-spaces.fixture.js', import.meta.url));
            workers.push(worker);
            const ready = heard(worker);
            await run.attach(worker, { extra: { inside, ram: RAM, engineUrl } });
            await ready;
        }
        const places = [await ask(0, 'place'), await ask(1, 'place')];
        await ask(0, 'join', places[1]);
        await ask(1, 'join', places[0]);
        const { pages } = /** @type {any} */ (run);
        const frames = Math.floor(pages.free() / 2) + 40;
        await ask(0, 'fill', frames);
        await ask(1, 'fill', frames);
        while (pages.take() !== null)
        {
            // The pages no process took: none is free.
        }
        const done = { lost: [], fault: null, halted: [true, true] };
        assert.deepEqual(await Promise.all([ask(0, 'cross'), ask(1, 'cross')]), [done, done]);
    }
    finally
    {
        await Promise.all(workers.map(worker=>worker.terminate()));
        run.close();
    }
});
