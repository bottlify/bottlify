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
    /** @param {number} format @param {number} value */
    const create = (format, value)=>{
        const /** @type {any} */ out = {}, /** @type {any} */ lock = {};
        ok(device.CreateTexture(1, 1, 1, 0, format, 1, out));
        ok(out.texture.LockRect(0, lock, null, 0));
        const v = new DataView(ram.buffer, lock.pBits - base);
        if (format === 60)
        {
            v.setUint16(0, value, true);
        }
        else
        {
            v.setUint32(0, value, true);
        }
        ok(out.texture.UnlockRect(0));
        return out.texture;
    };
    const bump = create(60, 0xff00);
    ok(device.SetRenderState(22, 1));
    ok(device.SetRenderState(137, 0));
    ok(device.SetFVF(0x42));
    /** @param {any} n */
    const word = n=>new Uint32Array(Float32Array.of(n).buffer)[0];
    /** @param {string} name @param {...any} args */
    const record = (name, ...args)=>[commandSlot(name), 8 + args.length * 4, ...args];
    const draw = async(color = 0x631c7d91)=>{
        const vertices =
            [-1, 1].flatMap(x=>[-1, 1].flatMap(y=>[word(x), word(y), word(0.1), color]));
        const commands = [record('BeginScene'), record('DrawPrimitiveUP', 5, 2, 1, 16, ...vertices),
            record('EndScene')];
        ok(device.Clear(0, null, 1, 0xff112233, 1, 0));
        const packet = new Uint8Array(Uint32Array.from(commands.flat()).buffer);
        if (device.commands(packet, []) !== commands.length)
        {
            throw new Error('Rejected D3D9 packet');
        }
        const value = await read(render.surface, 32, 32);
        return value;
    };
    /** @param {number} i @param {any} states */
    const stage = (i, states)=>{
        for (const [k, v] of Object.entries(
            states)) ok(device.SetTextureStageState(i, Number(k), v));
    };
    const reset = ()=>{
        for (let i = 0; i < 8; i++)
        {
            stage(i, { 1: 1, 2: 2, 3: 1, 4: 1, 5: 2, 6: 1, 28: 1, 32: 0 });
            ok(device.SetTexture(i, null));
        }
    };
    /** @param {number} i @param {number} arg */
    const select = (i, arg, result = 1)=>stage(i, { 1: 2, 2: arg, 4: 2, 5: arg, 28: result });
    const source = create(21, 0x87513d2a);
    ok(device.SetRenderState(60, 0x40704090));
    /** @param {string} name @param {number} count */
    const compare = async(name, count)=>{
        const expected = await draw();
        for (let i = count; i < 3; i++)
        {
            select(i, 1);
        }
        const value = await draw();
        results.push({ name, actual: value.toString(16), expected: expected.toString(16),
            different: Number(value !== expected) });
    };
    for (let op = 2; op <= 26; op++)
    {
        reset();
        if (op === 22 || op === 23)
        {
            ok(device.SetTexture(0, bump));
            ok(device.SetTexture(1, source));
            stage(0, { 1: op, 7: word(1), 8: word(1), 22: word(0.5), 23: word(0.25) });
            select(1, 2);
            await compare('bump-' + op, 2);
        }
        else
        {
            ok(device.SetTexture(0, source));
            stage(0, { 1: op, 2: 2, 3: 0, 4: op, 5: 2, 6: 0, 26: 6, 27: 6, 32: 0x78a45bc3 });
            await compare('operation-' + op, 1);
        }
    }
    for (const flags of [0, 16, 32, 48])
    {
        for (let arg = 0; arg <= 6; arg++)
        {
            reset();
            ok(device.SetTexture(0, source));
            select(0, flags | arg);
            stage(0, { 32: 0x78a45bc3 });
            await compare('argument-' + arg + '-' + flags, 1);
        }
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
