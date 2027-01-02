/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { record, word } from './d3d9-scenes.mjs';
import { coreAlone } from '../lib/d3d9-core-alone.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
/** @param {number} stage @param {number} key @param {number} value */
const state = (stage, key, value)=>record('SetTextureStageState', stage, key, value);
/** @param {number} stage @param {number} id */
const texture = (stage, id)=>record('SetTexture', stage, id);
const draw = record('DrawPrimitiveUP', 5, 2, 1, 16, ...[-1, 1].flatMap(x=>
    [-1, 1].flatMap(y=>[word(x), word(y), word(0.1), 0x80ffff02])));
/** @param {number} i @param {number} color */
const constant = (i, color)=>[state(i, 1, 2), state(i, 2, 6), state(i, 32, color)];
const header = [record('SetFVF', 0x42), record('SetRenderState', 137, 0), record('BeginScene')];
const start = 128 + 8*4 + 8*16;

/** @param {...any} calls */
function run(...calls){
    const records = [...header, ...calls, record('EndScene')];
    /** @type {any[]} */
    const draws = [];
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>[m.name, ()=>{}]));
    gpu.draw = (/** @type {any[]} */ ...args)=>{
        const buffer = core.memory.buffer;
        const values = new Uint32Array(buffer, core.input() + args[6], start+56);
        const bindings = new Uint32Array(buffer, args[20], 112);
        draws.push(
            { bank: values.slice(), ids: bindings.slice(5, 13), bits: bindings.slice(25, 33) });
    };
    const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
    assert.equal(core.reset(64, 64), 0);
    for (const [id, format] of [[11, 60], [12, 21], [13, 21]])
    {
        assert.ok(core.create_image(id, 1, 1, 1, 1, 2, 0, format, 1, 0) > 0);
    }
    const words = Uint32Array.from(records.flat());
    new Uint32Array(core.memory.buffer, core.input(), words.length).set(words);
    assert.equal(core.replay(words.byteLength), records.length);
    return draws;
}

test('a late bump pair uses the two physical samplers and four logical combiners', ()=>{
    const [{ bank, ids }] = run(...constant(0, 0x01234567), state(0, 28, 5),
        texture(1, 11), state(1, 1, 22), state(1, 7, word(1)), state(1, 11, 3),
        texture(2, 12), state(2, 1, 2), state(2, 2, 2), state(2, 11, 5),
        state(3, 1, 2), state(3, 2, 5), draw);
    assert.deepEqual([...ids.slice(0, 2)], [11, 12]);
    assert.equal(bank[20] >>> 8, 4);
    assert.equal(bank[92], word(1));
    assert.deepEqual([bank[128], bank[132]], [3, 5]);
    assert.equal(bank[start+2], 0x01234567);
    assert.equal(bank[start+3] & 15, 5);
    assert.equal(bank[start+4] & 255, 22);
    assert.deepEqual([0, 1, 2, 3].map(i=>bank[start + 4*i + 3] >>> 8), [0, 1, 2, 0]);
    assert.equal(bank[start+12] & 65535, 0x502);
});

test('the eighth constant is dynamic and the first disabled stage ends a chain', ()=>{
    const banks = run(...Array.from({ length: 8 }, (_, i)=>constant(i, 0x10203040+i)).flat(),
        draw, state(7, 32, 0xfffedcba), draw, state(2, 1, 1), draw).map(d=>d.bank);
    assert.deepEqual(banks.map(b=>b[20] >>> 8), [8, 8, 0]);
    assert.deepEqual(banks.slice(0, 2).map(b=>b[start + 7*4 + 2]), [0x10203047, 0xfffedcba]);
});

test('late texture and sampler updates remap per draw without changing the saved stage', ()=>{
    const calls = Array.from({ length: 5 }, (_, i)=>constant(i, 0)).flat();
    const [a, b, c, d] = run(...calls, texture(4, 12), state(4, 2, 2), draw,
        texture(4, 13), draw, record('SetSamplerState', 4, 1, 3), draw,
        texture(1, 11), draw);
    assert.deepEqual([a, b, c, d].map(item=>item.ids[0]), [12, 13, 13, 11]);
    assert.equal(c.bits[0] & 3, 3);
    assert.equal(d.ids[1], 13);
    assert.equal(d.bits[1] & 3, 3);
    assert.equal(d.bank[105] & 3, 3);
});

test('the combiner bank follows enabled clip planes and the first plane remains intact', ()=>{
    const [{ bank }] = run(record('SetClipPlane', 0, 1, word(1), 0, 0, 0),
        record('SetRenderState', 152, 1), ...constant(0, 7), ...constant(1, 10),
        ...constant(2, 11), draw);
    assert.equal(bank[start], word(1));
    assert.equal(bank[start + 24 + 2], 7);
    assert.equal(bank[start + 24 + 10], 11);
});
