/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of WIC's rows in Rust: every format into every other, turned, scaled and cut to a
 * palette, down the crate by the faces WIC and GDI+ call and down the JavaScript they replaced.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { ImageBytes } from '../../media/internal/encoded-image.js';
import { FORMATS, converts, rowBytes } from '../windowscodecs/formats.js';
import { convertRow } from '../windowscodecs/reference/codecs.js';
import { scaled, turned } from '../windowscodecs/reference/geometry.js';
import { medianCut } from '../windowscodecs/reference/median-cut.js';
import { flippedSource, heldSource, scaledSource } from '../windowscodecs/sources.js';
import { rowsOf } from './rows.js';

const run = await createMemory({ memory: { hot: 16 << 20 } });
const rows = rowsOf(run);
let seed = 7;
/** @param {number} n */
const random = n=>{
    seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 >>> 0;
    return ((seed ^ seed >>> 13) >>> 0) % n;
};
/** A picture's bytes: floats and halves of sane values, the rest anything.
 * @param {typeof FORMATS[0]} format @param {number} length */
const pictureOf = (format, length)=>{
    const bytes = Uint8Array.from({ length }, ()=>random(256));
    if (/Float/.test(format.name))
    {
        new Float32Array(bytes.buffer, 0, length >> 2).forEach((_, at, values)=>{
            values[at] = (random(1300) - 100) / 1000;
        });
    }
    else if (/Half/.test(format.name))
    {
        new Uint16Array(bytes.buffer, 0, length >> 1).forEach((_, at, values)=>{
            values[at] = 0x3000 + random(0xc00);
        });
    }
    return bytes;
};
const PALETTE = Array.from({ length: 256 }, ()=>(random(0x1000000) | (0xff << 24)) >>> 0);

test('a row of every format is made a row of every other', ()=>{
    let pairs = 0;
    for (const from of FORMATS)
    {
        for (const to of FORMATS.filter(one=>converts(from, one)))
        {
            for (const width of [1, 7, 16])
            {
                const row = pictureOf(from, Math.ceil(rowBytes(from, width) / 4) * 4)
                    .subarray(0, rowBytes(from, width));
                const colours = PALETTE.slice(0, to.indexed ? 1 << to.bpp : 256);
                assert.deepEqual(rows.convert(from, to, row, width, PALETTE, colours,
                    new Uint8Array(rowBytes(to, width))),
                convertRow(from, to, row, width, PALETTE, colours),
                `${width} of ${from.name} in ${to.name}`);
                pairs++;
            }
        }
    }
    assert.ok(pairs > 4000);
});

test('a source turned or scaled gives the rows the JavaScript gave, in parts too', async()=>{
    let middles = 0;
    for (const format of FORMATS)
    {
        for (const [width, height] of [[9, 5], [1, 7], [16, 1]])
        {
            const pitch = Math.ceil(rowBytes(format, width) / 4) * 4 + 4;
            const bytes = pictureOf(format, pitch * height);
            const source = heldSource({ width, height, format: format.guid, dpiX: 96, dpiY: 96 },
                ()=>null, ()=>({ bytes, stride: pitch }));
            const size = { width, height };
            /** @param {import('../windowscodecs/sources.js').Transform} transform
             * @param {{ width: number, height: number }} to
             * @param {(rect: import('../windowscodecs/sources.js').Rect) => Uint8Array} expected
             * @param {string} what */
            const same = async(transform, to, expected, what)=>{
                const x = random(to.width);
                const y = random(to.height);
                for (const rect of [{ x: 0, y: 0, ...to },
                    { x, y, width: to.width - x, height: to.height - y }])
                {
                    const work = new ImageBytes(run);
                    const is = await transform.copy(null, rect, /** @type {any} */ (work));
                    const was = expected(rect);
                    const where = `${what} ${format.name} ${width}x${height} ${
                        JSON.stringify(rect)}`;
                    // A grey averaged to the very middle of two goes through the sRGB curve and
                    // back, whose last bit is the machine's.
                    if (format.name === '8bppGray' && is.every((value, at)=>
                        Math.abs(value - was[at]) < 2))
                    {
                        middles += is.filter((value, at)=>value !== was[at]).length;
                        work.release();
                        continue;
                    }
                    assert.deepEqual(is, was, where);
                    work.release();
                }
            };
            for (const options of [0, 1, 2, 3, 8, 9, 10, 11, 16, 17, 18, 19, 24, 27])
            {
                await same(flippedSource(source, options), options & 1
                    ? { width: height, height: width } : size,
                rect=>turned(format, bytes, pitch, size, options, rect), `turned ${options}`);
            }
            for (const [w, h] of [[4, 7], [9, 5], [20, 2], [1, 1], [3, 23]])
            {
                for (const mode of [0, 3])
                {
                    await same(scaledSource(source, w, h, mode), { width: w, height: h },
                        rect=>scaled(format, bytes, pitch, size, { width: w, height: h }, mode,
                            rect),
                        `scaled ${w}x${h} by ${mode}`);
                }
            }
        }
    }
    assert.ok(middles < 20, `${middles} pixels of grey fell otherwise`);
});

test('a picture is cut to the colours the JavaScript cut it to', ()=>{
    for (let n = 0; n < 60; n++)
    {
        const few = random(2) === 0;
        const bgra = Uint8Array.from({ length: 4 * random(200) }, ()=>(few ? random(3) * 120
            : random(256)));
        const count = 1 + random(40);
        for (const alpha of [false, true])
        {
            assert.deepEqual(rows.medianCut(bgra, count, alpha), medianCut(bgra, count, alpha),
                `${bgra.length / 4} pixels to ${count}, ${alpha}`);
        }
    }
});
