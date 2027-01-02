/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readImage } from './images.js';
import { ImageError } from './image-error.js';
import { FMT, IFF } from './formats.js';
import { ImageBytes } from '../../media/internal/encoded-image.js';
import { testRun } from '../../log/testing.fixture.js';
import { FLAT, block, encode } from '../../media/internal/jpeg.fixture.js';

/** @param {number[]} bytes @param {number} at @param {number} value @param {number} size */
function put(bytes, at, value, size){
    for (let k = 0; k < size; k++)
    {
        bytes[at + k] = value >>> (k * 8) & 0xff;
    }
}

/** A TGA header. @param {number} type @param {number} width @param {number} height
 * @param {number} depth @param {number} descriptor */
function tgaHeader(type, width, height, depth, descriptor){
    const h = new Array(18).fill(0);
    h[2] = type;
    put(h, 12, width, 2);
    put(h, 14, height, 2);
    h[16] = depth;
    h[17] = descriptor;
    return h;
}

test('a 24-bit TGA is read bottom row first, as its origin says', ()=>{
    // Bottom-left origin: the first row in the file is the bottom one.
    const file = Uint8Array.from([...tgaHeader(2, 2, 2, 24, 0),
        1, 2, 3, 4, 5, 6, // bottom: (b, g, r) pairs
        7, 8, 9, 10, 11, 12]); // top
    const image = readImage(file);
    assert.equal(image.fileFormat, IFF.TGA);
    assert.equal(image.format, FMT.R8G8B8);
    assert.equal(image.levels[0].format, FMT.R8G8B8);
    assert.deepEqual([...image.levels[0].data], [7, 8, 9, 10, 11, 12, 1, 2, 3, 4, 5, 6]);
});

test('a run-length TGA of 32 bits, top row first, keeps its alpha', ()=>{
    const file = Uint8Array.from([...tgaHeader(10, 3, 1, 32, 0x28),
        0x81, 1, 2, 3, 40, // a run of two
        0x00, 5, 6, 7, 80]); // one raw texel
    const image = readImage(file);
    assert.equal(image.format, FMT.A8R8G8B8);
    assert.deepEqual([...image.levels[0].data], [1, 2, 3, 40, 1, 2, 3, 40, 5, 6, 7, 80]);
});

test('a right-to-left TGA of 16-bit palette entries keeps the alpha bit of each', ()=>{
    const header = tgaHeader(9, 2, 2, 8, 0x30);
    header[1] = 1;
    header[3] = 5;
    header[5] = 2;
    header[7] = 16;
    const file = Uint8Array.of(...header, 0x1f, 0x80, 0, 0x7c, 0x81, 5, 1, 6, 5);
    const result = readImage(file);
    file.fill(0);
    assert.equal(result.format, FMT.P8);
    assert.deepEqual([...result.levels[0].data],
        [255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 255, 0]);
});

test('a TGA\'s map: five bits are eight by their own highest, and an index past it is white', ()=>{
    const header = tgaHeader(1, 3, 1, 8, 0x20);
    header[1] = 1;
    header[5] = 2;
    header[7] = 15;
    const file = Uint8Array.of(...header, 24, 0, 0, 2, 0, 1, 2);
    const [{ format, data }] = readImage(file).levels;
    assert.equal(format, FMT.A8R8G8B8);
    assert.deepEqual([...data], [0xc6, 0, 0, 255, 0, 0x84, 0, 255, 255, 255, 255, 255]);
});

test('a TGA packet longer than its row, and a file short of a texel, are refused', ()=>{
    const packed = (/** @type {number[]} */ ...data)=>
        Uint8Array.of(...tgaHeader(10, 2, 2, 24, 0), ...data);
    assert.equal(readImage(packed(0x81, 1, 2, 3, 0x81, 4, 5, 6)).levels[0].data.length, 12);
    for (const file of [packed(0x83, 1, 2, 3), packed(0x00, 1, 2, 3, 0x81, 4, 5, 6, 0, 7, 8, 9),
        packed(0x81, 1, 2, 3, 0x81, 4, 5), packed(0x81, 1, 2, 3, 0x80, 4, 5, 6),
        Uint8Array.of(...tgaHeader(2, 2, 1, 24, 0), 1, 2, 3, 4, 5)])
    {
        assert.throws(()=>readImage(file), ImageError);
        // Its header is all a description asks for.
        assert.equal(readImage(file, undefined, file.length).format, FMT.R8G8B8);
    }
});

test('a true-colour TGA names its format by its bits, whatever its descriptor says of alpha', ()=>{
    for (const [depth, descriptor, format] of [[15, 0, FMT.X1R5G5B5], [16, 0, FMT.A1R5G5B5],
        [24, 0, FMT.R8G8B8], [32, 8, FMT.A8R8G8B8], [32, 0, FMT.A8R8G8B8]])
    {
        const file = Uint8Array.of(...tgaHeader(2, 1, 1, depth, descriptor), 0, 0x80, 0, 0);
        assert.equal(readImage(file, undefined, file.length).format, format, `${depth} bits`);
    }
    const [texel, half] = [0x8000, 0x7fff].map(value=>readImage(Uint8Array.of(
        ...tgaHeader(2, 1, 1, 16, 0), value & 255, value >> 8)).levels[0].data);
    assert.deepEqual([[...texel], [...half]], [[0, 0x80], [255, 0x7f]], 'the file\'s own bits');
});

test('a 24-bit bitmap is read bottom-up, each row padded to four bytes', ()=>{
    const width = 1;
    const height = 2;
    const header = new Array(54).fill(0);
    header[0] = 0x42;
    header[1] = 0x4d;
    put(header, 10, 54, 4);
    put(header, 14, 40, 4);
    put(header, 18, width, 4);
    put(header, 22, height, 4);
    put(header, 26, 1, 2);
    put(header, 28, 24, 2);
    const file = Uint8Array.from([...header, 1, 2, 3, 0, 4, 5, 6, 0]);
    const image = readImage(file);
    assert.equal(image.fileFormat, IFF.BMP);
    assert.equal(image.format, FMT.R8G8B8);
    assert.deepEqual([...image.levels[0].data], [4, 5, 6, 255, 1, 2, 3, 255]);
    const into = new Uint8Array(10).fill(81);
    const target = into.subarray(1, 9);
    assert.equal(readImage(file, target).levels[0].data, target);
    assert.deepEqual([...into], [81, ...image.levels[0].data, 81]);
});

test('32-bit bitmap masks can exchange the outer channels without changing the source', ()=>{
    const header = new Array(70).fill(0);
    header[0] = 0x42;
    header[1] = 0x4d;
    put(header, 10, 70, 4);
    put(header, 14, 56, 4);
    put(header, 18, 1, 4);
    put(header, 22, 2, 4);
    put(header, 26, 1, 2);
    put(header, 28, 32, 2);
    put(header, 30, 3, 4);
    for (let i = 0; i < 4; i++)
    {
        put(header, 54 + 4 * i, 255 << (8 * i), 4);
    }
    const file = Uint8Array.of(...header, 1, 2, 3, 4, 5, 6, 7, 8);
    const pixels = readImage(file).levels[0].data;
    assert.deepEqual([...file.subarray(70)], [1, 2, 3, 4, 5, 6, 7, 8]);
    file.fill(0);
    assert.deepEqual([...pixels], [7, 6, 5, 8, 3, 2, 1, 4]);
});

test('an 8-bit bitmap looks its texels up in the palette; a 565 one reads its bit fields', ()=>{
    const header = new Array(54).fill(0);
    header[0] = 0x42;
    header[1] = 0x4d;
    put(header, 10, 54 + 8, 4);
    put(header, 14, 40, 4);
    put(header, 18, 2, 4);
    put(header, 22, -1, 4); // top-down
    put(header, 28, 8, 2);
    put(header, 46, 2, 4);
    const paletted = Uint8Array.from([...header, 10, 20, 30, 0, 40, 50, 60, 0, 1, 0, 0, 0]);
    assert.deepEqual([...readImage(paletted).levels[0].data],
        [40, 50, 60, 255, 10, 20, 30, 255]);

    const fields = new Array(66).fill(0);
    fields[0] = 0x42;
    fields[1] = 0x4d;
    put(fields, 10, 66, 4);
    put(fields, 14, 40, 4);
    put(fields, 18, 1, 4);
    put(fields, 22, 1, 4);
    put(fields, 28, 16, 2);
    put(fields, 30, 3, 4);
    put(fields, 54, 0xf800, 4);
    put(fields, 58, 0x7e0, 4);
    put(fields, 62, 0x1f, 4);
    const image = readImage(Uint8Array.from([...fields, 0x00, 0xf8, 0, 0]));
    assert.equal(image.format, FMT.R5G6B5);
    assert.deepEqual([...image.levels[0].data], [0, 0, 255, 255]);
});

/** A DDS header. @param {Record<string, number>} fields */
function ddsHeader(fields){
    const h = new Array(128).fill(0);
    h[0] = 0x44; h[1] = 0x44; h[2] = 0x53; h[3] = 0x20;
    put(h, 4, 124, 4);
    put(h, 8, fields.flags ?? 0x1007, 4);
    put(h, 12, fields.height, 4);
    put(h, 16, fields.width, 4);
    put(h, 28, fields.mips ?? 0, 4);
    put(h, 76, 32, 4);
    put(h, 80, fields.pfFlags, 4);
    put(h, 84, fields.fourCC ?? 0, 4);
    put(h, 88, fields.bits ?? 0, 4);
    put(h, 92, fields.r ?? 0, 4);
    put(h, 96, fields.g ?? 0, 4);
    put(h, 100, fields.b ?? 0, 4);
    put(h, 104, fields.a ?? 0, 4);
    return h;
}

test('a DXT1 DDS keeps its blocks and every level it holds', ()=>{
    const header = ddsHeader({ flags: 0x21007, width: 8, height: 4, mips: 3, pfFlags: 0x4,
        fourCC: FMT.DXT1 });
    // Level 0 is two blocks, levels 1 and 2 one each.
    const blocks = Array.from({ length: 4 * 8 }, (_, i)=>i);
    const image = readImage(Uint8Array.from([...header, ...blocks]));
    assert.equal(image.fileFormat, IFF.DDS);
    assert.equal(image.format, FMT.DXT1);
    assert.equal(image.mipLevels, 3);
    assert.deepEqual(image.levels.map(l=>[l.width, l.height, l.format, l.data.length]),
        [[8, 4, FMT.DXT1, 16], [4, 2, FMT.DXT1, 8], [2, 1, FMT.DXT1, 8]]);
    assert.deepEqual([...image.levels[1].data], blocks.slice(16, 24));
});

test('an uncompressed DDS is named by its masks and read into texels', ()=>{
    const header = ddsHeader({ width: 1, height: 1, pfFlags: 0x41, bits: 32,
        r: 0xff0000, g: 0xff00, b: 0xff, a: 0xff000000 });
    const image = readImage(Uint8Array.from([...header, 1, 2, 3, 4]));
    assert.equal(image.format, FMT.A8R8G8B8);
    assert.deepEqual([...image.levels[0].data], [1, 2, 3, 4]);
    const luminance = ddsHeader({ width: 1, height: 1, pfFlags: 0x20000, bits: 8, r: 0xff });
    assert.equal(readImage(Uint8Array.from([...luminance, 9]), new ImageBytes(testRun)).format,
        FMT.L8);
});

test('a sixteen-bit luminance DDS is D3DFMT_L16, its texels kept whole', ()=>{
    // 3DMark06's gloss maps: DDPF_LUMINANCE, sixteen bits, the red mask all of
    // them. The working form has eight bits a channel, so the level is held as
    // the file has it for a texture of the same format to take.
    const header = ddsHeader({ width: 2, height: 1, pfFlags: 0x20000, bits: 16, r: 0xffff });
    const image = readImage(Uint8Array.from([...header, 0x34, 0x12, 0xff, 0xff]));
    assert.equal(image.format, FMT.L16);
    assert.deepEqual(image.levels.map(l=>[l.format, ...l.data]),
        [[FMT.L16, 0x34, 0x12, 0xff, 0xff]]);
    const other = ddsHeader({ width: 1, height: 1, pfFlags: 0x20000, bits: 16, r: 0xff00 });
    assert.throws(()=>readImage(Uint8Array.from([...other, 0, 0])),
        /pixel format this loader does not know \(flags 0x20000, FourCC 0x0, 16 bits, masks 0xff00/,
        'another sixteen-bit luminance is named, not taken for L16');
});

test('a DDS named A16B16G16R16 by its FourCC field keeps its sixteen-bit texels', ()=>{
    // 3DMark06's Canyon Flight cube maps; the FourCC field carries the
    // D3DFORMAT number for a format FourCC has no name for.
    const header = ddsHeader({ width: 1, height: 1, pfFlags: 0x4, fourCC: FMT.A16B16G16R16 });
    const texel = [1, 2, 3, 4, 5, 6, 7, 8];
    const image = readImage(Uint8Array.from([...header, ...texel]));
    assert.equal(image.format, FMT.A16B16G16R16);
    assert.deepEqual([...image.levels[0].data], texel);
    const masked = ddsHeader({ width: 1, height: 1, pfFlags: 0x40, bits: 32, r: 0xffff,
        g: 0xffff0000 });
    assert.equal(readImage(Uint8Array.from([...masked, 0, 0, 0, 0])).format, FMT.G16R16);
});

test('a signed bump-map DDS is named by DDPF_BUMPDUDV and its masks, its texels kept', ()=>{
    // 3DMark06's normal maps: Q8W8V8U8, four signed bytes.
    const header = ddsHeader({ width: 1, height: 1, pfFlags: 0x80000, bits: 32, r: 0xff,
        g: 0xff00, b: 0xff0000, a: 0xff000000 });
    const image = readImage(Uint8Array.from([...header, 0x81, 0x7f, 0, 0xff]));
    assert.equal(image.format, FMT.Q8W8V8U8);
    assert.deepEqual([...image.levels[0].data], [0x81, 0x7f, 0, 0xff]);
    const pair = ddsHeader({ width: 1, height: 1, pfFlags: 0x80000, bits: 16, r: 0xff, g: 0xff00 });
    assert.equal(readImage(Uint8Array.from([...pair, 0, 0])).format, FMT.V8U8);
    const wide = ddsHeader({ width: 1, height: 1, pfFlags: 0x80000, bits: 32, r: 0xffff,
        g: 0xffff0000 });
    assert.equal(readImage(Uint8Array.from([...wide, 0, 0, 0, 0])).format, FMT.V16U16);
});

test('a palette-indexed DDS has its indices and the palette they name', ()=>{
    // DDPF_PALETTEINDEXED8, eight bits a texel, 256 entries of r, g, b and the alpha
    // Direct3D keeps in peFlags, between the header and the texels.
    const header = ddsHeader({ width: 2, height: 1, pfFlags: 0x20, bits: 8 });
    const palette = new Array(256 * 4).fill(0);
    palette.splice(0, 4, 10, 20, 30, 40);
    palette.splice(5 * 4, 4, 200, 150, 100, 255);
    const image = readImage(Uint8Array.from([...header, ...palette, 5, 0]));
    assert.equal(image.format, FMT.P8);
    assert.equal(image.levels[0].format, FMT.P8);
    assert.deepEqual([...image.levels[0].data], [5, 0]);
    assert.deepEqual([...image.levels[0].palette ?? []], palette);
    assert.throws(()=>readImage(Uint8Array.from([...header, ...palette.slice(0, 100)])),
        /cut short/);
});

test('a JPEG is read through the media decoder, its YCbCr made RGB', ()=>{
    // DC 40 with a quantiser of 1 is a level of 133 (jpeg.test.js); Cr DC 320 is +40.
    const grey = readImage(encode({ width: 8, height: 8, quant: FLAT,
        components: [{ h: 1, v: 1, blocks: [block(40)] }] }));
    assert.equal(grey.fileFormat, IFF.JPG);
    assert.equal(grey.format, FMT.L8);
    assert.deepEqual([...grey.levels[0].data.subarray(0, 4)], [133, 133, 133, 255]);
    const colour = readImage(encode({ width: 8, height: 8, quant: FLAT, components: [
        { h: 1, v: 1, blocks: [block(40)] }, { h: 1, v: 1, blocks: [block(0)] },
        { h: 1, v: 1, blocks: [block(320)] }] }));
    assert.equal(colour.format, FMT.X8R8G8B8);
    // Y 133, Cb 0, Cr +40: red 133 + 1.402 * 40, green 133 - 0.714136 * 40, blue 133.
    assert.deepEqual([...colour.levels[0].data.subarray(0, 4)], [133, 104, 189, 255]);
});

test('what the loader does not read is refused by name', ()=>{
    assert.throws(()=>readImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])),
        e=>e instanceof ImageError && /JPEG/.test(e.message));
    assert.throws(()=>readImage(Uint8Array.from([1, 2, 3])), ImageError);
    const cube = ddsHeader({ width: 4, height: 4, pfFlags: 0x4, fourCC: FMT.DXT1 });
    put(cube, 112, 0x200, 4);
    assert.throws(()=>readImage(Uint8Array.from([...cube, ...new Array(8).fill(0)])),
        /cube map/);
});

test('JPEG expands the last sample without overwriting unread components', ()=>{
    for (const count of [1, 3, 4])
    {
        const components = [40, 0, 320, 80].slice(0, count)
            .map(value=>({ h: 1, v: 1, blocks: [block(value)] }));
        const file = encode({ width: 7, height: 5, quant: FLAT, components });
        const target = new Uint8Array(7 * 5 * 4);
        const image = readImage(file, target);
        assert.equal(image.levels[0].data, target);
        for (let at = 4; at < target.length; at += 4)
        {
            assert.deepEqual(target.subarray(at, at + 4), target.subarray(0, 4));
        }
    }
});
