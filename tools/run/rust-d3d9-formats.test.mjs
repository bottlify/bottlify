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

for (const name of ['R5G6B5', 'X1R5G5B5', 'A1R5G5B5', 'A4R4G4B4', 'X4R4G4B4',
    'A8L8', 'A4L4', 'V8U8', 'L6V5U5', 'Q8W8V8U8', 'A2R10G10B10'])
{
    test(name + ' matches JS expansion for packed texels, including padded rows', ()=>{
        const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
        assert.equal(core.reset(8, 8), 0);
        const format = /** @type {any} */ (D3DFMT)[name];
        const unit = FORMAT_INFO[format].bytesPerPixel;
        const ptr = core.create_image(1, 64, 64, 1, 7, 2, 0, format, 1, 0);
        assert.ok(ptr > 0);
        const meta = new Uint32Array(core.memory.buffer, ptr, 14);
        assert.equal(meta[8], FORMAT_INFO[format].signed ? 11 : 1);
        assert.equal(meta[10], unit);
        const count = unit === 1 ? 256 : 65536;
        const cols = 256, rows = count / cols;
        const pitch = cols*unit + (unit === 4 ? 0 : 4);
        const values = new Uint8Array(count * unit);
        for (let i = 0; i < count; i++)
        {
            values[i*unit] = i;
            if (unit >= 2)
            {
                values[i*unit+1] = i >>> 8;
            }
            if (unit === 4)
            {
                values[i*unit+2] = i*53;
                values[i*unit+3] = i*7;
            }
        }
        const expected = expandTexels(format, values, count);
        if (!meta[12])
        {
            assert.deepEqual(values, expected);
            return;
        }
        const src = new Uint8Array(core.memory.buffer, core.texels(), core.texel_capacity());
        for (let y = 0; y < rows; y++)
        {
            src.set(values.subarray(y*cols*unit, (y+1)*cols*unit), y*pitch);
        }
        const at = core.convert_texels(meta[12], cols, rows, pitch);
        assert.ok(at > 0);
        const actual = new Uint8Array(core.memory.buffer, at, count*4);
        assert.equal(actual.findIndex((byte, i)=>byte !== expected[i]), -1);
        assert.ok(core.convert_texels(meta[12], cols, rows, cols*unit-1) < 0);
    });
}
