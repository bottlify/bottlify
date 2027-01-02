/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectList } from './object-list.js';

test('a list gives back what it was given, keeps its room and holds nothing it gave', ()=>{
    const list = new ObjectList();
    for (let round = 0; round < 3; round++)
    {
        ['a', 'b', 'c', 'd'].forEach(one=>list.push(one));
        assert.equal(list.take(1), 'b');
        assert.deepEqual(list.items.slice(0, list.count), ['a', 'd', 'c']);
        assert.deepEqual([list.pop(), list.pop(), list.pop(), list.count], ['c', 'd', 'a', 0]);
        assert.deepEqual(list.items, [null, null, null, null]);
    }
});
