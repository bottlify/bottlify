/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { decodeS3tc } from '../../modules/core/src/layers/media/internal/s3tc.js';
import { coreAlone } from '../lib/d3d9-core-alone.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
function make(){
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>
        [m.name, ()=>assert.fail('unexpected ' + m.name)]));
    const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
    assert.equal(core.reset(8, 8), 0);
    return core;
}

for (const [mode, kind] of [[7, 'dxt1'], [8, 'dxt3'], [9, 'dxt5']])
{
    test(kind+' CPU fallback matches JS for every channel pair and colour selector', ()=>{
        /** @type {any} */
        const core = make();
        const stride = mode === 7 ? 8 : 16;
        const input = new Uint8Array(core.memory.buffer, core.texels(), 4096 * stride);
        const view = new DataView(input.buffer, input.byteOffset, input.byteLength);
        for (let i = 0; i < input.length; i++) input[i] = (i * 13 + 19) & 255;
        /** @param {any} x */
        const color = x=>((x & 31) << 11) | (x << 5) | (31 - (x & 31));
        for (let i = 0; i < 4096; i++)
        {
            const at = (i + 1) * stride - 8;
            view.setUint16(at, color(i >> 6), true);
            view.setUint16(at + 2, color(i & 63), true);
            view.setUint32(at + 4, 0xe4e4e4e4, true);
        }
        /** @type {any} */
        const wanted = decodeS3tc(input, /** @type {any} */ (kind), 256, 256);
        const ptr = core.convert_texels(mode, 64, 64, 64 * stride);
        assert.ok(ptr > 0);
        const actual = new Uint8Array(core.memory.buffer, ptr, wanted.length);
        const first = actual.findIndex((v, i)=>v !== wanted[i]);
        assert.equal(first, -1, kind+' byte '+first+': '+actual[first]+' vs '+wanted[first]);
    });
}
