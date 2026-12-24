/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STILL } from '../../../tools/fixtures/still-programs.mjs';
import { createApp } from './app.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';

test('the last thing GDI drew on a window over a device\'s picture is seen', async()=>{
    const gpu = createFakeDevice();
    const { program, samples } = STILL['window-over'];
    const app = await createApp({ executable: program(), device: { device: gpu.device,
        queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas, adapter: {},
        now: ()=>performance.now() } });
    // It sleeps once it has drawn, and is ended here.
    const over = app.run().catch(()=>{});
    try
    {
        // The fake device draws no triangle and clears nothing: the window's own pixels.
        const inside = samples.filter(({ x, y })=>x >= 100 && x < 300 && y >= 80 && y < 200);
        assert.equal(inside.length, 2);
        const seen = ()=>inside.map(({ x, y })=>{
            const at = (y * gpu.canvas.width + x) * 4;
            const [b, g, r] = gpu.screen.getCurrentTexture().bytes?.subarray(at, at + 3) ?? [];
            return (r << 16 | g << 8 | b).toString(16);
        });
        const wanted = inside.map(({ rgb })=>rgb.toString(16));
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
