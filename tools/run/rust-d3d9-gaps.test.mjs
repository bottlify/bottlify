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
import { gapScenes } from './d3d9-gap-scenes.mjs';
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

test('fixed declarations emit the same number of draws for half UV and shader-only attributes',
    async t=>{
        const { device, gpu, ram, rust } = setup(t);
        const rows = [];
        /** @param {any} start */
        const draws =
        start=>gpu.calls.slice(start).filter(c=>c.op === 'draw' || c.op === 'drawIndexed').length;
        for (const scene of gapScenes(device, ram, RAM_BASE, rust))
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

test('shader-only attributes keep their full stride when a vertex program is active', ()=>{
    /** @type {any[]} */
    const draws = [];
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>[m.name, ()=>{}]));
    gpu.draw = (/** @type {any[]} */ ...a)=>draws.push(a[1]);
    const core = /** @type {any} */ (new WebAssembly.Instance(wasm, { gpu }).exports);
    assert.equal(core.reset(edge, edge), 0);
    const decl = Uint32Array.of(0, 2, 12<<16, 0x5000f, 16<<16, 0x60002);
    new Uint32Array(core.memory.buffer, core.decl_input(), decl.length).set(decl);
    assert.equal(core.create_declaration(21, decl.byteLength), 0);
    assert.equal(core.register_shader(22, 0, 0, 0, 1, 0), 0);
    /** @param {number} vs @param {number} stride */
    const submit = (vs, stride)=>{
        const packet = Uint32Array.from([record('SetVertexDeclaration', 21),
            record('SetVertexShader', vs), record('DrawPrimitiveUP', 4, 1, 1, stride,
                ...Array(stride*3/4).fill(0))].flat());
        new Uint32Array(core.memory.buffer, core.input(), packet.length).set(packet);
        return core.replay(packet.byteLength);
    };
    assert.equal(submit(0, 12), -1);
    assert.equal(submit(0, 16), 3);
    assert.equal(submit(22, 16), -1);
    assert.equal(submit(22, 28), 3);
    assert.equal(submit(0, 16), 3);
    assert.deepEqual(draws, [16, 28, 16]);
});
