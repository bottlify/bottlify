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
import { largeScenes } from './d3d9-large-up-scenes.mjs';
import { paint } from './d3d9-direct-up-scenes.mjs';
import { GuestSpan } from '../../modules/core/src/layers/graphics/internal/guest-span.js';
import { coreAlone } from './d3d9-core-alone.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(){
    const { gpu, services } = machine({});
    return { gpu, services,
        gpuDevice: { ...gpu.device, queue: gpu.queue, createSampler: services.createSampler } };
}

/** @param {import('node:test').TestContext} t */
function fixture(t){
    const { gpu, services, gpuDevice } = setup();
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
            /** @type {any} */ settings)=>
            createProbeSync(device, wasm, w, h, settings), ()=>{});
    t.after(factory.closeAll);
    /** @type {any} */
    const out = {};
    assert.equal(factory.make({ ...services, gpuDevice,
        watchWrites: ()=>({ sets: testSpanSets,
            brought: ()=>0, take: ()=>[] }) }).CreateDevice({ ...PARAMETERS },
        out), 0);
    return { gpu, d: out.device };
}

test('large UP issues one draw, keeps the fixed arena and releases the temporary allocation', t=>{
    const { gpu, d } = fixture(t);
    const input = d.countedBy.input;
    const initial = input.buffer.byteLength;
    assert.equal(input.length, 1 << 21);
    const draws = [];
    for (const scene of largeScenes())
    {
        const first = gpu.calls.length;
        paint(d, scene, true);
        d.countedBy.flush();
        const calls = gpu.calls.slice(first);
        const temporary = calls.filter(c=>c.op === 'createBuffer' && c.descriptor.mappedAtCreation);
        const expected = scene.name.startsWith('inline') ? 0 : 1;
        assert.equal(temporary.length, expected, scene.name);
        if (expected)
        {
            const buffer = temporary[0].createBuffer;
            assert.equal(buffer.size, scene.args.at(-2).byteLength);
            assert.ok(buffer.destroyed);
            const end = calls.findIndex(c=>c.op === 'destroy' && c.buffer === buffer);
            const submit = calls.findLastIndex(c=>c.op === 'submit');
            assert.ok(submit >= 0 && end > submit);
        }
        assert.equal(calls.filter(c=>c.op === 'draw' || c.op === 'drawIndexed').length, 1);
        assert.equal(input, d.countedBy.input);
        assert.equal(input.buffer.byteLength, initial);
        draws.push(scene.name);
    }
    assert.equal(draws.length, 12);
    assert.deepEqual(gpu.errors, []);
});

test('reject invalid large UP spans and indices before reading vertices or emitting commands', t=>{
    const { gpu, d } = fixture(t);
    assert.equal(d.SetFVF(0x44), 0);
    /** @type {any} */
    const neverRead = { snapshot(){ assert.fail('invalid geometry consumed guest bytes'); } };
    const vertices = new GuestSpan(neverRead, 0, 1310720);
    const indices = new Uint8Array(Uint16Array.of(65532, 65533, 65534, 0).buffer);
    const before = gpu.calls.length;
    /** @param {...any} a */
    const bad = (...a)=>assert.equal(d.DrawIndexedPrimitiveUP(...a), D3DERR_INVALIDCALL);
    bad(5, 65532, 4, 2, indices, 101, vertices, 20);
    bad(5, 65532, 4, 2, indices.subarray(0, 7), 101, vertices, 20);
    bad(5, 65532, 4, 2, indices, 101, vertices.subarray(0, -1), 20);
    bad(5, 0xfffffe, 4, 2, indices, 101, vertices, 20);
    assert.equal(d.DrawPrimitiveUP(5, 65536, vertices, 20), D3DERR_INVALIDCALL);
    assert.equal(d.DrawPrimitiveUP(5, 65534, vertices, 16), D3DERR_INVALIDCALL);
    assert.equal(d.DrawPrimitiveUP(4, 65535, new GuestSpan(neverRead, 0, 65535*3*2048), 2048),
        D3DERR_INVALIDCALL);
    assert.deepEqual(gpu.calls.slice(before), []);
    assert.equal(d.diagnostics().rustD3D9.draws, 0);
});

test('the external vertex path accepts only one UP record and exact vertex and index lengths', ()=>{
    /** @type {any[]} */
    const events = [];
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>
        [m.name, (/** @type {any[]} */ ...args)=>events.push([m.name, ...args])]));
    const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
    assert.equal(core.reset(16, 16), 0);
    const words = new Uint32Array(core.memory.buffer, core.input(), core.capacity()/4);
    words.set(record('SetFVF', 0x44));
    assert.equal(core.replay(12), 1);
    const up = record('DrawPrimitiveUP', 5, 65534, 1, 20);
    const indexed =
        record('DrawIndexedPrimitiveUP', 5, 65532, 4, 2, 1, 101, 1, 20, 0xfffdfffc, 0xfffffffe);
    const size = 65536*20;
    for (const [packet, length] of [[record('SetFVF', 0x44), size], [[...up, ...up], size],
        [up, size-4], [up, size+4], [up, 0], [indexed.slice(0, -1), size],
        [indexed, size-4], [indexed, size+4], [record('DrawIndexedPrimitiveUP',
            5, 65532, 4, 2, 1, 101, 1, 20, 0xfffdfffc, 0x0001fffe), size]])
    {
        words.set(/** @type {any} */ (packet));
        assert.equal(core.replay_up(/** @type {any} */ (packet).length*4, length), -1);
        assert.deepEqual(events, []);
    }
    words.set(indexed);
    assert.equal(core.replay_objects(indexed.length*4, 0), -1);
    assert.equal(core.replay_up(indexed.length*4, size), 1);
    const [, key,,, index, format, count] = events.find(c=>c[0]==='draw');
    assert.equal(format, 2);
    assert.equal(key&15, 3|(2<<2));
    assert.deepEqual([...words.slice(index/4, index/4+count)], [65532, 65533, 65534, 65535]);
});

test('a failed large vertex copy releases the map and leaves subsequent draws usable', t=>{
    const { gpu, d } = fixture(t);
    assert.equal(d.SetFVF(0x44), 0);
    const copyError = new Error('inaccessible test span');
    const data =
        new GuestSpan(/** @type {any} */ ({ snapshot(){ throw copyError; } }), 0, 65536*20);
    // What the device's making filled goes by itself: nothing but the draw's is looked at.
    d.countedBy.flush();
    const first = gpu.calls.length;
    d.DrawPrimitiveUP(5, 65534, data, 20);
    assert.equal(d.diagnostics().rustD3D9.refused, 1);
    const calls = gpu.calls.slice(first);
    const temp = calls.find(c=>c.op === 'createBuffer' && c.descriptor.mappedAtCreation);
    assert.ok(temp.createBuffer.destroyed);
    assert.ok(!calls.some(c=>['draw', 'drawIndexed', 'submit', 'writeBuffer'].includes(c.op)));
    paint(d, largeScenes().at(-1), true);
    d.countedBy.flush();
    assert.equal(d.diagnostics().rustD3D9.draws, 1);
    assert.deepEqual(gpu.errors, []);
});
