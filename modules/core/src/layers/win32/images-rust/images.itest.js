/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../scripts/build-rust-bytes.mjs';
import { freshSpace } from '../../cache/testing.fixture.js';
import { block, encode, FLAT } from '../../media/internal/jpeg.fixture.js';
import { decodeJpeg } from '../../media/internal/jpeg.js';
import { png } from '../../media/internal/png.fixture.js';
import { guestOver, piecesVolume } from '../common/guest.fixture.js';
import { deviceRig } from '../d3dx9/device.fixture.js';
import { readImage } from '../d3dx9/images.js';
import { ImageError } from '../d3dx9/image-error.js';
import { ddsHeader } from '../d3dx9/dds.js';
import { FMT, isCopyable, isIndexed, isSupported, keptAsIs, layoutOf }
    from '../d3dx9/formats.js';
import { decodeTexels, encodeTexels } from '../d3dx9/reference/pixels.js';
import { createTextureFills } from '../d3dx9/fill-texture.js';
import { createTextureLoader, D3DX_DEFAULT } from '../d3dx9/texture.js';
import { createTextureTools, formatCandidates, shaderProfile, textureRequirements }
    from '../d3dx9/texture-tools.js';
import { createComRegistry } from '../ole32/objects.js';
import { alphaPresent, defaultConverts, FORMATS, premultiplyBgra, rowBytes }
    from '../windowscodecs/formats.js';
import { convertRow } from '../windowscodecs/reference/codecs.js';
import { medianCut } from '../windowscodecs/reference/median-cut.js';
import { scaled, turned } from '../windowscodecs/reference/geometry.js';
import { CodecError, cropRows, decodeContainer, sniff, WINCODEC }
    from '../windowscodecs/frames.js';
import { createWindowscodecs } from '../windowscodecs/functions.js';
import { INTERFACES } from '../windowscodecs/layout.js';
import { predefinedPalette } from '../windowscodecs/palettes.js';
import { conversionOf } from '../windowscodecs/sources.js';
import { IMAGES_32, IMAGES_64, SOURCE_SHA256 } from './images.bytes.js';
import { createImages } from './images.js';
import { ImageBytes } from '../../media/internal/encoded-image.js';
import { testRun } from '../../log/testing.fixture.js';

/** Where the files read for comparison have their planes. */
const IN_RUN = new ImageBytes(testRun);

const HIGH = 2 ** 32;
const SIZE = 32768;
const ROOM = 16384;
const IN = 513;
const OUT = 6147;
const PAL = 12001;
const TABLE = 13513;
const INVALID = 0x80070057 | 0;
const INVALID_CALL = 0x8876086c | 0;
const INVALID_DATA = 0x88760b59 | 0;

/** @typedef {ReturnType<typeof fixture>} Side */
/** @typedef {Record<string, number>} Fields */
/** @typedef {import('../windowscodecs/formats.js').PixelFormat} Format */
/** @typedef {import('../ole32/objects.js').ComInterface} Interface */

/** @param {import('@bottlify/cellar').MemoryHandle} run @param {number} at */
function fixture(run, at){
    const api = createImages(run);
    const f = api.layout;
    const all = new Uint8Array(run.memory.buffer, at, SIZE).fill(0xce);
    const words = new Uint32Array(all.buffer, at, f.WORDS);
    const data = all.subarray(0, ROOM);
    assert.equal(f.WORDS, f.result + 1);
    assert.ok(words.byteLength < IN);
    assert.equal(f.ADDRESS_BYTES, at >= HIGH ? 8 : 4);
    assert.deepEqual([f.lo, f.hi, f.bytes, f.present], [0, 1, 2, 3]);
    assert.deepEqual([f.src, f.dest, f.palette, f.table], [2, 6, 10, 14]);
    let seed = 0x357829cd;
    /** @param {number} n */
    const pick = n=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / HIGH * n);
    };
    /** @param {number} n */
    const bytes = n=>Uint8Array.from({ length: n }, ()=>pick(256));
    // cold: one reusable command and one allocation of guarded buffers per width.
    return { api, f, words, all, data, pick, bytes, place: at / 4, room: (at + ROOM) / 4 };
}

/** @param {Side} side @param {Fields} fields @param {Uint32Array} [target] */
function set({ words, f }, fields, target = words){
    for (const [name, value] of Object.entries(fields))
    {
        assert.ok(Object.hasOwn(f, name), name);
        target[f[name]] = value;
    }
}

/** @param {Side} side @param {string} name @param {Fields} [args] */
function begin(side, name, args = {}){
    side.words.fill(0);
    assert.ok(side.f[name], name);
    set(side, { version: side.f.VERSION, operation: side.f[name], ...args });
}

/** @param {Side} side @param {number} base @param {number} at @param {number} length */
function bind({ f, data, words }, base, at, length){
    const address = data.byteOffset + at;
    words[base + f.lo] = address >>> 0;
    words[base + f.hi] = Math.floor(address / HIGH);
    words[base + f.bytes] = length;
    words[base + f.present] = length;
}

/** @param {Side} side @param {Uint8Array} input @param {number} length @param {number} [at] */
function buffers(side, input, length, at = OUT){
    side.data.fill(0xcd, OUT - 3, PAL);
    side.data.set(input, IN);
    bind(side, side.f.src, IN, input.length);
    bind(side, side.f.dest, at, length);
}

/** @param {Side} side @param {number} status @param {number} [capacity] @param {number} [at] */
function refuse({ all, api, place, room }, status, capacity = SIZE - ROOM, at = room){
    const before = all.slice();
    for (let i = 0; i < 2; i++)
    {
        assert.equal(api.execute(place, at, capacity), status);
        assert.deepEqual(all, before);
    }
}

/** @param {Side} side @param {number} field @param {number} value @param {number} error */
function withhold(side, field, value, error){
    const old = side.words[field];
    side.words[field] = value;
    const before = side.all.slice();
    assert.equal(side.api.roomBytes(side.place), error);
    assert.deepEqual(side.all, before);
    refuse(side, error);
    side.words[field] = old;
}

/**
 * Compare every command and data byte, and keep the scratch suffix guarded.
 * @param {Side} side @param {Uint8Array} expected @param {Fields} [answers]
 * @param {number} [hr] @param {string} [label]
 */
function compare(side, expected, answers = {}, hr = 0, label = ''){
    const { api, all, place, room, data, f, words } = side;
    const before = all.slice();
    const need = api.roomBytes(place);
    assert.deepEqual(all, before);
    assert.ok(need >= 0 || need === hr, label + ' query ' + need);
    assert.ok(need <= SIZE - ROOM);
    if (need > 0)
    {
        refuse(side, f.NEED_ROOM, need - 1);
    }
    const result = expected.slice();
    set(side, answers, new Uint32Array(result.buffer, 0, words.length));
    assert.equal(api.execute(place, room, Math.max(0, need)), hr, label);
    assert.deepEqual(data, result, label);
    const end = ROOM + Math.max(0, need);
    assert.deepEqual(all.subarray(end), before.subarray(end), label);
    if (need > 0)
    {
        const after = all.slice();
        all.set(before);
        assert.equal(api.execute(place, room, need), hr, label);
        assert.deepEqual(all, after, label);
    }
}

/**
 * @param {Side} side @param {Uint8Array} packed @param {number} row
 * @param {number} [stride] @param {number} [at] @param {boolean} [reverse]
 */
function rows(side, packed, row, stride = row, at = OUT, reverse = false){
    const expected = side.data.slice();
    for (let i = 0; i < packed.length; i += row)
    {
        const y = (reverse ? packed.length - row - i : i) / row;
        expected.set(packed.subarray(i, i + row), at + y * stride);
    }
    return expected;
}

/** @param {number[]} values */
function dwords(values){
    const bytes = new Uint8Array(values.length * 4);
    const view = new DataView(bytes.buffer);
    values.forEach((v, i)=>view.setUint32(i * 4, v, true));
    return bytes;
}

/** @param {Side} side @param {Format} format @param {number} width */
function samples(side, format, width){
    const input = side.bytes(rowBytes(format, width));
    if (format.linear && format.codec)
    {
        const view = new DataView(input.buffer);
        const floats = format.name.endsWith('Float');
        for (let i = 0; i < input.length; i += floats ? 4 : 2)
        {
            if (floats)
            {
                view.setFloat32(i, (side.pick(1501) - 200) / 1000, true);
            }
            else
            {
                view.setUint16(i, side.pick(0x4100), true);
            }
        }
    }
    return input;
}

/**
 * Format operations have no scratch. A negative HRESULT may still specify outputs.
 * @param {Side} side @param {number} hr @param {Fields} outputs @param {string} label
 */
function formatAnswer(side, hr, outputs, label){
    const { all, api, place, words } = side;
    const expected = all.slice();
    assert.equal(api.roomBytes(place), hr, label);
    assert.deepEqual(all, expected, label);
    set(side, outputs, new Uint32Array(expected.buffer, 0, words.length));
    assert.equal(api.execute(place, 0, 0), hr, label);
    for (const [name, value] of Object.entries(outputs))
    {
        assert.equal(words[side.f[name]], value, label + ' ' + name);
    }
    assert.deepEqual(all, expected, label);
}

/** @param {Side} side @param {4 | 8} pointerSize */
async function formats(side, pointerSize){
    const { f, data, pick } = side;
    const { guest, call, make, records } = imaging(pointerSize);
    const converter = await make('CreateFormatConverter');
    assert.equal(FORMATS.length, 49);
    for (const [i, a] of FORMATS.entries())
    {
        guest.setGuid(128, a.guid);
        const bitmap = await make('CreateBitmap', [1, 1, 128, 0]);
        const pointer = await make('CreateComponentInfo', [128]);
        const info = records.get(pointer)?.object.interfaceFor(INTERFACES.IWICPixelFormatInfo2.iid);
        assert.ok(info);
        records.set(pointer, info);
        assert.equal(await call(pointer, 'GetBitsPerPixel', [200]), 0);
        assert.equal(await call(pointer, 'GetChannelCount', [204]), 0);
        assert.equal(await call(pointer, 'GetNumericRepresentation', [208]), 0);
        const numeric = a.indexed ? 1 : a.name.includes('FixedPoint') ? 4 : a.linear ? 5 : 2;
        assert.equal(guest.u32(200), a.bpp);
        assert.equal(guest.u32(204), a.channels);
        assert.equal(guest.u32(208), numeric);
        for (const [j, b] of FORMATS.entries())
        {
            const label = a.name + ' to ' + b.name;
            const from = i + 1;
            const to = j + 1;
            const marked = { from, to, result: 0xcccccccc, size: 12, count: 77,
                alpha: 7, mode: 5, representation: 9 };
            guest.setGuid(160, b.guid);
            guest.set32(192, marked.result);
            const canHr = await call(converter, 'CanConvert', [128, 160, 192]);
            const can = defaultConverts(a, b);
            assert.equal(canHr, can ? 0 : WINCODEC.UNSUPPORTEDPIXELFORMAT, label);
            assert.equal(guest.u32(192), Number(can), label);
            begin(side, 'WIC_CAN_CONVERT', marked);
            formatAnswer(side, canHr, { result: guest.u32(192) }, label + ' CanConvert');

            const hr = conversionOf(a.guid, b.guid);
            const metadata = { size: guest.u32(200), count: guest.u32(204),
                alpha: Number(a.alpha), mode: Number(a.indexed) + 2 * Number(a.linear),
                representation: guest.u32(208), result: guest.u32(192) };
            begin(side, 'WIC_FORMAT', marked);
            formatAnswer(side, hr, metadata, label + ' diagnostic');
            begin(side, 'WIC_INITIALIZE', marked);
            if (hr)
            {
                // This converter sees only rejected pairs, including 1bppIndexed to 64bppCMYK.
                const args = [bitmap, 160, 0, 0, 0, 0, 0];
                assert.equal(await call(converter, 'Initialize', args), hr, label);
                const sentinel = '{11111111-2222-3333-4444-555555555555}';
                guest.setGuid(224, sentinel);
                assert.equal(await call(converter, 'GetPixelFormat', [224]),
                    WINCODEC.WRONGSTATE, label);
                assert.equal(guest.guid(224), sentinel, label);
                const before = side.all.slice();
                assert.equal(side.api.roomBytes(side.place), hr, label);
                assert.deepEqual(side.all, before, label);
                refuse(side, hr);
            }
            else
            {
                formatAnswer(side, hr, metadata, label + ' Initialize');
            }

            const width = 1 + pick(9);
            const source = samples(side, a, width);
            const size = rowBytes(b, width);
            const palette = Array.from({ length: a.indexed ? 2 ** a.bpp : 0 }, ()=>pick(HIGH));
            const table = Array.from({ length: b.indexed ? 2 ** b.bpp : 0 }, ()=>pick(HIGH));
            begin(side, 'WIC_CONVERT', { from, to, width, height: 1, size, columns: width,
                rows: 1, pitch: source.length + 2, stride: size + 5, dither: pick(10),
                entries: palette.length, count: table.length });
            buffers(side, source, size);
            data.set(dwords(palette), PAL);
            data.set(dwords(table), TABLE);
            bind(side, f.palette, PAL, palette.length * 4);
            bind(side, f.table, TABLE, table.length * 4);
            if (hr)
            {
                refuse(side, hr);
                continue;
            }
            const result = convertRow(a, b, source, width, palette, table);
            compare(side, rows(side, result, size), {}, 0, label);
        }
    }
    for (const operation of ['WIC_FORMAT', 'WIC_INITIALIZE'])
    {
        begin(side, operation, { from: 17, to: 14, size: 77, result: 99 });
        withhold(side, f.from, 0x10011, WINCODEC.UNSUPPORTEDOPERATION);
        withhold(side, f.to, 0x1000e, WINCODEC.COMPONENTNOTFOUND);
        compare(side, data.slice(), { size: 32, count: 4, alpha: 1, representation: 2, result: 1 });
    }
    for (const [from, mode, mask] of [[11, 2, 0x7c00], [12, 1, 0x7e0], [13, 3, 0x8000],
        [16, 2, 0xff0000], [43, 2, 0x3ff00000]])
    {
        const size = from <= 13 ? 2 : 4;
        begin(side, 'WIC_MASK', { from, mode, size });
        bind(side, f.dest, OUT, size);
        compare(side, rows(side, dwords([mask]).slice(0, size), size), { result: size });
        set(side, { size: size - 1, result: 0 });
        compare(side, data.slice(), { result: size }, INVALID);
    }
}

/** @param {Side} side */
async function geometry(side){
    const { f, data, pick } = side;
    for (const from of [1, 2, 3, 4, 5, 8, 12, 14, 17, 18, 22, 25, 30, 33, 39, 43, 47])
    {
        const format = FORMATS[from - 1];
        const width = 9;
        const height = 5;
        const pitch = rowBytes(format, width) + 3;
        const bytes = side.bytes(height * pitch);
        for (let y = 0; y < height; y++)
        {
            bytes.set(samples(side, format, width), y * pitch);
        }
        for (const scale of [false, true])
        {
            for (const mode of scale ? [0, 1, 2, 3] : [0, 1, 2, 3, 8, 9, 10, 17, 19, 27])
            {
                const dw = scale ? 4 : mode & 1 ? height : width;
                const dh = scale ? 7 : mode & 1 ? width : height;
                const rect = { x: 1, y: 1, width: dw - 1, height: dh - 2 };
                const size0 = { width, height };
                const expected = scale ? scaled(format, bytes, pitch, size0,
                    { width: dw, height: dh }, mode, rect)
                    : turned(format, bytes, pitch, size0, mode, rect);
                const row = rowBytes(format, rect.width);
                const stride = row + pick(5);
                const size = (rect.height - 1) * stride + row;
                begin(side, scale ? 'WIC_SCALE' : 'WIC_FLIP', { ...rect, columns: width,
                    rows: height, scaled_width: dw, scaled_height: dh, pitch, mode, from,
                    to: from, stride, size });
                const at = mode === 1 ? IN + 3 : OUT;
                buffers(side, bytes, size, at);
                withhold(side, f.src + f.present, 0, f.NEED_SRC);
                withhold(side, f.dest + f.present, size - 1, f.NEED_DEST);
                compare(side, rows(side, expected, row, stride, at), {}, 0, format.name);
            }
        }
    }
    const input = Uint8Array.of(0, 0, 255, 0, 40, 60, 90, 255, 200, 30, 5, 128);
    for (const mode of [0, 3])
    {
        const rect = { x: 0, y: 0, width: 1, height: 1 };
        const value = scaled(FORMATS[16], input, 12, { width: 3, height: 1 },
            { width: 1, height: 1 }, mode, rect);
        begin(side, 'WIC_SCALE', { ...rect, columns: 3, rows: 1, scaled_width: 1,
            scaled_height: 1, pitch: 12, stride: 4, size: 4, mode, from: 17, to: 17 });
        buffers(side, input, 4);
        compare(side, rows(side, value, 4));
    }
    begin(side, 'PREMULTIPLY', { columns: 3, rows: 1, width: 3, height: 1, size: 12,
        pitch: 12, stride: 12, from: 17, to: 17 });
    buffers(side, input, 12, IN);
    const values = new DataView(input.buffer);
    const out = dwords([0, 4, 8].map(i=>premultiplyBgra(values.getUint32(i, true))));
    compare(side, rows(side, out, 12, 12, IN));
    for (let offset = 0; offset < input.length; offset++)
    {
        const part = input.slice(offset, offset + 3);
        begin(side, 'SCAN_ALPHA', { offset, size: part.length });
        data.set(part, IN);
        bind(side, f.src, IN, part.length);
        withhold(side, f.src + f.present, part.length - 1, f.NEED_SRC);
        compare(side, data.slice(), { alpha: Number(alphaPresent(false, offset, part)) });
    }
}

/** @param {Side} side */
function palettes(side){
    const { data, f, pick } = side;
    for (let mode = 2; mode <= 12; mode++)
    {
        for (const alpha of [0, 1])
        {
            const colors = predefinedPalette(mode, !!alpha);
            assert.ok(colors);
            const bytes = dwords(colors);
            begin(side, 'PREDEFINED', { mode, alpha });
            bind(side, f.dest, OUT, bytes.length);
            withhold(side, f.dest + f.present, bytes.length - 1, f.NEED_DEST);
            compare(side, rows(side, bytes, bytes.length), { result: colors.length });
            begin(side, 'PALETTE_INFO', { mode, entries: colors.length });
            bind(side, f.palette, OUT, bytes.length);
            const flags = Number(mode === 2) + 2 * Number(mode === 2 || mode >= 10)
                + 4 * Number(colors.includes(0));
            compare(side, data.slice(), { result: flags });
        }
    }
    // A one-colour box and a split down to singletons, both with no destination table.
    const colors = [0xff112233, 0xff122334, 0xffc08001, 0x7f00aa55];
    for (const from of [17, 2])
    {
        const encoded = from === 17 ? dwords(colors) : Uint8Array.of(0x1b);
        const pixels = convertRow(FORMATS[from - 1], FORMATS[16], encoded, 4, colors, null);
        for (const count of [1, 4, 256])
        {
            const palette = medianCut(pixels, count, false);
            const expected = dwords(palette);
            begin(side, 'MEDIAN', { from, columns: 4, rows: 1, pitch: encoded.length,
                entries: from === 2 ? colors.length : 0, count });
            buffers(side, encoded, 4 * count);
            assert.equal(side.words[f.table + f.bytes], 0);
            if (from === 2)
            {
                data.set(dwords(colors), PAL);
                bind(side, f.palette, PAL, 16);
                withhold(side, f.palette + f.present, 15, f.NEED_PALETTE);
            }
            withhold(side, f.dest + f.present, 4 * count - 1, f.NEED_DEST);
            compare(side, rows(side, expected, expected.length), { result: palette.length });
        }
    }
    for (let i = 0; i < 80; i++)
    {
        const columns = 1 + pick(15);
        const height = 1 + pick(7);
        const count = 2 + pick(60);
        const alpha = i % 3;
        const pixels = side.bytes(columns * height * 4);
        for (let j = 0; j < pixels.length; j += 4)
        {
            pixels[j + 2] &= 0xc0;
            if (i === 1)
            {
                pixels[j + 3] = 0;
            }
        }
        const palette = medianCut(pixels, count - Number(alpha === 2), alpha === 1);
        if (alpha === 2)
        {
            palette.push(0);
        }
        const bytes = dwords(palette);
        begin(side, 'MEDIAN', { from: 17, columns, rows: height, pitch: columns * 4,
            count, alpha });
        buffers(side, pixels, count * 4);
        withhold(side, f.src + f.present, pixels.length - 1, f.NEED_SRC);
        compare(side, rows(side, bytes, bytes.length), { result: palette.length });
        const key = pick(HIGH);
        const texel = dwords([key]);
        const [result] = convertRow(FORMATS[16], FORMATS[3], texel, 1, null, palette);
        begin(side, 'NEAREST', { entries: palette.length, key });
        bind(side, f.palette, OUT, bytes.length);
        withhold(side, f.palette + f.present, bytes.length - 1, f.NEED_PALETTE);
        compare(side, data.slice(), { result });
    }
}

/** Real WIC methods with an owned bitmap and a converter. @param {4 | 8} width */
function imaging(width){
    const memory = new Uint8Array(1 << 20);
    const guest = guestOver(memory, width);
    /** @type {Map<number, Interface>} */
    const records = new Map();
    let next = 0x10000;
    /** @param {number} size */
    const allocate = size=>{
        const at = next;
        next += (size + 15) & ~15;
        return at;
    };
    /** @typedef {import('../windowscodecs/kit.js').CodecsHost} Host */
    const api = createWindowscodecs({
        guest, registry: createComRegistry(), heap: { allocate, free: ()=>{} },
        currentThread: ()=>undefined, callGuest: async()=>assert.fail('foreign WIC object'),
        files: /** @type {Host['files']} */ (/** @type {unknown} */ (piecesVolume({}))),
        objectAt: at=>records.get(at)?.object,
        vtables: { publish(object, iid){
            const record = object.interfaceFor(iid);
            if (!record)
            {
                return 0;
            }
            const at = allocate(width);
            records.set(at, record);
            return at;
        } },
    });
    /** @param {number} pointer @param {string} name @param {number[]} args */
    const call = async(pointer, name, args)=>{
        const record = records.get(pointer);
        assert.ok(record);
        const method = record.methods.find(m=>m.name === name);
        assert.ok(method?.invoke, name);
        return (await method.invoke(record.object, args)) | 0;
    };
    assert.equal(api.WICCreateImagingFactory_Proxy.handler([0x237, 64]), 0);
    const factory = guest.ptr(64);
    /** @param {string} name @param {number[]} [args] */
    const make = async(name, args = [])=>{
        assert.equal(await call(factory, name, [...args, 80]), 0);
        return guest.ptr(80);
    };
    // cold: one COM registry for the JS reference at this width.
    return { memory, guest, call, make, records };
}

/** @param {Side} side @param {4 | 8} width */
async function copyPixels(side, width){
    const { memory, guest, call, make, records } = imaging(width);
    const { data, f } = side;
    for (const [i, format] of FORMATS.entries())
    {
        guest.setGuid(128, format.guid);
        const pointer = await make('CreateComponentInfo', [128]);
        const info = records.get(pointer)?.object.interfaceFor(INTERFACES.IWICPixelFormatInfo.iid);
        assert.ok(info);
        records.set(pointer, info);
        for (let mode = 0; mode < format.channels; mode++)
        {
            const size = rowBytes(format, 1);
            const hr = await call(pointer, 'GetChannelMask', [mode, size, 256, 200]);
            assert.equal(hr, 0);
            begin(side, 'WIC_MASK', { from: i + 1, mode, size });
            bind(side, f.dest, OUT, size);
            withhold(side, f.dest + f.present, size - 1, f.NEED_DEST);
            compare(side, rows(side, memory.slice(256, 256 + size), size),
                { result: guest.u32(200) }, hr, format.name);
        }
    }
    for (const from of [1, 2, 3])
    {
        const format = FORMATS[from - 1];
        const columns = 32 / format.bpp;
        const rect = { x: 8 / format.bpp + 1, y: 1, width: 16 / format.bpp - 1, height: 3 };
        guest.setGuid(128, format.guid);
        guest.set32s(160, [rect.x, rect.y, rect.width, rect.height]);
        const bitmap = await make('CreateBitmap', [columns, 5, 128, 0]);
        const state = /** @type {{address: number, stride: number}} */ (
            records.get(bitmap)?.object.state);
        assert.equal(state.stride, 4);
        for (const [at, stride] of [[3, 5], [6, 3], [8, 2]])
        {
            const input = side.bytes(20);
            const size = 2 * stride + 2;
            memory.set(input, state.address);
            begin(side, 'WIC_CONVERT', { from, to: from, columns, rows: 5, pitch: 4,
                ...rect, stride, size });
            buffers(side, input, size, IN + at);
            const args = [160, stride, size - 1, state.address + at];
            const error = await call(bitmap, 'CopyPixels', args);
            assert.equal(error, INVALID);
            assert.deepEqual(memory.slice(state.address, state.address + 20), input);
            withhold(side, f.size, size - 1, error);
            withhold(side, f.src + f.present, 14, f.NEED_SRC);
            args[2]++;
            const answer = await call(bitmap, 'CopyPixels', args);
            assert.equal(answer, 0);
            const expected = rows(side, cropRows(input, 4, format.bpp, rect), 2, stride, IN + at);
            assert.deepEqual(expected.slice(IN, IN + 20),
                memory.slice(state.address, state.address + 20));
            compare(side, expected, {}, answer);
        }
    }
    const input = side.bytes(3 * 28);
    memory.set(input, 256);
    guest.setGuid(128, FORMATS[16].guid);
    const bitmap = await make('CreateBitmapFromMemory', [7, 3, 128, 28, 84, 256]);
    // A failed Initialize leaves the same converter available for a retry. CanConvert
    // has its own output pointer and a more restrictive set of formats.
    const probe = await make('CreateFormatConverter');
    for (const to of [40, 0, 30])
    {
        const guid = to ? FORMATS[to - 1].guid : '{00000000-0000-0000-0000-000000000000}';
        guest.setGuid(160, guid);
        guest.set32(192, 0xabababab);
        const can = await call(probe, 'CanConvert', [128, 160, 192]);
        assert.equal(can, WINCODEC.UNSUPPORTEDPIXELFORMAT);
        assert.equal(guest.u32(192), 0);
        begin(side, 'WIC_CAN_CONVERT', { from: 17, to, result: 0xabababab, size: 77 });
        assert.equal(side.api.roomBytes(side.place), can);
        compare(side, data.slice(), { result: guest.u32(192) }, can);

        const args = [bitmap, 160, 0, 0, 0, 0, 0];
        const hr = await call(probe, 'Initialize', args);
        assert.equal(hr, conversionOf(FORMATS[16].guid, guid));
        begin(side, 'WIC_INITIALIZE', { from: 17, to, count: 11, result: 99, size: 123,
            mode: 9, representation: 6 });
        memory.fill(0x7d, 208, 224);
        if (to !== 30)
        {
            assert.equal(hr, to ? WINCODEC.UNSUPPORTEDOPERATION : WINCODEC.COMPONENTNOTFOUND);
            assert.equal(await call(probe, 'Initialize', args), hr);
            assert.equal(await call(probe, 'GetPixelFormat', [208]), WINCODEC.WRONGSTATE);
            assert.deepEqual(memory.slice(208, 224), new Uint8Array(16).fill(0x7d));
            const before = side.all.slice();
            assert.equal(side.api.roomBytes(side.place), hr);
            assert.deepEqual(side.all, before);
            refuse(side, hr);
        }
        else
        {
            assert.equal(hr, 0);
            assert.equal(await call(probe, 'GetPixelFormat', [208]), 0);
            assert.equal(guest.guid(208), guid);
            compare(side, data.slice(), { size: 32, count: 4, alpha: 1, mode: 0,
                representation: 2, result: 0 }, hr);
        }
    }
    guest.setGuid(128, FORMATS[2].guid);
    for (const dither of [0, 1, 4, 8, 0xffff])
    {
        const converter = await make('CreateFormatConverter');
        assert.equal(await call(converter, 'Initialize', [bitmap, 128, dither, 0, 0, 0, 1]), 0);
        const palette = await make('CreatePalette');
        assert.equal(await call(converter, 'CopyPalette', [palette]), 0);
        assert.equal(await call(palette, 'GetColors', [16, 512, 600]), 0);
        const count = guest.u32(600);
        begin(side, 'MEDIAN', { from: 17, columns: 7, rows: 3, pitch: 28, count: 16 });
        buffers(side, input, 64, TABLE);
        assert.ok(count > 0);
        const colors = memory.slice(512, 512 + count * 4);
        compare(side, rows(side, colors, colors.length, colors.length, TABLE), { result: count });
        begin(side, 'WIC_CONVERT', { from: 17, to: 3, dither, count, columns: 7, rows: 3,
            width: 7, height: 3, pitch: 28, stride: 6, size: 16 });
        buffers(side, input, 16);
        bind(side, f.table, TABLE, colors.length);
        withhold(side, f.table + f.present, colors.length - 1, f.NEED_TABLE);
        memory.fill(0xcd, 640, 656);
        const hr = await call(converter, 'CopyPixels', [0, 6, 16, 640]);
        assert.equal(hr, 0);
        const expected = data.slice();
        expected.set(memory.slice(640, 656), OUT);
        compare(side, expected, {}, hr);
    }
}

const DX = Object.values(FMT).filter(isSupported);
const COPY_ONLY = [31, 35, 111, 112, 113, 114, 115, 116];

/** @param {Side} side */
function texels(side){
    const { f, pick } = side;
    // No contributing texels, one repeated colour, then an axis with negative covariance.
    for (const values of [[0x7f012345], [0xff123456],
        [0xffec0431, 0xff8a809c, 0xff29e092, 0xff01fec0]])
    {
        const bgra = dwords(values);
        for (const to of [FMT.DXT1, FMT.DXT3, FMT.DXT5])
        {
            const width = values.length;
            const packed = encodeTexels(to, bgra, width, 1);
            begin(side, 'TEXELS', { from: 21, to, width, height: 1, columns: width, rows: 1,
                pitch: bgra.length, stride: packed.length });
            buffers(side, bgra, packed.length);
            compare(side, rows(side, packed, packed.length));
        }
    }
    for (const from of DX)
    {
        for (const to of DX)
        {
            const width = 1 + pick(9);
            const height = 1 + pick(8);
            const a = layoutOf(from, width, height);
            const b = layoutOf(to, width, height);
            const pitch = a.rowBytes + pick(5);
            const stride = b.rowBytes + pick(7);
            const input = side.bytes(a.rowBytes * a.rows);
            const decoded = decodeTexels(from, input, width, height);
            const expected = encodeTexels(to, decoded, width, height);
            const source = side.bytes((a.rows - 1) * pitch + a.rowBytes);
            for (let y = 0; y < a.rows; y++)
            {
                source.set(input.subarray(y * a.rowBytes, (y + 1) * a.rowBytes),
                    (a.rows - y - 1) * pitch);
            }
            const size = (b.rows - 1) * stride + b.rowBytes;
            const at = pick(5) === 0 ? IN + 2 : OUT;
            begin(side, 'TEXELS', { from, to, width, height, pitch, stride, columns: width,
                rows: height, bottom_up: 1, reversed: 1 });
            buffers(side, source, size, at);
            withhold(side, f.src + f.present, source.length - 1, f.NEED_SRC);
            withhold(side, f.dest + f.present, size - 1, f.NEED_DEST);
            compare(side, rows(side, expected, b.rowBytes, stride, at, true), {}, 0,
                from + ' to ' + to);
        }
    }
    for (const from of [...DX, ...COPY_ONLY])
    {
        const { rowBytes: row, rows: h } = layoutOf(from, 3, 5);
        const input = side.bytes(row * h);
        const size = input.length + 2 * (h - 1);
        begin(side, 'SURFACE', { from, to: from, width: 3, height: 5, columns: 3, rows: 5,
            pitch: row, stride: row + 2 });
        buffers(side, input, size, IN + 1);
        compare(side, rows(side, input, row, row + 2, IN + 1));
        if (COPY_ONLY.includes(from))
        {
            set(side, { key: 1 });
            refuse(side, INVALID_CALL);
        }
    }
    const colors = side.bytes(1024);
    const input = Uint8Array.of(0, 17, 255);
    begin(side, 'TEXELS', { from: 41, to: 21, width: 3, height: 1, columns: 3, rows: 1,
        pitch: 3, stride: 12 });
    buffers(side, input, 12);
    side.data.set(colors, PAL);
    bind(side, f.palette, PAL, 1024);
    withhold(side, f.palette + f.present, 1023, f.NEED_PALETTE);
    compare(side, rows(side, decodeTexels(41, input, 3, 1, colors), 12));
    set(side, { operation: f.SURFACE });
    refuse(side, INVALID_CALL);
}

/** @param {Side} side */
function requirements(side){
    const { f, data, pick } = side;
    for (const from of [...DX, ...COPY_ONLY, 27, 29, 40, 41, 52, 778])
    {
        const expected = formatCandidates(from);
        begin(side, 'CANDIDATES', { from });
        const bytes = dwords(expected);
        bind(side, f.dest, OUT, bytes.length);
        withhold(side, f.dest + f.present, bytes.length - 1, f.NEED_DEST);
        compare(side, rows(side, bytes, bytes.length), { result: expected.length }, 0,
            'candidates ' + from);
    }
    for (let i = 0; i < 128; i++)
    {
        const widths = [D3DX_DEFAULT, 0, 1, 3, 127, 4097, 0xfffffffe];
        const width = widths[pick(widths.length)];
        const height = widths[pick(widths.length)];
        const usage = [0, 0x400, D3DX_DEFAULT][pick(3)];
        const format = [0, 21, FMT.DXT1, FMT.DXT5, D3DX_DEFAULT][pick(5)];
        const levels = [0, 1, 3, 33, D3DX_DEFAULT][pick(5)];
        const caps = [0, 2, 32, 0x102, 0x122][pick(5)];
        const maxWidth = 1 + pick(4096);
        const maxHeight = 1 + pick(4096);
        const value = textureRequirements({ width, height, usage, format, levels },
            { textureCaps: caps, maxWidth, maxHeight });
        begin(side, 'REQUIREMENTS', { width, height, usage, to: format, levels, kind: 3,
            caps, max_width: maxWidth, max_height: maxHeight });
        compare(side, data.slice(), { width: value.width, height: value.height, depth: 1,
            usage: value.usage, levels: value.levels, to: value.format });
    }
    for (const kind of [0, 1])
    {
        for (const from of [0, 0xfffe0101, 0x104, 0x200, 0x2ff, 0x300, 0x301])
        {
            begin(side, 'PROFILE', { from, kind });
            const name = shaderProfile(kind ? 'ps' : 'vs', from);
            const result = name ? Number(name[3]) * 256 + Number(name[5]) : 0;
            compare(side, data.slice(), { result });
        }
    }
    begin(side, 'REQUIREMENTS', { kind: 3, usage: 8 });
    refuse(side, INVALID_CALL);
    begin(side, 'REQUIREMENTS', { kind: 3, caps: 2, width: 0xfffffffe, height: 1 });
    refuse(side, f.UNSUPPORTED);
}

/** @typedef {ReturnType<typeof deviceRig>} Device */
/** @param {Device} rig @param {number} surface */
function levelBytes(rig, surface){
    const { format, width, height, pitch, data, locked } = rig.objects.get(surface);
    assert.equal(locked, false);
    return rig.memory.slice(data, data + pitch * layoutOf(format, width, height).rows);
}

/** @param {Side} side @param {Device} rig */
async function filters(side, rig){
    const tools = createTextureTools(rig.host);
    for (const from of [21, 22, 23, 28, 36, 63, FMT.DXT1, FMT.DXT3, FMT.DXT5])
    {
        for (const mode of [1, 2, 3, 4, 5, 0x10002, D3DX_DEFAULT])
        {
            const columns = from === 21 ? 3 : 7;
            const height = from === 21 ? 1 : 5;
            const texture = rig.texture(columns, height, 0, 0, from, 1);
            const levels = /** @type {number[]} */ (rig.objects.get(texture).surfaces);
            const top = rig.objects.get(levels[0]);
            const input = from === 21
                ? Uint8Array.of(0, 0, 255, 0, 40, 60, 90, 255, 200, 30, 5, 128)
                : side.bytes(levelBytes(rig, levels[0]).length);
            rig.memory.set(input, top.data);
            const answer = await rig.call(tools.D3DXFilterTexture,
                [texture, 0, D3DX_DEFAULT, mode]);
            assert.equal(answer, 0);
            const result = Uint8Array.from(levels.slice(1).flatMap(n=>[...levelBytes(rig, n)]));
            begin(side, 'FILTER', { kind: 3, columns, rows: height, from, mode,
                pitch: top.pitch, levels: levels.length, level: D3DX_DEFAULT });
            buffers(side, input, result.length);
            withhold(side, side.f.dest + side.f.present, result.length - 1, side.f.NEED_DEST);
            compare(side, rows(side, result, result.length), { result: levels.length, to: from,
                size: result.length, width: columns, height }, answer, 'filter ' + mode);
            if (from === 21)
            {
                // The raw 0xffffffff above and the explicit zero here have identical outputs.
                begin(side, 'FILTER', { kind: 3, columns, rows: height, from, mode,
                    pitch: top.pitch, levels: levels.length, level: 0 });
                buffers(side, input, result.length);
                compare(side, rows(side, result, result.length), { result: levels.length,
                    to: from, size: result.length, width: columns, height }, answer);
            }
            assert.deepEqual(levelBytes(rig, levels[0]), input);
        }
    }
    const texture = rig.texture(3, 1, 2, 0, 21, 1);
    for (const [level, mode] of [[0, 0], [1, 6], [2, 5], [0x10000, 5], [0xfffffffe, 2]])
    {
        const hr = await rig.call(tools.D3DXFilterTexture, [texture, 0, level, mode]);
        assert.equal(hr | 0, INVALID_CALL);
        begin(side, 'FILTER', { kind: 3, columns: 3, rows: 1, from: 21, mode,
            pitch: 12, levels: 2, level });
        refuse(side, hr | 0);
    }
}

/** D3DX's fills by the program's own function. @param {Device['host']} host */
const fillsOf = host=>createTextureFills(host, ()=>null);

/** @param {Side} side @param {Device} rig */
async function fills(side, rig){
    const { f, data } = side;
    const width = 5;
    const height = 3;
    const size = 32 * width * height;
    for (const to of [21, 23, 26, 51, 111, 112, 113, 114, 115, 116, FMT.DXT1, FMT.DXT5])
    {
        const texture = rig.texture(width, height, 1, 0, to, 1);
        const ref = new Uint8Array(size);
        const answers = new Uint8Array(size);
        let count = 0;
        const fill = rig.guestFunction(([out, coord, scale])=>{
            const at = count++ * 32;
            ref.set(rig.memory.subarray(out, out + 16), at);
            ref.set(rig.memory.subarray(coord, coord + 8), at + 16);
            ref.set(rig.memory.subarray(scale, scale + 8), at + 24);
            const [u, v] = rig.floats(coord, 2);
            rig.putFloats(out, [u, v, -2, count % 2 ? 70000 : 0.25]);
            answers.set(rig.memory.subarray(out, out + 16), at);
            return 0;
        });
        const hr = await rig.call(fillsOf(rig.host).D3DXFillTexture, [texture, fill, 0]);
        assert.equal(hr, 0);
        assert.equal(count, width * height);
        begin(side, 'FILL_PLAN', { kind: 3, to, width, height });
        bind(side, f.dest, IN, size);
        withhold(side, f.dest + f.present, size - 1, f.NEED_DEST);
        compare(side, rows(side, ref, size, size, IN), { result: 32 });
        for (let i = 0; i < size; i += 32)
        {
            data.set(answers.subarray(i, i + 16), IN + i);
        }
        const level = rig.objects.get(texture).surfaces[0];
        const bytes = levelBytes(rig, level);
        const { rowBytes: row, rows: height0 } = layoutOf(to, width, height);
        begin(side, 'FILL_PACK', { to, width, height, columns: width, rows: height, mode: 32,
            pitch: width * 32, stride: row + 5 });
        bind(side, f.src, IN, size);
        bind(side, f.dest, OUT, bytes.length + 5 * (height0 - 1));
        withhold(side, f.src + f.present, size - 17, f.NEED_SRC);
        compare(side, rows(side, bytes, row, row + 5), {}, hr, 'fill ' + to);
    }
    const texture = rig.texture(1, 1, 1, 0, 35, 1);
    const fill = rig.guestFunction(()=>assert.fail('unsupported fill'));
    const hr = await rig.call(fillsOf(rig.host).D3DXFillTexture, [texture, fill, 0]);
    assert.equal(hr | 0, INVALID_CALL);
    begin(side, 'FILL_PLAN', { kind: 3, to: 35, width: 1, height: 1 });
    refuse(side, hr | 0);
}

/** @param {Side} side @param {Device} rig */
async function cubesAndVolumes(side, rig){
    const { memory, device, objects, host } = rig;
    const tools = createTextureTools(host);
    const at = rig.heap.allocate(20);
    const sizes = new Uint32Array(memory.buffer, at, 5);
    sizes.set([100, 0, 21]);
    const cubeHr = await rig.call(tools.D3DXCheckCubeTextureRequirements,
        [device, at, at + 4, 0, at + 8, 1]);
    assert.equal(cubeHr, 0);
    begin(side, 'REQUIREMENTS', { kind: 5, width: 100, caps: 0x60000, to: 21,
        max_width: 4096, max_height: 4096 });
    compare(side, side.data.slice(), { width: sizes[0], height: sizes[0], depth: 1,
        levels: sizes[1], to: sizes[2] }, cubeHr);
    sizes.set([100, 20, 3, D3DX_DEFAULT, 0]);
    const volumeHr = await rig.call(tools.D3DXCheckVolumeTextureRequirements,
        [device, at, at + 4, at + 8, at + 12, 0, at + 16, 1]);
    assert.equal(volumeHr, 0);
    begin(side, 'REQUIREMENTS', { kind: 4, width: 100, height: 20, depth: 3,
        levels: D3DX_DEFAULT, caps: 0x60000, max_depth: 64 });
    compare(side, side.data.slice(), { width: sizes[0], height: sizes[1], depth: sizes[2],
        levels: sizes[3], to: sizes[4] }, volumeHr);

    const cube = rig.cubeTexture(8, 4, 0, 21, 1);
    const faces = /** @type {number[][]} */ (objects.get(cube).faces);
    for (const face of faces)
    {
        memory.set(side.bytes(64), objects.get(face[1]).data);
    }
    const filtered = await rig.call(tools.D3DXFilterTexture, [cube, 0, 1, 5]);
    assert.equal(filtered, 0);
    for (const face of faces)
    {
        begin(side, 'FILTER', { kind: 5, columns: 4, rows: 4, from: 21, mode: 5,
            pitch: 16, levels: 4, level: 1 });
        const out = Uint8Array.from(face.slice(2).flatMap(n=>[...levelBytes(rig, n)]));
        buffers(side, levelBytes(rig, face[1]), out.length, IN + 4);
        compare(side, rows(side, out, out.length, out.length, IN + 4), { width: 4,
            height: 4, to: 21, result: 3, size: out.length }, filtered);
    }

    assert.equal(await rig.call(tools.D3DXCreateVolumeTexture,
        [device, 2, 2, 2, 1, 0, 21, 1, at]), 0);
    const volume = host.guest.ptr(at);
    const planned = new Uint8Array(320);
    const answers = new Uint8Array(320);
    let pos = 0;
    const fill = rig.guestFunction(([out, coord, scale])=>{
        planned.set(memory.subarray(out, out + 16), pos);
        planned.set(memory.subarray(coord, coord + 12), pos + 16);
        planned.set(memory.subarray(scale, scale + 12), pos + 28);
        rig.putFloats(out, [...rig.floats(coord, 3), 1]);
        answers.set(memory.subarray(out, out + 16), pos);
        pos += 40;
        return 0;
    });
    const filled = await rig.call(fillsOf(host).D3DXFillVolumeTexture, [volume, fill, 0]);
    assert.equal(filled, 0);
    assert.equal(pos, 320);
    const level = objects.get(objects.get(volume).levels[0]);
    assert.equal(level.locked, false);
    for (const slice of [0, 1])
    {
        const start = slice * 160;
        begin(side, 'FILL_PLAN', { kind: 4, width: 2, height: 2, depth: 2, slice, to: 21 });
        bind(side, side.f.dest, IN, 160);
        withhold(side, side.f.slice, 2, INVALID_CALL);
        compare(side, rows(side, planned.slice(start, start + 160), 160, 160, IN),
            { result: 40 });
        begin(side, 'FILL_PACK', { to: 21, width: 2, height: 2, columns: 2, rows: 2,
            mode: 40, pitch: 80, stride: 8 });
        buffers(side, answers.slice(start, start + 160), 16);
        const source = level.data + level.slicePitch * slice;
        compare(side, rows(side, memory.slice(source, source + 16), 8), {}, filled);
    }
    const hr = await rig.call(tools.D3DXFilterTexture, [volume, 0, D3DX_DEFAULT, 5]);
    assert.equal(hr | 0, 0x80004001 | 0);
    begin(side, 'FILTER', { kind: 4, mode: 5, level: D3DX_DEFAULT });
    refuse(side, hr | 0);
}

/** @param {Side} side @param {Device} rig */
async function surfaces(side, rig){
    const loader = createTextureLoader({ ...rig.host, images: freshSpace('images') });
    const input = dwords([0, 0, 0, 0, 0, 0x7f020304, 0xff020304, 0, 0, 0x7f020304,
        0x80404040, 0]);
    const src = rig.heap.allocate(input.length);
    rig.memory.set(input, src);
    const rect = rig.heap.allocate(16);
    rig.memory.set(dwords([1, 1, 3, 3]), rect);
    for (const to of [21, 22, 23, 26, 51, 63, FMT.DXT1, FMT.DXT5])
    {
        for (const key of [0, 0x7f020304, 0xff020304])
        {
            const width = key ? 2 : 3;
            const height = 2;
            const dest = rig.surface({ width, height, format: to, usage: 0, pool: 1 });
            const answer = await rig.call(loader.exports.D3DXLoadSurfaceFromMemory,
                [dest, 0, 0, src, 21, 16, 0, rect, 1, key]);
            assert.equal(answer, 0);
            const bytes = levelBytes(rig, dest);
            const stride = layoutOf(to, width, height).rowBytes;
            begin(side, 'SURFACE', { columns: 2, rows: 2, from: 21, x: 1, y: 1,
                width, height, pitch: 16, stride, to, key });
            buffers(side, input, bytes.length);
            compare(side, rows(side, bytes, stride), {}, answer);
        }
    }
    const file = dds(side, 21, 7, 5, 1, 1);
    const at = rig.heap.allocate(file.length);
    const out = rig.heap.allocate(8);
    const key = 0xff203040;
    file.set(dwords([key, 0x30203040]), 128);
    rig.memory.set(file, at);
    for (const to of [21, 23, FMT.DXT5, 35])
    {
        for (const color of [0, key])
        {
            const hr = await rig.call(loader.exports.D3DXCreateTextureFromFileInMemoryEx,
                [rig.device, at, file.length, 7, 5, 0, 0, to, 1, 1, 1, color, 0, 0, out]);
            assert.equal(hr, 0);
            const texture = rig.objects.get(rig.host.guest.ptr(out));
            const levels = /** @type {number[]} */ (texture.surfaces);
            const bytes = Uint8Array.from(levels.flatMap(p=>[...levelBytes(rig, p)]));
            begin(side, 'TEXTURE', { columns: 7, rows: 5, from: 21, stored: 1, count: 3,
                width: 7, height: 5, kind: 3, file: 21, to, key: color });
            buffers(side, file.slice(128), bytes.length);
            compare(side, rows(side, bytes, bytes.length), { size: bytes.length,
                result: levels.length, to: texture.format, adjusted: Number(to === 35) }, hr);
        }
    }
    const volume = dds(side, 23, 4, 2, 2, 2, 1, 3);
    rig.memory.set(volume, at);
    for (const to of [23, 21, FMT.DXT5, 35])
    {
        const hr = await rig.call(loader.exports.D3DXCreateVolumeTextureFromFileInMemoryEx,
            [rig.device, at, volume.length, 8, 2, 4, 0, 0, to, 1, 1, 1, key, 0, 0, out]);
        begin(side, 'TEXTURE', { kind: 4, columns: 4, rows: 2, depth: 3, from: 23, stored: 2,
            width: 8, height: 2, requested_depth: 4, to, key });
        if (to === 35)
        {
            assert.equal(hr | 0, INVALID_CALL);
            refuse(side, hr | 0);
            continue;
        }
        assert.equal(hr, 0);
        const texture = rig.objects.get(rig.host.guest.ptr(out));
        /** @type {Array<{data: number, depth: number, slicePitch: number, locked: boolean}>} */
        const levels = texture.levels.map((/** @type {number} */ own)=>
            rig.objects.get(own));
        const bytes = Uint8Array.from(levels.flatMap(level=>{
            assert.equal(level.locked, false);
            return [...rig.memory.slice(level.data, level.data + level.depth * level.slicePitch)];
        }));
        buffers(side, volume.slice(128), bytes.length);
        withhold(side, side.f.src + side.f.present, volume.length - 129, side.f.NEED_SRC);
        compare(side, rows(side, bytes, bytes.length), { size: bytes.length,
            result: levels.length, width: 4, height: 2, adjusted: 1 }, hr);
    }
}

/**
 * @param {Side} side @param {number} format @param {number} width @param {number} height
 * @param {number} held @param {number} levels @param {number} [faces] @param {number} [depth]
 */
function dds(side, format, width, height, held, levels, faces = 1, depth = 1){
    const indexed = format === 41;
    let size = 128 + (indexed ? 1024 : 0);
    for (let l = 0; l < held; l++)
    {
        const w = Math.max(1, width >> l);
        const h = Math.max(1, height >> l);
        const { rowBytes: row, rows: count } = layoutOf(indexed ? 50 : format, w, h);
        size += row * count * faces * Math.max(1, depth >> l);
    }
    const file = side.bytes(size);
    file.fill(0, 0, 128);
    file.set(dwords([0x20534444, 124, depth > 1 ? 0x820000 : 0x20000, height, width, 0, depth,
        levels]));
    file.set(dwords([32, indexed ? 32 : 4, indexed ? 0 : format, indexed ? 8 : 0]), 76);
    file.set(dwords([faces === 6 ? 0xfe00 : depth > 1 ? 0x200000 : 0]), 112);
    return file;
}

/**
 * @param {Side} side @param {Uint8Array} file @param {number} [face]
 * @param {number} [level] @param {number} [slice] @param {number} [offset]
 */
function readLevel(side, file, face = 0, level = 0, slice = 0, offset = 128){
    const { f, data } = side;
    const image = readImage(file, IN_RUN);
    const { width, height, format, fileFormat, mipLevels, volume, faces,
        depth } = image;
    const stored = volume?.length ?? image.levels.length;
    const item = volume ? volume[level][slice] : (faces?.[face] ?? image.levels)[level];
    const value = item.data.slice();
    const meta = { columns: width, rows: height, width: item.width, height: item.height,
        file: fileFormat, from: format, to: item.format, depth: depth ?? 1, stored,
        kind: volume ? 4 : faces ? 5 : 3, levels: mipLevels, result: value.length };
    if (fileFormat === 4)
    {
        const header = readImage(file.slice(0, 128), undefined, file.length);
        begin(side, 'IMAGE_INFO');
        buffers(side, file, 0);
        for (const bytes of [0, 1, 3, 4, 79, 127])
        {
            withhold(side, f.src + f.present, bytes, f.NEED_SRC);
        }
        side.words[f.src + f.present] = 128;
        compare(side, data.slice(), { ...meta, result: 0, width: header.width,
            height: header.height, from: header.format, levels: header.mipLevels });
    }
    begin(side, 'IMAGE_LEVEL', { level, face, slice });
    buffers(side, file, value.length);
    withhold(side, f.src + f.present, fileFormat === 4 ? 128 : file.length - 1, f.NEED_SRC);
    withhold(side, f.dest + f.present, value.length - 1, f.NEED_DEST);
    const expected = rows(side, value, value.length);
    compare(side, expected, { ...meta, offset: fileFormat === 4 ? offset : 0 });
    data.fill(0, IN, IN + file.length);
    assert.deepEqual(data.slice(OUT, OUT + value.length), value);
}

/** @param {Side} side */
function files(side){
    const { f } = side;
    for (const format of [...DX, 41])
    {
        readLevel(side, dds(side, format, 5, 3, 1, 1), 0, 0, 0, format === 41 ? 1152 : 128);
    }
    readLevel(side, dds(side, 21, 4, 2, 2, 2, 6), 5, 1, 0, 128 + 5 * 40 + 32);
    readLevel(side, dds(side, 23, 4, 2, 2, 2, 1, 3), 0, 0, 2, 128 + 32);
    const valid = dds(side, 21, 3, 2, 1, 1);
    const partial = dds(side, FMT.DXT1, 7, 5, 3, 3);
    const first = readImage(partial, IN_RUN).levels[0];
    begin(side, 'TEXTURE', { kind: 3, file: FMT.DXT1, from: FMT.DXT1, columns: 7, rows: 5,
        stored: 3, count: 3, levels: 0xfffffffd, width: 0xfffffffe, height: 0xfffffffd });
    const native = partial.slice(128);
    buffers(side, native, native.length);
    assert.equal(side.api.roomBytes(side.place), 0);
    compare(side, rows(side, native, native.length), { width: 7, height: 5,
        to: FMT.DXT1, size: native.length, result: 3 });
    bind(side, f.dest, IN + 1, native.length);
    refuse(side, f.BAD_RECORD);
    begin(side, 'IMAGE_LEVEL');
    buffers(side, partial, first.data.length);
    const prefix = 128 + first.data.length;
    withhold(side, f.src + f.present, prefix - 1, f.NEED_SRC);
    side.words[f.src + f.present] = prefix;
    compare(side, rows(side, first.data, first.data.length), { file: 4, columns: 7, rows: 5,
        width: 7, height: 5, levels: 3, depth: 1, kind: 3, stored: 3, from: FMT.DXT1,
        to: FMT.DXT1, offset: 128, result: first.data.length });
    side.data.fill(0x5c, IN, IN + partial.length);
    assert.deepEqual(side.data.slice(OUT, OUT + first.data.length), first.data);
    for (const flags of [64, 65])
    {
        valid.set(dwords([flags, 0, 32, 0xff0000, 0xff00, 255, 0xff000000]), 80);
        readLevel(side, valid);
    }
    for (const length of [4, 127, 128, valid.length - 1])
    {
        const cut = valid.slice(0, length);
        assert.throws(()=>readImage(cut, IN_RUN), ImageError);
        begin(side, 'IMAGE_LEVEL');
        buffers(side, cut, 24);
        refuse(side, INVALID_DATA);
    }
    const invalid = dds(side, 21, 5, 3, 1, 2, 6);
    assert.throws(()=>readImage(invalid, IN_RUN), ImageError);
    begin(side, 'IMAGE_LEVEL');
    buffers(side, invalid, 60);
    refuse(side, INVALID_DATA);
    bind(side, f.dest, IN + 128, 60);
    refuse(side, f.BAD_RECORD);
    for (const depth of [15, 16, 24, 32])
    {
        for (const descriptor of [0, 0x11, 0x20, 0x38])
        {
            const file = side.bytes(18 + 6 * Math.ceil(depth / 8));
            file.set([0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 3, 0, 2, 0, depth, descriptor]);
            readLevel(side, file);
        }
    }
    const tga = (/** @type {number[]} */ header, /** @type {number[]} */ ...rest)=>
        Uint8Array.of(...header, ...rest);
    // An index before the map and one after it; a map of each size of entry; 16 bits with the
    // alpha's clear and set.
    for (const bits of [15, 16, 24, 32])
    {
        const entry = Math.ceil(bits / 8);
        readLevel(side, tga([0, 1, 1, 1, 0, 2, 0, bits, 0, 0, 0, 0, 2, 0, 2, 0, 8, 0],
            ...Array.from({ length: entry * 2 }, (_, i)=>0x7f + i * 9), 0, 1, 2, 3));
    }
    // A map of no size or of a size that is none, a map counted though the file says it has
    // none, pixels cut short, a packet past its row, and packets cut short.
    for (const file of [tga([0, 1, 1, 0, 0, 0, 0, 24, 0, 0, 0, 0, 1, 0, 1, 0, 8, 0], 0),
        tga([0, 1, 1, 0, 0, 1, 0, 8, 0, 0, 0, 0, 1, 0, 1, 0, 8, 0], 5, 0),
        tga([0, 0, 3, 0, 0, 1, 0, 24, 0, 0, 0, 0, 1, 0, 1, 0, 8, 0], 7),
        tga([0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 1, 0, 8, 0], 7),
        tga([0, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 2, 0, 8, 0], 0x83, 7),
        tga([0, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 2, 0, 8, 0], 0x81, 7)])
    {
        assert.throws(()=>readImage(file, IN_RUN), ImageError);
        begin(side, 'IMAGE_LEVEL');
        buffers(side, file, 16);
        refuse(side, INVALID_DATA);
    }
    // Every format a DDS header names, by its masks and by its number.
    for (const format of [...Object.values(FMT).filter(isCopyable), 110, 111, 113, 116, 117])
    {
        const { rowBytes: row, rows: count } = layoutOf(format, 3, 3);
        const length = 128 + (isIndexed(format) ? 1024 : 0) + row * count;
        const head = side.bytes(length);
        ddsHeader(head, { format, width: 3, height: 3, depth: 1, mipLevels: 1, cube: false });
        begin(side, 'IMAGE_INFO');
        buffers(side, head, 0);
        compare(side, side.data.slice(), { columns: 3, rows: 3, width: 3, height: 3, file: 4,
            from: format, to: keptAsIs(format) ? format : 21, depth: 1, stored: 1, kind: 3,
            levels: 1, result: 0 });
        buffers(side, head.slice(0, -1), 0);
        refuse(side, INVALID_DATA);
    }
    readLevel(side, Uint8Array.of(0, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        3, 0, 2, 0, 8, 0x10, 0x82, 77, 2, 1, 2, 3));
    readLevel(side, Uint8Array.of(0, 1, 1, 1, 0, 2, 0, 32, 0, 0, 0, 0,
        2, 0, 1, 0, 8, 0, 10, 20, 30, 40, 50, 60, 70, 80, 2, 1));
}

/** @param {Uint8Array} file */
function frameOf(file){
    const container = sniff(file);
    assert.ok(container);
    return decodeContainer(container, file).frames[0];
}

/** @param {Side} side */
function bitmaps(side){
    const { data, f } = side;
    for (const bits of [4, 8])
    {
        const codes = bits === 4 ? [5, 0x12, 0, 0, 0, 5, 0x21, 0x10, 0x20, 0, 0, 1]
            : [5, 2, 0, 0, 0, 2, 1, 0, 0, 3, 1, 2, 1, 0, 0, 1];
        const file = new Uint8Array(66 + codes.length);
        file.set([66, 77]);
        file.set(dwords([66, 40, 5, 2, 1 | bits << 16, bits === 4 ? 2 : 1]), 10);
        file.set(dwords([3, 0, 0x112233, 0x8899aa, 0x779900]), 46);
        file.set(codes, 66);
        const frame = frameOf(file);
        begin(side, 'WIC_BITMAP');
        buffers(side, file, 40);
        bind(side, f.table, TABLE, 12);
        withhold(side, f.table + f.present, 11, f.NEED_TABLE);
        const expected = rows(side, frame.pixels, 20);
        expected.set(dwords(frame.palette ?? []), TABLE);
        compare(side, expected, { width: 5, columns: 5, rows: 2, height: 2,
            depth: 1, levels: 1, stored: 1, kind: 3, entries: 3, to: 16, from: 41,
            result: 40 });
        assert.throws(()=>readImage(file, IN_RUN), ImageError);
        begin(side, 'IMAGE_LEVEL');
        buffers(side, file, 40);
        refuse(side, INVALID_DATA);
    }
    for (const bits of [1, 2, 4, 8, 16, 24, 32])
    {
        for (const h of [2, -2])
        {
            for (const comp of bits === 16 || bits === 32 ? [0, 3] : [0])
            {
                const palette = bits <= 8 ? Math.min(1 << bits, 5) : 0;
                const start = 14 + 56 + palette * 4;
                const pitch = Math.ceil(5 * bits / 32) * 4;
                const file = side.bytes(start + pitch + Math.ceil(5 * bits / 8));
                file.fill(0, 0, 70);
                file.set([66, 77]);
                file.set(dwords([start, 56, 5, h, 1 | bits << 16, comp]), 10);
                file.set(dwords([palette]), 46);
                if (comp === 3)
                {
                    const masks = bits === 16 ? [0xf800, 0x7e0, 31, 0]
                        : h > 0 ? [0xff0000, 0xff00, 255, 0xff000000]
                            : [255, 0xff00, 0xff0000, 0xf0000000];
                    file.set(dwords(masks), 54);
                }
                const padded = new Uint8Array(start + pitch * 2);
                padded.set(file);
                if (bits !== 2)
                {
                    readLevel(side, padded);
                    if (padded.length !== file.length)
                    {
                        assert.throws(()=>readImage(file, IN_RUN), ImageError);
                        begin(side, 'IMAGE_LEVEL');
                        buffers(side, file, 40);
                        refuse(side, INVALID_DATA);
                    }
                }
                const frame = frameOf(file);
                const to = FORMATS.indexOf(frame.format) + 1;
                const bytes = frame.pixels;
                const colors = dwords(frame.palette ?? []);
                begin(side, 'WIC_BITMAP');
                buffers(side, file, bytes.length);
                bind(side, f.table, TABLE, colors.length);
                withhold(side, f.src + f.present, file.length - 1, f.NEED_SRC);
                const expected = data.slice();
                expected.set(bytes, OUT);
                expected.set(colors, TABLE);
                const from = bits === 2 ? 41 : readImage(padded, IN_RUN).format;
                compare(side, expected, { width: 5, columns: 5, rows: 2, height: 2,
                    depth: 1, levels: 1, stored: 1, kind: 3, file: 0, entries: colors.length / 4,
                    to, from, result: bytes.length });
            }
        }
    }
}

/** @param {Side} side */
function containers(side){
    const { data, f } = side;
    for (const [colour, depth] of [[2, 4], [3, 8], [0, 3]])
    {
        const file = png({ colour, depth, width: 1, height: 1 }, [0, 0]);
        assert.throws(()=>frameOf(file),
            (/** @type {unknown} */ error)=>error instanceof CodecError
                && error.hr === WINCODEC.UNKNOWNIMAGEFORMAT);
        assert.throws(()=>readImage(file, IN_RUN), ImageError);
        begin(side, 'WIC_PNG', { columns: 1, rows: 1, mode: colour, pitch: 1,
            depth, result: 0xabababab });
        buffers(side, Uint8Array.of(0), 4);
        refuse(side, WINCODEC.UNKNOWNIMAGEFORMAT);
        set(side, { operation: f.D3DX_PNG });
        refuse(side, INVALID_DATA);
    }
    const cases = [
        { colour: 2, depth: 8, raw: [3, 5, 7, 3, 5, 8], trns: [0, 3, 0, 5, 0, 7] },
        { colour: 2, depth: 16, raw: [1, 2, 3, 4, 5, 6, 1, 2, 3, 4, 5, 7],
            trns: [1, 2, 3, 4, 5, 6] },
        { colour: 0, depth: 2, raw: [0x6a], trns: [0, 1] },
        { colour: 0, depth: 8, raw: [255, 254], trns: [0, 255] },
        { colour: 0, depth: 16, raw: [51, 77, 51, 78], trns: [51, 77] },
        { colour: 0, depth: 16, raw: [10, 55, 80, 90] },
        { colour: 4, depth: 8, raw: [77, 1, 99, 245] },
        { colour: 4, depth: 16, raw: [77, 1, 99, 245, 1, 2, 3, 4] },
        { colour: 6, depth: 8, raw: [255, 8, 77, 0, 0, 255, 0, 127] },
        { colour: 6, depth: 16, raw: [12, 0, 3, 4, 50, 5, 0, 1, 0, 1, 2, 3, 4, 5, 255, 254] },
        { colour: 0, depth: 1, raw: [0x40], trns: [0, 1] },
        { colour: 0, depth: 4, raw: [0x8c], trns: [0, 8] },
        { colour: 3, depth: 1, raw: [0x40], palette: [77, 80, 90, 12, 45, 99], trns: [17] },
    ];
    for (const spec of cases)
    {
        const { raw, colour, depth, palette = [], trns = [] } = spec;
        const file = png({ ...spec, width: 2, height: 1 }, [0, ...raw], 1);
        begin(side, 'IMAGE_LEVEL');
        buffers(side, file, 8);
        refuse(side, f.UNSUPPORTED);
        const frame = frameOf(file);
        const image = readImage(file, IN_RUN);
        for (const wic of [true, false])
        {
            const colors = wic ? frame.palette ?? [] : [];
            const output = wic ? frame.pixels : image.levels[0].data;
            const size = output.length + colors.length * 4;
            const to = wic ? FORMATS.indexOf(frame.format) + 1 : 21;
            begin(side, wic ? 'WIC_PNG' : 'D3DX_PNG', { columns: 2, rows: 1, mode: colour,
                depth, entries: palette.length / 3, size: trns.length, pitch: raw.length });
            buffers(side, Uint8Array.from(raw), size);
            data.set(palette, PAL);
            data.set(trns, TABLE);
            bind(side, f.palette, PAL, palette.length);
            bind(side, f.table, TABLE, trns.length);
            if (palette.length)
            {
                withhold(side, f.palette + f.present, palette.length - 1, f.NEED_PALETTE);
            }
            if (trns.length)
            {
                withhold(side, f.table + f.present, trns.length - 1, f.NEED_TABLE);
            }
            withhold(side, f.src + f.present, raw.length - 1, f.NEED_SRC);
            withhold(side, f.dest + f.present, size - 1, f.NEED_DEST);
            const expected = data.slice();
            expected.set(output, OUT);
            expected.set(dwords(colors), OUT + output.length);
            compare(side, expected, { width: 2, height: 1, from: image.format, to,
                depth: 1, levels: 1, kind: 3, stored: 1, file: 3, count: colors.length,
                result: output.length }, 0, 'PNG ' + colour + '/' + depth);
        }
    }
    for (const [count, transform] of [[1, -1], [2, -1], [3, -1], [4, -1],
        [3, 0], [3, 1], [4, 0], [4, 2]])
    {
        const components = Array.from({ length: count }, (_, i)=>({
            h: 1, v: 1, blocks: [block(80 - 30 * i)],
        }));
        const encoded = encode({ width: 3, height: 2, components, quant: FLAT });
        // A 12-byte Adobe APP14 payload after SOI. Negative transform omits the marker.
        const file = transform < 0 ? encoded : Uint8Array.of(255, 216, 255, 238, 0, 14,
            65, 100, 111, 98, 101, 0, 100, 0, 0, 0, 0, transform, ...encoded.subarray(2));
        begin(side, 'IMAGE_LEVEL');
        buffers(side, file, 24);
        refuse(side, f.UNSUPPORTED);
        const image = readImage(file, IN_RUN);
        const source = decodeJpeg(file);
        assert.equal(source.adobe, transform >= 0);
        assert.equal(source.transform, Math.max(0, transform));
        begin(side, 'JPEG_SAMPLES', { count, mode: source.transform, alpha: Number(source.adobe),
            columns: 3, rows: 2, pitch: 3 * count, stride: 14 });
        buffers(side, source.samples, 26);
        withhold(side, f.dest + f.present, 25, f.NEED_DEST);
        compare(side, rows(side, image.levels[0].data, 12, 14), { width: 3, height: 2,
            from: image.format, to: 21, file: 1, levels: 1, stored: 1, depth: 1, kind: 3 });
        const frame = frameOf(file);
        const row = rowBytes(frame.format, 3);
        begin(side, 'WIC_JPEG', { count, mode: source.transform, alpha: Number(source.adobe),
            columns: 3, rows: 2, pitch: 3 * count, stride: row + 2 });
        buffers(side, source.samples, 2 * row + 2);
        withhold(side, f.src + f.present, source.samples.length - 1, f.NEED_SRC);
        withhold(side, f.dest + f.present, 2 * row + 1, f.NEED_DEST);
        compare(side, rows(side, frame.pixels, row, row + 2), { width: 3, height: 2,
            from: image.format, to: FORMATS.indexOf(frame.format) + 1, file: 1, levels: 1,
            stored: 1, depth: 1, kind: 3 });
    }
}

/** @param {Side} side */
function refusals(side){
    const { all, f, words, place, api } = side;
    begin(side, 'WIC_CONVERT', { from: 17, to: 14, columns: 4, rows: 2, width: 3, height: 2,
        pitch: 17, stride: 10, size: 19 });
    buffers(side, side.bytes(33), 19);
    withhold(side, f.version, 0, f.BAD_RECORD);
    withhold(side, f.operation, 255, f.UNSUPPORTED);
    withhold(side, f.bottom_up, 2, f.BAD_RECORD);
    withhold(side, f.pitch, 15, f.BAD_RECORD);
    withhold(side, f.height, 3, INVALID);
    withhold(side, f.stride, 8, INVALID);
    withhold(side, f.x, -1, INVALID);
    withhold(side, f.src + f.present, 34, f.BAD_RECORD);
    withhold(side, f.src + f.hi, 0xffffffff, f.BAD_RECORD);
    if (f.ADDRESS_BYTES === 4)
    {
        withhold(side, f.src + f.hi, 1, f.BAD_RECORD);
    }
    withhold(side, f.dest + f.lo, all.byteOffset >>> 0, f.BAD_RECORD);
    withhold(side, f.src + f.present, 28, f.NEED_SRC);
    refuse(side, f.BAD_RECORD, 10, place);
    refuse(side, f.BAD_RECORD, 64, place + Math.floor(OUT / 4) - 1);
    refuse(side, f.BAD_RECORD, 1, 0);
    bind(side, f.table, OUT, 4);
    refuse(side, f.BAD_RECORD);
    bind(side, f.table, TABLE, 0);
    const before = all.slice();
    assert.equal(api.execute(0, 0, 0), f.BAD_RECORD);
    assert.equal(api.execute(0xffffffff, 0, 0), f.BAD_RECORD);
    assert.deepEqual(all, before);
    words[f.src + f.present] = 29;
    const expected = side.data.slice();
    for (let y = 0; y < 2; y++)
    {
        const at = IN + y * 17;
        expected.set(convertRow(FORMATS[16], FORMATS[13], expected.slice(at, at + 12),
            3, null, null), OUT + y * 10);
    }
    compare(side, expected);
}

/** @param {Side} side */
function crossing(side){
    const { all, f, data } = side;
    const at = HIGH - 7;
    const input = side.bytes(24);
    const window = new Uint8Array(all.buffer, at - 1, 26).fill(0xa6);
    window.set(input, 1);
    const before = window.slice();
    begin(side, 'SURFACE', { from: 21, to: 21, columns: 3, rows: 2, pitch: 12, width: 3,
        height: 2, stride: 12, reversed: 1 });
    bind(side, f.src, at - data.byteOffset, input.length);
    bind(side, f.dest, OUT, input.length);
    withhold(side, f.src + f.present, 23, f.NEED_SRC);
    compare(side, rows(side, input, 12, 12, OUT, true));
    assert.deepEqual(window, before);
    bind(side, f.src, OUT, input.length);
    bind(side, f.dest, at - data.byteOffset, input.length);
    window.fill(0x71, 1, 25);
    const guard = window.slice();
    withhold(side, f.dest + f.present, 23, f.NEED_DEST);
    assert.deepEqual(window, guard);
    compare(side, data.slice());
    assert.deepEqual(window, before);
    begin(side, 'WIC_CONVERT', { from: 17, to: 14, columns: 4, rows: 1, width: 4, height: 1,
        pitch: 16, stride: 12, size: 12 });
    bind(side, f.src, HIGH - data.byteOffset, 16);
    bind(side, f.dest, OUT, 12);
    assert.equal(side.words[f.src + f.lo], 0);
    assert.equal(side.words[f.src + f.hi], 1);
    const bgr = convertRow(FORMATS[16], FORMATS[13], before.slice(8, 24), 4, null, null);
    compare(side, rows(side, bgr, 12));
    assert.deepEqual(window, before);
}

for (const wide of [false, true])
{
    test(`WIC and D3DX9 images in Cellar memory${wide ? 64 : 32}`, async()=>{
        assert.equal(SOURCE_SHA256, sourceDigest(PARTS.images));
        const bytes = /** @type {BufferSource} */ (wide ? IMAGES_64 : IMAGES_32);
        const module = new WebAssembly.Module(bytes);
        assert.deepEqual(WebAssembly.Module.imports(module).map(i=>i.name),
            ['memory', '__memory_base', '__table_base']);
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 },
            threads: 2, small: 1 << 16 });
        const low = run.place(196608, { name: 'images' });
        const high = wide ? run.place(HIGH, { name: 'images', reaching: true }) : 0;
        try
        {
            assert.equal(run.address, wide ? 'i64' : 'i32');
            const at = wide ? HIGH + low : low;
            if (wide)
            {
                assert.ok(high > 0 && high <= HIGH - 8 && at + SIZE <= high + HIGH);
                run.reach(high, HIGH - high - 8, HIGH - high + 18);
                run.reach(high, at - high, at - high + SIZE);
            }
            const guard = new Uint8Array(run.memory.buffer, low, SIZE).fill(0x71);
            const side = fixture(run, at);
            await formats(side, wide ? 8 : 4);
            await geometry(side);
            palettes(side);
            await copyPixels(side, wide ? 8 : 4);
            texels(side);
            requirements(side);
            const rig = deviceRig({ pointerSize: wide ? 8 : 4,
                caps: { textureCaps: 0x60000, maxVolume: 64 } });
            await filters(side, rig);
            await fills(side, rig);
            await cubesAndVolumes(side, rig);
            await surfaces(side, rig);
            files(side);
            bitmaps(side);
            containers(side);
            refusals(side);
            if (wide)
            {
                crossing(side);
                assert.ok(guard.every(value=>value === 0x71));
            }
        }
        finally
        {
            run.give(low);
            if (wide)
            {
                run.give(high);
            }
            run.close();
        }
    });
}
