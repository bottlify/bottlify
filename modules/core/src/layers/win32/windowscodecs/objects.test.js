/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { NoRoom } from '@bottlify/cellar';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createComRegistry } from '../ole32/objects.js';
import { parseGuid } from '../../../system/guid.js';
import { crc32 } from '../../../system/hash.js';
import { createWindowscodecs, gdiPixels } from './functions.js';
import { BITMAP_LAYOUT } from '../gdi32/structs.js';
import { ICONINFO } from '../user32/structs.js';
import { GUID, INTERFACES } from './layout.js';
import { flatten } from './kit.js';
import { asDeclared } from '../common/com-declared.fixture.js';
import { declarationOf, shapeOf } from '../../../system/signature.js';
import { CodecError, WINCODEC } from './frames.js';
import { PixelWork } from './sources.js';
import { commandsOf } from '../images-rust/commands.js';
import { guestOver, piecesVolume, testAtWidths } from '../common/guest.fixture.js';
import { encodeBmp } from '../gdiplus/codecs.js';
import { liesIn } from '../../../system/buffer-now.js';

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
    return { host, bytes, view, guest, said, registry, exports, block, guidAt, call, u32, ptr,
        factory, made, live, records, heap: host.heap, vtables: host.vtables };
}

for (const [pointerSize, base] of /** @type {[4 | 8, number][]} */ ([[4, 0], [8, 2 ** 32]]))
{
    test('WIC component info writes native patterns and channel masks at ' + pointerSize * 8,
        async()=>{
            const t = setup(pointerSize, base);
            const g = t.guest;
            const f = await t.factory();
            /** @param {string} guid @param {string} iid */
            const info = async(guid, iid)=>{
                const object = await t.made(f, 'CreateComponentInfo', [t.guidAt(guid)]);
                return t.vtables.publish(t.records.get(object).object, iid);
            };
            const codec = await info(GUID.CLSID_GifDecoder, INTERFACES.IWICBitmapDecoderInfo.iid);
            const count = t.block(4);
            const actual = t.block(4);
            const record = pointerSize === 8 ? 40 : 24;
            const first = pointerSize === 8 ? 16 : 12;
            const size = 2 * record + 24;
            const data = t.block(size + 1);
            g.fill(data, 0xcc, size + 1);
            assert.equal(await t.call(codec, 'GetPatterns', [0, 0, count, actual]), S_OK);
            assert.equal(t.u32(count), 2);
            assert.equal(t.u32(actual), size);
            assert.equal(await t.call(codec, 'GetPatterns', [size - 1, data, count, actual]),
                WINCODEC.INSUFFICIENTBUFFER);
            assert.equal(g.u8(data), 0xcc);
            assert.equal(await t.call(codec, 'GetPatterns', [size, data, count, actual]), S_OK);
            for (let i = 0; i < 2; i++)
            {
                const at = data + record * i;
                const bytes = data + 2 * record + 12 * i;
                assert.equal(t.u32(at), 0);
                assert.equal(t.u32(at + 8), 6);
                assert.equal(t.ptr(at + first), bytes);
                assert.equal(t.ptr(at + first + pointerSize), bytes + 6);
                assert.equal(t.u32(at + first + 2 * pointerSize), 0);
                assert.equal(String.fromCharCode(...g.view(bytes, 6)), i ? 'GIF89a' : 'GIF87a');
                assert.ok(g.view(bytes + 6, 6).every(b=>b === 255));
            }
            assert.equal(g.u8(data + size), 0xcc);
            assert.equal(await t.call(codec, 'GetPixelFormats', [1, data, actual]), S_OK);
            assert.equal(t.u32(actual), 1);
            assert.equal(g.guid(data), GUID.PixelFormat8bppIndexed);
            assert.equal(await t.call(codec, 'GetVersion', [7, data, actual]),
                WINCODEC.INSUFFICIENTBUFFER);
            assert.equal(await t.call(codec, 'GetVersion', [8, data, actual]), S_OK);
            assert.equal(t.u32(actual), 8);
            assert.equal(g.wstr(data), '1.0.0.0');
            const iid = INTERFACES.IWICPixelFormatInfo.iid;
            const packed = await info(GUID.PixelFormat16bppBGR565, iid);
            assert.equal(await t.call(packed, 'GetChannelMask', [1, 2, data, actual]), S_OK);
            assert.equal(g.u16(data), 0x07e0);
            const padded = await info(GUID.PixelFormat32bppBGR, iid);
            assert.equal(await t.call(padded, 'GetChannelMask', [2, 4, data, actual]), S_OK);
            assert.equal(t.u32(data), 0xff0000);
            assert.equal(await t.call(padded, 'GetChannelMask', [3, 4, data, actual]),
                E_INVALIDARG);
        });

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
            const source = t.records.get(bitmap).object.state.source;
            const original = source.copy;
            source.copy = ()=>assert.fail('an owned bitmap needs no packed JS rectangle');
            assert.equal(await t.call(bitmap, 'CopyPixels', [0, 6, 12, copy]), S_OK);
            assert.deepEqual([...g.snapshot(copy, 12)], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

            const area = t.block(16);
            g.set32s(area, [1, 0, 1, 2]);
            g.fill(copy, 0xcc, 8);
            assert.equal(await t.call(bitmap, 'CopyPixels', [area, 4, 7, copy]), S_OK);
            assert.deepEqual([...g.snapshot(copy, 8)], [4, 5, 6, 0xcc, 10, 11, 12, 0xcc]);
            const clip = await t.made(f, 'CreateBitmapClipper', []);
            assert.equal(await t.call(clip, 'Initialize', [bitmap, area]), S_OK);
            assert.equal(await t.call(clip, 'CopyPixels', [0, 3, 6, copy]), S_OK);
            assert.deepEqual([...g.snapshot(copy, 6)], [4, 5, 6, 10, 11, 12]);
            g.set32s(area, [0, 1, 1, 1]);
            assert.equal(await t.call(bitmap, 'CopyPixels', [area, 3, 3, copy]), S_OK);
            assert.deepEqual([...g.snapshot(copy, 3)], [7, 8, 9]);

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

            const turn = await t.made(f, 'CreateBitmapFlipRotator');
            assert.equal(await t.call(turn, 'Initialize', [clip, 1]), S_OK);
            t.records.get(turn).object.state.source.copy = ()=>assert.fail('no rotated buffer');
            assert.equal(await t.call(turn, 'CopyPixels', [0, 6, 6, copy]), S_OK);
            assert.deepEqual([...g.snapshot(copy, 6)], [10, 11, 12, 4, 5, 6]);
            const scaler = await t.made(f, 'CreateBitmapScaler');
            assert.equal(await t.call(scaler, 'Initialize', [clip, 1, 1, 0]), S_OK);
            t.records.get(scaler).object.state.source.copy = ()=>assert.fail('no scaled buffer');
            assert.equal(await t.call(scaler, 'CopyPixels', [0, 3, 3, copy]), S_OK);
            assert.deepEqual([...g.snapshot(copy, 3)], [10, 11, 12]);

            const duplicate = await t.made(f, 'CreateBitmapFromSource', [bitmap, 0]);
            source.copy = original;
            const at = t.ptr(data);
            assert.equal(await t.call(bitmap, 'CopyPixels', [0, 6, 12, at + 4]), S_OK);
            assert.deepEqual([...g.snapshot(at + 4, 12)], [99, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
            assert.equal(await t.call(duplicate, 'CopyPixels', [0, 6, 12, copy]), S_OK);
            assert.deepEqual([...g.snapshot(copy, 12)], [99, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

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

test('WIC crops packed pixels across bytes and keeps overlapping rows independent', async()=>{
    const t = setup();
    const f = await t.factory();
    const g = t.guest;
    const pixels = t.block(6);
    const area = t.block(16);
    const out = t.block(8);
    for (const [bpp, format] of /** @type {[number, string][]} */ ([
        [1, GUID.PixelFormat1bppIndexed], [2, GUID.PixelFormat2bppIndexed],
        [4, GUID.PixelFormat4bppIndexed],
    ]))
    {
        g.setBytes(pixels, Uint8Array.of(0xab, 0xcd, 0x55, 0x67, 0x89, 0xaa));
        const bitmap = await t.made(f, 'CreateBitmapFromMemory',
            [24 / bpp, 2, t.guidAt(format), 3, 6, pixels]);
        const state = t.records.get(bitmap).object.state;
        state.source.copy = ()=>assert.fail('no packed crop needed');
        g.set32s(area, [8 / bpp + 1, 0, 16 / bpp - 1, 2]);
        g.fill(out, 0xee, 8);
        assert.equal(await t.call(bitmap, 'CopyPixels', [area, 4, 6, out]), S_OK);
        const a = 0xcd55 << bpp;
        const b = 0x89aa << bpp;
        assert.deepEqual([...g.snapshot(out, 8)],
            [a >> 8 & 255, a & 255, 238, 238, b >> 8 & 255, b & 255, 238, 238]);
        const at = state.address + state.stride;
        assert.equal(await t.call(bitmap, 'CopyPixels', [area, 2, 4, at]), S_OK);
        assert.deepEqual([...g.snapshot(at, 4)], [a >> 8 & 255, a & 255, b >> 8 & 255, b & 255]);
    }
});

test('WIC transforms preserve overlapping input, row padding and unused bits', async()=>{
    const t = setup();
    const f = await t.factory();
    const g = t.guest;
    const pixels = t.block(8);
    g.setBytes(pixels, Uint8Array.of(0x80, 0x40));
    const bitmap = await t.made(f, 'CreateBitmapFromMemory',
        [3, 2, t.guidAt(GUID.PixelFormat1bppIndexed), 1, 2, pixels]);
    const flip = await t.made(f, 'CreateBitmapFlipRotator');
    assert.equal(await t.call(flip, 'Initialize', [bitmap, 16]), S_OK);
    const out = t.block(8);
    g.fill(out, 0xcc, 8);
    g.writeInto(0x100, 4, chunk=>chunk.fill(0xff));
    g.setBytes = ()=>assert.fail('staged padded WIC output');
    assert.equal(await t.call(flip, 'CopyPixels', [0, 3, 4, out]), S_OK);
    assert.deepEqual([...g.snapshot(out, 5)], [0x40, 0xcc, 0xcc, 0x80, 0xcc]);
    const address = t.records.get(bitmap).object.state.address;
    assert.equal(await t.call(flip, 'CopyPixels', [0, 4, 5, address]), S_OK);
    assert.equal(g.u8(address), 0x40);
    assert.equal(g.u8(address + 4), 0x80);
});

test('WIC converts whole rows across a shared scratch boundary', async()=>{
    const t = setup();
    const f = await t.factory();
    const g = t.guest;
    const width = 257;
    const height = 65;
    const count = width * height;
    const pixels = t.block(count);
    for (let y = 0; y < height; y++)
    {
        g.fill(pixels + y * width, y, width);
    }
    const bitmap = await t.made(f, 'CreateBitmapFromMemory',
        [width, height, t.guidAt(GUID.PixelFormat8bppGray), width, count, pixels]);
    const converter = await t.made(f, 'CreateFormatConverter');
    assert.equal(await t.call(converter, 'Initialize',
        [bitmap, t.guidAt(GUID.PixelFormat32bppBGRA), 0, 0, 0, 0, 0]), S_OK);
    const out = t.block(count * 4);
    t.records.get(converter).object.state.source.copy = ()=>assert.fail('no packed output');
    const put = g.setBytes;
    g.setBytes = ()=>assert.fail('staged compact WIC output');
    assert.equal(await t.call(converter, 'CopyPixels', [0, width * 4, count * 4, out]), S_OK);
    g.setBytes = put;
    for (let y = 0; y < height; y++)
    {
        assert.equal(g.u32(out + y * width * 4), (0xff000000 + y * 0x010101) >>> 0);
    }
    const scaler = await t.made(f, 'CreateBitmapScaler');
    const view = g.view;
    const start = t.records.get(bitmap).object.state.address;
    g.view = (address, size)=>{
        if (address >= start && address < start + (width + 3) * height)
        {
            assert.ok(size <= width, 'borrow only one input row');
        }
        return view(address, size);
    };
    assert.equal(await t.call(scaler, 'Initialize', [bitmap, width, height * 4, 3]), S_OK);
    assert.equal(await t.call(scaler, 'CopyPixels', [0, width, count * 4, out]), S_OK);
    for (let y = 0; y < height * 4; y++)
    {
        assert.equal(g.u8(out + y * width), Math.floor(y / 4));
    }
});

test('WIC rotates a cropped output band in all orientations from borrowed rows', async()=>{
    const t = setup();
    const f = await t.factory();
    const g = t.guest;
    const pixels = t.block(20);
    g.setBytes(pixels, Uint8Array.from({ length: 20 }, (_, i)=>i + 1));
    const bitmap = await t.made(f, 'CreateBitmapFromMemory',
        [5, 4, t.guidAt(GUID.PixelFormat8bppGray), 5, 20, pixels]);
    const area = t.block(16);
    const out = t.block(10);
    g.set32s(area, [1, 1, 3, 2]);
    for (const flags of [0, 8, 16, 24])
    {
        for (let turn = 0; turn < 4; turn++)
        {
            const flip = await t.made(f, 'CreateBitmapFlipRotator');
            assert.equal(await t.call(flip, 'Initialize', [bitmap, flags | turn]), S_OK);
            g.fill(out, 0xcc, 10);
            assert.equal(await t.call(flip, 'CopyPixels', [area, 5, 8, out]), S_OK);
            for (let y = 0; y < 4; y++)
            {
                for (let x = 0; x < 5; x++)
                {
                    let u = x;
                    let v = y;
                    let width = 5;
                    let height = 4;
                    for (let i = 0; i < turn; i++)
                    {
                        [u, v] = [height - 1 - v, u];
                        [width, height] = [height, width];
                    }
                    u = flags & 8 ? width - 1 - u : u;
                    v = flags & 16 ? height - 1 - v : v;
                    if (u >= 1 && u <= 3 && v >= 1 && v <= 2)
                    {
                        assert.equal(g.u8(out + (v - 1) * 5 + u - 1), y * 5 + x + 1);
                    }
                }
            }
            assert.equal(g.u8(out + 3), 0xcc);
        }
    }
    const state = t.records.get(bitmap).object.state;
    state.source.copy = ()=>assert.fail('stage the smaller output');
    const flip = await t.made(f, 'CreateBitmapFlipRotator');
    assert.equal(await t.call(flip, 'Initialize', [bitmap, 2]), S_OK);
    assert.equal(await t.call(flip, 'CopyPixels', [area, 5, 8, state.address + 9]), S_OK);
    assert.deepEqual([...g.snapshot(state.address + 9, 3)], [14, 13, 12]);
    assert.deepEqual([...g.snapshot(state.address + 14, 3)], [9, 8, 7]);
});

test('a rotation over a converter borrows the padded bitmap until conversion ends', async()=>{
    const t = setup();
    const f = await t.factory();
    const g = t.guest;
    g.contiguous = ()=>null;
    g.view = ()=>assert.fail('the transform reads guest fields across frames');
    const pixels = t.block(6);
    g.setBytes(pixels, Uint8Array.of(1, 2, 3, 4, 5, 6));
    const bitmap = await t.made(f, 'CreateBitmapFromMemory',
        [1, 2, t.guidAt(GUID.PixelFormat24bppBGR), 3, 6, pixels]);
    const converter = await t.made(f, 'CreateFormatConverter');
    assert.equal(await t.call(converter, 'Initialize',
        [bitmap, t.guidAt(GUID.PixelFormat32bppBGRA), 0, 0, 0, 0, 0]), S_OK);
    const flip = await t.made(f, 'CreateBitmapFlipRotator');
    assert.equal(await t.call(flip, 'Initialize', [converter, 1]), S_OK);
    t.records.get(bitmap).object.state.source.copy = ()=>assert.fail('no input snapshot');
    t.records.get(converter).object.state.source.copy = ()=>assert.fail('no packed conversion');
    const out = t.block(8);
    assert.equal(await t.call(flip, 'CopyPixels', [0, 8, 8, out]), S_OK);
    assert.deepEqual([...g.snapshot(out, 8)], [4, 5, 6, 255, 1, 2, 3, 255]);
});

test('converting a rotated image streams both transforms', async()=>{
    const t = setup();
    const f = await t.factory();
    const g = t.guest;
    const pixels = t.block(6);
    g.setBytes(pixels, Uint8Array.of(1, 2, 3, 4, 5, 6));
    const bitmap = await t.made(f, 'CreateBitmapFromMemory',
        [2, 1, t.guidAt(GUID.PixelFormat24bppBGR), 6, 6, pixels]);
    const flip = await t.made(f, 'CreateBitmapFlipRotator');
    assert.equal(await t.call(flip, 'Initialize', [bitmap, 2]), S_OK);
    const converter = await t.made(f, 'CreateFormatConverter');
    assert.equal(await t.call(converter, 'Initialize',
        [flip, t.guidAt(GUID.PixelFormat32bppBGRA), 0, 0, 0, 0, 0]), S_OK);
    t.records.get(converter).object.state.source.copy = ()=>assert.fail('no second rectangle');
    t.records.get(flip).object.state.source.copy = ()=>assert.fail('no packed rotation');
    const out = t.block(8);
    assert.equal(await t.call(converter, 'CopyPixels', [0, 8, 8, out]), S_OK);
    assert.deepEqual([...g.snapshot(out, 8)], [4, 5, 6, 255, 1, 2, 3, 255]);
});

test('clipped converters write the translated rectangle directly and respect padding', async()=>{
    const t = setup();
    const f = await t.factory();
    const g = t.guest;
    const pixels = t.block(18);
    g.setBytes(pixels, Uint8Array.from({ length: 18 }, (_, i)=>i + 1));
    const bitmap = await t.made(f, 'CreateBitmapFromMemory',
        [3, 2, t.guidAt(GUID.PixelFormat24bppBGR), 9, 18, pixels]);
    const converter = await t.made(f, 'CreateFormatConverter');
    assert.equal(await t.call(converter, 'Initialize',
        [bitmap, t.guidAt(GUID.PixelFormat32bppBGRA), 0, 0, 0, 0, 0]), S_OK);
    const clip = await t.made(f, 'CreateBitmapClipper');
    const area = t.block(16);
    g.set32s(area, [1, 0, 2, 2]);
    assert.equal(await t.call(clip, 'Initialize', [converter, area]), S_OK);
    g.set32s(area, [1, 0, 1, 2]);
    const out = t.block(12);
    g.fill(out, 0xcc, 12);
    t.records.get(converter).object.state.source.copy = ()=>assert.fail('no packed rectangle');
    assert.equal(await t.call(clip, 'CopyPixels', [area, 6, 10, out]), S_OK);
    assert.deepEqual([...g.snapshot(out, 12)], [7, 8, 9, 255, 204, 204, 16, 17, 18, 255, 204, 204]);
});

test('WIC converts into guest rows, respecting padding and overlapping input', async()=>{
    const t = setup();
    const f = await t.factory();
    const g = t.guest;
    const pixels = t.block(6);
    g.setBytes(pixels, Uint8Array.of(1, 2, 3, 4, 5, 6));
    const bitmap = await t.made(f, 'CreateBitmapFromMemory',
        [1, 2, t.guidAt(GUID.PixelFormat24bppBGR), 3, 6, pixels]);
    const converter = await t.made(f, 'CreateFormatConverter');
    assert.equal(await t.call(converter, 'Initialize',
        [bitmap, t.guidAt(GUID.PixelFormat32bppBGRA), 0, 0, 0, 0, 0]), S_OK);
    const state = t.records.get(bitmap).object.state;
    const original = state.source.copy;
    state.source.copy = ()=>assert.fail('read original rows during conversion');
    const copy = t.block(12);
    g.fill(copy, 0xcc, 12);
    assert.equal(await t.call(converter, 'CopyPixels', [0, 6, 10, copy]), S_OK);
    assert.deepEqual([...g.snapshot(copy, 12)], [1, 2, 3, 255, 204, 204, 4, 5, 6, 255, 204, 204]);
    state.source.copy = original;
    t.records.get(converter).object.state.source.copy = ()=>assert.fail('no second rectangle');
    assert.equal(await t.call(converter, 'CopyPixels', [0, 4, 8, state.address]), S_OK);
    assert.deepEqual([...g.snapshot(state.address, 8)], [1, 2, 3, 255, 4, 5, 6, 255]);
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

test('a memory stream region reads directly, bounded by both ends, with an independent cursor',
    async()=>{
        const t = setup(8, 0x100000000);
        const f = await t.factory();
        const stream = await t.made(f, 'CreateStream');
        const region = await t.made(f, 'CreateStream');
        const at = t.block(8);
        const out = t.block(8);
        const done = t.block(4);
        t.guest.setBytes(at, Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8));
        assert.equal(await t.call(stream, 'InitializeFromMemory', [at, 8]), S_OK);
        assert.equal(await t.call(region, 'InitializeFromIStreamRegion',
            [stream, 3, 0, 4, 0]), S_OK);
        const snapshot = t.guest.snapshot;
        t.guest.snapshot = ()=>{ throw new Error('unexpected stream snapshot'); };
        t.guest.fill(out, 0xcc, 8);
        assert.equal(await t.call(region, 'Read', [out, 7, done]), S_OK);
        assert.equal(t.u32(done), 4);
        assert.deepEqual([...t.guest.view(out, 5)], [4, 5, 6, 7, 0xcc]);
        assert.equal(await t.call(region, 'Read', [out, 1, done]), S_OK);
        assert.equal(t.u32(done), 0);
        const move = t.guest.copy;
        t.guest.copy = ()=>{ throw new Error('short destination'); };
        await assert.rejects(t.call(stream, 'Read', [out, 7, done]), /short destination/);
        t.guest.copy = move;
        assert.equal(await t.call(stream, 'Read', [out, 1, done]), S_OK);
        assert.equal(t.guest.u8(out), 1);
        assert.equal(await t.call(stream, 'Read', [at + 2, 6, done]), S_OK);
        t.guest.snapshot = snapshot;
        assert.deepEqual([...t.guest.view(at, 8)], [1, 2, 2, 3, 4, 5, 6, 7]);
    });

test('a stream writes STATSTG using the caller pointer width, zeroing padding only inside it',
    async()=>{
        for (const wide of [false, true])
        {
            const t = setup(wide ? 8 : 4, wide ? 0x100000000 : 0);
            const stream = await t.made(await t.factory(), 'CreateStream');
            const length = wide ? 80 : 72;
            const out = t.block(length + 1);
            t.guest.fill(out, 0xcc, length + 1);
            assert.equal(await t.call(stream, 'InitializeFromMemory', [t.block(19), 19]), S_OK);
            assert.equal(await t.call(stream, 'Stat', [out, 1]), S_OK);
            const expected = new Uint8Array(length + 1);
            expected[wide ? 8 : 4] = 2;
            expected[wide ? 16 : 8] = 19;
            expected[length] = 0xcc;
            assert.deepEqual(t.guest.view(out, length + 1), expected);
        }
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

test('GIF frame handles share one expansion until the last release', async()=>{
    const t = setup();
    const run = await trackedRun();
    t.guest.run = run;
    const f = await t.factory();
    // LZW clear, colour 1, then runs of length 2 through 63 (32 * 63 pixels).
    const data = [];
    let bits = 0;
    let word = 0;
    let width = 3;
    for (const code of [4, 1, ...Array.from({ length: 62 }, (_, i)=>6 + i), 5])
    {
        word |= code << bits;
        bits += width;
        if (bits >= 8)
        {
            data.push(word & 255);
            word >>>= 8;
            bits -= 8;
        }
        if (code + 1 === 1 << width)
        {
            width++;
        }
    }
    if (bits)
    {
        data.push(word);
    }
    const image = [0x2c, 0, 0, 0, 0, 32, 0, 63, 0, 0x40, 2, data.length, ...data, 0];
    const gif = Uint8Array.of(0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 32, 0, 63, 0, 0x80, 0, 0,
        0, 0, 0, 255, 255, 255, ...image, ...image, 0x3b);
    const stream = await t.made(f, 'CreateStream');
    const memory = t.block(gif.length);
    t.guest.setBytes(memory, gif);
    assert.equal(await t.call(stream, 'InitializeFromMemory', [memory, gif.length]), S_OK);
    const place = run.place;
    run.place = size=>{ throw new NoRoom('frame', size, 'after'); };
    assert.equal(await t.call(f, 'CreateDecoderFromStream', [stream, 0, 0, t.block(4)]),
        0x8007000e | 0);
    assert.ok(t.said.some(text=>text.startsWith('WIC:')));
    assert.equal(run.count(), 0);
    run.place = place;
    const decoder = await t.made(f, 'CreateDecoderFromStream', [stream, 0, 0]);
    const frames = t.records.get(decoder).object.state.image.frames;
    assert.equal(run.count(), 1, 'one shared payload');
    t.guest.fill(memory, 0, gif.length);
    const publish = t.vtables.publish;
    t.vtables.publish = ()=>0;
    assert.equal(await t.call(decoder, 'GetFrame', [1, t.block(4)]), 0x8007000e | 0);
    t.vtables.publish = publish;
    const first = await t.made(decoder, 'GetFrame', [1]);
    const second = await t.made(decoder, 'GetFrame', [1]);
    const cold = data.length + 2;
    const size = 32 * 63;
    const out = t.block(size);
    assert.equal(frames[1].storage.bytes, cold);
    for (const handle of [first, second])
    {
        assert.equal(await t.call(handle, 'CopyPixels', [0, 32, size, out]), S_OK);
        assert.ok(t.guest.snapshot(out, size).every(value=>value === 1));
        assert.equal(frames[1].storage.bytes, cold + size);
        assert.ok(liesIn(frames[1].pixels, run.memory));
        assert.equal(frames[0].storage.bytes, cold);
        t.records.get(handle).object.release();
        assert.equal(frames[1].storage.bytes, handle === first ? cold + size : cold);
    }
    const again = await t.made(decoder, 'GetFrame', [1]);
    t.records.get(decoder).object.release();
    t.guest.fill(out, 0, size);
    assert.equal(await t.call(again, 'CopyPixels', [0, 32, size, out]), S_OK);
    assert.ok(t.guest.snapshot(out, size).every(value=>value === 1));
    assert.ok(run.count() > 0);
    t.records.get(again).object.release();
    assert.equal(frames[1].storage.bytes, cold);
    run.close();
});

test('a PNG decodes from a stream: grey with a transparent level is indexed', async()=>{
    const t = setup();
    const f = await t.factory();
    const png = greyPng();
    const memory = t.block(png.length);
    t.bytes.set(png, memory);
    const stream = await t.made(f, 'CreateStream');
    assert.equal(await t.call(stream, 'InitializeFromMemory', [memory, png.length]), S_OK);
    const copy = t.guest.copy;
    let copied = 0;
    t.guest.copy = (to, from, length)=>{
        if (from === memory)
        {
            copied += length;
        }
        copy(to, from, length);
    };
    const decoder = await t.made(f, 'CreateDecoderFromStream', [stream, 0, 0]);
    assert.equal(copied, 0, 'decode the source in place before its bytes change');
    t.bytes.fill(0, memory, memory + png.length);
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
    const source = t.records.get(frame).object.state.source;
    const original = source.copy;
    source.copy = ()=>assert.fail('a decoded frame already has its pixels');
    assert.equal(await t.call(frame, 'CopyPixels', [0, 2, 4, pixels]), S_OK);
    assert.deepEqual([...t.bytes.subarray(pixels, pixels + 4)], [0, 255, 255, 0]);

    // Converted to premultiplied BGRA, the form WPF draws.
    const out = t.block(4);
    assert.equal(await t.exports.WICConvertBitmapSource.handler(
        [t.guidAt(GUID.PixelFormat32bppPBGRA), frame, out]), S_OK);
    const bgra = t.block(16);
    assert.equal(await t.call(t.u32(out), 'CopyPixels', [0, 8, 16, bgra]), S_OK);
    assert.deepEqual([...t.bytes.subarray(bgra, bgra + 8)], [0, 0, 0, 0, 255, 255, 255, 255]);
    source.copy = original;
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

test('every interface is laid out as its public header declares it', ()=>{
    // wincodecsdk.h's, which the headers the facts were read from do not have.
    const { IWICComponentFactory, ...declared } = INTERFACES;
    assert.ok(IWICComponentFactory);
    for (const [name, { iid }] of Object.entries(declared))
    {
        const own = flatten(name).methods.map(([method, , sig])=>
            ({ name: method, sig, invoke: true }));
        assert.equal(asDeclared(iid, [...Array(3).fill({ name: 'IUnknown' }), ...own]), null);
    }
});

test('a proxy declares its method\'s doubles, after the object', ()=>{
    const { exports } = setup(8);
    assert.deepEqual(shapeOf(exports.IWICBitmap_SetResolution_Proxy).floats,
        { 1: 'f64', 3: 'f64' });
    assert.deepEqual(shapeOf(exports.IWICFormatConverter_Initialize_Proxy),
        { ...declarationOf('HRESULT Initialize(void *, REFGUID, int, void *, double, int)',
            { method: true }) });
});

test('a split HICON applies its AND mask only when the colour bitmap has no alpha', ()=>{
    const { guest, bytes, host } = setup();
    const icon = ICONINFO.at(4);
    const bitmap = BITMAP_LAYOUT.at(4);
    let alpha = 0;
    guest.view = (at, length)=>guest.snapshot(at, length);
    guest.foldBytes = (at, length, take, state)=>{
        for (let i = 0; i < length; i += 3)
        {
            state = take(state, i, bytes.subarray(at + i, at + Math.min(length, i + 3)));
        }
        return state;
    };
    const { iconOf } = gdiPixels(/** @type {any} */ (host), {
        user32: ()=>({ handler: ([, at])=>{
            guest.set32(at + icon.hbmMask, 1);
            guest.set32(at + icon.hbmColor, 2);
            return 1;
        } }),
        gdi32: name=>({ handler: args=>{
            if (name === 'GetObjectW')
            {
                guest.set32(args[2] + bitmap.bmWidth, 2);
                guest.set32(args[2] + bitmap.bmHeight, 1);
            }
            if (name === 'GetDIBits')
            {
                bytes.set(args[1] === 1 ? [0, 0, 0, 0, 255, 0, 0, 0]
                    : [1, 2, 3, 0, 4, 5, 6, alpha], args[4]);
            }
            return 1;
        } }),
    });
    for (alpha of [0, 128])
    {
        const image = iconOf(3);
        assert.ok(image);
        assert.deepEqual([...bytes.subarray(image.at, image.at + 8)],
            [1, 2, 3, alpha ? 0 : 255, 4, 5, 6, alpha]);
        image.free();
    }
});

test('WIC adopts private GDI pixels until the last lock and rolls back failed transfers',
    async()=>{
        const t = setup(8, 2 ** 32);
        const g = t.guest;
        const icon = ICONINFO.at(8);
        const bitmap = BITMAP_LAYOUT.at(8);
        let location = 0;
        let failure = '';
        let deleted = 0;
        let dcs = 0;
        let masks = 0;
        Object.assign(t.host, gdiPixels(/** @type {any} */ (t.host), {
            user32: ()=>({ handler: ([, at])=>{
                g.setPtr(at + icon.hbmMask, 1);
                g.setPtr(at + icon.hbmColor, 2);
                return 1;
            } }),
            gdi32: name=>({ handler: args=>{
                if (name === 'GetObjectW')
                {
                    g.set32(args[2] + bitmap.bmWidth, 2);
                    g.set32(args[2] + bitmap.bmHeight, 1);
                    g.set16(args[2] + bitmap.bmBitsPixel, 32);
                }
                if (name === 'CreateCompatibleDC')
                {
                    dcs++;
                }
                if (name === 'DeleteDC')
                {
                    dcs--;
                }
                if (name === 'DeleteObject')
                {
                    deleted++;
                }
                if (name === 'GetDIBits' && args[1] === 1)
                {
                    masks++;
                    g.set32s(args[4], [0, 0xff]);
                }
                if (name === 'GetDIBits' && args[1] === 2)
                {
                    if (failure === 'draw')
                    {
                        throw new Error('test GDI failure');
                    }
                    location = args[4];
                    g.set32s(location, failure === 'mask'
                        ? [0x001e140a, 0x003c3228] : [0x801e140a, 0xff3c3228]);
                }
                return 1;
            } }),
        }));
        const f = await t.factory();
        g.copy = ()=>assert.fail('never copy a private GDI plane');
        for (const options of [0, 1, 2])
        {
            const image = await t.made(f, 'CreateBitmapFromHBITMAP', [2, 0, options]);
            const object = t.records.get(image).object;
            assert.equal(object.state.address, location);
            assert.equal(t.live.size, 1);
            assert.equal(t.u32(location), options === 1 ? 0x800f0a05 : 0x801e140a);
            const lock = await t.made(image, 'Lock', [0, 1]);
            object.release();
            assert.ok(t.live.has(location));
            t.records.get(lock).object.release();
            assert.equal(t.live.size, 0);
        }
        const image = await t.made(f, 'CreateBitmapFromHICON', [3]);
        assert.equal(deleted, 2);
        assert.equal(masks, 0, 'alpha needs no mask expansion');
        assert.equal(t.live.size, 1);
        assert.equal(t.records.get(image).object.state.address, location);
        t.records.get(image).object.release();
        const out = t.block(8);
        failure = 'draw';
        await assert.rejects(t.call(f, 'CreateBitmapFromHICON', [3, out]), /test GDI failure/);
        assert.equal(deleted, 4);
        assert.equal(t.live.size, 0);
        failure = 'mask';
        const masked = await t.made(f, 'CreateBitmapFromHICON', [3]);
        assert.equal(masks, 1);
        assert.equal(t.records.get(masked).object.state.address, location);
        assert.equal(t.u32(location), 0xff1e140a);
        assert.equal(t.u32(location + 4), 0x003c3228);
        t.records.get(masked).object.release();
        assert.equal(t.live.size, 0);
        failure = '';
        t.vtables.publish = ()=>0;
        const make = ()=>t.call(f, 'CreateBitmapFromHBITMAP', [2, 0, 1, out]);
        assert.equal(await make(), 0x8007000e | 0);
        assert.equal(t.live.size, 0);
        g.setBytes = ()=>assert.fail('premultiplication staged a private plane');
        g.writeInto = (at, length, produce, preserve)=>{
            assert.equal(at, location);
            assert.equal(length, 8);
            assert.equal(preserve, true);
            throw new Error('test premultiplication failure');
        };
        await assert.rejects(make, /test premultiplication failure/);
        assert.equal(t.live.size, 0);
        const allocate = t.heap.allocate;
        t.heap.allocate = size=>size === 8 ? 0 : allocate(size);
        assert.equal(await make(), 0x8007000e | 0);
        assert.equal(t.live.size, 0);
        assert.equal(dcs, 0);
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
        // A disjoint read may return a copy. Mutating it cannot update guest pixels.
        t.guest.view = t.guest.snapshot;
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

test('a stream move checks a full overlapping range before writing its first frame', async()=>{
    const t = setup();
    const stream = await t.made(await t.factory(), 'CreateStream');
    const start = 0x7d0000;
    const length = 0x30000;
    t.guest.fill(start, 0x55, length);
    t.guest.set8(start + length - 1, 0xcc);
    assert.equal(await t.call(stream, 'InitializeFromMemory', [start, length]), S_OK);
    const done = t.block(4);
    t.guest.set32(done, 99);
    await assert.rejects(t.call(stream, 'Read', [start + 1, length, done]));
    assert.equal(t.u32(done), 99);
    assert.equal(t.guest.u8(start + length - 1), 0xcc);
    t.guest.snapshot = ()=>assert.fail('no stream snapshot');
    assert.equal(await t.call(stream, 'Read', [start + 1, length - 1, done]), S_OK);
    assert.equal(t.u32(done), length - 1);
    assert.equal(t.guest.u8(start + length - 1), 0x55);
});

test('WIC moves intersecting pitched rows in either direction without a rectangle', async()=>{
    const t = setup();
    const f = await t.factory();
    const g = t.guest;
    const format = t.guidAt(GUID.PixelFormat24bppBGR);
    const bitmap = await t.made(f, 'CreateBitmapFromMemory', [4, 8, format, 12, 96, t.block(96)]);
    const state = t.records.get(bitmap).object.state;
    const converter = await t.made(f, 'CreateFormatConverter');
    assert.equal(await t.call(converter, 'Initialize', [bitmap, format, 0, 0, 0, 0, 0]), S_OK);
    const area = t.block(16);
    g.set32s(area, [1, 1, 2, 5]);
    const initial = Uint8Array.from({ length: 96 }, (_, i)=>i + 1);
    state.source.copy = ()=>assert.fail('no input snapshot');
    t.records.get(converter).object.state.source.copy = ()=>assert.fail('no converted snapshot');
    const move = g.copy;
    let moves = 0;
    g.copy = (to, from, size)=>{
        moves++;
        move(to, from, size);
    };
    for (const source of [bitmap, converter])
    {
        for (const pitch of [6, 8, 12, 15, 17])
        {
            for (const start of [0, 4, 11, 15, 18, 22])
            {
                const expected = initial.slice();
                for (let y = 0; y < 5; y++)
                {
                    expected.set(initial.subarray(15 + y * 12, 21 + y * 12), start + y * pitch);
                }
                g.setBytes(state.address, initial);
                moves = 0;
                assert.equal(await t.call(source, 'CopyPixels', [area, pitch, pitch * 4 + 6,
                    state.address + start]), S_OK);
                assert.equal(moves, 5);
                assert.deepEqual(g.snapshot(state.address, 96), expected);
            }
        }
    }
});

test('overlapping WIC conversions expand and shrink rows without staging either rectangle',
    async()=>{
        const t = setup();
        const f = await t.factory();
        const g = t.guest;
        const bgr = t.guidAt(GUID.PixelFormat24bppBGR);
        const bgra = t.guidAt(GUID.PixelFormat32bppBGRA);
        const initial = Uint8Array.from({ length: 192 }, (_, i)=>i + 1);
        const area = t.block(16);
        g.set32s(area, [0, 1, 3, 7]);
        for (const expand of [true, false])
        {
            const from = expand ? 3 : 4;
            const to = expand ? 4 : 3;
            const bitmap = await t.made(f, 'CreateBitmapFromMemory',
                [12 / from, 16, expand ? bgr : bgra, 12, 192, t.block(192)]);
            const state = t.records.get(bitmap).object.state;
            const converter = await t.made(f, 'CreateFormatConverter');
            assert.equal(await t.call(converter, 'Initialize',
                [bitmap, expand ? bgra : bgr, 0, 0, 0, 0, 0]), S_OK);
            state.source.copy = ()=>assert.fail('no input rectangle');
            const write = g.setBytes;
            for (const pitch of [3 * to, 12, 15, 20])
            {
                for (const start of [0, 5, 12, 14, 20, 32])
                {
                    const expected = initial.slice();
                    for (let y = 0; y < 7; y++)
                    {
                        for (let x = 0; x < 3; x++)
                        {
                            const at = (1 + y) * 12 + x * from;
                            const out = start + y * pitch + x * to;
                            expected.set(initial.subarray(at, at + 3), out);
                            if (expand)
                            {
                                expected[out + 3] = 255;
                            }
                        }
                    }
                    write(state.address, initial);
                    g.setBytes = ()=>assert.fail('no staged output rectangle');
                    assert.equal(await t.call(converter, 'CopyPixels', [area, pitch,
                        pitch * 6 + 3 * to, state.address + start]), S_OK);
                    g.setBytes = write;
                    assert.deepEqual(g.snapshot(state.address, 192), expected);
                }
            }
        }
    });

test('WIC stages only the smaller side of an overlapping resize and releases it on failure',
    async()=>{
        const t = setup(8, 2 ** 32);
        const f = await t.factory();
        const g = t.guest;
        const input = t.block(64);
        const original = Uint8Array.from({ length: 64 }, (_, i)=>i + 1);
        g.setBytes(input, original);
        const bitmap = await t.made(f, 'CreateBitmapFromMemory',
            [8, 8, t.guidAt(GUID.PixelFormat8bppGray), 8, 64, input]);
        const state = t.records.get(bitmap).object.state;
        state.source.copy = ()=>assert.fail('never snapshot the whole source into JS');
        // Reserve room after the bitmap for the expanding destination.
        const extra = t.heap.allocate(16);
        assert.equal(extra, state.address + 64);
        const allocate = t.heap.allocate;
        const copy = g.copy;
        for (const width of [3, 10])
        {
            const scaler = await t.made(f, 'CreateBitmapScaler');
            assert.equal(await t.call(scaler, 'Initialize', [bitmap, width, 8, 0]), S_OK);
            const out = t.block(8 * width);
            const address = state.address;
            const size = 8 * Math.min(width, 8);
            const live = t.live.size;
            const run = ()=>t.call(scaler, 'CopyPixels', [0, width, 8 * width, address]);
            g.setBytes(address, original);
            assert.equal(await t.call(scaler, 'CopyPixels', [0, width, 8 * width, out]), S_OK);
            t.heap.allocate = ()=>0;
            assert.equal(await run(), 0x8007000e | 0);
            assert.deepEqual(g.snapshot(address, 64), original);
            let held = 0;
            t.heap.allocate = count=>{
                assert.equal(count, size);
                held = allocate(count);
                return held;
            };
            g.copy = ()=>{ throw new Error('row failure'); };
            await assert.rejects(run, /row failure/);
            assert.ok(held > 2 ** 32);
            assert.equal(t.live.size, live);
            g.copy = copy;
            assert.equal(await run(), S_OK);
            assert.deepEqual(g.snapshot(address, width * 8), g.snapshot(out, width * 8));
            assert.equal(t.live.size, live);
            t.heap.allocate = allocate;
        }
        t.heap.free(extra);
    });

test('memory and file stream regions decode in place without a second file-sized block',
    async()=>{
        const bmp = encodeBmp({ width: 2, height: 1, bpp: 24, palette: [], alpha: false,
            rows: [Uint8Array.of(1, 2, 3, 4, 5, 6)] });
        const bytes = new Uint8Array(bmp.length + 9);
        bytes.set(bmp, 5);
        const files = piecesVolume({ 'C:\\wic.bmp': bytes });
        files.read = ()=>assert.fail('read the volume in place');
        const t = setup(8, 2 ** 32, { files });
        const f = await t.factory();
        for (const file of [false, true])
        {
            const stream = await t.made(f, 'CreateStream');
            const buffer = t.block(bytes.length);
            if (file)
            {
                t.guest.writeWide(buffer, 'C:\\wic.bmp');
                assert.equal(await t.call(stream, 'InitializeFromFilename', [buffer, 0x80000000]),
                    S_OK);
            }
            else
            {
                t.guest.setBytes(buffer, bytes);
                assert.equal(await t.call(stream, 'InitializeFromMemory', [buffer, bytes.length]),
                    S_OK);
            }
            const region = await t.made(f, 'CreateStream');
            assert.equal(await t.call(region, 'InitializeFromIStreamRegion',
                [stream, 5, 0, bmp.length, 0]), S_OK);
            const allocate = t.heap.allocate;
            t.heap.allocate = n=>{
                assert.notEqual(n, bmp.length, 'borrow the bounded source');
                return allocate(n);
            };
            const decoder = await t.made(f, 'CreateDecoderFromStream', [region, 0, 0]);
            t.heap.allocate = allocate;
            const out = t.block(16);
            const done = t.block(4);
            assert.equal(await t.call(region, 'Read', [out, 8, done]), S_OK);
            assert.equal(t.u32(done), 8);
            assert.deepEqual(t.guest.view(out, 8), bmp.subarray(0, 8));
            t.guest.fill(buffer, 0, bytes.length);
            const frame = await t.made(decoder, 'GetFrame', [0]);
            assert.equal(await t.call(frame, 'CopyPixels', [0, 6, 6, out]), S_OK);
            assert.deepEqual([...t.guest.view(out, 6)], [1, 2, 3, 4, 5, 6]);
        }
    });

testAtWidths('a picture is decoded from a stream of the program\'s', async pointerSize=>{
    const bmp = encodeBmp({ width: 2, height: 1, bpp: 24, palette: [], alpha: false,
        rows: [Uint8Array.of(1, 2, 3, 4, 5, 6)] });
    let position = 0;
    /** The stream's methods by slot, each given what its own code finds past `this`.
     * @type {Record<number, (...args: any[]) => number>} */
    const methods = {
        1: ()=>2, 2: ()=>1,
        3: (at, count, done)=>{
            const length = Math.min(count, bmp.length - position);
            t.guest.setBytes(at, bmp.subarray(position, position + length));
            position += length;
            t.guest.set32(done, length);
            return S_OK;
        },
        5: (...args)=>{
            // Seek's LARGE_INTEGER: two stack dwords, or one slot.
            assert.deepEqual(args.slice(pointerSize === 8 ? 1 : 2), [0, 0], 'the origin, no out');
            position = Number(args[0]);
            return S_OK;
        },
        12: at=>(t.guest.set64(at + 2 * pointerSize, bmp.length), S_OK),
    };
    const t = setup(pointerSize, pointerSize === 8 ? 2 ** 32 : 0, {
        /** @param {{ entry: number, args: any[] }} call */
        callGuest: async({ entry, args })=>methods[entry](...args.slice(1)) });
    const stream = t.block(8);
    const table = t.block(16 * pointerSize);
    t.guest.setPtr(stream, table);
    Object.keys(methods).forEach(slot=>t.guest.setPtr(table + Number(slot) * pointerSize,
        Number(slot)));
    const f = await t.factory();
    const frame = await t.made(await t.made(f, 'CreateDecoderFromStream', [stream, 0, 0]),
        'GetFrame', [0]);
    const out = t.block(8);
    assert.equal(await t.call(frame, 'CopyPixels', [0, 6, 6, out]), S_OK);
    assert.deepEqual([...t.guest.view(out, 6)], [1, 2, 3, 4, 5, 6]);
});

test('external stream reads use the decoder block and keep failed regional reads private',
    async()=>{
        const bmp = encodeBmp({ width: 2, height: 1, bpp: 24, palette: [], alpha: false,
            rows: [Uint8Array.of(1, 2, 3, 4, 5, 6)] });
        let position = 0;
        let fail = false;
        let direct = false;
        const t = setup(4, 0, {
            /** @param {{ entry: number, args: number[] }} call */
            callGuest: async({ entry, args })=>{
                const [, at, count, done] = args;
                if (entry === 12)
                {
                    t.guest.set32(at + 8, bmp.length);
                }
                if (entry === 5)
                {
                    position = at;
                }
                if (entry === 3)
                {
                    direct ||= t.live.get(at) === bmp.length;
                    const length = Math.min(count, 7, bmp.length - position);
                    t.guest.setBytes(at, bmp.subarray(position, position + length));
                    position += length;
                    t.guest.set32(done, length);
                    return fail ? E_INVALIDARG : S_OK;
                }
                return S_OK;
            },
        });
        const f = await t.factory();
        const table = t.block(64);
        const stream = t.block(4);
        t.guest.set32(stream, table);
        for (const slot of [1, 2, 3, 5, 12])
        {
            t.guest.set32(table + slot * 4, slot);
        }
        const held = t.live.size;
        t.guest.snapshot = ()=>assert.fail('no COM read snapshot');
        const decoder = await t.made(f, 'CreateDecoderFromStream', [stream, 0, 0]);
        assert.ok(decoder && direct);
        assert.equal(position, 0);
        assert.equal(t.live.size, held);
        const region = await t.made(f, 'CreateStream');
        assert.equal(await t.call(region, 'InitializeFromIStreamRegion',
            [stream, 1, 0, 8, 0]), S_OK);
        const out = t.block(8);
        t.guest.fill(out, 0xcc, 8);
        fail = true;
        assert.equal(await t.call(region, 'Read', [out, 8, 0]), E_INVALIDARG);
        assert.ok(t.guest.view(out, 8).every(value=>value === 0xcc));
        fail = false;
        assert.equal(await t.call(region, 'Read', [out, 8, 0]), S_OK);
        assert.deepEqual(t.guest.view(out, 7), bmp.subarray(1, 8));
        assert.equal(t.guest.u8(out + 7), 0xcc);
        assert.equal(t.live.size, held);
        const fill = t.guest.fill;
        t.guest.fill = ()=>{ throw new Error('initialization failed'); };
        await assert.rejects(t.call(region, 'Read', [out, 1, 0]), /initialization failed/);
        t.guest.fill = fill;
        assert.equal(t.live.size, held);
    });

test('WIC stream writes stay in guest memory across overlaps and short regions', async()=>{
    const t = setup(8, 2 ** 32);
    const f = await t.factory();
    const stream = await t.made(f, 'CreateStream');
    const region = await t.made(f, 'CreateStream');
    const at = t.block(12);
    const done = t.block(4);
    const g = t.guest;
    g.setBytes(at, Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12));
    assert.equal(await t.call(stream, 'InitializeFromMemory', [at, 12]), S_OK);
    assert.equal(await t.call(region, 'InitializeFromIStreamRegion', [stream, 2, 0, 6, 0]), S_OK);
    g.setBytes = ()=>assert.fail('no host-to-guest stream copy');
    g.view = ()=>assert.fail('no guest window across a stream call');
    assert.equal(await t.call(region, 'Write', [at, 9, done]), S_OK);
    assert.equal(t.u32(done), 6);
    assert.deepEqual([...g.snapshot(at, 12)], [1, 2, 1, 2, 3, 4, 5, 6, 9, 10, 11, 12]);
    assert.equal(await t.call(stream, 'Write', [at + 2, 6, done]), S_OK);
    assert.equal(t.u32(done), 6);
    assert.deepEqual([...g.snapshot(at, 12)], [1, 2, 3, 4, 5, 6, 5, 6, 9, 10, 11, 12]);
});

test('a guest stream write captures its payload before a reentrant seek', async()=>{
    let source = 0;
    let wrote = false;
    const t = setup(4, 0, {
        /** @param {{ entry: number, args: number[] }} call */
        callGuest: async({ entry, args })=>{
            if (entry === 5)
            {
                assert.equal(args[1], 9);
                t.guest.fill(source, 0, 6);
            }
            if (entry === 4)
            {
                const [, at, size, done] = args;
                assert.equal(size, 4);
                assert.deepEqual([...t.guest.snapshot(at, size)], [9, 8, 7, 6]);
                t.guest.set32(done, size);
                wrote = true;
            }
            return S_OK;
        },
    });
    const stream = t.block(4);
    const table = t.block(32);
    t.guest.set32(stream, table);
    for (const slot of [1, 2, 4, 5])
    {
        t.guest.set32(table + slot * 4, slot);
    }
    source = t.block(6);
    t.guest.setBytes(source, Uint8Array.of(9, 8, 7, 6, 5, 4));
    const region = await t.made(await t.factory(), 'CreateStream');
    assert.equal(await t.call(region, 'InitializeFromIStreamRegion', [stream, 9, 0, 4, 0]), S_OK);
    const live = t.live.size;
    t.guest.view = ()=>assert.fail('no borrowed payload at heap allocation');
    assert.equal(await t.call(region, 'Write', [source, 6, 0]), S_OK);
    assert.ok(wrote);
    assert.equal(t.live.size, live);
});

test('WIC palettes share immutable colours until replaced and write only the requested prefix',
    async()=>{
        const t = setup(8, 2 ** 32);
        const f = await t.factory();
        const g = t.guest;
        const first = await t.made(f, 'CreatePalette');
        const second = await t.made(f, 'CreatePalette');
        const bitmap = await t.made(f, 'CreateBitmap',
            [1, 1, t.guidAt(GUID.PixelFormat8bppIndexed), 0]);
        const table = t.block(12);
        const actual = t.block(4);
        g.set32s(table, [0xff112233, 0x80445566, 0xff778899]);
        assert.equal(await t.call(first, 'InitializeCustom', [table, 3]), S_OK);
        const original = t.records.get(first).object.state.colours;
        assert.equal(await t.call(second, 'InitializeFromPalette', [first]), S_OK);
        assert.equal(t.records.get(second).object.state.colours, original);
        assert.equal(await t.call(bitmap, 'SetPalette', [second]), S_OK);
        assert.equal(t.records.get(bitmap).object.state.palette, original);
        g.fill(table, 0xcc, 12);
        assert.equal(await t.call(first, 'InitializeCustom', [table, 1]), S_OK);
        assert.equal(await t.call(second, 'InitializeCustom', [table, 1]), S_OK);
        assert.equal(await t.call(bitmap, 'CopyPalette', [first]), S_OK);
        assert.equal(t.records.get(first).object.state.colours, original);
        assert.equal(await t.call(first, 'GetColors', [2, table, actual]), S_OK);
        assert.equal(t.u32(actual), 2);
        assert.equal(t.u32(table), 0xff112233);
        assert.equal(t.u32(table + 4), 0x80445566);
        assert.equal(t.u32(table + 8), 0xcccccccc);
        assert.equal(await t.call(second, 'GetColors', [3, table, actual]), S_OK);
        assert.equal(t.u32(actual), 1);
        assert.equal(t.u32(table), 0xcccccccc);
        assert.equal(await t.call(first, 'GetColors', [0, table, actual]), S_OK);
        assert.equal(t.u32(actual), 0);
        assert.equal(t.u32(table), 0xcccccccc);
    });

test('WIC median cut adds transparency without reordering the source bitmap', async()=>{
    const t = setup();
    const run = await trackedRun();
    t.guest.run = run;
    // The command the run's pictures are worked on by stays with it.
    commandsOf(run);
    const kept = run.count();
    const f = await t.factory();
    const pixels = t.block(8);
    t.guest.set32s(pixels, [0xffffffff, 0xff000000]);
    const bitmap = await t.made(f, 'CreateBitmapFromMemory',
        [2, 1, t.guidAt(GUID.PixelFormat32bppBGRA), 8, 8, pixels]);
    const palette = await t.made(f, 'CreatePalette');
    assert.equal(await t.call(palette, 'InitializeFromBitmap', [bitmap, 3, 1]), S_OK);
    assert.deepEqual(t.records.get(palette).object.state.colours, [0xff000000, 0xffffffff, 0]);
    const old = t.records.get(palette).object.state.colours;
    assert.equal(run.count(), kept);
    const place = run.place;
    run.place = size=>{
        if (run.count() === kept)
        {
            throw new NoRoom('WIC palette', size, 'after');
        }
        return place(size);
    };
    const oom = 0x8007000e | 0;
    assert.equal(await t.call(palette, 'InitializeFromBitmap', [bitmap, 2, 0]), oom);
    assert.equal(t.records.get(palette).object.state.colours, old);
    assert.equal(run.count(), kept);
    const converter = await t.made(f, 'CreateFormatConverter');
    const target = t.guidAt(GUID.PixelFormat1bppIndexed);
    const make = ()=>t.call(converter, 'Initialize', [bitmap, target, 0, 0, 0, 0, 1]);
    assert.equal(await make(), oom);
    assert.equal(run.count(), kept);
    run.place = place;
    assert.equal(await make(), S_OK);
    assert.deepEqual(t.records.get(converter).object.state.palette, [0xff000000, 0xffffffff]);
    commandsOf(run).dispose();
    run.close();
    assert.equal(await t.call(bitmap, 'CopyPixels', [0, 8, 8, pixels]), S_OK);
    assert.equal(t.u32(pixels), 0xffffffff);
    assert.equal(t.u32(pixels + 4), 0xff000000);
});

test('WIC returns the unpublished reference of every interface, including locks', async()=>{
    const t = setup();
    const factory = await t.factory();
    const format = t.guidAt(GUID.PixelFormat24bppBGR);
    const bitmap = await t.made(factory, 'CreateBitmap', [2, 1, format, 0]);
    const object = t.records.get(bitmap).object;
    const publish = t.vtables.publish;
    const out = t.block(4);
    const blocks = t.live.size;
    t.vtables.publish = ()=>0;
    assert.equal(await t.call(factory, 'CreateBitmap', [2, 1, format, 0, out]), 0x8007000e | 0);
    assert.equal(t.live.size, blocks);
    assert.equal(await t.call(bitmap, 'Lock', [0, 2, out]), 0x8007000e | 0);
    assert.equal(t.ptr(out), 0);
    assert.equal(object.refCount, 1);
    t.vtables.publish = ()=>{ throw new Error('publishing'); };
    await assert.rejects(t.call(bitmap, 'Lock', [0, 2, out]), /publishing/);
    assert.equal(object.refCount, 1);
    t.vtables.publish = publish;
    const lock = await t.made(bitmap, 'Lock', [0, 2]);
    t.records.get(lock).object.release();
    object.release();
    assert.equal(t.live.size, blocks - 1);
});

test('one WIC decoder accepts only one simultaneous initialization', async()=>{
    const t = setup();
    const f = await t.factory();
    const png = greyPng();
    const memory = t.block(png.length);
    t.guest.setBytes(memory, png);
    const stream = await t.made(f, 'CreateStream');
    assert.equal(await t.call(stream, 'InitializeFromMemory', [memory, png.length]), S_OK);
    const decoder = await t.made(f, 'CreateDecoder', [t.guidAt(GUID.ContainerFormatPng), 0]);
    const publish = t.vtables.publish;
    t.vtables.publish = ()=>0;
    assert.equal(await t.call(f, 'CreateDecoderFromStream', [stream, 0, 0, t.block(4)]),
        0x8007000e | 0);
    t.vtables.publish = publish;
    assert.equal(t.records.get(stream).object.refCount, 1);
    const first = t.call(decoder, 'Initialize', [stream, 0]);
    const second = t.call(decoder, 'Initialize', [stream, 0]);
    assert.deepEqual(await Promise.all([first, second]), [S_OK, WINCODEC.WRONGSTATE]);
    assert.equal(t.records.get(stream).object.refCount, 2);
    t.records.get(decoder).object.release();
    assert.equal(t.records.get(stream).object.refCount, 1);
});

test('an ICO thumbnail holds its decoder even when its frame has gone', async()=>{
    const t = setup();
    const run = await trackedRun();
    t.guest.run = run;
    const f = await t.factory();
    const memory = t.block(22 + 40 + 4 + 4);
    t.guest.setBytes(memory, Uint8Array.of(0, 0, 1, 0, 1, 0, 1, 1));
    t.guest.set32s(memory + 14, [48, 22, 40, 1, 2, 0x200001]);
    t.guest.setBytes(memory + 62, Uint8Array.of(1, 2, 3, 255));
    const stream = await t.made(f, 'CreateStream');
    assert.equal(await t.call(stream, 'InitializeFromMemory', [memory, 70]), S_OK);
    const decoder = await t.made(f, 'CreateDecoderFromStream', [stream, 0, 0]);
    const frame = await t.made(decoder, 'GetFrame', [0]);
    const thumb = await t.made(frame, 'GetThumbnail');
    const owner = t.records.get(decoder).object;
    owner.release();
    t.records.get(frame).object.release();
    assert.equal(owner.destroyed, false);
    assert.equal(run.count(), 1);
    const out = t.block(4);
    assert.equal(await t.call(thumb, 'CopyPixels', [0, 4, 4, out]), S_OK);
    assert.deepEqual([...t.guest.snapshot(out, 4)], [1, 2, 3, 255]);
    t.records.get(thumb).object.release();
    assert.equal(owner.destroyed, true);
    assert.equal(t.records.get(stream).object.refCount, 1);
    run.close();
});

test('WIC mapped bitmaps keep the full address through the final lock and roll back failed publish',
    async()=>{
        const base = 2 ** 32;
        const address = base + 0x2ffd;
        /** @type {number[]} */
        const released = [];
        let asyncMap = false;
        const t = setup(8, base, {
            mapSection: (/** @type {number} */ section, /** @type {number} */ offset,
                /** @type {number} */ size)=>
            {
                assert.deepEqual([section, offset, size], [41, 5, 16]);
                return asyncMap ? Promise.resolve(address) : address;
            },
            unmapSection: (/** @type {number} */ at)=>released.push(at),
        });
        const format = t.guidAt(GUID.PixelFormat32bppBGRA);
        const out = t.block(8);
        const args = [2, 2, format, 41, 8, 5];
        assert.equal(t.exports.WICCreateBitmapFromSection.handler([...args, out]), S_OK);
        const bitmap = t.ptr(out);
        const lock = await t.made(bitmap, 'Lock', [0, 1]);
        const data = t.block(8);
        assert.equal(await t.call(lock, 'GetDataPointer', [out, data]), S_OK);
        assert.equal(t.ptr(data), address);
        t.records.get(bitmap).object.release();
        assert.equal(released.length, 0);
        t.records.get(lock).object.release();
        assert.deepEqual(released, [address]);
        asyncMap = true;
        const mapped = ()=>t.exports.WICCreateBitmapFromSectionEx.handler([...args, 3, out]);
        assert.equal(await mapped(), S_OK);
        assert.equal(t.records.get(t.ptr(out)).object.state.address, address);
        t.records.get(t.ptr(out)).object.release();
        t.vtables.publish = ()=>0;
        assert.equal(await mapped(), 0x8007000e | 0);
        t.vtables.publish = ()=>{ throw new Error('publishing'); };
        await assert.rejects(async()=>mapped(), /publishing/);
        assert.deepEqual(released, [address, address, address, address]);
        assert.equal(t.live.size, 0);
    });

test('WIC returns an unpublished bitmap after a failed fill or failed pixel transfer', async()=>{
    const t = setup();
    const f = await t.factory();
    const data = t.block(16);
    const out = t.block(4);
    const args = [2, 2, t.guidAt(GUID.PixelFormat32bppBGRA), 8, 16, data];
    const make = ()=>t.call(f, 'CreateBitmapFromMemory', [...args, out]);
    const fill = t.guest.fill;
    t.guest.fill = ()=>{ throw new Error('filling bitmap'); };
    await assert.rejects(make, /filling bitmap/);
    assert.equal(t.live.size, 0);
    t.guest.fill = fill;
    const source = await t.made(f, 'CreateBitmapFromMemory', args);
    t.guest.copy = ()=>{ throw new Error('copying bitmap'); };
    await assert.rejects(make, /copying bitmap/);
    await assert.rejects(t.call(f, 'CreateBitmapFromSource', [source, 0, out]), /copying bitmap/);
    assert.equal(t.live.size, 1);
    t.records.get(source).object.release();
    assert.equal(t.live.size, 0);
});

test('WIC section copies preserve unread pixels and padding even across overlapping rows',
    async()=>{
        const base = 2 ** 32;
        const address = base + 0x6ffffd;
        const t = setup(8, base, { mapSection: ()=>address, unmapSection: ()=>1 });
        const g = t.guest;
        const out = t.block(8);
        const args = [3, 3, t.guidAt(GUID.PixelFormat8bppGray), 11, 3, 0, out];
        assert.equal(await t.exports.WICCreateBitmapFromSection.handler(args), S_OK);
        const bitmap = t.ptr(out);
        const original = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12);
        g.setBytes(address, original);
        g.snapshot = ()=>assert.fail('never gather a section in JS');
        const read = ()=>g.view(address, original.length);
        const copy = ()=>t.call(bitmap, 'CopyPixels', [0, 4, 11, address + 1]);
        const allocate = t.heap.allocate;
        t.heap.allocate = ()=>0;
        assert.equal(await copy(), 0x8007000e | 0);
        assert.deepEqual(read(), original);
        t.heap.allocate = allocate;
        const owned = await t.made(await t.factory(), 'CreateBitmapFromSource', [bitmap, 0]);
        assert.equal(t.live.size, 1);
        t.records.get(owned).object.release();
        assert.equal(await copy(), S_OK);
        assert.deepEqual([...read()], [1, 1, 2, 3, 5, 4, 5, 6, 9, 7, 8, 9]);
        assert.equal(t.live.size, 0);
        t.records.get(bitmap).object.release();
    });

test('WIC lends a fresh bitmap to a guest source but isolates a published destination', async()=>{
    const base = 2 ** 32;
    let fail = false;
    let written = 0;
    const t = setup(8, base, {
        /** @param {{ entry: number, args: number[] }} call */
        callGuest: async({ entry, args })=>{
            const [, at, stride, size, data] = args;
            if (entry === 3)
            {
                t.guest.set32(at, 2);
                t.guest.set32(stride, 2);
            }
            if (entry === 4)
            {
                t.guest.setGuid(at, GUID.PixelFormat8bppGray);
            }
            if (entry === 7)
            {
                assert.ok(data > base);
                assert.equal(size, 2 * stride);
                assert.equal(t.u32(at + 8), 2);
                written = data;
                t.guest.set16(data, 0x0201);
                await Promise.resolve();
                t.guest.set16(data + stride, 0x0403);
                return fail ? E_INVALIDARG : S_OK;
            }
            return entry === 6 ? E_INVALIDARG : S_OK;
        },
    });
    const g = t.guest;
    const f = await t.factory();
    const table = t.block(64);
    const foreign = t.block(8);
    g.setPtr(foreign, table);
    for (let slot = 1; slot <= 7; slot++)
    {
        g.setPtr(table + slot * 8, slot);
    }
    // A short row goes to what the crate is lent; no block of the guest's is copied whole.
    const { snapshot } = g;
    g.snapshot = (at, length, into, to)=>(into ? snapshot(at, length, into, to)
        : assert.fail('no guest snapshot'));
    const bitmap = await t.made(f, 'CreateBitmapFromSource', [foreign, 0]);
    assert.equal(written, t.records.get(bitmap).object.state.address);
    assert.deepEqual([...g.view(written, 8)], [1, 2, 0, 0, 3, 4, 0, 0]);
    t.records.get(bitmap).object.release();
    const out = t.block(8);
    fail = true;
    assert.equal(await t.call(f, 'CreateBitmapFromSource', [foreign, 0, out]), E_INVALIDARG);
    assert.equal(t.live.size, 0);
    const flip = await t.made(f, 'CreateBitmapFlipRotator');
    assert.equal(await t.call(flip, 'Initialize', [foreign, 8]), S_OK);
    const read = ()=>t.call(flip, 'CopyPixels', [0, 2, 4, out]);
    g.fill(out, 0xaa, 4);
    assert.equal(await read(), E_INVALIDARG);
    assert.equal(t.u32(out), 0xaaaaaaaa);
    assert.equal(t.live.size, 0);
    fail = false;
    assert.equal(await read(), S_OK);
    assert.equal(t.u32(out), 0x03040102);
    assert.equal(t.live.size, 0);
});

test('WIC releases conversion and scaling scratch on success, failed placement and write',
    async()=>{
        const t = setup();
        const run = await trackedRun();
        t.guest.run = run;
        commandsOf(run);
        const kept = run.count();
        const f = await t.factory();
        const input = t.block(4);
        t.guest.set32(input, 0xffffffff);
        const bitmap = await t.made(f, 'CreateBitmapFromMemory',
            [2, 2, t.guidAt(GUID.PixelFormat8bppGray), 2, 4, input]);
        const convert = await t.made(f, 'CreateFormatConverter');
        const target = t.guidAt(GUID.PixelFormat32bppBGRA);
        assert.equal(await t.call(convert, 'Initialize', [bitmap, target, 0, 0, 0, 0, 0]), S_OK);
        const scale = await t.made(f, 'CreateBitmapScaler');
        assert.equal(await t.call(scale, 'Initialize', [convert, 1, 1, 3]), S_OK);
        const out = t.block(4);
        const copy = ()=>t.call(scale, 'CopyPixels', [0, 4, 4, out]);
        const place = run.place;
        run.place = size=>{
            if (run.count() > kept)
            {
                throw new NoRoom('WIC', size, 'after');
            }
            return place(size);
        };
        assert.equal(await copy(), 0x8007000e | 0);
        assert.equal(run.count(), kept);
        assert.equal(t.u32(out), 0);
        run.place = place;
        const write = t.guest.writeInto;
        t.guest.setBytes = ()=>assert.fail('staged scaling output');
        t.guest.writeInto = (address, length)=>{
            assert.equal(address, out);
            assert.equal(length, 4);
            assert.ok(run.count() > kept);
            throw new Error('test output failure');
        };
        await assert.rejects(copy, /test output failure/);
        assert.equal(run.count(), kept);
        t.guest.writeInto = write;
        assert.equal(await copy(), S_OK);
        assert.equal(t.u32(out), 0xffffffff);
        commandsOf(run).dispose();
        run.close();
    });

test('a second WIC source fails with an HRESULT and leaves the first owned', ()=>{
    const { guest, heap, live } = setup();
    const access = { guest, heap, method: async()=>0 };
    const work = new PixelWork();
    const count = live.size;
    const at = work.input(access, 256);
    assert.throws(()=>work.input(access, 128),
        e=>e instanceof CodecError && e.hr === (0x8000ffff | 0));
    assert.equal(live.get(at), 256);
    work.dispose();
    assert.equal(live.size, count);
});
