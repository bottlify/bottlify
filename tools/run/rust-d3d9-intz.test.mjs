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
import { coreAlone } from './d3d9-core-alone.mjs';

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
        } }, wasm, edge, edge, { moduleBytes: 64 * 400_000 });
    t.after(()=>rust.destroy());
    /** @param {any} bytes @param {any} ids @param {any} calls */
    const replay = (bytes, ids, calls)=>{
        rust.input.set(bytes);
        assert.equal(rust.replay(bytes.length, ids), calls);
        rust.flush();
    };
    return { rust, services, gpu, pipelines, samplers, layouts, shaders, replay };
}

test('INTZ flags require a real depth slot and distinguish all eight reads', ()=>{
    const imports = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>[m.name, ()=>{}]));
    const core = /** @type {any} */ (coreAlone(wasm, imports).exports);
    const compile = (/** @type {number} */ flags)=>core.compile_fixed(2, flags, 0,
        new TextEncoder().encodeInto('shadeTyped',
            new Uint8Array(core.memory.buffer, core.token_input(), 64)).written);
    for (const flags of [1 | (1 << 21), 1 | (1 << 21) | 32, 1 | (1 << 21) | 64,
        1 | (2 << 21) | 96, 8 | (0xffff << 5) | (1 << 29), -1])
    {
        assert.ok(compile(flags) < 0);
    }
    for (let mask = 0; mask <= 255; ++mask)
    {
        const length = compile(8 | (0xffff<<5) | (mask<<21));
        assert.ok(length > 0);
        const code =
            new TextDecoder().decode(new Uint8Array(core.memory.buffer, core.wgsl(), length));
        for (let i=0;i<8;i++)
        {
            const raw = mask & (1<<i);
            assert.ok(
                code.includes('typedSampler'+i+': '+(raw?'sampler':'sampler_comparison')+';'));
            assert.ok(
                code.includes((raw?'depthAt':'compareAt')+'(typedImage'+i+',typedSampler'+i+','));
        }
    }
});

test('INTZ direct packets alternate raw, compared, cube, volume and 2D reads', t=>{
    const { rust, pipelines, layouts, replay } = setup(t);
    rust.createTexture(21, 4, 4, 1, 0, 21, 0);
    rust.createTexture(75, 4, 4, 1, 2, 75, 0);
    rust.createCubeTexture(31, 4, 1, 0, 21, 0);
    rust.createVolumeTexture(41, 4, 4, 4, 1, 0, 21, 0);
    rust.createTexture(89, 4, 4, 1, 2, 0x5a544e49, 0);
    /** @type {any} */
    const id = { F: 21, C: 31, V: 41, I: 89, S: 75, '-': 0 };
    /** @type {any} */
    const types = { F: 'texture_2d<f32>', C: 'texture_cube<f32>',
        V: 'texture_3d<f32>', I: 'texture_depth_2d', S: 'texture_depth_2d' };
    /** @type {any} */
    const views = { F: '2d', C: 'cube', V: '3d', I: '2d', S: '2d' };
    const commands = [record('SetFVF', 0x10102), record('SetRenderState', 137, 0),
        record('BeginScene')];
    /** @type {any[]} */
    const expected = [];
    /** @param {any} name */
    function add(name){
        for (let i=0; i<name.length; i++)
        {
            commands.push(record('SetTextureStageState', i, 11, 0),
                record('SetTextureStageState', i, 1, i ? 7 : 2),
                record('SetTexture', i, id[name[i]]));
        }
        commands.push(record('DrawPrimitiveUP', 5, 2, 1, 24, ...Array(24).fill(0)));
        expected.push(name.replaceAll('-', ''));
    }
    for (const a of 'FCVSI') for (const b of 'FCVSI') for (const c of 'FCVSI')add(a+b+c);
    add('FVCF');
    add('VCFF');
    add('--V----S');
    add('-----I--');
    commands.push(record('EndScene'));
    replay(new Uint8Array(Uint32Array.from(commands.flat()).buffer), undefined, commands.length);
    assert.equal(pipelines.length, expected.length);
    const groups = layouts.filter(list=>list[0]?.binding===1);
    assert.equal(groups.length, expected.length);
    for (const [i, name] of expected.entries())
    {
        const { fragment, vertex } = pipelines[i];
        assert.equal(vertex.entryPoint, 'texturedMany');
        assert.equal(fragment.entryPoint, i===0?'shadeMany3':'shadeTyped');
        const source = fragment.module.descriptor.code;
        const group = groups[i];
        assert.equal(group.length, name.length*2);
        for (let j=0;j<name.length;j++)
        {
            assert.equal(group[2*j].texture.viewDimension, views[name[j]]);
            assert.equal(group[2*j+1].sampler.type,
                name[j]==='S'?'comparison':name[j]==='I'?'non-filtering':'filtering');
            if (i!==0)
            {
                assert.ok(source.includes('typedImage'+j+': '+types[name[j]]+';'));
            }
        }
    }
    assert.ok(rust.stats.liveShaders<=64);
    assert.ok(rust.stats.moduleEvictions>0);
});
