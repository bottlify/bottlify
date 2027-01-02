/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * OpenGL asks no more of the GPU than its renderer in JavaScript did, a frame's scenes of a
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
 * @param {object} shape  `glFramesProgram`'s
 * @returns {Promise<{ passes: number, submits: number, writes: number, textures: number,
 *     compiled: number[], said: string }>}  `compiled`: shader modules and pipelines
 */
async function workOf(shape){
    const gpu = createFakeDevice();
    /** @type {any} */ (gpu.device).features = new Set();
    const { thread, openWorker } = graphicsThread({ frames: 'none' });
    try
    {
        const app = await createApp({ executable: glFramesProgram({ frames: FRAMES, draws: 40,
            ...shape }), device: { device: gpu.device, queue: gpu.queue,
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
            assert.equal(drawnBy, 'opengl in Rust: 1');
            const [, passes, submits, writes, , textures] = said.match(/\d+(\.\d+)?/g).map(Number);
            const compiled = said.match(/(\d+) shader modules and (\d+) pipelines/).slice(1)
                .map(Number);
            return { passes, submits, writes, textures, compiled, said };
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

/** Each scene, and the passes, submits, writes and textures JavaScript had for its run
 * (2027-01-02, the same twice). @type {Record<string, [any, number[]]>} */
const SCENES = {
    'client arrays and immediate mode': [{}, [200, 100, 202, 0]],
    'client arrays written before each draw': [{ moves: true }, [200, 100, 202, 0]],
    'a texture patched before each draw': [{ patches: true }, [4100, 100, 502, 100]],
    'a texture of its own patched before each draw': [{ patches: 'each', draws: 15 },
        [215, 100, 201, 1500]],
    'buffers, a list of indices each': [{ buffered: true, lists: true }, [200, 100, 661, 0]],
    'lights, each in a scissor box of its own': [{ buffered: true, lights: true },
        [200, 100, 201, 0]],
    'lights, the stencil cleared before each': [{ buffered: true, lights: 'cleared' },
        [200, 100, 202, 0]],
    'buffers and textures made and deleted': [{ makes: true }, [200, 100, 4100, 4000]],
    'stores of every size, four writes a frame aside': [{ stream: true }, [200, 100, 402, 1]],
};

for (const [name, [shape, [passes, submits, writes, textures]]] of Object.entries(SCENES))
{
    test(`${name}: no more passes, submits or writes than JavaScript had`,
        { timeout: 240000 }, async()=>{
            /** @type {Record<string, number>} */
            const wanted = { passes, submits, writes, textures };
            const had = await workOf(shape);
            assert.ok(had.submits >= FRAMES, had.said);
            for (const what of /** @type {const} */ (['passes', 'submits', 'textures']))
            {
                assert.ok(had[what] <= wanted[what] + ONCE, `${what}: ${had.said}; in JavaScript ${
                    wanted[what]}`);
            }
            // A clear among a frame's draws is one of them, where JavaScript begins a pass.
            'lights' in shape && assert.ok(had.passes <= FRAMES + ONCE, had.said);
            // Its small stores between large ones go one by one still, where JavaScript has
            // them together: four writes a frame more.
            // And what is drawn before a clear is a list, whose indices Safari is given at once.
            const more = 'stream' in shape ? 4 * FRAMES
                : shape.lights === 'cleared' ? 40 * FRAMES : 0;
            assert.ok(had.writes <= wanted.writes + ONCE + more, `writes: ${had.said}; in`
                + ` JavaScript ${writes}`);
        });
}

/** A shader made while a scene goes on is a frame that stands. */
for (const [name, shape] of Object.entries({
    'Doom 3\'s shape, its lights and lists of indices': { buffered: true, lists: true,
        lights: true },
    'Quake\'s shape, its light maps given anew': { patches: true, moves: true },
    'objects made and deleted at each draw': { makes: true },
    'stores and states that change by the frame': { stream: true, buffered: true },
}))
{
    test(`${name}: nothing is compiled after the first frames`, { timeout: 120_000 }, async()=>{
        const few = (await workOf({ ...shape, frames: 4 })).compiled;
        assert.ok(few[0] > 0 && few[1] > 0, few.join());
        assert.deepEqual((await workOf({ ...shape, frames: 300 })).compiled, few);
    });
}
