/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { workOfAll } from './work-now.js';

const did = { at: 1, instructions: 7, interpreted: 0, waiting: 0, roomMs: 0, threads: [],
    calls: [] };
const never = new Promise(()=>{});

test('a process whose executors are in a long slice tells what it counted, and no paces', async()=>{
    const { processes } = await workOfAll([{ id: 1, image: 'a', work: ()=>({ ...did,
        paces: /** @type {Promise<any>} */ (never) }) }, { id: 2, image: 'b',
        work: ()=>({ ...did, paces: Promise.resolve([]) }) }], [], 5);
    assert.deepEqual(processes, [{ id: 1, image: 'a', ...did, paces: null },
        { id: 2, image: 'b', ...did, paces: [] }]);
});

test('the same is told of with no limit given', { timeout: 10_000 }, async()=>{
    const { processes: [one] } = await workOfAll([{ id: 1, image: 'a', work: ()=>({ ...did,
        paces: /** @type {Promise<any>} */ (never) }) }], []);
    assert.deepEqual(one, { id: 1, image: 'a', ...did, paces: null });
});

test('one that failed, answered late or only starts says why, and the rest are told', async()=>{
    const { processes } = await workOfAll([{ id: 1, image: 'a', work: ()=>{
        throw new Error('it ended');
    } }], [{ id: 2, image: 'b', work: ()=>/** @type {Promise<any>} */ (never) },
        { id: 3, image: 'c', work: async()=>null },
        { id: 4, image: 'd', work: ()=>Promise.reject(new Error('the link closed')) },
        { id: 5, image: 'e', work: async()=>({ processes: [{ id: 5, image: 'e', ...did,
            paces: [] }] }) }], 5);
    assert.deepEqual(processes, [{ id: 1, image: 'a', why: 'it ended' },
        { id: 2, image: 'b', why: 'it did not answer in 5 ms' },
        { id: 3, image: 'c', why: 'the process is only starting' },
        { id: 4, image: 'd', why: 'the link closed' },
        { id: 5, image: 'e', ...did, paces: [] }]);
});
