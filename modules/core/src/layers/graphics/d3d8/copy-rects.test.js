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
import { D3DERR_INVALIDCALL } from '../d3d9/constants.js';
import { D3DCLEAR, D3DFMT, D3DPOOL, D3DPT, D3DSWAPEFFECT, D3DUSAGE, D3D_OK } from './constants.js';
import { FVF } from '../webgpu/internal/vertexformat.js';

const BASE = 0x40000000;
const SIDE = 8;

/** @param {number} format @param {'createDirect3D8' | 'createDirect3D9'} [api] */
function device(format, api = 'createDirect3D8'){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    let next = BASE;
    /** @type {any} */
    const made = {};
    const here = machineHere({ gpu, base: BASE });
    assert.equal(here[api]({ backend,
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

test('StretchRect of Direct3D 9 refuses what CopyRects of 8 takes, and copies nothing', async()=>{
    const { gpu, device: d3d } = device(D3DFMT.X8R8G8B8, 'createDirect3D9');
    /** @type {any} */
    const out = {};
    assert.equal(d3d.GetRenderTarget(0, out), D3D_OK);
    const target = out.surface;
    for (const [usage, hr] of [[0, D3DERR_INVALIDCALL], [D3DUSAGE.RENDERTARGET, D3D_OK]])
    {
        const { surface } = levelOf(d3d, D3DFMT.X8R8G8B8, usage, D3DPOOL.DEFAULT);
        assert.equal(d3d.StretchRect(target, null, surface, null, 1), hr, `usage ${usage}`);
        assert.equal(d3d.Present(), D3D_OK);
        await d3d.idle();
        assert.equal(gpu.of('copyTextureToTexture').length, Number(hr === D3D_OK));
    }
    assert.deepEqual(gpu.errors, []);
});
