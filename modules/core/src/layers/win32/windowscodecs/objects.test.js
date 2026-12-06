/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createComRegistry } from '../ole32/objects.js';
import { parseGuid } from '../../../system/guid.js';
import { crc32 } from '../../../system/hash.js';
import { createWindowscodecs } from './functions.js';
import { GUID, INTERFACES } from './layout.js';
import { WINCODEC } from './frames.js';
import { guestOver, piecesVolume } from '../common/guest.fixture.js';
import { encodeBmp } from '../gdiplus/codecs.js';

const S_OK = 0;
const E_INVALIDARG = 0x80070057 | 0;

/**
 * The imaging component over a flat memory from `base`, every object of ours
 * called straight through its interface records, as the bridge would.
 *
 * @param {4 | 8} [pointerSize] @param {number} [base]
 */
function setup(pointerSize = 4, base = 0, /** @type {Record<string, any>} */ extra = {}){
    const bytes = new Uint8Array(0x800000);
    const view = new DataView(bytes.buffer);
    const guest = guestOver(bytes, pointerSize, [], 0, base);
    /** @type {Map<number, any>} */
    const records = new Map();
    /** @type {Map<any, number>} */
    const pointers = new Map();
    let nextPointer = base + 0x100000;
    let nextBlock = base + 0x1000;
    /** @type {string[]} */
    const said = [];
    const registry = createComRegistry();
    /** The heap blocks handed out and not given back, by address: their sizes. */
    const live = new Map();
    const host = {
        registry,
        vtables: {
            publish: (/** @type {any} */ object, /** @type {string} */ iid)=>{
                const record = object.interfaceFor(iid);
                if (!record)
                {
                    return 0;
                }
                if (!pointers.has(record))
                {
                    nextPointer += 0x10;
                    pointers.set(record, nextPointer);
                    records.set(nextPointer, record);
                }
                return /** @type {number} */ (pointers.get(record));
            },
        },
        objectAt: (/** @type {number} */ pointer)=>records.get(pointer)?.object ?? null,
        heap: {
            allocate: (/** @type {number} */ size)=>{
                const at = nextBlock;
                nextBlock += (size + 15) & ~15;
                live.set(at, size);
                return at;
            },
            free: (/** @type {number} */ at)=>void live.delete(at),
        },
        guest,
        callGuest: ()=>Promise.reject(new Error('no guest objects here')),
        currentThread: ()=>undefined,
        files: piecesVolume({}),
        divergence: (/** @type {string} */ api, /** @type {string} */ detail)=>
            said.push(`${api}: ${detail}`),
        ...extra,
    };
    const exports = createWindowscodecs(/** @type {any} */ (host));
    let scratch = base + 0x780000;
    /** A block of the test's own. @param {number} size */
    const block = size=>{
        const at = scratch;
        scratch += (size + 15) & ~15;
        return at;
    };
    /** @param {string} guid */
    const guidAt = guid=>{
        const at = block(16);
        guest.setGuid(at, guid);
        return at;
    };
    /**
     * A method of an object of ours by name, through the interface at `pointer`.
     *
     * @param {number} pointer @param {string} name @param {number[]} args
     */
    const call = async(pointer, name, args)=>{
        const record = records.get(pointer);
        const method = record.methods.find((/** @type {any} */ m)=>m.name === name);
        assert.ok(method, `${name} on the interface at ${pointer.toString(16)}`);
        return (await method.invoke(record.object, args)) | 0;
    };
    const u32 = (/** @type {number} */ at)=>guest.u32(at);
    const ptr = (/** @type {number} */ at)=>guest.ptr(at);
    const factory = async()=>{
        const out = block(8);
        assert.equal(await exports.WICCreateImagingFactory_Proxy.handler([0x237, out]), S_OK);
        return ptr(out);
    };
    /**
     * Makes something through the factory and answers its pointer.
     *
     * @param {number} f @param {string} name @param {number[]} args
     */
    const made = async(f, name, args = [])=>{
        const out = block(8);
        assert.equal(await call(f, name, [...args, out]), S_OK, name);
        return ptr(out);
    };
    return { bytes, view, guest, said, registry, exports, block, guidAt, call, u32, ptr, factory,
        made, live, records };
}

for (const [pointerSize, base] of /** @type {[4 | 8, number][]} */ ([[4, 0], [8, 2 ** 32]]))
{
    test(`a bitmap from memory locks, copies and refuses a second writer (${pointerSize * 8}-bit)`,
        async()=>{
            const t = setup(pointerSize, base);
            const g = t.guest;
            const f = await t.factory();
            assert.ok(f > base, 'the factory\'s pointer whole');
            const pixels = t.block(12);
            g.setBytes(pixels, Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12));
            const format = t.guidAt(GUID.PixelFormat24bppBGR);
            const out = t.block(8);
            assert.equal(await t.call(f, 'CreateBitmapFromMemory', [2, 2, format, 5, 12, pixels,
                out]), E_INVALIDARG, 'a stride short of a row');
            assert.equal(await t.call(f, 'CreateBitmapFromMemory', [2, 2, format, 6, 11, pixels,
                out]), WINCODEC.INSUFFICIENTBUFFER);
            const bitmap = await t.made(f, 'CreateBitmapFromMemory', [2, 2, format, 6, 12, pixels]);
            const copy = t.block(16);
            assert.equal(await t.call(bitmap, 'CopyPixels', [0, 6, 12, copy]), S_OK);
            assert.deepEqual([...g.snapshot(copy, 12)], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

            const lockOut = t.block(8);
            assert.equal(await t.call(bitmap, 'Lock', [0, 2, lockOut]), S_OK);
            const lock = t.ptr(lockOut);
            assert.equal(await t.call(bitmap, 'Lock', [0, 1, t.block(8)]), WINCODEC.ALREADYLOCKED);
            const stride = t.block(4);
            assert.equal(await t.call(lock, 'GetStride', [stride]), S_OK);
            assert.equal(t.u32(stride), 8, 'a row of the bitmap a whole number of dwords');
            const size = t.block(4);
            const data = t.block(8);
            assert.equal(await t.call(lock, 'GetDataPointer', [size, data]), S_OK);
            g.set8(t.ptr(data), 99);
            assert.equal(await t.call(bitmap, 'CopyPixels', [0, 6, 12, copy]), S_OK);
            assert.equal(g.u8(copy), 99, 'the lock writes into the bitmap itself');

            // IEnumUnknown's items are pointers, a pointer's width apart.
            const components = await t.made(f, 'CreateComponentEnumerator', [1, 0]);
            const items = t.block(2 * pointerSize);
            const fetched = t.block(4);
            assert.equal(await t.call(components, 'Next', [2, items, fetched]), S_OK);
            assert.equal(t.u32(fetched), 2);
            assert.ok([0, 1].every(k=>t.ptr(items + k * pointerSize) > base), 'each item whole');
        });
}

test('a converter makes grey by the weights Windows uses and checks its palette', async()=>{
    const t = setup();
    const f = await t.factory();
    const pixels = t.block(24);
    t.bytes.set([255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 0, 255, 255, 255, 0,
        255, 255, 255], pixels);
    const bitmap = await t.made(f, 'CreateBitmapFromMemory',
        [8, 1, t.guidAt(GUID.PixelFormat24bppBGR), 24, 24, pixels]);
    const converter = await t.made(f, 'CreateFormatConverter');
    const copy = t.block(8);
    assert.equal(await t.call(converter, 'CopyPixels', [0, 8, 8, copy]), WINCODEC.WRONGSTATE);
    assert.equal(await t.call(converter, 'Initialize',
        [bitmap, t.guidAt(GUID.PixelFormat8bppIndexed), 0, 0, 0, 0, 0]), E_INVALIDARG,
    'an indexed target with no palette to use');
    assert.equal(await t.call(converter, 'Initialize',
        [bitmap, t.guidAt(GUID.PixelFormat8bppGray), 0, 0, 0, 0, 0]), S_OK);
    assert.equal(await t.call(converter, 'CopyPixels', [0, 8, 8, copy]), S_OK);
    assert.deepEqual([...t.bytes.subarray(copy, copy + 8)], [76, 220, 127, 0, 247, 145, 230, 255]);

    const can = t.block(4);
    assert.equal(await t.call(converter, 'CanConvert', [t.guidAt(GUID.PixelFormat32bppBGRA),
        t.guidAt(GUID.PixelFormat64bppRGBAHalf), can]), WINCODEC.UNSUPPORTEDPIXELFORMAT);
    assert.equal(t.u32(can), 0, 'half floats are not the default converter\'s');
});

test('WICConvertBitmapSource hands the source back when it is in the format already', async()=>{
    const t = setup();
    const f = await t.factory();
    const bitmap = await t.made(f, 'CreateBitmap', [4, 4, t.guidAt(GUID.PixelFormat32bppBGRA), 0]);
    const out = t.block(4);
    assert.equal(await t.exports.WICConvertBitmapSource.handler(
        [t.guidAt(GUID.PixelFormat32bppBGRA), bitmap, out]), S_OK);
    assert.equal(t.u32(out), bitmap);
    assert.equal(await t.exports.WICConvertBitmapSource.handler(
        [t.guidAt(GUID.VendorMicrosoft), bitmap, out]), WINCODEC.COMPONENTNOTFOUND);
});

test('a memory stream seeks, reads and refuses what does not fit as Windows does', async()=>{
    const t = setup();
    const f = await t.factory();
    const stream = await t.made(f, 'CreateStream');
    const memory = t.block(16);
    t.bytes.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16], memory);
    assert.equal(await t.call(stream, 'InitializeFromMemory', [memory, 16]), S_OK);
    assert.equal(await t.call(stream, 'InitializeFromMemory', [memory, 16]), WINCODEC.WRONGSTATE);
    const position = t.block(8);
    assert.equal(await t.call(stream, 'Seek', [0, 1, 0, position]), 0x80070216 | 0,
        'a position past 32 bits');
    assert.equal(await t.call(stream, 'Seek', [17, 0, 0, position]), E_INVALIDARG);
    assert.equal(await t.call(stream, 'Seek', [-1, -1, 2, position]), S_OK);
    assert.equal(t.u32(position), 15);
    const buffer = t.block(16);
    const done = t.block(4);
    assert.equal(await t.call(stream, 'Read', [buffer, 8, done]), S_OK, 'a short read is S_OK');
    assert.equal(t.u32(done), 1);
    assert.equal(t.bytes[buffer], 16);
    assert.equal(await t.call(stream, 'Seek', [0, 0, 0, 0]), S_OK);
    assert.equal(await t.call(stream, 'Write', [buffer, 17, done]), 0x80030070 | 0,
        'STG_E_MEDIUMFULL, nothing written');
    assert.equal(await t.call(stream, 'Read', [0, 1, done]), E_INVALIDARG);
});

/** A 2x2 PNG of 8-bit grey with a transparent level 0, rows 0,255 and 255,0. */
function greyPng(){
    /** @param {string} type @param {number[]} data */
    const chunk = (type, data)=>{
        const body = Uint8Array.from([...type].map(c=>c.charCodeAt(0)).concat(data));
        const out = new Uint8Array(12 + data.length);
        const view = new DataView(out.buffer);
        view.setUint32(0, data.length, false);
        out.set(body, 4);
        view.setUint32(8 + data.length, crc32(body), false);
        return [...out];
    };
    // Stored (uncompressed) deflate: filter byte 0 before each row.
    const raw = [0, 0, 255, 0, 255, 0];
    let a = 1;
    let b = 0;
    for (const v of raw)
    {
        a = (a + v) % 65521;
        b = (b + a) % 65521;
    }
    const zlib = [0x78, 0x01, 1, raw.length, 0, ~raw.length & 0xff, 0xff, ...raw,
        b >> 8, b & 0xff, a >> 8, a & 0xff];
    return Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        ...chunk('IHDR', [0, 0, 0, 2, 0, 0, 0, 2, 8, 0, 0, 0, 0]), ...chunk('tRNS', [0, 0]),
        ...chunk('IDAT', zlib), ...chunk('IEND', [])]);
}

test('a PNG decodes from a stream: grey with a transparent level is indexed', async()=>{
    const t = setup();
    const f = await t.factory();
    const png = greyPng();
    const memory = t.block(png.length);
    t.bytes.set(png, memory);
    const stream = await t.made(f, 'CreateStream');
    assert.equal(await t.call(stream, 'InitializeFromMemory', [memory, png.length]), S_OK);
    const decoder = await t.made(f, 'CreateDecoderFromStream', [stream, 0, 0]);
    const container = t.block(16);
    assert.equal(await t.call(decoder, 'GetContainerFormat', [container]), S_OK);
    assert.deepEqual(t.bytes.subarray(container, container + 16),
        parseGuid(GUID.ContainerFormatPng));
    const count = t.block(4);
    assert.equal(await t.call(decoder, 'GetFrameCount', [count]), S_OK);
    assert.equal(t.u32(count), 1);
    assert.equal(await t.call(decoder, 'GetFrame', [1, t.block(4)]), E_INVALIDARG);
    const frame = await t.made(decoder, 'GetFrame', [0]);
    const format = t.block(16);
    assert.equal(await t.call(frame, 'GetPixelFormat', [format]), S_OK);
    assert.deepEqual(t.bytes.subarray(format, format + 16), parseGuid(GUID.PixelFormat8bppIndexed));
    const palette = await t.made(f, 'CreatePalette');
    assert.equal(await t.call(frame, 'CopyPalette', [palette]), S_OK);
    const colours = t.block(1024);
    const got = t.block(4);
    assert.equal(await t.call(palette, 'GetColors', [256, colours, got]), S_OK);
    assert.equal(t.u32(got), 256);
    assert.equal(t.u32(colours), 0, 'level 0 transparent');
    assert.equal(t.u32(colours + 4), 0xff010101);
    const pixels = t.block(4);
    assert.equal(await t.call(frame, 'CopyPixels', [0, 2, 4, pixels]), S_OK);
    assert.deepEqual([...t.bytes.subarray(pixels, pixels + 4)], [0, 255, 255, 0]);

    // Converted to premultiplied BGRA, the form WPF draws.
    const out = t.block(4);
    assert.equal(await t.exports.WICConvertBitmapSource.handler(
        [t.guidAt(GUID.PixelFormat32bppPBGRA), frame, out]), S_OK);
    const bgra = t.block(16);
    assert.equal(await t.call(t.u32(out), 'CopyPixels', [0, 8, 16, bgra]), S_OK);
    assert.deepEqual([...t.bytes.subarray(bgra, bgra + 8)], [0, 0, 0, 0, 255, 255, 255, 255]);
});

test('the proxies call the method of the object they are handed', async()=>{
    const t = setup();
    const f = await t.factory();
    const palette = t.block(4);
    assert.equal(await t.exports.IWICImagingFactory_CreatePalette_Proxy.handler([f, palette]),
        S_OK);
    assert.equal(await t.exports.IWICPalette_InitializePredefined_Proxy.handler(
        [t.u32(palette), 2, 0]), S_OK);
    const count = t.block(4);
    assert.equal(await t.exports.IWICPalette_GetColorCount_Proxy.handler([t.u32(palette), count]),
        S_OK);
    assert.equal(t.u32(count), 2);
    assert.ok(t.exports.IWICBitmapLock_GetDataPointer_STA_Proxy, 'the STA name of GetDataPointer');
});

test('the factory is a COM class, and what is not provided is refused and said', async()=>{
    const t = setup();
    const object = t.registry.create(GUID.CLSID_ImagingFactory);
    assert.ok(object);
    assert.ok(object.interfaceFor(INTERFACES.IWICImagingFactory.iid));
    assert.ok(t.registry.create(GUID.CLSID_PngDecoder));
    const f = await t.factory();
    const out = t.block(4);
    assert.equal(await t.call(f, 'CreateEncoder', [t.guidAt(GUID.ContainerFormatPng), 0, out]),
        WINCODEC.COMPONENTNOTFOUND);
    assert.ok(t.said.some(s=>s.startsWith('IWICImagingFactory::CreateEncoder')));
});

test('IWICBitmapSource\'s methods pop `this` and their pointers: GetResolution two double *',
    ()=>{
        assert.deepEqual(INTERFACES.IWICBitmapSource.methods, [['GetSize', 12],
            ['GetPixelFormat', 8], ['GetResolution', 12], ['CopyPalette', 8], ['CopyPixels', 20]]);
    });

test('a bitmap from an HBITMAP takes the pixels GDI wrote from their block, then gives it back',
    async()=>{
        // The pixels GetDIBits wrote are read where they lie, into the bitmap's
        // own memory, with no host copy between; the block goes back after.
        let freed = 0;
        /** @type {any} */
        let t;
        t = setup(4, 0, { bitmapOf: ()=>{
            const at = t.block(8);
            t.bytes.set([10, 20, 30, 128, 40, 50, 60, 255], at);
            return { width: 2, height: 1, at, alpha: true, free: ()=>freed++ };
        } });
        const f = await t.factory();
        const bitmap = await t.made(f, 'CreateBitmapFromHBITMAP', [0x1234, 0, 1]);
        assert.equal(freed, 1, 'the block given back');
        const copy = t.block(8);
        assert.equal(await t.call(bitmap, 'CopyPixels', [0, 8, 8, copy]), S_OK);
        assert.deepEqual([...t.bytes.subarray(copy, copy + 8)], [5, 10, 15, 128, 40, 50, 60, 255],
            'premultiplied in the memory of the bitmap itself');
    });

test('a colour context keeps the profile it is given in the heap, and lets it go when released',
    async()=>{
        const t = setup();
        const f = await t.factory();
        const context = await t.made(f, 'CreateColorContext');
        const profile = t.block(8);
        t.bytes.set([1, 2, 3, 4, 5, 6, 7, 8], profile);
        assert.equal(await t.call(context, 'InitializeFromMemory', [profile, 8]), S_OK);
        const blocks = [...t.live].filter(([, size])=>size === 8);
        assert.equal(blocks.length, 1, 'the profile in a block of its own');
        t.bytes.fill(0, profile, profile + 8);
        const out = t.block(8);
        const actual = t.block(4);
        assert.equal(await t.call(context, 'GetProfileBytes', [8, out, actual]), S_OK);
        assert.deepEqual([...t.bytes.subarray(out, out + 8)], [1, 2, 3, 4, 5, 6, 7, 8]);
        t.records.get(context).object.release();
        assert.equal(t.live.has(blocks[0][0]), false, 'gone with the context');
    });

test('a file is read into the heap to decode, held open by a stream, kept by a colour context',
    async()=>{
        // WIC reads a file it decodes into the process and lets it go; a
        // stream over a file reads it where it lies; a colour context keeps
        // its profile in the heap. No copy of the file anywhere else.
        const width = 512;
        const height = 700;
        const bmp = encodeBmp({ width, height, bpp: 24, palette: [], alpha: false,
            rows: Array.from({ length: height }, (_, y)=>new Uint8Array(width * 3).fill(y)) });
        assert.ok(bmp.length > 1 << 20);
        const files = piecesVolume({ 'C:\\image.bmp': bmp });
        const t = setup(4, 0, { files });
        const f = await t.factory();
        const name = t.block(64);
        t.guest.writeWide(name, 'C:\\image.bmp');
        const fileSized = ()=>[...t.live.values()].filter(size=>size >= bmp.length).length;

        const decoder = await t.made(f, 'CreateDecoderFromFilename', [name, 0, 0x80000000, 0]);
        const frame = await t.made(decoder, 'GetFrame', [0]);
        const size = t.block(8);
        assert.equal(await t.call(frame, 'GetSize', [size, size + 4]), S_OK);
        assert.deepEqual([t.u32(size), t.u32(size + 4)], [width, height]);
        assert.equal(fileSized(), 0, 'the file let go once decoded');
        assert.equal(files.opened.size, 0);

        const stream = await t.made(f, 'CreateStream');
        assert.equal(await t.call(stream, 'InitializeFromFilename', [name, 0x80000000]), S_OK);
        assert.equal(files.opened.size, 1, 'the stream holds the file open');
        const streamed = await t.made(f, 'CreateDecoderFromStream', [stream, 0, 0]);
        assert.equal(await t.call(await t.made(streamed, 'GetFrame', [0]), 'GetSize',
            [size, size + 4]), S_OK);
        assert.equal(t.u32(size + 4), height);
        assert.equal(fileSized(), 0, 'read into the heap to decode, then freed');

        const context = await t.made(f, 'CreateColorContext');
        assert.equal(await t.call(context, 'InitializeFromFilename', [name]), S_OK);
        assert.equal(fileSized(), 1, 'the profile is the context\'s, in the heap');
        const missing = t.block(64);
        t.guest.writeWide(missing, 'C:\\none.icc');
        assert.equal(await t.call(context, 'InitializeFromFilename', [missing]),
            0x80070002 | 0);
    });
