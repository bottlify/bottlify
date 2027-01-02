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

/** @param {any} reference @param {any} controls @param {any} point */
export async function run(reference, controls, point){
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
    const ram = new Uint8Array((8) << 20);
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
    const shared = await sharedGuest({ ramBytes: (16)<<20, base: 0x40000000 });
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
    if (point)
    {
        await pointTest(tests, elements, ok, config, results);
        const stats = { ...probe?.stats, reports };
        played?.root.close();
        direct?.closeAll();
        const error = await gpu.popErrorScope();
        if (error)
        {
            errors.push(error.message);
        }
        return { results, errors, stats, point,
            info: { architecture: gpu.adapterInfo?.architecture } };
    }
    const modes = ['WRAP', 'MIRROR', 'CLAMP', 'BORDER', 'MIRRORONCE'];
    const dir = [1, 1, 1];
    const directions = [dir, ...[0, 1, 2].flatMap(a=>[1, -1].map(s=>[0, 1, 2].map(k=>k===a?s:0))),
        ...[0, 1, 2].flatMap(a=>[0.001, 0.02].map(delta=>[0, 1, 2].map(k=>k===a?1+delta:1))),
        [1, 1, 0], [1, 0, 1], [0, 1, 1], [-1, -1, -1]];
    const W = 128;
    /** @param {any} v */
    const hex = v=>v.toString(16).padStart(6, '0');
    /**
     * Same physical face colors in both D3D9 and raw WebGPU. Optional
     * controls identify precisely which of the three positive faces contribute.
     *
     * @param {number} face @param {string} kind
     */
    function texels(face, kind){
        const pixels = new Uint32Array(W*W);
        for (let i = 0;i<pixels.length;i++)
        {
            const l = i%W<W/2;
            pixels[i] = kind==='labels'
                ? [0xffff0000, 0xff808080, 0xff00ff00, 0xff404040, 0xff0000ff, 0xff202020][face]
                : kind==='solid'?0xff0000ff
                    : ((face===0)===l?0xff0000ff:0xffff0000);
        }
        return new Uint8Array(pixels.buffer);
    }
    // Each as the fixed function reads it, and as a program of version 1 does.
    const plan = [false, true].flatMap(one=>modes.map(
        (mode, i)=>({ kind: 'wine', uv: dir, filter: 2, mode: i+1, one })));
    const judged = plan.length;
    if (controls)
    {
        for (const kind of ['wine', 'labels', 'solid'])
        {
            for (const filter of [1, 2])
            {
                for (const uv of directions)plan.push({ kind, uv, filter, mode: 3, one: false });
            }
        }
    }
    for (const [path, build, guest] of tests)
    {
        const /** @type {any} */ out = {}, /** @type {any} */ decl = {},
            /** @type {any} */ back = {}, /** @type {any} */ dest = {},
            /** @type {any} */ surface = {}, /** @type {any} */ cube = {},
            /** @type {any} */ program = {};
        ok(build.CreateDevice({ ...config }, out, 0x40));
        const d = out.device;
        ok(d.GetRenderTarget(0, back));
        ok(d.CreateVertexDeclaration(elements, decl));
        ok(d.SetVertexDeclaration(decl.declaration));
        // ps_1_1: tex t0; mov r0, t0
        ok(d.CreatePixelShader(Uint32Array.of(
            0xffff0101, 0x42, 0xb00f0000, 1, 0x800f0000, 0xb0e40000, 0xffff), program));
        ok(d.CreateOffscreenPlainSurface(W, W, 21, 2, surface));
        ok(d.CreateCubeTexture(W, 1, 0, 21, 0, cube));
        ok(d.CreateOffscreenPlainSurface(640, 480, 21, 2, dest));
        let current = null, currentFilter = 0;
        for (const row of plan)
        {
            const { kind, uv, filter, mode, one } = row;
            if (current!==kind)
            {
                if (current!==null)
                {
                    ok(d.SetTexture(0, null));
                }
                for (let i = 0;i<6;i++)
                {
                    if (i<2||kind==='labels')
                    {
                        /** @type {any} */
                        const lock = {};
                        ok(await surface.surface.LockRect(lock, null, 0));
                        if (lock.Pitch!==W*4)
                        {
                            throw Error('Unexpected pitch '+lock.Pitch);
                        }
                        guest.setBytes(lock.pBits, texels(i, kind));
                        ok(surface.surface.UnlockRect());
                    }
                    /** @type {any} */
                    const face = {};
                    ok(cube.texture.GetCubeMapSurface(i, 0, face));
                    ok(d.UpdateSurface(surface.surface, null, face.surface, null));
                    face.surface.Release?.();
                }
                ok(d.SetTexture(0, cube.texture));
                current = kind;
                currentFilter = 0;
            }
            if (currentFilter!==filter)
            {
                ok(d.SetSamplerState(0, 6, filter));
                ok(d.SetSamplerState(0, 5, filter));
                ok(d.SetSamplerState(0, 4, 0xff00ff00));
                ok(d.SetRenderState(137, 0));
                currentFilter = filter;
            }
            ok(d.SetSamplerState(0, 1, mode));
            ok(d.SetSamplerState(0, 2, mode));
            const quad =
                new Uint8Array(
                    Float32Array.from(
                        [[-1, -1], [-1, 1], [1, -1], [1, 1]].flatMap(([x, y])=>[x, y, 0, ...uv]))
                        .buffer);
            ok(d.SetPixelShader(one ? program.shader : null));
            ok(d.BeginScene());
            ok(d.DrawPrimitiveUP(5, 2, quad, 24));
            ok(d.EndScene());
            ok(await d.GetRenderTargetData(back.surface, dest.surface));
            /** @type {any} */
            const lock = {};
            ok(await dest.surface.LockRect(lock, null, 16));
            const [b, g, r] = guest.snapshot(lock.pBits+240*lock.Pitch+320*4, 3);
            ok(dest.surface.UnlockRect());
            const rgb = hex((r<<16)+(g<<8)+b);
            const different =
                results.filter(a=>a.path===path).length<judged?Number(r>1||g>1||b<254):null;
            results.push({ path, ...row, rgb, different });
            ok(await d.Present(true));
            ok(d.Clear(0, null, 1, 0, 0, 0));
        }
    }
    const native = [];
    // Direct native shader, no engine resource handling, no vertex interpolation.
    const cube =
        gpu.createTexture(
            { size: [W, W, 6], format: 'bgra8unorm',
                usage: GPUTextureUsage.COPY_DST|GPUTextureUsage.TEXTURE_BINDING });
    const img =
        gpu.createTexture(
            { size: [8, 8], format: 'bgra8unorm',
                usage: GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC });
    const buf =
        gpu.createBuffer({ size: 2048, usage: GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ });
    const data =
        gpu.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST });
    const m = gpu.createShaderModule({ code: `
        @group(0) @binding(0) var<uniform> u:vec4f;
        @group(0) @binding(1) var image:texture_cube<f32>;
        @group(0) @binding(2) var samp:sampler;
        @vertex fn vert(@builtin(vertex_index) i:u32) -> @builtin(position) vec4f {
            return vec4f(2.*f32(i>>1u)-1.,2.*f32(i&1u)-1.,0.1,1.);
        }
        @fragment fn frag()->@location(0) vec4f {
            return textureSample(image,samp,u.xyz);
        }` });
    const pipe = gpu.createRenderPipeline({ layout: 'auto',
        vertex: { module: m, entryPoint: 'vert' }, primitive: { topology: 'triangle-strip' },
        fragment: { module: m, entryPoint: 'frag', targets: [{ format: 'bgra8unorm' }] } });
    let current = null;
    for (const row of plan)
    {
        const { kind, uv, filter, mode } = row;
        if (current!==kind)
        {
            for (let face = 0;face
                <6;face++)
            {
                gpu.queue.writeTexture({ texture: cube, origin: [0, 0, face] },
                    texels(face, kind), { bytesPerRow: 4*W }, [W, W, 1]);
            }
            current = kind;
        }
        const addressModeU =
            ['repeat', 'mirror-repeat', 'clamp-to-edge', 'clamp-to-edge', 'clamp-to-edge'][mode-1];
        const minFilter = filter===1?'nearest':'linear';
        const sampler =
            gpu.createSampler(
                { addressModeU, addressModeV: addressModeU, minFilter, magFilter: minFilter });
        const group = gpu.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [
            { binding: 0, resource: { buffer: data } },
            { binding: 1, resource: cube.createView({ dimension: 'cube' }) },
            { binding: 2, resource: sampler }] });
        gpu.queue.writeBuffer(data, 0, Float32Array.of(...uv, 1));
        const cmd = gpu.createCommandEncoder();
        const pass =
            cmd.beginRenderPass(
                { colorAttachments: [
                    { view: img.createView(), loadOp: 'clear', storeOp: 'store',
                        clearValue: [0, 0, 0, 1] }] });
        pass.setPipeline(pipe);pass.setBindGroup(0, group);pass.draw(4);pass.end();
        cmd.copyTextureToBuffer({ texture: img }, { buffer: buf, bytesPerRow: 256 }, [8, 8]);
        gpu.queue.submit([cmd.finish()]);
        await buf.mapAsync(GPUMapMode.READ);
        const pixels = new Uint8Array(buf.getMappedRange());
        const colors = new Set();
        for (let y = 0;y<8;y++)
        {
            for (let x = 0;x<8;x++)
            {
                const off = y*256+4*x;
                colors.add(hex(pixels[off]+pixels[off+1]*256+pixels[off+2]*65536));
            }
        }
        buf.unmap();
        native.push({ ...row, addressModeU, rgb: [...colors].join(',') });
    }
    cube.destroy();data.destroy();buf.destroy();img.destroy();
    const stats = { ...probe?.stats, reports };
    played?.root.close();
    direct?.closeAll();
    const error = await gpu.popErrorScope();
    if (error)
    {
        errors.push(error.message);
    }
    return { results, errors, stats, native, controls, browser: navigator.userAgent, info: {
        vendor: gpu.adapterInfo?.vendor, architecture: gpu.adapterInfo?.architecture,
        description: gpu.adapterInfo?.description,
        isFallbackAdapter: gpu.adapterInfo?.isFallbackAdapter } };
}

/**
 * CPU oracle independent of shader snapping. Each texel identifies its
 * cube face, mip and local coordinates in the output RGB.
 *
 * @param {any} tests @param {any} elements @param {any} ok @param {any} config
 * @param {any} results
 */
async function pointTest(tests, elements, ok, config, results){
    const W = 8;
    /** @param {any} v */
    const hex = v=>v.toString(16).padStart(6, '0');
    /** @param {number} face @param {number} mip @param {number} s @param {number} t */
    function code(face, mip, s, t){ return ((face*32+16+mip*4)<<16)+(s<<13)+(t<<5); }
    function expected(/** @type {any} */ [x, y, z], /** @type {number} */ level){
        const major = Math.max(Math.abs(x), Math.abs(y), Math.abs(z));
        const [face, s, t] = Math.abs(x)===major?(x>0?[0, -z, -y]:[1, z, -y]):
            Math.abs(y)===major?(y>0?[2, x, z]:[3, x, -z]):z>0?[4, x, -y]:[5, -x, -y];
        const w = W>>level;
        /** @param {any} f */
        const index = f=>Math.min(w-1, Math.floor(w*(f/major+1)/2));
        return hex(code(face, level, index(s), index(t)));
    }
    const dirs = [];
    for (const x of [-1, 0, 1])
    {
        for (const y of [-1, 0, 1])
        {
            for (const z of [-1, 0, 1])
            {
                if (x||y||z)
                {
                    dirs.push([x, y, z]);
                }
            }
        }
    }
    for (const sign of [-1, 1])
    {
        for (const a of [-0.5, -0.25, 0.25, 0.5])
        {
            dirs.push([sign, a, 0.75], [a, sign, -0.75], [-0.75, a, sign]);
        }
    }
    for (const [path, factory, guest] of tests)
    {
        const /** @type {any} */ out = {}, /** @type {any} */ decl = {},
            /** @type {any} */ back = {}, /** @type {any} */ dest = {},
            /** @type {any} */ cube = {};
        ok(factory.CreateDevice({ ...config, backBufferWidth: 32, backBufferHeight: 32 }, out,
            0x40));
        const d = out.device;
        ok(d.GetRenderTarget(0, back));
        ok(d.CreateVertexDeclaration(elements, decl));
        ok(d.SetVertexDeclaration(decl.declaration));
        ok(d.CreateCubeTexture(W, 4, 0, 21, 1, cube));
        ok(d.CreateOffscreenPlainSurface(32, 32, 21, 2, dest));
        for (let face = 0;face<6;face++)
        {
            for (let level = 0;level<4;level++)
            {
                const /** @type {any} */ l = {}, n = W>>level;
                ok(cube.texture.LockCubeRect(face, level, l));
                const arr = new Uint32Array(l.Pitch*n/4);
                for (let t = 0;t<n;t++)
                {
                    for (let s = 0;s<n;s++)
                    {
                        arr[l.Pitch*t/4+s] = 0xff000000+code(face, level, s, t);
                    }
                }
                guest.setBytes(l.pBits, new Uint8Array(arr.buffer));
                ok(cube.texture.UnlockCubeRect(face, level));
            }
        }
        ok(d.SetTexture(0, cube.texture));
        ok(d.SetRenderState(137, 0));
        ok(d.SetRenderState(7, 0));
        // Magnify, forced minima, nearest/trilinear mip selection at
        // integral LOD, and mixed MAG/MIN policies selecting point.
        for (const [mag, min, mip, level] of [[1, 1, 0, 0], [1, 2, 1, 0], [2, 1, 1, 1],
            [1, 1, 2, 2], [1, 1, 1, 3]])
        {
            ok(d.SetSamplerState(0, 5, mag));
            ok(d.SetSamplerState(0, 6, min));
            ok(d.SetSamplerState(0, 7, mip));
            ok(d.SetSamplerState(0, 9, level));
            for (const uv of dirs)
            {
                const quad =
                    new Uint8Array(
                        Float32Array.from(
                            [[-1, -1], [-1, 1], [1, -1], [1, 1]].flatMap(
                                ([x, y])=>[x, y, 0, ...uv])).buffer);
                ok(d.BeginScene());
                ok(d.DrawPrimitiveUP(5, 2, quad, 24));
                ok(d.EndScene());
                ok(await d.GetRenderTargetData(back.surface, dest.surface));
                /** @type {any} */
                const lock = {};
                ok(await dest.surface.LockRect(lock, null, 16));
                const [b, g, r] = guest.snapshot(lock.pBits+16*lock.Pitch+16*4, 3);
                ok(dest.surface.UnlockRect());
                const rgb = hex((r<<16)+(g<<8)+b);
                const want = expected(uv, level);
                results.push(
                    { path, uv, mag, min, mip, level, rgb, want, different: Number(rgb!==want) });
            }
        }
    }
}
