/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { expandTexels } from '../../modules/core/src/layers/graphics/d3d8/render.js';
import { D3DFMT, FORMAT_INFO } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { coreAlone } from '../lib/d3d9-core-alone.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>
    [m.name, ()=>assert.fail('unexpected ' + m.name)]));

for (const [name, fallback, full] of [
    ['G16R16', 4, 4], ['A16B16G16R16', 5, 5], ['L16', 5, 5],
    ['R16F', 14, 14], ['G16R16F', 4, 4], ['A16B16G16R16F', 5, 5],
    ['R32F', 14, 6], ['G32R32F', 4, 15], ['A32B32G32R32F', 5, 16],
])
{
    test(name + ' matches JS expansion and row stride for both WebGPU tiers', ()=>{
        const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
        assert.equal(core.reset(16, 16), 0);
        const format = /** @type {any} */ (D3DFMT)[name];
        const unit = FORMAT_INFO[format].bytesPerPixel;
        const cols = 256, rows = 32, count = rows*cols;
        const pitch = cols*unit + 8;
        const source = new Uint8Array(count*unit);
        const values = new DataView(source.buffer);
        const input = new Uint8Array(core.memory.buffer, core.texels(), core.texel_capacity());
        for (const tier of [0, 2])
        {
            const ptr = core.create_image(1 + tier, cols, rows, 1, 1, 2, 0, format, 0, tier);
            assert.ok(ptr > 0);
            const meta = new Uint32Array(core.memory.buffer, ptr, 14);
            assert.equal(meta[8], tier ? full : fallback);
            assert.equal(meta[10], unit);
            if (!meta[12])
            {
                assert.ok(/** @type {any} */ (name).endsWith('16F') || (tier && /** @type {any} */ (name).endsWith('32F')));
                continue;
            }
            const stride = core.converted_unit(meta[12]);
            // Every unorm16 input. Float runs include zeros, NaNs, infinities,
            // overflow, half-denormals, ties, and deterministic arbitrary bits.
            const edges = [0, 0x80000000, 0x7f800000, 0xff800000, 0xff800001, 0x7fc00000,
                0x477fefff, 0x477ff000, 0x33000000, 0x33000001, 0x3f801000, 0x3f803000];
            for (let first = 0; first < 65536; first += count)
            {
                for (let off = 0; off < source.length; off += /** @type {any} */ (name).endsWith('32F') ? 4 : 2)
                {
                    if (/** @type {any} */ (name).endsWith('32F'))
                    {
                        const i = first + off/4;
                        values.setUint32(off, edges[i] ?? Math.imul(i, 0x9e3779b1), true);
                    }
                    else
                    {
                        values.setUint16(off, first + off/2, true);
                    }
                }
                for (let y = 0; y < rows; y++)
                {
                    input.set(source.subarray(y*cols*unit, (y+1)*cols*unit), y*pitch);
                }
                const expected = expandTexels(format, source, count, Boolean(tier));
                assert.equal(expected.length, count*stride);
                const base = core.convert_texels(meta[12], cols, rows, pitch);
                assert.ok(base > 0);
                const actual = new Uint8Array(core.memory.buffer, base, expected.length);
                assert.equal(actual.findIndex((v, i)=>v !== expected[i]), -1);
            }
            assert.ok(core.convert_texels(meta[12], cols, rows, cols*unit-1) < 0);
        }
    });
}
