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
/** @param {number} left @param {number} top @param {number} right @param {number} bottom */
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
    const /** @type {any} */ render = {}, out = {};
    ok(device.GetRenderTarget(0, render));
    ok(device.CreateTexture(256, 256, 2, 0, 22, 1, out));
    const { texture } = /** @type {any} */ (out);
    /** @param {number} level @param {number} color */
    const fill = (level, color, flags = 0x8000)=>{
        /** @type {any} */
        const lock = {};
        ok(texture.LockRect(level, lock, null, flags));
        const size = 256 >> level;
        for (let y = 0; y < size; y++)
        {
            new Uint32Array(ram.buffer, lock.pBits - base + y * lock.Pitch, size).fill(color);
        }
        ok(texture.UnlockRect(level));
    };
    /** @param {string} name @param {number} x @param {number} y @param {number} expected */
    const check = async(name, x, y, expected)=>{
        const value = await read(render.surface, x, y) & 0xffffff;
        results.push({ name, actual: value.toString(16), expected: expected.toString(16),
            different: Number(value !== expected) });
    };
    ok(device.SetRenderState(22, 1));
    ok(device.SetRenderState(137, 0));
    ok(device.SetFVF(0x144));
    ok(device.SetTexture(0, texture));
    ok(device.SetSamplerState(0, 7, 1));
    // -4 LOD bias keeps mip 0 visible on the 64px target.
    ok(device.SetSamplerState(0, 8, 0xc0800000));
    /** @param {any} n */
    const word = n=>new Uint32Array(Float32Array.of(n).buffer)[0];
    /** @param {string} name @param {...any} args */
    const record = (name, ...args)=>[commandSlot(name), 8 + args.length * 4, ...args];
    const vertices = [[0, 0], [1, 0], [0, 1], [1, 1]].flatMap(([x, y])=>[
        word(x * 64 - 0.5), word(y * 64 - 0.5), word(0.5), word(1), 0xffffffff, word(x), word(y)]);
    /** @param {any} level */
    const draw = level=>[record('SetSamplerState', 0, 9, level),
        record('BeginScene'), record('DrawPrimitiveUP', 5, 2, 1, 28, ...vertices),
        record('EndScene')];
    const mark = record('Texture.AddDirtyRect', 1, 1, 96, 96, 160, 160);
    /** @param {any} records @param {any} [refs] */
    const send = (records, refs = [])=>{
        const packet = new Uint8Array(Uint32Array.from(records.flat()).buffer);
        if (device.commands(packet, refs) !== records.length)
        {
            throw new Error('Rejected D3D9 packet');
        }
    };
    fill(0, 0xff0080, 0);
    fill(1, 0xff8000, 0);
    send(draw(0));
    await check('first-level0', 32, 32, 0xff0080);
    send(draw(1));
    await check('first-level1', 32, 32, 0xff8000);
    fill(0, 0x00ff00);
    fill(1, 0x0000ff);
    send(draw(0));
    await check('unchanged', 32, 32, 0xff0080);
    send([mark, ...draw(0)], [texture]);
    await check('packet-rect-center', 32, 32, 0x00ff00);
    await check('packet-rect-outside', 1, 1, 0xff0080);
    send(draw(1));
    await check('packet-rect-mip-center', 32, 32, 0x0000ff);
    await check('packet-rect-mip-outside', 1, 1, 0xff8000);
    ok(texture.AddDirtyRect(null));
    send(draw(0));
    await check('all', 1, 1, 0x00ff00);
    fill(0, 0xffff00);
    fill(1, 0xff00ff);
    ok(device.EvictManagedResources());
    send(draw(1));
    await check('evict1', 32, 32, 0xff00ff);
    send(draw(0));
    await check('evict0', 32, 32, 0xffff00);
    fill(0, 0x001122);
    ok(texture.AddDirtyRect(rect(96, 96, 160, 160)));
    send(draw(0));
    await check('direct-rect-center', 32, 32, 0x001122);
    await check('direct-rect-outside', 1, 1, 0xffff00);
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
