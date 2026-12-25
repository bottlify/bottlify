/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { Asked, LONG_ANSWER_US, LONG_ANSWER_WORDS, longAnswers } from './long-answers.js';

const placed = ()=>({ memory: new SharedArrayBuffer((LONG_ANSWER_WORDS + 1) * 4), at: 0,
    count: LONG_ANSWER_WORDS });

test('a long wait is noted by what was asked, and one answered in time is not', ()=>{
    const table = longAnswers(placed());
    table.note(0, LONG_ANSWER_US - 1);
    assert.deepEqual(table.rows(), []);
    table.note(0, LONG_ANSWER_US);
    table.note(7, 6000);
    table.note(7, 21_500);
    table.note(7, 5500);
    table.note(Asked.HELD, 9000);
    table.note(Asked.FAULT, 8000);
    assert.deepEqual(table.rows(), [{ asked: 7, count: 3, ms: 33, worstMs: 21.5 },
        { asked: Asked.HELD, count: 1, ms: 9, worstMs: 9 },
        { asked: Asked.FAULT, count: 1, ms: 8, worstMs: 8 },
        { asked: 0, count: 1, ms: 5, worstMs: 5 }]);
});

test('calls past the table\'s rows are counted together, none lost', ()=>{
    const table = longAnswers(placed());
    for (let asked = 0; asked < 200; asked++)
    {
        table.note(asked, 5000);
    }
    const rows = table.rows();
    assert.equal(rows.length, 128);
    assert.equal(rows.reduce((sum, { count })=>sum + count, 0), 200);
    assert.deepEqual(rows[0], { asked: Asked.OTHERS, count: 73, ms: 365, worstMs: 5 });
});

test('two threads that note at once lose nothing', { timeout: 60_000 }, async()=>{
    const place = placed();
    const run = (/** @type {number} */ more)=>new Promise((resolve, reject)=>{
        const worker = new Worker(`
            import(process.env.TABLE).then(({ longAnswers })=>{
                const { workerData: { place, more } } = require('node:worker_threads');
                const table = longAnswers(place);
                for (let n = 0; n < 20_000; n++) table.note(n % 50, 5000 + n % 7 + more);
            });`, { eval: true, workerData: { place, more },
            env: { TABLE: new URL('./long-answers.js', import.meta.url).href } });
        worker.on('error', reject);
        worker.on('exit', resolve);
    });
    await Promise.all([run(0), run(10)]);
    const rows = longAnswers(place).rows();
    assert.equal(rows.length, 50);
    assert.ok(rows.every(({ count, worstMs })=>count === 800 && worstMs === 5.016));
});
