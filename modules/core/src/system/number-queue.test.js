/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { NumberQueue } from './number-queue.js';

test('numbers come and go as in a Set, in the order they came, past 32 bits too', ()=>{
    for (let seed = 1; seed <= 40; seed++)
    {
        let state = seed * 7919;
        const below = (/** @type {number} */ n)=>{
            state = Math.imul(state, 1664525) + 1013904223 >>> 0;
            return Math.floor(state / 2 ** 32 * n);
        };
        const queue = new NumberQueue();
        /** @type {Set<number>} */
        const model = new Set();
        const span = [20, 300, 5000][seed % 3];
        for (let step = 0; step < 3000; step++)
        {
            const value = below(span) * 0x10000 + (seed % 2) * 2 ** 40 * below(3);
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
                const first = model.values().next().value ?? NaN;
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
        assert.ok(Number.isNaN(queue.shift()));
    }
});

test('numbers that come and go make nothing', async()=>{
    const queue = new NumberQueue();
    for (let k = 0; k < 40; k++)
    {
        queue.add(k * 0x100);
    }
    // Of 1,024 frames, so that no number here is a box of its own.
    let next = 40;
    const frame = (/** @type {number} */ k)=>(k & 1023) * 0x100;
    const bytes = await bytesPerCall(()=>{
        queue.add(frame(next++));
        queue.delete(frame(next - 20));
        queue.shift();
        queue.add(frame(next - 20));
    });
    assert.ok(bytes < 4, `${bytes} bytes`);
});
