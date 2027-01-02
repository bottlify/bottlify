/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { pixel } from './d3d9-sample-scenes.mjs';
import { coreAlone } from './d3d9-core-alone.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));

function compiler(){
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>
        [m.name, ()=>assert.fail('unexpected ' + m.name)]));
    const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
    return (/** @type {any} */ tokens, /** @type {number} */ style, special = true)=>{
        new Uint32Array(core.memory.buffer, core.token_input(), tokens.length).set(tokens);
        const styles = new Uint32Array(core.memory.buffer, core.style_input(), 16);
        styles.fill(0);
        styles[0] = style;
        const size = core.compile_shader(tokens.length, special ? 0x10000 : 0);
        if (size <= 0)
        {
            return { size };
        }
        const code =
            new TextDecoder().decode(new Uint8Array(core.memory.buffer, core.wgsl(), size));
        const first = new Uint32Array(core.memory.buffer, core.wgsl_meta(), 9)[8];
        return { size, code, kind: first >>> 8 & 255 };
    };
}

for (const volume of [true, false])
{
    const kind = volume ? 2 : 4;
    test('a ' + (volume ? '2D texture under a volume' : 'volume under a 2D')
        + ' sampler uses the bound texture dimension', ()=>{
        const compile = compiler();
        const tokens = pixel(volume);
        const shape = kind << 24;
        const result = compile(tokens, shape);
        assert.equal(result.kind, kind);
        assert.match(result.code, volume ? /tex0:texture_2d<f32>/ : /tex0:texture_3d<f32>/);
        assert.match(result.code, volume ? /textureSample\(tex0,samp0,s0\.xy\)/
            : /textureSample\(tex0,samp0,s0\.xyz\)/);
        // Reusing the unstyled variant must select the original declaration.
        assert.equal(compile(tokens, shape, false).kind, volume ? 4 : 2);
    });

    test('TEXLDL strips the ' + kind + ' dimension tag before computing the LOD correction', ()=>{
        const compile = compiler();
        const result = compile(pixel(volume, 95), (kind << 24) | (3 << 7));
        assert.equal(result.kind, kind);
        assert.match(result.code, /textureSampleLevel\(tex0,samp0,s0\.xyz?,s0\.w-3\.0\)/);
    });
}

test('invalid dimension overrides and cubes are rejected by Rust', ()=>{
    const compile = compiler();
    for (const n of [1, 2, 3, 5, 255])
    {
        assert.ok(compile(pixel(false), n << 24).size < 0);
    }
    const cube = pixel(true);
    cube[11] = 0x98000000;
    assert.ok(compile(cube, 4 << 24).size < 0);
});
