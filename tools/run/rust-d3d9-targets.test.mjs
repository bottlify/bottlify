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
/** @param {number} slot @param {number} id */
const rt = (slot, id)=>record('SetRenderTarget', slot, id);
/** @param {any} id */
const depth = id=>record('SetDepthStencilSurface', id);
/** @param {number} w @param {number} h */
const view = (w, h)=>record('SetViewport', 1, 0, 0, w, h, word(0), word(1));
/** @param {any} flags */
const clear = flags=>record('Clear', 0, 0, flags, 0x80402010, word(0.5), 0);
const draw = record('DrawPrimitiveUP', 5, 2, 1, 16, ...[-1, 1].flatMap(x=>
    [-1, 1].flatMap(y=>[word(x), word(y), word(0.1), 0x80ffff02])));

/** @param {...any} calls */
function run(...calls){
    const records = [record('SetFVF', 0x42), record('SetRenderState', 137, 0),
        record('BeginScene'), ...calls, record('EndScene')];
    /** @type {any[]} */
    const draws = [];
    /** @type {any[]} */
    const clears = [];
    /** @type {any[]} */
    const partials = [];
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>[m.name, ()=>{}]));
    gpu.draw = (/** @type {any} */ ...a)=>{
        const words = new Uint32Array(core.memory.buffer, core.input() + a[6], 21);
        const ps = new Float32Array(core.memory.buffer, core.input() + a[21], 4);
        draws.push({ mask: a[0] >>> 12 & 15, mode: words[20] >>> 1 & 3,
            pixel: a[19] ? ps[2] : null, viewport: a.slice(7, 11), scissor: a.slice(13, 17) });
    };
    gpu.clear = (/** @type {any[]} */ ...a)=>clears.push(a.slice(1, 5).map(x=>Math.round(x * 255)));
    gpu.clear_rect = (/** @type {any[]} */ ...a)=>partials.push(a.slice(2, 6));
    const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
    assert.equal(core.reset(64, 64), 0);
    assert.equal(core.default_surfaces(1, 2), 0);
    assert.equal(core.register_shader(20, 1, 0, 0, 0, 0), 0);
    for (const [id, w, h, fmt] of [[11, 1, 1, 21], [12, 1, 2, 21], [13, 4, 4, 75],
        [14, 32, 32, 0x4c4c554e], [15, 32, 32, 22], [16, 32, 32, 50], [17, 32, 32, 51]])
    {
        assert.ok(core.create_image(id, w, h, 1, 1, 1, fmt === 75 ? 2 : 1, fmt, 0, 0) > 0);
    }
    const words = Uint32Array.from(records.flat());
    new Uint32Array(core.memory.buffer, core.input(), words.length).set(words);
    assert.equal(core.replay(words.byteLength), records.length);
    return { draws, clears, partials };
}

test('clear uses requested attachments and viewport for mixed-size MRT', ()=>{
    const { clears, partials } = run(rt(0, 11), rt(1, 12), depth(13), view(1, 1), clear(1),
        view(1, 2), clear(1), clear(3), view(64, 64), clear(3));
    assert.deepEqual(partials, [[0, 0, 1, 1], [0, 0, 1, 2]]);
    assert.equal(clears.length, 2);
});

test('NULL resets the viewport, then uses the depth surface for raster bounds', ()=>{
    const { draws } = run(rt(0, 14), draw, view(56, 48), draw, depth(13), draw,
        depth(2), draw, rt(0, 15), view(56, 48), draw);
    assert.deepEqual(draws[0].viewport, [0, 0, 32, 32]);
    assert.deepEqual(draws.map(d=>d.scissor.slice(2)),
        [[32, 32], [56, 48], [4, 4], [56, 48], [32, 32]]);
});

test('primary target alpha and luminance depend on D3D format, independent of write mask state',
    ()=>{
        const { draws, clears } = run(rt(0, 15), clear(1), draw, rt(0, 16), clear(1), draw,
            rt(0, 17), clear(1), draw, rt(0, 1), clear(1), draw,
            record('SetRenderState', 168, 9), rt(0, 15), draw, rt(0, 1), draw);
        assert.deepEqual(draws.map(d=>d.mask), [7, 7, 15, 15, 1, 9]);
        assert.deepEqual(draws.map(d=>d.mode), [0, 2, 2, 0, 0, 0]);
        assert.deepEqual(clears, [[64, 32, 16, 255], [64, 64, 64, 255],
            [64, 64, 64, 128], [64, 32, 16, 128]]);
    });

test('pixel constants change when the same shader switches target encoding', ()=>{
    const { draws } = run(record('SetPixelShader', 20), draw, rt(0, 16), draw, rt(0, 15), draw,
        record('SetRenderState', 194, 1), draw, rt(0, 16), draw, rt(0, 1), draw);
    assert.deepEqual(draws.map(d=>d.pixel), [0, 2, 0, 1, 3, 1]);
});
