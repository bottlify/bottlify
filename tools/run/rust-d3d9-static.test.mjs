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

/** @param {import('node:test').TestContext} t @param {number} flags */
function fixture(t, flags){
    const { services, gpuDevice } = setup();
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
            /** @type {any} */ settings)=>createProbeSync(device, wasm, w, h, settings), ()=>{});
    t.after(factory.closeAll);
    /** @type {any} */
    const out = {};
    assert.equal(
        factory.make({ ...services, gpuDevice }).CreateDevice({ ...PARAMETERS }, out, flags), 0);
    return out.device;
}
/** @param {...number} words */
const bytes = (...words)=>new Uint8Array(Uint32Array.from(words).buffer);
const high = (index = 256)=>Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000,
    0x05000051, 0xa00f0000+index, ...Array(4).fill(0x3f800000),
    0x02000001, 0xd00f0000, 0xa0e40000+index, 0x02000001, 0xc00f0000, 0x90e40000, 0xffff);
const quad = new Uint8Array(64);
/** @param {import('node:test').TestContext} t @param {number} flags */
function prepared(t, flags){
    const d = fixture(t, flags);
    /** @type {any} */
    const shader = {};
    assert.equal(d.CreateVertexShader(high(), shader), 0);
    assert.equal(d.SetRenderState(137, 0), 0);
    assert.equal(d.SetFVF(0x42), 0);
    assert.equal(d.SetVertexShader(shader.shader), 0);
    return { d, shader: shader.shader, draw: ()=>d.DrawPrimitiveUP(5, 2, quad, 16) };
}
test('hardware keeps the c255 boundary and mixed validation protects malformed programs', t=>{
    const d = fixture(t, 0x40);
    assert.equal(d.CreateVertexShader(high(255), {}), 0);
    assert.equal(d.CreateVertexShader(high(), {}), D3DERR_INVALIDCALL);
    const m = fixture(t, 0x80);
    assert.equal(m.CreateVertexShader(high(2047), {}), 0);
    assert.equal(m.CreateVertexShader(high().slice(0, -1), {}), D3DERR_INVALIDCALL);
    assert.equal(m.CreatePixelShader(high(), {}), D3DERR_INVALIDCALL);
    const bad = high();
    bad[5] = 0xf00f0010;
    assert.equal(m.CreateVertexShader(bad, {}), D3DERR_INVALIDCALL);
});
test('mixed HW refusal retains the VS object for software draws and follows rebinds', t=>{
    const { d, shader, draw } = prepared(t, 0x80);
    assert.equal(draw(), D3DERR_INVALIDCALL);
    /** @type {any} */
    const out = {};
    assert.equal(d.GetVertexShader(out), 0);
    assert.equal(out.shader, shader);
    out.shader.release();
    assert.equal(draw(), 0);
    assert.equal(d.SetSoftwareVertexProcessing(true), 0);
    assert.equal(draw(), 0);
    assert.equal(d.SetSoftwareVertexProcessing(false), 0);
    assert.equal(draw(), D3DERR_INVALIDCALL);
    assert.equal(d.SetVertexShader(null), 0);
    assert.equal(draw(), 0);
    assert.equal(d.SetVertexShader(shader), 0);
    assert.equal(draw(), D3DERR_INVALIDCALL);
    assert.equal(d.diagnostics().rustD3D9.mixedRefusals, 3);
});
test('pure software executes a static high DEF immediately', t=>{
    const { d, draw } = prepared(t, 0x20);
    assert.equal(draw(), 0);
    assert.equal(d.diagnostics().rustD3D9.programmable, 1);
});
test('mixed packet rollback and fixed retry preserve the following programmable draw', t=>{
    const { d, draw } = prepared(t, 0x80);
    const up = [commandSlot('DrawPrimitiveUP'), 88, 5, 2, 1, 16, ...Array(16).fill(0)];
    assert.throws(()=>d.commands(bytes(...up, 0xffffffff, 8), []));
    assert.equal(d.diagnostics().rustD3D9.draws, 0);
    assert.equal(
        d.commands(bytes(...up, ...up, commandSlot('SetSoftwareVertexProcessing'), 12, 1, ...up),
            []), 4);
    assert.equal(d.GetSoftwareVertexProcessing(), true);
    assert.equal(d.diagnostics().rustD3D9.draws, 2);
    assert.equal(d.diagnostics().rustD3D9.programmable, 1);
    assert.equal(draw(), 0);
});
