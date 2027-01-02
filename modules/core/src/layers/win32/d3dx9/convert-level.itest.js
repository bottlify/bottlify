/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of `convert-level.js`: what the crate converts and halves is what the floats make of
 * it, for every pair of the formats it is given.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { ImageBytes } from '../../media/internal/encoded-image.js';
import { EIGHT_BIT, bytesOf, convertLevel, crateConverts, throughFloats } from './convert-level.js';
import { FMT, isCompressed } from './formats.js';
import { FILTER } from './resample.js';

const run = await createMemory({ memory: { hot: 16 << 20 } });

let seed = 7;
const random = ()=>{
    seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 >>> 0;
    return seed >>> 13 & 255;
};

/** Both ways at a level of random bytes, and the most a byte of them is apart. */
function apart(/** @type {any} */ from, /** @type {any} */ to, /** @type {number} */ filter){
    const work = new ImageBytes(run);
    try
    {
        const source = work.allocate(bytesOf(from)).map(random);
        const crate = convertLevel(work, source, from, to, { filter });
        const floats = throughFloats(work, source, from, to, { filter });
        assert.equal(crate.length, floats.length);
        return crate.reduce((most, value, i)=>Math.max(most, Math.abs(value - floats[i])), 0);
    }
    finally
    {
        work.release();
    }
}

test('the crate converts a level as the floats do, every format into every other', ()=>{
    assert.equal(EIGHT_BIT.size, 16);
    assert.ok(!crateConverts(FMT.R5G6B5, FMT.L8) && crateConverts(FMT.A8L8, FMT.L8));
    for (const from of EIGHT_BIT)
    {
        // A level into its own format is a copy, and keeps the bits that mean nothing too.
        for (const to of [...EIGHT_BIT].filter(format=>format !== from
            && crateConverts(from, format)))
        {
            const size = { width: 9, height: 6, depth: 3 };
            assert.equal(apart({ format: from, ...size }, { format: to, ...size }, FILTER.NONE),
                0, `format ${from} into ${to}`);
        }
    }
});

test('the crate halves a level as the box filter does', ()=>{
    for (const format of EIGHT_BIT)
    {
        // A block is fitted to texels a step apart, and may come out another.
        if (!isCompressed(format))
        {
            for (const [width, height] of [[16, 8], [8, 1], [1, 2]])
            {
                const to = { format: FMT.A8R8G8B8, width: Math.max(1, width >> 1),
                    height: Math.max(1, height >> 1) };
                assert.ok(apart({ format, width, height }, to, FILTER.BOX) <= 1,
                    `format ${format}, ${width}x${height}`);
            }
        }
    }
});
