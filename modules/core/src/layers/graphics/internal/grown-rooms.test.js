/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Rooms held while the run's memory grows: a shared memory has another buffer at each length, and
 * each buffer a view hangs on is counted whole by the engine. Once the memory stands, every view
 * a holder answers for, and every one made of those by the owners that keep them, is on the
 * buffer it has now, over the same bytes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createMemory } from '@bottlify/cellar';
import { RENEW_MS, createReserve, createScratches } from '../../cache/scratch.js';
import { createUniformArena } from '../d3d8/render.js';
import { D3D11CreateDevice } from '../d3d10/device.js';
import { S_OK } from '../d3d10/constants.js';
import { createDynamicBuffer } from '../webgpu/internal/buffers.js';
import { createUniformPool } from '../webgpu/internal/bindings.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';

/** A run's memory with rooms placed in it, and its growing. */
const grown = async()=>{
    const { memory, place } = await createMemory({ memory: { hot: 8 << 20, reserve: 64 << 20 } });
    const scratches = createScratches((_key, length)=>{
        // It may grow the memory: the buffer is read after.
        const at = place(length);
        return { bytes: new Uint8Array(memory.buffer, at, length), release: ()=>{}, memory };
    });
    return { memory, scratches };
};

test('rooms held across ten growths of the memory hang on one buffer once it stands, whether or'
    + ' not anyone read them, their bytes as they were', async t=>{
    t.mock.timers.enable({ apis: ['setInterval'] });
    const { memory, scratches } = await grown();
    const holds = [];
    /** @type {import('../../cache/scratch.js').Scratch[]} */
    const kept = [];
    /** @type {[number, ArrayBufferLike][]} */
    const told = [];
    for (let k = 0; k < 10; k++)
    {
        const held = scratches.hold('resource', 1000 + k);
        held.bytes.fill(k + 1);
        held.renewed = buffer=>told.push([k, buffer]);
        const scratch = scratches.scratch('staging');
        scratch.bytes(500 + k).fill(k + 101);
        holds.push(held);
        kept.push(scratch);
        scratches.hold('spare', 300).release();
        memory.grow(16);
        t.mock.timers.tick(RENEW_MS);
    }
    assert.ok(new Set(holds.map(held=>held.bytes.buffer)).size > 5, 'a buffer a growth');
    assert.equal(told.length, 0, 'nothing made anew while it grows');
    t.mock.timers.tick(RENEW_MS);
    const now = memory.buffer;
    assert.deepEqual(told.map(([k])=>k).sort(), holds.map((_, k)=>k), 'each owner told once');
    assert.ok(told.every(([, buffer])=>buffer === now));
    holds.forEach((held, k)=>{
        assert.ok(held.bytes.buffer === now);
        assert.equal(held.bytes.length, 1000 + k);
        assert.ok(held.bytes.every(byte=>byte === k + 1));
        assert.ok(kept[k].bytes(500 + k).buffer === now);
        assert.ok(kept[k].bytes(500 + k).every(byte=>byte === k + 101));
    });
    assert.ok(scratches.hold('spare', 300).bytes.buffer === now, 'a spare one too');
    const views = holds.map(held=>held.bytes);
    t.mock.timers.tick(5 * RENEW_MS);
    assert.ok(holds.every((held, k)=>held.bytes === views[k]), 'made once');
    scratches.releaseAll();
});

test('a holder with nothing held looks no more, and looks again once it holds', async t=>{
    t.mock.timers.enable({ apis: ['setInterval'] });
    const { memory, scratches } = await grown();
    const big = scratches.hold('big', 1 << 20);
    big.release();
    t.mock.timers.tick(RENEW_MS);
    const held = scratches.hold('later', 5000);
    memory.grow(16);
    t.mock.timers.tick(2 * RENEW_MS);
    assert.ok(held.bytes.buffer === memory.buffer);
    scratches.releaseAll();
});

test('a reserve keeps no view of its room', async()=>{
    const { memory } = await grown();
    /** @type {WeakRef<Uint8Array>[]} */
    const made = [];
    const reserve = createReserve((_key, length)=>{
        const bytes = new Uint8Array(memory.buffer, 0, length);
        made.push(new WeakRef(bytes));
        return { bytes, release: ()=>{}, memory };
    });
    reserve.keep();
    assert.equal(reserve.figures().held, true);
    await new Promise(done=>setTimeout(done));
    setFlagsFromString('--expose-gc');
    runInNewContext('gc')();
    assert.equal(made[0].deref(), undefined);
});

test('what owners made of their rooms is on the memory\'s buffer too: a frame\'s uniform blocks, a'
    + ' uniform page, a dynamic buffer\'s copy and a command list\'s arguments', async t=>{
    t.mock.timers.enable({ apis: ['setInterval'] });
    const { memory, scratches } = await grown();
    const gpu = createFakeDevice();
    const arena = createUniformArena(1024, scratches.hold);
    const block = arena.block(8);
    block.floats.fill(3);
    const pool = createUniformPool({ device: gpu.device, queue: gpu.queue, usage: 0x4c,
        staging: scratches.scratch('uniforms'), nextPage: ()=>scratches.scratch('uniforms') });
    const slot = pool.recording().reserve(8);
    const floats = slot.floats();
    floats.fill(5);
    const buffer = createDynamicBuffer({ device: gpu.device, queue: gpu.queue, size: 1024,
        usage: 0x28, room: scratches.scratch('dynamic') });
    const lock = buffer.lock(0, 64, 0);
    lock.data.fill(7);
    buffer.unlock(lock);
    // Held as the memory grows, and written after.
    const open = buffer.lock(64, 64, 0);
    /** @type {import('../d3d10/device.js').DeviceRequest11} */
    const out = { wantDevice: true, wantContext: true };
    assert.equal(D3D11CreateDevice(null, 1, null, 0, null, out, { holds: scratches.hold }), S_OK);
    /** @type {{ context?: any, list?: any }} */
    const made = {};
    assert.equal(out.device.CreateDeferredContext(0, made), S_OK);
    const resource = { addRef: ()=>1, release: ()=>1 };
    made.context.UpdateSubresource(resource, 0, null, new Uint8Array(128).fill(9), 128, 128);
    assert.equal(made.context.FinishCommandList(false, made), S_OK);
    memory.grow(16);
    t.mock.timers.tick(2 * RENEW_MS);
    const now = memory.buffer;
    /** @type {Uint8Array[]} */
    const played = [];
    out.device.UpdateSubresource = (/** @type {any[]} */ ...args)=>void played.push(args[3]);
    out.context.ExecuteCommandList(made.list, false);
    assert.ok(played[0].buffer === now);
    assert.deepEqual([...played[0]], new Array(128).fill(9));
    assert.ok(block.floats.buffer === now);
    assert.deepEqual([...block.floats], new Array(8).fill(3));
    assert.ok(arena.block(8).floats.buffer === now);
    assert.ok(slot.floats().buffer === now);
    assert.deepEqual([...slot.floats()], [...floats]);
    assert.ok(pool.address(floats), 'a view a recording has from before is still its own');
    assert.ok(open.bytes.buffer === now && open.data.buffer === now);
    buffer.unlock(open);
    assert.ok(open.bytes.buffer !== now, 'a lock ended keeps nothing');
    assert.ok(buffer.bytes(0, 64).buffer === now);
    assert.ok(buffer.bytes(0, 64).every((/** @type {number} */ byte)=>byte === 7));
    scratches.releaseAll();
});
