/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { texelReader } from './texel-floats.js';

/** @param {number} format @param {number[]} bytes */
const read = (format, bytes)=>texelReader(format)?.read(new DataView(
    Uint8Array.from(bytes).buffer), 0) ?? [];

test('a texel\'s channels are read from their own bits, whole', ()=>{
    for (const [format, bytes, expected] of /** @type {[number, number[], number[]][]} */ ([
        [21, [0, 51, 255, 102], [1, 0.2, 0, 0.4]], [32, [0, 51, 255, 102], [0, 0.2, 1, 0.4]],
        [20, [0, 51, 255], [1, 0.2, 0, 1]], [23, [0x1f, 0xf8], [1, 0, 1, 1]],
        [25, [0xe0, 0x03], [0, 1, 0, 0]], [27, [0b01110011], [3 / 7, 4 / 7, 1, 1]],
        [35, [0xff, 0x03, 0, 0xc0], [0, 0, 1, 1]], [31, [0xff, 0x03, 0, 0x40], [1, 0, 0, 1 / 3]],
        [36, [0xff, 0xff, 0, 0, 0x33, 0x33, 0, 0], [1, 0, 0.2, 0]],
        [51, [51, 255], [0.2, 0.2, 0.2, 1]], [28, [51], [0, 0, 0, 0.2]],
        [63, [127, 128, 0, 129], [1, -1, 0, -1]],
        // A half with an exponent of 31 is a number to D3DX.
        [113, [0, 0x3c, 0, 0xc0, 0, 0x7c, 1, 0], [1, -2, 65536, 2 ** -24]],
        [115, [0, 0, 0, 0x3f, 0, 0, 0x80, 0xbf], [0.5, -1, 0, 1]],
    ]))
    {
        read(format, bytes).forEach((x, i)=>assert.ok(Math.abs(x - expected[i]) < 1e-12,
            `format ${format}, channel ${i}: ${x}`));
    }
    assert.equal(texelReader(0x31545844), null, 'a block is no texel');
});
