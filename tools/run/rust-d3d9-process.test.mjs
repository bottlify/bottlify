/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { testSpanSets } from '../../modules/core/src/system/byte-spans.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { machine,
    PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { D3DERR_INVALIDCALL } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

/** @param {import('node:test').TestContext} t */
function setup(t){
    const { gpu, services } = machine({});
    // The test double exposes GPUTexture dimensions as extent.
    const make = gpu.device.createTexture.bind(gpu.device);
    gpu.device.createTexture = desc=>{
        const texture = make(desc);
        return Object.assign(texture, texture.extent);
    };
    /** @type {any} */
    const flags = {
        GPUBufferUsage: { COPY_SRC: 4, COPY_DST: 8, VERTEX: 32, INDEX: 16, UNIFORM: 64 },
        GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 },
        GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
    };
    for (const key in flags)
    {
        if (!/** @type {any} */ (globalThis)[key])
        {
            /** @type {any} */ (globalThis)[key] = flags[key];
            t.after(()=>delete /** @type {any} */ (globalThis)[key]);
        }
    }
    return { gpu, services,
        gpuDevice: { ...gpu.device, queue: gpu.queue, createSampler: services.createSampler } };
}

/** @param {import('node:test').TestContext} t */
function fixture(t){
    const { gpu, services, gpuDevice } = setup(t);
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
            /** @type {any} */ settings)=>
            createProbeSync(device, wasm, w, h, settings), ()=>{});
    t.after(factory.closeAll);
    /** @type {any} */
    const out = {};
    assert.equal(factory.make({ ...services, gpuDevice,
        watchWrites: ()=>({ sets: testSpanSets,
            brought: ()=>0, take: ()=>[] }) }).CreateDevice({ ...PARAMETERS },
        out), 0);
    /** @type {any} */
    const js = {};
    assert.equal(createDirect3D9(services).CreateDevice({ ...PARAMETERS }, js), 0);
    return { js: js.device, rust: out.device, services, gpu };
}

/** @param {any} hr */
const ok = hr=>assert.equal(hr, 0);
/** @param {any} x */
const shift = x=>Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1);
/** @param {import('node:test').TestContext} t @param {any} run */
function pair(t, run){
    const { js, rust, services: { guest } } = fixture(t);
    /** @param {any} device */
    function one(device){
        /** @param {any} length @param {any} data */
        function vb(length, fvf=0, data){
            /** @type {any} */
            const out = {};
            ok(device.CreateVertexBuffer(length, 0, fvf, 2, out));
            guest.setBytes(out.buffer.base, data ? new Uint8Array(data.buffer)
                : new Uint8Array(length).fill(0x5a));
            return out.buffer;
        }
        /** @param {any} b */
        const read = b=>guest.snapshot(b.base, b.length).slice();
        return run(device, vb, read);
    }
    const expected = one(js);
    assert.deepEqual(one(rust), expected);
}

test('ProcessVertices samples live transforms, viewport and state blocks', t=>{
    pair(t, (/** @type {any} */ d, /** @type {any} */ vb, /** @type {any} */ read)=>{
        const src = vb(32, 0, Float32Array.of(0, 0, 0, 0, 0, 0, .25, 0));
        const dst = vb(40, 0x44);
        ok(d.SetRenderState(137, 0));
        ok(d.SetFVF(0x42));
        ok(d.SetStreamSource(0, src, 0, 16));
        const count = src.refCount;
        const process = ()=>{
            ok(d.ProcessVertices(1, 1, 1, dst, null, 1));
            const bytes = read(dst);
            assert.ok(bytes.slice(0, 20).every((/** @type {any} */ v)=>v===0x5a));
            assert.ok(bytes.slice(36).every((/** @type {any} */ v)=>v===0x5a));
            assert.equal(src.refCount, count);
            return [...new Float32Array(bytes.buffer, bytes.byteOffset+20, 4)];
        };
        ok(d.SetTransform(256, shift(.5)));
        ok(d.SetViewport({ X: 2, Y: 1, Width: 4, Height: 4, MinZ: .25, MaxZ: .75 }));
        /** @type {any} */
        const saved = {};
        ok(d.CreateStateBlock(1, saved));
        assert.deepEqual(process(), [5, 3, .375, 1]);
        ok(d.MultiplyTransform(256, shift(-.5)));
        assert.deepEqual(process(), [4, 3, .375, 1]);
        ok(saved.block.Apply());
        assert.deepEqual(process(), [5, 3, .375, 1]);
        ok(d.SetTransform(2, shift(-.25)));
        ok(d.SetTransform(3, shift(-.25)));
        assert.deepEqual(process(), [4, 3, .375, 1]);
        return read(dst);
    });
});

test('ProcessVertices reads split streams, accepts an output declaration and refuses bad'
    + ' ranges or VS', t=>{
    pair(t, (/** @type {any} */ d, /** @type {any} */ vb, /** @type {any} */ read)=>{
        const src = vb(12, 0, Float32Array.of(0, 0, .25));
        const colors = vb(8, 0, Uint32Array.of(0xff000000, 0xff123456));
        const dst = vb(20, 0x44);
        const bare = vb(16);
        const /** @type {any} */ made = {}, /** @type {any} */ position = {};
        /** @param {number} Stream @param {number} Type @param {number} Usage */
        const element =
            (Stream, Type, Usage)=>({ Stream, Offset: 0, Type, Method: 0, Usage, UsageIndex: 0 });
        ok(d.CreateVertexDeclaration([element(0, 2, 0), element(1, 4, 10)], made));
        ok(d.CreateVertexDeclaration([element(0, 3, 9)], position));
        ok(d.SetVertexDeclaration(made.declaration));
        ok(d.SetRenderState(137, 0));
        ok(d.SetStreamSource(0, src, 0, 12));
        assert.equal(d.ProcessVertices(0, 0, 1, dst, null, 0), D3DERR_INVALIDCALL);
        ok(d.SetStreamSource(1, colors, 4, 4));
        ok(d.SetTransform(256, shift(.5)));
        const refs = [src, colors, made.declaration].map(r=>r.refCount);
        ok(d.ProcessVertices(0, 0, 1, dst, null, 0));
        const expected = read(dst);
        assert.deepEqual([...expected.slice(16)], [0x56, 0x34, 0x12, 0xff]);
        assert.equal(d.ProcessVertices(0, 0, 1, bare, null, 0), D3DERR_INVALIDCALL);
        ok(d.ProcessVertices(0, 0, 1, bare, position.declaration, 0));
        assert.deepEqual(read(bare), expected.slice(0, 16));
        for (const [start, index, count, to] of [[1, 0, 1, dst], [0, 1, 1, dst], [0, 0, 2, dst],
            [0, 0, 1, null]])
        {
            assert.equal(d.ProcessVertices(start, index, count, to, null, 0), D3DERR_INVALIDCALL);
        }
        /** @type {any} */
        const shader = {};
        ok(d.CreateVertexShader(
            [0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000, 0x02000001, 0xc00f0000, 0x90e40000,
                0xffff], shader));
        ok(d.SetVertexShader(shader.shader));
        assert.equal(d.ProcessVertices(0, 0, 1, dst, null, 0), D3DERR_INVALIDCALL);
        assert.deepEqual([src, colors, made.declaration].map(r=>r.refCount), refs);
        assert.deepEqual(read(dst), expected);
        return expected;
    });
});

test('ProcessVertices uses active lights and material', t=>{
    pair(t, (/** @type {any} */ d, /** @type {any} */ vb, /** @type {any} */ read)=>{
        const src = vb(24, 0, Float32Array.of(0, 0, 0, 0, 0, -1));
        const dst = vb(20, 0x44);
        ok(d.SetFVF(0x12));
        ok(d.SetStreamSource(0, src, 0, 24));
        ok(d.SetRenderState(137, 1));
        const black = { r: 0, g: 0, b: 0, a: 0 };
        ok(d.SetLight(17, {
            Type: 3, Diffuse: { r: 1, g: .5, b: 0, a: 1 }, Specular: black, Ambient: black,
            Position: { x: 0, y: 0, z: 0 }, Direction: { x: 0, y: 0, z: 1 },
            Range: 0, Falloff: 0, Attenuation0: 0, Attenuation1: 0, Attenuation2: 0, Theta: 0,
            Phi: 0,
        }));
        ok(d.LightEnable(17, true));
        const color = ()=>{
            ok(d.ProcessVertices(0, 0, 1, dst, null, 0));
            return [...read(dst).slice(16)];
        };
        const before = color();
        assert.deepEqual(before, [0, 128, 255, 255]);
        ok(d.SetMaterial({ Diffuse: { r: 0, g: 1, b: 0, a: 1 }, Specular: black, Ambient: black,
            Emissive: black, Power: 1 }));
        const after = color();
        assert.deepEqual(after, [0, 128, 0, 255]);
        ok(d.LightEnable(17, false));
        return [before, after, color()];
    });
});

test('ProcessVertices uses batched transform, viewport and lighting', t=>{
    const { rust: d, services: { guest } } = fixture(t);
    const /** @type {any} */ src = {}, /** @type {any} */ dst = {};
    ok(d.CreateVertexBuffer(16, 0, 0x42, 2, src));
    ok(d.CreateVertexBuffer(20, 0, 0x44, 1, dst));
    guest.setBytes(src.buffer.base, new Uint8Array(Uint32Array.of(0, 0, 0, 0xff5588aa).buffer));
    ok(d.SetStreamSource(0, src.buffer, 0, 16));
    ok(d.SetFVF(0x42));
    const packet = Uint32Array.of(commandSlot('SetRenderState'), 16, 137, 0,
        commandSlot('SetViewport'), 36, 1, 2, 1, 4, 4, 0, 0x3f800000,
        commandSlot('SetTransform'), 80, 256, 1, ...new Uint32Array(shift(.5).buffer));
    assert.equal(d.commands(new Uint8Array(packet.buffer), []), 3);
    ok(d.ProcessVertices(0, 0, 1, dst.buffer, null, 0));
    const result = guest.snapshot(dst.buffer.base, 20);
    assert.deepEqual([...new Float32Array(result.buffer, result.byteOffset, 4)], [5, 3, 0, 1]);
    assert.deepEqual([...result.slice(16)], [0xaa, 0x88, 0x55, 0xff]);
});
