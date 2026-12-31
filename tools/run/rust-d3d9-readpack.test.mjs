/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machine } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { surfacePitch } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import '../../modules/core/src/layers/graphics/webgpu/internal/gpu-flags.fixture.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(){
    const { gpu, services } = machine({});
    return { services, gpuDevice: { ...gpu.device, queue: gpu.queue } };
}

import { writePixels } from '../../modules/core/src/layers/graphics/d3d9/resources.js';

/** @param {import('node:test').TestContext} t */
function compare(t){
    const { gpuDevice } = setup();
    const probe = createProbeSync(gpuDevice, wasm, 5, 3);
    t.after(()=>probe.destroy());
    return (/** @type {number} */ Format, /** @type {number} */ Width,
        /** @type {number} */ Height, /** @type {Uint8Array} */ bytes)=>
    {
        const desc = { Format, Width, Height };
        /** @type {any} */
        const target = { base: 3, GetDesc(/** @type {any} */ o){ o.desc = desc; } };
        const length = surfacePitch(Format, Width)*Height;
        const expected = new Uint8Array(length+6).fill(0xa5);
        const actual = expected.slice();
        /** @type {any[]} */
        const calls = [];
        writePixels(target, bytes.slice(),
            /** @type {any} */ ({ setBytes: (/** @type {number} */ at, /** @type {any} */ b)=>
                expected.set(b, at) }));
        probe.writeTarget(bytes, { setBytes: (/** @type {number} */ at, /** @type {any} */ b)=>{
            calls.push([at, b.length]);
            actual.set(b, at);
        } }, 3, desc);
        const mismatch = actual.findIndex((v, i)=>expected[i]!==v);
        assert.equal(mismatch, -1, JSON.stringify({ Format, Width, Height, mismatch,
            actual: actual[mismatch], expected: expected[mismatch] }));
        return calls;
    };
}

test('all half words: subnormal, signed zero, infinity, NaN and fraction rounding', t=>{
    const check = compare(t);
    const bytes = new Uint8Array(Uint16Array.from({ length: 65536 }, (_, i)=>i).buffer);
    check(114, 256, 256, bytes);
    check(115, 128, 256, bytes);
    check(116, 64, 256, bytes);
    check(34, 128, 256, bytes);
    check(36, 64, 256, bytes);
});

test('formats, odd pitches, offset views, native floats and boundaries of scratch', t=>{
    const check = compare(t);
    const cases =
        [[21, 4], [22, 4], [23, 4], [24, 4], [25, 4], [26, 4], [28, 4], [30, 4], [34, 4], [35, 4],
            [36, 8], [50, 4], [51, 4], [52, 4], [60, 4], [61, 4], [63, 4], [81, 8], [111, 2],
            [112, 4],
            [113, 8],
            [114, 2], [115, 4], [116, 8], [114, 4], [115, 8], [116, 16]];
    for (const [format, unit] of cases)
    {
        for (const width of [1, 3, 4, 5, 129, 16383, 16384])
        {
            const height = 7;
            const size = width*height*unit;
            const bytes = new Uint8Array(size+3).subarray(3);
            let state = 17;
            for (let i = 0;i<bytes.length;i++)
            {
                state = (Math.imul(state, 1664525)+1013904223)>>>0;
                bytes[i] = state>>>24;
            }
            const calls = check(format, width, height, bytes);
            if (width===16384&&format===21)
            {
                assert.deepEqual(calls, [[3, size]]);
            }
            if (width===16384&&format===23)
            {
                assert.equal(calls.length, 2);
            }
            if (width===16384&&format===81)
            {
                assert.equal(calls.length, 4);
            }
        }
    }
});

test('invalid input layout or oversized pack request rejected before a guest write', t=>{
    const imports = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>[m.name, ()=>{}]));
    const core = /** @type {any} */ (new WebAssembly.Instance(wasm, { gpu: imports }).exports);
    for (const args of [[23, 0, 1, 0], [23, 16385, 1, 65540], [23, 1, 16385, 65540], [23, 5, 3, 59],
        [23, 1, 1, 2], [111, 1, 1, 4], [116, 5, 3, 180], [0xffff, 1, 1, 4], [23, 1, 0, 0]])
    {
        assert.ok(core.target_pitch(...args)<0);
        assert.ok(core.target_pixels(...args)<0);
    }
    assert.equal(core.target_pitch(23, 5, 3, 60), 12);
    assert.equal(core.target_pitch(116, 1, 1, 16), 0);
    assert.ok(core.target_pixels(21, 5, 3, 60)<0);
    assert.ok(core.target_pixels(23, 16384, 5, 327680)<0);
    const { gpuDevice } = setup();
    const probe = createProbeSync(gpuDevice, wasm, 5, 3);
    t.after(()=>probe.destroy());
    let writes = 0;
    assert.throws(()=>probe.writeTarget(new Uint8Array(59), { setBytes(){ writes++; } }, 0,
        { Format: 23, Width: 5, Height: 3 }), /invalid/);
    assert.equal(writes, 0);
});
