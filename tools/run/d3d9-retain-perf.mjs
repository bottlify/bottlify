/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { testSpanSets } from '../../modules/core/src/system/byte-spans.fixture.js';
import { testScratch } from '../../modules/core/src/layers/cache/testing.fixture.js';
import { deviceRooms } from '../../modules/core/src/layers/graphics/device-rooms.fixture.js';
import { createBackend } from '../../modules/core/src/layers/graphics/webgpu/backend.js';
import { gpuLimitsOf } from '../../modules/core/src/layers/graphics/webgpu/features.js';
import { D3DFMT, D3DSWAPEFFECT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import { portOver } from '../../modules/core/src/layers/memory/pointers.fixture.js';
/**
 * @param {any} gpu @param {WebAssembly.Module} module
 * @param {any} buffers @param {any} metrics
 */
export function create(gpu, module, buffers, metrics){
    const w = 1280, h = 720;
    const backend = createBackend({ device: gpu, queue: gpu.queue, scratches: testScratch,
        presentTo: ()=>{}, now: ()=>performance.now() });
    const config =
        { swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: buffers, backBufferWidth: w,
            backBufferHeight: h, backBufferFormat: D3DFMT.A8R8G8B8, enableAutoDepthStencil: false };
    let cursor = 0x40000000;
    const ram = new Uint8Array(24<<20);
    const options = { ...deviceRooms(), backend, gpuDevice: gpu,
        watchWrites: ()=>({ sets: testSpanSets, brought: ()=>0, take: ()=>[] }),
        guest: portOver(ram, {}, 4, cursor),
        createSampler: (/** @type {any} */ desc)=>gpu.createSampler(desc),
        allocate: (/** @type {any} */ size)=>{ const at = cursor;cursor += size+256;return at; } };
    const factory =
        rustFactory(options,
            (/** @type {any} */ d, /** @type {number} */ x, /** @type {number} */ y,
                /** @type {any} */ settings)=>
                createProbeSync(d, module, x, y, settings), ()=>{});
    /** @type {any} */
    const out = {};
    if (factory.make(options).CreateDevice(config, out))
    {
        throw new Error('CreateDevice');
    }
    const d = out.device;
    const { stats } = d.rustQueries;
    const partial = [{ x1: 0, y1: 0, x2: w>>1, y2: h>>1 }];
    /** @param {number} n @param {string} kind */
    async function measure(n, kind){
        const captured = { ...metrics };
        const before = { ...stats };
        const start = performance.now();
        for (let i = 0;i<n;i++)
        {
            const color = 0xff000000+i;
            if (kind==='clear' && d.Clear(0, null, 1, color, 1, 0)!==0)
            {
                throw new Error('Clear');
            }
            if (kind==='partial' && d.Clear(1, partial, 1, color, 1, 0)!==0)
            {
                throw new Error('Partial');
            }
            if (d.Present()!==0)
            {
                throw new Error('Present blocked');
            }
        }
        const encoded = performance.now();
        /** @type {any} */
        const deltas = {};
        for (const [k, v] of Object.entries(metrics)) deltas[k] = v-captured[k];
        await gpu.queue.onSubmittedWorkDone();
        const done = performance.now();
        return { n, kind, buffers, cpu: (encoded-start)/n, ms: (done-start)/n,
            extraBytes: stats.frontBytes??0, peakBytes: stats.peakFrontBytes??0,
            allocations: stats.frontAllocations??0,
            rotates: (stats.frontRotations??0)-(before.frontRotations??0),
            copies: (stats.frontCopies??0)-(before.frontCopies??0), ...deltas };
    }
    function close(){
        factory.closeAll();
        backend.dispose?.();
        if (stats.frontBytes)
        {
            throw new Error('Retained after close');
        }
    }
    return { measure, close };
}

export async function run(){
    const adapter = await navigator.gpu.requestAdapter();
    const gpu = await adapter.requestDevice({ requiredLimits: gpuLimitsOf(adapter) });
    const errors = [], results = [], samples = [];
    gpu.onuncapturederror = (/** @type {any} */ e)=>errors.push(e.error.message);
    gpu.pushErrorScope('validation');
    const baseline = await import(new URL('/baseline.js', location.href).href);
    const module = await WebAssembly.compile(await (await fetch('/d3d9.wasm')).arrayBuffer());
    /** @type {any} */
    const m = {};
    /** @param {any} obj @param {string} key */
    function count(obj, key){
        const original = obj[key];
        m[key] = 0;
        obj[key] = function(/** @type {any[]} */ ...args){
            m[key]++;
            return original.apply(this, args);
        };
    }
    count(gpu.queue, 'submit');
    count(gpu.queue, 'onSubmittedWorkDone');
    count(gpu, 'createTexture');
    count(GPUCommandEncoder.prototype, 'copyTextureToTexture');
    count(GPUCommandEncoder.prototype, 'copyTextureToBuffer');
    count(GPUBuffer.prototype, 'mapAsync');
    /** @param {any} nums */
    const median =
        nums=>nums.sort((/** @type {number} */ a, /** @type {number} */ b)=>a-b)[Math.floor(
            nums.length/2)];
    for (const [buffers, kind] of [[1, 'idle'], [1, 'clear'], [2, 'clear'], [1, 'partial']])
    {
        const pair =
            [baseline.create(gpu, module, buffers, m),
                create(gpu, module, buffers, m)];
        for (const x of pair) await x.measure(20, kind);
        for (let k = 0;k<7;k++)
        {
            const rows = [];
            for (const i of (k%2?[1, 0]:[0, 1])) rows[i] = await pair[i].measure(60, kind);
            samples.push(rows);
            const [a, b] = rows;
            if (b.copyTextureToBuffer||b.mapAsync||b.createTexture
                ||b.onSubmittedWorkDone!==a.onSubmittedWorkDone
                ||b.submit!==a.submit||b.copyTextureToTexture!==b.copies)

            {
                throw new Error('Unexpected warm-frame cost '+JSON.stringify(rows));
            }
            if (b.extraBytes!==((buffers===1 && kind!=='idle')?1280*720*4:0))

            {
                throw new Error('Unexpected texture state '+JSON.stringify(rows));
            }
        }
        const batch = samples.slice(-7);
        const summary = [0, 1].map(i=>({ ...batch[0][i], cpu: median(batch.map(r=>r[i].cpu)),
            ms: median(batch.map(r=>r[i].ms)) }));
        results.push({ buffers, kind, base: summary[0], patched: summary[1], different: false });
        for (const x of pair) x.close();
    }
    const error = await gpu.popErrorScope();
    if (error)
    {
        errors.push(error.message);
    }
    return { results, samples, errors, browser: navigator.userAgent };
}
