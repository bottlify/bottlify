/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The thread that holds the run cache's keeper waits on a worker - a write
 * into pages it lent, a claim of a lend - while that worker reads the lend and
 * asks the keeper for room: the wait answers the worker's request, and both go
 * on at once rather than after the wait's limit.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { openRunCache } from './run-cache.js';
import { NumberList } from '../layers/graphics/internal/number-list.js';
import { createLocker } from '../layers/graphics/remote/fence.js';
import { createLender } from '../layers/graphics/remote/lending.js';
import { lendingOver } from '../layers/graphics/remote/lending.fixture.js';
import { createPageHolds } from '../layers/memory/internal/page-holds.js';

/** Well under the waits' 10 s limit, well over a request answered in place. */
const AT_ONCE_MS = 2000;

/**
 * A worker on the run cache's channel that begins reading lend `slot` of
 * `lending`, and once `go` is set holds memory of the cache (a keeper request
 * it waits for) and then finishes the read: the worker's side of what the
 * keeper's thread waits on.
 *
 * @param {Awaited<ReturnType<typeof openRunCache>>} run
 * @param {import('@bottlify/cellar').LendingMemory} lending
 * @param {number} slot @param {number} at  where the lend's RAM lies in its memory
 */
function askingWorker(run, lending, slot, at){
    const { channel, prefix } = run.serve('waits');
    const go = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        Promise.all([import(workerData.space), import(workerData.lending),
            import(workerData.cellar)])
            .then(([{ channelSpace }, { createBorrower }, { openMemory }])=>{
            const owner = channelSpace(workerData.joined, { channel: workerData.channel,
                prefix: workerData.prefix });
            const borrower = createBorrower(workerData.lent, address=>workerData.at + address,
                openMemory(workerData.lent.memory));
            borrower.lends.begin(workerData.slot);
            parentPort.postMessage('ready');
            Atomics.wait(workerData.go, 0, 0);
            const held = owner.space.hold('store', 4096);
            borrower.lends.done(workerData.slot);
            parentPort.postMessage({ held: held !== null });
        });`, { eval: true, workerData: { lent: lending, slot, at, channel, prefix, go,
        joined: { shared: run.join().shared },
        space: new URL('../layers/cache/module.js', import.meta.url).href,
        lending: new URL('../layers/graphics/remote/lending.js', import.meta.url).href,
        cellar: import.meta.resolve('@bottlify/cellar') } });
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

test('a write into pages a lend holds, on the keeper\'s thread, answers the worker\'s keeper '
    + 'request meanwhile', { timeout: 60_000 }, async()=>{
    const run = await openRunCache({ budget: 64 << 20 });
    const over = await lendingOver(1 << 20);
    /** @type {string[]} */
    const lost = [];
    const pages = createPageHolds({ close: ()=>true, open: ()=>{},
        lost: detail=>lost.push(detail) });
    const lender = createLender({ lending: over.lending, identity: over.run.identity,
        ramAt: over.ram.byteOffset, ramBytes: over.ram.length, lost: detail=>lost.push(detail) });
    const lent = new NumberList();
    createLocker({ lender, pages }).lendWhole(0x10000, 64 << 10, undefined, lent);
    assert.equal(lent.length, 3);
    const worker = askingWorker(run, over.lending, lent.at(2), over.ram.byteOffset);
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
    const over = await lendingOver(1 << 20);
    const lender = createLender({ lending: over.lending, identity: over.run.identity,
        ramAt: over.ram.byteOffset, ramBytes: over.ram.length, lost: detail=>assert.fail(detail) });
    const slot = lender.lend(0, 64 << 10);
    assert.ok(slot >= 0);
    // The worker begins reading the lend: a claim now waits for it to finish.
    const worker = askingWorker(run, over.lending, slot, over.ram.byteOffset);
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
