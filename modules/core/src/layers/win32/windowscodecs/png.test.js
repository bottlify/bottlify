/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync, inflateSync } from 'node:zlib';

import { createMemory } from '@bottlify/cellar';
import { encodedFile } from './encode.js';
import { pngEncoding } from './png.js';
import { pngParts, unfiltered } from './png.fixture.js';

/** A memory of each width of address. */
const RUNS = await Promise.all([0, 2 ** 32].map(reserve=>
    createMemory({ memory: { hot: 16 << 20, reserve } })));
/** Numbers that repeat nowhere a compressor would see. @param {number} seed */
const noise = seed=>{
    let state = seed;
    return ()=>{
        state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0;
        return (state ^ state >>> 13) & 255;
    };
};

/** @param {number} length @param {number} height @param {(x: number, y: number) => number} at */
const rowsOf = (length, height, at)=>Array.from({ length: height }, (_, y)=>
    Uint8Array.from({ length }, (__, x)=>at(x, y)));

/** What a picture's rows may be to a compressor. @type {Record<string, (x: number, y: number) =>
 * number>} */
const KINDS = {
    flat: ()=>7,
    slope: (x, y)=>x + y * 3,
    repeats: (x, y)=>(x * x + y % 5) % 251,
    noise: noise(7),
    mixed: (next=>(/** @type {number} */ x, /** @type {number} */ y)=>
        (y >> 4 & 1 ? next() : x >> 5))(noise(9)),
};

test('every picture is read back by another reader as it was, of each kind, size and depth', ()=>{
    for (const run of RUNS)
    {
        for (const [kind, at] of Object.entries(KINDS))
        {
            // With its filter's byte, a row of the last ends where a block does, at 8 bits.
            for (const [width, height] of [[1, 1], [3, 2], [255, 40], [700, 130], [40000, 3],
                [32767, 3]])
            {
                for (const bpp of [8, 24, 32])
                {
                    const rows = rowsOf(width * bpp / 8, height, at);
                    const file = encodedFile(pngEncoding({ width, height, bpp, rows, palette:
                        bpp === 8 ? Array.from({ length: 256 }, (_, i)=>0xff000000 + i) : [],
                    alpha: bpp === 32 }, run));
                    const step = bpp / 8;
                    const order = bpp === 8 ? [0] : bpp === 24 ? [2, 1, 0] : [2, 1, 0, 3];
                    const wanted = Buffer.concat(rows.map(row=>Uint8Array.from(row, (_, x)=>
                        row[x - x % step + order[x % step]])));
                    const read = unfiltered(inflateSync(pngParts(file).IDAT), width * step, step);
                    assert.ok(wanted.equals(read), `${kind} ${width}x${height}, ${bpp}`);
                }
            }
        }
    }
});

test('data is no larger than a tenth over what zlib makes of the same rows', ()=>{
    for (const kind of ['slope', 'repeats', 'mixed'])
    {
        const rows = rowsOf(900, 400, KINDS[kind]);
        const data = pngParts(encodedFile(pngEncoding({ width: 300, height: 400, bpp: 24, rows,
            palette: [], alpha: false }, RUNS[0]))).IDAT;
        const zlib = deflateSync(inflateSync(data), { level: 6 });
        // A block of ours is 32 KiB, and each has its own codes to say.
        const heads = 32 * Math.ceil(400 * 901 / 32768);
        assert.ok(data.length <= zlib.length * 1.1 + heads,
            `${kind}: ${data.length}, ${zlib.length}`);
    }
});

test('what cannot be made smaller grows by no more than a stored block\'s head', ()=>{
    const next = noise(3);
    const rows = rowsOf(30000, 30, next);
    const encoding = pngEncoding({ width: 10000, height: 30, bpp: 24, rows, palette: [],
        alpha: false }, RUNS[0]);
    const file = encodedFile(encoding);
    assert.ok(file.length <= encoding.size, `${file.length}, ${encoding.size}`);
    const data = pngParts(file).IDAT;
    const raw = 30 * 30001;
    assert.ok(data.length <= raw + 6 + 5 * Math.ceil(raw / 32768), `${data.length - raw}`);
});

test('codes as uneven as they come stay within fifteen bits', ()=>{
    // Each value twice as often as the last: an unlimited code of the rarest has a bit for each.
    const values = Array.from({ length: 16 }, (_, i)=>new Array(1 << i).fill(i * 16)).flat();
    const next = noise(5);
    for (let i = values.length - 1; i > 0; i--)
    {
        const j = (next() << 16 | next() << 8 | next()) % (i + 1);
        [values[i], values[j]] = [values[j], values[i]];
    }
    const palette = Array.from({ length: 256 }, (_, i)=>0xff000000 + i);
    const row = Uint8Array.from(values.slice(0, 32000));
    const file = encodedFile(pngEncoding({ width: row.length, height: 1, bpp: 8, rows: [row],
        palette, alpha: false }, RUNS[0]));
    assert.ok(Buffer.from(row).equals(unfiltered(inflateSync(pngParts(file).IDAT), row.length, 1)));
});
