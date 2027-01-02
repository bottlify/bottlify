/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Direct3D 11 program that draws into a texture with GDI (IDXGISurface1::GetDC), run whole: what
 * the GPU cleared is what GetPixel reads, and what PatBlt painted is there when it is opened again,
 * out of the GPU's texture. It ends with the number of the step that went wrong.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { graphicsThread } from './host/graphics-thread.fixture.js';
import { IID } from './layers/graphics/d3d10/constants.js';
import { IDXGISURFACE1_SLOTS } from './layers/graphics/seam/d3d10.js';
import { ID3D11DEVICECONTEXT_SLOTS, ID3D11DEVICE_SLOTS } from './layers/graphics/seam/d3d11.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { guidBytes } from './system/guid.js';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const [BGRA8, TARGET, GDI_COMPATIBLE, WHITENESS] = [87, 0x20, 0x200, 0x00ff0062];
/** As GetPixel answers them. */
const [RED, WHITE] = [0x0000ff, 0xffffff];

/** @param {readonly [string, number, string?][]} slots @param {string} name */
const slotIn = (slots, name)=>{
    const index = slots.findIndex(([entry])=>entry === name);
    assert.ok(index >= 0, name);
    return 3 + index;
};
const floats = (/** @type {number[]} */ ...values)=>[...new Uint8Array(
    Float32Array.from(values).buffer)];

/** @param {32 | 64} bits */
const program = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['ExitProcess'], 'D3D11.dll': ['D3D11CreateDevice'],
        'GDI32.dll': ['PatBlt', 'GetPixel'] },
    text: {},
    data: {
        ...Object.fromEntries(['device', 'context', 'texture', 'target', 'surface', 'dc']
            .map(name=>[name, bits / 8])),
        desc: [8, 8, 1, 1, BGRA8, 1, 0, 0, TARGET, 0, GDI_COMPATIBLE].flatMap(u32),
        iid: [...guidBytes(IID.IDXGISurface1)],
        red: floats(1, 0, 0, 1),
        seen: 4,
    },
}, w=>{
    let step = 0;
    const checked = ()=>{
        step++;
        w.test();
        w.jump('jz', `ok${step}`);
        w.call('ExitProcess', [step]);
        w.label(`ok${step}`);
    };
    const pixel = (/** @type {number} */ x, /** @type {number} */ y,
        /** @type {number} */ colour)=>{
        step++;
        w.call('GetPixel', [held('dc'), x, y]);
        w.keep('seen');
        w.compare('seen', 0, colour);
        w.jump('jz', `ok${step}`);
        w.call('ExitProcess', [step]);
        w.label(`ok${step}`);
    };
    const surface = (/** @type {string} */ name, /** @type {any[]} */ ...args)=>{
        w.method('surface', slotIn(IDXGISURFACE1_SLOTS, name), args);
        checked();
    };
    w.call('D3D11CreateDevice', [0, 1, 0, 0, 0, 0, 7, at('device'), 0, at('context')]);
    checked();
    w.method('device', slotIn(ID3D11DEVICE_SLOTS, 'CreateTexture2D'), [at('desc'), 0,
        at('texture')]);
    checked();
    w.method('device', slotIn(ID3D11DEVICE_SLOTS, 'CreateRenderTargetView'), [held('texture'), 0,
        at('target')]);
    checked();
    w.method('context', slotIn(ID3D11DEVICECONTEXT_SLOTS, 'ClearRenderTargetView'), [
        held('target'), at('red')]);
    w.method('texture', 0, [at('iid'), at('surface')]);
    checked();
    surface('GetDC', 0, at('dc'));
    pixel(0, 0, RED);
    w.call('PatBlt', [held('dc'), 2, 1, 3, 2, WHITENESS]);
    surface('ReleaseDC', 0);
    surface('GetDC', 0, at('dc'));
    pixel(2, 1, WHITE);
    pixel(4, 2, WHITE);
    pixel(5, 2, RED);
    surface('ReleaseDC', 0);
    w.call('ExitProcess', [0]);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const worker of [true, false])
    {
        test(`what GDI draws into a texture is in it, ${bits} bits, ${worker ? 'with' : 'without'}`
            + ' a graphics worker', { timeout: 120_000 }, async()=>{
            const gpu = createFakeDevice();
            const { thread, openWorker } = graphicsThread({ frames: 'none' }, undefined,
                { keeps: true });
            /** @type {string[]} */
            const said = [];
            try
            {
                const app = await createApp({ executable: program(bits),
                    device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                        canvas: gpu.canvas, ...worker ? { openWorker } : {},
                        adapter: { vendor: 'fake', architecture: '',
                            description: 'a stand-in' } } });
                try
                {
                    app.on('loss', (/** @type {any} */ one)=>said.push(one.detail));
                    assert.equal(await app.run({ timeoutMs: 60_000 }), 0, 'the step it ended at');
                    assert.deepEqual(said, []);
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
        });
    }
}
