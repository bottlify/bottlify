/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { machine,
    PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';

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

/** @param {import('node:test').TestContext} t @param {boolean} batchSubmits */
function fixture(t, batchSubmits, backBufferCount = 1){
    const { gpu, services, gpuDevice } = setup(t);
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
            /** @type {any} */ settings)=>
            createProbeSync(device, wasm, w, h, { ...settings, batchSubmits }), ()=>{});
    t.after(factory.closeAll);
    /** @type {any} */
    const out = {};
    assert.equal(factory.make({ ...services, gpuDevice,
        watchWrites: ()=>({ brought: ()=>0, take: ()=>[] }) }).CreateDevice(
        { ...PARAMETERS, backBufferCount }, out), 0);
    return { d: out.device, services, gpu, stats: out.device.rustQueries.stats };
}

import { test } from 'node:test';
const red=0xffd04422, green=0xff118844, blue=0xff003388;
/** @param {any} hr */
function ok(hr){ assert.equal(hr, 0); }
/** @param {any} d @param {any} services */
function helpers(d, services){
    /** @type {any} */
    const dest={};
    ok(d.CreateOffscreenPlainSurface(8, 8, 21, 2, dest));
    return {
        /** @param {number} color @param {any} [chain] */
        async check(color, chain){
            ok(await (chain ? chain.GetFrontBufferData(dest.surface)
                : d.GetFrontBufferData(0, dest.surface)));
            const bytes=services.guest.snapshot(dest.surface.base, 256);
            const expected=[color&255, color>>8&255, color>>16&255, 255];
            assert.ok(
                bytes.every((/** @type {number} */ v, /** @type {number} */ i)=>v===expected[i%4]),
                'front '+[...bytes.slice(0, 4)]+' expected '+expected);
        },
        paint: (/** @type {any} */ color)=>ok(d.Clear(0, null, 1, color, 1, 0)),
    };
}
for (const batch of [false, true])
{
    test('Front retention recycles one texture with no copies on full Clear, batch='+batch,
        async t=>{
            const { d, services, gpu, stats }=fixture(t, batch);
            const { paint, check }=helpers(d, services);
            paint(red);
            ok(d.Present());
            await check(red);
            assert.equal(stats.frontBytes, 0);
            for (let i=0;i<32;i++)
            {
                paint(i%2 ? red : green);
                await check(i%2 ? green : red);
                ok(d.Present());
            }
            assert.equal(stats.frontAllocations, 1);
            assert.equal(stats.frontRotations, 32);
            assert.equal(stats.frontRecords, 2);
            assert.equal(stats.frontCopies, 0);
            assert.equal(stats.frontBytes, 256);
            paint(blue);
            ok(d.Present(false));
            await check(red);
            ok(d.Reset({ ...PARAMETERS }));
            await check(0);
            assert.equal(stats.frontBytes, 0);
            assert.deepEqual(gpu.errors, []);
        });
    test('Front retention follows the image through flips without allocating, batch='+batch,
        async t=>{
            const { d, services, gpu, stats }=fixture(t, batch, 2);
            const { paint, check }=helpers(d, services);
            paint(red);
            ok(d.Present());
            paint(green);
            await check(red);
            ok(d.Present());
            paint(blue);
            await check(green);
            assert.equal(stats.frontAllocations, 0);
            /** @type {any} */
            const held={};
            ok(d.GetBackBuffer(0, 1, 0, held));
            ok(d.SetRenderTarget(0, held.surface));
            paint(blue);
            await check(green);
            assert.equal(stats.frontRotations, 1);
            held.surface.release();
            assert.deepEqual(gpu.errors, []);
        });
    test('Shown and hidden versions coexist and retire on chain release, batch='+batch, async t=>{
        const { d, services, gpu, stats }=fixture(t, batch);
        const { paint, check }=helpers(d, services);
        const /** @type {any} */ back={}, /** @type {any} */ extra={}, /** @type {any} */ a={};
        ok(d.GetRenderTarget(0, back));
        ok(d.CreateAdditionalSwapChain({ ...PARAMETERS, windowed: true }, extra));
        const chain=extra.swapChain;
        ok(chain.GetBackBuffer(0, 0, a));
        ok(d.SetRenderTarget(0, a.surface));
        paint(red);
        ok(chain.Present());
        paint(green);
        ok(chain.Present(false));
        paint(blue);
        await check(green, chain);
        await check(red);
        assert.equal(stats.frontBytes, 512);
        ok(chain.Present());
        await check(blue);
        assert.equal(stats.frontBytes, 256);
        ok(d.SetRenderTarget(0, back.surface));
        a.surface.release();
        chain.release();
        assert.equal(stats.frontBytes, 0);
        back.surface.release();
        assert.deepEqual(gpu.errors, []);
    });
}
