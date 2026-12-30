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
import { D3DERR_INVALIDCALL } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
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
const view = { X: 4, Y: 2, Width: 12, Height: 10, MinZ: -1, MaxZ: 7.5 };
const rect = { left: 0xfffffffd, top: 0xfffffffb, right: 12, bottom: 11 };
const flags = 0x80000002;
/** @param {any} d */
function read(d){
    const out = {};
    assert.equal(d.GetViewport(out), 0);
    assert.equal(d.GetScissorRect(out), 0);
    assert.equal(d.GetStreamSourceFreq(1, out), 0);
    return out;
}
const expected = { viewport: view, depthWords: [0xbf800000, 0x40f00000], rect, frequency: flags };

test('batched setters and direct COM getters share unclipped viewport, scissor and stream', t=>{
    const d = fixture(t);
    const packet = bytes(commandSlot('SetViewport'), 36, 1, 4, 2, 12, 10, ...expected.depthWords,
        commandSlot('SetScissorRect'), 28, 1, -3, -5, 12, 11,
        commandSlot('SetStreamSourceFreq'), 16, 1, flags);
    assert.equal(d.commands(packet, []), 3);
    assert.deepEqual(read(d), expected);
    /** @type {any} */
    const typed = {};
    assert.equal(d.CreateStateBlock(1, typed), 0);
    assert.equal(d.SetStreamSourceFreq(1, 1), 0);
    assert.equal(d.SetScissorRect({ left: 2, right: 1, top: 3, bottom: 3 }), 0);
    assert.equal(d.SetViewport({ X: 0, Y: 0, Width: 4, Height: 4 }), 0);
    assert.equal(typed.block.Apply(), 0);
    assert.deepEqual(read(d), expected);
});

test('direct viewport and scissor setters defer during BeginStateBlock', t=>{
    const d = fixture(t);
    const before = read(d), /** @type {any} */ out = {};
    assert.equal(d.BeginStateBlock(), 0);
    assert.equal(d.SetViewport(view), 0);
    assert.equal(d.SetScissorRect(rect), 0);
    assert.equal(d.SetStreamSourceFreq(1, flags), 0);
    assert.equal(d.EndStateBlock(out), 0);
    assert.deepEqual(read(d), before);
    assert.equal(out.block.Apply(), 0);
    assert.deepEqual(read(d), expected);
    assert.equal(d.SetViewport({ ...view, X: 0, MaxZ: 0.75 }), 0);
    assert.equal(/** @type {any} */ (read(d)).viewport.MaxZ, 0.75);
    assert.equal(out.block.Capture(), 0);
    assert.equal(d.SetViewport(view), 0);
    assert.equal(out.block.Apply(), 0);
    assert.equal(/** @type {any} */ (read(d)).viewport.MaxZ, 0.75);
});

test('direct invalid values leave accepted state intact', t=>{
    const d = fixture(t);
    const before = read(d);
    assert.equal(d.SetViewport(null), D3DERR_INVALIDCALL);
    assert.equal(d.SetViewport({ ...view, X: -1 }), D3DERR_INVALIDCALL);
    assert.equal(d.SetViewport({ ...view, Width: 0 }), D3DERR_INVALIDCALL);
    assert.equal(d.SetScissorRect(null), D3DERR_INVALIDCALL);
    assert.equal(d.SetStreamSourceFreq(0, 0), D3DERR_INVALIDCALL);
    assert.equal(d.SetStreamSourceFreq(0, flags), D3DERR_INVALIDCALL);
    assert.equal(d.GetStreamSourceFreq(16, {}), D3DERR_INVALIDCALL);
    assert.deepEqual(read(d), before);
});
