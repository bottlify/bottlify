/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatOf, rowBytes } from './formats.js';
import { WINCODEC } from './frames.js';
import { GUID, INTERFACES } from './layout.js';
import { setupCodecs } from './codecs.fixture.js';

const S_OK = 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_FAIL = 0x80004005 | 0;
const GENERIC_WRITE = 0x40000000;
const FILE = 'C:\\shot.bin';
/** @param {string} name */
const pixelFormat = name=>/** @type {Record<string, string>} */ (GUID)[`PixelFormat${name}`];

/** @param {number} seed */
const random = seed=>()=>{
    seed = Math.imul(seed, 1103515245) + 12345 | 0;
    return seed >>> 16 & 0xff;
};

/** @typedef {ReturnType<typeof setupCodecs>} Codecs */

/** A palette of an indexed picture's colours.
 * @param {Codecs} t @param {number} f @param {number} bpp */
const paletteOf = async(t, f, bpp)=>{
    const colours = Array.from({ length: 1 << bpp }, (_, i)=>(0xff000000 | i * 0x10203) >>> 0);
    const at = t.block(4 * colours.length);
    t.guest.set32s(at, colours);
    const palette = await t.made(f, 'CreatePalette');
    assert.equal(await t.call(palette, 'InitializeCustom', [at, colours.length]), S_OK);
    return { palette, colours };
};

/**
 * A file stream of the factory's, an encoder of a container over it and a frame of that.
 *
 * @param {Codecs} t @param {number} f @param {string} container
 */
const started = async(t, f, container)=>{
    const stream = await t.made(f, 'CreateStream');
    const name = t.block(64);
    t.guest.writeWide(name, FILE);
    assert.equal(await t.call(stream, 'InitializeFromFilename', [name, GENERIC_WRITE]), S_OK);
    const encoder = await t.made(f, 'CreateEncoder',
        [t.guidAt(/** @type {any} */ (GUID)[`ContainerFormat${container}`]), 0]);
    assert.equal(await t.call(encoder, 'Initialize', [stream, 2]), S_OK);
    const [frameOut, optionsOut] = [t.block(8), t.block(8)];
    assert.equal(await t.call(encoder, 'CreateNewFrame', [frameOut, optionsOut]), S_OK);
    return { stream, name, encoder, frame: t.ptr(frameOut), options: t.ptr(optionsOut) };
};

/** What the file decodes to. @param {Codecs} t @param {number} f @param {number} name */
const decoded = async(t, f, name)=>{
    const decoder = await t.made(f, 'CreateDecoderFromFilename', [name, 0, 0x80000000, 0]);
    const frame = await t.made(decoder, 'GetFrame', [0]);
    const at = t.block(32);
    assert.equal(await t.call(frame, 'GetSize', [at, at + 4]), S_OK);
    assert.equal(await t.call(frame, 'GetPixelFormat', [at + 8]), S_OK);
    const [width, height, guid] = [t.u32(at), t.u32(at + 4), t.guest.guid(at + 8)];
    const format = /** @type {import('./formats.js').PixelFormat} */ (formatOf(guid));
    const row = rowBytes(format, width);
    const pixels = t.block(row * height);
    assert.equal(await t.call(frame, 'CopyPixels', [0, row, row * height, pixels]), S_OK);
    const dpi = t.block(16);
    assert.equal(await t.call(frame, 'GetResolution', [dpi, dpi + 8]), S_OK);
    return { width, height, format: format.name, bytes: [...t.guest.snapshot(pixels, row * height)],
        dpi: [t.guest.f64(dpi), t.guest.f64(dpi + 8)].map(Math.round), frame };
};

/** What is asked of an encoder, what it says it will write, and what its file is read as. */
const KEPT = /** @type {[container: string, asked: string, kept: string, read?: string][]} */ ([
    ['Png', 'BlackWhite', 'BlackWhite'], ['Png', '1bppIndexed', '1bppIndexed'],
    ['Png', '2bppIndexed', '2bppIndexed'], ['Png', '4bppIndexed', '4bppIndexed'],
    ['Png', '8bppIndexed', '8bppIndexed'], ['Png', '8bppGray', '8bppGray'],
    ['Png', '16bppGray', '16bppGray'], ['Png', '24bppBGR', '24bppBGR'],
    ['Png', '32bppBGR', '24bppBGR'], ['Png', '32bppBGRA', '32bppBGRA'],
    ['Png', '48bppRGB', '48bppRGB'], ['Png', '64bppRGBA', '64bppRGBA'],
    ['Png', '32bppPBGRA', '32bppBGRA'],
    ['Bmp', 'BlackWhite', '1bppIndexed'], ['Bmp', '1bppIndexed', '1bppIndexed'],
    ['Bmp', '2bppIndexed', '4bppIndexed'], ['Bmp', '4bppIndexed', '4bppIndexed'],
    ['Bmp', '8bppIndexed', '8bppIndexed'], ['Bmp', '16bppBGR555', '16bppBGR555'],
    ['Bmp', '16bppBGR565', '16bppBGR565'], ['Bmp', '24bppBGR', '24bppBGR'],
    ['Bmp', '32bppBGR', '32bppBGR'], ['Bmp', '32bppBGRA', '32bppBGR'],
    ['Tiff', 'BlackWhite', 'BlackWhite'], ['Tiff', '4bppGray', '4bppGray'],
    ['Tiff', '8bppGray', '8bppGray'], ['Tiff', '16bppGray', '16bppGray'],
    ['Tiff', '1bppIndexed', '1bppIndexed'], ['Tiff', '2bppIndexed', '4bppIndexed'],
    ['Tiff', '4bppIndexed', '4bppIndexed'], ['Tiff', '8bppIndexed', '8bppIndexed'],
    ['Tiff', '24bppBGR', '24bppBGR'], ['Tiff', '32bppBGR', '24bppBGR'],
    ['Tiff', '32bppBGRA', '32bppBGRA'], ['Tiff', '32bppPBGRA', '32bppPBGRA'],
    ['Tiff', '48bppRGB', '48bppRGB'], ['Tiff', '64bppRGBA', '64bppRGBA'],
    ['Gif', '8bppIndexed', '8bppIndexed'],
]);

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    test(`a picture an encoder wrote is the one its decoder reads (${pointerSize * 8}-bit)`,
        async()=>{
            const next = random(7);
            for (const [container, asked, kept] of KEPT)
            {
                const label = `${container} ${asked}`;
                const t = setupCodecs(pointerSize);
                const f = await t.factory();
                const { name, encoder, frame } = await started(t, f, container);
                const format = /** @type {import('./formats.js').PixelFormat} */ (
                    formatOf(pixelFormat(asked)));
                const [width, height] = [5 + next() % 9, 1 + next() % 6];
                const row = rowBytes(format, width);
                const pixels = t.block(row * height);
                for (let y = 0; y < height; y++)
                {
                    for (let i = 0; i < row; i++)
                    {
                        const spare = i === row - 1 ? row * 8 - width * format.bpp : 0;
                        t.guest.set8(pixels + y * row + i, next() & 0xff << spare & 0xff);
                    }
                }
                const bitmap = await t.made(f, 'CreateBitmapFromMemory', [width, height,
                    t.guidAt(pixelFormat(asked)), row, row * height, pixels]);
                assert.equal(await t.call(frame, 'Initialize', [0]), S_OK, label);
                assert.equal(await t.call(frame, 'SetSize', [width, height]), S_OK);
                const guid = t.guidAt(pixelFormat(asked));
                assert.equal(await t.call(frame, 'SetPixelFormat', [guid]), S_OK);
                assert.equal(t.guest.guid(guid), pixelFormat(kept), `${label}: what it writes`);
                if (format.indexed)
                {
                    const { palette } = await paletteOf(t, f, format.bpp);
                    assert.equal(await t.call(bitmap, 'SetPalette', [palette]), S_OK);
                }
                assert.equal(await t.call(frame, 'WriteSource', [bitmap, 0]), S_OK, label);
                assert.equal(await t.call(frame, 'Commit', []), S_OK, label);
                assert.equal(await t.call(encoder, 'Commit', []), S_OK, label);

                const read = await decoded(t, f, name);
                assert.deepEqual([read.width, read.height, read.format], [width, height, kept],
                    label);
                // Against the same source converted to what was kept.
                const same = await t.made(f, 'CreateFormatConverter');
                const { palette } = await paletteOf(t, f, format.bpp <= 8 ? format.bpp : 1);
                const wide = read.format !== asked && format.bpp < 8;
                if (wide)
                {
                    continue;
                }
                assert.equal(await t.call(same, 'Initialize', [bitmap,
                    t.guidAt(pixelFormat(kept)), 0, palette, 0, 0, 0]), S_OK, label);
                const out = t.block(read.bytes.length);
                assert.equal(await t.call(same, 'CopyPixels',
                    [0, read.bytes.length / height, read.bytes.length, out]), S_OK);
                const wanted = [...t.guest.snapshot(out, read.bytes.length)];
                // The fourth byte of a pixel with no alpha is nobody's.
                const shown = (/** @type {number[]} */ bytes)=>(kept === '32bppBGR'
                    ? bytes.filter((_, i)=>i % 4 !== 3) : bytes);
                assert.deepEqual(shown(read.bytes), shown(wanted), label);
            }
        });
}

test('a frame written a few lines at a time, with its resolution and palette, is whole', async()=>{
    for (const container of ['Png', 'Bmp'])
    {
        const t = setupCodecs();
        const f = await t.factory();
        const { name, encoder, frame } = await started(t, f, container);
        const { palette, colours } = await paletteOf(t, f, 8);
        assert.equal(await t.call(frame, 'SetPalette', [palette]), WINCODEC.NOTINITIALIZED);
        assert.equal(await t.call(frame, 'Initialize', [0]), S_OK);
        assert.equal(await t.call(frame, 'SetSize', [3, 4]), S_OK);
        assert.equal(await t.call(frame, 'SetPalette', [0]), E_INVALIDARG);
        assert.equal(await t.call(frame, 'SetPalette', [palette]), S_OK);
        assert.equal(await t.call(frame, 'SetPixelFormat',
            [t.guidAt(pixelFormat('8bppIndexed'))]), S_OK);
        assert.equal(await t.call(frame, 'SetResolution', t.doubles(96, 144)), S_OK);
        const pixels = t.block(32);
        t.guest.setBytes(pixels, Uint8Array.from({ length: 32 }, (_, i)=>i * 7));
        assert.equal(await t.call(frame, 'WritePixels', [1, 2, 3, pixels]), E_INVALIDARG,
            'a pitch short of a row');
        assert.equal(await t.call(frame, 'WritePixels', [1, 8, 8, pixels]), S_OK);
        assert.equal(await t.call(frame, 'Commit', []), WINCODEC.UNEXPECTEDSIZE, 'lines missing');
        assert.equal(await t.call(frame, 'WritePixels', [3, 8, 24, pixels + 8]), S_OK);
        assert.equal(await t.call(frame, 'WritePixels', [1, 8, 8, pixels]),
            WINCODEC.CODECTOOMANYSCANLINES);
        assert.equal(await t.call(frame, 'Commit', []), S_OK);
        assert.equal(await t.call(encoder, 'Commit', []), S_OK);
        const read = await decoded(t, f, name);
        assert.deepEqual(read.bytes, [0, 1, 2, 8, 9, 10, 16, 17, 18, 24, 25, 26].map(i=>i * 7));
        assert.deepEqual(read.dpi, [96, 144]);
        const seen = await t.made(f, 'CreatePalette');
        assert.equal(await t.call(read.frame, 'CopyPalette', [seen]), S_OK);
        assert.deepEqual(t.records.get(seen).object.state.colours, colours);
        await t.call(frame, 'Release', []).catch(()=>0);
    }
});

test('a part of a source is written, and a part that is not the frame is refused', async()=>{
    const t = setupCodecs();
    const f = await t.factory();
    const { name, encoder, frame } = await started(t, f, 'Png');
    const pixels = t.block(12);
    t.guest.setBytes(pixels, Uint8Array.from({ length: 12 }, (_, i)=>i));
    const bitmap = await t.made(f, 'CreateBitmapFromMemory',
        [4, 3, t.guidAt(pixelFormat('8bppGray')), 4, 12, pixels]);
    assert.equal(await t.call(frame, 'Initialize', [0]), S_OK);
    const area = t.block(16);
    const asked = (/** @type {number[]} */ words)=>{
        t.guest.set32s(area, words);
        return t.call(frame, 'WriteSource', [bitmap, area]);
    };
    assert.equal(await asked([0, 0, 0, 2]), E_INVALIDARG);
    assert.equal(await asked([1, 1, 2, 2]), S_OK, 'no size set: the part\'s own');
    assert.equal(await asked([0, 0, 3, 1]), WINCODEC.SOURCERECTDOESNOTMATCHDIMENSIONS);
    assert.equal(await t.call(frame, 'Commit', []), S_OK);
    assert.equal(await t.call(encoder, 'Commit', []), S_OK);
    const read = await decoded(t, f, name);
    assert.deepEqual([read.width, read.height, read.format, ...read.bytes],
        [2, 2, '8bppGray', 5, 6, 9, 10]);
});

test('an encoder is called in its order', async()=>{
    const t = setupCodecs();
    const f = await t.factory();
    const fresh = await t.made(f, 'CreateEncoder', [t.guidAt(GUID.ContainerFormatPng), 0]);
    const out = t.block(8);
    assert.equal(await t.call(fresh, 'GetContainerFormat', [0]), E_INVALIDARG);
    const guid = t.block(16);
    assert.equal(await t.call(fresh, 'GetContainerFormat', [guid]), S_OK);
    assert.equal(t.guest.guid(guid), GUID.ContainerFormatPng);
    assert.equal(await t.call(fresh, 'CreateNewFrame', [out, 0]), WINCODEC.NOTINITIALIZED);
    const { palette } = await paletteOf(t, f, 1);
    assert.equal(await t.call(fresh, 'SetPalette', [palette]), WINCODEC.NOTINITIALIZED);
    assert.equal(await t.call(fresh, 'Initialize', [0, 2]), E_INVALIDARG);

    const { stream, encoder, frame } = await started(t, f, 'Png');
    assert.equal(await t.call(encoder, 'Initialize', [stream, 2]), WINCODEC.WRONGSTATE);
    assert.equal(await t.call(encoder, 'SetPalette', [palette]), WINCODEC.UNSUPPORTEDOPERATION);
    assert.equal(await t.call(encoder, 'Commit', []), WINCODEC.WRONGSTATE, 'no frame in it');
    assert.equal(await t.call(frame, 'SetSize', [1, 1]), WINCODEC.WRONGSTATE, 'not initialized');
    assert.equal(await t.call(frame, 'Initialize', [0]), S_OK);
    assert.equal(await t.call(frame, 'Initialize', [0]), WINCODEC.WRONGSTATE);
    assert.equal(await t.call(frame, 'Commit', []), WINCODEC.WRONGSTATE, 'nothing written');
    const info = await t.made(encoder, 'GetEncoderInfo');
    assert.equal(await t.call(info, 'GetCLSID', [guid]), S_OK);
    assert.equal(t.guest.guid(guid), GUID.CLSID_PngEncoder);
});

test('an encoder\'s options are named, typed and read back', async()=>{
    const t = setupCodecs();
    const f = await t.factory();
    const { options } = await started(t, f, 'Png');
    const count = t.block(4);
    assert.equal(await t.call(options, 'CountProperties', [0]), E_INVALIDARG);
    assert.equal(await t.call(options, 'CountProperties', [count]), S_OK);
    assert.equal(t.u32(count), 2);
    const infos = t.block(64);
    assert.equal(await t.call(options, 'GetPropertyInfo', [2, 1, infos, count]),
        WINCODEC.VALUEOUTOFRANGE);
    assert.equal(await t.call(options, 'GetPropertyInfo', [0, 2, infos, count]), S_OK);
    assert.deepEqual([0, 32].map(at=>[t.u32(infos + at), t.guest.u16(infos + at + 4),
        t.guest.wstr(t.ptr(infos + at + 12))]), [[1, 11, 'InterlaceOption'],
        [1, 17, 'FilterOption']]);
    const [bag, value, errors, name] = [t.block(32), t.block(16), t.block(4), t.block(64)];
    t.guest.writeWide(name, 'FilterOption');
    t.guest.setPtr(bag + 12, name);
    assert.equal(await t.call(options, 'Read', [1, bag, 0, value, errors]), S_OK);
    assert.deepEqual([t.guest.u16(value), t.guest.u8(value + 8), t.u32(errors)], [17, 0, 0]);
    t.guest.set8(value + 8, 3);
    assert.equal(await t.call(options, 'Write', [1, bag, value]), S_OK);
    t.guest.set32(value + 8, 0);
    assert.equal(await t.call(options, 'Read', [1, bag, 0, value, errors]), S_OK);
    assert.equal(t.guest.u8(value + 8), 3);
    t.guest.set16(value, 3);
    assert.equal(await t.call(options, 'Write', [1, bag, value]), WINCODEC.PROPERTYUNEXPECTEDTYPE);
    t.guest.writeWide(name, 'NoSuch');
    assert.equal(await t.call(options, 'Write', [1, bag, value]), E_FAIL);
    assert.equal(await t.call(options, 'Read', [1, bag, 0, value, errors]), E_FAIL);
});

test('a program makes a bag of its own options, each empty until it is set', async()=>{
    const t = setupCodecs(8);
    const f = t.vtables.publish(t.records.get(await t.factory()).object,
        INTERFACES.IWICComponentFactory.iid);
    const [bags, name, count, value] = [t.block(80), t.block(64), t.block(4), t.block(24)];
    t.guest.writeWide(name, 'Mine');
    t.guest.set16(bags + 4, 11);
    t.guest.setPtr(bags + 16, name);
    const bag = await t.made(f, 'CreateEncoderPropertyBag', [bags, 1]);
    assert.equal(await t.call(bag, 'CountProperties', [count]), S_OK);
    assert.equal(t.u32(count), 1);
    assert.equal(await t.call(bag, 'Read', [1, bags, 0, value, count]), S_OK);
    assert.equal(t.guest.u16(value), 0, 'VT_EMPTY');
    const none = await t.made(f, 'CreateEncoderPropertyBag', [0, 0]);
    assert.equal(await t.call(none, 'CountProperties', [count]), S_OK);
    assert.equal(t.u32(count), 0);
});

test('a JPEG keeps a picture nearly, and nearer at a higher quality', async()=>{
    const [width, height] = [40, 27];
    const shade = (/** @type {number} */ step)=>
        Uint8Array.from({ length: width * height * step }, (_, i)=>{
            const at = Math.floor(i / step);
            return 128 + 90 * Math.sin(at % width / 9 + i % step)
                * Math.cos(Math.floor(at / width) / 8);
        });
    for (const pointerSize of /** @type {const} */ ([4, 8]))
    {
        const t = setupCodecs(pointerSize);
        const f = await t.factory();
        /** @param {string} asked @param {number | null} quality */
        const error = async(asked, quality)=>{
            const from = /** @type {import('./formats.js').PixelFormat} */ (
                formatOf(pixelFormat(asked)));
            const row = rowBytes(from, width);
            const step = from.bpp / 8;
            const bytes = shade(step);
            const pixels = t.block(bytes.length);
            t.guest.setBytes(pixels, bytes);
            const bitmap = await t.made(f, 'CreateBitmapFromMemory', [width, height,
                t.guidAt(pixelFormat(asked)), row, row * height, pixels]);
            const { name, encoder, frame, options } = await started(t, f, 'Jpeg');
            if (quality !== null)
            {
                const [bag, value, text] = [t.block(40), t.block(24), t.block(64)];
                t.guest.writeWide(text, 'ImageQuality');
                t.guest.setPtr(bag + (pointerSize === 8 ? 16 : 12), text);
                t.guest.set16(value, 4);
                t.guest.setF32(value + 8, quality);
                assert.equal(await t.call(options, 'Write', [1, bag, value]), S_OK);
                t.guest.fill(value, 0, 24);
                assert.equal(await t.call(options, 'Read', [1, bag, 0, value, bag]), S_OK);
                assert.deepEqual([t.guest.u16(value), t.guest.f32(value + 8)],
                    [4, Math.fround(quality)]);
            }
            assert.equal(await t.call(frame, 'Initialize', [options]), S_OK);
            const kept = t.guidAt(pixelFormat(asked));
            assert.equal(await t.call(frame, 'SetPixelFormat', [kept]), S_OK);
            assert.equal(await t.call(frame, 'WriteSource', [bitmap, 0]), S_OK);
            assert.equal(await t.call(frame, 'Commit', []), S_OK);
            assert.equal(await t.call(encoder, 'Commit', []), S_OK);
            const read = await decoded(t, f, name);
            assert.deepEqual([read.width, read.height, pixelFormat(read.format)],
                [width, height, t.guest.guid(kept)]);
            const channels = Math.min(3, step);
            return read.bytes.reduce((sum, value, i)=>sum + Math.abs(value
                - bytes[Math.floor(i / channels) * step + i % channels]), 0) / read.bytes.length;
        };
        for (const asked of ['8bppGray', '24bppBGR', '32bppBGR', '32bppBGRA'])
        {
            const [best, usual, worst] = [await error(asked, 1), await error(asked, null),
                await error(asked, 0.05)];
            assert.ok(best < usual && usual < 6 && usual * 1.5 < worst,
                `${asked}: ${best}, ${usual}, ${worst}`);
        }
    }
});

test('a picture of a palette goes into a JPEG as its colours', async()=>{
    const t = setupCodecs();
    const f = await t.factory();
    const { frame } = await started(t, f, 'Jpeg');
    assert.equal(await t.call(frame, 'Initialize', [0]), S_OK);
    for (const [asked, kept] of [['8bppIndexed', '24bppBGR'], ['BlackWhite', '8bppGray'],
        ['64bppRGBA', '24bppBGR']])
    {
        const guid = t.guidAt(pixelFormat(asked));
        assert.equal(await t.call(frame, 'SetPixelFormat', [guid]), S_OK);
        assert.equal(t.guest.guid(guid), pixelFormat(kept));
    }
});

test('a TIFF and a GIF have as many frames as are committed, each its own size', async()=>{
    for (const pointerSize of /** @type {const} */ ([4, 8]))
    {
        for (const container of ['Tiff', 'Gif'])
        {
            const t = setupCodecs(pointerSize);
            const f = await t.factory();
            const start = await started(t, f, container);
            const { palette, colours } = await paletteOf(t, f, 8);
            const { encoder, name } = start;
            // Only a GIF has colours of its own beside its frames'.
            assert.equal(await t.call(encoder, 'SetPalette', [palette]),
                container === 'Gif' ? S_OK : WINCODEC.UNSUPPORTEDOPERATION);
            let { frame } = start;
            const sizes = [[3, 2], [1, 4], [2, 1]];
            for (const [i, [width, height]] of sizes.entries())
            {
                if (i > 0)
                {
                    const next = t.block(8);
                    assert.equal(await t.call(encoder, 'CreateNewFrame', [next, 0]), S_OK);
                    frame = t.ptr(next);
                }
                assert.equal(await t.call(frame, 'Initialize', [0]), S_OK);
                assert.equal(await t.call(frame, 'SetSize', [width, height]), S_OK);
                assert.equal(await t.call(frame, 'SetPixelFormat',
                    [t.guidAt(pixelFormat('8bppIndexed'))]), S_OK);
                assert.equal(await t.call(frame, 'SetPalette', [palette]), S_OK);
                const pixels = t.block(8);
                t.guest.setBytes(pixels, Uint8Array.from({ length: 8 }, (_, x)=>x + 10 * i));
                assert.equal(await t.call(frame, 'WritePixels',
                    [height, width, width * height, pixels]), S_OK);
                assert.equal(await t.call(frame, 'Commit', []), S_OK);
            }
            assert.equal(await t.call(encoder, 'Commit', []), S_OK);
            assert.equal(await t.call(encoder, 'Commit', []), WINCODEC.WRONGSTATE);

            const decoder = await t.made(f, 'CreateDecoderFromFilename', [name, 0, 0x80000000, 0]);
            const at = t.block(16);
            assert.equal(await t.call(decoder, 'GetFrameCount', [at]), S_OK);
            assert.equal(t.u32(at), 3, container);
            const own = await t.made(f, 'CreatePalette');
            assert.equal(await t.call(decoder, 'CopyPalette', [own]),
                container === 'Gif' ? S_OK : WINCODEC.PALETTEUNAVAILABLE);
            for (const [i, [width, height]] of sizes.entries())
            {
                const read = await t.made(decoder, 'GetFrame', [i]);
                assert.equal(await t.call(read, 'GetSize', [at, at + 4]), S_OK);
                assert.deepEqual([t.u32(at), t.u32(at + 4)], [width, height], container);
                const out = t.block(8);
                assert.equal(await t.call(read, 'CopyPixels', [0, width, width * height, out]),
                    S_OK);
                assert.deepEqual([...t.guest.snapshot(out, width * height)],
                    Array.from({ length: width * height }, (_, x)=>x + 10 * i), container);
                assert.equal(await t.call(read, 'CopyPalette', [own]), S_OK);
                const list = t.block(1024);
                assert.equal(await t.call(own, 'GetColors', [256, list, at]), S_OK);
                assert.deepEqual([t.u32(at), t.u32(list + 4 * 200)], [256, colours[200]]);
            }
        }
    }
});

test('a BMP of a palette has 256 colours, whatever its depth', async()=>{
    for (const [bpp, format] of /** @type {[number, string][]} */ ([[1, '1bppIndexed'],
        [4, '4bppIndexed'], [8, '8bppIndexed']]))
    {
        const t = setupCodecs();
        const f = await t.factory();
        const { stream, name, frame } = await started(t, f, 'Bmp');
        const { palette } = await paletteOf(t, f, bpp);
        assert.equal(await t.call(frame, 'Initialize', [0]), S_OK);
        assert.equal(await t.call(frame, 'SetSize', [1, 1]), S_OK);
        assert.equal(await t.call(frame, 'SetPixelFormat', [t.guidAt(pixelFormat(format))]), S_OK);
        assert.equal(await t.call(frame, 'SetPalette', [palette]), S_OK);
        assert.equal(await t.call(frame, 'WritePixels', [1, 1, 1, t.block(1)]), S_OK);
        assert.equal(await t.call(frame, 'Commit', []), S_OK);
        const head = t.block(56);
        assert.equal(await t.call(stream, 'Seek', [0, 0, 0, 0]), S_OK);
        assert.equal(await t.call(stream, 'Read', [head, 54, 0]), S_OK);
        // bfOffBits, biClrUsed and biClrImportant.
        assert.deepEqual([10, 46, 50].map(at=>t.u32(head + at)), [54 + 1024, 256, 256], format);
        // And its reader takes as many of them as the depth can say.
        const read = await decoded(t, f, name);
        const own = await t.made(f, 'CreatePalette');
        assert.equal(await t.call(read.frame, 'CopyPalette', [own]), S_OK);
        assert.equal(await t.call(own, 'GetColorCount', [head]), S_OK);
        assert.equal(t.u32(head), 1 << bpp);
    }
});

test('an encoder gives one info, and a decoder with no file yet has no palette', async()=>{
    const t = setupCodecs();
    const f = await t.factory();
    const { encoder } = await started(t, f, 'Png');
    const infos = [await t.made(encoder, 'GetEncoderInfo'),
        await t.made(encoder, 'GetEncoderInfo')];
    assert.equal(infos[0], infos[1]);
    const palette = await t.made(f, 'CreatePalette');
    for (const [container, hr] of /** @type {[string, number][]} */ ([
        ['Png', WINCODEC.PALETTEUNAVAILABLE], ['Gif', WINCODEC.WRONGSTATE]]))
    {
        const decoder = await t.made(f, 'CreateDecoder',
            [t.guidAt(/** @type {any} */ (GUID)[`ContainerFormat${container}`]), 0]);
        assert.equal(await t.call(decoder, 'CopyPalette', [palette]), hr, container);
    }
});

test('a pixel is given the nearest of the colours its depth can say', async()=>{
    const t = setupCodecs();
    const f = await t.factory();
    const { name, frame } = await started(t, f, 'Bmp');
    // The nearest to white of all 256 is past the two a bit can choose of.
    const { palette } = await paletteOf(t, f, 8);
    const bits = t.block(4);
    t.guest.set8(bits, 0x50);
    const bitmap = await t.made(f, 'CreateBitmapFromMemory',
        [4, 1, t.guidAt(pixelFormat('BlackWhite')), 1, 1, bits]);
    assert.equal(await t.call(frame, 'Initialize', [0]), S_OK);
    assert.equal(await t.call(frame, 'SetPixelFormat', [t.guidAt(pixelFormat('1bppIndexed'))]),
        S_OK);
    assert.equal(await t.call(frame, 'SetPalette', [palette]), S_OK);
    assert.equal(await t.call(frame, 'WriteSource', [bitmap, 0]), S_OK);
    assert.equal(await t.call(frame, 'Commit', []), S_OK);
    assert.equal((await decoded(t, f, name)).bytes[0] & 0xf0, 0x50);
});
