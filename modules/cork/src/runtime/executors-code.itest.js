/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of stores into code among executors: a store one makes reaches the translations of
 * every other by its next look, whatever the others do meanwhile. Seeded patches of other bytes
 * and of the bytes already there, and stores to data between the functions of a page: in turns
 * on one thread, where what a run must answer is known exactly, and on two and three threads at
 * once. A translation kept or made again answers the same there; what is kept, the last test says.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { random } from '../testing/sequences.js';
import { EACH, FUNCTIONS, PAGES, openExecutor, placeProgram } from '../testing/executors-code.js';

for (const executors of [2, 3])
{
    test(`${executors} executors in turns: after a look, every translation is of the bytes there`,
        async()=>{
            const counts = { ran: 0, patched: 0, same: 0, data: 0 };
            for (const seed of [1, 2, 3])
            {
                const next = random(seed);
                const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
                const placed = placeProgram(executors);
                const all = Array.from({ length: executors }, (_, i)=>openExecutor(placed, i));
                for (let step = 0; step < 3000; step++)
                {
                    const one = all[pick(executors)];
                    const i = pick(FUNCTIONS);
                    const what = next();
                    if (what < 0.3)
                    {
                        const other = what < 0.15;
                        one.patch(i, other ? step + 1 : one.numberOf(i));
                        counts[other ? 'patched' : 'same']++;
                        // Its own store it knows of without a look.
                        assert.ok(!one.translated(i) || one.run(i) === one.numberOf(i));
                    }
                    else if (what < 0.5)
                    {
                        one.data(i, step);
                        counts.data++;
                    }
                    else if (what < 0.75)
                    {
                        await one.translate(pick(PAGES));
                    }
                    else
                    {
                        one.look();
                        for (let at = 0; at < FUNCTIONS; at++)
                        {
                            if (one.translated(at))
                            {
                                counts.ran++;
                                assert.equal(one.run(at), one.numberOf(at),
                                    `seed ${seed}, step ${step}, function ${at}`);
                            }
                        }
                    }
                }
                all.forEach(({ runtime })=>runtime.releaseModules?.());
            }
            assert.ok(Object.values(counts).every(count=>count > 300), JSON.stringify(counts));
        });

    test(`${executors} threads at once: a run after a look answers nothing written over before`,
        { timeout: 240_000 }, async()=>{
            let ran = 0;
            for (const seed of [1, 2, 3])
            {
                const [said, met] = [FUNCTIONS, 2].map(length=>
                    new Int32Array(new SharedArrayBuffer(length * 4)));
                const placed = placeProgram(executors);
                const answers = await Promise.all(Array.from({ length: executors }, (_, index)=>
                    new Promise((resolve, reject)=>{
                        const worker = new Worker(new URL(
                            '../testing/executors-code-worker.fixture.js', import.meta.url), { workerData: { placed, index, threads: executors,
                            seed, steps: 4000, said, met } });
                        worker.on('message', resolve);
                        worker.on('error', reject);
                    })));
                for (const { wrong, counts } of answers)
                {
                    assert.deepEqual(wrong, [], `seed ${seed}`);
                    ran += counts.ran;
                    assert.ok(counts.patched > 300 && counts.same > 300 && counts.data > 300);
                }
            }
            assert.ok(ran > 3000, `${ran} translations judged`);
        });
}

test('a store takes from every executor the translations of the bytes it changed, and no other of'
    + ' their page until stores beside its code go on and on', async()=>{
    const placed = placeProgram(2);
    const all = [openExecutor(placed, 0), openExecutor(placed, 1)];
    const [writer, other] = all;
    const translated = ()=>all.map(one=>Array.from({ length: EACH }, (_, i)=>one.translated(i)));
    const every = Array(EACH).fill(true);
    const but = (/** @type {number} */ gone)=>every.map((_, i)=>i !== gone);
    for (const one of all)
    {
        await one.translate(0);
    }
    assert.deepEqual(translated(), [every, every]);
    writer.patch(2, 7);
    assert.deepEqual(translated(), [but(2), every], 'the other has not looked');
    other.look();
    assert.deepEqual(translated(), [but(2), but(2)]);
    for (const one of all)
    {
        await one.translate(0);
        assert.equal(one.run(2), 7);
    }
    writer.patch(3, writer.numberOf(3));
    writer.data(4, 5);
    other.look();
    assert.deepEqual(translated(), [every, every], 'the bytes there again, and data');
    for (let i = 0; i < 1000; i++)
    {
        writer.data(4, i);
    }
    assert.deepEqual(translated(), [every.map(()=>false), every]);
    all.forEach(({ runtime })=>runtime.releaseModules?.());
});
