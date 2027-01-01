/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the layer III decoder in Rust against the one in JavaScript: seeded streams of every
 * version, rate, channel mode and block kind, mixed, damaged and sought in, give the same samples
 * and the same answers, and carry the same state on, to the bit.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../scripts/build-rust-bytes.mjs';
import { roomIn } from '../output/sound.fixture.js';
import { SOURCE_SHA256 } from './layer3.bytes.js';
import { frameConfigurations, makeStream } from './layer3-frames.fixture.js';
import { decodeLayer3 } from './layer3.fixture.js';
import { LAYER3_STATE_BYTES, createLayer3, resetLayer3 } from './layer3.js';

const ROUNDS = 5;
const FRAMES = 6;
/** What of a state is carried to the next frame: its head, and the overlap and synthesis buffer. */
const CARRIED = [[0, 32], [2816, 15616]];
const RESERVOIR = 20224;
const MOST_SAMPLES = 2304;

/** @param {number} seed @returns {(below: number) => number} */
const numbers = seed=>below=>{
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    return Math.floor((seed >>> 8) / 2 ** 24 * below);
};

/** What a state carries. @param {Uint8Array} state */
const carried = state=>[...CARRIED.map(([from, to])=>state.slice(from, to)),
    state.slice(RESERVOIR, RESERVOIR + new Int32Array(state.buffer, state.byteOffset, 1)[0])];

/** A frame as a broken file has it. @param {Uint8Array} frame @param {(below: number) => number} pick */
const damaged = (frame, pick)=>{
    const bytes = frame.slice();
    for (let count = 1 + pick(6); count > 0; count--)
    {
        // Past the header, which says what the bytes are at all.
        bytes[4 + pick(pick(2) ? 36 : bytes.length - 4)] ^= 1 << pick(8);
    }
    return pick(8) ? bytes : bytes.subarray(0, 4 + pick(bytes.length - 4));
};

test('the bytes are of the source: node modules/core/scripts/build-rust-bytes.mjs', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.layer3));
});

for (const address of ['i32', 'i64'])
{
    test('a stream decodes in Rust as in JavaScript, whole, damaged or sought in, over a memory'
        + ` of ${address} addresses`, async()=>{
        const reserve = address === 'i64' ? 2 ** 32 : 0;
        const run = await createMemory({ memory: { hot: 64 << 20, reserve }, threads: 4 });
        assert.equal(run.address, address);
        const { decode } = createLayer3(()=>run);
        /** @param {number} bytes */
        const room = bytes=>roomIn(bytes, run);
        const states = [new Uint8Array(LAYER3_STATE_BYTES), room(LAYER3_STATE_BYTES)];
        const spare = room(MOST_SAMPLES * 2 + 4);
        const samples = [new Int16Array(MOST_SAMPLES), new Int16Array(spare.buffer,
            spare.byteOffset + 2, MOST_SAMPLES)];
        const done = { decoded: 0, silent: 0, clipped: 0 };
        const configurations = frameConfigurations();
        for (let round = 0; round < ROUNDS; round++)
        {
            configurations.forEach((configuration, index)=>{
                const pick = numbers(round * 1000 + index);
                // A seek forgets; a program that reads on with another file's frames does not.
                pick(3) && states.forEach(resetLayer3);
                for (const { frame } of makeStream(configuration, round * 97 + index, FRAMES))
                {
                    const bytes = pick(3) ? frame : damaged(frame, pick);
                    samples.forEach(each=>each.fill(-7));
                    const [one, two] = [decodeLayer3, decode].map((each, which)=>
                        each(states[which], bytes, 0, bytes.length, samples[which]));
                    const where = `${JSON.stringify(configuration)}, round ${round}`;
                    assert.equal(two, one, where);
                    assert.deepEqual(samples[1], samples[0], where);
                    assert.deepEqual(carried(states[1]), carried(states[0]), where);
                    done[one ? 'decoded' : 'silent']++;
                    done.clipped += samples[0].includes(32767) ? 1 : 0;
                }
            });
        }
        for (const [what, count] of Object.entries(done))
        {
            assert.ok(count > 50, `${what}: ${count}`);
        }
    });
}
