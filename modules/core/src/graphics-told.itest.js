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
const SHADERS = 'JavaScript, its shaders by Rust';
// Unsaid, what draws OpenGL is by what the program asked for before it drew.
/** @type {[() => Uint8Array, any, string, string?][]} */
const RUNS = [
    [FIXED, false, 'JavaScript'], [FIXED, true, 'Rust'], [FIXED, undefined, 'Rust'],
    [glslProgram, undefined, 'JavaScript, as it asked for GLSL'],
    [eleven(32), undefined, 'JavaScript', 'd3d10'], [eleven(32), true, SHADERS, 'd3d10'],
    [eleven(32, false), 'direct3d10', 'Rust', 'd3d10'],
    [eleven(64, false), 'direct3d10', 'Rust', 'd3d10'],
    [eleven(64), true, SHADERS, 'd3d10']];
for (const [executable, rust, by, api = 'opengl'] of RUNS)
{
    test(`a report says ${api} is drawn in ${by}, asked ${rust}, and what the GPU holds for it`,
        { timeout: 120000 }, async()=>{
            const gpu = createFakeDevice();
            const gpuDevice = /** @type {any} */ (gpu.device);
            gpuDevice.features = new Set();
            const { thread, openWorker } = graphicsThread({ frames: 'none' });
            try
            {
                const app = await createApp({ executable: executable(),
                    ...rust === undefined ? {} : { graphics: { rust } },
                    device: { device: gpu.device, queue: gpu.queue,
                        screen: gpu.screen, canvas: gpu.canvas, openWorker,
                        adapter: { vendor: 'fake', architecture: '',
                            description: 'a stand-in' } } });
                try
                {
                    assert.equal(await app.run({ timeoutMs: 100000 }), 0);
                    const told = ()=>app.debug.tables().find((/** @type {any} */ one)=>
                        one.name === 'graphics').metrics;
                    // A look asks the worker and shows what it answered last.
                    for (let look = 0; look < 500 && /not said/.test(told().drawnBy); look++)
                    {
                        await setTimeout(20);
                    }
                    assert.equal(told().drawnBy, `${api} in ${by}: 1`);
                    assert.match(told().gpuWork,
                        /^\d+ frames shown, \d+ passes, .*frame's end: .*in Rust: none/);
                    assert.match(told().gpuHeld,
                        /^\d+ textures [\d.]+ MB, \d+ buffers .*held by: /);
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
}

test('what the core of Direct3D 10 and 11 has not stops the program by name', { timeout: 120000 },
    async()=>{
        const gpu = createFakeDevice();
        const { thread, openWorker } = graphicsThread({ frames: 'none' });
        try
        {
            const app = await createApp({ executable: eleven(32)(),
                graphics: { rust: 'direct3d10' },
                device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                    canvas: gpu.canvas, openWorker,
                    adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
            try
            {
                const ended = await app.run({ timeoutMs: 60000 }).then(
                    (/** @type {number} */ code)=>`ended with ${code}`, String);
                assert.match(ended, /cannot draw this yet: a draw through a geometry shader/);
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
            const app = await createApp({ executable: eleven(32)(),
                graphics: { rust: 'direct3d10-census' },
                device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                    canvas: gpu.canvas, openWorker,
                    adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
            try
            {
                app.on('divergence', (/** @type {any} */ one)=>said.push(one.detail));
                assert.equal(await app.run({ timeoutMs: 60000 }), 0);
                const told = ()=>app.debug.tables().find((/** @type {any} */ one)=>
                    one.name === 'graphics').metrics;
                for (let look = 0; look < 500 && !told().d3d10Lacks; look++)
                {
                    await setTimeout(20);
                }
                assert.match(told().d3d10Lacks, new RegExp('^\\d{3,} calls asked of it; 50 times, '
                    + 'frames 0 to 9, from [\\d.]+ s: a draw through a geometry shader$'));
                assert.match(told().drawnBy, /^d3d10 in JavaScript, .*counted beside it: 1$/);
                const now = app.diagnostics().find((/** @type {any} */ one)=>one.name === 'graphics');
                assert.equal(now.metrics.d3d10Lacks, told().d3d10Lacks);
                assert.deepEqual(said,
                    ['the core has not, frame 0: a draw through a geometry shader']);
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
