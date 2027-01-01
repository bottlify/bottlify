/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machine, PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { D3DFMT, D3DERR_INVALIDCALL } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import '../../modules/core/src/layers/graphics/webgpu/internal/gpu-flags.fixture.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(){
    const { gpu, services } = machine({});
    return { services, gpuDevice: { ...gpu.device, queue: gpu.queue } };
}

/** @param {import('node:test').TestContext} t */
function played(t){
    const { services, gpuDevice } = setup();
    const backend = fakeBackend();
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h, /** @type {any} */ settings)=>createProbeSync(device, wasm, w, h, settings), ()=>{});
    t.after(factory.closeAll);
    /** @type {any} */
    const out = {};
    const root = factory.make({ ...services, backend, gpuDevice });
    assert.equal(root.CreateDevice({ ...PARAMETERS }, out), 0);
    const { device } = out;
    return { device, guest: services.guest, captures: backend.captures };
}

function fakeBackend(){
    /** @type {any[]} */
    const captures = [];
    return { captures, beginFrame(){
        let ended = false;
        /** @param {any} image @param {(pixels: Uint8Array) => void} consume */
        const snapshot = (image, consume)=>{
            captures.push(image);
            return async()=>{
                assert.equal(ended, true);
                const data = new Uint8Array(image.width * image.height * 4);
                data.fill(0x5a);
                consume(data);
            };
        };
        return { snapshot, end(){
            ended = true;
        } };
    } };
}

test('GetRenderTargetData reads the implicit backbuffer into guest bytes before Present',
    async t=>{
        const { device, guest, captures } = played(t);
        const /** @type {any} */ dst = {}, /** @type {any} */ src = {};
        assert.equal(device.GetRenderTarget(0, src), 0);
        assert.equal(device.CreateOffscreenPlainSurface(8, 8, D3DFMT.X8R8G8B8, 2, dst), 0);
        assert.equal(await device.GetRenderTargetData(src.surface, dst.surface), 0);
        assert.equal(captures.length, 1);
        assert.equal(captures[0].format, 'bgra8unorm');
        assert.equal(guest.view(dst.surface.base, 256).every(b=>b === 0x5a), true);
    });

test('GetRenderTargetData validates both surfaces before a GPU read', t=>{
    const { device, captures } = played(t);
    const /** @type {any} */ dst = {}, /** @type {any} */ src = {};
    assert.equal(device.GetRenderTarget(0, src), 0);
    assert.equal(device.CreateOffscreenPlainSurface(4, 8, D3DFMT.X8R8G8B8, 2, dst), 0);
    for (const [from, to] of [[null, dst.surface], [src.surface, null], [src.surface, src.surface],
        [dst.surface, src.surface], [src.surface, dst.surface]])
    {
        assert.equal(device.GetRenderTargetData(from, to), D3DERR_INVALIDCALL);
    }
    assert.equal(captures.length, 0);
});

test('GetRenderTargetData selects the mip of a non-current texture target', async t=>{
    const { device, captures } = played(t);
    const /** @type {any} */ dst = {}, /** @type {any} */ src = {}, /** @type {any} */ level = {};
    assert.equal(device.CreateTexture(8, 8, 3, 1, D3DFMT.A8R8G8B8, 0, src), 0);
    assert.equal(src.texture.GetSurfaceLevel(1, level), 0);
    assert.equal(device.CreateOffscreenPlainSurface(4, 4, D3DFMT.A8R8G8B8, 2, dst), 0);
    assert.equal(await device.GetRenderTargetData(level.surface, dst.surface), 0);
    const [{ mipLevel, layer, width, height }] = captures;
    assert.deepEqual([mipLevel, layer, width, height], [1, 0, 4, 4]);
});
