/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machine, PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { D3DFMT, D3DERR_INVALIDCALL } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import '../../modules/core/src/layers/graphics/webgpu/internal/gpu-flags.fixture.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(){
    const { gpu, services } = machine({});
    return { services, gpuDevice: { ...gpu.device, queue: gpu.queue } };
}

/** @param {import('node:test').TestContext} t */
function fixture(t){
    const { services, gpuDevice } = setup();
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h, /** @type {any} */ settings)=>createProbeSync(device, wasm, w, h, settings), ()=>{});
    t.after(factory.closeAll);
    /** @type {any} */
    const out = {};
    assert.equal(factory.make({ ...services, gpuDevice }).CreateDevice({ ...PARAMETERS }, out), 0);
    return out.device;
}
/** @param {...number} words */
const bytes = (...words)=>new Uint8Array(Uint32Array.from(words).buffer);
const set = commandSlot('SetRenderState');
const apply = commandSlot('StateBlock.Apply');
const capture = commandSlot('StateBlock.Capture');
/** @param {any} d @param {number} key */
const read = (d, key)=>{
    /** @type {any} */
    const out = {};
    assert.equal(d.GetRenderState(key, out), 0);
    return out.value;
};

test('recorded state block holds only its named values and preserves ordering', t=>{
    const d = fixture(t);
    /** @type {any} */
    const out = {};
    assert.equal(d.EndStateBlock(out), D3DERR_INVALIDCALL);
    assert.equal(d.SetRenderState(137, 1), 0);
    assert.equal(d.BeginStateBlock(), 0);
    assert.equal(d.BeginStateBlock(), D3DERR_INVALIDCALL);
    assert.equal(d.commands(bytes(set, 16, 137, 0), []), 1);
    assert.equal(d.SetSamplerState(0, 1, 3), 0);
    assert.equal(d.EndStateBlock(out), 0);
    const { block } = out;
    assert.equal(read(d, 137), 1);
    assert.equal(d.commands(bytes(set, 16, 22, 3, apply, 12, 1, set, 16, 7, 1), [block]), 3);
    assert.equal(read(d, 137), 0);
    assert.equal(read(d, 22), 3);
    assert.equal(read(d, 7), 1);
    /** @type {any} */
    const value = {};
    assert.equal(d.GetSamplerState(0, 1, value), 0);
    assert.equal(value.value, 3);
    assert.equal(d.commands(bytes(set, 16, 137, 1, capture, 12, 1,
        set, 16, 137, 0, apply, 12, 1), [block, block]), 4);
    assert.equal(read(d, 137), 1);
    assert.equal(d.BeginStateBlock(), 0);
    assert.equal(block.Capture(), D3DERR_INVALIDCALL);
    assert.equal(block.Apply(), D3DERR_INVALIDCALL);
    assert.equal(d.EndStateBlock(out), 0);
    assert.equal(out.block.Apply(), 0);
});

test('typed state captures current Rust registers and restores COM resource references', t=>{
    const d = fixture(t);
    const /** @type {any} */ out = {}, /** @type {any} */ old = {};
    assert.equal(d.CreateTexture(8, 8, 1, 0, D3DFMT.A8R8G8B8, 0, old), 0);
    assert.equal(d.SetTexture(0, old.texture), 0);
    assert.equal(d.SetRenderState(137, 0), 0);
    const data = Int32Array.of(7, -1, 21, -98);
    assert.equal(d.SetVertexShaderConstantI(1, data, 1), 0);
    const matrix = Float32Array.from({ length: 16 }, (_, i)=>i);
    assert.equal(d.SetTransform(256, matrix), 0);
    assert.equal(d.CreateStateBlock(1, out), 0);
    const { block } = out;
    assert.equal(d.SetTexture(0, null), 0);
    assert.equal(d.SetRenderState(137, 1), 0);
    assert.equal(d.SetVertexShaderConstantI(1, new Int32Array(4), 1), 0);
    assert.equal(d.SetTransform(256, new Float32Array(16)), 0);
    assert.equal(block.Apply(), 0);
    assert.equal(read(d, 137), 0);
    assert.equal(d.GetTexture(0, out), 0);
    assert.equal(out.texture, old.texture);
    assert.equal(d.GetVertexShaderConstantI(1, 1, out), 0);
    assert.deepEqual(out.values, data);
    assert.equal(d.GetTransform(256, out), 0);
    assert.deepEqual(out.matrix, matrix);
});

test('a scene in a recorded batch still reaches the Rust command stream', t=>{
    const d = fixture(t);
    /** @type {any} */
    const out = {};
    assert.equal(d.BeginStateBlock(), 0);
    const commands = bytes(commandSlot('BeginScene'), 8, set, 16, 137, 0,
        commandSlot('Clear'), 32, 0, 0, 1, 0, 0, 0, commandSlot('EndScene'), 8);
    assert.equal(d.commands(commands, []), 4);
    assert.equal(d.EndStateBlock(out), 0);
    assert.equal(d.diagnostics().rustD3D9.records, 3);
    assert.equal(read(d, 137), 1);
    assert.equal(out.block.Apply(), 0);
    assert.equal(read(d, 137), 0);
});

test('a backbuffer obtained from an additional swap chain resolves to a render target', t=>{
    const d = fixture(t);
    const /** @type {any} */ out = {}, /** @type {any} */ back = {};
    assert.equal(d.CreateAdditionalSwapChain({ ...PARAMETERS, windowed: true }, out), 0);
    assert.equal(out.swapChain.GetBackBuffer(0, 0, back), 0);
    assert.equal(d.SetRenderTarget(0, back.surface), 0);
    assert.equal(d.GetRenderTarget(0, out), 0);
    assert.equal(out.surface, back.surface);
    out.surface.release();
    back.surface.release();
    out.swapChain.release();
});

test('additional chains present their own images once and respect hidden windows', async t=>{
    const { services, gpuDevice } = setup();
    /** @type {any[]} */
    const shown = [];
    /** @type {any[]} */
    const submitted = [];
    const backend = {
        surfaceOver: (/** @type {any} */ texture)=>({ texture }),
        beginFrame: ()=>({ present: (/** @type {any} */ s)=>shown.push(s.texture), end(){} }),
    };
    const frames = { recorded: ()=>shown.length, submitted: (/** @type {any} */ n)=>submitted.push(n),
        held: ()=>Promise.resolve() };
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h, /** @type {any} */ settings)=>createProbeSync(device, wasm, w, h, settings), ()=>{});
    t.after(factory.closeAll);
    /** @type {any} */
    const out = {};
    assert.equal(factory.make({ ...services, backend, frames, gpuDevice })
        .CreateDevice({ ...PARAMETERS }, out), 0);
    const d = out.device;
    /** @param {any} width */
    const chain = width=>{
        /** @type {any} */
        const made = {};
        assert.equal(d.CreateAdditionalSwapChain({ ...PARAMETERS,
            backBufferWidth: width, windowed: true }, made), 0);
        return made.swapChain;
    };
    const a = chain(16), b = chain(32);
    assert.equal(await a.Present(false), 0);
    assert.equal(shown.length, 0);
    assert.equal(await a.Present(), 0);
    assert.equal(await d.Present(), 0);
    assert.equal(await b.Present(), 0);
    assert.equal(await a.Present(), 0);
    assert.deepEqual(submitted, [0, 1, 2, 3]);
    assert.equal(new Set(shown).size, 3);
    assert.equal(shown[0], shown[3]);
    assert.equal(d.diagnostics().rustD3D9.presents, 5);
    a.release();
    b.release();
});
