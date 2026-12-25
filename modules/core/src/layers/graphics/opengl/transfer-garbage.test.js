/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settledBytes } from './allocation.fixture.js';
import { GL } from './constants.js';
import { SIZED_FORMATS, TEX } from './formats.js';
import { decodeStorage, encodeClient, encodeStorage, unpackToStorage } from './texture-transfer.js';

const SIDE = 64;
const TEXELS = SIDE * SIDE;
const STATE = { alignment: 1, rowLength: 0, skipRows: 0, skipPixels: 0, imageHeight: 0,
    skipImages: 0, swapBytes: false };
const BYTES = Uint8Array.from({ length: TEXELS * 16 }, (_, i)=>i * 7);
const INTO = new Uint8Array(TEXELS * 16);
const VALUES = Float64Array.from({ length: TEXELS * 4 }, (_, i)=>i % 9 / 8);

/** @param {number} internal */
const sized = internal=>/** @type {import('./formats.js').SizedFormat} */ (
    SIZED_FORMATS.get(internal));

/**
 * Each road pixels take a texel at a time, the image it answers with counted in `answer`: what
 * is made beside it is of the image, never of the texel.
 *
 * @type {[string, number, () => unknown][]}
 */
const ROADS = [
    ['a packed client image into RGBA8', TEXELS * 4,
        ()=>unpackToStorage(BYTES, SIDE, SIDE, 1, GL.RGB, GL.UNSIGNED_SHORT_5_6_5, STATE,
            sized(GL.RGBA8))],
    ['a shared exponent read', TEXELS * 32,
        ()=>decodeStorage(BYTES.subarray(0, TEXELS * 4), sized(TEX.RGB9_E5))],
    ['a shared exponent written', 0,
        ()=>encodeStorage(VALUES, sized(TEX.RGB9_E5), INTO)],
    ['RGB10_A2 written', 0,
        ()=>encodeStorage(VALUES, sized(GL.RGB10_A2), INTO)],
    ['RGBA8 written', 0,
        ()=>encodeStorage(VALUES, sized(GL.RGBA8), INTO)],
    ['a client image of a packed type', TEXELS * 2,
        ()=>encodeClient(VALUES, SIDE, SIDE, 1, GL.RGB, GL.UNSIGNED_SHORT_5_6_5, STATE)],
];

for (const [name, answer, road] of ROADS)
{
    test(`${name}: nothing is made for a texel`, async()=>{
        assert.ok(road(), 'the road is taken');
        for (let i = 0; i < 30; i++)
        {
            road();
        }
        const enough = answer + TEXELS * 2;
        const made = await settledBytes(road, enough);
        assert.ok(made <= enough,
            `${made} bytes for ${TEXELS} texels, its answer ${answer}`);
    });
}
