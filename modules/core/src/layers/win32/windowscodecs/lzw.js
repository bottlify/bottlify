/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A picture's rows as a GIF or a TIFF has them: in LZW's codes, or a TIFF's as they are, by the
 * crate beside (`lzw-rust`). */

import { putRow } from './formats.js';
import { LZW_WRITER_32, LZW_WRITER_64 } from './lzw-rust/lzw.bytes.js';
import { inStrips, linkedOnce } from './strips.js';

/** The places of `Work`'s fields, in words, and what works on it: a place is told in words too.
 * @typedef {Record<'row' | 'order' | 'given_at', () => number>
 *     & Record<'room' | 'result_at', (row: number, given: number) => number>
 *     & Record<'take' | 'finish', (place: number, given: number) => number>} Writer */

const writerOf = /** @type {typeof linkedOnce<Writer>} */ (linkedOnce)(LZW_WRITER_32,
    LZW_WRITER_64);
/** The ways the codes lie. */
export const WAY = Object.freeze({ none: 0, gif: 1, tiff: 2 });
const AS_IT_IS = Object.freeze([0]);

/** `length`, a row's bytes in the file; `least`, the bits of a byte's own code, 8 where not said;
 * `order`, where in a pixel each byte of the file's lies; `differs`, whether a byte is said as how
 * it differs from the pixel's before.
 * @typedef {{ way: number, length: number, least?: number, order?: readonly number[],
 *     differs?: boolean }} Written */
/** @param {import('./encode.js').Encodable} image @param {import('./strips.js').Run | undefined} run
 * @param {Written} written */
export function lzwData({ width, height, bpp, rows }, run, written){
    const { way, length, least = 8, order = AS_IT_IS, differs = false } = written;
    const writer = writerOf(run);
    const given = order.length > 1 ? width * bpp / 8 : length;
    return inStrips(/** @type {import('./strips.js').Run} */ (run), writer.room(length, given),
        (place, at, give)=>{
            const words = new Uint32Array(place.buffer, place.byteOffset, place.length >> 2);
            words.set([length, order.length > 1 ? bpp / 8 : 1, order.length, differs ? 1 : 0, way,
                least], writer.row());
            words.set(order, writer.order());
            const row = place.subarray(writer.given_at());
            const made = place.subarray(writer.result_at(length, given));
            for (let y = 0; y < height; y++)
            {
                putRow(row, 0, typeof rows === 'function' ? rows(y) : rows[y], given);
                const count = writer.take(at, given);
                count > 0 && give(made.subarray(0, count));
            }
            give(made.subarray(0, writer.finish(at, given)));
        });
}
