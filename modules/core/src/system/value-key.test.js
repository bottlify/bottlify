/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * value-key.js keys a table by a value as `JSON.stringify` did: two values
 * the same JSON are one key and hash the same, two values different JSON stay
 * two keys.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ValueMap, hashOf, sameValue } from './value-key.js';

/** Values that JSON writes alike or apart in each way it can. */
const VALUES = [
    null, undefined, true, false, 0, -0, 1, 1.5, -1.5, NaN, Infinity, -Infinity, '', '0', '1',
    'null', 'true', [], [null], [undefined], [0], [-0], ['0'], [1, 2], [2, 1], [[1], 2], [1, [2]],
    {}, { a: 1 }, { a: 1, b: undefined }, { a: 1, b: 2 }, { b: 2, a: 1 }, { a: [1] }, { a: '1' },
    { a: null }, { a: NaN }, { 0: 1 }, { a: { b: 1 } }, { a: { b: 1, c: 2 } }, { a: 1, f(){} },
    Object.freeze({ Filter: 0x15, BorderColor: Object.freeze([0, 0, 0, 1]), MinLOD: -0 }),
    Object.freeze({ Filter: 0x15, BorderColor: Object.freeze([0, 0, 0, 1]), MinLOD: 0 }),
    Object.freeze({ Filter: 0x15, BorderColor: Object.freeze([0, 0, 1, 0]), MinLOD: 0 }),
];

test('two values are the same exactly where their JSON is, and then hash the same', ()=>{
    for (const a of VALUES)
    {
        for (const b of VALUES)
        {
            const json = JSON.stringify(a) === JSON.stringify(b);
            assert.equal(sameValue(a, b), json,
                `${JSON.stringify(a)} against ${JSON.stringify(b)}`);
            if (json)
            {
                assert.equal(hashOf(a), hashOf(b));
            }
        }
    }
});

test('a table finds a value by its content, keeps different ones apart, and lets one go', ()=>{
    /** @type {ValueMap<string>} */
    const table = new ValueMap();
    table.set({ mag: 'linear', lod: [0, 32] }, 'first');
    table.set({ mag: 'linear', lod: [0, 31] }, 'second');
    assert.equal(table.size, 2);
    assert.equal(table.get({ mag: 'linear', lod: [0, 32] }), 'first');
    assert.equal(table.get({ mag: 'linear', lod: [0, 31], extra: undefined }), 'second');
    assert.equal(table.get({ lod: [0, 32], mag: 'linear' }), undefined);
    table.set({ mag: 'linear', lod: [-0, 32] }, 'again');
    assert.equal(table.size, 2);
    assert.equal(table.get({ mag: 'linear', lod: [0, 32] }), 'again');
    assert.equal(table.delete({ mag: 'linear', lod: [0, 32] }), true);
    assert.equal(table.delete({ mag: 'linear', lod: [0, 32] }), false);
    assert.equal(table.size, 1);
    assert.equal(table.get({ mag: 'linear', lod: [0, 32] }), undefined);
});

test('a BigInt, which JSON refuses, is refused as a key', ()=>{
    assert.throws(()=>hashOf({ a: 1n }), TypeError);
});
