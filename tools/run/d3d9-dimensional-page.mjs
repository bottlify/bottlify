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

/** @param {any} reference @param {any} extra @param {any} linear */
export async function run(reference, extra, linear){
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
    const elements = [[0, 0, 0], [12, 5, 0], [24, 5, 1]].map(([Offset, Usage, UsageIndex])=>
        ({ Stream: 0, Offset, Type: 2, Usage, Method: 0, UsageIndex }));
    /** @param {any} rgb */
    const hex = rgb=>rgb.map((/** @type {any} */ v)=>v.toString(16).padStart(2, '0')).join('');
    const kinds = ['2d', 'Cube', 'Volume'];
    /**
     * @param {number} stage @param {string} kind @param {any} x @param {number} y
     * @param {number} z
     */
    function color(stage, kind, x, y, z){
        const index = kinds.indexOf(kind);
        return [16+stage*10+index*14+(index===1?z:x)*4, 8+stage*20+(index===1?0:y)*8,
            4+index*10+(index===2?z*12:0)];
    }
    for (const [path, build, guest] of tests)
    {
        const /** @type {any} */ out = {}, /** @type {any} */ decl = {},
            /** @type {any} */ back = {}, /** @type {any} */ dest = {};
        ok(build.CreateDevice({ ...config, backBufferWidth: 32, backBufferHeight: 32 }, out, 0x40));
        const d = out.device;
        ok(d.GetRenderTarget(0, back));
        ok(d.CreateVertexDeclaration(elements, decl));
        ok(d.SetVertexDeclaration(decl.declaration));
        ok(d.CreateOffscreenPlainSurface(32, 32, 21, 2, dest));
        ok(d.SetRenderState(137, 0));
        ok(d.SetRenderState(7, 0));
        /** @type {any} */
        const textures = [{}, {}];
        for (let stage = 0;stage<2;stage++)
        {
            for (const kind of kinds)
            {
                const /** @type {any} */ o = {}, cube = kind==='Cube', vol = kind==='Volume';
                if (cube)
                {
                    ok(d.CreateCubeTexture(4, 1, 0, 21, 1, o));
                }
                else if (vol)
                {
                    ok(d.CreateVolumeTexture(4, 4, 4, 1, 0, 21, 1, o));
                }
                else
                {
                    ok(d.CreateTexture(4, 4, 1, 0, 21, 1, o));
                }
                const t = textures[stage][kind] = o.texture;
                for (let face = 0;face<(cube?6:1);face++)
                {
                    /** @type {any} */
                    const l = {};
                    if (cube)
                    {
                        ok(t.LockCubeRect(face, 0, l));
                    }
                    else if (vol)
                    {
                        ok(t.LockBox(0, l));
                    }
                    else
                    {
                        ok(t.LockRect(0, l));
                    }
                    const row = vol?l.RowPitch:l.Pitch;
                    const arr = new Uint8Array(vol?l.SlicePitch*4:row*4);
                    for (let z = 0;z<(vol?4:1);z++)
                    {
                        for (let y = 0;y<4;y++)
                        {
                            for (let x = 0;x<4;x++)
                            {
                                const [r, g, b] = color(stage, kind, x, y, cube?face:z);
                                arr.set([b, g, r, 255], (vol?z*l.SlicePitch:0)+y*row+x*4);
                            }
                        }
                    }
                    guest.setBytes(l.pBits, arr);
                    if (cube)
                    {
                        ok(t.UnlockCubeRect(face, 0));
                    }
                    else if (vol)
                    {
                        ok(t.UnlockBox(0));
                    }
                    else
                    {
                        ok(t.UnlockRect(0));
                    }
                }
            }
            ok(d.SetTextureStageState(stage, 1, stage===0?2:7));
            ok(d.SetTextureStageState(stage, 2, 2));
            ok(d.SetTextureStageState(stage, 3, 1));
            ok(d.SetTextureStageState(stage, 4, 2));
            ok(d.SetTextureStageState(stage, 5, 2));
            ok(d.SetTextureStageState(stage, 11, stage));
        }
        ok(d.SetSamplerState(1, 4, 0xff46371e));
        const /** @type {any} */ vs = {}, /** @type {any} */ shadow = {},
            /** @type {any} */ level = {}, /** @type {any} */ depth = {};
        const plan = [];
        if (linear)
        {
            ok(d.SetSamplerState(1, 5, 2));
            ok(d.SetSamplerState(1, 6, 2));
            const delta = 1/4096;
            for (const first of kinds)
            {
                for (let axis = 0;axis<3;axis++)
                {
                    for (const k of [-.03125, -delta, 0, delta, .03125, 1-.03125, 1-delta, 1,
                        1+delta,
                        1+.03125])
                    {
                        plan.push({ post: false, first, second: 'Volume', axis, k, mode: 4 });
                    }
                }
            }
        }
        else if (extra)
        {
            // Pass both texture coordinates unmodified through vs_2_0.
            ok(d.CreateVertexShader(Uint32Array.of(0xfffe0200,
                0x0200001f, 0x80000000, 0x900f0000, 0x0200001f, 0x80000005, 0x900f0001,
                0x0200001f, 0x80010005, 0x900f0002, 0x02000001, 0xc00f0000, 0x90e40000,
                0x02000001, 0xe00f0000, 0x90e40001, 0x02000001, 0xe00f0001, 0x90e40002, 65535),
            vs));
            ok(d.GetDepthStencilSurface(depth));
            ok(d.CreateTexture(32, 32, 1, 2, 75, 0, shadow));
            ok(shadow.texture.GetSurfaceLevel(0, level));
            ok(d.SetDepthStencilSurface(level.surface));
            ok(d.Clear(0, null, 2, 0, 1, 0));
            ok(d.SetDepthStencilSurface(depth.surface));
            textures[0].Shadow = textures[1].Shadow = shadow.texture;
            const all = [...kinds, 'Shadow'];
            for (const post of [false, true])
            {
                for (const first of all)
                {
                    for (const second of all)
                    {
                        plan.push({ post, first, second, mode: 3 });
                    }
                }
            }
        }
        else
        {
            for (const mode of [3, 5, 4, 3])
            {
                for (const first of kinds)
                {
                    for (const second of kinds)
                    {
                        plan.push({ post: false, first, second, mode });
                    }
                }
            }
        }
        for (const { first, second, mode, post, axis, k } of plan)
        {
            const name = first+'+'+second;
            const xyz = [.125, .375, .875],
                /** @type {any} */ uvw = [.875, .125, mode===3?.375:-.375];
            const a = color(0, first, 0, 1, first==='Cube'?4:3);
            let c = mode===4&&second==='Volume'?[70, 55, 30]
                :color(1, second, 3, 0, second==='Cube'?0:1);
            const modes = [1, 1, mode];
            if (linear)
            {
                const index = [0, 0, 0];
                for (let j = 0;j<3;j++)
                {
                    const i = (/** @type {any} */ (axis)+j)%3;
                    modes[i] = [4, 5, 3][j];
                    uvw[i] = [k, -.375, 1.125][j];
                    index[i] = [(k ?? 0)<.5?0:3, 1, 3][j];
                }
                c = /** @type {any} */
                    (k)<0||/** @type {any} */ (k)>1?[70, 55, 30]
                        :color(1, second, index[0], index[1], index[2]);
            }
            const shadow0 = first==='Shadow', shadow1 = second==='Shadow';
            const want = hex(shadow0?(shadow1?[255, 255, 255]:c):shadow1?a:a.map((v, i)=>v+c[i]));
            if (extra)
            {
                ok(d.SetVertexShader(post?vs.shader:null));
                ok(d.SetTextureStageState(1, 1, shadow0||shadow1?4:7));
            }
            ok(d.SetTexture(0, textures[0][first]));
            ok(d.SetTexture(1, textures[1][second]));
            for (let i = 0;i<3;i++)ok(d.SetSamplerState(1, 1+i, modes[i]));
            const bytes =
                new Uint8Array(
                    Float32Array.from(
                        [[-1, -1], [-1, 1], [1, -1], [1, 1]].flatMap(
                            ([x, y])=>[x, y, 0, ...xyz, ...uvw])).buffer);
            ok(d.BeginScene());
            ok(d.DrawPrimitiveUP(5, 2, bytes, 36));
            ok(d.EndScene());
            ok(await d.GetRenderTargetData(back.surface, dest.surface));
            /** @type {any} */
            const lock = {};
            ok(await dest.surface.LockRect(lock, null, 16));
            const [b, g, r] = guest.snapshot(lock.pBits+16*lock.Pitch+16*4, 3);
            ok(dest.surface.UnlockRect());
            const rgb = hex([r, g, b]);
            results.push(
                { path, name, mode, post, modes, xyz, uvw, want, rgb,
                    different: Number(rgb!==want) });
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
