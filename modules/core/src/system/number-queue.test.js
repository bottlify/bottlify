/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { NumberQueue } from './number-queue.js';

test('numbers come and go as in a Set, in the order they came', ()=>{
    for (let seed = 1; seed <= 40; seed++)
    {
        let state = seed * 7919;
        const below = (/** @type {number} */ n)=>{
            state = Math.imul(state, 1664525) + 1013904223 >>> 0;
            return Math.floor(state / 2 ** 32 * n);
        };
        const queue = new NumberQueue(undefined);
        /** @type {Set<number>} */
        const model = new Set();
        const span = [20, 300, 5000][seed % 3];
        for (let step = 0; step < 3000; step++)
        {
            // Up to the last frame of 47 bits of addresses.
            const value = seed % 2 ? 1 + below(span) : 2 ** 31 - 1 - below(span);
            const roll = below(10);
            if (roll < 5)
            {
                queue.add(value);
                model.add(value);
            }
            else if (roll < 9)
            {
                assert.equal(queue.delete(value), model.delete(value));
            }
            else
            {
                const first = model.values().next().value ?? 0;
                model.delete(first);
                assert.equal(queue.shift(), first);
            }
            assert.equal(queue.size, model.size, `seed ${seed}, step ${step}`);
        }
        const left = [];
        while (queue.size > 0)
        {
            left.push(queue.shift());
        }
        assert.deepEqual(left, [...model]);
        assert.equal(queue.shift(), 0);
    }
});

test('numbers that come and go make nothing', async()=>{
    const queue = new NumberQueue(undefined);
    for (let k = 0; k < 40; k++)
    {
        queue.add(1 + k);
    }
    let next = 40;
    const frame = (/** @type {number} */ k)=>1 + (k & 1023);
    const bytes = await bytesPerCall(()=>{
        queue.add(frame(next++));
        queue.delete(frame(next - 20));
        queue.shift();
        queue.add(frame(next - 20));
    });
    assert.ok(bytes < 4, `${bytes} bytes`);
});

test('a number the run has no room for is not kept, nor waited for', ()=>{
    /** @type {any[]} */
    const asked = [];
    const run = /** @type {any} */ ({ place: (/** @type {number} */ bytes, /** @type {any} */ how)=>{
        asked.push(how);
        return -1;
    } });
    const queue = new NumberQueue(run);
    assert.equal(queue.add(5), false);
    assert.equal(queue.size, 0);
    assert.equal(queue.shift(), 0);
    assert.deepEqual(asked.map(({ wait })=>wait), [false]);
});

test('how many came after a number, those gone since too, and the moment it came with', ()=>{
    const queue = new NumberQueue(undefined);
    queue.add(7, 100);
    queue.add(8, 110);
    queue.add(9);
    queue.add(7, 500);
    assert.deepEqual([7, 8, 9, 10].map(one=>queue.addedAfter(one)), [2, 1, 0, -1]);
    queue.delete(8);
    assert.deepEqual([queue.addedAfter(7), queue.momentOf(7), queue.momentOf(9)], [2, 100, 0]);
    queue.delete(7);
    queue.add(7, 900);
    assert.deepEqual([queue.addedAfter(7), queue.addedAfter(9), queue.momentOf(7)], [0, 1, 900]);
});
