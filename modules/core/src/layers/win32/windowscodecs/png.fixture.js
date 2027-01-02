/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A PNG read apart for a test, by nothing of the engine's. */

import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';

/** A file's chunks by their names, each held to its checksum. @param {Uint8Array} png */
export function pngParts(png){
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    /** @type {Record<string, Uint8Array>} */
    const parts = {};
    let at = 8;
    while (at < png.length)
    {
        const end = at + 8 + view.getUint32(at);
        const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
        assert.equal(view.getUint32(end), crc32(png.subarray(at + 4, end)), type);
        // A picture's data may be in several, one after another.
        parts[type] = Buffer.concat([parts[type] ?? Buffer.alloc(0), png.subarray(at + 8, end)]);
        at = end + 4;
    }
    assert.equal(at, png.length);
    return parts;
}

/**
 * The rows without their filters (the PNG specification, 9.2), one after another.
 *
 * @param {Uint8Array} data  inflated @param {number} length  a row's bytes
 * @param {number} step  a whole pixel's, or 1
 */
export function unfiltered(data, length, step){
    const height = data.length / (length + 1);
    assert.ok(Number.isInteger(height), `${data.length} bytes are no rows of ${length}`);
    const out = Buffer.alloc(length * height);
    for (let y = 0; y < height; y++)
    {
        const filter = data[y * (length + 1)];
        assert.ok(filter <= 4, `filter ${filter}`);
        for (let x = 0; x < length; x++)
        {
            const at = y * length + x;
            const a = x >= step ? out[at - step] : 0;
            const b = y > 0 ? out[at - length] : 0;
            const c = x >= step && y > 0 ? out[at - length - step] : 0;
            const [pa, pb, pc] = [Math.abs(b - c), Math.abs(a - c), Math.abs(a + b - 2 * c)];
            const near = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
            out[at] = data[y * (length + 1) + 1 + x] + [0, a, b, a + b >> 1, near][filter];
        }
    }
    return out;
}
