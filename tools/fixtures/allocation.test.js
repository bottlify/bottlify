/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { allocationPerAwait, allocationPerCall, bytesPerAwait, bytesPerCall }
    from './allocation.mjs';

const SIZE = 3 << 20;
/** What a figure shows of it at least: a call in some hundreds reads a sweep's end as well. */
const SEEN = SIZE * 0.98;

// The sampler sees a typed array's header, never its backing store: a call
// that makes and drops 3 MiB has to show 3 MiB, or the garbage tests hold
// pass on the garbage they are there to catch.
test('a buffer made and dropped each call counts its backing store', async()=>{
    let last = null;
    const made = await allocationPerCall(()=>{ last = new Uint8Array(SIZE); }, { calls: 200 });
    assert.ok(made.buffers >= SEEN, `buffers ${made.buffers} a call`);
    assert.ok(made.heap < 4096, `heap ${made.heap} a call`);
    assert.ok(await bytesPerCall(()=>{ last = new Uint8Array(SIZE); }, { calls: 200 }) >= SEEN);
    assert.ok(last);
});

test('a buffer reused each call counts nothing', async()=>{
    const kept = new Uint8Array(SIZE);
    const reused = await allocationPerCall(()=>{ kept.fill(1, 0, 64); }, { calls: 200 });
    assert.ok(reused.buffers < 64, `buffers ${reused.buffers} a call`);
    assert.ok(reused.heap < 64, `heap ${reused.heap} a call`);
    assert.ok(await bytesPerCall(()=>{ kept.fill(2, 0, 64); }, { calls: 200 }) < 64);
});

test('an object made each call counts its own bytes, each time', async()=>{
    /** @type {number[][]} */
    const kept = [];
    const make = ()=>{ kept[0] = [1.5, 2.5, 3.5, 4.5]; };
    const first = await allocationPerCall(make, { calls: 100000 });
    const second = await allocationPerCall(make, { calls: 100000 });
    // The array 32 bytes, its store 16 and four doubles.
    assert.ok(first.heap >= 72 && first.heap < 100, `${first.heap} a call`);
    assert.ok(Math.abs(first.heap - second.heap) < 20, `${first.heap} and ${second.heap}`);
});

test('a promise counts its own bytes, not what a test runner\'s hooks keep of it', async()=>{
    const settled = Promise.resolve();
    const nothing = ()=>{};
    const { heap } = await allocationPerAwait(()=>settled.then(nothing));
    assert.ok(heap > 40 && heap < 130, `${heap} a promise`);
});

test('an awaited call counts the buffers it makes', async()=>{
    let last = null;
    const made = await allocationPerAwait(async()=>{ last = new ArrayBuffer(SIZE); },
        { calls: 100 });
    assert.ok(made.buffers >= SEEN, `buffers ${made.buffers} a call`);
    assert.ok(await bytesPerAwait(async()=>{ last = new ArrayBuffer(SIZE); }, { calls: 100 })
        >= SEEN);
    assert.ok(last);
});
