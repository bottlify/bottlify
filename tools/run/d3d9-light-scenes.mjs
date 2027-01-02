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
    const factory = rustFactory(services, (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h, /** @type {any} */ settings)=>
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
    /** @param {any} name @param {any} expected */
    const check = async(name, expected)=>{
        const value = await read(render.surface, 32, 32) & 0xffffff;
        results.push({ name, actual: value.toString(16), expected: expected.toString(16),
            different: Number(value !== expected) });
    };
    /** @param {number} key @param {number} value */
    const state = (key, value)=>ok(device.SetRenderState(key, value));
    /** @param {any} n */
    const word = n=>new Uint32Array(Float32Array.of(n).buffer)[0];
    /** @param {string} name @param {...any} args */
    const record = (name, ...args)=>[commandSlot(name), 8 + args.length * 4, ...args];
    /** @param {...any} cmds */
    const send = (...cmds)=>{
        const packet = new Uint8Array(Uint32Array.from(cmds.flat()).buffer);
        if (device.commands(packet, []) !== cmds.length)
        {
            throw new Error('Rejected D3D9 packet');
        }
    };
    const corners = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
    /** @param {number} stride @param {any} vertex */
    const draw = (stride, vertex)=>{
        ok(device.Clear(0, null, 1, 0xffff00ff, 1, 0));
        send(record('BeginScene'), record('DrawPrimitiveUP', 5, 2, 1, stride,
            ...corners.flatMap(([x, y])=>vertex(x, y))), record('EndScene'));
    };
    const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    /** @param {any} m */
    const matrix = m=>send(record('SetTransform', 256, 1, ...m.map(word)));
    state(22, 1);
    state(7, 0);
    state(137, 1);
    ok(device.SetFVF(0x52));
    send(record('LightEnable', 0, 1));
    for (const [name, world, point, normal, expected] of [
        ['identity', identity, (/** @type {any} */ x, /** @type {any} */ y)=>[x, y, 0], [0, 0, -1], 0xff],
        ['singular', [1, 0, 1, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 0, 0.5, 1],
            (/** @type {any} */ x, /** @type {any} */ y)=>[x, y, 0], [0, 0, -1], 0xff],
        ['rotation', [0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, 0, 10, 10, 10, 1],
            (/** @type {number} */ x, /** @type {number} */ y)=>[-10, y-10, 10-x], [-1, 0, 0], 0xff],
        ['projective', [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, -1, 10, 10, 10, 0],
            (/** @type {number} */ x, /** @type {number} */ y)=>[x-10, y-10, -10], [0, 0, -1], 0],
        ['identity-again', identity, (/** @type {any} */ x, /** @type {any} */ y)=>[x, y, 0], [0, 0, -1], 0xff],
    ])
    {
        matrix(world);
        draw(28, (/** @type {any} */ x, /** @type {any} */ y)=>[.../** @type {any} */ (point)(x, y).map(word), .../** @type {any} */ (normal).map(word), 0xff0000ff]);
        await check(name, expected);
    }
    send(record('LightEnable', 0, 0));
    state(137, 0);
    state(60, 0xff404040);
    ok(device.SetFVF(2));
    /** @param {number} i @param {number} k @param {number} v */
    const stage = (i, k, v)=>ok(device.SetTextureStageState(i, k, v));
    stage(0, 1, 7);
    stage(0, 2, 0);
    stage(0, 3, 4);
    stage(1, 1, 4);
    stage(1, 2, 3);
    stage(1, 3, 1);
    // A vertex shader writes 2.0 to COLOR0/1. The fixed fragment adds the
    // colors, saturates the sum and multiplies by TEXTUREFACTOR without textures.
    const /** @type {any} */ vs = {}, /** @type {any} */ ps = {};
    ok(device.CreateVertexShader(Uint32Array.of(0xfffe0101,
        31, 0x80000000, 0x900f0000, 81, 0xa00f0000, ...Array(4).fill(word(1)),
        1, 0xc00f0000, 0x90e40000, 2, 0xd00f0000, 0xa0e40000, 0xa0e40000,
        2, 0xd00f0001, 0xa0e40000, 0xa0e40000, 65535), vs));
    ok(device.CreatePixelShader(Uint32Array.of(0xffff0101, 81, 0xa00f0000,
        ...Array(4).fill(word(0.25)), 2, 0x800f0000, 0x90e40000, 0x90e40001,
        5, 0x800f0000, 0x80e40000, 0xa0e40000, 65535), ps));
    const unlit = ()=>draw(12, (/** @type {any} */ x, /** @type {any} */ y)=>[word(x), word(y), word(0.1)]);
    unlit();
    await check('fixed', 0x404040);
    ok(device.SetVertexShader(vs.shader));
    unlit();
    await check('vs-fixed', 0x404040);
    ok(device.SetPixelShader(ps.shader));
    unlit();
    await check('vs-ps', 0x7f7f7f);
    ok(device.SetPixelShader(null));
    state(60, 0xff208040);
    unlit();
    await check('vs-fixed-new-factor', 0x208040);
    stage(1, 1, 1);
    stage(0, 1, 2);
    stage(0, 2, 3);
    unlit();
    await check('vs-fixed-single-factor', 0x208040);
    stage(0, 1, 4);
    stage(0, 2, 2);
    stage(0, 3, 1);
    unlit();
    await check('vs-unbound-default', 0xffffff);
    ok(device.SetVertexShader(null));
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
