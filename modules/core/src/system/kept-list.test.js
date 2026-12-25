/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settledBytes } from '../layers/graphics/opengl/allocation.fixture.js';
import { KeptList } from './kept-list.js';

test('a kept list holds what an array does, whatever is put in and taken out', ()=>{
    const list = new KeptList();
    /** @type {number[]} */
    const like = [];
    for (let step = 0; step < 4000; step++)
    {
        const item = step;
        const at = step * 7 % (like.length + 1);
        const what = step * 31 % 13;
        if (what < 3)
        {
            list.push(item);
            like.push(item);
        }
        else if (what < 6)
        {
            list.insert(at, item);
            like.splice(at, 0, item);
        }
        else if (what < 9 && at < like.length)
        {
            assert.ok(list.has(like[at]) && list.remove(like[at]));
            assert.ok(!list.has(like[at]));
            like.splice(at, 1);
        }
        else if (what < 11)
        {
            assert.equal(list.pop(), like.pop());
        }
        else if (what === 11)
        {
            assert.equal(list.shift(), like.shift());
        }
        else if (at < like.length)
        {
            const count = Math.min(step % 4, like.length - at);
            list.drop(at, count);
            like.splice(at, count);
        }
        assert.deepEqual([list.at(at), list.at(-1), list.at(-at)],
            [like.at(at), like.at(-1), like.at(-at)]);
        assert.equal(list.remove(-1), false);
        assert.deepEqual(list.list(), like);
        assert.ok(list.items.slice(list.count).every(left=>left === null), 'none held past it');
    }
    list.clear();
    assert.equal(list.count, 0);
    assert.equal(list.pop(), undefined);
});

test('a list that empties and fills again makes nothing', async()=>{
    const ROUNDS = 20_000;
    const item = {};
    const list = new KeptList();
    const made = await settledBytes(()=>{
        for (let round = 0; round < ROUNDS; round++)
        {
            list.push(item);
            list.remove(item);
            list.push(item);
            list.shift();
        }
    }, 0) / ROUNDS;
    assert.ok(made < 8, `${made} bytes a round`);
});
