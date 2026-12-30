/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machine,
    PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { runCommands } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { edge, record } from './d3d9-scenes.mjs';
import { shadowScenes } from './d3d9-shadow-scenes.mjs';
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

test('Wine shadow maps bind a depth comparison for all three formats and fixed stages', async t=>{
    const { rust, services, gpu, pipelines, samplers, shaders, layouts, replay } = setup(t);
    /** @type {any} */
    const out = {};
    assert.equal(createDirect3D9(services).CreateDevice({ ...PARAMETERS, backBufferWidth: edge,
        backBufferHeight: edge, enableAutoDepthStencil: true, autoDepthStencilFormat: 75 }, out),
    0);
    const scenes = shadowScenes(out.device, rust, edge);
    for (const scene of scenes)
    {
        assert.equal(runCommands(out.device, scene.bytes, scene.objects,
            (name, status)=>assert.fail(scene.name + ' ' + name + ' ' + status)), scene.calls);
        assert.equal(out.device.Present(), 0);
        await out.device.idle();
        assert.deepEqual(gpu.errors, []);
        replay(scene.bytes, scene.ids, scene.calls);
    }
    const entries = pipelines.map(p=>p.fragment.entryPoint);
    assert.ok(entries.includes('shadeShadow'));
    assert.ok(entries.includes('post_shadeShadow'));
    assert.ok(
        layouts.some(parts=>parts[0]?.binding === 1 && parts[0]?.texture?.sampleType === 'depth'
        && parts[1]?.binding === 2 && parts[1]?.sampler?.type === 'comparison'));
    for (const filter of ['nearest', 'linear'])
    {
        assert.ok(samplers.some(s=>s.compare === 'less-equal' && s.magFilter === filter
            && s.minFilter === filter && s.addressModeU === 'repeat'));
    }
    const code = shaders.find(s=>s.includes('fn readShadow('));
    assert.match(code, /textureSampleCompareLevel\(image, samp, value.xy, saturate\(value.z\)\)/);
    assert.match(code, /select\(uv.xyz \/ uv.w, vec3f\(0.0\), uv.w == 0.0\)/);
});

test('depth and color bindings select distinct pair layouts and survive cache reuse', t=>{
    const { rust, pipelines, layouts, replay } = setup(t);
    rust.createTexture(21, 16, 16, 1, 0, 21, 0);
    rust.createTexture(75, 16, 16, 1, 2, 75, 0);
    const commands = [record('SetFVF', 0x20102), record('SetTextureStageState', 1, 1, 4),
        record('SetTextureStageState', 1, 11, 0), record('BeginScene')];
    for (const [a, b] of [[21, 21], [75, 21], [21, 75], [75, 75], [21, 21], [75, 75]])
    {
        commands.push(record('SetTexture', 0, a), record('SetTexture', 1, b),
            record('DrawPrimitiveUP', 5, 2, 1, 28, ...Array(28).fill(0)));
    }
    commands.push(record('EndScene'));
    replay(new Uint8Array(Uint32Array.from(commands.flat()).buffer), undefined, commands.length);
    assert.deepEqual(pipelines.map(p=>p.fragment.entryPoint),
        ['shadePair', 'shadeShadowColor', 'shadeColorShadow', 'shadeShadowPair']);
    assert.equal(rust.stats.pipelineHits, 2);
    const pairs = layouts.filter(list=>list.length === 4 && list[0].binding === 1);
    assert.deepEqual(pairs.map(list=>[list[1].sampler.type, list[3].sampler.type]),
        [['filtering', 'filtering'], ['comparison', 'filtering'],
            ['filtering', 'comparison'], ['comparison', 'comparison']]);
});
