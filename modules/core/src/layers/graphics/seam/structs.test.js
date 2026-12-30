/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The seams' own readers and writers of guest memory: what a vector argument
 * decodes to, and what an out-parameter leaves behind, whichever way the
 * memory given moves the bytes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import {
    D3DCAPS8, D3DDEVICEDESC7, D3DLIGHT7, D3DLOCKED_BOX64, D3DLOCKED_RECT64,
    D3DPRESENT_PARAMETERS8, D3DPRESENT_PARAMETERS9, D3DPRESENT_PARAMETERS9_64, DDBLTFX, DDCAPS,
    D3DVIEWPORT8, createFields, createLightReader, dwordsOf, floatsOf,
    dwordsAt, floatsAt, intsAt, intsOf, lockRectInto, putLight, transformInto,
} from './structs.js';
import { D3DDEVICE_CREATION_PARAMETERS64 } from '../d3d8/structs.js';
import { struct } from '../../../system/layout.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { stagingRun } from './staging.fixture.js';
import { liesIn } from '../../../system/buffer-now.js';

/**
 * What the readers answered before the staging buffer: a fresh array, its
 * bytes copied in through a view over its own buffer.
 *
 * @param {Float32ArrayConstructor | Int32ArrayConstructor | Uint32ArrayConstructor} Type
 * @param {Uint8Array} bytes
 * @param {number} count
 */
function reference(Type, bytes, count){
    const values = new Type(count);
    new Uint8Array(values.buffer).set(bytes);
    return values;
}

test('floats, ints and dwords decode as a copy through the array\'s own buffer did', ()=>{
    let seed = 0x2545f491;
    const random = ()=>{
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        return seed & 0xff;
    };
    for (const count of [0, 1, 3, 4, 16, 17, 96, 400])
    {
        const bytes = Uint8Array.from({ length: count * 4 }, random);
        assert.deepEqual(floatsOf(bytes, count), reference(Float32Array, bytes, count));
        assert.deepEqual(intsOf(bytes, count), reference(Int32Array, bytes, count));
        assert.deepEqual(dwordsOf(bytes, count), reference(Uint32Array, bytes, count));
        // A read short of the count leaves the rest zero, as a fresh array has it.
        const short = bytes.subarray(0, Math.max(0, count * 4 - 5));
        assert.deepEqual(floatsOf(short, count), reference(Float32Array, short, count));
        assert.deepEqual(dwordsOf(short, count), reference(Uint32Array, short, count));
    }
    // And more bytes than the count refuses, as a copy into the array would.
    assert.throws(()=>floatsOf(new Uint8Array(20), 4), RangeError);
    assert.throws(()=>intsOf(new Uint8Array(8), -1), RangeError);
});

test('values are read where they lie in guest memory, with no buffer staged beside it', ()=>{
    // Guest memory as a run's: one shared buffer, read at aligned places in it.
    const memory = new SharedArrayBuffer(1 << 16);
    const words = new Uint32Array(memory);
    for (let index = 0; index < words.length; index++)
    {
        words[index] = (index * 0x9e3779b1) >>> 0;
    }
    words[0x100] = 0x7fa00001;
    let made = 0;
    const Original = globalThis.ArrayBuffer;
    globalThis.ArrayBuffer = new Proxy(Original, { construct(target, args){
        made++;
        return Reflect.construct(target, args);
    } });
    try
    {
        for (const [at, count] of [[0x400, 4096], [0x400, 16], [0x8000, 1024]])
        {
            const bytes = new Uint8Array(memory, at, count * 4);
            const floats = floatsOf(bytes, count);
            assert.deepEqual(new Uint32Array(floats.buffer), words.slice(at / 4, at / 4 + count),
                'every float as its bits, a signalling NaN included');
            assert.deepEqual(dwordsOf(bytes, count), words.slice(at / 4, at / 4 + count));
            assert.deepEqual(intsOf(bytes, count),
                new Int32Array(words.slice(at / 4, at / 4 + count).buffer));
            assert.ok(!(floats.buffer instanceof SharedArrayBuffer), 'the answer is the caller\'s');
        }
    }
    finally
    {
        globalThis.ArrayBuffer = Original;
    }
    assert.equal(made, 0, 'no buffer made to stage what is read');
});

test('each answer is an array of its own: the next read does not reach one kept', ()=>{
    const first = floatsOf(new Uint8Array(new Float32Array([1, 2, 3, 4]).buffer), 4);
    const second = floatsOf(new Uint8Array(new Float32Array([5, 6, 7, 8]).buffer), 4);
    assert.deepEqual([...first], [1, 2, 3, 4]);
    assert.deepEqual([...second], [5, 6, 7, 8]);
    assert.notEqual(first.buffer, second.buffer);
    // A short read after a long one still reads zeros past its end, not the
    // long one's bytes.
    floatsOf(new Uint8Array(new Float32Array([9, 9, 9, 9]).buffer), 4);
    assert.deepEqual([...floatsOf(new Uint8Array(new Float32Array([1]).buffer), 4)],
        [1, 0, 0, 0]);
});

test('a dword field is written as a dword stores it, modulo 2^32, a float by its bits', ()=>{
    const bytes = new Uint8Array(64);
    const fields = createFields({ guest: portOver(bytes), run: stagingRun });
    for (const value of [0, 1, 0x12345678, 0xffffffff, -1, -2, 2 ** 32 + 5, 1.75])
    {
        bytes.fill(0xcd);
        fields.writeU32(8, value);
        assert.equal(new DataView(bytes.buffer).getUint32(8, true), value >>> 0,
            `the same four bytes for ${value}`);
        assert.equal(bytes[7], 0xcd, 'nothing before it');
        assert.equal(bytes[12], 0xcd, 'nothing after it');
    }
    fields.writeF32(16, 1.5);
    assert.equal(new DataView(bytes.buffer).getFloat32(16, true), 1.5);
});

/**
 * A memory that records every write it takes, as [address, length].
 *
 * @param {number} [size]
 */
function recording(size = 1024){
    const bytes = new Uint8Array(size).fill(0xcd);
    /** @type {[number, number][]} */
    const writes = [];
    const guest = portOver(bytes, {
        writeBytes: (/** @type {number} */ at, /** @type {Uint8Array} */ value)=>{
            writes.push([at, value.length]);
            bytes.set(value, at);
        },
        writeU32: (/** @type {number} */ at, /** @type {number} */ value)=>{
            writes.push([at, 4]);
            new DataView(bytes.buffer).setUint32(at, value >>> 0, true);
        },
    });
    return {
        bytes, writes, guest, run: stagingRun,
        readMemory: (/** @type {number} */ at, /** @type {number} */ length)=>
            bytes.slice(at, at + length),
        writeMemory: (/** @type {number} */ at, /** @type {Uint8Array} */ value)=>{
            writes.push([at, value.length]);
            bytes.set(value, at);
        },
    };
}

test('a structure is written a run of named fields at a time, each as a dword would be', ()=>{
    const view = (/** @type {Uint8Array} */ bytes)=>new DataView(bytes.buffer);
    // Every field named: one write of the whole.
    const whole = recording();
    createFields(whole).writeStruct(0x40, D3DVIEWPORT8,
        { X: 1, Y: 2, Width: 640, Height: 480, MinZ: 0.25, MaxZ: 1 }, ['MinZ', 'MaxZ']);
    assert.deepEqual(whole.writes, [[0x40, D3DVIEWPORT8.SIZE]]);
    assert.equal(view(whole.bytes).getUint32(0x40 + D3DVIEWPORT8.Height, true), 480);
    assert.equal(view(whole.bytes).getFloat32(0x40 + D3DVIEWPORT8.MinZ, true), 0.25);

    // Some named, in no particular order: a write per run, the rest left as
    // they were, and each value what a dword or a float of it holds.
    const some = recording();
    createFields(some).writeStruct(0x40, D3DVIEWPORT8,
        { MaxZ: 0.5, Height: -1, Y: 2 ** 32 + 5, X: 1.75, Unknown: 9 }, ['MaxZ']);
    assert.deepEqual(some.writes, [[0x40, 8], [0x40 + D3DVIEWPORT8.Height, 4],
        [0x40 + D3DVIEWPORT8.MaxZ, 4]]);
    const at = view(some.bytes);
    assert.equal(at.getUint32(0x40 + D3DVIEWPORT8.X, true), 1);
    assert.equal(at.getUint32(0x40 + D3DVIEWPORT8.Y, true), 5);
    assert.equal(at.getUint32(0x40 + D3DVIEWPORT8.Height, true), 0xffffffff);
    assert.equal(at.getFloat32(0x40 + D3DVIEWPORT8.MaxZ, true), 0.5);
    assert.equal(at.getUint32(0x40 + D3DVIEWPORT8.Width, true), 0xcdcdcdcd,
        'not named, not written');
    assert.equal(at.getUint32(0x40 + D3DVIEWPORT8.MinZ, true), 0xcdcdcdcd);
    assert.equal(at.getUint32(0x40 + D3DVIEWPORT8.SIZE, true), 0xcdcdcdcd, 'nothing past it');

    // Fields sharing an offset are written one at a time, in the order they
    // are named, as they always were: the last one named is what is left.
    const shared = recording();
    createFields(shared).writeStruct(0x40, { a: 0, b: 0, c: 4, SIZE: 8 }, { b: 1, c: 3, a: 2 });
    assert.equal(view(shared.bytes).getUint32(0x40, true), 2);
    assert.equal(view(shared.bytes).getUint32(0x44, true), 3);
    assert.equal(shared.writes.length, 3);
});

test('floats and dwords are written as one block, however many', ()=>{
    for (const count of [1, 4, 16, 300])
    {
        const target = recording(8 + count * 4);
        const floats = Float32Array.from({ length: count }, (unused, i)=>i * 0.75 - 2);
        createFields(target).writeFloats(8, floats);
        assert.deepEqual(target.writes, [[8, count * 4]]);
        assert.deepEqual(new Float32Array(target.bytes.slice(8, 8 + count * 4).buffer), floats);
        const dwords = Array.from({ length: count }, (unused, i)=>(i % 2 ? -i : 2 ** 32 + i));
        target.writes.length = 0;
        createFields(target).writeDwords(8, dwords);
        assert.deepEqual(target.writes, [[8, count * 4]]);
        assert.deepEqual([...new Uint32Array(target.bytes.slice(8, 8 + count * 4).buffer)],
            dwords.map(value=>value >>> 0));
    }
});

test('a light is read as the fields read it, and the same dwords again are the same light', ()=>{
    const bytes = new Uint8Array(256);
    const view = new DataView(bytes.buffer);
    const fields = createFields({ guest: portOver(bytes), run: stagingRun });
    const read = createLightReader(fields);
    const words = new Uint32Array(D3DLIGHT7.SIZE >>> 2);
    const floats = new Float32Array(words.buffer);
    const light = {
        Type: 3,
        Diffuse: { r: 1, g: 0.5, b: -0, a: 1 },
        Specular: { r: 0.1, g: 0.2, b: 0.3, a: 0.4 },
        Ambient: { r: 0, g: 0, b: 0, a: 1 },
        Position: { x: 1.5, y: -2, z: 3 },
        Direction: { x: 0, y: 0, z: 1 },
        Range: 100,
        Falloff: 1,
        Attenuation0: 1,
        Attenuation1: 0.25,
        Attenuation2: 0,
        Theta: 0.5,
        Phi: 1.25,
    };
    putLight(floats, words, light);
    bytes.set(new Uint8Array(words.buffer), 16);
    const a = {};
    const b = {};
    const first = read(a, 1, 16);
    // What each field reads as through the fields, one by one.
    const f = (/** @type {number} */ offset)=>fields.readF32(16 + offset);
    assert.deepEqual(first, {
        Type: fields.readU32(16),
        Diffuse: { r: f(4), g: f(8), b: f(12), a: f(16) },
        Specular: { r: f(20), g: f(24), b: f(28), a: f(32) },
        Ambient: { r: f(36), g: f(40), b: f(44), a: f(48) },
        Position: { x: f(52), y: f(56), z: f(60) },
        Direction: { x: f(64), y: f(68), z: f(72) },
        Range: f(76), Falloff: f(80), Attenuation0: f(84), Attenuation1: f(88),
        Attenuation2: f(92), Theta: f(96), Phi: f(100),
    });
    assert.ok(Object.is(first.Diffuse.b, -0));

    assert.equal(read(a, 1, 16), first, 'the same dwords at the same index');
    assert.notEqual(read(a, 2, 16), first, 'another index has a light of its own');
    assert.notEqual(read(b, 1, 16), first, 'and so has another device');

    view.setFloat32(16 + D3DLIGHT7.dvPosition, 7, true);
    const moved = read(a, 1, 16);
    assert.notEqual(moved, first);
    assert.equal(moved.Position.x, 7);
    assert.equal(first.Position.x, 1.5, 'a light answered before is not written into');
    assert.equal(read(a, 1, 16), moved);
});

test('a rectangle lock writes its D3DLOCKED_RECT now or once it settles', async()=>{
    /** @type {any[]} */
    const written = [];
    const fields = { writeStruct: (/** @type {number} */ address, /** @type {any} */ _layout,
        /** @type {any} */ values)=>written.push([address, values]) };
    /** @param {any} locked */
    const take = locked=>Object.assign(locked, { Pitch: 256, pBits: 0x1000 });
    assert.equal(lockRectInto(fields, 0x40, locked=>(take(locked), 0)), 0);
    // A lock of a level a read back is still filling settles later.
    const later = (/** @type {any} */ locked)=>Promise.resolve().then(()=>(take(locked), 0));
    assert.equal(await lockRectInto(fields, 0x80, later), 0);
    assert.equal(lockRectInto(fields, 0xc0, ()=>0x8876086c), 0x8876086c);
    assert.equal(lockRectInto(fields, 0, locked=>(take(locked), 0)), 0);
    assert.deepEqual(written, [[0x40, { Pitch: 256, pBits: 0x1000 }],
        [0x80, { Pitch: 256, pBits: 0x1000 }]]);
});

test('a 64-bit process\'s Direct3D structures lay a handle or a pointer out in eight bytes', ()=>{
    // d3d9.h under _WIN64: the handle or pointer on an eight-byte boundary,
    // everything after it moved, the end padded to eight.
    assert.deepEqual([D3DPRESENT_PARAMETERS9_64.hDeviceWindow, D3DPRESENT_PARAMETERS9_64.Windowed,
        D3DPRESENT_PARAMETERS9_64.PresentationInterval, D3DPRESENT_PARAMETERS9_64.SIZE],
    [0x20, 0x28, 0x3c, 0x40]);
    assert.equal(D3DPRESENT_PARAMETERS9_64.SwapEffect, D3DPRESENT_PARAMETERS9.SwapEffect,
        'the fields before the handle stay where they were');
    assert.deepEqual([D3DDEVICE_CREATION_PARAMETERS64.hFocusWindow,
        D3DDEVICE_CREATION_PARAMETERS64.BehaviorFlags, D3DDEVICE_CREATION_PARAMETERS64.SIZE],
    [0x08, 0x10, 0x18]);
    assert.deepEqual([D3DLOCKED_RECT64.pBits, D3DLOCKED_RECT64.SIZE], [0x08, 0x10]);
    assert.deepEqual([D3DLOCKED_BOX64.pBits, D3DLOCKED_BOX64.SIZE], [0x08, 0x10]);
});

test('a rectangle lock in a 64-bit process writes the address whole', ()=>{
    // Over memory that held something else: the high dword is the address's
    // own, never what was there.
    const memory = recording();
    const view = new DataView(memory.bytes.buffer);
    lockRectInto(createFields(memory), 0x40,
        locked=>(Object.assign(locked, { Pitch: 64, pBits: 0x2000 }), 0), D3DLOCKED_RECT64);
    assert.equal(view.getInt32(0x40 + D3DLOCKED_RECT64.Pitch, true), 64);
    assert.equal(view.getBigUint64(0x40 + D3DLOCKED_RECT64.pBits, true), 0x2000n);
    assert.equal(view.getUint32(0x40 + 4, true), 0xcdcdcdcd, 'the padding is left as it was');
    // A handle of a 64-bit structure is sign-extended as the engine's dword of it.
    createFields(memory).writeStruct(0x80, D3DPRESENT_PARAMETERS9_64,
        { SwapEffect: 1, hDeviceWindow: -1, Windowed: 1 });
    assert.equal(view.getBigInt64(0x80 + D3DPRESENT_PARAMETERS9_64.hDeviceWindow, true), -1n);
    assert.equal(view.getUint32(0x80 + D3DPRESENT_PARAMETERS9_64.Windowed, true), 1);
    // GetCreationParameters in a 64-bit process: the focus window whole, its
    // high dword the engine's handle widened, never what the buffer held.
    createFields(memory).writeStruct(0x100, D3DDEVICE_CREATION_PARAMETERS64,
        { AdapterOrdinal: 0, DeviceType: 1, hFocusWindow: 0x10020, BehaviorFlags: 0x40 });
    assert.equal(view.getBigUint64(0x100 + D3DDEVICE_CREATION_PARAMETERS64.hFocusWindow, true),
        0x10020n);
    assert.equal(view.getUint32(0x100 + D3DDEVICE_CREATION_PARAMETERS64.BehaviorFlags, true),
        0x40);
    assert.equal(view.getUint32(0x100 + 0x14, true), 0xcdcdcdcd, 'the tail padding is left');
});

test('a pointer in a structure of a 64-bit process is read whole, a handle by its low dword', ()=>{
    const bytes = new Uint8Array(0x40);
    const guest = portOver(bytes, {}, 8);
    const layout = struct([['Name', 'ptr'], ['Count', 'u32'], ['Window', 'handle']]);
    guest.setPtr(0, 0x1_2345_6780);
    guest.set32(8, 7);
    guest.setPtr(16, 0x1_0000_0044);
    const fields = createFields({ guest, run: stagingRun });
    assert.deepEqual(fields.readStruct(0, layout.at(8)),
        { Name: 0x1_2345_6780, Count: 7, Window: 0x44 });
    assert.deepEqual(fields.readStruct(0, layout.at(4)),
        { Name: 0x2345_6780, Count: 1, Window: 7 }, 'a 32-bit process\'s are dwords');
});

test('the Direct3D and DirectDraw structures have their headers\' sizes', ()=>{
    // sizeof of each, worked out from d3d8types.h, d3d9types.h, d3d8caps.h,
    // d3dcaps.h, d3dtypes.h and ddraw.h (DDCAPS_DX7) by the x86 compiler's rule.
    assert.deepEqual([D3DPRESENT_PARAMETERS8.SIZE, D3DPRESENT_PARAMETERS9.SIZE, D3DCAPS8.SIZE,
        D3DDEVICEDESC7.SIZE, D3DLIGHT7.SIZE, DDBLTFX.SIZE, DDCAPS.SIZE],
    [0x34, 0x38, 0xd4, 0xec, 0x68, 0x64, 0x17c]);
    assert.deepEqual([D3DCAPS8.MaxVertexW, D3DCAPS8.StencilCaps, D3DCAPS8.MaxPixelShaderValue],
        [0x70, 0x88, 0xd0]);
    assert.deepEqual([D3DDEVICEDESC7.dpcTriCaps, D3DDEVICEDESC7.deviceGUID,
        D3DDEVICEDESC7.dwVertexProcessingCaps], [0x3c, 0xc4, 0xd8]);
    assert.deepEqual([DDBLTFX.dwFillColor, DDBLTFX.ddckSrcColorkey], [0x50, 0x5c]);
    assert.deepEqual([DDCAPS.dwRops, DDCAPS.dwSVBCaps, DDCAPS.dwNLVBCaps, DDCAPS.ddsCaps],
        [0x64, 0xac, 0x13c, 0x16c]);
});

test('fields read and write a 64-bit program\'s memory past 4 GiB where it lies', ()=>{
    // A Unity player's feature levels lay in its heap past 4 GiB and were read
    // as zeros from 4 GiB below; every structure a seam reads goes through here.
    /** @type {Map<number, number>} */
    const dwords = new Map([[0x120000010, 0xb000]]);
    /** @type {[number, number][]} */
    const writes = [];
    const fields = createFields({ guest: portOver(new Uint8Array(0), {
        readU32: (/** @type {number} */ at)=>dwords.get(at) ?? 0,
        writeU32: (/** @type {number} */ at, /** @type {number} */ value)=>void writes.push([at, value]),
        readBytes: (/** @type {number} */ at, /** @type {number} */ length)=>
            new Uint8Array(length).fill(at >= 2 ** 32 ? 1 : 0),
        writeBytes: (/** @type {number} */ at)=>void writes.push([at, -1]),
    }) });
    assert.equal(fields.readU32(0x120000010), 0xb000);
    fields.writeU32(0x120000020, 7);
    assert.deepEqual(writes, [[0x120000020, 7]]);
});

test('a block is put together in a place of the run\'s memory, and written as one', ()=>{
    const target = recording(8 + 600 * 4);
    const fields = createFields(target);
    const { bytes } = fields.staged(4);
    assert.equal(bytes.buffer, stagingRun.memory.buffer,
        'in the run\'s memory, no buffer of its own');
    const grown = fields.staged(600);
    assert.ok(liesIn(grown.dwords, stagingRun.memory), 'placed anew where it outgrew');
    assert.ok(grown.dwords.length >= 600);
    fields.writeFloats(8, Float32Array.from({ length: 600 }, (_, at)=>at / 4));
    assert.deepEqual(target.writes, [[8, 2400]], 'one write');
    assert.equal(new Float32Array(target.bytes.buffer, 8, 600)[599], 599 / 4);
    assert.throws(()=>createFields({ guest: target.guest }).writeDwords(8, [1]),
        /without the run/, 'services with no run are an error, said');
});

test('typed vectors read unaligned guest pages into their own result without joining them', ()=>{
    const memory = new Uint8Array(0x3000);
    const input = Uint32Array.of(0x7f800001, 0xffffffff, 42, 0);
    memory.set(new Uint8Array(input.buffer), 0xffd);
    const guest = portOver(memory, { window(at, length){
        assert.ok((at & 0xfff) + length <= 0x1000);
        return memory.subarray(at, at + length);
    } });
    const floats = floatsAt(guest, 0xffd, 4);
    const ints = intsAt(guest, 0xffd, 4);
    const dwords = dwordsAt(guest, 0xffd, 4);
    memory.fill(0);
    assert.deepEqual(new Uint32Array(floats.buffer), input);
    assert.deepEqual(ints, new Int32Array(input.buffer));
    assert.deepEqual(dwords, input);
});

test('a transform goes from the device directly into its destination with the original bits', ()=>{
    const words = new Uint32Array(20).fill(0x7f800123);
    const matrix = new Float32Array(words.buffer, 8, 16);
    const memory = new Uint8Array(80).fill(0x90);
    let writes = 0;
    const guest = portOver(memory, {
        /** @param {number} address @param {Uint8Array} bytes */
        writeBytes(address, bytes){
            writes++;
            assert.equal(bytes.buffer, matrix.buffer);
            assert.equal(bytes.byteOffset, matrix.byteOffset);
            assert.equal(bytes.length, 64);
            memory.set(bytes, address);
        },
    });
    const result = transformInto(guest, 8, { GetTransform(type, out){
        assert.equal(type, 256);
        assert.equal(out.borrow, true);
        out.matrix = matrix;
        return 0;
    } }, 256);
    assert.equal(result, 0);
    assert.equal(writes, 1);
    assert.deepEqual(new Uint32Array(memory.buffer, 8, 16), words.subarray(2, 18));
    const failed = { GetTransform: ()=>-1 };
    assert.equal(transformInto(guest, 8, failed, 0), -1);
    assert.equal(new DataView(memory.buffer).getUint32(8, true), 0x7f800123);
    assert.equal(transformInto(guest, 8, failed, 0, true), -1);
    assert.deepEqual([...new Set(memory.subarray(8, 72))], [0]);
    assert.deepEqual([memory[7], memory[72]], [0x90, 0x90]);
});

test('values read of two buffers of a memory by turns cost their own arrays alone', async()=>{
    const [a, b] = [4096, 8192].map(size=>new Uint8Array(new SharedArrayBuffer(size), 16, 16));
    b.set([1, 0, 0, 0, 2]);
    assert.deepEqual([...intsOf(b, 4)], [1, 2, 0, 0]);
    const one = await bytesPerCall(()=>{
        intsOf(a, 4);
        intsOf(a, 4);
    });
    const turns = await bytesPerCall(()=>{
        intsOf(a, 4);
        intsOf(b, 4);
    });
    assert.ok(turns < one + 16, `${turns} bytes by turns, ${one} of one buffer`);
});

test('staged structures keep their view and write only the selected ranges', ()=>{
    const memory = new Uint8Array(64).fill(0xa5);
    const guest = portOver(memory);
    const store = guest.setBytes;
    const fields = createFields({ guest, run: stagingRun });
    const view = fields.staged(8).bytes;
    /** @type {number[][]} */
    const runs = [];
    guest.setBytes = (address, bytes, from = 0, length = bytes.length - from)=>{
        assert.equal(bytes, view);
        runs.push([address, from, length]);
        store(address, bytes, from, length);
    };
    const layout = { A: 0, B: 4, C: 8, D: 12, SIZE: 16 };
    fields.writeStruct(8, layout, { A: 11, C: 12, D: 13 });
    fields.writeDwords(40, [15]);
    assert.deepEqual(runs, [[8, 0, 4], [16, 0, 8], [40, 0, 4]]);
    assert.deepEqual(fields.readStruct(8, layout), { A: 11, B: 0xa5a5a5a5, C: 12, D: 13 });
    assert.equal(guest.u32(40), 15);
    assert.equal(guest.u32(44), 0xa5a5a5a5);
});
