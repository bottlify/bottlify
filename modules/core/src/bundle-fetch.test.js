/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blobFetcher, placesLength, pour, rangeFetcher } from './bundle-fetch.js';

/** A stream of these chunks. @param {number[][]} chunks */
const streamOf = chunks=>new ReadableStream({ start(controller){
    for (const chunk of chunks)
    {
        controller.enqueue(Uint8Array.from(chunk));
    }
    controller.close();
} });

test('a stream is poured into its places across chunk edges, a count passed over', async()=>{
    const first = new Uint8Array(3);
    const second = new Uint8Array(4);
    // 0..9 in chunks of 2, 5 and 3: the first place ends inside a chunk, the
    // skipped two bytes straddle a chunk's edge, the empty place is no place.
    await pour(streamOf([[0, 1], [2, 3, 4, 5, 6], [7, 8, 9]]),
        [first, new Uint8Array(0), 2, second, 1]);
    assert.deepEqual([...first], [0, 1, 2]);
    assert.deepEqual([...second], [5, 6, 7, 8]);
    assert.equal(placesLength([first, 2, second]), 9);
});

test('a stream short or long of its places is a failure that says which', async()=>{
    await assert.rejects(pour(streamOf([[1, 2]]), [new Uint8Array(3)]), /short read: 2 of 3/);
    await assert.rejects(pour(streamOf([[1, 2], [3, 4]]), [new Uint8Array(2), 1]),
        /long read: more than the 3 bytes/);
    await assert.rejects(pour(streamOf([[1]]), [2, new Uint8Array(1)]), /short read: 1 of 3/);
});

test('a range by HTTP is poured as its body arrives, and only a 206 is taken', async t=>{
    const original = globalThis.fetch;
    t.after(()=>{
        globalThis.fetch = original;
    });
    /** @type {string[]} */
    const asked = [];
    let status = 206;
    globalThis.fetch = async(/** @type {any} */ url, /** @type {any} */ init)=>{
        asked.push(init.headers.Range);
        return new Response(streamOf([[10, 11], [12]]), { status });
    };
    const into = new Uint8Array(2);
    await rangeFetcher('https://example.invalid/b.btl')(100, [1, into]);
    assert.deepEqual(asked, ['bytes=100-102']);
    assert.deepEqual([...into], [11, 12]);
    status = 200;
    await assert.rejects(rangeFetcher('https://example.invalid/b.btl')(0, [new Uint8Array(3)]),
        /answered 200, not 206/);
});

test('a range of a file the page holds is streamed into its places', async()=>{
    const file = new Blob([Uint8Array.from({ length: 64 }, (_, at)=>at)]);
    const into = new Uint8Array(3);
    await blobFetcher(file)(10, [into, 4]);
    assert.deepEqual([...into], [10, 11, 12]);
    await assert.rejects(blobFetcher(file)(60, [new Uint8Array(8)]), /past the bundle's end/);
});
