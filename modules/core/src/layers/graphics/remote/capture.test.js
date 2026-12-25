/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CAPTURE, captureRecords, capturedBatches, createCapture } from './capture.js';
import { rangeName } from './capture-memory.js';
import { OP, SECTION, WAIT, createReader, eachLend } from './wire.js';
import { writerOverRing } from './wire.fixture.js';

/** A capture whose pieces the test holds. @param {Partial<Parameters<typeof createCapture>[0]>} [options] */
const captureHere = options=>{
    /** @type {Uint8Array[]} */
    const written = [];
    return { written, capture: createCapture({ out: piece=>void written.push(piece.slice()),
        ...options }) };
};

test('a capture keeps every batch whole: the arguments, and where the guest memory a call'
    + ' reads lies', async()=>{
    const { capture, written } = captureHere();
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
    capture.finish();
    for await (const record of captureRecords(written))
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

/** @param {Uint8Array[]} written */
const rootsOf = async written=>{
    const roots = [];
    for await (const record of captureRecords(written))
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
    const { capture, written } = captureHere();
    capture.root(made);
    capture.finish();
    const { kept } = capture.counts();
    assert.ok(kept < 1024, `${kept} bytes: none of the link's`);
    assert.deepEqual(await rootsOf(written), [wanted]);
    assert.ok('cacheLink' in made.options, 'the root itself keeps its own');

    const json = new TextEncoder().encode(JSON.stringify({ ...made, options: { ...made.options,
        cacheLink: { bytes: { 0: 7 } } } }));
    const older = new Uint8Array(9 + json.length);
    const head = new DataView(older.buffer);
    head.setUint8(0, CAPTURE.ROOT);
    head.setUint32(1, 1, true);
    head.setUint32(5, json.length, true);
    older.set(json, 9);
    assert.deepEqual(await rootsOf([older]), [wanted]);
});

/** A batch of one call that is lent `lent` bytes at 0x1000 as lend 8. @param {number} [lent] @param {number} [wait] */
const oneCall = (lent = 64, wait = WAIT.PACED)=>{
    const writer = writerOverRing();
    writer.u8(OP.CALL);
    writer.u32(0);
    writer.string('addRef');
    writer.u8(0);
    writer.u8(SECTION.LENT);
    writer.u32(1);
    writer.address(0x1000);
    writer.u32(lent);
    writer.whole(8);
    writer.u8(wait);
    return writer.give();
};

/** A device's memory that holds `byte` everywhere. @param {{ byte: number }} held @returns {any} */
const memoryOf = held=>{
    let taken = 0;
    const window = (/** @type {number} */ _, /** @type {number} */ length)=>
        new Uint8Array(length).fill(held.byte);
    return { ahead: ()=>{}, unlend: ()=>{}, playing: ()=>{}, window,
        take: (/** @type {number} */ _, /** @type {number} */ __, /** @type {number} */ length)=>{
            taken = length;
        },
        lastTaken: ()=>window(0, taken) };
};

/** @param {Uint8Array[]} written */
const batchesOf = async written=>{
    const batches = [];
    for await (const record of capturedBatches(captureRecords(written)))
    {
        batches.push(record);
    }
    return batches;
};

test('the frames marked end the capture, the memory of the last batch in it; ended twice, it is'
    + ' written once', async()=>{
    const { capture, written } = captureHere({ commit: 'abc' });
    capture.open('count', { features: new Set(['depth-clip-control']),
        limits: Object.create({ maxBindGroups: 4 }) });
    const id = capture.root({ api: 'd3d9', options: {}, lending: true, memory: 1 << 16 });
    const held = { byte: 1 };
    const memory = capture.reading(()=>id, memoryOf(held));
    capture.mark(3);
    for (const byte of [1, 2, 1, 3])
    {
        held.byte = byte;
        const batch = oneCall();
        capture.calls(id, batch.buffer, batch.length);
        memory.take(8, 0x1000, 64);
        memory.unlend();
    }
    assert.equal(capture.done(), true);
    capture.finish();
    const length = written.length;
    capture.finish();
    assert.equal(written.length, length);
    const { batches, presents, ranges, rangeBytes, failed } = capture.counts();
    assert.deepEqual({ batches, presents, ranges, rangeBytes, failed },
        { batches: 3, presents: 3, ranges: 2, rangeBytes: 128, failed: '' },
        'equal ranges once, and nothing past the frames marked');
    const [opened, ...records] = await batchesOf(written);
    assert.deepEqual(opened.json, { format: 2, frames: 'count', commit: 'abc', memory: true,
        features: ['depth-clip-control'], limits: { maxBindGroups: 4 } });
    const calls = records.filter(record=>record.kind === CAPTURE.CALLS);
    assert.deepEqual(calls.map(({ reads })=>reads?.map(({ call, lend, address, bytes })=>
        [call, lend, address, bytes.length, bytes[63]])),
    [1, 2, 1].map(byte=>[[0, 8, 0x1000, 64, byte]]));
});

test('a capture made without the program\'s memory is refused, not played with zeros', async()=>{
    const opened = { kind: CAPTURE.OPEN, root: 0, json: { format: 2, memory: false } };
    await assert.rejects(async()=>{
        for await (const record of capturedBatches(/** @type {any} */ ([opened])))
        {
            assert.fail(`played ${record.kind}`);
        }
    }, /make it again/);
});

test('a capture stops at its limit and says so, whole up to the batch it had no room for',
    async()=>{
        const { capture, written } = captureHere({ limit: 200000 });
        capture.open('count');
        const id = capture.root({ api: 'd3d9', options: {}, lending: true, memory: 1 << 20 });
        const held = { byte: 0 };
        const memory = capture.reading(()=>id, memoryOf(held));
        for (let batch = 0; batch < 10; batch++)
        {
            held.byte = batch;
            const { buffer, length } = oneCall(60000);
            capture.calls(id, buffer, length);
            memory.take(8, 0x1000, 60000);
            memory.unlend();
        }
        capture.finish();
        assert.match(capture.failed(), /limit of 200000 bytes/);
        assert.ok(capture.counts().kept <= 200000);
        const records = await batchesOf(written);
        assert.deepEqual(records.map(({ kind, cut })=>cut ?? kind),
            [CAPTURE.OPEN, CAPTURE.ROOT, CAPTURE.CALLS, CAPTURE.CALLS, CAPTURE.CALLS, 1]);
    });

test('a batch not played whole goes without its memory, and the capture is read up to it',
    async()=>{
        const { capture, written } = captureHere();
        capture.open('count');
        const id = capture.root({ api: 'd3d9', options: {}, lending: true, memory: 1 << 16 });
        const batch = oneCall();
        capture.calls(id, batch.buffer, batch.length);
        capture.finish();
        assert.deepEqual((await batchesOf(written)).map(({ kind, cut })=>cut ?? kind),
            [CAPTURE.OPEN, CAPTURE.ROOT, 1]);
    });

test('a capture goes out in pieces as it is made, and one that is refused ends it', async()=>{
    const { capture, written } = captureHere();
    const id = capture.root({ api: 'd3d9', options: {}, lending: false, memory: 0 });
    const writer = writerOverRing({ capacity: 16 << 20 });
    writer.u8(OP.CALL);
    writer.u32(0);
    writer.string('addRef');
    writer.u8(1);
    writer.value(new Uint8Array(3 << 20).fill(5), ()=>undefined);
    writer.u8(0);
    writer.u8(WAIT.NONE);
    const { buffer, length } = writer.give();
    const memory = capture.reading(()=>id, memoryOf({ byte: 0 }));
    for (let batch = 0; batch < 2; batch++)
    {
        capture.calls(id, buffer, length);
        memory.unlend();
    }
    assert.equal(written.length, 1, 'gone out before the end');
    capture.finish();
    const calls = (await batchesOf(written)).filter(record=>record.kind === CAPTURE.CALLS);
    assert.deepEqual(calls.map(one=>one.buffer?.byteLength), [length, length]);

    const refused = captureHere({ out: ()=>{
        throw new Error('the disk is full');
    } }).capture;
    const root = refused.root({ api: 'd3d9', options: {}, lending: false, memory: 0 });
    refused.calls(root, buffer, length);
    refused.calls(root, buffer, length);
    assert.equal(refused.failed(), 'the disk is full');
    assert.equal(refused.done(), true);
});

test('ranges that differ in a few bits are kept apart', ()=>{
    // Sign bits alone: a multiplication never carries them down.
    const names = new Set();
    for (let one = 0; one < 64; one++)
    {
        for (let other = one; other < 64; other++)
        {
            const words = new Int32Array(64).fill(0x3f800000);
            words[one] ^= 0x80000000;
            words[other] ^= 0x80000000;
            names.add(rangeName(words, 256));
        }
    }
    assert.equal(names.size, 64 * 63 / 2 + 1, 'the same bit twice is no change');
    assert.notEqual(rangeName(new Int32Array(1), 3), rangeName(new Int32Array(1), 4));
});
