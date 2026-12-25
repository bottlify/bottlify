/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An access of the program waits for a page while every page is lent to another thread, which has
 * not heard of the lends: the waiting thread tells it, and lets go of what it has read, as both are
 * that thread's to do and it is asleep.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../cork/src/index.js';
import { createCorkHost, loadHostEngine } from '../cpu/internal/cork-host.js';
import { testAccount, testPageFile } from '../cpu/testing.fixture.js';
import { createPageHolds } from './internal/page-holds.js';

const RAM = 64 << 20;
const F = 0x10000;
const AWAY = 0x1000000;
const LENT = 0x2000000;

/** The program's thread with every page of the bottle lent, none sent; a reader beside it. */
const everyPageLent = async()=>{
    const run = await createMemory({ memory: { hot: RAM, limit: 2 * RAM }, threads: 4 });
    /** @type {any} */
    const config = { memorySize: RAM, trapPort: 0x1234, entryVector: 0x7000, space: 2 ** 31,
        initialStack: 0x300000 };
    await loadHostEngine({ ...config, engine, run });
    const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run,
        pageFile: testPageFile() });
    const shared = new SharedArrayBuffer(12);
    const words = new Int32Array(shared);
    const worker = new Worker(new URL('./room-for-lent.fixture.js', import.meta.url),
        { workerData: shared });
    await new Promise((resolve, reject)=>worker.once('message', resolve).once('error', reject));
    const holds = createPageHolds({ close: (at, length)=>host.holdPages(at, length, true),
        open: (at, length)=>void host.holdPages(at, length, false),
        lost: detail=>assert.fail(detail) });
    host.onRoomWait(()=>holds.readsOut());
    let lends = 0;
    /** @param {number} lend */
    const unread = lend=>Atomics.load(words, 1) <= lend;
    /** @type {import('./internal/page-holds.js').PageReader} */
    const reader = {
        reads(address){
            const lend = (address - LENT) / F;
            return lend >= 0 && lend < lends && unread(lend) ? lend : -1;
        },
        kindOf: ()=>'other',
        claim: ()=>assert.fail('nothing is written'),
        readsInPlace: unread,
        closed: ()=>false,
        send(){
            Atomics.store(words, 0, lends);
            Atomics.notify(words, 0);
        },
    };
    host.back(AWAY, AWAY + F);
    host.writePhysical(AWAY, Uint8Array.of(7));
    host.frames().evictNow(AWAY, F);
    host.frames().settle();
    for (let at = LENT; host.back(at, at + F); at += F)
    {
        const hold = /** @type {any} */ (holds.hold(at, F, reader));
        if (hold === null)
        {
            break;
        }
        hold.lend = lends++;
    }
    return { host, lends, words, async close(){
        await worker.terminate();
        run.close();
    } };
};

test('a read of a frame on the disk ends though every page is lent to a thread not told of it',
    { timeout: 30_000 }, async()=>{
        const { host, lends, words, close } = await everyPageLent();
        try
        {
            assert.ok(lends > 500, `${lends} frames lent`);
            assert.equal(Atomics.load(words, 0), 0, 'the reader has heard of none');
            assert.equal(host.readPhysical(AWAY, 1)[0], 7);
            assert.equal(Atomics.load(words, 0), lends, 'told of all of them');
            assert.ok(Atomics.load(words, 1) < lends, 'and not waited for to read them all');
        }
        finally
        {
            await close();
        }
    });
