/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A DirectDraw 7 program built from one source at both widths (`test/fixtures/src/ddraw.c` says
 * which calls): its own checks pass, a surface handed to a pointer it cannot write refused among
 * them, and the picture it puts on the screen is the same, byte for byte. It asks for d3d8.dll as
 * well, which a 64-bit program does not find (`libraries-32.js`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp, isWindowsLibrary } from './app.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';

const WIDTH = 640;
const HEIGHT = 480;

/** What the program leaves on the screen. @param {string} name @param {number} checks */
async function pictureOf(name, checks){
    const gpu = createFakeDevice();
    Object.assign(gpu.device, { features: new Set(),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const app = await createApp({
        executable: new Uint8Array(await readFile(new URL(`../test/fixtures/${name}.exe`,
            import.meta.url))),
        device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
            adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
    try
    {
        /** @type {string[]} */
        const output = [];
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
            output.push(text));
        const code = await app.run({ timeoutMs: 100000 });
        const lines = output.join('').split('\r\n').filter(Boolean);
        assert.deepEqual(lines.filter(line=>!line.startsWith('ok   ')), [], name);
        assert.equal(lines.length, checks, `every check was reached:\n${lines.join('\n')}`);
        assert.equal(code, 0);
        assert.deepEqual([gpu.canvas.width, gpu.canvas.height], [WIDTH, HEIGHT]);
        return gpu.screen.getCurrentTexture().bytes.slice(0, WIDTH * HEIGHT * 4);
    }
    finally
    {
        await app.dispose();
    }
}

test('a DirectDraw program shows the same picture at both widths', { timeout: 120000 }, async()=>{
    const narrow = await pictureOf('ddraw', 15);
    const wide = await pictureOf('ddraw64', 17);
    /** @param {number} x @param {number} y */
    const pixel = (x, y)=>[...narrow.subarray((y * WIDTH + x) * 4, (y * WIDTH + x) * 4 + 3)];
    assert.deepEqual(pixel(10, 10), [0x60, 0x40, 0x20], 'the fill');
    assert.deepEqual(pixel(100 + 5, 50 + 7), [7, 5, 0x80], 'the picture');
    assert.ok(Buffer.from(narrow).equals(Buffer.from(wide)));
});

test('d3d8.dll is Windows\' own in a 32-bit process and in no list of a 64-bit one', ()=>{
    assert.equal(isWindowsLibrary('D3D8.dll'), true);
    assert.equal(isWindowsLibrary('D3D8.dll', undefined, 64), false);
    assert.equal(isWindowsLibrary('d3d9.dll', undefined, 64), true);
});
