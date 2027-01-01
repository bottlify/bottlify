/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A call that is right and the OpenGL in Rust cannot do is a loss that names it: the engine's
 * thread, where JavaScript answers the program, says all is well, and nothing was drawn or said.
 * The program here draws into a framebuffer whose depth and stencil are a texture.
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
    test(`what a program asks and is not drawn is said, in ${rust ? 'Rust' : 'JavaScript'}`,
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
                const refused = /right and refused in Rust: (.*)$/.exec(told().gpuWork)?.[1];
                assert.equal(refused === 'none', lost.length === 0, `${refused}; ${lost}`);
                // Passes: the clear, the texture twice, and the window; fewer only with a loss.
                assert.ok(rust || lost.length === 0, lost.join('; '));
                assert.ok(!rust || lost.some(detail=>/refused what is right.*glTexImage2D/
                    .test(detail)), 'a depth and stencil texture: once Rust makes it, this goes');
            }
            finally
            {
                await app?.dispose();
                await thread.terminate();
            }
        });
}
