/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Direct3D 9 program that presents one frame and exits: the frame waits for its pipelines as
 * the process goes, and is drawn all the same, on the engine's thread and in the graphics
 * worker, where the process's end gave back what it was made of.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import { framesProgram } from '../../../tools/fixtures/d3d9-frames-program.mjs';
import { createApp } from './app.js';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';

const DRAWS = 5;
const program = ()=>framesProgram({ frames: 1, draws: DRAWS, queries: 0 });

test('the one frame of a program that exits at once is drawn on the engine\'s thread',
    { timeout: 60000 }, async()=>{
        const gpu = createFakeDevice();
        Object.assign(gpu.device, { features: new Set(),
            createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
        const app = await createApp({ executable: program(), device: { device: gpu.device,
            queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
            adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
        assert.equal(await app.run({ timeoutMs: 30000 }), 0);
        await app.dispose();
        for (let tries = 0; gpu.of('draw').length < DRAWS && tries < 100; tries++)
        {
            await setTimeout(20);
        }
        assert.equal(gpu.of('draw').length, DRAWS);
    });

test('and in the graphics worker', { timeout: 60000 }, async()=>{
    const { code, draws, divergences } = await runInGraphicsThread(program(), [], DRAWS);
    assert.equal(code, 0);
    assert.deepEqual(divergences, []);
    assert.equal(draws, DRAWS);
});
