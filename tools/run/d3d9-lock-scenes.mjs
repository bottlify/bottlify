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
const /** @type {any} */ rect = (left, top, right, bottom)=>({ left, top, right, bottom });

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
        backBufferCount: 3, lockableBackBuffer: true,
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
    /** @param {any} surface @param {number} size @param {number} color */
    const fill = async(surface, size, color, area = null)=>{
        /** @type {any} */
        const lock = {};
        ok(await surface.LockRect(lock, area, 0));
        for (let y = 0; y < size; y++)
        {
            new Uint32Array(ram.buffer, lock.pBits - base + y * lock.Pitch, size).fill(color);
        }
        ok(surface.UnlockRect());
    };
    /** @param {number} n @param {number} pool */
    const plain = (n, pool)=>{
        /** @type {any} */
        const out = {};
        ok(device.CreateOffscreenPlainSurface(n, n, 21, pool, out));
        return out.surface;
    };
    /** @param {any} n */
    const target = n=>{
        /** @type {any} */
        const out = {};
        ok(device.CreateRenderTarget(n, n, 21, true, out));
        return out.surface;
    };
    /** @param {number} n @param {number} use */
    const tex = (n, use)=>{
        const /** @type {any} */ out = {}, /** @type {any} */ level = {};
        ok(device.CreateTexture(n, n, 1, use, 21, 0, out));
        ok(out.texture.GetSurfaceLevel(0, level));
        return level.surface;
    };
    /** @param {string} name @param {number} value @param {number} expected */
    const check = (name, value, expected)=>results.push({ name,
        actual: value.toString(16), expected: expected.toString(16),
        different: Number(value !== expected) });
    const rt = target(64), dest = tex(64, 1), temp = plain(64, 2);
    const red = 0xffff0000, green = 0xff00ff00, blue = 0xff0000ff, grey = 0xff808080;
    for (const [kind, color] of [['plain', green], ['texture', blue], ['rt-tex', 0xffffffff],
        ['target', 0xff000000]])
    {
        for (const size of [64, 32])
        {
            /** @type {any} */
            const expected = size === 64 ? color : red;
            const source = kind === 'plain' ? plain(size, 0)
                : kind === 'target' ? target(size) : tex(size, Number(kind === 'rt-tex'));
            if (kind === 'plain' || kind === 'target')
            {
                await fill(source, size, expected);
            }
            else
            {
                const from = size === 64 ? temp : plain(size, 2);
                await fill(from, size, expected);
                ok(device.UpdateSurface(from, null, source, null));
            }
            const at = size === 64 ? 32 : 48;
            ok(device.StretchRect(source, null, dest, null, 0));
            ok(await device.GetRenderTargetData(dest, temp));
            check(kind + '-' + size + '-to-tex', await read(temp, at, at), expected);
            ok(device.StretchRect(source, null, rt, null, 0));
            check(kind + '-' + size + '-to-rt', await read(rt, at, at), expected);
        }
    }
    await fill(rt, 4, blue, rect(7, 9, 11, 13));
    ok(device.StretchRect(rt, null, dest, null, 0));
    ok(await device.GetRenderTargetData(dest, temp));
    check('subrect-inside', await read(temp, 7, 10), blue);
    check('subrect-outside', await read(temp, 6, 10), red);
    // Wine can publish a GPU-to-GPU StretchRect through the command
    // ring. That route does not call the played COM device's StretchRect.
    const stretch = new Uint8Array(new Uint32Array([commandSlot('StretchRect'),
        28, 1, 0, 2, 0, 0]).buffer);
    check('ring-before', await read(rt, 32, 32), red);
    for (const [size, color] of [[64, 0xffffffff], [32, red], [64, 0xff000000]])
    {
        const source = target(size);
        await fill(source, size, color);
        if (device.commands(stretch, [source, rt]) !== 1)
        {
            throw new Error('Rejected StretchRect');
        }
        check('ring-' + size + '-' + color.toString(16), await read(rt, 32, 32), color);
    }
    const buffers = [0, 1, 2].map(i=>{
        /** @type {any} */
        const out = {};
        ok(device.GetBackBuffer(0, i, 0, out));
        return out.surface;
    });
    ok(device.SetRenderTarget(0, buffers[2]));
    ok(device.ColorFill(buffers[0], null, red));
    ok(device.ColorFill(buffers[1], null, green));
    ok(device.Clear(0, null, 1, blue, 0, 0));
    for (const [i, expected] of [[green, blue], [blue, grey], [grey]].entries())
    {
        if (i === 1)
        {
            ok(device.Clear(0, null, 1, grey, 0, 0));
        }
        ok(await device.Present(false));
        /** @type {any} */
        const into = {};
        ok(device.GetRenderTarget(0, into));
        if (into.surface !== buffers[2])
        {
            throw new Error('Changed the bound surface');
        }
        into.surface.release();
        for (const [slot, color] of expected.entries())
        {
            /** @type {any} */
            const out = {};
            ok(device.GetBackBuffer(0, slot, 0, out));
            if (out.surface !== buffers[slot])
            {
                throw new Error('Changed backbuffer identity');
            }
            out.surface.release();
            check('flip-' + i + '-slot-' + slot, await read(buffers[slot], 1, 1), color);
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
