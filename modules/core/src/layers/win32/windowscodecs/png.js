/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The PNG files this build writes: the picture's data is filtered and compressed by the crate
 * beside (`png-rust`), and this is the file around it. */

import { crc32 } from '../../../system/hash.js';
import { perMetre } from './encode.js';
import { putRow } from './formats.js';
import { PNG_WRITER_32, PNG_WRITER_64 } from './png-rust/png.bytes.js';
import { inStrips, linkedOnce } from './strips.js';

/** @typedef {import('./encode.js').Encodable} Encodable */
/** @typedef {import('./encode.js').Encoding} Encoding */
/** @typedef {import('./encode.js').Put} Put */
/** The places of `Work`'s fields, in words, and what works on it: a place is told in words too.
 * @typedef {Record<'row' | 'order' | 'sum' | 'given_at', () => number>
 *     & Record<'room' | 'result_at', (row: number, given: number) => number>
 *     & Record<'take' | 'finish', (place: number, given: number) => number>} Writer */

const writerOf = /** @type {typeof linkedOnce<Writer>} */ (linkedOnce)(PNG_WRITER_32,
    PNG_WRITER_64);
/** What one strip of the file is at least, and a deflate block's bytes before it is compressed. */
const BLOCK = 32768;

/**
 * The data's strips, a zlib stream cut anywhere, and the most their bytes and their number are.
 *
 * @param {Encodable} image @param {import('./strips.js').Run | undefined} run
 * @param {number} length  a row's bytes in the file
 * @param {readonly number[]} order  where in a pixel each byte of the file's lies
 */
function pngData({ width, height, bpp, rows, grey }, run, length, order){
    const writer = writerOf(run);
    const whole = bpp > 8 || grey && bpp === 8;
    const given = bpp > 8 ? width * bpp / 8 : length;
    const strips = inStrips(/** @type {import('./strips.js').Run} */ (run),
        writer.room(length, given), (place, at, give)=>{
            const words = new Uint32Array(place.buffer, place.byteOffset, place.length >> 2);
            words.set([length, bpp > 8 ? bpp / 8 : 1, order.length, whole ? 1 : 0], writer.row());
            words.set(order, writer.order());
            words[writer.sum()] = 1;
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
    const raw = (length + 1) * height;
    const blocks = Math.ceil(raw / BLOCK);
    // A block no code makes smaller is stored, with five bytes before it; the stream has six more.
    const bytes = raw + 5 * blocks + 6;
    return { strips, bytes, count: Math.floor(bytes / BLOCK) + 1 };
}

const BGR = Object.freeze([2, 1, 0]);
const BGRA = Object.freeze([2, 1, 0, 3]);
const ONE = Object.freeze([0]);

/**
 * Emit PNG chunks in order, updating the checksum before each piece is handed to the stream.
 *
 * @param {Encodable} image @param {import('./strips.js').Run | undefined} run
 * @returns {Encoding}
 */
export function pngEncoding(image, run){
    const { width, height, bpp, palette, alpha, grey = false } = image;
    const indexed = bpp <= 8 && !grey;
    const order = image.order ?? (alpha ? BGRA : BGR);
    const channels = grey ? 1 : alpha ? 4 : 3;
    const metre = perMetre(image.dpi);
    const colours = indexed ? Math.min(palette.length, 1 << bpp) : 0;
    let transparency = false;
    for (let i = 0; i < colours; i++)
    {
        transparency ||= palette[i] >>> 24 !== 0xff;
    }
    const rowLength = bpp <= 8 ? Math.ceil(width * bpp / 8) : width * order.length;
    const zlib = pngData(image, run, rowLength, bpp <= 8 ? ONE : order);
    const tables = (metre ? 21 : 0) + (indexed ? 12 + colours * 3 : 0)
        + (transparency ? 12 + colours : 0);
    const size = 8 + 25 + tables + zlib.bytes + 12 * zlib.count + 12;
    return { size, write(put){
        /** @param {string} type @param {number} length @param {(data: Put) => void} [write] */
        const chunk = (type, length, write)=>{
            let crc = 0;
            /** @type {Put} */
            const data = (count, fill)=>put(count, out=>{
                fill(out);
                crc = crc32(out, crc);
            });
            put(8, out=>{
                new DataView(out.buffer, out.byteOffset, 4).setUint32(0, length);
                for (let i = 0; i < 4; i++)
                {
                    out[4 + i] = type.charCodeAt(i);
                }
                crc = crc32(out.subarray(4));
            });
            write?.(data);
            put(4, out=>new DataView(out.buffer, out.byteOffset, 4).setUint32(0, crc));
        };
        put(8, out=>{
            const view = new DataView(out.buffer, out.byteOffset, 8);
            view.setUint32(0, 0x89504e47);
            view.setUint32(4, 0x0d0a1a0a);
        });
        chunk('IHDR', 13, data=>data(13, out=>{
            const view = new DataView(out.buffer, out.byteOffset, 13);
            view.setUint32(0, width);
            view.setUint32(4, height);
            out[8] = bpp <= 8 ? bpp : order.length / channels * 8;
            out[9] = indexed ? 3 : grey ? 0 : alpha ? 6 : 2;
            out.fill(0, 10);
        }));
        if (metre)
        {
            chunk('pHYs', 9, data=>data(9, out=>{
                const view = new DataView(out.buffer, out.byteOffset, 9);
                view.setUint32(0, metre[0]);
                view.setUint32(4, metre[1]);
                out[8] = 1;
            }));
        }
        if (indexed)
        {
            chunk('PLTE', colours * 3, data=>data(colours * 3, out=>{
                for (let i = 0; i < colours; i++)
                {
                    const c = palette[i];
                    out[3 * i] = c >>> 16;
                    out[3 * i + 1] = c >>> 8;
                    out[3 * i + 2] = c;
                }
            }));
            if (transparency)
            {
                chunk('tRNS', colours, data=>data(colours, out=>{
                    for (let i = 0; i < colours; i++)
                    {
                        out[i] = palette[i] >>> 24;
                    }
                }));
            }
        }
        zlib.strips(strip=>chunk('IDAT', strip.length,
            data=>data(strip.length, out=>out.set(strip))));
        chunk('IEND', 0);
    } };
}
