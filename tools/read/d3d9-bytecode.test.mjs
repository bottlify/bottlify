/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { readFileSync } from 'node:fs';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createDecoderCheck } from './d3d9-bytecode.mjs';
import { bytecodeHooks } from '../run/rust-d3d9-bytecode.mjs';

const vs = 0xfffe0300;
const ps = 0xffff0200;
const end = 65535;
const { compare, decode } = createDecoderCheck();

test('skips comments and preserves untyped literals, usage and sampler declaration', ()=>{
    assert.equal(compare([ps, 0x0002fffe, end, 0x1234,
        0x0200001f, 0x90000000, 0xa00f0800,
        0x0200001f, 0x80020005, 0x900f0000,
        0x05000051, 0xa00f0000, end, 0xdeadbeef, 0, 1,
        0x0200002f, 0xe00f0800, 1, end]), 4);
    assert.equal(compare([ps, 0, end]), 1);
});

test('relative addresses, predication, masks, modifiers and four operands', ()=>{
    assert.equal(compare([vs, 0x03000001, 0x80150000, 0xa0e42001, 0xb0000000,
        0x13000001, 0x800f0000, 0xb0001000, 0x91e40000, end]), 2);
    assert.equal(compare([ps, 0x0500005d, 0x800f0000, 0x90e40000, 0xa0e40801,
        0x80e40002, 0x80e40003, end]), 1);
});

test('SM1 implicit a0, phase, coissue and model-dependent tex', ()=>{
    assert.equal(compare([0xfffe0101, 1, 0x800f0000, 0xa0e42004, end]), 1);
    assert.equal(compare([0xffff0103, 66, 0xb00f0000, end]), 1);
    assert.equal(compare([0xffff0104, 66, 0x800f0000, 0xb0e40000,
        0xfffd, 0x40000001, 0x800f0001, 0x80e40000, end]), 3);
});

test('malformed tokens stop at the current stream boundary and do not poison reuse', ()=>{
    for (const [code, words] of [
        [1, []], [1, [0xffff0400, end]], [2, [vs, 0x100, end]],
        [3, [ps, 0x0003fffe, end]], [3, [vs, 0x02000001, 0x800f0000, 0xa0e42004, end]],
        [4, [vs, 0x02000001, 42, 0xa0e40000, end]], [5, [vs, 0]],
        [6, [ps, 0x06000001, ...Array(6).fill(0x80000000), end]],
    ])
    {
        const status = decode(words);
        assert.ok(status < 0);
        assert.equal(-status%8, code);
        assert.equal(compare([vs, end]), 0);
    }
    assert.throws(()=>decode(new Uint32Array(65537)), RangeError);
});

test('test server removes only the D3D9 parser and rejects an unknown source layout', ()=>{
    const path = '/src/layers/graphics/d3d9/shader.js';
    const js = readFileSync(new URL('../../modules/core'+path, import.meta.url), 'utf8');
    assert.equal(bytecodeHooks.script('/other/shader.js', js), js);
    assert.throws(()=>bytecodeHooks.script(path, ''), /reader has changed/);
    const wasm = bytecodeHooks.script(path, js);
    assert.match(wasm, /return readRust\(tokens, room\)/);
    assert.doesNotMatch(wasm, /const info = OPCODE_INFO/);
    assert.match(wasm, /export function validateShader/);
});
