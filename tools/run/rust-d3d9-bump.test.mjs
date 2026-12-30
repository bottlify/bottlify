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
        assert.equal(p.stats.pipelineCreates, 2);
        assert.deepEqual(descriptors.map(d=>d.fragment.entryPoint), ['shade2d', 'shadePair']);
        const attrs = descriptors[1].vertex.buffers[0].attributes;
        assert.equal(attrs.find((/** @type {any} */ a)=>a.shaderLocation === 4).offset, 12);
        assert.equal(attrs.find((/** @type {any} */ a)=>a.shaderLocation === 5).offset, 20);
    });
}
