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

test('fixed size, FVF point size and clamped scale use the proper vertex layout', t=>{
    const { p, descriptors, batch } = fixture(t);
    const plain = record('DrawPrimitiveUP', 1, 1, 1, 12, 0, 0, value(0.5));
    const sized = record('DrawPrimitiveUP', 1, 1, 1, 20, 0, 0, value(0.5), value(5), 0xff00ff00);
    batch(record('SetFVF', 2), plain, record('SetFVF', 0x62), sized,
        record('SetRenderState', 157, 1), record('SetRenderState', 158, value(4)), sized);
    assert.equal(p.stats.draws, 3);
    assert.equal(descriptors.length, 2);
    const { stepMode, attributes } = descriptors[1].vertex.buffers[0];
    assert.equal(stepMode, 'instance');
    assert.equal(attributes.find((/** @type {any} */ a)=>a.shaderLocation === 1).offset, 16);
    assert.equal(attributes.find((/** @type {any} */ a)=>a.shaderLocation === 6).offset, 12);
});

test('DrawPrimitiveUP with PSIZE in an absent stream provides a zero input', t=>{
    const { p, descriptors, batch } = fixture(t);
    p.createVertexDeclaration(24, new Uint8Array(Uint32Array.of(0, 2, 1, 0x40000).buffer));
    const plain = record('DrawPrimitiveUP', 1, 1, 1, 12, 0, 0, value(0.5));
    batch(record('SetVertexDeclaration', 24), plain, plain);
    assert.equal(p.stats.draws, 2);
    const [, extra] = descriptors[0].vertex.buffers;
    assert.equal(extra.arrayStride, 0);
    assert.equal(extra.attributes[0].shaderLocation, 6);
});
