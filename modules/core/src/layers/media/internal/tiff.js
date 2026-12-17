/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A TIFF decoder for the baseline a texture is saved in: the first image of
 * the file, in strips, chunky (one plane), bilevel, grey, palette or RGB with
 * or without an extra alpha sample, 1, 2, 4, 8 or 16 bits a sample, stored
 * plain, PackBits or LZW, with or without horizontal differencing. Tiles,
 * planar storage, JPEG and deflate compression are refused, the refusal
 * naming which.
 */

import { PixelPlane } from './encoded-image.js';

/** A TIFF this decoder cannot read, with the reason. */
export class TiffError extends Error {}

/**
 * @typedef {Object} DecodedTiff
 * @property {number} width
 * @property {number} height
 * @property {Uint8Array} rgba  width * height texels, top-down
 */

/** @param {Uint8Array} bytes */
export const isTiff = bytes=>bytes.length >= 8 && ((bytes[0] === 0x49 && bytes[1] === 0x49
    && bytes[2] === 0x2a && bytes[3] === 0) || (bytes[0] === 0x4d && bytes[1] === 0x4d
    && bytes[2] === 0 && bytes[3] === 0x2a));

const TAG = Object.freeze({ WIDTH: 256, HEIGHT: 257, BITS: 258, COMPRESSION: 259,
    PHOTOMETRIC: 262, STRIP_OFFSETS: 273, SAMPLES: 277, ROWS_PER_STRIP: 278, STRIP_BYTES: 279,
    PLANAR: 284, PREDICTOR: 317, COLOUR_MAP: 320, TILE_WIDTH: 322, EXTRA_SAMPLES: 338 });

/** Bytes a value of each TIFF field type takes. */
const TYPE_BYTES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];

/**
 * A strip packed with PackBits.
 *
 * @param {Uint8Array} data @param {Uint8Array} out
 */
function unpackBits(data, out){
    const size = out.length;
    let to = 0;
    for (let at = 0; at < data.length && to < size;)
    {
        const n = (data[at++] << 24) >> 24;
        if (n >= 0)
        {
            const run = Math.min(n + 1, size - to, data.length - at);
            out.set(data.subarray(at, at + run), to);
            to += run;
            at += n + 1;
        }
        else if (n !== -128)
        {
            out.fill(data[at++], to, Math.min(size, to + 1 - n));
            to += 1 - n;
        }
    }
}

/**
 * A strip packed with TIFF's LZW: codes most significant bit first, the code
 * size growing a code early.
 *
 * The previous string and the first byte of this string are consecutive
 * in the decoded strip, so a dictionary entry needs only a range there.
 * @param {Uint8Array} data @param {Uint8Array} out @param {Uint32Array} ranges
 */
function unpackLzw(data, out, ranges){
    let next = 258;
    let previous = -1;
    let to = 0;
    let bits = 9;
    let bit = 0;
    while (to < out.length && bit + bits <= data.length * 8)
    {
        let code = 0;
        for (let i = 0; i < bits; i++, bit++)
        {
            code = code << 1 | (data[bit >> 3] >> (7 - (bit & 7)) & 1);
        }
        if (code === 256)
        {
            next = 258;
            bits = 9;
            previous = -1;
            continue;
        }
        if (code === 257)
        {
            break;
        }
        const start = to;
        if (code < 256)
        {
            out[to++] = code;
        }
        else if (code < next)
        {
            const slot = (code - 258) * 2;
            const from = ranges[slot];
            const length = Math.min(ranges[slot + 1], out.length - to);
            out.copyWithin(to, from, from + length);
            to += length;
        }
        else if (previous >= 0 && code === next)
        {
            // The one forward reference is the previous string plus its first byte.
            const length = Math.min(start - previous, out.length - to);
            out.copyWithin(to, previous, previous + length);
            to += length;
            if (to < out.length)
            {
                out[to++] = out[previous];
            }
        }
        else
        {
            throw new TiffError(`a TIFF LZW code ${code} past the table's ${next}`);
        }
        if (previous >= 0 && next < 4096)
        {
            const slot = (next++ - 258) * 2;
            ranges[slot] = previous;
            ranges[slot + 1] = start - previous + 1;
            if (next + 1 >= 1 << bits && bits < 12)
            {
                bits++;
            }
        }
        previous = start;
    }
}

/**
 * The first image of a TIFF file.
 *
 * @param {Uint8Array} bytes
 * @param {import('./encoded-image.js').PixelTarget} [target]
 * @returns {DecodedTiff}
 */
export function decodeTiff(bytes, target){
    if (!isTiff(bytes))
    {
        throw new TiffError('not a TIFF file');
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const little = bytes[0] === 0x49;
    /** @param {number} at @param {number} n */
    const need = (at, n)=>{
        if (at < 0 || at + n > bytes.length)
        {
            throw new TiffError('a TIFF file cut short');
        }
    };
    /** @param {number} at */
    const field16 = at=>{
        need(at, 2);
        return view.getUint16(at, little);
    };
    /** @param {number} at */
    const field32 = at=>{
        need(at, 4);
        return view.getUint32(at, little);
    };
    const ifd = field32(4);
    /** @type {Map<number, number[]>} */
    const tags = new Map();
    const count = field16(ifd);
    for (let i = 0; i < count; i++)
    {
        const entry = ifd + 2 + i * 12;
        const [tag, type, n] = [field16(entry), field16(entry + 2), field32(entry + 4)];
        const size = TYPE_BYTES[type] ?? 0;
        if (size === 0 || n === 0)
        {
            continue;
        }
        const at = size * n <= 4 ? entry + 8 : field32(entry + 8);
        need(at, size * n);
        tags.set(tag, Array.from({ length: n }, (_, k)=>(size === 1 ? bytes[at + k]
            : size === 2 ? view.getUint16(at + k * 2, little) : view.getUint32(at + k * size,
                little))));
    }
    /** @param {number} tag @param {number} [fallback] */
    const one = (tag, fallback)=>{
        const value = tags.get(tag)?.[0] ?? fallback;
        if (value === undefined)
        {
            throw new TiffError(`a TIFF image without tag ${tag}`);
        }
        return value;
    };
    const width = one(TAG.WIDTH);
    const height = one(TAG.HEIGHT);
    const samples = one(TAG.SAMPLES, 1);
    const depth = one(TAG.BITS, 1);
    const compression = one(TAG.COMPRESSION, 1);
    const photometric = one(TAG.PHOTOMETRIC, samples >= 3 ? 2 : 1);
    if (tags.has(TAG.TILE_WIDTH))
    {
        throw new TiffError('a tiled TIFF image');
    }
    if (one(TAG.PLANAR, 1) !== 1 && samples > 1)
    {
        throw new TiffError('a TIFF image stored plane by plane');
    }
    if (![1, 2, 4, 8, 16].includes(depth))
    {
        throw new TiffError(`a TIFF image of ${depth} bits a sample`);
    }
    if (![0, 1, 2, 3].includes(photometric))
    {
        throw new TiffError(`a TIFF image of photometric interpretation ${photometric}`);
    }
    if (photometric === 2 ? samples < 3 : samples < 1)
    {
        throw new TiffError(`a TIFF image of ${samples} samples for its colours`);
    }
    if (![1, 5, 32773].includes(compression))
    {
        throw new TiffError(`a TIFF image of compression ${compression}`);
    }
    const rowBytes = Math.ceil(width * samples * depth / 8);
    const perStrip = Math.min(height, one(TAG.ROWS_PER_STRIP, height) || height);
    const offsets = tags.get(TAG.STRIP_OFFSETS) ?? [];
    const sizes = tags.get(TAG.STRIP_BYTES) ?? [];
    const plane = new PixelPlane(target);
    // Missing or short strips leave zero samples, even in reused storage.
    const pixels = plane.input(rowBytes * height, width * height * 4).fill(0);
    // At most one new entry per output byte and 12 bits per code. A new
    // strip resets the next code before consulting any previously used slot.
    const ranges = compression === 5
        ? new Uint32Array(2 * Math.min(rowBytes * perStrip, 4096 - 258)) : null;
    offsets.forEach((offset, strip)=>{
        const first = strip * perStrip;
        if (first >= height)
        {
            return;
        }
        const size = rowBytes * Math.min(perStrip, height - first);
        const stored = sizes[strip] ?? (compression === 1 ? size : bytes.length - offset);
        need(offset, Math.min(stored, bytes.length - offset));
        const data = bytes.subarray(offset, offset + stored);
        const start = first * rowBytes;
        const out = pixels.subarray(start, start + size);
        if (ranges)
        {
            unpackLzw(data, out, ranges);
        }
        else if (compression === 32773)
        {
            unpackBits(data, out);
        }
        else
        {
            out.set(data.subarray(0, size));
        }
    });
    if (one(TAG.PREDICTOR, 1) === 2)
    {
        if (depth !== 8)
        {
            throw new TiffError(`a TIFF image differenced at ${depth} bits a sample`);
        }
        for (let y = 0; y < height; y++)
        {
            for (let x = samples; x < width * samples; x++)
            {
                const at = y * rowBytes + x;
                pixels[at] = pixels[at] + pixels[at - samples] & 0xff;
            }
        }
    }
    /** Sample `s` of texel (x, y), scaled to 8 bits. @param {number} x @param {number} y @param {number} s */
    const sample = (x, y, s)=>{
        const index = x * samples + s;
        if (depth === 16)
        {
            return pixels[y * rowBytes + index * 2 + (little ? 1 : 0)];
        }
        if (depth === 8)
        {
            return pixels[y * rowBytes + index];
        }
        const bit = index * depth;
        const value = pixels[y * rowBytes + (bit >> 3)] >> (8 - depth - (bit & 7))
            & ((1 << depth) - 1);
        return Math.round(value * 255 / ((1 << depth) - 1));
    };
    /** A palette index (raw, not scaled). @param {number} x @param {number} y */
    const index = (x, y)=>{
        if (depth === 8 || depth === 16)
        {
            const at = y * rowBytes + x * samples * (depth >> 3);
            return depth === 8 ? pixels[at]
                : little ? pixels[at] | pixels[at + 1] << 8 : pixels[at] << 8 | pixels[at + 1];
        }
        const bit = x * samples * depth;
        return pixels[y * rowBytes + (bit >> 3)] >> (8 - depth - (bit & 7)) & ((1 << depth) - 1);
    };
    const map = tags.get(TAG.COLOUR_MAP);
    if (photometric === 3 && (!map || map.length < 3 << depth))
    {
        throw new TiffError('a palette TIFF image without its colour map');
    }
    const colours = 1 << depth;
    const alpha = (photometric === 2 ? samples > 3 : samples > 1)
        && (tags.get(TAG.EXTRA_SAMPLES)?.[0] ?? 2) !== 0;
    const rgba = plane.pixels;
    for (let y = 0; y < height; y++)
    {
        for (let x = 0; x < width; x++)
        {
            const to = (y * width + x) * 4;
            if (photometric === 2)
            {
                const r = sample(x, y, 0);
                const g = sample(x, y, 1);
                const b = sample(x, y, 2);
                const a = alpha ? sample(x, y, 3) : 255;
                rgba[to] = r;
                rgba[to + 1] = g;
                rgba[to + 2] = b;
                rgba[to + 3] = a;
            }
            else if (photometric === 3)
            {
                const i = Math.min(index(x, y), colours - 1);
                const entries = /** @type {number[]} */ (map);
                rgba[to] = entries[i] >> 8;
                rgba[to + 1] = entries[colours + i] >> 8;
                rgba[to + 2] = entries[colours * 2 + i] >> 8;
                rgba[to + 3] = 255;
            }
            else
            {
                const grey = photometric === 0 ? 255 - sample(x, y, 0) : sample(x, y, 0);
                const a = alpha ? sample(x, y, 1) : 255;
                rgba.fill(grey, to, to + 3);
                rgba[to + 3] = a;
            }
        }
    }
    return { width, height, rgba };
}
