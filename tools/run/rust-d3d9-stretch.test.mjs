/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { toHalf } from '../../modules/core/src/system/floats.js';
import { machine,
    PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { D3DFMT, D3DERR_INVALIDCALL, D3DRS, D3DUSAGE }
    from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createHere }
    from '../../modules/core/src/layers/graphics/d3d9-core/live/twin.fixture.mjs';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import '../../modules/core/src/layers/graphics/webgpu/internal/gpu-flags.fixture.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(){
    const { gpu, services } = machine({});
    return { gpu, services, gpuDevice: { ...gpu.device, queue: gpu.queue } };
}

test('direct invalid target probes return HRESULT without replacing slot zero', t=>{
    const { services, gpuDevice } = setup();
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
            /** @type {any} */ settings)=>createProbeSync(device, wasm, w, h, settings), ()=>{});
    t.after(factory.closeAll);
    /** @type {any} */
    const out = {};
    assert.equal(factory.make({ ...services, gpuDevice }).CreateDevice({ ...PARAMETERS }, out), 0);
    const { device } = out;
    const /** @type {any} */ before = {}, /** @type {any} */ after = {};
    assert.equal(device.GetRenderTarget(0, before), 0);
    assert.equal(device.SetRenderTarget(0, null), D3DERR_INVALIDCALL);
    assert.equal(device.SetRenderTarget(4, before.surface), D3DERR_INVALIDCALL);
    assert.equal(device.SetDepthStencilSurface(before.surface), D3DERR_INVALIDCALL);
    assert.equal(device.GetRenderTarget(0, after), 0);
    assert.equal(before.surface, after.surface);
    assert.equal(device.SetRenderTarget(1, null), 0);
    assert.equal(device.SetDepthStencilSurface(null), 0);
    before.surface.release();
    after.surface.release();
});

test('StretchRect copies an ordinary texture mip and fetches guest bytes once per write', t=>{
    const { gpuDevice } = setup();
    /** @type {any[]} */
    const reads = [];
    const rust = createProbeSync(gpuDevice, wasm, 64, 64, {
        /** @param {...any} args */
        readTexture(...args){
            reads.push(args);
            return { bytes: new Uint8Array(64*64*4), pitch: 256 };
        },
    });
    t.after(()=>rust.destroy());
    rust.createTexture(21, 128, 128, 3, 0, D3DFMT.A8R8G8B8, 0);
    rust.getSurfaceLevel(23, 21, 1);
    rust.createRenderTarget(17, 64, 64, D3DFMT.A8R8G8B8);
    const slot = commandSlot('StretchRect');
    const copy = ()=>{
        new Uint32Array(rust.input.buffer, rust.input.byteOffset, 7)
            .set([slot, 28, 23, 0, 17, 0, 0]);
        assert.equal(rust.replay(28), 1);
    };
    copy();
    copy();
    assert.deepEqual(reads, [[21, 1, 0]]);
    rust.invalidateTexture(21, 1);
    copy();
    rust.flush();
    assert.deepEqual(reads, [[21, 1, 0], [21, 1, 0]]);
    assert.equal(rust.stats.stretchCopies, 3);
    assert.equal(rust.stats.textureWrites, 2);
});

for (const path of ['JS', 'Rust'])
{
    test(path + ' StretchRect downsamples a linear RGBA16F target into its next mip', async t=>{
        const { gpu, services, gpuDevice } = setup();
        const factory = rustFactory(services,
            (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
                /** @type {any} */ settings)=>createProbeSync(device, wasm, w, h, settings),
            ()=>{});
        t.after(factory.closeAll);
        /** @type {any} */ (gpuDevice).createSampler = services.createSampler;
        /** @type {any} */ (gpuDevice.queue).onSubmittedWorkDone = async()=>{};
        const root = path === 'JS' ? createDirect3D9(services)
            : factory.make({ ...services, gpuDevice });
        const out = {}, /** @type {any} */ made = {}, /** @type {any} */ top = {},
            /** @type {any} */ next = {}, /** @type {any} */ back = {};
        assert.equal(root.CreateDevice({ ...PARAMETERS }, out), 0);
        const { device } = /** @type {any} */ (out);
        assert.equal(device.CreateTexture(8, 8, 2, D3DUSAGE.RENDERTARGET,
            D3DFMT.A16B16G16R16F, 0, made), 0);
        assert.equal(made.texture.GetSurfaceLevel(0, top), 0);
        assert.equal(made.texture.GetSurfaceLevel(1, next), 0);
        assert.equal(device.GetRenderTarget(0, back), 0);
        assert.equal(device.SetRenderTarget(0, top.surface), 0);
        assert.equal(device.SetRenderState(D3DRS.SRGBWRITEENABLE, 1), 0);
        assert.equal(device.Clear(0, null, 1, 0x80402010, 1, 0), 0);
        assert.equal(device.SetRenderTarget(0, back.surface), 0);
        assert.equal(device.StretchRect(top.surface, null, next.surface, null, 2), 0);
        assert.equal(device.Present(false), 0);
        await device.idle();
        assert.deepEqual(gpu.errors, []);

        const [clear, stretch] = gpu.of('beginRenderPass')
            .map(call=>call.descriptor.colorAttachments[0])
            .filter(slot=>slot?.view.texture.format === 'rgba16float');
        const { r, g, b, a } = clear.clearValue;
        assert.deepEqual([r, g, b, a].map(toHalf), [64, 32, 16, 128].map(v=>toHalf(v / 255)));
        assert.equal(stretch.view.texture, clear.view.texture);
        assert.equal(stretch.view.viewDescriptor.baseMipLevel, 1);
        const group = gpu.of('createBindGroup').map(call=>call.descriptor.entries)
            .find(entries=>entries[0]?.resource.texture === stretch.view.texture);
        const source = group[0].resource;
        assert.equal(source.viewDescriptor.baseMipLevel, 0);
        assert.equal(source.viewDescriptor.mipLevelCount, 1);
        assert.equal(group[1].resource.descriptor.minFilter, 'linear');
        const target =
            gpu.of('createRenderPipeline').map(call=>call.descriptor.fragment?.targets[0])
                .find(slot=>slot?.format === 'rgba16float');
        assert.ok(target);
        assert.equal(target.blend, undefined);
        back.surface.release();
        top.surface.release();
        next.surface.release();
        made.texture.release();
        device.release();
    });
}

test('Rust StretchRect within one RGBA16F mip reads what was there before', t=>{
    const { gpuDevice, gpu } = setup();
    const rust = createHere(gpuDevice, 8, 8, {});
    t.after(()=>rust.destroy());
    rust.createTexture(21, 8, 8, 2, D3DUSAGE.RENDERTARGET, D3DFMT.A16B16G16R16F, 0);
    rust.getSurfaceLevel(22, 21, 0);
    rust.getSurfaceLevel(23, 21, 0);
    new Uint32Array(rust.input.buffer, rust.input.byteOffset, 15).set([
        commandSlot('StretchRect'), 60, 22, 0, 23, 1, 2, 0, 0, 0, 0, 0, 0, 4, 4,
    ]);
    assert.equal(rust.replay(60), 1);
    rust.flush();
    const [copy] = gpu.of('copyTextureToTexture');
    assert.equal(copy.source.mipLevel, 0);
    assert.notEqual(copy.destination.texture, copy.source.texture);
    const read = gpu.of('createBindGroup').at(-1).descriptor.entries[0].resource;
    assert.equal(read.texture, copy.destination.texture);
    assert.deepEqual(gpu.errors, []);
});
