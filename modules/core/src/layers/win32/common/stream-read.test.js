/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from './guest.fixture.js';
import { readToEnd } from './stream-read.js';

/**
 * A guest whose bytes may not be taken out to the host, a bump heap over it,
 * and a stream of `data` that writes into guest memory as a program's Read does.
 *
 * @param {Uint8Array} data @param {(want: number) => number} [give]  how many a read gives
 */
function setup(data, give = want=>want){
    const guest = guestOver(new Uint8Array(1 << 20));
    for (const name of /** @type {const} */ (['snapshot', 'readBytes']))
    {
        /** @type {any} */ (guest)[name] = ()=>assert.fail(`${name}: the stream taken out`);
    }
    let next = 0x1000;
    /** @type {number[]} */
    const freed = [];
    const heap = {
        allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += bytes + 16;
            return at;
        },
        free: (/** @type {number} */ at)=>void freed.push(at),
        guest,
    };
    let given = 0;
    /** @param {number} at @param {number} want */
    const read = (at, want)=>{
        const count = Math.min(give(want), data.length - given);
        guest.setBytes(at, data.subarray(given, given + count));
        given += count;
        return count;
    };
    return { guest, heap, read, freed };
}

test('a stream read to its end lands in one guest block, nothing joined on the host', ()=>{
    const data = Uint8Array.from({ length: 10_000 }, (_, i)=>i * 7);
    const { guest, heap, read, freed } = setup(data, want=>Math.min(want, 777));
    const block = /** @type {{ at: number, length: number }} */ (readToEnd(heap, read,
        { chunk: 1024 }));
    assert.equal(block.length, data.length);
    assert.deepEqual(guest.view(block.at, block.length), data);
    assert.ok(freed.length > 0, 'grown, the smaller blocks freed');
    assert.ok(!freed.includes(block.at));
});

test('a short read ends a stream that promises one at its end; a failure frees the block', async()=>{
    const data = Uint8Array.from({ length: 300 }, (_, i)=>i);
    const short = setup(data);
    const block = /** @type {{ at: number, length: number }} */ (readToEnd(short.heap,
        short.read, { chunk: 256, shortEnds: true }));
    assert.equal(block.length, 300);
    const failing = setup(data);
    assert.equal(await readToEnd(failing.heap, async()=>-1, { chunk: 256 }), null);
    assert.equal(failing.freed.length, 1);
    const known = setup(data);
    const exact = /** @type {{ at: number, length: number }} */ (readToEnd(known.heap,
        known.read, { chunk: 64, size: 200 }));
    assert.deepEqual(known.guest.view(exact.at, exact.length), data.subarray(0, 200));
    assert.equal(known.freed.length, 0, 'a known size is one block');
});
