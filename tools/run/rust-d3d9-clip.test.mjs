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
import '../../modules/core/src/layers/graphics/webgpu/internal/gpu-flags.fixture.js';
import { D3DRS } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { record, word } from './d3d9-scenes.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(){
    const { gpu, services } = machine({});
    return { calls: gpu.calls, services, gpuDevice: { ...gpu.device, queue: gpu.queue } };
}

/** @param {import('node:test').TestContext} t */
function fixture(t){
    const { gpuDevice, services, calls } = setup();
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
    /** @param {...any} cmds */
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


/** @param {string} key @param {number} value */
const state = (key, value)=>record('SetRenderState', /** @type {any} */ (D3DRS)[key], value);
/** @param {any} bits */
const mask = bits=>state('CLIPPLANEENABLE', bits);
/** @param {number} n @param {any} values */
const plane = (n, values)=>record('SetClipPlane', n, 1, ...values.map(word));
const quad = record('DrawPrimitiveUP', 5, 2, 1, 16, ...[-1, 1].flatMap(x=>
    [-1, 1].flatMap(y=>[word(x), word(y), 0, 0xff002b7f])));
const world = record('SetTransform', 256, 1,
    ...[1, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, 0, 0.125, 0, 1].map(word));
/** @param {any} stage */
const code = stage=>stage.module.descriptor.code.replaceAll(/\/\*.*?\*\//gs, '');
/** @param {any} calls */
const banks = calls=>calls.filter((/** @type {any} */ c)=>c.op === 'setBindGroup' && c.index === 0)
    .map((/** @type {any} */ c)=>new Float32Array(c.resolved[0].range.buffer));
/** @param {any} bank @param {number} offset */
const planes = (bank, offset)=>Array.from(bank.slice(offset, offset+24));

test('fixed planes use World, mask high bits and refresh without relinking', t=>{
    const { batch, calls, descriptors } = fixture(t);
    batch(record('SetFVF', 0x42), plane(0, [0, 1, 0, 0.25]), plane(5, [1, 0, 0, -0.5]),
        mask(64), quad, mask(33), world, quad, plane(0, [0, -1, 0, -1]), quad,
        mask(1), quad, state('CLIPPING', 0), quad);
    assert.equal(descriptors.length, 2);
    assert.doesNotMatch(code(descriptors[0].vertex), /clip0/);
    assert.match(code(descriptors[1].vertex), /clipLast\(vertexPos, g.planes\)/);
    assert.match(code(descriptors[1].fragment), /clipFragment\(input.clip0, input.clip1\)/);
    const rows = banks(calls);
    assert.equal(rows.length, 5);
    const at = 128 + 8*4 + 8*16;
    assert.deepEqual(planes(rows[1], at), [0, 2, 0, 0.375, ...Array(16).fill(0), 1, 0, 0, -0.5]);
    assert.deepEqual(planes(rows[2], at), [0, -2, 0, -1.125, ...Array(16).fill(0), 1, 0, 0, -0.5]);
    assert.deepEqual(planes(rows[3], at), [0, -2, 0, -1.125, ...Array(20).fill(0)]);
});

test('VS clips the unshifted homogeneous position and leaves the point register intact', t=>{
    const { p, batch, calls, descriptors } = fixture(t);
    p.createVertexShader(1, Uint32Array.of(0xfffe0200,
        0x0200001f, 0x80000000, 0x900f0000, 0x0200001f, 0x8000000a, 0x900f0001,
        0x02000001, 0xc00f0000, 0x90e40000, 0x02000001, 0xd00f0000, 0x90e40001, 65535));
    p.createPixelShader(2, Uint32Array.of(0xffff0200, 0x0200001f, 0x80000000, 0x900f0000,
        0x02000001, 0x800f0800, 0x90e40000, 65535));
    batch(record('SetFVF', 0x42), record('SetVertexShader', 1), record('SetPixelShader', 2),
        world, state('POINTSIZE', word(7)), plane(0, [0, 1, 0, 0.25]), quad, mask(1), quad,
        plane(0, [0, 1, 0, 0.5]), quad, mask(0), quad);
    assert.equal(descriptors.length, 2);
    assert.match(code(descriptors[1].vertex), /vertexPos = o4_0;.*result.pos=/s);
    assert.match(code(descriptors[1].fragment), /clipFragment\(arg.clip0, arg.clip1\)/);
    assert.doesNotMatch(code(descriptors[0].fragment), /clip0/);
    const rows = banks(calls);
    assert.equal(rows.length, 4);
    assert.equal(rows[1][4], 7);
    assert.deepEqual(planes(rows[1], 8), [0, 1, 0, 0.25, ...Array(20).fill(0)]);
    assert.deepEqual(planes(rows[2], 8), [0, 1, 0, 0.5, ...Array(20).fill(0)]);
});

test('pretransformed XYZRHW suppresses user planes and restores them on XYZ', t=>{
    const { batch, descriptors } = fixture(t);
    const screen = record('DrawPrimitiveUP', 5, 2, 1, 20, ...[0, 16].flatMap(x=>
        [0, 16].flatMap(y=>[word(x), word(y), 0, word(1), 0xff002b7f])));
    batch(mask(1), plane(0, [1, 0, 0, -1]), record('SetFVF', 0x44), screen,
        record('SetFVF', 0x42), quad, record('SetFVF', 0x44), screen);
    assert.equal(descriptors.length, 2);
    assert.doesNotMatch(code(descriptors[0].vertex), /clip0/);
    assert.match(code(descriptors[1].vertex), /@location\(12\) clip0/);
});

