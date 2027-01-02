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
import { D3DERR_INVALIDCALL } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import { record } from './d3d9-scenes.mjs';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { testSpanSets } from '../../modules/core/src/system/byte-spans.fixture.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(){
    const { gpu, services } = machine({});
    return { gpu, services,
        gpuDevice: { ...gpu.device, queue: gpu.queue, createSampler: services.createSampler } };
}

/** @param {import('node:test').TestContext} t */
function fixture(t){
    const { services, gpuDevice } = setup();
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
            /** @type {any} */ settings)=>
            createProbeSync(device, wasm, w, h, settings), ()=>{});
    t.after(factory.closeAll);
    /** @type {any} */
    const out = {};
    assert.equal(factory.make({ ...services, gpuDevice,
        watchWrites: ()=>({ brought: ()=>0, take: ()=>[],
            sets: testSpanSets }) }).CreateDevice({ ...PARAMETERS },
        out), 0);
    /** @type {any} */
    const js = {};
    assert.equal(createDirect3D9(services).CreateDevice({ ...PARAMETERS }, js), 0);
    return { js: js.device, d: out.device };
}

const identity = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
const scale = Float32Array.of(2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 0, 0, 0, 1);
const move = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 7, 9, 1);
const product = Float32Array.of(2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 4, 0, 10, 21, 36, 1);
/** @param {any} matrix */
const words = matrix=>new Uint32Array(matrix.buffer);
/** @param {...any} commands */
const packet = (...commands)=>new Uint8Array(Uint32Array.from(commands.flat()).buffer);
/** @param {any} device @param {number} id */
function read(device, id){
    /** @type {any} */
    const out = {};
    assert.equal(device.GetTransform(id, out), 0);
    return out.matrix;
}

test('MultiplyTransform reads identity or the current Rust state after a ring SetTransform', t=>{
    const { d } = fixture(t);
    assert.equal(d.MultiplyTransform(256, move), 0);
    assert.deepEqual(read(d, 256), move);
    assert.equal(d.commands(packet(record('SetTransform', 256, 1, ...words(scale))), []), 1);
    assert.equal(d.MultiplyTransform(256, move), 0);
    assert.deepEqual(read(d, 256), product);
    assert.deepEqual(read(d, 2), identity);
});

test('direct MultiplyTransform matches JS on world, view, projection and all texture stages', t=>{
    const { js, d } = fixture(t);
    const m = Float32Array.from(identity, (_, i)=>Math.sin(i + .3));
    for (const id of [256, 257, 511, 2, 3, 16, 17, 18, 19, 20, 21, 22, 23])
    {
        for (const device of [js, d])
        {
            assert.equal(device.SetTransform(id, scale), 0);
            assert.equal(device.MultiplyTransform(id, move), 0);
            assert.equal(device.MultiplyTransform(id, m), 0);
            assert.equal(device.MultiplyTransform(id, m), 0);
        }
        assert.deepEqual(read(d, id), read(js, id), 'matrix '+id);
    }
});

test('MultiplyTransform during state block recording applies immediately and stays out of'
    + ' the block', t=>{
    const { js, d } = fixture(t);
    for (const device of [js, d])
    {
        /** @type {any} */
        const out = {};
        assert.equal(device.SetTransform(256, scale), 0);
        assert.equal(device.BeginStateBlock(), 0);
        assert.equal(device.SetTransform(256, identity), 0);
        assert.equal(device.MultiplyTransform(256, move), 0);
        assert.equal(device.MultiplyTransform(16, move), 0);
        assert.equal(device.EndStateBlock(out), 0);
        assert.deepEqual(read(device, 256), product);
        assert.equal(device.SetTransform(16, scale), 0);
        assert.equal(out.block.Apply(), 0);
        assert.deepEqual(read(device, 256), identity);
        assert.deepEqual(read(device, 16), scale);
    }
});

test('MultiplyTransform rejects bad length and a malformed Rust run rolls back its staged'
    + ' changes',
t=>{
    const { d } = fixture(t);
    assert.equal(d.SetTransform(256, move), 0);
    for (const bad of [null, [], new Float32Array(15), new Float32Array(17)])
        assert.equal(d.MultiplyTransform(256, bad), D3DERR_INVALIDCALL);
    assert.deepEqual(read(d, 256), move);
    const set = record('SetTransform', 256, 1, ...words(scale));
    const multiply = record('MultiplyTransform', 256, 1, ...words(move));
    assert.equal(d.commands(packet(set, multiply), []), 2);
    assert.deepEqual(read(d, 256), product);
    assert.throws(
        ()=>d.commands(packet(set, multiply, record('MultiplyTransform', 256, 1, 0)), []),
        /slot 46, byte 160/);
    assert.deepEqual(read(d, 256), product);
});
