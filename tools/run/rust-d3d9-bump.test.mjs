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
    const device = { ...gpuDevice, createSampler: services.createSampler,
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
    return { p, descriptors, batch };
}

const points = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
for (const layout of ['FVF', 'declaration'])
{
    test('two texture coordinates and bump mapping through ' + layout, t=>{
        const { p, descriptors, batch } = fixture(t);
        p.createTexture(21, 2, 2, 1, 0, D3DFMT.V8U8, 0);
        p.createTexture(22, 2, 2, 1, 0, D3DFMT.A8R8G8B8, 0);
        p.createVertexDeclaration(23, new Uint8Array(Uint32Array.of(
            0, 2, 12 << 16, 0x50001, 20 << 16, 0x1050001).buffer));
        const uv = record('DrawPrimitiveUP', 5, 2, 1, 28, ...points.flatMap(([x, y])=>
            [value(x), value(y), 0, value(0.25), value(0.75), value(0.5), value(0.5)]));
        const attr = layout === 'FVF' ? record('SetFVF', 0x202)
            : record('SetVertexDeclaration', 23);
        /** @param {number} i @param {number} k @param {number} v */
        const tss = (i, k, v)=>record('SetTextureStageState', i, k, v);
        batch(attr, record('SetTexture', 0, 21), record('SetTexture', 1, 22), uv,
            tss(0, 1, 22), tss(1, 1, 2), tss(0, 8, value(0.5)), tss(0, 9, value(-0.5)), uv,
            tss(0, 1, 23), tss(0, 22, value(0.25)), tss(0, 23, value(0.75)), uv,
            tss(1, 1, 1), tss(0, 1, 4), uv);
        assert.equal(p.stats.draws, 4);
        assert.equal(p.stats.textureGroups, 2);
        // One for each way the stages shade a pixel.
        assert.deepEqual(descriptors.map(d=>d.fragment.entryPoint),
            ['shade2d', 'shadePair', 'shadePair']);
        const attrs = descriptors[1].vertex.buffers[0].attributes;
        assert.equal(attrs.find((/** @type {any} */ a)=>a.shaderLocation === 4).offset, 12);
        assert.equal(attrs.find((/** @type {any} */ a)=>a.shaderLocation === 5).offset, 20);
    });
}

/** A program of version 1 that reads stage `n`, with a texture of `made`'s bound there.
 * @param {import('node:test').TestContext} t @param {number[]} words @param {number} n
 * @param {(p: any)=>void} made */
function readBy(t, words, n, made){
    /** @type {string[]} */
    const codes = [];
    /** @type {string[]} */
    const said = [];
    const { gpuDevice, services } = setup();
    const p = createProbeSync({ ...gpuDevice, createSampler: services.createSampler,
        /** @param {any} descriptor */
        createShaderModule(descriptor){
            codes.push(descriptor.code);
            return gpuDevice.createShaderModule(descriptor);
        } }, wasm, 16, 16, { unlikeTexture: (/** @type {string} */ why)=>said.push(why) });
    t.after(()=>p.destroy());
    made(p);
    p.createPixelShader(31, Uint32Array.from(words));
    // Stages 1 to 3 have four coordinates: a row of the matrix, and the eye in w.
    const vertex = (/** @type {number[]} */ [x, y])=>[x, y, 0].map(value).concat(0xffffffff,
        [0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 1].map(value));
    const data = Uint32Array.from([record('SetRenderState', 137, 0), record('BeginScene'),
        record('SetFVF', 0xa80442), record('SetTexture', n, 22), record('SetPixelShader', 31),
        record('DrawPrimitiveUP', 5, 2, 1, 72, ...points.flatMap(vertex)),
        record('EndScene')].flat());
    p.input.set(new Uint8Array(data.buffer));
    assert.equal(p.replay(data.byteLength), 7);
    p.flush();
    assert.equal(p.stats.draws, 1);
    return { said, code: codes.find(one=>one.includes('fn ps_main')) ?? '' };
}

const cube = (/** @type {any} */ p)=>p.createCubeTexture(22, 4, 1, 0, D3DFMT.A8R8G8B8, 0);
const flat = (/** @type {any} */ p)=>p.createTexture(22, 4, 4, 1, 0, D3DFMT.A8R8G8B8, 0);
const volume = (/** @type {any} */ p)=>p.createVolumeTexture(22, 4, 4, 4, 1, 0, D3DFMT.A8R8G8B8, 0);

test('a pixel shader of version 1 reads the kind of texture bound, a cube\'s among them', t=>{
    // tex t0, and texm3x3pad t1, t2 and texm3x3vspec t3: a reflection looked up in a cube.
    const mirrored = [0xffff0101, 0x42, 0xb00f0000, 0x49, 0xb00f0001, 0xb0e40000,
        0x49, 0xb00f0002, 0xb0e40000, 0x4d, 0xb00f0003, 0xb0e40000,
        1, 0x800f0000, 0xb0e40003, 0xffff];
    const plain = [0xffff0101, 0x42, 0xb00f0000, 1, 0x800f0000, 0xb0e40000, 0xffff];
    for (const [words, n] of /** @type {[number[], number][]} */ ([[mirrored, 3], [plain, 0]]))
    {
        for (const [made, view, read] of /** @type {const} */ ([[cube, 'cube', 'xyz'],
            [volume, '3d', 'xyz'], [flat, '2d', 'xy']]))
        {
            const { said, code } = readBy(t, words, n, made);
            assert.match(code, new RegExp(`var tex${n}:texture_${view}<f32>`));
            assert.match(code, new RegExp(`textureSample\\(tex${n},samp${n},s0\\.${read}\\)`));
            assert.deepEqual(said, []);
        }
    }
});

test('a cube bound where a shader declares a flat texture reads black, and it is said', t=>{
    // ps_2_0: dcl_2d s0; dcl t0.xy; texld r0, t0, s0; mov oC0, r0
    const { said, code } = readBy(t, [0xffff0200, 0x200001f, 0x90000000, 0xa00f0800,
        0x200001f, 0x80000000, 0xb0030000, 0x3000042, 0x800f0000, 0xb0e40000, 0xa0e40800,
        0x2000001, 0x800f0800, 0x80e40000, 0xffff], 0, cube);
    assert.match(code, /var tex0:texture_2d<f32>/);
    assert.deepEqual(said,
        ['a cube texture at stage 0 is read as black: the shader declares 2d']);
});
