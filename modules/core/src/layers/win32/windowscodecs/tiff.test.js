/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What WIC makes of a TIFF's images: each of them, in the format Windows gives its samples. */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { tiffFile, tiffTags } from '../../media/internal/tiff.fixture.js';
import { setupCodecs } from './codecs.fixture.js';
import { CONTAINERS, CodecError, WINCODEC } from './frames.js';
import { rowBytes } from './formats.js';
import { S_OK } from './kit.js';
import { GUID } from './layout.js';

const decode = /** @type {NonNullable<import('./frames.js').Container['decode']>} */ (
    CONTAINERS.find(({ name })=>name === 'Tiff')?.decode);
/** @typedef {[tag: number, type: number, values: number[]][]} Tags */
/** Every byte of it another. @param {number} length */
const bytes = length=>Uint8Array.from({ length }, (_, i)=>i * 37 + 11);
/** A colour map: as many reds, greens and blues, in sixteen bits. @param {number} depth */
const colourMap = depth=>Array.from({ length: 3 << depth }, (_, i)=>(i * 29 & 255) * 257);

/** Samples in the other order of bytes. @param {Uint8Array} data @param {number} size */
const turned = (data, size)=>data.map((_, i)=>data[i - i % size + size - 1 - i % size]);
/** The first and the third of each so many, changed about. @param {Uint8Array} data
 * @param {number} step */
const blueFirst = (data, step)=>data.map((_, i)=>
    data[i % step === 0 ? i + 2 : i % step === 2 ? i - 2 : i]);

/** What Wine's tests expect of each kind of samples; the associated alpha is the last column. */
const KINDS = /** @type {[photometric: number, samples: number, depth: number, format: string,
    associated?: boolean][]} */ ([
        [1, 1, 1, 'BlackWhite'], [1, 1, 2, '2bppGray'], [1, 1, 4, '4bppGray'],
        [1, 1, 8, '8bppGray'], [1, 1, 16, '16bppGray'], [1, 1, 32, '32bppGrayFloat'],
        [3, 1, 1, '1bppIndexed'], [3, 1, 2, '2bppIndexed'], [3, 1, 4, '4bppIndexed'],
        [3, 1, 8, '8bppIndexed'],
        [2, 3, 8, '24bppBGR'], [2, 3, 16, '48bppRGB'], [2, 3, 32, '96bppRGBFloat'],
        [2, 4, 8, '32bppBGRA'], [2, 4, 8, '32bppPBGRA', true], [2, 4, 16, '64bppRGBA'],
        [2, 4, 16, '64bppPRGBA', true], [2, 4, 32, '128bppRGBAFloat'],
        [2, 4, 32, '128bppPRGBAFloat', true], [5, 4, 8, '32bppCMYK'], [5, 4, 16, '64bppCMYK'],
    ]);

test('each kind of samples is given in its own format, from either order of bytes', ()=>{
    const [width, height] = [7, 3];
    for (const [photometric, samples, depth, format, associated] of KINDS)
    {
        const row = Math.ceil(width * samples * depth / 8);
        const data = bytes(row * height);
        const map = colourMap(depth);
        const tags = tiffTags(width, height, photometric, samples, depth, [
            .../** @type {Tags} */ (photometric === 3 ? [[320, 3, map]] : []),
            .../** @type {Tags} */ (associated ? [[338, 3, [1]]] : [])]);
        for (const little of [true, false])
        {
            const label = `${format}, ${little}`;
            const size = depth / 8;
            const file = tiffFile([{ tags, data: !little && size > 1 ? turned(data, size) : data }],
                little);
            const [frame, ...rest] = decode(file).frames;
            assert.equal(rest.length, 0);
            assert.deepEqual([frame.width, frame.height, frame.format.name],
                [width, height, format], label);
            assert.equal(rowBytes(frame.format, width), row, label);
            assert.deepEqual([...frame.pixels], [...photometric === 2 && depth === 8
                ? blueFirst(data, samples) : data], label);
            assert.deepEqual(frame.palette, photometric !== 3 ? null
                : Array.from({ length: 1 << depth }, (_, i)=>(0xff000000 | (map[i] >> 8) << 16
                    | (map[i + (1 << depth)] >> 8) << 8 | map[i + (2 << depth)] >> 8) >>> 0),
            label);
        }
    }
});

test('samples of fewer than eight bits a colour are widened, blue first', ()=>{
    // 0101 0101, 1100 0011: two pixels of three bits begin it, and two of four.
    const data = Uint8Array.of(0x55, 0xc3);
    /** @param {number} samples @param {number} depth @param {number} width
     * @param {number[]} [extra] */
    const of = (samples, depth, width, extra = [])=>{
        const [frame] = decode(tiffFile([{ data, tags: tiffTags(width, 1, 2, samples, depth,
            extra.length ? [[338, 3, extra]] : []) }])).frames;
        return [frame.format.name, ...frame.pixels];
    };
    assert.deepEqual(of(3, 1, 2), ['24bppBGR', 0, 255, 0, 255, 0, 255]);
    assert.deepEqual(of(4, 1, 2), ['32bppBGRA', 0, 255, 0, 255, 0, 255, 0, 255]);
    assert.deepEqual(of(4, 1, 1, [1]), ['32bppPBGRA', 0, 255, 0, 255]);
    assert.deepEqual(of(3, 4, 1), ['24bppBGR', 204, 85, 85]);
    assert.deepEqual(of(4, 4, 1), ['32bppBGRA', 204, 85, 85, 51]);
});

test('grey with alpha is four channels, and white that is zero is turned about', ()=>{
    const data = Uint8Array.of(0x11, 0x22, 0x33, 0x44);
    /** @param {number} samples @param {number} photometric @param {Tags} [more] */
    const read = (samples, photometric, more = [])=>{
        const [frame] = decode(tiffFile([{ data,
            tags: tiffTags(4 / samples, 1, photometric, samples, 8, more) }])).frames;
        return [frame.format.name, ...frame.pixels];
    };
    const grey = [0x11, 0x11, 0x11, 0x22, 0x33, 0x33, 0x33, 0x44];
    assert.deepEqual(read(2, 1, [[338, 3, [1]]]), ['32bppPBGRA', ...grey]);
    assert.deepEqual(read(2, 1, [[338, 3, [2]]]), ['32bppBGRA', ...grey]);
    assert.deepEqual(read(1, 0), ['8bppGray', 0xee, 0xdd, 0xcc, 0xbb]);
});

test('a picture stored plane by plane is given pixel by pixel', ()=>{
    const planes = [[0x11, 0x22], [0x55, 0x66], [0x99, 0xaa]].map(each=>Uint8Array.from(each));
    const [frame] = decode(tiffFile([{ data: planes, tags: tiffTags(2, 1, 2, 3, 8,
        [[284, 3, [2]]]) }])).frames;
    assert.deepEqual([frame.format.name, ...frame.pixels],
        ['24bppBGR', 0x99, 0x55, 0x11, 0xaa, 0x66, 0x22]);
});

test('every image of a file is a frame, whatever its size and format', ()=>{
    const pages = [{ data: Uint8Array.of(0x80), tags: tiffTags(1, 1, 1, 1, 1) },
        { data: Uint8Array.of(1, 2, 3, 4, 5, 6), tags: tiffTags(1, 2, 2, 3, 8) },
        { data: Uint8Array.of(9, 8), tags: tiffTags(2, 1, 1, 1, 8) }];
    for (const little of [true, false])
    {
        // The last says the first is next: a chain that comes round ends.
        for (const last of [()=>0, (/** @type {number[]} */ ifds)=>ifds[0], ()=>1 << 20])
        {
            const { frames } = decode(tiffFile(pages, little, last));
            assert.deepEqual(frames.map(f=>[f.width, f.height, f.format.name, ...f.pixels]),
                [[1, 1, 'BlackWhite', 0x80], [1, 2, '24bppBGR', 3, 2, 1, 6, 5, 4],
                    [2, 1, '8bppGray', 9, 8]]);
        }
    }
});

test('the dots an inch are the file\'s, and 96 where either is none', ()=>{
    for (const [unit, x, y, wanted] of /** @type {[number, number[], number[], number[]][]} */ ([
        [0, [100, 1], [50, 1], [100, 50]], [1, [100, 1], [50, 1], [100, 50]],
        [2, [50, 2], [66, 3], [25, 22]], [3, [100, 1], [200, 1], [254, 508]],
        [2, [0, 1], [29, 1], [96, 96]], [2, [58, 1], [29, 0], [96, 96]],
        [3, [50, 1], [72, 0], [96, 96]]]))
    {
        const [frame] = decode(tiffFile([{ data: Uint8Array.of(1), tags: tiffTags(1, 1, 1, 1, 8,
            [[282, 5, x], [283, 5, y], [296, 3, [unit]]]) }])).frames;
        assert.deepEqual([frame.dpiX, frame.dpiY].map(value=>Math.round(value * 1e6) / 1e6),
            wanted);
    }
});

test('samples WIC has no format for are refused', ()=>{
    for (const [photometric, samples, depth] of [[2, 3, 24], [1, 1, 24], [5, 4, 1], [5, 4, 4],
        [5, 4, 24], [5, 4, 32], [3, 1, 16]])
    {
        const more = /** @type {Tags} */ (photometric === 3
            ? [[320, 3, colourMap(4)]] : []);
        assert.throws(()=>decode(tiffFile([{ data: bytes(16),
            tags: tiffTags(1, 1, photometric, samples, depth, more) }])), CodecError);
    }
});

test('a smaller copy of a picture is no frame, and a file of those alone is none', ()=>{
    const page = (/** @type {number} */ value, /** @type {number} */ kind)=>({
        data: Uint8Array.of(value), tags: tiffTags(1, 1, 1, 1, 8, [[254, 4, [kind]]]) });
    // Bit 0 is a smaller copy; the others, a page of several and a mask.
    const { frames } = decode(tiffFile([page(1, 1), page(2, 0), page(3, 3), page(4, 2)]));
    assert.deepEqual(frames.map(({ pixels: [value] })=>value), [2, 4]);
    assert.throws(()=>decode(tiffFile([page(1, 1)])), CodecError);
});

test('rows not packed are whole, whatever bytes the file says they are', ()=>{
    const data = Uint8Array.of(1, 2, 3, 4, 5, 6);
    const file = tiffFile([{ data, tags: tiffTags(3, 2, 1, 1, 8) }]);
    const view = new DataView(file.buffer);
    for (let at = 16; at < file.length - 12; at += 2)
    {
        view.getUint16(at, true) === 279 && view.setUint32(at + 8, 4, true);
    }
    assert.deepEqual([...decode(file).frames[0].pixels], [...data]);
});

test('a decoder asked what it can do keeps the file, and has no frames before one', async()=>{
    const t = setupCodecs();
    const f = await t.factory();
    const file = tiffFile([1, 2].map(value=>({ data: Uint8Array.of(value),
        tags: tiffTags(1, 1, 1, 1, 8) })));
    const stream = await t.made(f, 'CreateStream');
    const [at, out] = [t.block(file.length), t.block(8)];
    t.guest.setBytes(at, file);
    assert.equal(await t.call(stream, 'InitializeFromMemory', [at, file.length]), S_OK);
    const decoder = await t.made(f, 'CreateDecoder', [t.guidAt(GUID.ContainerFormatTiff), 0]);
    assert.equal(await t.call(decoder, 'GetFrameCount', [out]), S_OK);
    assert.equal(t.u32(out), 0);
    assert.equal(await t.call(decoder, 'GetFrame', [0, out]), WINCODEC.FRAMEMISSING);
    assert.equal(await t.call(decoder, 'QueryCapability', [stream, out]), S_OK);
    // All of the images, and some: metadata is not read.
    assert.equal(t.u32(out), 6);
    assert.equal(await t.call(decoder, 'GetFrameCount', [out]), S_OK);
    assert.equal(t.u32(out), 2);
    assert.equal(await t.call(decoder, 'GetFrame', [1, out]), S_OK);
    assert.equal(await t.call(decoder, 'Initialize', [stream, 0]), WINCODEC.WRONGSTATE);
});
