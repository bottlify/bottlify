/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The frame line: records written in place and read in place, a record that
 * found the ring full written after in order, a record waiting for its
 * memory's announcement, the answer waited on, and what it refuses.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FRAME, FRAME_LINE_BYTES, createFrameLine, openFrameLineIn,
    openFrameLineOut } from './frame-line.js';

/** Turns of the event loop. */
const settle = async(turns = 10)=>{
    for (let turn = 0; turn < turns; turn++)
    {
        await new Promise(resolve=>setImmediate(resolve));
    }
};

test('counted frames a reader is behind on by more than a ring go after, in order', async()=>{
    const line = createFrameLine();
    /** @type {number[]} */
    const taken = [];
    const lineIn = openFrameLineIn(line, frame=>taken.push(frame.frameIndex));
    const out = openFrameLineOut(line, { shown: ()=>{}, announce: ()=>{} });
    const frames = Math.ceil(FRAME_LINE_BYTES / 88) * 2;
    for (let index = 1; index <= frames; index++)
    {
        out.record.frameIndex = index;
        out.record.source = 7;
        out.write(FRAME.COUNT);
    }
    const serving = lineIn.serve();
    await settle(50);
    assert.deepEqual(taken, Array.from({ length: frames }, (_, at)=>at + 1));
    lineIn.close();
    await serving;
});

test('a frame waits for the memory its bytes lie in, announced once, and is answered', async()=>{
    const line = createFrameLine();
    /** @type {any[]} */
    const taken = [];
    const lineIn = openFrameLineIn(line, frame=>taken.push({ serial: frame.serial,
        first: frame.pixels?.[frame.pixelsOffset], format: frame.format }));
    /** @type {[number, SharedArrayBuffer][]} */
    const announced = [];
    /** @type {[number, number][]} */
    const answers = [];
    const out = openFrameLineOut(line, { shown: (serial, at)=>answers.push([serial, at]),
        announce: (number, memory)=>announced.push([number, memory]) });
    const memory = new Uint8Array(new SharedArrayBuffer(1024));
    memory[100] = 42;
    Object.assign(out.record, { serial: 1, width: 1, height: 1, bytesPerRow: 256,
        format: 'rgba8unorm', bytes: memory.subarray(100, 104) });
    out.write(FRAME.PIXELS);
    out.record.serial = 2;
    out.write(FRAME.PIXELS);
    out.watch(2);
    const serving = lineIn.serve();
    await settle();
    assert.equal(taken.length, 0, 'nothing read before its memory is known');
    assert.equal(announced.length, 1, 'one memory, announced once');
    lineIn.adopt(announced[0][0], announced[0][1]);
    await settle();
    assert.deepEqual(taken, [{ serial: 1, first: 42, format: 'rgba8unorm' },
        { serial: 2, first: 42, format: 'rgba8unorm' }]);
    lineIn.shown(1);
    await settle();
    assert.equal(answers.length, 0, 'the frame waited for is the second');
    lineIn.shown(2);
    await settle();
    assert.equal(answers.length, 1);
    assert.equal(answers[0][0], 2);
    assert.ok(answers[0][1] > 0, 'with when it was shown');
    lineIn.close();
    await serving;
    assert.ok(out.closed());
    out.write(FRAME.COUNT);
});

test('a line refuses bytes outside shared memory, an unknown format, and what is no line', ()=>{
    const out = openFrameLineOut(createFrameLine(), { shown: ()=>{}, announce: ()=>{} });
    Object.assign(out.record, { serial: 1, format: 'rgba8unorm', bytes: new Uint8Array(4) });
    assert.throws(()=>out.write(FRAME.PIXELS), /shared memory/);
    Object.assign(out.record, { format: 'r8unorm',
        bytes: new Uint8Array(new SharedArrayBuffer(4)) });
    assert.throws(()=>out.write(FRAME.PIXELS), /r8unorm/);
    assert.throws(()=>openFrameLineIn(/** @type {any} */ ({ words: new Int32Array(6) }),
        ()=>{}), TypeError);
});

test('closing the line ends the producer\'s wait for an answer', async()=>{
    const line = createFrameLine();
    let answered = false;
    const out = openFrameLineOut(line, { shown: ()=>{
        answered = true;
    }, announce: ()=>{} });
    out.watch(1);
    openFrameLineIn(line, ()=>{}).close();
    await settle();
    assert.equal(answered, false);
    assert.ok(out.closed());
});
