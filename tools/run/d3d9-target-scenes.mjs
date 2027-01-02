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
    /** @param {number} w @param {number} h */
    const rt = (w, h, format = 21)=>{
        /** @type {any} */
        const out = {};
        ok(device.CreateRenderTarget(w, h, format, format === 21, out));
        return out.surface;
    };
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
    /** @param {number} w @param {number} h */
    const view =
        (w, h, y = 0)=>
            ok(device.SetViewport({ X: 0, Y: y, Width: w, Height: h, MinZ: 0, MaxZ: 1 }));
    /** @param {any} n */
    const word = n=>new Uint32Array(Float32Array.of(n).buffer)[0];
    /** @param {string} name @param {...any} args */
    const record = (name, ...args)=>[commandSlot(name), 8 + args.length * 4, ...args];
    /** @param {number} z @param {number} [color] */
    const draw = (z, color)=>{
        const sample = color === undefined;
        ok(device.SetFVF(sample ? 0x102 : 0x42));
        const vertices = [[0, 0], [1, 0], [0, 1], [1, 1]].flatMap(([x, y])=>[
            word(2 * x - 1), word(2 * y - 1), word(z), ...(sample ? [word(x), word(y)] : [color])]);
        const packet = new Uint8Array(Uint32Array.from([...record('BeginScene'),
            ...record('DrawPrimitiveUP', 5, 2, 1, sample ? 20 : 16, ...vertices),
            ...record('EndScene')]).buffer);
        if (device.commands(packet, []) !== 3)
        {
            throw new Error('Rejected D3D9 packet');
        }
    };

    // Mismatched color attachments, larger depth, and a viewport covering all three.
    const short = rt(1, 1), tall = rt(1, 2);
    ok(device.SetRenderTarget(0, short));
    ok(device.SetRenderTarget(1, tall));
    ok(device.SetDepthStencilSurface(ds(4)));
    view(64, 64);
    ok(device.Clear(0, null, 3, 0xffff0000, 0.5, 0));
    await check('mrt-first', 0, 0, 0xff0000, short);
    await check('mrt-second', 0, 1, 0xff0000, tall);
    view(1, 1);
    ok(device.Clear(0, null, 3, 0xff00ff00, 0.25, 0));
    await check('mrt-partial-first', 0, 0, 0x00ff00, short);
    await check('mrt-partial-top', 0, 0, 0x00ff00, tall);
    await check('mrt-partial-bottom', 0, 1, 0xff0000, tall);
    ok(device.SetRenderTarget(1, null));
    ok(device.SetRenderTarget(0, render.surface));
    const depth = ds(64);
    const empty = rt(32, 32, 0x4c4c554e);
    state(22, 1);
    state(137, 0);
    state(7, 1);
    state(14, 1);
    state(23, 4);
    for (const order of ['depth-first', 'null-first'])
    {
        ok(device.SetDepthStencilSurface(depth));
        ok(device.Clear(0, null, 3, 0xff000000, 1, 0));
        if (order === 'null-first')
        {
            ok(device.SetDepthStencilSurface(null));
        }
        ok(device.SetRenderTarget(0, empty));
        if (order === 'null-first')
        {
            ok(device.SetDepthStencilSurface(depth));
        }
        view(56, 48, 16);
        draw(0.5, 0xffff0000);
        ok(device.SetRenderTarget(0, render.surface));
        draw(0.75, 0xff00ff00);
        await check(order + '-inside', 24, 24, 0);
        await check(order + '-extended', 52, 48, 0);
        await check(order + '-outside', 60, 48, 0x00ff00);
    }

    ok(device.SetDepthStencilSurface(null));
    state(7, 0);
    for (const [fmt, expected] of [[22, 0x0000ff], [21, 0x7f0080], [50, 0x181818]])
    {
        const /** @type {any} */ out = {}, /** @type {any} */ level = {};
        ok(device.CreateTexture(32, 32, 1, 1, fmt, 0, out));
        ok(out.texture.GetSurfaceLevel(0, level));
        ok(device.SetRenderTarget(0, level.surface));
        ok(device.Clear(0, null, 1, 0x80ff0000, 1, 0));
        state(27, 1);
        if (fmt === 50)
        {
            state(19, 2);
            state(20, 1);
            draw(0.5, 0x80103000);
            state(19, 5);
            state(20, 6);
            draw(0.5, 0x80201000);
        }
        else
        {
            state(19, 7);
            state(20, 8);
            draw(0.5, 0xff0000ff);
        }
        state(27, 0);
        ok(device.SetRenderTarget(0, render.surface));
        ok(device.SetTexture(0, out.texture));
        draw(0.5);
        ok(device.SetTexture(0, null));
        await check('sample-format-' + fmt, 32, 32, expected);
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
