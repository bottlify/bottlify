/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { heapSites } from './heap-sites.mjs';
import { sampleHeaps } from './node-heaps.mjs';

/** A worker that makes 1000 arrays of 100 numbers each time it is asked. */
const ALLOCATING = `
    const { parentPort } = require('node:worker_threads');
    let kept = null;
    function makes(){ for (let i = 0; i < 1000; i++) { kept = new Array(100).fill(i); } }
    parentPort.on('message', ()=>{ makes(); parentPort.postMessage('made'); });
    parentPort.postMessage('ready');`;

/** What 1000 such arrays take: 100 elements of 8 bytes and two headers. */
const MADE = 1000 * (100 * 8 + 16 + 32);

/** @param {string} name */
const open = async name=>{
    const worker = new Worker(ALLOCATING, { eval: true, name });
    await once(worker, 'message');
    return worker;
};

test('each worker\'s allocations between two readings are read apart, by its name', async()=>{
    const heaps = await sampleHeaps({ interval: 256 });
    const [busy, idle] = await Promise.all([open('busy'), open('idle')]);
    try
    {
        busy.postMessage('');
        await once(busy, 'message');
        await heaps.begin();
        busy.postMessage('');
        await once(busy, 'message');
        const after = await heaps.end();
        assert.deepEqual(after.map(({ name })=>name).sort(), ['busy', 'idle', 'main']);
        const bytesOf = (/** @type {string} */ name)=>{
            const { profile } = /** @type {any} */ (after.find(one=>one.name === name));
            return heapSites(profile).sites
                .filter(({ site })=>site.startsWith('makes '))
                .reduce((sum, { bytes })=>sum + bytes, 0);
        };
        assert.ok(Math.abs(bytesOf('busy') / MADE - 1) < 0.25, `${bytesOf('busy')} of ${MADE}`);
        assert.equal(bytesOf('idle'), 0);
        assert.equal(bytesOf('main'), 0);
        const { total } = heapSites(after[0].profile);
        assert.ok(total < 65536, `reading the workers counted ${total} bytes as this thread's`);
    }
    finally
    {
        await Promise.all([busy.terminate(), idle.terminate()]);
        heaps.stop();
    }
});

test('a worker that ended before it was read is named, not left out', async()=>{
    const heaps = await sampleHeaps({ interval: 256 });
    const gone = await open('gone');
    try
    {
        await heaps.begin();
        await gone.terminate();
        await assert.rejects(heaps.end(), /not measured: gone ended before it was read/);
    }
    finally
    {
        heaps.stop();
    }
});

test('a worker that does not answer is an error, not an empty profile', async()=>{
    const heaps = await sampleHeaps({ interval: 256, answerMs: 200 });
    // Asleep in a native call: one in JS or in Atomics.wait is interrupted and answers.
    const asleep = new Worker(`const { parentPort } = require('node:worker_threads');
        const { spawnSync } = require('node:child_process');
        parentPort.postMessage('ready');
        parentPort.once('message', ()=>
            spawnSync(process.execPath, ['-e', 'setTimeout(()=>{}, 1500)']));`,
    { eval: true, name: 'asleep' });
    await once(asleep, 'message');
    await heaps.begin();
    asleep.postMessage('');
    await setTimeout(200);
    try
    {
        await assert.rejects(heaps.end(), /not measured: asleep did not answer in 200 ms/);
    }
    finally
    {
        await asleep.terminate();
        heaps.stop();
    }
});

test('a worker\'s answer is taken between two pieces of code, not in the midst of one', async()=>{
    const worker = new Worker('setInterval(()=>{}, 1000)', { eval: true, name: 'idle' });
    // One still starting has no heap to read, and is not among those that answer.
    await once(worker, 'online');
    const heaps = await sampleHeaps();
    const disarm = globalThis.clearTimeout;
    let running = false;
    let amid = 0;
    // An answer clears the timer that waits for it: node's queue of timers is not to be
    // rearranged while node itself rearranges it.
    globalThis.clearTimeout = timer=>{
        amid += Number(running);
        disarm(timer);
    };
    try
    {
        for (let round = 0; round < 10; round++)
        {
            const held = heaps.live();
            running = true;
            for (const from = performance.now(); performance.now() - from < 60;);
            running = false;
            assert.equal((await held).length, 2);
        }
        assert.equal(amid, 0);
    }
    finally
    {
        globalThis.clearTimeout = disarm;
        heaps.stop();
        await worker.terminate();
    }
});

test('a worker said to come to its end in a window is left out of it, and is no loss', async()=>{
    const heaps = await sampleHeaps({ interval: 256, mayEnd: name=>name === 'done' });
    const [stays, done] = await Promise.all([open('stays'), open('done')]);
    try
    {
        await heaps.begin();
        await done.terminate();
        await setTimeout(50);
        assert.deepEqual((await heaps.end()).map(({ name })=>name).sort(), ['main', 'stays']);
    }
    finally
    {
        heaps.stop();
        await stays.terminate();
    }
});
