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

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(t){
    const { gpu, services } = machine({});
    for (const key of ['GPUTextureUsage', 'GPUBufferUsage', 'GPUShaderStage'])
    {
        if (!globalThis[key])
        {
            globalThis[key] = {};
            t.after(()=>delete globalThis[key]);
        }
    }
    return { services, gpuDevice: { ...gpu.device, queue: gpu.queue } };
}

const record = (name, ...words)=>[commandSlot(name), 8 + 4*words.length, ...words];
const value = x=>new Uint32Array(Float32Array.of(x).buffer)[0];

test('Wine z_range VS1.1 + XYZ with extra data and no pixel shader', t=>{
    const { gpuDevice } = setup(t);
    const p = createProbeSync(gpuDevice, wasm, 640, 480);
    t.after(()=>p.destroy());
    p.createVertexShader(15, Uint32Array.of(0xfffe0101, 0x1f, 0x80000000, 0x900f0000,
        0x1, 0xc00f0000, 0x90e40000, 0x1, 0xd00f0000, 0xa0e40000, 0xffff));
    const quad = argb=>record('DrawPrimitiveUP', 5, 2, 1, 16, ...[-1, 1].flatMap(x=>
        [0, 1].flatMap(y=>[value(x), value(y), value(-1.1*x), argb])));
    const batch = [record('SetFVF', 2), record('SetVertexShader', 15), record('BeginScene'),
        record('SetVertexShaderConstantF', 0, 1, 1, value(1), 0, 0, value(1)),
        quad(0xffff0000), record('SetRenderState', 23, 2),
        record('SetVertexShaderConstantF', 0, 1, 1, 0, 0, value(1), value(1)),
        quad(0xff0000ff), record('EndScene')];
    const data = Uint32Array.from(batch.flat());
    p.input.set(new Uint8Array(data.buffer));
    assert.equal(p.replay(data.byteLength), batch.length);
    p.flush();
    assert.equal(p.stats.draws, 2);
    assert.equal(p.stats.programmable, 2);
});
