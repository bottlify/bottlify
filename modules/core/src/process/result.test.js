/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLinkMemory, createMemory, linkBytes } from '@bottlify/cellar';
import { answersInParts } from '../system/answer-parts.js';
import { publishResult, receiveResult } from './result.js';

test('a process result crosses on the link before the worker closes it', async t=>{
    const run = await createMemory({ memory: { hot: 16 << 20 } });
    const report = { code: 7, diagnostics: [{ text: 'X'.repeat(160000) }],
        journal: [{ time: 12, text: 'done' }], systemLibraries: ['kernel32.dll'] };
    let completed = 0;
    const received = receiveResult(()=>parent, result=>{
        assert.deepEqual(result, report);
        completed++;
    });
    const shape = { capacity: 4096, stash: 4096 };
    const at = run.place(linkBytes(shape));
    const ends = createLinkMemory({ ...shape, memory: run.memory, at });
    const parent = run.link(ends.a, { process: { result: received.result } });
    const parts = answersInParts();
    const child = run.link(ends.b, { parts: parts.handlers });
    const serving = Promise.all([parent.serve(), child.serve()]);
    t.after(async()=>{
        parent.close();
        child.close();
        await serving;
        await Promise.all([child.whenReleased(), parent.whenReleased()]);
        run.give(at);
        await run.close();
    });
    await publishResult(child, report, parts);
    assert.equal(completed, 1);
});

test('exits and startup failures use only the process link', async()=>{
    const failed = { message: 'no room', memoryRefused: true, diagnostics: null };
    const success = { code: 0, diagnostics: [], systemLibraries: [] };
    /** @type {any[]} */
    const finished = [];
    const received = receiveResult(()=>null, report=>finished.push(report));
    const link = { call: async(/** @type {string} */ target, /** @type {string} */ method,
        /** @type {any[]} */ args)=>
    {
        assert.equal(target, 'process');
        assert.equal(method, 'result');
        await received.result(args[0], args[1]);
    } };
    for (const report of [failed, success])
    {
        await publishResult(link, report, answersInParts());
    }
    assert.deepEqual(finished, [failed, success]);
});

test('an exit whose tables broke off on the way is an exit all the same, and says so', async()=>{
    /** @type {any[]} */
    const finished = [];
    const gone = { call: async()=>{
        throw new Error('its link closed');
    } };
    const received = receiveResult(()=>/** @type {any} */ (gone), report=>finished.push(report));
    await publishResult(/** @type {any} */ ({ call: async(/** @type {any} */ _target,
        /** @type {any} */ _method, /** @type {any[]} */ args)=>received.result(args[0], args[1]) }),
    { code: 7, diagnostics: [{ text: 'X'.repeat(160000) }], systemLibraries: [] },
    answersInParts());
    assert.equal(finished[0].code, 7);
    assert.match(finished[0].diagnostics[0].metrics.error, /broke off at 32768: its link closed/);
});
