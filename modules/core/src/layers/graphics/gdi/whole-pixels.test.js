/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { laidWhole, packedToInk } from './whole-pixels.js';

const FINE = 8;

/**
 * A box of ink in a picture eight times as large as `width` by `height`, laid whole.
 *
 * @param {number} width @param {number} height
 * @param {number[]} box  Its left, top, right and bottom, in eighths of a pixel.
 */
function laid(width, height, [left, top, right, bottom]){
    const picture = new Uint8ClampedArray(width * height * FINE * FINE * 4);
    for (let y = top; y < bottom; y++)
    {
        for (let x = left; x < right; x++)
        {
            picture[(y * width * FINE + x) * 4 + 3] = 255;
        }
    }
    const into = new Uint8Array(width * height + 1).fill(7);
    laidWhole(picture, FINE, width, height, into, 1);
    assert.equal(into[0], 7, 'only its own room is written');
    return [...into.subarray(1)];
}

test('a stem and a bar across two pixels are laid on one', ()=>{
    // One pixel by one, begun half a pixel in both ways: a cut would leave none of it.
    assert.deepEqual(laid(3, 3, [12, 12, 20, 20]).filter(Boolean), [255]);
    assert.deepEqual(laid(3, 3, [11, 8, 19, 16]), [0, 0, 0, 0, 255, 0, 0, 0, 0]);
});

test('a glyph with no better place stays where it is', ()=>{
    assert.deepEqual(laid(3, 3, [8, 8, 16, 16]), [0, 0, 0, 0, 255, 0, 0, 0, 0]);
    // Half a pixel wide it is half covered wherever it lies in the pixel: its own place is first.
    assert.deepEqual(laid(3, 3, [10, 8, 14, 16]), [0, 0, 0, 0, 128, 0, 0, 0, 0]);
});

test('coverage is packed to its ink, and none is an empty box', ()=>{
    const bytes = Uint8Array.of(9, 0, 0, 0, 0, 0, 1, 2, 0, 0, 3, 0);
    assert.deepEqual(packedToInk(bytes, 1, 4, 2), { left: 1, top: 1, width: 2, height: 1 });
    assert.deepEqual([...bytes.subarray(0, 3)], [9, 1, 2]);
    assert.deepEqual(packedToInk(new Uint8Array(8), 0, 4, 2),
        { left: 0, top: 0, width: 0, height: 0 });
});
