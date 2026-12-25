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
import { portOver } from '../../../layers/memory/pointers.fixture.js';
import { deviceRooms } from '../../cache/testing.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { createShares } from '../internal/sharing.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { D3DERR_INVALIDCALL, D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3DUSAGE, D3D_OK }
    from '../d3d9/constants.js';
import { D3D11CreateDevice } from '../d3d10/device.js';
import { D3D10_BIND, D3D10_RESOURCE_MISC, D3D10_USAGE, DXGI_FORMAT, E_INVALIDARG, S_OK }
    from '../d3d10/constants.js';

const SHARED = Object.freeze({ Width: 64, Height: 48, MipLevels: 1, ArraySize: 1,
    Format: DXGI_FORMAT.B8G8R8A8_UNORM, SampleDesc: { Count: 1, Quality: 0 },
    Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.RENDER_TARGET | D3D10_BIND.SHADER_RESOURCE,
    CPUAccessFlags: 0, MiscFlags: D3D10_RESOURCE_MISC.SHARED });

function machine(){
    const rooms = deviceRooms();
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: rooms.scratches, device: gpu.device,
        queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 });
    const shares = createShares();
    /** @type {string[]} */
    const said = [];
    const divergence = (/** @type {string} */ api, /** @type {string} */ detail)=>
        said.push(`${api}: ${detail}`);
    const createSampler = ()=>({});
    /** @type {any} */
    const made = { wantDevice: true };
    const eleven = { ...rooms, backend, createSampler, divergence, sharing: shares.of(1, backend) };
    assert.equal(D3D11CreateDevice(null, 1, null, 0, [0xb000], made, eleven), S_OK);
    const d3d9 = createDirect3D9({ ...rooms, guest: portOver(new Uint8Array(1 << 20)), backend,
        createSampler, divergence, sharing: shares.of(2, backend) });
    assert.equal(d3d9.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 64, backBufferHeight: 48, backBufferFormat: D3DFMT.X8R8G8B8 }, made9, 0,
    {}, true), D3D_OK);
    return { gpu, said, eleven: made.device, nine: made9.device,
        /** The textures of the shared kind the GPU has. */
        textures: ()=>gpu.calls.filter(call=>call.op === 'createTexture'
            && call.descriptor.size.width === 64 && call.descriptor.format === 'bgra8unorm'
            && !call.texture.destroyed && /shared|texture2d/.test(call.descriptor.label ?? '')) };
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
            D3DFMT.A8R8G8B8, out), D3D_OK);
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
        const { eleven, nine, textures } = machine();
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
