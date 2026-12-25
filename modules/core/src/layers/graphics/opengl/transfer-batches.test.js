/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A level's texels taken through four doubles each go a batch at a time: whole, a level of
 * 2048 x 2048 asked for 134 MB. Held against the same conversion of the level whole, over every
 * format a level is kept in, at a size no whole number of batches.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { SIZED_FORMATS, TEX } from './formats.js';
import { blankStorage, rgbaOf, storageBytes } from './texture-levels.js';
import {
    convertStorage, decodeStorage, encodeClient, encodeStorage, packFromStorage,
} from './texture-transfer.js';

const [WIDTH, HEIGHT, DEPTH] = [59, 43, 2];
const TEXELS = WIDTH * HEIGHT * DEPTH;
const FORMATS = [...SIZED_FORMATS.values()].filter(sized=>!sized.compressed);
const RGBA8 = /** @type {import('./formats.js').SizedFormat} */ (SIZED_FORMATS.get(GL.RGBA8));
const STATE = { alignment: 4, rowLength: WIDTH + 3, skipRows: 1, skipPixels: 2, swapBytes: false };

let seed = 5;
/** @param {number} length */
const noise = length=>Uint8Array.from({ length }, ()=>{
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed >>> 24;
});

/** The most doubles one array held while `work` ran. @param {() => void} work */
function mostDoubles(work){
    const Plain = Float64Array;
    let most = 0;
    globalThis.Float64Array = new Proxy(Plain, {
        /** @returns {object} */
        construct(target, args){
            const made = Reflect.construct(target, args);
            most = Math.max(most, made.length);
            return made;
        },
    });
    try
    {
        work();
    }
    finally
    {
        globalThis.Float64Array = Plain;
    }
    return most;
}

test('every format is converted, read and made blank by batches as it is whole', ()=>{
    assert.ok(FORMATS.length > 40);
    for (const sized of FORMATS)
    {
        const bytes = noise(storageBytes(sized, WIDTH, HEIGHT, DEPTH));
        const values = decodeStorage(bytes, sized);
        const texel = bytes.length / TEXELS;
        /** @type {[string, () => Uint8Array | null, () => Uint8Array | null][]} */
        const cases = [
            ['to RGBA8', ()=>convertStorage(bytes, sized, RGBA8),
                ()=>encodeStorage(values, RGBA8)],
            ['from RGBA8', ()=>convertStorage(bytes.subarray(0, 4 * (bytes.length >> 2)), RGBA8,
                sized), ()=>encodeStorage(decodeStorage(bytes, RGBA8), sized)],
            // A few texels at a time are under a batch.
            ['as RGBA', ()=>rgbaOf(bytes, sized, WIDTH, HEIGHT, DEPTH),
                ()=>Uint8Array.from(Array.from({ length: HEIGHT * DEPTH }, (_, row)=>[
                    .../** @type {Uint8Array} */ (rgbaOf(bytes.subarray(row * WIDTH * texel,
                        (row + 1) * WIDTH * texel), sized, WIDTH, 1, 1))]).flat())],
            ['blank', ()=>blankStorage(sized, WIDTH, HEIGHT, DEPTH),
                ()=>encodeStorage(Float64Array.from({ length: TEXELS * 4 },
                    (_, at)=>(at % 4 === 3 && sized.base === GL.RGB ? 1 : 0)), sized)],
            ...[[GL.RGBA, GL.UNSIGNED_BYTE], [GL.BGRA, GL.FLOAT],
                [GL.RGB, GL.UNSIGNED_SHORT_5_6_5], [TEX.RGBA_INTEGER, GL.UNSIGNED_INT],
                [GL.DEPTH_COMPONENT, GL.FLOAT]].map(([format, type])=>
                /** @type {[string, () => Uint8Array | null, () => Uint8Array | null]} */ ([
                    `client ${format} ${type}`,
                    ()=>packFromStorage(bytes, WIDTH, HEIGHT, DEPTH, format, type, STATE, sized),
                    ()=>encodeClient(values, WIDTH, HEIGHT, DEPTH, format, type, STATE)])),
        ];
        for (const [what, batched, whole] of cases)
        {
            const expected = whole();
            /** @type {Uint8Array | null} */
            let made = null;
            const most = mostDoubles(()=>{
                made = batched();
            });
            assert.ok(expected && expected.length > 0);
            assert.deepEqual(made, expected, `${sized.name} ${what}`);
            assert.ok(most <= 4096, `${sized.name} ${what}: ${most} doubles in one array`);
        }
    }
});
