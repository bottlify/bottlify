/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { random } from '../testing/seeded-pieces.js';
import { RowList } from './row-list.js';

test('a list of rows answers as an array does, whatever row is put first', ()=>{
    const next = random(5);
    const list = new RowList(-1);
    /** @type {number[]} */
    const plain = [];
    for (let i = 0; i < 4000; i++)
    {
        const row = Math.floor(next() * next() * 3000);
        list.set(row, i);
        plain[row] = i;
        const asked = Math.floor(next() * 4000);
        assert.equal(list.get(asked), plain[asked] ?? -1);
        assert.equal(list.length, plain.length);
    }
    list.clear();
    assert.deepEqual([list.length, list.get(0)], [0, -1]);
    list.set(1, 7);
    assert.deepEqual([list.length, list.get(0), list.get(1)], [2, -1, 7]);
});

test('a list of rows copies nothing as it grows', async()=>{
    const ROWS = 4096;
    const of = {};
    const made = await bytesPerCall(()=>{
        const list = new RowList(/** @type {object | null} */ (null));
        for (let row = 0; row < ROWS; row++)
        {
            list.set(row, of);
        }
    }, { calls: 200 });
    // A reference a row, eight bytes; pushed to an array, some thirty.
    assert.ok(made / ROWS < 12, `${(made / ROWS).toFixed(1)} bytes a row`);
});
