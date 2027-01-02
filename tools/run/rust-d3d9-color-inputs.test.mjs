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

const points = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
test('fixed COLOR inputs swizzle D3DCOLOR only, including identical UNORM8 formats', t=>{
    const { p, descriptors, batch } = fixture(t);
    for (const [kind, native, color] of /** @type {any[][]} */ ([
        [4, 'unorm8x4', [0xff112233]], [8, 'unorm8x4', [0xff332211]],
        [12, 'unorm16x4', [0x22221111, 0xffff3333]],
        [3, 'float32x4', [value(1), value(0), value(0), value(1)]],
    ]))
    {
        const id = 100+kind;
        p.createVertexDeclaration(id,
            new Uint8Array(
                Uint32Array.of(0, 2, 12 << 16, 0xa0000 | /** @type {any} */ (kind)).buffer));
        const data = points.flatMap(([x, y])=>[value(x), value(y), 0, ...color]);
        batch(record('SetVertexDeclaration', id),
            record('DrawPrimitiveUP', 5, 2, 1, data.length, ...data));
        const { vertex } = descriptors.at(-1);
        assert.equal(vertex.constants.rgbaDiffuse, kind !== 4);
        assert.equal(vertex.buffers[0].attributes[1].format, native);
    }
    assert.equal(descriptors.length, 4);
});

const quad = points.flatMap(([x, y])=>[value(x), value(y), 0, 0xffff0000, 0xff00ff00]);
const up = record('DrawPrimitiveUP', 5, 2, 1, 20, ...quad);
/** @param {any} words */
const decl = words=>new Uint8Array(Uint32Array.of(0, 2, ...words, 255, 17).buffer);
/** @param {number} key @param {number} bits */
const rs = (key, bits)=>record('SetRenderState', key, bits);

test('Wine test_color_vertex distinguishes missing streams from absent FVF colors', t=>{
    const { p, calls } = fixture(t);
    /** @param {...any} cmds */
    const send = (...cmds)=>{
        const data = Uint32Array.from(cmds.flat());
        p.input.set(new Uint8Array(data.buffer));
        assert.equal(p.replay(data.byteLength), cmds.length);
        p.flush();
    };
    p.createVertexDeclaration(11, decl([12 << 16, 0x10a0004, 1, 0xa0004]));
    p.createVertexDeclaration(12, decl([12 << 16, 0xa0004, 2, 0x10a0004]));
    p.createVertexDeclaration(13, decl([1, 0xa0004, 2, 0x10a0004]));
    const material = Array(17).fill(0);
    material[6] = value(0.5);
    material[14] = value(0.25);
    send(rs(137, 1), rs(139, 0xffffffff), record('SetMaterial', 1, ...material));
    // FVF or declaration id, ambient and emissive selectors, expected RGB.
    const cases = [
        [194, 1, 2, 0xc0], [194, 1, 2, 0xffff00], [194, 0, 2, 0xff80],
        [194, 1, 0, 0xff0040], [194, 1, 1, 0xff0000], [194, 2, 2, 0xff00],
        [130, 1, 2, 0xff0080], [130, 1, 0, 0xc0], [130, 0, 2, 0xff0080],
        [66, 1, 2, 0xff0040], [66, 1, 0, 0xff0040], [66, 2, 0, 0xc0], [2, 1, 2, 0xc0],
        [11, 1, 2, 0xff0000], [11, 1, 0, 0x40], [11, 0, 2, 0xff0080],
        [12, 1, 2, 0xff0000], [12, 1, 0, 0xff0040], [12, 0, 2, 0x80], [13, 1, 2, 0],
    ];
    for (const [i, [id, ambient, emissive, expected]] of cases.entries())
    {
        const custom = id >= 11 && id <= 13;
        send(rs(141, Number(i !== 0)), rs(147, ambient), rs(148, emissive),
            record(custom ? 'SetVertexDeclaration' : 'SetFVF', id));
        calls.length = 0;
        send(record('Clear', 0, 0, 1, 0x77777777, 0, 0), record('BeginScene'), up,
            record('EndScene'));
        // Inspect actual WebGPU input bytes and material selectors after submission.
        const { buffers } = calls.find(c=>c.op === 'setPipeline').pipeline.descriptor.vertex;
        const { range } = calls.find(c=>c.op === 'setBindGroup' && !c.index).resolved[0];
        const flags = new Uint32Array(range.buffer)[23];
        const fixed = new Float32Array(range.buffer);
        /** @type {any[]} */
        const colors = [];
        for (const [slot, layout] of buffers.entries())
        {
            const { buffer, offset } = calls.find(c=>c.op === 'setVertexBuffer' && c.slot === slot);
            if (slot)
            {
                assert.equal(layout.arrayStride, 0);
                assert.equal(offset, 0);
                assert.deepEqual([...buffer.bytes], [0, 0, 0, 0]);
            }
            for (const attr of layout.attributes)
            {
                const channel = attr.shaderLocation === 1 ? 1 : attr.shaderLocation === 3 ? 2 : 0;
                if (channel)
                {
                    const addr = offset + attr.offset;
                    colors[channel] = new DataView(buffer.bytes.buffer).getUint32(addr, true);
                }
            }
        }
        assert.equal(buffers.length, !custom ? 1 : id === 13 ? 3 : 2);
        // No lights are enabled. The only RGB terms are ambient and emissive.
        for (let lane = 0; lane < 3; lane++)
        {
            const shift = (2-lane)*8;
            /** @param {number} bit @param {number} base */
            const term = (bit, base)=>{
                const source = flags >>> bit & 3;
                return source ? (colors[source] >>> shift & 255) / 255 : fixed[base + lane];
            };
            const total = term(16, 28)*fixed[36 + lane] + term(18, 32);
            const rgb = Math.round(Math.min(total, 1)*255);
            assert.ok(Math.abs(rgb - (expected >>> shift & 255)) <= 1, 'case ' + i);
        }
    }
    assert.equal(p.stats.draws, cases.length);
});

test('UP reads zeros for a stream that has no buffer, and the buffer of one that has', t=>{
    const { p, batch, calls } = fixture(t);
    const indexed = record('DrawIndexedPrimitiveUP', 5, 0, 4, 2, 1, 101, 1, 20,
        0x10000, 0x30002, ...quad);
    for (const [i, words] of [[4 << 16 | 1, 0xa0004], [1, 0xa0003], [1, 0x50001],
        [1, 0x40000], [1, 0xa0004, 2, 0x30002], [2044 << 16 | 1, 0xa0004]].entries())
    {
        p.createVertexDeclaration(20+i, decl(words));
        for (const geometry of [up, indexed])
        {
            const start = calls.length;
            batch(record('SetVertexDeclaration', 20+i), geometry);
            const buffers = calls.slice(start).filter(c=>c.op === 'setVertexBuffer' && c.slot);
            assert.equal(buffers.length, words.length / 2);
            for (const call of buffers)
            {
                const wide = i !== 3 && (i !== 4 || call.slot === 2);
                assert.equal(call.offset, 0);
                assert.equal(call.buffer.bytes.length, wide ? 2048 : 4);
                assert.ok(call.buffer.bytes.every((/** @type {any} */ v)=>v === 0));
            }
        }
    }
    assert.equal(p.stats.draws, 12);
    p.createVertexDeclaration(30, decl([2044 << 16 | 1, 0x50001]));
    p.createVertexDeclaration(31, decl([1, 0xa0004]));
    p.createVertexBuffer(50, 16, 0, 0, 0);
    for (const geometry of [up, indexed])
    {
        batch(record('SetStreamSource', 1, 0, 0, 0));
        assert.throws(()=>batch(record('SetVertexDeclaration', 30), geometry), /D3D9 error -2/);
        const start = calls.length;
        batch(record('SetVertexDeclaration', 31), record('SetStreamSource', 1, 50, 0, 4), geometry);
        const second = calls.slice(start).find(c=>c.op === 'setVertexBuffer' && c.slot);
        assert.equal(second.buffer.bytes.length, 16);
    }
    assert.equal(p.stats.draws, 14);
});

/** @param {number} stream @param {number} id @param {number} stride */
const source = (stream, id, stride)=>record('SetStreamSource', stream, id, 0, stride);
const draw = record('DrawPrimitive', 5, 0, 2);

test('Wine test_default_diffuse covers all 27 fixed and programmable declarations', t=>{
    const { p, calls } = fixture(t);
    /** @param {...any} cmds */
    const send = (...cmds)=>{
        const data = Uint32Array.from(cmds.flat());
        p.input.set(new Uint8Array(data.buffer));
        assert.equal(p.replay(data.byteLength), cmds.length);
        p.flush();
    };
    const position = [0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000];
    const move = [0x02000001, 0xc00f0000, 0x90e40000];
    p.createVertexShader(41, Uint32Array.of(...position, 0x0200001f, 0x8000000a, 0x900f0001,
        ...move, 0x02000001, 0xd00f0000, 0x90e40001, 0xffff));
    p.createVertexShader(42, Uint32Array.of(...position, ...move, 0xffff));
    p.createPixelShader(43, Uint32Array.of(0xffff0200, 0x0200001f, 0x80000000, 0x900f0000,
        0x02000001, 0x800f0800, 0x90e40000, 0xffff));
    p.createVertexDeclaration(51, decl([12 << 16, 0xa0004]));
    p.createVertexDeclaration(52, decl([]));
    p.createVertexDeclaration(53, decl([1, 0xa0004]));
    p.createVertexBuffer(50, 64, 520, 0, 0);
    const data = Uint32Array.from(points.flatMap(([x, y])=>[value(x), value(y), value(0.1),
        0xff0000ff]));
    p.lock(50, 0, 0, 8192).set(new Uint8Array(data.buffer));
    p.unlock(50);
    send(rs(7, 0), rs(137, 0), source(0, 50, 16));
    for (const arg of [null, 1, 0])
    {
        /** @param {number} k @param {number} v */
        const stage = (k, v)=>record('SetTextureStageState', 0, k, v);
        send(record('SetPixelShader', arg === null ? 43 : 0),
            ...(arg === null ? [] : [stage(1, 2), stage(2, arg), stage(4, 2), stage(5, arg)]));
        for (const vs of [0, 41, 42])
        {
            for (const id of [51, 52, 53])
            {
                send(record('SetVertexShader', vs), record('SetVertexDeclaration', id));
                calls.length = 0;
                send(record('Clear', 0, 0, 1, 0xffff0000, 0, 0), record('BeginScene'), draw,
                    record('EndScene'));
                const { vertex } = calls.find(c=>c.op === 'setPipeline').pipeline.descriptor;
                const code = vertex.module.descriptor.code;
                const buffers = calls.filter(c=>c.op === 'setVertexBuffer');
                assert.equal(vertex.buffers[0].arrayStride, 16);
                assert.equal(buffers.length, id === 53 && vs !== 42 ? 2 : 1);
                if (vs === 42)
                {
                    // VS 2.0 without oD0 defaults to white for either fragment path.
                    assert.ok(code.includes('var o31_0:vec4f=vec4f(1.0)'));
                }
                else if (id === 51)
                {
                    const attr =
                        vertex.buffers[0].attributes.find(
                            (/** @type {any} */ a)=>a.shaderLocation === 1);
                    assert.equal(attr.offset, 12);
                    const { buffer, offset } = buffers[0];
                    assert.deepEqual([...buffer.bytes.slice(offset+12, offset+16)],
                        [255, 0, 0, 255]);
                }
                else if (id === 52)
                {
                    if (vs)
                    {
                        assert.ok(code.includes('let v1=vec4f(0.0,0.0,0.0,1.0)'));
                    }
                    else if (arg === null)
                    {
                        const { range } =
                            calls.find(c=>c.op === 'setBindGroup' && !c.index).resolved[0];
                        assert.equal(new Uint32Array(range.buffer)[80] & 64, 0);
                    }
                    else
                    {
                        assert.equal(vertex.entryPoint, 'plain');
                    }
                }
                else
                {
                    const extra = vertex.buffers[1];
                    assert.equal(extra.arrayStride, 0);
                    assert.equal(extra.attributes[0].shaderLocation, 1);
                    assert.deepEqual([...buffers[1].buffer.bytes], [0, 0, 0, 0]);
                }
            }
        }
    }
    assert.equal(p.stats.draws, 27);
});

test('unbinding a live color stream clears its slot and stride until explicitly rebound', t=>{
    const { p, calls, batch } = fixture(t);
    p.createVertexDeclaration(51, decl([1, 0xa0004]));
    p.createVertexBuffer(50, 64, 0, 0, 0);
    p.createVertexBuffer(52, 16, 0, 0, 0);
    p.lock(52).fill(255);
    p.unlock(52);
    batch(record('SetVertexDeclaration', 51), source(0, 50, 16),
        source(1, 52, 4), draw, source(1, 0, 0), draw, source(1, 52, 4), draw);
    const buffers = calls.filter(c=>c.op === 'setVertexBuffer' && c.slot === 1);
    assert.deepEqual(buffers.map(c=>c.buffer.bytes[0]), [255, 0, 255]);
    assert.equal(buffers[0].buffer, buffers[2].buffer);
    const layouts = calls.filter(c=>c.op === 'setPipeline');
    assert.deepEqual(layouts.map(c=>c.pipeline.descriptor.vertex.buffers[1].arrayStride),
        [4, 0, 4]);
    assert.equal(layouts[0].pipeline, layouts[2].pipeline);
});

test('missing position, coordinates, wide colors and short bound color streams stay invalid', t=>{
    const { p, batch } = fixture(t);
    p.createVertexBuffer(50, 64, 0, 0, 0);
    p.createVertexBuffer(52, 12, 0, 0, 0);
    for (const [i, words] of [[1, 0x50001], [1, 0xa0003], [4 << 16 | 1, 0xa0004],
        [1, 0xa0004, 1, 0x30002]].entries())
    {
        p.createVertexDeclaration(60+i, decl(words));
        assert.throws(()=>batch(record('SetVertexDeclaration', 60+i), source(0, 50, 16), draw),
            /D3D9 error -1/);
    }
    p.createVertexDeclaration(51, decl([1, 0xa0004]));
    const set = record('SetVertexDeclaration', 51);
    assert.throws(()=>batch(set, draw), /D3D9 error -1/);
    assert.throws(()=>batch(set, source(0, 50, 16), source(1, 52, 4), draw), /D3D9 error -1/);
    assert.equal(p.stats.draws, 0);
});

const pos4 = (type = 3)=>new Uint8Array(Uint32Array.of(0, type, 16 << 16, 0xa0004, 255, 17).buffer);
const xyzw = points.flatMap(([x, y])=>[value(x/2), value(y/2), value(0.5), value(0.5), 0xff0000ff]);
const draw4 = record('DrawPrimitiveUP', 5, 2, 1, 20, ...xyzw);

for (const explicit of [false, true])
{
    test('Wine test_ffp_w uses w=1 and retains the full position width for ' +
        (explicit ? 'POSITION FLOAT4' : 'D3DFVF_XYZW'), t=>{
        const { p, calls } = fixture(t);
        /** @param {...any} cmds */
        const send = (...cmds)=>{
            const data = Uint32Array.from(cmds.flat());
            p.input.set(new Uint8Array(data.buffer));
            assert.equal(p.replay(data.byteLength), cmds.length);
            p.flush();
        };
        p.createVertexDeclaration(61, pos4());
        send(rs(137, 0), explicit ? record('SetVertexDeclaration', 61) : record('SetFVF', 0x4042));
        for (const translation of [0, 1])
        {
            if (translation)
            {
                send(record('SetTransform', 256, 1,
                    ...[1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, translation, 0, 0, 1].map(value)));
            }
            calls.length = 0;
            send(record('BeginScene'), record('Clear', 0, 0, 3, 0xffff0000, value(1), 0),
                draw4, record('EndScene'));
            const { vertex } = calls.find(c=>c.op === 'setPipeline').pipeline.descriptor;
            assert.equal(vertex.entryPoint, 'model');
            assert.ok(vertex.module.descriptor.code.includes('g.wvp * vec4f(pos, 1.0)'));
            const { attributes, arrayStride } = vertex.buffers[0];
            assert.equal(arrayStride, 20);
            assert.deepEqual(attributes.map((/** @type {any} */ a)=>[a.offset, a.format]),
                [[0, 'float32x3'], [16, 'unorm8x4']]);
            const { buffer, offset } = calls.find(c=>c.op === 'setVertexBuffer');
            const data = new DataView(buffer.bytes.buffer, offset);
            assert.equal(data.getFloat32(12, true), 0.5);
            assert.equal(data.getUint32(16, true), 0xff0000ff);
            const { range } = calls.find(c=>c.op === 'setBindGroup').resolved[0];
            const m = new Float32Array(range.buffer);
            const x = data.getFloat32(0, true)*m[0] + m[12];
            // Project the left edge into Wine's 640-pixel viewport before the half-pixel bias.
            assert.equal((x+1)*320, translation ? 480 : 160);
        }
        assert.equal(p.stats.pipelineCreates, 1);
    });
}

test('equal strides keep XYZ, XYZW and XYZRHW layouts distinct in the pipeline cache', t=>{
    const { p, calls, batch } = fixture(t);
    const order = [0x42, 0x4042, 0x44, 0x42, 0x4042, 0x44];
    batch(...order.flatMap(fvf=>[record('SetFVF', fvf), draw4]));
    const layouts = calls.filter(c=>c.op === 'setPipeline').map(c=>c.pipeline.descriptor.vertex);
    const expected = [['model', 'float32x3', 12], ['model', 'float32x3', 16],
        ['screen', 'float32x4', 16]];
    assert.deepEqual(layouts.map(v=>[v.entryPoint, v.buffers[0].attributes[0].format,
        v.buffers[0].attributes[1].offset]), [...expected, ...expected]);
    assert.equal(p.stats.pipelineCreates, 3);
    assert.equal(p.stats.pipelineHits, 3);
});

test('XYZW preserves specular offsets, programmable w and pre-transformed POSITIONT', t=>{
    const { p, descriptors, batch } = fixture(t);
    p.createVertexDeclaration(61, pos4());
    p.createVertexDeclaration(62, pos4(0x90003));
    p.createVertexShader(63, Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000,
        0x02000001, 0xc00f0000, 0x90e40000, 0xffff));
    const withSpec = points.flatMap((_, i)=>[...xyzw.slice(i*5, i*5+5), 0xff00ff00]);
    batch(record('SetFVF', 0x40c2), record('DrawPrimitiveUP', 5, 2, 1, 24, ...withSpec),
        record('SetVertexDeclaration', 62), draw4, record('SetVertexDeclaration', 61), draw4,
        record('SetVertexShader', 63), draw4, record('SetFVF', 0x4042), draw4);
    const [fog, screen, fixed, programmable] = descriptors.map(d=>d.vertex);
    assert.deepEqual(fog.buffers[0].attributes.map((/** @type {any} */ a)=>a.offset), [0, 16, 20]);
    assert.equal(screen.entryPoint, 'screen');
    assert.equal(screen.buffers[0].attributes[0].format, 'float32x4');
    assert.equal(fixed.buffers[0].attributes[0].format, 'float32x3');
    assert.equal(programmable.buffers[0].attributes[0].format, 'float32x4');
    assert.ok(programmable.module.descriptor.code.includes('let v0=arg.v0;'));
    assert.equal(p.stats.draws, 5);
});

test('fixed XYZW keeps all sixteen position bytes in stride and range checks', t=>{
    const { p, batch } = fixture(t);
    p.createVertexDeclaration(61, new Uint8Array(Uint32Array.of(0, 3, 255, 17).buffer));
    p.createVertexBuffer(62, 60, 0, 0, 0);
    for (const set of [record('SetVertexDeclaration', 61), record('SetFVF', 0x4002)])
    {
        assert.throws(()=>batch(set, record('DrawPrimitiveUP', 5, 2, 1, 12,
            ...Array(12).fill(0))), /D3D9 error -1/);
        assert.throws(()=>batch(set, source(0, 62, 16), draw), /D3D9 error -1/);
    }
    assert.throws(()=>batch(record('SetFVF', 0x4044), draw4), /D3D9 error -2/);
    assert.equal(p.stats.draws, 0);
});
