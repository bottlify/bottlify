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
import { coreAlone } from './d3d9-core-alone.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>
    [m.name, ()=>assert.fail('Shader translation should never call the GPU')]));
const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);

/** @param {any} words */
function compile(words, layout = 0){
    new Uint32Array(core.memory.buffer, core.token_input(), words.length).set(words);
    const length = core.compile_shader(words.length, layout);
    const meta = new Uint32Array(core.memory.buffer, core.wgsl_meta(), 41).slice();
    const text = length > 0 ? new TextDecoder().decode(
        new Uint8Array(core.memory.buffer, core.wgsl(), length)) : '';
    return { length, meta, text };
}

const sample = [66, 0xb00f0000]; // tex t0
const pad = [71, 0xb00f0001, 0xb0e40000]; // texm3x2pad t1, t0
const depth = [84, 0xb00f0002, 0xb0e40000]; // texm3x2depth t2, t0
const color = [1, 0x800f0000, 0xb0e40000]; // mov r0, t0
/** @param {...number[]} ops */
const ps = (...ops)=>[0xffff0103, ...sample, ...ops.flat(), ...color, 65535];

test('TEXM3x2DEPTH divides the first dot by the second and writes one for zero', ()=>{
    const words = ps(pad, depth);
    const ref = translateShader(parseShader(words));
    assert.equal(ref.error, null);
    assert.ok(ref.wgsl.includes('let _row1 = dot(in.t1.xyz, t0.xyz);'));
    assert.ok(ref.wgsl.includes('select(clamp(_row1 / dot(in.t2.xyz, t0.xyz), 0.0, 1.0),'
        + ' 1.0, dot(in.t2.xyz, t0.xyz) == 0.0)'));
    for (const minor of [1, 2, 3])
    {
        for (const layout of [0, 0x10000])
        {
            const { length, meta, text } = compile([0xffff0100 + minor, ...words.slice(1)], layout);
            assert.ok(length > 0, 'compile_shader returned ' + length);
            assert.deepEqual([...meta.slice(0, 4)], [0, 1, 4, 0x10001]);
            assert.equal(meta[8], 0x180200);
            assert.equal(meta[40], 0b11100);
            assert.ok(meta[6] & (1 << (84 - 64)));
            assert.match(text, /@builtin\(frag_depth\) depth:f32/);
            assert.ok(text.includes('let row3=dot(arg.t1.xyz,r16.xyz);'));
            assert.ok(text.includes('let src=r16; let last=dot(arg.t2.xyz,src.xyz);'));
            assert.ok(text.includes('if(last==0.0){o9_0=vec4f(1.0);}else{'
                + 'o9_0=vec4f(saturate(row3/last));}'));
            assert.match(text, /result\.depth=o9_0\.x;/);
            assert.doesNotMatch(text, /var (tex[12]|samp[12]|r1[78]):/);
        }
    }
});

test('depth consumes its row, leaving normal texture matrix instructions independent', ()=>{
    const { text, meta } = compile(ps(pad, depth, pad, [72, 0xb00f0003, 0xb0e40000]));
    assert.ok(text.includes('saturate(row3/last)'));
    assert.ok(text.includes('let s0=vec4f(row9,last,0.0,0.0);'));
    assert.ok(text.includes('textureSample(tex3,samp3,s0.xy)'));
    assert.deepEqual([...meta.slice(8, 8 + meta[1])], [0x180200, 0x180203]);
});

test('depth preserves the original destination and each source modifier', ()=>{
    const words = [0xffff0103, ...sample,
        71, 0xb00f0001, 0xb4e40000, 84, 0xb00f0002, 0xb1e40000,
        1, 0x800f0000, 0xb0e40002, 65535];
    const { text } = compile(words);
    assert.ok(text.includes('let row3=dot(arg.t1.xyz,(r16*2.0-vec4f(1.0)).xyz);'));
    assert.ok(text.includes('let src=(-r16); let last=dot(arg.t2.xyz,src.xyz);'));
    assert.ok(text.includes('let s0=arg.t2;'));
    assert.doesNotMatch(text, /var r18:/);
});

test('depth without an explicit mov r0 still has the implicit SM1 color output', ()=>{
    const { text, meta } = compile([0xffff0103, ...sample, ...pad, ...depth, 65535]);
    assert.equal(meta[3], 0x10001);
    assert.match(text, /var r0:vec4f;/);
    assert.match(text, /var o8_0:vec4f/);
    assert.ok(text.includes('o8_0=r0;'));
});

test('TEXM3x2DEPTH rejects malformed rows, invalid destinations and other shader models', ()=>{
    for (const words of [
        ps(depth), ps(pad, pad, depth), ps(pad, depth, depth), ps(pad, depth, pad),
        ps(pad, [84, 0x800f0002, 0xb0e40000]), ps(pad, [84, 0xb00f0004, 0xb0e40000]),
        [0xffff0104, ...pad, ...depth, ...color, 65535],
        [0xfffe0101, ...depth, 1, 0xc00f0000, 0xa0e40000, 65535],
        [0xffff0200, 0x02000054, 0xb00f0002, 0xb0e40000,
            0x02000001, 0x800f0800, 0xa0e40000, 65535],
    ])
    {
        assert.ok(compile(words).length < 0, words.map(n=>n.toString(16)).join(' '));
    }
});
