/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** GIF and TIFF files this build writes, read back by the engine's readers (which are held to
 * another program's decoding by `media/internal/pictures.test.js`). */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createMemory } from '@bottlify/cellar';
import { decodeGifIndexed } from '../../media/internal/gif.js';
import { tiffImages, tiffRow, tiffSamples } from '../../media/internal/tiff.js';
import { encodedFile } from './encode.js';
import { gifFile } from './gif.js';
import { COMPRESSION, tiffFile } from './tiff.js';

/** A memory of each width of address. */
const RUNS = await Promise.all([0, 2 ** 32].map(reserve=>
    createMemory({ memory: { hot: 16 << 20, reserve } })));
/** What a row may be to a compressor: one string, strings that grow, and none that comes again.
 * @type {Record<string, (x: number, y: number) => number>} */
const KINDS = {
    flat: ()=>3,
    slope: (x, y)=>x * 3 + y & 255,
    noise: (x, y)=>Math.imul((x + 1) * 7919 ^ (y + 3) * 104729, 0x9e3779b1) >>> 21 & 255,
};
/** The last two fill the table of codes, and more than once. */
const SIZES = [[1, 1], [2, 1], [5, 3], [255, 2], [300, 40], [900, 70]];
const palette = Array.from({ length: 256 }, (_, i)=>(0xff000000 | i * 0x10305) >>> 0);

/** @param {(x: number, y: number) => number} at @param {number} length @param {number} height
 * @param {number} [most] */
const rowsOf = (at, length, height, most = 255)=>Array.from({ length: height }, (_, y)=>
    Uint8Array.from({ length }, (__, x)=>at(x, y) & most));

test('a GIF is read back as its indices and its colours', ()=>{
    for (const run of RUNS)
    {
        for (const [kind, at] of Object.entries(KINDS))
        {
            for (const [width, height] of SIZES)
            {
                for (const colours of [2, 5, 16, 256])
                {
                    const most = colours === 5 ? 3 : colours - 1;
                    const rows = rowsOf(at, width, height, most);
                    const { frames } = decodeGifIndexed(encodedFile(gifFile({ width, height, bpp: 8,
                        rows, palette: palette.slice(0, colours), alpha: false }, run)));
                    const label = `${kind} ${width}x${height}, ${colours}`;
                    assert.equal(frames.length, 1);
                    assert.ok(Buffer.concat(rows).equals(Buffer.from(frames[0].indices)), label);
                    assert.deepEqual([...frames[0].table.subarray(0, 3 * colours)],
                        palette.slice(0, colours).flatMap(c=>
                            [c >> 16 & 255, c >> 8 & 255, c & 255]), label);
                    assert.equal(frames[0].transparent, -1);
                }
            }
        }
    }
});

test('the first colour with no alpha is a GIF\'s transparent one', ()=>{
    const [frame] = decodeGifIndexed(encodedFile(gifFile({ width: 2, height: 1, bpp: 8,
        rows: [Uint8Array.of(0, 2)], palette: [0xff000000, 0xffffffff, 0x00ffffff], alpha: true },
    RUNS[0]))).frames;
    assert.equal(frame.transparent, 2);
});

test('a TIFF is read back as it was, by every compression it is written in', ()=>{
    for (const run of RUNS)
    {
        for (const [kind, at] of Object.entries(KINDS))
        {
            for (const [width, height] of SIZES)
            {
                for (const [bpp, more] of /** @type {[number, object][]} */ ([[8, { grey: true }],
                    [8, { palette }], [1, { grey: true }], [24, {}], [32, { alpha: true }],
                    [48, { order: [0, 1, 2, 3, 4, 5] }]]))
                {
                    for (const compression of Object.values(COMPRESSION))
                    {
                        const length = Math.ceil(width * bpp / 8);
                        const rows = rowsOf(at, length, height);
                        const file = encodedFile(tiffFile({ width, height, bpp, rows, palette: [],
                            alpha: false, ...more }, run, compression));
                        const { images: [image, ...rest] } = tiffImages(file);
                        const label = `${kind} ${width}x${height}, ${bpp}, ${compression}`;
                        assert.equal(rest.length, 0);
                        assert.deepEqual([image.width, image.height, tiffRow(image)],
                            [width, height, length], label);
                        const out = Buffer.alloc(length * height);
                        tiffSamples(file, image, out);
                        const step = bpp === 24 || bpp === 32 ? bpp / 8 : 1;
                        // Red first in the file, and blue in the row.
                        const wanted = Buffer.concat(rows.map(row=>row.map((_, x)=>row[step === 1
                            ? x : x % step === 0 ? x + 2 : x % step === 2 ? x - 2 : x])));
                        assert.ok(wanted.equals(out), label);
                    }
                }
            }
        }
    }
});
