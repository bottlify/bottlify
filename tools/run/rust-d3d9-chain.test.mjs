/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machine } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(t){
    const { gpu, services } = machine({});
    const flags = {
        GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 },
        GPUBufferUsage: { COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64 },
        GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
    };
    for (const key of Object.keys(flags))
    {
        if (!globalThis[key])
        {
            globalThis[key] = flags[key];
            t.after(()=>delete globalThis[key]);
        }
    }
    return { calls: gpu.calls, services, gpuDevice: { ...gpu.device, queue: gpu.queue } };
}

function fixture(t){
    const { gpuDevice, services, calls } = setup(t);
    const descriptors = [];
    const device = { ...gpuDevice, createSampler: services.createSampler,
        createRenderPipeline(descriptor){
            descriptors.push(descriptor);
            return gpuDevice.createRenderPipeline(descriptor);
        } };
    const p = createProbeSync(device, wasm, 16, 16);
    t.after(()=>p.destroy());
    const batch = (...cmds)=>{
        const commands = [record('SetRenderState', 137, 0), record('BeginScene'),
            ...cmds, record('EndScene')];
        const data = Uint32Array.from(commands.flat());
        p.input.set(new Uint8Array(data.buffer));
        assert.equal(p.replay(data.byteLength), commands.length);
        p.flush();
    };
    return { p, descriptors, batch, calls };
}

import { D3DRS } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { record, word } from './d3d9-scenes.mjs';

const state = (key, value)=>record('SetRenderState', D3DRS[key], value);
const mask = bits=>state('CLIPPLANEENABLE', bits);
const quad = record('DrawPrimitiveUP', 5, 2, 1, 16, ...[-1, 1].flatMap(x=>
    [-1, 1].flatMap(y=>[word(x), word(y), 0, 0xff002b7f])));
const code = stage=>stage.module.descriptor.code.replaceAll(/\/\*.*?\*\//gs, '');

for (const clip of [false, true])
{
    test('only a third active stage builds the long-chain pipeline, clip=' + clip, t=>{
        const { batch, descriptors } = fixture(t);
        const enable = (stage, on)=>record('SetTextureStageState', stage, 1, on ? 2 : 1);
        batch(record('SetFVF', 0x42), mask(clip ? 1 : 0), enable(0, true), quad,
            enable(1, true), quad, enable(2, true), quad, enable(2, false), quad,
            enable(2, true), quad);
        assert.equal(descriptors.length, 2);
        for (const stage of ['vertex', 'fragment'])
        {
            const short = code(descriptors[0][stage]);
            const long = code(descriptors[1][stage]);
            assert.doesNotMatch(short, /combineChain|g\.combiners|combiners:/);
            assert.match(long, /fn combineChain/);
            assert.match(long, /g\.combiners\[i\]/);
            assert.equal(/clip0/.test(short), clip);
            assert.equal(/clip0/.test(long), clip);
        }
    });
}
