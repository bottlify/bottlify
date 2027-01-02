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
    // Wine D3D9 visual.c test_mvp_software_vertex_shaders, static software shader, followed by
    // relative addressing.
    const tokens = Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000,
        0x05000051, 0xa00f0001, ...Array(4).fill(0x3f800000),
        0x0200002e, 0xb0010000, 0xa0000000, 0x03000001, 0xd00f0000, 0xa0e42000, 0xb0000000,
        0x02000001, 0xd0040000, 0xa0e40001, 0x02000001, 0xc00f0000, 0x90e40000, 0xffff);
    /** @param {number} index @param {any} [values] */
    function shader(index, values){
        const def = values ? [0x05000051, 0xa00f0000+index,
            ...new Uint32Array(Float32Array.from(values).buffer)] : [];
        return Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000,
            ...def, 0x02000001, 0xd00f0000, 0xa0e40000+index,
            0x02000001, 0xc00f0000, 0x90e40000, 0xffff);
    }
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
        /** @type {any} */
        const sw = {};
        const create = d.CreateVertexShader(shader(256, [1, 1, 1, 1]), sw)>>>0;
        ok(d.CreateVertexDeclaration([[0, 2, 0], [12, 4, 10]].map(([Offset, Type, Usage])=>
            ({ Stream: 0, Offset, Type, Usage, Method: 0, UsageIndex: 0 })), decl));
        ok(d.SetVertexDeclaration(decl.declaration));
        ok(d.SetVertexShader(sw.shader??null));
        ok(d.GetRenderTarget(0, back));
        ok(d.CreateOffscreenPlainSurface(640, 480, 21, 2, dest));
        /** @param {any} i */
        const index = i=>ok(d.SetVertexShaderConstantF(0, Float32Array.of(i, 0, 0, 0), 1));
        const invalid = 0x8876086c;
        let hr = 0;
        /** @param {string} name @param {boolean | null} software @param {string} expected */
        const frame =
            async(name, software, expected, expectedHr = 0,
                /** @type {number | null} */ clear = 0)=>
            {
                if (clear!==null)
                {
                    ok(d.Clear(0, null, 1, clear, 0, 0));
                }
                ok(d.BeginScene());
                if (software!==null)
                {
                    ok(d.SetSoftwareVertexProcessing(software));
                }
                const draw = d.DrawPrimitiveUP(5, 2, new Uint8Array(quad.buffer), 16)>>>0;
                ok(d.EndScene());
                ok(await d.GetRenderTargetData(back.surface, dest.surface));
                /** @type {any} */
                const lock = {};
                ok(await dest.surface.LockRect(lock, null, 16));
                const [b, g, r, a] = guest.snapshot(lock.pBits+lock.Pitch*5+4*5, 4);
                ok(dest.surface.UnlockRect());
                const rgb = [r, g, b].map(n=>n.toString(16).padStart(2, '0')).join('');
                results.push(
                    { path, name, software: d.GetSoftwareVertexProcessing(), rgb, a, expected,
                        create: '0x'+create.toString(16), draw: '0x'+draw.toString(16),
                        expectedHr: '0x'+expectedHr.toString(16),
                        matchesExpected: rgb===expected && draw===expectedHr && create===0
                            && hr===0,
                        different: Number(
                            check && (rgb!==expected||draw!==expectedHr||create!==0||hr!==0)) });
                ok(await d.Present(true));
            };
        await frame('wine-24630-24637', null, '000000', invalid, null);
        await frame('wine-24653', null, 'ff0000');
        await frame('wine-24674', true, 'ffffff');
        ok(d.SetSoftwareVertexProcessing(false));
        ok(d.SetVertexShader(vs.shader));
        index(256);
        hr = d.SetVertexShaderConstantF(256, color, 1)>>>0;
        await frame('relative-hw', null, '0000ff');
        await frame('wine-24725', true, '00ffff');
        if (!check)
        {
            continue;
        }
        const /** @type {any} */ blue = {}, /** @type {any} */ external = {},
            /** @type {any} */ low = {};
        ok(d.CreateVertexShader(shader(2047, [0, 0, 1, 1]), blue));
        ok(d.CreateVertexShader(shader(256), external));
        ok(d.CreateVertexShader(shader(255, [1, 1, 0, 1]), low));
        ok(d.SetVertexShader(sw.shader));
        await frame('def-overrides-set', null, 'ffffff');
        ok(d.SetVertexShader(external.shader));
        await frame('external-c256', null, '00ff00');
        ok(d.SetVertexShader(blue.shader));
        await frame('static-c2047', null, '0000ff');
        await frame('switch-back-preserve-clear', false, '112233', invalid, 0xff112233);
        for (const i of [3, 7, 11, 15]) new Uint32Array(quad.buffer)[i] = 0xff3388ee;
        await frame('retry-vertex', null, '3388ee');
        await frame('restore-same-shader', true, '0000ff');
        ok(d.SetVertexShader(low.shader));
        await frame('hw-legal-c255', false, 'ffff00');
        ok(d.SetVertexShader(sw.shader));
        await frame('rebound-hw', null, '000000', invalid);
        await frame('rebound-sw', true, 'ffffff');
        for (const i of [3, 7, 11, 15]) new Uint32Array(quad.buffer)[i] = 0xffff0000;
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
