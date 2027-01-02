/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The image files this build writes, for WIC, GDI+ and D3DX alike: what a picture to write is, how
 * its file is handed on, and BMP, which keeps the image's own depth. `png.js` and `jpeg.js` write
 * the others.
 */

import { putRow } from './formats.js';
import { writeRecords } from '../../../system/records.js';

/** @typedef {import('./formats.js').PixelRow} PixelRow */
/**
 * A picture to write, its rows in top-down order, borrowed until the next row or guest write.
 *
 * @typedef {{ width: number, height: number, bpp: number, palette: number[], alpha: boolean,
 *     rows: Uint8Array[] | ((y: number) => PixelRow) } & Told} Encodable
 * `bpp` is 1, 2, 4, 8 (indexed by `palette`, ARGB, or grey), 16, 24, 32, 48 or 64; `alpha`
 * whether a pixel's last channel is alpha.
 */
/**
 * What is said of a picture that is not plain blue, green and red: `grey` for one channel and no
 * palette, `associated` for alpha that is in the colours, `inks` for cyan, magenta, yellow and
 * black; `order`, where in a pixel each byte a file has of it lies.
 *
 * @typedef {{ grey?: boolean, associated?: boolean, inks?: boolean,
 *     order?: readonly number[] }} Lying
 */
/** `masks`, a 16-bit BMP's channels, 5-5-5 without, and `colours`, how many its table has, as many
 * as its depth without; `dpi`, said in the file where neither is zero.
 * @typedef {Lying & { masks?: readonly [number, number, number], colours?: number,
 *     dpi?: readonly [number, number] }} Told */

/**
 * Each piece is filled synchronously in its final file or in port scratch
 * for one guest write. The writer never keeps a view of the destination.
 * @typedef {(length: number, fill: (part: Uint8Array) => void, unit?: number) => void} Put
 * @typedef {{size: number, write: (put: Put) => void}} Encoding  `size` is the most the file is:
 * how long a compressed one turns out is known when it is written
 */

/** A file whole. @param {Encoding} encoding */
export function encodedFile(encoding){
    const file = new Uint8Array(encoding.size);
    let at = 0;
    encoding.write((length, fill)=>{
        fill(file.subarray(at, at + length));
        at += length;
    });
    return at === file.length ? file : file.slice(0, at);
}

/**
 * A file written into the program's memory, where there is room for its `size`: its bytes.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} at @param {Encoding} encoding
 */
export function encodeInto(guest, at, encoding){
    const start = at;
    encoding.write((length, fill, unit = length)=>{
        length !== 0 && writeRecords(guest, at, length, fill, unit);
        at += length;
    });
    return at - start;
}

const BI_BITFIELDS = 3;
/** Dots a metre, or null where the image says none. @param {Encodable['dpi']} dpi */
export const perMetre = dpi=>(dpi && dpi.every(value=>value > 0)
    ? dpi.map(value=>Math.round(value / 0.0254)) : null);

/** @param {Encodable} image */
export const encodeBmp = image=>encodedFile(bmpEncoding(image));

/**
 * A BMP file with bottom-up rows padded to four bytes.
 * @param {Encodable} image @returns {Encoding}
 */
export function bmpEncoding({ width, height, bpp, rows, palette, masks, dpi, colours: most }){
    const stride = Math.ceil(width * bpp / 32) * 4;
    const colours = bpp <= 8 ? most ?? 1 << bpp : 0;
    const offset = 14 + 40 + colours * 4 + (masks ? 12 : 0);
    const [across, down] = perMetre(dpi) ?? [3780, 3780];
    const size = offset + stride * height;
    return { size, write(put){
        put(offset, out=>{
            out.fill(0);
            const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
            view.setUint16(0, 0x424d);
            view.setUint32(2, size, true);
            view.setUint32(10, offset, true);
            view.setUint32(14, 40, true);
            view.setInt32(18, width, true);
            view.setInt32(22, height, true);
            view.setUint16(26, 1, true);
            view.setUint16(28, bpp, true);
            view.setUint32(30, masks ? BI_BITFIELDS : 0, true);
            view.setUint32(34, stride * height, true);
            view.setInt32(38, across, true);
            view.setInt32(42, down, true);
            view.setUint32(46, colours, true);
            view.setUint32(50, most ?? 0, true);
            for (let i = 0; i < colours; i++)
            {
                view.setUint32(54 + i * 4, (palette[i] ?? 0) & 0xffffff, true);
            }
            masks?.forEach((mask, i)=>view.setUint32(54 + i * 4, mask, true));
        });
        let y = height;
        put(stride * height, out=>{
            for (let at = 0; at < out.length; at += stride)
            {
                y--;
                const row = typeof rows === 'function' ? rows(y) : rows[y];
                putRow(out, at, row, Math.min(stride, row.byteLength));
                if (row.byteLength < stride)
                {
                    out.fill(0, at + row.byteLength, at + stride);
                }
            }
        }, stride);
    } };
}
