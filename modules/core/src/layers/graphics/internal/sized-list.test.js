/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sizedList } from './sized-list.js';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';

test('a list asked for at any length makes nothing once each length was asked for', async()=>{
    /** @type {any[][]} */
    const lists = [];
    const sizes = [0, 1, 200, 3, 64, 24, 199, 64, 100, 2];
    const each = ()=>{
        for (const size of sizes)
        {
            const list = sizedList(lists, size);
            assert.equal(list.length, size);
            for (let k = 0; k < size; k++)
            {
                list[k] = k;
            }
        }
    };
    each();
    each();
    // One list cut from 200 to 3 and filled again: 3 KB a round.
    assert.ok(await bytesPerCall(each) < 512);
});
