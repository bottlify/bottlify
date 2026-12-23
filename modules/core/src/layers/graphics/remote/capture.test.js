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

/** @param {Uint8Array} bytes */
const rootsOf = async bytes=>{
    const roots = [];
    for await (const record of captureRecords([bytes]))
    {
        if (record.kind === CAPTURE.ROOT)
        {
            roots.push(record.json);
        }
    }
    return roots;
};

test('a root is captured without its link to the run\'s cache, and read without one an older'
    + ' capture has', async()=>{
    const made = { api: 'd3d9', options: { compressedTextures: true,
        cacheLink: { bytes: new Uint8Array(1 << 16) } }, lending: true, memory: 4096 };
    const wanted = { ...made, options: { compressedTextures: true } };
    const capture = createCapture();
    capture.root(made);
    const bytes = gunzipSync(await capture.finish());
    assert.ok(bytes.length < 1024, `${bytes.length} bytes: none of the link's`);
    assert.deepEqual(await rootsOf(bytes), [wanted]);
    assert.ok('cacheLink' in made.options, 'the root itself keeps its own');

    const json = new TextEncoder().encode(JSON.stringify({ ...made, options: { ...made.options,
        cacheLink: { bytes: { 0: 7 } } } }));
    const older = new Uint8Array(9 + json.length);
    const head = new DataView(older.buffer);
    head.setUint8(0, CAPTURE.ROOT);
    head.setUint32(1, 1, true);
    head.setUint32(5, json.length, true);
    older.set(json, 9);
    assert.deepEqual(await rootsOf(older), [wanted]);
});

test('a capture asked for twice is answered whole both times', async()=>{
    const capture = createCapture();
    capture.root({ api: 'd3d9', options: {}, lending: false, memory: 0 });
    const [first, meanwhile] = await Promise.all([capture.finish(), capture.finish()]);
    const after = await capture.finish();
    assert.ok(first.length > 0);
    assert.deepEqual([meanwhile, after], [first, first]);
    assert.equal((await rootsOf(gunzipSync(after))).length, 1);
});
