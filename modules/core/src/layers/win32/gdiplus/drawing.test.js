/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GDI+'s graphics, regions, image attributes and string formats, drawing
 * into a bitmap's pixels and read back, by the answers Wine's conformance
 * tests (graphics.c, region.c, image.c, stringformat.c) record from Windows.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gdiplusMachine } from './machine.fixture.js';
import { liesIn } from '../../../system/buffer-now.js';

const Ok = 0;
const InvalidParameter = 2;
const ObjectBusy = 4;
const ARGB32 = 0x26200a;

/** A 32bpp ARGB bitmap of its own, its graphics. @param {ReturnType<typeof gdiplusMachine>} m */
const canvas = (m, width = 8, height = 8)=>{
    const bitmap = m.make('GdipCreateBitmapFromScan0', [width, height, 0, ARGB32, 0]);
    const graphics = m.make('GdipGetImageGraphicsContext', [bitmap]);
    return { bitmap, graphics };
};
/** @param {ReturnType<typeof gdiplusMachine>} m @param {number} bitmap */
const pixel = (m, bitmap, x = 0, y = 0)=>{
    const out = m.slot(4);
    assert.equal(m.call('GdipBitmapGetPixel', [bitmap, x, y, out]), Ok);
    return m.u32(out);
};

test('DC painting keeps the clip and alpha across a mid-row band and restores the DC', ()=>{
    const bits = 0x8000;
    const width = 129;
    const height = 128;
    /** @type {string[]} */
    const calls = [];
    /** @param {string} name @param {number[]} args */
    const gdi32 = (name, args)=>{
        calls.push(name);
        if (name === 'CreateDIBSection')
        {
            m.guest.setPtr(args[3], bits);
        }
        if (name === 'GetClipBox')
        {
            m.guest.set32s(args[1], [0, 0, width, height]);
        }
        return 0x77;
    };
    const m = gdiplusMachine({ gdi32 });
    const graphics = m.make('GdipCreateFromHDC', [1]);
    const brush = m.make('GdipCreateSolidFill', [0xff112233]);
    const end = bits + width * height * 4;
    m.guest.fill(bits, 0x55, end - bits + 4);
    m.call('GdipSetClipRectI', [graphics, 1, 0, width - 1, height, 0]);
    const write = m.guest.writeInto;
    let bands = 0;
    m.guest.snapshot = ()=>assert.fail('copied the painted surface');
    m.guest.writeInto = (address, length, make, preserve)=>{
        if (address >= bits && address < end)
        {
            assert.ok(preserve && length <= 65536);
            bands++;
        }
        write(address, length, (part, offset)=>{
            assert.ok(liesIn(part, m.memory));
            assert.equal(part.byteOffset, address + offset);
            make(part, offset);
        }, preserve);
    };
    assert.equal(m.call('GdipFillRectangleI', [graphics, brush, 0, 0, width, height]), Ok);
    assert.equal(bands, 2);
    assert.equal(m.u32(end - width * 4), 0x55555555, 'under the clip, its fourth byte too');
    assert.equal(m.u32(end - width * 4 + 4), 0xff112233);
    assert.equal(m.u32(end - 4), 0xff112233);
    assert.equal(m.u32(end), 0x55555555);
    assert.deepEqual(calls.slice(-4), ['BitBlt', 'SelectObject', 'DeleteObject', 'DeleteDC']);
    m.guest.foldBytes = ()=>{ throw new Error('test read failure'); };
    assert.throws(()=>m.call('GdipFillRectangleI', [graphics, brush, 0, 0, width, height]),
        /test read failure/);
    assert.deepEqual(calls.slice(-3), ['SelectObject', 'DeleteObject', 'DeleteDC']);
});

test('a rectangle filled aliased covers the pixels whose centres it holds', ()=>{
    const m = gdiplusMachine();
    const { bitmap, graphics } = canvas(m);
    const brush = m.make('GdipCreateSolidFill', [0xff0000ff]);
    assert.equal(m.call('GdipFillRectangleI', [graphics, brush, 2, 2, 3, 3]), Ok);
    assert.equal(pixel(m, bitmap, 2, 2), 0xff0000ff);
    assert.equal(pixel(m, bitmap, 4, 4), 0xff0000ff);
    assert.equal(pixel(m, bitmap, 5, 5), 0, 'right and bottom edges out');
    assert.equal(pixel(m, bitmap, 1, 2), 0);
});

test('bitmap fills preserve padding and logical order on bottom-up and converted rows', ()=>{
    for (const [format, bytes] of [[ARGB32, 4], [0x22009, 4], [0x21808, 3], [0xe200b, 4]])
    {
        const m = gdiplusMachine();
        const at = 0x8000;
        m.guest.fill(at, 0x55, 60);
        const bitmap = m.make('GdipCreateBitmapFromScan0', [4, 3, -20, format, at + 40]);
        const graphics = m.make('GdipGetImageGraphicsContext', [bitmap]);
        const brush = m.make('GdipCreateSolidFill', [0xff112233]);
        m.call('GdipSetClipRectI', [graphics, 1, 0, 2, 1, 0]);
        assert.equal(m.call('GdipFillRectangleI', [graphics, brush, 1, 0, 2, 3]), Ok);
        assert.equal(pixel(m, bitmap, 1, 0), 0xff112233);
        assert.equal(m.guest.u8(at + 40 + bytes), 0x33);
        assert.equal(m.guest.u8(at + bytes), 0x55);
        assert.equal(m.u32(at + 40 + 16), 0x55555555);
        assert.equal(m.u32(at + 16), 0x55555555);
        assert.equal(m.guest.u8(at + 40), 0x55);
        if (bytes === 4)
        {
            assert.equal(m.guest.u8(at + 43), format === 0x22009 ? 255 : 0x55);
        }
    }
});

test('text reads live glyph rows with the layout and graphics clips before DIB release', ()=>{
    const bits = 0x8000;
    let size = 0;
    let released = false;
    /** @param {string} name @param {number[]} args */
    const gdi32 = (name, args)=>{
        if (name === 'GetTextExtentExPointW')
        {
            m.guest.set32(args[5], 64);
        }
        if (name === 'CreateDIBSection')
        {
            m.guest.setPtr(args[3], bits);
            size = m.i32(args[1] + 4) * -m.i32(args[1] + 8) * 4;
            return 0x88;
        }
        if (name === 'TextOutW')
        {
            for (let i = 0; i < size; i += 4)
            {
                m.guest.set32(bits + i, 0x118022);
            }
        }
        if (name === 'DeleteObject' && args[0] === 0x88)
        {
            released = true;
            m.guest.fill(bits, 0, size);
        }
        return 0x77;
    };
    const m = gdiplusMachine({ gdi32 });
    const { graphics, bitmap } = canvas(m, 16, 16);
    const family = m.make('GdipGetGenericFontFamilySansSerif', []);
    const font = m.make('GdipCreateFont', [family, m.real(8), 0, 2]);
    const brush = m.make('GdipCreateSolidFill', [0xff112233]);
    const text = m.slot(4);
    m.guest.writeWide(text, 'A');
    m.call('GdipSetClipRectI', [graphics, 4, 0, 12, 16, 0]);
    const rect = m.reals([2, 1, 10, 14]);
    assert.equal(m.call('GdipDrawString', [graphics, text, 1, font, rect, 0, brush]), Ok);
    assert.ok(released);
    assert.equal(pixel(m, bitmap, 4, 1), 0x80112233);
    assert.equal(pixel(m, bitmap, 11, 14), 0x80112233);
    assert.equal(pixel(m, bitmap, 3, 5), 0);
    assert.equal(pixel(m, bitmap, 12, 5), 0);
    assert.equal(pixel(m, bitmap, 5, 0), 0);
});

test('the world transform and the clip both apply to a fill', ()=>{
    const m = gdiplusMachine();
    const { bitmap, graphics } = canvas(m);
    const brush = m.make('GdipCreateSolidFill', [0xff00ff00]);
    m.call('GdipTranslateWorldTransform', [graphics, m.real(4), m.real(0), 0]);
    m.call('GdipSetClipRectI', [graphics, 0, 0, 2, 8, 0]);
    m.call('GdipFillRectangleI', [graphics, brush, 0, 0, 4, 4]);
    assert.equal(pixel(m, bitmap, 4, 0), 0xff00ff00, 'moved by the world transform');
    assert.equal(pixel(m, bitmap, 6, 0), 0, 'outside the clip, which moved with it');
    const bounds = m.slot(16);
    m.call('GdipGetClipBounds', [graphics, bounds]);
    assert.deepEqual(m.f32s(bounds, 4), [0, 0, 2, 8], 'the clip in world space');
});

test('a saved state comes back; a container\'s token is not a saved state\'s', ()=>{
    const m = gdiplusMachine();
    const { graphics } = canvas(m);
    const token = m.slot(4);
    const mode = m.slot(4);
    m.call('GdipSetInterpolationMode', [graphics, 3]);
    m.call('GdipSaveGraphics', [graphics, token]);
    m.call('GdipSetInterpolationMode', [graphics, 2]);
    m.call('GdipGetInterpolationMode', [graphics, mode]);
    assert.equal(m.u32(mode), 7, 'HighQuality is HighQualityBicubic');
    assert.equal(m.call('GdipEndContainer', [graphics, m.u32(token)]), Ok);
    m.call('GdipGetInterpolationMode', [graphics, mode]);
    assert.equal(m.u32(mode), 7, 'unchanged by the wrong kind');
    m.call('GdipRestoreGraphics', [graphics, m.u32(token)]);
    m.call('GdipGetInterpolationMode', [graphics, mode]);
    assert.equal(m.u32(mode), 3);
});

test('a bitmap\'s graphics is busy while its DC is held', ()=>{
    /** @param {string} name @param {number[]} args */
    const gdi32 = (name, args)=>{
        if (name === 'CreateDIBSection')
        {
            m.view.setUint32(args[3], 0x8000, true);
        }
        return 0x77;
    };
    const m = gdiplusMachine({ gdi32 });
    const { graphics, bitmap } = canvas(m, 129, 128);
    const hdc = m.slot(4);
    const end = 0x8000 + 129 * 128 * 4;
    m.view.setUint32(end, 0x12345678, true);
    assert.equal(m.call('GdipGetDC', [graphics, hdc]), Ok);
    assert.equal(m.u32(0x8000), 0x0d0b0c);
    assert.equal(m.u32(end - 4), 0x0d0b0c);
    assert.equal(m.u32(end), 0x12345678);
    m.view.setUint32(end - 4, 0x112233, true);
    assert.equal(m.call('GdipResetClip', [graphics]), ObjectBusy);
    assert.equal(m.call('GdipReleaseDC', [graphics, m.u32(hdc)]), Ok);
    assert.equal(pixel(m, bitmap, 127, 127), 0);
    assert.equal(pixel(m, bitmap, 128, 127), 0xff112233);
    assert.equal(m.call('GdipResetClip', [graphics]), Ok);
});

test('a region\'s data is its tree in prefix order, a path of integers as shorts', ()=>{
    // region.c's test_getregiondata.
    const m = gdiplusMachine();
    const region = m.make('GdipCreateRegionRectI', [m.dwords([10, 20, 100, 200])]);
    m.call('GdipCombineRegionRectI', [region, m.dwords([50, 30, 10, 20]), 1]);
    const size = m.slot(4);
    m.call('GdipGetRegionDataSize', [region, size]);
    assert.equal(m.u32(size), 60);
    const data = m.slot(64);
    assert.equal(m.call('GdipGetRegionData', [region, data, 64, size]), Ok);
    assert.deepEqual([m.u32(data), m.u32(data + 8), m.u32(data + 12), m.u32(data + 16),
        m.u32(data + 20)], [52, 0xdbc01002, 2, 1, 0x10000000]);
    const path = m.make('GdipCreatePath', [0]);
    m.call('GdipAddPathLine', [path, ...[5, 6, 7, 8].map(m.real)]);
    m.call('GdipAddPathLine', [path, ...[8, 1, 5, 6].map(m.real)]);
    m.call('GdipClosePathFigure', [path]);
    const triangle = m.make('GdipCreateRegionPath', [path]);
    m.call('GdipGetRegionData', [triangle, data, 64, size]);
    assert.equal(m.u32(size), 56);
    assert.deepEqual([m.u32(data + 20), m.u32(data + 32)], [32, 0x4000]);
    assert.deepEqual([m.view.getInt16(data + 36, true), m.view.getInt16(data + 38, true)], [5, 6]);
    assert.equal(m.u32(data + 52), 0x81010100);
    const out = m.slot(4);
    assert.equal(m.call('GdipCreateRegionRgnData', [data, 56, out]), Ok);
    // The points still fit. The four type bytes now belong to the next
    // node and must not be used, despite lying in the caller's buffer.
    m.view.setUint32(data + 20, 28, true);
    assert.equal(m.call('GdipCreateRegionRgnData', [data, 56, out]), InvalidParameter);
});

test('an infinite region less a pixel is four scans', ()=>{
    // region.c's test_excludeinfinite.
    const m = gdiplusMachine();
    const region = m.make('GdipCreateRegion', []);
    m.call('GdipCombineRegionRect', [region, m.reals([0, 0, 1, 1]), 4]);
    const count = m.slot(4);
    m.call('GdipGetRegionScansCount', [region, count, 0]);
    assert.equal(m.u32(count), 4);
    const scans = m.slot(64);
    m.call('GdipGetRegionScans', [region, scans, count, 0]);
    assert.deepEqual(m.f32s(scans + 16, 4), [-4194304, 0, 4194304, 1]);
    assert.deepEqual(m.f32s(scans + 32, 4), [1, 0, 4194303, 1]);
});

test('an image drawn through a colour matrix lays the adjusted colour', ()=>{
    const m = gdiplusMachine();
    const { bitmap, graphics } = canvas(m, 4, 4);
    const source = m.make('GdipCreateBitmapFromScan0', [1, 1, 0, ARGB32, 0]);
    m.call('GdipBitmapSetPixel', [source, 0, 0, 0xffff0000]);
    const attributes = m.make('GdipCreateImageAttributes', []);
    // Red into green.
    const matrix = Array.from({ length: 25 }, (_, i)=>(i === 1 || i === 18 || i === 24 ? 1 : 0));
    assert.equal(m.call('GdipSetImageAttributesColorMatrix', [attributes, 0, 1,
        m.reals(matrix), 0, 0]), Ok);
    m.call('GdipSetInterpolationMode', [graphics, 5]);
    assert.equal(m.call('GdipDrawImageRectRectI', [graphics, source, 0, 0, 2, 2, 0, 0, 1, 1, 2,
        attributes, 0, 0]), Ok);
    assert.equal(pixel(m, bitmap, 1, 1), 0xff00ff00);
});

test('the generic typographic format is one object, changed by whoever changes it', ()=>{
    // stringformat.c's test_getgenerictypographic.
    const m = gdiplusMachine();
    const first = m.make('GdipStringFormatGetGenericTypographic', []);
    assert.equal(m.make('GdipStringFormatGetGenericTypographic', []), first);
    const flags = m.slot(4);
    m.call('GdipGetStringFormatFlags', [first, flags]);
    assert.equal(m.u32(flags), 0x6004);
    m.call('GdipSetStringFormatFlags', [first, 0x1000]);
    assert.equal(m.call('GdipDeleteStringFormat', [first]), Ok);
    m.call('GdipGetStringFormatFlags', [first, flags]);
    assert.equal(m.u32(flags), 0x1000, 'still there, still changed');
    assert.equal(m.call('GdipSetStringFormatTabStops', [first, m.real(-10), 1, m.reals([1])]),
        6, 'a negative first offset is NotImplemented');
    assert.equal(m.call('GdipSetStringFormatAlign', [first, 3]), InvalidParameter);
});

test('drawing a narrow crop reads only its source texels, also for bottom-up rows', ()=>{
    for (const format of [ARGB32, 0x21808, 0x21006, 0x30101])
    {
        const m = gdiplusMachine();
        const { bitmap, graphics } = canvas(m, 2, 2);
        const stride = 16000;
        const start = 0x4000;
        const bits = format >>> 8 & 255;
        const source = m.make('GdipCreateBitmapFromScan0', [4000, 3, -stride, format,
            start + 2 * stride]);
        const offset = 800 * bits / 8;
        m.guest.fill(start + offset, 255, Math.ceil(bits * 2 / 8));
        m.guest.fill(start + stride + offset, 255, Math.ceil(bits * 2 / 8));
        const { view } = m.guest;
        m.guest.view = (address, length)=>{
            if (address >= start && address < start + stride * 3)
            {
                assert.equal((address - start) % stride, offset);
                assert.equal(length, Math.ceil(bits * 2 / 8));
            }
            return view(address, length);
        };
        m.call('GdipSetInterpolationMode', [graphics, 5]);
        assert.equal(m.call('GdipDrawImageRectRectI', [graphics, source, 0, 0, 2, 2,
            800, 1, 2, 2, 2, 0, 0, 0]), Ok);
        assert.equal(pixel(m, bitmap, 0, 0), 0xffffffff);
        assert.equal(pixel(m, bitmap, 1, 1), 0xffffffff);
    }
});

test('drawing from another bitmap over the same storage preserves later source rows', ()=>{
    const m = gdiplusMachine();
    const start = 0x4000;
    for (let i = 0; i < 6; i++)
    {
        m.guest.set32(start + 8 * i, 0xff000001 + i);
    }
    const source = m.make('GdipCreateBitmapFromScan0', [1, 5, 8, ARGB32, start]);
    const dest = m.make('GdipCreateBitmapFromScan0', [1, 5, 8, ARGB32, start + 8]);
    const graphics = m.make('GdipGetImageGraphicsContext', [dest]);
    m.call('GdipSetInterpolationMode', [graphics, 5]);
    assert.equal(m.call('GdipDrawImageI', [graphics, source, 0, 0]), Ok);
    for (let i = 0; i < 5; i++)
    {
        assert.equal(m.u32(start + (i + 1) * 8), 0xff000001 + i);
    }
});

test('bilinear samples ignore transparent neighbours and keep their alpha weight', ()=>{
    const m = gdiplusMachine();
    const { bitmap, graphics } = canvas(m, 3, 3);
    const at = m.dwords([0xffff0000, 0x0000ff00, 0xff0000ff, 0x0000ff00]);
    const source = m.make('GdipCreateBitmapFromScan0', [2, 2, 8, ARGB32, at]);
    m.call('GdipSetPixelOffsetMode', [graphics, 4]);
    m.call('GdipSetInterpolationMode', [graphics, 3]);
    assert.equal(m.call('GdipDrawImageRectRectI', [graphics, source, 0, 0, 3, 3,
        0, 0, 2, 2, 2, 0, 0, 0]), Ok);
    assert.equal(pixel(m, bitmap, 1, 1), 0x80800080);
    assert.equal(pixel(m, bitmap, 0, 0), 0xffff0000);
    assert.equal(pixel(m, bitmap, 2, 2), 0);
});

test('a texture brush tiles the original colours without expanding its bitmap at paint time', ()=>{
    const m = gdiplusMachine();
    const { bitmap, graphics } = canvas(m, 5, 1);
    const at = m.dwords([0xff112233, 0xff445566]);
    const source = m.make('GdipCreateBitmapFromScan0', [2, 1, 8, ARGB32, at]);
    const brush = m.make('GdipCreateTexture', [source, 0]);
    m.guest.set32(at, 0);
    const { view } = m.guest;
    m.guest.view = ()=>{ throw new Error('unexpected scanline read'); };
    assert.equal(m.call('GdipFillRectangleI', [graphics, brush, 0, 0, 5, 1]), Ok);
    m.guest.view = view;
    assert.equal(pixel(m, bitmap, 0), 0xff112233);
    assert.equal(pixel(m, bitmap, 3), 0xff445566);
    assert.equal(pixel(m, bitmap, 4), 0xff112233);
});

test('adjusted palettes honour colour keys, remap order, clones, gamma and threshold', ()=>{
    const m = gdiplusMachine();
    const attr = m.make('GdipCreateImageAttributes', []);
    const key = 0xff102030;
    const source = 0xff445566;
    const map = m.dwords([source, 0xff000000, source, 0x80e080c0, key, 0xffffffff]);
    assert.equal(m.call('GdipSetImageAttributesRemapTable', [attr, 1, 1, 3, map]), Ok);
    m.guest.fill(map, 0, 24);
    assert.equal(m.call('GdipSetImageAttributesColorKeys', [attr, 1, 1, key, key]), Ok);
    assert.equal(m.call('GdipSetImageAttributesGamma', [attr, 1, 1, m.real(2)]), Ok);
    assert.equal(m.call('GdipSetImageAttributesThreshold', [attr, 1, 1, m.real(0.5)]), Ok);
    const clone = m.make('GdipCloneImageAttributes', [attr]);
    assert.equal(m.call('GdipSetImageAttributesRemapTable', [attr, 1, 0, 0, 0]), Ok);
    const palette = m.dwords([7, 3, key, source, 0x7f0080ff, 0xabcdef]);
    assert.equal(m.call('GdipGetImageAttributesAdjustedPalette', [clone, palette, 1]), Ok);
    assert.deepEqual(Array.from({ length: 6 }, (_, i)=>m.u32(palette + 4 * i)),
        [7, 3, 0, 0x80ff00ff, 0x7f0000ff, 0xabcdef]);
    m.guest.set32(palette + 12, source);
    assert.equal(m.call('GdipGetImageAttributesAdjustedPalette', [attr, palette, 1]), Ok);
    assert.equal(m.u32(palette + 12), 0xff000000);
});

test('palette matrices keep rounding, translation, grey selection and NoOp', ()=>{
    const m = gdiplusMachine();
    const attr = m.make('GdipCreateImageAttributes', []);
    const colour = m.reals([0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0,
        0, 0, 0, 0.5, 0, 0.5, 0, 0, 0, 1]);
    const grey = m.reals(Array.from({ length: 25 }, (_, i)=>i === 21 || i === 18 ? 1 : 0));
    const palette = m.dwords([0, 2, 0xff808080, 0xff204060]);
    assert.equal(m.call('GdipSetImageAttributesColorMatrix', [attr, 1, 1, colour, grey, 2]), Ok);
    assert.equal(m.call('GdipGetImageAttributesAdjustedPalette', [attr, palette, 1]), Ok);
    assert.equal(m.u32(palette + 8), 0xff00ff00);
    assert.equal(m.u32(palette + 12), 0x80e02040);
    assert.equal(m.call('GdipSetImageAttributesNoOp', [attr, 1, 1]), Ok);
    assert.equal(m.call('GdipGetImageAttributesAdjustedPalette', [attr, palette, 1]), Ok);
    assert.equal(m.u32(palette + 12), 0x80e02040);
});

test('a non-native RGB surface is edited at its own stride without staged output', ()=>{
    const m = gdiplusMachine();
    const bits = 0x8000;
    m.memory.fill(0x55, bits, bits + 16);
    const bitmap = m.make('GdipCreateBitmapFromScan0', [2, 2, 8, 0x21808, bits]);
    const graphics = m.make('GdipGetImageGraphicsContext', [bitmap]);
    const brush = m.make('GdipCreateSolidFill', [0xff112233]);
    m.guest.setBytes = ()=>assert.fail('staged RGB output');
    assert.equal(m.call('GdipFillRectangleI', [graphics, brush, 0, 0, 1, 2]), Ok);
    for (const at of [bits, bits + 8])
    {
        assert.deepEqual([...m.memory.subarray(at, at + 8)],
            [0x33, 0x22, 0x11, 0x55, 0x55, 0x55, 0x55, 0x55]);
    }
});
