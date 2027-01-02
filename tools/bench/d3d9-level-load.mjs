#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a level's textures cost the graphics worker as a program loads them: every level of every
 * texture locked, written and unlocked, then each drawn with, and no room to lend them, so the
 * engine waits until the worker has taken their bytes (`remote/fence.js`). Played by the
 * renderer in JavaScript, or by the core in Rust.
 *
 *     node tools/bench/d3d9-level-load.mjs [--rust] [--textures 400] [--size 256] [--parts 1]
 *         [--format DXT1|DXT5|A8R8G8B8|X8R8G8B8|R5G6B5] [--no-blocks]
 *
 * `--parts` writes the top level in that many bands, a lock each. `--no-blocks` is a card without
 * BC. Prints the worker's time, the bytes unlocked and what the GPU was sent.
 */

import { serveWhileWaiting } from '@bottlify/cellar';

const graphics = new URL('../../modules/core/src/layers/graphics/', import.meta.url);
const inGraphics = (/** @type {string} */ path)=>new URL(path, graphics).href;
const { createDirect3D9 } = await import(inGraphics('d3d9/device.js'));
const { createRenderer: direct3dRenderer } = await import(inGraphics('d3d8/render.js'));
const { createValuesInScript: direct3dValues } =
    await import(inGraphics('d3d9/values-in-script.fixture.js'));
const { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3D_OK, surfaceBytes } =
    await import(inGraphics('d3d9/constants.js'));
const { createBackend } = await import(inGraphics('webgpu/backend.js'));
const { createFakeDevice } = await import(inGraphics('webgpu/internal/fake-device.fixture.js'));
const { createReceiver, createSender } = await import(inGraphics('remote/channel.js'));
const { placeRings } = await import(inGraphics('remote/ring.js'));
const { playedDirect3D, recordedDirect3D } = await import(inGraphics('remote/direct3d.js'));
const { sharedGuest } = await import(inGraphics('remote/lending.fixture.js'));
const { testCache } = await import(inGraphics('../cache/testing.fixture.js'));

const args = process.argv.slice(2);
/** @param {string} name @param {string} fallback */
const flag = (name, fallback)=>(args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const rust = args.includes('--rust');
const textures = Number(flag('--textures', '400'));
const size = Number(flag('--size', '256'));
const parts = Number(flag('--parts', '1'));
const name = flag('--format', 'DXT1');
const format = /** @type {any} */ (D3DFMT)[name];
const { rustTwin } = rust ? await import(inGraphics('d3d9-core/live/twin.fixture.mjs'))
    : { rustTwin: null };

const CACHE_BYTES = 64 << 20;
const levels = Math.log2(size) + 1;
/** Every level's bytes and room for the heap's own. */
const RAM_BYTES = Math.ceil((textures * surfaceBytes(format, size, size) * 1.5 + (32 << 20))
    / (16 << 20)) * (16 << 20);

const shared = await sharedGuest({ ramBytes: RAM_BYTES, cacheBytes: CACHE_BYTES, putOut: false,
    unread: (/** @type {string} */ detail)=>{
        throw new Error(detail);
    } });
const cache = await testCache({ budget: CACHE_BYTES - (16 << 20), segmentBytes: 16 << 20,
    memory: shared.run.arena });
const gpu = createFakeDevice({ quiet: true,
    features: args.includes('--no-blocks') ? [] : ['texture-compression-bc'] });
const backend = createBackend({ scratches: (/** @type {string} */ one)=>cache.api.scratch(one),
    device: gpu.device, queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 });
let heap = 16 << 20;
const services = {
    texelCache: cache.api.owner('texels'),
    scratches: (/** @type {string} */ one)=>cache.api.scratch(one),
    holds: (/** @type {string} */ one, /** @type {number} */ length)=>cache.api.hold(one, length),
    compressedTextures: !args.includes('--no-blocks'),
    backend, direct3dRenderer, direct3dValues, guest: shared.guest, takesSources: true,
    createSampler: (/** @type {any} */ descriptor)=>({ descriptor }),
    allocate: (/** @type {number} */ length)=>{
        const at = heap;
        heap += (length + 0xff) & ~0xff;
        return at;
    },
    free: ()=>{},
};
const rings = placeRings(shared.run);
const given = { ...services, borrower: shared.borrower, writeBack: shared.raw.setBytes };
const played = rustTwin ? rustTwin({ ...given,
    gpuDevice: Object.assign(gpu.device, { queue: gpu.queue }) })
    : playedDirect3D(createDirect3D9, given);
const receiver = createReceiver({ played, rings, run: shared.run });
let workerMs = 0;
const take = ()=>{
    const t0 = performance.now();
    receiver.take();
    workerMs += performance.now() - t0;
};
const sender = createSender({ rings, run: shared.run, lending: shared.lent, whileFull: take,
    on: { divergence: (/** @type {any} */ _, /** @type {string} */ detail)=>{
        throw new Error(detail);
    } } });
sender.lender.lend = ()=>-1;
const stop = serveWhileWaiting(take);
const d3d = recordedDirect3D(createDirect3D9, { ...services, holdPages: shared.holdPages,
    watchWrites: shared.watchWrites }, sender);
/** @param {number} hr @param {string} what */
const ok = (hr, what)=>{
    if (hr !== D3D_OK)
    {
        throw new Error(`${what} answered 0x${(hr >>> 0).toString(16)}`);
    }
};
/** @type {{ device?: any }} */
const made = {};
ok(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1, backBufferWidth: 640,
    backBufferHeight: 480, backBufferFormat: D3DFMT.X8R8G8B8 }, made), 'CreateDevice');
let unlocked = 0;
/** @type {any[]} */
const filled = [];
const began = performance.now();
for (let t = 0; t < textures; t++)
{
    /** @type {{ texture?: any }} */
    const out = {};
    ok(made.device.CreateTexture(size, size, 0, 0, format, D3DPOOL.MANAGED, out), 'CreateTexture');
    for (let level = 0; level < levels; level++)
    {
        const edge = Math.max(1, size >> level);
        const bands = level === 0 ? parts : 1;
        for (let band = 0; band < bands; band++)
        {
            const rect = bands === 1 ? null : { left: 0, right: edge, top: edge / bands * band,
                bottom: edge / bands * (band + 1) };
            const locked = { pBits: 0, Pitch: 0 };
            ok(out.texture.LockRect(level, locked, rect, 0), 'LockRect');
            const bytes = surfaceBytes(format, edge, rect ? edge / bands : edge);
            shared.writing(locked.pBits, bytes);
            shared.ram.fill(t + level + 1, locked.pBits, locked.pBits + bytes);
            unlocked += bytes;
            ok(out.texture.UnlockRect(level), 'UnlockRect');
        }
    }
    filled.push(out.texture);
}
const { device } = made;
/** @type {any} */
const vertices = {};
ok(device.CreateVertexBuffer(60, 0, 0, D3DPOOL.MANAGED, vertices), 'CreateVertexBuffer');
ok(device.SetFVF(0x102), 'SetFVF');
ok(device.SetStreamSource(0, vertices.buffer, 0, 20), 'SetStreamSource');
ok(device.BeginScene(), 'BeginScene');
for (const texture of filled)
{
    ok(device.SetTexture(0, texture), 'SetTexture');
    ok(device.DrawPrimitive(4, 0, 1), 'DrawPrimitive');
}
ok(device.EndScene(), 'EndScene');
await made.device.Present();
take();
stop();
const { stats } = gpu;
console.log(`${rust ? 'Rust' : 'JavaScript'}, ${textures} ${name} of ${size}, ${parts} a level:`
    + ` ${(unlocked / 1e6).toFixed(1)} MB unlocked, worker ${workerMs.toFixed(0)} ms of ${
        (performance.now() - began).toFixed(0)}; ${stats.textureWrites} texture writes, ${
        (stats.texels / 1e6).toFixed(1)} MB`);
process.exit(0);
