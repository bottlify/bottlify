/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MessageChannel, Worker } from 'node:worker_threads';
import { openWords } from '@bottlify/cellar';
import { once } from 'node:events';
import { WORKER_WORKSPACE_BYTES, workspaceRun } from '../emit/workspace.js';
import { batchWords, readAnswer, writeRequest } from './batch-record.js';
import { ownLayout } from './layout.js';
import { formRegion } from '../region.js';
import { translatorWorkerUrl } from './runtime.js';
import { resultsOf } from '../testing/batch-results.fixture.js';

/** @param {Worker} worker @param {number} [state] */
function lend(worker, state = 1){
    const place = { memory: new SharedArrayBuffer(24), count: 5, at: 0 };
    const loan = openWords(place);
    loan.store(3, state);
    const { port1, port2 } = new MessageChannel();
    const closed = new Promise(resolve=>port1.once('close', resolve));
    worker.postMessage({ type: 'translator-port', port: port2, place }, [port2]);
    return {
        loan, port: port1,
        async ready(){
            const answer = new Promise(resolve=>port1.once('message', resolve));
            port1.postMessage({ ready: true });
            assert.deepEqual(await answer, { ready: true });
        },
        done: ()=>port1.postMessage({ done: true }),
        async released(){
            await closed;
            while (loan.load(3) !== -1)
            {
                await new Promise(resolve=>setImmediate(resolve));
            }
            assert.equal(Atomics.load(loan.view, 5), 0, 'no Cellar wait still holds this place');
        },
    };
}

test('the worker releases just the dead borrower even with another port in use',
    { timeout: 10000 }, async()=>{
        const worker = new Worker(new URL(/** @type {string} */ (translatorWorkerUrl())));
        try
        {
            const old = lend(worker);
            const next = lend(worker);
            await Promise.all([old.ready(), next.ready()]);
            old.loan.store(3, 0);
            old.loan.wake(3);
            await old.released();
            await next.ready();
            next.done();
            await next.released();
        }
        finally
        {
            await worker.terminate();
        }
    });

test('a port revoked before transfer is released without serving any batch',
    { timeout: 10000 }, async()=>{
        const worker = new Worker(new URL(/** @type {string} */ (translatorWorkerUrl())));
        try
        {
            await lend(worker, 0).released();
        }
        finally
        {
            await worker.terminate();
        }
    });

test('a loan reports the last job in its own word and sends only the answer',
    { timeout: 10000 }, async()=>{
        const run = workspaceRun();
        assert.ok(run);
        const workspace = { memory: run.memory, at: run.place(WORKER_WORKSPACE_BYTES),
            bytes: WORKER_WORKSPACE_BYTES };
        const worker = new Worker(new URL(/** @type {string} */ (translatorWorkerUrl())));
        try
        {
            const { loan, port, done, released } = lend(worker);
            const setup = { layout: ownLayout({ ramSize: 4 << 20 }), options: {},
                features: { simd: true, tailCalls: true }, form: { maxBlocks: 128 } };
            port.postMessage({ ready: true, workspace, setup });
            const [ready] = await once(port, 'message');
            assert.ok(ready.indexed);
            const jobs = Array.from({ length: 12 }, (_, i)=>{
                const entry = 0x1000 + i;
                return { entry, entryTop: 0, hash: formRegion(()=>0xf4, entry).hash };
            });
            const words = batchWords(workspace);
            const record = writeRequest(words, { jobs, form: setup.form,
                pages: [[1, new Uint8Array(4096).fill(0xf4)]] });
            port.postMessage({ id: 1, record, options: {} });
            const [reply] = await once(port, 'message');
            assert.equal(reply.compiled, undefined, reply.message ?? 'no module is posted');
            assert.equal(loan.load(4), jobs.length);
            assert.equal(Atomics.load(ready.progress, 0), jobs.length);
            const batch = readAnswer(words, reply.record);
            assert.equal(resultsOf(batch).length, jobs.length);
            assert.ok(resultsOf(batch).every(result=>result.ok));
            assert.ok(WebAssembly.validate(/** @type {any} */ (batch.module)), 'its bytes are');
            done();
            await released();
        }
        finally
        {
            await worker.terminate();
            run.give(workspace.at);
        }
    });
