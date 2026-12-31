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
const draw = record('DrawPrimitiveUP', 5, 2, 1, 16, ...points.flatMap(([x, y])=>
    [value(x), value(y), 0, 0xffff0000]));
const mov = Uint32Array.of(0xffff0101, 1, 0x800f0000, 0x90e40000, 0xffff);
const mov2 = Uint32Array.of(0xffff0200, 0x0200001f, 0x80000000, 0x900f0000,
    0x02000001, 0x800f0800, 0x90e40000, 0xffff);

test('Wine shademode switches PS 1.1 and 2.0 with no vertex shader', t=>{
    const { p, descriptors, batch } = fixture(t);
    p.createPixelShader(11, mov);
    p.createPixelShader(12, mov2);
    batch(record('SetFVF', 0x42), draw, record('SetPixelShader', 11), draw,
        record('SetPixelShader', 12), draw, record('SetPixelShader', 0), draw);
    assert.equal(p.stats.draws, 4);
    assert.equal(p.stats.programmable, 2);
    assert.equal(descriptors[0].fragment.entryPoint, 'shade');
    for (const desc of descriptors.slice(1))
    {
        assert.equal(desc.vertex.entryPoint, 'fixedForPixel');
        assert.equal(desc.fragment.entryPoint, 'ps_main');
        assert.notEqual(desc.layout, descriptors[0].layout);
    }
    assert.ok(descriptors.length >= 2 && descriptors.length <= 3);
});

test('one textured PS may switch between programmable and fixed position inputs', t=>{
    const { p, descriptors, batch } = fixture(t);
    const sample = Uint32Array.of(0xffff0200,
        0x0200001f, 0x80000000, 0xb00f0000, 0x0200001f, 0x90000000, 0xa00f0800,
        0x03000042, 0x800f0800, 0xb0e40000, 0xa0e40800, 0xffff);
    const pass = Uint32Array.of(0xfffe0200,
        0x0200001f, 0x80000000, 0x900f0000, 0x0200001f, 0x80000005, 0x900f0001,
        0x02000001, 0xc00f0000, 0x90e40000, 0x02000001, 0xe00f0000, 0x90e40001, 0xffff);
    p.createTexture(21, 2, 2, 1, 0, D3DFMT.A8R8G8B8, 0);
    p.createPixelShader(22, sample);
    p.createVertexShader(23, pass);
    const uv = record('DrawPrimitiveUP', 5, 2, 1, 20, ...points.flatMap(([x, y])=>
        [value(x), value(y), 0, value(0.25), value(0.75)]));
    batch(record('SetFVF', 0x102), record('SetTexture', 0, 21), record('SetPixelShader', 22),
        uv, record('SetVertexShader', 23), uv, record('SetVertexShader', 0), uv);
    assert.equal(p.stats.programmable, 3);
    assert.equal(descriptors.length, 2);
    assert.notEqual(descriptors[0].layout, descriptors[1].layout);
    assert.equal(descriptors[0].vertex.entryPoint, 'fixedForPixel');
    assert.equal(descriptors[1].vertex.entryPoint, 'vs_main');
});
