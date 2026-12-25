/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeySet } from './key-set.js';
import { random } from '../testing/sequences.js';
import { allocationPerCall } from '../../../../tools/fixtures/allocation.mjs';

test('it holds what a Set does, batch after batch, whatever room it took', ()=>{
    const drawn = random(5);
    const keys = new KeySet();
    for (const most of [3, 4000, 10, 0, 700])
    {
        keys.clear();
        const model = new Set();
        for (let k = 0; k < most; k++)
        {
            // An address of 32 or 48 bits, a few of them near, and a top.
            const wide = drawn() < 0.3 ? 2 ** 48 : 2 ** 32;
            const key = (drawn() < 0.5 ? 0x400000 + Math.floor(drawn() * 4096)
                : Math.floor(drawn() * wide)) * 16 + Math.floor(drawn() * 9);
            assert.equal(keys.has(key), model.has(key));
            assert.equal(keys.add(key), !model.has(key));
            model.add(key);
            assert.equal(keys.size, model.size);
        }
        model.forEach(key=>assert.ok(keys.has(key) && !keys.has(key + 2 ** 53 / 4)));
        assert.equal(keys.has(0), false);
    }
    keys.add(0);
    assert.ok(keys.has(0));
});

test('a batch of keys makes nothing once there is room', async()=>{
    const keys = new KeySet();
    const batch = ()=>{
        keys.clear();
        for (let k = 0; k < 100; k++)
        {
            keys.add(0x7fff0000 * 16 + k * 16);
        }
    };
    batch();
    const { heap } = await allocationPerCall(batch, { calls: 400 });
    assert.ok(heap < 64, `${heap} bytes a batch`);
});
