/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeptList, ListsByLength, Records } from './kept-list.js';

test('lists of a length are apart while they are lent, and the same ones after', ()=>{
    /** @type {ListsByLength<object>} */
    const lists = new ListsByLength();
    const two = lists.take(2), other = lists.take(2), none = lists.take(0), three = lists.take(3);
    assert.deepEqual([two, other, none, three].map(list=>list.length), [2, 2, 0, 3]);
    assert.notEqual(two, other);
    two[0] = other[1] = three[2] = {};
    lists.clear();
    for (const list of [two, other, three])
    {
        assert.ok(list.every(one=>one === undefined), 'what it held is let go of');
    }
    assert.deepEqual(new Set([lists.take(2), lists.take(2)]), new Set([two, other]));
    assert.equal(lists.take(3), three);
    const third = lists.take(2);
    assert.ok(third !== two && third !== other);
});

test('a kept list and records are taken again in the order they were', ()=>{
    /** @type {KeptList<object | undefined>} */
    const list = new KeptList();
    const one = {};
    assert.deepEqual([list.push(one), list.push(one)], [0, 1]);
    const { items } = list;
    list.clear();
    assert.equal(list.length, 0);
    assert.deepEqual([...items], [undefined, undefined]);
    assert.equal(list.items, items);
    let made = 0;
    const records = new Records(()=>({ at: made++ }));
    const first = records.next();
    assert.notEqual(records.next(), first);
    records.count = 0;
    assert.equal(records.next(), first);
    assert.equal(made, 2);
});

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
