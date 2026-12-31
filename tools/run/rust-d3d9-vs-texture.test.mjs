/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machine } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { D3DFMT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import '../../modules/core/src/layers/graphics/webgpu/internal/gpu-flags.fixture.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(){
    const { gpu, services } = machine({});
    return { services, gpuDevice: { ...gpu.device, queue: gpu.queue } };
}

/** @param {string} name @param {...any} words */
const record = (name, ...words)=>[commandSlot(name), 8 + 4*words.length, ...words];
/** @param {any} x */
const value = x=>new Uint32Array(Float32Array.of(x).buffer)[0];

/** @param {import('node:test').TestContext} t */
function fixture(t){
    const { gpuDevice, services } = setup();
    /** @type {any[]} */
    const descriptors = [];
    /** @type {any[]} */
    const groups = [];
    /** @type {any[]} */
    const layouts = [];
    /** @type {any[]} */
    const shaders = [];
    const device = { ...gpuDevice, createSampler: services.createSampler,
        /** @param {any} descriptor */
        createBindGroup(descriptor){
            groups.push(descriptor);
            return gpuDevice.createBindGroup(descriptor);
        },
        /** @param {any} descriptor */
        createBindGroupLayout(descriptor){
            layouts.push(descriptor);
            return gpuDevice.createBindGroupLayout(descriptor);
        },
        /** @param {any} descriptor */
        createShaderModule(descriptor){
            shaders.push(descriptor.code);
            return gpuDevice.createShaderModule(descriptor);
        },
        /** @param {any} descriptor */
        createRenderPipeline(descriptor){
            descriptors.push(descriptor);
            return gpuDevice.createRenderPipeline(descriptor);
        } };
    const p = createProbeSync(device, wasm, 16, 16);
    t.after(()=>p.destroy());
    /** @param {...any} cmds */
    const batch = (...cmds)=>{
        const commands = [record('SetRenderState', 137, 0), record('BeginScene'),
            ...cmds, record('EndScene')];
        const data = Uint32Array.from(commands.flat());
        p.input.set(new Uint8Array(data.buffer));
        assert.equal(p.replay(data.byteLength), commands.length);
        p.flush();
    };
    return { p, descriptors, batch, groups, layouts, shaders };
}

test('VS-only draws link to fixed texture stages and switch back to diffuse', t=>{
    const { p, descriptors, batch } = fixture(t);
    const vs = Uint32Array.of(0xfffe0101, 0x1f, 0x80000000, 0x900f0000,
        0x1f, 0x80000005, 0x900f0001, 1, 0xc00f0000, 0x90e40000,
        1, 0xe00f0000, 0x90e40001, 0xffff);
    p.createVertexShader(71, vs);
    p.createTexture(72, 2, 2, 1, 0, D3DFMT.A8R8G8B8, 0);
    const uv = record('DrawPrimitiveUP', 5, 2, 1, 20, ...[-1, 1].flatMap(x=>
        [-1, 1].flatMap(y=>[x, y, 0.1, x, y].map(value))));
    const point = record('DrawPrimitiveUP', 1, 1, 1, 20, 0, 0, value(0.5), 0, 0);
    batch(record('SetFVF', 0x102), record('SetVertexShader', 71), uv,
        record('SetTexture', 0, 72), uv, record('SetRenderState', 156, 1), point,
        record('SetVertexShader', 0), uv, record('SetVertexShader', 71), uv,
        record('SetTexture', 0, 0), uv);
    assert.equal(p.stats.draws, 6);
    assert.equal(p.stats.textureGroups, 2);
    assert.deepEqual(descriptors.map(d=>d.fragment.entryPoint),
        ['diffuse', 'post_shade2d', 'post_shade2d', 'shade2d']);
    assert.equal(descriptors[1].vertex.entryPoint, 'vs_main');
});

test('POSITIONT without VS forwards PS 3.0 blend and depth semantics or defaults', t=>{
    const { p, descriptors, batch } = fixture(t);
    const decl = Uint32Array.of(0, 0x90003, 16 << 16, 0x10003, 32 << 16, 0xc0003, 255, 17);
    p.createVertexDeclaration(81, new Uint8Array(decl.buffer));
    const data = [1, 15].flatMap(x=>[1, 15].flatMap(y=>
        [x, y, 0.1, 1, 0.4, 0.3, 0.2, 1, 0.3, 0.4, 0.5, 1].map(value)));
    for (const [i, usage] of [1, 12, 6].entries())
    {
        p.createPixelShader(82+i, Uint32Array.of(0xffff0300,
            0x0200001f, 0x80000000 | usage, 0x900f0000,
            0x02000001, 0x800f0800, 0x90e40000, 0xffff));
        batch(record('SetVertexDeclaration', 81), record('SetPixelShader', 82+i),
            record('DrawPrimitiveUP', 5, 2, 1, 48, ...data), record('SetPixelShader', 0));
    }
    assert.deepEqual(descriptors.map(({ vertex })=>vertex.buffers[0].attributes
        .map((/** @type {any} */ attr)=>attr.offset)), [[0, 16], [0, 32], [0]]);
    batch(record('SetFVF', 0x42));
    p.releaseVertexDeclaration(81);
    assert.equal(p.stats.liveShaders, 3);
});

test('MRT attachments without a color output have zero write masks', t=>{
    const { p, descriptors, batch } = fixture(t);
    const data = [1, 15].flatMap(x=>[1, 15].flatMap(y=>
        [value(x), value(y), value(0.1), value(1), 0xff00ff00]));
    const draw = record('DrawPrimitiveUP', 5, 2, 1, 20, ...data);
    /** @param {any} target */
    const mov = target=>[0x02000001, target, 0xa0e40000];
    for (const [i, targets] of [[0x800f0800], [0x800f0801],
        [0x800f0800, 0x800f0801], [0x90010800]].entries())
    {
        p.createPixelShader(100+i, Uint32Array.of(0xffff0300,
            ...targets.flatMap(mov), 0xffff));
    }
    p.createRenderTarget(17, 16, 16, D3DFMT.A8R8G8B8);
    batch(record('SetFVF', 0x44), record('SetRenderTarget', 1, 17), draw,
        ...[100, 101, 102, 103].flatMap(id=>[record('SetPixelShader', id), draw]));
    assert.deepEqual(descriptors.map(({ fragment })=>fragment.targets.map((/** @type {any} */ texture)=>texture.writeMask)),
        [[15, 0], [15, 0], [0, 15], [15, 15], [0, 0]]);
});

// VS 3.0 TEXLDL from Wine's test_vertex_texture. The quad only has POSITION.
function fetchVS(slot = 0, op = 95, dimension = 2){
    return Uint32Array.of(0xfffe0300, 0x05000051, 0xa00f0000, 0, 0, 0, 0,
        0x0200001f, 0x80000000, 0x900f0000,
        0x0200001f, 0x80000000 | dimension << 27, 0xa00f0800 | slot,
        0x0200001f, 0x80000000, 0xe00f0000, 0x0200001f, 0x8000000a, 0xe00f0001,
        0x03000000 | op, 0xe00f0001, 0xa0000000, 0xa0e40800 | slot,
        0x02000001, 0xe00f0000, 0x90e40000, 0xffff);
}
const passPS = Uint32Array.of(0xffff0300, 0x0200001f, 0x8000000a, 0x900f0000,
    0x02000001, 0x800f0800, 0x90e40000, 0xffff);
const quad = record('DrawPrimitiveUP', 5, 2, 1, 12, ...[-1, 1].flatMap(x=>
    [-1, 1].flatMap(y=>[x, y, 0].map(value))));

test('Wine vertex texture fetch reads the VS 3.0 s0 texture through TEXLDL', t=>{
    const { p, descriptors, batch, groups, shaders } = fixture(t);
    p.createVertexDeclaration(70, new Uint8Array(Uint32Array.of(0, 2, 255, 17).buffer));
    p.createVertexShader(71, fetchVS());
    p.createPixelShader(72, passPS);
    p.createTexture(73, 2, 2, 1, 0, D3DFMT.A8R8G8B8, 1);
    batch(record('SetTexture', 257, 73), record('SetVertexDeclaration', 70),
        record('SetVertexShader', 71), record('SetPixelShader', 72), quad);
    assert.equal(p.stats.draws, 1);
    assert.equal(descriptors.length, 1);
    assert.deepEqual(groups.at(-1).entries.map((/** @type {any} */ e)=>e.binding), [32, 33]);
    const code = shaders.find(text=>text.includes('@vertex fn vs_main'));
    assert.match(code, /@group\(2\) @binding\(32\) var tex0:texture_2d/);
    assert.match(code, /textureSampleLevel\(tex0,samp0,s0.xy,s0.w\)/);
});

const samplePS = Uint32Array.of(0xffff0300,
    0x0200001f, 0x8000000a, 0x900f0000, 0x0200001f, 0x90000000, 0xa00f0800,
    0x0300005f, 0x800f0000, 0x90e40000, 0xa0e40800,
    0x02000001, 0x800f0800, 0x80e40000, 0xffff);

test('VS and PS s0 use independent bindings, sampler states, styles and view lifetimes', t=>{
    const { p, descriptors, batch, groups, layouts, shaders } = fixture(t);
    p.createVertexShader(71, fetchVS(), 2);
    p.createPixelShader(72, samplePS);
    for (const id of [73, 74])
    {
        p.createTexture(id, 8, 8, 4, 0, D3DFMT.A8R8G8B8, 1);
    }
    batch(record('SetFVF', 2), record('SetVertexShader', 71), record('SetPixelShader', 72),
        record('SetTexture', 0, 73), record('SetTexture', 257, 74),
        record('SetSamplerState', 257, 5, 2), quad, quad);
    assert.deepEqual(layouts.at(-1).entries.map((/** @type {any} */ e)=>[e.binding, e.visibility]),
        [[0, 2], [1, 2], [32, 1], [33, 1]]);
    const [ps, psSampler, vs, vsSampler] = groups.at(-1).entries;
    assert.notEqual(ps.resource, vs.resource);
    assert.equal(psSampler.resource.descriptor.magFilter, 'nearest');
    assert.equal(vsSampler.resource.descriptor.magFilter, 'linear');
    assert.equal(p.stats.textureGroupHits, 1);
    batch(record('SetSamplerState', 257, 5, 1), quad, record('SetSamplerState', 257, 5, 2), quad);
    assert.equal(p.stats.textureGroups, 2);
    assert.equal(p.stats.textureGroupHits, 2);
    assert.equal(descriptors.length, 1);
    p.setLOD(74, 1);
    assert.equal(p.stats.liveTextureGroups, 0);
    batch(quad);
    assert.equal(groups.at(-1).entries[0].resource, ps.resource);
    assert.notEqual(groups.at(-1).entries[2].resource, vs.resource);
    /** @param {any} stage */
    const variants = stage=>shaders.filter(code=>code.includes('@' + stage + ' fn ' +
        (stage === 'vertex' ? 'vs_main' : 'ps_main')));
    assert.match(variants('vertex').at(-1), /s0.w-1.0/);
    assert.equal(variants('fragment').length, 1);
    p.setLOD(73, 2);
    batch(quad);
    assert.match(variants('fragment').at(-1), /s0.w-2.0/);
    assert.equal(variants('vertex').length, 2);
    batch(record('SetSamplerState', 257, 1, 4), quad);
    assert.match(variants('vertex').at(-1), /s0.x < 0.0/);
    assert.equal(variants('fragment').length, 2);
    const view = groups.at(-1).entries[2].resource;
    batch(record('SetTexture', 257, 0));
    p.releaseTexture(74);
    assert.equal(p.stats.liveTextureGroups, 0);
    p.createTexture(74, 8, 8, 4, 0, D3DFMT.A8R8G8B8, 1);
    batch(record('SetTexture', 257, 74), quad);
    assert.notEqual(groups.at(-1).entries[2].resource, view);
    assert.doesNotMatch(variants('vertex').at(-1), /s0.w-1.0/);
});

test('VS texture group follows a fixed fragment and switches back to diffuse', t=>{
    const { p, descriptors, batch, groups, shaders } = fixture(t);
    p.createVertexShader(71, fetchVS(3));
    p.createTexture(72, 2, 2, 1, 0, D3DFMT.A8R8G8B8, 0);
    batch(record('SetFVF', 2), record('SetVertexShader', 71), record('SetTexture', 260, 72),
        quad, record('SetTexture', 0, 72), quad, record('SetTexture', 0, 0), quad);
    assert.deepEqual(descriptors.map(d=>d.fragment.entryPoint), ['diffuse', 'post_shade2d']);
    assert.deepEqual(groups.at(-1).entries.map((/** @type {any} */ e)=>e.binding), [1, 2, 32, 33]);
    assert.equal(groups.at(-1).entries[3].resource.descriptor.magFilter, 'nearest');
    const code = shaders.filter(text=>text.includes('@vertex fn vs_main'));
    assert.match(code[0], /@group\(2\) @binding\(32\) var tex3/);
    assert.match(code[1], /@group\(1\) @binding\(32\) var tex3/);
    assert.match(code[1], /@group\(2\) @binding\(0\) var<uniform> bank/);
    assert.equal(p.stats.textureGroupHits, 1);
});

test('VS sampler indices 257..260 follow declaration order across texture dimensions', t=>{
    const { p, batch, groups, shaders, layouts } = fixture(t);
    const slots = [3, 0, 2, 1];
    const dims = [2, 3, 4, 2];
    const vs = fetchVS();
    const decls = slots.flatMap(n=>[0x0200001f, 0x80000000 | dims[n] << 27, 0xa00f0800 | n]);
    const reads = slots.flatMap(n=>[0x0300005f, 0xe00f0001, 0xa0000000, 0xa0e40800 | n]);
    p.createVertexShader(71, Uint32Array.of(...vs.slice(0, 10), ...decls,
        ...vs.slice(13, 19), ...reads, ...vs.slice(23)));
    p.createPixelShader(72, passPS);
    p.createTexture(73, 2, 2, 1, 0, D3DFMT.A8R8G8B8, 1);
    p.createCubeTexture(74, 2, 1, 0, D3DFMT.A8R8G8B8, 1);
    p.createVolumeTexture(75, 2, 2, 2, 1, 0, D3DFMT.A8R8G8B8, 1);
    p.createTexture(76, 2, 2, 1, 0, D3DFMT.A8R8G8B8, 1);
    batch(record('SetFVF', 2), record('SetVertexShader', 71), record('SetPixelShader', 72),
        ...slots.map(n=>record('SetTexture', 257 + n, 73 + n)), quad);
    assert.deepEqual(groups.at(-1).entries.map((/** @type {any} */ e)=>e.binding), [32, 33, 34, 35, 36, 37, 38, 39]);
    assert.deepEqual(layouts.at(-1).entries.filter((/** @type {any} */ e)=>e.texture).map((/** @type {any} */ e)=>e.texture.viewDimension),
        ['2d', '2d', '3d', 'cube']);
    const code = shaders.find(text=>text.includes('@vertex fn vs_main'));
    assert.ok(code.includes('@binding(38) var tex1:texture_cube'));
    assert.ok(code.includes('textureSampleLevel(tex2,samp2,s0.xyz,s0.w)'));
});

test('VS sampler declarations require VS 3.0 s0..s3 and explicit TEXLDL', t=>{
    const { p } = fixture(t);
    const old = fetchVS();
    old[0] = 0xfffe0200;
    for (const bad of [fetchVS(4), fetchVS(0, 66), old])
    {
        assert.throws(()=>p.createVertexShader(71, bad), /compiler error/);
    }
});

test('typed vertex attributes in the following record use a second binding and full bounds', t=>{
    const { p, descriptors, batch } = fixture(t);
    const decl = Uint32Array.of(0, 2, 16 << 16, 0x50001, 255, 17);
    p.createVertexDeclaration(81, new Uint8Array(decl.buffer));
    p.createVertexBuffer(50, 48, 0, 0, 0);
    p.createVertexShader(71, Uint32Array.of(0xfffe0101, 0x1f, 0x80000000, 0x900f0000,
        0x1f, 0x80000005, 0x900f0001, 1, 0xc00f0000, 0x90e40000,
        1, 0xe00f0000, 0x90e40001, 0xffff));
    /** @param {number} stride @param {number} start */
    const draw = (stride, start)=>batch(record('SetVertexDeclaration', 81),
        record('SetVertexShader', 71), record('SetStreamSource', 0, 50, 0, stride),
        record('DrawPrimitive', 4, start, 1));
    draw(12, 0);
    assert.deepEqual(descriptors.at(-1).vertex.buffers.map((/** @type {any} */ b)=>[b.arrayStride,
        b.attributes.map((/** @type {any} */ a)=>a.offset)]), [[12, [0]], [12, [4]]]);
    assert.throws(()=>draw(12, 1), /D3D9 error -1/);
    assert.throws(()=>draw(8, 0), /D3D9 error -1/);
});
