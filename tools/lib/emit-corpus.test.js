/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import '../../modules/cork/src/testing/workspace.preload.js';
import { IMAGE_BASE, imageEntries } from './emit-corpus.mjs';

test('a predicted indirect call queues its target once', ()=>{
    // The absolute slot at +16 points to a leaf at +8.
    const code = new Uint8Array([0xff, 0x15, 0x10, 0x10, 0x40, 0, 0xc3, 0x90, 0xc3,
        0, 0, 0, 0, 0, 0, 0, 8, 0x10, 0x40, 0]);
    assert.deepEqual(imageEntries(code, 32), [IMAGE_BASE, IMAGE_BASE + 8]);
});
