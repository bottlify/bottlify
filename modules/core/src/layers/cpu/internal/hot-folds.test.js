/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hotFolds } from './hot-folds.js';

test('fewer hot counts are told by laying the table over itself', ()=>{
    const slots = 1 << 18;
    const counts = new Uint8Array(slots);
    // Two that meet in half the slots, hot only together; two that meet in a quarter, one hot
    // of itself; one alone.
    counts[5] = 40;
    counts[slots / 2 + 5] = 30;
    counts[9] = 64;
    counts[slots / 4 + 9] = 1;
    counts[slots - 1] = 1;
    assert.deepEqual(hotFolds(counts, 64), { frames: 4, framesUsed: 4, folds: [
        { slots, used: 5, shared: 0, early: 0 },
        { slots: slots / 2, used: 4, shared: 2, early: 1 },
        { slots: slots / 4, used: 3, shared: 4, early: 1 },
        { slots: slots / 8, used: 3, shared: 4, early: 1 }] });
    assert.equal(hotFolds(new Uint8Array(slots), 64).framesUsed, 0);
});
