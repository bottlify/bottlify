/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The image files this build writes, for WIC and for GDI+: BMP and PNG. BMP keeps the image's own
 * depth. PNG's data goes in stored deflate blocks - a valid file every reader opens, larger than
 * Windows' compressed one (decision A263).
 */

import { putRow, rowByte } from './formats.js';
import { crc32 } from '../../../system/hash.js';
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
 * palette; `order`, where each byte PNG writes of a pixel lies in it; `masks`, a 16-bit BMP's
 * channels, 5-5-5 without; `dpi`, said in the file where neither is zero.
 *
 * @typedef {{ grey?: boolean, order?: readonly number[],
 *     masks?: readonly [number, number, number], dpi?: readonly [number, number] }} Told
 */

/**
 * Each piece is filled synchronously in its final file or in port scratch
 * for one guest write. The writer never keeps a view of the destination.
 * @typedef {(length: number, fill: (part: Uint8Array) => void, unit?: number) => void} Put
 * @typedef {{size: number, write: (put: Put) => void}} Encoding
 */

/** @param {Encoding} encoding */
export function encodedFile(encoding){
    const file = new Uint8Array(encoding.size);
    let at = 0;
    encoding.write((length, fill)=>{
        fill(file.subarray(at, at + length));
        at += length;
    });
    return file;
}

/**
 * A file written into the program's memory.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} at @param {Encoding} encoding
 */
export function encodeInto(guest, at, encoding){
    encoding.write((length, fill, unit = length)=>{
        length !== 0 && writeRecords(guest, at, length, fill, unit);
        at += length;
    });
}

const BI_BITFIELDS = 3;
/** Dots a metre, or null where the image says none. @param {Encodable['dpi']} dpi */
const perMetre = dpi=>(dpi && dpi.every(value=>value > 0)
    ? dpi.map(value=>Math.round(value / 0.0254)) : null);

/** @param {Encodable} image */
export const encodeBmp = image=>encodedFile(bmpEncoding(image));

/**
 * A BMP file with bottom-up rows padded to four bytes.
 * @param {Encodable} image @returns {Encoding}
 */
export function bmpEncoding({ width, height, bpp, rows, palette, masks, dpi }){
    const stride = Math.ceil(width * bpp / 32) * 4;
    const colours = bpp <= 8 ? 1 << bpp : 0;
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

/**
 * Each deflate block consumes up to 65535 bytes of filtered rows. A block
 * can end inside a pixel, so keep the position in the current row in bytes.
 * @param {Encodable} image @param {Put} put @param {number} rowLength
 * @param {readonly number[]} order
 */
function writeZlib({ height, bpp, rows }, put, rowLength, order){
    const step = bpp / 8;
    let a = 1;
    let s = 0;
    let remaining = (rowLength + 1) * height;
    let y = 0;
    let column = -1;
    let channel = 0;
    let pixel = 0;
    /** @param {Uint8Array} out */
    const body = out=>{
        // A guest write between chunks can invalidate the previous row.
        // Reacquire by row number without retaining a borrowed view.
        const first = column < 0 ? y : y - 1;
        let row = typeof rows === 'function' ? rows(first) : rows[first];
        for (let at = 0; at < out.length; at++)
        {
            let byte = 0;
            if (column < 0)
            {
                if (y !== first)
                {
                    row = typeof rows === 'function' ? rows(y) : rows[y];
                }
                y++;
                channel = pixel = 0;
            }
            else if (bpp <= 8)
            {
                byte = rowByte(row, column);
            }
            else
            {
                byte = rowByte(row, pixel + order[channel]);
                if (++channel === order.length)
                {
                    channel = 0;
                    pixel += step;
                }
            }
            if (++column === rowLength)
            {
                column = -1;
            }
            out[at] = byte;
            a += out[at];
            if (a >= 65521)
            {
                a -= 65521;
            }
            s += a;
            if (s >= 65521)
            {
                s -= 65521;
            }
        }
    };
    put(2, out=>{
        out[0] = 0x78;
        out[1] = 0x01;
    });
    do {
        const length = Math.min(remaining, 0xffff);
        remaining -= length;
        put(5, out=>{
            const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
            out[0] = remaining === 0 ? 1 : 0;
            view.setUint16(1, length, true);
            view.setUint16(3, ~length, true);
        });
        put(length, body);
    } while (remaining > 0);
    put(4, out=>new DataView(out.buffer, out.byteOffset, 4).setUint32(0, s << 16 | a));
}

const BGR = Object.freeze([2, 1, 0]);
const BGRA = Object.freeze([2, 1, 0, 3]);

/** @param {Encodable} image */
export const encodePng = image=>encodedFile(pngEncoding(image));

/**
 * Emit PNG chunks in order, updating the checksum before each piece is
 * handed to the stream. The stored blocks determine the exact IDAT length.
 * @param {Encodable} image @returns {Encoding}
 */
export function pngEncoding(image){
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
    const raw = (rowLength + 1) * height;
    const zlib = 6 + raw + 5 * Math.max(1, Math.ceil(raw / 0xffff));
    const tables = (metre ? 21 : 0) + (indexed ? 12 + colours * 3 : 0)
        + (transparency ? 12 + colours : 0);
    const size = 8 + 25 + tables + 12 + zlib + 12;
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
        chunk('IDAT', zlib, data=>writeZlib(image, data, rowLength, order));
        chunk('IEND', 0);
    } };
}
