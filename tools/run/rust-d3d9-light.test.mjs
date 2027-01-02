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
/** @param {any} id */
const vs = id=>record('SetVertexShader', id);
/** @param {any} id */
const ps = id=>record('SetPixelShader', id);
const draw = record('DrawPrimitiveUP', 5, 2, 1, 16, ...[-1, 1].flatMap(x=>
    [-1, 1].flatMap(y=>[word(x), word(y), word(0.1), 0x80ffff02])));

/** @param {...any} calls */
function run(...calls){
    const records = [record('SetFVF', 0x42), record('SetRenderState', 137, 0),
        record('BeginScene'), ...calls, record('EndScene')];
    /** @type {any[]} */
    const draws = [];
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>[m.name, ()=>{}]));
    gpu.draw = (/** @type {any} */ ...a)=>{
        const words = new Uint32Array(core.memory.buffer, core.input() + a[6], 112);
        draws.push({ cascade: Boolean(a[0] >>> 31), chain: Boolean(a[0] & 0x40000000),
            factor: words[83], first: words[81] & 255, second: words[100] & 255 });
    };
    const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
    assert.equal(core.reset(64, 64), 0);
    assert.equal(core.register_shader(11, 0, 0, 0, 1, 0), 0);
    assert.equal(core.register_shader(12, 1, 0, 0, 0, 0), 0);
    assert.ok(core.create_image(15, 2, 2, 1, 1, 2, 0, 21, 0, 0) > 0);
    const words = Uint32Array.from(records.flat());
    new Uint32Array(core.memory.buffer, core.input(), words.length).set(words);
    assert.equal(core.replay(words.byteLength), records.length);
    return draws;
}

test('untextured VS uses the same fixed color stages as FVF, PS retains its own constants', ()=>{
    const draws = run(record('SetRenderState', 60, 0xff404040),
        state(0, 1, 7), state(0, 2, 0), state(0, 3, 4), state(1, 1, 4), state(1, 2, 3),
        state(1, 3, 1),
        draw, vs(11), draw, ps(12), draw, ps(0), record('SetRenderState', 60, 0xff208040),
        draw, vs(0), draw);
    assert.deepEqual(draws.map(d=>d.cascade), [false, true, false, true, false]);
    // The third, its pixels a shader's, has no colour stages in its block.
    assert.deepEqual(draws.filter((_, k)=>k !== 2).map(d=>d.factor),
        [0xff404040, 0xff404040, 0xff208040, 0xff208040]);
    assert.deepEqual([draws[1].first, draws[1].second], [7, 4]);
});

test('VS skips the empty cascade for defaults, and keeps sampled stages on the textured path', ()=>{
    const draws = run(vs(11), draw, state(0, 1, 2), state(0, 2, 3), draw,
        record('SetTexture', 0, 15), draw, record('SetTexture', 0, 0), draw,
        state(1, 1, 2), state(1, 2, 1), state(2, 1, 2), state(2, 2, 1), draw,
        record('SetTexture', 2, 15), draw, state(0, 1, 1), draw);
    assert.deepEqual(draws.map(d=>d.cascade), [false, true, false, true, true, false, false]);
    assert.deepEqual(draws.map(d=>d.chain), [false, false, false, false, true, false, false]);
});
