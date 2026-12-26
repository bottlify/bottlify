/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ENDED_KEPT, accountOf, createAccounts } from './accounts.js';

/** @param {number} regions @param {number} [retired] */
const cork = (regions, retired = 10)=>({ retired, regions, text: 'left out', list: [1],
    refused: { 'f0 01': 1 }, emitters: { taken: { regions }, left: { why: { fpu: 2 } } } });
/** @param {any} metrics */
const look = metrics=>()=>[{ name: 'cpu', metrics }];
const gone = ()=>[];

test('a process\'s sum is of its own translator and its executors, the figures of each told', ()=>{
    const told = accountOf(4, 'a', 'standing', look({ instructions: 50, cork: cork(3),
        executors: [{ index: 1, cork: { ...cork(5), spent: { traps: 7 } }, answeredMsAgo: 2 },
            { index: 2, answer: 'not answered yet' }],
        executorsGone: [{ index: 3, cork: { ...cork(1), spent: { traps: 1 } } }] })());
    assert.deepEqual(told.sum, { retired: 30, regions: 9, refused: { 'f0 01': 3 }, traps: 8,
        emitters: { taken: { regions: 9 }, left: { why: { fpu: 6 } } } });
    assert.equal(told.cork.text, undefined);
    assert.equal(told.executors?.[1].why, 'not measured: not answered yet');
    assert.match(accountOf(4, 'a', 'standing', [])?.why ?? '', /^not measured: /);
});

test('each process over is kept, and past the most kept in the sum alone', async()=>{
    const accounts = createAccounts();
    for (let id = 0; id < ENDED_KEPT + 5; id++)
    {
        accounts.ends({ id, image: 'a', state: 'standing', gone,
            look: look({ instructions: 2, cork: cork(1) }) }, id)();
    }
    const told = await accounts.read([{ id: 999, image: 'b', state: 'standing', gone,
        look: look({ instructions: 1, cork: cork(1) }) }], []);
    assert.deepEqual([told.processes.length, told.earlier], [ENDED_KEPT + 1, 5]);
    assert.equal(told.sum.instructions, 2 * (ENDED_KEPT + 5) + 1);
    assert.equal(told.sum.emitters.taken.regions, ENDED_KEPT + 6);
    assert.deepEqual([told.processes[0].id, told.processes[1].id], [999, 5]);
});

test('a worker\'s processes come with what it had of its own, and one that says nothing is told',
    async()=>{
        const inside = createAccounts();
        inside.ends({ id: 11, image: 'helper', state: 'standing', gone,
            look: look({ instructions: 5, cork: cork(1) }) }, 3)();
        const last = inside.leave([{ id: 10, image: 'game', state: 'standing', gone: ()=>[
            { index: 1, cork: cork(4) }], look: look({ instructions: 7, cork: cork(2) }) }]);
        const run = createAccounts();
        run.endedAcross(10, 'game', 0, last());
        run.endedAcross(12, 'lost', -1, undefined, 'the worker failed');
        const told = await run.read([], [
            { id: 13, image: 'starts', ask: async()=>null },
            { id: 14, image: 'refuses', ask: ()=>Promise.reject(new Error('its link closed')) },
            { id: 12, image: 'lost', ask: ()=>Promise.reject(new Error('its link closed')) }]);
        assert.deepEqual(told.processes.map(({ id, state, code, why })=>[id, state, code, why]), [
            [13, 'standing', undefined, 'not measured: it is only starting'],
            [14, 'standing', undefined, 'not measured: its link closed'],
            [11, 'ended', 3, undefined], [10, 'ended', 0, undefined],
            [12, 'ended', -1, 'not measured: the worker failed']]);
        assert.equal(told.sum.instructions, 12);
        assert.equal(told.sum.regions, 7);
    });
