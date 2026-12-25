/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../../tools/fixtures/allocation.mjs';
import { bufferCopyRefusal, copyRefusal, writeRefusal } from './copy-rules.fixture.js';
import { createFakeDevice } from './fake-device.fixture.js';

/** @param {string} format @param {any} [more] */
const texture = (format, more = {})=>({ descriptor: { label: 'seen', format, usage: 3,
    size: { width: 16, height: 16 }, mipLevelCount: 3, ...more } });
/** @param {number} size @param {number} [usage] */
const buffer = (size, usage = 12)=>({ descriptor: { label: 'bytes', size, usage } });
const extent = (/** @type {number[]} */ ...size)=>size;

/** Copies a device takes, each with the changes that make it refuse one. */
const COPIES = [
    { from: { buffer: buffer(16 + 256 * 3 + 32), offset: 16, bytesPerRow: 256 },
        to: { texture: texture('bc1-rgba-unorm') }, size: extent(16, 16), wrong: {
            'an offset inside a block': { from: { offset: 12 } },
            'rows off 256': { from: { bytesPerRow: 260 } },
            'no length of a row': { from: { bytesPerRow: undefined } },
            'one byte short': { from: { buffer: buffer(16 + 256 * 3 + 31) } },
            'a buffer not made for it': { from: { buffer: buffer(4096, 8) } },
            'a texture not made for it': { to: {
                texture: texture('bc1-rgba-unorm', { usage: 1 }) } },
            'half a block': { size: extent(14, 16) },
            'from inside a block': { to: { origin: { x: 2 } }, size: extent(4, 4) },
            'past the level': { to: { mipLevel: 1 } },
            'a level it has not': { to: { mipLevel: 3 }, size: extent(4, 4) },
        } },
    // The last level is 4x4, and one of 2x2 or 1x1 would be a whole block as well.
    { from: { buffer: buffer(16), bytesPerRow: 256 }, size: extent(4, 4), wrong: {
        'a level\'s size and not its blocks\'': { size: extent(2, 2) } },
    to: { texture: texture('bc3-rgba-unorm', { size: [8, 8], mipLevelCount: 4 }), mipLevel: 3 } },
    { from: { bytes: 5 + 4 * 16 * 3 + 16, offset: 5, bytesPerRow: 64 }, size: extent(4, 4),
        to: { texture: texture('rgba8unorm'), origin: [12, 12] }, wrong: {
            'rows shorter than the texels': { from: { bytesPerRow: 12 } },
            'bytes too few': { from: { bytes: 5 + 4 * 16 * 3 + 15 } },
            'past the edge': { to: { origin: [13, 12] } },
        } },
    { from: { buffer: buffer(4096), bytesPerRow: 256, rowsPerImage: 4 }, size: extent(4, 4, 3),
        to: { texture: texture('rgba8unorm', { size: [16, 16, 4] }), origin: { z: 1 } }, wrong: {
            'images of no height': { from: { rowsPerImage: undefined } },
            'images too low': { from: { rowsPerImage: 3 } },
            'past the layers': { to: { origin: { z: 2 } } },
        } },
    { from: { texture: texture('depth32float') }, to: { buffer: buffer(4096), bytesPerRow: 256 },
        size: extent(16, 16), wrong: {
            'a part of depth': { size: extent(8, 16) },
            'an offset off 4': { to: { offset: 2 } },
            'the depth of depth24plus': { from: { texture: texture('depth24plus') } },
            'two aspects at once': { from: { texture: texture('depth32float-stencil8') } },
        } },
    { from: { texture: texture('depth24plus-stencil8'), aspect: 'stencil-only' },
        to: { buffer: buffer(4096), bytesPerRow: 256 }, size: extent(16, 16), wrong: {} },
    { from: { buffer: buffer(4096), bytesPerRow: 256 }, to: { texture: texture('depth16unorm') },
        size: extent(16, 16), wrong: {
            'depth32float from a buffer': { to: { texture: texture('depth32float') } } } },
    { from: { texture: texture('rgba8unorm') }, to: { texture: texture('rgba8unorm-srgb') },
        size: extent(16, 16), wrong: {
            'another format': { to: { texture: texture('bgra8unorm') } },
            'other samples': { to: { texture: texture('rgba8unorm', { sampleCount: 4 }) } },
        } },
];
const both = texture('rgba8unorm', { size: [16, 16, 2] });

test('each copy a device takes is taken, and each change it refuses is refused', ()=>{
    for (const { from, to, size, wrong } of COPIES)
    {
        assert.equal(copyRefusal(from, to, size), null);
        for (const [how, change] of Object.entries(/** @type {Record<string, any>} */ (wrong)))
        {
            assert.notEqual(copyRefusal({ ...from, ...change.from }, { ...to, ...change.to },
                change.size ?? size), null, how);
        }
    }
    const one = { texture: both };
    assert.equal(copyRefusal(one, { ...one, origin: { z: 1 } }, extent(16, 16)), null);
    assert.equal(copyRefusal(one, { ...one, mipLevel: 1 }, extent(8, 8)), null);
    assert.notEqual(copyRefusal(one, { ...one, origin: { x: 8 } }, extent(8, 8)), null);
});

test('buffers are copied and written by four bytes, inside themselves, where they are made for it',
    ()=>{
        const [a, b] = [buffer(64), buffer(32)];
        assert.equal(bufferCopyRefusal(a, 32, b, 0, 32), null);
        for (const [from, at, to, into, size] of /** @type {any[][]} */ ([[a, 0, a, 32, 16],
            [a, 36, b, 0, 32], [a, 0, b, 4, 32], [a, 2, b, 0, 4], [a, 0, b, 2, 4], [a, 0, b, 0, 6],
            [buffer(64, 8), 0, b, 0, 4], [a, 0, buffer(64, 4), 0, 4]]))
        {
            assert.notEqual(bufferCopyRefusal(from, at, to, into, size), null);
        }
        assert.equal(writeRefusal(a, 60, 4), null);
        for (const [to, at, bytes] of /** @type {any[][]} */ ([[a, 2, 4], [a, 0, 5], [a, 61, 4],
            [a, 64, 4], [buffer(64, 4), 0, 4], [{ ...a, mapped: true }, 0, 4],
            [{ ...a, destroyed: true }, 0, 4]]))
        {
            assert.notEqual(writeRefusal(to, at, bytes), null);
        }
    });

test('a copy refused, or of a buffer mapped still, takes its whole submit with it', ()=>{
    for (const empty of [false, true])
    {
        // `mapped` is over a buffer unmapped before the submit, which WebGPU allows.
        for (const fault of ['none', 'offset', 'mapped', 'never unmapped', 'destroyed'])
        {
            const gpu = createFakeDevice({ quiet: empty, empty });
            const { device, queue } = gpu;
            const to = device.createTexture({ size: [4, 4], format: 'rgba8unorm', usage: 3 });
            const [good, bad] = [0, 1].map(()=>device.createBuffer({ size: 1028, usage: 4,
                mappedAtCreation: true }));
            new Uint8Array(good.getMappedRange()).fill(9);
            good.unmap();
            !/map/.test(fault) && bad.unmap();
            const encoders = [good, bad].map((from, k)=>{
                const encoder = device.createCommandEncoder();
                encoder.copyBufferToTexture({ buffer: from, bytesPerRow: 256,
                    offset: k === 1 && fault === 'offset' ? 2 : 0 }, { texture: to },
                { width: 4, height: k === 0 ? 4 : 0 });
                return encoder.finish();
            });
            fault === 'mapped' && bad.unmap();
            fault === 'destroyed' && bad.destroy();
            queue.submit(encoders);
            assert.equal(gpu.errors.length > 0, fault !== 'none', `${empty} ${fault}`);
            !empty && assert.equal(to.bytes[0], fault === 'none' ? 9 : 0, fault);
        }
    }
});

test('what is allowed makes nothing', async()=>{
    const { from, to, size } = COPIES[0];
    const made = await bytesPerCall(()=>copyRefusal(from, to, size), { calls: 20000 });
    assert.ok(made < 1, `${made} bytes a copy`);
});
