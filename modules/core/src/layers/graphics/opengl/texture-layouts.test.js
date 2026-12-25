/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { GL } from './constants.js';
import { unpackImage } from './texture.js';

const TIGHT = { alignment: 4, rowLength: 0, skipRows: 0, skipPixels: 0 };
/** A window of a larger image, its rows of an odd length apart. */
const WINDOW = { alignment: 1, rowLength: 9, skipRows: 1, skipPixels: 2 };
const TYPES = [GL.UNSIGNED_BYTE, GL.BYTE, GL.UNSIGNED_SHORT, GL.SHORT, GL.UNSIGNED_INT, GL.INT,
    GL.FLOAT, GL.UNSIGNED_BYTE_3_3_2, GL.UNSIGNED_SHORT_5_6_5, GL.UNSIGNED_SHORT_5_6_5_REV,
    GL.UNSIGNED_SHORT_4_4_4_4, GL.UNSIGNED_SHORT_4_4_4_4_REV, GL.UNSIGNED_SHORT_5_5_5_1,
    GL.UNSIGNED_SHORT_1_5_5_5_REV, GL.UNSIGNED_INT_8_8_8_8, GL.UNSIGNED_INT_8_8_8_8_REV,
    GL.UNSIGNED_INT_10_10_10_2, GL.UNSIGNED_INT_2_10_10_10_REV];

/**
 * How many layouts of each format are read, and a digest of all their texels. Taken from the
 * code that expanded a texel through two lists, before it was written in place: a faster road
 * gives the same bytes.
 *
 * @type {Record<string, [number, string]>}
 */
const READ = {
    RGBA: [60, '55bbfba09c942093'],
    BGRA: [60, '28856b981caa96db'],
    RGB: [40, '03935e120feafe4a'],
    BGR: [40, '6228f1ab15d130c1'],
    LUMINANCE: [28, '503657cae607de7a'],
    LUMINANCE_ALPHA: [28, 'd3f7da0eadba7ec4'],
    INTENSITY: [28, 'c65c316f4a4d4c41'],
    ALPHA: [28, '6d411116351f911d'],
    RED: [28, 'ee8c55a9945c6ff2'],
    GREEN: [28, 'dfece5edfc6be340'],
    BLUE: [28, '940c640a6f0d1ff9'],
};

/** Bytes that look like any, the same each time; as floats, some of them far out of 0..1. */
function someBytes(){
    const bytes = new Uint8Array(4000);
    let seed = 1;
    for (let i = 0; i < bytes.length; i++)
    {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        bytes[i] = seed >>> 24;
    }
    // Each fourth float a fraction, as a program gives them.
    const view = new DataView(bytes.buffer);
    for (let at = 0; at < bytes.length; at += 16)
    {
        view.setFloat32(at, (at % 97) / 97, true);
    }
    return bytes;
}

for (const [format, expected] of Object.entries(READ))
{
    test(`${format}: every type, byte order and window reads as it always did`, ()=>{
        const digest = createHash('sha256');
        let layouts = 0;
        for (const type of TYPES)
        {
            for (const window of [TIGHT, WINDOW])
            {
                for (const swapBytes of [false, true])
                {
                    const texels = unpackImage(someBytes(), 7, 5,
                        /** @type {Record<string, number>} */ (GL)[format], type,
                        { ...window, swapBytes });
                    if (texels)
                    {
                        layouts++;
                        digest.update(texels);
                    }
                }
            }
        }
        assert.deepEqual([layouts, digest.digest('hex').slice(0, 16)], expected);
    });
}
