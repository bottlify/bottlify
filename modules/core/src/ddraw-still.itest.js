/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A DirectDraw program's last picture at every depth a mode has, and in a window, of either width:
 * fills, a sprite through its colour key, what GDI drew by a surface's DC, and the flip.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DDRAW_SAMPLES, ddrawStillProgram } from '../../../tools/fixtures/ddraw-still-program.mjs';
import { createApp } from './app.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const depth of /** @type {const} */ ([8, 16, 32, undefined]))
    {
        const where = depth ? `a mode of ${depth}` : 'a window';
        test(`DirectDraw's last picture, ${bits} bits, ${where}`,
            async()=>{
                const gpu = createFakeDevice();
                const app = await createApp({ executable: ddrawStillProgram({ depth, bits }),
                    device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                        canvas: gpu.canvas, adapter: {}, now: ()=>performance.now() } });
                // It sleeps once it has drawn, and is ended here.
                const over = app.run().catch(()=>{});
                try
                {
                    const seen = ()=>DDRAW_SAMPLES.map(({ x, y })=>{
                        const at = (y * gpu.canvas.width + x) * 4;
                        const [b, g, r] = gpu.screen.getCurrentTexture().bytes
                            ?.subarray(at, at + 3) ?? [];
                        return (r << 16 | g << 8 | b).toString(16);
                    });
                    const wanted = DDRAW_SAMPLES.map(({ rgb })=>rgb.toString(16));
                    for (const end = performance.now() + 15000;
                        performance.now() < end && seen().join() !== wanted.join();)
                    {
                        await new Promise(resolve=>setTimeout(resolve, 50));
                    }
                    assert.deepEqual(seen(), wanted);
                }
                finally
                {
                    await app.dispose();
                    await over;
                }
            });
    }
}
