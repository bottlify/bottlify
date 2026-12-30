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
    test('only packed 3..8-read chains use the extra varyings and sampler block, clip=' + clip, t=>{
        const { p, batch, descriptors } = fixture(t);
        const draw = record('DrawPrimitiveUP', 5, 2, 1, 20, ...[-1, 1].flatMap(x=>
            [-1, 1].flatMap(y=>[word(x), word(y), 0, word(.25), word(.5)])));
        const commands = [record('SetFVF', 0x102), mask(clip ? 1 : 0)];
        for (let i=0; i<8; i++)
        {
            p.createTexture(100+i, 4, 4, 1, 0, 21, 0);
            commands.push(record('SetTextureStageState', i, 11, 0),
                record('SetTextureStageState', i, 1, i ? 7 : 2),
                record('SetTexture', i, 100+i), draw);
        }
        // Keep all combiners but detach a non-contiguous set of images.
        for (const i of [1, 6, 0, 4, 3, 5])
        {
            commands.push(record('SetTexture', i, 0), draw);
        }
        commands.push(record('SetTexture', 4, 104), draw, record('SetTexture', 4, 0), draw);
        batch(...commands);
        assert.equal(p.stats.draws,16);
        const entries=descriptors.map(d=>d.fragment.entryPoint);
        assert.deepEqual(entries,['shade2d','shadePair','shadeMany3','shadeMany4','shadeMany5',
            'shadeMany6','shadeMany7','shadeMany8','shadePair']);
        for (const d of descriptors)
        {
            const many=d.fragment.entryPoint.startsWith('shadeMany');
            assert.equal(d.vertex.entryPoint,many?'texturedMany':'textured');
            for (const stage of [d.vertex,d.fragment])
            {
                const text=code(stage);
                assert.equal(/fn combineMany/.test(text),many);
                assert.equal(/readState:/.test(text),many);
                assert.equal(/clip0/.test(text),clip);
            }
        }
        assert.equal(p.stats.pipelineHits,7);
    });
}
