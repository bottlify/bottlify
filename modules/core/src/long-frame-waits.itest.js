/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A long frame says what it was made of: the report names what the thread that showed it waited for
 * and how long, on the process's own executor and on another.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const FOREVER = 0xffffffff;
/** Long, as a program's clock left behind by its start is brought up in the first waits. */
const [TIMED, SLEPT, AWAITED] = [300, 220, 1500];

/** Shows a frame, waits TIMED for what nobody sets, shows one, sleeps SLEPT, shows one, waits for
 * what another thread sets in AWAITED and shows the last. @param {32 | 64} bits */
const shows = bits=>widthProgram(bits, {
    imports: {
        'KERNEL32.dll': ['CreateEventA', 'SetEvent', 'WaitForSingleObject', 'Sleep', 'CreateThread',
            'ExitProcess'],
        'USER32.dll': ['CreateWindowExA', 'GetDC'],
        'GDI32.dll': ['ChoosePixelFormat', 'SetPixelFormat', 'SwapBuffers'],
        'OPENGL32.dll': ['wglCreateContext', 'wglMakeCurrent', 'glClear'],
    },
    data: { never: 8, go: 8, window: 8, drawing: 8, format: 8, context: 8,
        name: [...Buffer.from('STATIC'), 0],
        wanted: [40, 0, 1, 0, 0x25, 0, 0, 0, 0, 32, ...new Array(30).fill(0)] },
    routines: { other: { args: 1, body: w=>{
        w.call('Sleep', [AWAITED]);
        w.call('SetEvent', [held('go')]);
    } } },
}, w=>{
    const show = ()=>{
        w.call('glClear', [0x4000]);
        w.call('SwapBuffers', [held('drawing')]);
    };
    w.call('CreateEventA', [0, 0, 0, 0]);
    w.keep('never');
    w.call('CreateEventA', [0, 0, 0, 0]);
    w.keep('go');
    w.call('CreateWindowExA', [0, at('name'), 0, 0x10000000, 0, 0, 64, 64, 0, 0, 0, 0]);
    w.keep('window');
    w.call('GetDC', [held('window')]);
    w.keep('drawing');
    w.call('ChoosePixelFormat', [held('drawing'), at('wanted')]);
    w.keep('format');
    w.call('SetPixelFormat', [held('drawing'), held('format'), at('wanted')]);
    w.call('wglCreateContext', [held('drawing')]);
    w.keep('context');
    w.call('wglMakeCurrent', [held('drawing'), held('context')]);
    show();
    w.call('WaitForSingleObject', [held('never'), TIMED]);
    show();
    w.call('Sleep', [SLEPT]);
    show();
    w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
    w.call('WaitForSingleObject', [held('go'), FOREVER]);
    show();
    show();
    w.call('ExitProcess', [0]);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const cores of [1, 2])
    {
        test(`a long frame says what it waited for: ${bits} bits, ${cores} executor(s)`,
            { timeout: 60_000 }, async()=>{
                const gpu = createFakeDevice({ quiet: true });
                Object.assign(gpu.device, { queue: gpu.queue, features: new Set(),
                    createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler',
                        descriptor }) });
                const app = await createApp({ executable: shows(bits), exitNotice: false,
                    device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen,
                        canvas: gpu.canvas, adapter: {} }, cpu: { cores, eager: true } });
                await app.run({ timeoutMs: 30_000 });
                const { metrics } = (await app.diagnostics())
                    .find((/** @type {any} */ { name })=>name === 'log');
                /** @type {string[]} */
                const long = metrics.slowFrames.filter((/** @type {string} */ line)=>
                    Number(/^#\d+ (\d+)ms/.exec(line)?.[1]) > 60);
                const told = long.map(line=>/main waited: (.*?) x1 ended by (.*?) (\d+)ms/.exec(line));
                long.forEach((line, which)=>assert.ok(told[which], line));
                // The last, of another thread's making, is the longest whatever the start took.
                const [frame] = metrics.slowFrames;
                assert.match(frame, /^#2 /);
                assert.match(frame, /main waited: event "#\d+" x1 ended by (thread-\d+|the host) /);
                const [all, waited] = [/ (\d+)ms/, /x1 ended by .*? (\d+)ms/].map(part=>
                    Number(part.exec(frame)?.[1]));
                assert.ok(waited > all / 2, frame);
                await app.dispose();
            });
    }
}
