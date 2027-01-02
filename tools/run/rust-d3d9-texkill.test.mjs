/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseShader } from '../../modules/core/src/layers/graphics/d3d9/shader.js';
import { translateShader } from '../../modules/core/src/layers/graphics/d3d9/wgsl.js';
import { coreAlone } from '../lib/d3d9-core-alone.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>
    [m.name, ()=>assert.fail('Shader translation should never call the GPU')]));
const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);

/** @param {any} words */
function compile(words){
    new Uint32Array(core.memory.buffer, core.token_input(), words.length).set(words);
    const length = core.compile_shader(words.length, 0);
    if (length <= 0)
    {
        return length;
    }
    return new TextDecoder().decode(new Uint8Array(core.memory.buffer, core.wgsl(), length));
}

/** @param {number} version @param {number} mask */
function pixelShader(version, mask, texture = false){
    const legacy = version < 0xffff0200;
    return [version,
        ...(texture && !legacy ? [0x0200001f, 0x80000000, 0xb00f0000] : []),
        legacy ? 1 : 0x02000001, 0x800f0000, 0xa0e40000, // mov r0, c0
        legacy ? 65 : 0x01000041, (texture ? 0xb0000000 : 0x80000000) + (mask << 16),
        ...(legacy ? [] : [0x02000001, 0x800f0800, 0x80e40000]), // mov oC0, r0
        0xffff];
}

/**
 * Check the complete discard expression, including scalar vs vector comparison.
 *
 * @param {string} wgsl
 */
function discard(wgsl){
    assert.notEqual(typeof wgsl, 'number', 'TEXKILL compiler result ' + wgsl);
    return wgsl.replaceAll(/\s/g, '').match(/if\([^{};]+\)\{discard;\}/)?.[0];
}

for (const version of [0xffff0200, 0xffff0201, 0xffff0300])
{
    for (const texture of version === 0xffff0300 ? [false] : [false, true])
    {
        test('TEXKILL ' + version.toString(16) + (texture ? ' t0' : ' r0') + ' masks match JS',
            ()=>{
                for (let mask = 1; mask <= 15; mask++)
                {
                    const words = pixelShader(version, mask, texture);
                    const reference = translateShader(parseShader(words));
                    assert.equal(reference.error, null);
                    const expected = discard(reference.wgsl);
                    assert.ok(expected, 'JS discard for mask ' + mask);
                    assert.equal(discard(compile(words))?.replace('arg.t0', 'in.t0'), expected,
                        'mask ' + mask);
                }
            });
    }
}

test('SM1 TEXKILL always tests xyz of the original texture coordinate', ()=>{
    for (const mask of [1, 7, 8, 15])
    {
        const words = pixelShader(0xffff0101, mask, true);
        const expected = 'if(any(in.t0.xyz<vec3f(0.0))){discard;}';
        assert.equal(discard(translateShader(parseShader(words)).wgsl), expected);
        assert.equal(discard(compile(words))?.replace('arg.t0', 'in.t0'), expected);
    }
});

test('reject a zero component mask, a relative register and a vertex TEXKILL', ()=>{
    const relative = pixelShader(0xffff0200, 15);
    relative[4] = 0x02000041;
    relative[5] += 0x2000;
    relative.splice(6, 0, 0xb0000000);
    for (const words of [pixelShader(0xffff0200, 0), relative,
        [0xfffe0200, 0x01000041, 0x80010000, 0x02000001, 0xc00f0000, 0xa0e40000, 0xffff]])
    {
        assert.ok(compile(words) < 0);
    }
});
