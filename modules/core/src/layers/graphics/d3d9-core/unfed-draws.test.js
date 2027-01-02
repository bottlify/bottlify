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
const TRIANGLES = 4;
const BUFFER = 7;
/** The dwords of a ring's record of each call: its slot, its bytes, its arguments. */
const ring = (/** @type {[string, ...number[]][]} */ ...calls)=>
    Uint32Array.from(calls.flatMap(([name, ...args])=>
        [commandSlot(name), 8 + args.length * 4, ...args]));

/** @param {boolean} recorded  whether the program was answered already */
function probeWith(recorded){
    const gpu = createFakeDevice();
    let told = 0;
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: recorded, undrawn: ()=>{
            told++;
        } });
    probe.createVertexBuffer(BUFFER, 96, 0, POSITION_COLOUR, 1);
    probe.lock(BUFFER, 0, 96, 0).fill(1);
    probe.unlock(BUFFER);
    /** @param {Uint32Array} words @param {number[]} objects */
    const play = (words, objects)=>{
        probe.input.set(new Uint8Array(words.buffer));
        return probe.replay(words.byteLength, objects);
    };
    return { play, probe, told: ()=>told };
}

const UNFED = ring(['SetFVF', POSITION_COLOUR],
    ['DrawPrimitive', TRIANGLES, 0, 1],
    ['SetStreamSource', 0, 0, 0, 16],
    ['DrawPrimitive', TRIANGLES, 0, 1],
    ['DrawPrimitive', TRIANGLES, 4, 1],
    ['DrawIndexedPrimitive', TRIANGLES, 0, 0, 3, 0, 1],
    ['DrawPrimitive', TRIANGLES, 3, 1]);

test('a draw no buffer feeds is left out alone, and the calls about it are made', ()=>{
    const { play, probe, told } = probeWith(true);
    assert.equal(play(UNFED, [BUFFER]), 7);
    // Nothing bound, past the buffer's end, no indices: three left out, and said.
    assert.deepEqual([probe.stats.draws, probe.stats.undrawn, told()], [2, 3, 1]);
    assert.equal(play(ring(['DrawPrimitive', TRIANGLES, 0, 1]), []), 1);
    assert.deepEqual([probe.stats.draws, probe.stats.undrawn], [3, 3]);
});

test('a caller still waiting for its answer has such a draw refused, and nothing of the run', ()=>{
    const { play, probe } = probeWith(false);
    assert.throws(()=>play(UNFED, [BUFFER]), /command 1/);
    assert.equal(probe.stats.draws, 0);
});

test('a buffer is locked with each flag Direct3D 9 has', ()=>{
    const { probe } = probeWith(true);
    // READONLY, NOSYSLOCK, NOOVERWRITE, DISCARD, DONOTWAIT and NO_DIRTY_UPDATE.
    for (const flags of [0x10, 0x800, 0x1000, 0x2000, 0x4000, 0x8000])
    {
        assert.equal(probe.lock(BUFFER, 0, 96, flags).byteLength, 96, flags.toString(16));
        probe.unlock(BUFFER);
    }
});

/*
 * A Safari draw with one index past the vertices goes with every draw after it in the pass, and
 * nothing is said (`tools/run/webkit-probe/index-order.html`).
 */
const INDICES = 8, COLOURS = 9, DECLARATION = 0x88000;
const LINES = 2, LINE_STRIP = 3, STRIP = 5, FAN = 6;
const FILLMODE = 8, WIRE = 2;
/** D3DVERTEXELEMENT9 of a position in stream zero and a colour in stream one, and the end. */
const TWO_STREAMS = new Uint8Array(Uint32Array.of(
    0, 0x00000002, 1, 0x000a0004, 0xff, 17).buffer);

/**
 * The vertices each indexed draw names, of six in stream zero.
 *
 * @param {{ primitive: number, count: number, indices: number[], base?: number, wide?: boolean,
 *     wire?: boolean, colours?: number }} draw
 *     `colours`: a second stream, of so many vertices
 */
function named({ primitive, count, indices, base = 0, wide = false, wire = false, colours = 0 }){
    const gpu = createFakeDevice();
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true });
    const stride = colours ? 12 : 16;
    const fill = (/** @type {number} */ id, /** @type {ArrayBuffer} */ bytes)=>{
        probe.lock(id, 0, bytes.byteLength, 0).set(new Uint8Array(bytes));
        probe.unlock(id);
    };
    probe.createVertexBuffer(BUFFER, 6 * stride, 0, 0, 1);
    fill(BUFFER, new ArrayBuffer(6 * stride));
    const list = wide ? Uint32Array.from(indices) : Uint16Array.from(indices);
    probe.createIndexBuffer(INDICES, Math.ceil(list.byteLength / 4) * 4, 0, wide ? 102 : 101, 1);
    fill(INDICES, /** @type {ArrayBuffer} */ (list.buffer));
    /** @type {[string, ...number[]][]} */
    const vertices = [['SetFVF', POSITION_COLOUR]];
    /** In the order the calls name them. */
    const objects = [BUFFER, INDICES];
    if (colours)
    {
        probe.createVertexBuffer(COLOURS, colours * 4, 0, 0, 1);
        fill(COLOURS, new ArrayBuffer(colours * 4));
        probe.createVertexDeclaration(DECLARATION, TWO_STREAMS);
        objects.unshift(DECLARATION, COLOURS);
        vertices.splice(0, 1, ['SetVertexDeclaration', 0],
            ['SetStreamSource', 1, 0, 0, 4]);
    }
    const words = ring(...vertices, ['SetStreamSource', 0, 0, 0, stride], ['SetIndices', 1],
        ['SetRenderState', FILLMODE, wire ? WIRE : 3],
        ['DrawIndexedPrimitive', primitive, base, 0, 6, 0, count]);
    probe.input.set(new Uint8Array(words.buffer));
    probe.replay(words.byteLength, objects);
    probe.flush();
    assert.deepEqual(gpu.errors, []);
    /** @type {any} */
    let bound;
    const draws = [];
    for (const call of /** @type {any[]} */ (gpu.calls))
    {
        if (call.op === 'setIndexBuffer')
        {
            const [buffer, format, offset = 0] = call.args
                ?? [call.buffer, call.format, call.offset];
            bound = new (format === 'uint32' ? Uint32Array : Uint16Array)(
                buffer.bytes.buffer, buffer.bytes.byteOffset + offset);
        }
        else if (call.op === 'drawIndexed')
        {
            const [many, , first = 0, from = 0] = call.args;
            draws.push([...bound.subarray(first, first + many)].map(index=>(index + from) | 0));
        }
    }
    return { draws, undrawn: probe.stats.undrawn ?? 0 };
}

test('an index past the vertices takes its own primitives away, and the GPU is given no such',
    ()=>{
        const FAR = 0xfff0;
        const cases = /** @type {[string, Parameters<typeof named>[0], number[]][]} */ ([
            ['none is past', { primitive: TRIANGLES, count: 2, indices: [0, 1, 2, 3, 4, 5] },
                [0, 1, 2, 3, 4, 5]],
            ['a list', { primitive: TRIANGLES, count: 2, indices: [0, 1, FAR, 3, 4, 5] },
                [3, 4, 5]],
            ['a list by its base', { primitive: TRIANGLES, count: 2, base: 1,
                indices: [0, 1, 2, 3, 4, 5] }, [1, 2, 3]],
            ['a wide list', { primitive: TRIANGLES, count: 2, wide: true,
                indices: [0x7fffffff, 1, 2, 3, 4, 5] }, [3, 4, 5]],
            ['a wide index past what is signed', { primitive: TRIANGLES, count: 2, wide: true,
                indices: [0xffffffff, 1, 2, 3, 4, 5], base: 1 }, []],
            ['before the first', { primitive: TRIANGLES, count: 2, base: -1,
                indices: [0, 1, 2, 3, 4, 5] }, [2, 3, 4]],
            ['a strip, its odd triangle turned', { primitive: STRIP, count: 4,
                indices: [FAR, 1, 2, 3, 4, 5] }, [1, 3, 2, 2, 3, 4, 3, 5, 4]],
            ['a fan', { primitive: FAN, count: 3, indices: [0, 1, 2, 3, FAR] },
                [0, 1, 2, 0, 2, 3]],
            ['lines', { primitive: LINES, count: 2, indices: [0, FAR, 2, 3] }, [2, 3]],
            ['a line strip', { primitive: LINE_STRIP, count: 4, indices: [0, 1, FAR, 3, 4] },
                [0, 1, 3, 4]],
            ['triangles as their edges', { primitive: TRIANGLES, count: 2, wire: true,
                indices: [0, 1, 2, 3, 4, FAR] }, [0, 1, 1, 2, 2, 0]],
            ['a second stream that ends first', { primitive: TRIANGLES, count: 2, colours: 4,
                indices: [0, 1, 2, 3, 4, 5] }, [0, 1, 2]],
        ]);
        for (const [what, draw, expected] of cases)
        {
            const { draws, undrawn } = named(draw);
            assert.deepEqual(draws, expected.length ? [expected] : [], what);
            assert.equal(undrawn, expected.length ? 0 : 1, what);
        }
    });
