/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { copyFigures, putBytes } from './byte-source.js';

/** The copies `putBytes` made while `body` ran, each way. @param {() => void} body */
const copiesIn = body=>{
    const before = copyFigures();
    body();
    const after = copyFigures();
    return { within: after.within - before.within, viewed: after.viewed - before.viewed };
};

test('a run\'s memory opted in copies within one buffer across its growth', async()=>{
    const run = await createMemory({ memory: { hot: 32 << 20, reserve: 64 << 20 } });
    run.bytes();
    const from = run.place(1 << 16);
    const to = run.place(1 << 16);
    const source = new Uint8Array(run.memory.buffer, from, 1 << 16);
    const length = run.memory.buffer.byteLength;
    run.place(48 << 20, { reaching: true });
    assert.ok(run.memory.buffer.byteLength > length, 'the memory grew');
    // Made after the grow, as a cache's room is: one buffer with the ring's view before it.
    const into = new Uint8Array(run.memory.buffer, to, 1 << 16);
    source.set(Uint8Array.from({ length: 4096 }, (_, i)=>i * 7));
    const copies = copiesIn(()=>putBytes(into, 100, source, 3, 4000));
    assert.deepEqual(copies, { within: 1, viewed: 0 });
    assert.deepEqual(into.subarray(100, 4100), source.subarray(3, 4003));
});

test('two buffers copy through a view, and a short part byte by byte', ()=>{
    const source = Uint8Array.from({ length: 4096 }, (_, i)=>i * 5);
    const into = new Uint8Array(new SharedArrayBuffer(8192));
    assert.deepEqual(copiesIn(()=>putBytes(into, 9, source, 1, 3000)),
        { within: 0, viewed: 1 });
    assert.deepEqual(into.subarray(9, 3009), source.subarray(1, 3001));
    assert.deepEqual(copiesIn(()=>putBytes(into, 0, source, 1, 64)), { within: 0, viewed: 0 });
    assert.deepEqual(into.subarray(0, 64), source.subarray(1, 65));
});
