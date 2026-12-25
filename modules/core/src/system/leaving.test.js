/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { LEAVING_BYTES, placeLeaving, sayLeaving, whenLeaving } from './leaving.js';

const turns = ()=>new Promise(resolve=>setTimeout(resolve, 20));
/** @returns {{ memory: WebAssembly.Memory, place: () => number }} */
const runOf = ()=>({ place: ()=>4096,
    memory: new WebAssembly.Memory({ initial: 1, maximum: 4, shared: true }) });

test('whoever listens hears once that the page goes, before or after it begins to', async()=>{
    const run = runOf();
    const at = placeLeaving(run);
    assert.ok(LEAVING_BYTES % 64 === 0);
    let heard = 0;
    whenLeaving(run.memory, at, ()=>heard++);
    whenLeaving(run.memory, at, ()=>heard++)();
    await turns();
    assert.equal(heard, 0);
    sayLeaving(run.memory, at);
    sayLeaving(run.memory, at);
    await turns();
    assert.equal(heard, 1, 'and one that listens no more does not');
    whenLeaving(run.memory, at, ()=>heard++);
    assert.equal(heard, 2, 'at once');
});

test('it is heard while the thread between the two sleeps', async()=>{
    const run = runOf();
    const at = placeLeaving(run);
    const url = new URL('./leaving.js', import.meta.url).href;
    const text = `const { workerData: { memory, at, asleep }, parentPort } =
            require('node:worker_threads');
        if (asleep) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); }
        import(${JSON.stringify(url)}).then(({ whenLeaving })=>{
            whenLeaving(memory, at, ()=>parentPort.postMessage('heard'));
            parentPort.postMessage('listens');
        });`;
    const engine = new Worker(text, { eval: true, workerData: { asleep: true } });
    const graphics = new Worker(text, { eval: true, workerData: { memory: run.memory, at } });
    try
    {
        const told = ()=>new Promise(resolve=>graphics.once('message', resolve));
        assert.equal(await told(), 'listens');
        const heard = told();
        sayLeaving(run.memory, at);
        assert.equal(await heard, 'heard');
    }
    finally
    {
        await Promise.all([engine.terminate(), graphics.terminate()]);
    }
});
