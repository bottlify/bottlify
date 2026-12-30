/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machine, PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { runCommands } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { edge, record } from './d3d9-scenes.mjs';
import { flatScenes } from './d3d9-flat-scenes.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(t){
    const { gpu, services } = machine({});
    const flags = {
        GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 },
        GPUBufferUsage: { COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64 },
        GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
    };
    for (const name of Object.keys(flags))
    {
        if (!globalThis[name])
        {
            globalThis[name] = flags[name];
            t.after(()=>delete globalThis[name]);
        }
    }
    const pipelines = [];
    const source = new Map();
    const rust = createProbeSync({ ...gpu.device, queue: gpu.queue, createShaderModule(desc){
        const module = gpu.device.createShaderModule(desc);
        source.set(module, desc.code);
        return module;
    }, createRenderPipeline(desc){
        pipelines.push(desc);
        return gpu.device.createRenderPipeline(desc);
    } }, wasm, edge, edge);
    t.after(()=>rust.destroy());
    const replay = (bytes, ids, calls)=>{
        rust.input.set(bytes);
        assert.equal(rust.replay(bytes.length, ids), calls);
        rust.flush();
    };
    return { rust, services, gpu, pipelines, source, replay };
}

test('Wine shademode combinations use matching flat color links and smooth fallback', async t=>{
    const { rust, services, gpu, pipelines, source, replay } = setup(t);
    const out = {};
    assert.equal(createDirect3D9(services).CreateDevice({ ...PARAMETERS, backBufferWidth: edge,
        backBufferHeight: edge, enableAutoDepthStencil: true, autoDepthStencilFormat: 75 }, out), 0);
    const scenes = flatScenes(out.device, rust);
    for (const scene of scenes)
    {
        assert.equal(runCommands(out.device, scene.bytes, scene.objects,
            name=>assert.fail(name)), scene.calls, scene.name);
        assert.equal(out.device.Present(), 0);
        await out.device.idle();
        assert.deepEqual(gpu.errors, []);
        const before = pipelines.length;
        replay(scene.bytes, scene.ids, scene.calls);
        const flat = scene.name.startsWith('shademode-1-');
        if (scene.name.endsWith('list') || scene.name === 'shademode-2-vs0-ps0-strip')
        {
            // Flat strips and lists have the same topology. PHONG and GOURAUD
            // share the smooth strip pipeline.
            assert.equal(pipelines.length, before, scene.name);
            continue;
        }
        assert.equal(pipelines.length, before + 1, scene.name);
        const { vertex, fragment, primitive } = pipelines.at(-1);
        assert.equal(primitive.topology, flat ? 'triangle-list' : 'triangle-strip');
        assert.equal(vertex.buffers[0].stepMode, 'vertex');
        for (const stage of [vertex, fragment])
        {
            const code = source.get(stage.module);
            assert.equal(code.includes('@interpolate(flat) @location(0)'), flat, scene.name);
            assert.doesNotMatch(code, /@interpolate\(flat\) @location\(\d+\) (pos|uv|amount|fog)/);
        }
    }
});

test('FLAT specializes both colors without touching TEXCOORD, position or MRT outputs', t=>{
    const { rust, pipelines, source, replay } = setup(t);
    const vs = Uint32Array.of(0xfffe0200,
        0x0200001f, 0x80000000, 0x900f0000, 0x0200001f, 0x8000000a, 0x900f0001,
        0x02000001, 0xc00f0000, 0x90e40000, 0x02000001, 0xd00f0000, 0x90e40001,
        0x02000001, 0xd00f0001, 0x90e40001, 0x02000001, 0xe00f0000, 0x90e40000, 65535);
    const ps = Uint32Array.of(0xffff0200, 0x0200001f, 0x80000000, 0x900f0000,
        0x0200001f, 0x80000000, 0x900f0001, 0x0200001f, 0x80000000, 0xb00f0000,
        0x03000002, 0x800f0000, 0x90e40000, 0x90e40001,
        0x03000002, 0x800f0800, 0x80e40000, 0xb0e40000, 65535);
    rust.createVertexShader(1, vs);
    rust.createPixelShader(2, ps);
    const commands = [record('SetFVF', 0x42), record('SetVertexShader', 1),
        record('SetPixelShader', 2), record('BeginScene'),
        ...[1, 2, 1].flatMap(mode=>[record('SetRenderState', 9, mode),
            record('DrawPrimitiveUP', 4, 1, 1, 16, ...Array(12).fill(0))]),
        record('EndScene'), record('SetVertexShader', 0), record('SetPixelShader', 0)];
    replay(new Uint8Array(Uint32Array.from(commands.flat()).buffer), [1, 2, 0, 0], commands.length);
    assert.equal(pipelines.length, 2);
    assert.equal(rust.stats.pipelineHits, 1);
    for (const stage of ['vertex', 'fragment'])
    {
        const flat = source.get(pipelines[0][stage].module);
        assert.match(flat, /@interpolate\(flat\) @location\(0\)/);
        assert.match(flat, /@interpolate\(flat\) @location\(1\)/);
        assert.match(flat, /@location\(2\)/);
        assert.equal(flat.match(/@interpolate\(flat\)/g)?.length, 2);
        assert.doesNotMatch(source.get(pipelines[1][stage].module), /@interpolate\(flat\)/);
    }
    rust.releaseVertexShader(1);
    rust.releasePixelShader(2);
    assert.equal(rust.stats.liveShaders, 0);
});
