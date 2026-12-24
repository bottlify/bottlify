/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from './guest.fixture.js';
import { writeRandom } from './random.js';

test('random bytes fill a buffer in shared memory, which a run\'s always is, and none beside it',
    ()=>{
        const memory = new Uint8Array(new SharedArrayBuffer(0x10000));
        const guest = guestOver(memory);
        for (const length of [1, 16, 1024, 5000])
        {
            memory.fill(0);
            writeRandom(guest, 0x100, length);
            assert.equal(memory[0xff], 0);
            assert.equal(memory[0x100 + length], 0);
            if (length >= 16)
            {
                const last = memory.subarray(0x100 + length - 16, 0x100 + length);
                assert.ok(last.some(byte=>byte !== 0), `the last of ${length} bytes are drawn`);
            }
        }
    });
