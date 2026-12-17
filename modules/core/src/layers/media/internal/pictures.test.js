/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The GIF and TIFF decoders against ImageMagick's decoding of the same files
 * (`pictures.fixture.js`): plain and interlaced GIF, a GIF whose codes grow to
 * nine bits and more, TIFF plain, LZW (with horizontal differencing), PackBits,
 * with alpha, bilevel and palette.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encodedImage } from './encoded-image.js';
import { GifError, decodeGif, decodeGifFrames, decodeGifIndexed, isGif } from './gif.js';
import { TiffError, decodeTiff, isTiff } from './tiff.js';
import { PICTURES } from './pictures.fixture.js';
import { fnv1a } from '../../../system/hash.js';

/** @param {string} b64 */
const bytesOf = b64=>Uint8Array.from(Buffer.from(b64, 'base64'));

test('TIFF LZW forward references, dictionary clears and clipped final runs', ()=>{
    // Greyscale TIFF, one strip of nine-bit codes.
    const codes = [256, 7, 258, 259, 256, 9, 258, 257];
    const file = new Uint8Array(84);
    const view = new DataView(file.buffer);
    file.set([0x49, 0x49, 42, 0, 8, 0, 0, 0, 5, 0]);
    const tags = [[256, 8], [257, 1], [258, 8], [259, 5], [273, 74]];
    tags.forEach(([tag, value], i)=>{
        const at = 10 + i * 12;
        view.setUint16(at, tag, true);
        view.setUint16(at + 2, 4, true);
        view.setUint32(at + 4, 1, true);
        view.setUint32(at + 8, value, true);
    });
    let pos = 74 * 8;
    for (const code of codes)
    {
        for (let bit = 8; bit >= 0; bit--, pos++)
        {
            file[pos >> 3] |= (code >> bit & 1) << (7 - (pos & 7));
        }
    }
    const image = decodeTiff(file);
    assert.deepEqual([...image.rgba.filter((_, i)=>i % 4 === 0)], [7, 7, 7, 7, 7, 7, 9, 9]);
});

test('GIF reads codes and transparency across one-byte sub-blocks', ()=>{
    const gif = Uint8Array.of(71, 73, 70, 56, 57, 97, 2, 0, 1, 0, 0, 0, 0,
        0x21, 0xfe, 2, 1, 2, 1, 3, 0,
        0x21, 0xf9, 1, 1, 1, 5, 1, 0, 1, 1, 0,
        0x2c, 0, 0, 0, 0, 2, 0, 1, 0, 0, 2, 1, 0x44, 1, 0x0a, 0, 0x3b);
    const [frame] = decodeGifFrames(gif).frames;
    assert.deepEqual([...frame.indices], [0, 1]);
    assert.deepEqual([...frame.rgba], [0, 0, 0, 255, 0, 0, 0, 0]);
    const target = new Uint8Array(10).fill(77);
    const pixels = target.subarray(1, 9);
    assert.equal(decodeGif(gif, pixels).rgba, pixels);
    assert.deepEqual([...target], [77, ...frame.rgba, 77]);
    assert.throws(()=>decodeGif(gif, target), /wrong size/);
});

test('indexed GIFs need no texels, and first-frame readers still check later frames', ()=>{
    const image = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4c, 1, 0];
    const gif = Uint8Array.of(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0,
        0x21, 0xf9, 4, 1, 5, 0, 1, 0, ...image, ...image, 0x3b);
    const indexed = decodeGifIndexed(gif).frames;
    assert.equal(indexed.length, 2);
    assert.deepEqual(indexed.map(f=>f.transparent), [1, -1]);
    assert.ok(indexed.every(f=>!('rgba' in f)));
    assert.deepEqual(decodeGifIndexed(gif, true).frames, [indexed[0]]);
    const frames = decodeGifFrames(gif).frames;
    assert.deepEqual([...frames[0].rgba], [0, 0, 0, 0]);
    assert.deepEqual([...frames[1].rgba], [255, 255, 255, 255]);
    const code = gif.length - 4;
    gif[code] = 0xff; // Not a colour or a clear code after a dictionary reset.
    assert.throws(()=>decodeGifIndexed(gif, true), GifError);
    assert.throws(()=>decodeGifIndexed(gif), GifError);
    gif[gif.length - 6] = 10;
    assert.throws(()=>decodeGifIndexed(gif, true), GifError);
});

for (const [name, picture] of Object.entries(PICTURES))
{
    test(`${name}: the texels ImageMagick decodes it to`, ()=>{
        const bytes = bytesOf(picture.file);
        const gif = name.startsWith('gif');
        assert.equal(gif ? isGif(bytes) : isTiff(bytes), true);
        const original = bytes.slice();
        const decoded = gif ? decodeGif(bytes) : decodeTiff(bytes);
        assert.deepEqual(bytes, original);
        bytes.fill(0);
        assert.deepEqual([decoded.width, decoded.height], [picture.width, picture.height]);
        if (picture.rgba)
        {
            assert.deepEqual([...decoded.rgba], picture.rgba);
        }
        assert.equal(fnv1a(decoded.rgba), picture.hash);
    });
}

test('a file cut short or of a kind not read is refused with the reason', ()=>{
    const gif = bytesOf(PICTURES.gif_plain.file);
    assert.throws(()=>decodeGif(gif.subarray(0, 12)), GifError);
    // No colour table anywhere: the default one, index 0 black.
    assert.deepEqual([...decodeGif(Uint8Array.of(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0,
        0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0, 0x3b)).rgba], [0, 0, 0, 255]);
    const tiff = bytesOf(PICTURES.tiff_rgb_raw.file);
    assert.throws(()=>decodeTiff(tiff.subarray(0, 12)), TiffError);
    assert.equal(isTiff(Uint8Array.of(0x49, 0x49, 0x2b, 0, 0, 0, 0, 0)), false, 'BigTIFF');
});

test('encoded images share identical payloads without holding the file or merging edits', ()=>{
    const file = Buffer.from([8, 1, 2, 3, 1, 2, 3, 1, 2, 4, 9]);
    const a = encodedImage(file.subarray(1, 4));
    const b = encodedImage(file.subarray(4, 7), a);
    const c = encodedImage(file.subarray(7, 10), b);
    file.fill(0);
    assert.equal(a.buffer.byteLength, 3);
    assert.equal(a, b);
    assert.deepEqual([...a], [1, 2, 3]);
    assert.deepEqual([...c], [1, 2, 4]);
});

test('first GIF frame expands from the end of one plane and still validates later frames', ()=>{
    const image = [0x2c, 0, 0, 0, 0, 32, 0, 32, 0, 0x40, 2, 2, 0x4c, 1, 0];
    const gif = Uint8Array.of(71, 73, 70, 56, 57, 97, 32, 0, 32, 0, 0, 0, 0,
        ...image, ...image, 0x3b);
    const out = new Uint8Array(4096).fill(65);
    /** @type {number[]} */
    const sizes = [];
    const result = decodeGif(gif, { allocate: length=>{
        sizes.push(length);
        return out;
    } });
    assert.equal(result.rgba, out);
    assert.deepEqual(sizes, [4096]);
    assert.deepEqual(out, decodeGifFrames(gif).frames[0].rgba);
    const packed = decodeGifIndexed(gif, false, true).frames[0].packed;
    assert.ok(packed);
    const indices = out.subarray(0, 1024);
    assert.equal(packed.load(indices), indices);
    assert.equal(indices[0], 1);
    assert.equal(indices.subarray(1).some(Boolean), false);
    assert.throws(()=>packed.load(out), /wrong size/);
    gif[gif.length - 4] = 0xff;
    assert.throws(()=>decodeGif(gif, out), GifError);
});
