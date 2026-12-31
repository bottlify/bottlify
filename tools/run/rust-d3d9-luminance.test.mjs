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
import { D3DFMT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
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

for (const kind of ['2d', 'cube', 'volume'])
{
    test('fixed stage reads ' + kind + ' on the first draw and reuses the group', t=>{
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
        const id = 31, decl = 93;
        const cube = kind === 'cube', volume = kind === 'volume';
        if (cube)
        {
            p.createCubeTexture(id, 4, 1, 0, D3DFMT.A8R8G8B8, 0);
        }
        else if (volume)
        {
            p.createVolumeTexture(id, 4, 4, 4, 1, 0, D3DFMT.A8R8G8B8, 0);
        }
        else
        {
            p.createTexture(id, 33, 33, 1, 0, D3DFMT.L8, 0);
        }
        p.createVertexDeclaration(decl,
            new Uint8Array(Uint32Array.of(0, 2, 12 << 16, 0x50002).buffer));
        const layout = cube ? record('SetVertexDeclaration', decl)
            : record('SetFVF', volume ? 0x10102 : 0x102);
        const coords = cube || volume ? [1, 1, 1] : [0.5, 0.5];
        const vertices = [
            [-1, -1, 0], [-1, 1, 0], [1, -1, 0], [1, 1, 0],
        ].flatMap(position=>position.concat(coords).map(value));
        const draw = record('DrawPrimitiveUP', 5, 2, 1, vertices.length, ...vertices);
        const batch = [layout, record('SetTexture', 0, id), record('SetRenderState', 137, 0),
            record('BeginScene'), draw, draw, record('EndScene')];
        const data = Uint32Array.from(batch.flat());
        p.input.set(new Uint8Array(data.buffer));
        assert.equal(p.replay(data.byteLength), batch.length);
        p.flush();
        assert.equal(p.stats.draws, 2);
        assert.equal(p.stats.textureGroups, 1);
        assert.equal(p.stats.textureGroupHits, 1);
        assert.equal(descriptors.length, 1);
        const [{ vertex, fragment }] = descriptors;
        assert.equal(vertex.entryPoint, 'textured');
        assert.equal(fragment.entryPoint, cube ? 'shadeCube' : volume ? 'shadeVolume' : 'shade2d');
        const uv = vertex.buffers[0].attributes.find((/** @type {any} */ a)=>a.shaderLocation === 4);
        assert.equal(uv.offset, 12);
        assert.equal(uv.format, cube || volume ? 'float32x3' : 'float32x2');
    });
}
