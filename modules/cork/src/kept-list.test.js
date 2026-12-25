/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeptList } from './kept-list.js';

test('a list emptied holds nothing of what it held, and is filled in the same places', ()=>{
    /** @type {KeptList<object>} */
    const list = new KeptList();
    const { items } = list;
    const [a, b, c] = [{}, {}, {}];
    assert.deepEqual([list.push(a), list.push(b), list.length], [0, 1, 2]);
    list.clear();
    assert.equal(list.length, 0);
    assert.ok(items.every(item=>item === undefined), 'kept alive past its region');
    list.push(c);
    assert.equal(list.items, items);
    assert.equal(items[0], c);
});
