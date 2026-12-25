/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { callProgram, le } from '../../../tools/fixtures/call-program.mjs';
import { createApp } from './app.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';

const WS_POPUP_VISIBLE = 0x90000000;
const FOREVER = 0x7fffffff;
/** What it draws, as 0xRRGGBB, and where. */
const DRAWN = 0x204060;
const [LEFT, TOP, RIGHT, BOTTOM] = [40, 30, 240, 130];

/**
 * A program that draws once through GetDC on a window which still owes its first paint, and then
 * waits: asleep, or for a message to another window, which never comes.
 *
 * @param {32 | 64} bits @param {'asleep' | 'waiting'} then
 */
const drawnOnce = (bits, then)=>callProgram({
    bits,
    imports: {
        'KERNEL32.dll': ['Sleep'],
        'USER32.dll': ['CreateWindowExA', 'GetDC', 'FillRect', 'GetMessageA', 'ReleaseDC'],
        'GDI32.dll': ['CreateSolidBrush'],
    },
    cells: [],
    variables: ['window', 'quiet', 'dc', 'brush'],
    data: {
        className: [...Buffer.from('STATIC'), 0],
        rect: [LEFT, TOP, RIGHT, BOTTOM].flatMap(edge=>le(edge, 4)),
        message: new Array(48).fill(0),
    },
    routines: {},
    main: p=>{
        p.call('CreateWindowExA', 0, p.at('className'), 0, WS_POPUP_VISIBLE, 0, 0, 640, 480,
            0, 0, 0, 0);
        p.keep('window');
        p.call('CreateWindowExA', 0, p.at('className'), 0, 0, 0, 0, 8, 8, 0, 0, 0, 0);
        p.keep('quiet');
        p.call('GetDC', { of: 'window' });
        p.keep('dc');
        p.call('CreateSolidBrush', (DRAWN & 0xff) << 16 | DRAWN & 0xff00 | DRAWN >>> 16);
        p.keep('brush');
        p.call('FillRect', { of: 'dc' }, p.at('rect'), { of: 'brush' });
        if (then === 'waiting')
        {
            p.call('GetMessageA', p.at('message'), { of: 'quiet' }, 0, 0);
        }
        else
        {
            // The ordinary form: the context is given back before the draw is shown.
            p.call('ReleaseDC', { of: 'window' }, { of: 'dc' });
        }
        p.call('Sleep', FOREVER);
    },
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const then of /** @type {const} */ (['asleep', 'waiting']))
    {
        test(`what a program draws once, its window still to paint, is seen: ${then}, ${bits}-bit`,
            async()=>{
                const gpu = createFakeDevice();
                const app = await createApp({ executable: drawnOnce(bits, then), device: {
                    device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
                    adapter: {}, now: ()=>performance.now() } });
                // It never ends, and is ended here.
                const over = app.run().catch(()=>{});
                try
                {
                    const seen = ()=>{
                        const at = (60 * gpu.canvas.width + 100) * 4;
                        const [b, g, r] = gpu.screen.getCurrentTexture().bytes
                            ?.subarray(at, at + 3) ?? [];
                        return (r << 16 | g << 8 | b).toString(16);
                    };
                    for (const end = performance.now() + 6000;
                        performance.now() < end && seen() !== DRAWN.toString(16);)
                    {
                        await new Promise(resolve=>setTimeout(resolve, 25));
                    }
                    assert.equal(seen(), DRAWN.toString(16));
                }
                finally
                {
                    await app.dispose();
                    await over;
                }
            });
    }
}
