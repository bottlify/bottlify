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

test('views of a run\'s memory made before and after it grew copy within it', async()=>{
    const run = await createMemory({ memory: { hot: 32 << 20, reserve: 64 << 20 } });
    const from = run.place(1 << 16);
    const to = run.place(1 << 16);
    const source = new Uint8Array(run.memory.buffer, from, 1 << 16);
    const length = run.memory.buffer.byteLength;
    run.place(48 << 20, { reaching: true });
    assert.ok(run.memory.buffer.byteLength > length, 'the memory grew');
    // Made after the grow, as a cache's room is: another buffer than the ring's view's.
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

test('whole words go from one memory to another with no view made, and what is not by one', ()=>{
    const source = new Uint8Array(new SharedArrayBuffer(1 << 20));
    source.forEach((_, k)=>{
        source[k] = k * 31 + (k >> 8);
    });
    const into = new Uint8Array(new ArrayBuffer(1 << 20)).subarray(4096);
    /** @type {[number, number, number][]}  at, from, size: by words, past them, and by less */
    const parts = [[0, 0, 68], [8, 1000, 16384], [64, 400, 16388], [1, 401, 400], [4, 6, 400],
        [12, 40, 402]];
    for (const [at, from, size] of parts)
    {
        const { subarray } = Uint8Array.prototype;
        let views = 0;
        source.subarray = /** @type {any} */ ((/** @type {number} */ a, /** @type {number} */ b)=>{
            views++;
            return subarray.call(source, a, b);
        });
        into.fill(0);
        putBytes(into, at, source, from, size);
        assert.equal(views, Number((at | from | size) % 4 !== 0 || size > 16384), `${size} bytes`);
        for (let k = -4; k < size + 4; k++)
        {
            assert.equal(into[at + k] ?? 0, k >= 0 && k < size ? source[from + k] : 0);
        }
    }
});
