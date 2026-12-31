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
import { splitBiasScenes } from './d3d9-split-bias-scenes.mjs';
import '../../modules/core/src/layers/graphics/webgpu/internal/gpu-flags.fixture.js';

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

test('negative base and split streams submit indexed draws and release their resources', async t=>{
    const { device, gpu, ram, rust } = setup(t);
    const rows = [];
    /** @param {any} start */
    const draws =
        start=>gpu.calls.slice(start).filter(c=>c.op === 'draw' || c.op === 'drawIndexed').length;
    for (const scene of splitBiasScenes(device, ram, RAM_BASE, rust))
    {
        scene.prepare();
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
        scene.finish?.();
    }
    t.diagnostic(JSON.stringify(rows));
    assert.deepEqual(gpu.errors, []);
    assert.deepEqual(rows.filter(/** @type {any} */ r=>r.js !== 1 || r.rust !== 1), []);
});

/** @param {number} base */
const draw = (base, start = 1)=>record('DrawIndexedPrimitive', 5, base, 0, 4, start, 2);
/** @param {number} n @param {number} offset */
const stream = (n, offset, stride = n === 0 ? 16 : 8)=>
    record('SetStreamSource', n, 41+n, offset, stride);

function deferred(){
    /** @type {any[]} */
    const draws = [];
    /** @type {any[]} */
    const reads = [];
    /** @type {any} */
    const writes = [];
    /** @type {any} */
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>[m.name, ()=>{}]));
    gpu.read_buffer =
        (/** @type {number} */ id, /** @type {any} */ addr, /** @type {number} */ off,
            /** @type {any} */ size, /** @type {number} */ ptr, /** @type {number} */ length,
            /** @type {number} */ out)=>
        {
            reads.push([id, off, size]);
            assert.ok(off+size <= length);
            if (id === 44)
            {
                new Uint16Array(core.memory.buffer, ptr, 6).set([42, 0, 1, 2, 3, 7]);
            }
            new Uint32Array(core.memory.buffer, out, 2).set([off, off+size]);
            return 1;
        };
    gpu.write_buffer =
        (/** @type {any} */ slot, /** @type {any} */ off, /** @type {any} */ ptr,
            /** @type {any} */ length)=>void writes.push([slot, off, length]);
    gpu.draw = (/** @type {any[]} */ ...args)=>{
        const state = new Uint32Array(core.memory.buffer, args[19], 64);
        draws.push([args[2], state[59], state[62], args.at(-1)]);
    };
    const core = /** @type {any} */ (new WebAssembly.Instance(wasm, { gpu }).exports);
    assert.equal(core.reset(edge, edge), 0);
    core.lazy_buffers(1);
    /** @param {...any} calls */
    const send = (...calls)=>{
        const packet = Uint32Array.from(calls.flat());
        new Uint32Array(core.memory.buffer, core.input(), packet.length).set(packet);
        return core.replay(packet.byteLength);
    };
    for (const [id, size] of [[41, 128], [42, 64], [43, 72]])
    {
        assert.equal(core.create_vertex_buffer(id, size, 0, 0, 0), 0);
    }
    assert.equal(core.create_index_buffer(44, 12, 0, 101, 0), 0);
    for (const id of [41, 42, 43, 44]) assert.equal(core.add_storage(id, id*256, 1), 0);
    const d = Uint32Array.of(0, 2, 1, 0xa0004, 2, 0x50001);
    new Uint32Array(core.memory.buffer, core.decl_input(), d.length).set(d);
    assert.equal(core.create_declaration(45, d.byteLength), 0);
    assert.equal(send(record('SetVertexDeclaration', 45), record('SetIndices', 44),
        stream(0, 36), stream(1, 24), stream(2, 36)), 5);
    return { send, draws, writes, reads };
}

test('split streams adjust deferred reads and draw snapshots without changing stored offsets', ()=>{
    const { send, draws, reads } = deferred();
    assert.equal(send(draw(-2), draw(0), draw(-1)), 3);
    assert.deepEqual(draws, [[4, 8, 20, 0], [36, 24, 36, 0], [20, 16, 28, 0]]);
    assert.deepEqual(reads, [
        [44, 2, 8], [41, 4, 60], [42, 8, 28], [43, 20, 32],
        [44, 2, 8], [41, 36, 60], [42, 24, 28], [43, 36, 32],
        [44, 2, 8], [41, 20, 60], [42, 16, 28], [43, 28, 32],
    ]);
    assert.equal(send(draw(0)), 1);
    assert.deepEqual(draws.at(-1), [36, 24, 36, 0]);
});

test('split streams retain all range checks and reject the entire invalid batch', ()=>{
    const { send, draws, writes } = deferred();
    for (const invalid of [[draw(-2147483648)], [draw(0, 3)],
        [stream(1, 18), draw(-2)], [stream(2, 16, 0), draw(-2)], [stream(2, 16, 4), draw(-2)],
        [stream(1, 0xfffffffc), draw(-1)], [stream(2, 96), draw(-2)]])
    {
        assert.equal(send(draw(-2), ...invalid), -1);
        assert.deepEqual(draws, []);
        assert.deepEqual(writes, []);
    }
    assert.equal(send(draw(-2)), 1);
    assert.deepEqual(draws, [[4, 8, 20, 0]]);
});

test('a draw by indices of which some are past a stream is made, and reads what there is', ()=>{
    for (const calls of [[draw(-3)], [stream(0, 20), draw(-2)], [stream(1, 8), draw(-2)],
        [stream(2, 12), draw(-2)], [stream(2, 64), draw(-2)]])
    {
        // Its `read_buffer` refuses to be asked for a byte past the end.
        const { send, draws } = deferred();
        assert.equal(send(...calls), calls.length);
        assert.equal(draws.length, 1);
    }
});
