/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { D3DFMT } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { decodeAlphaBlock } from '../../modules/core/src/layers/media/internal/s3tc.js';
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

test('ATI1 replicates the unsigned BC4 channel into RGBA on both feature tiers', ()=>{
    /** @type {any} */
    const core = make();
    for (const bc of [0, 1])
    {
        const ptr = core.create_image(bc+1, 16, 8, 1, 3, 2, 0, D3DFMT.ATI1, 1, bc);
        assert.ok(ptr > 0);
        const t = new Uint32Array(core.memory.buffer, ptr, 14);
        assert.deepEqual([t[8], t[9], t[10], t[12]], [2, 4, 8, 11]);
    }
    const input = new Uint8Array(core.memory.buffer, core.texels(), 40);
    for (let i = 0; i < input.length; i++) input[i] = (i * 13 + 19) & 255;
    assert.ok(core.convert_texels(11, 2, 2, 15) < 0);
    const ptr = core.convert_texels(11, 2, 2, 20);
    assert.ok(ptr > 0);
    const pixels = new Uint8Array(core.memory.buffer, ptr, 256);
    for (let y = 0; y < 2; y++)
    {
        for (let x = 0; x < 2; x++)
        {
            const values = decodeAlphaBlock(input, y * 20 + x * 8);
            for (let i = 0; i < 16; i++)
            {
                const at = ((y*4+(i>>2))*8+x*4+(i&3))*4;
                assert.deepEqual([...pixels.subarray(at, at+4)], Array(4).fill(values[i]));
            }
        }
    }
});

test('ATI2 and DXT5 agree with JS for every pair of endpoints and all eight selectors', ()=>{
    /** @type {any} */
    const core = make();
    const cols = 1024, rows = 16, pitch = cols * 16;
    const input = new Uint8Array(core.memory.buffer, core.texels(), rows * pitch);
    const values = new Uint8Array(16), levels = new Uint8Array(8);
    const selectors = [0x88, 0xc6, 0xfa, 0x88, 0xc6, 0xfa];
    for (let start = 0; start < 65536; start += cols * rows)
    {
        for (let i = 0; i < cols * rows; i++)
        {
            const off = i*16, pair = start+i;
            input[off] = input[off+9] = pair & 255;
            input[off+1] = input[off+8] = pair >>> 8;
            input.set(selectors, off+2);
            input.set(selectors, off+10);
        }
        for (const mode of [10, 9])
        {
            const ptr = core.convert_texels(mode, cols, rows, pitch);
            assert.ok(ptr > 0);
            const out = new Uint8Array(core.memory.buffer, ptr, rows * cols * 64);
            for (let i = 0; i < cols * rows; i++)
            {
                const base = Math.floor(i/cols)*cols*64 + (i%cols)*16;
                decodeAlphaBlock(input, i*16, values, levels);
                for (let k = 0; k < 8; k++)
                {
                    const at = base+(k>>2)*cols*16+(k&3)*4;
                    assert.equal(out[at+(mode===10?1:3)], values[k]);
                    if (mode === 10)
                    {
                        assert.equal(out[at+2], 255);
                        assert.equal(out[at+3], 255);
                    }
                }
                if (mode === 10)
                {
                    decodeAlphaBlock(input, i*16+8, values, levels);
                    for (let k = 0; k < 8; k++)
                    {
                        assert.equal(out[base+(k>>2)*cols*16+(k&3)*4], values[k]);
                    }
                }
            }
        }
    }
});
