/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { testSpanSets } from '../../modules/core/src/system/byte-spans.fixture.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machine,
    PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { D3DERR_INVALIDCALL } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import { record } from './d3d9-scenes.mjs';
import { directScenes, paint } from './d3d9-direct-up-scenes.mjs';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { ByteWindow,
    GuestSpan } from '../../modules/core/src/layers/graphics/internal/guest-span.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(){
    const { gpu, services } = machine({});
    return { services,
        gpuDevice: { ...gpu.device, queue: gpu.queue, createSampler: services.createSampler } };
}

/** @param {import('node:test').TestContext} t */
function fixture(t){
    const { services, gpuDevice } = setup();
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
            /** @type {any} */ settings)=>createProbeSync(device, wasm, w, h, settings), ()=>{});
    t.after(factory.closeAll);
    /** @type {any} */
    const out = {};
    assert.equal(factory.make({ ...services, gpuDevice,
        watchWrites: ()=>({ sets: testSpanSets,
            brought: ()=>0, take: ()=>[] }) }).CreateDevice({ ...PARAMETERS },
        out), 0);
    return out.device;
}

test('live direct UP reaches the Rust pipeline for small draws and host fallback above 16 KiB',
    async t=>{
        const d = fixture(t);
        const { gpu, services } = machine({});
        /** @type {any} */
        const out = {};
        assert.equal(createDirect3D9(services).CreateDevice({ ...PARAMETERS }, out), 0);
        const results=[];
        for (const scene of directScenes())
        {
            const start=gpu.calls.length;
            paint(out.device, scene, false);
            assert.equal(out.device.Present(), 0);
            await out.device.idle();
            const js=
                gpu.calls.slice(start).filter(c=>['draw', 'drawIndexed'].includes(c.op)).length;
            const count=d.diagnostics().rustD3D9.draws;
            paint(d, scene, true);
            d.countedBy.flush();
            results.push({ name: scene.name, js, rust: d.diagnostics().rustD3D9.draws-count });
        }
        t.diagnostic(JSON.stringify(results));
        assert.deepEqual(results.filter(r=>r.js!==1 || r.rust!==1), []);
    });

test('direct UP keeps guest offsets, odd index padding and COM unbinds', t=>{
    const d = fixture(t), /** @type {any} */ vb = {}, /** @type {any} */ ib = {};
    assert.equal(d.CreateVertexBuffer(128, 0, 0, 0, vb), 0);
    assert.equal(d.CreateIndexBuffer(12, 0, 101, 0, ib), 0);
    assert.equal(d.SetStreamSource(0, vb.buffer, 4, 20), 0);
    assert.equal(d.SetIndices(ib.buffer), 0);
    assert.equal(d.SetFVF(0x44), 0);
    assert.equal(d.SetRenderState(137, 0), 0);
    const input = Uint8Array.from({ length: 87 }, (_, i)=>i);
    /** @type {any[]} */
    const reads=[];
    /** @type {any} */
    const guest =
        { snapshot(/** @type {any} */ address, /** @type {any} */ size, /** @type {any} */ into,
            /** @type {any} */ at)
        {
            reads.push([address, size]);
            into.set(input.subarray(address, address+size), at);
        } };
    const vertices = new ByteWindow(new GuestSpan(guest, 4, 83), 3, 80);
    const indices = new ByteWindow(Uint8Array.of(12, 1, 0, 2, 0, 3, 0, 11), 1, 6);
    assert.equal(d.DrawPrimitiveUP(4, 1, vertices, 20), 0);
    const bound={}, /** @type {any} */ current={};
    assert.equal(d.GetStreamSource(0, bound), 0);
    assert.deepEqual(bound, { buffer: null, offset: 4, stride: 20 });
    assert.equal(d.GetIndices(current), 0);
    assert.equal(current.buffer, ib.buffer);
    current.buffer.release();
    assert.equal(d.SetStreamSource(0, vb.buffer, 4, 20), 0);
    assert.equal(d.DrawIndexedPrimitiveUP(4, 1, 3, 1, indices, 101, vertices, 20), 0);
    assert.deepEqual(reads, [[7, 60], [7, 80]]);
    assert.deepEqual([...d.countedBy.input.slice(40, 48)], [1, 0, 2, 0, 3, 0, 0, 0]);
    assert.deepEqual(d.countedBy.input.slice(48, 128), input.slice(7, 87));
    assert.equal(d.GetIndices(current), 0);
    assert.equal(current.buffer, null);
    assert.equal(d.GetStreamSource(0, bound), 0);
    assert.deepEqual(bound, { buffer: null, offset: 4, stride: 20 });
    assert.equal(d.diagnostics().rustD3D9.draws, 2);
    vb.buffer.release();
    ib.buffer.release();
});

test('direct UP rejects short spans, invalid index data and out-of-capacity packets', t=>{
    const d=fixture(t);
    assert.equal(d.SetFVF(0x44), 0);
    const indices = Uint8Array.of(1, 0, 2, 0, 3, 0), data = new Uint8Array(80);
    for (const args of [[4, 1, 3, 1, indices, 101, data.subarray(0, 79), 20],
        [4, 1, 3, 1, indices.subarray(0, 5), 101, data, 20],
        [4, 1, 3, 1, indices, 102, data, 20], [4, 1, 3, 1, indices, 0, data, 20],
        [4, 1, 3, 1, null, 101, data, 20], [4, 0, 3, 1, indices, 101, data, 20],
        [4, 1, 3, 0xffffffff, indices, 101, data, 20]])
    {
        assert.equal(d.DrawIndexedPrimitiveUP(...args), D3DERR_INVALIDCALL);
    }
    for (const args of [[4, 1, null, 20], [4, 1, data, 13], [4, 1, data, 16],
        [4, 1, data.subarray(0, 59), 20],
        [4, 0, data, 20], [0, 1, data, 20], [5, 512, new Uint8Array(514*2048-1), 2048]])
    {
        assert.equal(d.DrawPrimitiveUP(...args), D3DERR_INVALIDCALL);
    }
    assert.equal(d.diagnostics().rustD3D9.draws, 0);
});

test('the 16 KiB per-record guard remains active inside a batch', t=>{
    const d = fixture(t);
    const scene = directScenes().find(s=>s.bytes === 16440);
    const [type, count, bytes, stride] = scene.args;
    const packet = Uint32Array.from([...record('SetFVF', 0x44),
        ...record('DrawPrimitiveUP', type, count, 1, stride, ...new Uint32Array(bytes.buffer))]);
    assert.equal(d.commands(new Uint8Array(packet.buffer), []), 2);
    assert.equal(d.diagnostics().rustD3D9.refused, 1);
    assert.equal(d.diagnostics().rustD3D9.draws, 0);
    paint(d, scene, true);
    assert.equal(d.diagnostics().rustD3D9.draws, 1);
});
