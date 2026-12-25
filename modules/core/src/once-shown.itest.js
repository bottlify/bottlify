/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What stands on the screen after one picture in a window that still owes a paint, and after what
 * drew it was released and GDI has drawn there: for each drawing API whose clears the stand-in GPU
 * carries out. OpenGL's and Vulkan's are in the player's gate, in a browser.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GDI, LET_GO, PICTURE, onceProgram } from '../../../tools/fixtures/once-programs.mjs';
import { createApp } from './app.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';

for (const api of ['d3d8', 'd3d9', 'd3d11', 'ddraw7', 'd3d7'])
{
    for (const [width, height] of [[640, 480], [320, 240]])
    {
        test(`${api}'s one picture in a window of ${width} by ${height} stays, and goes with its`
            + ' maker', async()=>{
            const gpu = createFakeDevice();
            Object.assign(gpu.device, { queue: gpu.queue });
            const app = await createApp({
                executable: onceProgram(api, { width, height, letsGo: true, lingers: 2500 }),
                screen: { width: 640, height: 480, bitsPerPixel: 32 },
                device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                    canvas: gpu.canvas, adapter: {}, now: ()=>performance.now() } });
            let letGo = false;
            app.on('debug', (/** @type {{ text: string }} */ { text })=>{
                letGo ||= text.includes(LET_GO);
            });
            const over = app.run().catch(()=>{});
            const pixel = ()=>{
                const [blue, green, red] = gpu.screen.getCurrentTexture().bytes ?? [];
                return red << 16 | green << 8 | blue;
            };
            /**
             * @param {number} colour @param {string} what
             * @param {(seen: number) => void} [meanwhile]
             */
            const until = async(colour, what, meanwhile)=>{
                const deadline = performance.now() + 20_000;
                for (let seen = pixel(); seen !== colour; seen = pixel())
                {
                    meanwhile?.(seen);
                    assert.ok(performance.now() < deadline, `${what}: ${seen.toString(16)}`);
                    await new Promise(resolve=>setTimeout(resolve, 5));
                }
            };
            try
            {
                await until(PICTURE, 'its picture');
                // The desktop's late paint falls while the picture stands, and is not over it.
                await until(GDI, 'GDI\'s after it', seen=>assert.ok(letGo || seen === PICTURE,
                    `${seen.toString(16)} is over the picture`));
                assert.ok(letGo, 'the program was heard');
            }
            finally
            {
                await app.dispose();
                await over;
            }
        });
    }
}
