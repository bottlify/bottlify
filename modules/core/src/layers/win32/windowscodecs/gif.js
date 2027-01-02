/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The GIF files this build writes (GIF89a): each image with colours of its own. */

import { lzwData, WAY } from './lzw.js';
import { measured } from './strips.js';

/** @typedef {import('./encode.js').Encodable} Encodable */
/** @typedef {import('./encode.js').Encoding} Encoding */

/** What ends a file. */
export const GIF_END = Uint8Array.of(0x3b);
const SIGNATURE = Uint8Array.of(0x47, 0x49, 0x46, 0x38, 0x39, 0x61);

/** Two bytes, the low one first. @param {number} value */
const lowFirst = value=>[value & 255, value >> 8 & 255];

/** A table of colours as large as `bits` say, those past the palette's black.
 * @param {readonly number[]} palette @param {number} bits */
const tableOf = (palette, bits)=>Array.from({ length: 1 << bits }, (_, i)=>{
    const colour = palette[i] ?? 0;
    return [colour >> 16 & 255, colour >> 8 & 255, colour & 255];
}).flat();

/** The bits of a table for so many colours. @param {number} colours */
const bitsFor = colours=>Math.max(1, Math.ceil(Math.log2(Math.min(256, colours))));

/**
 * An image as a part of a file: a byte a pixel, by its palette. Of an image with alpha, the first
 * colour of none is the one seen through.
 *
 * @param {Encodable} image @param {import('./strips.js').Run | undefined} run
 * @param {{ first: boolean, palette?: readonly number[] | null }} part  whether the file begins
 *     with it, and then the file's own colours, where it has any
 * @returns {Encoding}
 */
export function gifPart(image, run, { first, palette = null }){
    const { width, height } = image;
    const size = [...lowFirst(width), ...lowFirst(height)];
    const own = palette ? bitsFor(palette.length) : 0;
    const bits = bitsFor(image.palette.length);
    const through = image.alpha ? image.palette.findIndex(colour=>colour >>> 24 === 0) : -1;
    const least = Math.max(2, bits);
    const head = Uint8Array.from([
        // Eight bits a colour is what the file was made from.
        ...first ? [...SIGNATURE, ...size, (palette ? 0x80 | own - 1 : 0) | 0x70, 0, 0,
            ...palette ? tableOf(palette, own) : []] : [],
        ...through >= 0 ? [0x21, 0xf9, 4, 1, 0, 0, through, 0] : [],
        0x2c, 0, 0, 0, 0, ...size, 0x80 | bits - 1, ...tableOf(image.palette, bits), least]);
    return measured([head], lzwData(image, run, { way: WAY.gif, length: width, least }),
        [Uint8Array.of(0)]);
}

/** A file of one image. @param {Encodable} image @param {import('./strips.js').Run | undefined} run
 * @returns {Encoding} */
export function gifFile(image, run){
    const part = gifPart(image, run, { first: true });
    return { size: part.size + GIF_END.length, write: put=>{
        part.write(put);
        put(GIF_END.length, out=>out.set(GIF_END));
    } };
}
