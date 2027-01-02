/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The TIFF files this build writes: low byte first, each image in one strip, its tags before its
 * data. An image says where the next one's tags are, which is not known until there is one.
 */

import { lzwData, WAY } from './lzw.js';
import { measured } from './strips.js';

/** @typedef {import('./encode.js').Encodable} Encodable */
/** @typedef {import('./encode.js').Encoding} Encoding */
/** @typedef {[tag: number, type: number, values: number[]]} Entry */

/** How the rows may be written: as they are, or by LZW. */
export const COMPRESSION = Object.freeze({ none: 1, lzw: 5 });
const [SHORT, LONG, FRACTION] = [3, 4, 5];
/** Bytes a value of each takes. */
const BYTES = { [SHORT]: 2, [LONG]: 4, [FRACTION]: 8 };
const HEAD = 8;
const INCH = 2;
/** Dots are said in so many parts. */
const PARTS = 1000;

/** What the samples of a picture are to TIFF: how its colours are said, how many samples and of
 * how many bits, and how a pixel's lie in the row. @param {Encodable} image */
function samplesOf({ bpp, grey, alpha, associated, inks, order }){
    if (bpp <= 8 || grey)
    {
        return { photometric: grey ? 1 : 3, depths: [bpp], order: undefined, extra: [] };
    }
    const samples = alpha || inks ? 4 : 3;
    return { photometric: inks ? 5 : 2, depths: new Array(samples).fill(bpp / samples),
        order: order ?? (alpha ? [2, 1, 0, 3] : [2, 1, 0]),
        extra: alpha ? [associated ? 1 : 2] : [] };
}

/** A palette as TIFF has it: all the reds, the greens and the blues, in sixteen bits.
 * @param {readonly number[]} palette @param {number} bpp */
const mapOf = (palette, bpp)=>[16, 8, 0].flatMap(shift=>
    Array.from({ length: 1 << bpp }, (_, i)=>((palette[i] ?? 0) >> shift & 255) * 257));

/**
 * An image as a part of a file, and where in the file it says the next one is.
 *
 * @param {Encodable} image @param {import('./strips.js').Run | undefined} run
 * @param {{ at: number, compression?: number }} part  where in the file it begins, 0 for the first
 * @returns {Encoding & { link: number }}
 */
export function tiffPart(image, run, { at, compression = COMPRESSION.lzw }){
    const { width, height, bpp, palette, dpi } = image;
    const { photometric, depths, order, extra } = samplesOf(image);
    // Beside one another, the same bytes of two pixels are near where they are of eight bits.
    const differs = compression === COMPRESSION.lzw && depths[0] === 8 && photometric !== 3;
    const data = measured([], lzwData(image, run, { length: Math.ceil(width * bpp / 8), order,
        way: compression === COMPRESSION.lzw ? WAY.tiff : WAY.none, differs }), []);
    const dots = dpi && dpi.every(value=>value > 0) ? dpi : [96, 96];
    const [across, up] = dots.map(value=>[Math.round(value * PARTS), PARTS]);
    const entries = /** @type {Entry[]} */ ([
        [256, LONG, [width]], [257, LONG, [height]], [258, SHORT, depths],
        [259, SHORT, [compression]], [262, SHORT, [photometric]], [273, LONG, [0]],
        [277, SHORT, [depths.length]], [278, LONG, [height]], [279, LONG, [data.size]],
        [282, FRACTION, across], [283, FRACTION, up], [284, SHORT, [1]], [296, SHORT, [INCH]],
        ...differs ? [[317, SHORT, [2]]] : [],
        ...photometric === 3 ? [[320, SHORT, mapOf(palette, bpp)]] : [],
        ...extra.length > 0 ? [[338, SHORT, extra]] : []]);
    const tags = at === 0 ? HEAD : at;
    const link = tags + 2 + entries.length * 12;
    const size = (/** @type {Entry} */ [, type, values])=>
        values.length / (type === FRACTION ? 2 : 1) * BYTES[type];
    const beside = entries.map(size).map(bytes=>(bytes > 4 ? bytes : 0));
    const start = link + 4 + beside.reduce((sum, bytes)=>sum + bytes, 0);
    entries[5][2] = [start];

    const head = new Uint8Array(start - at);
    const view = new DataView(head.buffer);
    if (at === 0)
    {
        head.set([0x49, 0x49, 42, 0, HEAD]);
    }
    view.setUint16(tags - at, entries.length, true);
    let free = link + 4 - at;
    entries.forEach(([tag, type, values], i)=>{
        const entry = tags - at + 2 + i * 12;
        view.setUint16(entry, tag, true);
        view.setUint16(entry + 2, type, true);
        view.setUint32(entry + 4, values.length / (type === FRACTION ? 2 : 1), true);
        const to = beside[i] ? free : entry + 8;
        beside[i] && view.setUint32(entry + 8, at + free, true);
        values.forEach((value, n)=>(type === SHORT ? view.setUint16(to + n * 2, value, true)
            : view.setUint32(to + n * 4, value, true)));
        free += beside[i];
    });
    // The next image's tags begin at an even place.
    const whole = { size: head.length + data.size, write: (/** @type {import('./encode.js').Put} */
        put)=>{
        put(head.length, out=>out.set(head));
        data.write(put);
    } };
    return { ...(whole.size & 1 ? { size: whole.size + 1, write: put=>{
        whole.write(put);
        put(1, out=>out.fill(0));
    } } : whole), link };
}

/** A file of one image. @param {Encodable} image @param {import('./strips.js').Run | undefined} run
 * @param {number} [compression] @returns {Encoding} */
export const tiffFile = (image, run, compression)=>tiffPart(image, run, { at: 0, compression });
