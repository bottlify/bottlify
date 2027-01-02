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
 * @param {any} reference @param {any} post @param {any} feedback
 * @param {any} oracle @param {any} sequence
 */
export async function run(reference, post, feedback, oracle, sequence){
    const errors = [], results = [];
    // Test-only counters in this isolated page. Count full GPU depth copies,
    // excluding the color copies used by the usual readback.
    let copies = 0;
    const prototype = GPUCommandEncoder.prototype, original = prototype.copyTextureToTexture;
    prototype.copyTextureToTexture = function(/** @type {any} */ src, /** @type {any[]} */ ...args){
        if (src.texture.format.startsWith('depth'))
        {
            copies++;
        }
        return original.call(this, src, ...args);
    };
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
    const values = { I: 29, J: 53, S: 191 };
    /** @param {any} kind */
    const color = kind=>kind==='C'?[9, 4, 7]:kind==='V'?[4, 11, 15]:[3, 5, 7];
    const plan =
        oracle ? feedback ? ['I', 'I', 'I', 'I', 'I', 'I'] : ['I', 'I', 'J', 'J', 'I', 'J']
            : feedback ? ['IFF', 'I-I', 'FII', '--I', 'IFVI', 'IFI'] :
                ['I', 'IF', 'FI', '-I', 'IFI', 'FFI', 'IFF', 'FIF', '---I', '----I--J', 'I-CVJI-S',
                    'FCSVI', 'FSVJI', 'FICVI', 'SIVJ', 'FIS', 'FISJ', 'FIJICVIF', 'III', 'IIJJ',
                    'IIIIIIII',
                    'FFFFFFFI', 'FFFFFFIF', 'FFFFFIFF', 'FFFFIFFF', 'FFFIFFFF', 'FFIFFFFF',
                    'FIFFFFFF',
                    'IFFFFFFF',
                    'F-S-I', 'FSI', 'FFS', 'FFI', 'FFS', 'FFI', 'FFF', 'I', 'J', 'I'];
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
                            const [r, g, b] = color(kind);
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
        const /** @type {any} */ saved = {}, /** @type {any} */ surfaces = {};
        ok(d.GetDepthStencilSurface(saved));
        for (const [kind, value] of Object.entries(values))
        {
            const /** @type {any} */ image = {}, /** @type {any} */ level = {};
            ok(d.CreateTexture(32, 32, 1, 2, kind==='S'?75:D3DFMT.INTZ, 0, image));
            textures[kind] = image.texture;
            ok(image.texture.GetSurfaceLevel(0, level));
            surfaces[kind] = level.surface;
            ok(d.SetDepthStencilSurface(level.surface));
            ok(d.Clear(0, null, 6, 0, value/255, 2));
            if (!feedback&&kind!=='S')

            {
                ok(d.Clear(1, [{ x1: 16, x2: 32, y1: 0, y2: 32 }], 2, 0, (value+13)/255, 0));
            }
        }
        ok(d.SetDepthStencilSurface(feedback?surfaces.I:saved.surface));
        ok(d.SetRenderState(14, feedback?1:0));
        ok(d.SetRenderState(7, feedback?1:0));
        ok(d.SetRenderState(23, 8)); // ALWAYS
        if (oracle)
        {
            /** @type {any} */
            const ps = {};
            const shader = Uint32Array.of(0xffff0200, 0x0200001f, 0x80000000, 0xb0030000,
                0x0200001f, 0x90000000, 0xa00f0800,
                0x03000042, 0x800f0000, 0xb0e40000, 0xa0e40800,
                0x02000001, 0x800f0800, 0x80e40000, 0xffff);
            ok(d.CreatePixelShader(shader, ps));
            ok(d.SetPixelShader(ps.shader));
        }
        let current = values.I;
        for (const [idx, name] of plan.entries())
        {
            const before = copies;
            const update = sequence&&feedback&&idx%2===0;
            if (update)
            {
                current = 51+idx;
            }
            /** @param {any} i */
            const right = i=>!feedback&&((i+idx)&1)!==0;
            let sum = [0, 0, 0], alpha = 255;
            for (let i = 0;i<8;i++)
            {
                const kind = name[i], bound = !!textures[kind];
                ok(d.SetTexture(i, bound?textures[kind]:null));
                /** @param {number} k @param {number} v */
                const state = (k, v)=>ok(d.SetTextureStageState(i, k, v));
                const multiply = kind==='S'||i===1&&name[0]==='S';
                state(1, !kind?1:i===0?2:multiply?4:7);
                state(2, bound?2:3);
                state(3, 1);
                state(4, 2);
                state(5, bound?2:3);
                state(11, i);
                if (sequence&&kind==='I')
                {
                    ok(d.SetSamplerState(i, 5, 2));
                    ok(d.SetSamplerState(i, 6, 2));
                }
                if (!kind)
                {
                    continue;
                }
                alpha = kind==='I'?current:kind==='J'?values.J:255;
                if (right(i)&&(kind==='I'||kind==='J'))
                {
                    alpha += 13;
                }
                if (!bound)
                {
                    continue;
                }
                const c =
                    kind==='S'?[255, 255, 255]:kind in values?Array(3).fill(alpha):color(kind);
                sum = i===0?c:sum.map((v, k)=>multiply?v*c[k]/255:Math.min(255, v+c[k]));
            }
            const writes = feedback&&idx%3!==1;
            if (feedback)
            {
                ok(d.SetRenderState(14, Number(writes)));
            }
            const nextDepth = 31+idx*3;
            const bytes = new Uint8Array(Float32Array.from([[-1, -1], [-1, 1], [1, -1], [1, 1]]
                .flatMap(
                    ([x, y])=>
                        [x, y, nextDepth/255,
                            ...range(8).flatMap(i=>[right(i)?.75:.375, .25, .5])])).buffer);
            ok(d.BeginScene());
            // No intermediate readback or submit. An aliasing read-only pass
            // must end before a partial clear or a depth-writing draw.
            if (sequence&&feedback)
            {
                ok(d.SetRenderState(14, 0));
                ok(d.DrawPrimitiveUP(5, 2, bytes, 108));
                if (update)
                {
                    ok(d.Clear(1, [{ x1: 8, x2: 16, y1: 4, y2: 12 }], 2, 0, current/255, 0));
                }
                ok(d.SetRenderState(14, Number(writes)));
            }
            ok(d.DrawPrimitiveUP(5, 2, bytes, 108));
            ok(d.EndScene());
            ok(await d.GetRenderTargetData(back.surface, dest.surface));
            /** @type {any} */
            const lock = {};
            ok(await dest.surface.LockRect(lock, null, 16));
            const [b, g, r, a] = guest.snapshot(lock.pBits+16*lock.Pitch+16*4, 4);
            ok(dest.surface.UnlockRect());
            const rgb = hex([r, g, b, a]), want = hex([...sum, alpha]);
            results.push(
                { path, post, name, oracle, feedback, sequence, current, writes,
                    copies: copies-before, want, rgb, different: Number(rgb!==want) });
            if (writes)
            {
                current = nextDepth;
            }
        }
    }
    const stats = { ...probe?.stats, reports };
    played?.root.close();
    direct?.closeAll();
    prototype.copyTextureToTexture = original;
    const error = await gpu.popErrorScope();
    if (error)
    {
        errors.push(error.message);
    }
    return { results, errors, stats, info: { architecture: gpu.adapterInfo?.architecture } };
}
