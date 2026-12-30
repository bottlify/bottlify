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
        { recordedPackets: recorded, batchSubmits: true, undrawn: ()=>{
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
