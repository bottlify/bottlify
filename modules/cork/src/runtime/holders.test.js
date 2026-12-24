/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHolders } from './holders.js';

test('a table of holders answers as a Map of Sets would, whatever is done to it', ()=>{
    let seed = 7;
    const next = (/** @type {number} */ below)=>{
        seed = Math.imul(seed, 1103515245) + 12345 >>> 0;
        return (seed >>> 8) % below;
    };
    const records = Array.from({ length: 5 }, (_, id)=>({ id }));
    const holders = createHolders();
    /** @type {Map<number, Set<{ id: number }>>} */
    const plain = new Map();
    const reached = [0, 0, 0, 0];
    for (let step = 0; step < 20000; step++)
    {
        const key = next(6) * 16;
        const record = records[next(records.length)];
        const held = plain.get(key) ?? new Set();
        if (next(2) === 0)
        {
            assert.equal(holders.add(key, record), held.size === 0, 'the first of its key');
            plain.set(key, held.add(record));
        }
        else
        {
            const last = held.delete(record) && held.size === 0;
            assert.equal(holders.delete(key, record), last, 'the last of its key');
            if (held.size === 0)
            {
                plain.delete(key);
            }
        }
        assert.equal(holders.has(key), plain.has(key));
        assert.deepEqual(new Set(holders.of(key)), plain.get(key) ?? new Set());
        assert.equal(holders.size(), plain.size);
        reached[Math.min(held.size, 3)]++;
    }
    assert.ok(reached.every(times=>times > 100), `none, one, two and more: ${reached}`);
});
