/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MessageChannel, Worker } from 'node:worker_threads';
import { openWords } from '@bottlify/cellar';
import { translatorWorkerUrl } from './runtime.js';

/** @param {Worker} worker @param {number} [state] */
function lend(worker, state = 1){
    const place = { memory: new SharedArrayBuffer(20), count: 4, at: 0 };
    const loan = openWords(place);
    loan.store(3, state);
    const { port1, port2 } = new MessageChannel();
    const closed = new Promise(resolve=>port1.once('close', resolve));
    worker.postMessage({ type: 'translator-port', port: port2, place }, [port2]);
    return {
        loan,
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
            assert.equal(Atomics.load(loan.view, 4), 0, 'no Cellar wait still holds this place');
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
