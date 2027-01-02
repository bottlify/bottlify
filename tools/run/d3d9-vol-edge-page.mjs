/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { testSpanSets } from '../../modules/core/src/system/byte-spans.fixture.js';
import { testScratch } from '../../modules/core/src/layers/cache/testing.fixture.js';
import { deviceRooms } from '../../modules/core/src/layers/graphics/device-rooms.fixture.js';
import { portOver } from '../../modules/core/src/layers/memory/pointers.fixture.js';
import { createBackend } from '../../modules/core/src/layers/graphics/webgpu/backend.js';
import { gpuLimitsOf } from '../../modules/core/src/layers/graphics/webgpu/features.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { D3DFMT, D3DSWAPEFFECT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { sharedGuest } from '../../modules/core/src/layers/graphics/remote/lending.fixture.js';
import { recordedDirect3D,
    playedAtOnce } from '../../modules/core/src/layers/graphics/remote/direct3d.js';
import { withRecordedVertices } from '../../modules/core/src/layers/graphics/d3d9-core/live/record-vertices.mjs';
import { playRust,
    rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';

/** @param {any} reference */
export async function run(reference,){
    const errors = [], results = [];
    addEventListener('securitypolicyviolation', e=>errors.push(e.violatedDirective));
    const binary = await (await fetch('/d3d9-record.wasm')).arrayBuffer();
    const adapter = await navigator.gpu.requestAdapter();
    const gpu = await adapter.requestDevice({ requiredLimits: gpuLimitsOf(adapter) });
    const module = await WebAssembly.compile(await (await fetch('/d3d9.wasm')).arrayBuffer());
    gpu.onuncapturederror = (/** @type {any} */ event)=>errors.push(event.error.message);
    gpu.pushErrorScope('validation');
    const config = { swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 640,
        backBufferHeight: 480, backBufferFormat: D3DFMT.A8R8G8B8, enableAutoDepthStencil: true,
        autoDepthStencilFormat: 75, windowed: true };
    let cursor = 0x40000000;
    const ram = new Uint8Array(8 << 20);
    const backend = createBackend({ device: gpu, queue: gpu.queue, scratches: testScratch,
        presentTo: ()=>{}, now: ()=>performance.now() });
    const options = { ...deviceRooms(), backend, gpuDevice: gpu,
        vertexShaderVersion: { major: 3, minor: 0 }, pixelShaderVersion: { major: 3, minor: 0 },
        watchWrites: ()=>({ sets: testSpanSets, brought: ()=>0, take: ()=>[] }),
        guest: portOver(ram, {}, 4, cursor),
        createSampler: (/** @type {any} */ descriptor)=>gpu.createSampler(descriptor),
        allocate: (/** @type {any} */ size)=>{ const at = cursor;cursor += size+256;return at; } };
    /** @type {any[]} */
    const reports = [];
    let /** @type {any} */ probe, next = 0x40800000;
    const shared = await sharedGuest({ ramBytes: 16<<20, base: 0x40000000 });
    const services = { ...options, guest: shared.guest, allocate: (/** @type {any} */ size)=>{
        const at = next;
        next += size+256;
        return at;
    }, watchWrites: shared.watchWrites, lastWrite: shared.lastWrite, holdPages: shared.holdPages };
    /** @type {any} */
    const played =
        reference ? null
            : playRust({ ...services, writeBack: shared.raw.setBytes, borrower: shared.borrower },
                (/** @type {any} */ d, /** @type {number} */ w, /** @type {number} */ h,
                    /** @type {any} */ settings)=>
                {
                    probe = createProbeSync(d, module, w, h, settings);
                    probe.processVertices = ()=>{ throw new Error('Second vertex calculation'); };
                    return probe;
                }, (/** @type {any} */ event)=>{
                    if (event.refusedDraw)
                    {
                        reports.push(event.refusedDraw);
                    }
                });
    /** @type {any} */
    const transport = reference ? { called(){} } : playedAtOnce(played, shared);
    const factory = withRecordedVertices(createDirect3D9, binary);
    const root = reference ? null : recordedDirect3D(factory, services, transport);
    /** @type {any} */
    const direct =
        reference ? null
            : rustFactory(options,
                (/** @type {any} */ d, /** @type {number} */ w, /** @type {number} */ h,
                    /** @type {any} */ settings)=>
                    createProbeSync(d, module, w, h, settings), ()=>{});
    const referenceRoot =
        reference ? createDirect3D9({ ...options, watchWrites: undefined }) : null;
    const tests = reference ? [['js', referenceRoot, options.guest]] :
        [['direct', direct.make(options), options.guest], ['record', root, shared.guest]];
    /** @param {number} hr */
    function ok(hr){ if (hr!==0)
    {
        throw new Error('D3D9 HRESULT 0x'+(hr>>>0).toString(16));
    } }
    const elements =
        [[0, 0], [12, 5]].map(
            ([Offset, Usage])=>({ Stream: 0, Offset, Type: 2, Usage, Method: 0, UsageIndex: 0 }));
    const size = [8, 4, 4];
    /** @param {any} rgb */
    const hex = rgb=>rgb.map((/** @type {any} */ v)=>v.toString(16).padStart(2, '0')).join('');
    /** @param {number} i @param {number} n @param {number} l */
    const value = (i, n, l)=>16+l*8+i*24;
    /**
     * @param {number} t @param {number} mode @param {number} w @param {number} filter
     * @param {number} level
     */
    function axis(t, mode, w, filter, level){
        if (mode===5)
        {
            t = Math.abs(t);
        }
        if (mode===1)
        {
            t = t-Math.floor(t);
        }
        if (mode===2)
        {
            t = 1-Math.abs(t-2*Math.floor(t/2)-1);
        }
        const u = Math.max(0, Math.min(w-1, t*w-0.5));
        const i = filter===1?Math.floor(u+0.5):u;
        return value(i, w, level);
    }
    const plan = [];
    // Rotate the border axis against inside and outside non-border neighbours.
    const delta = 1/4096;
    for (const level of [0, 1, 2])
    {
        for (let i = 0;i<3;i++)
        {
            for (const [a, b, x, y] of [[4, 4, 0, 1], [3, 5, 1.125, -.375], [2, 3, -.375, -.125],
                [1, 4, .375, .03125]])
            {
                for (const k of [-.03125, -delta, 0, delta, .03125, 1-.03125, 1-delta, 1, 1+delta,
                    1+.03125])
                {
                    const xyz = [];
                    /** @type {any[]} */
                    const modes = [];
                    modes[i] = 4;
                    modes[(i+1)%3] = a;
                    modes[(i+2)%3] = b;
                    xyz[i] = k;
                    xyz[(i+1)%3] = x;
                    xyz[(i+2)%3] = y;
                    const border = k<0||k>1;
                    const want =
                    border?[225, 35, 69]
                        :xyz.map((v, j)=>axis(v, modes[j], size[j]>>level, 2, level));
                    plan.push({ i, mode: 4, level, filter: 2, modes, xyz, want: hex(want) });
                }
            }
        }
    }
    for (const [path, build, guest] of tests)
    {
        const /** @type {any} */ out = {}, /** @type {any} */ decl = {},
            /** @type {any} */ back = {}, /** @type {any} */ dest = {}, /** @type {any} */ vol = {};
        ok(build.CreateDevice({ ...config, backBufferWidth: 32, backBufferHeight: 32 }, out, 0x40));
        const d = out.device;
        ok(d.GetRenderTarget(0, back));
        ok(d.CreateVertexDeclaration(elements, decl));
        ok(d.SetVertexDeclaration(decl.declaration));
        ok(d.CreateOffscreenPlainSurface(32, 32, 21, 2, dest));
        ok(d.CreateVolumeTexture(...size, 3, 0, 21, 1, vol));
        for (let l = 0;l<3;l++)
        {
            /** @type {any} */
            const lock = {};
            const [w, h, b] = size.map(v=>v>>l);
            ok(vol.texture.LockBox(l, lock));
            const arr = new Uint8Array(lock.SlicePitch*b);
            for (let z = 0;z<b;z++)
            {
                for (let y = 0;y<h;y++)
                {
                    for (let x = 0;x<w;x++)
                    {
                        arr.set([value(z, b, l), value(y, h, l), value(x, w, l), 255],
                            z*lock.SlicePitch+y*lock.RowPitch+4*x);
                    }
                }
            }
            guest.setBytes(lock.pBits, arr);
            ok(vol.texture.UnlockBox(l));
        }
        ok(d.SetTexture(0, vol.texture));
        ok(d.SetRenderState(137, 0));
        ok(d.SetRenderState(7, 0));
        ok(d.SetSamplerState(0, 4, 0xffe12345));
        ok(d.SetSamplerState(0, 7, 1));
        for (const row of plan)
        {
            const { modes, filter, level, xyz, want } = row;
            for (let i = 0;i<3;i++)ok(d.SetSamplerState(0, 1+i, modes[i]));
            ok(d.SetSamplerState(0, 5, filter));
            ok(d.SetSamplerState(0, 6, filter));
            ok(d.SetSamplerState(0, 9, level));
            const bytes =
                new Uint8Array(
                    Float32Array.from(
                        [[-1, -1], [-1, 1], [1, -1], [1, 1]].flatMap(([x, y])=>[x, y, 0, ...xyz]))
                        .buffer);
            ok(d.BeginScene());
            ok(d.DrawPrimitiveUP(5, 2, bytes, 24));
            ok(d.EndScene());
            ok(await d.GetRenderTargetData(back.surface, dest.surface));
            /** @type {any} */
            const lock = {};
            ok(await dest.surface.LockRect(lock, null, 16));
            const [b, g, r] = guest.snapshot(lock.pBits+16*lock.Pitch+16*4, 3);
            ok(dest.surface.UnlockRect());
            const rgb = hex([r, g, b]);
            results.push({ path, ...row, rgb, different: Number(rgb!==want) });
        }
    }
    const stats = { ...probe?.stats, reports };
    played?.root.close();
    direct?.closeAll();
    const error = await gpu.popErrorScope();
    if (error)
    {
        errors.push(error.message);
    }
    return { results, errors, stats, info: { architecture: gpu.adapterInfo?.architecture } };
}
