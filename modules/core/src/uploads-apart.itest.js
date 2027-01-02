/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program uploads reaches the GPU byte for byte out of the memory the product gives it: the
 * memory layer over the cpu layer's own host, frames lying apart (`apartMemory`), the source at 0
 * to 3 past a dword, its length whole or odd, over a frame's edge or two. Drawn here and through a
 * graphics worker's calls.
 *
 * Compared with the bytes written, not with another road over the same memory: a read shifted at a
 * frame's edge is shifted alike on both, and no gate saw one that was.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apartMemory, placesOver } from './apart-memory.fixture.js';
import * as cork from '../../cork/src/index.js';
import { D3D10_BIND, D3D10_PRIMITIVE_TOPOLOGY, D3D10_USAGE, DXGI_FORMAT, IID }
    from './layers/graphics/d3d10/constants.js';
import { defaultSwapChainDesc } from './layers/graphics/d3d10/dxgi.js';
import { createDirect3D10 } from './layers/graphics/d3d10/root.js';
import { colouredPixelShader, colouredVertexShader } from './layers/graphics/d3d10/shader-fixtures.js';
import { D3DFMT, D3DPT } from './layers/graphics/d3d8/constants.js';
import { createRenderer } from './layers/graphics/d3d8/render.js';
import { createDirect3D9 } from './layers/graphics/d3d9/device.js';
import { GuestSpan } from './layers/graphics/internal/guest-span.js';
import { GL } from './layers/graphics/opengl/constants.js';
import { createOpengl } from './layers/graphics/opengl/exports.js';
import { playedDirect3D10, recordedDirect3D10 } from './layers/graphics/remote/d3d10.js';
import { playedAtOnce, playedDirect3D, recordedDirect3D } from './layers/graphics/remote/direct3d.js';
import { playedOpengl, recordedOpengl } from './layers/graphics/remote/opengl.js';
import { createBackend } from './layers/graphics/webgpu/backend.js';
import { createGpuRenderer } from './layers/graphics/opengl/gpu.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { createValuesInScript } from './layers/graphics/d3d9/values-in-script.fixture.js';
import { valuesInCrate } from './layers/graphics/d3d9/values-in-crate.js';
import { drawnInJavaScript } from './layers/graphics/device-rooms.fixture.js';

const HDC = 0x900d;
const SEEDS = 12;
const FVF_XYZ = 0x002;

/** @param {number} seed */
function randoms(seed){
    let state = seed * 2654435761 >>> 0 || 1;
    return (/** @type {number} */ below)=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) % below;
    };
}

/** Every run of bytes the GPU was given, a copy's source among them.
 * @param {ReturnType<typeof createFakeDevice>} gpu */
const given = gpu=>gpu.calls.flatMap((/** @type {any} */ call)=>[call.bytes, call.data,
    call.createBuffer?.bytes, call.source?.buffer?.bytes, call.source?.bytes])
    .filter(held=>ArrayBuffer.isView(held)).map(held=>Buffer.from(held.buffer, held.byteOffset,
        held.byteLength));

/**
 * Whether the GPU was given `bytes`, `piece` of them one after another and the pieces in their
 * order: sixteen drawn at random are nowhere by chance.
 *
 * @param {Buffer[]} all @param {Uint8Array} bytes @param {number} piece
 */
const reached = (all, bytes, piece)=>all.some(held=>{
    let from = 0;
    for (let at = 0; at < bytes.length; at += piece)
    {
        const found = held.indexOf(bytes.subarray(at, at + piece), from);
        if (found < 0)
        {
            return false;
        }
        from = found + Math.min(piece, bytes.length - at);
    }
    return true;
});

/**
 * A device's GPU and the backend over it, and what the GPU is to be given (`expects`): looked for
 * at each submit, as a staging buffer is filled again after it.
 *
 * @param {Awaited<ReturnType<typeof apartMemory>>} memory
 */
function gpuHere({ rooms }){
    const gpu = createFakeDevice();
    /** @type {{ name: string, bytes: Uint8Array, piece: number }[]} */
    let expected = [];
    const submit = gpu.queue.submit.bind(gpu.queue);
    gpu.queue.submit = (/** @type {any} */ buffers)=>{
        const all = given(gpu);
        expected = expected.filter(({ bytes, piece })=>!reached(all, bytes, piece));
        submit(buffers);
        gpu.calls.length = 0;
    };
    /** @type {string[]} */
    const said = [];
    return { gpu, said, divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
        void said.push(`${api}: ${detail}`),
    expects: (/** @type {(typeof expected)[number]} */ one)=>expected.push(one),
    missing: ()=>expected.map(({ name })=>name),
    backend: createBackend({ scratches: rooms.scratches,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 }),
    createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler',
        id: JSON.stringify(descriptor), descriptor }) };
}

/**
 * The roads of one API: each uploads what lies at an address, a length that suits it (`whole`, its
 * multiple). What is read of it reaches the GPU in one run, or where the engine lays its vertices
 * out anew in runs of `piece`; `floats` where they are values, each kept to its bits.
 *
 * @typedef {Record<string, { whole: number, piece?: number, floats?: boolean,
 *     upload: (at: number, length: number) => unknown }>} Roads
 */

/** @param {Awaited<ReturnType<typeof apartMemory>>} memory @param {boolean} worker @param {4 | 8} word */
function opengl(memory, worker, word){
    const { backend, createSampler, divergence, ...gpu } = gpuHere(memory);
    const { table } = createOpengl(/** @type {any} */ ({
        ...memory.rooms, run: memory.run, guest: memory.guest, divergence,
        watchWrites: memory.watchWrites, scratch: { allocate: memory.allocate },
        screen: ()=>({ width: 16, height: 16 }), present: ()=>{}, backend: ()=>backend,
        createSampler, createRenderer: createGpuRenderer,
        frameQueued: ()=>null,
        remote: worker ? (/** @type {any} */ factory, /** @type {any} */ services)=>
            recordedOpengl(factory, services, playedAtOnce(playedOpengl(factory, { ...services,
                pointerSize: word, writeBack: memory.lent.raw.setBytes,
                borrower: memory.lent.borrower }), memory.lent), memory.lent.holdPages) : undefined,
    }));
    /** @param {string} name @param {number[]} args */
    const gl = (name, ...args)=>/** @type {any} */ (table[name].handler(args));
    gl('wglSetPixelFormat', HDC, 1, 0);
    assert.equal(gl('wglMakeCurrent', HDC, gl('wglCreateContext', HDC)), 1);
    const names = memory.allocate(16);
    gl('glGenTextures', 1, names);
    gl('glBindTexture', GL.TEXTURE_2D, memory.guest.u32(names));
    gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    gl('glGenBuffersARB', 1, names);
    const buffer = memory.guest.u32(names);
    gl('glEnable', GL.TEXTURE_2D);
    gl('glEnableClientState', GL.VERTEX_ARRAY);
    gl('glEnableClientState', GL.COLOR_ARRAY);
    const vertices = memory.allocate(1 << 17);
    const draw = (/** @type {number} */ count)=>gl('glDrawArrays', GL.TRIANGLES, 0, count);
    /** @type {Roads} */
    const roads = {
        glTexImage2D: { whole: 256, upload(at, length){
            gl('glVertexPointer', 2, GL.FLOAT, 0, vertices);
            gl('glDisableClientState', GL.COLOR_ARRAY);
            gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 64, length / 256, 0, GL.RGBA,
                GL.UNSIGNED_BYTE, at);
            draw(3);
            gl('glEnableClientState', GL.COLOR_ARRAY);
        } },
        glBufferData: { whole: 1, upload(at, length){
            gl('glVertexPointer', 2, GL.FLOAT, 0, vertices);
            gl('glBindBufferARB', GL.ARRAY_BUFFER, buffer);
            gl('glBufferDataARB', GL.ARRAY_BUFFER, length, at, GL.STATIC_DRAW);
            gl('glColorPointer', 4, GL.UNSIGNED_BYTE, 0, 0);
            gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
            draw(3);
        } },
        'client arrays': { whole: 48, piece: 16, floats: true, upload(at, length){
            gl('glDisableClientState', GL.COLOR_ARRAY);
            gl('glVertexPointer', 4, GL.FLOAT, 0, at);
            draw(length / 16);
            gl('glEnableClientState', GL.COLOR_ARRAY);
        } },
    };
    return { ...gpu, roads, frame: ()=>gl('wglSwapBuffers', HDC) };
}

/** What a device keeps its resources in. @param {Awaited<ReturnType<typeof apartMemory>>} memory */
const storageOf = memory=>({ allocate: memory.allocate, free: ()=>{}, memory: memory.guest,
    watchWrites: memory.watchWrites });

/** @type {typeof opengl} */
function direct3d9(memory, worker){
    const { backend, createSampler, divergence, ...gpu } = gpuHere(memory);
    const { allocate, free, watchWrites } = storageOf(memory);
    const services = { ...memory.rooms, allocate, free, guest: memory.guest, watchWrites };
    const drawing = { backend, direct3dRenderer: createRenderer,
        direct3dValues: createValuesInScript, createSampler, divergence };
    const root = worker ? recordedDirect3D(createDirect3D9, { ...services,
        direct3dValues: valuesInCrate(memory.lent.run),
        holdPages: memory.lent.holdPages }, playedAtOnce(playedDirect3D(createDirect3D9, {
        ...memory.rooms, ...drawing, writeBack: memory.lent.raw.setBytes,
        borrower: memory.lent.borrower }), memory.lent))
        : createDirect3D9({ ...services, ...drawing });
    /** @type {{ device?: any }} */
    const made = {};
    assert.equal(root.CreateDevice({ swapEffect: 1, backBufferCount: 1, backBufferWidth: 64,
        backBufferHeight: 64, backBufferFormat: D3DFMT.X8R8G8B8 }, made, 0), 0);
    const { device } = made;
    const draw = (/** @type {any} */ buffer, /** @type {number} */ count)=>{
        assert.equal(device.SetStreamSource(0, buffer, 0, 12), 0);
        assert.equal(device.DrawPrimitive(D3DPT.TRIANGLELIST, 0, count), 0);
    };
    /** @param {number} length */
    const vertices = length=>{
        /** @type {{ buffer?: any }} */
        const out = {};
        assert.equal(device.CreateVertexBuffer(length, 0, FVF_XYZ, 0, out), 0);
        return out.buffer;
    };
    assert.equal(device.SetFVF(FVF_XYZ), 0);
    const fixed = vertices(36);
    /** The program's own copy into a locked place. @param {number} to @param {number} at @param {number} length */
    const copy = (to, at, length)=>memory.host.writePhysical(to,
        memory.host.readPhysical(at, length).slice());
    /** @type {Roads} */
    const roads = {
        DrawPrimitiveUP: { whole: 36, floats: true, upload(at, length){
            device.BeginScene();
            assert.equal(device.DrawPrimitiveUP(D3DPT.TRIANGLELIST, length / 36,
                new GuestSpan(memory.guest, at, length), 12), 0);
            device.EndScene();
        } },
        'a vertex buffer': { whole: 36, floats: true, upload(at, length){
            const buffer = vertices(length);
            /** @type {{ pBits?: number }} */
            const locked = {};
            assert.equal(buffer.Lock(0, 0, locked, 0), 0);
            copy(Number(locked.pBits), at, length);
            assert.equal(buffer.Unlock(), 0);
            device.BeginScene();
            draw(buffer, length / 36);
            device.EndScene();
        } },
        'a texture': { whole: 256, upload(at, length){
            /** @type {{ texture?: any }} */
            const out = {};
            assert.equal(device.CreateTexture(64, length / 256, 1, 0, D3DFMT.A8R8G8B8, 1, out), 0);
            /** @type {{ pBits?: number, Pitch?: number }} */
            const locked = {};
            assert.equal(out.texture.LockRect(0, locked, null, 0), 0);
            assert.equal(locked.Pitch, 256);
            copy(Number(locked.pBits), at, length);
            assert.equal(out.texture.UnlockRect(0), 0);
            assert.equal(device.SetTexture(0, out.texture), 0);
            device.BeginScene();
            draw(fixed, 1);
            device.EndScene();
        } },
    };
    return { ...gpu, roads, frame: ()=>device.Present() };
}

/** @type {typeof opengl} */
function direct3d11(memory, worker){
    const { backend, createSampler, divergence, ...gpu } = gpuHere(memory);
    const drawing = { backend, ...drawnInJavaScript, createSampler, divergence };
    const guest = storageOf(memory);
    const root = worker ? recordedDirect3D10(createDirect3D10, { ...memory.rooms, guest,
        run: memory.run, holdPages: memory.lent.holdPages },
    playedAtOnce(playedDirect3D10(createDirect3D10, {
        ...memory.rooms, ...drawing, borrower: memory.lent.borrower,
        writeBack: memory.lent.raw.setBytes }), memory.lent))
        : createDirect3D10({ ...memory.rooms, ...drawing, guest });
    const desc = defaultSwapChainDesc();
    Object.assign(desc.bufferDesc, { width: 8, height: 8 });
    desc.outputWindow = 0x1234;
    /** @type {any} */
    const made = { wantDevice: true, wantContext: true, wantSwapChain: true };
    assert.equal(root.CreateDeviceAndSwapChain11(null, 1, null, 0, null, desc, made), 0);
    const { device, context, swapChain } = made;
    /** One of the calls that hands an object out. @param {string} name @param {string} key @param {any[]} args */
    const make = (name, key, ...args)=>{
        /** @type {Record<string, any>} */
        const out = {};
        assert.equal(device[name](...args, out), 0, name);
        return out[key];
    };
    /** @type {{ buffer?: any }} */
    const back = {};
    assert.equal(swapChain.GetBuffer(0, IID.ID3D11Texture2D, back), 0);
    context.OMSetRenderTargets([make('CreateRenderTargetView', 'view', back.buffer, null)], null);
    context.IASetInputLayout(make('CreateInputLayout', 'layout', ['POSITION', 'COLOR'].map(
        (SemanticName, i)=>({ SemanticName, SemanticIndex: 0,
            Format: DXGI_FORMAT.R32G32B32A32_FLOAT, InputSlot: 0, AlignedByteOffset: 16 * i,
            InputSlotClass: 0, InstanceDataStepRate: 0 })), colouredVertexShader()));
    context.VSSetShader(make('CreateVertexShader', 'shader', colouredVertexShader()));
    context.PSSetShader(make('CreatePixelShader', 'shader', colouredPixelShader()));
    context.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: 8, Height: 8, MinDepth: 0,
        MaxDepth: 1 }]);
    context.IASetPrimitiveTopology(D3D10_PRIMITIVE_TOPOLOGY.TRIANGLELIST);
    /** @param {number} length @param {GuestSpan | null} bytes */
    const buffer = (length, bytes)=>make('CreateBuffer', 'resource', { ByteWidth: length,
        Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.VERTEX_BUFFER, CPUAccessFlags: 0,
        MiscFlags: 0 }, bytes && { pSysMem: bytes, SysMemPitch: 0, SysMemSlicePitch: 0 });
    const draw = (/** @type {any} */ from)=>{
        context.IASetVertexBuffers(0, [from], [32], [0]);
        context.Draw(3, 0);
    };
    const span = (/** @type {number} */ at, /** @type {number} */ length)=>
        new GuestSpan(memory.guest, at, length);
    /** @type {Roads} */
    const roads = {
        'a buffer\'s first bytes': { whole: 96, upload: (at, length)=>
            draw(buffer(length, span(at, length))) },
        'UpdateSubresource of a buffer': { whole: 96, upload(at, length){
            const target = buffer(length, null);
            context.UpdateSubresource(target, 0, null, span(at, length), 0, 0);
            draw(target);
        } },
        'a texture\'s first bytes': { whole: 256, upload: (at, length)=>make('CreateTexture2D',
            'resource', { Width: 64, Height: length / 256, MipLevels: 1, ArraySize: 1,
                Format: DXGI_FORMAT.R8G8B8A8_UNORM, SampleDesc: { Count: 1, Quality: 0 },
                Usage: D3D10_USAGE.DEFAULT, BindFlags: D3D10_BIND.SHADER_RESOURCE,
                CPUAccessFlags: 0, MiscFlags: 0 },
            [{ pSysMem: span(at, length), SysMemPitch: 256, SysMemSlicePitch: 0 }]) },
    };
    return { ...gpu, roads, frame: ()=>swapChain.Present(0, 0) };
}

const APIS = { OpenGL: opengl, 'Direct3D 9': direct3d9, 'Direct3D 11': direct3d11 };

/** Where a program's memory lies, below 1 GiB and past it, and its executors: each once. */
const PLACES = /** @type {const} */ ([{ base: 0x10000000, executors: 1 },
    { base: 0x40000000, executors: 2 }]);
const WAYS = Object.entries(APIS).flatMap(([api, open])=>(/** @type {const} */ ([32, 64]))
    .flatMap(bits=>[false, true].flatMap(worker=>PLACES.map(place=>({ api, open, bits, worker,
        place })))));

for (const { api, open, bits, worker, place } of WAYS)
{
    test(`${api} in a ${bits}-bit process at 0x${place.base.toString(16)}, executors ${
        place.executors}, ${worker ? 'through the worker\'s calls' : 'drawn here'
    }: every byte uploaded is the GPU's`, { timeout: 120_000 }, async t=>{
        const memory = await apartMemory({ engine: cork, bits, ...place });
        t.after(()=>memory.close());
        const { expects, missing, said, roads, frame } = open(memory, worker, bits === 64 ? 8 : 4);
        const random = randoms(bits + (worker ? 1 : 0));
        for (let seed = 0; seed < SEEDS; seed++)
        {
            for (const [name, { whole, piece = Infinity, floats = false, upload }]
                of Object.entries(roads))
            {
                const { at, length: any } = placesOver(random, memory.base);
                const length = Math.max(whole, any - any % whole);
                const bytes = floats ? new Uint8Array(Float32Array.from({ length: length / 4 },
                    ()=>random(2 ** 30) / 2 ** 20 + 1).buffer)
                    : Uint8Array.from({ length }, ()=>random(256));
                memory.host.writePhysical(at, bytes);
                // No vertex reads the odd bytes past the last whole dword.
                expects({ name: `${name}: ${length} bytes at 0x${at.toString(16)}`,
                    bytes: bytes.subarray(0, length & ~3), piece: Math.min(piece, length) });
                await upload(at, length);
                await frame();
            }
        }
        // A frame waits for those before it: as many as it takes.
        for (let more = 0; more < 8 && missing().length > 0; more++)
        {
            await frame();
            await new Promise(resolve=>setTimeout(resolve, 0));
        }
        assert.deepEqual({ missing: missing(), said }, { missing: [], said: [] });
    });
}
