/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { NoRoom } from '@bottlify/cellar';
import { processBytes } from '../../../system/byte-range.js';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver, heapOver, piecesVolume } from '../common/guest.fixture.js';
import { createKit } from './kit.js';
import { createImageFunctions } from './image.js';
import { compactIcon } from '../windowscodecs/frames.fixture.js';
import { FORMATS } from '../windowscodecs/formats.js';
import { createGdiplusFunctions } from './functions.js';
import { encodePng } from '../user32/png.fixture.js';
import { decodeGifIndexed } from '../../media/internal/gif.js';
import { decodeJpeg } from '../../media/internal/jpeg.js';
import { decodeTiff } from '../../media/internal/tiff.js';
import { encoders } from './codecs.js';
import { encodeBmp, encodedFile } from '../windowscodecs/encode.js';
import { pngEncoding } from '../windowscodecs/png.js';
import { pngParts, unfiltered } from '../windowscodecs/png.fixture.js';
import { testRun } from '../../log/testing.fixture.js';
import { inflateSync } from 'node:zlib';
import { MADE_BYTES } from '../../../system/port.js';
import { parseGuid } from '../../../system/guid.js';
import { fontWithNames } from '../gdi32/faces.test.js';
import { NO_ROOM, withFile } from '../kernel32/vfs.js';
import { liesIn } from '../../../system/buffer-now.js';

const Ok = 0;
const InvalidParameter = 2;
const NotImplemented = 6;
const WrongState = 8;
const UnsupportedGdiplusVersion = 17;
const PixelFormat32bppARGB = 0x26200a;
const PixelFormat24bppRGB = 0x21808;
const PixelFormat8bppIndexed = 0x30803;

/**
 * GDI+ over 8 MiB of guest memory; `files` are the volume's, read into a
 * heap of their own above the objects' (`fileHeap`), which has room while
 * `room.left` says so.
 *
 * @param {4 | 8} [pointerSize] @param {Record<string, any>} [more]
 * @param {Record<string, Uint8Array>} [files]
 */
function machine(pointerSize = 4, more = {}, files = {}){
    const memory = new Uint8Array(8 << 20);
    const view = new DataView(memory.buffer);
    let heap = 0x10000;
    /** @type {string[]} */
    const said = [];
    /** @type {number[]} */
    const freed = [];
    const guest = guestOver(memory, pointerSize);
    const volume = piecesVolume(files);
    const fileHeap = heapOver(4 << 20, 8 << 20);
    const room = { left: true };
    const fns = createGdiplusFunctions({
        guest,
        allocate: bytes=>{
            const at = heap;
            heap += Math.ceil(bytes / 16) * 16;
            return at;
        },
        free: address=>freed.push(address),
        divergence: api=>said.push(api),
        withFile: (path, use)=>(room.left ? withFile(volume, { heap: fileHeap, guest }, path, use)
            : NO_ROOM),
        ...more,
    });
    return { guest, memory, view, fns, said, freed, volume, fileHeap, room };
}

test('GdiplusStartup takes versions 1 and 2 and hands a token', async()=>{
    // Wine's gdiplus test_startup (pen.c): the versions start from 1, and the
    // first one refused is past 2 - GDI+ 1.1 is version 2.
    const { view, fns } = machine();
    view.setUint32(0x100, 1, true);
    assert.equal(await fns.GdiplusStartup.handler([0x200, 0x100, 0]), Ok);
    assert.notEqual(view.getUint32(0x200, true), 0, 'a token');
    view.setUint32(0x100, 2, true);
    assert.equal(await fns.GdiplusStartup.handler([0x200, 0x100, 0]), Ok);
    view.setUint32(0x100, 3, true);
    assert.equal(await fns.GdiplusStartup.handler([0x200, 0x100, 0]), UnsupportedGdiplusVersion);
    view.setUint32(0x100, 0, true);
    assert.equal(await fns.GdiplusStartup.handler([0x200, 0x100, 0]), UnsupportedGdiplusVersion);
    view.setUint32(0x100, 42, true);
    assert.equal(await fns.GdiplusStartup.handler([0x200, 0x100, 0]), UnsupportedGdiplusVersion);
    assert.equal(await fns.GdiplusStartup.handler([0, 0x100, 0]), InvalidParameter);
});

test('a caller that suppressed the background thread is handed the hook and unhook to call',
    async()=>{
        /** @type {Record<string, number>} */
        const exports = { GdiplusNotificationHook: 0x7000, GdiplusNotificationUnhook: 0x7010 };
        const { view, fns } = machine(4, { procAddress: (/** @type {string} */ name)=>
            exports[name] ?? 0 });
        // GdiplusStartupInput: version 1, no debug callback, SuppressBackgroundThread.
        view.setUint32(0x100, 1, true);
        view.setUint32(0x104, 0, true);
        view.setUint32(0x108, 1, true);
        assert.equal(await fns.GdiplusStartup.handler([0x200, 0x100, 0x300]), Ok);
        assert.deepEqual([view.getUint32(0x300, true), view.getUint32(0x304, true)],
            [0x7000, 0x7010]);
        assert.equal(fns.GdiplusNotificationHook.handler([0x400]), Ok);
        assert.notEqual(view.getUint32(0x400, true), 0, 'a token for the unhook');

        // Not suppressed: the background thread does the work, and there is nothing to call.
        view.setUint32(0x108, 0, true);
        view.setUint32(0x300, 0xffffffff, true);
        assert.equal(await fns.GdiplusStartup.handler([0x200, 0x100, 0x300]), Ok);
        assert.equal(view.getUint32(0x300, true), 0);
    });

test('a bitmap of its own pixels: its size and format, its pixels locked in place', ()=>{
    const { memory, view, fns } = machine();
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([3, 2, 0, PixelFormat24bppRGB, 0, 0x300]),
        Ok);
    const bitmap = view.getUint32(0x300, true);
    fns.GdipGetImageWidth.handler([bitmap, 0x310]);
    fns.GdipGetImageHeight.handler([bitmap, 0x314]);
    fns.GdipGetImagePixelFormat.handler([bitmap, 0x318]);
    assert.deepEqual([0x310, 0x314, 0x318].map(at=>view.getUint32(at, true)),
        [3, 2, PixelFormat24bppRGB]);

    // The whole bitmap, then locked again before the unlock.
    assert.equal(fns.GdipBitmapLockBits.handler([bitmap, 0, 3, PixelFormat24bppRGB, 0x400]), Ok);
    assert.deepEqual([0, 4, 8, 12].map(at=>view.getInt32(0x400 + at, true)),
        [3, 2, 12, PixelFormat24bppRGB], 'rows of nine bytes padded to twelve');
    const scan0 = view.getUint32(0x410, true);
    assert.notEqual(scan0, 0);
    assert.ok(memory.subarray(scan0, scan0 + 24).every(byte=>byte === 0), 'zeroed');
    assert.equal(fns.GdipBitmapLockBits.handler([bitmap, 0, 3, PixelFormat24bppRGB, 0x400]),
        WrongState, 'already locked');
    memory.set([1, 2, 3], scan0 + 12 + 3);
    assert.equal(fns.GdipBitmapUnlockBits.handler([bitmap, 0x400]), Ok);
    assert.equal(fns.GdipBitmapUnlockBits.handler([bitmap, 0x400]), WrongState, 'not locked');

    // A rectangle: the pixel at (1, 1) is where the program wrote it.
    [1, 1, 2, 1].forEach((value, i)=>view.setInt32(0x500 + i * 4, value, true));
    assert.equal(fns.GdipBitmapLockBits.handler([bitmap, 0x500, 1, PixelFormat24bppRGB, 0x400]),
        Ok);
    const at = view.getUint32(0x410, true);
    assert.deepEqual([...memory.subarray(at, at + 3)], [1, 2, 3]);
    fns.GdipBitmapUnlockBits.handler([bitmap, 0x400]);
    [2, 1, 2, 1].forEach((value, i)=>view.setInt32(0x500 + i * 4, value, true));
    assert.equal(fns.GdipBitmapLockBits.handler([bitmap, 0x500, 1, PixelFormat24bppRGB, 0x400]),
        InvalidParameter, 'a rectangle past the bitmap');
});

test('over the caller\'s pixels, a clone of its own, a dispose that frees only its own', ()=>{
    const { memory, view, fns, freed } = machine();
    memory.set([10, 20, 30, 40, 50, 60, 70, 80], 0x800);
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([2, 1, 8, PixelFormat32bppARGB, 0x800,
        0x300]), Ok);
    const bitmap = view.getUint32(0x300, true);
    fns.GdipBitmapLockBits.handler([bitmap, 0, 1, PixelFormat32bppARGB, 0x400]);
    assert.equal(view.getUint32(0x410, true), 0x800, 'the caller\'s own pixels');
    fns.GdipBitmapUnlockBits.handler([bitmap, 0x400]);

    assert.equal(fns.GdipCloneImage.handler([bitmap, 0x304]), Ok);
    const clone = view.getUint32(0x304, true);
    fns.GdipBitmapLockBits.handler([clone, 0, 1, PixelFormat32bppARGB, 0x400]);
    const copied = view.getUint32(0x410, true);
    assert.notEqual(copied, 0x800);
    assert.deepEqual([...memory.subarray(copied, copied + 8)], [10, 20, 30, 40, 50, 60, 70, 80]);

    assert.equal(fns.GdipDisposeImage.handler([bitmap]), Ok);
    assert.deepEqual(freed, [], 'the caller\'s pixels are the caller\'s');
    assert.equal(fns.GdipDisposeImage.handler([clone]), Ok);
    assert.deepEqual(freed, [copied]);
    assert.equal(fns.GdipDisposeImage.handler([clone]), InvalidParameter, 'disposed already');
});

test('the bitmaps refused, and the palettes GDI+ starts a bitmap with', ()=>{
    // Wine's image.c test_Scan0 and test_palette record these answers.
    const { view, fns } = machine();
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([0, 1, 0, PixelFormat32bppARGB, 0,
        0x300]), InvalidParameter, 'no width');
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([1, 1, 0, PixelFormat32bppARGB, 0x800,
        0x300]), InvalidParameter, 'pixels with no stride');
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([1, 1, 10, PixelFormat24bppRGB, 0x800,
        0x300]), InvalidParameter, 'a stride not a multiple of four');
    fns.GdipCreateBitmapFromScan0.handler([1, 1, 0, PixelFormat32bppARGB, 0, 0x300]);
    const bitmap = view.getUint32(0x300, true);
    assert.equal(fns.GdipGetImagePaletteSize.handler([bitmap, 0x310]), Ok);
    assert.equal(view.getUint32(0x310, true), 12, 'the header and room for one entry');
    assert.equal(fns.GdipGetImagePalette.handler([bitmap, 0x320, 12]), Ok);
    assert.equal(view.getUint32(0x324, true), 0, 'no colours');
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([2, 2, 0, PixelFormat8bppIndexed, 0,
        0x300]), Ok);
    const indexed = view.getUint32(0x300, true);
    assert.equal(fns.GdipGetImagePalette.handler([indexed, 0x400, 8 + 256 * 4]), Ok);
    assert.deepEqual([view.getUint32(0x400, true), view.getUint32(0x404, true),
        view.getUint32(0x408 + 8 * 4, true), view.getUint32(0x408 + 40 * 4, true)],
    [4, 256, 0xffc0c0c0, 0xff000000], 'the halftone palette');
    assert.equal(fns.GdipBitmapSetPixel.handler([indexed, 0, 1, 0xffcccccc]), Ok);
    assert.equal(fns.GdipBitmapGetPixel.handler([indexed, 0, 1, 0x500]), Ok);
    assert.equal(view.getUint32(0x500, true), 0xffcccccc, 'the palette\'s own colour');
});

test('thumbnail scaling reads negative-stride rows and preserves premultiplied alpha', ()=>{
    const { memory, view, fns } = machine();
    memory.set([10, 20, 30, 255, 40, 60, 100, 128], 0x800);
    memory.set([1, 2, 3, 255, 8, 9, 10, 0], 0x808);
    assert.equal(fns.GdipCreateBitmapFromScan0.handler(
        [2, 2, -8, PixelFormat32bppARGB, 0x808, 0x300]), Ok);
    const bitmap = view.getUint32(0x300, true);
    assert.equal(fns.GdipGetImageThumbnail.handler([bitmap, 1, 3, 0x304, 0, 0]), Ok);
    const thumb = view.getUint32(0x304, true);
    const pargb = 0xe200b;
    assert.equal(fns.GdipBitmapLockBits.handler([thumb, 0, 1, pargb, 0x400]), Ok);
    const at = view.getUint32(0x410, true);
    assert.deepEqual([...memory.subarray(at, at + 12)],
        [0, 0, 0, 0, 20, 30, 50, 128, 20, 30, 50, 128]);
    assert.equal(fns.GdipBitmapUnlockBits.handler([thumb, 0x400]), Ok);
    assert.equal(fns.GdipDisposeImage.handler([thumb]), Ok);
});

test('histograms read rows before writing counts, including overlapping input', ()=>{
    const { memory, view, fns } = machine();
    assert.equal(fns.GdipCreateBitmapFromScan0.handler(
        [1, 2, -8, PixelFormat32bppARGB, 0x808, 0x300]), Ok);
    const bitmap = view.getUint32(0x300, true);
    const want = [
        [[128, 255], [100, 1], [60, 2], [40, 3]],
        [[128, 255], [50, 1], [30, 2], [20, 3]],
        [[100, 1], [60, 2], [40, 3]], [[70, 2]], [[40, 3]], [[60, 2]], [[100, 1]], [[128, 255]],
    ];
    want.forEach((bins, kind)=>{
        memory.set([3, 2, 1, 255], 0x800);
        memory.set([40, 60, 100, 128], 0x808);
        const channels = [0x800, 0xc00, 0x1000, 0x1400].fill(0, bins.length);
        assert.equal(fns.GdipBitmapGetHistogram.handler([bitmap, kind, 256, ...channels]), Ok);
        bins.forEach((pair, c)=>{
            const counts = new Uint32Array(memory.buffer, channels[c], 256);
            assert.equal(counts[pair[0]], 1);
            assert.equal(counts[pair[1]], 1);
            assert.equal(counts.reduce((sum, n)=>sum + n, 0), 2);
        });
    });
});

test('GDI+ pixel access preserves packed neighbours and negative stride', ()=>{
    const { memory, view, fns } = machine();
    for (const [format, x] of [[0x30101, 11], [0x30402, 3]])
    {
        assert.equal(fns.GdipCreateBitmapFromScan0.handler(
            [x + 1, 2, -4, format, 0x804, 0x300]), Ok);
        const bitmap = view.getUint32(0x300, true);
        memory.fill(0, 0x800, 0x808);
        assert.equal(fns.GdipBitmapSetPixel.handler([bitmap, x, 1, 0xffffffff]), Ok);
        assert.equal(fns.GdipBitmapGetPixel.handler([bitmap, x, 1, 0x400]), Ok);
        assert.equal(view.getUint32(0x400, true), 0xffffffff);
        assert.equal(memory[0x801], x === 11 ? 16 : 15);
        assert.equal(fns.GdipBitmapGetPixel.handler([bitmap, x - 1, 1, 0x400]), Ok);
        assert.equal(view.getUint32(0x400, true), 0xff000000);
    }
    assert.equal(fns.GdipCreateBitmapFromScan0.handler(
        [2, 2, -8, PixelFormat32bppARGB, 0x808, 0x300]), Ok);
    const bitmap = view.getUint32(0x300, true);
    assert.equal(fns.GdipBitmapSetPixel.handler([bitmap, 1, 1, 0x12345678]), Ok);
    assert.equal(view.getUint32(0x804, true), 0x12345678);
    assert.equal(fns.GdipBitmapGetPixel.handler([bitmap, 1, 1, 0x400]), Ok);
    assert.equal(view.getUint32(0x400, true), 0x12345678);
});

test('default palettes only contain entries for the selected indexed depth', ()=>{
    const { view, fns } = machine();
    for (const [format, entries] of [[0x30101, 2], [0x30402, 16], [PixelFormat8bppIndexed, 256]])
    {
        assert.equal(fns.GdipCreateBitmapFromScan0.handler([1, 1, 0, format, 0, 0x300]), Ok);
        const bitmap = view.getUint32(0x300, true);
        assert.equal(fns.GdipGetImagePalette.handler([bitmap, 0x400, 8 + entries * 4]), Ok);
        assert.equal(view.getUint32(0x404, true), entries);
        assert.equal(view.getUint32(0x408, true), 0xff000000);
        assert.equal(view.getUint32(0x408 + (entries - 1) * 4, true), 0xffffffff);
        assert.equal(fns.GdipDisposeImage.handler([bitmap]), Ok);
    }
});

test('a 64-bit process\'s handles and Scan0 are pointers', ()=>{
    const { view, fns } = machine(8);
    view.setUint32(0x300 + 4, 0xcccccccc, true);
    fns.GdipCreateBitmapFromScan0.handler([1, 1, 0, PixelFormat32bppARGB, 0, 0x300]);
    assert.equal(view.getUint32(0x304, true), 0, 'the handle\'s high half written');
    const bitmap = view.getUint32(0x300, true);
    fns.GdipBitmapLockBits.handler([bitmap, 0, 1, PixelFormat32bppARGB, 0x400]);
    assert.notEqual(view.getUint32(0x410, true), 0, 'Scan0 at 16');
});

test('an export not done answers NotImplemented, said once with why', ()=>{
    const { fns, said } = machine();
    const record = /** @type {Record<string, { handler: (args: number[]) => number }>} */ (
        /** @type {unknown} */ (fns)).GdipRecordMetafile;
    assert.equal(record.handler([]), NotImplemented);
    assert.equal(record.handler([]), NotImplemented);
    assert.deepEqual(said, ['GdipRecordMetafile']);
});

test('GdipCreateBitmapFromFile decodes the file\'s image; a file not there or'
    + ' not an image is said so', async()=>{
    const png = encodePng({ width: 2, height: 1, read: x=>(x === 0 ? 0xff0000 : 0x0000ff) });
    /** @type {Record<string, Uint8Array>} */
    const files = { 'C:\\logo.png': png, 'C:\\text.txt': new TextEncoder().encode('no image') };
    const { memory, view, fns } = machine(4, {}, files);
    /** @param {string} text */
    const put = text=>{
        [...text].forEach((c, i)=>view.setUint16(0x100 + i * 2, c.charCodeAt(0), true));
        view.setUint16(0x100 + text.length * 2, 0, true);
        return 0x100;
    };
    assert.equal(await fns.GdipCreateBitmapFromFile.handler([put('C:\\logo.png'), 0x300]), Ok);
    const bitmap = view.getUint32(0x300, true);
    assert.equal(fns.GdipGetImagePixelFormat.handler([bitmap, 0x304]), Ok);
    assert.equal(view.getUint32(0x304, true), PixelFormat24bppRGB, 'its own depth');
    assert.equal(fns.GdipGetImageWidth.handler([bitmap, 0x308]), Ok);
    assert.equal(view.getUint32(0x308, true), 2);
    // Locked for reading: B, G, R, A of red, then of blue.
    view.setUint32(0x400, 0, true);
    view.setUint32(0x404, 0, true);
    view.setUint32(0x408, 2, true);
    view.setUint32(0x40c, 1, true);
    assert.equal(fns.GdipBitmapLockBits.handler([bitmap, 0x400, 1, PixelFormat32bppARGB, 0x500]),
        Ok);
    const scan0 = view.getUint32(0x510, true);
    assert.deepEqual([...memory.subarray(scan0, scan0 + 8)], [0, 0, 255, 255, 255, 0, 0, 255]);

    assert.equal(await fns.GdipCreateBitmapFromFile.handler([put('C:\\gone.png'), 0x300]),
        InvalidParameter, 'a file not there');
    assert.equal(await fns.GdipLoadImageFromFile.handler([put('C:\\gone.png'), 0x300]),
        3, 'OutOfMemory, as GDI+ answers a load');
    assert.equal(await fns.GdipCreateBitmapFromFile.handler([put('C:\\text.txt'), 0x300]),
        13, 'UnknownImageFormat');
});

test('an image file the volume holds in pieces is decoded in the process\'s heap, then let go',
    async()=>{
        // GDI+ reads the file into the process; no copy of it is made on the side.
        const width = 512;
        const height = 700;
        const bmp = encodeBmp({ width, height, bpp: 24, palette: [], alpha: false,
            rows: Array.from({ length: height }, (_, y)=>new Uint8Array(width * 3).fill(y))
        });
        assert.ok(bmp.length > 1 << 20);
        const { view, fns, volume, fileHeap, room } = machine(4, {}, { 'C:\\large.bmp': bmp });
        [...'C:\\large.bmp\0'].forEach((c, i)=>view.setUint16(0x100 + i * 2, c.charCodeAt(0),
            true));
        room.left = false;
        assert.equal(await fns.GdipLoadImageFromFile.handler([0x100, 0x300]), 3,
            'OutOfMemory where the heap has no room for the file');
        room.left = true;
        assert.equal(await fns.GdipLoadImageFromFile.handler([0x100, 0x300]), Ok);
        assert.equal(fns.GdipGetImageHeight.handler([view.getUint32(0x300, true), 0x308]), Ok);
        assert.equal(view.getUint32(0x308, true), height);
        assert.equal(fileHeap.live.size, 0, 'the file\'s block freed once decoded');
        assert.equal(volume.opened.size, 0);
    });

test('a private font file the volume holds in pieces is read for its names, then let go',
    async()=>{
        const font = new Uint8Array((1 << 20) + 100);
        font.set(fontWithNames([[3, 0x409, 'Trajan Pro']]));
        const { view, fns, volume, fileHeap, room } = machine(4, {}, { 'C:\\title.ttf': font });
        [...'C:\\title.ttf\0'].forEach((c, i)=>view.setUint16(0x100 + i * 2, c.charCodeAt(0),
            true));
        assert.equal(await fns.GdipNewPrivateFontCollection.handler([0x300]), Ok);
        const collection = view.getUint32(0x300, true);
        room.left = false;
        assert.equal(await fns.GdipPrivateAddFontFile.handler([collection, 0x100]), 3,
            'OutOfMemory where the heap has no room for the file');
        room.left = true;
        assert.equal(await fns.GdipPrivateAddFontFile.handler([collection, 0x100]), Ok);
        assert.equal(fns.GdipGetFontCollectionFamilyCount.handler([collection, 0x304]), Ok);
        assert.equal(view.getUint32(0x304, true), 1);
        assert.equal(fileHeap.live.size, 0, 'nothing of the file kept');
        assert.equal(volume.opened.size, 0);
    });

test('a window\'s graphics, and GDI\'s halftone palette, as WinForms paints a control', ()=>{
    /** @type {string[]} */
    const asked = [];
    const { view, fns } = machine(4, {
        gdi32: (/** @type {string} */ name)=>{
            asked.push(name);
            return 0x4c0;
        },
        user32: (/** @type {string} */ name)=>{
            asked.push(name);
            return 0x88;
        },
    });
    assert.equal(fns.GdipCreateFromHWND.handler([0x1000, 0x300]), Ok);
    assert.equal(fns.GdipCreateFromHWND.handler([0, 0x304]), Ok, 'NULL is the screen');
    assert.equal(fns.GdipCreateFromHWND.handler([0x1000, 0]), InvalidParameter);
    assert.equal(fns.GdipDeleteGraphics.handler([view.getUint32(0x300, true)]), Ok);
    assert.equal(fns.GdipCreateHalftonePalette.handler(), 0x4c0);
    assert.deepEqual(asked, ['GetDC', 'GetDC', 'ReleaseDC', 'CreateHalftonePalette'],
        'the window\'s DC taken and given back');
});

test('the top-down GetDIBits block belongs to the resulting bitmap until disposal', ()=>{
    let bits = 0;
    const { memory, view, fns, freed } = machine(8, {
        gdi32: (/** @type {string} */ name, /** @type {number[]} */ args)=>{
            if (name === 'GetObjectW')
            {
                assert.equal(args[1], 32);
                view.setInt32(args[2] + 4, 2, true);
                view.setInt32(args[2] + 8, 1, true);
                view.setUint16(args[2] + 18, 24, true);
            }
            if (name === 'GetDIBits')
            {
                bits = args[4];
                memory.set([1, 2, 3, 4, 5, 6], bits);
            }
            return 1;
        },
    });
    assert.equal(fns.GdipCreateBitmapFromHBITMAP.handler([0x1234, 0, 0x300]), Ok);
    const bitmap = view.getUint32(0x300, true);
    assert.ok(bits && !freed.includes(bits));
    assert.equal(fns.GdipBitmapLockBits.handler([bitmap, 0, 1, PixelFormat24bppRGB, 0x400]), Ok);
    assert.equal(view.getUint32(0x410, true), bits);
    assert.equal(fns.GdipBitmapUnlockBits.handler([bitmap, 0x400]), Ok);
    assert.equal(fns.GdipDisposeImage.handler([bitmap]), Ok);
    assert.equal(freed.filter(address=>address === bits).length, 1);
});

test('GdipCreateHBITMAPFromBitmap hands GDI a top-down 32-bit section, each pixel laid over the'
    + ' background by its alpha', ()=>{
    /** @type {{ name: string, height: number, bits: number }[]} */
    const made = [];
    const { memory, view, fns } = machine(4, {
        gdi32: (/** @type {string} */ name, /** @type {number[]} */ [, info, , bitsOut])=>{
            made.push({ name, height: view.getInt32(info + 8, true), bits: 0x8000 });
            view.setUint32(bitsOut, 0x8000, true);
            return 0x1234;
        },
    });
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([2, 1, 8, PixelFormat32bppARGB, 0x600,
        0x300]), Ok);
    // Opaque green, then half-transparent red.
    memory.set([0, 255, 0, 255, 0, 0, 255, 128], 0x600);
    const bitmap = view.getUint32(0x300, true);
    // Over white (ARGB 0xffffffff).
    assert.equal(fns.GdipCreateHBITMAPFromBitmap.handler([bitmap, 0x310, 0xffffffff]), Ok);
    assert.equal(view.getUint32(0x310, true), 0x1234);
    assert.deepEqual(made, [{ name: 'CreateDIBSection', height: -1, bits: 0x8000 }], 'top-down');
    assert.deepEqual([...memory.subarray(0x8000, 0x8008)], [0, 255, 0, 255, 127, 127, 255, 255]);
});

test('RotateFlip preserves the original owned bitmap when the rotated allocation fails', ()=>{
    let room = true;
    const { fns, freed, view } = machine(4, { allocate: ()=>room ? 0x10000 : 0 });
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([5, 2, 0, PixelFormat24bppRGB, 0,
        0x300]), Ok);
    const image = view.getUint32(0x300, true);
    room = false;
    assert.equal(fns.GdipImageRotateFlip.handler([image, 1]), 3);
    assert.deepEqual(freed, []);
    assert.equal(fns.GdipBitmapLockBits.handler([image, 0, 1, PixelFormat24bppRGB, 0x400]), Ok);
    assert.equal(view.getUint32(0x410, true), 0x10000);
    assert.equal(view.getUint32(0x400, true), 5);
    assert.equal(fns.GdipBitmapUnlockBits.handler([image, 0x400]), Ok);
    assert.equal(fns.GdipDisposeImage.handler([image]), Ok);
    assert.deepEqual(freed, [0x10000]);
});

test('RotateFlip covers all turns, negative stride, packed indices and native colours', ()=>{
    const { fns, memory, view } = machine(8);
    const address = 0x4000;
    const width = 5;
    const height = 3;
    for (const format of [0x30101, 0x30402, PixelFormat8bppIndexed, PixelFormat24bppRGB, 0x34400d])
    {
        const bits = format >>> 8 & 255;
        const stride = 48;
        for (let type = 0; type < 8; type++)
        {
            memory.fill(0xcc, address - 2 * stride, address + stride);
            const first = address - 2 * stride;
            for (let y = 0; y < height; y++)
            {
                for (let i = 0; i < Math.ceil(width * bits / 8); i++)
                {
                    memory[address - y * stride + i] = 17 + 53 * y + 71 * i;
                }
            }
            const before = memory.slice(first, address + stride);
            assert.equal(fns.GdipCreateBitmapFromScan0.handler([width, height, -stride, format,
                address, 0x300]), Ok);
            const image = Number(view.getBigUint64(0x300, true));
            assert.equal(fns.GdipImageRotateFlip.handler([image, type]), Ok);
            assert.equal(fns.GdipBitmapLockBits.handler([image, 0, 1, format, 0x400]), Ok);
            const at = Number(view.getBigUint64(0x410, true));
            const pitch = view.getInt32(0x408, true);
            const columns = type & 1 ? height : width;
            assert.equal(view.getUint32(0x400, true), columns);
            assert.equal(view.getUint32(0x404, true), type & 1 ? width : height);
            if (type & 1)
            {
                assert.deepEqual(memory.subarray(first, address + stride), before);
            }
            else
            {
                assert.equal(at, address);
                assert.equal(pitch, -stride);
                assert.equal(memory[at + 47], 0xcc);
            }
            for (let y = 0; y < height; y++)
            {
                for (let x = 0; x < width; x++)
                {
                    const turn = type & 3;
                    const dest = [x, height - 1 - y, width - 1 - x, y][turn];
                    const dx = type & 4 ? columns - 1 - dest : dest;
                    const dy = [y, x, height - 1 - y, width - 1 - x][turn];
                    for (let i = 0; i < bits; i++)
                    {
                        const src = (height - 1 - y) * stride * 8 + x * bits + i;
                        const out = (at + dy * pitch) * 8 + dx * bits + i;
                        assert.equal(memory[out >> 3] >> (7 - (out & 7)) & 1,
                            before[src >> 3] >> (7 - (src & 7)) & 1, `${bits} bits, ${type}`);
                    }
                }
            }
            assert.equal(fns.GdipBitmapUnlockBits.handler([image, 0x400]), Ok);
            assert.equal(fns.GdipDisposeImage.handler([image]), Ok);
        }
    }
});

test('a turn there is no memory for leaves the picture as it was, not half turned', ()=>{
    const { guest, memory, view, fns } = machine();
    const [address, stride, height] = [0x300000, 8, 4];
    for (let i = 0; i < height * stride; i++)
    {
        memory[address + i] = i;
    }
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([7, height, stride,
        PixelFormat8bppIndexed, address, 0x300]), Ok);
    const before = memory.slice(address, address + height * stride);
    const { run } = guest;
    guest.run = /** @type {any} */ ({ ...run, place(){
        throw new NoRoom('a row', stride, 'nothing');
    } });
    assert.throws(()=>fns.GdipImageRotateFlip.handler([view.getUint32(0x300, true), 2]), NoRoom);
    assert.deepEqual(memory.slice(address, address + height * stride), before);
    guest.run = run;
});

test('RotateFlip works across bands and rows wider than 64 KiB', ()=>{
    const { guest, memory, view, fns } = machine();
    const address = 0x300000;
    const width = 65539;
    const stride = width + 1;
    const height = 3;
    for (let i = 0; i < height * stride; i++)
    {
        memory[address + i] = i % 251;
    }
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([width, height, stride,
        PixelFormat8bppIndexed, address, 0x300]), Ok);
    const image = view.getUint32(0x300, true);
    assert.equal(fns.GdipImageRotateFlip.handler([image, 2]), Ok);
    for (let y = 0; y < height; y++)
    {
        assert.equal(memory[address + y * stride + width], (y * stride + width) % 251);
        for (let x = 0; x < width; x++)
        {
            assert.equal(memory[address + y * stride + x],
                ((height - 1 - y) * stride + width - 1 - x) % 251);
        }
    }
    const put = guest.setBytes;
    let published = 0;
    guest.setBytes = (at, data)=>{
        assert.ok(liesIn(data, guest.run?.memory));
        assert.ok(data.length <= 65536 && data.length % 4 === 0);
        published += data.length;
        put(at, data);
    };
    assert.equal(fns.GdipImageRotateFlip.handler([image, 3]), Ok);
    guest.setBytes = put;
    assert.equal(published, width * 4);
    assert.equal(fns.GdipBitmapLockBits.handler([image, 0, 1, PixelFormat8bppIndexed, 0x400]), Ok);
    const at = view.getUint32(0x410, true);
    for (let y = 0; y < width; y++)
    {
        for (let x = 0; x < height; x++)
        {
            assert.equal(memory[at + y * 4 + x], ((height - 1 - x) * stride + y) % 251);
        }
        assert.equal(memory[at + y * 4 + 3], 0);
    }
    assert.equal(fns.GdipBitmapUnlockBits.handler([image, 0x400]), Ok);
    assert.equal(fns.GdipDisposeImage.handler([image]), Ok);
});

test('RotateFlip reads overlapping rows before publishing the result in row order', ()=>{
    const { memory, view, fns, freed } = machine();
    for (let i = 0; i < 10; i++)
    {
        memory[0x800 + i] = i;
    }
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([6, 2, 4, PixelFormat8bppIndexed,
        0x800, 0x300]), Ok);
    const image = view.getUint32(0x300, true);
    assert.equal(fns.GdipImageRotateFlip.handler([image, 2]), Ok);
    assert.deepEqual([...memory.subarray(0x800, 0x80a)], [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
    assert.equal(fns.GdipImageRotateFlip.handler([image, 6]), Ok);
    assert.deepEqual([...memory.subarray(0x800, 0x80a)], [5, 4, 3, 2, 9, 8, 7, 6, 5, 4]);
    assert.equal(fns.GdipDisposeImage.handler([image]), Ok);
    assert.deepEqual(freed, [0x10000, 0x10010]);
});

test('RotateFlip releases an unpublished destination on a failed source read', ()=>{
    const { view, fns, freed } = machine();
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([2, 2, 8, PixelFormat32bppARGB,
        0x900000, 0x300]), Ok);
    const image = view.getUint32(0x300, true);
    assert.throws(()=>fns.GdipImageRotateFlip.handler([image, 1]));
    assert.equal(fns.GdipDisposeImage.handler([image]), Ok);
    assert.deepEqual(freed, [0x10000]);
});

test('PNG borrows just one row at a time', ()=>{
    const width = 21845;
    const row = new Uint8Array(width * 3);
    const png = encodedFile(pngEncoding({ width, height: 2, bpp: 24, alpha: false, palette: [],
        rows: y=>{
            for (let x = 0; x < width; x++)
            {
                row[x * 3] = y + 1;
                row[x * 3 + 1] = 2;
                row[x * 3 + 2] = x;
            }
            return row;
        } }, testRun));
    const data = unfiltered(inflateSync(pngParts(png).IDAT), width * 3, 3);
    for (let y = 0; y < 2; y++)
    {
        const at = y * 65535;
        assert.deepEqual([...data.subarray(at, at + 3)], [0, 2, y + 1]);
        assert.deepEqual([...data.subarray(at + 65532, at + 65535)], [84, 2, y + 1]);
    }
});

test('indexed PNG preserves transparency', ()=>{
    const row = new Uint8Array(65534);
    row[65533] = 1;
    const png = encodedFile(pngEncoding({ width: row.length, height: 1, bpp: 8, rows: [row],
        palette: [0xff123456, 0x00887766], alpha: false }, testRun));
    const chunks = pngParts(png);
    assert.deepEqual([...chunks.PLTE], [18, 52, 86, 136, 119, 102]);
    assert.deepEqual([...chunks.tRNS], [255, 0]);
    assert.equal(inflateSync(chunks.IDAT)[65534], 1);
});

test('GDI+ saves a negative-stride PARGB image to BMP and PNG without retaining the rows', ()=>{
    /** @type {Uint8Array[]} */
    const files = [];
    const { memory, view, fns } = machine(4, {
        writeFile: (/** @type {string} */ path, /** @type {Uint8Array} */ bytes)=>{
            files.push(bytes);
            return true;
        },
    });
    memory.set([0, 0, 255, 255, 128, 0, 0, 128], 0x1000);
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([1, 2, -4, 0xe200b, 0x1004, 0x200]), Ok);
    const bitmap = view.getUint32(0x200, true);
    for (const codec of encoders())
    {
        memory.set(/** @type {Uint8Array} */ (parseGuid(codec.clsid)), 0x300);
        assert.equal(fns.GdipSaveImageToFile.handler([bitmap, 0x400, 0x300, 0]), Ok);
    }
    assert.deepEqual([...files[0].subarray(54)], [0, 0, 255, 255, 255, 0, 0, 128]);
    const png = encoders().findIndex(({ mime })=>mime === 'image/png');
    assert.deepEqual([...unfiltered(inflateSync(pngParts(files[png]).IDAT), 4, 4)],
        [0, 0, 255, 128, 255, 0, 0, 255]);
});

test('a JPEG is saved at the quality the encoder\'s parameters say, 75 without', ()=>{
    /** @type {Uint8Array[]} */
    const files = [];
    for (const pointerSize of /** @type {const} */ ([4, 8]))
    {
        const { memory, guest, fns } = machine(pointerSize, {
            writeFile: (/** @type {string} */ path, /** @type {Uint8Array} */ bytes)=>{
                files.push(bytes);
                return true;
            },
        });
        for (let i = 0; i < 16 * 16; i++)
        {
            guest.set32(0x1000 + i * 4, 0xff000000 | (i * 2654435761 >>> 8));
        }
        assert.equal(fns.GdipCreateBitmapFromScan0.handler([16, 16, 64, 0x26200a, 0x1000, 0x200]),
            Ok);
        const jpeg = /** @type {import('./codecs.js').Codec} */ (
            encoders().find(({ mime })=>mime === 'image/jpeg'));
        memory.set(/** @type {Uint8Array} */ (parseGuid(jpeg.clsid)), 0x300);
        // EncoderParameters: how many, and one: EncoderQuality, one value, a long, where it is.
        const first = 0x500 + pointerSize;
        guest.set32(0x500, 1);
        guest.setGuid(first, '{1D5BE4B5-FA4A-452D-9CDB-5DB35105E7EB}');
        guest.set32(first + 16, 1);
        guest.set32(first + 20, 4);
        guest.setPtr(first + 24, 0x600);
        for (const quality of [100, 75, 10])
        {
            guest.set32(0x600, quality);
            assert.equal(fns.GdipSaveImageToFile.handler([guest.ptr(0x200), 0x400, 0x300, 0x500]),
                Ok);
        }
        assert.equal(fns.GdipSaveImageToFile.handler([guest.ptr(0x200), 0x400, 0x300, 0]), Ok);
        const [best, usual, worst, unsaid] = files.splice(0);
        assert.deepEqual([...unsaid], [...usual]);
        assert.ok(best.length > usual.length && usual.length > worst.length);
        const { width, height, components } = decodeJpeg(unsaid);
        assert.deepEqual([width, height, components], [16, 16, 3]);
    }
});

test('a picture is saved as a GIF by GDI+\'s own palette, and as a TIFF as it is', ()=>{
    /** @type {Map<string, Uint8Array>} */
    const files = new Map();
    let name = '';
    const { memory, guest, fns } = machine(8, {
        writeFile: (/** @type {string} */ path, /** @type {Uint8Array} */ bytes)=>{
            files.set(name, bytes);
            return true;
        },
    });
    // Red, white and one between two of the palette's steps of 51.
    const colours = [0xffff0000, 0xffffffff, 0xff9a3505];
    colours.forEach((colour, i)=>guest.set32(0x1000 + i * 4, colour));
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([3, 1, 12, 0x26200a, 0x1000, 0x200]), Ok);
    for (const codec of encoders())
    {
        ({ name } = codec);
        memory.set(/** @type {Uint8Array} */ (parseGuid(codec.clsid)), 0x300);
        assert.equal(fns.GdipSaveImageToFile.handler([guest.ptr(0x200), 0x400, 0x300, 0]), Ok);
    }
    assert.deepEqual([...files.keys()], ['Bmp', 'Jpeg', 'Gif', 'Tiff', 'Png']);
    const [frame] = decodeGifIndexed(/** @type {Uint8Array} */ (files.get('Gif'))).frames;
    assert.deepEqual([...frame.indices].map(i=>[...frame.table.subarray(3 * i, 3 * i + 3)]),
        [[255, 0, 0], [255, 255, 255], [153, 51, 0]]);
    assert.deepEqual([...decodeTiff(/** @type {Uint8Array} */ (files.get('Tiff'))).rgba],
        [255, 0, 0, 255, 255, 255, 255, 255, 0x9a, 0x35, 5, 255]);
});

test('codec lists validate the size before writing names, signatures or masks', ()=>{
    const { memory, view, fns } = machine();
    for (const pair of [
        [fns.GdipGetImageEncodersSize, fns.GdipGetImageEncoders],
        [fns.GdipGetImageDecodersSize, fns.GdipGetImageDecoders],
    ])
    {
        const [size, list] = pair;
        assert.equal(size.handler([0x200, 0x204]), Ok);
        const count = view.getUint32(0x200, true);
        const bytes = view.getUint32(0x204, true);
        const out = 0x800;
        memory.fill(0xcc, out, out + bytes + 1);
        assert.equal(list.handler([count, bytes - 1, out]), 1);
        assert.ok(memory.subarray(out, out + bytes).every(byte=>byte === 0xcc));
        assert.equal(list.handler([count, bytes, out]), Ok);
        assert.equal(memory[out + bytes], 0xcc);
        assert.equal(view.getUint32(out + 36, true), 0);
        assert.equal(view.getUint32(out + 32, true), out + 76 * count);
        const patterns = view.getUint32(out + 68, true);
        const masks = view.getUint32(out + 72, true);
        assert.deepEqual([...memory.subarray(patterns, patterns + 2)], [66, 77]);
        assert.deepEqual([...memory.subarray(masks, masks + 2)], [255, 255]);
    }
});

test('selecting a lazy frame expands it once per selection', ()=>{
    const memory = new Uint8Array(0x10000);
    const guest = guestOver(memory);
    const images = createImageFunctions(createKit({ guest }), {
        allocate: ()=>0x1000, free: ()=>{},
    });
    const handle = images.create(3, 63, PixelFormat32bppARGB);
    const bitmap = images.get(handle);
    const pixels = new Uint8Array(3 * 63 * 4);
    const format = FORMATS.find(f=>f.name === '32bppBGRA');
    const rgba = FORMATS.find(f=>f.name === '32bppRGBA');
    assert.ok(bitmap && format && rgba);
    let reads = 0;
    bitmap.decoded = { active: 0, dimension: '', frames: [{
        width: 3, height: 63, format, palette: null, dpiX: 96, dpiY: 96,
        get pixels(){
            reads++;
            pixels.fill(reads);
            return pixels;
        },
    }] };
    for (let pass = 1; pass <= 2; pass++)
    {
        assert.equal(images.functions.GdipImageSelectActiveFrame.handler([handle, 0, 0]), Ok);
        assert.equal(reads, pass);
        assert.ok(guest.view(bitmap.scan0, pixels.length).every(byte=>byte === pass));
    }
    bitmap.decoded.frames[0].format = rgba;
    assert.equal(images.functions.GdipImageSelectActiveFrame.handler([handle, 0, 0]), Ok);
    assert.equal(reads, 3);
    assert.ok(guest.view(bitmap.scan0, pixels.length).every(byte=>byte === 3));
});

test('a same-format user lock keeps low colour bits and exact palette indices', ()=>{
    const { memory, view, fns } = machine();
    for (const [format, bytes] of /** @type {Array<[number, number[]]>} */ ([
        [0x10300c, [3, 5, 7, 9, 11, 13]], [PixelFormat8bppIndexed, [27]],
    ]))
    {
        const input = 0x800;
        const output = 0x900;
        memory.set(bytes, input);
        memory.fill(0xcc, output, output + 8);
        assert.equal(fns.GdipCreateBitmapFromScan0.handler([1, 1, 8, format, input, 0x300]), Ok);
        const bitmap = view.getUint32(0x300, true);
        view.setInt32(0x408, 8, true);
        view.setUint32(0x410, output, true);
        assert.equal(fns.GdipBitmapLockBits.handler([bitmap, 0, 7, format, 0x400]), Ok);
        assert.deepEqual([...memory.subarray(output, output + bytes.length)], bytes);
        assert.equal(memory[output + bytes.length], 0xcc);
        memory[output] = 29;
        assert.equal(fns.GdipBitmapUnlockBits.handler([bitmap, 0x400]), Ok);
        assert.deepEqual([...memory.subarray(input, input + bytes.length)],
            [29, ...bytes.slice(1)]);
    }
});

test('a four-bit lock shifts only the requested pixels in both directions', ()=>{
    const { memory, view, fns } = machine();
    const format = 0x30402;
    memory.set([0x12, 0x34, 0x56, 0xcc, 0x78, 0x9a, 0xbc, 0xdd], 0x800);
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([6, 2, -4, format, 0x804, 0x300]), Ok);
    const bitmap = view.getUint32(0x300, true);
    [1, 0, 4, 2].forEach((value, i)=>view.setInt32(0x500 + i * 4, value, true));
    assert.equal(fns.GdipBitmapLockBits.handler([bitmap, 0x500, 3, format, 0x400]), Ok);
    const at = view.getUint32(0x410, true);
    assert.deepEqual([...memory.subarray(at, at + 6)], [0x89, 0xab, 0, 0, 0x23, 0x45]);
    memory.set([0x32, 0x10], at);
    memory.set([0x67, 0x89], at + 4);
    assert.equal(fns.GdipBitmapUnlockBits.handler([bitmap, 0x400]), Ok);
    assert.deepEqual([...memory.subarray(0x800, 0x808)],
        [0x16, 0x78, 0x96, 0xcc, 0x73, 0x21, 0x0c, 0xdd]);
});

test('an overlapping user lock keeps unread scanlines intact even in reverse order', ()=>{
    const { memory, view, fns, freed } = machine();
    const format = PixelFormat32bppARGB;
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([1, 3, 4, format, 0x800, 0x300]), Ok);
    const bitmap = view.getUint32(0x300, true);
    for (const stride of [4, -4])
    {
        memory.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 0x800);
        view.setInt32(0x408, stride, true);
        const output = stride === 4 ? 0x804 : 0x808;
        view.setUint32(0x410, output, true);
        assert.equal(fns.GdipBitmapLockBits.handler([bitmap, 0, 7, format, 0x400]), Ok);
        for (let row = 0; row < 3; row++)
        {
            assert.equal(memory[output + row * stride], row * 4 + 1);
        }
        assert.equal(fns.GdipBitmapUnlockBits.handler([bitmap, 0x400]), Ok);
        assert.deepEqual([...memory.subarray(0x800, 0x80c)],
            [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    }
    assert.equal(freed.length, 2, 'only opposing strides need a temporary block');
});

test('cloning and locking a narrow crop reads only its pixels, even on a wide bitmap', ()=>{
    const memory = new Uint8Array(0x10000);
    const guest = guestOver(memory);
    const { view } = guest;
    const start = 0x200;
    const stride = 12000;
    /** The bitmap's bytes read, by place. @type {Set<number>} */
    const read = new Set();
    guest.view = ()=>assert.fail('no joined crop');
    guest.contiguous = ()=>assert.fail('no view of a short row');
    for (const [name, size] of /** @type {const} */ ([['u8', 1], ['u16', 2], ['u32', 4]]))
    {
        const real = guest[name];
        guest[name] = address=>{
            for (let at = address; at < address + size; at++)
            {
                at >= start && at < start + stride * 3 && read.add(at - start);
            }
            return real(address);
        };
    }
    const { snapshot } = guest;
    guest.snapshot = (address, length, ...rest)=>{
        for (let at = address; at < address + length; at++)
        {
            at >= start && at < start + stride * 3 && read.add(at - start);
        }
        return snapshot(address, length, ...rest);
    };
    const fns = createGdiplusFunctions({ guest, allocate: ()=>0xb000, free: ()=>{} });
    for (let y = 0; y < 3; y++)
    {
        memory.set([1, 2, 3, 4, 5, y], start + y * stride + 300);
    }
    assert.equal(fns.GdipCreateBitmapFromScan0.handler(
        [4000, 3, stride, PixelFormat24bppRGB, start, 0x100]), Ok);
    const bitmap = guest.ptr(0x100);
    guest.set32s(0x140, [100, 0, 2, 3]);
    guest.set32(0x188, -8);
    guest.setPtr(0x190, 0xa010);
    assert.equal(fns.GdipBitmapLockBits.handler(
        [bitmap, 0x140, 5, PixelFormat32bppARGB, 0x180]), Ok);
    assert.equal(fns.GdipBitmapUnlockBits.handler([bitmap, 0x180]), Ok);
    assert.equal(fns.GdipCloneBitmapAreaI.handler(
        [100, 0, 2, 3, PixelFormat32bppARGB, bitmap, 0x110]), Ok);
    assert.deepEqual([...read].sort((a, b)=>a - b),
        [0, 1, 2].flatMap(y=>[0, 1, 2, 3, 4, 5].map(x=>y * stride + 300 + x)));
    for (let y = 0; y < 3; y++)
    {
        const expected = [1, 2, 3, 255, 4, 5, y, 255];
        assert.deepEqual([...view(0xa010 - 8 * y, 8)], expected);
        assert.deepEqual([...view(0xb000 + 8 * y, 8)], expected);
    }
});

test('a clone in the same format keeps whole bytes of a row, the bits past its width too', ()=>{
    // Wine's gdiplus image.c, test_CloneBitmapAreaSameFormat: rows of 0xaa, widths 1 to 16.
    for (const width of /** @type {const} */ ([4, 8]))
    {
        const { guest, memory, fns } = machine(width);
        for (const [format, bits] of [[0x30101, 1], [0x30402, 4]])
        {
            for (let pixels = 1; pixels <= 16; pixels++)
            {
                const bytes = Math.ceil(pixels * bits / 8);
                const stride = 12;
                memory.fill(0xaa, 0x1000, 0x1000 + stride * 4);
                assert.equal(fns.GdipCreateBitmapFromScan0.handler(
                    [pixels, 4, stride, format, 0x1000, 0x100]), Ok);
                assert.equal(fns.GdipCloneBitmapAreaI.handler(
                    [0, 0, pixels, 4, format, guest.ptr(0x100), 0x110]), Ok);
                assert.equal(fns.GdipBitmapLockBits.handler(
                    [guest.ptr(0x110), 0, 1, format, 0x180]), Ok);
                const pitch = guest.i32(0x188);
                for (let y = 0; y < 4; y++)
                {
                    const row = guest.ptr(0x190) + y * pitch;
                    assert.deepEqual([...memory.subarray(row, row + bytes)],
                        new Array(bytes).fill(0xaa), `${bits} bits, width ${pixels}, row ${y}`);
                }
            }
        }
    }
});

test('overlapping packed locks carry a shared bit across bounded writes in either direction', ()=>{
    const { guest, memory, fns } = machine();
    const indexed = 0x30101;
    const stride = MADE_BYTES + 8;
    const scan = 0x100000;
    const put = guest.setBytes;
    const set = guest.set8;
    let writes = 0;
    guest.setBytes = (at, data)=>{
        assert.ok(at < scan - 1, 'no staged byte range for packed pixels');
        put(at, data);
    };
    guest.set8 = (at, value)=>{
        if (at >= scan - 1)
        {
            writes++;
        }
        set(at, value);
    };
    assert.equal(fns.GdipCreateBitmapFromScan0.handler(
        [stride * 8, 1, stride, indexed, scan, 0x300]), Ok);
    const bitmap = guest.ptr(0x300);
    for (const width of [MADE_BYTES * 8 - 1, MADE_BYTES * 8 + 7, MADE_BYTES * 8 + 8])
    {
        guest.set32s(0x200, [1, 0, width, 1]);
        for (const displacement of [-1, 0, 1])
        {
            for (const write of [false, true])
            {
                const buffer = scan + displacement;
                for (let i = -1; i <= stride; i++)
                {
                    memory[scan + i] = i * 31 + 17;
                }
                const source = write ? buffer : scan;
                const target = write ? scan : buffer;
                const shift = write ? 0 : 1;
                const skip = write ? 1 : 0;
                const expected = memory.slice(target, target + stride);
                for (let i = 0; i < width; i++)
                {
                    const value = memory[source + ((i + shift) >> 3)] >> (7 - ((i + shift) & 7));
                    const mask = 0x80 >> ((i + skip) & 7);
                    const at = (i + skip) >> 3;
                    expected[at] = (expected[at] & ~mask) | (value & 1 ? mask : 0);
                }
                guest.set32(0x408, stride);
                guest.setPtr(0x410, buffer);
                writes = 0;
                assert.equal(fns.GdipBitmapLockBits.handler(
                    [bitmap, 0x200, write ? 6 : 5, indexed, 0x400]), Ok);
                assert.equal(fns.GdipBitmapUnlockBits.handler([bitmap, 0x400]), Ok);
                assert.equal(writes, Math.ceil((skip + width) / 8),
                    'one direct store per output byte');
                assert.deepEqual(memory.subarray(target, target + stride), expected);
            }
        }
    }
});

test('overlapping locks with unequal row pitches work without space for staging', ()=>{
    const { memory, view, fns } = machine(4, { allocate: ()=>0 });
    const rgb = PixelFormat24bppRGB;
    for (const sign of [-1, 1])
    {
        for (const offset of [-8, 0, 4, 12])
        {
            const from = 0x1000 + (sign < 0 ? 24 : 0);
            const to = 0x1000 + offset + (sign < 0 ? 36 : 0);
            for (let y = 0; y < 4; y++)
            {
                memory.set([y, 2, 3, 4, 5, y], from + sign * y * 8);
            }
            assert.equal(fns.GdipCreateBitmapFromScan0.handler([2, 4, sign * 8, rgb, from, 0x300]),
                Ok);
            const bitmap = view.getUint32(0x300, true);
            view.setInt32(0x408, sign * 12, true);
            view.setUint32(0x410, to, true);
            assert.equal(fns.GdipBitmapLockBits.handler(
                [bitmap, 0, 7, PixelFormat32bppARGB, 0x400]), Ok);
            for (let y = 0; y < 4; y++)
            {
                const at = to + y * sign * 12;
                assert.deepEqual([...memory.subarray(at, at + 8)], [y, 2, 3, 255, 4, 5, y, 255]);
            }
            assert.equal(fns.GdipBitmapUnlockBits.handler([bitmap, 0x400]), Ok);
            for (let y = 0; y < 4; y++)
            {
                const at = from + sign * y * 8;
                assert.deepEqual([...memory.subarray(at, at + 6)], [y, 2, 3, 4, 5, y]);
            }
        }
    }
});

test('failed staging leaves pixels and lock ownership intact for a retry', ()=>{
    let room = false;
    const { memory, view, fns, freed } = machine(4, { allocate: (/** @type {number} */ size)=>{
        assert.equal(size, 8);
        return room ? 0x1000 : 0;
    } });
    const format = PixelFormat32bppARGB;
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([1, 2, 4, format, 0x800, 0x300]), Ok);
    const bitmap = view.getUint32(0x300, true);
    const lock = ()=>fns.GdipBitmapLockBits.handler([bitmap, 0, 7, format, 0x400]);
    const unlock = ()=>fns.GdipBitmapUnlockBits.handler([bitmap, 0x400]);
    memory.set([1, 2, 3, 4, 5, 6, 7, 8], 0x800);
    view.setInt32(0x408, -4, true);
    view.setUint32(0x410, 0x804, true);
    assert.equal(lock(), 3);
    assert.deepEqual([...memory.subarray(0x800, 0x808)], [1, 2, 3, 4, 5, 6, 7, 8]);
    room = true;
    assert.equal(lock(), Ok);
    room = false;
    assert.equal(unlock(), 3);
    assert.equal(lock(), WrongState);
    room = true;
    assert.equal(unlock(), Ok);
    assert.deepEqual(freed, [0x1000, 0x1000]);
    assert.deepEqual([...memory.subarray(0x800, 0x808)], [1, 2, 3, 4, 5, 6, 7, 8]);
});

test('one-bit locks preserve every neighbouring bit, including both ends in one byte', ()=>{
    const { view, fns } = machine();
    const format = 0x30101;
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([24, 1, 4, format, 0x800, 0x300]), Ok);
    const bitmap = view.getUint32(0x300, true);
    for (let x = 0; x < 8; x++)
    {
        for (let width = 1; width <= 17; width++)
        {
            const original = 0x93685a;
            const mask = ((1 << width) - 1) << (24 - x - width);
            view.setUint32(0x800, (original << 8) | 0xdd);
            view.setUint32(0x900, 0);
            [x, 0, width, 1].forEach((value, i)=>view.setInt32(0x500 + i * 4, value, true));
            view.setInt32(0x408, 4, true);
            view.setUint32(0x410, 0x900, true);
            assert.equal(fns.GdipBitmapLockBits.handler([bitmap, 0x500, 7, format, 0x400]), Ok);
            assert.equal(view.getUint32(0x900), (original & mask) << (8 + x) >>> 0);
            view.setUint32(0x900, ~view.getUint32(0x900));
            assert.equal(fns.GdipBitmapUnlockBits.handler([bitmap, 0x400]), Ok);
            assert.equal(view.getUint32(0x800), ((original ^ mask) << 8 | 0xdd) >>> 0);
        }
    }
});

test('format conversion chooses indices in the destination palette even at equal depth', ()=>{
    const { memory, view, fns } = machine();
    const indexed = PixelFormat8bppIndexed;
    const red = 0xffaa0000;
    const blue = 0xff0000aa;
    view.setUint32(0x800, red, true);
    view.setUint32(0x804, blue, true);
    assert.equal(fns.GdipCreateBitmapFromScan0.handler(
        [2, 1, 8, PixelFormat32bppARGB, 0x800, 0x300]), Ok);
    const bitmap = view.getUint32(0x300, true);
    view.setUint32(0x504, 2, true);
    for (const first of [1, 0])
    {
        view.setUint32(0x508, first ? blue : red, true);
        view.setUint32(0x50c, first ? red : blue, true);
        assert.equal(fns.GdipBitmapConvertFormat.handler([bitmap, indexed, 0, 0, 0x500, 0]), Ok);
        assert.equal(fns.GdipBitmapLockBits.handler([bitmap, 0, 1, indexed, 0x400]), Ok);
        const at = view.getUint32(0x410, true);
        assert.deepEqual([memory[at], memory[at + 1]], [first, 1 - first]);
        assert.equal(fns.GdipBitmapUnlockBits.handler([bitmap, 0x400]), Ok);
    }
    assert.equal(fns.GdipCloneImage.handler([bitmap, 0x304]), Ok);
    const clone = view.getUint32(0x304, true);
    view.setUint32(0x508, blue, true);
    assert.equal(fns.GdipSetImagePalette.handler([bitmap, 0x500]), Ok);
    view.setUint32(0x508, 0, true);
    assert.equal(fns.GdipBitmapGetPixel.handler([clone, 0, 0, 0x600]), Ok);
    assert.equal(view.getUint32(0x600, true), red);
    assert.equal(fns.GdipBitmapGetPixel.handler([bitmap, 0, 0, 0x600]), Ok);
    assert.equal(view.getUint32(0x600, true), blue);
});

test('failed format conversion leaves the original palette and external pixels intact', ()=>{
    const { view, fns, freed } = machine(4, { allocate: ()=>0 });
    const format = PixelFormat8bppIndexed;
    assert.equal(fns.GdipCreateBitmapFromScan0.handler([1, 1, 4, format, 0x800, 0x300]), Ok);
    const bitmap = view.getUint32(0x300, true);
    view.setUint32(0x504, 1, true);
    view.setUint32(0x508, 0xff123456, true);
    assert.equal(fns.GdipSetImagePalette.handler([bitmap, 0x500]), Ok);
    view.setUint32(0x508, 0xff987654, true);
    assert.equal(fns.GdipBitmapConvertFormat.handler([bitmap, format, 0, 0, 0x500, 0]), 3);
    assert.equal(fns.GdipBitmapGetPixel.handler([bitmap, 0, 0, 0x600]), Ok);
    assert.equal(view.getUint32(0x600, true), 0xff123456);
    assert.equal(fns.GdipBitmapLockBits.handler([bitmap, 0, 1, format, 0x400]), Ok);
    assert.equal(view.getUint32(0x410, true), 0x800);
    assert.equal(fns.GdipBitmapUnlockBits.handler([bitmap, 0x400]), Ok);
    assert.deepEqual(freed, []);
});

test('indexed DIB imports its own RGB table and matching palettes retain duplicate codes', ()=>{
    const { memory, view, fns } = machine();
    view.setUint32(0x500, 40, true);
    view.setUint32(0x504, 1, true);
    view.setUint32(0x508, 1, true);
    view.setUint16(0x50c, 1, true);
    view.setUint16(0x50e, 8, true);
    view.setUint32(0x520, 2, true);
    view.setUint32(0x528, 0x123456, true);
    view.setUint32(0x52c, 0x123456, true);
    memory[0x800] = 1;
    assert.equal(fns.GdipCreateBitmapFromGdiDib.handler([0x500, 0x800, 0x300]), Ok);
    const bitmap = view.getUint32(0x300, true);
    memory.fill(0, 0x500, 0x530);
    assert.equal(fns.GdipGetImagePalette.handler([bitmap, 0x500, 16]), Ok);
    assert.equal(view.getUint32(0x50c, true), 0xff123456);
    const format = PixelFormat8bppIndexed;
    assert.equal(fns.GdipBitmapConvertFormat.handler([bitmap, format, 0, 0, 0x500, 0]), Ok);
    assert.equal(fns.GdipBitmapLockBits.handler([bitmap, 0, 1, format, 0x400]), Ok);
    assert.equal(memory[view.getUint32(0x410, true)], 1);
    assert.equal(fns.GdipBitmapUnlockBits.handler([bitmap, 0x400]), Ok);
});

test('sampling matches WIC scanlines across format, row and conversion boundaries', ()=>{
    const memory = new Uint8Array(0x10000);
    const guest = guestOver(memory);
    const images = createImageFunctions(createKit({ guest }), {
        allocate: ()=>0x1000, free: ()=>{},
    });
    for (const format of [0x30101, 0x30402, 0x30803, 0x101004, 0x21005, 0x21006, 0x61007,
        0x21808, 0x22009, 0x26200a, 0xe200b, 0x10300c, 0x34400d, 0x1a400e, 0x200f])
    {
        const image = images.get(images.create(140, 4, format));
        assert.ok(image);
        for (let i = 0; i < image.stride * image.height; i++)
        {
            memory[image.scan0 + i] = (i * 131 + (i >>> 4)) & 255;
        }
        const rect = /** @type {const} */ ([3, 1, 135, 3]);
        const reference = images.readBgra(image, ...rect);
        const view = new DataView(reference.buffer, reference.byteOffset);
        const sample = images.sampler(image, undefined, ...rect);
        const overlap = images.sampler(image, image, ...rect);
        for (let i = 0; i < 405; i++)
        {
            const n = (i * 137) % 405;
            const x = 3 + n % 135;
            const y = 1 + Math.floor(n / 135);
            const argb = view.getUint32(n * 4, true);
            assert.equal(sample(x, y), argb, format.toString(16));
            assert.equal(overlap(x, y), argb, format.toString(16));
        }
    }
});

test('animated GIF properties preserve delays, zero defaults and the loop count', async()=>{
    const frame = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 1, 0];
    const gif = Uint8Array.of(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0x80, 0, 0,
        0, 0, 0, 255, 255, 255, 0x21, 0xff, 11,
        ...new TextEncoder().encode('NETSCAPE2.0'), 3, 1, 7, 0, 0,
        0x21, 0xf9, 4, 0, 5, 1, 0, 0, ...frame, ...frame, 0x3b);
    const path = 'C:\\timed.gif';
    const { guest, view, fns, said } = machine(4, {}, { [path]: gif });
    const run = await trackedRun();
    guest.run = run;
    for (let i = 0; i < path.length; i++)
    {
        view.setUint16(0x100 + i * 2, path.charCodeAt(i), true);
    }
    const place = run.place;
    run.place = size=>{
        if (run.count())
        {
            throw new NoRoom('frame', size, 'after');
        }
        return place(size);
    };
    assert.equal(await fns.GdipLoadImageFromFile.handler([0x100, 0x300]), 3);
    assert.equal(view.getUint32(0x300, true), 0);
    assert.deepEqual(said, ['GDI+']);
    assert.equal(run.count(), 0, 'also returned the first frame');
    run.place = place;
    assert.equal(await fns.GdipLoadImageFromFile.handler([0x100, 0x300]), Ok);
    const image = view.getUint32(0x300, true);
    assert.equal(fns.GdipGetPropertyItem.handler([image, 0x5100, 24, 0x500]), Ok);
    assert.equal(view.getUint32(0x510, true), 261);
    assert.equal(view.getUint32(0x514, true), 0);
    assert.equal(fns.GdipGetPropertyItem.handler([image, 0x5101, 18, 0x500]), Ok);
    assert.equal(view.getUint16(0x510, true), 7);
    assert.equal(run.count(), 2);
    assert.equal(fns.GdipCloneImage.handler([image, 0x304]), Ok);
    const clone = view.getUint32(0x304, true);
    assert.equal(fns.GdipDisposeImage.handler([image]), Ok);
    assert.equal(run.count(), 2);
    assert.equal(fns.GdipDisposeImage.handler([clone]), Ok);
    assert.equal(run.count(), 0);
    const process = processBytes(run);
    guest.run = process;
    assert.equal(await fns.GdipLoadImageFromFile.handler([0x100, 0x300]), Ok);
    const abandoned = view.getUint32(0x300, true);
    assert.equal(fns.GdipCloneImage.handler([abandoned, 0x304]), Ok);
    assert.equal(run.count(), 2);
    process.scope.close();
    assert.equal(run.count(), 0, 'exit returns live frames even with outstanding clones');
    assert.equal(fns.GdipDisposeImage.handler([abandoned]), Ok);
    assert.equal(fns.GdipDisposeImage.handler([view.getUint32(0x304, true)]), Ok);
    run.close();
});

test('thumbnail output crosses a band inside a row without expanding a wide source', ()=>{
    const memory = new Uint8Array(0x100000);
    const guest = guestOver(memory);
    const start = 0x50000;
    const stride = 90000;
    const width = 16385;
    memory.fill(0x44, start, start + stride);
    memory.fill(0x99, start + stride, start + 2 * stride);
    const { view, setBytes } = guest;
    guest.view = (address, length)=>{
        if (address >= start)
        {
            assert.ok(length <= 256, 'bounded source');
        }
        return view(address, length);
    };
    guest.setBytes = (address, data)=>{
        assert.ok(data.length <= 65536, 'bounded output');
        assert.ok(liesIn(data, guest.run?.memory));
        setBytes(address, data);
    };
    const fns = createGdiplusFunctions({ guest, allocate: ()=>0x10000, free: ()=>{} });
    assert.equal(fns.GdipCreateBitmapFromScan0.handler(
        [30000, 2, stride, PixelFormat24bppRGB, start, 0x300]), Ok);
    const bitmap = guest.ptr(0x300);
    assert.equal(fns.GdipGetImageThumbnail.handler([bitmap, width, 2, 0x304, 0, 0]), Ok);
    assert.equal(guest.u32(0x10000 + (width - 1) * 4), 0xff444444);
    assert.equal(guest.u32(0x10000 + width * 4), 0xff999999);
    assert.equal(guest.u32(0x10000 + (width * 2 - 1) * 4), 0xff999999);
});

test('thumbnail premultiplication agrees with WIC for every channel and alpha byte', ()=>{
    const { memory, view, fns } = machine();
    const start = 0x100000;
    for (let i = 0; i < 65536; i++)
    {
        view.setUint32(start + 4 * i, (i >>> 8) * 0x1000000 + (i & 255) * 0x10101, true);
    }
    assert.equal(fns.GdipCreateBitmapFromScan0.handler(
        [256, 256, 1024, PixelFormat32bppARGB, start, 0x300]), Ok);
    const bitmap = view.getUint32(0x300, true);
    assert.equal(fns.GdipGetImageThumbnail.handler([bitmap, 256, 256, 0x304, 0, 0]), Ok);
    const thumb = view.getUint32(0x304, true);
    assert.equal(fns.GdipBitmapLockBits.handler([thumb, 0, 1, 0xe200b, 0x400]), Ok);
    const at = view.getUint32(0x410, true);
    assert.equal(fns.GdipBitmapLockBits.handler([bitmap, 0, 1, 0xe200b, 0x440]), Ok);
    const expected = view.getUint32(0x450, true);
    assert.deepEqual(memory.subarray(at, at + 262144),
        memory.subarray(expected, expected + 262144));
    assert.equal(fns.GdipBitmapUnlockBits.handler([bitmap, 0x440]), Ok);
    assert.equal(fns.GdipBitmapUnlockBits.handler([thumb, 0x400]), Ok);
});

test('GDI+ releases each icon expansion on success and refuses a failed selection intact',
    async()=>{
        const { file } = compactIcon();
        const path = 'icon.ico';
        const { guest, view, fns, freed } = machine(4, {}, { [path]: file });
        const run = await trackedRun();
        guest.run = run;
        guest.writeWide(0x100, path);
        const place = run.place;
        const failExpansion = ()=>{
            run.place = size=>{
                if (size === 32 * 32 * 4)
                {
                    throw new NoRoom('pixels', size, 'after');
                }
                return place(size);
            };
        };
        failExpansion();
        assert.equal(await fns.GdipLoadImageFromFile.handler([0x100, 0x300]), 3);
        assert.equal(view.getUint32(0x300, true), 0);
        assert.equal(freed.length, 1, 'temporary guest bitmap');
        assert.equal(run.count(), 0, 'encoded source');
        run.place = place;
        assert.equal(await fns.GdipLoadImageFromFile.handler([0x100, 0x300]), Ok);
        const image = guest.ptr(0x300);
        assert.equal(run.count(), 1);
        assert.equal(fns.GdipCloneImage.handler([image, 0x304]), Ok);
        assert.equal(fns.GdipDisposeImage.handler([image]), Ok);
        const clone = guest.ptr(0x304);
        assert.equal(fns.GdipBitmapSetPixel.handler([clone, 0, 0, 0xff123456]), Ok);
        failExpansion();
        assert.equal(fns.GdipImageSelectActiveFrame.handler([clone, 0, 1]), 3);
        assert.equal(fns.GdipBitmapGetPixel.handler([clone, 0, 0, 0x308]), Ok);
        assert.equal(guest.u32(0x308), 0xff123456);
        assert.equal(run.count(), 1);
        run.place = place;
        assert.equal(fns.GdipImageSelectActiveFrame.handler([clone, 0, 1]), Ok);
        assert.equal(fns.GdipBitmapGetPixel.handler([clone, 0, 0, 0x308]), Ok);
        assert.equal(guest.u32(0x308), 0xff000000);
        assert.equal(run.count(), 1);
        assert.equal(fns.GdipDisposeImage.handler([clone]), Ok);
        run.close();
    });
