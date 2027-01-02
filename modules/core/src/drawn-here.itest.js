/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run with no graphics thread has OpenGL and Direct3D 7 to 9 played by that thread's own player
 * on the program's (`remote/at-once.js`): as many draws reach the GPU as with one, in Rust, or for
 * OpenGL in JavaScript where the program asked for GLSL before it drew.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';
import { direct3dHere } from './layers/graphics/remote/direct3d-here.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { d3d7FramesProgram } from '../../../tools/fixtures/ddraw-frames-program.mjs';
import { d3d8FramesProgram } from '../../../tools/fixtures/d3d8-frames-program.mjs';
import { framesProgram } from '../../../tools/fixtures/d3d9-frames-program.mjs';
import { glFramesProgram } from '../../../tools/fixtures/gl-frames-program.mjs';
import { glslProgram } from '../../../tools/fixtures/gl-glsl-program.mjs';

// Before any other, which brings it for the whole thread.
test('a Direct3D root is not made before its renderer in Rust was brought', ()=>{
    assert.throws(()=>direct3dHere('d3d9', ()=>assert.fail('made'), {}, /** @type {any} */ ({})),
        /d3d9: its renderer in Rust was not brought/);
});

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
    let by;
    try
    {
        assert.equal(await app.run({ timeoutMs: 100000 }), 0);
        by = app.debug.tables().find((/** @type {any} */ layer)=>layer.name === 'graphics')
            ?.metrics.drawnBy;
    }
    finally
    {
        await app.dispose();
    }
    assert.deepEqual(lost, []);
    assert.deepEqual(gpu.errors, []);
    return { draws: gpu.count('draw') + gpu.count('drawIndexed'), by };
}

const RUST_GL = /^this thread, opengl in Rust/, DIRECT3D = /^this thread, Direct3D in Rust$/;

for (const [name, executable, by] of /** @type {[string, () => Uint8Array, RegExp][]} */ ([
    ['client arrays and immediate mode', ()=>glFramesProgram({ frames: 20, draws: 40 }), RUST_GL],
    ['buffers and lists of indices', ()=>glFramesProgram({ frames: 20, draws: 40, buffered: true,
        lists: true }), RUST_GL],
    ['a texture patched before each draw', ()=>glFramesProgram({ frames: 20, draws: 15,
        patches: 'each' }), RUST_GL],
    ['a program of GLSL', glslProgram, /^this thread, opengl in JavaScript/],
    ['Direct3D 7', ()=>d3d7FramesProgram({ frames: 20 }), DIRECT3D],
    ['Direct3D 8', ()=>d3d8FramesProgram({ frames: 20, draws: 15 }), DIRECT3D],
    ['Direct3D 9', ()=>framesProgram({ frames: 20, draws: 15, queries: 0 }), DIRECT3D]]))
{
    test(`${name}: as many draws with no graphics thread as with one, by ${by.source}`,
        { timeout: 120000 }, async()=>{
            const here = await playedHere(executable());
            assert.match(here.by, by);
            assert.ok(here.draws > 0);
            const there = await runInGraphicsThread(executable(), [], here.draws);
            assert.equal(here.draws, there.draws);
        });
}

