/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visitRecords } from './guest-records.js';

test('a guest record can straddle any number of fragments, including a one-byte tail', ()=>{
    const memory = Uint8Array.from({ length: 1559 }, (_, i)=>i * 17);
    for (const size of [1, 2, 3, 4, 8, 16])
    {
        for (const step of [1, 2, 3, 4, 7, 16, 129])
        {
            /** @type {import('../../../system/port.js').FoldBytes} */
            const fold = (address, length, take, state)=>{
                for (let at = 0; at < length; at += step)
                {
                    const end = address + Math.min(at + step, length);
                    const part = memory.subarray(address + at, end);
                    state = take(state, at, part);
                }
                return state;
            };
            let next = 0;
            visitRecords(fold, 13, 93, size, (part, first)=>{
                assert.equal(first, next);
                assert.equal(part.length % size, 0);
                if (part.length > size || step % size === 0)
                {
                    assert.equal(part.buffer, memory.buffer);
                }
                const at = 13 + first * size;
                assert.deepEqual(part, memory.subarray(at, at + part.length));
                next += part.length / size;
            });
            assert.equal(next, 93);
        }
    }
});
