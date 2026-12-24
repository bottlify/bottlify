/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Executors at work in one page of their process while a third thread holds it for a reader
 * and lets it go, or puts its frame out: no access is the program's fault, and what is stored
 * is there. Where the page changed between two looks at it, an access was answered a
 * violation, or, in the wasm interpreter, went to the null frame and was lost.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';
import { keptIn } from './kept-frame.fixture.js';

const RAM = 64 << 20;
const CODE = 0x50000;
const DATA = 0x1000000;
/** Each a hold and its end, or a frame put out: the old code failed within the first 100 000. */
const ROUNDS = 400_000;

// mov edi, DATA + 0x180; mov ecx, 2000; L: movdqa [edi], xmm0; dec ecx; jnz L; jmp to the first
const STORES = [0xbf, 0x80, 0x01, 0x00, 0x01, 0xb9, 0xd0, 0x07, 0, 0, 0x66, 0x0f, 0x7f, 0x07, 0x49,
    0x75, 0xf9, 0xeb, 0xed];
// xor esi, esi; mov ecx, -1; L: mov [DATA + 0x100], ecx; mov eax, [DATA + 0x100]; cmp eax, ecx;
// jne D; dec ecx; jmp L; D: mov esi, 1; hlt
const READS_BACK = [0x31, 0xf6, 0xb9, 0xff, 0xff, 0xff, 0xff, 0x89, 0x0d, 0, 1, 0, 1,
    0xa1, 0, 1, 0, 1, 0x39, 0xc8, 0x75, 0x03, 0x49, 0xeb, 0xee, 0xbe, 1, 0, 0, 0, 0xf4];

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

const PUT_OUT = 'put out and brought back';
for (const { name, change, tier, code, executors } of [
    ...Object.keys(changes).map(how=>({ name: how, change: changes[how], tier: 'wasm',
        code: STORES, executors: [1, 2] })),
    // One executor: the page is its own, so what it reads is what it stored.
    ...['wasm', 'JavaScript', 'translated'].map(how=>({ name: PUT_OUT, change: changes[PUT_OUT],
        tier: how, code: READS_BACK, executors: [1] }))])
{
    test(`${code === STORES ? 'stores into' : 'what is stored in'} a page ${name} meanwhile`
        + ` ${code === STORES ? 'are no fault of the program\'s' : 'is read back'}, ${tier}`,
    async()=>{
        await engine.loadInterpreter();
        const run = await createMemory({ memory: { hot: RAM, limit: 2 * RAM }, threads: 8 });
        const config = { space: 2 ** 31, memorySize: RAM, trapPort: 0x1234, entryVector: 0x7000,
            initialStack: 0x300000, executors: 3,
            cork: { hashSlots: 1 << 16, sliceMs: Infinity,
                ...tier === 'JavaScript' ? { wasmInterpreter: false }
                    : { wasmInterpreterAfter: 0 } } };
        const kept = new SharedArrayBuffer(0x10000);
        const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run,
            pageFile: keptIn(kept) });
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
            host.writePhysical(CODE, Uint8Array.from(code));
            host.frames()?.pin(CODE, 0x10000);
            for (const executor of executors)
            {
                const worker = new Worker(new URL('./page-races.fixture.js', import.meta.url));
                workers.push(worker);
                const ready = heard(worker);
                await run.attach(worker, { extra: { stop, kept, tier, code: CODE,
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
            for (const { fault, slices, differs } of await ends)
            {
                assert.equal(fault, null);
                assert.equal(differs, false, 'what it stored was there');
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
