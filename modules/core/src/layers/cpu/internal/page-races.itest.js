/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Two executors storing into one page of their process while a third thread holds it for a
 * reader and lets it go, or puts its frame out: no store is the program's fault. Each was
 * answered an access violation where the page changed between two looks at it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const RAM = 64 << 20;
const CODE = 0x50000;
const DATA = 0x1000000;
/** Each a hold and its end, or a frame put out: the old code failed within the first 100 000. */
const ROUNDS = 400_000;

/** @type {Record<string, (host: any) => void>} */
const changes = {
    'held and let go of': host=>{
        host.holdPages(DATA, 4096, true);
        host.holdPages(DATA, 4096, false);
    },
    'put out and brought back': host=>{
        host.frames().evictNow(DATA, 0x10000);
        host.frames().settle();
    },
};

for (const [name, change] of Object.entries(changes))
{
    test(`stores into a page ${name} meanwhile are no fault of the program's`, async()=>{
        await engine.loadInterpreter();
        const run = await createMemory({ memory: { hot: RAM, limit: 2 * RAM }, threads: 8 });
        const config = { space: 2 ** 31, memorySize: RAM, trapPort: 0x1234, entryVector: 0x7000,
            initialStack: 0x300000, executors: 3,
            cork: { hashSlots: 1 << 16, sliceMs: Infinity } };
        const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run,
            pageFile: { evict: ()=>true, restore: ()=>true, drop: ()=>true } });
        const stop = new SharedArrayBuffer(4);
        /** @type {Worker[]} */
        const workers = [];
        /** @param {Worker} worker @returns {Promise<any>} */
        const heard = worker=>new Promise((resolve, reject)=>{
            worker.once('message', resolve);
            worker.once('error', reject);
        });
        try
        {
            host.back(CODE, CODE + 0x10000);
            host.back(DATA, DATA + 0x10000);
            // Another page of the frame closed: every access to the frame is a tested one.
            host.pageAccess(DATA + 0x8000, 4096, false);
            // mov edi, DATA + 0x180; mov ecx, 2000; L: movdqa [edi], xmm0; dec ecx; jnz L;
            // jmp to the first
            host.writePhysical(CODE, Uint8Array.of(0xbf, 0x80, 0x01, 0x00, 0x01, 0xb9, 0xd0, 0x07,
                0, 0, 0x66, 0x0f, 0x7f, 0x07, 0x49, 0x75, 0xf9, 0xeb, 0xed));
            host.frames()?.pin(CODE, 0x10000);
            for (const executor of [1, 2])
            {
                const worker = new Worker(new URL('./page-races.fixture.js', import.meta.url));
                workers.push(worker);
                const ready = heard(worker);
                await run.attach(worker, { extra: { stop, code: CODE,
                    engineUrl: new URL('../../../../../cork/src/index.js', import.meta.url).href,
                    config: { ...config, executor, slotAt: host.slotAt() } } });
                assert.equal(await ready, 'ready');
            }
            const ends = Promise.all(workers.map(heard));
            for (let k = 0; k < ROUNDS; k++)
            {
                change(host);
            }
            Atomics.store(new Int32Array(stop), 0, 1);
            for (const { fault, slices } of await ends)
            {
                assert.equal(fault, null);
                assert.ok(slices > 0, 'it ran');
            }
        }
        finally
        {
            await Promise.all(workers.map(worker=>worker.terminate()));
            run.close();
        }
    });
}
