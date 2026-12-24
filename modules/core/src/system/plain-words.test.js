/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { storeBetween } from './plain-words.js';

test('the words asked for are copied whole, and none beside them', ()=>{
    const words = new Int32Array(new SharedArrayBuffer(32)).fill(7);
    // Past 31 bits and below zero: a clock's low word takes every value.
    storeBetween(words, 0, 3, Int32Array.of(0x7fffffff, -0x80000000, 5), 2);
    assert.deepEqual([...words], [7, 7, 7, 0x7fffffff, -0x80000000, 7, 7, 7]);
});
