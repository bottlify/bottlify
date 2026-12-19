/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { CAPTURE, captureRecords, createCapture } from './capture.js';
import { OP, SECTION, WAIT, createReader, eachLend } from './wire.js';
import { writerOverRing } from './wire.fixture.js';

test('a capture keeps every batch whole: the arguments, and where the guest memory a call'
    + ' reads lies', async()=>{
    const capture = createCapture();
    const id = capture.root({ api: 'd3d9', options: {}, lending: false, memory: 0 });
    // A frame's draws as Direct3D 9's device sends them: a ring of commands.
    const ring = Uint32Array.from({ length: 16 << 10 },
        (_, index)=>Math.imul(index, 0x9e3779b1) | 1);
    const writer = writerOverRing();
    writer.u8(OP.CALL);
    writer.u32(1);
    writer.string('commands');
    writer.u8(1);
    writer.value(ring, ()=>undefined);
    writer.u8(SECTION.LENT);
    writer.u32(1);
    writer.address(0x20000);
    writer.u32(4096);
    writer.whole(7);
    writer.u8(WAIT.PACED);
    writer.u8(OP.LENT);
    writer.u32(1);
    writer.address(0x30000);
    writer.u32(64 << 10);
    writer.whole(8);
    const given = writer.give();
    capture.calls(id, given.buffer, given.length);
    assert.equal(capture.counts().sent, given.length, 'the batch kept as it came');
    const records = [];
    for await (const record of captureRecords([gunzipSync(await capture.finish())]))
    {
        records.push(record);
    }
    const batch = records.find(record=>record.kind === CAPTURE.CALLS);
    assert.equal(batch?.presents, 1);
    /** @type {any[]} */
    const calls = [];
    createReader({ ref: number=>number, service: ()=>null })
        .read(/** @type {ArrayBuffer} */ (batch?.buffer), call=>{
            /** @type {number[]} */
            const lent = [];
            eachLend(call, (slot, address, size)=>lent.push(address, size, slot));
            calls.push({ op: call.op, m: call.m, a: call.a && [...call.a], lent });
        });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].m, 'commands');
    assert.deepEqual(calls[0].a?.[0], ring, 'the ring of commands kept whole');
    assert.deepEqual(calls[0].lent, [0x20000, 4096, 7], 'where the memory a call reads lies');
    assert.deepEqual(calls[1], { op: OP.LENT, m: undefined, a: undefined,
        lent: [0x30000, 64 << 10, 8] });
});
