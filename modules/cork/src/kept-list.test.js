/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeptList, ListsByLength } from './kept-list.js';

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

test('a list cut short holds nothing past its end', ()=>{
    /** @type {KeptList<number>} */
    const list = new KeptList();
    [5, 6, 7].forEach(item=>list.push(item));
    list.cut(1);
    assert.deepEqual([list.length, list.items], [1, [5, undefined, undefined]]);
});

test('a list is given in an array of its length, one for each length', ()=>{
    /** @type {KeptList<number>} */
    const list = new KeptList();
    /** @type {ListsByLength<number>} */
    const lists = new ListsByLength();
    [5, 6, 7].forEach(item=>list.push(item));
    const three = lists.of(list);
    assert.deepEqual(three, [5, 6, 7]);
    list.cut(2);
    assert.deepEqual([lists.of(list), three], [[5, 6], [5, 6, 7]]);
    list.push(8);
    assert.equal(lists.of(list), three);
    assert.deepEqual(three, [5, 6, 8]);
});
