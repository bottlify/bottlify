/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Texels held in pairs that share two of their channels, as floats.
 */

import { FMT } from './formats.js';

/** Where a pair of each format keeps its channels: the two of its own, then the two it shares.
 * @type {Map<number, number[]>} */
const PAIRS = new Map([[FMT.UYVY, [1, 3, 0, 2]], [FMT.YUY2, [0, 2, 1, 3]],
    [FMT.R8G8_B8G8, [1, 3, 0, 2]], [FMT.G8R8_G8B8, [0, 2, 1, 3]]]);

/**
 * @param {number} format @param {Uint8Array} bytes @param {number} width @param {number} height
 * @param {Float32Array} out  rgba
 */
export function readPairs(format, bytes, width, height, out){
    const [even, odd, first, second] = /** @type {number[]} */ (PAIRS.get(format));
    const isVideo = format === FMT.UYVY || format === FMT.YUY2;
    const row = Math.ceil(width / 2) * 4;
    for (let y = 0; y < height; y++)
    {
        for (let x = 0; x < width; x++)
        {
            const at = y * row + (x >> 1) * 4;
            const own = bytes[at + (x & 1 ? odd : even)];
            const [u, v] = [bytes[at + first], bytes[at + second]];
            const to = (y * width + x) * 4;
            out[to + 3] = 1;
            if (isVideo)
            {
                // BT.601, the luminance from 16 to 235.
                const light = 1.164 * (own - 16);
                out[to] = (light + 1.596 * (v - 128)) / 255;
                out[to + 1] = (light - 0.813 * (v - 128) - 0.391 * (u - 128)) / 255;
                out[to + 2] = (light + 2.018 * (u - 128)) / 255;
            }
            else
            {
                out[to] = u / 255;
                out[to + 1] = own / 255;
                out[to + 2] = v / 255;
            }
        }
    }
}
