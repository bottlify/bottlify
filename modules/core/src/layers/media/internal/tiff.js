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

const TAG = Object.freeze({ KIND: 254, WIDTH: 256, HEIGHT: 257, BITS: 258, COMPRESSION: 259,
    PHOTOMETRIC: 262, STRIP_OFFSETS: 273, SAMPLES: 277, ROWS_PER_STRIP: 278, STRIP_BYTES: 279,
    X_RESOLUTION: 282, Y_RESOLUTION: 283, PLANAR: 284, RESOLUTION_UNIT: 296,
    PREDICTOR: 317, COLOUR_MAP: 320, TILE_WIDTH: 322, EXTRA_SAMPLES: 338 });

/** Bytes a value of each TIFF field type takes. */
const TYPE_BYTES = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8];
/** The type of two numbers, one over the other. */
const FRACTION = 5;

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
 * An image of a file as its tags say it: `depth` is a sample's bits, those of 32 floating;
 * `photometric` 0 and 1 grey, 2 red, green and blue, 3 a palette, its `map` in sixteen bits, and
 * 5 inks; `associated`, whether alpha is in the colours already.
 *
 * @typedef {{ width: number, height: number, samples: number, depth: number, photometric: number,
 *     alpha: boolean, associated: boolean, map: number[] | null, dpi: [number, number],
 *     little: boolean, stored: Stored }} TiffImage
 */
/** And how its rows lie in the file: each strip has `perStrip` of them.
 * @typedef {{ compression: number, separate: boolean, differenced: boolean, perStrip: number,
 *     offsets: number[], sizes: number[] }} Stored */

/**
 * The images of a file, in their order and without the smaller copies of them. Where one after the
 * first cannot be read, those before it, and why: a page of another kind is no reason to refuse
 * the picture.
 *
 * @param {Uint8Array} bytes @param {boolean} [firstOnly]
 * @returns {{ images: TiffImage[], unread: string | null }}
 */
export function tiffImages(bytes, firstOnly = false){
    if (!isTiff(bytes))
    {
        throw new TiffError('not a TIFF file');
    }
    const little = bytes[0] === 0x49;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    /** @type {TiffImage[]} */
    const images = [];
    const seen = new Set();
    let at = at32(view, 4, little);
    for (let more = true; more;)
    {
        seen.add(at);
        try
        {
            const { tags, next } = directoryAt(bytes, view, at, little);
            const copy = (tags.get(TAG.KIND)?.[0] ?? 0) & 1;
            copy || images.push(imageOf(tags, little));
            at = next;
        }
        catch (e){
            if (images.length === 0 || !(e instanceof TiffError))
            {
                throw e;
            }
            return { images, unread: e.message };
        }
        more = !(firstOnly && images.length > 0) && at !== 0 && at < bytes.length && !seen.has(at);
    }
    if (images.length === 0)
    {
        throw new TiffError('a TIFF file of smaller copies alone');
    }
    return { images, unread: null };
}

/** @param {DataView} view @param {number} at @param {number} n */
function need(view, at, n){
    if (at < 0 || at + n > view.byteLength)
    {
        throw new TiffError('a TIFF file cut short');
    }
}

/** @param {DataView} view @param {number} at @param {boolean} little */
function at16(view, at, little){
    need(view, at, 2);
    return view.getUint16(at, little);
}

/** @param {DataView} view @param {number} at @param {boolean} little */
function at32(view, at, little){
    need(view, at, 4);
    return view.getUint32(at, little);
}

/**
 * An image's tags by their number, and where the next image's are, or 0.
 *
 * @param {Uint8Array} bytes @param {DataView} view @param {number} at @param {boolean} little
 */
function directoryAt(bytes, view, at, little){
    /** @type {Map<number, number[]>} */
    const tags = new Map();
    const count = at16(view, at, little);
    for (let i = 0; i < count; i++)
    {
        const entry = at + 2 + i * 12;
        const [tag, type, n] = [at16(view, entry, little), at16(view, entry + 2, little),
            at32(view, entry + 4, little)];
        const size = TYPE_BYTES[type] ?? 0;
        if (size === 0 || n === 0)
        {
            continue;
        }
        const from = size * n <= 4 ? entry + 8 : at32(view, entry + 8, little);
        need(view, from, size * n);
        tags.set(tag, Array.from({ length: n }, (_, k)=>(size === 1 ? bytes[from + k]
            : size === 2 ? view.getUint16(from + k * 2, little)
                : type === FRACTION ? view.getUint32(from + k * 8, little)
                    / view.getUint32(from + k * 8 + 4, little)
                    : view.getUint32(from + k * size, little))));
    }
    const link = at + 2 + count * 12;
    return { tags, next: link + 4 <= bytes.length ? view.getUint32(link, little) : 0 };
}

/** The samples of a pixel's colours by photometric interpretation, where not one.
 * @type {Record<number, number>} */
const COLOURS = { 2: 3, 5: 4 };

/** What the tags say, refused where no reader here knows it.
 * @param {Map<number, number[]>} tags @param {boolean} little @returns {TiffImage} */
function imageOf(tags, little){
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
    const separate = one(TAG.PLANAR, 1) !== 1 && samples > 1;
    const differenced = one(TAG.PREDICTOR, 1) === 2;
    const map = tags.get(TAG.COLOUR_MAP) ?? null;
    const colours = COLOURS[photometric] ?? 1;
    const refused = [
        [tags.has(TAG.TILE_WIDTH), 'in tiles'],
        [![1, 2, 4, 8, 16, 32].includes(depth) || separate && depth < 8,
            `of ${depth} bits a sample`],
        [![0, 1, 2, 3, 5].includes(photometric), `of photometric interpretation ${photometric}`],
        [samples < colours, `of ${samples} samples for its colours`],
        [![1, 5, 32773].includes(compression), `of compression ${compression}`],
        [differenced && depth !== 8, `differenced at ${depth} bits a sample`],
        [photometric === 3 && (map?.length ?? 0) < 3 * 2 ** depth,
            'of a palette without its colour map'],
    ].find(([so])=>so)?.[1];
    if (refused)
    {
        throw new TiffError(`a TIFF image ${refused}`);
    }
    const [x, y] = [one(TAG.X_RESOLUTION, 0), one(TAG.Y_RESOLUTION, 0)];
    const unit = one(TAG.RESOLUTION_UNIT, 2) === 3 ? 2.54 : 1;
    const extra = tags.get(TAG.EXTRA_SAMPLES)?.[0];
    return { width, height, samples, depth, photometric, map, little,
        alpha: samples > colours && extra !== 0,
        associated: extra === 1,
        dpi: [x, y].every(value=>value > 0 && Number.isFinite(value)) ? [x * unit, y * unit]
            : [96, 96],
        stored: { compression, separate, differenced,
            perStrip: Math.min(height, one(TAG.ROWS_PER_STRIP, height) || height),
            offsets: tags.get(TAG.STRIP_OFFSETS) ?? [], sizes: tags.get(TAG.STRIP_BYTES) ?? [] } };
}

/** Bytes of a row of an image's samples. @param {TiffImage} image */
export const tiffRow = ({ width, samples, depth })=>Math.ceil(width * samples * depth / 8);

/**
 * An image's samples as they are, pixel by pixel, each row from a whole byte and those of more
 * than eight bits low byte first. What a missing or a short strip has not is zero.
 *
 * @param {Uint8Array} bytes @param {TiffImage} image @param {Uint8Array} out  a row's for each
 */
export function tiffSamples(bytes, image, out){
    const { height, samples, depth, little } = image;
    const { compression, separate, differenced, perStrip, offsets, sizes } = image.stored;
    const row = tiffRow(image);
    const size = depth / 8;
    const planes = separate ? samples : 1;
    const planeRow = row / planes;
    // At most one new entry per output byte and 12 bits per code. A new strip resets the next
    // code before consulting any slot used before.
    const ranges = compression === 5
        ? new Uint32Array(2 * Math.min(planeRow * perStrip, 4096 - 258)) : null;
    const perPlane = Math.ceil(height / perStrip);
    out.fill(0);
    offsets.slice(0, perPlane * planes).forEach((offset, strip)=>{
        const first = strip % perPlane * perStrip;
        const length = planeRow * Math.min(perStrip, height - first);
        // Rows not packed are as long as they are, whatever the file says.
        const stored = compression === 1 ? length : sizes[strip] ?? bytes.length - offset;
        if (offset > bytes.length)
        {
            throw new TiffError('a TIFF file cut short');
        }
        const data = bytes.subarray(offset, offset + stored);
        const to = separate ? new Uint8Array(length)
            : out.subarray(first * row, first * row + length);
        if (ranges)
        {
            unpackLzw(data, to, ranges);
        }
        else if (compression === 32773)
        {
            unpackBits(data, to);
        }
        else
        {
            to.set(data.subarray(0, length));
        }
        if (differenced)
        {
            addUp(to, planeRow, separate ? 1 : samples);
        }
        if (separate)
        {
            const plane = Math.floor(strip / perPlane);
            for (let at = 0; at < length; at++)
            {
                out[first * row + (Math.floor(at / size) * samples + plane) * size + at % size] =
                    to[at];
            }
        }
    });
    if (!little && size > 1)
    {
        for (let at = 0; at < out.length; at += size)
        {
            out.subarray(at, at + size).reverse();
        }
    }
}

/** Bytes said as how each differs from the pixel's before it.
 * @param {Uint8Array} rows @param {number} row @param {number} step */
function addUp(rows, row, step){
    for (let start = 0; start < rows.length; start += row)
    {
        for (let at = start + step; at < start + row; at++)
        {
            rows[at] += rows[at - step];
        }
    }
}

/**
 * The first image of a TIFF file as red, green, blue and alpha, eight bits each.
 *
 * @param {Uint8Array} bytes
 * @param {import('./encoded-image.js').PixelTarget} [target]
 * @returns {DecodedTiff}
 */
export const decodeTiff = (bytes, target)=>tiffTexels(bytes, tiffImages(bytes, true).images[0],
    target);

/**
 * Any image of one so.
 *
 * @param {Uint8Array} bytes @param {TiffImage} image
 * @param {import('./encoded-image.js').PixelTarget} [target]
 * @returns {DecodedTiff}
 */
export function tiffTexels(bytes, image, target){
    const { width, height, samples, depth, photometric, alpha, map } = image;
    if (photometric === 5 || depth === 32)
    {
        throw new TiffError(photometric === 5 ? 'a TIFF image of inks'
            : 'a TIFF image of floating samples');
    }
    const row = tiffRow(image);
    const plane = new PixelPlane(target);
    const pixels = plane.input(row * height, width * height * 4);
    tiffSamples(bytes, image, pixels);
    const most = 2 ** depth - 1;
    /** Sample `s` of texel (x, y) as it is. @param {number} x @param {number} y
     * @param {number} s */
    const raw = (x, y, s)=>{
        const bit = (x * samples + s) * depth;
        const at = y * row + (bit >> 3);
        return depth === 16 ? pixels[at] | pixels[at + 1] << 8
            : pixels[at] >> (8 - depth - (bit & 7)) & most;
    };
    /** And of eight bits. @param {number} x @param {number} y @param {number} s */
    const sample = (x, y, s)=>(depth === 16 ? raw(x, y, s) >> 8
        : depth === 8 ? raw(x, y, s) : Math.round(raw(x, y, s) * 255 / most));
    const rgba = plane.pixels;
    for (let y = 0; y < height; y++)
    {
        for (let x = 0; x < width; x++)
        {
            const to = (y * width + x) * 4;
            if (photometric === 2)
            {
                const [r, g, b] = [sample(x, y, 0), sample(x, y, 1), sample(x, y, 2)];
                const a = alpha ? sample(x, y, 3) : 255;
                rgba[to] = r;
                rgba[to + 1] = g;
                rgba[to + 2] = b;
                rgba[to + 3] = a;
            }
            else if (photometric === 3)
            {
                const i = raw(x, y, 0);
                const entries = /** @type {number[]} */ (map);
                rgba[to] = entries[i] >> 8;
                rgba[to + 1] = entries[most + 1 + i] >> 8;
                rgba[to + 2] = entries[(most + 1) * 2 + i] >> 8;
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
