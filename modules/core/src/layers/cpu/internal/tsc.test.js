/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The time-stamp counter in Rust (`tsc.js`) against its arithmetic in JavaScript
 * (`tsc.fixture.js`): seeded runs of a process that moves its clock and of two that read it, alone
 * and together; and its threads, none told a count another was.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import { random } from '../../../../../cork/src/testing/frame-programs.js';
import { CLOCK_CREDIT_CAP_MS } from '../../../system/guest-time.js';
import { AT, MACHINE, TSC_CELLS_BYTES, UPTIME, openTsc, placeTsc } from './tsc.js';
import { SOURCE_SHA256 } from './tsc.bytes.js';
import { countInJavaScript } from './tsc.fixture.js';

const RUST = new URL('./tsc-rust/lib.rs', import.meta.url);
const TICKS_PER_MS = 3_000_000;

test('the modules are of their source, and its credit the engine\'s', ()=>{
    const source = readFileSync(RUST);
    assert.equal(createHash('sha256').update(source).digest('hex'), SOURCE_SHA256,
        'run build-rust-bytes.mjs');
    assert.equal(Number(/const CREDIT_MS: f64 = ([\d.]+);/.exec(String(source))?.[1]),
        CLOCK_CREDIT_CAP_MS);
});

for (const [name, limit] of /** @type {const} */ ([['a memory32', undefined],
    ['a memory64', 2 ** 33]]))
{
    for (const together of [false, true])
    {
        test(`seeded clocks and reads count as in JavaScript, ${together
            ? 'an executor beside the process' : 'the process alone'}, in ${name}`, async()=>{
            const run = await createMemory({ memory: { hot: 4 << 20,
                ...limit === undefined ? {} : { limit } } });
            try
            {
                for (const seed of [1, 2, 3, 4, 5, 6])
                {
                    const below = random(seed);
                    const part = ()=>below(1 << 20) / (1 << 20);
                    const of = { originMs: [0, 1.7e12 + part()][seed % 2], baseMs: part() * 1000,
                        ticksPerMs: TICKS_PER_MS };
                    const place = together ? placeTsc(run) : null;
                    /** @type {import('./tsc.fixture.js').SharedCount | null} */
                    const shared = together ? { last: 0, moved: null } : null;
                    const threads = (together ? [true, false] : [true]).map(process=>({ process,
                        ours: openTsc({ memory: run.memory, at: run.place(TSC_CELLS_BYTES), place,
                            ...of }), theirs: countInJavaScript({ shared, ...of }) }));
                    let hostMs = of.baseMs;
                    let uptime = 0;
                    let moves = 0;
                    for (let step = 0; step < 4000; step++)
                    {
                        hostMs += [0, part() / 1000, part() * 3, part() * 400][below(4)];
                        const { process, ours, theirs } = threads[below(threads.length)];
                        ours.cells[AT] = hostMs;
                        const said = `seed ${seed}, step ${step}`;
                        const what = below(5);
                        if (what === 0 && process)
                        {
                            // Forward, past the small integers, and never back.
                            uptime += [part(), part() * 20, 2 ** 20, 0][below(4)];
                            const machine = below(3) === 0 ? NaN : of.originMs + hostMs - part();
                            ours.cells[UPTIME] = uptime;
                            ours.cells[MACHINE] = machine;
                            ours.moved();
                            theirs.move(uptime, machine, hostMs);
                            moves++;
                            assert.equal(together || ours.last() === theirs.last(), true, said);
                        }
                        else if (what === 1)
                        {
                            assert.equal(ours.due(), theirs.due(hostMs), said);
                        }
                        else if (what === 2 || what === 3)
                        {
                            ours.sample(process && moves > 0);
                            theirs.sample(hostMs, process && moves > 0);
                        }
                        const millisecond = ours.count();
                        theirs.count();
                        assert.equal(ours.last(), theirs.last(), said);
                        assert.equal(millisecond,
                            Number(BigInt.asIntN(32, BigInt(Math.floor(theirs.last()
                                / TICKS_PER_MS)))), said);
                        assert.deepEqual([...ours.halves],
                            [...new Uint16Array(Float64Array.of(theirs.last()).buffer)]);
                    }
                    assert.ok(moves > 100);
                }
            }
            finally
            {
                await run.close();
            }
        });
    }
}

test('threads that read at once are each told counts of their own, one past the other', async()=>{
    const run = await createMemory({ memory: { hot: 32 << 20 }, threads: 8 });
    const [THREADS, READS] = [3, 100_000];
    const workers = Array.from({ length: THREADS },
        ()=>new Worker(new URL('./tsc-thread.fixture.js', import.meta.url)));
    try
    {
        const gate = new SharedArrayBuffer(8);
        const word = new Int32Array(gate);
        const told = workers.map(worker=>new Promise((resolve, reject)=>{
            worker.once('message', resolve);
            worker.once('error', reject);
        }));
        const place = placeTsc(run);
        await Promise.all(workers.map(worker=>run.attach(worker,
            { extra: { place: { at: place.at, count: place.count, memory: null }, reads: READS,
                gate } })));
        while (Atomics.load(word, 1) < THREADS)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        Atomics.store(word, 0, 1);
        Atomics.notify(word, 0);
        const said = await Promise.all(told);
        assert.ok(said.every(({ rises })=>rises), 'each past the one before');
        // None twice and none left out: the numbers from 1 on, each once.
        const all = THREADS * READS;
        assert.equal(said.reduce((sum, one)=>sum + one.sum, 0), all * (all + 1) / 2);
    }
    finally
    {
        await Promise.all(workers.map(worker=>worker.terminate()));
        await run.close();
    }
});
