/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The OpenGL in Rust asks no more of the GPU than the one in JavaScript, a frame's scenes of a
 * game each: passes, submits and writes, counted by the graphics worker's device (`gpu-work.js`).
 * A pass more is the whole target's load and store on a tiled GPU: World of Goo took three times
 * the GPU's time a frame for passes nobody counted.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import { createApp } from './app.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { graphicsThread } from './host/graphics-thread.fixture.js';
import { glFramesProgram } from '../../../tools/fixtures/gl-frames-program.mjs';

const FRAMES = 100;
/** What a run may ask for once: its rooms grow to the scene's size, fifteen textures are made. */
const ONCE = 20;

/**
 * What a run of the program asked of its device.
 *
 * @param {object} shape  `glFramesProgram`'s @param {boolean} rust
 * @returns {Promise<{ passes: number, submits: number, writes: number, textures: number,
 *     said: string }>}
 */
async function workOf(shape, rust){
    const gpu = createFakeDevice();
    /** @type {any} */ (gpu.device).features = new Set();
    const { thread, openWorker } = graphicsThread({ frames: 'none' });
    try
    {
        const app = await createApp({ executable: glFramesProgram({ frames: FRAMES, draws: 40,
            ...shape }), graphics: { rust }, device: { device: gpu.device, queue: gpu.queue,
            screen: gpu.screen, canvas: gpu.canvas, openWorker,
            adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
        try
        {
            assert.equal(await app.run({ timeoutMs: 100000 }), 0);
            const told = ()=>app.debug.tables().find((/** @type {any} */ one)=>
                one.name === 'graphics').metrics;
            // A look asks the worker and shows what it answered last: till two agree.
            for (let look = 0, before = null; look < 500; look++)
            {
                const now = told().gpuWork;
                if (now && now === before)
                {
                    break;
                }
                before = now;
                await setTimeout(20);
            }
            const { gpuWork: said, drawnBy } = told();
            assert.equal(drawnBy, `opengl in ${rust ? 'Rust' : 'JavaScript'}: 1`);
            const [, passes, submits, writes, , textures] = said.match(/\d+(\.\d+)?/g).map(Number);
            return { passes, submits, writes, textures, said };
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

for (const [name, shape] of Object.entries({
    'client arrays and immediate mode': {},
    'client arrays written before each draw': { moves: true },
    'a texture patched before each draw': { patches: true },
    'a texture of its own patched before each draw': { patches: 'each', draws: 15 },
    'buffers, a list of indices each': { buffered: true, lists: true },
    'lights, each in a scissor box of its own': { buffered: true, lights: true },
    'lights, the stencil cleared before each': { buffered: true, lights: 'cleared' },
    'buffers and textures made and deleted': { makes: true },
    'stores of every size, four writes a frame aside': { stream: true },
}))
{
    test(`${name}: in Rust no more passes, submits or writes than in JavaScript`,
        { timeout: 240000 }, async()=>{
            const [wanted, had] = [await workOf(shape, false), await workOf(shape, true)];
            assert.ok(wanted.submits >= FRAMES, wanted.said);
            for (const what of /** @type {const} */ (['passes', 'submits', 'textures']))
            {
                assert.ok(had[what] <= wanted[what] + ONCE, `${what}: ${had.said}; in JavaScript ${
                    wanted.said}`);
            }
            // A clear among a frame's draws is one of them, where JavaScript begins a pass.
            'lights' in shape && assert.ok(had.passes <= FRAMES + ONCE, had.said);
            // Its small stores between large ones go one by one still, where JavaScript has
            // them together: four writes a frame more.
            // And what is drawn before a clear is a list, whose indices Safari is given at once.
            const more = 'stream' in shape ? 4 * FRAMES
                : shape.lights === 'cleared' ? 40 * FRAMES : 0;
            assert.ok(had.writes <= wanted.writes + ONCE + more, `writes: ${had.said}; in`
                + ` JavaScript ${wanted.said}`);
        });
}
