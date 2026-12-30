/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machine, PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import '../../modules/core/src/layers/graphics/webgpu/internal/gpu-flags.fixture.js';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function setup(){
    const { gpu, services } = machine({});
    return { services, gpuDevice: { ...gpu.device, queue: gpu.queue } };
}

/** @param {import('node:test').TestContext} t @param {string} kind @param {any} releases */
function fixture(t, kind, releases){
    const { services, gpuDevice } = setup();
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h, /** @type {any} */ settings)=>{
            /** @type {any} */
            const probe = createProbeSync(device, wasm, w, h, settings);
            const key = 'release'+kind;
            const release = probe[key];
            probe[key] = (/** @type {any} */ id)=>{
                releases.push(id);
                release(id);
            };
            return probe;
        }, ()=>{});
    t.after(factory.closeAll);
    /** @type {any} */
    const out = {};
    assert.equal(factory.make({ ...services, gpuDevice }).CreateDevice({ ...PARAMETERS }, out), 0);
    return out.device;
}
for (const [stage, code] of [
    ['Vertex', Uint32Array.of(0xfffe0101, 0x1f, 0x80000000, 0x900f0000,
        1, 0xc00f0000, 0x90e40000, 0xffff)],
    ['Pixel', Uint32Array.of(0xffff0101, 1, 0x800f0000, 0x90e40000, 0xffff)],
])
{
    test(stage + ' shader released before Present survives until unbound', t=>{
        /** @type {any[]} */
        const releases = [];
        const d = fixture(t, stage+'Shader', releases);
        const /** @type {any} */ first = {}, /** @type {any} */ second = {};
        assert.equal(d['Create'+stage+'Shader'](code, first), 0);
        assert.equal(d['Create'+stage+'Shader'](code, second), 0);
        /** @param {any} shader */
        const bind = shader=>d['Set'+stage+'Shader'](shader);
        assert.equal(bind(first.shader), 0);
        assert.equal(first.shader.release(), 0);
        assert.equal(d.Present(false), 0);
        assert.equal(d.Present(false), 0);
        assert.equal(releases.length, 0);
        assert.equal(bind(second.shader), 0);
        assert.equal(second.shader.release(), 0);
        assert.equal(d.Present(false), 0);
        assert.equal(releases.length, 1);
        assert.equal(bind(null), 0);
        assert.equal(d.Present(false), 0);
        assert.equal(releases.length, 2);
        assert.notEqual(releases[0], releases[1]);
    });
}

test('the bound declaration survives Release followed by Present', t=>{
    /** @type {any[]} */
    const releases = [];
    const d = fixture(t, 'VertexDeclaration', releases);
    /** @type {any} */
    const out = {};
    assert.equal(d.CreateVertexDeclaration([{ Stream: 0, Offset: 0, Type: 2,
        Method: 0, Usage: 0, UsageIndex: 0 }], out), 0);
    assert.equal(d.SetVertexDeclaration(out.declaration), 0);
    assert.equal(out.declaration.release(), 0);
    assert.equal(d.Present(false), 0);
    assert.equal(releases.length, 0);
    assert.equal(d.SetFVF(2), 0);
    assert.equal(d.Present(false), 0);
    assert.equal(releases.length, 1);
});
