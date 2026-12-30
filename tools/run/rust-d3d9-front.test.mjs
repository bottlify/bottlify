/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { machine,
    PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { D3DERR_INVALIDCALL } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

/** @param {import('node:test').TestContext} t */
function setup(t){
    const { gpu, services } = machine({});
    // The test double exposes GPUTexture dimensions as extent.
    const make = gpu.device.createTexture.bind(gpu.device);
    gpu.device.createTexture = desc=>{
        const texture = make(desc);
        return Object.assign(texture, texture.extent);
    };
    /** @type {any} */
    const flags = {
        GPUBufferUsage: { COPY_SRC: 4, COPY_DST: 8, VERTEX: 32, INDEX: 16, UNIFORM: 64 },
        GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 },
        GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
    };
    for (const key in flags)
    {
        if (!/** @type {any} */ (globalThis)[key])
        {
            /** @type {any} */ (globalThis)[key] = flags[key];
            t.after(()=>delete /** @type {any} */ (globalThis)[key]);
        }
    }
    return { gpu, services,
        gpuDevice: { ...gpu.device, queue: gpu.queue, createSampler: services.createSampler } };
}

/** @param {import('node:test').TestContext} t */
function fixture(t, batchSubmits = false){
    const { gpu, services, gpuDevice } = setup(t);
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
            /** @type {any} */ settings)=>
            createProbeSync(device, wasm, w, h, { ...settings, batchSubmits }), ()=>{});
    t.after(factory.closeAll);
    /** @type {any} */
    const out = {};
    assert.equal(factory.make({ ...services, gpuDevice,
        watchWrites: ()=>({ brought: ()=>0, take: ()=>[] }) }).CreateDevice({ ...PARAMETERS },
        out), 0);
    /** @type {any} */
    const js = {};
    assert.equal(createDirect3D9(services).CreateDevice({ ...PARAMETERS }, js), 0);
    return { js: js.device, rust: out.device, services, gpu };
}

import { test } from 'node:test';
import { frontCases } from './d3d9-front-scenes.mjs';
for (const batch of [false, true])
{
    test('GetFrontBufferData keeps the shown image and each swap chain, batch='+batch, async t=>{
        const { js, rust, services, gpu }=fixture(t, batch);
        const expected=await frontCases(js, services.guest, PARAMETERS);
        const actual=await frontCases(rust, services.guest, PARAMETERS);
        for (const [index, row] of expected.entries())
        {
            assert.equal(row.hr, index<4?D3DERR_INVALIDCALL>>>0:0, row.name);
            assert.deepEqual(actual[index], row, row.name);
        }
        /** @param {any} name */
        const data=name=>actual.find(v=>v.name===name).bytes;
        assert.deepEqual(data('empty').slice(0, 4), [0, 0, 0, 255]);
        assert.deepEqual(data('shown').slice(0, 4), [68, 0, 153, 255]);
        assert.deepEqual(data('clip'), data('shown').slice(0, 24));
        assert.deepEqual(data('pad').slice(-4), [0, 0, 0, 255]);
        assert.deepEqual(data('extra-hidden').slice(0, 4), [136, 170, 0, 255]);
        assert.deepEqual(data('display-after-hidden-extra'), data('shown'));
        assert.deepEqual(gpu.errors, []);
    });
}
test('front conversion handles rows longer than the existing texel scratch', t=>{
    const { rust }=fixture(t);
    const width=65540, source=65537;
    const dest=new Uint8Array(4*width*2), data=new Uint8Array(4*source);
    data.fill(32);
    rust.rustQueries.writeFront({ width: source, height: 1, data },
        { setBytes: (/** @type {number} */ at, /** @type {any} */ bytes)=>dest.set(bytes, at) }, 0,
        width, 2);
    for (let i=0;i<dest.length;i+=4)
    {
        assert.equal(dest[i], i<source*4?32:0);
        assert.equal(dest[i+3], 255);
    }
});
