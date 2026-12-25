/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A store into a page another thread reads waits for that reader with the space's frames free to
 * go: the reader may be waiting for room that only a frame put out gives, and a frame goes once
 * every thread is out of its section. In it, each waited for the other until one gave up.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost, loadHostEngine } from './cork-host.js';

const RAM = 64 << 20;
const CODE = 0x50000;
const DATA = 0x1000000;
const OTHER = 0x1010000;

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const tier of ['wasm', 'JavaScript'])
    {
        test(`a store waits for a reader that waits for a frame to go out, ${tier}, ${bits} bits`,
            async()=>{
                const run = await createMemory({ memory: { hot: RAM, limit: 2 * RAM },
                    threads: 8 });
                /** @type {any} */
                const config = { memorySize: RAM, trapPort: 0x1234, entryVector: 0x7000,
                    ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 },
                    initialStack: 0x300000, executors: 2,
                    cork: { hashSlots: 1 << 16, sliceMs: Infinity,
                        ...tier === 'JavaScript' ? { wasmInterpreter: false }
                            : { wasmInterpreterAfter: 0 } } };
                await loadHostEngine({ ...config, engine, run });
                const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run,
                    pageFile: { evict: ()=>true, restore: ()=>true, drop: ()=>true } });
                const shared = new SharedArrayBuffer(8);
                const word = new Int32Array(shared);
                const worker = new Worker(new URL('./held-for-room.fixture.js', import.meta.url));
                /** @returns {Promise<any>} */
                const heard = ()=>new Promise((resolve, reject)=>{
                    worker.once('message', resolve);
                    worker.once('error', reject);
                });
                try
                {
                    for (const from of [CODE, DATA, OTHER, 0x2f0000])
                    {
                        host.back(from, from + 0x10000);
                    }
                    host.writePhysical(OTHER, Uint8Array.of(1));
                    // mov edi, DATA; mov dword [edi], 0x1234; hlt
                    host.writePhysical(CODE, Uint8Array.of(0xbf, 0, 0, 0, 1,
                        0xc7, 0x07, 0x34, 0x12, 0, 0, 0xf4));
                    const ready = heard();
                    await run.attach(worker, { extra: { other: OTHER, shared,
                        engineUrl: new URL('../../../../../cork/src/index.js', import.meta.url)
                            .href,
                        config: { ...config, executor: 1, ...host.makeRoomFor(1) } } });
                    assert.equal(await ready, 'ready');
                    const end = heard();
                    assert.equal(host.holdPages(DATA / 4096, 1, true), true);
                    let waited = 0;
                    host.onHeldPage(()=>{
                        waited++;
                        Atomics.store(word, 0, 1);
                        Atomics.notify(word, 0);
                        Atomics.wait(word, 0, 1, 20_000);
                        host.holdPages(DATA / 4096, 1, false);
                        return true;
                    });
                    host.writeReg32('eip', CODE);
                    while (!host.halted() && host.fault() === null)
                    {
                        host.runSlice(100);
                    }
                    assert.deepEqual(await end, { written: true }, 'the frame went meanwhile');
                    assert.equal(waited, 1);
                    assert.equal(host.fault(), null);
                    assert.deepEqual([...host.readPhysical(DATA, 2)], [0x34, 0x12],
                        'and the store was made');
                }
                finally
                {
                    await worker.terminate();
                    run.close();
                }
            });
    }
}
