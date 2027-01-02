/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { ASLEEP, Asked, LONG_ANSWER_US, AWAITED_WORDS, awaitedAnswers } from './awaited-answers.js';

const placed = ()=>({ memory: new SharedArrayBuffer((AWAITED_WORDS + 1) * 4), at: 0,
    count: AWAITED_WORDS });

test('a wait is noted by what was asked, and how many were long', ()=>{
    const table = awaitedAnswers(placed());
    assert.deepEqual(table.rows(), []);
    table.note(0, LONG_ANSWER_US - 1);
    table.note(0, LONG_ANSWER_US);
    [6000, 21_500, 500].forEach(us=>table.note(7, us));
    table.note(Asked.HELD, 9000);
    table.note(Asked.FAULT, 40);
    assert.deepEqual(table.rows(), [{ asked: 7, count: 3, ms: 28, worstMs: 21.5, long: 2 },
        { asked: 0, count: 2, ms: 9.999, worstMs: 5, long: 1 },
        { asked: Asked.HELD, count: 1, ms: 9, worstMs: 9, long: 1 },
        { asked: Asked.FAULT, count: 1, ms: 0.04, worstMs: 0.04, long: 0 }]);
});

test('calls a table\'s length apart have a row each, and past its rows are counted together', ()=>{
    const apart = awaitedAnswers(placed());
    [3, 3 + 511, 3 + 1022, 3].forEach(asked=>apart.note(asked, 1000));
    assert.deepEqual(apart.rows().map(({ asked, count })=>[asked, count]),
        [[3, 2], [514, 1], [1025, 1]]);
    const table = awaitedAnswers(placed());
    for (let asked = 0; asked < 600; asked++)
    {
        table.note(asked, 5000);
    }
    const rows = table.rows();
    assert.equal(rows.length, 512);
    assert.equal(rows.reduce((sum, { count })=>sum + count, 0), 600);
    assert.deepEqual(rows[0], { asked: Asked.OTHERS, count: 89, ms: 445, worstMs: 5, long: 89 });
});

test('a wait of eight milliseconds or more is kept by itself, with when it began, the last 256',
    ()=>{
        const table = awaitedAnswers(placed());
        table.note(4, 7999);
        assert.deepEqual(table.latest(), []);
        const before = performance.now();
        table.note(4, 12_500);
        const [one] = table.latest();
        assert.deepEqual([one.asked, one.ms], [4, 12.5]);
        assert.ok(Math.abs(one.at + 12.5 - before) < 50, `began at ${one.at}, over at ${before}`);
        for (let k = 0; k < 300; k++)
        {
            table.note(k, 8000);
        }
        assert.equal(table.latest().length, 256);
        assert.equal(Math.min(...table.latest().map(({ asked })=>asked)), 44);
    });

test('what was waited since the last asking is told once, one asleep as no call of eight', ()=>{
    const table = awaitedAnswers(placed());
    /** @returns {[number, number, boolean][]} */
    const since = ()=>{
        /** @type {[number, number, boolean][]} */
        const said = [];
        table.since((...one)=>said.push(one));
        return said.sort((one, other)=>one[1] - other[1]);
    };
    table.note(4, 3000);
    table.note(4, 2000);
    table.note(Asked.HELD, 1000);
    table.note(ASLEEP + 4, 20_000);
    assert.deepEqual(since(), [[Asked.HELD, 1, false], [4, 5, false], [4, 20, true]]);
    assert.deepEqual(since(), []);
    assert.deepEqual(table.latest(), [], 'asleep it held up nobody');
    table.note(4, 1500);
    table.since(null);
    table.note(4, 2500);
    assert.deepEqual(since(), [[4, 2.5, false]], 'what was passed over is not told later');
});

test('two threads that note at once lose nothing', { timeout: 60_000 }, async()=>{
    const place = placed();
    const run = (/** @type {number} */ more)=>new Promise((resolve, reject)=>{
        const worker = new Worker(`
            import(process.env.TABLE).then(({ awaitedAnswers })=>{
                const { workerData: { place, more } } = require('node:worker_threads');
                const table = awaitedAnswers(place);
                for (let n = 0; n < 20_000; n++) table.note(n % 50, 5000 + n % 7 + more);
            });`, { eval: true, workerData: { place, more },
            env: { TABLE: new URL('./awaited-answers.js', import.meta.url).href } });
        worker.on('error', reject);
        worker.on('exit', resolve);
    });
    await Promise.all([run(0), run(10)]);
    const rows = awaitedAnswers(place).rows();
    assert.equal(rows.length, 50);
    assert.ok(rows.every(({ count, worstMs, long })=>count === 800 && worstMs === 5.016
        && long === 800));
});
