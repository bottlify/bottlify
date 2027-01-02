/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { testScratch } from '../../modules/core/src/layers/cache/testing.fixture.js';
import { deviceRooms } from '../../modules/core/src/layers/graphics/device-rooms.fixture.js';
import { createBackend } from '../../modules/core/src/layers/graphics/webgpu/backend.js';
import { gpuLimitsOf } from '../../modules/core/src/layers/graphics/webgpu/features.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { D3DFMT, D3DSWAPEFFECT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import { sharedGuest } from '../../modules/core/src/layers/graphics/remote/lending.fixture.js';
import { recordedDirect3D, playedAtOnce,
    playedDirect3D } from '../../modules/core/src/layers/graphics/remote/direct3d.js';
import { playRust } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import { retained } from './d3d9-retain-scenes.mjs';
export async function run(){
    const adapter = await navigator.gpu.requestAdapter();
    const gpu = await adapter.requestDevice({ requiredLimits: gpuLimitsOf(adapter) });
    const module = await WebAssembly.compile(await (await fetch('/d3d9.wasm')).arrayBuffer());
    const errors = [], results = [];
    gpu.onuncapturederror = (/** @type {any} */ event)=>errors.push(event.error.message);
    gpu.pushErrorScope('validation');
    const config = { swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 8,
        backBufferHeight: 8, backBufferFormat: D3DFMT.A8R8G8B8, enableAutoDepthStencil: false };
    const backend = createBackend({ device: gpu, queue: gpu.queue, scratches: testScratch,
        presentTo: ()=>{}, now: ()=>performance.now() });
    const shared = await sharedGuest({ ramBytes: 32<<20, base: 0x40000000 });
    let cursor = 0x40800000;
    const services = { ...deviceRooms(), backend, gpuDevice: gpu, guest: shared.guest,
        allocate: (/** @type {any} */ size)=>{ const at = cursor;cursor += size+256;return at; },
        createSampler: (/** @type {any} */ descriptor)=>gpu.createSampler(descriptor),
        writeBack: shared.raw.setBytes, borrower: shared.borrower, watchWrites: shared.watchWrites,
        lastWrite: shared.lastWrite, holdPages: shared.holdPages };
    /** @type {any} */
    let probe;
    /** @param {any} d @param {number} w @param {number} h @param {any} settings */
    const make =
        (d, w, h, settings)=>
            (probe = createProbeSync(d, module, w, h, settings));
    const stats = [];
    for (const remote of [false, true])
    {
        for (const rust of [false, true])
        {
        /** @type {any} */
            const out = {};
            const direct = rustFactory(services, make, ()=>{});
            const link = remote && rust ? shared.another() : shared;
            const worker = { ...services, borrower: link.borrower };
            /** @type {any} */
            const played =
            remote ? rust ? playRust(worker, make, ()=>{})
                : playedDirect3D(createDirect3D9, worker) : null;
            /** @type {any} */
            const transport = remote ? playedAtOnce(played, link) : null;
            /** @type {any[]} */
            const waits = [];
            if (transport)
            {
                const called = transport.called.bind(transport);
                transport.called =
                (/** @type {any} */ wait, /** @type {string} */ name,
                    /** @type {any[]} */ ...args)=>
                {
                    if (name==='GetFrontBufferData')
                    {
                        waits.push(wait);
                    }
                    return called(wait, name, ...args);
                };
            }
            const root = remote ? recordedDirect3D(createDirect3D9, services, transport)
                : rust ? direct.make(services) : createDirect3D9(services);
            if (root.CreateDevice({ ...config }, out))
            {
                throw new Error('CreateDevice');
            }
            const rows = await retained(out.device, shared.guest, config, remote);
            for (const row of rows)
            {
                results.push(
                    { remote, rust, ...row, different: (row.hr!==0 || row.wrong>0) && (rust ||
                !['hidden-chain-previous-display', 'hidden-display-after-write',
                    'implicit-hidden-previous-display'].includes(row.name)) });
            }
            if (remote && (waits.length!==rows.length || waits.some(wait=>wait!==1)))

            {
                throw new Error('Missing GetFrontBufferData answer on transport');
            }
            stats.push({ remote, rust, waits, ...rust?{ ...probe.stats }:{} });
            if (rust)
            {
                remote ? played.root.close() : direct.closeAll();
            }
        }
    }
    const error = await gpu.popErrorScope();
    if (error)
    {
        errors.push(error.message);
    }
    return { results, errors, stats, browser: navigator.userAgent };
}
