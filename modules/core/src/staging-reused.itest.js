/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Direct3D 11 program that writes a staging texture it may also read, copies it, lets go of it
 * and makes the next one: what was copied is what it wrote, though the next lies in the same place
 * and is empty before the graphics worker makes the copy.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { graphicsThread } from './host/graphics-thread.fixture.js';
import { ID3D11DEVICECONTEXT_SLOTS, ID3D11DEVICE_SLOTS } from './layers/graphics/seam/d3d11.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const [BGRA8, STAGING, SAMPLED, READ_WRITE, MAP_READ_WRITE] = [87, 3, 8, 0x30000, 3];
const WRITTEN = 0x12345678;

/** @param {readonly [string, number, string?][]} slots @param {string} name */
const slotIn = (slots, name)=>3 + slots.findIndex(([entry])=>entry === name);

/** @param {32 | 64} bits */
const program = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['ExitProcess'], 'D3D11.dll': ['D3D11CreateDevice'] },
    text: {},
    data: {
        ...Object.fromEntries(['device', 'context', 'texture', 'first', 'second']
            .map(name=>[name, bits / 8])),
        desc: [8, 8, 1, 1, BGRA8, 1, 0, 0, SAMPLED, 0, 0].flatMap(u32),
        staging: [8, 8, 1, 1, BGRA8, 1, 0, STAGING, 0, READ_WRITE, 0].flatMap(u32),
        mapped: bits / 8 + 8, written: u32(WRITTEN), seen: 4,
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
    /** @param {string} desc @param {string} out */
    const made = (desc, out)=>{
        w.method('device', slotIn(ID3D11DEVICE_SLOTS, 'CreateTexture2D'), [at(desc), 0, at(out)]);
        checked();
    };
    /** @param {string} name @param {import('../../../tools/fixtures/width-program.mjs').Argument[]}
     *     args */
    const context = (name, ...args)=>
        w.method('context', slotIn(ID3D11DEVICECONTEXT_SLOTS, name), args);
    w.call('D3D11CreateDevice', [0, 1, 0, 0, 0, 0, 7, at('device'), 0, at('context')]);
    checked();
    made('desc', 'texture');
    made('staging', 'first');
    context('Map', held('first'), 0, MAP_READ_WRITE, 0, at('mapped'));
    checked();
    w.copyThrough('mapped', 0, 'written');
    context('Unmap', held('first'), 0);
    context('CopyResource', held('texture'), held('first'));
    w.method('first', 2);
    made('staging', 'second');
    context('CopyResource', held('second'), held('texture'));
    context('Map', held('second'), 0, MAP_READ_WRITE, 0, at('mapped'));
    checked();
    w.load('mapped');
    w.put(0x8b, 0x00); // mov eax, [eax]
    w.keep('seen');
    w.compare('seen', 0, WRITTEN);
    w.jump('jz', 'same');
    w.call('ExitProcess', [99]);
    w.label('same');
    w.call('ExitProcess', [0]);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`what was copied out of a staging texture let go of is what was written, ${bits} bits`,
        { timeout: 120_000 }, async()=>{
            const gpu = createFakeDevice();
            const { thread, openWorker } = graphicsThread({ frames: 'none' }, undefined,
                { keeps: true });
            try
            {
                const app = await createApp({ executable: program(bits),
                    device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                        canvas: gpu.canvas, openWorker, adapter: { vendor: 'fake',
                            architecture: '', description: 'a stand-in' } } });
                try
                {
                    assert.equal(await app.run({ timeoutMs: 60_000 }), 0, 'the step it ended at');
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
