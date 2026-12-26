/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run whose frames stop has who stands on what said: a wake is lost on each kind of thread in
 * turn, real threads over one memory, and the line names that thread, the word and that it had
 * moved unheard.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import { placeSleeps, watchSleeps } from '../system/sleeps.js';
import { watchStalls } from './stall-watch.js';

const THREADS = /** @type {const} */ (['engine', 'executor', 'graphics', 'keeper']);
const THREAD = new URL('./stall-watch.worker.fixture.js', import.meta.url);

test('a wake lost on each thread in turn is told by the thread, the word and that it moved', {
    timeout: 60_000 }, async()=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    const at = placeSleeps(run);
    /** @type {any} */ const memory = run.memory;
    const place = run.place(1024, { name: 'turns' }) / 4;
    const ints = new Int32Array(memory.buffer);
    const [shown, over, lose] = [place + 200, place + 201, place + 202];
    // Named in the table by a thread that made it, as the engine names its own.
    const { wait, waitAsync } = /** @type {any} */ (Atomics);
    watchSleeps(run, at, 'process', 9);
    Object.assign(Atomics, { wait, ...waitAsync ? { waitAsync } : {} });
    const bell = run.place(1024, { name: 'bells' }) / 4;
    const workers = THREADS.map((role, n)=>new Worker(THREAD, { workerData: { memory, at, role,
        n, of: THREADS.length, bell, shown, over, lose } }));
    const failed = Promise.race(workers.map(worker=>new Promise((_, reject)=>
        worker.once('error', reject))));
    /** @type {string[]} */
    const lines = [];
    const end = watchStalls({ memory, at, shown: ()=>Atomics.load(ints, shown),
        say: line=>lines.push(line) });
    const until = async(/** @type {() => boolean} */ ready)=>{
        while (!ready())
        {
            await Promise.race([failed, new Promise(done=>setTimeout(done, 20))]);
        }
    };
    try
    {
        Atomics.add(ints, bell, 1);
        Atomics.notify(ints, bell);
        for (const [n, role] of THREADS.entries())
        {
            const from = Atomics.load(ints, shown);
            await until(()=>Atomics.load(ints, shown) > from + 120);
            assert.deepEqual(lines, [], 'nothing said while frames come');
            // Whoever wakes this thread forgets to.
            Atomics.store(ints, lose, (n + THREADS.length - 1) % THREADS.length + 1);
            await until(()=>lines.length === 2);
            const [first, second] = /** @type {string[]} */ (lines.splice(0));
            const name = role === 'executor' ? 'executor 1' : role;
            const said = first.split(': ').slice(1).join(': ').split('; ');
            const own = said.find(one=>one.startsWith(`${name} asleep`));
            assert.match(first, /^no new frame for 3\d\d ms, the last shown \d+/);
            assert.ok(own, first);
            assert.match(own, new RegExp(`on word ${n * 16} of bells 1 .*which moved from \\d+`
                + ' to \\d+, unheard, at most 1000 ms'), first);
            assert.equal(said.filter(one=>one.includes('unheard')).length, 1, first);
            assert.match(second, new RegExp(`^frames go on after \\d{3,4} ms: ${name} woke .* ms`
                + ` asleep on word ${n * 16} of bells 1 .*\\(timed-out\\)`), second);
        }
    }
    finally
    {
        end();
        Atomics.store(ints, over, 1);
        await Promise.all(workers.map(worker=>worker.terminate()));
        await run.close();
    }
});
