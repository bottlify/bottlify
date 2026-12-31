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
import { edge, record } from './d3d9-scenes.mjs';
import '../../modules/core/src/layers/graphics/webgpu/internal/gpu-flags.fixture.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

/** @param {import('node:test').TestContext} t */
function setup(t){
    const { gpu, services } = machine({});
    /** @type {any[]} */
    const pipelines = [];
    /** @type {any[]} */
    const samplers = [];
    /** @type {any[]} */
    const layouts = [];
    /** @type {any[]} */
    const shaders = [];
    const rust = createProbeSync({ ...gpu.device, queue: gpu.queue,
        /** @param {any} desc */
        createShaderModule(desc){
            shaders.push(desc.code);
            return gpu.device.createShaderModule(desc);
        },
        /** @param {any} desc */
        createSampler(desc){
            samplers.push(desc);
            return services.createSampler(desc);
        },
        /** @param {any} desc */
        createBindGroupLayout(desc){
            layouts.push(desc.entries);
            return gpu.device.createBindGroupLayout(desc);
        },
        /** @param {any} desc */
        createRenderPipeline(desc){
            pipelines.push(desc);
            return gpu.device.createRenderPipeline(desc);
        } }, wasm, edge, edge);
    t.after(()=>rust.destroy());
    /** @param {any} bytes @param {any} ids @param {any} calls */
    const replay = (bytes, ids, calls)=>{
        rust.input.set(bytes);
        assert.equal(rust.replay(bytes.length, ids), calls);
        rust.flush();
    };
    return { rust, services, gpu, pipelines, samplers, layouts, shaders, replay };
}

test('two independently typed fixed stages select and reuse all 16 layouts', t=>{
    const { rust, pipelines, layouts, replay, shaders } = setup(t);
    rust.createTexture(21, 16, 16, 1, 0, 21, 0);
    rust.createTexture(75, 16, 16, 1, 2, 75, 0);
    rust.createCubeTexture(31, 4, 1, 0, 21, 0);
    rust.createVolumeTexture(41, 4, 4, 4, 1, 0, 21, 0);
    const types =
        [[21, 'Color', '2d'], [75, 'Shadow', '2d'], [31, 'Cube', 'cube'], [41, 'Volume', '3d']];
    const commands = [record('SetFVF', 0x20102), record('SetTextureStageState', 1, 1, 4),
        record('SetTextureStageState', 1, 11, 0), record('BeginScene')];
    const expected = [];
    for (const [a, name, view] of types)
    {
        for (const [b, other, next] of types)
        {
            commands.push(record('SetTexture', 0, a), record('SetTexture', 1, b),
                record('DrawPrimitiveUP', 5, 2, 1, 28, ...Array(28).fill(0)));
            const entry = a === b && a === 21 ? 'shadePair'
                : a === b && a === 75 ? 'shadeShadowPair' : 'shade' + name + other;
            expected.push({ entry, view, next, comparison0: a === 75, comparison1: b === 75 });
        }
    }
    commands.push(...commands.slice(4), record('EndScene'));
    replay(new Uint8Array(Uint32Array.from(commands.flat()).buffer), undefined, commands.length);
    assert.deepEqual(pipelines.map(p=>p.fragment.entryPoint), expected.map(e=>e.entry));
    assert.equal(rust.stats.pipelineHits, 16);
    assert.equal(rust.stats.textureGroupHits, 16);
    const pairs = layouts.filter(list=>list.length === 4 && list[0].binding === 1);
    assert.equal(pairs.length, 16);
    const code = shaders.find(s=>s.includes('fn readShadow('));
    for (const [i, pair] of pairs.entries())
    {
        /** @type {any} */
        const row = expected[i];
        const { entry, view, next, comparison0, comparison1 } = row;
        assert.ok(code.includes('@fragment fn ' + entry + '('));
        assert.ok(code.includes('@fragment fn post_' + entry + '('));
        assert.deepEqual(pair.map((/** @type {any} */ p)=>p.binding), [1, 2, 3, 4]);
        assert.equal(pair[0].texture.viewDimension, view);
        assert.equal(pair[2].texture.viewDimension, next);
        assert.equal(pair[1].sampler.type, comparison0 ? 'comparison' : 'filtering');
        assert.equal(pair[3].sampler.type, comparison1 ? 'comparison' : 'filtering');
    }
});
