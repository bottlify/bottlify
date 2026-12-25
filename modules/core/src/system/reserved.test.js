/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reservedOf } from './reserved.js';

test('what a part of the engine sets aside is a share of the bottle, a power of two', ()=>{
    const MIB = 1 << 20;
    assert.deepEqual([64, 256, 384, 512, 900, 1024, 4096].map(hot=>
        reservedOf({ hot: hot * MIB }) / MIB), [4, 4, 4, 8, 8, 16, 16]);
});
