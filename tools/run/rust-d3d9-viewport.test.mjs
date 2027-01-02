/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { FrameCommands } from '../../modules/core/src/layers/graphics/d3d8/frame-commands.js';
import { machine, PARAMETERS } from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { runCommands } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { record, scenes, word } from './d3d9-scenes.mjs';
import { coreAlone } from '../lib/d3d9-core-alone.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
/** @type {any} */
const gradient = scenes.find(scene=>scene.name === 'gradient');
/**
 * @param {number} x @param {number} y @param {number} w @param {number} h @param {number} near
 * @param {number} far
 */
const viewport = (x, y, w, h, near, far)=>
    record('SetViewport', 1, x, y, w, h, word(near), word(far));

/** @param {number} w @param {number} h */
function fixture(w, h){
    /** @type {any} */
    const out = {};
    assert.equal(createDirect3D9(machine({}).services).CreateDevice({
        ...PARAMETERS, backBufferWidth: w, backBufferHeight: h }, out), 0);
    /** @type {any[]} */
    const draws = [];
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(m=>[m.name, ()=>{}]));
    /** @type {any[]} */
    const reversed = [];
    /** @type {any[]} */
    const clears = [];
    /** @type {any[]} */
    const comparisons = [];
    gpu.clear = (/** @type {any[]} */ ...args)=>{ clears.push(args[5]); };
    gpu.clear_rect = (/** @type {any[]} */ ...args)=>{
        clears.push(new Float32Array(core.memory.buffer, core.input()+args[6]+16, 1)[0]);
    };
    gpu.draw = (/** @type {any} */ ...args)=>{
        comparisons.push((args[0] >>> 7) & 15);
        draws.push(args.slice(7, 13));
        const flags = new Uint32Array(core.memory.buffer, core.input()+args[6]+80, 1)[0];
        reversed.push(Boolean(flags & 4));
    };
    const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
    assert.equal(core.reset(w, h), 0);
    /** @param {any} bytes */
    const replay = bytes=>{
        new Uint8Array(core.memory.buffer, core.input(), bytes.length).set(bytes);
        return core.replay_objects(bytes.length, 0);
    };
    return { device: out.device, draws, reversed, replay, clears, comparisons };
}

test('Wine visual and d3d9ex viewport records use JS depth clamping and retain XY mapping', ()=>{
    for (const [x, y, w, h, min, max, lo, hi] of [
        [0, 0, 640, 480, 0, 7.5, 0, 1],
        [10, 20, 800, 600, 2, 3, 1, 1],
        [5, 0, 640, 480, -2, 0.75, 0, 0.75],
        [0, 0, 640, 480, 0.75, 0.25, 0.75, Math.fround(0.751)],
        [0, 0, 640, 480, 0, 0, 0, Math.fround(0.001)],
        [0, 0, 640, 480, 0.5, 0, 0.5, Math.fround(0.501)],
        [0, 0, 640, 480, 1, 1, 1, 1],
        [0, 0, 640, 480, 0.9998, 0, Math.fround(0.9998), 1],
        [0, 0, 640, 480, -0.0005, -1, 0, Math.fround(Math.fround(-0.0005) + 0.001)],
        [0, 0, 640, 480, -2, -3, 0, 0],
        [0, 0, 640, 480, 0.5, 0.50001, 0.5, Math.fround(0.50001)],
    ])
    {
        const { device, draws, reversed, replay } = fixture(w, h);
        const bytes = gradient.bytes.slice();
        const words = viewport(x, y, w, h, min, max);
        new Uint32Array(bytes.buffer).set(words);
        assert.equal(runCommands(device, bytes.subarray(0, words.length * 4), [], assert.fail), 1);
        assert.equal(replay(bytes), gradient.calls);
        assert.deepEqual(draws, [[x, y, w, h, lo, hi]]);
        assert.deepEqual(reversed, [false]);
        const js = new FrameCommands();
        js.viewport({ x, y, width: w, height: h,
            minDepth: Math.fround(min), maxDepth: Math.fround(max) });
        const { rect } = js.last;
        /** @param {any} z */
        const clamp = z=>Math.fround(Math.min(1, Math.max(0, z)));
        assert.deepEqual(draws[0].slice(4), [clamp(rect.minDepth), clamp(rect.maxDepth)]);
    }
});

test('range changes within one batch update depth endpoints without inverting clip Z', ()=>{
    const { draws, reversed, replay } = fixture(640, 480);
    const normal = gradient.bytes.slice();
    new Uint32Array(normal.buffer).set(viewport(0, 0, 640, 480, 0, 0.5));
    const inverted = normal.slice();
    new Uint32Array(inverted.buffer).set(viewport(0, 0, 640, 480, 0.5, 0));
    const run = Uint8Array.from([...normal, ...inverted, ...normal]);
    assert.equal(replay(run), 3*gradient.calls);
    assert.deepEqual(reversed, [false, false, false]);
    assert.deepEqual(draws.map(row=>row.slice(4)), [[0, 0.5], [0.5, Math.fround(0.501)], [0, 0.5]]);
});

test('Wine test_viewport brackets the depth of a Z=1 quad with GREATER and LESS', ()=>{
    const { draws, reversed, replay, clears, comparisons } = fixture(640, 480);
    const quad = record('DrawPrimitiveUP', 5, 2, 1, 12,
        ...[-1.5, 0.5].flatMap(x=>[-0.5, 0.5].flatMap(y=>[word(x), word(y), word(1)])));
    const commands = [record('SetRenderState', 137, 0), record('SetRenderState', 7, 1),
        record('SetFVF', 2)];
    const expected = [];
    for (const [x, y, w, h, min, target] of [
        [0, 0, 640, 480, 0, 0.001], [0, 0, 640, 480, 0.5, 0.501],
        [0, 0, 320, 240, 0, 0.001], [0, 0, 1280, 960, 0, 0.001],
        [0, 0, 2000, 1600, 0, 0.001], [100, 100, 640, 480, 0, 0.001],
        [0, 0, 8192, 8192, 0, 0.001],
    ])
    {
        const far = Math.fround(target);
        for (const comparison of [5, 2])
        {
            const offset = Math.fround(0.0001) * (comparison === 5 ? -1 : 1);
            commands.push(record('Clear', 0, 0, 3, 0xff000000, word(far + offset), 0));
            if (comparison === 5)
            {
                commands.push(viewport(x, y, w, h, min, 0));
            }
            commands.push(record('SetRenderState', 23, comparison),
                record('BeginScene'), quad, record('EndScene'));
            expected.push([x, y, w, h, min, far]);
        }
    }
    assert.equal(replay(new Uint8Array(Uint32Array.from(commands.flat()).buffer)), commands.length);
    assert.deepEqual(draws, expected);
    assert.ok(!reversed.some(Boolean));
    assert.equal(clears.length, draws.length);
    for (let i = 0; i < draws.length; i += 2)
    {
        assert.deepEqual(comparisons.slice(i, i + 2), [5, 2]);
        assert.ok(draws[i][5] > clears[i] && draws[i + 1][5] < clears[i + 1]);
    }
});

test('bad viewport rejects the batch before publishing state or drawing', ()=>{
    const { draws, replay } = fixture(640, 480);
    for (const bad of [viewport(0, 0, 0, 1, 0, 1), viewport(0, 0, 1, 0, 0, 1),
        viewport(0, 0, 1, 1, NaN, 1), viewport(0xffffffff, 0, 2, 1, 0, 1)])
    {
        const bytes = Uint32Array.from([...viewport(1, 1, 40, 40, 0.25, 0.75), ...bad]);
        assert.equal(replay(new Uint8Array(bytes.buffer)), -1);
    }
    assert.equal(replay(gradient.bytes.subarray(36)), gradient.calls - 1);
    assert.deepEqual(draws, [[0, 0, 640, 480, 0, 1]]);
});
