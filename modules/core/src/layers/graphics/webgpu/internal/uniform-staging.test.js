/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the uniform ring's copy on this side (`createUniformPool`'s
 * `staging`): seeded frames of blocks - floats, bytes, words, a block handed
 * again, one larger than the ring - laid by three pools whose copy is held in
 * the run's cache, held in rooms whose every grow is dirty memory a page into
 * a larger buffer, and made fresh each time a ring is, as before it had a
 * room. Every slot they answer and every byte every ring is written with must
 * be the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createUniformPool } from './bindings.js';
import { createFakeDevice } from './checked-device.fixture.js';
import { SETTLE_FRAMES, createScratches } from '../../../cache/scratch.js';
import { testCache } from '../../../cache/testing.fixture.js';

/** @param {number} seed */
const random = seed=>{
    let state = seed >>> 0;
    return (/** @type {number} */ below)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor((state / 2 ** 32) * below);
    };
};

/** @type {import('../../../cache/scratch.js').Scratch} */
const FRESH = { bytes: length=>new Uint8Array(length), release: ()=>{}, shown: ()=>{} };

/**
 * One seeded program run on a pool whose copy is `staging`: every slot, and
 * every ring's bytes after each frame.
 *
 * @param {number} seed @param {import('../../../cache/scratch.js').Scratch} staging
 */
function run(seed, staging){
    const next = random(seed);
    const gpu = createFakeDevice();
    const pool = createUniformPool({ device: gpu.device, queue: gpu.queue, usage: 0x48,
        capacity: 1024 << next(3), staging });
    /** @type {string[]} */
    const seen = [];
    /** @type {ArrayBufferView[]} */
    const kept = [];
    for (let frame = 0; frame < 12; frame++)
    {
        const blocks = 1 + next(40);
        for (let index = 0; index < blocks; index++)
        {
            const kind = next(8);
            const length = 4 * (1 + next(kind === 0 ? 1200 : 64));
            /** @type {ArrayBufferView} */
            let block;
            if (kind === 1 && kept.length > 0)
            {
                // The same block again in the frame: bound where it was laid.
                block = kept[next(kept.length)];
            }
            else if (kind < 4)
            {
                block = Float32Array.from({ length: length / 4 }, ()=>next(1 << 20) / 7);
            }
            else if (kind < 6)
            {
                block = Uint8Array.from({ length }, ()=>next(256));
            }
            else
            {
                block = Int32Array.from({ length: length / 4 }, ()=>next(2 ** 31));
            }
            kept.push(block);
            const slot = pool.allocate(block);
            seen.push(`${slot.buffer.label}:${slot.offset}:${slot.size}:${slot.dynamicOffset}`);
        }
        pool.flush();
        pool.endFrame();
        kept.length = 0;
        for (const call of gpu.of('createBuffer'))
        {
            const bytes = call.createBuffer.bytes ?? [];
            seen.push(`${call.descriptor.label}:${[...bytes].join(',')}`);
        }
        seen.push(`writes:${gpu.count('writeBuffer')}`);
    }
    return seen;
}

test('gate: the uniform ring is written the same from a copy held in the run\'s cache, '
    + 'from a dirty one and from a fresh one', async()=>{
    const cache = await testCache({ budget: 1 << 24, segmentBytes: 1 << 22 });
    const held = createScratches(cache.space('scratch').hold);
    // As the cache is: what was used before, but where zeros are asked.
    const dirty = createScratches((_key, length, options)=>({
        bytes: new Uint8Array(length + 4096).fill(options?.zero ? 0 : 0xcd).subarray(4096),
        release: ()=>{} }));
    for (let seed = 1; seed <= 12; seed++)
    {
        const fresh = run(seed, FRESH);
        assert.deepEqual(run(seed, held.scratch(`uniforms/${seed}`)), fresh, `held, seed ${seed}`);
        assert.deepEqual(run(seed, dirty.scratch(`uniforms/${seed}`)), fresh,
            `dirty, seed ${seed}`);
    }
    const figures = held.figures();
    assert.ok(figures.grows > 12 && figures.refused === 0, 'copies held in the run\'s cache');
});

test('a ring and the pages a burst left are let go of once the frames shown need far less, and '
    + 'every block still reads what was laid, one a recording kept through it too', async()=>{
    const LEAST = 4096;
    for (let seed = 1; seed <= 6; seed++)
    {
        const next = random(seed);
        const gpu = createFakeDevice();
        const cache = await testCache({ budget: 1 << 24, segmentBytes: 1 << 22 });
        const rooms = createScratches(cache.space('scratch').hold);
        const pool = createUniformPool({ device: gpu.device, queue: gpu.queue, usage: 0x48,
            capacity: LEAST,
            staging: rooms.scratch('uniforms'), nextPage: ()=>rooms.scratch('uniforms') });
        /** @type {{ recording: any, slot: any, wrote: Float32Array, until: number }[]} */
        let recorded = [];
        /** @param {any} buffer @param {number} at @param {ArrayBufferView} wrote @param {string} what */
        const reads = (buffer, at, wrote, what)=>assert.deepEqual(
            [...buffer.bytes.subarray(at, at + wrote.byteLength)],
            [...new Uint8Array(wrote.buffer, wrote.byteOffset, wrote.byteLength)],
            `seed ${seed}: ${what}`);
        const frame = (/** @type {number} */ index, /** @type {number} */ blocks)=>{
            const laid = [];
            for (let k = 0; k < blocks; k++)
            {
                const wrote = Float32Array.from({ length: 1 + next(64) }, ()=>next(1 << 20) / 7);
                if (next(8) === 0)
                {
                    const recording = pool.recording();
                    const slot = recording.reserve(wrote.length);
                    slot.floats().set(wrote);
                    recorded.push({ recording, slot, wrote, until: index + next(300) });
                    continue;
                }
                const { buffer, dynamicOffset } = pool.allocate(wrote);
                laid.push({ buffer, dynamicOffset, wrote });
            }
            pool.flush();
            laid.forEach(one=>reads(one.buffer, one.dynamicOffset, one.wrote, `frame ${index}`));
            recorded = recorded.filter(one=>{
                if (one.until > index)
                {
                    return true;
                }
                reads(one.slot.buffer, one.slot.dynamicOffset, one.wrote, `kept to ${index}`);
                one.recording.release();
                return false;
            });
            pool.endFrame();
            pool.shown();
        };
        for (let index = 0; index < 4; index++)
        {
            frame(index, 200 + next(200));
        }
        const burst = rooms.figures().heldBytes;
        for (let index = 4; index < 4 + 5 * SETTLE_FRAMES; index++)
        {
            frame(index, index % 97 === 0 ? 40 : 4);
        }
        recorded.forEach(one=>one.recording.release());
        recorded = [];
        for (let index = 0; index < 2 * SETTLE_FRAMES; index++)
        {
            frame(1000 + index, 0);
        }
        assert.ok(burst >= 16 * LEAST, `the burst took ${burst}`);
        assert.ok(rooms.figures().heldBytes <= LEAST, `${rooms.figures().heldBytes} kept`);
        assert.deepEqual(gpu.errors ?? [], []);
    }
});
