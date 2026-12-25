/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countTicks, describeTimer, tickScript } from './thread-ticks.mjs';

test('a thread\'s ticks are counted, and the silence going on is among the longest', ()=>{
    const count = countTicks();
    assert.deepEqual(count.read(5), {}, 'one that never ticked is not told as silent for 0 ms');
    [1000, 1100, 1900, 2000].forEach(now=>count.came('engine', now));
    count.came('program', 1500);
    assert.deepEqual(count.read(2100), {
        engine: { ticks: 4, longestMs: 800, silentMs: 100 },
        program: { ticks: 1, longestMs: 600, silentMs: 600 } });
    assert.equal(count.read(9000).engine.longestMs, 7000);
});

test('a thread that is busy sends none, and one that turns its loop does', async()=>{
    const said = new BroadcastChannel('bottlify-ticks');
    /** @type {string[]} */
    const came = [];
    said.onmessage = event=>{
        came.push(/** @type {any} */ (event).data);
    };
    const { Worker } = await import('node:worker_threads');
    const busy = new Int32Array(new SharedArrayBuffer(4));
    const thread = new Worker(`${tickScript('engine')}
        const { workerData } = require('node:worker_threads');
        setTimeout(()=>Atomics.wait(workerData, 0, 0), 600);`, { eval: true, workerData: busy });
    const wait = (/** @type {number} */ ms)=>new Promise(done=>setTimeout(done, ms));
    const until = async(/** @type {number} */ count)=>{
        for (let n = 0; came.length < count && n < 500; n++)
        {
            await wait(20);
        }
        assert.ok(came.length >= count, `${came.length} ticks came of ${count}`);
    };
    await until(3);
    await wait(900);
    const asleep = came.length;
    await wait(500);
    assert.equal(came.length, asleep, 'asleep in a wait, it sends nothing');
    Atomics.store(busy, 0, 1);
    Atomics.notify(busy, 0);
    await until(asleep + 2);
    await thread.terminate();
    said.close();
});

test('a timer that came late or not at all is told by its longest silence', ()=>{
    assert.equal(describeTimer([1000, 2000, 3010, 9010, 10_010], 1000),
        'timers of the engine\'s thread: 4 came of 9 due, silent for 6.0 s at the longest,'
        + ' from 3 s on');
    assert.match(describeTimer([1000], 1000), /not measured, 1 came of one set to 1 s/);
});
