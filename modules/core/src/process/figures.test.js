/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { figuresOf, placesOf } from './figures.js';

const TABLES = { 1: [
    { name: 'kernel', metrics: { sharedTime: '{"heldMs":2}', plain: '{no json' } },
    { name: 'cpu', metrics: { cork: { spent: { traps: 5n } },
        executors: [{ index: 1, spent: { traps: 7, ends: new Map([['trap', NaN]]) } }] } }],
2: [{ name: 'kernel', metrics: { sharedTime: '{"heldMs":3}' } }] };

const app = { runCache: ()=>({ budget: 9, spaces: {} }),
    storeModules: ()=>'not measured: none kept',
    debug: { processes: ()=>[{ id: 1, image: 'a.exe' }, { id: 2, image: 'b.exe' },
        { id: 2, image: 'b.exe' }, { id: 3, image: 'gone.exe' }],
    diagnosticsOf: async(/** @type {number} */ id)=>{
        if (!(id in TABLES))
        {
            throw new Error(`no process ${id} stands`);
        }
        return TABLES[/** @type {keyof typeof TABLES} */ (id)];
    } } };

test('a figure is read by name in every process and in the run, a table in text as JSON', async()=>{
    const { run, processes, missing } = await figuresOf('runCache, sharedTime,nowhere', app);
    assert.deepEqual(run, { runCache: { budget: 9, spaces: {} } });
    assert.deepEqual(processes, [
        { id: 1, image: 'a.exe', from: 'process', figures: { 'kernel.sharedTime': { heldMs: 2 } } },
        { id: 2, image: 'b.exe', from: 'process', figures: { 'kernel.sharedTime': { heldMs: 3 } } },
        { id: 3, image: 'gone.exe', figures: {}, failed: 'no process 3 stands' }]);
    assert.deepEqual(missing, ['nowhere']);
});

test('a longer name narrows, every executor\'s is found, and the answer is JSON', async()=>{
    const { processes } = await figuresOf(['executors.0.spent.traps', 'cork.spent', 'ends'], app);
    assert.deepEqual(processes[0].figures, { 'cpu.executors.0.spent.traps': 7,
        'cpu.cork.spent': { traps: '5' }, 'cpu.executors.0.spent.ends': { trap: 'NaN' } });
    const both = await figuresOf('spent.traps', app);
    assert.deepEqual(Object.keys(both.processes[0].figures),
        ['cpu.cork.spent.traps', 'cpu.executors.0.spent.traps']);
});

test('a worker\'s and an executor\'s answer is to this question, not to the last', async()=>{
    let looks = 0;
    const { processes } = await figuresOf('retired', { debug: {
        processes: ()=>[{ id: 1, image: '' }],
        diagnosticsOf: ()=>{
            looks++;
            // The program in a worker first, then its executor, each a look late.
            return looks === 1 ? [] : [{ name: 'cpu', metrics: { executors: [
                looks === 2 ? { waiting: true } : { retired: looks }] } }];
        } } });
    assert.deepEqual(processes[0].figures, { 'cpu.executors.0.retired': 3 });
});

test('an executor is waited for by time, not by looks, and one that does not answer is told of',
    async()=>{
        const asking = performance.now();
        const lasts = (/** @type {number} */ answersAfter)=>({ debug: {
            processes: ()=>[{ id: 1, image: 'a.exe' }],
            diagnosticsOf: ()=>{
                const since = performance.now() - began;
                return [{ name: 'cpu', metrics: { executors: [since < answersAfter
                    ? { retired: 0, answeredMsAgo: since + 3000, waiting: true }
                    : { retired: 7, answeredMsAgo: 0 }] } }];
            } } });
        let began = asking;
        const slow = await figuresOf('retired', lasts(1500));
        assert.deepEqual(slow.processes[0], { id: 1, image: 'a.exe', from: 'process',
            figures: { 'cpu.executors.0.retired': 7 } }, 'later than ten looks');
        began = performance.now();
        const never = await figuresOf('retired', lasts(Infinity), 2000);
        assert.deepEqual(never.processes[0], { id: 1, image: 'a.exe', from: 'process',
            oldExecutors: 1, figures: { 'cpu.executors.0.retired': 0 } });
    });

test('a process that never answers holds nobody up: its counters are read where they lie',
    async()=>{
        const { processes, missing } = await figuresOf('retired,sharedTime', { debug: {
            processes: ()=>[{ id: 1, image: 'a.exe' }, { id: 2, image: 'stuck.exe' },
                { id: 3, image: 'beside.exe' }],
            diagnosticsOf: (/** @type {number} */ id)=>(id === 1 ? TABLES[1]
                : new Promise(()=>{})),
            countersOf: (/** @type {number} */ id)=>(id === 2 ? { cpu: { retired: 9 } }
                : Promise.reject(new Error('gone as it was read'))),
        } }, 250);
        assert.deepEqual(processes, [
            { id: 1, image: 'a.exe', from: 'process',
                figures: { 'kernel.sharedTime': { heldMs: 2 } } },
            { id: 2, image: 'stuck.exe', from: 'counters', figures: { 'cpu.retired': 9 },
                failed: 'no answer in 0.25 s' },
            { id: 3, image: 'beside.exe', figures: {}, failed: 'no answer in 0.25 s' }]);
        assert.deepEqual(missing, []);
    });

test('a look at all the run holds is made only where asked by its name', async()=>{
    let looks = 0;
    const holding = { ...app, runPlaces: ()=>({ touched: ++looks }) };
    await figuresOf('runCache', holding);
    await figuresOf('', holding);
    assert.equal(looks, 0);
    const { run } = await figuresOf('runPlaces.touched', holding);
    assert.deepEqual(run, { 'runPlaces.touched': 1 });
});

test('without a name the answer is the names there are', async()=>{
    const { run, processes, missing } = await figuresOf('', app);
    assert.deepEqual(run, { runCache: ['budget', 'spaces'],
        storeModules: 'string', translationPool: 'string',
        runCacheHeldFor: 'asked by name alone', runPlaces: 'asked by name alone' });
    assert.deepEqual(processes[0].figures, { kernel: ['sharedTime', 'plain'],
        cpu: ['cork', 'executors'] });
    assert.deepEqual(missing, []);
});

test('a value holding itself ends, one held twice is found at both, typed bytes are a list', ()=>{
    const shared = { depth: new Uint8Array([1, 2]) };
    /** @type {any} */
    const tree = { one: shared, two: shared };
    tree.self = tree;
    assert.deepEqual(placesOf(tree, 'depth'), { 'one.depth': [1, 2], 'two.depth': [1, 2] });
});
