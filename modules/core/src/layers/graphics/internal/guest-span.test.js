/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { portOver } from '../../memory/pointers.fixture.js';
import { GuestSpan, putBytes, putRows } from './guest-span.js';

test('pitched uploads take split guest rows straight into the final resource', ()=>{
    const memory = Uint8Array.from({ length: 0x5200 }, (_, i)=>i * 3);
    const guest = portOver(memory, {
        window(at, n){
            assert.ok((at & 0xfff) + n <= 0x1000);
            return memory.subarray(at, at + n);
        },
    });
    const output = new Uint8Array(0x5000);
    const reference = output.slice();
    const rows = new GuestSpan(guest, 0xfee, 0x4000);
    const bytes = memory.subarray(rows.address, rows.address + rows.length);
    for (const [at, from, length] of [[4, 8, 0x2001], [0x2040, 0x2032, 0x2000], [1, 0x4020, 3]])
    {
        putBytes(output, at, rows, from, length);
        putBytes(reference, at, bytes, from, length);
    }
    for (const pitch of [0, 512, 520])
    {
        putRows(output, 0x123, 512, rows, 0, pitch, 512, 16);
        for (let row = 0; row < 16; row++)
        {
            reference.set(bytes.subarray(row * pitch, row * pitch + 512), 0x123 + row * 512);
        }
        assert.deepEqual(output, reference);
    }
});
