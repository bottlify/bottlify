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
import { decodeFvf } from '../../modules/core/src/layers/graphics/webgpu/internal/vertexformat.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';

import { withRecordedVertices } from '../../modules/core/src/layers/graphics/d3d9-core/live/record-vertices.mjs';

const recorder = readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9-record.wasm', import.meta.url));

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
function recorded(t, source = recorder){
    const { services } = setup(t);
    const /** @type {any} */ js = {}, /** @type {any} */ rust = {};
    const options = { ...services, backend: undefined, renderedElsewhere: true, drawsFrom: ()=>{} };
    const factory = withRecordedVertices(createDirect3D9, source);
    assert.equal(createDirect3D9(options).CreateDevice({ ...PARAMETERS }, js), 0);
    assert.equal(factory(options).CreateDevice({ ...PARAMETERS }, rust), 0);
    return { js: js.device, rust: rust.device, services };
}

test('Recorder creates no WASM instance until ProcessVertices, then reuses one instance', t=>{
    let compiled = 0, made = 0;
    for (const [name, hit] of /** @type {any[][]} */ ([['Module', ()=>compiled++],
        ['Instance', ()=>made++]]))
    {
        const original = /** @type {any} */ (WebAssembly)[name];
        /** @type {any} */ (WebAssembly)[name] = new Proxy(original, { construct(target, args){
            hit();
            return Reflect.construct(target, args);
        } });
        t.after(()=>/** @type {any} */ (WebAssembly)[name] = original);
    }
    const { rust } = recorded(t);
    const { src, dst } = init(rust);
    ok(rust.SetFVF(0x42));
    ok(rust.SetStreamSource(0, src, 0, 16));
    assert.deepEqual([compiled, made], [0, 0]);
    for (let i = 0;i<5;i++) ok(rust.ProcessVertices(0, i, 1, dst[0], null, 0));
    assert.deepEqual([compiled, made], [1, 1]);
});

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
/** @param {any} n */
const bit = n=>new Uint32Array(Float32Array.of(n).buffer)[0];
/** @param {number} x @param {number} y @param {number} z */
const matrix = (x, y, z)=>Float32Array.of(1, .125, 0, 0, 0, 1.25, 0, 0, .125, 0, 1, 0, x, y, z, 1);
/** @param {number} r @param {number} g @param {number} b */
const color = (r, g, b, a = 1)=>({ r, g, b, a });
const material = { Diffuse: color(.625, .75, 1, .75), Ambient: color(.25, 0, .625),
    Specular: color(1, .875, .125, .25), Emissive: color(.25, .125, 0), Power: 2.5 };

/** @param {any} d @param {number} size */
function buffer(d, size, fvf = 0){
    /** @type {any} */
    const made = {};
    ok(d.CreateVertexBuffer(size, 0, fvf, 2, made));
    return made.buffer;
}
/** @param {any} js @param {any} rust @param {string} label */
function same(js, rust, label){
    const i = js.findIndex((/** @type {any} */ v, /** @type {any} */ k)=>rust[k]!==v);
    assert.equal(i, -1, label+' byte '+i+' JS '+js[i]+' Rust '+rust[i]);
}
/** @param {any} d */
function init(d){
    const src = buffer(d, 16384);
    const dst = [0x2c4, 0x000402d2, 0x000302c4, 0x002].map(fvf=>buffer(d, 8192, fvf));
    ok(d.SetMaterial(material));
    ok(d.SetTransform(2, matrix(-.125, .25, .5)));
    for (let i = 0;i<4;i++)
    {
        const world = matrix(i*.25, -i*.125, i*.375);
        if (i===1)
        {
            world[3] = .25;
        }
        if (i===2)
        {
            world.fill(0, 4, 8);
        }
        ok(d.SetTransform(256+i, world));
    }
    for (const [id, type] of [[85, 2], [5, 1], [9, 3]])
    {
        const light = {
            Type: type, Diffuse: color(.75, .35, .5), Specular: color(.5, .8, .25),
            Ambient: color(.08, .02, .1), Position: { x: .5, y: .25, z: -1 },
            Direction: { x: .125, y: 0, z: 1 }, Range: 3, Falloff: 1.75,
            Attenuation0: 1, Attenuation1: .25, Attenuation2: .5, Theta: .25, Phi: 1.25,
        };
        ok(d.SetLight(id, light));
        ok(d.LightEnable(id, true));
    }
    ok(d.SetRenderState(139, 0xff884411));
    return { src, dst };
}
/** @param {number} fvf @param {number} n @param {number} seed */
function generate(fvf, n, seed){
    const layout = decodeFvf(fvf);
    const bytes = new Uint8Array(n*layout.stride);
    const view = new DataView(bytes.buffer);
    let s = seed+1;
    const random = ()=>((s = Math.imul(s, 1664525)+1013904223>>>0)/4294967296);
    for (let i = 0;i<n;i++)
    {
        const p = layout.stride*i;
        for (let off = 0;off<layout.stride;off += 4)
        {
            view.setFloat32(p+off, random()*2-1, true);
        }
        for (const a of layout.attributes)
        {
            if (a.name==='normal')
            {
                view.setFloat32(p+a.offset+8, -.5-random(), true);
            }
            if (a.name==='diffuse'||a.name==='specular')
            {
                view.setUint32(p+a.offset, random()*4294967296, true);
            }
            if (a.name==='blendWeight')
            {
                for (let j = 0; j < layout.blendWeights; j++)
                {
                    view.setFloat32(p+a.offset+4*j, random()*.5, true);
                }
            }
        }
    }
    return bytes;
}

for (const [name, make] of [['CPU', fixture], ['Recorder', recorded]])
{
    test(name
        +' ProcessVertices exact JS parity across 384 light, fog, XYZB, material and FVF cases',
    t=>{
        const { js, rust, services: { guest } } = /** @type {any} */ (make)(t);
        const left = init(js), right = init(rust);
        let chunks = 0;
        if (make===fixture)
        {
            const fn = rust.countedBy.processVertices;
            assert.equal(typeof fn, 'function');
            rust.countedBy.processVertices =
                (/** @type {any[]} */ ...args)=>{ chunks++;return fn(...args); };
        }
        const n = 37;
        const old = new Uint8Array(8192).fill(0xa5);
        for (let k = 0;k<384;k++)
        {
            const groups = Math.floor(k/6);
            const fvf = [2, 6, 8, 10, 12, 14][k%6] | 0x200 | ((groups%4===0) ? 0x10 : 0xd0)
            | ((k%4)<<16) | ((groups%4)<<18);
            const stride = decodeFvf(fvf).stride;
            const bytes = generate(fvf, n+2, k);
            const run = (/** @type {any} */ d, /** @type {any} */ { src, dst })=>{
                const target = dst[groups%4];
                guest.setBytes(src.base, bytes);
                guest.setBytes(target.base, old);
                ok(d.SetFVF(fvf));
                ok(d.SetStreamSource(0, src, 0, stride));
                const proj = matrix(.125, -.125, .25);
                proj[11] = .125;
                ok(d.SetTransform(3, proj));
                ok(d.SetViewport(
                    { X: 2, Y: 1, Width: 5, Height: 6, MinZ: .25, MaxZ: k%11===0?.1:.875 }));
                for (const [state, value] of [
                    [151, groups>>2&3], [137, +(k%7!==0)], [29, +(k%5!==0)],
                    [28, 1], [140, groups>>4&3], [36, bit(.25)], [37, bit(k%13===0?.25:2.5)],
                    [38, bit(.5)], [48, k%2], [141, groups>>1&1], [142, groups&1],
                    [143, k%2], [145, k%3], [146, (k+1)%3], [147, (k+2)%3], [148, groups%3],
                ]) ok(d.SetRenderState(state, value));
                ok(d.LightEnable(9, k%3!==0));
                ok(d.ProcessVertices(1, 1, n, target, null, +(k%5===1)));
                return guest.snapshot(target.base, 8192).slice();
            };
            same(run(js, left), run(rust, right), 'case '+k+' fvf '+fvf.toString(16));
        }
        if (make===fixture)
        {
            assert.equal(chunks, 384);
        }
    });

    test(name+' ProcessVertices preserves aliased input across the arena boundary', t=>{
        const { js, rust, services: { guest } } = /** @type {any} */ (make)(t);
        const n = 140000;
        const bytes = generate(0x42, n, 97);
        let chunks = 0;
        if (make===fixture)
        {
            const fn = rust.countedBy.processVertices;
            assert.equal(typeof fn, 'function');
            rust.countedBy.processVertices =
                (/** @type {any[]} */ ...args)=>{ chunks++;return fn(...args); };
        }
        /** @param {any} d */
        function run(d){
            const vb = buffer(d, 20*n, 0x44);
            guest.setBytes(vb.base, bytes);
            ok(d.SetFVF(0x42));
            ok(d.SetStreamSource(0, vb, 0, 16));
            ok(d.SetRenderState(137, 0));
            ok(d.SetTransform(256, matrix(.1, .2, .3)));
            ok(d.ProcessVertices(0, 0, n, vb, null, 0));
            return guest.snapshot(vb.base, n*20).slice();
        }
        same(run(js), run(rust), 'in-place expansion');
        if (make===fixture)
        {
            assert.ok(chunks>=3);
        }
    });
}

test('CPU ProcessVertices rejects overflowing descriptors before touching output', t=>{
    const { rust } = fixture(t);
    const probe = rust.countedBy;
    const words = new Uint32Array(probe.input.buffer, probe.input.byteOffset, 128);
    words.fill(0); words.fill(0xabcd1234, 100);
    words.set([320, 12, 1, 3], 0);
    words[11] = 3;words[15] = 1;words[19] = 1;
    const run = ()=>probe.processVertices(2, 4, 100, 0, 1);
    words[1] = 0xffffffff;
    assert.equal(run(), -1);
    words[1] = 12;words[2] = 0xffffffff;
    assert.equal(run(), -1);
    words[2] = 1;words[0] = 401;
    assert.equal(run(), -1);
    words[0] = 320;
    assert.equal(probe.processVertices(0xffffffff, 4, 100, 0, 1), -1);
    assert.equal(probe.processVertices(1, 0xffffffff, 100, 0, 1), -1);
    assert.ok(words.slice(100).every(v=>v===0xabcd1234));
    assert.equal(run(), 0);
});
