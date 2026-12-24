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
    const app = await createApp({ executable: threadsProgram({ rounds: 0x7fffffff }),
        imagePath: 'C:\\threads.exe', cpu: { cores: 3 }, cork: { config: { workerUrl: WORKER } } });
    t.after(()=>app.dispose());
    app.run({ maxTurns: Infinity }).catch(()=>{});
    const rows = ()=>/** @type {any} */ (app.debug.tables().find(
        (/** @type {any} */ layer)=>layer.name === 'cpu')).metrics.executors;
    // Each answers once, early, and nobody asks again while they run: as a game is played.
    for (let asked = []; asked.length < 2 || asked.some((/** @type {any} */ row)=>row.waiting);)
    {
        await new Promise(resolve=>setTimeout(resolve, 20));
        asked = rows();
    }
    await new Promise(resolve=>setTimeout(resolve, 3000));
    for (const row of rows())
    {
        assert.ok(row.answeredMsAgo > 2500, `said to be ${row.answeredMsAgo} ms old`);
        assert.ok(row.instructions > row.retired, 'and it has run since');
    }
    const { processes: [{ figures }] } = await figuresOf('executors', app);
    const told = figures['cpu.executors'];
    assert.equal(told.length, 2);
    for (const row of told)
    {
        assert.ok(row.retired > 100_000 && row.regions > 0,
            `executor ${row.index}: ${row.retired} retired, ${row.regions} regions`);
        assert.equal(row.cork.regions, row.regions, 'its translator\'s own account');
        assert.ok(row.translatedShare > 0 && row.translatedShare <= 1,
            `share ${row.translatedShare} of ${row.cork.allRetired}`);
    }
});
