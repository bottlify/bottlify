/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countedByPool } from './held-by.js';

test('a device\'s allocator counts each pool apart, and what goes back', ()=>{
    let next = 0x1000;
    /** @type {boolean[]} */
    const cleared = [];
    /** @type {number[]} */
    const freed = [];
    const counted = countedByPool((bytes, clear = true)=>{
        cleared.push(clear);
        return next += bytes;
    }, address=>freed.push(address));
    const MIB = 1 << 20;
    const [byDefault, managed] = [counted.texture(0)(MIB), counted.texture(1)(2 * MIB)];
    counted.buffer(1)(MIB / 2);
    counted.unread(MIB / 4);
    assert.deepEqual(cleared, [true, true, true, false]);
    counted.free(byDefault);
    counted.free(0x77);
    assert.deepEqual(freed, [byDefault, 0x77]);
    assert.equal(counted.line(), 'texture-managed 1: 2.00 MiB (most 2.00); texture-default 0:'
        + ' 0.00 MiB (most 1.00); buffer-managed 1: 0.50 MiB (most 0.50); target 1: 0.25 MiB'
        + ' (most 0.25)');
    counted.free(managed);
    assert.match(counted.line(), /texture-managed 0: 0.00/);
});
