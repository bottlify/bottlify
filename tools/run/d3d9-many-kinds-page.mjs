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

/** @param {any} reference @param {any} post @param {any} bump */
export async function run(reference, post, bump){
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
            i=>({ Stream: 0, Offset: 12+12*i, Type: 2, Usage: 5, Method: 0, UsageIndex: i }))];
    /** @param {any} rgb */
    const hex = rgb=>rgb.map((/** @type {any} */ v)=>v.toString(16).padStart(2, '0')).join('');
    const coords =
        [[7, 1, 3], [1, 7, 5], [5, 3, 7], [7, 5, 1], [3, 7, 1], [1, 5, 7], [5, 1, 3],
            [1, 3, 5]].map(c=>c.map(x=>x/8));
    /**
     * Cube texels are constant per face. Volumes encode the slice in blue.
     *
     * @param {string} kind @param {number} x @param {number} y @param {number} z
     */
    function color(kind, x, y, z){
        if (kind==='C')
        {
            return [8+z, 2+z*2, 4];
        }
        if (kind==='V')
        {
            return [12+x, 5+y*2, 11+z*3];
        }
        return [2+x, 4+y, 2];
    }
    const plan = [];
    for (const a of 'FCV') for (const b of 'FCV') for (const c of 'FCV')plan.push({ name: a+b+c });
    for (const name of ['CVFC', 'FCVVF', 'VFCVFC', 'CCFFVVC', 'VFCVFCVF', 'FVCVFCVF', 'VFCVFCVF',
        'F-C--V-F', '--V----C', '---C', '-------V', '-C-V-F', 'VVVVVVVV', 'CCCCCCCC', 'FFF', 'FCV'])
    {
        plan.push({ name, offset: 2 });
    }
    for (const name of ['FCS', 'SCV', 'CVS', 'FSCVFSVC', 'VCSFCVSC', 'SSS', '--S----V'])
    {
        plan.push({ name, offset: 1 });
    }
    for (const name of ['FCV', 'VFCV', 'CFCFVVFC'])
    {
        for (const mode of [4, 5, 3])
        {
            plan.push({ name, mode });
        }
    }
    if (bump)
    {
        plan.length = 0;
        for (const name of ['FCV', 'FVC', 'VCF', 'CVF', 'FCC', 'FVV'])
        {
            for (const op of [22, 23])
            {
                plan.push({ name, op });
            }
        }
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
        ok(d.SetVertexDeclaration(decl.declaration));
        if (post)
        {
            /** @type {any} */
            const vs = {};
            const pass = Uint32Array.of(0xfffe0200,
                0x0200001f, 0x80000000, 0x900f0000,
                ...range(8).flatMap(i=>[0x0200001f, 0x80000005+(i<<16), 0x900f0001+i]),
                0x02000001, 0xc00f0000, 0x90e40000,
                ...range(8).flatMap(i=>[0x02000001, 0xe00f0000+i, 0x90e40001+i]), 65535);
            ok(d.CreateVertexShader(pass, vs));
            ok(d.SetVertexShader(vs.shader));
        }
        ok(d.CreateOffscreenPlainSurface(32, 32, 21, 2, dest));
        ok(d.SetRenderState(137, 0));
        ok(d.SetRenderState(7, 0));
        ok(d.SetRenderState(60, 0xff000000));
        /** @type {any} */
        const textures = {};
        for (const kind of 'FCV')
        {
            const /** @type {any} */ o = {}, cube = kind==='C', vol = kind==='V';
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
            const t = textures[kind] = o.texture;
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
                            const [r, g, b] = color(kind, x, y, cube?face:z);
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
        const /** @type {any} */ shadow = {}, /** @type {any} */ level = {},
            /** @type {any} */ depth = {};
        ok(d.GetDepthStencilSurface(depth));
        ok(d.CreateTexture(32, 32, 1, 2, 75, 0, shadow));
        ok(shadow.texture.GetSurfaceLevel(0, level));
        ok(d.SetDepthStencilSurface(level.surface));
        ok(d.Clear(0, null, 2, 0, .5, 0));
        ok(d.SetDepthStencilSurface(depth.surface));
        textures.S = shadow.texture;
        for (const row of plan)
        {
            const { name, offset = 0, mode = 0 } = row;
            let sum = [0, 0, 0];
            const local = coords.map(v=>v.slice());
            for (let i = 0;i<8;i++)
            {
                const kind = name[i], src = (i+offset)%8, slot = post?i:src;
                const bound = !!textures[kind];
                ok(d.SetTexture(i, bound?textures[kind]:null));
                /** @param {number} k @param {any} v */
                const state = (k, v)=>ok(d.SetTextureStageState(i, k, v));
                const multiply = kind==='S'||i===1&&name[0]==='S';
                state(1, !kind?1:i===0?2:multiply?4:7);
                state(2, bound?2:3);
                state(3, 1);
                state(4, 2);
                state(5, 3);
                state(11, src);
                ok(d.SetSamplerState(i, 3, mode||1));
                ok(d.SetSamplerState(i, 4, 0xff24150c));
                if (!bound)
                {
                    continue;
                }
                if (kind==='V'&&mode)
                {
                    local[slot][2] = -.625;
                }
                const uv = local[slot];
                const [x, y, z] = uv.map(q=>Math.floor(4*q));
                let c;
                if (kind==='C')
                {
                    c = color(kind, x, y, 2*uv.indexOf(Math.max(...uv)));
                }
                else if (kind==='V'&&mode===4)
                {
                    c = [36, 21, 12];
                }
                else if (kind==='S')
                {
                    c = Array(3).fill(uv[2]<=.5?255:0);
                }
                else
                {
                    c = color(kind, x, y, mode===5?2:mode===3?0:z);
                }
                if (bump&&i===1)
                {
                    // Force a one-texel offset for the flat target. The same
                    // offset cannot move a cube or a volume. Luminance 0
                    // must suppress the target RGB regardless of its type.
                    state(1, row.op);
                    state(7, bits(.25*255/c[0]));
                    state(22, bits(0));
                    state(23, bits(0));
                    continue;
                }
                if (bump&&i===2)
                {
                    if (kind==='F')
                    {
                        c = color(kind, x+1, y, z);
                    }
                    if (row.op===23)
                    {
                        c = [0, 0, 0];
                    }
                }
                sum = i===0?c:sum.map((v, k)=>multiply?v*c[k]/255:Math.min(255, v+c[k]));
            }
            const bytes = new Uint8Array(Float32Array.from([[-1, -1], [-1, 1], [1, -1], [1, 1]]
                .flatMap(([x, y])=>[x, y, 0, ...local.flat()])).buffer);
            ok(d.BeginScene());
            ok(d.DrawPrimitiveUP(5, 2, bytes, 108));
            ok(d.EndScene());
            ok(await d.GetRenderTargetData(back.surface, dest.surface));
            /** @type {any} */
            const lock = {};
            ok(await dest.surface.LockRect(lock, null, 16));
            const [b, g, r] = guest.snapshot(lock.pBits+16*lock.Pitch+16*4, 3);
            ok(dest.surface.UnlockRect());
            const rgb = hex([r, g, b]), want = hex(sum);
            results.push({ path, post, ...row, want, rgb, different: Number(rgb!==want) });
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
