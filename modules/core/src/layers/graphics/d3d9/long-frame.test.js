/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A frame a program never presents: one texture written again before each draw, whose every
 * draw waits with texels of its own. The renderer of Direct3D 7 to 9 sends what it recorded
 * once that holds its fill (`internal/recorded.js`), and each draw still samples what was
 * written for it, as in a run that presents after each.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3D_OK } from './constants.js';
import { D3DPT } from '../d3d8/constants.js';
import { createDirect3D9 } from './device.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { FVF } from '../webgpu/internal/vertexformat.js';
import { RECORDING_BYTES } from '../internal/recorded.js';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';

const RAM_BASE = 0x40000000;
const SIDE = 1024;
const LEVEL = SIDE * SIDE * 4;
const ROUNDS = 24;
const ok = (/** @type {number} */ value)=>assert.equal(value, D3D_OK);

/**
 * The rounds drawn: what each draw found in its texture, and the most the texels waiting held.
 *
 * @param {boolean} presents
 */
async function run(presents){
    const gpu = createFakeDevice();
    /** What a staging buffer was unmapped with, its first byte. @type {Map<any, number>} */
    const staged = new Map();
    /** What filled the level at each draw, in the queue's order: a byte, or a buffer. @type {any[]} */
    const seen = [];
    /** @type {any} */
    let level = 0;
    const { calls } = gpu;
    calls.push = (/** @type {any[]} */ ...made)=>{
        for (const call of made)
        {
            call.op === 'unmap' && staged.set(call.buffer, call.bytes[0]);
            level = call.op === 'writeTexture' ? call.bytes[0]
                : call.op === 'copyBufferToTexture' ? call.source.buffer : level;
            call.op === 'draw' && seen.push(level);
        }
        return Array.prototype.push.apply(calls, made);
    };
    const backend = createBackend({ scratches: testScratch, device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 });
    const ram = new Uint8Array(16 << 20);
    let free = RAM_BASE + (1 << 20);
    const direct3D = createDirect3D9({
        ...deviceRooms(),
        backend,
        guest: portOver(ram, {}, 4, RAM_BASE),
        createSampler: descriptor=>({ kind: 'sampler', descriptor }),
        allocate: bytes=>{
            const address = free;
            free += bytes + 0x100;
            return address;
        },
    });
    /** @type {{ device?: any }} */
    const out = {};
    ok(direct3D.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 32, backBufferHeight: 32, backBufferFormat: D3DFMT.X8R8G8B8 }, out));
    const { device } = out;
    /** @type {{ texture?: any }} */
    const made = {};
    ok(device.CreateTexture(SIDE, SIDE, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, made));
    const { texture } = made;
    ok(device.SetTexture(0, texture));
    ok(device.SetFVF(FVF.XYZ | (1 << FVF.TEXCOUNT_SHIFT)));
    let most = 0;
    let waits = 0;
    /** @type {{ pBits?: number }} */
    const locked = {};
    const triangle = new Uint8Array(3 * 20);
    for (let round = 1; round <= ROUNDS; round++)
    {
        ok(texture.LockRect(0, locked, null, 0));
        const at = /** @type {number} */ (locked.pBits) - RAM_BASE;
        ram.fill(round, at, at + LEVEL);
        ok(texture.UnlockRect(0));
        ok(device.BeginScene());
        ok(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle, 20));
        ok(device.EndScene());
        const { plainBytes, cachedBytes } = device.diagnostics().keptTexels;
        most = Math.max(most, plainBytes + cachedBytes);
        if (presents)
        {
            ok(await device.Present());
            await device.idle();
        }
        // As the graphics worker does between two batches of the ring.
        const sent = direct3D.filled();
        if (sent)
        {
            waits++;
            await sent;
        }
    }
    ok(await device.Present());
    await device.idle();
    assert.deepEqual(device.diagnostics().failures, []);
    return { most, waits, seen: seen.map(from=>staged.get(from) ?? from),
        filled: device.diagnostics().filled };
}

test('a frame never presented is sent once its recording holds its fill, each draw with the'
    + ' texels written for it', async()=>{
    const shown = await run(true);
    const long = await run(false);
    assert.ok(long.most <= RECORDING_BYTES + LEVEL, `${long.most} bytes of texels waited`);
    assert.ok(long.filled > 0 && long.waits === long.filled, 'each sending is waited for');
    assert.equal(shown.filled, 0, 'a frame shown each round is never full');
    assert.deepEqual(shown.seen, Array.from({ length: ROUNDS }, (_, at)=>at + 1));
    assert.deepEqual(long.seen, shown.seen);
});
