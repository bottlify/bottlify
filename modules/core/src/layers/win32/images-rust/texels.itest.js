/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of D3DX's texels in Rust: levels of seeded bytes down them and down the JavaScript they
 * replaced, every format, every size a block or a side can end at, in the run's memory and out of
 * it. The bytes are the same.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { FMT, isSupported, layoutOf } from '../d3dx9/formats.js';
import { decodeTexels, encodeTexels, halve, resample } from '../d3dx9/reference/pixels.js';
import { texelsOf } from './texels.js';

const run = await createMemory({ memory: { hot: 16 << 20 } });
const texels = texelsOf(run);
const SIZES = [[1, 1], [2, 1], [1, 2], [3, 5], [4, 4], [5, 3], [7, 7], [8, 4], [16, 9], [33, 2]];

let seed = 1;
/** @param {number} n */
const random = n=>{
    seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 >>> 0;
    return ((seed ^ seed >>> 13) >>> 0) % n;
};
/** Bytes in the run, or the heap's: a picture as a whole, or one of few colours. */
const bytesOf = (/** @type {number} */ length, /** @type {boolean} */ inRun)=>{
    const bytes = inRun ? new Uint8Array(run.memory.buffer, run.place(length + 8), length)
        : new Uint8Array(length);
    const few = random(3) === 0;
    return bytes.map(()=>(few ? random(2) * 255 : random(256)));
};

test('a level of every format is read, written, halved and picked as the JavaScript did', ()=>{
    const formats = Object.values(FMT).filter(format=>isSupported(format) || format === FMT.P8);
    assert.ok(formats.length > 20);
    for (const [width, height] of SIZES)
    {
        for (const format of formats)
        {
            for (const inRun of [true, false, true])
            {
                const what = `format ${format}, ${width}x${height}, ${
                    inRun ? 'in' : 'out of'} the run`;
                const { rowBytes, rows } = format === FMT.P8 ? { rowBytes: width, rows: height }
                    : layoutOf(format, width, height);
                const data = bytesOf(rowBytes * rows, inRun);
                const palette = format === FMT.P8 ? bytesOf(1024, inRun) : undefined;
                const read = format === FMT.P8
                    ? texels.transfer(data, { format, width, height }, width,
                        new Uint8Array(width * height * 4),
                        { format: FMT.A8R8G8B8, width, height }, width * 4, palette)
                    : texels.decode(format, data, width, height);
                assert.deepEqual(read, decodeTexels(format, data, width, height, palette), what);
                const bgra = bytesOf(width * height * 4, inRun);
                if (format !== FMT.P8)
                {
                    assert.deepEqual(texels.encode(format, bgra, width, height),
                        encodeTexels(format, bgra, width, height), `into ${what}`);
                }
            }
        }
        const bgra = bytesOf(width * height * 4, true);
        const half = halve(bgra, width, height);
        assert.deepEqual(texels.halve(bgra, width, height), half.bgra,
            `half of ${width}x${height}`);
        for (const [w, h] of SIZES)
        {
            assert.deepEqual(texels.resample(bgra, width, height, w, h),
                resample(bgra, width, height, w, h), `${width}x${height} to ${w}x${h}`);
        }
        // Over its own beginning, as a loader makes its mips.
        const over = bgra.subarray(0, half.bgra.length);
        assert.deepEqual(texels.halve(bgra, width, height, over), half.bgra);
    }
});

test('rows a pitch apart are read and written in place, and what is between them stays', ()=>{
    for (const format of [FMT.R5G6B5, FMT.R8G8B8, FMT.A8R8G8B8, FMT.DXT1, FMT.DXT5])
    {
        const [width, height] = [7, 6];
        const { rowBytes, rows } = layoutOf(format, width, height);
        const pitch = rowBytes + 9;
        const apart = bytesOf(pitch * rows, true);
        const packed = Uint8Array.from({ length: rowBytes * rows }, (_, at)=>
            apart[Math.floor(at / rowBytes) * pitch + at % rowBytes]);
        const bgra = decodeTexels(format, packed, width, height);
        const level = { format, width, height };
        const whole = { format: FMT.A8R8G8B8, width, height };
        assert.deepEqual(texels.transfer(apart, level, pitch, new Uint8Array(bgra.length), whole,
            width * 4), bgra);
        const before = apart.slice();
        const encoded = encodeTexels(format, bgra, width, height);
        texels.transfer(bgra, whole, width * 4, apart, level, pitch);
        before.forEach((value, at)=>{
            const [row, column] = [Math.floor(at / pitch), at % pitch];
            assert.equal(apart[at], column < rowBytes ? encoded[row * rowBytes + column] : value);
        });
    }
});

test('a level shorter than its size says so', ()=>{
    assert.throws(()=>texels.decode(FMT.DXT1, new Uint8Array(7), 4, 4), /level of format/);
});
