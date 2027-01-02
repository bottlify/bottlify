/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a report says of the graphics worker of a run: which renderer draws each API, and what its
 * device holds. A run asked to draw in Rust that did not was taken for one that did.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import { createApp } from './app.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { graphicsThread } from './host/graphics-thread.fixture.js';
import { d3d11FramesProgram } from '../../../tools/fixtures/d3d11-frames-program.mjs';
import { glFramesProgram } from '../../../tools/fixtures/gl-frames-program.mjs';
import { glslProgram } from '../../../tools/fixtures/gl-glsl-program.mjs';

const FIXED = ()=>glFramesProgram({ frames: 30, draws: 4 });
/** Of either width: no address reaches what of it is in Rust.
 * @param {32 | 64} bits @param {boolean} [geometry]  draws through a geometry shader too */
const eleven = (bits, geometry = true)=>()=>
    d3d11FramesProgram({ frames: 10, draws: 4, bits, geometry });
/** Its vertex shader writes through a view, which the core has no part for. */
const stores = (another = false)=>d3d11FramesProgram({ frames: 10, draws: 4, stores: true,
    another });
/** A shader Rust leaves undrawn. */
const READS_IMAGE = `#version 430 compatibility
layout(rgba8) uniform readonly image1D kept;
void main() { gl_FragColor = imageLoad(kept, 0); }`;
const SHADERS = 'JavaScript, its shaders by Rust';
// Unsaid, what draws OpenGL is by what the program linked before it drew.
/** @type {[() => Uint8Array, any, string, string?][]} */
const RUNS = [
    [FIXED, false, 'JavaScript'], [FIXED, true, 'Rust'], [FIXED, undefined, 'Rust'],
    [glslProgram, undefined,
        'Rust, as no program it linked before it drew has what Rust leaves'],
    [()=>glslProgram(READS_IMAGE), undefined,
        'JavaScript, as a program it linked has an image of one dimension'],
    [()=>glslProgram(READS_IMAGE), true, 'Rust'],
    // And answered by it.
    [FIXED, 'opengl-whole', 'Rust'], [glslProgram, 'opengl-whole', 'Rust'],
    [eleven(32), undefined, 'JavaScript', 'd3d10'], [eleven(32), true, SHADERS, 'd3d10'],
    [eleven(32, false), 'direct3d10', 'Rust', 'd3d10'],
    [eleven(64, false), 'direct3d10', 'Rust', 'd3d10'],
    [eleven(32), 'direct3d10', 'Rust', 'd3d10'],
    [eleven(64), 'direct3d10', 'Rust', 'd3d10'],
    [eleven(64), true, SHADERS, 'd3d10']];

/**
 * What a run's report says of its graphics, with a graphics worker or with none.
 *
 * @param {Uint8Array} executable @param {any} rust @param {boolean} worker
 * @param {(told: any) => void} look
 */
async function reported(executable, rust, worker, look){
    const gpu = createFakeDevice();
    const gpuDevice = /** @type {any} */ (gpu.device);
    gpuDevice.features = new Set();
    gpuDevice.createSampler ??= (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor });
    const { thread, openWorker } = graphicsThread({ frames: 'none' });
    try
    {
        const app = await createApp({ executable,
            ...rust === undefined ? {} : { graphics: { rust } },
            device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
                ...worker ? { openWorker } : {}, adapter: { vendor: 'fake', architecture: '',
                    description: 'a stand-in' } } });
        try
        {
            assert.equal(await app.run({ timeoutMs: 100000 }), 0);
            const told = ()=>app.debug.tables().find((/** @type {any} */ one)=>
                one.name === 'graphics').metrics;
            // A look asks the worker and shows what it answered last.
            for (let n = 0; n < 500 && /not said/.test(told().drawnBy); n++)
            {
                await setTimeout(20);
            }
            look(told());
        }
        finally
        {
            await app.dispose();
        }
    }
    finally
    {
        await thread.terminate();
    }
}

for (const [executable, rust, by, api = 'opengl'] of RUNS)
{
    test(`a report says ${api} is drawn in ${by}, asked ${rust}, and what the GPU holds for it`,
        { timeout: 120000 }, ()=>reported(executable(), rust, true, told=>{
            assert.equal(told.drawnBy, `${api} in ${by}: 1`);
            assert.equal(told.openglAnswered, rust === 'opengl-whole' ? 1 : 0);
            assert.match(told.gpuWork,
                /^\d+ frames shown, \d+ passes, .*frame's end: .*in Rust: none/);
            assert.match(told.gpuHeld, /^\d+ textures [\d.]+ MB, \d+ buffers .*held by: /);
            // The core says what its own memory holds, and the JavaScript its resources.
            assert.equal(told.d3d10Held?.memory > 0, api === 'd3d10' && by === 'Rust');
        }));
}

for (const [executable, rust, by] of RUNS.filter(one=>one.length === 3))
{
    test(`with no graphics worker opengl is drawn in ${by}, asked ${rust}`, { timeout: 120000 },
        ()=>reported(executable(), rust, false, told=>
            assert.equal(told.drawnBy, rust === false ? 'this thread, in JavaScript'
                : `this thread, opengl in ${by}`)));
}

for (const worker of [true, false])
{
    test(`a program Rust leaves, linked after the first picture, is counted, ${
        worker ? 'with' : 'without'} a graphics worker`, { timeout: 120000 },
    ()=>reported(glslProgram(READS_IMAGE, true), undefined, worker, told=>{
        assert.match(told.drawnBy, /opengl in Rust, as no program/);
        assert.match(told.glslLate, /^an image of one dimension \d+$/);
    }));
}

test('what the core of Direct3D 10 and 11 has not stops the program by name', { timeout: 120000 },
    async()=>{
        const gpu = createFakeDevice();
        const { thread, openWorker } = graphicsThread({ frames: 'none' });
        try
        {
            const app = await createApp({ executable: stores(),
                graphics: { rust: 'direct3d10' },
                device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                    canvas: gpu.canvas, openWorker,
                    adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
            try
            {
                const ended = await app.run({ timeoutMs: 60000 }).then(
                    (/** @type {number} */ code)=>`ended with ${code}`, String);
                assert.match(ended, /cannot draw this yet: a vertex shader that writes/);
            }
            finally
            {
                await app.dispose();
            }
        }
        finally
        {
            await thread.terminate();
        }
    });

test('what the core has not is counted in one run, drawn in JavaScript to its end',
    { timeout: 120000 }, async()=>{
        const gpu = createFakeDevice();
        const { thread, openWorker } = graphicsThread({ frames: 'none' });
        /** @type {string[]} */
        const said = [];
        try
        {
            const app = await createApp({ executable: stores(true),
                graphics: { rust: 'direct3d10-census' },
                device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                    canvas: gpu.canvas, openWorker,
                    adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
            try
            {
                app.on('divergence', (/** @type {any} */ one)=>said.push(one.detail));
                assert.equal(await app.run({ timeoutMs: 60000 }), 0);
                const SILENT = 'not said yet by the device that draws: ask again';
                const told = ()=>app.debug.tables().find((/** @type {any} */ one)=>
                    one.name === 'graphics').metrics;
                for (let look = 0; look < 500 && told().d3d10Lacks === SILENT; look++)
                {
                    await setTimeout(20);
                }
                // Once it is made, and the draws by it are lost.
                assert.match(told().d3d10Lacks, new RegExp('^\\d{3,} calls asked of it; 1 times, '
                    + 'frames 0 to 0, from [\\d.]+ s: a vertex shader that writes through views '
                    + '\\| 50 times, frames 0 to 9, .*: lost: a draw was skipped'));
                assert.match(told().drawnBy, /^d3d10 in JavaScript, .*counted beside it: 1$/);
                const now = app.diagnostics().find((/** @type {any} */ one)=>one.name === 'graphics');
                assert.equal(now.metrics.d3d10Lacks, told().d3d10Lacks);
                assert.deepEqual(said, ['a vertex shader that writes through views', 'lost: a draw '
                    + 'was skipped: its vertex shader writes through views'].map(one=>
                    `the core has not, frame 0: ${one}`));
            }
            finally
            {
                await app.dispose();
            }
        }
        finally
        {
            await thread.terminate();
        }
    });
