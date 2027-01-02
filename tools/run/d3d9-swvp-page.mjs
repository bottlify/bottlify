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

/** @param {any} reference @param {any} check */
export async function run(reference, check){
    const errors = [];
    /** @type {any[]} */
    const results = [];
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
    // Wine D3D9 visual.c test_mvp_software_vertex_shaders, relative branch.
    const tokens = Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000,
        0x05000051, 0xa00f0001, ...Array(4).fill(0x3f800000),
        0x0200002e, 0xb0010000, 0xa0000000, 0x03000001, 0xd00f0000, 0xa0e42000, 0xb0000000,
        0x02000001, 0xd0040000, 0xa0e40001, 0x02000001, 0xc00f0000, 0x90e40000, 0xffff);
    const quad = Float32Array.of(-1, -1, 0, 0, -1, 1, 0, 0, 1, 1, 0, 0, 1, -1, 0, 0);
    for (const i of [3, 7, 11, 15]) new Uint32Array(quad.buffer)[i] = 0xffff0000;
    const color = Float32Array.of(0, 1, 0, 1);
    for (const [path, build, guest] of tests)
    {
        const /** @type {any} */ out = {}, /** @type {any} */ decl = {},
            /** @type {any} */ vs = {}, /** @type {any} */ back = {}, /** @type {any} */ dest = {};
        ok(build.CreateDevice({ ...config }, out, 0x80));
        const d = out.device;
        ok(d.SetRenderState(137, 0));
        ok(d.SetSoftwareVertexProcessing(false));
        ok(d.CreateVertexShader(tokens, vs));
        ok(d.CreateVertexDeclaration([[0, 2, 0], [12, 4, 10]].map(([Offset, Type, Usage])=>
            ({ Stream: 0, Offset, Type, Usage, Method: 0, UsageIndex: 0 })), decl));
        ok(d.SetVertexDeclaration(decl.declaration));
        ok(d.SetVertexShader(vs.shader));
        ok(d.GetRenderTarget(0, back));
        ok(d.CreateOffscreenPlainSurface(640, 480, 21, 2, dest));
        /** @param {any} i */
        const index = i=>ok(d.SetVertexShaderConstantF(0, Float32Array.of(i, 0, 0, 0), 1));
        index(256);
        const hr = d.SetVertexShaderConstantF(256, color, 1)>>>0;
        /** @param {string} name @param {boolean | null} software @param {string} expected */
        const frame = async(name, software, expected)=>{
            ok(d.Clear(0, null, 1, 0, 0, 0));
            ok(d.BeginScene());
            if (software!==null)
            {
                ok(d.SetSoftwareVertexProcessing(software));
            }
            ok(d.DrawPrimitiveUP(5, 2, new Uint8Array(quad.buffer), 16));
            ok(d.EndScene());
            ok(await d.GetRenderTargetData(back.surface, dest.surface));
            /** @type {any} */
            const lock = {};
            ok(await dest.surface.LockRect(lock, null, 16));
            const [b, g, r, a] = guest.snapshot(lock.pBits+lock.Pitch*5+4*5, 4);
            ok(dest.surface.UnlockRect());
            const rgb = [r, g, b].map(n=>n.toString(16).padStart(2, '0')).join('');
            results.push({ path, name, software: d.GetSoftwareVertexProcessing(), rgb, a, expected,
                set256: '0x'+hr.toString(16), matchesExpected: rgb===expected,
                different: Number(check && (rgb!==expected||hr!==0)) });
            ok(await d.Present(true));
        };
        await frame('hw-unchecked', null, '0000ff');
        await frame('wine-24725', true, '00ffff');
        index(255);
        ok(d.SetVertexShaderConstantF(255, Float32Array.of(1, 0, 0, 1), 1));
        await frame('c255', null, 'ff00ff');
        index(1);
        await frame('def-c1', null, 'ffffff');
        index(256);
        ok(d.SetViewport({ X: 0, Y: 0, Width: 128, Height: 128, MinZ: 0, MaxZ: 1 }));
        await frame('relative-viewport-128', null, '00ffff');
        ok(d.SetViewport({ X: 0, Y: 0, Width: 640, Height: 480, MinZ: 0, MaxZ: 1 }));
        if (!check)
        {
            continue;
        }
        const pair = Float32Array.of(0, 1, 0, 1, 1, 0, 0, 1);
        /** @type {any} */
        const snapshot = {};
        ok(d.SetVertexShaderConstantF(255, pair, 2));
        ok(d.GetVertexShaderConstantF(255, 2, snapshot));
        if (pair.some((x, i)=>x!==snapshot.values[i]))
        {
            throw Error('Crossing getter');
        }
        index(256);
        await frame('spanning-high', null, 'ff00ff');
        await frame('toggle-hw', false, '0000ff');
        await frame('toggle-sw', true, 'ff00ff');
        index(255);
        await frame('spanning-low', null, '00ffff');
        index(2047);
        ok(d.SetVertexShaderConstantF(2047, Float32Array.of(64/255, 128/255, 0, 1), 1));
        await frame('c2047', null, '4080ff');
        index(2048);
        if ((d.SetVertexShaderConstantF(2048, color, 1)>>>0)!==0x8876086c)

        {
            throw Error('Expected invalid c2048');
        }
        await frame('outside-bank', null, '0000ff');
        index(-1);
        await frame('negative', null, '0000ff');
        /** @type {any} */
        const saved = {};
        ok(d.BeginStateBlock());
        ok(d.SetVertexShaderConstantF(256, color, 1));
        ok(d.EndStateBlock(saved));
        index(256);
        await frame('state-before', null, 'ff00ff');
        ok(saved.block.Apply());
        await frame('state-after', null, '00ffff');
    }
    const stats = { ...probe?.stats, reports };
    played?.root.close();
    direct?.closeAll();
    const error = await gpu.popErrorScope();
    if (error)
    {
        errors.push(error.message);
    }
    return { results, errors, stats, browser: navigator.userAgent };
}
