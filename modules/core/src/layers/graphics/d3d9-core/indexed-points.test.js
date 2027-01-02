/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Points drawn by indices: the GPU is given the vertices the indices name, in their order. A point
 * is an instance there, and no index names an instance.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { commandSlot } from '../d3d9/commands.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { createHere } from './live/twin.fixture.mjs';

const POSITION_COLOUR = 0x42, STRIDE = 16;
const POINTS = 1, INDEX16 = 101, INDEX32 = 102;
const VERTICES = 7, INDICES = 8;

/** Vertices numbered from `first` by their x. @param {number} count @param {number} [first] */
const numbered = (count, first = 0)=>Float32Array.from({ length: count * 4 },
    (_, k)=>(k % 4 === 0 ? first + k / 4 : 0));
/** @param {number[]} indices @param {boolean} wide */
const indexWords = (indices, wide)=>{
    const words = new Uint32Array(wide ? indices.length : Math.ceil(indices.length / 2));
    new (wide ? Uint32Array : Uint16Array)(words.buffer).set(indices);
    return words;
};

/**
 * The numbers of the points the GPU was given, draw after draw.
 *
 * @param {[string, ...number[]][]} calls @param {number[]} objects
 * @param {{ count?: number, indices?: number[], wide?: boolean }} [made]
 */
function drawn(calls, objects, { count = 8, indices = [0], wide = false } = {}){
    const gpu = createFakeDevice();
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true });
    /** @param {number} id @param {ArrayBufferView} from */
    const fill = (id, { buffer, byteLength })=>{
        probe.lock(id, 0, byteLength, 0).set(new Uint8Array(buffer));
        probe.unlock(id);
    };
    probe.createVertexBuffer(VERTICES, count * STRIDE, 0, 0, 1);
    fill(VERTICES, numbered(count));
    const list = indexWords(indices, wide);
    probe.createIndexBuffer(INDICES, list.byteLength, 0, wide ? INDEX32 : INDEX16, 1);
    fill(INDICES, list);
    const words = Uint32Array.from(calls.flatMap(([name, ...args])=>
        [commandSlot(name), 8 + args.length * 4, ...args]));
    probe.input.set(new Uint8Array(words.buffer));
    probe.replay(words.byteLength, objects);
    probe.flush();
    assert.deepEqual(gpu.errors, []);
    /** @type {any} */
    let bound;
    /** @type {number[]} */
    const points = [];
    for (const call of /** @type {any[]} */ (gpu.calls))
    {
        if (call.op === 'setVertexBuffer' && call.slot === 0)
        {
            bound = call;
        }
        else if (call.op === 'draw')
        {
            const [corners, instances, , first = 0] = call.args;
            assert.equal(corners, 6, 'a point is a quad');
            const at = bound.buffer.bytes.byteOffset + (bound.offset ?? 0) + first * STRIDE;
            const held = new Float32Array(bound.buffer.bytes.buffer, at, instances * 4);
            points.push(...held.filter((_, k)=>k % 4 === 0));
        }
    }
    return { points, undrawn: probe.stats.undrawn ?? 0 };
}

/** @param {number} offset @param {number} base @param {number} start  the first index
 * @param {number} count */
const byBuffers = (offset, base, start, count)=>
    /** @type {[string, ...number[]][]} */ ([['SetFVF', POSITION_COLOUR],
        ['SetStreamSource', 0, 0, offset, STRIDE], ['SetIndices', 1],
        ['DrawIndexedPrimitive', POINTS, base, 0, 8, start, count]]);

for (const wide of [false, true])
{
    const indices = [5, 0, 0, 3, 7, 1];
    test(`points by indices of ${wide ? 32 : 16} bits are the vertices named, in their order`, ()=>{
        /** @param {Parameters<typeof byBuffers>} args */
        const draw = (...args)=>drawn(byBuffers(...args), [VERTICES, INDICES],
            { indices, wide }).points;
        assert.deepEqual(draw(0, 0, 0, 6), indices);
        assert.deepEqual(draw(0, 0, 2, 3), [0, 3, 7]);
        // A stream's offset and a base vertex, one below zero too.
        assert.deepEqual(draw(STRIDE, 1, 1, 3), [2, 2, 5]);
        assert.deepEqual(draw(2 * STRIDE, -2, 0, 4), [5, 0, 0, 3]);
    });
}

test('a point past the last vertex is left out, and a draw of none but those is', ()=>{
    const indices = [9, 2, 8, 7, 9];
    assert.deepEqual(drawn(byBuffers(0, 0, 0, 5), [VERTICES, INDICES], { indices }),
        { points: [2, 7], undrawn: 0 });
    assert.deepEqual(drawn(byBuffers(0, 0, 0, 1), [VERTICES, INDICES], { indices }),
        { points: [], undrawn: 1 });
});

test('a long list of points is drawn whole', ()=>{
    const indices = Array.from({ length: 5000 }, (_, k)=>k * 7 % 3001);
    assert.deepEqual(drawn(byBuffers(0, 0, 0, 5000), [VERTICES, INDICES],
        { count: 3001, indices }).points, indices);
});

test('points by indices given with the call are the vertices given with it', ()=>{
    for (const wide of [false, true])
    {
        const indices = [3, 1, 1, 2];
        const vertices = new Uint32Array(numbered(4, 20).buffer);
        const { points } = drawn([['SetFVF', POSITION_COLOUR],
            ['DrawIndexedPrimitiveUP', POINTS, 0, 4, 4, 0, wide ? INDEX32 : INDEX16, 0, STRIDE,
                ...indexWords(indices, wide), ...vertices]], []);
        assert.deepEqual(points, [23, 21, 21, 22]);
    }
});
