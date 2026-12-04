/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The thread that holds the run cache's keeper waits on a worker - a write
 * into pages it lent, a lend's fence - while that worker asks the keeper for
 * room: the wait answers the worker's request, and both go on at once rather
 * than after the wait's limit.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { openRunCache } from './run-cache.js';
import { createFenceBuffer, createLocker } from '../layers/graphics/remote/fence.js';
import { createLender, createLendingBuffers, LEND } from '../layers/graphics/remote/lending.js';
import { createPageHolds } from '../layers/memory/internal/page-holds.js';

/** Well under the waits' 10 s limit, well over a request answered in place. */
const AT_ONCE_MS = 2000;

/**
 * A worker on the run cache's channel that, once `go` is set, holds memory
 * of the cache (a keeper request it waits for) and then does `then`, the
 * worker's side of what the keeper's thread waits on.
 *
 * @param {Awaited<ReturnType<typeof openRunCache>>} run @param {string} then
 * @param {Record<string, any>} data
 */
function askingWorker(run, then, data){
    const { channel, prefix } = run.serve('waits');
    const go = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        Promise.all([import(workerData.space), import(workerData.fence),
            import(workerData.lending)]).then(([{ channelSpace }, fence, lending])=>{
            const owner = channelSpace(workerData.joined, { channel: workerData.channel,
                prefix: workerData.prefix });
            parentPort.postMessage('ready');
            Atomics.wait(workerData.go, 0, 0);
            const held = owner.space.hold('store', 4096);
            ${then}
            parentPort.postMessage({ held: held !== null });
        });`, { eval: true, workerData: { ...data, channel, prefix, go,
        joined: { shared: run.join().shared },
        space: new URL('../layers/cache/module.js', import.meta.url).href,
        fence: new URL('../layers/graphics/remote/fence.js', import.meta.url).href,
        lending: new URL('../layers/graphics/remote/lending.js', import.meta.url).href } });
    const said = new Promise((resolve, reject)=>{
        worker.on('message', message=>{
            if (message !== 'ready')
            {
                resolve(message);
            }
        });
        worker.once('error', reject);
    });
    const ready = new Promise(resolve=>worker.once('message', resolve));
    return {
        ready,
        said,
        /** Lets the worker ask, this thread blocked from now on in `wait`. @param {() => any} wait */
        block(wait){
            Atomics.store(go, 0, 1);
            Atomics.notify(go, 0);
            const started = performance.now();
            const answer = wait();
            return { answer, ms: performance.now() - started };
        },
        end: ()=>worker.terminate(),
    };
}

test('a lend\'s fence waited for on the keeper\'s thread answers the worker\'s keeper request '
    + 'meanwhile', { timeout: 60_000 }, async()=>{
    const run = await openRunCache({ budget: 64 << 20 });
    const fence = createFenceBuffer();
    /** @type {any} */
    let until = null;
    const locker = createLocker({ fence, flush: ()=>{},
        pages: { hold: (address, length, given)=>{
            until = given;
            return true;
        } } });
    assert.ok(locker.lend(0, 64 << 10));
    const worker = askingWorker(run,
        'fence.createFenceReader({ fence: workerData.lent, memory: new Uint8Array(0) }).played(1);',
        { lent: fence });
    try
    {
        await worker.ready;
        const { answer, ms } = worker.block(()=>until.wait());
        assert.equal(answer, true, 'the fence reached');
        assert.ok(ms < AT_ONCE_MS, `waited ${ms.toFixed(0)} ms`);
        assert.deepEqual(await worker.said, { held: true });
    }
    finally
    {
        await worker.end();
        run.close();
    }
});

test('a write into pages a lend holds, on the keeper\'s thread, answers the worker\'s keeper '
    + 'request meanwhile', { timeout: 60_000 }, async()=>{
    const run = await openRunCache({ budget: 64 << 20 });
    const fence = createFenceBuffer();
    /** @type {string[]} */
    const lost = [];
    const pages = createPageHolds({ close: ()=>true, open: ()=>{},
        lost: detail=>lost.push(detail) });
    const locker = createLocker({ fence, flush: ()=>{}, pages });
    assert.ok(locker.lend(0x10000, 64 << 10));
    const worker = askingWorker(run,
        'fence.createFenceReader({ fence: workerData.lent, memory: new Uint8Array(0) }).played(1);',
        { lent: fence });
    try
    {
        await worker.ready;
        const { answer, ms } = worker.block(()=>pages.faulted(0x10000));
        assert.equal(answer, true, 'the page waited out and opened');
        assert.ok(ms < AT_ONCE_MS, `waited ${ms.toFixed(0)} ms`);
        assert.deepEqual(lost, [], 'nothing written over unread');
        assert.deepEqual(await worker.said, { held: true });
    }
    finally
    {
        await worker.end();
        run.close();
    }
});

test('a lent range claimed on the keeper\'s thread while the worker reads it answers the '
    + 'worker\'s keeper request meanwhile', { timeout: 60_000 }, async()=>{
    const run = await openRunCache({ budget: 64 << 20 });
    const buffers = createLendingBuffers();
    const memory = new Uint8Array(new SharedArrayBuffer(1 << 20));
    const lender = createLender({ ...buffers, memory });
    const slot = lender.lend(0, 64 << 10);
    assert.ok(slot >= 0);
    // The worker began reading the lend: a claim now waits for it to finish.
    const states = new Int32Array(buffers.slots);
    Atomics.store(states, slot * 2, LEND.READING);
    const worker = askingWorker(run, `{
            const states = new Int32Array(workerData.slots);
            Atomics.store(states, workerData.slot * 2, lending.LEND.DONE);
            Atomics.notify(states, workerData.slot * 2);
        }`, { slots: buffers.slots, slot });
    try
    {
        await worker.ready;
        const { ms } = worker.block(()=>lender.claim(0, 64 << 10));
        assert.ok(ms < AT_ONCE_MS, `waited ${ms.toFixed(0)} ms`);
        assert.deepEqual(await worker.said, { held: true });
    }
    finally
    {
        await worker.end();
        run.close();
    }
});
