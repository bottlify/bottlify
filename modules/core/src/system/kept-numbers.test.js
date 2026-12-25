/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createKeptNumbers, unsignedOf } from './kept-numbers.js';

test('a kept number is the dword read, whatever was kept in its place before', ()=>{
    const read = createKeptNumbers();
    // More than are kept, so that places are taken over, and back again.
    const words = new Uint32Array(5000).map((_, index)=>Math.imul(index, 0x9e3779b9));
    words.set([0, 1, 0x3fffffff, 0x40000000, 0x7fffffff, 0x80000000, 0xffffffff]);
    for (let round = 0; round < 2; round++)
    {
        words.forEach((word, at)=>assert.equal(read(words, at), word));
    }
});

test('a dword as a number is unsigned, whatever sign it came with', ()=>{
    assert.deepEqual([0, 5, -1, 0xffffffff, -0x80000000].map(unsignedOf),
        [0, 5, 0xffffffff, 0xffffffff, 0x80000000]);
});
