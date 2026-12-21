/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { placeWords } from '../../../system/placed-words.js';
import { testRun } from '../testing.fixture.js';
import { UNBROKEN_WORDS, unbrokenTable } from './unbroken.js';

test('executor membership agrees with a linear scan through unordered insertions', ()=>{
    const writer = unbrokenTable(placeWords(testRun, UNBROKEN_WORDS));
    const reader = unbrokenTable(writer.placed);
    let seed = 0x71a98;
    const next = ()=>(seed = Math.imul(seed, 1664525) + 1013904223 >>> 0);
    /** @type {number[][]} */
    const spans = [];
    const capacity = (UNBROKEN_WORDS - 1) / 2;
    for (let i = 0; i < capacity; i++)
    {
        const start = (next() & 0x8000ffff) >>> 0;
        const length = 1 + (next() >>> 26);
        assert.ok(writer.add(start, length));
        spans.push([start, start + length]);
        assert.equal(reader.size(), spans.length);
        for (const address of [start - 1, start, start + length - 1, start + length,
            next() & 0x8000ffff])
        {
            const eip = address >>> 0;
            assert.equal(reader.inside(address), spans.some(([lo, end])=>lo <= eip && eip < end),
                `after ${i + 1} writes at ${eip}`);
        }
    }
    assert.equal(writer.add(0x401000, 32), false);
    assert.equal(reader.inside(0x401000), false);
    assert.equal(reader.size(), capacity);
});
