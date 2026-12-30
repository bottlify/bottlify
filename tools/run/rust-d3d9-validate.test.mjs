/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { machine,
    PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

/** @param {import('node:test').TestContext} t */
function setup(t){
    const { gpu, services } = machine({});
    // The test double exposes GPUTexture dimensions as extent.
    const make = gpu.device.createTexture.bind(gpu.device);
    gpu.device.createTexture = desc=>{
        const texture = make(desc);
        return Object.assign(texture, texture.extent);
    };
    /** @type {any} */
    const flags = {
        GPUBufferUsage: { COPY_SRC: 4, COPY_DST: 8, VERTEX: 32, INDEX: 16, UNIFORM: 64 },
        GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 },
        GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
    };
    for (const key in flags)
    {
        if (!/** @type {any} */ (globalThis)[key])
        {
            /** @type {any} */ (globalThis)[key] = flags[key];
            t.after(()=>delete /** @type {any} */ (globalThis)[key]);
        }
    }
    return { gpu, services,
        gpuDevice: { ...gpu.device, queue: gpu.queue, createSampler: services.createSampler } };
}

/** @param {import('node:test').TestContext} t */
function fixture(t, batchSubmits = false){
    const { gpu, services, gpuDevice } = setup(t);
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
            /** @type {any} */ settings)=>
            createProbeSync(device, wasm, w, h, { ...settings, batchSubmits }), ()=>{});
    t.after(factory.closeAll);
    /** @type {any} */
    const out = {};
    assert.equal(factory.make({ ...services, gpuDevice,
        watchWrites: ()=>({ brought: ()=>0, take: ()=>[] }) }).CreateDevice({ ...PARAMETERS },
        out), 0);
    /** @type {any} */
    const js = {};
    assert.equal(createDirect3D9(services).CreateDevice({ ...PARAMETERS }, js), 0);
    return { js: js.device, rust: out.device, services, gpu };
}

/** @param {any} device */
function validation(device){
    const out = { passes: 99 };
    return [device.ValidateDevice(out), out.passes];
}

test('direct ValidateDevice matches JS operations and used arguments', t=>{
    const { js, rust } = fixture(t);
    /** @param {number} stage @param {number} slot @param {number} value */
    function assign(stage, slot, value){
        for (const d of [js, rust])
        {
            assert.equal(d.SetTextureStageState(stage, slot, value), 0);
        }
    }
    for (const op of [1, 4])
    {
        const args = op === 1 ? [2, 3, 26] : [5, 6, 27];
        for (let value = 0; value <= 28; value++)
        {
            assign(0, op, value);
            for (const arg of args)
            {
                for (const word of [0, 5, 6, 7, 8, 0x37, 0xffffffff])
                {
                    assign(0, arg, word);
                    assert.deepEqual(validation(rust), validation(js),
                        [op, value, arg, word].join('/'));
                }
                assign(0, arg, 1);
            }
        }
        assign(0, op, 4);
    }
    assign(7, 1, 17);
    assert.deepEqual(validation(rust), [0, 1]);
    for (let i=1; i<7; i++) assign(i, 1, 4);
    assert.deepEqual(validation(rust), [0x88760819, 99]);
});

test('direct ValidateDevice checks eight filters, shader bypass and state block', t=>{
    const { js, rust } = fixture(t);
    for (const slot of [0, 1, 7, 8, 15, 257])
    {
        for (const kind of [5, 6, 7])
        {
            for (const value of [0, 1, 2, 3, 4, 5, 0xffffffff, 1])
            {
                for (const d of [js, rust]) assert.equal(d.SetSamplerState(slot, kind, value), 0);
                assert.deepEqual(validation(rust), validation(js), [slot, kind, value].join('/'));
            }
        }
    }
    for (const d of [js, rust])
    {
        const /** @type {any} */ block = {}, /** @type {any} */ shader = {};
        assert.equal(d.CreateStateBlock(1, block), 0);
        assert.equal(d.SetSamplerState(7, 6, 0), 0);
        assert.deepEqual(validation(d), [0x88760822, 99]);
        assert.equal(
            d.CreatePixelShader([0xffff0200, 0x02000001, 0x800f0800, 0xa0e40000, 0xffff], shader),
            0);
        assert.equal(d.SetPixelShader(shader.shader), 0);
        assert.deepEqual(validation(d), [0, 1]);
        assert.equal(d.SetPixelShader(null), 0);
        assert.deepEqual(validation(d), [0x88760822, 99]);
        assert.equal(block.block.Apply(), 0);
        assert.deepEqual(validation(d), [0, 1]);
    }
});

test('ValidateDevice uses the last batched setter and preserves the pass count on failure', t=>{
    const { rust } = fixture(t);
    const packet = Uint32Array.of(commandSlot('SetSamplerState'), 20, 0, 5, 0,
        commandSlot('SetTextureStageState'), 20, 0, 1, 17);
    assert.equal(rust.commands(new Uint8Array(packet.buffer), []), 2);
    assert.deepEqual(validation(rust), [0x88760819, 99]);
    assert.equal(rust.SetTextureStageState(0, 1, 4), 0);
    assert.deepEqual(validation(rust), [0x88760822, 99]);
    assert.equal(rust.SetSamplerState(0, 5, 1), 0);
    assert.deepEqual(validation(rust), [0, 1]);
});
