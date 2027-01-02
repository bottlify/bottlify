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
import { createFakeDevice } from '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js';
import { readyPipelines } from '../../modules/core/src/layers/graphics/webgpu/ready-pipelines.js';
import { recipeNumbers } from './pipeline-recipes.mjs';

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
