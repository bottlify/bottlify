/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createMemory } from '@bottlify/cellar';
import { decodeJpeg } from '../../media/internal/jpeg.js';
import { encodedFile } from './encode.js';
import { jpegEncoding } from './jpeg.js';

/** @typedef {(x: number, y: number, channel: number) => number} Shade */

/** A memory of each width of address. */
const RUNS = await Promise.all([0, 2 ** 32].map(reserve=>
    createMemory({ memory: { hot: 16 << 20, reserve } })));
/** A smooth picture: what a photograph is to a JPEG. @type {Shade} */
const smooth = (x, y, c)=>Math.round(128 + 100 * Math.sin((x + 2 * c) / 19) * Math.cos(y / 23));
/** One where every coefficient is large, the longest codes among them. @type {Shade} */
const harsh = (x, y, c)=>((x * 7919 + y * 104729 + c * 1299709) * 2654435761 >>> 24) & 255;

/** A picture in blue, green and red, or grey. @param {Shade} shade @param {number} width
 * @param {number} height @param {number} bytes  a pixel's */
const picture = (shade, width, height, bytes)=>({ width, height, bpp: bytes * 8, alpha: false,
    palette: [], grey: bytes === 1,
    rows: Array.from({ length: height }, (_, y)=>Uint8Array.from({ length: width * bytes },
        (__, i)=>shade(Math.floor(i / bytes), y, i % bytes))) });

/** The mean and the largest difference of a file read back from what it was made of.
 * @param {ReturnType<typeof picture>} image @param {Uint8Array} file */
function differences(image, file){
    const read = decodeJpeg(file);
    assert.deepEqual([read.width, read.height], [image.width, image.height]);
    const bytes = image.bpp / 8;
    const channels = bytes === 1 ? 1 : 3;
    assert.equal(read.components, channels);
    let [sum, most] = [0, 0];
    for (let y = 0; y < image.height; y++)
    {
        for (let x = 0; x < image.width; x++)
        {
            const at = (y * image.width + x) * channels;
            const [luma, blue, red] = read.samples.subarray(at, at + 3);
            // JFIF's, from luma and the two differences.
            const colour = channels === 1 ? [luma] : [luma + 1.772 * (blue - 128),
                luma - 0.344136 * (blue - 128) - 0.714136 * (red - 128),
                luma + 1.402 * (red - 128)];
            for (let c = 0; c < channels; c++)
            {
                const was = image.rows[y][x * bytes + c];
                const now = Math.min(255, Math.max(0, colour[c]));
                sum += Math.abs(was - now);
                most = Math.max(most, Math.abs(was - now));
            }
        }
    }
    return { mean: sum / (image.width * image.height * channels), most };
}

test('a smooth picture is read back near to what it was, of any size and sampling', ()=>{
    for (const run of RUNS)
    {
        for (const [width, height] of [[1, 1], [8, 8], [7, 9], [17, 33], [64, 50]])
        {
            for (const bytes of [1, 3, 4])
            {
                for (const sampling of [[1, 1], [2, 1], [1, 2], [2, 2]])
                {
                    const image = picture(smooth, width, height, bytes);
                    const { mean } = differences(image, encodedFile(jpegEncoding(image, run,
                        { sampling: /** @type {[number, number]} */ (sampling) })));
                    assert.ok(mean < 3, `${width}x${height}, ${bytes}, ${sampling}: ${mean}`);
                }
            }
        }
    }
});

test('at full quality with no channel halved every point is within five of itself', ()=>{
    for (const run of RUNS)
    {
        const image = picture(harsh, 40, 24, 3);
        const { most } = differences(image, encodedFile(jpegEncoding(image, run,
            { quality: 1, sampling: [1, 1] })));
        assert.ok(most <= 5, `${most}`);
    }
});

test('a lower quality is a smaller file and a worse picture', ()=>{
    const image = picture(smooth, 64, 64, 3);
    const files = [1, 0.9, 0.5, 0.1, 0].map(quality=>
        encodedFile(jpegEncoding(image, RUNS[0], { quality })));
    for (let i = 1; i < files.length; i++)
    {
        assert.ok(files[i].length < files[i - 1].length, `${i}`);
        assert.ok(differences(image, files[i]).mean > differences(image, files[i - 1]).mean);
    }
});

test('the file says its dots an inch, or none', ()=>{
    const image = picture(smooth, 8, 8, 3);
    const density = (/** @type {Uint8Array} */ file)=>[...file.subarray(13, 18)];
    assert.deepEqual(density(encodedFile(jpegEncoding({ ...image, dpi: [300, 72] }, RUNS[0]))),
        [1, 1, 44, 0, 72]);
    assert.deepEqual(density(encodedFile(jpegEncoding(image, RUNS[0]))), [1, 0, 96, 0, 96]);
});

test('a picture is written by pieces of the size said before, and its rows asked twice', ()=>{
    const image = picture(harsh, 33, 40, 3);
    const file = jpegEncoding(image, RUNS[0]);
    let length = 0;
    file.write((count, fill)=>{
        fill(new Uint8Array(count));
        length += count;
    });
    assert.equal(length, file.size);
});

test('each table of codes is whole: a value for every code, each once, every one a block has', ()=>{
    const file = encodedFile(jpegEncoding(picture(smooth, 8, 8, 3), RUNS[0]));
    /** @type {Map<number, number[]>} */
    const tables = new Map();
    for (let at = 2; file[at + 1] !== 0xda; at += 2 + (file[at + 2] << 8 | file[at + 3]))
    {
        if (file[at + 1] === 0xc4)
        {
            const values = [...file.subarray(at + 21, at + 2 + (file[at + 2] << 8 | file[at + 3]))];
            const codes = file.subarray(at + 5, at + 21).reduce((sum, count)=>sum + count, 0);
            assert.equal(values.length, codes, `${file[at + 4]}`);
            tables.set(file[at + 4], values.sort((a, b)=>a - b));
        }
    }
    const first = Array.from({ length: 12 }, (_, size)=>size);
    // The end of a block, sixteen zeros, and up to fifteen of them before one to ten bits.
    const rest = Array.from({ length: 256 }, (_, value)=>value).filter(value=>
        value === 0 || value === 0xf0 || (value & 15) >= 1 && (value & 15) <= 10);
    assert.deepEqual([...tables], [[0, first], [0x10, rest], [1, first], [0x11, rest]]);
});

test('a block of one pattern at full contrast, the largest values there are, is kept', ()=>{
    const wave = (/** @type {number} */ n, /** @type {number} */ k)=>
        Math.cos((2 * n + 1) * k * Math.PI / 16);
    /** Every pattern of the transform, a block each. @type {Shade} */
    const patterns = (x, y)=>(wave(x & 7, x >> 3) * wave(y & 7, y >> 3) >= 0 ? 255 : 0);
    for (const run of RUNS)
    {
        const image = picture(patterns, 64, 64, 1);
        const { most } = differences(image, encodedFile(jpegEncoding(image, run, { quality: 1 })));
        assert.ok(most <= 3, `${most}`);
    }
});
