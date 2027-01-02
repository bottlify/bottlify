/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { NoRoom } from '@bottlify/cellar';
import { compactIcon } from './frames.fixture.js';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FLAT, block, encode } from '../../media/internal/jpeg.fixture.js';
import { png } from '../../media/internal/png.fixture.js';
import { PICTURES } from '../../media/internal/pictures.fixture.js';
import { CONTAINERS, WINCODEC, cropRows, decodeContainer, sniff } from './frames.js';
import { FORMATS, formatOf, putRow, rowBytes } from './formats.js';
import { codecOf, convertRow } from './reference/codecs.js';
import { medianCut } from './reference/median-cut.js';
import { testRun } from '../../log/testing.fixture.js';
import { GUID } from './layout.js';
import { PALETTE_TYPE, predefinedPalette } from './palettes.js';
import {
    PixelWork, bgraOf, convertedSource, flippedSource, heldSource, scaledSource,
} from './sources.js';
import { liesIn } from '../../../system/buffer-now.js';

/** @param {string} name */
const container = name=>/** @type {import('./frames.js').Container} */ (
    CONTAINERS.find(c=>c.name === name));
/** @param {string} name */
const format = name=>/** @type {import('./formats.js').PixelFormat} */ (
    formatOf(/** @type {Record<string, string>} */ (GUID)[`PixelFormat${name}`]));

/** A 2x2 RLE8 bitmap, colours red and blue, bottom row red red, top blue red. */
function rle8(){
    const header = new Uint8Array(14 + 40 + 8);
    const view = new DataView(header.buffer);
    const data = [2, 0, 0, 0, 1, 1, 1, 0, 0, 1];
    header.set([0x42, 0x4d]);
    view.setUint32(2, header.length + data.length, true);
    view.setUint32(10, header.length, true);
    view.setUint32(14, 40, true);
    view.setInt32(18, 2, true);
    view.setInt32(22, 2, true);
    view.setUint16(26, 1, true);
    view.setUint16(28, 8, true);
    view.setUint32(30, 1, true);
    view.setUint32(46, 2, true);
    header.set([0, 0, 255, 0, 255, 0, 0, 0], 54);
    return Uint8Array.from([...header, ...data]);
}

test('RLE comes out as 32bppBGR, its fourth byte 0, its colour table kept', ()=>{
    const bytes = rle8();
    assert.equal(sniff(bytes), container('Bmp'));
    const [frame] = /** @type {NonNullable<import('./frames.js').Container['decode']>} */ (
        container('Bmp').decode)(bytes).frames;
    assert.equal(frame.format, format('32bppBGR'));
    assert.deepEqual(frame.palette, [0xffff0000, 0xff0000ff]);
    assert.deepEqual([...frame.pixels], [255, 0, 0, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0]);
});

test('an icon cut short of its header or pointing past its end is refused as Windows does', ()=>{
    const decode = /** @type {NonNullable<import('./frames.js').Container['decode']>} */ (
        container('Ico').decode);
    assert.throws(()=>decode(Uint8Array.of(0, 0, 1, 0, 1)),
        (/** @type {any} */ e)=>e.hr === WINCODEC.STREAMREAD);
    const entry = new Uint8Array(22);
    const view = new DataView(entry.buffer);
    view.setUint16(2, 1, true);
    view.setUint16(4, 1, true);
    view.setUint32(14, 100, true);
    view.setUint32(18, 22, true);
    assert.throws(()=>decode(entry), (/** @type {any} */ e)=>e.hr === WINCODEC.BADIMAGE);
});

test('a multi-image icon keeps only small PNG payloads between uses', async()=>{
    const { file, image } = compactIcon();
    const decode = /** @type {NonNullable<import('./frames.js').Container['decode']>} */ (
        container('Ico').decode);
    const run = await trackedRun();
    const { frames, storage } = decodeContainer(container('Ico'), file, run);
    assert.equal(run.count(), 1);
    file.fill(0, 38 + image.length);
    assert.throws(()=>decode(file), /./);
    assert.throws(()=>decodeContainer(container('Ico'), file, run), /./);
    assert.equal(run.count(), 1);
    file.fill(0);
    frames[0].storage?.hold();
    frames[1].storage?.hold();
    assert.ok(liesIn(frames[0].pixels, run.memory));
    assert.equal(frames[0].pixels.length, 32 * 32 * 4);
    frames[0].pixels[3] = 0;
    assert.equal(frames[1].pixels[3], 255);
    frames[0].storage?.drop();
    frames[1].storage?.drop();
    assert.equal(run.count(), 1);
    for (const frame of frames)
    {
        assert.equal(frame.storage?.bytes, image.length);
        frame.storage?.hold();
        assert.equal(frame.pixels.length, 4096);
        assert.equal(frame.pixels[3], 255);
        assert.equal(frame.storage?.bytes, image.length + 4096);
        frame.storage?.drop();
        assert.equal(frame.storage?.bytes, image.length);
    }
    storage?.release();
    run.close();
});

test('indexed ICO expands packed rows into its final plane before applying the mask',
    async()=>{
        const run = await trackedRun();
        for (const bits of [1, 2, 4, 8])
        {
            const stride = 4 * Math.ceil(9 * bits / 32);
            const file = new Uint8Array(70 + 2 * stride + 8);
            const view = new DataView(file.buffer);
            file.set([1, 0, 1, 0, 9, 2], 2);
            view.setUint32(14, file.length - 22, true);
            view.setUint32(18, 22, true);
            view.setUint32(22, 40, true);
            view.setInt32(26, 9, true);
            view.setInt32(30, 4, true);
            view.setUint16(34, 1, true);
            view.setUint16(36, bits, true);
            view.setUint32(54, 2, true);
            file.set([1, 2, 3, 0, 4, 5, 6, 0], 62);
            for (let x = 0; x < 9; x++)
            {
                const bit = x * bits;
                file[70 + (x % 2) * stride + (bit >> 3)] |= 1 << (8 - bits - (bit & 7));
            }
            file[70 + 2 * stride + 1] = 0x80;
            const image = decodeContainer(container('Ico'), file, run);
            const { pixels } = image.frames[0];
            assert.equal(run.count(), 1);
            assert.equal(pixels.length, 72);
            for (let i = 0; i < 18; i++)
            {
                const alpha = i === 17 ? 0 : 255;
                assert.deepEqual([...pixels.subarray(4 * i, 4 * i + 4)],
                    i % 2 ? [4, 5, 6, alpha] : [1, 2, 3, alpha]);
            }
            image.storage?.release();
        }
        run.close();
    });

test('32-bit ICO uses alpha when present and otherwise applies its AND mask', ()=>{
    const file = new Uint8Array(22 + 40 + 8 + 4);
    const view = new DataView(file.buffer);
    view.setUint16(2, 1, true);
    view.setUint16(4, 1, true);
    file.set([2, 1], 6);
    view.setUint32(14, file.length - 22, true);
    view.setUint32(18, 22, true);
    view.setUint32(22, 40, true);
    view.setInt32(26, 2, true);
    view.setInt32(30, 2, true);
    view.setUint16(34, 1, true);
    view.setUint16(36, 32, true);
    file.set([1, 2, 3, 0, 4, 5, 6, 0, 0x80], 62);
    const decode = /** @type {NonNullable<import('./frames.js').Container['decode']>} */ (
        container('Ico').decode);
    const masked = decode(file).frames[0].pixels;
    assert.equal(file[69], 0);
    file[65] = 45;
    const alpha = decode(file).frames[0].pixels;
    file.fill(0);
    assert.deepEqual([...masked], [1, 2, 3, 0, 4, 5, 6, 255]);
    assert.deepEqual([...alpha], [1, 2, 3, 45, 4, 5, 6, 0]);
});

test('WIC keeps PNG channel order, transparent greys and 16-bit byte order', ()=>{
    const decode = /** @type {NonNullable<import('./frames.js').Container['decode']>} */ (
        container('Png').decode);
    /** @param {number} colour @param {number} depth @param {number[]} row
     * @param {number[]} expected @param {number[]} [trns] */
    const check = (colour, depth, row, expected, trns)=>{
        const file = png({ width: 1, height: 1, depth, colour, trns }, [0, ...row]);
        const original = file.slice();
        const [frame] = decode(file).frames;
        assert.deepEqual([...frame.pixels], expected);
        assert.deepEqual(file, original);
    };
    check(2, 8, [1, 2, 3], [3, 2, 1]);
    check(6, 8, [1, 2, 3, 4], [3, 2, 1, 4]);
    check(4, 8, [1, 2], [1, 1, 1, 2]);
    check(4, 16, [1, 2, 3, 4], [2, 1, 2, 1, 2, 1, 4, 3]);
    check(0, 16, [1, 2], [2, 1, 2, 1, 2, 1, 0, 0], [1, 2]);
    check(0, 16, [1, 2], [2, 1, 2, 1, 2, 1, 255, 255], [2, 1]);
    check(2, 16, [1, 2, 3, 4, 5, 6], [2, 1, 4, 3, 6, 5]);
});

test('TIFF keeps alpha while swapping red and blue', ()=>{
    const decode = /** @type {NonNullable<import('./frames.js').Container['decode']>} */ (
        container('Tiff').decode);
    const [frame] = decode(Buffer.from(PICTURES.tiff_rgba_lzw.file, 'base64')).frames;
    assert.deepEqual([...frame.pixels], [3, 2, 1, 4, 7, 6, 5, 8, 11, 10, 9, 12, 15, 14, 13, 255]);
});

test('JPEG output keeps native grey, packed BGR, CMYK and YCCK channel order', ()=>{
    const decode = /** @type {NonNullable<import('./frames.js').Container['decode']>} */ (
        container('Jpeg').decode);
    /** @param {number[]} levels @param {string} name @param {number[]} expected */
    const check = (levels, name, expected, transform = -1)=>{
        const components = levels.map(v=>({ h: 1, v: 1, blocks: [block((v - 128) * 8)] }));
        const file = encode({ width: 3, height: 2, components, quant: FLAT });
        const data = transform < 0 ? file : Uint8Array.of(255, 216, 255, 238, 0, 14,
            65, 100, 111, 98, 101, 0, 100, 0, 0, 0, 0, transform, ...file.subarray(2));
        const [frame] = decode(data).frames;
        assert.equal(frame.format, format(name));
        assert.deepEqual([...frame.pixels], Array(6).fill(expected).flat());
    };
    check([125], '8bppGray', [125]);
    check([133, 16], '24bppBGR', [133, 133, 133]);
    check([128, 128, 138], '24bppBGR', [128, 121, 142]);
    check([10, 20, 30], '24bppBGR', [30, 20, 10], 0);
    check([10, 20, 30, 40], '32bppCMYK', [245, 235, 225, 215]);
    check([132, 196, 34, 40], '32bppCMYK', [0, 176, 252, 215], 2);
});

test('a GIF with no colour table is read with the default one, sized by its screen', ()=>{
    const gif = Uint8Array.of(0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 1, 0, 1, 0, 0x21, 0, 0,
        0x21, 0xf9, 4, 1, 5, 0, 1, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0, 0x3b);
    const image = /** @type {NonNullable<import('./frames.js').Container['decode']>} */ (
        container('Gif').decode)(gif);
    assert.deepEqual(image.palette, [0xff000000, 0x00ffffff, 0xff000000, 0xff000000]);
    assert.equal(image.frames[0].format, format('8bppIndexed'));
});

test('a field row stops at its own end even if the backing store continues', ()=>{
    const image = Uint8Array.of(10, 11, 12, 13, 14);
    const out = new Uint8Array(4).fill(0xcc);
    putRow(out, 1, new DataView(image.buffer, 1, 2), 3);
    assert.deepEqual([...out], [0xcc, 11, 12, 0xcc]);
});

test('a rectangle of sub-byte pixels is shifted to start its row', ()=>{
    const rows = Uint8Array.of(0b10110000, 0b01000000);
    assert.deepEqual([...cropRows(rows, 1, 1, { x: 1, y: 0, width: 3, height: 2 })],
        [0b01100000, 0b10000000]);
});

/** Where a render has its planes. */
const IN_RUN = new PixelWork(testRun);

test('flip-rotate and nearest scaling move whole pixels', async()=>{
    const source = heldSource({ width: 2, height: 1, format: GUID.PixelFormat8bppGray, dpiX: 96,
        dpiY: 96 }, ()=>null, ()=>({ bytes: Uint8Array.of(1, 2), stride: 2 }));
    const turned = flippedSource(source, 1);
    assert.deepEqual(await turned.describe(null), { width: 1, height: 2,
        format: GUID.PixelFormat8bppGray, dpiX: 96, dpiY: 96 });
    assert.deepEqual([...await turned.copy(null, { x: 0, y: 0, width: 1, height: 2 },
        IN_RUN)], [1, 2]);
    const flipped = flippedSource(source, 8);
    assert.deepEqual([...await flipped.copy(null, { x: 0, y: 0, width: 2, height: 1 },
        IN_RUN)], [2, 1]);
    const scaled = scaledSource(source, 4, 1, 0);
    assert.deepEqual([...await scaled.copy(null, { x: 0, y: 0, width: 4, height: 1 }, IN_RUN)],
        [1, 1, 2, 2]);
    const averaged = scaledSource(source, 1, 1, 3);
    assert.deepEqual([...await averaged.copy(null, { x: 0, y: 0, width: 1, height: 1 },
        IN_RUN)], [2]);
});

test('WIC scaling shares edge rows and ignores transparent colours in partial scans', async()=>{
    const pixels = Uint8Array.of(0, 0, 255, 255, 0, 255, 0, 0, 255, 0, 0, 255);
    const source = heldSource({ width: 1, height: 3, format: GUID.PixelFormat32bppBGRA,
        dpiX: 96, dpiY: 96 }, ()=>null, ()=>({ bytes: pixels, stride: 4 }));
    const reduced = scaledSource(source, 1, 2, 3);
    const area = { x: 0, y: 0, width: 1, height: 2 };
    assert.deepEqual([...await reduced.copy(null, area, IN_RUN)], [0, 0, 255, 170, 255, 0, 0, 170]);
    const enlarged = scaledSource(source, 1, 6, 3);
    assert.deepEqual([...await enlarged.copy(null, { ...area, y: 2 }, IN_RUN)], Array(8).fill(0));
    assert.deepEqual([...await enlarged.copy(null, { ...area, y: 4 }, IN_RUN)],
        [255, 0, 0, 255, 255, 0, 0, 255]);
});

test('all WIC codecs reuse a row at a nonzero offset without touching its neighbours', ()=>{
    const width = 5;
    const palette = [0xff112233, 0xffabcdef];
    const colours = Float64Array.from({ length: width * 4 }, (_, i)=>(i % 7) / 6);
    for (const f of FORMATS)
    {
        if (!f.codec)
        {
            continue;
        }
        const codec = codecOf(f);
        const length = rowBytes(f, width);
        const area = new Uint8Array(length + 2).fill(0xee);
        const row = area.subarray(1, length + 1);
        const expected = codec.write(colours, width, false, palette);
        assert.equal(codec.write(colours, width, false, palette, row), row, f.name);
        assert.deepEqual(row, expected, f.name);
        assert.equal(area[0], 0xee);
        assert.equal(area[length + 1], 0xee);
        const decoded = new Float64Array(width * 4).fill(NaN);
        assert.equal(codec.read(row, width, palette, decoded), decoded, f.name);
        assert.deepEqual(decoded, codec.read(expected, width, palette), f.name);
    }
});

test('formats: float is linear, 5551 takes top bits, CMYK goes both ways', ()=>{
    const float = convertRow(format('32bppBGRA'), format('128bppRGBAFloat'),
        Uint8Array.of(125, 125, 125, 255), 1, null, null);
    const value = new DataView(float.buffer).getFloat32(0, true);
    assert.ok(Math.abs(value - 0.205079) < 1e-5, `125 of 255 is ${value} linear`);
    const packed = convertRow(format('32bppBGRA'), format('16bppBGRA5551'),
        Uint8Array.of(0xff, 0x80, 0x0f, 0xff), 1, null, null);
    assert.equal(packed[0] | packed[1] << 8, 0x1f | 0x10 << 5 | 0x01 << 10 | 0x8000);
    const cmyk = convertRow(format('24bppBGR'), format('32bppCMYK'), Uint8Array.of(0, 0, 255), 1,
        null, null);
    assert.deepEqual([...cmyk], [0, 255, 255, 0]);
    assert.deepEqual([...convertRow(format('32bppCMYK'), format('24bppBGR'), cmyk, 1, null, null)],
        [0, 0, 255]);
});

test('median cut accepts a full 512-square bitmap and keeps borrowed pixels unchanged', ()=>{
    const bytes = new Uint8Array(512 * 512 * 4);
    bytes.fill(255, bytes.length / 2);
    const before = bytes.slice();
    assert.deepEqual(medianCut(bytes, 2, false), [0xff000000, 0xffffffff]);
    assert.deepEqual(bytes, before);
    assert.deepEqual(medianCut(bytes, 2, true, true), [0xffffffff, 0]);
});

test('median cut preserves ties across stable splits and handles transparent input', ()=>{
    const pixels = Uint8Array.of(0, 0, 0, 255, 0, 1, 0, 255, 0, 2, 0, 255, 0, 0, 255, 255);
    assert.deepEqual(medianCut(pixels, 2, false), [0xff000100, 0xff800100]);
    assert.deepEqual(medianCut(pixels, 2, false, true), [0xff000100, 0xff800100]);
    assert.deepEqual(medianCut(new Uint8Array(40), 2, true), [0]);
    assert.deepEqual(medianCut(new Uint8Array(0), 2, true), []);
});

test('predefined palettes: system colours after a cube, a transparent entry when asked', ()=>{
    const eight = /** @type {number[]} */ (predefinedPalette(PALETTE_TYPE.FIXED_HALFTONE8, true));
    assert.equal(eight.length, 17);
    assert.equal(eight[1], 0xff0000ff, 'blue fastest');
    assert.equal(eight[8], 0xffc0c0c0);
    assert.equal(eight[16], 0);
    const all = /** @type {number[]} */ (predefinedPalette(PALETTE_TYPE.FIXED_HALFTONE256, true));
    assert.equal(all.length, 256);
    assert.equal(all[255], 0);
    assert.deepEqual(predefinedPalette(PALETTE_TYPE.FIXED_BW, true), [0xff000000, 0xffffffff]);
    assert.equal(predefinedPalette(PALETTE_TYPE.MEDIAN_CUT, false), null);
});

test('median cut splits disjoint ranges without copying a sorted range back', t=>{
    const pixels = Uint8Array.from({ length: 4 * 513 }, (_, i)=>(i * 13 + (i >> 5)) & 255);
    const original = pixels.slice();
    const copies = t.mock.method(Uint32Array.prototype, 'set');
    const expected = medianCut(pixels, 127, true);
    assert.deepEqual(pixels, original);
    assert.deepEqual(medianCut(pixels, 127, true, true), expected);
    assert.equal(copies.mock.callCount(), 0);
});

test('median cut matches stable RGB sorting across ties, alpha and odd box sizes', ()=>{
    /** @param {number[]} values */
    const describe = values=>{
        const channels = [16, 8, 0].map(shift=>{
            const parts = values.map(value=>value >>> shift & 255);
            const average = Math.round(parts.reduce((a, b)=>a + b, 0) / parts.length);
            return { shift, spread: Math.max(...parts) - Math.min(...parts), average };
        });
        const widest = channels.reduce((a, b)=>a.spread >= b.spread ? a : b);
        const colour = channels.reduce((a, c)=>a | c.average << c.shift, 0xff000000);
        return { values, colour: colour >>> 0, ...widest };
    };
    let seed = 41;
    for (let n = 1; n <= 97; n += 3)
    {
        const words = Uint32Array.from({ length: n }, ()=>{
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return seed & 0x80070707;
        });
        for (const alpha of [false, true])
        {
            const opaque = [...words].filter(word=>!alpha || word >>> 24 >= 128);
            const transparent = opaque.length < n;
            const boxes = opaque.length ? [describe(opaque)] : [];
            const count = 2 + n % 23;
            while (boxes.length && boxes.length < count - Number(transparent))
            {
                const box = boxes.reduce((a, b)=>a.spread >= b.spread ? a : b);
                if (!box.spread)
                {
                    break;
                }
                const channel = (/** @type {number} */ word)=>word >>> box.shift & 255;
                const sorted = box.values.sort((a, b)=>channel(a) - channel(b));
                const half = sorted.length >>> 1;
                boxes.splice(boxes.indexOf(box), 1, describe(sorted.slice(0, half)),
                    describe(sorted.slice(half)));
            }
            const expected = boxes.map(box=>box.colour);
            if (transparent)
            {
                expected.push(0);
            }
            const input = new Uint8Array(words.buffer);
            assert.deepEqual(medianCut(input, count, alpha), expected);
            assert.deepEqual(medianCut(input.slice(), count, alpha, true), expected);
        }
    }
});

test('GIF frames share the decoder palette only with the same table and transparency', ()=>{
    const start = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0];
    const lzw = [2, 2, 0x44, 1, 0];
    const image = [...start, 0, ...lzw];
    const transparent = [0x21, 0xf9, 4, 1, 0, 0, 1, 0];
    const gif = Uint8Array.of(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0x80, 0, 0,
        0, 0, 0, 255, 255, 255, ...image, ...image, ...transparent, ...image,
        ...start, 0x80, 1, 2, 3, 4, 5, 6, ...lzw, ...image, 0x3b);
    const decode = /** @type {NonNullable<import('./frames.js').Container['decode']>} */ (
        container('Gif').decode);
    const { frames, palette } = decode(gif);
    gif.fill(0);
    assert.deepEqual(palette, [0xff000000, 0xffffffff]);
    assert.equal(frames[0].palette, palette);
    assert.equal(frames[1].palette, palette);
    assert.deepEqual(frames[2].palette, [0xff000000, 0x00ffffff]);
    assert.deepEqual(frames[3].palette, [0xff010203, 0xff040506]);
    assert.equal(frames[4].palette, palette);
});

test('an identity conversion lets a transform fill the final output directly', async()=>{
    const pixels = Uint8Array.of(1, 2, 3, 255, 4, 5, 6, 255);
    const bgra = format('32bppBGRA');
    const source = heldSource({ width: 2, height: 1, format: bgra.guid, dpiX: 96, dpiY: 96 },
        ()=>null, ()=>({ bytes: pixels, stride: 8 }));
    const flip = flippedSource(source, 8);
    const prepare = flip.prepare;
    assert.ok(prepare);
    /** @type {ArrayBufferLike | undefined} */
    let written;
    flip.prepare = async(...args)=>{
        const { row, fill } = await prepare(...args);
        return { row, fill: (out, y)=>{
            assert.ok(out instanceof Uint8Array, 'standalone copy supplies its result array');
            written = out.buffer;
            fill(out, y);
        } };
    };
    const convert = convertedSource(flip, bgra, null);
    const result = await convert.copy(null, { x: 0, y: 0, width: 2, height: 1 }, IN_RUN);
    assert.deepEqual([...result], [4, 5, 6, 255, 1, 2, 3, 255]);
    assert.equal(written, result.buffer);
    result.fill(0);
    assert.deepEqual([...pixels], [1, 2, 3, 255, 4, 5, 6, 255]);
});

test('a guest BGRA source supplies the single owned copy for median cut', async()=>{
    const owned = Uint8Array.of(1, 2, 3, 255, 4, 5, 6, 255);
    const pixels = await bgraOf({
        describe: async()=>({ width: 2, height: 1, format: GUID.PixelFormat32bppBGRA,
            dpiX: 96, dpiY: 96 }),
        palette: async()=>null,
        copy: async()=>owned,
    }, null);
    assert.equal(pixels, owned);
});

test('identity conversion owns Buffer input by default and respects a supplied window', ()=>{
    const f = format('24bppBGR');
    const data = Buffer.from([1, 2, 3, 9]);
    const owned = convertRow(f, f, data, 1, null, null);
    const dest = data.subarray(1);
    assert.equal(convertRow(f, f, data, 1, null, null, undefined, dest), dest);
    assert.deepEqual([...data], [1, 1, 2, 3]);
    data.fill(0);
    assert.deepEqual([...owned], [1, 2, 3]);
});

test('every WIC decoder writes its final plane in one run placement, even on reused pages',
    async()=>{
        const run = await trackedRun();
        const place = run.place;
        let calls = 0;
        run.place = size=>{
            calls++;
            const at = place(size);
            new Uint8Array(run.memory.buffer, at, size).fill(0xa5);
            return at;
        };
        const file = rle8();
        const two = encode({ width: 3, height: 2, quant: FLAT,
            components: [130, 50].map(v=>({ h: 1, v: 1, blocks: [block((v - 128) * 8)] })) });
        const cases = [
            file, two, Buffer.from(PICTURES.tiff_rgba_lzw.file, 'base64'),
            png({ width: 3, height: 1, depth: 8, colour: 4 }, [0, 3, 5, 7, 9, 11, 13]),
            png({ width: 2, height: 1, depth: 16, colour: 4 }, [0, 1, 2, 3, 4, 5, 6, 7, 8]),
            png({ width: 2, height: 1, depth: 16, colour: 0, trns: [1, 2] }, [0, 1, 2, 3, 4]),
            png({ width: 1, height: 1, depth: 8, colour: 6 }, [0, 1, 2, 3, 4]),
        ];
        for (const data of cases)
        {
            const codec = sniff(data);
            assert.ok(codec);
            const expected = decodeContainer(codec, data).frames[0].pixels;
            calls = 0;
            const source = Uint8Array.from(data);
            const image = decodeContainer(codec, source, run);
            const actual = image.frames[0].pixels;
            assert.ok(liesIn(actual, run.memory), codec.name);
            assert.equal(calls, 1, codec.name);
            assert.equal(run.count(), 1);
            source.fill(0);
            assert.deepEqual([...actual], [...expected]);
            image.storage?.release();
            assert.equal(run.count(), 0);
            const allocate = run.place;
            run.place = size=>{ throw new NoRoom('frame', size, 'after'); };
            assert.throws(()=>decodeContainer(codec, data, run), NoRoom);
            run.place = allocate;
        }
        run.close();
    });

test('a late PNG scanline failure returns the plane it already started writing', async()=>{
    const run = await trackedRun();
    const file = png({ width: 1, height: 2, colour: 6, depth: 8 }, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.throws(()=>decodeContainer(container('Png'), file, run), /row filter/);
    run.close();
});
