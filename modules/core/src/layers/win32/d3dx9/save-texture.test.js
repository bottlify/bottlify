/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTextureSaver } from './save-texture.js';
import { writeBmp, writeDds } from './save-texture.fixture.js';
import { deviceRig } from './device.fixture.js';
import { readImage } from './images.js';
import { FMT, layoutOf } from './formats.js';
import { decodeTexels } from './reference/pixels.js';
import { texelsOf } from '../images-rust/texels.js';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { freshSpace } from '../../cache/testing.fixture.js';
import { createD3dxFunctions } from './functions.js';
import { NoRoom } from '@bottlify/cellar';
import { argBytesOf } from '../../../system/signature.js';
import { liesIn } from '../../../system/buffer-now.js';

const D3DERR_INVALIDCALL = 0x8876086c;
const E_NOTIMPL = 0x80004001;
const IFF_BMP = 0;
const IFF_PNG = 3;
const IFF_DDS = 4;
const IFF_DIB = 6;

/** A rig with a 4x2 A8R8G8B8 texture of two levels, each texel's bytes numbered. */
function setup(){
    const r = deviceRig();
    /** @type {Map<string, Uint8Array>} */
    const written = new Map();
    /** @type {Uint8Array[]} */
    const given = [];
    const saver = /** @type {any} */ (createTextureSaver({ ...r.host,
        writeFile: (path, bytes)=>{
            written.set(path, bytes.slice());
            return true;
        } }, { giveBuffer: (out, bytes)=>{
        given.push(bytes.slice());
        r.view.setUint32(out, 0xb0f, true);
        return 0;
    } }));
    const texture = r.texture(4, 2, 2, 0, FMT.A8R8G8B8, 1);
    r.objects.get(texture).surfaces.forEach((/** @type {number} */ at, /** @type {number} */ l)=>{
        const surface = r.objects.get(at);
        for (let i = 0; i < surface.pitch * surface.height; i++)
        {
            r.memory[surface.data + i] = (l * 100 + i) & 0xff;
        }
    });
    const name = r.heap.allocate(32);
    r.memory.set([...'shot.dds\0'].map(c=>c.charCodeAt(0)), name);
    return { r, saver, texture, written, given, name };
}

test('a DDS file keeps every level in the texture\'s own format', async()=>{
    const { r, saver, texture, written, name } = setup();
    assert.equal(await r.call(saver.D3DXSaveTextureToFileA, [name, IFF_DDS, texture, 0]), 0);
    const file = /** @type {Uint8Array} */ (written.get('shot.dds'));
    assert.equal(file.length, 128 + 4 * 2 * 4 + 2 * 1 * 4);
    const image = readImage(file);
    assert.deepEqual([image.width, image.height, image.format, image.mipLevels],
        [4, 2, FMT.A8R8G8B8, 2]);
    assert.deepEqual([...file.subarray(128, 132)], [0, 1, 2, 3]);
    assert.deepEqual([...file.subarray(128 + 32, 128 + 36)], [100, 101, 102, 103]);
    assert.ok(r.calls.filter(c=>c[0] === 'LockRect').every(c=>c[4] === 0x10), 'read-only locks');
});

test('a file name ending just short of the end of its memory is read without reading past it',
    async()=>{
        // Past the end lies another allocation, or nothing: memory refuses a read
        // that runs into it, as the memory layer refuses one past a region's end.
        const { r, texture } = setup();
        const end = r.memory.length;
        /** @type {string[]} */
        const paths = [];
        // The guest's one region ends where its memory does: a read past it faults.
        const saver = /** @type {any} */ (createTextureSaver({ ...r.host,
            writeFile: path=>{
                paths.push(path);
                return true;
            } }, { giveBuffer: ()=>0 }));
        const ansi = new TextEncoder().encode('shot.dds\0');
        r.memory.set(ansi, end - 8 - ansi.length);
        assert.equal(await r.call(saver.D3DXSaveTextureToFileA,
            [end - 8 - ansi.length, IFF_DDS, texture, 0]), 0);
        const wide = new Uint8Array(Uint16Array.from('wide.dds\0', c=>c.charCodeAt(0)).buffer);
        r.memory.set(wide, end - 8 - wide.length);
        assert.equal(await r.call(saver.D3DXSaveTextureToFileW,
            [end - 8 - wide.length, IFF_DDS, texture, 0]), 0);
        assert.deepEqual(paths, ['shot.dds', 'wide.dds']);
    });

test('a DDS file of a format with no masks names it by its four-character code', ()=>{
    const dxt = writeDds(FMT.DXT5, [{ width: 4, height: 4, bytes: new Uint8Array(16) }]);
    const view = new DataView(dxt.buffer);
    assert.equal(view.getUint32(80, true), 0x4, 'DDPF_FOURCC');
    assert.equal(view.getUint32(84, true), FMT.DXT5);
    assert.equal(view.getUint32(20, true), 16, 'the linear size of the top level');
    assert.equal(readImage(dxt).format, FMT.DXT5);
    const half = writeDds(113, [{ width: 1, height: 1, bytes: new Uint8Array(8) }]);
    assert.equal(new DataView(half.buffer).getUint32(84, true), 113);
});

test('BMP and DIB keep the first level, with alpha beside the colour when it has one',
    async()=>{
        const { r, saver, texture, given } = setup();
        assert.equal(await r.call(saver.D3DXSaveTextureToFileInMemory,
            [r.heap.allocate(4), IFF_BMP, texture, 0]), 0);
        const [bmp] = given;
        const image = readImage(bmp);
        assert.deepEqual([image.width, image.height], [4, 2]);
        const view = new DataView(bmp.buffer);
        assert.equal(view.getUint16(28, true), 32);
        // The top row is the last in the file; its first texel is bytes 0..3.
        assert.deepEqual([...bmp.subarray(54 + 16, 54 + 20)], [0, 1, 2, 3]);
        assert.equal(await r.call(saver.D3DXSaveTextureToFileInMemory,
            [r.heap.allocate(4), IFF_DIB, texture, 0]), 0);
        assert.equal(given[1].length, bmp.length - 14, 'a DIB has no file header');
        const opaque = writeBmp(new Uint8Array(3 * 4).fill(9), 3, 1, false);
        assert.equal(new DataView(opaque.buffer).getUint16(28, true), 24);
        assert.equal(opaque.length, 54 + 12, 'rows padded to four bytes');
    });

test('other image formats, cube textures and missing pointers are refused', async()=>{
    const { r, saver, texture, name, written } = setup();
    assert.equal(await r.call(saver.D3DXSaveTextureToFileA, [name, IFF_PNG, texture, 0]),
        E_NOTIMPL);
    assert.match(r.diverged.at(-1)?.[1] ?? '', /image file format 3/);
    assert.equal(written.size, 0);
    assert.equal(r.call(saver.D3DXSaveTextureToFileA, [0, IFF_DDS, texture, 0]),
        D3DERR_INVALIDCALL);
    assert.equal(r.call(saver.D3DXSaveTextureToFileA, [name, IFF_DDS, 0, 0]),
        D3DERR_INVALIDCALL);
    assert.equal(r.call(saver.D3DXSaveTextureToFileInMemory, [0, IFF_DDS, texture, 0]),
        D3DERR_INVALIDCALL);
    const without = /** @type {any} */ (createTextureSaver(r.host, { giveBuffer: ()=>0 }));
    assert.equal(r.call(without.D3DXSaveTextureToFileA, [name, IFF_DDS, texture, 0]),
        E_NOTIMPL, 'nowhere to write a file');
});

test('a surface is saved as one level: its rectangle, or all of it, read through its lock',
    async()=>{
        const { r, saver, texture, written, given, name } = setup();
        const [top] = r.objects.get(texture).surfaces;
        assert.equal(argBytesOf(saver.D3DXSaveSurfaceToFileA), 20);
        assert.equal(await r.call(saver.D3DXSaveSurfaceToFileA, [name, IFF_DDS, top, 0, 0]), 0);
        const whole = readImage(/** @type {Uint8Array} */ (written.get('shot.dds')));
        assert.deepEqual([whole.width, whole.height, whole.mipLevels], [4, 2, 1]);

        const rect = r.heap.allocate(16);
        [1, 0, 3, 2].forEach((v, i)=>r.view.setUint32(rect + i * 4, v, true));
        const out = r.heap.allocate(4);
        assert.equal(await r.call(saver.D3DXSaveSurfaceToFileInMemory, [out, IFF_DDS, top, 0,
            rect]), 0);
        const part = readImage(given[0]);
        assert.deepEqual([part.width, part.height], [2, 2]);
        // The surface fixture locks at the surface's start whatever the rectangle; the
        // rows are read at its pitch, the rectangle's width of them.
        assert.deepEqual([...given[0].subarray(128, 136)], [0, 1, 2, 3, 4, 5, 6, 7]);
        assert.deepEqual([...given[0].subarray(136, 140)], [16, 17, 18, 19], 'the next row');
        assert.deepEqual(r.calls.filter(c=>c[0] === 'LockRect').at(-1)?.slice(2), [rect, 0x10],
            'the rectangle locked, only to read');

        [3, 0, 5, 2].forEach((v, i)=>r.view.setUint32(rect + i * 4, v, true));
        assert.equal(await r.call(saver.D3DXSaveSurfaceToFileInMemory, [out, IFF_BMP, top, 0,
            rect]), D3DERR_INVALIDCALL, 'a rectangle past the edge');
        assert.equal(r.view.getUint32(out, true), 0);
        const wide = r.heap.allocate(32);
        [...'w.bmp\0'].forEach((c, i)=>r.view.setUint16(wide + i * 2, c.charCodeAt(0), true));
        assert.equal(await r.call(saver.D3DXSaveSurfaceToFileW, [wide, IFF_BMP, top, 0, 0]), 0);
        assert.equal(readImage(/** @type {Uint8Array} */ (written.get('w.bmp'))).width, 4);
    });

test('P8 reads split palette entries in place and colour textures ignore the palette', async()=>{
    const { r, saver, texture, given } = setup();
    const out = r.heap.allocate(4);
    const indexed = r.texture(2, 1, 1, 0, FMT.P8, 1);
    const [top] = r.objects.get(indexed).surfaces;
    r.memory.set([0, 255], r.objects.get(top).data);
    const at = 0x7fff;
    r.memory.set([10, 20, 30, 0], at);
    r.memory.set([40, 50, 60, 127], at + 1020);
    const direct = r.host.guest.contiguous;
    r.host.guest.contiguous = (address, length)=>address === at ? null : direct(address, length);
    const save = saver.D3DXSaveTextureToFileInMemory;
    assert.equal(await r.call(save, [out, IFF_BMP, indexed, 0]), D3DERR_INVALIDCALL);
    assert.equal(await r.call(save, [out, IFF_BMP, indexed, at]), 0);
    assert.deepEqual([...given[0].subarray(54)], [30, 20, 10, 60, 50, 40, 0, 0]);
    assert.equal(await r.call(save, [out, IFF_BMP, texture, r.memory.length - 1]), 0);
});

test('DDS goes straight from the locked levels into the guest buffer it publishes', async()=>{
    const { r, texture } = setup();
    const run = await trackedRun();
    Object.assign(r.host.guest, { run });
    const saver = /** @type {any} */ (createD3dxFunctions({ ...r.host,
        compiles: freshSpace('d3dx-compiles'), images: freshSpace('d3dx-images') }));
    const out = r.heap.allocate(4);
    const save = ()=>r.call(saver.D3DXSaveTextureToFileInMemory, [out, IFF_DDS, texture, 0]);
    const guest = r.host.guest;
    const { copy } = guest;
    /** @type {number[][]} */
    const written = [];
    guest.snapshot = ()=>assert.fail('staged a DDS level');
    guest.copy = (dest, source, length)=>{
        written.push([dest, length]);
        copy(dest, source, length);
    };
    assert.equal(await save(), 0);
    const object = guest.ptr(out);
    const data = await r.method(object, 3, []);
    assert.deepEqual(written, [[data + 128, 32], [data + 160, 8]]);
    assert.equal(await r.method(object, 4, []), 168);
    assert.equal(readImage(r.memory.subarray(data, data + 168)).mipLevels, 2);
    assert.equal(run.count(), 0);
    assert.ok(r.live.has(data));
    await r.method(object, 2, []);
    assert.ok(!r.live.has(data));
    const before = r.live.size;
    guest.copy = ()=>{ throw new Error('forced DDS failure'); };
    await assert.rejects(Promise.resolve(save()), /forced DDS failure/);
    assert.equal(r.calls.at(-1)?.[0], 'UnlockRect');
    assert.equal(guest.ptr(out), 0);
    assert.equal(r.live.size, before);
    guest.copy = copy;
    r.host.vtables.publish = ()=>{ throw new Error('forced publication failure'); };
    await assert.rejects(Promise.resolve(save()), /forced publication failure/);
    assert.equal(r.live.size, before);
    assert.equal(run.count(), 0);
    run.place = size=>{ throw new NoRoom('header', size, 'after'); };
    assert.equal(await save(), 0x8007000e);
    assert.equal(r.live.size, before);
    run.close();
});

test('one DDS file lives through an asynchronous write and is freed on rejection', async()=>{
    const { r, texture, name } = setup();
    const run = await trackedRun();
    Object.assign(r.host.guest, { run });
    const saver = /** @type {any} */ (createTextureSaver({ ...r.host,
        writeFile: async(path, file)=>{
            assert.ok(liesIn(file, run.memory));
            await Promise.resolve();
            assert.equal(run.count(), 1);
            assert.equal(readImage(file).mipLevels, 2);
            throw new Error('forced write failure');
        } }, { giveBuffer: ()=>assert.fail() }));
    await assert.rejects(Promise.resolve(r.call(saver.D3DXSaveTextureToFileA,
        [name, IFF_DDS, texture, 0])), /forced write failure/);
    run.close();
});

test('a bitmap converts one pitched pixel or block row at a time, including its tail', async()=>{
    const { r, saver, given } = setup();
    const run = await trackedRun();
    Object.assign(r.host.guest, { run });
    const width = 7;
    const height = 5;
    // What the run's texels keep for its life: their command.
    texelsOf(run);
    const kept = run.count();
    for (const format of [FMT.R5G6B5, FMT.A8R8G8B8, FMT.DXT1, FMT.DXT5])
    {
        const texture = r.texture(width, height, 1, 0, format, 1);
        const surface = r.objects.get(r.objects.get(texture).surfaces[0]);
        const { rowBytes, rows } = layoutOf(format, width, height);
        surface.pitch = rowBytes + 6;
        surface.data = r.heap.allocate(rows * surface.pitch);
        const encoded = Uint8Array.from({ length: rowBytes * rows }, (_, i)=>7 * i + 41);
        for (let row = 0; row < rows; row++)
        {
            r.memory.set(encoded.subarray(row * rowBytes, (row + 1) * rowBytes),
                surface.data + row * surface.pitch);
        }
        assert.equal(await r.call(saver.D3DXSaveTextureToFileInMemory,
            [r.heap.allocate(4), IFF_BMP, texture, 0]), 0);
        const expected = writeBmp(decodeTexels(format, encoded, width, height), width, height,
            format === FMT.A8R8G8B8 || format === FMT.DXT5);
        assert.deepEqual(given.pop(), expected);
        assert.equal(run.count(), kept);
    }
    texelsOf(run).dispose();
    run.close();
});

test('a full 256x256 DDS chain copies guest to guest with only a run header', async()=>{
    const r = deviceRig();
    const run = await trackedRun();
    const guest = r.host.guest;
    guest.run = run;
    /** @type {number[]} */
    const sizes = [];
    const { place } = run;
    run.place = size=>{
        sizes.push(size);
        return place(size);
    };
    const texture = r.texture(256, 256, 0, 0, FMT.A8R8G8B8, 1);
    const out = r.heap.allocate(4);
    const { copy } = guest;
    let total = 0;
    guest.snapshot = ()=>assert.fail('staged DDS data');
    guest.copy = (dest, source, length)=>{
        total += length;
        copy(dest, source, length);
    };
    const saver = /** @type {any} */ (createD3dxFunctions({ ...r.host,
        compiles: freshSpace('d3dx-compiles'), images: freshSpace('d3dx-images') }));
    assert.equal(await r.call(saver.D3DXSaveTextureToFileInMemory,
        [out, IFF_DDS, texture, 0]), 0);
    assert.equal(total, 349524);
    assert.deepEqual(sizes, [128 + 8]);
    const object = guest.ptr(out);
    assert.equal(await r.method(object, 4, []), 349652);
    await r.method(object, 2, []);
    run.close();
});
