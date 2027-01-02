/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { testScratch } from '../../modules/core/src/layers/cache/testing.fixture.js';
import { deviceRooms } from '../../modules/core/src/layers/graphics/device-rooms.fixture.js';
import { portOver } from '../../modules/core/src/layers/memory/pointers.fixture.js';
import { createBackend } from '../../modules/core/src/layers/graphics/webgpu/backend.js';
import { gpuLimitsOf } from '../../modules/core/src/layers/graphics/webgpu/features.js';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { D3DSWAPEFFECT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';

/** @param {any} hr */
const ok = hr=>{ if (hr !== 0)
{
    throw new Error('D3D9 HRESULT ' + hr);
} };
/** @param {any} left @param {any} top @param {any} right @param {any} bottom */
const rect = (left, top, right, bottom)=>({ left, top, right, bottom });

export async function run(){
    const adapter = await navigator.gpu.requestAdapter();
    const gpu = await adapter.requestDevice({ requiredLimits: gpuLimitsOf(adapter) });
    const module = await WebAssembly.compile(await (await fetch('/d3d9.wasm')).arrayBuffer());
    /** @type {any[]} */
    const errors = [];
    gpu.onuncapturederror = (/** @type {any} */ e)=>errors.push(e.error.message);
    gpu.pushErrorScope('validation');
    const base = 0x40000000;
    let cursor = base;
    const ram = new Uint8Array(8 << 20);
    const guest = portOver(ram, {}, 4, base);
    const services = { ...deviceRooms(), guest, gpuDevice: gpu,
        backend: createBackend({ device: gpu, queue: gpu.queue, scratches: testScratch,
            now: ()=>performance.now(), presentTo: ()=>{} }),
        /** @param {number} length */
        allocate(length){
            const at = cursor;
            cursor += length + 256;
            if (cursor > base + ram.length)
            {
                throw new Error('D3D9 fixture ran out of memory');
            }
            return at;
        } };
    const factory =
        rustFactory(services,
            (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
                /** @type {any} */ settings)=>
                createProbeSync(device, module, w, h, settings), ()=>{});
    /** @type {any} */
    const made = {};
    ok(factory.make(services).CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD,
        backBufferCount: 1, lockableBackBuffer: true,
        backBufferWidth: 64, backBufferHeight: 64, backBufferFormat: 21,
        enableAutoDepthStencil: false }, made));
    const { device } = made;
    /** @type {any[]} */
    const results = [];
    /** @param {any} surface @param {number} x @param {number} y */
    const read = async(surface, x, y)=>{
        /** @type {any} */
        const lock = {};
        ok(await surface.LockRect(lock, rect(x, y, x + 1, y + 1), 0x10));
        const color = new DataView(ram.buffer, lock.pBits - base, 4).getUint32(0, true);
        ok(surface.UnlockRect());
        return color;
    };
    /** @type {any} */
    const render = {};
    ok(device.GetRenderTarget(0, render));
    /** @param {any} n */
    const ds = n=>{
        /** @type {any} */
        const out = {};
        ok(device.CreateDepthStencilSurface(n, n, 75, out));
        return out.surface;
    };
    /** @param {string} name @param {number} x @param {number} y @param {number} expected */
    const check = async(name, x, y, expected, surface = render.surface)=>{
        const value = await read(surface, x, y) & 0xffffff;
        results.push({ name, actual: value.toString(16), expected: expected.toString(16),
            different: Number(value !== expected) });
    };
    /** @param {number} key @param {number} value */
    const state = (key, value)=>ok(device.SetRenderState(key, value));
    /** @param {any} n */
    const word = n=>new Uint32Array(Float32Array.of(n).buffer)[0];
    /** @param {string} name @param {...any} args */
    const record = (name, ...args)=>[commandSlot(name), 8 + args.length * 4, ...args];
    /** @param {number} z @param {any} [color] */
    const draw = (z, color, count = 1)=>{
        const sample = color === undefined;
        ok(device.SetFVF(sample ? 0x102 : 0x42));
        const vertices = [[0, 0], [1, 0], [0, 1], [1, 1]].flatMap(([x, y])=>[
            word(2 * x - 1), word(2 * y - 1), word(z), ...(sample ? [word(x), word(y)] : [color])]);
        const packet = new Uint8Array(Uint32Array.from([...record('BeginScene'),
            ...Array(count).fill(record('DrawPrimitiveUP', 5, 2, 1, sample ? 20 : 16, ...vertices))
                .flat(),
            ...record('EndScene')]).buffer);
        if (device.commands(packet, []) !== 2 + count)
        {
            throw new Error('Rejected D3D9 packet');
        }
    };

    state(22, 1);
    state(137, 0);
    state(7, 0);
    // ps_2_0 reads s0 and adds 1/4 to each component, then writes oC0.
    /** @type {any} */
    const add = {};
    ok(device.CreatePixelShader(Uint32Array.of(0xffff0200,
        0x05000051, 0xa00f0000, ...Array(4).fill(word(0.25)),
        0x0200001f, 0x80000000, 0xb00f0000, 0x0200001f, 0x90000000, 0xa00f0800,
        0x03000042, 0x800f0000, 0xb0e40000, 0xa0e40800,
        0x03000002, 0x800f0800, 0x80e40000, 0xa0e40000, 0xffff), add));
    for (const n of [64, 32, 0])
    {
        const /** @type {any} */ out = {}, /** @type {any} */ level = {};
        ok(device.CreateTexture(32, 32, 1, 1, 21, 0, out));
        ok(out.texture.GetSurfaceLevel(0, level));
        ok(device.SetDepthStencilSurface(n ? ds(n) : null));
        ok(device.SetRenderTarget(0, level.surface));
        ok(device.SetTexture(0, out.texture));
        ok(device.Clear(0, null, 1, 0x01010101, 1, 0));
        ok(device.SetPixelShader(add.shader));
        draw(0.25, undefined, 3);
        ok(device.SetPixelShader(null));
        ok(device.SetRenderTarget(0, render.surface));
        ok(device.SetDepthStencilSurface(null));
        draw(0.5);
        await check('feedback-depth-' + n, 32, 32, 0xc1c1c1);
        ok(device.SetTexture(0, null));
    }
    await device.idle();
    const error = await gpu.popErrorScope();
    if (error || errors.length)
    {
        throw new Error(error?.message ?? errors[0]);
    }
    const stats = device.diagnostics();
    factory.closeAll();
    gpu.destroy();
    return { browser: navigator.userAgent, results, errors, stats };
}
