/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run under observation lists every buffer of a megabyte or more its
 * threads made, with its owner (`AppOptions.watchBuffers`): a Direct3D 8 and
 * an OpenGL program, each played in a graphics worker thread over the fake
 * GPU as the browser's is, report the engine thread's buffers and the
 * worker's, each named by the site that made it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { graphicsThread } from './host/graphics-thread.fixture.js';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createApp } from './app.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { d3d8FramesProgram } from '../../../tools/fixtures/d3d8-frames-program.mjs';
import { glFramesProgram } from '../../../tools/fixtures/gl-frames-program.mjs';

/**
 * The program run to its end with its buffers watched, and the report's list.
 *
 * @param {Uint8Array} executable
 * @param {'direct3d' | undefined} rust  OpenGL in JavaScript: in Rust the worker has no buffer
 *     of its own for it
 * @returns {Promise<{ code: number, buffers: any }>}
 */
async function watchedRun(executable, rust){
    const gpu = createFakeDevice();
    const gpuDevice = /** @type {any} */ (gpu.device);
    gpuDevice.features = new Set();
    gpuDevice.createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor });
    const { thread, openWorker } = graphicsThread({ frames: 'none', watchBuffers: true },
        undefined, { keeps: true });
    try
    {
        const app = await createApp({
            executable,
            ...rust ? { graphics: { rust } } : {},
            watchBuffers: true,
            device: {
                device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
                adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' },
                openWorker,
            },
        });
        try
        {
            // A run before this one on the thread is gone, its buffers with it.
            setFlagsFromString('--expose-gc');
            const gc = runInNewContext('gc');
            gc();
            await new Promise(resolve=>setTimeout(resolve, 50));
            gc();
            const code = await app.run({ timeoutMs: 50000 });
            const { buffers } = await app.report();
            return { code, buffers };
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

/** @param {any} buffers @param {string} realm @param {string} purpose */
const listedIn = (buffers, realm, purpose)=>buffers.metrics.listed.filter(
    (/** @type {any} */ one)=>one.realm.startsWith(realm) && one.purpose === purpose);

for (const [api, executable, rust] of /** @type {[string, () => Uint8Array, any][]} */ ([
    ['Direct3D 8', ()=>d3d8FramesProgram({ frames: 3, draws: 2 }), undefined],
    ['OpenGL', ()=>glFramesProgram({ frames: 3, draws: 2 }), 'direct3d'],
]))
{
    test(`${api}: the report lists the engine's and the graphics worker's buffers by owner`,
        { timeout: 60000 }, async()=>{
            const { code, buffers } = await watchedRun(executable(), rust);
            assert.equal(code, 0);
            assert.equal(buffers?.status, 'ready');
            const [guest] = listedIn(buffers, 'thread of process', 'guest memory');
            assert.ok(guest, 'the guest memory, on the engine thread');
            assert.equal(guest.kind, 'guest');
            assert.ok(buffers.metrics.listed.some((/** @type {any} */ one)=>
                one.realm === 'graphics worker'), 'and the graphics worker\'s');
            // By the place that made each: one collected in time is not seen, so the red is rare.
            assert.deepEqual(buffers.metrics.listed.filter((/** @type {any} */ one)=>!one.named)
                .map((/** @type {any} */ one)=>`${one.bytes} of ${one.realm}: ${one.site}`), [],
            'every one named');
        });
}
