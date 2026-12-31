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
import '../../modules/core/src/layers/graphics/webgpu/internal/gpu-flags.fixture.js';
import { D3DRS } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { record, word } from './d3d9-scenes.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(){
    const { gpu, services } = machine({});
    return { calls: gpu.calls, services, gpuDevice: { ...gpu.device, queue: gpu.queue } };
}

/** @param {import('node:test').TestContext} t */
function fixture(t){
    const { gpuDevice, services, calls } = setup();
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
    return { p, descriptors, batch, calls };
}


/** @param {string} key @param {any} value */
const state = (key, value)=>record('SetRenderState', /** @type {any} */ (D3DRS)[key], value);
/** @param {any} bits */
const mask = bits=>state('CLIPPLANEENABLE', bits);
const quad = record('DrawPrimitiveUP', 5, 2, 1, 16, ...[-1, 1].flatMap(x=>
    [-1, 1].flatMap(y=>[word(x), word(y), 0, 0xff002b7f])));
/** @param {any} stage */
const code = stage=>stage.module.descriptor.code.replaceAll(/\/\*.*?\*\//gs, '');

for (const clip of [false, true])
{
    test('only a third active stage builds the long-chain pipeline, clip=' + clip, t=>{
        const { batch, descriptors } = fixture(t);
        /** @param {number} stage @param {boolean} on */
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
