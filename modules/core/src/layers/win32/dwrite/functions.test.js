/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { IID, bitsOf, createDwriteFunctions, floatOf } from './functions.js';
import { GuestFont, writeSfnt } from './sfnt.js';
import { glyphTables } from './outline.fixture.js';
import { createRenderTargets } from './render-target.js';
import { guestOver, piecesVolume, splitGuestOver } from '../common/guest.fixture.js';
import { readIntoHeap } from '../kernel32/vfs.js';
import { fontWithNames } from '../gdi32/faces.test.js';
import { NoRoom } from '@bottlify/cellar';
import { processBytes } from '../../../system/byte-range.js';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { MADE_BYTES } from '../../../system/port.js';
import { argBytesOf } from '../../../system/signature.js';

const S_OK = 0;
const E_INVALIDARG = 0x80070057;
const E_NOINTERFACE = 0x80004002;
const E_OUTOFMEMORY = 0x8007000e;
const E_NOT_SUFFICIENT_BUFFER = 0x8007007a;
const DWRITE_E_NOFONT = 0x88985002;
const DWRITE_E_FILENOTFOUND = 0x88985003;
const DWRITE_E_UNSUPPORTEDOPERATION = 0x88985009;
const IID_TEXT_ANALYZER = '{B7E6163E-7F46-43B4-84B3-E4E6249C365D}';
const IID_GLYPH_RUN_ANALYSIS = '{7D97DBF7-E085-42D4-81E3-6A883BDED118}';
const IID_RENDERING_PARAMS = '{2F0DA53A-2ADD-47CD-82EE-D9EC34688E75}';

/**
 * Guest memory from `base`, a heap, published interfaces as pointers, and a
 * program's own COM objects as tables of JS functions, at the process's width.
 *
 * @param {{ measure?: any, files?: Record<string, Uint8Array>, pointerSize?: 4 | 8,
 *     base?: number, room?: number, frames?: number[] }} [options]
 */
function harness(options = {}){
    const { pointerSize = 4, base = 0 } = options;
    const memory = new Uint8Array(1 << 24);
    const view = new DataView(memory.buffer);
    const guest = options.frames ? splitGuestOver(memory, pointerSize, options.frames, 0, base)
        : guestOver(memory, pointerSize, [], 0, base);
    let next = base + 0x100000;
    /** @type {Map<number, { object: any, iid: string }>} */
    const pointers = new Map();
    /** @type {Map<any, Map<string, number>>} */
    const published = new Map();
    /** @type {Map<number, (args: number[]) => number | Promise<number>>} */
    const entries = new Map();
    /** @type {{ api: string, detail: string, kind?: string }[]} */
    const said = [];
    let result = 0;
    const volume = piecesVolume(options.files ?? {});
    /** The blocks given back. @type {number[]} */
    const freed = [];
    const host = {
        guest,
        heap: {
            allocate: (/** @type {number} */ bytes)=>{
                if (bytes > (options.room ?? Infinity))
                {
                    return 0;
                }
                const at = next;
                next += (bytes + 15) & ~15;
                return at;
            },
            free: (/** @type {number} */ at)=>void freed.push(at),
        },
        vtables: {
            publish: (/** @type {any} */ object, /** @type {string} */ iid)=>{
                const record = object.interfaceFor(iid);
                if (!record)
                {
                    return 0;
                }
                let byIid = published.get(object);
                if (!byIid)
                {
                    byIid = new Map();
                    published.set(object, byIid);
                }
                let pointer = byIid.get(record.id);
                if (!pointer)
                {
                    pointer = next;
                    next += 16;
                    byIid.set(record.id, pointer);
                    pointers.set(pointer, { object, iid: record.id });
                }
                return pointer;
            },
        },
        objectAt: (/** @type {number} */ pointer)=>pointers.get(pointer)?.object ?? null,
        callGuest: async(/** @type {{ entry: number, args: number[] }} */ call)=>{
            const fn = entries.get(call.entry);
            if (!fn)
            {
                throw new Error(`no guest function at ${call.entry}`);
            }
            return fn(call.args);
        },
        currentThread: ()=>undefined,
        readIntoHeap: (/** @type {string} */ path)=>readIntoHeap(volume, { heap: host.heap, guest },
            path),
        modified: (/** @type {string} */ path)=>(volume.stat(path) ? 1n : null),
        fpu: { setResult: (/** @type {number} */ value)=>{
            result = value;
        } },
        divergence: (/** @type {string} */ api, /** @type {string} */ detail,
            /** @type {string} */ kind)=>said.push({ api, detail, kind }),
        measure: options.measure ?? { metrics: ()=>null, textWidth: ()=>null, glyph: ()=>null },
    };
    const fns = createDwriteFunctions(/** @type {any} */ (host));
    const alloc = (/** @type {number} */ bytes)=>host.heap.allocate(bytes);
    const u32 = (/** @type {number} */ at)=>guest.u32(at);
    const ptr = (/** @type {number} */ at)=>guest.ptr(at);
    /** @param {string} text */
    const wide = text=>{
        const at = alloc((text.length + 1) * 2);
        guest.writeWide(at, text);
        return at;
    };
    /**
     * A method of a published interface, by name.
     *
     * @param {number} pointer @param {string} name @param {...number} args
     */
    const call = async(pointer, name, ...args)=>{
        const { object, iid } = /** @type {{ object: any, iid: string }} */ (pointers.get(pointer));
        const method = object.interfaceFor(iid).methods.find((/** @type {any} */ m)=>m.name === name);
        assert.ok(method, `${name} on ${iid}`);
        assert.equal(argBytesOf(method, { method: true }), 4 + args.length * 4,
            `${name}: ${args.length} arguments`);
        return (await method.invoke(object, args)) >>> 0;
    };
    /** A program's COM object: a vtable of functions, IUnknown's first. @param {Function[]} methods */
    const guestObject = methods=>{
        const object = alloc(8);
        const table = alloc(pointerSize * (3 + methods.length));
        guest.setPtr(object, table);
        [()=>E_NOINTERFACE, ()=>2, ()=>1, ...methods].forEach((fn, slot)=>{
            const entry = 0x7000000 + entries.size;
            entries.set(entry, args=>fn(...args.slice(1)));
            guest.setPtr(table + slot * pointerSize, entry);
        });
        return object;
    };
    /** @param {string} iid */
    const guid = iid=>{
        const at = alloc(16);
        guest.setGuid(at, iid);
        return at;
    };
    /** A LOGFONTW's face name. @param {number} logfont @param {string} name */
    const faceName = (logfont, name)=>guest.writeWide(logfont + 28, name);
    const factory = async(type = 0)=>{
        const out = alloc(8);
        assert.equal(fns.DWriteCreateFactory.handler([type, guid(IID.FACTORY), out]) >>> 0, S_OK);
        return ptr(out);
    };
    return { memory, view, host, fns, alloc, u32, ptr, wide, call, guestObject, guid, factory, said,
        faceName, freed,
        result: ()=>result, pointers };
}

test('DWriteCreateFactory: one shared factory, isolated ones of their own', async()=>{
    const h = harness();
    const shared = await h.factory(0);
    assert.equal(await h.factory(0), shared);
    assert.notEqual(await h.factory(1), await h.factory(1));
    const out = h.alloc(4);
    assert.equal(h.fns.DWriteCreateFactory.handler([2, h.guid(IID.FACTORY), out]) >>> 0,
        E_INVALIDARG);
    assert.equal(h.fns.DWriteCreateFactory.handler([0, h.guid(IID.FONT), out]) >>> 0,
        E_NOINTERFACE);
    assert.equal(h.u32(out), 0);
});

test('the system collection: families, the nearest font, its face', async()=>{
    const h = harness();
    const factory = await h.factory(1);
    const out = h.alloc(16);
    assert.equal(await h.call(factory, 'GetSystemFontCollection', out, 0), S_OK);
    const collection = h.u32(out);
    assert.equal(await h.call(factory, 'GetSystemFontCollection', out + 4, 0), S_OK);
    assert.equal(h.u32(out + 4), collection, 'the same collection each time');
    assert.equal(await h.call(collection, 'FindFamilyName', h.wide('tahoma'), out, out + 4), S_OK);
    assert.equal(h.u32(out + 4), 1, 'found, whatever the case');
    const index = h.u32(out);
    assert.equal(await h.call(collection, 'GetFontFamily', index, out + 8), S_OK);
    const family = h.u32(out + 8);
    assert.equal(await h.call(family, 'GetFontCount'), 2, 'Tahoma has no italics');
    assert.equal(await h.call(family, 'GetFirstMatchingFont', 400, 5, 2, out + 12), S_OK);
    const font = h.u32(out + 12);
    assert.equal(await h.call(font, 'GetStyle'), 1, 'an italic asked of Tahoma is oblique');
    assert.equal(await h.call(font, 'GetSimulations'), 2);
    assert.equal(await h.call(font, 'HasCharacter', 0xd800, out), S_OK);
    assert.equal(h.u32(out), 0);
    assert.equal(await h.call(font, 'CreateFontFace', out), S_OK);
    const face = h.u32(out);
    assert.equal(await h.call(face, 'GetSimulations'), 2);
    const codes = h.alloc(8);
    h.view.setUint32(codes, 0x41, true);
    h.view.setUint32(codes + 4, 0x10000, true);
    const glyphs = h.alloc(4);
    assert.equal(await h.call(face, 'GetGlyphIndices', codes, 2, glyphs), S_OK);
    assert.deepEqual([h.view.getUint16(glyphs, true), h.view.getUint16(glyphs + 2, true)],
        [0x41, 0]);
    // No code points: the indices cleared to the count where they lie, a
    // count the buffer does not have refused where the memory ends, never a
    // host buffer of that count first.
    h.view.setUint32(glyphs, 0xffffffff, true);
    assert.equal(await h.call(face, 'GetGlyphIndices', 0, 2, glyphs), E_INVALIDARG);
    assert.equal(h.u32(glyphs), 0, 'cleared');
    const before = process.memoryUsage().external;
    const refused = await Promise.resolve().then(()=>h.call(face, 'GetGlyphIndices', 0,
        0x7fffffff, glyphs)).then(()=>null, e=>e);
    const grown = process.memoryUsage().external - before;
    assert.ok(refused !== null, 'past the memory, the write refused');
    assert.ok(grown < 4 * 2 ** 20, `${grown} bytes grown`);
    const metrics = h.alloc(20);
    await h.call(face, 'GetMetrics', metrics);
    assert.equal(h.view.getUint16(metrics, true), 2048);
    const table = h.alloc(16);
    const file = h.pointers.get(face)?.object.state.face.file;
    assert.equal(file.bytes, null, 'metrics do not need a file in memory');
    const { allocate } = h.host.heap;
    h.host.heap.allocate = ()=>0;
    h.memory.fill(99, table, table + 16);
    assert.equal(await h.call(face, 'TryGetFontTable', 0x1234, table,
        table + 4, table + 8, table + 12), S_OK, 'a missing table needs no file either');
    h.memory.fill(99, table, table + 16);
    assert.equal(await h.call(face, 'TryGetFontTable', 0x70616d63, table,
        table + 4, table + 8, table + 12), E_OUTOFMEMORY);
    assert.ok(h.memory.subarray(table, table + 16).every(byte=>byte === 0));
    h.host.heap.allocate = allocate;
    assert.equal(await h.call(face, 'TryGetFontTable', 0x70616d63 /* 'cmap' */, table,
        table + 4, table + 8, table + 12), S_OK);
    assert.equal(h.u32(table + 12), 1);
    assert.equal(h.view.getUint16(h.u32(table) + 2, false), 1, 'the cmap table, in guest memory');
    assert.ok(file.bytes instanceof GuestFont);
    assert.ok(h.u32(table) > file.bytes.byteOffset);
    h.host.heap.allocate = ()=>0;
    assert.equal(await h.call(face, 'TryGetFontTable', 0x78746d68 /* 'hmtx' */, table,
        table + 4, table + 8, table + 12), S_OK);
    assert.equal(h.u32(table + 4), 0x250 * 4 + (0xffff - 0x250) * 2);
    assert.ok(h.u32(table) + h.u32(table + 4) <= file.bytes.byteOffset + file.bytes.length);
    h.host.heap.allocate = allocate;
    const base = file.bytes.byteOffset;
    h.host.guest.set32(out, 1);
    assert.equal(await h.call(face, 'GetFiles', out, out + 4), S_OK);
    const ref = h.u32(out + 4);
    assert.equal(await h.call(ref, 'GetLoader', out), S_OK);
    const loader = h.u32(out);
    assert.equal(await h.call(ref, 'GetReferenceKey', out, out + 4), S_OK);
    assert.equal(await h.call(loader, 'CreateStreamFromKey', h.u32(out), h.u32(out + 4),
        out + 8), S_OK);
    const stream = h.u32(out + 8);
    h.pointers.get(ref)?.object.release();
    h.pointers.get(face)?.object.release();
    assert.equal(await h.call(stream, 'ReadFileFragment', out, 0, 0, 10, 0, out + 4), S_OK);
    assert.equal(h.u32(out), base, 'the stream returns the same block as the table');
    assert.ok(!h.freed.includes(base));
    h.pointers.get(stream)?.object.release();
    assert.ok(h.freed.includes(base), 'the collection retains no complete files');
    assert.equal(file.bytes, null);
    assert.equal(await h.call(font, 'CreateFontFace', out), S_OK);
    assert.equal(await h.call(h.u32(out), 'TryGetFontTable', 0x70616d63, table,
        table + 4, table + 8, table + 12), S_OK);
    assert.ok(h.u32(table) > base + 130000, 'a reopened face gets a fresh file');
});

test('GDI interop: a LOGFONT to a font and back', async()=>{
    const h = harness();
    const factory = await h.factory(1);
    const out = h.alloc(8);
    assert.equal(await h.call(factory, 'GetGdiInterop', out), S_OK);
    const interop = h.u32(out);
    assert.equal(await h.call(factory, 'GetGdiInterop', out + 4), S_OK);
    assert.equal(h.u32(out + 4), interop);
    const logfont = h.alloc(92);
    h.view.setInt32(logfont + 16, 700, true);
    h.faceName(logfont, 'Arial');
    assert.equal(await h.call(interop, 'CreateFontFromLOGFONT', logfont, out), S_OK);
    const font = h.u32(out);
    assert.equal(await h.call(font, 'GetWeight'), 700);
    const back = h.alloc(92);
    assert.equal(await h.call(interop, 'ConvertFontToLOGFONT', font, back, out + 4), S_OK);
    assert.equal(h.view.getInt32(back + 16, true), 700);
    assert.equal(h.memory[back + 24], 8, 'OUT_OUTLINE_PRECIS');
    assert.equal(h.u32(out + 4), 1, 'a system font');
    h.faceName(logfont, 'Nowhere');
    assert.equal(await h.call(interop, 'CreateFontFromLOGFONT', logfont, out), DWRITE_E_NOFONT);
    assert.equal(h.u32(out), 0);
});

test('a render target owns its DIB and needs no temporary bitmap or matrix', ()=>{
    const guest = guestOver(new Uint8Array(4096));
    let room = false;
    let contexts = 0;
    let bitmaps = 0;
    let freed = 0;
    let selected = 1;
    let fail = false;
    const targets = createRenderTargets({
        host: /** @type {any} */ ({ guest, heap: {
            allocate: (/** @type {number} */ size)=>(room && size === 44 ? 128 : 0),
            free: ()=>freed++,
        } }),
        bitsOf, floatOf, floatAnswer: ()=>0,
        gdi(name, args){
            switch (name){
                case 'CreateCompatibleDC': return ++contexts;
                case 'DeleteDC': return --contexts;
                case 'GetCurrentObject': return selected;
                case 'CreateDIBSection':
                    guest.setPtr(args[3], 512);
                    bitmaps++;
                    return 2;
                case 'SelectObject': {
                    if (fail)
                    {
                        return 0;
                    }
                    const old = selected;
                    selected = args[1];
                    return old;
                }
                case 'DeleteObject': return --bitmaps;
                default: return 1;
            }
        },
        glyphRun: (args, matrix)=>{
            assert.equal(args[2], 0);
            assert.deepEqual(matrix, [1, 0, 0, 1, 3.5, 0]);
            return E_INVALIDARG | 0;
        },
        withCoverage: ()=>assert.fail('no run to draw'),
    });
    assert.equal(targets.create(0, 2, 2), null);
    assert.equal(contexts, 0);
    const target = targets.create(0, 0, 0);
    assert.ok(target, 'empty target needs only the stock bitmap');
    const methods = target.interfaceFor(IID.BITMAP_RENDER_TARGET)?.methods;
    const resize = methods?.find(m=>m.name === 'Resize')?.invoke;
    const draw = methods?.find(m=>m.name === 'DrawGlyphRun')?.invoke;
    const matrix = methods?.find(m=>m.name === 'SetCurrentTransform')?.invoke;
    assert.ok(resize && draw && matrix);
    room = true;
    fail = true;
    assert.equal(resize(target, [3, 3]), 0x80004005 | 0);
    assert.equal(bitmaps, 0);
    fail = false;
    assert.equal(resize(target, [2, 2]), S_OK);
    assert.equal(bitmaps, 1);
    assert.equal(freed, 2);
    room = false;
    assert.equal(resize(target, [4, 4]), E_OUTOFMEMORY | 0);
    assert.equal(target.state.width, 2);
    guest.set32s(32, [1, 0, 0, 1, 3.5, 0].map(bitsOf));
    assert.equal(matrix(target, [32]), S_OK);
    assert.equal(draw(target, [0, 0, 0, 1, 1, 0, 0]), E_INVALIDARG | 0);
    target.release();
    assert.equal(bitmaps, 0);
    assert.equal(contexts, 0);
});

test('DrawGlyphRun blends each clipped row with its own background and keeps alpha', ()=>{
    const memory = new Uint8Array(4096);
    const bits = 512;
    const guest = splitGuestOver(memory, 4, [bits + 5, bits + 10, bits + 19]);
    guest.snapshot = ()=>assert.fail('blend directly into the write block');
    let released = 0;
    const target = createRenderTargets({
        host: /** @type {any} */ ({ guest, heap: { allocate: ()=>128, free: ()=>{} } }),
        bitsOf, floatOf, floatAnswer: ()=>0,
        gdi(name, args){
            if (name === 'CreateDIBSection')
            {
                guest.setPtr(args[3], bits);
            }
            return 1;
        },
        glyphRun: ()=>/** @type {any} */ ({
            state: { bounds: { left: 1, top: 0, right: 4, bottom: 2 } },
            release: ()=>released++,
        }),
        withCoverage: (_o, _box, read)=>{
            read(Uint8Array.of(255, 0, 0, 255));
            return S_OK;
        },
    }).create(0, 3, 2);
    assert.ok(target);
    const iid = '{5E5A32A3-8DFF-4773-9FF6-0696EAB77267}';
    const draw = target.interfaceFor(iid)?.methods.find(m=>m.name === 'DrawGlyphRun');
    assert.ok(draw?.invoke);
    memory.fill(10, bits, bits + 12);
    memory.fill(20, bits + 12, bits + 24);
    assert.equal(draw.invoke(target, [0, 0, 0, 1, 1, 0x332211, 0]), S_OK);
    assert.deepEqual([...memory.subarray(bits, bits + 24)], [
        10, 10, 10, 10, 51, 34, 17, 10, 10, 10, 10, 10,
        20, 20, 20, 20, 20, 20, 20, 20, 51, 34, 17, 20,
    ]);
    assert.equal(released, 1);
    guest.writeInto = ()=>{ throw new RangeError('write'); };
    assert.throws(()=>draw.invoke?.(target, [0, 0, 0, 1, 1, 0x332211, 0]), /write/);
    assert.equal(released, 2, 'the face is released on write failure too');
    target.release();
});

test('a glyph row crossing the write scratch keeps the correct coverage and alpha', ()=>{
    const bits = 512;
    const width = MADE_BYTES / 4 + 1;
    const memory = new Uint8Array(bits + width * 4).fill(10);
    const guest = splitGuestOver(memory, 4, [bits + MADE_BYTES - 2, bits + MADE_BYTES + 1]);
    const coverage = new Uint8Array(width);
    coverage[width - 1] = 128;
    const target = createRenderTargets({
        host: /** @type {any} */ ({ guest, heap: { allocate: ()=>128, free: ()=>{} } }),
        bitsOf, floatOf, floatAnswer: ()=>0,
        gdi(name, args){
            if (name === 'CreateDIBSection')
            {
                guest.setPtr(args[3], bits);
            }
            return 1;
        },
        glyphRun: ()=>/** @type {any} */ ({
            state: { bounds: { left: 0, top: 0, right: width, bottom: 1 } }, release: ()=>{},
        }),
        withCoverage: (_o, _box, read)=>{
            read(coverage);
            return S_OK;
        },
    }).create(0, width, 1);
    assert.ok(target);
    const iid = '{5E5A32A3-8DFF-4773-9FF6-0696EAB77267}';
    const draw = target.interfaceFor(iid)?.methods.find(m=>m.name === 'DrawGlyphRun');
    assert.ok(draw?.invoke);
    assert.equal(draw.invoke(target, [0, 0, 0, 1, 1, 0x332211, 0]), S_OK);
    assert.deepEqual([...memory.subarray(-8)], [10, 10, 10, 10, 31, 22, 14, 10]);
    target.release();
});

test('rendering parameters are checked and kept', async()=>{
    const h = harness();
    const factory = await h.factory(1);
    const out = h.alloc(4);
    const make = (/** @type {number[]} */ values)=>h.call(factory, 'CreateCustomRenderingParams',
        ...values.slice(0, 3).map(bitsOf), values[3], values[4], out);
    assert.equal(await make([0, 0, 0, 0, 4]), E_INVALIDARG, 'gamma 0');
    assert.equal(await make([1, -0.1, 0, 0, 4]), E_INVALIDARG);
    assert.equal(await make([1, 0, 0, 3, 4]), E_INVALIDARG, 'pixel geometry past BGR');
    assert.equal(await make([1, 0, 0, 2, 7]), E_INVALIDARG, 'mode past outline');
    assert.equal(await make([0.9, 0.3, 2, 2, 4]), S_OK, 'a ClearType level past 1');
    const params = h.u32(out);
    await h.call(params, 'GetGamma');
    assert.equal(h.result(), floatOf(bitsOf(0.9)));
    assert.equal(await h.call(params, 'GetRenderingMode'), 4);
});

test('a local font file is read into the heap, its fragments handed from there', async()=>{
    // DirectWrite maps a font file into the process; past a mebibyte the
    // volume holds it in pieces, and it is read straight into a heap block.
    const font = new Uint8Array((1 << 20) + 100).map((_, at)=>at * 13 & 0xff);
    font.set(fontWithNames([[3, 0x409, 'Trajan Pro']]));
    const h = harness({ files: { 'C:\\title.ttf': font } });
    const factory = await h.factory(1);
    const out = h.alloc(4);
    assert.equal(await h.call(factory, 'CreateFontFileReference', h.wide('C:\\title.ttf'), 0,
        out), S_OK);
    const file = h.u32(out);
    const loader = h.alloc(4);
    assert.equal(await h.call(file, 'GetLoader', loader), S_OK);
    const key = h.alloc(8);
    assert.equal(await h.call(file, 'GetReferenceKey', key, key + 4), S_OK);
    const stream = h.alloc(4);
    assert.equal(await h.call(h.u32(loader), 'CreateStreamFromKey', h.u32(key), h.u32(key + 4),
        stream), S_OK);
    const fragment = h.alloc(8);
    assert.equal(await h.call(h.u32(stream), 'ReadFileFragment', fragment, 0x100000, 0, 64, 0,
        fragment + 4), S_OK);
    const start = h.u32(fragment);
    assert.deepEqual(h.memory.subarray(start, start + 64), font.subarray(0x100000, 0x100040));
    assert.equal(await h.call(h.u32(stream), 'ReadFileFragment', fragment, 0, 0, 64, 0,
        fragment + 4), S_OK);
    assert.equal(h.u32(fragment), start - 0x100000, 'one block, the file read once');
});

test('a font file lies in the heap while an object holds it, and goes with the last', async()=>{
    // Past a mebibyte, in pieces: read into one heap block, freed when the
    // last file, stream or face reading it is released, as DirectWrite
    // unmaps it; a block there is no room for is E_OUTOFMEMORY.
    const font = new Uint8Array((1 << 20) + 100).map((_, at)=>at * 13 & 0xff);
    font.set(fontWithNames([[3, 0x409, 'Trajan Pro']]));
    const h = harness({ files: { 'C:\\title.ttf': font } });
    const factory = await h.factory(1);
    const out = h.alloc(4);
    const name = h.wide('C:\\title.ttf');
    assert.equal(await h.call(factory, 'CreateFontFileReference', name, 0, out), S_OK);
    const file = h.u32(out);
    const loader = h.alloc(4);
    assert.equal(await h.call(file, 'GetLoader', loader), S_OK);
    const key = h.alloc(8);
    assert.equal(await h.call(file, 'GetReferenceKey', key, key + 4), S_OK);
    h.host.guest.view = ()=>assert.fail('the retained file is its address, not a joined view');
    h.host.guest.contiguous = ()=>null;
    const read = h.host.readIntoHeap;
    let reads = 0;
    h.host.readIntoHeap = path=>{
        reads++;
        return read(path);
    };
    const stream = h.alloc(4);
    const kind = h.alloc(16);
    assert.deepEqual(await Promise.all([
        h.call(h.u32(loader), 'CreateStreamFromKey', h.u32(key), h.u32(key + 4), stream),
        h.call(file, 'Analyze', kind, kind + 4, kind + 8, kind + 12),
    ]), [S_OK, S_OK]);
    assert.equal(h.u32(kind), 1);
    assert.equal(reads, 1);
    const fragment = h.alloc(8);
    assert.equal(await h.call(h.u32(stream), 'ReadFileFragment', fragment, 0, 0, 64, 0,
        fragment + 4), S_OK);
    const block = h.u32(fragment);
    const release = (/** @type {number} */ pointer)=>h.pointers.get(pointer)?.object.release();
    release(file);
    assert.ok(!h.freed.includes(block), 'the stream still holds the file');
    release(h.u32(stream));
    assert.ok(h.freed.includes(block), 'the last holder gone, its block freed');

    const tight = harness({ files: { 'C:\\title.ttf': font }, room: 1 << 20 });
    const small = await tight.factory(1);
    const answer = tight.alloc(4);
    assert.equal(await tight.call(small, 'CreateFontFileReference',
        tight.wide('C:\\title.ttf'), 0, answer), S_OK);
    assert.equal(await tight.call(tight.u32(answer), 'Analyze', answer, answer, answer, answer),
        E_OUTOFMEMORY);
});

test('a font file the program names: a local one, or not found', async()=>{
    const h = harness();
    const factory = await h.factory(1);
    const out = h.alloc(4);
    assert.equal(await h.call(factory, 'CreateFontFileReference', h.wide('C:\\none.ttf'), 0, out),
        DWRITE_E_FILENOTFOUND);
    const time = h.alloc(8);
    h.view.setUint32(time, 0x89abcdef, true);
    h.view.setUint32(time + 4, 0x01234567, true);
    assert.equal(await h.call(factory, 'CreateFontFileReference', h.wide('C:\\none.ttf'), time,
        out), S_OK, 'a file named with its time need not exist');
    const file = h.u32(out);
    const key = h.alloc(8);
    assert.equal(await h.call(file, 'GetReferenceKey', key, key + 4), S_OK);
    assert.equal(h.u32(h.u32(key)), 0x89abcdef, 'the key starts with the last write');
    assert.equal(h.u32(h.u32(key) + 4), 0x01234567);
    assert.equal(await h.call(file, 'Analyze', out, out, out, out), DWRITE_E_FILENOTFOUND);
});

for (const [pointerSize, base] of /** @type {[4 | 8, number][]} */ ([[4, 0], [8, 2 ** 32]]))
{
    test(`a program's loader streams a file it keys (${pointerSize * 8}-bit)`, async()=>{
        const h = harness({ pointerSize, base });
        const P = pointerSize;
        const factory = await h.factory(1);
        const arial = h.alloc(8);
        {
            const out = h.alloc(8);
            await h.call(factory, 'CreateFontFileReference',
                h.wide('C:\\WINDOWS\\Fonts\\arial.ttf'), 0,
                out);
            const face = h.alloc(8);
            await h.call(factory, 'CreateFontFace', 1, 1, out, 0, 0, face);
            const files = h.alloc(8);
            const count = h.alloc(8);
            h.host.guest.set32(count, 1);
            await h.call(h.ptr(face), 'GetFiles', count, files);
            const stream = h.alloc(8);
            const loader = h.alloc(8);
            await h.call(h.ptr(files), 'GetLoader', loader);
            const keyOut = h.alloc(8);
            await h.call(h.ptr(files), 'GetReferenceKey', keyOut, keyOut + P);
            assert.equal(await h.call(h.ptr(loader), 'CreateStreamFromKey', h.ptr(keyOut),
                h.u32(keyOut + P), stream), S_OK);
            h.host.guest.setPtr(arial, h.ptr(stream));
        }
        // The program's stream hands back the system face's bytes as its own font.
        const size = h.alloc(8);
        await h.call(h.ptr(arial), 'GetFileSize', size);
        const fragment = h.alloc(16);
        await h.call(h.ptr(arial), 'ReadFileFragment', fragment, 0, 0, h.u32(size), 0,
            fragment + 8);
        const data = h.ptr(fragment);
        const length = h.u32(size);
        let failRelease = true;
        h.host.guest.view = ()=>assert.fail('no joined view of the custom font');
        h.host.guest.contiguous = ()=>null;
        const stream = h.guestObject([
            /** @param {...any} args  two UINT64 by value: two stack dwords each, or a slot */
            (...args)=>
            {
                const [start, offset, bytes, context] = P === 8
                    ? [args[0], Number(args[1]), Number(args[2]), args[3]]
                    : [args[0], args[1], args[3], args[5]];
                h.host.guest.setPtr(start, data + offset);
                h.host.guest.setPtr(context, 0);
                return offset + bytes <= length ? S_OK : 0x80004005;
            },
            ()=>{
                if (failRelease)
                {
                    throw new Error('release failed');
                }
                return 0;
            },
            (/** @type {number} */ out)=>(h.host.guest.set32s(out, [length, 0]), S_OK),
            ()=>0x80004001,
        ]);
        /** @type {number[]} */
        const keys = [];
        const loader = h.guestObject([
            (/** @type {number} */ key, /** @type {number} */ bytes, /** @type {number} */ out)=>{
                for (let i = 0; i < bytes; i++)
                {
                    keys.push(h.host.guest.u8(key + i));
                }
                h.host.guest.setPtr(out, stream);
                return S_OK;
            },
        ]);
        const out = h.alloc(8);
        const key = h.alloc(8);
        h.host.guest.set32(key, 0x5a5a);
        assert.equal(await h.call(factory, 'CreateCustomFontFileReference', key, 4, loader, out),
            E_INVALIDARG, 'not registered');
        assert.equal(await h.call(factory, 'RegisterFontFileLoader', loader), S_OK);
        assert.equal(await h.call(factory, 'RegisterFontFileLoader', loader), 0x88985006);
        h.host.guest.snapshot = ()=>assert.fail('the retained key goes directly to its heap');
        assert.equal(await h.call(factory, 'CreateCustomFontFileReference', key, 4, loader, out),
            S_OK);
        const twin = h.alloc(P);
        const reference = h.alloc(P + 4);
        assert.equal(await h.call(h.ptr(out), 'GetReferenceKey', reference, reference + P), S_OK);
        const owner = h.ptr(reference);
        assert.notEqual(owner, key);
        assert.equal(await h.call(factory, 'CreateCustomFontFileReference', key, 4, loader, twin),
            S_OK);
        assert.equal(await h.call(h.ptr(twin), 'GetReferenceKey', reference, reference + P), S_OK);
        assert.equal(h.ptr(reference), owner);
        h.pointers.get(h.ptr(twin))?.object.release();
        assert.ok(!h.freed.includes(owner));
        h.host.guest.set32(key, 0);
        assert.equal(h.u32(owner), 0x5a5a);
        const kind = h.alloc(16);
        let destination = 0;
        const copy = h.host.guest.copy;
        h.host.guest.copy = (to, from, count, checked)=>{
            destination = to;
            copy(to, from, count, checked);
        };
        await assert.rejects(h.call(h.ptr(out), 'Analyze', kind, kind + 4, kind + 8, kind + 12),
            /release failed/);
        assert.ok(destination > base);
        assert.ok(h.freed.includes(destination));
        failRelease = false;
        const { allocate } = h.host.heap;
        for (const required of [P, 16, length])
        {
            h.host.heap.allocate = count=>count === required ? 0 : allocate(count);
            assert.equal(await h.call(h.ptr(out), 'Analyze', kind, kind + 4, kind + 8, kind + 12),
                E_OUTOFMEMORY, 'refusal in the loader, stream or data block');
        }
        h.host.heap.allocate = allocate;
        keys.length = 0;
        assert.equal(await h.call(h.ptr(out), 'Analyze', kind, kind + 4, kind + 8, kind + 12),
            S_OK);
        assert.deepEqual([h.u32(kind), h.u32(kind + 4), h.u32(kind + 8), h.u32(kind + 12)],
            [1, 2, 1, 1], 'a TrueType file of one face');
        assert.deepEqual(keys, [0x5a, 0x5a, 0, 0], 'the loader was handed the key');
        const face = h.alloc(8);
        assert.equal(await h.call(factory, 'CreateFontFace', 0, 1, out, 0, 0, face), 0x88985000,
            'a CFF face asked of a TrueType file');
        assert.equal(await h.call(factory, 'CreateFontFace', 7, 1, out, 0, 0, face),
            DWRITE_E_UNSUPPORTEDOPERATION);
        assert.equal(await h.call(factory, 'CreateFontFace', 6, 1, out, 0, 0, face), S_OK,
            'an unknown type takes the file\'s');
        const table = h.alloc(4 * P);
        assert.equal(await h.call(h.ptr(face), 'TryGetFontTable', 0x70616d63, table, table + P,
            table + 2 * P, table + 3 * P), S_OK);
        const cmap = h.ptr(table);
        assert.ok(cmap > destination && cmap + h.u32(table + P) <= destination + length);
        assert.equal(h.u32(table + 3 * P), 1);
        assert.equal(await h.call(h.ptr(face), 'GetType'), 1);
    });
}

for (const [pointerSize, base] of /** @type {[4 | 8, number][]} */ ([[4, 0], [8, 2 ** 32]]))
{
    test(`the analyzer reads the program's source and answers its sink (${pointerSize * 8}-bit)`,
        async()=>{
            const h = harness({ pointerSize, base });
            const g = h.host.guest;
            const factory = await h.factory(1);
            const out = h.alloc(8);
            assert.equal(await h.call(factory, 'CreateTextAnalyzer', out), S_OK);
            const analyzer = h.ptr(out);
            assert.equal(h.pointers.get(analyzer)?.iid, IID_TEXT_ANALYZER);
            const text = 'ab \u0645\u0646';
            const textAt = h.wide(text);
            /** @type {number[][]} */
            const runs = [];
            /** @type {number[][]} */
            const levels = [];
            /** @type {number[]} */
            let breaks = [];
            const source = h.guestObject([
                (/** @type {number} */ position, /** @type {number} */ to,
                    /** @type {number} */ length)=>
                {
                    g.setPtr(to, position < text.length ? textAt + position * 2 : 0);
                    g.set32(length, Math.max(0, text.length - position));
                    return S_OK;
                },
                ()=>0x80004001, ()=>0, ()=>0x80004001, ()=>0x80004001,
            ]);
            const sink = h.guestObject([
                (/** @type {number} */ at, /** @type {number} */ length, /** @type {number} */ sa)=>
                    (runs.push([at, length, g.u16(sa), h.u32(sa + 4)]), S_OK),
                (/** @type {number} */ at, /** @type {number} */ length,
                    /** @type {number} */ points)=>
                    (breaks = [...g.snapshot(points, length)], S_OK),
                (/** @type {number} */ at, /** @type {number} */ length,
                    /** @type {number} */ explicit,
                    /** @type {number} */ resolved)=>(levels.push([at, length, explicit, resolved]), S_OK),
                ()=>S_OK,
            ]);
            assert.equal(await h.call(analyzer, 'AnalyzeScript', source, 0, text.length, sink),
                S_OK);
            assert.deepEqual(runs, [[0, 3, 49, 0], [3, 2, 3, 0]], 'Latin, then Arabic');
            assert.equal(await h.call(analyzer, 'AnalyzeBidi', source, 0, text.length, sink), S_OK);
            assert.deepEqual(levels, [[0, 3, 0, 0], [3, 2, 0, 1]]);
            assert.equal(await h.call(analyzer, 'AnalyzeLineBreakpoints', source, 0, text.length,
                sink),
            S_OK);
            assert.equal(breaks.length, 5);
            assert.equal(breaks[2] & 0x10, 0x10, 'the space is white space');
            const { allocate } = h.host.heap;
            h.host.heap.allocate = n=>n === text.length ? 0 : allocate(n);
            assert.equal(await h.call(analyzer, 'AnalyzeLineBreakpoints', source, 0, text.length,
                sink), E_OUTOFMEMORY, 'no room for the guest output');
            h.host.heap.allocate = ()=>0;
            for (const name of ['AnalyzeLineBreakpoints', 'AnalyzeScript', 'AnalyzeBidi',
                'AnalyzeNumberSubstitution'])
            {
                assert.equal(await h.call(analyzer, name, source, 0, text.length, sink),
                    E_OUTOFMEMORY, 'no room for a callback parameter');
            }
        });
}

test('glyphs and placements: a glyph a character, advances at the size', async()=>{
    const h = harness();
    const factory = await h.factory(1);
    const out = h.alloc(4);
    await h.call(factory, 'CreateTextAnalyzer', out);
    const analyzer = h.u32(out);
    await h.call(factory, 'GetGdiInterop', out);
    const logfont = h.alloc(92);
    h.faceName(logfont, 'Arial');
    await h.call(h.u32(out), 'CreateFontFromLOGFONT', logfont, out);
    await h.call(h.u32(out), 'CreateFontFace', out);
    const face = h.u32(out);
    const sa = h.alloc(8);
    h.view.setUint16(sa, 49, true);
    const cluster = h.alloc(16);
    const textProps = h.alloc(16);
    const glyphs = h.alloc(16);
    const glyphProps = h.alloc(16);
    const count = h.alloc(4);
    const text = h.wide('a b(');
    const getGlyphs = (/** @type {number} */ rtl, /** @type {number} */ max)=>h.call(analyzer,
        'GetGlyphs', text, 4, face, 0, rtl, sa, 0, 0, 0, 0, 0, max, cluster, textProps, glyphs,
        glyphProps, count);
    assert.equal(await getGlyphs(0, 3), E_NOT_SUFFICIENT_BUFFER);
    assert.equal(await getGlyphs(1, 8), S_OK);
    assert.equal(h.u32(count), 4);
    assert.equal(h.view.getUint16(glyphs + 6, true), 0x29, 'mirrored in a right to left run');
    assert.deepEqual([0, 1, 2, 3].map(i=>h.view.getUint16(cluster + i * 2, true)), [0, 1, 2, 3]);
    assert.equal(h.view.getUint16(glyphProps + 2, true) & 0x1f, 0x10 | 4, 'a cluster start, blank');
    const advances = h.alloc(16);
    const offsets = h.alloc(32);
    assert.equal(await h.call(analyzer, 'GetGlyphPlacements', text, cluster, textProps, 4, glyphs,
        glyphProps, 4, face, bitsOf(20.48), 0, 0, sa, 0, 0, 0, 0, advances, offsets), S_OK);
    const designs = h.alloc(28 * 4);
    await h.call(face, 'GetDesignGlyphMetrics', glyphs, 4, designs, 0);
    for (let i = 0; i < 4; i++)
    {
        const design = h.u32(designs + i * 28 + 4);
        assert.ok(Math.abs(floatOf(h.u32(advances + i * 4)) - design / 100) < 1e-3);
    }

    // Force both directions inside one four-glyph expansion. The first
    // output ends before the next glyph and the last covers unread input.
    const shifted = h.alloc(16);
    h.host.guest.copy(shifted + 3, glyphs, 8);
    const setBytes = h.host.guest.setBytes;
    h.host.guest.setBytes = ()=>assert.fail('staged glyph advances');
    assert.equal(await h.call(analyzer, 'GetGlyphPlacements', text, cluster, textProps, 4,
        shifted + 3, glyphProps, 4, face, bitsOf(20.48), 0, 0, sa, 0, 0, 0, 0,
        shifted, offsets), S_OK);
    h.host.guest.setBytes = setBytes;
    for (let i = 0; i < 4; i++)
    {
        assert.equal(h.u32(shifted + i * 4), h.u32(advances + i * 4));
    }

    const edge = MADE_BYTES / 2;
    const wide = 'a'.repeat(edge - 1) + '😀\u200b(';
    const source = h.wide(wide);
    const indices = h.alloc(wide.length * 2);
    const properties = h.alloc(wide.length * 2);
    assert.equal(await h.call(analyzer, 'GetGlyphs', source, wide.length, face, 0, 1, sa, 0, 0,
        0, 0, 0, wide.length, source, h.alloc(wide.length * 2), indices, properties, count), S_OK);
    assert.equal(h.u32(count), edge + 2);
    assert.equal(h.host.guest.u16(source + MADE_BYTES - 2), edge - 1);
    assert.equal(h.host.guest.u16(source + MADE_BYTES), edge - 1, 'one cluster over two blocks');
    assert.equal(h.host.guest.u16(source + MADE_BYTES + 2), edge);
    assert.equal(h.host.guest.u16(properties + MADE_BYTES) & 0x40, 0x40);
    assert.equal(h.host.guest.u16(indices + MADE_BYTES + 2), 0x29, 'mirrored after the pair');

    const total = MADE_BYTES / 4 + 9;
    const both = h.alloc(total * 4);
    const flags = both + total * 2;
    const zero = h.alloc(total * 8);
    for (let i = 0; i < total; i++)
    {
        h.host.guest.set16(both + 2 * i, h.host.guest.u16(glyphs));
        h.host.guest.set16(flags + 2 * i, i % 3 ? 0x40 : 0);
    }
    const run = await trackedRun();
    const process = processBytes(run);
    const place = ()=>h.call(analyzer, 'GetGlyphPlacements', text, cluster, textProps, total,
        both, flags, total, face, bitsOf(20.48), 0, 0, sa, 0, 0, 0, 0, both, zero);
    process.scope.close();
    h.host.guest.run = process;
    const first = h.u32(both);
    assert.equal(await place(), E_OUTOFMEMORY);
    assert.equal(h.u32(both), first, 'neither input has been touched');
    h.host.guest.run = { ...run, place: size=>{
        assert.equal(size, Math.ceil(total / 8));
        return run.place(size);
    } };
    assert.equal(await place(), S_OK);
    assert.notEqual(h.u32(advances), 0);
    for (let i = 0; i < total; i++)
    {
        assert.equal(h.u32(both + 4 * i), i % 3 ? 0 : h.u32(advances));
    }
    run.close();
    h.host.guest.run = undefined;

    const n = Math.floor(MADE_BYTES / 28) + 10;
    const records = h.alloc(n * 28);
    for (let i = 0; i < n; i++)
    {
        h.host.guest.set16(records + i * 2, h.host.guest.u16(glyphs + (i % 4) * 2));
    }
    const last = records + (n - 1) * 2;
    const valid = h.host.guest.u16(last);
    h.host.guest.set16(last, 0xffff);
    const head = h.u32(records);
    assert.equal(await h.call(face, 'GetDesignGlyphMetrics', records, n, records, 0), E_INVALIDARG);
    assert.equal(h.u32(records), head, 'an invalid last index leaves the first untouched');
    h.host.guest.set16(last, valid);
    assert.equal(await h.call(face, 'GetDesignGlyphMetrics', records, n, records, 0), S_OK);
    for (let i = 0; i < n; i++)
    {
        assert.equal(h.u32(records + i * 28 + 4), h.u32(designs + (i % 4) * 28 + 4));
    }
});

test('a file-backed run draws a signed-offset composite after its caller lets go', async()=>{
    const tables = glyphTables();
    const glyf = tables.get('glyf');
    assert.ok(glyf);
    const composite = new DataView(glyf.buffer, glyf.byteOffset + 34);
    composite.setInt16(2, -100);
    composite.setInt16(6, 900);
    composite.setInt16(8, 1000);
    composite.setUint16(10, 2); // ARGS_ARE_XY in two signed bytes
    composite.setInt8(14, -100);
    composite.setInt8(15, 0);
    const path = 'C:\\square.ttf';
    const h = harness({ files: { [path]: writeSfnt(tables) } });
    h.host.guest.contiguous = ()=>null;
    h.host.guest.view = ()=>assert.fail('no joined view of the font or its glyphs');
    const factory = await h.factory(1);
    const file = h.alloc(4);
    assert.equal(await h.call(factory, 'CreateFontFileReference', h.wide(path), 0, file), S_OK);
    const run = h.alloc(32);
    assert.equal(await h.call(factory, 'CreateFontFace', 1, 1, file, 0, 0, run), S_OK);
    const index = h.alloc(4);
    h.host.guest.set16(index, 1);
    const advances = h.alloc(8);
    h.host.guest.set16(index + 2, 1);
    h.host.guest.set32s(run + 4, [bitsOf(10), 2, index, advances]);
    const out = h.alloc(4);
    assert.equal(await h.call(factory, 'CreateGlyphRunAnalysis', run, bitsOf(1), 0, 1, 0, 0, 0,
        out), S_OK);
    h.pointers.get(h.u32(file))?.object.release();
    h.pointers.get(h.u32(run))?.object.release();
    const analysis = h.u32(out);
    const rect = h.alloc(16);
    assert.equal(await h.call(analysis, 'GetAlphaTextureBounds', 0, rect), S_OK);
    assert.deepEqual([0, 4, 8, 12].map(i=>h.view.getInt32(rect + i, true)), [-1, -10, 9, 0]);
    const destination = h.alloc(100);
    const placements = await trackedRun();
    let refuseGlyph = true;
    /** @type {number[]} */
    const sizes = [];
    h.host.guest.run = { ...placements, place: size=>{
        sizes.push(size);
        if (refuseGlyph && placements.count())
        {
            throw new NoRoom('glyph', size, 'after');
        }
        return placements.place(size);
    } };
    h.memory.fill(99, destination, destination + 100);
    assert.equal(await h.call(analysis, 'CreateAlphaTexture', 0, rect, destination, 100),
        E_OUTOFMEMORY);
    assert.equal(placements.count(), 0, 'unwind clipped coverage if raster space is refused');
    assert.ok(h.memory.subarray(destination, destination + 100).every(value=>value === 99));
    refuseGlyph = false;
    assert.equal(await h.call(analysis, 'CreateAlphaTexture', 0, rect, destination, 100), S_OK);
    assert.ok(h.memory.subarray(destination, destination + 100).every(value=>value === 255));
    assert.deepEqual(sizes, [100, 121, 100, 121], 'both copies share the raster');
    assert.equal(placements.count(), 0, 'no raster retained by the face');
    h.pointers.get(analysis)?.object.release();
    placements.close();
});

test('a glyph run analysis: bounds from the boxes, a texture of the asked type', async()=>{
    /** @type {any[]} */
    const drawn = [];
    const h = harness({ measure: {
        metrics: ()=>({ ascent: 20, descent: 5, externalLeading: 0, aveCharWidth: 10,
            maxCharWidth: 20 }),
        textWidth: ()=>12,
        glyph: (/** @type {number} */ code, /** @type {any} */ font,
            /** @type {(glyph: any, arg: any) => any} */ read, /** @type {any} */ arg)=>(
            drawn.push([code, font.height]),
            read({ advance: 12, left: 0, top: 4, width: 10, height: 16,
                bytes: new Uint8Array(163).fill(255).fill(0, 0, 3), offset: 3 }, arg)),
    } });
    const factory = await h.factory(1);
    const out = h.alloc(4);
    await h.call(factory, 'GetGdiInterop', out);
    const logfont = h.alloc(92);
    h.faceName(logfont, 'Arial');
    await h.call(h.u32(out), 'CreateFontFromLOGFONT', logfont, out);
    await h.call(h.u32(out), 'CreateFontFace', out);
    const face = h.u32(out);
    const glyph = h.alloc(4);
    h.view.setUint16(glyph, 0x41, true);
    const run = h.alloc(32);
    h.view.setUint32(run, face, true);
    h.view.setFloat32(run + 4, 32, true);
    h.view.setUint32(run + 8, 1, true);
    h.view.setUint32(run + 12, glyph, true);
    const make = (/** @type {number} */ mode, /** @type {number} */ ppd)=>h.call(factory,
        'CreateGlyphRunAnalysis', run, bitsOf(ppd), 0, mode, 0, 0, 0, out);
    assert.equal(await make(0, 1), E_INVALIDARG, 'the default mode is not one');
    assert.equal(await make(6, 1), E_INVALIDARG, 'nor are outlines');
    assert.equal(await make(1, 0), E_INVALIDARG);
    assert.equal(await make(1, 1), S_OK);
    const analysis = h.u32(out);
    assert.equal(h.pointers.get(analysis)?.iid, IID_GLYPH_RUN_ANALYSIS);
    const rect = h.alloc(16);
    assert.equal(await h.call(analysis, 'GetAlphaTextureBounds', 1, rect), S_OK);
    assert.deepEqual([0, 4, 8, 12].map(i=>h.u32(rect + i)), [0, 0, 0, 0], 'no ClearType texture');
    assert.equal(await h.call(analysis, 'GetAlphaTextureBounds', 0, rect), S_OK);
    const [left, top, right, bottom] = [0, 4, 8, 12].map(i=>h.view.getInt32(rect + i, true));
    assert.ok(right > left && bottom > top && top < 0 && bottom <= 0 + 1, 'above the baseline');
    const size = (right - left) * (bottom - top);
    const buffer = h.alloc(size * 3);
    assert.equal(await h.call(analysis, 'CreateAlphaTexture', 0, rect, buffer, size - 1),
        E_NOT_SUFFICIENT_BUFFER);
    assert.equal(await h.call(analysis, 'CreateAlphaTexture', 1, rect, buffer, size * 3),
        DWRITE_E_UNSUPPORTEDOPERATION);
    assert.equal(await h.call(analysis, 'CreateAlphaTexture', 0, rect, buffer, size), S_OK);
    assert.ok(h.memory.subarray(buffer, buffer + size).includes(255), 'the glyph is drawn');
    assert.deepEqual(drawn.at(-1), [0x41, -32], 'at the run\'s size in pixels');
    await h.call(factory, 'CreateRenderingParams', out);
    const params = h.u32(out);
    assert.equal(h.pointers.get(params)?.iid, IID_RENDERING_PARAMS);
    const blend = h.alloc(12);
    assert.equal(await h.call(analysis, 'GetAlphaBlendParams', params, blend, blend + 4, blend + 8),
        S_OK);
    assert.equal(floatOf(h.u32(blend)), floatOf(bitsOf(1.8)));

    const transform = h.alloc(24);
    const rotated = h.alloc(16);
    for (const matrix of [[0, 1, -1, 0, 2, -3], [-1, 0.25, 0.5, 1, 0.5, 2.5]])
    {
        h.host.guest.set32s(transform, matrix.map(bitsOf));
        assert.equal(await h.call(factory, 'CreateGlyphRunAnalysis', run, bitsOf(1),
            transform, 1, 0, 0, 0, out), S_OK);
        const object = h.u32(out);
        assert.equal(await h.call(object, 'GetAlphaTextureBounds', 0, rotated), S_OK);
        const [x0, y0, x1, y1] = [0, 4, 8, 12].map(i=>h.view.getInt32(rotated + i, true));
        const count = (x1 - x0) * (y1 - y0);
        const image = h.alloc(count);
        assert.equal(await h.call(object, 'CreateAlphaTexture', 0, rotated, image, count), S_OK);
        const [a, b, c, d, tx, ty] = matrix;
        const det = a * d - b * c;
        let at = image;
        for (let y = y0; y < y1; y++)
        {
            for (let x = x0; x < x1; x++)
            {
                const px = x + 0.5 - tx;
                const py = y + 0.5 - ty;
                const gx = (px * d - py * c) / det;
                const gy = (py * a - px * b) / det;
                const covered = gx >= 0 && gx < 10 && gy >= -16 && gy < 0;
                assert.equal(h.memory[at++], covered ? 255 : 0);
            }
        }
        h.pointers.get(object)?.object.release();
    }

    const runMemory = await trackedRun();
    const process = processBytes(runMemory);
    /** @type {number[]} */
    const sizes = [];
    h.host.guest.run = { ...process, place: length=>{
        sizes.push(length);
        return process.place(length);
    } };
    assert.equal(await make(2, 1), S_OK);
    const clear = h.u32(out);
    const width = Math.floor(MADE_BYTES / 3) + 1;
    const length = width * (bottom - top + 2) * 3;
    const rgb = h.alloc(length + 1);
    h.memory.fill(99, rgb, rgb + length + 1);
    h.host.guest.set32s(rect, [left - 3, top - 1, left - 3 + width, bottom + 1]);
    assert.equal(await h.call(clear, 'CreateAlphaTexture', 1, rect, rgb, length), S_OK);
    assert.deepEqual(sizes, [size], 'only clipped coverage is reserved');
    assert.equal(runMemory.count(), 0);
    for (let row = 0; row < bottom - top; row++)
    {
        const first = rgb + ((row + 1) * width + 3) * 3;
        for (let i = 0; i < right - left; i++)
        {
            const value = h.memory[buffer + row * (right - left) + i];
            assert.deepEqual([...h.memory.subarray(first + 3 * i, first + 3 * i + 3)],
                [value, value, value]);
        }
    }
    assert.equal(h.memory[rgb], 0);
    assert.equal(h.memory[rgb + length - 1], 0);
    assert.equal(h.memory[rgb + length], 99);
    process.scope.close();
    h.memory[rgb] = 77;
    assert.equal(await h.call(clear, 'CreateAlphaTexture', 1, rect, rgb, length), E_OUTOFMEMORY);
    assert.equal(h.memory[rgb], 77, 'a refused placement publishes no partial texture');
    runMemory.close();
});

test('text formats and layouts are refused, and said', async()=>{
    const h = harness();
    const factory = await h.factory(1);
    const out = h.alloc(4);
    h.view.setUint32(out, 0xdeadbeef, true);
    assert.equal(await h.call(factory, 'CreateTextFormat', 0, 0, 400, 0, 5, 0, 0, out), 0x80004001);
    assert.equal(h.u32(out), 0);
    assert.ok(h.said.some(entry=>entry.api === 'IDWriteFactory::CreateTextFormat'));
});

test('opaque font keys compare all guest bytes, survive collisions and release on refusal',
    async()=>{
        const h = harness({ frames: [0x102, 0x121] });
        const g = h.host.guest;
        const factory = await h.factory(1);
        const loader = h.guestObject([]);
        assert.equal(await h.call(factory, 'RegisterFontFileLoader', loader), S_OK);
        const out = h.alloc(8);
        const pair = h.alloc(8);
        g.snapshot = ()=>assert.fail('read the opaque keys in place');
        // Equal FNV-1a hashes, distinct five-byte keys.
        g.setBytes(0x100, Uint8Array.of(210, 50, 92, 90, 182));
        g.setBytes(0x120, Uint8Array.of(185, 46, 71, 86, 130));
        const add = (/** @type {number} */ at)=>h.call(factory,
            'CreateCustomFontFileReference', at, 5, loader, out);
        const { allocate } = h.host.heap;
        h.host.heap.allocate = ()=>0;
        assert.equal(await add(0x100), E_OUTOFMEMORY);
        assert.equal(h.ptr(out), 0);
        h.host.heap.allocate = allocate;
        const { publish } = h.host.vtables;
        h.host.vtables.publish = ()=>0;
        const before = h.freed.length;
        assert.equal(await add(0x100), E_NOINTERFACE);
        assert.equal(h.freed.length, before + 1);
        h.host.vtables.publish = publish;
        const ref = async(/** @type {number} */ at)=>{
            assert.equal(await add(at), S_OK);
            const object = h.ptr(out);
            assert.equal(await h.call(object, 'GetReferenceKey', pair, pair + 4), S_OK);
            return { object, key: h.ptr(pair) };
        };
        const first = await ref(0x100);
        const second = await ref(0x120);
        const copy = await ref(0x100);
        assert.notEqual(first.key, second.key);
        assert.equal(copy.key, first.key);
        h.pointers.get(copy.object)?.object.release();
        h.pointers.get(first.object)?.object.release();
        assert.ok(h.freed.includes(first.key));
        const again = await ref(0x120);
        assert.equal(again.key, second.key);
        h.pointers.get(second.object)?.object.release();
        h.pointers.get(again.object)?.object.release();
        assert.ok(h.freed.includes(second.key));
    });

test('local font keys are materialized only for their address and may be retried', async()=>{
    const h = harness();
    const factory = await h.factory(1);
    const out = h.alloc(8);
    const path = h.wide('C:\\name.ttf');
    const time = h.alloc(8);
    const g = h.host.guest;
    g.set32s(time, [99, 123]);
    const { allocate } = h.host.heap;
    h.host.heap.allocate = ()=>0;
    assert.equal(await h.call(factory, 'CreateFontFileReference', path, time, out), S_OK);
    const file = h.ptr(out);
    assert.equal(await h.call(file, 'GetReferenceKey', out, out + 4), E_OUTOFMEMORY);
    assert.equal(h.ptr(out), 0);
    h.host.heap.allocate = allocate;
    assert.equal(await h.call(file, 'GetReferenceKey', out, out + 4), S_OK);
    const key = h.ptr(out);
    assert.equal(h.u32(key), 99);
    assert.equal(h.u32(key + 4), 123);
    assert.equal(g.wstr(key + 8, 64), 'C:\\name.ttf');
    h.pointers.get(file)?.object.release();
    assert.ok(h.freed.includes(key));
});

test('an in-flight font read owns its key until analysis or face publication', async()=>{
    const path = 'C:\\pending.ttf';
    for (const makeFace of [false, true])
    {
        const h = harness({ files: { [path]: writeSfnt(glyphTables()) } });
        const factory = await h.factory(1);
        const out = h.alloc(16);
        const slot = h.alloc(4);
        assert.equal(await h.call(factory, 'CreateFontFileReference', h.wide(path), 0, slot), S_OK);
        const file = h.ptr(slot);
        assert.equal(await h.call(file, 'GetReferenceKey', out, out + 4), S_OK);
        const key = h.ptr(out);
        const reading = makeFace
            ? h.call(factory, 'CreateFontFace', 1, 1, slot, 0, 0, out)
            : h.call(file, 'Analyze', out, out + 4, out + 8, out + 12);
        h.pointers.get(file)?.object.release();
        assert.ok(!h.freed.includes(key));
        assert.equal(await reading, S_OK);
        if (makeFace)
        {
            assert.ok(!h.freed.includes(key));
            h.pointers.get(h.ptr(out))?.object.release();
        }
        assert.equal(h.freed.filter(at=>at === key).length, 1);
    }
});

test('an odd local key owns the final byte without reading a partial WCHAR', async()=>{
    const h = harness({ frames: [(1 << 24) - 2] });
    const factory = await h.factory(1);
    const out = h.alloc(16);
    const g = h.host.guest;
    const key = h.memory.length - 11;
    g.set32s(key, [9, 17]);
    g.set16(key + 8, 0x0041);
    g.set8(key + 10, 0x78);
    assert.equal(await h.call(factory, 'CreateFontFileReference', h.wide('A'), key, out), S_OK);
    assert.equal(await h.call(h.ptr(out), 'GetLoader', out + 4), S_OK);
    const loader = h.ptr(out + 4);
    const local = h.pointers.get(loader)?.object;
    const pointer = h.host.vtables.publish(local, IID.LOCAL_FONT_FILE_LOADER);
    const { wstr } = g;
    g.wstr = (address, limit)=>{
        assert.equal(limit, 2, 'the scanner sees only complete units');
        return wstr(address, limit);
    };
    assert.equal(await h.call(pointer, 'GetFilePathLengthFromKey', key, 11, out), S_OK);
    assert.equal(h.u32(out), 1);
    assert.equal(await h.call(pointer, 'GetFilePathFromKey', key, 11, out, 2), S_OK);
    assert.equal(h.u32(out), 0x41);
    assert.equal(await h.call(factory, 'CreateCustomFontFileReference', key, 11, loader, out),
        S_OK);
    const file = h.ptr(out);
    g.set8(key + 10, 0);
    assert.equal(await h.call(file, 'GetReferenceKey', out, out + 4), S_OK);
    assert.equal(h.u32(out + 4), 11);
    assert.equal(g.u8(h.ptr(out) + 10), 0x78, 'the opaque reference retains its trailing byte');
});
