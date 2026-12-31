/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { commandSlot } from '../d3d9/commands.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { createHere } from './live/twin.fixture.mjs';

const POSITION_COLOUR = 0x42;
const BUFFER = 7;
const INDICES = 8;
const MANAGED = 1;
const INDEX16 = 101;
const TRIANGLES = 4;
const TEXTURE = 9;
const A8R8G8B8 = 21;
const record = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
    [commandSlot(name), 8 + args.length * 4, ...args];

test('runs with writes between them to what they read are one submit, after its uploads', ()=>{
    const gpu = createFakeDevice();
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true, batchSubmits: true });
    /** @param {number[]} objects @param {number[][]} calls */
    const play = (objects, ...calls)=>{
        const words = Uint32Array.from(calls.flat());
        probe.input.set(new Uint8Array(words.buffer));
        assert.equal(probe.replay(words.byteLength, objects), calls.length);
    };
    /** @param {number} id @param {number} at @param {number} bytes */
    const write = (id, at, bytes)=>{
        probe.lock(id, at, bytes, 0).fill(1);
        probe.unlock(id);
    };
    probe.createVertexBuffer(BUFFER, 960, 0, POSITION_COLOUR, MANAGED);
    probe.createIndexBuffer(INDICES, 96, 0, INDEX16, MANAGED);
    write(BUFFER, 0, 960);
    write(INDICES, 0, 96);
    play([BUFFER, INDICES], record('SetFVF', POSITION_COLOUR),
        record('SetStreamSource', 0, 0, 0, 16), record('SetIndices', 1));
    probe.flush();
    const from = gpu.calls.length;
    for (let run = 0; run < 12; run++)
    {
        play([], record('DrawIndexedPrimitive', TRIANGLES, 0, 0, 3, 0, 1),
            record('DrawPrimitive', TRIANGLES, 0, 1));
        // Two in a row: the second falls where the first had the rest copied.
        write(INDICES, 0, 4);
        write(INDICES, 8, 4);
        write(BUFFER, 16, 16);
        write(BUFFER, 64, 16);
    }
    probe.flush();
    const ops = gpu.calls.slice(from).map((/** @type {any} */ call)=>call.op);
    /** @param {string} op */
    const count = op=>ops.filter((/** @type {string} */ one)=>one === op).length;
    assert.equal(count('submit'), 1);
    assert.equal(count('beginRenderPass'), 1, 'no write cuts the pass');
    assert.ok(count('writeBuffer') > 0);
    assert.ok(ops.lastIndexOf('writeBuffer') < ops.indexOf('beginRenderPass'));
    assert.ok(ops.lastIndexOf('copyBufferToBuffer') < ops.indexOf('beginRenderPass'));
    assert.deepEqual(gpu.errors, []);
});

test('texels a kept draw\'s texture is written with follow it, past the arena\'s room too', ()=>{
    const gpu = createFakeDevice();
    const EDGE = 1024;
    let filled = 0;
    /** What each copy has to give as it is encoded. @type {number[]} */
    const copied = [];
    const make = gpu.device.createCommandEncoder;
    gpu.device.createCommandEncoder = (/** @type {any} */ given)=>{
        const encoder = make(given);
        const copy = encoder.copyBufferToTexture;
        encoder.copyBufferToTexture = (/** @type {any} */ from, /** @type {any[]} */ ...rest)=>{
            copied.push(from.buffer.bytes[from.offset], from.buffer.bytes.at(-1));
            copy(from, ...rest);
        };
        return encoder;
    };
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true, batchSubmits: true, readTexture: ()=>({
            bytes: new Uint8Array(EDGE * EDGE * 4).fill(++filled), pitch: EDGE * 4 }) });
    const play = (/** @type {number[]} */ objects, /** @type {number[][]} */ ...calls)=>{
        const words = Uint32Array.from(calls.flat());
        probe.input.set(new Uint8Array(words.buffer));
        assert.equal(probe.replay(words.byteLength, objects), calls.length);
    };
    probe.createVertexBuffer(BUFFER, 96, 0, POSITION_COLOUR, MANAGED);
    probe.lock(BUFFER, 0, 96, 0).fill(1);
    probe.unlock(BUFFER);
    probe.createTexture(TEXTURE, EDGE, EDGE, 1, 0, A8R8G8B8, MANAGED);
    play([BUFFER, TEXTURE], record('SetFVF', POSITION_COLOUR),
        record('SetStreamSource', 0, 0, 0, 16), record('SetTexture', 0, 1));
    for (let k = 0; k < 3; k++)
    {
        play([], record('DrawPrimitive', TRIANGLES, 0, 1));
        probe.invalidateTexture(TEXTURE, 0);
    }
    probe.flush();
    const of = (/** @type {string} */ op)=>gpu.calls.filter((/** @type {any} */ one)=>one.op === op);
    assert.equal(of('writeTexture').length, 1, 'the first, which no draw had read');
    assert.deepEqual(copied, [2, 2, 3, 3], 'each in a buffer of its own, filled to its end');
    assert.equal(of('submit').length, 1);
    assert.deepEqual(gpu.errors, []);
});
