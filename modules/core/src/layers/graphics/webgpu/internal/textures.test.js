/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    COPY_BYTES_PER_ROW_ALIGNMENT,
    blockInfo,
    createTextureUploader,
    formatTraits,
    repackRows,
} from './textures.js';
import { createFakeDevice } from './checked-device.fixture.js';
import { bytesMadeIn } from '../../opengl/allocation-by-file.fixture.js';
import { createUploads } from './uploads.js';
import { bytesPerCall } from '../../../../../../../tools/fixtures/allocation.mjs';

/** A staging buffer's place over `bytes`. @param {Uint8Array<ArrayBuffer>} bytes */
const placeOf = bytes=>({ bytes, words: new Uint32Array(bytes.buffer) });

/** @param {any} [options] */
function uploader(options = {}){
    const gpu = createFakeDevice();
    /** @type {any[]} */
    const copies = [];
    const { staging, seal } = createUploads({ device: gpu.device, queue: gpu.queue });
    const upload = createTextureUploader({
        queue: gpu.queue,
        staging,
        // Read at the call, as an encoder reads them: the next upload fills them again.
        encodeCopy: (source, destination, size)=>copies.push({ source: { ...source },
            destination: { ...destination, origin: { ...destination.origin } },
            size: { ...size } }),
        ...options,
    });
    /** The bytes staged so far, as the GPU is given them. */
    const staged = ()=>{
        seal();
        return gpu.of('unmap').at(-1).bytes;
    };
    return { gpu, copies, upload, staged };
}

test('a block-compressed format reports its block geometry, not four bytes a pixel', ()=>{
    assert.deepEqual(blockInfo('bc1-rgba-unorm'),
        { blockWidth: 4, blockHeight: 4, bytesPerBlock: 8, compressed: true });
    assert.deepEqual(blockInfo('bc3-rgba-unorm'),
        { blockWidth: 4, blockHeight: 4, bytesPerBlock: 16, compressed: true });
    assert.deepEqual(blockInfo('astc-8x5-unorm'),
        { blockWidth: 8, blockHeight: 5, bytesPerBlock: 16, compressed: true });
    assert.deepEqual(blockInfo('rgba8unorm'),
        { blockWidth: 1, blockHeight: 1, bytesPerBlock: 4, compressed: false });
});

test('rows are repacked to the copy alignment with the padding left zeroed', ()=>{
    const rows = 3;
    const bytesPerRow = 12;
    const source = new Uint8Array(rows * bytesPerRow);
    source.forEach((_value, index)=>{
        source[index] = index + 1;
    });

    const packed = new Uint8Array(rows * 256);
    repackRows(placeOf(packed), 0, source, 0, rows, bytesPerRow, 256);

    assert.equal(packed.length, rows * 256);
    for (let row = 0; row < rows; row++){
        const at = row * 256;
        assert.deepEqual(Array.from(packed.slice(at, at + bytesPerRow)),
            Array.from(source.slice(row * bytesPerRow, (row + 1) * bytesPerRow)),
            `row ${row} arrived intact at its aligned offset`);
        assert.ok(packed.slice(at + bytesPerRow, at + 256).every(byte=>byte === 0),
            `row ${row} padding is zero, not the neighbouring row`);
    }
});

test('an already-aligned pitch writes just the specified rows into the mapping', ()=>{
    const source = new Uint8Array(520).fill(7, 4, 516);
    const packed = new Uint8Array(512);
    repackRows(placeOf(packed), 0, source, 4, 2, 256, 256);
    assert.deepEqual(packed, source.subarray(4, 516));
});

test('rows go over the same by words and by bytes, wherever they begin, and make nothing by words',
    async()=>{
        let seed = 7;
        const next = (/** @type {number} */ below)=>{
            seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
            return (seed >>> 8) % below;
        };
        const memory = Uint8Array.from({ length: 1 << 16 }, ()=>next(256));
        for (let round = 0; round < 400; round++)
        {
            const step = next(2) ? 4 : 1;
            const view = memory.subarray(next(64) * step, (1 << 16) - next(64));
            const [rows, row] = [1 + next(6), (1 + next(300)) * step];
            const pitch = Math.ceil(row / 256) * 256;
            const [offset, at] = [next(50) * step, next(4) * 256];
            const packed = new Uint8Array(at + rows * pitch);
            const want = packed.slice();
            for (let y = 0; y < rows; y++)
            {
                want.set(view.subarray(offset + y * row, offset + (y + 1) * row), at + y * pitch);
            }
            repackRows(placeOf(packed), at, view, offset, rows, row, pitch);
            assert.deepEqual(packed, want, `round ${round}`);
        }
        const place = placeOf(new Uint8Array(64 * 2048));
        const made = await bytesPerCall(()=>repackRows(place, 0, memory, 0, 32, 2000, 2048));
        assert.ok(made < 2, `${made} bytes a level of 32 rows`);
    });

test('a compressed upload goes through a staging buffer, never a direct write', ()=>{
    const { gpu, copies, upload, staged } = uploader();
    const texture = gpu.device.createTexture({ label: 'atlas' });
    // 16x16 BC1 is 4x4 blocks of 8 bytes: 32 bytes a row, four rows.
    const data = new Uint8Array(4 * 32).fill(0x5a);

    upload({ texture, format: 'bc1-rgba-unorm', width: 16, height: 16, data });

    assert.equal(gpu.count('writeTexture'), 0,
        'a spec-correct direct write can be dropped with no error raised');
    assert.equal(copies.length, 1, 'the copy was encoded, buffer to texture');

    assert.equal(gpu.count('writeBuffer'), 0, 'no packed image is passed through a queue write');
    const bytes = staged();
    const { buffer } = gpu.of('unmap')[0];
    assert.equal(buffer, copies[0].source.buffer);
    assert.equal(buffer.descriptor.mappedAtCreation, true);
    assert.equal(copies[0].source.bytesPerRow % COPY_BYTES_PER_ROW_ALIGNMENT, 0,
        'the row pitch the copy declares satisfies the alignment the API demands');
    assert.equal(copies[0].source.bytesPerRow, 256);
    assert.equal(copies[0].source.rowsPerImage, 4, 'rows of blocks, not rows of pixels');
    assert.equal(bytes[0], 0x5a);
    assert.equal(bytes[32], 0, 'the tail of the first row is padding');
    assert.equal(bytes[256], 0x5a, 'the second row starts at the aligned offset');
});

test('a refused copy leaves nothing: the next upload has a place of its own', ()=>{
    let refuse = true;
    /** @type {any[]} */
    const copies = [];
    const { upload, staged } = uploader({ encodeCopy(/** @type {any} */ source){
        if (refuse)
        {
            throw new Error('refused');
        }
        copies.push({ ...source });
    } });
    const request = { texture: {}, format: 'bc1-rgba-unorm', width: 4, height: 4 };
    assert.throws(()=>upload({ ...request, data: new Uint8Array(8).fill(1) }), /refused/);
    refuse = false;
    upload({ ...request, data: new Uint8Array(8).fill(2) });
    const { offset } = copies[0];
    assert.deepEqual([...staged().subarray(offset, offset + 8)], new Array(8).fill(2));
});

test('an uncompressed upload takes the direct path unless staging is asked for', ()=>{
    const { gpu, copies, upload } = uploader();
    const texture = gpu.device.createTexture({ label: 'surface', format: 'rgba8unorm',
        size: [8, 8], usage: 6 });
    const data = new Uint8Array(8 * 8 * 4);

    upload({ texture, format: 'rgba8unorm', width: 8, height: 8, data });
    assert.equal(gpu.count('writeTexture'), 1);
    assert.equal(copies.length, 0);
    assert.equal(gpu.of('writeTexture')[0].layout.bytesPerRow, 32);

    upload({ texture, format: 'rgba8unorm', width: 8, height: 8, data, staging: true });
    assert.equal(copies.length, 1, 'the staging path stays available for any format');
});

test('a compressed upload may not be forced onto the direct path by accident', ()=>{
    const { gpu, upload } = uploader();
    const texture = gpu.device.createTexture({});
    const data = new Uint8Array(32);

    assert.throws(
        ()=>upload(
            { texture, format: 'bc1-rgba-unorm', width: 4, height: 4, data, staging: false }),
        /compressed/);
});

test('a partial upload carries its origin and mip level through to the copy', ()=>{
    const { gpu, copies, upload } = uploader();
    const texture = gpu.device.createTexture({});
    // 8x8 BC3 is 2x2 blocks of 16 bytes: 32 bytes a row, two rows.
    const data = new Uint8Array(2 * 32).fill(1);

    upload({
        texture,
        format: 'bc3-rgba-unorm',
        width: 8,
        height: 8,
        data,
        origin: { x: 16, y: 8 },
        mipLevel: 2,
    });

    assert.equal(copies[0].destination.mipLevel, 2);
    assert.deepEqual(copies[0].destination.origin, { x: 16, y: 8, z: 0 });
    assert.deepEqual(copies[0].size,
        { width: 8, height: 8, depthOrArrayLayers: 1 });
});

test('a compressed copy\'s extent is rounded up to the block, never the level\'s logical size',
    ()=>{
        const { copies, upload } = uploader();
        const texture = /** @type {any} */ ({ kind: 'texture' });
        // One DXT1 block, whatever the logical size below it asks for.
        const data = new Uint8Array(8).fill(3);

        upload({ texture, format: 'bc1-rgba-unorm', width: 2, height: 2, data });
        assert.deepEqual(copies[0].size, { width: 4, height: 4, depthOrArrayLayers: 1 },
            'a 2x2 level copies the whole block WebGPU\'s validation compares against');

        upload({ texture, format: 'bc1-rgba-unorm', width: 1, height: 1, data });
        assert.deepEqual(copies[1].size, { width: 4, height: 4, depthOrArrayLayers: 1 },
            'and so does a 1x1 tail mip');
    });

test('an uncompressed copy\'s extent is untouched', ()=>{
    const { copies, upload } = uploader();
    const texture = /** @type {any} */ ({ kind: 'texture' });

    upload({
        texture, format: 'rgba8unorm', width: 3, height: 5, data: new Uint8Array(3 * 5 * 4),
        staging: true,
    });
    assert.deepEqual(copies[0].size, { width: 3, height: 5, depthOrArrayLayers: 1 });
});

test('a size that does not match the data is refused before it reaches the driver', ()=>{
    const { gpu, upload } = uploader();
    const texture = gpu.device.createTexture({});

    assert.throws(
        ()=>upload({
            texture,
            format: 'bc1-rgba-unorm',
            width: 16,
            height: 16,
            data: new Uint8Array(16),
        }),
        /needs 128 bytes/);
});

test('a volume\'s slices go up as one copy, the rows of every slice repacked', ()=>{
    const { gpu, copies, upload, staged } = uploader();
    const texture = /** @type {any} */ ({ kind: 'texture' });
    // Three slices of 3x2 texels, twelve bytes a row: each slice's rows
    // padded to the alignment, one image after another.
    const data = Uint8Array.from({ length: 3 * 2 * 12 }, (_, index)=>index);
    assert.throws(()=>upload({ texture, format: 'rgba8unorm', width: 3, height: 2,
        depthOrArrayLayers: 3, data: data.subarray(0, 48) }), /needs 72 bytes/);

    upload({ texture, format: 'rgba8unorm', width: 3, height: 2, depthOrArrayLayers: 3, data,
        staging: true });
    assert.deepEqual(copies[0].size, { width: 3, height: 2, depthOrArrayLayers: 3 });
    assert.equal(copies[0].source.rowsPerImage, 2);
    assert.deepEqual([...staged().subarray(5 * COPY_BYTES_PER_ROW_ALIGNMENT,
        5 * COPY_BYTES_PER_ROW_ALIGNMENT + 12)], [...data.subarray(60, 72)], 'the last row');

    upload({ texture, format: 'rgba8unorm', width: 3, height: 2, depthOrArrayLayers: 3, data });
    const direct = gpu.of('writeTexture')[0];
    assert.equal(direct.size.depthOrArrayLayers, 3);
    assert.equal(direct.layout.rowsPerImage, 2);
});

test('an unknown format without an explicit pitch is an error, not a guess', ()=>{
    const { gpu, upload } = uploader();
    const texture = gpu.device.createTexture({});

    assert.throws(
        ()=>upload({ texture, format: 'r64unorm', width: 4, height: 4, data: new Uint8Array(64) }),
        /Unknown format/);
});

test('every upload is reported with its size, staged or direct', ()=>{
    /** @type {any[]} */
    const seen = [];
    // The record is filled again by the next upload: what is kept of it is copied.
    const { gpu, upload } = uploader({ onUpload: (/** @type {any} */ record)=>
        seen.push({ ...record }) });
    const texture = gpu.device.createTexture({ label: 'atlas' });

    upload({ texture, format: 'rgba8unorm', width: 8, height: 8, data: new Uint8Array(256) });
    upload({
        texture,
        format: 'bc1-rgba-unorm',
        width: 16,
        height: 16,
        data: new Uint8Array(128),
    });

    assert.deepEqual(seen.map(record=>record.staged), [false, true]);
    assert.deepEqual(seen.map(record=>record.bytes), [256, 1024],
        'the staged upload costs the padded size, which is what actually travels');
});

test('core WebGPU filters and blends the half floats, and neither the 32-bit floats', ()=>{
    for (const format of ['r16float', 'rg16float', 'rgba16float', 'bgra8unorm', 'rgb10a2unorm'])
    {
        assert.deepEqual(formatTraits(format), { filterable: true, blendable: true }, format);
    }
    for (const format of ['r32float', 'rg32float', 'rgba32float', 'rgba16uint', 'r32sint'])
    {
        assert.deepEqual(formatTraits(format), { filterable: false, blendable: false }, format);
    }
    // Sampled and filtered, never a target: the signed and the compressed formats.
    for (const format of ['rgba8snorm', 'bc1-rgba-unorm', 'bc3-rgba-unorm'])
    {
        assert.deepEqual(formatTraits(format), { filterable: true, blendable: false }, format);
    }
});

test('a texture upload makes nothing: its descriptors filled again, its texels from a place in'
    + ' the caller\'s view', async()=>{
    const gpu = createFakeDevice({ quiet: true });
    let told = 0;
    let copied = 0;
    const rows = new Uint8Array(1 << 16);
    const room = { buffer: {}, offset: 0, bytes: rows, words: new Uint32Array(rows.buffer) };
    const upload = createTextureUploader({ queue: gpu.queue, staging: ()=>room,
        encodeBlocks: ()=>null,
        encodeCopy: ()=>{
            copied++;
        }, onUpload: ()=>{
            told++;
        } });
    const texture = gpu.device.createTexture({ size: [16, 16], format: 'rgba8unorm', usage: 6 });
    const memory = new Uint8Array(1 << 16);
    const request = { texture, format: 'rgba8unorm', mipLevel: 0, width: 8, height: 8,
        origin: { x: 4, y: 4, z: 0 }, data: memory, offset: 0, staging: false };
    const calls = 2000;
    let runs = 0;
    const run = ()=>{
        runs++;
        for (let n = 0; n < calls; n++)
        {
            request.offset = (n & 15) * 256;
            request.staging = (n & 1) === 0;
            upload(request);
        }
    };
    run();
    const bytes = await bytesMadeIn('/internal/textures.js', run, { interval: 64, windows: 12 });
    assert.ok(bytes < calls, `${(bytes / calls).toFixed(1)} bytes an upload`);
    assert.equal(told, runs * calls, 'each told');
    assert.equal(copied, runs * calls / 2, 'every second through a staging buffer');
});

test('texels from a place in the caller\'s view: direct and staged alike, and short past it'
    + ' refused', ()=>{
    const { gpu, copies, upload, staged } = uploader();
    const texture = gpu.device.createTexture({ label: 'surface', format: 'rgba8unorm',
        size: [8, 8], usage: 6 });
    const data = Uint8Array.from({ length: 4 * 4 * 4 + 10 }, (_, i)=>i);
    upload({ texture, format: 'rgba8unorm', width: 4, height: 4, data, offset: 10 });
    const direct = gpu.of('writeTexture')[0];
    assert.equal(direct.layout.offset, 10);
    assert.deepEqual([...direct.bytes.subarray(10, 14)], [10, 11, 12, 13]);
    upload({ texture, format: 'rgba8unorm', width: 4, height: 4, data, offset: 10,
        staging: true });
    assert.equal(copies.length, 1);
    assert.deepEqual([...staged().subarray(0, 4)], [10, 11, 12, 13], 'the staged rows from it too');
    assert.throws(()=>upload({ texture, format: 'rgba8unorm', width: 4, height: 4, data,
        offset: 11 }), /needs 64 bytes, got 63/);
});
