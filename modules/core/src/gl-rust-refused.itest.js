/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program with GLSL that draws into a framebuffer whose depth and stencil are a texture, reads
 * that depth in the same framebuffer and then the colour in the window: in Rust all of it is
 * drawn as in JavaScript. The engine's thread, where JavaScript answers the program, says all is
 * well whatever the other does: what Rust alone refuses is a loss, and there is none.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import { createApp } from './app.js';
import { graphicsThread } from './host/graphics-thread.fixture.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { glslProgram } from '../../../tools/fixtures/gl-glsl-program.mjs';

for (const rust of [false, true])
{
    test(`a program is drawn whole and nothing of it refused, in ${rust ? 'Rust' : 'JavaScript'}`,
        { timeout: 120000 }, async()=>{
            const gpu = createFakeDevice();
            /** @type {any} */ (gpu.device).features = new Set();
            const { thread, openWorker } = graphicsThread({ frames: 'none' });
            /** @type {any} */
            let app = null;
            try
            {
                app = await createApp({ executable: glslProgram(), graphics: { rust },
                    device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                        canvas: gpu.canvas, openWorker, adapter: { vendor: 'fake',
                            architecture: '', description: 'a stand-in' } } });
                /** @type {string[]} */
                const lost = [];
                app.on('loss', (/** @type {any} */ { detail })=>lost.push(detail));
                assert.equal(await app.run({ timeoutMs: 100000 }), 0);
                /** @returns {any} */
                const told = ()=>app.debug.tables().find((/** @type {any} */ one)=>
                    one.name === 'graphics').metrics;
                for (let look = 0; look < 500 && !told().gpuWork?.includes(' 1 submits'); look++)
                {
                    await setTimeout(20);
                }
                // One a run, and the thread is the same for both.
                assert.equal(told().seam.glslPrograms, rust ? 2 : 1);
                assert.match(told().gpuWork, /right and refused in Rust: none$/);
                assert.deepEqual(lost, []);
                // The texture cleared and drawn into, drawn again as its depth is read, and the
                // window. JavaScript clears in passes of their own.
                const passes = Number(/(\d+) passes/.exec(told().gpuWork)?.[1]);
                assert.ok(passes >= 3 && passes <= 5, told().gpuWork);
            }
            finally
            {
                await app?.dispose();
                await thread.terminate();
            }
        });
}
