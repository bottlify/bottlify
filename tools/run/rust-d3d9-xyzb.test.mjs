/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machine, PARAMETERS,
    RAM_BASE } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { runCommands } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { edge, record } from './d3d9-scenes.mjs';
import { blendScenes, xyzbScenes } from './d3d9-xyzb-scenes.mjs';
import { coreAlone } from './d3d9-core-alone.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

/** @param {import('node:test').TestContext} t */
function setup(t){
    const { gpu, services, ram } = machine({});
    const rust =
        createProbeSync({ ...gpu.device, queue: gpu.queue, createSampler: services.createSampler },
            wasm, edge, edge);
    t.after(()=>rust.destroy());
    /** @type {any} */
    const out = {};
    assert.equal(createDirect3D9(services).CreateDevice({ ...PARAMETERS, backBufferWidth: edge,
        backBufferHeight: edge, enableAutoDepthStencil: true, autoDepthStencilFormat: 75 }, out),
    0);
    return { gpu, ram, rust, device: out.device };
}

test('XYZB and unbound secondary UP inputs submit the same draws as JS', async t=>{
    const { device, gpu, ram, rust } = setup(t);
    const rows = [];
    /** @param {any} start */
    const draws =
        start=>gpu.calls.slice(start).filter(c=>c.op === 'draw' || c.op === 'drawIndexed').length;
    for (const scene of xyzbScenes(device, ram, RAM_BASE, rust))
    {
        /** @type {any} */
        const row = { name: scene.name };
        rows.push(row);
        let at = gpu.calls.length;
        try
        {
            assert.equal(runCommands(device, scene.bytes, scene.objects,
                (name, status)=>assert.fail(name + ' ' + status)), scene.calls);
            assert.equal(device.Present(), 0);
            await device.idle();
            row.js = draws(at);
        }
        catch (/** @type {any} */ e){ row.js = e.message; }
        at = gpu.calls.length;
        try
        {
            rust.input.set(scene.bytes);
            assert.equal(rust.replay(scene.bytes.length, scene.ids), scene.calls);
            rust.flush();
            row.rust = draws(at);
        }
        catch (/** @type {any} */ e){ row.rust = e.message; }
    }
    t.diagnostic(JSON.stringify(rows));
    assert.deepEqual(gpu.errors, []);
    assert.deepEqual(rows.filter(/** @type {any} */ r=>r.js !== 1 || r.rust !== 1), []);
});

test('fixed beta offsets participate in the pipeline cache even at equal stride', t=>{
    const { rust, gpu } = setup(t);
    for (const n of [0, 1, 2, 3, 4, 5, 0])
    {
        const fvf = (n ? n*2+4 : 2) | 0x50;
        const words = Uint32Array.from([record('SetFVF', fvf), record('SetRenderState', 137, 0),
            record('DrawPrimitiveUP', 5, 2, 1, 48, ...Array(48).fill(0))].flat());
        rust.input.set(new Uint8Array(words.buffer));
        assert.equal(rust.replay(words.byteLength), 3);
        rust.flush();
        const desc = gpu.calls.filter(c=>c.op === 'setPipeline').at(-1).pipeline.descriptor;
        const attrs = desc.vertex.buffers[0].attributes;
        assert.equal(attrs.find((/** @type {any} */ a)=>a.shaderLocation === 2).offset, 12 + n*4);
        assert.equal(attrs.find((/** @type {any} */ a)=>a.shaderLocation === 1).offset, 24 + n*4);
    }
    assert.equal(rust.stats.pipelineCreates, 6);
});

test('a blended vertex has its weights where its format does, and more matrices no pipeline', t=>{
    const { rust, gpu } = setup(t);
    const seen = [];
    for (const scene of blendScenes().slice(0, 6))
    {
        rust.input.set(scene.bytes);
        assert.equal(rust.replay(scene.bytes.length), scene.calls);
        rust.flush();
        const { vertex } = gpu.calls.filter(c=>c.op === 'setPipeline').at(-1).pipeline.descriptor;
        const weights = vertex.buffers[0].attributes.find(
            (/** @type {any} */ a)=>a.shaderLocation === 13);
        seen.push([vertex.entryPoint, weights.offset, weights.format]);
    }
    assert.deepEqual(seen, ['float32', 'float32x2', 'float32x3', 'float32', 'float32x3',
        'float32x3'].map(format=>['textured', 12, format]));
    assert.deepEqual(gpu.errors, []);
});

test('reject invalid fixed beta layouts, short strides, bad indices and matrices by'
    + ' an index before upload', ()=>{
    /** @type {any[]} */
    const events = [];
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>
        [m.name, ()=>events.push(m.name)]));
    const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
    assert.equal(core.reset(edge, edge), 0);
    /** @param {...any} calls */
    const send = (...calls)=>{
        const packet = Uint32Array.from(calls.flat());
        new Uint32Array(core.memory.buffer, core.input(), packet.length).set(packet);
        return core.replay(packet.byteLength);
    };
    /** @param {any} value */
    const fvf = value=>record('SetFVF', value);
    /** @param {any} stride */
    const up = stride=>record('DrawPrimitiveUP', 5, 2, 1, stride, ...Array(stride).fill(0));
    for (const n of [1, 2, 3, 4, 5])
    {
        const layout = 0x40 | (n*2 + 4);
        const size = 16+n*4;
        assert.equal(send(fvf(layout), up(size-4)), -1);
        assert.equal(send(fvf(layout), up(size+1)), -1);
        assert.equal(send(fvf(layout | 0x9000), up(size)), -2);
        assert.equal(send(fvf(layout | 0x4000), up(size)), -2);
        assert.equal(send(fvf(layout | 0x2000), up(size)), -2);
        assert.equal(send(fvf(layout | 1), up(size)), -2);
        assert.equal(send(fvf(layout), record('DrawIndexedPrimitiveUP',
            5, 0, 4, 2, 1, 101, 1, size, 0x10000, 0x40002, ...Array(size).fill(0))), -1);
        assert.equal(send(fvf(layout), record('SetRenderState', 167, 1), up(size)), -2);
    }
    assert.equal(send(fvf(0x1042), up(16)), -2);
    assert.deepEqual(events, []);
});
