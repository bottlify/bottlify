/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { ImageBytes } from '../../media/internal/encoded-image.js';
import { convertLevel } from './convert-level.js';
import { FMT, layoutOf } from './formats.js';
import { FILTER } from './resample.js';

const run = await createMemory({ memory: { hot: 4 << 20 } });
const A32B32G32R32F = 116;
const Q16W16V16U16 = 110;
const CXV8U8 = 117;

/**
 * Texels in a row, converted. @param {number} from @param {number[]} bytes @param {number} to
 * @param {any} [how] @param {number} [width]
 */
function row(from, bytes, to, how, width){
    const work = new ImageBytes(run);
    const count = bytes.length / layoutOf(from, 1, 1).rowBytes;
    const out = convertLevel(work, Uint8Array.from(bytes), { format: from, width: count,
        height: 1 }, { format: to, width: width ?? count, height: 1 }, how).slice();
    work.release();
    return out;
}
/** @param {Uint8Array} bytes */
const floats = bytes=>[...new Float32Array(bytes.buffer, 0, bytes.length / 4)];
/** @param {Uint8Array} bytes */
const words = bytes=>[...new Uint32Array(bytes.buffer, 0, bytes.length / 4)];
/** @param {number[]} got @param {number[]} wanted @param {string} [what] */
const near = (got, wanted, what)=>{
    assert.equal(got.length, wanted.length, what);
    got.forEach((x, i)=>assert.ok(Math.abs(x - wanted[i]) < 1e-5, `${what}: ${got}`));
};

test('what a format lacks is one, and black where there is an alpha alone', ()=>{
    near(floats(row(FMT.G16R16, [0xff, 0xff, 0, 0], A32B32G32R32F)), [1, 0, 1, 1]);
    near(floats(row(FMT.V8U8, [0x81, 0x7f], A32B32G32R32F)), [-1, 1, 1, 1]);
    near(floats(row(FMT.A8, [0x33], A32B32G32R32F)), [0, 0, 0, 0.2]);
    near(floats(row(FMT.L16, [0xff, 0xff], A32B32G32R32F)), [1, 1, 1, 1]);
});

test('a signed channel is an unsigned one\'s whole range, and the other way', ()=>{
    assert.deepEqual(words(row(FMT.Q8W8V8U8, [0, 0x40, 0x80, 0x7f], FMT.A8R8G8B8)),
        [0xff80c000]);
    // Half a step is added on either side of zero, so the lowest is not reached.
    assert.deepEqual([...row(FMT.A8B8G8R8, [0xff, 0, 0x7f, 0x80], FMT.Q8W8V8U8)],
        [0x7f, 0x82, 0, 0]);
    near(floats(row(Q16W16V16U16, [0, 0x80, 1, 0x80, 0, 0, 0xff, 0x7f], A32B32G32R32F)),
        [-1, -1, 0, 1]);
});

test('bump maps: the luminance is the alpha, and CxV8U8 completes a unit vector', ()=>{
    near(floats(row(FMT.X8L8V8U8, [0x7f, 0, 0x33, 0], A32B32G32R32F)), [1, 0, 1, 0.2]);
    near(floats(row(FMT.A2W10V10U10, [0xff, 1, 0, 0x40], A32B32G32R32F)), [1, 0, 0, 1 / 3]);
    near(floats(row(CXV8U8, [0x7f, 0x7f, 0, 0], A32B32G32R32F)), [1, 1, 0, 1, 0, 0, 1, 1]);
});

test('a float outside what a channel holds goes to its end, and no number to one', ()=>{
    const bytes = [...new Uint8Array(Float32Array.of(NaN, -3, Infinity, 0.5).buffer)];
    assert.deepEqual(words(row(A32B32G32R32F, bytes, FMT.A8R8G8B8)), [0x80ff00ff]);
    // Every colour is held to the range before the luminance is made of them.
    assert.deepEqual([...row(A32B32G32R32F, bytes, FMT.A8L8)], [0x49, 0x80]);
});

test('a key cuts what its own format cannot tell from it', ()=>{
    // 0x80 to 0x90 are the same four bits.
    for (const key of [0x8080, 0x9088])
    {
        assert.deepEqual([...row(FMT.X4R4G4B4, [0x88, 0, 0x89, 0], FMT.A8R8G8B8,
            { colorKey: key })], [0, 0, 0, 0, 0x99, 0x88, 0, 0xff]);
    }
    // The alpha counts only where the format has one.
    const colorKey = 0xff0000ff;
    assert.deepEqual(words(row(FMT.R8G8B8, [255, 0, 0, 254, 0, 0], FMT.A8R8G8B8, { colorKey })),
        [0, 0xff0000fe]);
    assert.deepEqual(words(row(FMT.A8R8G8B8, [255, 0, 0, 0, 255, 0, 0, 255], FMT.A8R8G8B8,
        { colorKey })), [0xff, 0]);
});

test('indices are the colours of the palette, A8P8\'s with an alpha of its own', ()=>{
    const palette = new Uint8Array(1024);
    palette.set([1, 2, 3, 4], 8);
    assert.deepEqual(words(row(FMT.P8, [2, 0], FMT.A8R8G8B8, { palette })), [0x04010203, 0]);
    assert.deepEqual(words(row(FMT.A8P8, [2, 9], FMT.A8R8G8B8, { palette })), [0x09010203]);
});

test('DXT2 and DXT4 hold colours multiplied by the alpha', ()=>{
    const work = new ImageBytes(run);
    for (const [premultiplied, plain] of [[FMT.DXT2, FMT.DXT3], [FMT.DXT4, FMT.DXT5]])
    {
        const shape = { width: 4, height: 4 };
        const source = Uint8Array.from({ length: 64 }, (_, i)=>[0, 255, 0, 0x88][i & 3]);
        const plane = { format: FMT.A8R8G8B8, ...shape };
        const block = convertLevel(work, source, plane, { format: premultiplied, ...shape });
        // The same block read as the format that is not: the green is the alpha's share.
        const green = convertLevel(work, block, { format: plain, ...shape }, plane)[1];
        assert.ok(Math.abs(green - 0x88) <= 4, `${green}`);
        const back = convertLevel(work, block, { format: premultiplied, ...shape }, plane);
        assert.ok(back[1] >= 250 && back[3] === 0x88, `${back.slice(0, 4)}`);
    }
    work.release();
});

test('sRGB flags: one turns the colours, both change nothing', ()=>{
    const texel = [128, 128, 128, 128];
    /** @param {number} flags */
    const turned = flags=>[...row(FMT.A8R8G8B8, texel, FMT.A8R8G8B8,
        { filter: FILTER.NONE | flags })];
    assert.deepEqual(turned(FILTER.SRGB_IN), [56, 56, 56, 128]);
    assert.deepEqual(turned(FILTER.SRGB_OUT), [186, 186, 186, 128]);
    assert.deepEqual(turned(FILTER.SRGB_IN | FILTER.SRGB_OUT), texel);
});

test('with no filter a level is laid in the corner, and the rest is zero', ()=>{
    assert.deepEqual([...row(FMT.L8, [1, 2], FMT.L8, {}, 4)], [1, 2, 0, 0]);
    assert.deepEqual([...row(FMT.L8, [1, 2, 3], FMT.L8, {}, 2)], [1, 2]);
});
