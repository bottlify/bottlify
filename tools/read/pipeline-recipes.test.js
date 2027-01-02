/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { createFakeDevice } from '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js';
import { readyPipelines } from '../../modules/core/src/layers/graphics/webgpu/ready-pipelines.js';
import { createHere } from '../../modules/core/src/layers/graphics/d3d9-core/live/twin.fixture.mjs';
import { commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { foreignIn, recipeNumbers } from './pipeline-recipes.mjs';

const TOOL = fileURLToPath(new URL('./pipeline-recipes.mjs', import.meta.url));

/** What a run keeps of pipelines asked for, each `[vertex, pixel, stride, cull]`.
 * @param {[string, string, number, string][]} asked */
function keptOf(asked){
    const { device } = createFakeDevice();
    device.createRenderPipelineAsync ??= async()=>({});
    const ready = readyPipelines(device);
    const layout = device.createPipelineLayout({ bindGroupLayouts: [] });
    for (const [vertex, pixel, arrayStride, cullMode] of asked)
    {
        device.createRenderPipeline({ layout, primitive: { cullMode },
            vertex: { module: device.createShaderModule({ code: vertex }), entryPoint: 'v',
                buffers: [{ arrayStride, attributes: [] }] },
            fragment: { module: device.createShaderModule({ code: pixel }), entryPoint: 'p',
                targets: [{ format: 'rgba8unorm' }] } });
    }
    const body = ready.kept();
    assert.ok(body);
    return body;
}
/** @type {[string, string, number, string][]} */
const ASKED = [['secret vertex A', 'secret pixel A', 16, 'none'],
    ['secret vertex A', 'secret pixel B', 16, 'none'],
    ['secret vertex A', 'secret pixel B', 16, 'back'],
    ['secret vertex B', 'secret pixel A', 16, 'none'],
    ['secret vertex B', 'secret pixel A', 32, 'none']];

test('recipes are counted by shader, pair, layout and state', ()=>{
    const of = recipeNumbers([JSON.parse(new TextDecoder().decode(keptOf(ASKED)))]);
    assert.deepEqual([of.recipes, of.vertices, of.pixels, of.pairs, of.everyPair, of.states],
        [5, 2, 2, 3, 4, 2]);
    assert.deepEqual([of.layouts.one, of.layouts.two], [1, 1]);
    assert.deepEqual([of.statesAPair.one, of.statesAPair.two], [2, 1]);
    assert.deepEqual([of.pixelBlends, of.blends, of.pixelTexts.all], [2, 1, 0]);
    // The third and the last are of two modules and a pair there by then.
    assert.deepEqual(of.known, { modules: 2, pair: 2 });
    assert.deepEqual(of.guessed.slice(0, 2), [{ most: 1, recipes: 4 }, { most: 2, recipes: 5 }]);
});

test('the tool prints numbers, and nothing of a shader or its name', ()=>{
    const file = join(mkdtempSync(join(tmpdir(), 'recipes-')), 'body');
    const body = keptOf(ASKED);
    writeFileSync(file, body);
    const said = execFileSync(process.execPath, [TOOL, file]).toString();
    assert.match(said, /^recipes 5,/);
    assert.doesNotMatch(said, /secret/);
    const { texts } = JSON.parse(new TextDecoder().decode(body));
    Object.keys(texts).forEach(name=>assert.ok(!said.includes(name)));
});

test('what is no such body is not measured', ()=>{
    const file = join(mkdtempSync(join(tmpdir(), 'recipes-')), 'body');
    writeFileSync(file, '{}');
    const { status, stdout, stderr } = spawnSync(process.execPath, [TOOL, file]);
    assert.equal(status, 1);
    assert.equal(stdout.toString(), '');
    assert.match(stderr.toString(), /not measured/);
});

/** The list of a run that drew with shaders of its own, in the core in Rust. */
function listOf(){
    const gpu = createFakeDevice();
    const ready = readyPipelines(gpu.device);
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { translator: 'a build' });
    const record = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
        [commandSlot(name), (args.length + 2) * 4, ...args];
    // vs_2_0: dcl_position v0; mov oPos, v0. ps_2_0: def c0, 1, 0, 0, 0; mov oC0, c0.
    probe.createVertexShader(1, Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000,
        0x02000001, 0xc00f0000, 0x90e40000, 0xffff));
    probe.createPixelShader(2, Uint32Array.of(0xffff0200, 0x05000051, 0xa00f0000, 0x3f800000, 0, 0,
        0, 0x02000001, 0x800f0800, 0xa0e40000, 0xffff));
    probe.createVertexDeclaration(3, new Uint8Array(Uint32Array.of(0, 2).buffer));
    probe.createVertexBuffer(4, 80, 520, 0, 0);
    // ps_2_0: dcl t0; dcl_2d, dcl_cube or dcl_volume s0; texld r0, t0, s0; mov oC0, r0.
    [0x90000000, 0x98000000, 0xa0000000].forEach((kind, k)=>probe.createPixelShader(5 + k,
        Uint32Array.of(0xffff0200, 0x0200001f, 0x80000000, 0xb00f0000, 0x0200001f, kind, 0xa00f0800,
            0x03000042, 0x800f0000, 0xb0e40000, 0xa0e40800, 0x02000001, 0x800f0800, 0x80e40000,
            0xffff)));
    probe.createTexture(8, 4, 4, 1, 0, 21, 1);
    probe.createCubeTexture(9, 4, 1, 0, 21, 1);
    probe.createVolumeTexture(10, 4, 4, 4, 1, 0, 21, 1);
    const words = Uint32Array.from([record('BeginScene'), record('SetVertexDeclaration', 3),
        record('SetStreamSource', 0, 4, 0, 20), record('SetVertexShader', 1),
        record('SetPixelShader', 2), record('DrawPrimitive', 4, 0, 1),
        record('SetRenderState', 22, 1), record('DrawPrimitive', 4, 0, 1),
        ...[0, 1, 2].flatMap(k=>[record('SetPixelShader', 5 + k), record('SetTexture', 0, 8 + k),
            record('DrawPrimitive', 4, 0, 1)]),
        record('EndScene')].flat());
    probe.input.set(new Uint8Array(words.buffer));
    probe.replay(words.byteLength);
    probe.flush();
    probe.destroy();
    return ready.recipes();
}

test('a list of the core\'s holds hashes, states and formats alone, and the tool says so', ()=>{
    const file = join(mkdtempSync(join(tmpdir(), 'recipes-')), 'pipelines');
    const list = listOf();
    writeFileSync(file, deflateRawSync(list));
    const said = execFileSync(process.execPath, [TOOL, file]).toString();
    assert.match(said, /^recipes 5,/);
    assert.match(said, /pixel shaders by source 4, translated one way 4 \(100 %\)/);
    const body = JSON.parse(new TextDecoder().decode(list));
    assert.deepEqual(foreignIn(body), []);
    ['2d', 'cube', '3d'].forEach(one=>assert.ok(
        JSON.stringify(body).includes(`\\\\\\"${one}\\\\\\"`), `a texture that is ${one}`));
    /** @param {(recipe: any) => void} change */
    const spoilt = change=>{
        const recipe = JSON.parse(body.pipelines[0][0]);
        change(recipe);
        return { ...body, pipelines: [[JSON.stringify(recipe), 0]] };
    };
    for (const wrong of [{ ...body, texts: { a: ['fn main() {}', ''] } },
        { ...body, title: 'The name of a game' },
        // One word is enough to say what game it is.
        { ...body, title: 'Anvil' },
        spoilt(one=>{
            one.vertex.module = 'fn main() {}';
        }),
        spoilt(one=>{
            one.vertex.module = `["0123456789abcdef-1",0,[[${Array(90).fill(4294901760)}],null]]`;
        }),
        spoilt(one=>{
            one.label = 'C:\\\\Game\\\\shader.fx';
        }),
        spoilt(one=>{
            one.vertex.constants = { words: Array(65).fill(1) };
        })])
    {
        assert.equal(foreignIn(wrong).length, 1, JSON.stringify(wrong).slice(0, 90));
    }
    writeFileSync(file, deflateRawSync(JSON.stringify({ ...body, title: 'The name of a game' })));
    const { status, stderr } = spawnSync(process.execPath, [TOOL, file]);
    assert.equal(status, 1);
    assert.doesNotMatch(stderr.toString(), /The name/);
});
