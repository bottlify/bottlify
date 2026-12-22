/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readPngPixels } from '../../modules/core/src/layers/media/internal/png.js';
import { toPng } from './png.mjs';

/** Two pixels a row, two rows, each byte its own number, some alpha zero. */
const PIXELS = Uint8Array.of(1, 2, 3, 0, 4, 5, 6, 255, 7, 8, 9, 128, 10, 11, 12, 0);

/** @param {Uint8Array} png @returns {number[]} the picture's bytes, RGBA */
const read = png=>{
    const picture = readPngPixels(png);
    assert.deepEqual([picture.width, picture.height], [2, 2]);
    return [...picture.pixels];
};

test('a frame is opaque whatever alpha the program left in it', ()=>{
    assert.deepEqual(read(toPng(2, 2, PIXELS, { order: 'rgba', alpha: false })),
        [1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255, 10, 11, 12, 255]);
});

test('a texture keeps its alpha, and its blue and red change places', ()=>{
    assert.deepEqual(read(toPng(2, 2, PIXELS, { order: 'bgra', alpha: true })),
        [3, 2, 1, 0, 6, 5, 4, 255, 9, 8, 7, 128, 12, 11, 10, 0]);
});

test('rows a pitch apart are read at that pitch', ()=>{
    const padded = Uint8Array.of(...PIXELS.subarray(0, 8), 99, 99, 99, 99, ...PIXELS.subarray(8));
    assert.deepEqual(toPng(2, 2, padded, { order: 'rgba', alpha: true, pitch: 12 }),
        toPng(2, 2, PIXELS, { order: 'rgba', alpha: true }));
});
