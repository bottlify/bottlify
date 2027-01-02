/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of `levels-rust`: seeded texels, blocks and planes down it and down the JavaScript it
 * replaced, every format and every channel's ends, over a memory of either width.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { ImageBytes } from '../../../media/internal/encoded-image.js';
import { FMT, layoutOf } from '../formats.js';
import {
    alongOf, changeRange, planeOf, readBlocks, readTexels, writeTexels,
} from '../levels.js';
import * as reference from '../reference/level-floats.js';
import { FILTER, resize, resizedAlong } from '../resample.js';
import { CXV8U8, texelForm } from '../texel-floats.js';
import { SOURCE_SHA256 } from './levels.bytes.js';

/** Every format there is a form of. */
const FORMATS = Array.from({ length: 256 }, (_, format)=>format).filter(format=>
    texelForm(format));
/** What a channel's ends, a tie and no number come to. */
const EDGES = [0, 1, -1, 0.5, -0.5, 2, -2, NaN, Infinity, -Infinity, 1e-8, -1e-8, 65504, 65520,
    6e-5, 1 / 510, 1.5 / 255];

let seed = 11;
const random = ()=>{
    seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 >>> 0;
    return seed;
};
/** @param {ArrayBufferView} view */
const words = view=>[...new Uint8Array(view.buffer, view.byteOffset, view.byteLength)];

const run = await createMemory({ memory: { hot: 4 << 20 } });

/** @param {(work: ImageBytes) => void} use */
const withWork = use=>{
    const work = new ImageBytes(run);
    try
    {
        use(work);
    }
    finally
    {
        work.release();
    }
};
/** Seeded floats with the edges among them. @param {Float32Array} plane */
const seeded = plane=>plane.forEach((_, i)=>{
    plane[i] = random() % 3 === 0 ? EDGES[random() % EDGES.length] : random() / 2 ** 31 - 0.5;
});

test('the module is built from its source', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.levels));
});

test('texels of every format are read and written as the JavaScript did, dithered and not', ()=>{
    assert.ok(FORMATS.length > 30);
    for (const format of FORMATS)
    {
        withWork(work=>{
            const { bytes } = /** @type {NonNullable<ReturnType<typeof texelForm>>} */ (
                texelForm(format));
            const count = 7 * 5 * 3;
            // One byte in: a file's texels begin anywhere.
            const source = work.allocate(count * bytes + 1).subarray(1);
            source.forEach((_, i)=>{ source[i] = [0, 255, 128, 127, random()][random() % 5]; });
            const [ours, theirs] = [planeOf(work, count * 4), new Float32Array(count * 4)];
            readTexels(work, format, source, ours);
            reference.readTexels(format, source, theirs);
            // JavaScript quiets a NaN it reads, and a copy's bits are the file's.
            format === CXV8U8 || assert.deepEqual([...ours], [...theirs], `from ${format}`);

            seeded(ours);
            for (const dither of [null, { width: 7, height: 5 }])
            {
                const out = work.allocate(count * bytes + 1).subarray(1);
                const wanted = new Uint8Array(count * bytes);
                writeTexels(work, format, ours, out, dither);
                reference.writeTexels(format, ours, wanted, dither);
                assert.deepEqual(words(out), words(wanted), `into ${format}`);
            }
        });
    }
});

test('channels are brought from every range into every other', ()=>{
    for (const [from, to] of [[21, 63], [63, 21], [67, 116], [67, 21], [116, 63], [62, 35]])
    {
        withWork(work=>{
            const ours = planeOf(work, 64);
            seeded(ours);
            const theirs = new Float32Array(ours);
            changeRange(work, ours, from, to);
            reference.changeRange(theirs, from, to);
            assert.deepEqual(words(ours), words(theirs), `${from} into ${to}`);
        });
    }
});

test('blocks are read, at every size their edge can cut', ()=>{
    for (const format of [FMT.DXT1, FMT.DXT3, FMT.DXT5])
    {
        for (const [width, height] of [[1, 1], [3, 5], [8, 4], [9, 7]])
        {
            withWork(work=>{
                const { rowBytes, rows } = layoutOf(format, width, height);
                const blocks = work.allocate(rowBytes * rows + 1).subarray(1);
                blocks.forEach((_, i)=>{ blocks[i] = random(); });
                const ours = planeOf(work, width * height * 4);
                const theirs = new Float32Array(ours.length);
                readBlocks(work, format, blocks, width, height, ours);
                reference.readBlocks(format, blocks, width, height, theirs);
                assert.deepEqual(words(ours), words(theirs), `${format}, ${width}x${height}`);
            });
        }
    }
});

test('a plane is made another size as the JavaScript makes it', ()=>{
    for (const filter of [FILTER.NONE, FILTER.POINT, FILTER.LINEAR,
        FILTER.TRIANGLE | FILTER.MIRROR_V, FILTER.BOX])
    {
        for (const to of [[4, 2, 2], [3, 7, 1], [16, 4, 5]])
        {
            withWork(work=>{
                const plane = planeOf(work, 8 * 4 * 4 * 4);
                plane.forEach((_, i)=>{ plane[i] = random() / 2 ** 32; });
                const [width, height, depth] = to;
                const [ours, theirs] = [alongOf(work), resizedAlong].map(along=>
                    resize(plane, 8, 4, 4, width, height, depth, filter, along));
                assert.deepEqual(words(ours), words(theirs), `${filter} to ${to}`);
            });
        }
    }
});
