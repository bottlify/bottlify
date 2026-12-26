/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NumberList } from './number-list.js';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';

test('a number list holds what an array would, and filled again makes nothing', async()=>{
    const list = new NumberList();
    /** @type {number[]} */
    const model = [];
    for (let n = 0; n < 200; n++)
    {
        const value = n % 3 === 0 ? 0xf000_0000 + n * 4 : n;
        list.push(value);
        model.push(value);
        if (n === 90)
        {
            list.clear();
            model.length = 0;
        }
    }
    list.set(5, 2 ** 40);
    model[5] = 2 ** 40;
    assert.deepEqual(list.slice(), model);
    assert.equal(list.length, model.length);
    assert.equal(list.at(7), model[7]);
    assert.ok(list.includes(2 ** 40) && !list.includes(-1));
    list.remove(3, 4);
    model.splice(3, 4);
    list.remove(list.length - 2, 2);
    model.length -= 2;
    assert.deepEqual(list.slice(), model);
    list.clear();
    assert.ok(!list.includes(2 ** 40), 'what is past its length is not in it');
    const fill = ()=>{
        list.clear();
        for (let n = 0; n < 60; n++)
        {
            list.push(0x9000_0000 + n * 4096);
        }
    };
    fill();
    // Addresses past 2^31 in an array emptied by its length: 2 KB a fill.
    assert.ok(await bytesPerCall(fill) < 256);
});
