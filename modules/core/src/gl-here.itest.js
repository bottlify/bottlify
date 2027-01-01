/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run with no graphics thread has OpenGL played by that thread's own player on the program's
 * (`remote/here.js`): as many draws reach the GPU as with one, in Rust, or in JavaScript where the
 * program asked for GLSL before it drew.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { glFramesProgram } from '../../../tools/fixtures/gl-frames-program.mjs';
import { glslProgram } from '../../../tools/fixtures/gl-glsl-program.mjs';

/** What the program's own thread gave a device of its own, and who made the picture.
 * @param {Uint8Array} executable */
async function playedHere(executable){
    const gpu = createFakeDevice();
    Object.assign(gpu.device, { features: new Set(),
        createSampler: (/** @type {any} */ descriptor)=>({ descriptor }) });
    const app = await createApp({ executable, device: { device: gpu.device, queue: gpu.queue,
        screen: gpu.screen, canvas: gpu.canvas,
        adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
    /** @type {string[]} */
    const lost = [];
    app.on('loss', (/** @type {any} */ { detail })=>lost.push(detail));
    try
    {
        assert.equal(await app.run({ timeoutMs: 100000 }), 0);
    }
    finally
    {
        await app.dispose();
    }
    assert.deepEqual(lost, []);
    assert.deepEqual(gpu.errors, []);
    return { draws: gpu.count('draw') + gpu.count('drawIndexed'),
        inRust: gpu.of('createTexture').some((/** @type {any} */ { descriptor })=>
            descriptor.label === 'gl-rust') };
}

for (const [name, executable, inRust] of /** @type {[string, () => Uint8Array, boolean][]} */ ([
    ['client arrays and immediate mode', ()=>glFramesProgram({ frames: 20, draws: 40 }), true],
    ['buffers and lists of indices', ()=>glFramesProgram({ frames: 20, draws: 40, buffered: true,
        lists: true }), true],
    ['a texture patched before each draw', ()=>glFramesProgram({ frames: 20, draws: 15,
        patches: 'each' }), true],
    ['a program of GLSL', glslProgram, false]]))
{
    test(`${name}: as many draws with no graphics thread as with one, in ${inRust ? 'Rust'
        : 'JavaScript'}`, { timeout: 120000 }, async()=>{
        const here = await playedHere(executable());
        assert.equal(here.inRust, inRust);
        assert.ok(here.draws > 0);
        const there = await runInGraphicsThread(executable(), [], here.draws);
        assert.equal(here.draws, there.draws);
    });
}
