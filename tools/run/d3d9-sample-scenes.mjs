/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { deviceRooms, testScratch } from '../../modules/core/src/layers/cache/testing.fixture.js';
import { portOver } from '../../modules/core/src/layers/memory/pointers.fixture.js';
import { createBackend } from '../../modules/core/src/layers/graphics/webgpu/backend.js';
import { gpuLimitsOf } from '../../modules/core/src/layers/graphics/webgpu/features.js';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { D3DSWAPEFFECT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';

const ok = hr=>{ if (hr !== 0) throw new Error('D3D9 HRESULT ' + hr); };
const rect = (left, top, right, bottom)=>({ left, top, right, bottom });

// SM3 forwards a three-component TEXCOORD. Zero alpha takes a distinct
// fallback color to distinguish a sampled zero from an unbound sampler.
export const vertex = Uint32Array.of(0xfffe0300,
    0x0200001f, 0x80000000, 0x900f0000, 0x0200001f, 0x80000005, 0x900f0001,
    0x0200001f, 0x80000000, 0xe00f0000, 0x0200001f, 0x80000005, 0xe00f0001,
    0x02000001, 0xe00f0000, 0x90e40000, 0x02000001, 0xe00f0001, 0x90e40001, 0xffff);
export const pixel = (volume, op = 66)=>Uint32Array.of(0xffff0300,
    0x05000051, 0xa00f0000, 0x3f333333, 0x3f4ccccd, 0x3f666666, 0,
    0x0200001f, 0x80000005, volume ? 0x90070000 : 0x90030000,
    0x0200001f, volume ? 0xa0000000 : 0x90000000, 0xa00f0800,
    0x03000000 | op, 0x800f0001, 0x90e40000, 0xa0e40800,
    0x02020029, 0x80ff0001, 0xa0ff0000,
    0x02000001, 0x800f0001, 0xa0e40000, 0x0000002b,
    0x02000001, 0x800f0800, 0x80e40001, 0xffff);

export async function run(batchSubmits){
    const adapter = await navigator.gpu.requestAdapter();
    const gpu = await adapter.requestDevice({ requiredLimits: gpuLimitsOf(adapter) });
    const module = await WebAssembly.compile(await (await fetch('/d3d9.wasm')).arrayBuffer());
    const errors = [];
    gpu.onuncapturederror = e=>errors.push(e.error.message);
    gpu.pushErrorScope('validation');
    const base = 0x40000000;
    let cursor = base;
    const ram = new Uint8Array(8 << 20);
    const guest = portOver(ram, {}, 4, base);
    const services = { ...deviceRooms(), guest, gpuDevice: gpu,
        backend: createBackend({ device: gpu, queue: gpu.queue, scratches: testScratch,
            now: ()=>performance.now(), presentTo: ()=>{} }),
        allocate(length){
            const at = cursor;
            cursor += length + 256;
            if (cursor > base + ram.length) throw new Error('D3D9 fixture ran out of memory');
            return at;
        } };
    const factory = rustFactory(services, (device, w, h, settings)=>
        createProbeSync(device, module, w, h, { ...settings, batchSubmits }), ()=>{});
    const made = {};
    ok(factory.make(services).CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD,
        backBufferCount: 1, lockableBackBuffer: true,
        backBufferWidth: 64, backBufferHeight: 64, backBufferFormat: 21,
        enableAutoDepthStencil: false }, made));
    const { device } = made;
    const results = [];
    const read = async(surface, x, y)=>{
        const lock = {};
        ok(await surface.LockRect(lock, rect(x, y, x + 1, y + 1), 0x10));
        const color = new DataView(ram.buffer, lock.pBits - base, 4).getUint32(0, true);
        ok(surface.UnlockRect());
        return color;
    };
    const render = {}, flat = {}, volume = {}, cube = {}, lock = {};
    ok(device.GetRenderTarget(0, render));
    ok(device.CreateTexture(2, 2, 1, 0, 21, 1, flat));
    ok(device.CreateVolumeTexture(2, 2, 2, 1, 0, 21, 1, volume));
    ok(device.CreateCubeTexture(2, 1, 0, 21, 1, cube));
    ok(flat.texture.LockRect(0, lock, null, 0));
    ram.fill(0x70, lock.pBits - base, lock.pBits - base + 2 * lock.Pitch);
    ok(flat.texture.UnlockRect(0));
    ok(volume.texture.LockBox(0, lock, null, 0));
    const at = lock.pBits - base;
    ram.fill(0x20, at, at + lock.SlicePitch);
    ram.fill(0x40, at + lock.SlicePitch, at + 2 * lock.SlicePitch);
    ok(volume.texture.UnlockBox(0));
    const decl = {}, vs = {}, ps2 = {}, ps3 = {};
    ok(device.SetRenderState(7, 0));
    ok(device.SetRenderState(22, 1));
    ok(device.CreateVertexDeclaration([0, 5].map((Usage, i)=>({
        Stream: 0, Offset: i * 12, Type: 2, Method: 0, Usage, UsageIndex: 0 })), decl));
    ok(device.SetVertexDeclaration(decl.declaration));
    ok(device.CreateVertexShader(vertex, vs));
    ok(device.SetVertexShader(vs.shader));
    ok(device.CreatePixelShader(pixel(false), ps2));
    ok(device.CreatePixelShader(pixel(true), ps3));
    ok(device.SetSamplerState(0, 5, 2));
    const word = n=>new Uint32Array(Float32Array.of(n).buffer)[0];
    const record = (name, ...args)=>[commandSlot(name), 8 + args.length * 4, ...args];
    const check = async(name, source, shader, expected, z = null)=>{
        const vertices = [-1, 1].flatMap(x=>[-1, 1].flatMap(y=>
            [x, y, 0.1, (x + 1)/2, (y + 1)/2, z ?? ((x + y + 2)/4)].map(word)));
        const commands = [record('BeginScene'), record('DrawPrimitiveUP', 5, 2, 1, 24, ...vertices),
            record('EndScene')];
        ok(device.Clear(0, null, 1, 0xff112233, 1, 0));
        ok(device.SetTexture(0, source?.texture ?? null));
        ok(device.SetPixelShader(shader.shader));
        const packet = new Uint8Array(Uint32Array.from(commands.flat()).buffer);
        if (device.commands(packet, []) !== commands.length) throw new Error('Rejected D3D9 packet');
        const value = (await read(render.surface, 32, 32)) & 0xffffff;
        results.push({ name, actual: value.toString(16), expected: expected.toString(16),
            different: Number(value !== expected) });
    };
    await check('2d_2d', flat, ps2, 0x707070);
    await check('3d_3d', volume, ps3, 0x303030);
    await check('2d_3d', flat, ps3, 0x707070);
    await check('3d_2d', volume, ps2, 0x303030);
    await check('volume-front', volume, ps2, 0x202020, 0.25);
    await check('volume-back', volume, ps2, 0x404040, 0.75);
    await check('unbound', null, ps2, 0);
    await check('cube-mismatch', cube, ps2, 0);
    await check('2d-again', flat, ps2, 0x707070);
    await check('volume-again', volume, ps3, 0x303030);
    await check('2d-cross-again', flat, ps3, 0x707070);
    await check('volume-cross-again', volume, ps2, 0x303030);
    await device.idle();
    const error = await gpu.popErrorScope();
    if (error || errors.length) throw new Error(error?.message ?? errors[0]);
    const stats = device.diagnostics();
    factory.closeAll();
    gpu.destroy();
    return { browser: navigator.userAgent, results, errors, stats };
}
