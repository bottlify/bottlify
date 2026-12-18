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

test('a part copied within the one memory both lie in lands where a view of it would, and'
    + ' never past the destination', ()=>{
    const memory = new Uint8Array(new SharedArrayBuffer(0x4000));
    memory.forEach((_, i)=>void (memory[i] = i * 7));
    const source = memory.subarray(0x100, 0x1100);
    const into = memory.subarray(0x2000, 0x2800);
    const apart = new Uint8Array(0x800);
    for (const [at, from, length] of [[0, 0, 0x400], [3, 0x41, 0x7f0], [0x700, 0x10, 0x100],
        [0x10, 0x20, 0x41]])
    {
        apart.set(into);
        putBytes(into, at, source, from, length);
        apart.set(source.subarray(from, from + length), at);
        assert.deepEqual(into, apart, `${at} ${from} ${length}`);
    }
    // A short source copies what it has, as its subarray would.
    putBytes(into, 0, source, 0xfc0, 0x100);
    assert.deepEqual(into.subarray(0, 0x40), source.subarray(0xfc0));
    const after = memory[0x2800];
    assert.throws(()=>putBytes(into, 0x7c0, source, 0, 0x100), RangeError);
    assert.equal(memory[0x2800], after, 'nothing written past the destination');
    // Overlapping, as a move.
    const ahead = memory.slice(0x100, 0x500);
    putBytes(memory.subarray(0x180), 0, memory.subarray(0x100), 0, 0x400);
    assert.deepEqual(memory.subarray(0x180, 0x580), ahead);
    // Another memory after it: copied within that one, not the first.
    const other = new Uint8Array(new SharedArrayBuffer(0x1000)).fill(9);
    other.fill(4, 0x800, 0x900);
    const was = memory.slice();
    putBytes(other.subarray(0x100), 0, other.subarray(0x800), 0, 0x100);
    assert.deepEqual([...other.subarray(0x100, 0x200)], new Array(0x100).fill(4));
    assert.deepEqual(memory, was, 'the first memory untouched');
});
