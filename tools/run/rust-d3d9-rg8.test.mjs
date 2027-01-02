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

test('ATI2 decodes to two bytes per texel with and without hardware BC5', ()=>{
    /** @type {any} */
    const core = make();
    for (const bc of [0, 1])
    {
        const ptr = core.create_image(1+bc, 18, 7, 1, 3, 2, 0, D3DFMT.ATI2, 1, bc);
        assert.ok(ptr > 0);
        const t = new Uint32Array(core.memory.buffer, ptr, 14);
        assert.deepEqual([t[8], t[9], t[10], t[12]], [17, 4, 16, 12]);
    }
    assert.equal(core.converted_unit(12), 2);
    const input = new Uint8Array(core.memory.buffer, core.texels(), 80);
    for (let i = 0;i<80;i++) input[i] = (i*103+18)&255;
    input.set([1, 243, 36, 73, 146, 36, 73, 146, 17, 17, 0, 0, 0, 0, 0, 0], 40);
    assert.ok(core.convert_texels(12, 2, 2, 31)<0);
    const ptr = core.convert_texels(12, 2, 2, 40);
    assert.ok(ptr>0);
    const out = new Uint8Array(core.memory.buffer, ptr, 128);
    for (let i = 0;i<4;i++)
    {
        for (let c = 0;c<2;c++)
        {
            const expected = decodeAlphaBlock(input, (i>>1)*40+(i&1)*16+8*c);
            for (let k = 0;k<16;k++)
            {
                const offset = ((i>>1)*4+(k>>2))*16+8*(i&1)+2*(k&3)+c;
                assert.equal(out[offset], expected[k]);
                if (i===2)
                {
                    assert.equal(out[offset], c?17:146);
                }
            }
        }
    }
});

test('ATI2 RG8 covers all endpoint combinations and selectors in both channels', ()=>{
    /** @type {any} */
    const core = make();
    const cols = 1024, rows = 16, pitch = cols*16;
    const input = new Uint8Array(core.memory.buffer, core.texels(), rows*pitch);
    const selectors = [0x88, 0xc6, 0xfa, 0x88, 0xc6, 0xfa];
    const expected = new Uint8Array(16), levels = new Uint8Array(8);
    for (let start = 0;start<65536;start += cols*rows)
    {
        for (let i = 0;i<cols*rows;i++)
        {
            const off = i*16, pair = start+i;
            input[off] = input[off+9] = pair&255;
            input[off+1] = input[off+8] = pair>>>8;
            input.set(selectors, off+2);
            input.set(selectors, off+10);
        }
        const ptr = core.convert_texels(12, cols, rows, pitch);
        assert.ok(ptr>0);
        const out = new Uint8Array(core.memory.buffer, ptr, rows*cols*32);
        for (let i = 0;i<cols*rows;i++)
        {
            for (let c = 0;c<2;c++)
            {
                const base = Math.floor(i/cols)*cols*32+(i%cols)*8;
                decodeAlphaBlock(input, i*16+c*8, expected, levels);
                for (let k = 0;k<16;k++)
                {
                    const at = base+(k>>2)*cols*8+(k&3)*2+c;
                    assert.equal(out[at], expected[k]);
                }
            }
        }
    }
});
