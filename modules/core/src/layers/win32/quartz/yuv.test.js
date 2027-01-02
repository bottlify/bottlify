/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The crate that makes a film's luma and colour differences a bitmap GDI draws. */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createMemory } from '@bottlify/cellar';
import { fourcc, imageSize } from '../mfplat/formats.js';
import { KINDS, yuvOf } from './yuv.js';

/** ITU-R BT.601 from 16 to 235, in real numbers. @param {number} y @param {number} u
 * @param {number} v */
const reference = (y, u, v)=>{
    const luma = (y - 16) * 255 / 219;
    const [blue, red] = [(u - 128) * 255 / 224, (v - 128) * 255 / 224];
    return [luma + 1.772 * blue, luma - 0.344136 * blue - 0.714136 * red, luma + 1.402 * red]
        .map(value=>Math.min(255, Math.max(0, value)));
};
/** @param {number} at @param {number} seed */
const noise = (at, seed)=>Math.imul(at + seed, 0x9e3779b1) >>> 24;

/** Where each pixel's three samples lie in a picture of each kind.
 * @type {Record<string, (x: number, y: number, w: number, h: number) => number[]>} */
const PLACES = {
    YV12: (x, y, w, h)=>[y * w + x, w * h * 5 / 4 + (y >> 1) * w / 2 + (x >> 1),
        w * h + (y >> 1) * w / 2 + (x >> 1)],
    I420: (x, y, w, h)=>[y * w + x, w * h + (y >> 1) * w / 2 + (x >> 1),
        w * h * 5 / 4 + (y >> 1) * w / 2 + (x >> 1)],
    NV12: (x, y, w, h)=>[y * w + x, w * h + (y >> 1) * w + (x & ~1),
        w * h + (y >> 1) * w + (x | 1)],
    YUY2: (x, y, w)=>[(y * w + x) * 2, (y * w + (x & ~1)) * 2 + 1, (y * w + (x & ~1)) * 2 + 3],
    UYVY: (x, y, w)=>[(y * w + x) * 2 + 1, (y * w + (x & ~1)) * 2, (y * w + (x & ~1)) * 2 + 2],
};

test('each kind is the colours BT.601 says, within one, at each width of address', async()=>{
    for (const reserve of [0, 2 ** 32])
    {
        const run = await createMemory({ memory: { hot: 4 << 20, reserve } });
        const convert = yuvOf(run);
        for (const [kind, places] of Object.entries(PLACES))
        {
            for (const [width, height] of [[2, 2], [16, 4], [38, 10], [64, 32]])
            {
                const size = /** @type {number} */ (imageSize(fourcc(kind), width, height));
                const from = run.place(size + 16, { name: 'yuv' });
                const to = run.place(width * height * 4 + 8, { name: 'yuv' });
                // A program's sample may lie at any address.
                const source = new Uint8Array(run.memory.buffer, from + 3, size);
                source.forEach((_, i)=>{
                    source[i] = noise(i, size);
                });
                const bitmap = new Uint8Array(run.memory.buffer, to, width * height * 4 + 8)
                    .fill(0xaa);
                convert(KINDS[fourcc(kind)], from + 3, to, width, height);
                for (let y = 0; y < height; y++)
                {
                    for (let x = 0; x < width; x++)
                    {
                        const [l, u, v] = places(x, y, width, height).map(at=>source[at]);
                        reference(l, u, v).forEach((value, c)=>{
                            const made = bitmap[(y * width + x) * 4 + c];
                            assert.ok(Math.abs(made - value) <= 1.01,
                                `${kind} ${width}x${height} (${x},${y},${c}): ${made}, ${value}`);
                        });
                    }
                }
                assert.ok(bitmap.subarray(width * height * 4).every(value=>value === 0xaa), kind);
                run.give(from);
                run.give(to);
            }
        }
    }
});
