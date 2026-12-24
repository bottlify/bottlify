/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The rooms of the run's memory a runtime takes, on a thread that still has the shorter buffer
 * it saw before another thread grew the memory (Cellar's `reaches`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { batchWords } from './batch-record.js';
import { createBatchRooms } from './batch-rooms.js';
import { PAGE_WORDS, createPagedWords } from './paged-words.js';

/** The run, its memory's buffer a word long until it is asked again by growing it. */
async function staleRun(){
    const run = await createMemory({ memory: { hot: 64 << 20 } });
    /** @type {SharedArrayBuffer | null} */
    let short = new SharedArrayBuffer(8);
    const memory = new Proxy(run.memory, { get(target, key){
        if (key === 'grow')
        {
            short = null;
        }
        const value = key === 'buffer' && short ? short : Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
    } });
    return /** @type {any} */ (new Proxy(run, { get: (target, key)=>
        (key === 'memory' ? memory : Reflect.get(target, key, target)) }));
}

test('a batch\'s words are seen whole', async()=>{
    const run = await staleRun();
    const at = run.place(4096);
    assert.equal(batchWords({ memory: run.memory, at, bytes: 4096 })?.length, 512);
});

test('a table\'s pages are the run\'s', async()=>{
    const table = createPagedWords(await staleRun());
    table.reach(3 * PAGE_WORDS);
    assert.deepEqual(table.bytes(), { own: 0, shared: 3 * PAGE_WORDS * 4 });
    table.release();
});

test('a batch\'s rooms are the run\'s', async()=>{
    const rooms = createBatchRooms(await staleRun(), ()=>{});
    const { buffer, byteLength } = rooms.here(100_000);
    assert.ok(buffer instanceof SharedArrayBuffer && byteLength >= 100_000);
});
