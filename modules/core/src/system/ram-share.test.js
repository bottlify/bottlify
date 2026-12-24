/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ramShare } from './ram-share.js';

const MIB = 2 ** 20;

test('a store takes a sixty-fourth of the RAM, a power of two between its least and its most', ()=>{
    assert.deepEqual([64, 128, 256, 384, 512, 1024, 4096].map(ram=>
        ramShare(ram * MIB, 16 * MIB) / MIB), [2, 2, 4, 4, 8, 16, 16]);
    assert.equal(ramShare(256 * MIB, 16 * MIB, 8 * MIB), 8 * MIB, 'no less than it can do with');
});
