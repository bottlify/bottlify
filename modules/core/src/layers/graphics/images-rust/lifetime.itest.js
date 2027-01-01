/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory, NoRoom } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../scripts/build-rust-bytes.mjs';
import { decodeGifIndexed } from '../../media/internal/gif.js';
import { PICTURES } from '../../media/internal/pictures.fixture.js';
import { decodeTiff } from '../../media/internal/tiff.js';
import { piecesVolume } from '../../win32/common/guest.fixture.js';
import { deviceRig } from '../../win32/d3dx9/device.fixture.js';
import { FMT, layoutOf } from '../../win32/d3dx9/pixels.js';
import { D3DX_DEFAULT } from '../../win32/d3dx9/texture.js';
import { createTextureTools } from '../../win32/d3dx9/texture-tools.js';
import { createComRegistry } from '../../win32/ole32/objects.js';
import { convertRow, FORMATS } from '../../win32/windowscodecs/formats.js';
import { CONTAINERS, WINCODEC } from '../../win32/windowscodecs/frames.js';
import { INTERFACES } from '../../win32/windowscodecs/layout.js';
import { createCodecs } from '../../win32/windowscodecs/objects.js';
import { flippedSource, heldSource } from '../../win32/windowscodecs/sources.js';
import { SOURCE_SHA256 } from './images.bytes.js';
import { createImages } from './images.js';

const HIGH = 2 ** 32;
const INPUT = 512;
const OUTPUT = 4096;
const PIXELS = 8192;
const STATE = 16384;
const LOCKS = 49152;
const PLANES = 65536;
const WORK = 131072;
const SIZE = WORK * 2;
const INVALID = 0x80070057 | 0;

/** @typedef {ReturnType<typeof fixture>} Side */
/** @typedef {Record<string, number>} Fields */
/** @typedef {ReturnType<typeof reference>} Reference */

/** @param {import('@bottlify/cellar').MemoryHandle} run @param {number} at */
function fixture(run, at){
    const api = createImages(run);
    const f = api.layout;
    const all = new Uint8Array(run.memory.buffer, at, SIZE).fill(0xc7);
    const words = new Uint32Array(all.buffer, at, WORK / 4);
    const place = at / 4;
    const room = (at + WORK) / 4;
    let seed = 0xf13921ca;
    /** @param {number} n */
    const random = n=>Uint8Array.from({ length: n }, ()=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed >>> 24;
    });
    /** @param {number} field @param {number} offset @param {number} bytes */
    const bind = (field, offset, bytes)=>{
        words[field + f.lo] = (at + offset) >>> 0;
        words[field + f.hi] = Math.floor((at + offset) / HIGH);
        words[field + f.bytes] = words[field + f.present] = bytes;
    };
    /** @param {string} name @param {Fields} [args] */
    const begin = (name, args = {})=>{
        assert.ok(f[name], name);
        words.fill(0, 0, f.WORDS);
        words[f.version] = f.VERSION;
        words[f.operation] = f[name];
        for (const [field, value] of Object.entries(args))
        {
            assert.ok(Object.hasOwn(f, field), field);
            words[f[field]] = value;
        }
    };
    /** @param {number} hr @param {number} [capacity] */
    const refuse = (hr, capacity = SIZE - WORK)=>{
        const before = all.slice();
        for (let i = 0; i < 2; i++)
        {
            assert.equal(api.execute(place, room, capacity), hr);
            assert.deepEqual(all, before);
        }
    };
    /** @param {number} field @param {number} value @param {number} hr */
    const withhold = (field, value, hr)=>{
        const saved = words[field];
        words[field] = value;
        const before = all.slice();
        assert.equal(api.roomBytes(place), hr);
        assert.deepEqual(all, before);
        refuse(hr);
        words[field] = saved;
    };
    /** @param {number} [hr] @param {boolean} [partial] */
    const runCall = (hr = 0, partial = false)=>{
        const before = all.slice();
        const need = api.roomBytes(place);
        assert.deepEqual(all, before);
        if (hr && !partial)
        {
            assert.equal(need, hr);
            refuse(hr);
            return;
        }
        assert.ok(need >= 0 && need <= SIZE - WORK, 'scratch ' + need);
        if (need)
        {
            refuse(f.NEED_ROOM, need - 1);
        }
        assert.equal(api.execute(place, room, need), hr);
        assert.deepEqual(all.subarray(WORK + need), before.subarray(WORK + need));
    };
    /** @param {string} name @param {number} key @param {Fields} [args] */
    const object = (name, key, args = {})=>{
        begin(name, { key, ...args });
        bind(f.table, STATE, LOCKS - STATE);
        bind(f.src, PIXELS, STATE - PIXELS);
    };
    // cold: one command and its guarded Cellar windows per width.
    return { all, words, f, random, bind, begin, runCall, refuse, withhold, object };
}

/** @param {4 | 8} pointerSize */
function reference(pointerSize){
    const rig = deviceRig({ pointerSize, viewport: [0, 0, 8, 8] });
    const { guest } = rig.host;
    /** @typedef {import('../../win32/windowscodecs/kit.js').CodecsHost} Host */
    const api = createCodecs({ ...rig.host, registry: createComRegistry(),
        objectAt: rig.published, mapSection: section=>section, unmapSection: ()=>1,
        files: /** @type {Host['files']} */ (/** @type {unknown} */ (piecesVolume({}))) });
    const factory = api.makeFactory();
    const root = factory.interfaceFor(INTERFACES.IWICImagingFactory.iid);
    assert.ok(root);
    /** @param {string} name @param {number[]} [args] */
    const make = async(name, args = [])=>{
        assert.equal(await rig.invoke(root, name, factory, [...args, 80]), 0);
        return guest.ptr(80);
    };
    /** @param {number} id @param {string} name @param {number[]} [args] */
    const call = async(id, name, args = [])=>{
        const entry = rig.objects.get(id);
        /** @type {import('../../win32/ole32/objects.js').ComObject} */
        const object = entry.object;
        const record = object.interfaceFor(entry.id);
        const method = record?.methods.find(m=>m.name === name);
        assert.ok(method?.invoke, name);
        return (await method.invoke(object, args)) | 0;
    };
    // cold: reference COM tables are confined to this fixture.
    return { rig, guest, make, call, convert: api.convertBitmapSource,
        section: api.bitmapFromSection };
}

/** @param {Side} side @param {Reference} js */
async function regressions(side, js){
    const { all, words, f, begin, bind, runCall, withhold, random } = side;
    const { guest, rig, call, make } = js;
    const palette = await make('CreatePalette');
    const grey = Array.from({ length: 256 }, (_, i)=>0xff000000 + i * 0x10101);
    guest.set32s(INPUT, [...grey, 0x00ff0000]);
    assert.equal(await call(palette, 'InitializeCustom', [INPUT, 257]), 0);
    assert.equal(await call(palette, 'GetColorCount', [128]), 0);
    assert.equal(guest.u32(128), 257);
    assert.equal(await call(palette, 'GetColors', [257, 2048, 132]), 0);
    assert.equal(guest.u32(132), 257);
    assert.equal(await call(palette, 'IsGrayscale', [136]), 0);
    assert.equal(await call(palette, 'HasAlpha', [140]), 0);
    begin('PALETTE_INFO', { entries: 257 });
    all.set(rig.memory.subarray(2048, 3076), INPUT);
    bind(f.palette, INPUT, 1028);
    withhold(f.palette + f.present, 1027, f.NEED_PALETTE);
    runCall();
    assert.equal(words[f.result], guest.u32(136) * 2 + guest.u32(140) * 4);
    assert.equal(words[f.result], 4);

    const red = 0xffff0000;
    const colours = [...Array(257).fill(0xff000000), red];
    guest.set32s(INPUT, colours);
    assert.equal(await call(palette, 'InitializeCustom', [INPUT, 258]), 0);
    all.set(rig.memory.subarray(INPUT, INPUT + 1032), INPUT);
    begin('NEAREST', { entries: 258, key: red });
    bind(f.palette, INPUT, 1032);
    runCall();
    assert.equal(words[f.result], 257);
    const pixel = Uint8Array.of(0, 0, 255, 255);
    const expected = convertRow(FORMATS[16], FORMATS[3], pixel, 1, null, colours);
    assert.equal(expected[0], 1);
    begin('WIC_CONVERT', { from: 17, to: 4, columns: 1, rows: 1, width: 1, height: 1,
        pitch: 4, stride: 1, size: 1, count: 258 });
    all.set(pixel, PIXELS);
    bind(f.src, PIXELS, 4);
    bind(f.table, INPUT, 1032);
    bind(f.dest, OUTPUT, 1);
    withhold(f.table + f.present, 1031, f.NEED_TABLE);
    runCall();
    assert.deepEqual(all.slice(OUTPUT, OUTPUT + 1), expected);

    const bytes = random(48);
    const held = { bytes, stride: 16 };
    const source = heldSource({ width: 4, height: 3, format: FORMATS[16].guid,
        dpiX: 96, dpiY: 96 }, ()=>null, ()=>held);
    for (const mode of [4, 0x80000004, 0xffffffe5, 0x40b])
    {
        const width = mode & 1 ? 3 : 4;
        const height = mode & 1 ? 4 : 3;
        const rect = { x: 0, y: 0, width, height };
        const target = await flippedSource(source, mode).copy(null, rect);
        begin('WIC_FLIP', { ...rect, columns: 4, rows: 3, pitch: 16, from: 17, to: 17,
            mode, stride: width * 4, size: bytes.length });
        all.set(bytes, INPUT);
        bind(f.src, INPUT, bytes.length);
        bind(f.dest, OUTPUT, target.length);
        runCall();
        assert.deepEqual(all.slice(OUTPUT, OUTPUT + target.length), target);
    }
    assert.equal(await rig.method(palette, 2, []), 0);
}

const COLORS = 300;
const JS_OUT = 0x300000;

/** @param {Side} side @param {Reference} js @param {number} id @param {number} pointer */
async function checkPalette(side, js, id, pointer){
    const { f, words, all, object, bind, withhold, runCall } = side;
    const { call, guest, rig } = js;
    const names = ['GetType', 'GetColorCount', 'IsBlackWhite', 'IsGrayscale', 'HasAlpha'];
    for (const [i, name] of names.entries())
    {
        assert.equal(await call(pointer, name, [128 + i * 4]), 0);
    }
    object('WIC_PALETTE_INFO', id);
    runCall();
    assert.equal(words[f.mode], guest.u32(128));
    assert.equal(words[f.count], guest.u32(132));
    assert.equal(words[f.result], guest.u32(136) + 2 * guest.u32(140) + 4 * guest.u32(144));
    for (const count of [0, 3, 257, 300])
    {
        const length = count * 4 + 8;
        all.fill(0xbb, OUTPUT - 4, OUTPUT - 4 + length);
        rig.memory.fill(0xbb, JS_OUT - 4, JS_OUT - 4 + length);
        const hr = await call(pointer, 'GetColors', [count, JS_OUT, 156]);
        assert.equal(hr, 0);
        const given = guest.u32(156);
        object('WIC_GET_COLORS', id, { count });
        bind(f.dest, OUTPUT, count * 4);
        if (given)
        {
            withhold(f.dest + f.present, given * 4 - 1, f.NEED_DEST);
        }
        runCall(hr);
        assert.equal(words[f.result], given);
        assert.deepEqual(all.slice(OUTPUT - 4, OUTPUT - 4 + length),
            rig.memory.slice(JS_OUT - 4, JS_OUT - 4 + length));
    }
}

/**
 * @param {Side} side @param {Reference} js @param {number} id @param {number} pointer
 * @param {number[]} rect @param {number} stride @param {number} size
 * @param {number} [target]
 */
async function pixels(side, js, id, pointer, rect, stride, size, target = OUTPUT){
    const { all, words, f, object, runCall, withhold, bind } = side;
    const { guest, rig, call } = js;
    const [x, y, width, height] = rect;
    guest.set32s(192, rect);
    const dst = target === OUTPUT ? JS_OUT : guest.ptr(232) + target - PIXELS;
    if (target === OUTPUT)
    {
        rig.memory.fill(0xaf, dst - 3, dst + size + 3);
        all.fill(0xaf, target - 3, target + size + 3);
    }
    const before = all.slice(STATE, LOCKS);
    object('WIC_COPY_PIXELS', id, { x, y, width, height, stride, size });
    bind(f.dest, target, size);
    const hr = await call(pointer, 'CopyPixels', [192, stride, size, dst]);
    if (hr === 0 && width && height)
    {
        withhold(f.dest + f.present, 0, f.NEED_DEST);
        if (target === OUTPUT)
        {
            withhold(f.src + f.present, 0, f.NEED_SRC);
        }
        withhold(f.table + f.present, 0, f.NEED_TABLE);
        withhold(f.dest + f.lo, words[f.table + f.lo], f.BAD_RECORD);
    }
    runCall(hr);
    assert.deepEqual(all.slice(STATE, LOCKS), before);
    assert.deepEqual(all.slice(target - 3, target + size + 3),
        rig.memory.slice(dst - 3, dst + size + 3));
    return hr;
}

/** @param {Side} side @param {Reference} js @param {number} id @param {number} ptr */
async function drop(side, js, id, ptr){
    const refs = await js.rig.method(ptr, 2, []);
    side.object('WIC_RELEASE', id);
    side.runCall();
    assert.equal(side.words[side.f.result], refs);
}

/** @param {Side} side @param {Reference} js */
async function lifetime(side, js){
    const { all, words, f, random, bind, object, withhold, runCall } = side;
    const { guest, rig, make, call } = js;
    all.fill(0, STATE, LOCKS);
    object('WIC_OPEN', 0, { levels: 24, entries: COLORS });
    withhold(f.table + f.present, 80, f.NEED_TABLE);
    runCall();
    runCall(f.BAD_RECORD);
    const palette = await make('CreatePalette');
    const copy = await make('CreatePalette');
    const converter = await make('CreateFormatConverter');
    for (const key of [1, 2, 3])
    {
        object('WIC_NEW', key, { kind: key === 3 ? f.WIC_CONVERTER : f.WIC_PALETTE });
        runCall();
    }
    await checkPalette(side, js, 1, palette);
    object('WIC_DESCRIBE', 3);
    const wrong = await call(converter, 'GetSize', [128, 132]);
    assert.equal(wrong, WINCODEC.WRONGSTATE);
    runCall(wrong);
    object('WIC_COPY_PALETTE', 3, { level: 2 });
    runCall(await call(converter, 'CopyPalette', [copy]));
    const grey = Array.from({ length: 256 }, (_, i)=>0xff000000 + i * 0x10101);
    const red = 0xffff0000;
    for (const values of [[...grey, 0xff0000], [...Array(257).fill(0xff000000), red]])
    {
        guest.set32s(INPUT, values);
        const n = values.length;
        const hr = await call(palette, 'InitializeCustom', [INPUT, n]);
        assert.equal(hr, 0);
        object('WIC_CUSTOM', 1, { entries: n });
        all.set(rig.memory.subarray(INPUT, INPUT + n * 4), INPUT);
        bind(f.palette, INPUT, n * 4);
        withhold(f.palette + f.present, n * 4 - 1, f.NEED_PALETTE);
        runCall(hr);
        all.fill(0x33, INPUT, INPUT + n * 4);
        rig.memory.fill(0x33, INPUT, INPUT + n * 4);
        await checkPalette(side, js, 1, palette);
        if (n === 257)
        {
            object('WIC_FROM_PALETTE', 2, { level: 1 });
            runCall(await call(copy, 'InitializeFromPalette', [palette]));
        }
    }
    await checkPalette(side, js, 2, copy);
    object('WIC_CUSTOM', 1, { entries: 1 });
    runCall(await call(palette, 'InitializeCustom', [0, 1]));
    const slot1 = STATE / 4 + f.HEADER_WORDS;
    withhold(slot1 + f.color_count, COLORS + 1, f.BAD_RECORD);
    withhold(f.src + f.lo, 32, f.BAD_RECORD);
    guest.setGuid(256, FORMATS[16].guid);
    const input = random(5 * 40);
    input.set([0, 0, 255, 255]);
    all.set(input, INPUT);
    rig.memory.set(input, INPUT);
    const bitmap = await make('CreateBitmapFromMemory', [9, 5, 256, 40, 200, INPUT]);
    object('WIC_NEW', 4, { kind: f.WIC_SOURCE, mode: 1, width: 9, height: 5, from: 17,
        pitch: 40, size: 200 });
    bind(f.palette, INPUT, 200);
    withhold(f.size, 199, WINCODEC.INSUFFICIENTBUFFER);
    withhold(f.palette + f.present, 195, f.NEED_PALETTE);
    runCall();
    const base = rig.published(bitmap).state.address;
    assert.deepEqual(all.slice(PIXELS, PIXELS + 180), rig.memory.slice(base, base + 180));
    object('WIC_CONVERT_SOURCE', 5, { level: 4, to: 17 });
    runCall(await js.convert(256, bitmap, 208));
    assert.equal(guest.ptr(208), bitmap);
    assert.equal(words[f.result], 4);
    await drop(side, js, 4, bitmap);
    guest.setGuid(280, FORMATS[1].guid);
    object('WIC_CONVERT_SOURCE', 5, { level: 4, to: 2 });
    withhold(f.src + f.present, 0, f.NEED_SRC);
    runCall(await js.convert(280, bitmap, 208));
    assert.equal(words[f.result], 5);
    assert.equal(await pixels(side, js, 5, guest.ptr(208), [0, 0, 9, 5], 5, 23), 0);
    await drop(side, js, 5, guest.ptr(208));
    guest.setGuid(280, FORMATS[39].guid);
    object('WIC_INIT', 3, { level: 4, to: 40 });
    const unsupported = await call(converter, 'Initialize', [bitmap, 280, 0, 0, 0, 0, 0]);
    assert.equal(unsupported, WINCODEC.UNSUPPORTEDOPERATION);
    runCall(unsupported);
    guest.setGuid(280, FORMATS[3].guid);
    for (const [pal, face, mode] of [[0, 0, 0], [palette, 1, 0], [0, 0, 1]])
    {
        const hr = await call(converter, 'Initialize', [bitmap, 280, 5, pal, 0, 0, mode]);
        assert.equal(hr, mode ? wrong : pal ? 0 : INVALID);
        object('WIC_INIT', 3, { level: 4, to: 4, mode, face, dither: 5 });
        words[f.src + f.present] = 0;
        runCall(hr);
    }
    for (const mode of [2, 8, 9, 1, 13, 3])
    {
        for (const alpha of [0, 1])
        {
            object('WIC_FIXED', 1, { mode, alpha });
            const hr = await call(palette, 'InitializePredefined', [mode, alpha]);
            assert.equal(hr, mode === 1 || mode === 13 ? INVALID : 0);
            runCall(hr);
            await checkPalette(side, js, 1, palette);
        }
    }
    object('WIC_COPY_PALETTE', 3, { level: 2 });
    runCall(await call(converter, 'CopyPalette', [copy]));
    await checkPalette(side, js, 2, copy);
    const area = [0, 0, 9, 5];
    assert.equal(await pixels(side, js, 3, converter, area, 12, 56), INVALID);
    assert.equal(await pixels(side, js, 3, converter, area, 12, 57), 0);
    assert.equal(all[OUTPUT], 1);
    const publish = rig.host.vtables.publish;
    rig.host.vtables.publish = ()=>0;
    object('WIC_LOCK', 4, { level: 5, width: 9, height: 5, mode: 3, adjusted: 1 });
    const lost = await call(bitmap, 'Lock', [0, 3, 224]);
    assert.equal(lost, 0x8007000e | 0);
    assert.equal(guest.ptr(224), 0);
    runCall(lost);
    rig.host.vtables.publish = publish;
    object('WIC_LOCK', 4, { level: 5, width: 9, height: 5, mode: 3 });
    runCall(await call(bitmap, 'Lock', [0, 3, 224]));
    const write = guest.ptr(224);
    object('WIC_DESCRIBE', 5);
    runCall();
    assert.equal(await call(write, 'GetDataPointer', [216, 232]), 0);
    assert.equal(words[f.size], guest.u32(216));
    assert.equal(words[f.offset] + words[f.stored] * HIGH, all.byteOffset + PIXELS);
    assert.equal(guest.ptr(232), base);
    object('WIC_LOCK', 4, { level: 6, width: 9, height: 5, mode: 1 });
    runCall(await call(bitmap, 'Lock', [0, 1, 224]));
    const changed = random(180);
    changed.set([0, 0, 0, 255]);
    rig.memory.set(changed, base);
    all.set(changed, PIXELS);
    assert.equal(await pixels(side, js, 3, converter, area, 12, 57), 0);
    assert.equal(all[OUTPUT], 0);
    await drop(side, js, 5, write);
    object('WIC_FROM_BITMAP', 1, { level: 4, count: 257 });
    runCall(await call(palette, 'InitializeFromBitmap', [bitmap, 257, 0]));
    for (const count of [2, 7, 17, 256])
    {
        object('WIC_FROM_BITMAP', 1, { level: 4, count, alpha: 1 });
        withhold(f.src + f.present, 179, f.NEED_SRC);
        runCall(await call(palette, 'InitializeFromBitmap', [bitmap, count, 1]));
        await checkPalette(side, js, 1, palette);
        assert.equal(guest.u32(JS_OUT + 4 * (guest.u32(156) - 1)), 0);
    }

    const rotor = await make('CreateBitmapFlipRotator');
    const clip = await make('CreateBitmapClipper');
    const scaler = await make('CreateBitmapScaler');
    const indexed = await make('CreateFormatConverter');
    for (const [id, kind] of [[6, f.WIC_ROTATOR], [7, f.WIC_CLIPPER],
        [8, f.WIC_SCALER], [9, f.WIC_CONVERTER]])
    {
        object('WIC_NEW', id, { kind });
        runCall();
    }
    object('WIC_INIT', 6, { level: 4, mode: 4 });
    runCall(await call(rotor, 'Initialize', [bitmap, 4]));
    withhold(slot1 + 5 * (f.SLOT_WORDS + COLORS) + f.parent, 6, f.BAD_RECORD);
    assert.equal(await pixels(side, js, 6, rotor, area, 36, 180), 0);
    guest.set32s(192, [1, 1, 7, 3]);
    object('WIC_INIT', 7, { level: 6, x: 1, y: 1, width: 7, height: 3 });
    runCall(await call(clip, 'Initialize', [rotor, 192]));
    object('WIC_INIT', 8, { level: 7, width: 5, height: 4, mode: 3 });
    runCall(await call(scaler, 'Initialize', [clip, 5, 4, 3]));
    guest.setGuid(280, FORMATS[2].guid);
    object('WIC_INIT', 9, { level: 8, to: 3, mode: 7 });
    runCall(await call(indexed, 'Initialize', [scaler, 280, 0, 0, 0, 0, 7]));
    object('WIC_INIT', 9, { level: 8, to: 3, mode: 1 });
    withhold(f.src + f.present, 1, f.NEED_SRC);
    runCall(await call(indexed, 'Initialize', [scaler, 280, 0, 0, 0, 0, 1]));
    object('WIC_COPY_PALETTE', 9, { level: 2 });
    runCall(await call(indexed, 'CopyPalette', [copy]));
    await checkPalette(side, js, 2, copy);
    object('WIC_SET_RESOLUTION', 4, { max_height: 0x40580000, requested_depth: 0x40620000 });
    runCall(await call(bitmap, 'SetResolution', [0, 0x40580000, 0, 0x40620000]));
    object('WIC_DESCRIBE', 9);
    runCall();
    assert.equal(await call(indexed, 'GetResolution', [320, 328]), 0);
    assert.deepEqual([words[f.max_width], words[f.max_height], words[f.max_depth],
        words[f.requested_depth]], [320, 324, 328, 332].map(at=>guest.u32(at)));
    const cloned = await make('CreateBitmapFromSourceRect', [indexed, 1, 0, 10, 4]);
    object('WIC_CLONE', 10, { level: 9, x: 1, width: 10, height: 4, offset: 1024 });
    runCall();
    for (const [id, pointer] of [[4, bitmap], [6, rotor], [7, clip], [8, scaler]])
    {
        await drop(side, js, id, pointer);
    }
    const next = random(180);
    rig.memory.set(next, base);
    all.set(next, PIXELS);
    assert.equal(await pixels(side, js, 9, indexed, [1, 0, 4, 4], 4, 14), 0);
    assert.equal(await pixels(side, js, 10, cloned, [0, 0, 4, 4], 4, 14), 0);
    assert.equal(await pixels(side, js, 3, converter, area, 12, 57, PIXELS + 5), 0);
    await drop(side, js, 3, converter);
    await drop(side, js, 9, indexed);
    assert.equal(rig.published(bitmap).destroyed, true);
    assert.equal(words[slot1 + 3 * (f.SLOT_WORDS + COLORS) + f.class], 0);
    await packedLocks(side, js, cloned, palette, copy);
}

/**
 * @param {Side} side @param {Reference} js @param {number} bitmap
 * @param {number} palette @param {number} copy
 */
async function packedLocks(side, js, bitmap, palette, copy){
    const { guest, rig, call, make } = js;
    const { object, words, f, all, runCall } = side;
    const base = rig.published(bitmap).state.address;
    const converter = await make('CreateFormatConverter');
    object('WIC_NEW', 3, { kind: f.WIC_CONVERTER });
    runCall();
    guest.setGuid(280, FORMATS[16].guid);
    object('WIC_INIT', 3, { level: 10, to: 17 });
    runCall(await call(converter, 'Initialize', [bitmap, 280, 0, 0, 0, 0, 0]));
    for (const mode of [10, 11])
    {
        object('WIC_FIXED', 1, { mode });
        runCall(await call(palette, 'InitializePredefined', [mode, 0]));
        object('WIC_SET_PALETTE', 10, { level: 1 });
        runCall(await call(bitmap, 'SetPalette', [palette]));
        object('WIC_CUSTOM', 1, { entries: 0 });
        runCall(await call(palette, 'InitializeCustom', [0, 0]));
        object('WIC_COPY_PALETTE', 3, { level: 2 });
        runCall(await call(converter, 'CopyPalette', [copy]));
        await checkPalette(side, js, 2, copy);
        assert.equal(await pixels(side, js, 3, converter, [1, 0, 3, 4], 13, 51), 0);
    }
    guest.set32s(192, [1, 1, 2, 3]);
    const area = { x: 1, y: 1, width: 2, height: 3 };
    /** @type {number[]} */
    const readers = [];
    for (const level of [4, 5])
    {
        object('WIC_LOCK', 10, { ...area, level, mode: 5 });
        runCall(await call(bitmap, 'Lock', [192, 5, 224]));
        const reader = guest.ptr(224);
        readers.push(reader);
        object('WIC_DESCRIBE', level);
        runCall();
        assert.equal(await call(reader, 'GetDataPointer', [216, 240]), 0);
        assert.equal(await call(reader, 'GetStride', [248]), 0);
        assert.equal(await call(reader, 'GetSize', [320, 324]), 0);
        assert.deepEqual([words[f.width], words[f.height], words[f.stride], words[f.size]],
            [guest.u32(320), guest.u32(324), guest.u32(248), guest.u32(216)]);
        assert.equal(words[f.offset] + HIGH * words[f.stored] - all.byteOffset - PIXELS - 1024,
            guest.ptr(240) - base);
    }
    object('WIC_ADDREF', 4);
    runCall();
    assert.equal(words[f.result], await rig.method(readers[0], 1, []));
    await drop(side, js, 4, readers[0]);
    await drop(side, js, 5, readers[1]);
    object('WIC_LOCK', 10, { ...area, level: 5, mode: 2 });
    const error = await call(bitmap, 'Lock', [192, 2, 224]);
    assert.equal(error, WINCODEC.ALREADYLOCKED);
    runCall(error);
    await drop(side, js, 4, readers[0]);
    for (const mode of [0, 2])
    {
        object('WIC_LOCK', 10, { ...area, level: 5, mode });
        runCall(await call(bitmap, 'Lock', [192, mode, 224]));
    }
    await drop(side, js, 3, converter);
    await drop(side, js, 10, bitmap);
    assert.equal(rig.published(bitmap).destroyed, false);
    await drop(side, js, 5, guest.ptr(224));
    assert.equal(rig.published(bitmap).destroyed, true);
    await drop(side, js, 1, palette);
    await drop(side, js, 2, copy);
}

/** @param {Side} side @param {Reference} js */
async function bitmapRows(side, js){
    const { guest, rig, make, call } = js;
    const { f, all, object, withhold, runCall, random, words } = side;
    for (const from of [1, 2, 3, 8, 14, 17])
    {
        const format = FORMATS[from - 1];
        guest.setGuid(256, format.guid);
        const width = 17;
        const height = 6;
        const row = Math.ceil(width * format.bpp / 8);
        const pitch = row + 7;
        const count = pitch * height;
        const address = rig.heap.allocate(count);
        const data = random(count);
        rig.memory.set(data, address);
        all.set(data, PIXELS);
        const hr = await js.section([width, height, 256, address, pitch, 0, 208]);
        assert.equal(hr, 0);
        const bitmap = guest.ptr(208);
        object('WIC_NEW', 1, { kind: f.WIC_SOURCE, mode: 2, from, width, height, pitch });
        words[f.src + f.present] = 0;
        runCall(hr);
        object('WIC_NEW', 2, { kind: f.WIC_SOURCE, from, width, height, offset: 1024 });
        withhold(f.offset, count - 8, f.BAD_RECORD);
        const blank = await make('CreateBitmap', [width, height, 256, 0]);
        runCall();
        const bytes = Math.ceil(row / 4) * 4 * height;
        const start = rig.published(blank).state.address;
        assert.deepEqual(all.slice(PIXELS + 1024, PIXELS + 1024 + bytes),
            rig.memory.slice(start, start + bytes));
        const first = STATE / 4 + f.HEADER_WORDS;
        withhold(first + f.row_pitch, row - 1, f.BAD_RECORD);
        withhold(first + f.SLOT_WORDS + COLORS + f.start_byte, 1, f.BAD_RECORD);
        object('WIC_NEW', 3, { kind: f.WIC_PALETTE });
        runCall();
        const palette = await make('CreatePalette');
        object('WIC_COPY_PALETTE', 1, { level: 3 });
        const unavailable = await call(bitmap, 'CopyPalette', [palette]);
        assert.equal(unavailable, WINCODEC.PALETTEUNAVAILABLE);
        runCall(unavailable);
        guest.setPtr(232, address);
        const rect = [1, 1, 14, 4];
        const stride = Math.ceil(14 * format.bpp / 8) + 2;
        assert.equal(await pixels(side, js, 1, bitmap, rect, stride, 4 * stride, PIXELS + 5), 0);
        assert.deepEqual(all.slice(PIXELS, PIXELS + count),
            rig.memory.slice(address, address + count));
        const flip = await make('CreateBitmapFlipRotator');
        object('WIC_NEW', 4, { kind: f.WIC_ROTATOR });
        runCall();
        object('WIC_DESCRIBE', 4);
        runCall(await call(flip, 'GetPixelFormat', [256]));
        object('WIC_INIT', 4, { level: 1, mode: 0x80000005 });
        runCall(await call(flip, 'Initialize', [bitmap, 0x80000005]));
        object('WIC_INIT', 4, { level: 1, mode: 0 });
        runCall(await call(flip, 'Initialize', [bitmap, 0]));
        object('WIC_DESCRIBE', 4);
        runCall();
        assert.equal(await call(flip, 'GetSize', [128, 132]), 0);
        assert.deepEqual([words[f.width], words[f.height]], [guest.u32(128), guest.u32(132)]);
        assert.equal(words[f.from], from);
        const out = Math.ceil(4 * format.bpp / 8) + 1;
        assert.equal(await pixels(side, js, 4, flip, [1, 2, 4, 13], out, 13 * out), 0);
        await drop(side, js, 1, bitmap);
        await drop(side, js, 4, flip);
        await drop(side, js, 3, palette);
        await drop(side, js, 2, blank);
        rig.heap.free(address);
    }
}

/** @param {Side} side @param {Reference} js */
async function foreign(side, js){
    const { guest, rig, make, call } = js;
    const { object, bind, all, f, random, runCall } = side;
    const pointer = rig.heap.allocate(guest.pointerSize);
    const table = rig.heap.allocate(guest.pointerSize * 10);
    guest.setPtr(pointer, table);
    const data = random(1024);
    guest.setPtr(table + 7 * guest.pointerSize, rig.guestFunction(([, at])=>{
        guest.set32(at, 0);
        return 0;
    }));
    guest.setPtr(table + 8 * guest.pointerSize, rig.guestFunction(([, at])=>{
        guest.set32(at, 301);
        return 0;
    }));
    guest.setPtr(table + 9 * guest.pointerSize, rig.guestFunction(([, count, at, got])=>{
        assert.equal(count, 256);
        guest.setBytes(at, data);
        guest.set32(got, 280);
        return 0;
    }));
    const pal = await make('CreatePalette');
    object('WIC_NEW', 1, { kind: f.WIC_PALETTE });
    runCall();
    object('WIC_FOREIGN', 1, { entries: 301, count: 280 });
    all.set(data, INPUT);
    bind(f.palette, INPUT, data.length);
    runCall(await call(pal, 'InitializeFromPalette', [pointer]));
    await checkPalette(side, js, 1, pal);
    await drop(side, js, 1, pal);

    // The guest writes its private input before failing. The caller's output
    // stays untouched. The same transform can pull it again on the next call.
    let status = INVALID;
    let held = 0;
    for (let slot = 1; slot <= 7; slot++)
    {
        const entry = rig.guestFunction(([, at, stride, size, dst])=>{
            if (slot === 1 || slot === 2)
            {
                held += slot === 1 ? 1 : -1;
            }
            if (slot === 3)
            {
                guest.set32(at, 2);
                guest.set32(stride, 2);
            }
            if (slot === 4)
            {
                guest.setGuid(at, FORMATS[7].guid);
            }
            if (slot === 7)
            {
                assert.equal(size, 4);
                guest.set16(dst, 0x0201);
                guest.set16(dst + stride, 0x0403);
                return status;
            }
            return 0;
        });
        guest.setPtr(table + slot * guest.pointerSize, entry);
    }
    const flip = await make('CreateBitmapFlipRotator');
    object('WIC_NEW', 1, { kind: f.WIC_FRAME, from: 8, width: 2, height: 2, pitch: 2 });
    runCall();
    object('WIC_NEW', 2, { kind: f.WIC_ROTATOR });
    runCall();
    object('WIC_INIT', 2, { level: 1, mode: 8 });
    side.words[f.src + f.present] = 0;
    runCall(await call(flip, 'Initialize', [pointer, 8]));
    assert.equal(held, 1);
    all.set([1, 2, 3, 4], PIXELS);
    for (status of [INVALID, 0])
    {
        guest.fill(JS_OUT, 0xed, 6);
        all.fill(0xed, OUTPUT, OUTPUT + 6);
        object('WIC_COPY_PIXELS', 2, { width: 2, height: 2, stride: 3, size: 5, usage: status });
        bind(f.dest, OUTPUT, 5);
        const hr = await call(flip, 'CopyPixels', [0, 3, 5, JS_OUT]);
        assert.equal(hr, status);
        runCall(hr);
        assert.deepEqual(all.slice(OUTPUT, OUTPUT + 6), rig.memory.slice(JS_OUT, JS_OUT + 6));
    }
    await drop(side, js, 2, flip);
    assert.equal(held, 0);
    object('WIC_RELEASE', 1);
    runCall();
}

/** @param {Side} side */
function frames(side){
    const { f, all, words, begin, object, bind, withhold, runCall } = side;
    const gif = Uint8Array.of(71, 73, 70, 56, 57, 97, 1, 0, 1, 0, 128, 0, 17,
        4, 5, 6, 40, 50, 60, 33, 249, 4, 1, 0, 0, 0, 0, 44, 0, 0, 0, 0, 1, 0, 1, 0,
        0, 2, 2, 68, 1, 0, 59);
    const tiff = Uint8Array.from(Buffer.from(PICTURES.tiff_rgba_lzw.file, 'base64'));
    const icon = new Uint8Array(74);
    const view = new DataView(icon.buffer);
    icon.set([1, 0, 1, 0, 2, 1], 2);
    view.setUint32(14, 52, true);
    view.setUint32(18, 22, true);
    icon.set([40, 0, 0, 0, 2, 0, 0, 0, 2, 0, 0, 0, 1, 0, 32, 0], 22);
    icon.set([23, 45, 99, 0, 76, 80, 90, 0, 128], 62);
    for (const name of ['Gif', 'Tiff', 'Ico', 'Ico'])
    {
        const decoder = CONTAINERS.find(c=>c.name === name);
        assert.ok(decoder?.decode);
        const file = name === 'Gif' ? gif : name === 'Tiff' ? tiff : icon;
        const frame = decoder.decode(file).frames[0];
        const { width, height } = frame;
        const pitch = frame.pixels.length / height;
        const args = { columns: width, rows: height, pitch };
        if (name === 'Gif')
        {
            const decoded = decodeGifIndexed(file);
            const first = decoded.frames[0];
            begin('READY_GIF', { ...args, entries: first.table.length / 3,
                mode: decoded.aspect, alpha: first.transparent });
            all.set(first.indices, INPUT);
            all.set(first.table, INPUT + 128);
            bind(f.palette, INPUT + 128, first.table.length);
        }
        else if (name === 'Tiff')
        {
            begin('READY_TIFF', args);
            all.set(decodeTiff(file).rgba, INPUT);
        }
        else
        {
            begin('READY_ICON', { ...args, depth: 32 });
            all.set(icon.subarray(62), INPUT);
            bind(f.table, INPUT + 8, 4);
        }
        const n = frame.pixels.length;
        const count = frame.palette?.length ?? 0;
        const size = n + count * 4;
        bind(f.src, INPUT, n);
        bind(f.dest, PIXELS, size);
        withhold(f.dest + f.present, size - 1, f.NEED_DEST);
        withhold(f.src + f.present, n - 1, f.NEED_SRC);
        if (name === 'Gif')
        {
            withhold(f.palette + f.present, 5, f.NEED_PALETTE);
        }
        if (name === 'Ico')
        {
            if (icon[65] === 0)
            {
                withhold(f.table + f.present, 0, f.NEED_TABLE);
            }
            else
            {
                words[f.table + f.present] = 0;
            }
        }
        runCall();
        assert.equal(words[f.to], FORMATS.indexOf(frame.format) + 1);
        assert.equal(words[f.result], n);
        assert.equal(words[f.count], count);
        assert.deepEqual(all.slice(PIXELS, PIXELS + n), frame.pixels);
        const dpi = new DataView(all.buffer, all.byteOffset);
        assert.equal(dpi.getFloat64(4 * f.max_width, true), frame.dpiX);
        assert.equal(words[f.requested_depth], 0x40580000);
        const metadata = { max_width: words[f.max_width], max_height: words[f.max_height],
            max_depth: words[f.max_depth], requested_depth: words[f.requested_depth] };
        object('WIC_NEW', 1, { kind: f.WIC_FRAME, from: words[f.to], width, height,
            pitch, entries: count, ...metadata });
        if (count)
        {
            for (const [i, value] of (frame.palette ?? []).entries())
            {
                assert.equal(dpi.getUint32(PIXELS + n + i * 4, true), value);
            }
            bind(f.palette, PIXELS + n, count * 4);
        }
        words[f.src + f.present] = 0;
        runCall();
        object('WIC_COPY_PIXELS', 1, { width, height, stride: pitch, size: n });
        bind(f.dest, OUTPUT, n);
        withhold(f.src + f.present, n - 1, f.NEED_SRC);
        withhold(f.dest + f.lo, words[f.src + f.lo], f.BAD_RECORD);
        runCall();
        assert.deepEqual(all.slice(OUTPUT, OUTPUT + n), frame.pixels);
        object('WIC_RELEASE', 1);
        runCall();
        icon[65] = name === 'Ico' ? 45 : 0;
    }
}

/**
 * @param {Side} side @param {Reference} js @param {number} format
 * @param {boolean} cube @param {number} level @param {number} mode
 * @param {string} [fault]
 */
async function filter(side, js, format, cube, level, mode, fault = ''){
    const { rig } = js;
    const { all, words, f, random, begin, bind, runCall, withhold } = side;
    const top = level === D3DX_DEFAULT ? 0 : level;
    const texture = cube ? rig.cubeTexture(19, 0, 0, format, 1)
        : rig.texture(19, 11, 0, 0, format, 1);
    const state = rig.objects.get(texture);
    /** @type {number[][]} */
    const faces = cube ? state.faces : [state.surfaces];
    const levels = faces[0].length;
    const kind = cube ? 5 : 3;
    const last = levels - 1;
    const failure = 0x8876086c;
    const tableBytes = faces.length * levels * f.SURFACE_WORDS * 4;
    begin('FILTER_TEXTURE', { key: texture, mode, level, levels, kind,
        adjusted: Number(fault === 'heap') });
    bind(f.table, LOCKS, tableBytes);
    bind(f.dest, OUTPUT, PIXELS - OUTPUT);
    all.fill(0, LOCKS, LOCKS + tableBytes);
    all.fill(0xaa, OUTPUT, PIXELS);
    let offset = PLANES;
    /** @type {{id: number, at: number, start: number, length: number}[]} */
    const surfaces = [];
    /** @param {number} face @param {number} mip */
    const record = (face, mip)=>LOCKS / 4 + (face * levels + mip) * f.SURFACE_WORDS;
    for (const [face, ids] of faces.entries())
    {
        for (const [mip, id] of ids.entries())
        {
            const s = rig.objects.get(id);
            const { width, height } = s;
            const layout = layoutOf(format, width, height);
            s.pitch = layout.rowBytes + 1 + (mip * 7 + face * 3) % 13;
            const length = layout.rows * s.pitch + 6;
            const start = rig.heap.allocate(length);
            s.data = start + 3;
            const bytes = random(length);
            all.set(bytes, offset);
            rig.memory.set(bytes, start);
            surfaces.push({ id, at: offset, start, length });
            const p = record(face, mip);
            words[p + f.surface_width] = width;
            words[p + f.surface_height] = height;
            words[p + f.surface_format] = format;
            words[p + f.surface_pitch] = s.pitch;
            bind(p + f.surface_bytes, offset + 3, length - 6);
            offset += length;
        }
    }
    assert.ok(offset < WORK);
    if (fault === 'missing')
    {
        faces[4][last - 1] = 0;
        const missing = record(4, last - 1);
        words.fill(0, missing, missing + f.SURFACE_WORDS);
    }
    if (fault === 'description')
    {
        words[record(0, last) + f.desc_hr] = failure;
    }
    if (fault === 'lock')
    {
        words[record(0, top) + f.lock_hr] = 0x80004005;
    }
    if (fault === 'read')
    {
        words[record(0, top) + f.work_hr] = 0x8007000e;
    }
    if (fault === 'unlock')
    {
        words[record(0, top) + f.unlock_hr] = failure;
    }

    /** @type {number[][]} */
    const trace = [];
    /** @type {typeof rig.host} */
    const host = { ...rig.host };
    if (fault === 'heap')
    {
        host.heap = { ...rig.heap, allocate: ()=>0 };
    }
    if (fault === 'read')
    {
        host.guest = { ...rig.host.guest, snapshot: (at, size)=>{
            throw new NoRoom('bytes', size, 'after');
        } };
    }
    host.callGuest = async request=>{
        const { entry, args } = request;
        const method = entry - 0xe0000;
        const lock = method === 19 || method === 20;
        const face = cube && lock ? args[1] : D3DX_DEFAULT;
        const mip = method === 17 || lock ? args[cube && lock ? 2 : 1] : D3DX_DEFAULT;
        const flags = method === 19 ? args[args.length - 1] : 0;
        let answer;
        if (fault === 'description' && method === 17 && mip === last)
        {
            answer = failure;
        }
        else if (fault === 'lock' && method === 19)
        {
            answer = 0x80004005;
        }
        else
        {
            answer = await rig.host.callGuest(request);
            if (fault === 'unlock' && method === 20 && mip === top && (!cube || !face))
            {
                answer = failure;
            }
        }
        trace.push([method, face, mip, flags, answer >>> 0]);
        return answer;
    };
    const tools = createTextureTools(host);
    const before = all.slice(PLANES, offset);
    const records = all.slice(LOCKS, PLANES);
    const live = rig.live.size;
    const hr = (await rig.call(tools.D3DXFilterTexture, [texture, 0, level, mode])) | 0;
    assert.equal(rig.live.size, live);
    if (fault === 'missing' || fault === 'description')
    {
        assert.equal(hr, failure | 0);
    }
    if (fault === 'heap' || fault === 'read')
    {
        assert.equal(hr, 0x8007000e | 0);
    }
    if (!hr && top < last)
    {
        const first = record(0, top) + f.surface_bytes;
        const next = record(0, top + 1) + f.surface_bytes;
        const finalRecord = record(faces.length - 1, last);
        const end = finalRecord + f.surface_bytes;
        withhold(first + f.present, 0, f.NEED_SRC);
        withhold(end + f.present, 0, f.NEED_DEST);
        withhold(f.table + f.present, tableBytes - 1, f.NEED_TABLE);
        withhold(f.dest + f.present, trace.length * f.EVENT_WORDS * 4 - 1, f.NEED_DEST);
        withhold(next + f.lo, words[first + f.lo], f.BAD_RECORD);
        withhold(next + f.hi, 0xffffffff, f.BAD_RECORD);
        withhold(end + f.lo, words[first + f.lo], f.BAD_RECORD);
        withhold(finalRecord + f.lock_hr, f.NEED_SRC, f.BAD_RECORD);
        withhold(finalRecord + f.work_hr, f.NEED_ROOM, f.BAD_RECORD);
        withhold(record(0, last) + f.desc_hr, f.NEED_TABLE, f.BAD_RECORD);
        withhold(record(0, top + 1) + f.surface_pitch, 0, f.BAD_RECORD);
    }
    runCall(hr, trace.length > 0);
    assert.equal(words[f.result], trace.length);
    for (const [i, expected] of trace.entries())
    {
        const p = OUTPUT / 4 + i * f.EVENT_WORDS;
        assert.deepEqual([words[p + f.method], words[p + f.which_face],
            words[p + f.which_level], words[p + f.lock_flags], words[p + f.answer]], expected);
    }
    assert.ok(all.subarray(OUTPUT + trace.length * f.EVENT_WORDS * 4, PIXELS)
        .every(value=>value === 0xaa));
    assert.deepEqual(all.slice(LOCKS, PLANES), records);
    for (const { id, at, start, length } of surfaces)
    {
        assert.equal(rig.objects.get(id).locked, false);
        assert.deepEqual(all.slice(at, at + length), rig.memory.slice(start, start + length),
            `format ${format} level ${level} mode ${mode} surface ${id} ${fault}`);
    }
    if (fault === 'missing')
    {
        assert.notDeepEqual(all.slice(PLANES, offset), before);
        const untouched = surfaces[4 * levels + last - 1].at;
        assert.deepEqual(all.slice(untouched, offset), before.slice(untouched - PLANES));
    }
    else if (hr)
    {
        assert.deepEqual(all.slice(PLANES, offset), before);
    }
}

/** @param {Side} side @param {Reference} js */
async function filters(side, js){
    const { rig } = js;
    const { f, begin, runCall, words, bind } = side;
    const tools = createTextureTools(rig.host);
    for (const kind of [0, 4])
    {
        const key = kind ? rig.object({ kind: 'volume', levels: [] }) : 0;
        const hr = (await rig.call(tools.D3DXFilterTexture, [key, 0, 0, 5])) | 0;
        assert.equal(hr, (kind ? 0x80004001 : 0x8876086c) | 0);
        begin('FILTER_TEXTURE', { key, kind, mode: 5 });
        bind(f.dest, OUTPUT, f.EVENT_WORDS * 4);
        runCall(hr, kind !== 0);
        assert.equal(words[f.result], Number(kind !== 0));
        if (kind)
        {
            assert.equal(words[OUTPUT / 4 + f.method], 10);
            assert.equal(words[OUTPUT / 4 + f.answer], kind);
        }
    }
    for (const format of [21, 23, 26, 28, 36, 63, FMT.DXT1, FMT.DXT2, FMT.DXT3,
        FMT.DXT4, FMT.DXT5])
    {
        await filter(side, js, format, false, D3DX_DEFAULT, D3DX_DEFAULT);
        await filter(side, js, format, true, 1, 0x10002);
        await filter(side, js, format, true, 0, 5);
    }
    await filter(side, js, 21, false, 4, 1);
    await filter(side, js, 21, false, 0, 0);
    await filter(side, js, 21, false, 0xfffffffe, 2);
    await filter(side, js, 112, false, 1, 5);
    for (const fault of ['heap', 'description', 'lock', 'read', 'unlock', 'missing'])
    {
        await filter(side, js, 21, true, 1, 3, fault);
    }
    await filter(side, js, FMT.DXT5, true, 1, D3DX_DEFAULT, 'missing');
}

for (const wide of [false, true])
{
    test(`WIC lifetimes and D3DXFilterTexture in Cellar memory${wide ? 64 : 32}`, async()=>{
        assert.equal(SOURCE_SHA256, sourceDigest(PARTS.images));
        const run = await createMemory({ memory: { hot: 32 << 20, reserve: wide ? HIGH : 0 },
            threads: 2, small: 1 << 16 });
        const low = run.place(SIZE * 2, { name: 'images' });
        const high = wide ? run.place(HIGH, { name: 'images', reaching: true }) : 0;
        try
        {
            assert.equal(run.address, wide ? 'i64' : 'i32');
            const at = wide ? HIGH + low : low;
            if (wide)
            {
                assert.ok(high > 0 && at + SIZE <= high + HIGH);
                run.reach(high, at - high, at - high + SIZE);
            }
            const guard = new Uint8Array(run.memory.buffer, low, SIZE).fill(0x71);
            const side = fixture(run, at);
            const js = reference(wide ? 8 : 4);
            await regressions(side, js);
            await lifetime(side, js);
            await bitmapRows(side, js);
            await foreign(side, js);
            frames(side);
            await filters(side, js);
            if (wide)
            {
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
