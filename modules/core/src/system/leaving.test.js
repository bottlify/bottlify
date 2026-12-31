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

/**
 * A thread that listens and is waited for: it lets go of what it has `ms` after it hears, or
 * where `ms` is null never.
 *
 * @param {ReturnType<typeof runOf>} run @param {number} at @param {number | null} ms
 */
async function holder(run, at, ms){
    const url = new URL('./leaving.js', import.meta.url).href;
    const worker = new Worker(`const { workerData: { memory, at, ms }, parentPort } =
            require('node:worker_threads');
        import(${JSON.stringify(url)}).then(({ whenLeaving })=>{
            const stop = whenLeaving(memory, at, ()=>new Promise((done, failed)=>{
                ms === null || setTimeout(ms < 0 ? ()=>failed(Error('gone')) : done, Math.abs(ms));
            }), true);
            parentPort.on('message', ()=>{ stop(); parentPort.postMessage('stopped'); });
            parentPort.postMessage('listens');
        });`, { eval: true, workerData: { memory: run.memory, at, ms } });
    const told = ()=>new Promise(resolve=>worker.once('message', resolve));
    assert.equal(await told(), 'listens');
    return { worker, async stop(){
        const stopped = told();
        worker.postMessage(null);
        await stopped;
    } };
}

test('the page waits for a thread that holds what outlives it, and no longer than its limit',
    async()=>{
        for (const { ms, stops, most, least, over } of [
            { ms: 30, most: 5000, least: 25, over: true },
            // One that fails to let go keeps the page no longer than one that did.
            { ms: -30, most: 5000, least: 25, over: true },
            { ms: null, most: 60, least: 60, over: false },
            { ms: null, stops: true, most: 5000, least: 0, over: true }])
        {
            const run = runOf();
            const at = placeLeaving(run);
            whenLeaving(run.memory, at, ()=>{});
            const { worker, stop } = await holder(run, at, ms);
            try
            {
                if (stops)
                {
                    await stop();
                }
                const began = performance.now();
                assert.equal(sayLeaving(run.memory, at, most), over, `${ms}`);
                const took = performance.now() - began;
                // That it ended before the limit is what `over` says.
                assert.ok(took >= least - 1, `${ms}: ${took} ms`);
            }
            finally
            {
                await worker.terminate();
            }
        }
    });

test('a page whose run holds nothing goes at once', ()=>{
    const run = runOf();
    const at = placeLeaving(run);
    whenLeaving(run.memory, at, ()=>{});
    // False were it the limit that let the page go.
    assert.equal(sayLeaving(run.memory, at, 5000), true);
});
