/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LongList } from './long-list.js';

test('a long list answers by number as an array does, with rows left out', ()=>{
    /** @type {LongList<number>} */
    const list = new LongList();
    /** @type {number[]} */
    const array = [];
    for (const at of [0, 5, 255, 256, 257, 4000, 1023, 1024, 5])
    {
        list.put(at, at * 7);
        array[at] = at * 7;
    }
    for (let at = 0; at < 4100; at++)
    {
        assert.equal(list.get(at), array[at], `at ${at}`);
    }
    assert.equal(list.length, array.length);
    assert.deepEqual([28000, 1799, 3].map(value=>list.indexOf(value)),
        [28000, 1799, 3].map(value=>array.indexOf(value)));
    list.put(5, undefined);
    assert.equal(list.get(5), undefined);
});
