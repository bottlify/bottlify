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

const start = [0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000];
const move = [0x02000001, 0x800f0000, 0xa0e40000];
const loop = [0x0200001b, 0xf0e40800, 0xf0e40000];
const add = [0x04000002, 0x800f0000, 0x80e40000, 0xa0e42001, 0xf0e40800];
const end = [0x02000001, 0xc00f0000, 0x90e40000, 0x02000001, 0xd00f0000, 0x80e40000, 0xffff];
const quad = record('DrawPrimitiveUP', 5, 2, 1, 12, ...[-1, 1].flatMap(x=>
    [-1, 1].flatMap(y=>[value(x), value(y), value(0.5)])));

test('Wine VS2 LOOP aL traverses float constants using an external signed step', t=>{
    const { p, batch } = fixture(t);
    p.createVertexShader(1, Uint32Array.of(...start, ...move, ...loop, ...add, 29, ...end));
    /** @param {any} n */
    const set = n=>record('SetVertexShaderConstantI', 0, 1, 1, n, 10, -3, 0);
    batch(record('SetFVF', 2), record('SetVertexShader', 1), set(2), quad, set(1), quad);
    assert.equal(p.stats.draws, 2);
    assert.equal(p.stats.pipelineCreates, 1);
    assert.ok(p.stats.bytes >= 2*259*16, 'each signed step change re-uploads the VS constants');
});

test('nested loops, static integer and boolean definitions, break, external PS IF and REP', t=>{
    const { p, batch } = fixture(t);
    p.createVertexShader(1, Uint32Array.of(...start, 0x05000030, 0xf00f0000, 2, 10, -3, 0,
        0x0200002f, 0xe00f0800, 1, ...move, ...loop, ...loop, 0x01000028, 0xe0e40800,
        44, 43, 29, ...add, 29, ...end));
    p.createPixelShader(2, Uint32Array.of(0xffff0201, ...move, 0x01000028, 0xe0e4080f,
        0x01000026, 0xf0e4000f, 0x03000002, 0x800f0000, 0x80e40000, 0xa0e40001, 39,
        42, ...move, 43, 0x02000001, 0x800f0800, 0x80e40000, 0xffff));
    batch(record('SetFVF', 2), record('SetVertexShader', 1), record('SetPixelShader', 2),
        record('SetPixelShaderConstantI', 15, 1, 1, 3, 0, 0, 0),
        record('SetPixelShaderConstantB', 15, 1, 1, 0xffffffff), quad,
        record('SetPixelShaderConstantB', 15, 1, 1, 0), quad);
    assert.equal(p.stats.draws, 2);
    assert.equal(p.stats.pipelineCreates, 1);
});

test('reject orphaned loop counter, break, mismatched close and unclosed loop', t=>{
    const { p } = fixture(t);
    for (const body of [add, [44], [...loop, 39], loop])
    {
        assert.throws(()=>p.createVertexShader(1, Uint32Array.of(...start, ...body, ...end)),
            /compiler error -7/);
    }
});
