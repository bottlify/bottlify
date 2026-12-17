/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GDI+'s codecs as a program lists them (ImageCodecInfo), the raw format
 * each image reports, and the two encoders this build has: BMP and PNG.
 *
 * Decoding is Windows' imaging component's (`windowscodecs/frames.js`): a
 * decoder is listed for each container it reads. An encoder is listed only
 * where an image can be written: BMP keeps the image's own depth where BMP
 * has it, PNG writes 8 bits a channel (a palette for an indexed image),
 * its data in stored deflate blocks - a valid PNG every reader opens, larger
 * than Windows' compressed one (decision A263).
 */

import { putRow, rowByte } from '../windowscodecs/formats.js';
import { crc32 } from '../../../system/hash.js';

/** ImageFormat* GUIDs (gdiplusimaging.h), by name. */
export const IMAGE_FORMAT = Object.freeze({
    Undefined: '{B96B3CA9-0728-11D3-9D7B-0000F81EF32E}',
    MemoryBMP: '{B96B3CAA-0728-11D3-9D7B-0000F81EF32E}',
    Bmp: '{B96B3CAB-0728-11D3-9D7B-0000F81EF32E}',
    Emf: '{B96B3CAC-0728-11D3-9D7B-0000F81EF32E}',
    Wmf: '{B96B3CAD-0728-11D3-9D7B-0000F81EF32E}',
    Jpeg: '{B96B3CAE-0728-11D3-9D7B-0000F81EF32E}',
    Png: '{B96B3CAF-0728-11D3-9D7B-0000F81EF32E}',
    Gif: '{B96B3CB0-0728-11D3-9D7B-0000F81EF32E}',
    Tiff: '{B96B3CB1-0728-11D3-9D7B-0000F81EF32E}',
    Exif: '{B96B3CB2-0728-11D3-9D7B-0000F81EF32E}',
    Ico: '{B96B3CB5-0728-11D3-9D7B-0000F81EF32E}',
});

/** ImageCodecFlags. */
const Encoder = 1;
const Decoder = 2;
const SupportBitmap = 4;
const Builtin = 0x10000;

/**
 * @typedef {Object} Codec
 * @property {string} clsid
 * @property {string} format  its ImageFormat GUID
 * @property {string} name  the container's name as WIC names it
 * @property {string} codecName @property {string} description @property {string} extensions
 * @property {string} mime
 * @property {number} flags
 * @property {number[][]} patterns  the signatures, masks all ones
 */

/** @param {string} text */
const ascii = text=>Array.from(text, c=>c.charCodeAt(0));

/** @param {number} n  the codec's place in GDI+'s numbering */
const clsid = n=>`{557CF4${n.toString(16).toUpperCase().padStart(2, '0')}`
    + '-1A04-11D3-9A73-0000F81EF32E}';

/** @type {Codec[]} */
const DECODERS = [
    { clsid: clsid(0), format: IMAGE_FORMAT.Bmp, name: 'Bmp', codecName: 'Built-in BMP Codec',
        description: 'BMP', extensions: '*.BMP;*.DIB;*.RLE', mime: 'image/bmp',
        flags: Decoder | SupportBitmap | Builtin, patterns: [ascii('BM')] },
    { clsid: clsid(1), format: IMAGE_FORMAT.Jpeg, name: 'Jpeg', codecName: 'Built-in JPEG Codec',
        description: 'JPEG', extensions: '*.JPG;*.JPEG;*.JPE;*.JFIF', mime: 'image/jpeg',
        flags: Decoder | SupportBitmap | Builtin, patterns: [[0xff, 0xd8]] },
    { clsid: clsid(2), format: IMAGE_FORMAT.Gif, name: 'Gif', codecName: 'Built-in GIF Codec',
        description: 'GIF', extensions: '*.GIF', mime: 'image/gif',
        flags: Decoder | SupportBitmap | Builtin, patterns: [ascii('GIF87a'), ascii('GIF89a')] },
    { clsid: clsid(5), format: IMAGE_FORMAT.Tiff, name: 'Tiff', codecName: 'Built-in TIFF Codec',
        description: 'TIFF', extensions: '*.TIF;*.TIFF', mime: 'image/tiff',
        flags: Decoder | SupportBitmap | Builtin, patterns: [[0x49, 0x49], [0x4d, 0x4d]] },
    { clsid: clsid(6), format: IMAGE_FORMAT.Png, name: 'Png', codecName: 'Built-in PNG Codec',
        description: 'PNG', extensions: '*.PNG', mime: 'image/png',
        flags: Decoder | SupportBitmap | Builtin,
        patterns: [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]] },
    { clsid: clsid(7), format: IMAGE_FORMAT.Ico, name: 'Ico', codecName: 'Built-in ICO Codec',
        description: 'ICO', extensions: '*.ICO', mime: 'image/x-icon',
        flags: Decoder | SupportBitmap | Builtin, patterns: [[0, 0, 1, 0]] },
];

/** @type {Codec[]} */
const ENCODERS = [
    { ...DECODERS[0], flags: Encoder | SupportBitmap | Builtin },
    { ...DECODERS[4], flags: Encoder | SupportBitmap | Builtin },
];

export const decoders = ()=>DECODERS;
export const encoders = ()=>ENCODERS;

/** The ImageFormat a container WIC decodes reports. @param {string} name */
export const formatOfContainer = name=>
    /** @type {Record<string, string>} */ (IMAGE_FORMAT)[name] ?? IMAGE_FORMAT.Undefined;

/**
 * ImageCodecInfo: two GUIDs, five string pointers, four DWORDs, two byte
 * pointers - its size at a pointer's width.
 *
 * @param {number} pointer
 */
const codecInfoSize = pointer=>32 + 7 * pointer + 16;

const codecNames = /** @type {const} */ (['codecName', null, 'description', 'extensions', 'mime']);

/** @param {Codec} codec */
function signatureSize(codec){
    let size = 0;
    for (const pattern of codec.patterns)
    {
        size = Math.max(size, pattern.length);
    }
    return size;
}

/**
 * The Size queries need only string lengths and signature widths.
 * @param {Codec[]} codecs @param {4 | 8} pointer
 */
export function codecInfoBytes(codecs, pointer){
    let bytes = codecInfoSize(pointer) * codecs.length;
    for (const codec of codecs)
    {
        for (const name of codecNames)
        {
            if (name)
            {
                bytes += 2 * (codec[name].length + 1);
            }
        }
        bytes += 2 * signatureSize(codec) * codec.patterns.length;
    }
    return bytes;
}

/**
 * The records point to strings, signatures and masks in the caller's own tail.
 * @param {Codec[]} codecs @param {number} base
 * @param {import('../common/guest.js').Guest} guest
 */
export function writeCodecInfos(codecs, base, guest){
    const pointer = guest.pointerSize;
    const record = codecInfoSize(pointer);
    let tail = base + record * codecs.length;
    let at = base;
    for (const codec of codecs)
    {
        guest.setGuid(at, codec.clsid);
        guest.setGuid(at + 16, codec.format);
        let field = at + 32;
        for (const name of codecNames)
        {
            guest.setPtr(field, name ? tail : 0);
            if (name)
            {
                const text = codec[name];
                guest.writeWide(tail, text);
                tail += 2 * (text.length + 1);
            }
            field += pointer;
        }
        const size = signatureSize(codec);
        const length = size * codec.patterns.length;
        guest.set32(field, codec.flags);
        guest.set32(field + 4, 1);
        guest.set32(field + 8, codec.patterns.length);
        guest.set32(field + 12, size);
        guest.setPtr(field + 16, tail);
        guest.setPtr(field + 16 + pointer, tail + length);
        for (const pattern of codec.patterns)
        {
            for (let i = 0; i < size; i++)
            {
                guest.set8(tail + i, pattern[i] ?? 0);
                guest.set8(tail + length + i, i < pattern.length ? 0xff : 0);
            }
            tail += size;
        }
        tail += length;
        at += record;
    }
}

/**
 * Rows are in top-down order, borrowed until the next row or guest write.
 * @typedef {Object} Encodable
 * @property {number} width @property {number} height
 * @property {number} bpp  1, 4, 8 (indexed), 24 or 32
 * @property {Uint8Array[] | ((y: number) => import('../windowscodecs/formats.js').PixelRow)}
 *     rows
 * @property {number[]} palette  ARGB, for an indexed image
 * @property {boolean} alpha  whether a 32-bit row's fourth byte is alpha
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

/** @param {Encodable} image */
export const encodeBmp = image=>encodedFile(bmpEncoding(image));

/**
 * A BMP file with bottom-up rows padded to four bytes.
 * @param {Encodable} image @returns {Encoding}
 */
export function bmpEncoding({ width, height, bpp, rows, palette }){
    const stride = Math.ceil(width * bpp / 32) * 4;
    const colours = bpp <= 8 ? 1 << bpp : 0;
    const offset = 14 + 40 + colours * 4;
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
            view.setUint32(34, stride * height, true);
            view.setInt32(38, 3780, true);
            view.setInt32(42, 3780, true);
            view.setUint32(46, colours, true);
            for (let i = 0; i < colours; i++)
            {
                view.setUint32(54 + i * 4, (palette[i] ?? 0) & 0xffffff, true);
            }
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
 */
function writeZlib({ height, bpp, rows, alpha }, put, rowLength){
    const channels = alpha ? 4 : 3;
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
                byte = rowByte(row, pixel + (channel === 3 ? 3 : 2 - channel));
                if (++channel === channels)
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

/** @param {Encodable} image */
export const encodePng = image=>encodedFile(pngEncoding(image));

/**
 * Emit PNG chunks in order, updating the checksum before each piece is
 * handed to the stream. The stored blocks determine the exact IDAT length.
 * @param {Encodable} image @returns {Encoding}
 */
export function pngEncoding(image){
    const { width, height, bpp, palette, alpha } = image;
    const indexed = bpp <= 8;
    const colours = indexed ? Math.min(palette.length, 1 << bpp) : 0;
    let transparency = false;
    for (let i = 0; i < colours; i++)
    {
        transparency ||= palette[i] >>> 24 !== 0xff;
    }
    const rowLength = indexed ? Math.ceil(width * bpp / 8) : width * (alpha ? 4 : 3);
    const raw = (rowLength + 1) * height;
    const zlib = 6 + raw + 5 * Math.max(1, Math.ceil(raw / 0xffff));
    const tables = (indexed ? 12 + colours * 3 : 0) + (transparency ? 12 + colours : 0);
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
            out[8] = indexed ? bpp : 8;
            out[9] = indexed ? 3 : alpha ? 6 : 2;
            out.fill(0, 10);
        }));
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
        chunk('IDAT', zlib, data=>writeZlib(image, data, rowLength));
        chunk('IEND', 0);
    } };
}

/**
 * A GIF's frame delays (hundredths of a second) and loop count, from its
 * Graphic Control and NETSCAPE2.0 extensions: what GDI+ reports as the
 * PropertyTagFrameDelay and PropertyTagLoopCount of an animation.
 *
 * @param {Uint8Array} bytes @param {number} frameCount
 * @returns {{ delays: Uint32Array, loop: number }}
 */
export function gifTiming(bytes, frameCount){
    const delays = new Uint32Array(frameCount);
    let frame = 0;
    let loop = 1;
    let at = 13;
    if (bytes[10] & 0x80)
    {
        at += 3 << ((bytes[10] & 7) + 1);
    }
    let pending = 0;
    /** Past a run of sub-blocks. */
    const skip = ()=>{
        while (at < bytes.length && bytes[at] !== 0)
        {
            at += bytes[at] + 1;
        }
        at++;
    };
    while (at < bytes.length)
    {
        const kind = bytes[at];
        if (kind === 0x21)
        {
            const label = bytes[at + 1];
            at += 2;
            if (label === 0xf9 && bytes[at] >= 4)
            {
                pending = bytes[at + 2] | bytes[at + 3] << 8;
            }
            else if (label === 0xff && bytes[at] === 11
                && String.fromCharCode(...bytes.subarray(at + 1, at + 12)) === 'NETSCAPE2.0'
                && bytes[at + 12] >= 3)
            {
                loop = bytes[at + 14] | bytes[at + 15] << 8;
            }
            skip();
        }
        else if (kind === 0x2c)
        {
            delays[frame++] = pending;
            pending = 0;
            const flags = bytes[at + 9];
            at += 10;
            if (flags & 0x80)
            {
                at += 3 << ((flags & 7) + 1);
            }
            at++;
            skip();
        }
        else
        {
            break;
        }
    }
    return { delays, loop };
}
