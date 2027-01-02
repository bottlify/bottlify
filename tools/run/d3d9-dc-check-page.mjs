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
export async function run(reference){
    const errors = [], results = [];
    addEventListener('securitypolicyviolation', e=>errors.push(e.violatedDirective));
    const binary = await (await fetch('/d3d9-record.wasm')).arrayBuffer();
    const adapter = await navigator.gpu.requestAdapter();
    const gpu = await adapter.requestDevice({ requiredLimits: gpuLimitsOf(adapter) });
    const module = await WebAssembly.compile(await (await fetch('/d3d9.wasm')).arrayBuffer());
    // Instrument actual exports, forwarding each call unchanged.
    const Native = WebAssembly.Instance;
    /** @type {any[]} */
    const calls = [];
    WebAssembly.Instance = class extends Native {
        /** @param {WebAssembly.Module} m @param {any} imports */
        constructor(m, imports){
            super(m, imports);
            if (m!==module)
            {
                return;
            }
            const exports = { ...this.exports };
            for (const name of ['target_pitch', 'target_pixels'])
            {
                /** @type {any} */
                const invoke = exports[name];
                if (!invoke)
                {
                    continue;
                }
                exports[name] = (/** @type {any[]} */ ...args)=>{
                    const answer = invoke(...args);
                    calls.push({ name, args, answer });
                    return answer;
                };
            }
            Object.defineProperty(this, 'exports', { value: exports });
        }
    };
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
    /** @param {any} bytes */
    const hex = bytes=>[...bytes].map(n=>n.toString(16).padStart(2, '0')).join('');
    for (const [path, build, guest] of tests)
    {
        /** @type {any} */
        const out = {};
        ok(build.CreateDevice({ ...config, backBufferWidth: 5, backBufferHeight: 3,
            enableAutoDepthStencil: false }, out, 0x40));
        const d = out.device;
        for (const format of [21, 22, 23, 24, 25])
        {
            const /** @type {any} */ src = {}, /** @type {any} */ dst = {},
                /** @type {any} */ bad = {};
            ok(d.CreateRenderTarget(5, 3, format, true, src));
            ok(d.CreateOffscreenPlainSurface(5, 3, format, 2, dst));
            ok(d.CreateOffscreenPlainSurface(4, 3, format, 2, bad));
            ok(d.SetRenderTarget(0, src.surface));
            ok(d.Clear(0, null, 1, 0x9afb6214, 1, 0));
            ok(d.Clear(1, [{ x1: 1, y1: 1, x2: 4, y2: 3 }], 1, 0x45c83973, 1, 0));
            ok(await d.GetRenderTargetData(src.surface, dst.surface));
            /** @param {any} s */
            const read = async s=>{
                /** @type {any} */
                const locked = {};
                ok(await s.LockRect(locked, null, 16));
                const value = hex(guest.snapshot(locked.pBits, 3*locked.Pitch));
                ok(s.UnlockRect());
                return value;
            };
            const copied = await read(dst.surface);
            let /** @type {any} */ section, deleted = 0;
            /** @type {any} */
            const dc = {};
            const gdi = {
                /** @param {any} s */
                createSurfaceDc(s){ section = s;return 0x503; },
                /** @param {number} n */
                deleteSurfaceDc(n){ deleted = n;return true; }
            };
            const middle = calls.length;
            ok(await src.surface.GetDC(gdi, dc));
            const shown = hex(guest.snapshot(section.bits, 3*section.pitch));
            const nested = await src.surface.GetDC(gdi, {});
            const badRelease = src.surface.ReleaseDC(dc.dc+1, gdi);
            // Change the first pixel via the guest section, as GDI would.
            const red = format<=22?[0, 0, 255, 255]:format===23?[0, 248]:[0, 252];
            guest.setBytes(section.bits, new Uint8Array(red));
            ok(src.surface.ReleaseDC(dc.dc, gdi));
            const dcCalls = calls.slice(middle);
            ok(await d.GetRenderTargetData(src.surface, dst.surface));
            const updated = await read(dst.surface);
            const want = hex(red)+copied.slice(red.length*2);
            results.push({ path, format, pitch: section.pitch, bits: section.bitCount,
                deleted, nested: nested>>>0, badRelease: badRelease>>>0, copied, shown, want,
                updated, dcCalls,
                different: +(copied!==shown||updated!==want||deleted!==0x503||!nested
                    ||!badRelease) });
        }
    }
    WebAssembly.Instance = Native;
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
