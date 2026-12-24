/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GL } from './constants.js';
import { bytesAllocatedBy } from './allocation.fixture.js';
import { packImage, readRows } from './context-pixels.js';

/** A framebuffer whose every byte says where it lies. @param {number} width @param {number} height */
const frameOf = (width, height)=>/** @type {any} */ ({ width, height,
    bytes: Uint8Array.from({ length: width * height * 4 }, (_, at)=>at * 7 + (at >> 8) & 255) });

test('a block of the framebuffer is read bottom row first, zero where it lies outside', ()=>{
    const frame = frameOf(13, 9);
    for (const [x, y, width, height] of [[0, 0, 13, 9], [3, 2, 5, 4], [-2, -3, 8, 7],
        [9, 6, 8, 8], [-4, -4, 30, 30], [20, 0, 4, 4], [0, -9, 4, 4], [2, 2, 0, 3]])
    {
        const texels = readRows(frame, x, y, width, height);
        assert.equal(texels.length, width * height * 4);
        for (let row = 0; row < height; row++)
        {
            for (let column = 0; column < width; column++)
            {
                const [fx, fy] = [x + column, 8 - (y + row)];
                const at = (fy * 13 + fx) * 4;
                const expected = fx < 0 || fx >= 13 || fy < 0 || fy >= 9 ? [0, 0, 0, 0]
                    : [2, 1, 0, 3].map(one=>frame.bytes[at + one]);
                const to = (row * width + column) * 4;
                assert.deepEqual([...texels.subarray(to, to + 4)], expected);
            }
        }
    }
});

test('an image is laid out as the format, the type and the pack state say', ()=>{
    /** @type {[number, number[]][]} */
    const formats = [[GL.RGBA, [0, 1, 2, 3]], [GL.RGB, [0, 1, 2]], [GL.BGRA, [2, 1, 0, 3]],
        [GL.BGR, [2, 1, 0]], [GL.LUMINANCE_ALPHA, [0, 3]], [GL.ALPHA, [3]], [GL.GREEN, [1]]];
    /** @type {[number, number, (view: DataView, at: number) => number, (byte: number) => number][]} */
    const types = [[GL.UNSIGNED_BYTE, 1, (view, at)=>view.getUint8(at), byte=>byte],
        [GL.UNSIGNED_SHORT, 2, (view, at)=>view.getUint16(at, true), byte=>byte * 257],
        [GL.UNSIGNED_INT, 4, (view, at)=>view.getUint32(at, true), byte=>byte * 16843009],
        [GL.FLOAT, 4, (view, at)=>view.getFloat32(at, true), byte=>Math.fround(byte / 255)]];
    const [width, height] = [5, 3];
    const texels = Uint8Array.from({ length: width * height * 4 }, (_, at)=>at * 11 & 255);
    for (const pack of [{ alignment: 4, rowLength: 0, skipRows: 0, skipPixels: 0 },
        { alignment: 1, rowLength: 7, skipRows: 2, skipPixels: 1 }])
    {
        for (const [format, components] of formats)
        {
            for (const [type, size, read, value] of types)
            {
                const out = /** @type {Uint8Array} */ (
                    packImage(texels, width, height, format, type, pack));
                const pixel = components.length * size;
                const row = (pack.rowLength || width) * pixel;
                const stride = size >= pack.alignment ? row
                    : Math.ceil(row / pack.alignment) * pack.alignment;
                const view = new DataView(out.buffer);
                assert.equal(out.length, (pack.skipRows + height - 1) * stride
                    + (pack.skipPixels + width) * pixel);
                for (let at = 0; at < width * height * components.length; at++)
                {
                    const which = at % components.length;
                    const place = (at - which) / components.length;
                    const [x, y] = [place % width, Math.floor(place / width)];
                    assert.equal(read(view, (pack.skipRows + y) * stride
                        + (pack.skipPixels + x) * pixel + which * size),
                    value(texels[place * 4 + components[which]]), `${format} ${type}`);
                }
            }
        }
    }
});

test('reading a frame makes its two images and nothing a pixel', async()=>{
    const frame = frameOf(256, 256);
    const pack = { alignment: 4, rowLength: 0, skipRows: 0, skipPixels: 0 };
    const read = ()=>packImage(readRows(frame, 0, 0, 256, 256), 256, 256, GL.RGB,
        GL.UNSIGNED_BYTE, pack);
    read();
    const bytes = await bytesAllocatedBy(read, { windows: 3 });
    assert.ok(bytes < 65536, `${bytes} bytes on the heap for 65536 pixels`);
});
