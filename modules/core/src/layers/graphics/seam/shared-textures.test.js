/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A texture one API made shared and the other opened, Direct3D 9Ex and Direct3D 11, over one GPU
 * (Wine's d3d11 test_shared_resource_d3d9 and d3d9ex test_shared_handle).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { machineHere } from '../remote/drawn-here.fixture.js';
import { D3DERR_INVALIDCALL, D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3DUSAGE, D3D_OK }
    from '../d3d9/constants.js';
import { D3D10_BIND, D3D10_RESOURCE_MISC, D3D10_USAGE, DXGI_FORMAT, E_INVALIDARG, S_OK }
    from '../d3d10/constants.js';

const SHARED = Object.freeze({ Width: 64, Height: 48, MipLevels: 1, ArraySize: 1,
    Format: DXGI_FORMAT.B8G8R8A8_UNORM, SampleDesc: { Count: 1, Quality: 0 },
    Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.RENDER_TARGET | D3D10_BIND.SHADER_RESOURCE,
    CPUAccessFlags: 0, MiscFlags: D3D10_RESOURCE_MISC.SHARED });

function machine(){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 });
    /** @type {string[]} */
    const said = [];
    const here = machineHere({ gpu,
        divergence: (api, detail)=>void said.push(`${api}: ${detail}`) });
    /** @type {any} */
    const made = { wantDevice: true, wantContext: true };
    assert.equal(here.createDirect3D10({ backend, createSampler: ()=>({}) })
        .CreateDevice11(null, 1, null, 0, [0xb000], made), S_OK);
    assert.equal(here.createDirect3D9({ backend }).CreateDevice({
        swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 64,
        backBufferHeight: 48, backBufferFormat: D3DFMT.X8R8G8B8 }, made9, 0, {}, true), D3D_OK);
    return { gpu, said, eleven: made.device, context: made.context, nine: made9.device,
        /** The textures of the shared kind the GPU has, the back buffer not among them. */
        textures: ()=>gpu.calls.filter(call=>call.op === 'createTexture'
            && call.descriptor.size[0] === 64 && call.descriptor.format === 'bgra8unorm'
            && call.descriptor.label !== 'target'
            && !call.texture.destroyed) };
}
/** What the last Direct3D 9 device is answered in. @type {{ device?: any }} */
const made9 = {};

test('a texture Direct3D 11 made shared is one Direct3D 9Ex texture too, and one of the GPU\'s',
    ()=>{
        const { eleven, nine, textures, said } = machine();
        /** @type {{ resource?: any, handle?: number, texture?: any }} */
        const out = {};
        assert.equal(eleven.CreateTexture2D(SHARED, null, out), S_OK);
        const { resource } = out;
        assert.equal(resource.GetSharedHandle(out), S_OK);
        const key = /** @type {number} */ (out.handle);
        assert.equal(nine.OpenSharedResource(key, 64, 48, 1, D3DUSAGE.RENDERTARGET,
            D3DFMT.A8R8G8B8, {}), D3D_OK);
        assert.equal(textures().length, 1, 'one texture behind both');
        // Its size, levels and format are the share's.
        for (const [width, levels, format] of [[32, 1, D3DFMT.A8R8G8B8], [64, 2, D3DFMT.A8R8G8B8],
            [64, 1, D3DFMT.A16B16G16R16F]])
        {
            assert.equal(nine.OpenSharedResource(key, width, 48, levels, 0, format, {}),
                D3DERR_INVALIDCALL);
        }
        assert.equal(said.length, 3);
        // Neither takes it from under the other.
        resource.release();
        assert.equal(textures().length, 1, 'held by the device that opened it');
        assert.equal(nine.OpenSharedResource(key, 64, 48, 1, 0, D3DFMT.A8R8G8B8, {}), D3D_OK);
    });

test('a texture Direct3D 9Ex made shared is opened by Direct3D 11 to sample and to draw into',
    async()=>{
        const { eleven, context, nine, textures } = machine();
        /** @type {{ resource?: any, texture?: any, desc?: any }} */
        const out = {};
        assert.equal(nine.CreateTexture(64, 48, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.DEFAULT, out),
            D3D_OK);
        const key = nine.ShareResource(out.texture, 64, 48, D3DFMT.A8R8G8B8);
        assert.equal((key & 0xc0000000) >>> 0, 0xc0000000, 'a legacy handle');
        assert.equal(eleven.OpenSharedResource(key, out), S_OK);
        const { desc } = out.resource;
        assert.deepEqual({ ...desc, SampleDesc: { ...desc.SampleDesc } }, SHARED);
        assert.equal(textures().length, 1);
        out.texture.release();
        assert.equal(nine.Present(), D3D_OK);
        await nine.idle();
        assert.equal(textures().length, 1, 'the maker is gone, and what was opened draws on');
        out.resource.release();
        assert.equal(eleven.OpenSharedResource(key, {}), E_INVALIDARG, 'gone with the last');
        context.Flush();
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(textures().length, 0);
    });

test('a kind or a format only one API has is a handle, and opened by none that has it not', ()=>{
    const { eleven, nine, said } = machine();
    /** @type {{ surface?: any, texture?: any }} */
    const out = {};
    assert.equal(nine.CreateDepthStencilSurface(64, 48, D3DFMT.D24S8, out), D3D_OK);
    const depth = nine.ShareResource(out.surface);
    assert.equal(nine.CreateTexture(64, 48, 1, 0, D3DFMT.R5G6B5, D3DPOOL.DEFAULT, out), D3D_OK);
    const packed = nine.ShareResource(out.texture, 64, 48, D3DFMT.R5G6B5);
    assert.notEqual(depth, packed);
    assert.equal(eleven.OpenSharedResource(depth, {}), E_INVALIDARG);
    assert.equal(eleven.OpenSharedResource(packed, {}), E_INVALIDARG);
    assert.equal(nine.OpenSharedResource(packed, 64, 48, 1, 0, D3DFMT.R5G6B5, {}), D3D_OK);
    assert.ok(said.length > 0 && said.every(line=>line.startsWith('Direct3D')), 'said');
});

test('what Direct3D 9 draws into a shared texture is sent before the next call of another', ()=>{
    const { gpu, nine } = machine();
    /** @type {any} */
    const out = {};
    assert.equal(nine.CreateTexture(64, 48, 1, D3DUSAGE.RENDERTARGET, D3DFMT.A8R8G8B8,
        D3DPOOL.DEFAULT, out), D3D_OK);
    nine.ShareResource(out.texture, 64, 48, D3DFMT.A8R8G8B8);
    assert.equal(out.texture.GetSurfaceLevel(0, out), D3D_OK);
    assert.equal(nine.SetRenderTarget(0, out.surface), D3D_OK);
    const before = gpu.of('submit').length;
    assert.equal(nine.Clear(0, null, 1, 0xff112233, 1, 0), D3D_OK);
    assert.equal(gpu.of('submit').length, before + 1, 'with no Present');
});
