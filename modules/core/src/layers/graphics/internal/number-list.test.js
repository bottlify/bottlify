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
    list.clear();
    assert.ok(!list.includes(2 ** 40), 'what is past its length is not in it');
    // Addresses past 2^31, objects of V8's: the list hands on the ones it was given.
    const given = [null, ...Array.from({ length: 60 }, (_, n)=>0x9000_0000 + n * 4096)];
    const other = new NumberList();
    const fill = ()=>{
        list.clear();
        other.clear();
        for (let n = 1; n < given.length; n++)
        {
            list.push(/** @type {number} */ (given[n]));
        }
        for (let n = 0; n < list.length; n++)
        {
            other.push(list.at(n));
        }
    };
    fill();
    const made = await bytesPerCall(fill);
    assert.ok(made < 64, `${made} bytes: each read of an array of numbers made another`);
});
