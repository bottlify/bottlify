/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a surface loses on the GPU is said once a format, and the same whether the core in Rust
 * draws it or the JavaScript (`d3d8/kept-format.js`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDirect3D8 } from '../d3d8/device.js';
import { keepsFloat32 } from '../d3d8/kept-format.js';
import { D3DFMT, D3DPOOL, D3DUSAGE } from '../d3d9/constants.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { PARAMETERS, machine } from '../d3d9/kept-draws.fixture.js';
import { createProbeSync } from './adapter.mjs';
import { eightRoot } from './legacy.mjs';
import { rustFactory } from './live/root.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL('./d3d9.wasm', import.meta.url)));
const FLOAT32 = ['float32-filterable', 'float32-blendable'];
/** What each loses: where 32-bit floats are kept whole, and where they are not. */
const LOST = /** @type {const} */ ({
    X8R8G8B8: [null, null],
    A2R10G10B10: [/eight bits a colour channel/, /eight bits a colour channel/],
    R16F: [null, null],
    A16B16G16R16F: [null, null],
    G16R16: [/eleven significant bits/, /eleven significant bits/],
    A16B16G16R16: [/eleven significant bits/, /eleven significant bits/],
    L16: [/eleven significant bits/, /eleven significant bits/],
    R32F: [null, /half precision \(r16float\)/],
    G32R32F: [null, /half precision \(rg16float\)/],
    A32B32G32R32F: [null, /half precision \(rgba16float\)/],
});
const create = (/** @type {any} */ gpu, /** @type {number} */ w, /** @type {number} */ h,
    /** @type {any} */ settings)=>createProbeSync(gpu, wasm, w, h, settings);

/** A device of a version by a renderer, and what it said. @param {8 | 9} version
 * @param {boolean} rust @param {boolean} float32 */
const deviceOf = (version, rust, float32)=>{
    /** @type {string[]} */
    const said = [];
    const { gpu, services } = machine({});
    const features = new Set(float32 ? FLOAT32 : []);
    services.backend.hasFeature = (/** @type {string} */ name)=>features.has(name);
    const own = { ...services,
        divergence: (/** @type {string} */ _, /** @type {string} */ detail)=>void said.push(detail),
        keepsFloat32: keepsFloat32(services.backend),
        gpuDevice: { ...gpu.device, createSampler: services.createSampler, queue: gpu.queue,
            features } };
    const root = version === 9 ? rust ? rustFactory(own, create, ()=>{}).make(own)
        : createDirect3D9(own) : rust ? eightRoot(own, create) : createDirect3D8(own);
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(root.CreateDevice({ ...PARAMETERS }, out), 0);
    return { device: out.device, said };
};

for (const [index, float32] of [true, false].entries())
{
    test(`what a format loses is said once by either renderer, 32-bit floats ${
        float32 ? 'whole' : 'not filtered'}`, ()=>{
        for (const rust of [true, false])
        {
            for (const [name, lost] of Object.entries(LOST))
            {
                const { device, said } = deviceOf(9, rust, float32);
                const label = `${name}, ${rust ? 'Rust' : 'JavaScript'}`;
                const make = (/** @type {number} */ usage, /** @type {number} */ pool)=>
                    assert.equal(device.CreateTexture(4, 4, 1, usage, D3DFMT[
                        /** @type {keyof typeof D3DFMT} */ (name)], pool, {}), 0, label);
                make(0, D3DPOOL.SYSTEMMEM);
                assert.deepEqual(said, [], `${label}: the program's memory alone`);
                make(0, D3DPOOL.MANAGED);
                make(D3DUSAGE.RENDERTARGET, D3DPOOL.DEFAULT);
                const expected = lost[index];
                assert.equal(said.length, expected ? 1 : 0, `${label}: ${said}`);
                expected && assert.match(said[0], expected, label);
            }
        }
    });
}

test('and by Direct3D 8, which has one such format', ()=>{
    for (const rust of [true, false])
    {
        const { device, said } = deviceOf(8, rust, true);
        assert.equal(device.CreateTexture(4, 4, 1, 0, D3DFMT.G16R16, D3DPOOL.MANAGED, {}), 0);
        assert.equal(said.length, 1, String(said));
        assert.match(said[0], /eleven significant bits/);
    }
});
