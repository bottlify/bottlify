/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { machineHere } from '../remote/drawn-here.fixture.js';
import { D3D8_COMMANDS } from './commands.js';
import { D3DCLEAR, D3DFMT, D3DLOCK, D3DPOOL, D3DPT, D3DSWAPEFFECT, D3DUSAGE,
    D3D_OK } from './constants.js';
import { FVF } from '../webgpu/internal/vertexformat.js';

const BASE = 0x40000000;
const SIDE = 8;

/** @param {number} format */
function device(format){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    let next = BASE;
    /** @type {any} */
    const made = {};
    const here = machineHere({ gpu, base: BASE });
    assert.equal(here.createDirect3D8({ backend,
        allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += bytes + 0x100;
            return at;
        } }).CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: SIDE, backBufferHeight: SIDE, backBufferFormat: format }, made), D3D_OK);
    return { gpu, here, device: made.device };
}

/** @param {any} d3d @param {number} format @param {number} usage @param {number} pool */
const levelOf = (d3d, format, usage, pool)=>{
    /** @type {any} */
    const out = {};
    assert.equal(d3d.CreateTexture(SIDE, SIDE, 1, usage, format, pool, out), D3D_OK);
    assert.equal(out.texture.GetSurfaceLevel(0, out), D3D_OK);
    return { texture: out.texture, surface: out.surface };
};
const INTO = { 'a plain texture': [0, D3DPOOL.DEFAULT], 'a managed texture': [0, D3DPOOL.MANAGED],
    'a target': [D3DUSAGE.RENDERTARGET, D3DPOOL.DEFAULT] };

// Direct3D 8 copies between any two surfaces of one format: what was drawn goes into a texture
// that is no target, as a game's blur or water has it.
for (const [name, format] of Object.entries({ X8R8G8B8: D3DFMT.X8R8G8B8, R5G6B5: D3DFMT.R5G6B5,
    X1R5G5B5: D3DFMT.X1R5G5B5 }))
{
    for (const [into, [usage, pool]] of Object.entries(INTO))
    {
        test(`${name}: CopyRects takes a part of what was drawn into ${into}`, async()=>{
            const { gpu, here, device: d3d } = device(format);
            const { texture, surface } = levelOf(d3d, format, usage, pool);
            /** @type {any} */
            const out = {};
            assert.equal(d3d.GetRenderTarget(out), D3D_OK);
            d3d.BeginScene();
            assert.equal(d3d.Clear(0, null, D3DCLEAR.TARGET, 0xffff00ff, 1, 0), D3D_OK);
            d3d.EndScene();
            const rect = { left: 1, top: 2, right: 5, bottom: 6 };
            const held = {};
            assert.equal(await d3d.CopyRects(out.surface, [rect], 1, surface, [{ x: 3, y: 0 }],
                held), D3D_OK);
            here.applyMoves(held);
            d3d.BeginScene();
            assert.equal(d3d.SetTexture(0, texture), D3D_OK);
            assert.equal(d3d.SetVertexShader(FVF.XYZRHW | 1 << FVF.TEXCOUNT_SHIFT), D3D_OK);
            assert.equal(d3d.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(72), 24),
                D3D_OK);
            d3d.EndScene();
            assert.equal(d3d.Present(), D3D_OK);
            await d3d.idle();
            assert.deepEqual(gpu.errors, []);
            const sampled = gpu.of('setBindGroup').flatMap((/** @type {any} */ call)=>
                (call.group?.entries ?? []).map((/** @type {any} */ one)=>one.resource?.texture))
                .filter(one=>one?.bytes && one.width !== 1).at(-1);
            const at = (/** @type {number} */ x, /** @type {number} */ y)=>
                [...sampled.bytes.subarray((y * SIDE + x) * 4, (y * SIDE + x) * 4 + 3)].join();
            assert.deepEqual([at(3, 0), at(6, 3), at(2, 0), at(3, 4)],
                ['255,0,255', '255,0,255', '0,0,0', '0,0,0'], 'there, and nowhere else');
        });
    }
}

// What is drawn by the command ring says nothing to the device's own calls.
test('a target read, drawn over by the command ring and read again gives the second picture', async()=>{
    const { here, device: d3d } = device(D3DFMT.X8R8G8B8);
    const { surface } = levelOf(d3d, D3DFMT.X8R8G8B8, 0, D3DPOOL.SYSTEMMEM);
    /** @type {any} */
    const out = {};
    assert.equal(d3d.GetRenderTarget(out), D3D_OK);
    const seen = [];
    for (const colour of [0xffff0000, 0xff00ddee, 0xff00ff00])
    {
        const words = Uint32Array.of(D3D8_COMMANDS.commandSlot('Clear'), 32, 0, 0, D3DCLEAR.TARGET,
            colour, 0, 0);
        d3d.commands(new Uint8Array(words.buffer), []);
        const held = {};
        assert.equal(await d3d.CopyRects(out.surface, null, 0, surface, null, held), D3D_OK);
        here.applyMoves(held);
        /** @type {any} */
        const lock = {};
        assert.equal(await surface.LockRect(lock, null, D3DLOCK.READONLY), D3D_OK);
        seen.push(here.guest.u32(lock.pBits).toString(16));
        surface.UnlockRect();
    }
    assert.deepEqual(seen, ['ffff0000', 'ff00ddee', 'ff00ff00']);
});

for (const volume of [false, true])
{
    test(`each UpdateTexture of a ${volume ? 'volume' : 'texture'} is drawn with what it carried,`
        + ' and not with the one before', async()=>{
        const { gpu, here, device: d3d } = device(D3DFMT.X8R8G8B8);
        const made = (/** @type {number} */ pool)=>{
            /** @type {any} */
            const out = {};
            assert.equal(volume
                ? d3d.CreateVolumeTexture(SIDE, SIDE, 2, 1, 0, D3DFMT.X8R8G8B8, pool, out)
                : d3d.CreateTexture(SIDE, SIDE, 1, 0, D3DFMT.X8R8G8B8, pool, out), D3D_OK);
            return out.texture;
        };
        const from = made(D3DPOOL.SYSTEMMEM), to = made(D3DPOOL.DEFAULT);
        const seen = [];
        for (const value of [0x11, 0x22, 0x33])
        {
            /** @type {any} */
            const lock = {};
            assert.equal(volume ? from.LockBox(0, lock, null, 0) : from.LockRect(0, lock, null, 0),
                D3D_OK);
            here.guest.setBytes(lock.pBits,
                new Uint8Array(SIDE * SIDE * 4 * (volume ? 2 : 1)).fill(value));
            volume ? from.UnlockBox(0) : from.UnlockRect(0);
            const held = {};
            assert.equal(await d3d.UpdateTexture(from, to, held), D3D_OK);
            here.applyMoves(held);
            d3d.BeginScene();
            assert.equal(d3d.SetTexture(0, to), D3D_OK);
            d3d.SetVertexShader(FVF.XYZRHW | 1 << FVF.TEXCOUNT_SHIFT);
            assert.equal(d3d.DrawPrimitiveUP(D3DPT.TRIANGLELIST, 1, new Uint8Array(72), 24),
                D3D_OK);
            d3d.EndScene();
            await d3d.idle();
            const sampled = gpu.of('setBindGroup').flatMap((/** @type {any} */ call)=>
                (call.group?.entries ?? []).map((/** @type {any} */ one)=>one.resource?.texture))
                .filter(one=>one?.bytes && one.width !== 1).at(-1);
            seen.push(sampled.bytes[0]);
        }
        assert.deepEqual(seen, [0x11, 0x22, 0x33]);
        assert.deepEqual(gpu.errors, []);
    });
}
