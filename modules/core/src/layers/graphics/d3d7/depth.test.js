/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GuestSpan } from '../internal/guest-span.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { depthWriteBuffer } from '../webgpu/internal/depth.js';
import { depthLayout, packDepths, unpackDepths, writeDepths } from './depth.js';

/**
 * The formats Wine's ddraw7 test_depth_readback makes, as DirectDraw keeps
 * them: depth bits, depth mask, stencil mask, and bytes a pixel.
 */
const FORMATS = [
    { name: 'D16', bitCount: 16, greenMask: 0xffff, blueMask: 0, bytes: 2 },
    { name: 'D24 in three bytes', bitCount: 24, greenMask: 0xffffff, blueMask: 0, bytes: 3 },
    { name: 'D24X8', bitCount: 32, greenMask: 0xffffff, blueMask: 0, bytes: 4 },
    { name: 'D24S8', bitCount: 32, greenMask: 0xffffff, blueMask: 0xff000000, bytes: 4 },
    { name: 'D32', bitCount: 32, greenMask: 0xffffffff, blueMask: 0, bytes: 4 },
];

/** @param {Uint8Array} bytes @param {number} at @param {number} width */
const pixelAt = (bytes, at, width)=>{
    let value = 0;
    for (let byte = 0; byte < width; byte++)
    {
        value += bytes[at + byte] * 2 ** (8 * byte);
    }
    return value;
};

test('a depth is its share of the depth mask\'s range, in the pixel\'s own bytes', ()=>{
    for (const format of FORMATS)
    {
        const pixels = { width: 3, height: 2, pitch: 3 * format.bytes + 5,
            bytesPerPixel: format.bytes };
        const bytes = new Uint8Array(pixels.pitch * 2).fill(0xaa);
        const depths = Float32Array.from([0, 0.125, 1, 0.5, 0.25, 0.75]);
        const stencils = Uint8Array.from([1, 2, 3, 4, 5, 0xff]);
        packDepths(bytes, pixels, format, depths, stencils);
        const range = format.greenMask >>> 0;
        depths.forEach((depth, index)=>{
            const at = Math.floor(index / 3) * pixels.pitch + (index % 3) * format.bytes;
            const value = pixelAt(bytes, at, format.bytes);
            const expected = Math.round(depth * range)
                + (format.blueMask ? stencils[index] * 2 ** 24 : 0);
            assert.equal(value, expected, `${format.name} pixel ${index}`);
        });
        assert.equal(bytes[3 * format.bytes], 0xaa, `${format.name}: the row's padding is left`);
        const back = depthWriteBuffer(pixels.width, depths.length, !!format.blueMask);
        unpackDepths(bytes, pixels, format, back);
        const memory = new Uint8Array(0x2000);
        memory.set(bytes, 0xfff);
        const split = depthWriteBuffer(pixels.width, depths.length, !!format.blueMask);
        unpackDepths(new GuestSpan(portOver(memory), 0xfff, bytes.length), pixels, format, split);
        assert.deepEqual(split.words, back.words);
        assert.equal(back.depths.buffer, back.words.buffer);
        assert.deepEqual([...back.words.subarray(0, 2)], [3, 6]);
        if (back.stencils)
        {
            assert.equal(back.stencils.buffer, back.words.buffer);
            assert.equal(back.stencils.byteOffset, 8 + back.depths.byteLength);
        }
        assert.deepEqual([...back.depths].map(depth=>Math.round(depth * 1e4) / 1e4),
            [...depths], `${format.name} reads back its depths`);
        assert.deepEqual(back.stencils && [...back.stencils],
            format.blueMask ? [...stencils] : null, `${format.name} and its stencils`);
    }
});

test('readback packs over its own floats and leaves guest padding untouched', ()=>{
    for (const format of FORMATS)
    {
        for (const padding of [0, 5])
        {
            const pitch = 3 * format.bytes + padding;
            const pixels = { width: 3, height: 2, pitch, bytesPerPixel: format.bytes };
            const input = new ArrayBuffer(40);
            const depths = new Float32Array(input, 4, 6);
            depths.set([0, 0.125, 1, 0.5, 0.25, 0.75]);
            const stencils = new Uint8Array(input, 28, 6);
            stencils.set([1, 2, 3, 4, 5, 255]);
            const expected = new Uint8Array(2 * pitch + 8).fill(0xaa);
            const memory = expected.slice();
            packDepths(expected.subarray(4), pixels, format, depths, stencils);
            let writes = 0;
            writeDepths({ setBytes(at, bytes){
                assert.equal(bytes.buffer, input);
                memory.set(bytes, at);
                writes++;
            } }, 4, pixels, format, depths, stencils);
            assert.equal(writes, padding ? 2 : 1);
            assert.deepEqual(memory, expected, format.name);
        }
    }
});

test('a surface larger than the readback borrows the shared scratch', ()=>{
    const format = FORMATS[3];
    const pixels = { width: 3, height: 2, pitch: 16, bytesPerPixel: format.bytes };
    const depths = Float32Array.of(0, 0.125, 1, 0.5);
    const stencils = Uint8Array.of(1, 2, 3, 4);
    const expected = new Uint8Array(32).fill(0xaa);
    const memory = expected.slice();
    packDepths(expected, pixels, format, depths, stencils);
    /** @type {ArrayBufferLike | undefined} */
    let buffer;
    writeDepths({ setBytes(at, bytes){
        buffer ??= bytes.buffer;
        assert.equal(bytes.buffer, buffer);
        assert.equal(buffer.byteLength, 0x10000);
        assert.equal(bytes.length, 12);
        memory.set(bytes, at);
    } }, 0, pixels, format, depths, stencils);
    assert.deepEqual(memory, expected);
});

test('the masks say where depth and stencil sit; with none named, the bit count does', ()=>{
    assert.deepEqual(depthLayout({ bitCount: 32, greenMask: 0xffffff00, blueMask: 0xff }),
        { depthShift: 8, depthRange: 0xffffff, stencilShift: 0, stencilRange: 0xff });
    assert.deepEqual(depthLayout({ bitCount: 16, greenMask: 0, blueMask: 0 }),
        { depthShift: 0, depthRange: 0xffff, stencilShift: 0, stencilRange: 0 });
    const bytes = new Uint8Array(4);
    packDepths(bytes, { width: 1, height: 1, pitch: 4, bytesPerPixel: 4 },
        { bitCount: 32, greenMask: 0xffffff00, blueMask: 0xff }, Float32Array.of(1),
        Uint8Array.of(7));
    assert.deepEqual([...bytes], [7, 0xff, 0xff, 0xff], 'the stencil low, the depth above it');
});

test('resized depth bands retain their source index and leave row padding intact', ()=>{
    const format = FORMATS[3];
    for (const [width, height] of [[257, 70], [16385, 3]])
    {
        const row = width * format.bytes;
        const pixels = { width, height, pitch: row + 7, bytesPerPixel: format.bytes };
        const depths = Float32Array.from({ length: width * height - 1 }, (_, i)=>(i % 31) / 31);
        const stencils = Uint8Array.from(depths, (_, i)=>i);
        const expected = new Uint8Array(pixels.pitch * height).fill(0xdd);
        const memory = expected.slice();
        packDepths(expected, pixels, format, depths, stencils);
        /** @type {ArrayBufferLike | undefined} */
        let buffer;
        writeDepths({ setBytes(at, bytes){
            buffer ??= bytes.buffer;
            assert.equal(bytes.buffer, buffer);
            assert.equal(bytes.length, row);
            memory.set(bytes, at);
        } }, 0, pixels, format, depths, stencils);
        assert.deepEqual(memory, expected);
    }
});
