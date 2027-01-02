/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A device's command ring is read where it lies in an ordinary run, by every API that has one,
 * and its memory is let go of with the device. Read by address a ring works as well and is
 * slower, each word's address a number made: nothing but a count tells the two apart.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { onceProgram } from '../../../tools/fixtures/once-programs.mjs';
import { createApp } from './app.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';

for (const api of ['d3d7', 'd3d8', 'd3d9', 'd3d11', 'gl'])
{
    test(`${api}: its ring and block are read in place while the device lives, no longer`,
        { timeout: 60000 }, async()=>{
            const gpu = createFakeDevice({ quiet: true });
            Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
                createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
            const app = await createApp({
                executable: onceProgram(api, { width: 64, height: 64, letsGo: true,
                    lingers: 300 }),
                device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                    canvas: gpu.canvas, adapter: {} } });
            const runs = ()=>app.debug.tables().find((/** @type {any} */ one)=>
                one.name === 'memory')?.metrics.pinnedRuns;
            // The kernel keeps its tables of words for the process's life: no device's.
            const rings = ()=>runs()?.by.rings;
            app.run().catch(()=>{});
            try
            {
                /** @param {(held: number) => boolean} wanted @param {string} what */
                const until = async(wanted, what)=>{
                    const deadline = performance.now() + 15_000;
                    while (!wanted(rings()?.held ?? 0))
                    {
                        assert.ok(performance.now() < deadline,
                            `${what}: ${JSON.stringify(runs())}`);
                        await sleep(5);
                    }
                };
                await until(held=>held > 0, 'read in place');
                const { by, ...counts } = runs();
                const { bytes } = by.rings;
                assert.deepEqual({ held: by.rings.held, ...counts },
                    { held: 2, apart: 0, refused: 0 }, 'ring and block');
                assert.ok(bytes > 0x10000 && bytes < 1.2 * 2 ** 20, `${bytes} bytes held`);
                await until(held=>held === 0, 'let go of with the device');
            }
            finally
            {
                await app.dispose();
            }
        });
}
