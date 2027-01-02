/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A frame a program never presents: one texture written again before each draw. Each draw samples
 * what was written for it, as in a run that presents after each, and what waits to be sent to the
 * GPU does not grow with the frame.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3D_OK } from './constants.js';
import { D3DPT } from '../d3d8/constants.js';
import { machineHere } from '../remote/drawn-here.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { FVF } from '../webgpu/internal/vertexformat.js';
import { RECORDING_BYTES } from '../internal/recorded.js';
import { testScratch } from '../../cache/testing.fixture.js';

const RAM_BASE = 0x40000000;
const SIDE = 1024;
const LEVEL = SIDE * SIDE * 4;
const ROUNDS = 24;
const ok = (/** @type {number} */ value)=>assert.equal(value, D3D_OK);

/**
 * The rounds drawn: what each draw found in its texture, and the most the buffers held at once.
 *
 * @param {boolean} presents
 */
async function run(presents){
    const gpu = createFakeDevice();
    const here = machineHere({ gpu, base: RAM_BASE, ramBytes: 16 << 20 });
    /** What filled the level at each draw, in the queue's order: its first byte. @type {number[]} */
    const seen = [];
    let level = 0, held = 0, most = 0;
    const { calls } = gpu;
    calls.push = (/** @type {any[]} */ ...made)=>{
        for (const call of made)
        {
            // Texels wait in a buffer of their own from where it is filled until they are copied.
            held += call.op === 'unmap' ? call.size : 0;
            most = Math.max(most, held);
            if (call.op === 'writeTexture' && call.bytes.length >= LEVEL)
            {
                level = call.bytes[0];
            }
            else if (call.op === 'copyBufferToTexture')
            {
                level = call.source.buffer.bytes[call.source.offset ?? 0];
                held -= LEVEL;
            }
            call.op === 'draw' && seen.push(level);
        }
        return Array.prototype.push.apply(calls, made);
    };
    const backend = createBackend({ scratches: testScratch, device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 });
    let free = RAM_BASE;
    const direct3D = here.createDirect3D9({ backend,
        allocate: (/** @type {number} */ bytes)=>{
            const address = free;
            free += bytes + 0x100;
            return address;
        } });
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
    /** @type {{ pBits?: number }} */
    const locked = {};
    const triangle = new Uint8Array(3 * 20);
    for (let round = 1; round <= ROUNDS; round++)
    {
        ok(texture.LockRect(0, locked, null, 0));
        here.guest.setBytes(/** @type {number} */ (locked.pBits),
            new Uint8Array(LEVEL).fill(round));
        ok(texture.UnlockRect(0));
        ok(device.BeginScene());
        ok(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, triangle, 20));
        ok(device.EndScene());
        if (presents)
        {
            ok(await device.Present());
            await device.idle();
        }
    }
    ok(await device.Present());
    await device.idle();
    assert.deepEqual(gpu.errors, []);
    return { most, seen };
}

test('a frame never presented is sent once what waits for it is its fill, each draw with the'
    + ' texels written for it', async()=>{
    const shown = await run(true);
    const long = await run(false);
    assert.deepEqual(shown.seen, Array.from({ length: ROUNDS }, (_, at)=>at + 1));
    assert.deepEqual(long.seen, shown.seen);
    assert.ok(long.most >= LEVEL && long.most <= RECORDING_BYTES + LEVEL,
        `${long.most} bytes of texels waited`);
});
