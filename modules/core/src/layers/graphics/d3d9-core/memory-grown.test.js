/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The core's memory grows for a buffer made and for nothing else, and every view of it is then
 * another: a packet reads its words, its objects and its constants through those of before it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandSlot } from '../d3d9/commands.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { createHere } from './live/twin.fixture.mjs';

const POSITION_COLOUR = 0x42, TRIANGLES = 4, LENGTH = 3 << 20, VERTEX = 16;
const record = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
    [commandSlot(name), 8 + args.length * 4, ...args];

function device(){
    const gpu = createFakeDevice();
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true });
    /** @param {number[][]} records @param {any[]} objects @param {(ref: any) => number} [identify] */
    const play = (records, objects, identify)=>{
        const words = Uint32Array.from(records.flat());
        probe.input.set(new Uint8Array(words.buffer));
        assert.equal(probe.replay(words.byteLength, objects, identify), records.length);
    };
    const make = (/** @type {number} */ id)=>{
        probe.createVertexBuffer(id, LENGTH, 0, POSITION_COLOUR, 1);
        probe.lock(id, 0, LENGTH, 0).fill(id);
        probe.unlock(id);
        return id;
    };
    return { gpu, probe, play, make };
}
/** What each draw was given: its vertices' buffer and its uniforms. @param {any} gpu */
const drawn = gpu=>gpu.of('draw').map((/** @type {any} */ { args })=>args)
    .concat(gpu.of('setVertexBuffer').map((/** @type {any} */ { buffer })=>buffer.bytes[0]))
    .concat(gpu.of('setBindGroup').map((/** @type {any} */ { offsets })=>offsets));

test('a packet whose buffers are made as it is read, each growing the memory, draws by each', ()=>{
    const ids = [1, 2, 3, 4, 5, 6];
    const records = [record('SetFVF', POSITION_COLOUR), ...ids.flatMap(id=>[
        record('SetRenderState', 22, 1 + id % 3), record('SetStreamSource', 0, 0, 0, VERTEX),
        record('DrawPrimitive', TRIANGLES, id, 1)])];
    const [grown, before] = [device(), device()];
    const { byteLength } = grown.probe.memory;
    grown.play(records, ids, grown.make);
    assert.ok(grown.probe.memory.byteLength > byteLength + LENGTH, 'it grew on the way');
    ids.forEach(before.make);
    before.play(records, ids);
    for (const one of [grown, before])
    {
        one.probe.flush();
        assert.equal(one.probe.stats.draws, ids.length);
    }
    assert.deepEqual(drawn(grown.gpu), drawn(before.gpu));
});

test('no packet grows the memory, as long as they come', ()=>{
    const { probe, play, make } = device();
    make(1);
    play([record('SetFVF', POSITION_COLOUR)], []);
    const { byteLength } = probe.memory;
    const constants = Array(4 * 200).fill(0x3f800000), corners = Array(12).fill(0);
    // Transforms, constants and vertices of the packet's own, and a fan, which is listed anew.
    const some = [record('SetStreamSource', 0, 0, 0, VERTEX),
        record('SetTransform', 256, 0, ...Array(16).fill(0x3f800000)),
        record('SetVertexShaderConstantF', 0, 0, 200, ...constants),
        record('DrawPrimitive', TRIANGLES, 0, 1000), record('DrawPrimitive', 6, 0, 1000),
        record('DrawPrimitiveUP', TRIANGLES, 1, 1, VERTEX, ...corners)];
    const times = Math.floor(probe.input.byteLength / (some.flat().length * 4));
    play(Array(times).fill(some).flat(), Array(times).fill(1));
    assert.equal(probe.stats.draws, 3 * times);
    assert.equal(probe.memory.byteLength, byteLength);
});
