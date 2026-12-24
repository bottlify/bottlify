/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FINE, cut, folded, onWholePixels, rampChannel, rampPixel } from './text-look/variants.js';

test('the ramp thins dark text and thickens light text, and leaves the ends alone', ()=>{
    // Half covered, by the formula of Wine's dib.c aa_comp.
    assert.equal(rampChannel(255, 0, 128), 0xbd);
    assert.equal(rampChannel(0, 255, 128), 0xbd);
    assert.deepEqual([rampChannel(255, 0, 255), rampChannel(255, 0, 8), rampChannel(9, 9, 128)],
        [0, 255, 9]);
    assert.equal(rampPixel(0x0000ff, 0x00ff00, 128), 0x00bdbd);
});

test('a stem lying across two pixels is lost by a cut and kept on a whole one', ()=>{
    // One pixel wide, half on the second pixel and nearly half on the third.
    const [width, height] = [4, 3];
    const fine = new Uint8ClampedArray(width * FINE * height * FINE * 4);
    for (let row = FINE; row < 2 * FINE; row++)
    {
        for (let column = FINE + 4; column < 2 * FINE + 4; column++)
        {
            fine[(row * width * FINE + column) * 4 + 3] = column < FINE + 5 ? 200 : 255;
        }
    }
    const across = onWholePixels(fine, width, height, false);
    assert.equal(folded(fine, width, height, 0, 0).map(cut).filter(Boolean).length, 1);
    assert.deepEqual([...folded(fine, width, height, 0, 0)].map(cut).slice(4, 8), [0, 0, 255, 0]);
    assert.equal([...across].filter(alpha=>alpha > 240).length, 1);
    assert.equal([...across].filter(alpha=>alpha > 0).length, 1);
});
