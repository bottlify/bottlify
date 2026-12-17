/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { writeRecords } from '../../../system/records.js';
/**
 * The video codecs Windows installs with itself, as installable compressors
 * the manager (`icm.js`) opens: msrle32 (FOURCC mrle: BI_RLE8 and BI_RLE4 in,
 * BI_RLE8 out), msvidc32 (msvc: Microsoft Video 1) and iccvid (cvid: Cinepak).
 * A game's 1990s cut-scene is one of these three, played by its own code
 * through ICDecompress or DrawDibDraw, or by the system's AVI player.
 *
 * Each answers the ICM messages a codec documents (vfw.h): the queries say
 * which formats it takes and gives, GET_FORMAT fills the output header,
 * DECOMPRESS and COMPRESS do the frame. A message one does not know is
 * ICERR_UNSUPPORTED, as a driver's default answer is.
 */

import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { checkedSpan, sourceFields } from '../../../system/byte-source.js';
import { verifyGuestRange } from '../../../system/port.js';
import { createRle8Encoder, decodeRle, worstRle8 } from './rle.js';
import { decodeVideo1 } from './video1.js';
import { decodeCinepak, newCinepakState } from './cinepak.js';
import { wholeAddress } from '../common/pointers.js';
import { BITMAPINFOHEADER as B } from '../gdi32/structs.js';
import { ICCOMPRESS, ICDECOMPRESS, ICDECOMPRESSEX } from './structs.js';

export const ICERR_OK = 0;
export const ICERR_UNSUPPORTED = -1;
const ICERR_BADFORMAT = -2;
const ICERR_MEMORY = -3;
const ICERR_BADPARAM = -6;
export const DRV_CLOSE = 4;
export const ICERR_BADHANDLE = -8;

export const ICM_GETINFO = 0x5002;
export const ICM_COMPRESS_GET_FORMAT = 0x4004;
export const ICM_COMPRESS_GET_SIZE = 0x4005;
export const ICM_COMPRESS_QUERY = 0x4006;
export const ICM_COMPRESS_BEGIN = 0x4007;
export const ICM_COMPRESS = 0x4008;
export const ICM_COMPRESS_END = 0x4009;
export const ICM_DECOMPRESS_GET_FORMAT = 0x400a;
export const ICM_DECOMPRESS_QUERY = 0x400b;
export const ICM_DECOMPRESS_BEGIN = 0x400c;
export const ICM_DECOMPRESS = 0x400d;
const ICM_DECOMPRESS_END = 0x400e;
export const ICM_DECOMPRESS_GET_PALETTE = 0x401e;
const ICM_DECOMPRESSEX_BEGIN = 0x403c;
const ICM_DECOMPRESSEX_QUERY = 0x403d;
const ICM_DECOMPRESSEX = 0x403e;
const ICM_DECOMPRESSEX_END = 0x403f;
export const ICM_GETDEFAULTQUALITY = 0x501e;
export const ICM_GETDEFAULTKEYFRAMERATE = 0x402a;

export const BI_RGB = 0;
const BI_RLE8 = 1;
const BI_RLE4 = 2;
export const BI_BITFIELDS = 3;

/** ICCOMPRESS_KEYFRAME: the frame is to be a key frame. */
const ICCOMPRESS_KEYFRAME = 1;
/** AVIIF_KEYFRAME: what a compressor says of a key frame it wrote. */
const AVIIF_KEYFRAME = 0x10;
/** ICVERSION, the manager's version an ICINFO carries. */
export const ICVERSION = 0x0104;
/** sizeof(BITMAPINFOHEADER). */
export const HEADER_SIZE = B.SIZE;
/** sizeof(ICINFO). */
export const ICINFO_SIZE = 568;
/** What a codec's ICINFO.dwFlags says it does (vfw.h VIDCF_*). */
const VIDCF_QUALITY = 0x01;
const VIDCF_CRUNCH = 0x02;
const VIDCF_TEMPORAL = 0x04;
const VIDCF_COMPRESSFRAMES = 0x08;
const VIDCF_FASTTEMPORALC = 0x20;

/** @param {string} text */
export const fourcc = text=>(text.charCodeAt(0) | text.charCodeAt(1) << 8
    | text.charCodeAt(2) << 16 | text.charCodeAt(3) << 24) >>> 0;

/**
 * @typedef {Object} Header  a BITMAPINFOHEADER as read
 * @property {number} at  where it is
 * @property {number} size @property {number} width @property {number} height
 * @property {number} planes @property {number} bitCount @property {number} compression
 * @property {number} sizeImage @property {number} clrUsed
 */

/** The guest's memory, at the process's width, as a codec reads and writes it. */
/** @typedef {import('../common/guest.js').Guest} CodecMemory */
/** @typedef {import('../../../system/byte-source.js').GuestSpan} GuestSpan */

/** The bytes a row of `width` pixels takes at `depth`, a whole number of DWORDs. */
export const strideOf = (/** @type {number} */ width, /** @type {number} */ depth)=>
    ((width * depth + 31) >>> 5) * 4;

/**
 * @param {CodecMemory} memory @param {number} at
 * @returns {Header | null}
 */
export function readHeader(memory, at){
    if (at === 0)
    {
        return null;
    }
    const whole = wholeAddress(at);
    return {
        at: whole,
        size: memory.u32(whole + B.biSize),
        width: memory.i32(whole + B.biWidth),
        height: memory.i32(whole + B.biHeight),
        planes: memory.u16(whole + B.biPlanes),
        bitCount: memory.u16(whole + B.biBitCount),
        compression: memory.u32(whole + B.biCompression),
        sizeImage: memory.u32(whole + B.biSizeImage),
        clrUsed: memory.u32(whole + B.biClrUsed),
    };
}

/** The colours a header's table holds: biClrUsed, or all a depth of eight or less has. */
export const coloursOf = (/** @type {Header} */ header)=>(header.bitCount <= 8
    ? header.clrUsed || 1 << header.bitCount : header.clrUsed);

const paletteBytes = (/** @type {Header} */ header)=>Math.min(coloursOf(header), 256) * 4;
const paletteAddress = (/** @type {Header} */ header)=>header.at + (header.size || HEADER_SIZE);

/** @param {CodecMemory} memory @param {Header} header @param {number} to */
function copyPalette(memory, header, to){
    const size = paletteBytes(header);
    if (size)
    {
        memory.copy(wholeAddress(to) + HEADER_SIZE, paletteAddress(header), size, true);
    }
}

/**
 * Writes `out` as `header` with what differs replaced: the codec's output
 * format, its colour table after it.
 *
 * @param {CodecMemory} memory @param {number} at @param {Header} like
 * @param {{ width?: number, height?: number, bitCount?: number, compression?: number,
 *     sizeImage?: number }} change
 * @param {boolean} palette
 */
function writeHeader(memory, at, like, change, palette){
    const width = change.width ?? like.width;
    const height = change.height ?? like.height;
    const bitCount = change.bitCount ?? like.bitCount;
    if (palette)
    {
        copyPalette(memory, like, at);
    }
    memory.fill(at, 0, HEADER_SIZE);
    memory.set32(at + B.biSize, HEADER_SIZE);
    memory.set32(at + B.biWidth, width);
    memory.set32(at + B.biHeight, height);
    memory.set16(at + B.biPlanes, 1);
    memory.set16(at + B.biBitCount, bitCount);
    memory.set32(at + B.biCompression, change.compression ?? BI_RGB);
    memory.set32(at + B.biSizeImage,
        change.sizeImage ?? strideOf(width, bitCount) * Math.abs(height));
    memory.set32(at + B.biClrUsed, palette ? paletteBytes(like) / 4 : 0);
}

/** @typedef {{ byteLength: number, colour: (index: number) => number } | null} Palette */

/** A 4-bit rectangle may share either end byte with an untouched pixel.
 * @param {CodecMemory} memory @param {number} at @param {number} left
 * @param {number} width @param {number} stride @param {number} fullWidth
 * @param {number} base @param {(i: number, table: Palette) => number} index
 */
function writeNibbles(memory, at, left, width, stride, fullWidth, base, index){
    const first = left >>> 1;
    const full = width === fullWidth;
    const bytes = full ? stride : ((left + width + 1) >>> 1) - first;
    memory.writeInto(at + first, bytes, (chunk, offset)=>{
        for (let i = 0; i < chunk.length; i++)
        {
            const x = (first + offset + i) * 2 - left;
            if (x >= width)
            {
                chunk[i] = 0;
                continue;
            }
            const high = x < 0 ? chunk[i] & 0xf0 : index(base + x, null) << 4;
            const low = x + 1 < width ? index(base + x + 1, null)
                : full ? 0 : chunk[i] & 15;
            chunk[i] = high | low;
        }
    }, true);
}

/**
 * Write a bottom-up frame into the output rectangle, one whole pixel at
 * a time. Preserve a palette only if output can replace its entries.
 * @param {CodecMemory} memory @param {Header} out @param {number} bits
 * @param {number} width @param {number} height
 * @param {(i: number, table: Palette) => number} colour
 * @param {(i: number, table: Palette) => number} index
 * @param {number} left @param {number} bottom @param {Header} [palette]
 */
function writePixels(memory, out, bits, width, height, colour, index, left, bottom, palette){
    const depth = out.bitCount;
    const bytes = depth >> 3;
    const stride = strideOf(Math.abs(out.width), depth);
    const rows = Math.min(height, Math.abs(out.height) - bottom);
    const columns = Math.min(width, Math.abs(out.width) - left);
    const fiveSix = out.compression === BI_BITFIELDS;
    const start = wholeAddress(bits);
    const tableAt = palette ? paletteAddress(palette) : 0;
    const length = palette ? paletteBytes(palette) : 0;
    let base = 0;
    /** @type {Palette} */
    let table = null;
    /** @param {number} i */
    const valueOfPixel = i=>{
        if (depth === 8)
        {
            return index(i, table);
        }
        const rgb = colour(i, table);
        return depth !== 16 ? rgb & 0xffffff : fiveSix
            ? (rgb >> 19 & 31) << 11 | (rgb >> 10 & 63) << 5 | (rgb >> 3 & 31)
            : (rgb >> 19 & 31) << 10 | (rgb >> 11 & 31) << 5 | (rgb >> 3 & 31);
    };
    /** @param {Uint8Array} chunk @param {number} offset */
    const pixels = (chunk, offset)=>{
        for (let x = 0; x < chunk.length;)
        {
            const value = valueOfPixel(base + Math.floor((offset + x) / bytes));
            for (let channel = (offset + x) % bytes; channel < bytes && x < chunk.length; channel++)
            {
                chunk[x++] = value >>> (channel * 8);
            }
        }
    };
    /** @type {ByteRange | undefined} */
    let saved;
    try
    {
        if (length && depth !== 4)
        {
            if (start < tableAt + length && tableAt < start + stride * Math.abs(out.height))
            {
                saved = new ByteRange(memory.run);
                saved.reserve(length);
                memory.snapshot(tableAt, length, saved.bytes);
                const view = new DataView(saved.bytes.buffer, saved.bytes.byteOffset, length);
                table = { byteLength: length, colour: i=>view.getUint32(i * 4, true) };
            }
            else
            {
                verifyGuestRange(memory, tableAt, length);
                table = { byteLength: length, colour: i=>memory.u32(tableAt + i * 4) };
            }
        }
        for (let y = 0; y < rows; y++)
        {
            base = y * width;
            const line = bottom + y;
            const row = out.height < 0 ? Math.abs(out.height) - 1 - line : line;
            const at = start + row * stride;
            if (depth === 4)
            {
                writeNibbles(memory, at, left, columns, stride, Math.abs(out.width), base, index);
            }
            else if (!table || saved)
            {
                writeRecords(memory, at + left * bytes, columns * bytes, pixels);
            }
            else
            {
                for (let x = 0; x < columns; x++)
                {
                    const value = valueOfPixel(base + x);
                    const dest = at + (left + x) * bytes;
                    if (bytes === 4)
                    {
                        memory.set32(dest, value);
                    }
                    else if (bytes === 1)
                    {
                        memory.set8(dest, value);
                    }
                    else
                    {
                        memory.set16(dest, value & 0xffff);
                        if (bytes === 3)
                        {
                            memory.set8(dest + 2, value >>> 16);
                        }
                    }
                }
            }
        }
    }
    finally
    {
        saved?.dispose();
    }
}

/** RGB555 as 0xRRGGBB, each channel's bits repeated into the low ones. */
const fromRgb555 = (/** @type {number} */ word)=>{
    const r = word >> 10 & 31;
    const g = word >> 5 & 31;
    const b = word & 31;
    return (r << 3 | r >> 2) << 16 | (g << 3 | g >> 2) << 8 | (b << 3 | b >> 2);
};

/** An RGBQUAD table's entry i as 0xRRGGBB. */
const fromPalette = (/** @type {Palette} */ palette, /** @type {number} */ i)=>
    palette && i * 4 < palette.byteLength ? palette.colour(i) & 0xffffff : 0;

/**
 * @typedef {Object} Codec
 * @property {number} handler  its FOURCC, as a stream names it
 * @property {string} driver  the file Windows has it in
 * @property {string} name @property {string} description
 * @property {number} flags  ICINFO.dwFlags
 * @property {number} [version]  ICINFO.dwVersion
 * @property {(memory: CodecMemory) => (message: number, first: number, second: number) => number}
 *     open
 *     a codec instance answering messages
 */

/**
 * The ICINFO a built-in codec gives for ICM_GETINFO.
 *
 * @param {Codec} codec
 */
export function infoOf(codec){
    const bytes = new Uint8Array(ICINFO_SIZE);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, ICINFO_SIZE, true);
    view.setUint32(4, fourcc('vidc'), true);
    view.setUint32(8, codec.handler, true);
    view.setUint32(12, codec.flags, true);
    view.setUint32(16, codec.version ?? 0, true);
    view.setUint32(20, ICVERSION, true);
    /** @param {string} text @param {number} at @param {number} room */
    const put = (text, at, room)=>{
        for (let i = 0; i < Math.min(text.length, room - 1); i++)
        {
            view.setUint16(at + i * 2, text.charCodeAt(i), true);
        }
    };
    put(codec.name, 24, 16);
    put(codec.description, 56, 128);
    put(codec.driver, 312, 128);
    return bytes;
}

/** ICDECOMPRESS's flags and pointers. */
const readDecompress = (/** @type {CodecMemory} */ memory, /** @type {number} */ at)=>{
    const D = ICDECOMPRESS.at(memory.pointerSize);
    return { flags: memory.u32(at + D.dwFlags), inHeader: memory.ptr(at + D.lpbiInput),
        input: memory.ptr(at + D.lpInput), outHeader: memory.ptr(at + D.lpbiOutput),
        output: memory.ptr(at + D.lpOutput) };
};

/** ICDECOMPRESSEX: ICDECOMPRESS's, then the destination rectangle and the source's. */
const readDecompressEx = (/** @type {CodecMemory} */ memory, /** @type {number} */ at)=>{
    const D = ICDECOMPRESSEX.at(memory.pointerSize);
    const int = (/** @type {number} */ field)=>memory.i32(at + field);
    return { flags: memory.u32(at + D.dwFlags), inHeader: memory.ptr(at + D.lpbiSrc),
        input: memory.ptr(at + D.lpSrc), outHeader: memory.ptr(at + D.lpbiDst),
        output: memory.ptr(at + D.lpDst),
        xDst: int(D.xDst), yDst: int(D.yDst), dxDst: int(D.dxDst), dyDst: int(D.dyDst),
        xSrc: int(D.xSrc), ySrc: int(D.ySrc), dxSrc: int(D.dxSrc), dySrc: int(D.dySrc) };
};

/**
 * The decompressing half every codec here shares: a query and GET_FORMAT
 * decided by `accepts` and `formatOf`, DECOMPRESS by `decode`.
 *
 * @param {CodecMemory} memory
 * @param {{ accepts: (input: Header) => boolean, formatPalette?: boolean,
 *     outputs: (input: Header, output: Header) => boolean,
 *     formatOf: (input: Header) => { width: number, height: number, bitCount: number } | null,
 *     decode: (input: Header, data: GuestSpan, output: Header, bits: number, left: number,
 *         bottom: number, pixels: (width: number, height: number, unit: number) => Uint8Array)
 *         => void, clear?: () => void }} codec
 */
function decompressor(memory, codec){
    const history = new ByteRange(memory.run);
    let previousWidth = 0;
    let previousUnit = 0;
    const clear = ()=>{
        history.dispose();
        codec.clear?.();
    };
    /** @param {number} width @param {number} height @param {number} unit */
    const pixels = (width, height, unit)=>{
        const bytes = width * height * unit;
        if (previousWidth !== width || previousUnit !== unit || history.bytes.length !== bytes)
        {
            clear();
            history.reserve(bytes);
            history.bytes.fill(0);
            previousWidth = width;
            previousUnit = unit;
        }
        return history.bytes;
    };
    /**
     * @param {Header} from @param {number} source @param {Header} to @param {number} bits
     * @param {number} left @param {number} bottom
     */
    const decode = (from, source, to, bits, left, bottom)=>{
        const length = from.sizeImage || strideOf(from.width, from.bitCount)
            * Math.abs(from.height);
        // A bad frame must not replace the previous picture or its codebooks.
        const data = checkedSpan(memory, source, length);
        try
        {
            codec.decode(from, data, to, bits, left, bottom, pixels);
            return ICERR_OK;
        }
        catch (e){
            if (!roomDenied(e))
            {
                throw e;
            }
            clear();
            return ICERR_MEMORY;
        }
    };
    /** @param {number} message @param {number} first @param {number} second */
    return (message, first, second)=>{
        const input = [ICM_DECOMPRESS, ICM_DECOMPRESSEX_QUERY, ICM_DECOMPRESSEX_BEGIN,
            ICM_DECOMPRESSEX,
            ICM_DECOMPRESSEX_END].includes(message) ? null : readHeader(memory, first);
        switch (message)
        {
            case ICM_DECOMPRESS_QUERY:
            case ICM_DECOMPRESS_BEGIN:
            {
                if (!input || !codec.accepts(input))
                {
                    return ICERR_BADFORMAT;
                }
                const output = readHeader(memory, second);
                return !output || codec.outputs(input, output) ? ICERR_OK : ICERR_BADFORMAT;
            }
            case ICM_DECOMPRESS_GET_FORMAT:
            {
                if (!input || !codec.accepts(input))
                {
                    return ICERR_BADFORMAT;
                }
                const format = codec.formatOf(input);
                if (!format)
                {
                    return ICERR_BADFORMAT;
                }
                // A colour table only where the codec gives one with its format: a
                // program may hand a header alone, as for Video 1's 8-bit output.
                const palette = codec.formatPalette === true && format.bitCount <= 8;
                if (second === 0)
                {
                    return HEADER_SIZE + (palette ? paletteBytes(input) : 0);
                }
                writeHeader(memory, second, input, format, palette);
                return ICERR_OK;
            }
            case ICM_DECOMPRESS_GET_PALETTE:
            {
                if (!input || !codec.accepts(input))
                {
                    return ICERR_BADFORMAT;
                }
                if (second === 0)
                {
                    return HEADER_SIZE + paletteBytes(input);
                }
                copyPalette(memory, input, second);
                return ICERR_OK;
            }
            case ICM_DECOMPRESS:
            {
                const call = readDecompress(memory, first);
                const from = readHeader(memory, call.inHeader);
                const to = readHeader(memory, call.outHeader);
                if (!from || !to || !codec.accepts(from) || !codec.outputs(from, to))
                {
                    return ICERR_BADFORMAT;
                }
                return decode(from, call.input, to, call.output, 0, 0);
            }
            case ICM_DECOMPRESSEX_QUERY:
            case ICM_DECOMPRESSEX_BEGIN:
            case ICM_DECOMPRESSEX:
            {
                const call = readDecompressEx(memory, first);
                const from = readHeader(memory, call.inHeader);
                if (!from || !codec.accepts(from))
                {
                    return ICERR_BADFORMAT;
                }
                // The whole source frame, or nothing: a codec decodes frames, not parts.
                if (call.xSrc !== 0 || call.ySrc !== 0 || call.dxSrc !== from.width
                    || call.dySrc !== Math.abs(from.height))
                {
                    return ICERR_BADPARAM;
                }
                const to = readHeader(memory, call.outHeader);
                if (!to)
                {
                    return message === ICM_DECOMPRESSEX ? ICERR_BADFORMAT : ICERR_OK;
                }
                // The output's format as the codec takes it, the frame placed
                // unstretched inside it.
                const asFrame = { ...to, width: from.width, height: Math.sign(to.height
                    || 1) * Math.abs(from.height) };
                if (!codec.outputs(from, asFrame) || call.dxDst !== call.dxSrc
                    || call.dyDst !== call.dySrc
                    || call.xDst < 0 || call.yDst < 0 || call.xDst + call.dxDst > Math.abs(to.width)
                    || call.yDst + call.dyDst > Math.abs(to.height))
                {
                    return ICERR_BADFORMAT;
                }
                if (message === ICM_DECOMPRESSEX)
                {
                    // The rectangle's top-left corner, in rows from the picture's bottom.
                    return decode(from, call.input, to, call.output, call.xDst,
                        Math.abs(to.height) - call.yDst - call.dyDst);
                }
                return ICERR_OK;
            }
            case DRV_CLOSE:
            case ICM_DECOMPRESSEX_END:
            case ICM_DECOMPRESS_END:
                clear();
                return ICERR_OK;
            default:
                return ICERR_UNSUPPORTED;
        }
    };
}

/** An output BI_RGB of the input's size; heights must agree in size, as the codecs require. */
const sameSize = (/** @type {Header} */ input, /** @type {Header} */ output, negative = true)=>
    output.compression === BI_RGB && output.width === input.width
        && (output.height === input.height || (negative && output.height === -input.height));

/** msrle32: run-length pictures in, BI_RGB out; 8-bit BI_RGB in, BI_RLE8 out. */
const msrle = /** @type {Codec} */ ({
    handler: fourcc('mrle'),
    driver: 'msrle32.dll',
    name: 'MS-RLE',
    description: 'Microsoft RLE',
    flags: VIDCF_TEMPORAL | VIDCF_QUALITY,
    open: memory=>{
        const compressor = createRle8Encoder(memory);
        /** @param {Header} header */
        const rgbIn = header=>header.compression === BI_RGB
            && (header.bitCount === 4 || header.bitCount === 8);
        const decompress = decompressor(memory, {
            formatPalette: true,
            accepts: input=>(input.compression === BI_RLE8 && input.bitCount === 8)
                || (input.compression === BI_RLE4 && input.bitCount === 4) || rgbIn(input),
            // A bottom-up picture only: the run-length rows are bottom first.
            outputs: (input, output)=>sameSize(input, output, false)
                && [input.bitCount, 8, 16, 24, 32].includes(output.bitCount),
            formatOf: input=>({ width: input.width, height: input.height,
                bitCount: input.bitCount }),
            decode: (input, data, output, bits, left, bottom, pixels)=>{
                const { width, height } = input;
                const indices = pixels(width, height, 1);
                if (rgbIn(input))
                {
                    const stride = strideOf(width, input.bitCount);
                    const src = sourceFields(data);
                    for (let y = 0; y < height; y++)
                    {
                        for (let x = 0; x < width; x++)
                        {
                            const at = y * stride + (input.bitCount === 8 ? x : x >> 1);
                            const byte = at < data.length ? src.getUint8(at) : 0;
                            indices[y * width + x] = input.bitCount === 8 ? byte
                                : (x & 1) === 0 ? byte >> 4 : byte & 15;
                        }
                    }
                }
                else
                {
                    decodeRle(data, width, height, input.compression === BI_RLE8 ? 8 : 4, indices);
                }
                const frame = indices;
                writePixels(memory, output, bits, width, height,
                    (i, table)=>fromPalette(table, frame[i]), i=>frame[i], left, bottom,
                    output.bitCount > 8 ? input : undefined);
            },
        });
        return (message, first, second)=>{
            switch (message)
            {
                case ICM_COMPRESS_QUERY:
                {
                    const input = readHeader(memory, first);
                    if (!input || input.compression !== BI_RGB || input.bitCount !== 8)
                    {
                        return ICERR_BADFORMAT;
                    }
                    const output = readHeader(memory, second);
                    return !output || (output.compression === BI_RLE8 && output.bitCount === 8
                        && output.width === input.width && output.height === input.height)
                        ? ICERR_OK : ICERR_BADFORMAT;
                }
                case ICM_COMPRESS_GET_FORMAT:
                {
                    const input = readHeader(memory, first);
                    if (!input || input.compression !== BI_RGB || input.bitCount !== 8)
                    {
                        return ICERR_BADFORMAT;
                    }
                    if (second === 0)
                    {
                        return HEADER_SIZE + paletteBytes(input);
                    }
                    writeHeader(memory, second, input, { compression: BI_RLE8,
                        sizeImage: worstRle8(input.width, input.height) }, true);
                    return ICERR_OK;
                }
                case ICM_COMPRESS_GET_SIZE:
                {
                    const input = readHeader(memory, first);
                    return input ? worstRle8(input.width, Math.abs(input.height)) : ICERR_BADFORMAT;
                }
                case DRV_CLOSE:
                    compressor.clear();
                    return decompress(message, first, second);
                case ICM_COMPRESS_BEGIN:
                    compressor.clear();
                    return msrleCompressQuery(memory, first, second);
                case ICM_COMPRESS_END:
                    compressor.clear();
                    return ICERR_OK;
                case ICM_COMPRESS:
                {
                    const C = ICCOMPRESS.at(memory.pointerSize);
                    const flags = memory.u32(first + C.dwFlags);
                    const outHeader = memory.ptr(first + C.lpbiOutput);
                    const output = memory.ptr(first + C.lpOutput);
                    const input = readHeader(memory, memory.ptr(first + C.lpbiInput));
                    const flagsOut = memory.ptr(first + C.lpdwFlags);
                    if (!input || input.compression !== BI_RGB || input.bitCount !== 8)
                    {
                        return ICERR_BADFORMAT;
                    }
                    const stride = strideOf(input.width, 8);
                    const source = memory.ptr(first + C.lpInput);
                    const previous = memory.ptr(first + C.lpPrev);
                    const force = (flags & ICCOMPRESS_KEYFRAME) !== 0;
                    let encoded;
                    try
                    {
                        encoded = compressor.write(source, output, previous, input.width,
                            Math.abs(input.height), stride, force);
                    }
                    catch (e){
                        if (!roomDenied(e))
                        {
                            throw e;
                        }
                        compressor.clear();
                        return ICERR_MEMORY;
                    }
                    memory.set32(outHeader + B.biSizeImage, encoded.length);
                    if (flagsOut !== 0)
                    {
                        memory.set32(flagsOut, encoded.key ? AVIIF_KEYFRAME : 0);
                    }
                    return ICERR_OK;
                }
                default:
                    return decompress(message, first, second);
            }
        };
    },
});

/** @param {CodecMemory} memory @param {number} first @param {number} second */
function msrleCompressQuery(memory, first, second){
    const input = readHeader(memory, first);
    if (!input || input.compression !== BI_RGB || input.bitCount !== 8)
    {
        return ICERR_BADFORMAT;
    }
    const output = readHeader(memory, second);
    return !output || output.compression === BI_RLE8 ? ICERR_OK : ICERR_BADFORMAT;
}

/** msvidc32: Microsoft Video 1, 8-bit (palette) or 16-bit (RGB555) frames. */
const msvidc = /** @type {Codec} */ ({
    handler: fourcc('msvc'),
    driver: 'msvidc32.dll',
    name: 'MS-CRAM',
    description: 'Microsoft Video 1',
    flags: VIDCF_TEMPORAL | VIDCF_QUALITY,
    open: memory=>{
        // The FOURCC exactly as a stream writes it: msvc in lower case is not this codec's.
        const names = [fourcc('MSVC'), fourcc('CRAM')];
        return decompressor(memory, {
            accepts: input=>names.includes(input.compression)
                && (input.bitCount === 8 || input.bitCount === 16),
            outputs: (input, output)=>output.compression === BI_RGB
                && [input.width, input.width & ~3].includes(output.width)
                && [input.height, input.height & ~3].includes(Math.abs(output.height))
                && (input.bitCount === 8 ? output.bitCount === 8 : [16, 24,
                    32].includes(output.bitCount)),
            formatOf: input=>({ width: input.width & ~3, height: input.height & ~3,
                bitCount: input.bitCount }),
            decode: (input, data, output, bits, left, bottom, pixels)=>{
                const width = input.width & ~3;
                const height = Math.abs(input.height) & ~3;
                const raw = pixels(width, height, input.bitCount / 8);
                const frame = input.bitCount === 16
                    ? new Uint16Array(raw.buffer, raw.byteOffset, width * height) : raw;
                decodeVideo1(data, width, height, input.bitCount === 16 ? 16 : 8, frame);
                writePixels(memory, output, bits, width, height,
                    i=>fromRgb555(frame[i]), i=>frame[i], left, bottom);
            },
        });
    },
});

/** iccvid: Cinepak, decoded to 24-bit colour whatever its stream says. */
const iccvid = /** @type {Codec} */ ({
    handler: fourcc('cvid'),
    driver: 'iccvid.dll',
    name: 'cvid',
    description: 'Cinepak Codec by Radius',
    flags: VIDCF_QUALITY | VIDCF_CRUNCH | VIDCF_TEMPORAL | VIDCF_COMPRESSFRAMES
        | VIDCF_FASTTEMPORALC,
    version: 0x10000,
    open: memory=>{
        const state = newCinepakState(memory.run);
        return decompressor(memory, {
            clear: state.clear,
            accepts: input=>input.compression === fourcc('cvid'),
            outputs: (input, output)=>output.planes === 1
                && output.width === input.width
                    && Math.abs(output.height) === Math.abs(input.height)
                && ((output.compression === BI_RGB && [8, 16, 24, 32].includes(output.bitCount))
                    || (output.compression === BI_BITFIELDS && output.bitCount === 16
                        && isFiveSixFive(memory, output))),
            formatOf: input=>({ width: input.width, height: input.height, bitCount: 24 }),
            decode: (input, data, output, bits, left, bottom, pixels)=>{
                const width = input.width;
                const height = Math.abs(input.height);
                const frame = pixels(width, height, 3);
                decodeCinepak(data, width, height, frame, state);
                // Cinepak's rows run top down; the DIB's from the bottom.
                const at = (/** @type {number} */ i)=>
                    ((height - 1 - Math.floor(i / width)) * width + i % width) * 3;
                writePixels(memory, output, bits, width, height,
                    i=>frame[at(i)] << 16 | frame[at(i) + 1] << 8 | frame[at(i) + 2],
                    (i, table)=>nearest(table, frame[at(i)], frame[at(i) + 1], frame[at(i) + 2]),
                    left, bottom, output.bitCount === 8 ? input : undefined);
            },
        });
    },
});

/** Whether a 16-bit BI_BITFIELDS header's masks are 5-6-5, the one layout written. */
function isFiveSixFive(/** @type {CodecMemory} */ memory, /** @type {Header} */ header){
    const masks = header.at + (header.size || HEADER_SIZE);
    return memory.u32(masks) === 0xf800 && memory.u32(masks + 4) === 0x07e0
        && memory.u32(masks + 8) === 0x001f;
}

/** The palette entry nearest a colour, for a decoder that gives colour to an 8-bit output. */
/** @param {Palette} palette @param {number} r @param {number} g @param {number} b */
function nearest(palette, r, g, b){
    if (!palette)
    {
        return 0;
    }
    let best = 0;
    let distance = Infinity;
    for (let i = 0; i < palette.byteLength / 4; i++)
    {
        const rgb = palette.colour(i);
        const d = ((rgb >> 16 & 255) - r) ** 2 + ((rgb >> 8 & 255) - g) ** 2 +
            ((rgb & 255) - b) ** 2;
        if (d < distance)
        {
            distance = d;
            best = i;
        }
    }
    return best;
}

/** The codecs, in the order the system lists them. */
export const SYSTEM_CODECS = [iccvid, msrle, msvidc];
