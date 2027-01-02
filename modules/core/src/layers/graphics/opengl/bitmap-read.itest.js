/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A context on a memory DC draws into the bitmap selected, on the program's own side: what it reads
 * is that bitmap's, whoever draws for the windows (Wine's opengl32 test_bitmap_rendering).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL, PFD } from './constants.js';
import { PIXEL_FORMATS } from './pixelformat.js';

process.env.BOTTLIFY_GL_MODELS = 'both';
// reference: a bitmap's context is the JavaScript one, in the package too.
const { begin, side } = await import('./two-sides.fixture.js');

const [MEMORY_DC, OUT] = [0x20, 0x3000];
const FORMAT = 1 + PIXEL_FORMATS.findIndex(format=>
    (format.dwFlags & PFD.DRAW_TO_BITMAP) !== 0 && format.cColorBits === 32);
/** @param {number} value */
const float = value=>new Uint32Array(Float32Array.of(value).buffer)[0];

test('a bitmap is read before anything is drawn, and after', async t=>{
    const bytes = new Uint8Array(4 * 4 * 4).fill(0xcd);
    const on = await side(true, { bitmap: { hdc: MEMORY_DC, bitmap: 0x100, surface: { width: 4,
        height: 4, bitCount: 32, pitch: 16, topDown: true, bytes, offset: 0 } } });
    t.after(()=>on.end());
    const { gl } = on;
    // A window's context beside it, drawn by the other side.
    await begin(on);
    assert.equal(await gl('wglSetPixelFormat', MEMORY_DC, FORMAT, 0), 1);
    const context = await gl('wglCreateContext', MEMORY_DC);
    assert.equal(await gl('wglMakeCurrent', MEMORY_DC, context), 1);
    const read = async()=>{
        on.write(OUT, new Uint8Array(4));
        await gl('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, OUT);
        return on.read(OUT, 3);
    };
    assert.deepEqual(await read(), [0xcd, 0xcd, 0xcd]);
    await gl('glClearColor', float(0x22 / 255), float(0x33 / 255), float(0x44 / 255), 0);
    await gl('glClear', GL.COLOR_BUFFER_BIT);
    assert.equal(bytes[0], 0xcd, 'not before glFinish');
    await gl('glFinish');
    assert.deepEqual([...bytes.subarray(0, 3)], [0x44, 0x33, 0x22]);
    assert.deepEqual(await read(), [0x22, 0x33, 0x44]);
    assert.equal(await gl('glGetError'), 0);
    assert.deepEqual(on.said, []);
});
