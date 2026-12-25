/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How many of a Direct3D 11 frame's calls reach the host (`d3d11-frames-program.mjs`): a draw
 * and all it binds and updates none, once the program has run a few. Two runs are compared,
 * one longer, so that what a start costs - its objects, a mapped buffer's storages given one by
 * one (`BUFFER10.MOST`) - is in both.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { ID3D11DEVICECONTEXT_SLOTS } from './d3d11.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { d3d11FramesProgram } from '../../../../../../tools/fixtures/d3d11-frames-program.mjs';

/** The frames of the shorter run, and how many the longer has more. */
const [SETTLED, MORE] = [30, 20];
/** Fewer than a buffer mapped at each may have storages. */
const DRAWS = 20;

/**
 * How often each method reached the host in a run.
 *
 * @param {32 | 64} bits @param {number} frames
 * @returns {Promise<Map<string, number>>}
 */
async function crossedBy(bits, frames){
    const gpu = createFakeDevice({ workDone: true, quiet: true });
    const finishing = setInterval(()=>gpu.finish(), 1);
    Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const app = await createApp({ imagePath: 'C:\\frames.exe',
        executable: d3d11FramesProgram({ frames, draws: DRAWS, queries: 0, saves: 0, bits }),
        device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
            adapter: { vendor: 'fake', architecture: '', description: 'stand-in' } } });
    try
    {
        assert.equal(await app.run({ timeoutMs: 60_000 }), 0, 'every call answered');
        const { metrics } = /** @type {any} */ ((await app.debug.tables()).find(
            (/** @type {any} */ layer)=>layer.name === 'bridge'));
        return new Map(metrics.byFunction.map((/** @type {string} */ line)=>line.split(' '))
            .map((/** @type {string[]} */ [name, times])=>[name.replace(/^.*::/, ''),
                Number(times)]));
    }
    finally
    {
        clearInterval(finishing);
        await app.dispose();
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`Direct3D 11 at ${bits} bits: a frame of ${DRAWS} draws reaches the host for its present`
        + ' alone', { timeout: 120_000 }, async()=>{
        const settled = await crossedBy(bits, SETTLED);
        const longer = await crossedBy(bits, SETTLED + MORE);
        assert.equal(longer.get('Present'), SETTLED + MORE, 'the frames were shown');
        const drawing = [...longer].filter(([name])=>ID3D11DEVICECONTEXT_SLOTS
            .some(([method])=>method === name) || name === 'Present');
        assert.deepEqual(drawing.map(([name, times])=>[name, times - (settled.get(name) ?? 0)])
            .filter(([, more])=>more !== 0), [['Present', MORE]]);
    });
}
