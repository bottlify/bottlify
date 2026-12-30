/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machine,
    PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { D3DERR_INVALIDCALL } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import { painter, cases } from './d3d9-autogen-live-scenes.mjs';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

/** @param {import('node:test').TestContext} t */
function setup(t){
    const { gpu, services } = machine({});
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

const auto = 0x400;
test('autogen uses one guest level and validates arguments just like JS', t=>{
    const { js, rust } = fixture(t);
    for (const d of [js, rust])
    {
        /** @type {any} */
        const out = {};
        assert.equal(d.CreateTexture(16, 16, 2, auto, 21, 1, out), D3DERR_INVALIDCALL);
        assert.equal(d.CreateCubeTexture(16, 2, auto, 21, 1, out), D3DERR_INVALIDCALL);
        assert.equal(d.CreateTexture(16, 16, 0, auto, 21, 2, out), D3DERR_INVALIDCALL);
        assert.equal(d.CreateVolumeTexture(16, 16, 16, 0, auto, 21, 0, out), D3DERR_INVALIDCALL);
        assert.equal(d.CreateTexture(16, 16, 0, auto, 21, 1, out), 0);
        const { texture } = out;
        assert.equal(texture.levels, 1);
        assert.equal(texture.GetSurfaceLevel(1, {}), D3DERR_INVALIDCALL);
        assert.equal(texture.LockRect(1, {}, null, 0), D3DERR_INVALIDCALL);
        assert.equal(texture.SetAutoGenFilterType(0), D3DERR_INVALIDCALL);
        assert.equal(texture.GetAutoGenFilterType(), 2);
        texture.SetLOD(3);
        assert.equal(texture.GetLOD(), 0);
    }
});

test('Rust keeps generated levels private and rejects invalid raw image descriptors', t=>{
    const { gpuDevice, gpu } = setup(t);
    const p = createProbeSync(gpuDevice, wasm, 16, 16, {});
    t.after(()=>p.destroy());
    assert.throws(()=>p.createTexture(1, 8, 8, 2, auto, 21, 0));
    assert.throws(()=>p.createTexture(1, 8, 8, 0, auto, 21, 2));
    assert.throws(()=>p.createVolumeTexture(1, 8, 8, 8, 1, auto, 21, 0));
    assert.throws(()=>p.createTexture(1, 8, 8, 1, auto, 0x5a544e49, 0));
    p.createTexture(1, 9, 5, 0, auto, 21, 0);
    assert.equal(gpu.of('createTexture').at(-1).descriptor.mipLevelCount, 4);
    assert.throws(()=>p.getSurfaceLevel(2, 1, 1));
    assert.throws(()=>p.uploadTexture(1, 1, new Uint8Array(32), 16));
    assert.equal(p.setLOD(1, 2), 0);
    assert.equal(p.setLOD(1, 0), 0);
    p.releaseTexture(1);
    p.createTexture(1, 9, 5, 0, 0, 21, 0);
    p.getSurfaceLevel(2, 1, 3);
    p.releaseSurface(2);
    p.releaseTexture(1);
});

test('BC, signed and depth formats never grow hidden mips, including BC fallback', t=>{
    const { gpuDevice, gpu } = setup(t);
    const p = createProbeSync(gpuDevice, wasm, 16, 16, {});
    t.after(()=>p.destroy());
    for (const format of [0x31545844, 0x35545844, 0x31495441, 0x32495441, 60, 61, 63, 75, 77, 80])
    {
        p.createTexture(1, 16, 16, 0, auto, format, 0);
        assert.equal(gpu.of('createTexture').at(-1).descriptor.mipLevelCount, 1);
        p.generateMipSubLevels(1);
        p.releaseTexture(1);
    }
    for (const format of [21, 22, 23, 28, 34, 36, 50, 81, 111, 112, 113, 114, 115, 116])
    {
        p.createTexture(1, 16, 16, 1, auto, format, 0);
        assert.equal(gpu.of('createTexture').at(-1).descriptor.mipLevelCount, 5);
        p.releaseTexture(1);
    }
    assert.equal(p.stats.mipPasses, 0);
    assert.equal(p.stats.liveImages, 0);
});

for (const mode of ['js', 'rust', 'rust-batch'])
{
    test(mode+' makes each dirty chain just once, including all six cube faces', async t=>{
        const f = fixture(t, mode === 'rust-batch');
        const { gpu, services } = f;
        const d = mode === 'js' ? f.js : f.rust;
        const paint = painter(d, services.guest);
        let total = 0;
        for (const scene of cases)
        {
            const start = gpu.calls.length;
            paint(scene);
            if (mode === 'js')
            {
                assert.equal(d.Present(), 0);
                await d.idle();
            }
            else
            {
                d.rustQueries.flush();
            }
            const calls = gpu.calls.slice(start);
            const passes = calls.filter(c=>c.op === 'beginRenderPass'
                && c.descriptor.label?.startsWith('mips:'));
            assert.equal(passes.length, scene.passes, scene.name);
            if (scene.create)
            {
                const texture = calls.find(c=>c.op === 'createTexture'
                    && c.descriptor.mipLevelCount === scene.levels);
                assert.ok(texture, scene.name);
            }
            total += scene.passes;
            if (mode !== 'js')
            {
                assert.equal(d.rustQueries.stats.mipPasses, total);
            }
        }
        assert.deepEqual(gpu.errors, []);
    });
}
