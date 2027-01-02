/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GDI+ in a 64-bit process whose memory lies past 4 GiB: every pointer it
 * reads or hands out is eight bytes and whole, where an address cut to its
 * low dword reaches nothing and a handle written as a dword leaves the upper
 * one as it was.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encoders } from './codecs.js';
import { bmpEncoding, encodedFile } from '../windowscodecs/encode.js';
import { pngEncoding } from '../windowscodecs/png.js';
import { jpegEncoding } from '../windowscodecs/jpeg.js';
import { tiffFile } from '../windowscodecs/tiff.js';
import { testRun } from '../../log/testing.fixture.js';
import { gdiplusMachine } from './machine.fixture.js';
import { encodePng } from '../user32/png.fixture.js';
import { argumentPlan, readLongArguments } from '../../bridge/internal/arguments.js';
import { halvesOf } from '../../bridge/internal/long-machine.fixture.js';
import { shapeOf } from '../../../system/signature.js';

const Ok = 0;
const ARGB32 = 0x26200a;
const HIGH = 2 ** 32;

/** @param {Record<string, any>} [more] */
const wide = (more = {})=>gdiplusMachine(more, { pointerSize: 8, at: HIGH });

/**
 * A slot for a pointer-sized out, its upper dword planted with ones a dword
 * write would leave.
 *
 * @param {ReturnType<typeof gdiplusMachine>} m
 */
const out = m=>{
    const at = m.slot(8);
    m.guest.set32(at + 4, 0xffffffff);
    return at;
};

test('a transform takes its order from R9 where its REALs fill XMM1 and XMM2', ()=>{
    const m = wide();
    const shape = shapeOf(/** @type {any} */ (m.fns.GdipTranslateWorldTransform));
    /** @type {(number | bigint)[]} */
    const args = [];
    /** @type {Record<string, bigint>} */
    const registers = { rcx: 1n, r11: 0n, r8: 0n, r9: 1n };
    readLongArguments(argumentPlan(4, shape), { readRegHalf: halvesOf(name=>registers[name]),
        readXmm: index=>[index === 3 ? 0x7f7f7f7f : 0x3f800000 + index, 0, 0, 0] },
    { readU32: ()=>0 }, 0, args, []);
    assert.deepEqual(args, [1, 0x3f800001, 0x3f800002, 1]);
});

test('icon import uses alpha or mask and frees both temporary handles on partial failure', ()=>{
    /** @type {number[]} */
    const deleted = [];
    /** @type {number[]} */
    const freed = [];
    let alpha = 32;
    let bits = 0;
    let fail = false;
    const m = wide({
        free: (/** @type {number} */ at)=>freed.push(at),
        user32: (/** @type {string} */ name, /** @type {number[]} */ [, at])=>{
            assert.equal(name, 'GetIconInfo');
            m.guest.setIptr(at + 16, HIGH + 1);
            m.guest.setIptr(at + 24, HIGH + 2);
            return 1;
        },
        gdi32: (/** @type {string} */ name, /** @type {number[]} */ args)=>{
            if (name === 'GetObjectW')
            {
                assert.equal(args[1], 32);
                m.guest.set32s(args[2] + 4, [2, 1]);
                m.guest.set16(args[2] + 18, args[0] === HIGH + 1 ? 1 : 32);
            }
            if (name === 'GetDIBits')
            {
                if (args[1] === HIGH + 1)
                {
                    m.guest.set32s(args[5] + 40, [0, 0xffffff]);
                    m.guest.set8(args[4], 0x80);
                }
                else
                {
                    bits = args[4];
                    m.guest.setBytes(bits, Uint8Array.of(1, 2, 3, alpha, 4, 5, 6, 0));
                    if (fail)
                    {
                        return 0;
                    }
                }
            }
            if (name === 'DeleteObject')
            {
                deleted.push(args[0]);
            }
            return 1;
        },
    });
    for (alpha of [32, 0])
    {
        const bitmap = m.make('GdipCreateBitmapFromHICON', [0x77]);
        const data = m.slot(48);
        assert.equal(m.call('GdipBitmapLockBits', [bitmap, 0, 1, ARGB32, data]), Ok);
        assert.equal(m.guest.ptr(data + 16), bits);
        assert.deepEqual([...m.guest.snapshot(bits, 8)],
            [1, 2, 3, alpha, 4, 5, 6, alpha ? 0 : 255]);
        assert.equal(m.call('GdipBitmapUnlockBits', [bitmap, data]), Ok);
        assert.ok(!freed.includes(bits));
        assert.equal(m.call('GdipDisposeImage', [bitmap]), Ok);
        assert.equal(freed.filter(at=>at === bits).length, 1);
    }
    fail = true;
    assert.equal(m.call('GdipCreateBitmapFromHICON', [0x77, out(m)]), 2);
    assert.ok(freed.includes(bits));
    assert.deepEqual(deleted, [HIGH + 1, HIGH + 2, HIGH + 1, HIGH + 2, HIGH + 1, HIGH + 2]);
});

test('a monochrome icon takes its mask from the upper half and colour from the lower', ()=>{
    const m = wide({
        user32: (/** @type {string} */ name, /** @type {number[]} */ [, at])=>{
            assert.equal(name, 'GetIconInfo');
            m.guest.setIptr(at + 16, HIGH + 1);
            return 1;
        },
        gdi32: (/** @type {string} */ name, /** @type {number[]} */ args)=>{
            if (name === 'GetObjectW')
            {
                m.guest.set32s(args[2] + 4, [2, 2]);
                m.guest.set16(args[2] + 18, 1);
            }
            if (name === 'GetDIBits')
            {
                m.guest.set32s(args[5] + 40, [0, 0xffffff]);
                m.guest.set32s(args[4], [0x80, 0x40]);
            }
            return 1;
        },
    });
    const bitmap = m.make('GdipCreateBitmapFromHICON', [0x77]);
    const data = m.slot(48);
    assert.equal(m.call('GdipBitmapLockBits', [bitmap, 0, 1, ARGB32, data]), Ok);
    const bits = m.guest.ptr(data + 16);
    assert.equal(m.guest.u32(bits), 0);
    assert.equal(m.guest.u32(bits + 4), 0xffffffff);
    assert.equal(m.call('GdipBitmapUnlockBits', [bitmap, data]), Ok);
    assert.equal(m.call('GdipDisposeImage', [bitmap]), Ok);
});

test('icon export writes wide handles and releases both bitmaps on failure', ()=>{
    /** @type {number[]} */
    const deleted = [];
    let fail = false;
    const m = wide({
        gdi32: (/** @type {string} */ name, /** @type {number[]} */ args)=>{
            if (name === 'CreateDIBSection')
            {
                m.guest.setPtr(args[3], bits);
                return HIGH + 0x11;
            }
            if (name === 'DeleteObject')
            {
                deleted.push(args[0]);
            }
            return name === 'CreateBitmap' ? HIGH + 0x22 : 1;
        },
        user32: (/** @type {string} */ name, /** @type {number[]} */ [at])=>{
            assert.equal(name, 'CreateIconIndirect');
            assert.equal(m.guest.iptr(at + 16), HIGH + 0x22);
            assert.equal(m.guest.iptr(at + 24), HIGH + 0x11);
            assert.equal(m.guest.u32(bits), 0x80203040);
            if (fail)
            {
                throw new Error('icon refused');
            }
            return HIGH + 0x33;
        },
    });
    const bits = m.slot(4);
    const bitmap = m.make('GdipCreateBitmapFromScan0', [1, 1, 0, ARGB32, 0]);
    m.call('GdipBitmapSetPixel', [bitmap, 0, 0, 0x80203040]);
    const icon = out(m);
    assert.equal(m.call('GdipCreateHICONFromBitmap', [bitmap, icon]), Ok);
    assert.equal(m.guest.iptr(icon), HIGH + 0x33);
    fail = true;
    assert.throws(()=>m.call('GdipCreateHICONFromBitmap', [bitmap, icon]), /icon refused/);
    assert.deepEqual(deleted, [HIGH + 0x11, HIGH + 0x22, HIGH + 0x11, HIGH + 0x22]);
});

test('GDI+ writes a top-down DIB over multiple bands from negative-stride rows', ()=>{
    const width = 257;
    const height = 65;
    const stride = width * 4;
    const size = stride * height;
    const m = wide({
        gdi32: (/** @type {string} */ name, /** @type {number[]} */ args)=>{
            assert.equal(name, 'CreateDIBSection');
            m.guest.setPtr(args[3], bits);
            return 0x77;
        },
    });
    const pixels = m.slot(size);
    const bits = m.slot(size + 4);
    m.guest.set32(bits + size, 0x12345678);
    for (let y = 0; y < height; y++)
    {
        m.guest.set32(pixels + y * stride, 0xff000000 + y);
    }
    const bitmap = m.make('GdipCreateBitmapFromScan0',
        [width, height, -stride, ARGB32, pixels + size - stride]);
    assert.equal(m.call('GdipCreateHBITMAPFromBitmap', [bitmap, out(m), 0x112233]), Ok);
    for (let y = 0; y < height; y++)
    {
        assert.equal(m.guest.u32(bits + y * stride), 0xff000000 + height - 1 - y);
        assert.equal(m.guest.u32(bits + y * stride + 4), 0xff112233);
    }
    assert.equal(m.guest.u32(bits + size), 0x12345678);
});

test('in a 64-bit process the DIB section\'s pixels and the handles answered are whole', ()=>{
    /** @type {ReturnType<typeof gdiplusMachine>} */
    let m;
    let bits = 0;
    /** @param {string} name @param {number[]} args */
    const gdi32 = (name, args)=>{
        if (name === 'CreateDIBSection')
        {
            m.guest.setPtr(args[3], bits);
            return 0x77;
        }
        return name === 'CreateCompatibleDC' ? 0x55 : name === 'CreateRectRgn' ? 0x99 : 1;
    };
    m = wide({ gdi32 });
    bits = m.slot(16);
    const bitmap = m.make('GdipCreateBitmapFromScan0', [1, 1, 0, ARGB32, 0]);
    assert.equal(m.call('GdipBitmapSetPixel', [bitmap, 0, 0, 0xff102030]), Ok);
    const hbm = out(m);
    assert.equal(m.call('GdipCreateHBITMAPFromBitmap', [bitmap, hbm, 0]), Ok);
    assert.equal(m.guest.ptr(hbm), 0x77, 'HBITMAP, eight bytes');
    assert.deepEqual([...m.guest.snapshot(bits, 4)], [0x30, 0x20, 0x10, 0xff],
        'the pixels where the section\'s pointer says, past 4 GiB');

    const graphics = m.make('GdipGetImageGraphicsContext', [bitmap]);
    const hdc = out(m);
    assert.equal(m.call('GdipGetDC', [graphics, hdc]), Ok);
    assert.equal(m.guest.ptr(hdc), 0x55, 'HDC, eight bytes');
    assert.equal(m.call('GdipReleaseDC', [graphics, 0x55]), Ok);

    const region = m.make('GdipCreateRegionRectI', [m.dwords([0, 0, 4, 4])]);
    const hrgn = out(m);
    assert.equal(m.call('GdipGetRegionHRgn', [region, graphics, hrgn]), Ok);
    assert.equal(m.guest.ptr(hrgn), 0x99, 'HRGN, eight bytes');
});

test('in a 64-bit process an image is read from an IStream through its eight-byte vtable',
    async()=>{
        const png = encodePng({ width: 1, height: 1, read: ()=>0x00ff00 });
        const READ = 0x7000_1234_5000;
        /** @type {number[][]} */
        const calls = [];
        const m = wide({
            callGuest: async(/** @type {number} */ entry, /** @type {number[]} */ args)=>{
                calls.push([entry, args[0]]);
                const [, into, room, got] = args;
                const given = calls.length === 1 ? png.subarray(0, room) : new Uint8Array(0);
                m.guest.setBytes(into, given);
                m.guest.set32(got, given.length);
                return 0;
            },
        });
        // The stream: its vtable pointer, and Read in slot 3.
        const vtable = m.slot(8 * 4);
        m.guest.setPtr(vtable + 3 * 8, READ);
        const stream = m.slot(8);
        m.guest.setPtr(stream, vtable);
        const image = out(m);
        // Decoded where the stream put it: the image is never taken out to the host.
        const { snapshot } = m.guest;
        m.guest.snapshot = ()=>assert.fail('the stream taken out to the host');
        assert.equal(await m.call('GdipCreateBitmapFromStream', [stream, image]), Ok);
        m.guest.snapshot = snapshot;
        assert.deepEqual(calls[0], [READ, stream], 'IStream::Read, whole, on the stream whole');
        const width = m.slot(4);
        m.call('GdipGetImageWidth', [m.guest.ptr(image), width]);
        assert.equal(m.u32(width), 1);
    });

test('in a 64-bit process the codecs\' strings and the families listed are whole pointers', ()=>{
    const m = wide();
    const count = m.slot(4);
    const size = m.slot(4);
    assert.equal(m.call('GdipGetImageDecodersSize', [count, size]), Ok);
    const codecs = m.slot(m.u32(size));
    assert.equal(m.call('GdipGetImageDecoders', [m.u32(count), m.u32(size), codecs]), Ok);
    // ImageCodecInfo: two GUIDs, then CodecName's pointer.
    const name = m.guest.ptr(codecs + 32);
    assert.ok(name > codecs && name < codecs + m.u32(size), 'in the caller\'s buffer');
    assert.match(m.guest.wstr(name), /^Built-in \w+ Codec$/);

    const collection = m.make('GdipNewInstalledFontCollection', []);
    const families = m.slot(8 * 2);
    m.guest.set32(families + 4, 0xffffffff);
    m.guest.set32(families + 12, 0xffffffff);
    const found = m.slot(4);
    assert.equal(m.call('GdipGetFontCollectionFamilyList', [collection, 2, families, found]), Ok);
    assert.equal(m.u32(found), 2);
    const [first, second] = [m.guest.ptr(families), m.guest.ptr(families + 8)];
    assert.ok(first !== 0 && second !== 0 && first !== second, 'two families at eight bytes each');
    const named = m.slot(64);
    assert.equal(m.call('GdipGetFamilyName', [second, named, 0]), Ok);
    assert.notEqual(m.guest.wstr(named), '');
});

test('SaveImageToStream fills one high guest block across the 64 KiB boundary', async()=>{
    // A GIF is the picture by another palette: functions.test.js has it.
    for (const codec of encoders().filter(({ name })=>name !== 'Gif'))
    {
        const width = 20000;
        const row = Uint8Array.from({ length: width * 4 }, (_, i)=>i * 13);
        const source = { width, height: 1, bpp: 32, rows: [row], palette: [], alpha: true };
        const file = encodedFile(codec.name === 'Bmp' ? bmpEncoding(source)
            : codec.name === 'Png' ? pngEncoding(source, testRun)
                : codec.name === 'Tiff' ? tiffFile(source, testRun)
                    : jpegEncoding(source, testRun, { quality: 0.75 }));
        const write = HIGH + 0x9000;
        let calls = 0;
        /** @type {number[]} */
        const freed = [];
        const m = wide({
            free: (/** @type {number} */ at)=>freed.push(at),
            callGuest: async(/** @type {number} */ entry, /** @type {number[]} */ args)=>{
                const [, at, size, written] = args;
                calls++;
                assert.equal(entry, write);
                assert.ok(at > HIGH);
                assert.equal(size, file.length);
                assert.equal(m.guest.u32(written), 0);
                await Promise.resolve();
                assert.deepEqual(m.guest.view(at, size), file);
                m.guest.set32(written, size);
                return Ok;
            },
        });
        const table = m.slot(40);
        m.guest.setPtr(table + 32, write);
        const stream = m.slot(8);
        m.guest.setPtr(stream, table);
        const encoder = m.slot(16);
        m.guest.setGuid(encoder, codec.clsid);
        const scan = m.slot(row.length);
        m.guest.setBytes(scan, row);
        const image = m.make('GdipCreateBitmapFromScan0', [width, 1, row.length, ARGB32, scan]);
        const before = freed.length;
        m.guest.setBytes = ()=>assert.fail('the complete file copied to the guest');
        assert.equal(await m.call('GdipSaveImageToStream', [image, stream, encoder, 0]), Ok);
        assert.equal(calls, 1);
        assert.equal(freed.length, before + 1);
    }
});

test('a short or failed picture stream write releases its loan', async()=>{
    let fail = false;
    let released = 0;
    const m = wide({
        free: ()=>{ released++; },
        callGuest: async()=>{
            if (fail)
            {
                throw new Error('writer failed');
            }
            return 0;
        },
    });
    const table = m.slot(40);
    m.guest.setPtr(table + 32, HIGH + 0x9000);
    const stream = m.slot(8);
    m.guest.setPtr(stream, table);
    const encoder = m.slot(16);
    m.guest.setGuid(encoder, encoders()[0].clsid);
    const image = m.make('GdipCreateBitmapFromScan0', [1, 1, 4, ARGB32, m.slot(4)]);
    const before = released;
    const save = ()=>m.call('GdipSaveImageToStream', [image, stream, encoder, 0]);
    assert.equal(await save(), 7);
    fail = true;
    await assert.rejects(save(), /writer failed/);
    assert.equal(released, before + 2);
});

test('properties use pointer-sized headers and keep their values after cloning', ()=>{
    for (const pointerSize of /** @type {const} */ ([4, 8]))
    {
        const m = pointerSize === 8 ? wide() : gdiplusMachine();
        const header = pointerSize === 8 ? 24 : 16;
        const ptr = header - pointerSize;
        const bitmap = m.make('GdipCreateBitmapFromScan0', [1, 1, 0, ARGB32, 0]);
        const sizes = m.slot(8);
        const ids = m.slot(8);
        const buffer = m.slot(2 * header + 6);
        assert.equal(m.call('GdipGetPropertySize', [bitmap, sizes, sizes + 4]), Ok);
        assert.equal(m.u32(sizes), 0);
        assert.equal(m.u32(sizes + 4), 0);
        assert.equal(m.call('GdipGetAllPropertyItems', [bitmap, 0, 0, buffer]), Ok);
        const item = m.slot(header);
        const value = m.dwords([0x44332211]);
        m.guest.setPtr(item + ptr, value);
        for (const [id, length, type] of [[9, 3, 1], [4, 2, 3]])
        {
            m.guest.set32s(item, [id, length, type]);
            assert.equal(m.call('GdipSetPropertyItem', [bitmap, item]), Ok);
        }
        m.guest.set32(value, 0);
        const clone = m.make('GdipCloneImage', [bitmap]);
        assert.equal(m.call('GdipRemovePropertyItem', [bitmap, 9]), Ok);
        assert.equal(m.call('GdipRemovePropertyItem', [bitmap, 4]), Ok);
        assert.equal(m.call('GdipGetPropertyCount', [bitmap, sizes]), Ok);
        assert.equal(m.u32(sizes), 0);
        const total = header * 2 + 5;
        assert.equal(m.call('GdipGetPropertySize', [clone, sizes, sizes + 4]), Ok);
        assert.equal(m.u32(sizes), total);
        assert.equal(m.u32(sizes + 4), 2);
        assert.equal(m.call('GdipGetPropertyIdList', [clone, 2, ids]), Ok);
        assert.deepEqual([m.u32(ids), m.u32(ids + 4)], [9, 4]);
        m.guest.fill(buffer, 0xaa, total + 1);
        assert.equal(m.call('GdipGetAllPropertyItems', [clone, total - 1, 2, buffer]), 2);
        assert.equal(m.u32(buffer), 0xaaaaaaaa);
        assert.equal(m.call('GdipGetAllPropertyItems', [clone, total, 2, buffer]), Ok);
        assert.equal(m.u32(buffer + 8), 1);
        assert.equal(m.u32(buffer + header + 8), 3);
        const values = buffer + 2 * header;
        assert.equal(m.guest.ptr(buffer + ptr), values);
        assert.equal(m.guest.ptr(buffer + header + ptr), values + 3);
        assert.deepEqual([...m.guest.view(values, 6)], [17, 34, 51, 17, 34, 0xaa]);
    }
});
