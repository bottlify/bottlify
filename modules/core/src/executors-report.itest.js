/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a report says of the executors past a process's own: their figures as they are at the
 * question, though they were asked before, as the run began and nothing had run on them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { figuresOf } from './process/figures.js';
import { threadsProgram } from '../../../tools/fixtures/threads-program.mjs';

const WORKER = new URL('../../cork/src/runtime/translator.worker.js', import.meta.url).href;

test('two executors that run translated code have what they ran in the report, asked before and'
    + ' now', { timeout: 60_000 }, async t=>{
    // One thread for each executor, the process's own too, of few calls into the host: two leave
    // one with nothing, and those that call much are kept on the process's own (`HOST_BOUND`).
    const app = await createApp({
        executable: threadsProgram({ rounds: 0x7fffffff, threads: 3, turns: 16 * 4096 }),
        imagePath: 'C:\\threads.exe', cpu: { cores: 3 }, cork: { config: { workerUrl: WORKER } } });
    t.after(()=>app.dispose());
    app.run({ maxTurns: Infinity }).catch(()=>{});
    const rows = ()=>/** @type {any} */ (app.debug.tables().find(
        (/** @type {any} */ layer)=>layer.name === 'cpu')).metrics.executors;
    // Each answers once, early, and nobody asks again while they run: as a game is played.
    /** @type {any[]} */
    let asked = [];
    while (asked.length < 2 || asked.some(row=>row.waiting))
    {
        await new Promise(resolve=>setTimeout(resolve, 20));
        asked = rows();
    }
    const early = new Map(asked.map(row=>[row.index, row.instructions]));
    await new Promise(resolve=>setTimeout(resolve, 3000));
    for (const row of rows())
    {
        assert.ok(row.answeredMsAgo > 2500, `said to be ${row.answeredMsAgo} ms old`);
        assert.ok(row.instructions > row.retired, 'and it has run since');
    }
    // What they ran up to now, not up to the early answer; whether it is translated yet is the
    // machine's to say: with its processors taken, code was interpreted for seconds.
    for (let translated = false; !translated;)
    {
        const { processes: [{ figures, oldExecutors }] } = /** @type {any} */ (
            await figuresOf('executors', app));
        const told = figures['cpu.executors'];
        assert.equal(told.length, 2);
        assert.equal(oldExecutors, undefined, 'each has answered this look');
        for (const row of told)
        {
            const ran = `executor ${row.index}: ${row.cork.allRetired} of ${row.instructions}, ${
                early.get(row.index)} early`;
            assert.ok(row.cork.allRetired > early.get(row.index), ran);
            assert.equal(row.cork.regions, row.regions, 'its translator\'s own account');
            assert.ok(row.retired <= row.cork.allRetired && row.translatedShare <= 1, ran);
            assert.equal(row.translatedShare > 0, row.retired > 0, ran);
        }
        translated = told.every((/** @type {any} */ row)=>row.retired > 100_000 && row.regions > 0);
        await new Promise(resolve=>setTimeout(resolve, 100));
    }
});

test('a call an executor waited for is named in the report, as often as counted, long ones apart',
    { timeout: 60_000 }, async t=>{
        const app = await createApp({
            executable: threadsProgram({ rounds: 0x7fffffff, threads: 3, turns: 16 * 4096 }),
            imagePath: 'C:\\threads.exe', cpu: { cores: 3 },
            cork: { config: { workerUrl: WORKER } } });
        t.after(()=>app.dispose());
        app.run({ maxTurns: Infinity }).catch(()=>{});
        const metrics = (/** @type {string} */ name)=>/** @type {any} */ (app.debug.tables().find(
            (/** @type {any} */ layer)=>layer.name === name)).metrics;
        const told = ()=>/** @type {any[]} */ (metrics('bridge').awaitedAnswers);
        const called = ()=>told().some(row=>row.long > 0 && row.name.startsWith('KERNEL32.dll!'));
        while (!called())
        {
            // The process's thread answers nobody meanwhile.
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 12);
            await new Promise(resolve=>setTimeout(resolve, 2));
        }
        for (const { name, count, ms, worstMs, long } of told())
        {
            assert.doesNotMatch(name, /^trap /, 'each by its name');
            assert.ok(ms >= worstMs && ms <= count * worstMs + 0.001 && long <= count, name);
            assert.equal(long > 0, worstMs >= 5, name);
        }
    });
