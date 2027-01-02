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

/**
 * @param {any} reference @param {any} states @param {any} fvf
 * @param {any} vtf
 */
export async function run(reference, states, fvf, vtf){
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
    /** @param {any} n */
    const range = n=>Array.from({ length: n }, (_, i)=>i);
    const elements = [{ Stream: 0, Offset: 0, Type: 2, Usage: 0, Method: 0, UsageIndex: 0 },
        ...range(8).map(
            i=>({ Stream: 0, Offset: 12+8*i, Type: 1, Usage: 5, Method: 0, UsageIndex: i }))];
    /** @param {any} rgb */
    const hex = rgb=>rgb.map((/** @type {any} */ v)=>v.toString(16).padStart(2, '0')).join('');
    const coords = range(8).map(i=>[(2*(i%4)+1)/8, (2*(i>>2)+1)/8]);
    const data =
        new Uint8Array(
            Float32Array.from(
                [[-1, -1], [-1, 1], [1, -1], [1, 1]].flatMap(([x, y])=>[x, y, 0, ...coords.flat()]))
                .buffer);
    /** @param {any} i @param {number} x @param {number} y */
    const color = (i, x, y)=>[3+2*i+2*x, 8+i+4*y, 2+2*i+x+y];
    /** @type {any[]} */
    const plan = [];
    // Revisit previous arities after the largest group to probe the pipeline cache.
    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 2, 8, 3])
    {
        for (const offset of [0, 3])
        {
            plan.push({ name: 'add'+n, n, offset });
        }
    }
    plan.push({ name: 'secondOnly', n: 2, skip: [0], offset: 3 });
    for (const skip of [[1, 2, 3, 4, 5, 6, 7], [0, 1, 2, 3, 4, 5, 6], [1, 2, 3, 4, 5, 6],
        [0, 2, 3, 4, 5, 6], [1], [0], [0, 2, 4, 6], [1, 2, 5, 6, 7], [0, 1, 2, 3, 4]])
    {
        plan.push({ name: 'sparse', n: 8, skip, offset: 2 });
    }
    for (let i = 0;i<8;i++)
    {
        plan.push({ name: 'select', n: 8, select: i, offset: 3 });
    }
    plan.push({ name: 'same', n: 8, same: true, offset: 0 });
    plan.push({ name: 'temp', n: 6, temp: true, offset: 5 });
    if (states)
    {
        plan.length = 0;
        for (const name of ['border', 'mirror', 'mip', 'linear', 'transform', 'project', 'flat',
            'clip', 'outside', 'bump'])
        {
            for (const select of [2, 3, 7])plan.push({ name, select, n: 8, offset: 1 });
        }
        plan.push({ name: 'reset', n: 8, offset: 1 });
    }
    /** @param {any} f */
    const bits = f=>new Uint32Array(Float32Array.of(f).buffer)[0];
    for (const [path, build, guest] of tests)
    {
        const /** @type {any} */ out = {}, /** @type {any} */ decl = {},
            /** @type {any} */ back = {}, /** @type {any} */ dest = {};
        ok(build.CreateDevice({ ...config, backBufferWidth: 32, backBufferHeight: 32 }, out, 0x40));
        const d = out.device;
        ok(d.GetRenderTarget(0, back));
        ok(d.CreateVertexDeclaration(elements, decl));
        if (fvf)
        {
            ok(d.SetFVF(0x802));
        }
        else
        {
            ok(d.SetVertexDeclaration(decl.declaration));
        }
        // vs_2_0 forwards position and all eight texture coordinates.
        /** @type {any} */
        const vs = {};
        const pass = Uint32Array.of(0xfffe0200,
            0x0200001f, 0x80000000, 0x900f0000,
            ...range(8).flatMap(i=>[0x0200001f, 0x80000005+(i<<16), 0x900f0001+i]),
            0x02000001, 0xc00f0000, 0x90e40000,
            ...range(8).flatMap(i=>[0x02000001, 0xe00f0000+i, 0x90e40001+i]), 65535);
        // vs_3_0 reads vertex sampler s0 at (0,0) and writes it to COLOR0,
        // alongside all 8 coordinate sets. Pixel s0 contains different data.
        const fetch = Uint32Array.of(0xfffe0300,
            0x05000051, 0xa00f0000, 0, 0, 0, 0,
            0x0200001f, 0x80000000, 0x900f0000,
            ...range(8).flatMap(i=>[0x0200001f, 0x80000005+(i<<16), 0x900f0001+i]),
            0x0200001f, 0x90000000, 0xa00f0800,
            0x0200001f, 0x80000000, 0xe00f0000,
            ...range(8).flatMap(i=>[0x0200001f, 0x80000005+(i<<16), 0xe00f0001+i]),
            0x0200001f, 0x8000000a, 0xe00f0009,
            0x0300005f, 0xe00f0009, 0xa0000000, 0xa0e40800,
            0x02000001, 0xe00f0000, 0x90e40000,
            ...range(8).flatMap(i=>[0x02000001, 0xe00f0001+i, 0x90e40001+i]), 65535);
        ok(d.CreateVertexShader(vtf?fetch:pass, vs));
        ok(d.SetVertexShader(vs.shader));
        ok(d.CreateOffscreenPlainSurface(32, 32, 21, 2, dest));
        ok(d.SetRenderState(137, 0));
        ok(d.SetRenderState(7, 0));
        ok(d.SetRenderState(60, 0xff000000));
        const textures = [];
        for (let stage = 0;stage<8;stage++)
        {
            const /** @type {any} */ o = {}, /** @type {any} */ l = {};
            ok(d.CreateTexture(4, 4, states?2:1, 0, 21, 1, o));
            const t = textures[stage] = o.texture;
            ok(t.LockRect(0, l));
            const arr = new Uint8Array(l.Pitch*4);
            for (let y = 0;y<4;y++)
            {
                for (let x = 0;x<4;x++)
                {
                    const [r, g, b] = color(stage, x, y);
                    arr.set([b, g, r, 255], y*l.Pitch+x*4);
                }
            }
            guest.setBytes(l.pBits, arr);
            ok(t.UnlockRect(0));
            if (states)
            {
                /** @type {any} */
                const m = {};
                ok(t.LockRect(1, m));
                const mip = new Uint8Array(m.Pitch*2);
                for (let y = 0;y
                    <2;y++)
                {
                    for (let x = 0;x<2;x++)mip.set([41, 56, 95+stage, 255], m.Pitch*y+4*x);
                }
                guest.setBytes(m.pBits, mip);
                ok(t.UnlockRect(1));
            }
        }
        if (vtf)
        {
            ok(d.SetTexture(257, textures[7]));
        }
        for (const row of plan)
        {
            const { n, skip = [], offset, select, same, temp } = row;
            const kind = row.name;
            const local = coords.map(v=>v.slice());
            if (states)
            {
                if (kind==='mirror'||kind==='border')
                {
                    local[select] = [-.625, .375];
                }
                if (kind==='bump')
                {
                    local[select] = [.125, .375];
                }
                if (kind==='linear')
                {
                    local[select] = [.5, .5];
                }
                ok(d.SetRenderState(9, kind==='flat'?1:2));
                ok(d.SetClipPlane(0, Float32Array.of(0, 0, 1, kind==='outside'?-1:1)));
                ok(d.SetRenderState(152, kind==='clip'||kind==='outside'?1:0));
                ok(d.Clear(0, null, 1, 0xff222944, 1, 0));
            }
            let sum = vtf&&select===undefined?color(7, 0, 0):[0, 0, 0];
            for (let i = 0;i<8;i++)
            {
                const id = same?1:i;
                // d3d8/render.js texture stages use the logical stage number
                // for shader outputs, even with a non-default TEXCOORDINDEX.
                const src = (i+offset)%8;
                const bound = i<n&&!skip.includes(i);
                ok(d.SetTexture(i, bound?textures[id]:null));
                /** @param {number} k @param {number} v */
                const state = (k, v)=>ok(d.SetTextureStageState(i, k, v));
                // SELECTARG1 starts or replaces the sum, SELECTARG2 holds it.
                state(1, i>=n?1:(i===0&&!vtf)||i===select?2:select!==undefined&&i>select?3:7);
                state(2, bound?2:3);
                state(3, temp&&i===5?5:1);
                state(4, 2);
                state(5, 3);
                state(11, src);
                state(28, temp&&i===4?5:1);
                if (states)
                {
                    const active = i===select;
                    /** @param {number} k @param {number} v */
                    const sampler = (k, v)=>ok(d.SetSamplerState(i, k, v));
                    sampler(1, active&&kind==='mirror'?5:active&&kind==='border'?4:1);
                    sampler(4, 0xff062135+i*65536);
                    sampler(5, active&&kind==='linear'?2:1);
                    sampler(6, active&&kind==='linear'?2:1);
                    sampler(7, 1);
                    sampler(9, +(active&&kind==='mip'));
                    const project = active&&kind==='project';
                    state(24, project?0x103:active&&kind==='transform'?2:0);
                    if (active&&(project||kind==='transform'))
                    {
                        const w = project?2:1;
                        ok(d.SetTransform(16+i,
                            Float32Array.of(0, 0, 0, 0, 0, 0, 0, 0, .375*w, .625*w, w, 0, 0, 0, 0,
                                1)));
                    }
                    if (kind==='bump'&&i+1===select)
                    {
                        const [u, v] = local[i];
                        state(1, 22);
                        const [r] = color(id, Math.floor(4*u), Math.floor(4*v));
                        state(7, bits(.25*255/r));
                    }
                }
                if (bound&&(select===undefined||select===i))
                {
                    const [u, v] = coords[i];
                    const c = color(id, Math.floor(4*u), Math.floor(4*v));
                    sum = sum.map((s, k)=>s+c[k]);
                }
            }
            if (kind==='mirror')
            {
                sum = color(select, 2, 1);
            }
            if (kind==='border')
            {
                sum = [6+select, 33, 53];
            }
            if (kind==='linear')
            {
                sum = color(select, 1.5, 1.5);
            }
            // A programmable vertex stage bypasses the fixed texture matrix.
            if (kind==='bump')
            {
                sum = color(select, 1, 1);
            }
            if (kind==='mip')
            {
                sum = [95+select, 56, 41];
            }
            if (kind==='outside')
            {
                sum = [34, 41, 68];
            }
            const want = hex(sum);
            const bytes =
                states?new Uint8Array(Float32Array.from([[-1, -1], [-1, 1], [1, -1], [1, 1]]
                    .flatMap(([x, y])=>[x, y, 0, ...local.flat()])).buffer):data;
            ok(d.BeginScene());
            ok(d.DrawPrimitiveUP(5, 2, bytes, 76));
            ok(d.EndScene());
            ok(await d.GetRenderTargetData(back.surface, dest.surface));
            /** @type {any} */
            const lock = {};
            ok(await dest.surface.LockRect(lock, null, 16));
            const [b, g, r] = guest.snapshot(lock.pBits+16*lock.Pitch+16*4, 3);
            ok(dest.surface.UnlockRect());
            const rgb = hex([r, g, b]);
            results.push({ path, fvf, vtf, ...row, want, rgb, different: Number(rgb!==want) });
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
