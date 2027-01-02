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
import { edge, background } from './d3d9-scenes.mjs';
/** @param {any} gpu @param {any} texture */
async function read(gpu, texture){
    const staging = gpu.createBuffer({ size: edge * edge * 4,
        usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
    const encoder = gpu.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture }, { buffer: staging, bytesPerRow: edge * 4 },
        [edge, edge]);
    gpu.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    const bytes = new Uint8ClampedArray(staging.getMappedRange().slice(0));
    staging.destroy();
    if (texture.format === 'bgra8unorm')
    {
        for (let i = 0; i < bytes.length; i += 4)
        {
            [bytes[i], bytes[i + 2]] = [bytes[i + 2], bytes[i]];
        }
    }
    else if (texture.format !== 'rgba8unorm')
    {
        throw new Error('Unknown readback format ' + texture.format);
    }
    return bytes;
}

/** @param {any} scene @param {any} expected @param {any} actual */
function compare(scene, expected, actual){
    // A skipped draw in both implementations must not make a transform test pass.
    const center = 4 * (edge / 2 * edge + edge / 2);
    if (scene.center?.some(
        (/** @type {any} */ value, /** @type {number} */ i)=>expected[center + i] !== value))
    {
        throw new Error('Unexpected reference center pixel for ' + scene.name + ': '
            + expected.slice(center, center + 4));
    }
    for (const { x, y, rgba } of scene.probes ?? [])
    {
        const offset = (y * edge + x) * 4;
        if (rgba.some((/** @type {any} */ v, /** @type {number} */ i)=>v !== expected[offset + i]))
        {
            throw new Error('Unexpected reference pixel for ' + scene.name + ' at ' + x + ',' + y
                + ': ' + expected.slice(offset, offset + 4));
        }
    }
    /** @type {any} */
    const row = { name: scene.name, commands: scene.calls, covered: 0, different: 0, maxDelta: 0 };
    const rgba = [background >> 16 & 255, background >> 8 & 255, background & 255, 255];
    for (let p = 0; p < expected.length; p += 4)
    {
        let delta = 0;
        let covered = false;
        for (let channel = 0; channel < 4; channel++)
        {
            const i = p + channel;
            covered ||= expected[i] !== rgba[channel];
            delta = Math.max(delta, Math.abs(expected[i] - actual[i]));
        }
        if (covered)
        {
            row.covered++;
        }
        if (delta)
        {
            row.different++;
            row.maxDelta = Math.max(row.maxDelta, delta);
            row.first ??= { x: p / 4 % edge, y: Math.floor(p / 4 / edge),
                js: [...expected.slice(p, p + 4)], rust: [...actual.slice(p, p + 4)] };
        }
    }
    if (!scene.equivalent && (row.covered === 0) !== (scene.name === 'clear'))
    {
        throw new Error('Unexpected reference coverage for ' + scene.name);
    }
    return row;
}

import { sharedGuest } from '../../modules/core/src/layers/graphics/remote/lending.fixture.js';
import { recordedDirect3D,
    playedAtOnce } from '../../modules/core/src/layers/graphics/remote/direct3d.js';
import { withRecordedVertices } from '../../modules/core/src/layers/graphics/d3d9-core/live/record-vertices.mjs';
import { playRust } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';

export async function run(){
    const errors = [], results = [];
    addEventListener('securitypolicyviolation', e=>errors.push(e.violatedDirective));
    const binary = await (await fetch('/d3d9-record.wasm')).arrayBuffer();
    const adapter = await navigator.gpu.requestAdapter();
    const gpu = await adapter.requestDevice({ requiredLimits: gpuLimitsOf(adapter) });
    const module = await WebAssembly.compile(await (await fetch('/d3d9.wasm')).arrayBuffer());
    gpu.onuncapturederror = (/** @type {any} */ event)=>errors.push(event.error.message);
    gpu.pushErrorScope('validation');
    const config = { swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: edge,
        backBufferHeight: edge, backBufferFormat: D3DFMT.A8R8G8B8, enableAutoDepthStencil: false };
    let texture, cursor = 0x40000000;
    const ram = new Uint8Array(8 << 20);
    const backend = createBackend({ device: gpu, queue: gpu.queue, scratches: testScratch,
        presentTo: ({ surface })=>{ texture = surface.texture; }, now: ()=>performance.now() });
    const options = { ...deviceRooms(), backend, gpuDevice: gpu,
        watchWrites: ()=>({ sets: testSpanSets, brought: ()=>0, take: ()=>[] }),
        guest: portOver(ram, {}, 4, cursor),
        createSampler: (/** @type {any} */ descriptor)=>gpu.createSampler(descriptor),
        allocate: (/** @type {any} */ size)=>{ const at = cursor;cursor += size+256;return at; } };
    let /** @type {any} */ probe, calls = 0, next = 0x40800000;
    const shared = await sharedGuest({ ramBytes: 16<<20, base: 0x40000000 });
    const services = { ...options, guest: shared.guest, allocate: (/** @type {any} */ size)=>{
        const at = next;
        next += size+256;
        return at;
    }, watchWrites: shared.watchWrites, lastWrite: shared.lastWrite, holdPages: shared.holdPages };
    const played =
        playRust({ ...services, writeBack: shared.raw.setBytes, borrower: shared.borrower },
            (/** @type {any} */ d, /** @type {number} */ w, /** @type {number} */ h,
            /** @type {any} */ settings)=>
            {
                probe = createProbeSync(d, module, w, h, settings);
                probe.processVertices = ()=>{ throw new Error('Second vertex calculation'); };
                return probe;
            }, ()=>{});
    const transport = playedAtOnce(played, shared);
    const called = transport.called.bind(transport);
    transport.called = (wait, name, ...args)=>{
        if (name==='ProcessVertices')
        {
            if (wait!==0)
            {
                throw new Error('Unexpected WAIT '+wait);
            }
            calls++;
        }
        return called(wait, name, ...args);
    };
    const factory = withRecordedVertices(createDirect3D9, binary);
    const root = recordedDirect3D(factory, services, transport);
    const /** @type {any} */ js = {}, /** @type {any} */ rust = {};
    if (createDirect3D9({ ...options, watchWrites: undefined }).CreateDevice({ ...config }, js) ||
        root.CreateDevice({ ...config }, rust))
    {
        throw new Error('CreateDevice');
    }
    /** @param {any} hr */
    function ok(hr){ if (hr !== 0)
    {
        throw new Error('D3D9 HRESULT ' + hr);
    } }
    /** @type {any[]} */
    const timings = [];
    /** @param {any} d @param {any} guest */
    function painter(d, guest){
        const /** @type {any} */ src = {}, /** @type {any} */ dst = {};
        ok(d.CreateVertexBuffer(64, 0, 0x42, 2, src));
        ok(d.CreateVertexBuffer(80, 0, 0x44, 1, dst));
        ok(d.SetRenderState(22, 1));
        ok(d.SetRenderState(137, 0));
        return function(/** @type {any} */ { x, color, flags }){
            const bytes = new ArrayBuffer(64);
            const points = new Float32Array(bytes);
            const colors = new Uint32Array(bytes);
            for (let i = 0; i<4; i++)
            {
                points.set([i&1 ? .25 : -.25, i&2 ? -.5 : .5, .25], 4*i);
                colors[4*i+3] = color;
            }
            guest.setBytes(src.buffer.base, new Uint8Array(bytes));
            ok(d.SetTransform(256,
                Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1)));
            ok(d.SetFVF(0x42));
            ok(d.SetStreamSource(0, src.buffer, 0, 16));
            const tick = performance.now();
            ok(d.ProcessVertices(0, 0, 4, dst.buffer, null, flags));
            if (d===rust.device)
            {
                timings.push(performance.now()-tick);
            }
            ok(d.SetFVF(0x44));
            ok(d.SetStreamSource(0, dst.buffer, 0, 20));
            ok(d.Clear(0, null, 1, background, 1, 0));
            ok(d.BeginScene());
            ok(d.DrawPrimitive(5, 0, 2));
            ok(d.EndScene());
            return [...guest.snapshot(dst.buffer.base, 80)];
        };
    }
    const a = painter(js.device, options.guest), b = painter(rust.device, shared.guest);
    /** @type {any} */
    let last;
    for (const [name, x, color, flags] of /** @type {any[][]} */ ([['first', 0, 0xffff0000, 0],
        ['left', -.5, 0xff00ff00, 0],
        ['right', .5, 0xff0000ff, 0], ['no-copy', 0, 0xffff0000, 1],
        ['repaint', 0, 0xffffff00, 0]]))
    {
        /** @type {any} */
        const c = flags ? last : color;
        last = c;
        const scene = { name, x, color, flags, probes: [{ x: edge*(1+x)/2, y: edge/2,
            rgba: [c>>16&255, c>>8&255, c&255, 255] }] };
        const jsVB = a(scene);
        ok(js.device.Present());
        await js.device.idle();
        const expected = await read(gpu, texture);
        const rustVB = b(scene);
        const actual = await read(gpu, probe.flush());
        const row = compare(scene, expected, actual);
        const differentBytes = jsVB.filter((v, i)=>rustVB[i]!==v).length;
        if (row.covered !== edge*edge/8)
        {
            throw new Error('Unexpected coverage '+row.covered);
        }
        results.push({ ...row, differentBytes, jsVB, rustVB });
    }
    if (calls!==results.length)
    {
        throw new Error('Missing calls');
    }
    played.root.close();
    const time = ()=>performance.now();
    const begin = time();
    const small = new WebAssembly.Module(binary);
    const compiled = time();
    const first = /** @type {any} */ (new WebAssembly.Instance(small));
    const instance = time();
    const stats =
        { calls, recordProcessMs: timings, bytes: binary.byteLength,
            imports: WebAssembly.Module.imports(small),
            initial: first.exports.memory.buffer.byteLength, capacity: first.exports.capacity(),
            warmCompileMs: compiled-begin, warmInstantiateMs: instance-compiled,
            measurements: /** @type {any[]} */ ([]) };
    for (const [label, build] of [['js', createDirect3D9], ['bytes', factory],
        ['module', withRecordedVertices(createDirect3D9, small)]])
    {
        /** @type {any} */
        const out = {};
        const top = /** @type {any} */
            (build)({ ...services, backend: undefined, drawsFrom: ()=>{},
                renderedElsewhere: true });
        ok(top.CreateDevice({ ...config }, out));
        const d = out.device, n = 1000, /** @type {any} */ src = {}, /** @type {any} */ dst = {};
        ok(d.CreateVertexBuffer(n*16, 0, 0x42, 2, src));
        ok(d.CreateVertexBuffer(n*20, 0, 0x44, 1, dst));
        ok(d.SetRenderState(137, 0));
        ok(d.SetFVF(0x42));
        ok(d.SetStreamSource(0, src.buffer, 0, 16));
        const samples = [];
        for (let i = 0;i<41;i++)
        {
            const tick = time();
            ok(d.ProcessVertices(0, 0, n, dst.buffer, null, 0));
            samples.push(time()-tick);
        }
        const firstMs = samples.shift();
        samples.sort((x, y)=>x-y);
        stats.measurements.push({ label, n, firstMs, medianMs: samples[20], p90Ms: samples[35] });
    }
    const error = await gpu.popErrorScope();
    if (error)
    {
        errors.push(error.message);
    }
    return { results, errors, stats, browser: navigator.userAgent };
}
