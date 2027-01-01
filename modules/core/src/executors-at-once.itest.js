/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two threads that compute have a second executor long before the several seconds a need with gaps
 * is waited for (`executor-need.js`), in a run as it is: its turns cost time of their own, which a
 * model of the rule leaves out. One thread alone has none.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** Some seconds of either thread's work on one executor. */
const ROUNDS = 250_000;

/** @param {boolean} two  whether a second thread computes beside the first */
const computes = two=>widthProgram(32, {
    imports: { 'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'ExitProcess'] },
    data: { mine: 8, its: 8, thread: 8 },
    routines: { other: { args: 1, body: w=>compute(w, 'its') } },
}, w=>{
    if (two)
    {
        w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
        w.keep('thread');
    }
    compute(w, 'mine');
    two && w.call('WaitForSingleObject', [held('thread'), 0xffffffff]);
    w.exit();
});

/** @param {import('../../../tools/fixtures/width-program.mjs').Writer} w @param {string} left */
function compute(w, left){
    w.store(left, 0, ROUNDS);
    w.label(left);
    // mov ecx, 10000; L: add eax, ecx; xor eax, 5555h; dec ecx; jnz L
    w.put(0xb9, 0x10, 0x27, 0, 0, 0x01, 0xc8, 0x35, 0x55, 0x55, 0, 0, 0x49, 0x75, 0xf6);
    w.add(left, -1);
    w.jump('jnz', left);
}

for (const two of [true, false])
{
    test(two ? 'two threads that compute have a second executor at once'
        : 'one that computes has none beside it', { timeout: 120_000 }, async t=>{
        const app = await createApp({ executable: computes(two), exitNotice: false,
            cpu: { cores: 2, eager: false } });
        t.after(()=>app.dispose());
        await app.run();
        const tables = /** @type {any[]} */ (await app.diagnostics());
        const { changes } = tables.find(table=>table.name === 'kernel').metrics.executorNeed;
        t.diagnostic(JSON.stringify(changes));
        assert.deepEqual(changes.map((/** @type {any} */ one)=>[one.index, one.opened]),
            two ? [[1, true]] : []);
        // By a short window, whatever the machine is busy with: the long ones take three seconds
        // at the least.
        assert.ok(!two || changes[0].atMs < 3000, `${changes[0]?.atMs} ms`);
    });
}
