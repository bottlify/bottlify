/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visitRecordRanges, visitRecords } from './guest-records.js';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { liesIn } from '../../../system/buffer-now.js';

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
                    assert.ok(liesIn(part, memory));
                }
                const at = 13 + first * size;
                assert.deepEqual(part, memory.subarray(at, at + part.length));
                next += part.length / size;
            });
            assert.equal(next, 93);
        }
    }
});

test('records by place: each run where it lies, the split one carried, no view made a run',
    async()=>{
        const memory = Uint8Array.from({ length: 1559 }, (_, i)=>i * 17);
        /** @type {Uint8Array[]} */
        const parts = [];
        /** @type {import('../../../system/port.js').FoldBytes} */
        const fold = (address, length, take, state)=>{
            for (let at = 0, k = 0; at < length; at += 7, k++)
            {
                parts[k] ??= memory.subarray(address + at, address + Math.min(at + 7, length));
                state = take(state, at, parts[k]);
            }
            return state;
        };
        for (const size of [1, 2, 3, 4, 8])
        {
            parts.length = 0;
            let next = 0;
            visitRecordRanges(fold, 13, 93, size, (bytes, from, length, first)=>{
                assert.equal(first, next);
                assert.equal(length % size, 0);
                const at = 13 + first * size;
                assert.deepEqual(bytes.subarray(from, from + length),
                    memory.subarray(at, at + length));
                next += length / size;
            });
            assert.equal(next, 93);
        }
        parts.length = 0;
        const scratch = new Uint8Array(4);
        const noop = ()=>{};
        visitRecordRanges(fold, 13, 93, 4, noop, scratch);
        assert.ok(await bytesPerCall(()=>visitRecordRanges(fold, 13, 93, 4, noop, scratch)) < 120,
            'a call\'s own closure, nothing a run');
    });
