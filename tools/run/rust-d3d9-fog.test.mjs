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
import '../../modules/core/src/layers/graphics/webgpu/internal/gpu-flags.fixture.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(){
    const { gpu, services } = machine({});
    return { calls: gpu.calls, services, gpuDevice: { ...gpu.device, queue: gpu.queue } };
}

/** @param {string} name @param {...any} words */
const record = (name, ...words)=>[commandSlot(name), 8 + 4*words.length, ...words];
/** @param {any} x */
const value = x=>new Uint32Array(Float32Array.of(x).buffer)[0];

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


/** @param {number} key @param {number} bits */
const rs = (key, bits)=>record('SetRenderState', key, bits);
const fog = [rs(28, 1), rs(34, 0xff00ff00), rs(36, value(0.1)), rs(37, value(0.9)),
    rs(38, value(1))];
/** @param {any} id */
const vs = id=>record('SetVertexShader', id);
/** @param {any} id */
const ps = id=>record('SetPixelShader', id);
/** @param {any} bits */
const fvf = bits=>record('SetFVF', bits);
const draw = record('DrawPrimitiveUP', 5, 2, 1, 16, ...[-1, 1].flatMap(x=>
    [-1, 1].flatMap(y=>[value(x), value(y), value(0.5), 0xffff0000])));
const draw4 = record('DrawPrimitiveUP', 5, 2, 1, 24, ...[-1, 1].flatMap(x=>
    [-1, 1].flatMap(y=>[value(x), value(y), value(0.5), value(0.9), 0xff0000ff, 0x40000000])));
/** @param {any} w */
const projection = w=>record('SetTransform', 3, 1,
    ...[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, w].map(value));
const vsStart = [0xfffe0101, 31, 0x80000000, 0x900f0000, 31, 0x8000000a, 0x900f0001];
const move = [1, 0xc00f0000, 0x90e40000, 1, 0xd00f0000, 0x90e40001];
const fogDef = [81, 0xa00f0000, 0xbfa00000, 0, 0xbf666666, 0];
const fogCalc = [2, 0x800f0000, 0x90aa0000, 0xa0aa0000, 5, 0xc00f0001, 0x80000000, 0xa0000000];
/** @param {any} p */
function shaders(p){
    p.createVertexShader(1, Uint32Array.of(...vsStart, ...move, 65535));
    p.createVertexShader(2, Uint32Array.of(...vsStart, ...fogDef, ...move, ...fogCalc, 65535));
    const sm2 = [...vsStart, ...fogDef, ...move, ...fogCalc, 65535];
    sm2[0] = 0xfffe0200;
    for (const [at, n] of [[1, 2], [4, 2], [7, 5], [13, 2], [16, 2], [19, 3], [23, 3]])
    {
        sm2[at] |= n << 24;
    }
    p.createVertexShader(3, Uint32Array.from(sm2));
    p.createPixelShader(11, Uint32Array.of(0xffff0101, 1, 0x800f0000, 0x90e40000, 65535));
    p.createPixelShader(12, Uint32Array.of(0xffff0200, 0x0200001f, 0x80000000, 0x900f0000,
        0x02000001, 0x800f0800, 0x90e40000, 65535));
}
/** @param {any} stage */
const code = stage=>stage.module.descriptor.code;
/** @param {any} calls @param {number} index */
const bank =
    (calls, index)=>
        calls.filter((/** @type {any} */ c)=>c.op === 'setBindGroup' && c.index === index)
            .map((/** @type {any} */ c)=>new Float32Array(c.resolved[0].range.buffer));

test('Wine fog_with_shader_test links fixed, VS 1.1/2.0 and PS 1.1/2.0 paths', t=>{
    const { p, descriptors, batch, calls } = fixture(t);
    shaders(p);
    for (const [v, f] of [[0, 11], [1, 0], [1, 11], [2, 0], [2, 11], [2, 12],
        [3, 0], [3, 11], [3, 12]])
    {
        calls.length = 0;
        batch(...fog, fvf(0x42), vs(v), ps(f), rs(140, 3), rs(35, 3), draw);
        const { vertex, fragment } = calls.find(c=>c.op === 'setPipeline').pipeline.descriptor;
        if (!v)
        {
            assert.equal(vertex.entryPoint, 'fixedForPixel');
            assert.ok(code(vertex).includes('vec4f(v.amount)'));
        }
        else
        {
            assert.ok(code(vertex).includes(v === 1
                ? 'result.o31_10=vec4f(0.0,o4_0.z*o4_0.w'
                : 'result.o4_1=vec4f(o4_1.x,o4_0.z*o4_0.w'));
        }
        if (f)
        {
            const wgsl = code(fragment);
            assert.ok(wgsl.includes('@location(10) fog:vec4f'));
            assert.ok(wgsl.includes('result.o8_0=legacyFog('));
            assert.ok(
                wgsl.indexOf('result.o8_0=legacyFog(') < wgsl.indexOf('result.o8_0=encodeOutput('));
        }
        else
        {
            assert.equal(fragment.entryPoint, 'diffuseFog');
        }
        const [u] = bank(calls, 1);
        assert.deepEqual([...u.slice(4, 12)],
            [Math.fround(0.1), Math.fround(0.9), 1, 7, 0, 1, 0, 1]);
    }
    assert.equal(p.stats.draws, 9);
    assert.ok(descriptors.length >= 5);
});

test('Wine test_fog selects oFog, specular alpha, and POSITIONT despite a bound VS', t=>{
    const { p, descriptors, batch } = fixture(t);
    const head = [0xfffe0101, 81, 0xa00f0000, value(0.2), 0, 0, value(0.04),
        ...vsStart.slice(1), ...move, 1, 0xd00f0001, 0xa0ff0000];
    p.createVertexShader(1, Uint32Array.of(...head, 65535));
    p.createVertexShader(2, Uint32Array.of(...head, 1, 0xc00f0001, 0xa0000000, 65535));
    batch(...fog, rs(35, 0), fvf(0x40c2), vs(1), draw4, vs(2), draw4, fvf(0xc4), draw4);
    const [specular, explicit, screen] = descriptors.map(d=>code(d.vertex));
    assert.ok(specular.includes('result.o31_10=vec4f(o5_1.a,o4_0.z*o4_0.w'));
    assert.ok(explicit.includes('result.o4_1=vec4f(o4_1.x,o4_0.z*o4_0.w'));
    assert.ok(screen.includes('o31_10=vec4f(o31_1.a,v0.z*clipW'));
    assert.ok(!screen.includes('o4_1.x'));
    assert.equal(
        descriptors[2].vertex.buffers[0].attributes.find(
            (/** @type {any} */ a)=>a.shaderLocation === 2).offset, 20);
});

test('fog mode, curve, tint and projection invalidate constants without extra pipelines', t=>{
    const { p, calls, batch } = fixture(t);
    shaders(p);
    batch(fvf(0x42), vs(2), ps(11), draw, ...fog, rs(35, 0), draw, rs(35, 3), draw,
        projection(1.01), draw, rs(35, 1), rs(38, value(0.5)), draw,
        rs(35, 2), rs(34, 0xffff00ff), rs(36, value(3)), rs(37, value(10)), draw,
        projection(1), draw, rs(28, 0), draw);
    const stages = calls.filter(c=>c.op === 'setPipeline').map(c=>c.pipeline);
    assert.equal(stages.length, 3);
    assert.equal(stages[0], stages[2]);
    assert.doesNotMatch(code(stages[0].descriptor.fragment), /legacyFog/);
    const rows = bank(calls, 1);
    assert.deepEqual(rows.slice(1, 7).map((/** @type {any} */ row)=>row[7]), [4, 7, 3, 1, 2, 6]);
    assert.deepEqual([...rows[5].slice(4, 12)], [3, 10, 0.5, 2, 1, 0, 1, 1]);
    assert.equal(p.stats.pipelineCreates, 2);
    assert.equal(p.stats.draws, 8);
});

test('PS 3.0 keeps explicit shader outputs independent of automatic fog', t=>{
    const { p, descriptors, batch } = fixture(t);
    p.createPixelShader(14, Uint32Array.of(0xffff0300, 0x0200001f, 0x8000000a, 0x900f0000,
        0x02000001, 0x800f0800, 0x90e40000, 65535));
    batch(fvf(0x42), ps(14), draw, ...fog, draw);
    assert.equal(descriptors.length, 1);
    assert.doesNotMatch(code(descriptors[0].fragment), /legacyFog/);
});
