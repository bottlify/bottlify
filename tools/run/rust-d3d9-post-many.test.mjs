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
    test('post-VS chains preserve logical TEXCOORD7 and short shader variants, clip=' + clip, t=>{
        const { p, batch, descriptors } = fixture(t);
        const draw = record('DrawPrimitiveUP', 5, 2, 1, 20, ...[-1, 1].flatMap(x=>
            [-1, 1].flatMap(y=>[word(x), word(y), 0, word(.25), word(.5)])));
        p.createVertexShader(91, Uint32Array.of(0xfffe0200,
            0x0200001f, 0x80000000, 0x900f0000, 0x0200001f, 0x80000005, 0x900f0001,
            0x02000001, 0xc00f0000, 0x90e40000, 0x02000001, 0xe00f0007, 0x90e40001, 65535));
        const commands = [record('SetFVF', 0x102), record('SetVertexShader', 91), mask(clip ? 1 : 0)];
        for (let i=0; i<8; i++)
        {
            p.createTexture(100+i, 4, 4, 1, 0, 21, 0);
            commands.push(record('SetTextureStageState', i, 11, 0),
                record('SetTextureStageState', i, 1, i ? 7 : 2),
                record('SetTexture', i, 100+i), draw);
        }
        for (let i=0; i<7; i++)
        {
            commands.push(record('SetTexture', i, 0), draw);
        }
        commands.push(record('SetTexture', 7, 0), draw, record('SetTexture', 7, 107), draw,
            record('SetVertexShader', 0), draw, record('SetVertexShader', 91), draw);
        batch(...commands);
        assert.equal(p.stats.draws,19);
        const entries=descriptors.map(d=>d.fragment.entryPoint);
        assert.deepEqual(entries,['post_shade2d','post_shadePair','post_shadeMany3','post_shadeMany4',
            'post_shadeMany5','post_shadeMany6','post_shadeMany7','post_shadeMany8','post_shadeMany2',
            'post_shadeMany1','post_constant','shade2d']);
        for (const d of descriptors)
        {
            const many=d.fragment.entryPoint.startsWith('post_shadeMany');
            assert.equal(d.vertex.entryPoint,d.fragment.entryPoint==='shade2d'?'textured':'vs_main');
            assert.equal(/fn postMany/.test(code(d.fragment)),many);
            assert.equal(/clip0/.test(code(d.fragment)),clip);
            if(many){
                for(let i=2;i<=9;i++)assert.ok(code(d.vertex).includes('@location('+i+')'));
                assert.ok(code(d.fragment).includes('uv[g.coordinates[0].x]'));
            }
        }
        assert.equal(p.stats.pipelineHits,7);
    });
}
