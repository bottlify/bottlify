/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { imageFile } from '../../modules/cork/src/testing/images.js';
import { missedBy, scanned } from './code-map.mjs';

test('blocks that ran and the map does not know are told, with their share of the runs', ()=>{
    // nop; jz +1; nop; ret
    const { map, steps, longest, ms } = scanned(imageFile({ bits: 32, base: 0x400000,
        entry: 0x1000, sections: [{ at: 0x1000, code: true,
            bytes: [0x90, 0x74, 0x01, 0x90, 0xc3] }] }));
    assert.ok(map !== null && steps > 1 && longest > 0 && longest <= ms);
    assert.deepEqual(missedBy(map, [[0x1000, 5], [0x1003, 2], [0x1002, 3], [0x20, 10]]),
        { blocks: 4, missed: 2, runs: 20, missedRuns: 13, ownerless: 1 });
});
