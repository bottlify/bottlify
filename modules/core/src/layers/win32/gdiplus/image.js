/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ByteRange } from '../../../system/byte-range.js';
import { editRecords, stageRecords } from '../../../system/records.js';
/**
 * GDI+ bitmaps own or borrow guest pixels so LockBits can expose them in
 * place and write back only converted locks. WIC shares the byte layouts
 * and identifies file or stream frames by signature, preserving their
 * depth where GDI+ supports it and falling back to 32bpp ARGB otherwise.
 * GDI exchanges DIB sections, bitmaps and icons through gdi32 and user32,
 * while codecs.js handles encoding.
 */

import { alphaPresent, convertRow, FORMATS, premultiplyBgra, putRow, rowFields }
    from '../windowscodecs/formats.js';
import { BITMAP_LAYOUT } from '../gdi32/structs.js';
import { ICONINFO } from '../user32/structs.js';
import { CodecError, decodeContainer, sniff } from '../windowscodecs/frames.js';
import { overlappingRows } from '../windowscodecs/sources.js';
import { medianCut, predefinedPalette } from '../windowscodecs/palettes.js';
import { Status, fn } from './kit.js';
import {
    IMAGE_FORMAT, bmpEncoding, codecInfoBytes, decoders, encodedFile, encoders, pngEncoding,
    writeCodecInfos,
    formatOfContainer, gifTiming,
} from './codecs.js';
import { writePacked } from '../common/packed.js';
import { MADE_BYTES, guestFields } from '../../../system/port.js';
import { signed } from '../../../system/signature.js';
import { roomDenied } from '../../../system/byte-range.js';
import { NO_ROOM } from '../kernel32/vfs.js';

/** @typedef {import('../windowscodecs/formats.js').PixelRow} PixelRow */

/** The most of a file's name read, as a path is. */
const NAME_BYTES = 0x8000;

/** PixelFormat (gdipluspixelformats.h). */
const PixelFormat = Object.freeze({
    Indexed1: 0x30101, Indexed4: 0x30402, Indexed8: 0x30803, Gray16: 0x101004,
    RGB555: 0x21005, RGB565: 0x21006, ARGB1555: 0x61007, RGB24: 0x21808, RGB32: 0x22009,
    ARGB32: 0x26200a, PARGB32: 0xe200b, RGB48: 0x10300c, ARGB64: 0x34400d, PARGB64: 0x1a400e,
    CMYK32: 0x200f,
});

/** Each GDI+ format: the WIC format of its bytes. */
/** @type {Map<number, string>} */
const WIC_NAME = new Map([
    [PixelFormat.Indexed1, '1bppIndexed'], [PixelFormat.Indexed4, '4bppIndexed'],
    [PixelFormat.Indexed8, '8bppIndexed'], [PixelFormat.Gray16, '16bppGray'],
    [PixelFormat.RGB555, '16bppBGR555'], [PixelFormat.RGB565, '16bppBGR565'],
    [PixelFormat.ARGB1555, '16bppBGRA5551'], [PixelFormat.RGB24, '24bppBGR'],
    [PixelFormat.RGB32, '32bppBGR'], [PixelFormat.ARGB32, '32bppBGRA'],
    [PixelFormat.PARGB32, '32bppPBGRA'], [PixelFormat.RGB48, '48bppBGR'],
    [PixelFormat.ARGB64, '64bppBGRA'], [PixelFormat.PARGB64, '64bppPBGRA'],
    [PixelFormat.CMYK32, '32bppCMYK'],
]);
/** @param {string} name */
const wic = name=>/** @type {import('../windowscodecs/formats.js').PixelFormat} */ (
    FORMATS.find(f=>f.name === name));
const BGRA = wic('32bppBGRA');
/** A decoded frame's WIC format: the GDI+ format of the same bytes, if there is one. */
/** @type {Map<string, number>} */
const GDIP_OF_WIC = new Map();
function indexFormats(){
    for (const [gdip, name] of WIC_NAME)
    {
        GDIP_OF_WIC.set(name, gdip);
    }
}
indexFormats();

/** @param {number} format */
const wicOf = format=>{
    const name = WIC_NAME.get(format);
    return name ? wic(name) : null;
};
const isIndexed = (/** @type {number} */ format)=>(format & 0x10000) !== 0;
const bitsOf = (/** @type {number} */ format)=>format >>> 8 & 0xff;
const hasAlpha = (/** @type {number} */ format)=>(format & 0xc0000) !== 0;

/**
 * Copy one pixel by bit offset. Indexed pixels start at the high bit of a
 * byte and the destination has been cleared.
 *
 * @param {import('../../../system/port.js').GuestFields} src @param {number} from
 * @param {Uint8Array} dest
 * @param {number} to @param {number} bits
 */
function movePixel(src, from, dest, to, bits){
    if (bits < 8)
    {
        const value = (src.getUint8(Math.floor(from / 8)) >> (8 - bits - (from & 7)))
            & (1 << bits) - 1;
        dest[Math.floor(to / 8)] |= value << (8 - bits - (to & 7));
        return;
    }
    const start = from / 8;
    const target = to / 8;
    for (let i = 0; i < bits / 8; i++)
    {
        dest[target + i] = src.getUint8(start + i);
    }
}

// Palettes are replaced as a whole. A clone can share the original table,
// and matching colours keep duplicate indices even after a fresh import.
/** @param {number[]} a @param {number[]} b */
function sameColours(a, b){
    if (a === b)
    {
        return true;
    }
    if (a.length !== b.length)
    {
        return false;
    }
    for (let i = 0; i < a.length; i++)
    {
        if (a[i] !== b[i])
        {
            return false;
        }
    }
    return true;
}

/** PaletteFlags. */
const PaletteFlagsGrayScale = 2;
const PaletteFlagsHalftone = 4;

/** ImageLockMode. */
const ImageLockModeRead = 1;
const ImageLockModeWrite = 2;
const ImageLockModeUserInputBuf = 4;

/** ImageFlags. */
const ImageFlagsHasAlpha = 2;
const ImageFlagsColorSpaceRGB = 0x10;
const ImageFlagsHasRealDPI = 0x1000;
const ImageFlagsHasRealPixelSize = 0x2000;
const ImageFlagsReadOnly = 0x10000;

/** FrameDimension GUIDs. */
const FrameDimensionTime = '{6AEDBD6D-3FB5-418A-83A6-7F45229DC872}';
const FrameDimensionPage = '{7462DC86-6180-4C7E-8E3F-EE7333A7A483}';

/** PropertyTag ids and types GDI+ reports for a GIF animation. */
const PropertyTagFrameDelay = 0x5100;
const PropertyTagLoopCount = 0x5101;
const PropertyTagTypeShort = 3;
const PropertyTagTypeLong = 4;

/** UnitPixel. */
const UnitPixel = 2;

/**
 * The palette GDI+ gives a new bitmap of an indexed format: black and
 * white; the sixteen VGA colours; or its 256-entry halftone - those
 * sixteen, 24 empty entries, then the 6x6x6 cube, blue fastest.
 *
 * @param {number} format
 * @returns {{ flags: number, entries: number[] }}
 */
const defaultPalette = format=>{
    if (format === PixelFormat.Indexed1)
    {
        return { flags: PaletteFlagsGrayScale, entries: [0xff000000, 0xffffffff] };
    }
    if (format !== PixelFormat.Indexed4 && format !== PixelFormat.Indexed8)
    {
        return { flags: 0, entries: [] };
    }
    const length = format === PixelFormat.Indexed4 ? 16 : 256;
    const entries = Array.from({ length }, (_, i)=>{
        if (i < 8)
        {
            return (0xff000000 | (i & 1 ? 0x800000 : 0) | (i & 2 ? 0x8000 : 0)
                | (i & 4 ? 0x80 : 0)) >>> 0;
        }
        if (i === 8)
        {
            return 0xffc0c0c0;
        }
        if (i < 16)
        {
            return (0xff000000 | (i & 1 ? 0xff0000 : 0) | (i & 2 ? 0xff00 : 0)
                | (i & 4 ? 0xff : 0)) >>> 0;
        }
        if (i < 40)
        {
            return 0;
        }
        const n = i - 40;
        return (0xff000000 | Math.floor(n / 36) * 51 << 16 | Math.floor(n / 6) % 6 * 51 << 8
            | n % 6 * 51) >>> 0;
    });
    return { flags: length === 256 ? PaletteFlagsHalftone : 0, entries };
};

/**
 * @typedef {Object} Lock
 * @property {number} x @property {number} y @property {number} width @property {number} height
 * @property {number} flags @property {number} format
 * @property {number} buffer  where the caller's pixels are
 * @property {number} stride
 * @property {boolean} inPlace  the bitmap's own pixels, nothing to write back
 * @property {boolean} owned  a buffer of ours, freed on unlock
 */

/**
 * @typedef {Object} Bitmap
 * @property {'bitmap'} type
 * @property {number} width @property {number} height @property {number} format
 * @property {number} stride @property {number} scan0
 * @property {boolean} owned  whether its pixels are its own memory, freed with it
 * @property {Lock | null} lock
 * @property {{ flags: number, entries: number[] }} palette
 * @property {number} dpiX @property {number} dpiY
 * @property {string} raw  its ImageFormat GUID
 * @property {number} flags  ImageFlags beyond what its format says
 * @property {{ frames: import('../windowscodecs/frames.js').DecodedFrame[],
 *     storage?: import('../../media/internal/encoded-image.js').ImageBytes,
 *     dimension: string, active: number } | null} decoded
 * @property {Map<number, { type: number, value: Uint8Array }> | null} properties
 */

/**
 * @typedef {Pick<Bitmap, 'scan0' | 'stride' | 'format' | 'palette'>} Plane
 */

/**
 * @typedef {Object} ImageHost
 * @property {(bytes: number) => number} allocate  zero when none is left
 * @property {(address: number) => void} free
 * @property {<T>(path: string, use: (bytes: Uint8Array) => T) =>
 *     T | typeof NO_ROOM | null | Promise<T | typeof NO_ROOM | null>} [withFile]
 *     `use` on a file of the volume read into the process (`vfs.js` withFile); null for none
 * @property {(path: string, bytes: Uint8Array) => boolean} [writeFile]
 * @property {(name: string, args: number[]) => number} [gdi32]
 * @property {(name: string, args: number[]) => number} [user32]
 * @property {{ read: <T>(stream: number, use: (bytes: Uint8Array) => T) => Promise<T | null>,
 *     write: (stream: number, file: import('./codecs.js').Encoding) => Promise<number> }} [streams]
 */

/**
 * @param {import('./kit.js').Kit} kit @param {ImageHost} host
 */
export function createImageFunctions(kit, host){
    const { guest } = kit;
    const { Ok, InvalidParameter, OutOfMemory, GenericError, WrongState, FileNotFound,
        UnknownImageFormat, PropertyNotFound, NotImplemented, Win32Error } = Status;
    const pointer = guest.pointerSize;
    const iconLayout = ICONINFO.at(pointer);
    /** @param {number} at @returns {Bitmap | undefined} */
    const get = at=>kit.get(at, 'image');
    /** @param {Plane} image @param {number} y */
    const rowAt = (image, y)=>image.scan0 + y * image.stride;
    /** @param {Bitmap} image */
    const rowLength = image=>Math.ceil(image.width * bitsOf(image.format) / 8);

    /**
     * Memory of `bytes`, zeroed; 0 when none is left.
     *
     * @param {number} bytes
     */
    const allocate = bytes=>{
        const at = host.allocate(Math.max(1, bytes));
        if (at !== 0)
        {
            guest.fill(at, 0, bytes);
        }
        return at;
    };

    /** @param {number} palette @param {number} count */
    const paletteEntries = (palette, count)=>{
        const entries = new Array(count);
        for (let i = 0; i < count; i++)
        {
            entries[i] = guest.u32(palette + 8 + i * 4);
        }
        return entries;
    };

    /**
     * A bitmap of `format`, its pixels over `scan0` or zeroed memory of its
     * own; null when no memory was left.
     *
     * @param {number} width @param {number} height @param {number} format
     * @param {number} [stride] @param {number} [scan0]
     * @param {Bitmap['palette']} [palette]
     * @returns {Bitmap | null}
     */
    const makeBitmap = (width, height, format, stride = 0, scan0 = 0, palette)=>{
        let place = scan0;
        let rowBytes = stride | 0;
        if (place === 0)
        {
            rowBytes = Math.ceil(width * bitsOf(format) / 32) * 4;
            place = allocate(rowBytes * height);
            if (place === 0)
            {
                return null;
            }
        }
        return { type: 'bitmap', width, height, format, stride: rowBytes, scan0: place,
            owned: !scan0, lock: null, palette: palette ?? defaultPalette(format), dpiX: 96,
            dpiY: 96, raw: IMAGE_FORMAT.MemoryBMP, flags: 0, decoded: null,
            properties: null };
    };

    /**
     * The returned row is borrowed until the next read. Packed formats
     * need only the extra pixels sharing the first byte of the rectangle.
     * @param {Plane} image @param {number} x @param {number} width
     * @param {Float64Array} [scratch]
     * @returns {(y: number) => PixelRow}
     */
    const bgraRows = (image, x, width, scratch)=>{
        const from = /** @type {NonNullable<ReturnType<typeof wicOf>>} */ (wicOf(image.format));
        const first = Math.floor(x * from.bpp / 8);
        if (from === BGRA)
        {
            return y=>guestFields(guest, rowAt(image, y) + first, width * 4);
        }
        const skip = ((x * from.bpp) & 7) / from.bpp;
        const count = width + skip;
        const length = Math.ceil(count * from.bpp / 8);
        const rgba = scratch ?? new Float64Array(count * 4);
        const line = new Uint8Array(count * 4);
        const result = line.subarray(skip * 4);
        return y=>{
            const bytes = guestFields(guest, rowAt(image, y) + first, length);
            convertRow(from, BGRA, bytes, count, image.palette.entries, null, rgba, line);
            return result;
        };
    };

    /**
     * A rectangle of the bitmap's pixels as BGRA, straight alpha.
     *
     * @param {Bitmap} image @param {number} x @param {number} y
     * @param {number} width @param {number} height
     */
    const readBgra = (image, x, y, width, height)=>{
        const out = new Uint8Array(width * height * 4);
        const read = bgraRows(image, x, width);
        for (let row = 0; row < height; row++)
        {
            putRow(out, row * width * 4, read(y + row));
        }
        return out;
    };

    /**
     * Distinct bitmaps can share pixels, so preserve just the source rectangle
     * on overlap. Return straight ARGB without holding views across writes.
     * @param {Bitmap} image @param {Bitmap | undefined} target
     * @param {number} [left] @param {number} [top]
     * @param {number} [width] @param {number} [height]
     * @param {ByteRange} [work]  Owned by a synchronous output transform.
     * @returns {(x: number, y: number) => number}
     */
    const sampler = (image, target, left = 0, top = 0, width = image.width,
        height = image.height, work)=>
    {
        const bits = bitsOf(image.format);
        if (target)
        {
            const first = rowAt(image, top);
            const last = rowAt(image, top + height - 1);
            const end = rowAt(target, target.height - 1);
            const start = Math.min(first, last) + Math.floor(left * bits / 8);
            const limit = Math.max(first, last) + Math.ceil((left + width) * bits / 8);
            if (start < Math.max(target.scan0, end) + rowLength(target)
                && limit > Math.min(target.scan0, end))
            {
                const pixels = readBgra(image, left, top, width, height);
                const view = new DataView(pixels.buffer, pixels.byteOffset, pixels.byteLength);
                return (x, y)=>view.getUint32(((y - top) * width + x - left) * 4, true);
            }
        }
        if (image.format === PixelFormat.ARGB32 || image.format === PixelFormat.RGB32)
        {
            const alpha = image.format === PixelFormat.RGB32 ? 0xff000000 : 0;
            return (x, y)=>(guest.u32(rowAt(image, y) + x * 4) | alpha) >>> 0;
        }
        if (image.format === PixelFormat.RGB24)
        {
            return (x, y)=>{
                const at = rowAt(image, y) + x * 3;
                return (0xff000000 | guest.u8(at + 2) << 16 | guest.u16(at)) >>> 0;
            };
        }
        if (isIndexed(image.format))
        {
            const mask = (1 << bits) - 1;
            return (x, y)=>{
                const bit = x * bits;
                const byte = guest.u8(rowAt(image, y) + Math.floor(bit / 8));
                return image.palette.entries[byte >> (8 - bits - (bit & 7)) & mask] ?? 0xff000000;
            };
        }
        // Bilinear filtering samples two adjacent rows. Bound both conversions
        // even for a rotated image or a very wide surface.
        const format = /** @type {NonNullable<ReturnType<typeof wicOf>>} */ (wicOf(image.format));
        const span = Math.min(64, width);
        work?.reserve(span * 40);
        const scratch = work
            ? new Float64Array(work.bytes.buffer, work.bytes.byteOffset, span * 4)
            : new Float64Array(span * 4);
        /** @param {number} offset */
        const line = offset=>{
            const bytes = work ? work.bytes.subarray(offset, offset + span * 4)
                : new Uint8Array(span * 4);
            return { x: -1, y: -1, bytes,
                view: new DataView(bytes.buffer, bytes.byteOffset, bytes.length) };
        };
        const even = line(span * 32);
        const odd = line(span * 36);
        return (x, y)=>{
            const row = y & 1 ? odd : even;
            if (row.y !== y || x < row.x || x >= row.x + span)
            {
                row.x = left + Math.floor((x - left) / span) * span;
                row.y = y;
                const count = Math.min(span, left + width - row.x);
                const input = guestFields(guest, rowAt(image, y) + row.x * bits / 8,
                    count * bits / 8);
                convertRow(format, BGRA, input, count, null, null, scratch, row.bytes);
            }
            return row.view.getUint32((x - row.x) * 4, true);
        };
    };

    /**
     * Resolve the palette and conversion buffers once per rectangle.
     * @param {Plane} image @param {number} x @param {number} width
     * @param {Float64Array} [scratch]
     * @returns {(y: number, pixels: PixelRow) => void}
     */
    const bgraWriter = (image, x, width, scratch)=>{
        const to = /** @type {NonNullable<ReturnType<typeof wicOf>>} */ (wicOf(image.format));
        const bits = bitsOf(image.format);
        const first = Math.floor(x * bits / 8);
        const rgba = to === BGRA ? undefined : scratch ?? new Float64Array(width * 4);
        const line = to === BGRA ? undefined : new Uint8Array(Math.ceil(width * bits / 8));
        return (y, pixels)=>{
            const piece = to === BGRA && pixels instanceof Uint8Array ? pixels
                : convertRow(BGRA, to, pixels, width, null, image.palette.entries, rgba, line);
            const at = rowAt(image, y) + first;
            if (bits % 8 === 0)
            {
                guest.setBytes(at, piece);
            }
            else
            {
                writePacked(guest, piece, 0, at, (x * bits) & 7, width * bits);
            }
        };
    };

    /**
     * @param {Bitmap} image @param {number} x @param {number} y
     * @param {number} width @param {number} height @param {Uint8Array} bgra
     */
    const writeBgra = (image, x, y, width, height, bgra)=>{
        const write = bgraWriter(image, x, width);
        for (let row = 0; row < height; row++)
        {
            write(y + row, bgra.subarray(row * width * 4, (row + 1) * width * 4));
        }
    };

    /**
     * Modify a rectangle without staging all of it in JS. The source of a
     * texture or a self-blit is already independent when editing starts.
     *
     * @param {Bitmap} image @param {number} x @param {number} y
     * @param {number} width @param {number} height
     * @param {(pixels: Uint8Array, first: number) => void} edit
     */
    const editBgra = (image, x, y, width, height, edit)=>{
        const bits = bitsOf(image.format);
        if (bits < 8 || Math.abs(image.stride) < rowLength(image))
        {
            // Packed pixels may share a byte and short strides can alias rows.
            const pixels = readBgra(image, x, y, width, height);
            edit(pixels, 0);
            writeBgra(image, x, y, width, height, pixels);
            return;
        }
        const pixel = bits / 8;
        const row = width * pixel;
        const first = rowAt(image, y) + x * pixel;
        const native = image.format === PixelFormat.ARGB32 || image.format === PixelFormat.RGB32;
        const format = /** @type {NonNullable<ReturnType<typeof wicOf>>} */ (wicOf(image.format));
        const converted = new ByteRange(guest.run);
        let done = 0;
        /** @param {Uint8Array} chunk */
        const fill = chunk=>{
            if (!native)
            {
                const count = chunk.length / pixel;
                const channels = count * 4;
                const doubles = channels * 8;
                const { buffer, byteOffset } = converted.bytes;
                const rgba = new Float64Array(buffer, byteOffset, channels);
                const line = converted.bytes.subarray(doubles, doubles + channels);
                convertRow(format, BGRA, chunk, count, image.palette.entries, null, rgba, line);
                edit(line, done);
                convertRow(BGRA, format, line, count, null, image.palette.entries, rgba, chunk);
            }
            else
            {
                if (image.format === PixelFormat.RGB32)
                {
                    for (let k = 3; k < chunk.length; k += 4)
                    {
                        chunk[k] = 255;
                    }
                }
                edit(chunk, done);
            }
            done += chunk.length / pixel;
        };
        try
        {
            if (native && row === image.stride)
            {
                editRecords(guest, first, row * height, fill, pixel);
                return;
            }
            if (!native)
            {
                // Decode only the current writable piece. The working channels
                // must be ready before borrowing it, even for a split pixel.
                converted.reserve(Math.min(width, Math.floor(MADE_BYTES / pixel)) * 36);
            }
            for (let line = 0; line < height; line++)
            {
                editRecords(guest, first + line * image.stride, row, fill, pixel);
            }
        }
        finally
        {
            converted.dispose();
        }
    };

    /**
     * Transfer a rectangle between a bitmap and another bitmap or lock.
     * Keep indices and wide channels exact when both sides use the same format.
     * @param {Plane} source @param {number} x @param {number} y
     * @param {Plane} target @param {number} u @param {number} v
     * @param {number} width @param {number} height
     * @param {boolean} [whole] The target's rows end with the rectangle: a last byte part of
     *     which is past the width is copied whole, as GDI+ does.
     * @returns {boolean} false if overlapping rows could not be staged
     */
    const copyPixels = (source, x, y, target, u, v, width, height, whole = false)=>{
        const bits = bitsOf(source.format);
        const to = bitsOf(target.format);
        const shift = (x * bits) & 7;
        const skip = (u * to) & 7;
        const from = rowAt(source, y) + Math.floor(x * bits / 8);
        const dest = rowAt(target, v) + Math.floor(u * to / 8);
        const input = Math.ceil((width * bits + shift) / 8);
        const output = Math.ceil((width * to + skip) / 8);
        const last = from + (height - 1) * source.stride;
        const bottom = dest + (height - 1) * target.stride;
        const overlap = Math.min(from, last) < Math.max(dest, bottom) + output
            && Math.min(dest, bottom) < Math.max(from, last) + input;
        const same = source.format === target.format && (!isIndexed(source.format)
            || sameColours(source.palette.entries, target.palette.entries));
        const direct = same && !shift && !skip && (whole || !(width * bits & 7));
        if (same && from === dest && shift === skip && source.stride === target.stride)
        {
            return true;
        }
        // WIC's two passes order disjoint rows by increasing address.
        // Reverse both coordinates for bottom-up bitmaps. Opposing directions
        // or self-overlapping rows can form cycles, so stage only the crop.
        const ordered = height === 1 || (source.stride * target.stride > 0
            && Math.abs(source.stride) >= input && Math.abs(target.stride) >= output);
        const stage = overlap && !ordered;
        const temp = stage ? host.allocate(input * height) : 0;
        if (stage && !temp)
        {
            return false;
        }
        try
        {
            if (temp)
            {
                for (let i = 0; i < height; i++)
                {
                    guest.copy(temp + i * input, from + i * source.stride, input);
                }
                source = { ...source, scan0: temp, stride: input };
                x = shift / bits;
                y = 0;
            }
            const start = temp || from;
            // The input conversion finishes before the output conversion starts.
            const scratch = same ? undefined : new Float64Array((width + shift / bits) * 4);
            const read = same ? null : bgraRows(source, x, width, scratch);
            const write = same ? null : bgraWriter(target, u, width, scratch);
            /** @param {number} i */
            const transfer = i=>{
                if (read && write)
                {
                    write(v + i, read(y + i));
                    return;
                }
                const at = dest + i * target.stride;
                const src = start + i * source.stride;
                if (direct)
                {
                    guest.copy(at, src, input);
                }
                else
                {
                    writePacked(guest, src, shift, at, skip, width * bits);
                }
            };
            if (overlap && !temp && height > 1)
            {
                overlappingRows(height, Math.min(from, last) + input, Math.abs(source.stride),
                    Math.min(dest, bottom) + output, Math.abs(target.stride),
                    source.stride < 0 ? i=>transfer(height - 1 - i) : transfer);
            }
            else
            {
                for (let i = 0; i < height; i++)
                {
                    transfer(i);
                }
            }
            return true;
        }
        finally
        {
            if (temp)
            {
                host.free(temp);
            }
        }
    };

    /**
     * A bitmap made from a decoded frame, keeping its format where GDI+ has
     * one of the same bytes.
     *
     * @param {import('../windowscodecs/frames.js').DecodedFrame} frame
     * @returns {Bitmap | null}
     */
    const fromFrame = frame=>{
        const own = GDIP_OF_WIC.get(frame.format.name);
        const format = own ?? PixelFormat.ARGB32;
        const palette = frame.palette && isIndexed(format)
            ? { flags: 0, entries: frame.palette } : undefined;
        const image = makeBitmap(frame.width, frame.height, format, 0, 0, palette);
        if (!image)
        {
            return null;
        }
        try
        {
            fillFromFrame(image, frame);
        }
        catch (e){
            dispose(image);
            throw e;
        }
        image.dpiX = frame.dpiX || 96;
        image.dpiY = frame.dpiY || 96;
        return image;
    };

    /** @param {Bitmap} image @param {import('../windowscodecs/frames.js').DecodedFrame} frame */
    const fillFromFrame = (image, frame)=>{
        frame.storage?.hold();
        try
        {
            writeFrame(image, frame, frame.pixels);
        }
        finally
        {
            frame.storage?.drop();
        }
    };

    /** @param {Bitmap} image @param {import('../windowscodecs/frames.js').DecodedFrame} frame
     * @param {Uint8Array} pixels */
    const writeFrame = (image, frame, pixels)=>{
        const own = GDIP_OF_WIC.get(frame.format.name) === image.format;
        if (frame.palette && frame.palette !== image.palette.entries && isIndexed(image.format))
        {
            image.palette = { flags: 0, entries: frame.palette };
        }
        const from = Math.ceil(frame.width * frame.format.bpp / 8);
        const width = Math.min(frame.width, image.width);
        const bits = bitsOf(image.format);
        const length = Math.ceil(width * bits / 8);
        const to = /** @type {NonNullable<ReturnType<typeof wicOf>>} */ (wicOf(image.format));
        const rgba = own ? undefined : new Float64Array(frame.width * 4);
        const line = own ? undefined : new Uint8Array(Math.ceil(frame.width * bits / 8));
        for (let y = 0; y < Math.min(frame.height, image.height); y++)
        {
            const row = pixels.subarray(y * from, (y + 1) * from);
            const bytes = own ? row : convertRow(frame.format, to, row, frame.width,
                frame.palette, image.palette.entries, rgba, line);
            guest.setBytes(rowAt(image, y), bytes.length === length
                ? bytes : bytes.subarray(0, length));
        }
    };

    /** @param {unknown} e */
    const imageFailure = e=>{
        if (roomDenied(e))
        {
            return kit.diverge('GDI+', 'No room for image data', OutOfMemory, 'loss');
        }
        if (e instanceof CodecError)
        {
            return UnknownImageFormat;
        }
        throw e;
    };

    /**
     * An image decoded from a file's or a stream's bytes, its first frame
     * active; the status where none was made.
     *
     * @param {Uint8Array} bytes
     * @returns {Bitmap | number}
     */
    const decode = bytes=>{
        const container = sniff(bytes);
        /** @type {import('../windowscodecs/frames.js').DecodedImage | undefined} */
        let decoded;
        try
        {
            decoded = container?.decode ? decodeContainer(container, bytes, guest.run) : undefined;
        }
        catch (e){
            return imageFailure(e);
        }
        const first = decoded?.frames[0];
        if (!container || !decoded || !first)
        {
            decoded?.storage?.release();
            return UnknownImageFormat;
        }
        let image;
        try
        {
            image = fromFrame(first);
        }
        catch (e){
            return imageFailure(e);
        }
        finally
        {
            if (!image)
            {
                decoded.storage?.release();
            }
        }
        if (!image)
        {
            return OutOfMemory;
        }
        image.raw = formatOfContainer(container.name);
        image.flags = ImageFlagsColorSpaceRGB | ImageFlagsHasRealDPI | ImageFlagsHasRealPixelSize
            | ImageFlagsReadOnly;
        image.decoded = { frames: decoded.frames, storage: decoded.storage,
            dimension: container.name === 'Gif' ? FrameDimensionTime : FrameDimensionPage,
            active: 0 };
        if (container.name === 'Gif' && decoded.frames.length > 1)
        {
            const { delays, loop } = gifTiming(bytes, decoded.frames.length);
            image.properties = new Map();
            image.properties.set(PropertyTagFrameDelay, { type: PropertyTagTypeLong,
                value: new Uint8Array(delays.buffer) });
            image.properties.set(PropertyTagLoopCount, { type: PropertyTagTypeShort,
                value: new Uint8Array(Uint16Array.of(loop).buffer) });
        }
        return image;
    };

    /** @param {Bitmap} image @param {number} out */
    const publish = (image, out)=>{
        kit.add('image', image, out);
        return Ok;
    };

    /** @param {Bitmap} image */
    const dispose = image=>{
        image.decoded?.storage?.release();
        image.decoded = null;
        if (image.lock?.owned)
        {
            host.free(image.lock.buffer);
        }
        if (image.owned)
        {
            host.free(image.scan0);
        }
    };

    /**
     * A copy of a rectangle of a bitmap in `format`, in memory of its own.
     *
     * @param {Bitmap} image @param {number} x @param {number} y
     * @param {number} width @param {number} height @param {number} format
     * @param {Bitmap['palette']} [palette]
     */
    const copyArea = (image, x, y, width, height, format, palette)=>{
        const copy = makeBitmap(width, height, format, 0, 0,
            palette ?? (format === image.format ? image.palette : undefined));
        if (!copy)
        {
            return null;
        }
        copy.dpiX = image.dpiX;
        copy.dpiY = image.dpiY;
        try
        {
            if (!copyPixels(image, x, y, copy, 0, 0, width, height, true))
            {
                dispose(copy);
                return null;
            }
        }
        catch (e){
            dispose(copy);
            throw e;
        }
        return copy;
    };

    /**
     * BITMAPINFO and bits as GDI hands them: a bitmap of their depth, rows
     * bottom-up unless the height is negative. Null for a header GDI+ does
     * not take.
     *
     * @param {number} info @param {number} bits
     * @param {boolean} [adopt] Transfer the private, top-down GetDIBits block.
     * @returns {Bitmap | null}
     */
    const fromDib = (info, bits, adopt = false)=>{
        const width = guest.i32(info + 4);
        const height = guest.i32(info + 8);
        const depth = guest.u16(info + 14);
        const compression = guest.u32(info + 16);
        const format = { 1: PixelFormat.Indexed1, 4: PixelFormat.Indexed4, 8: PixelFormat.Indexed8,
            16: PixelFormat.RGB555, 24: PixelFormat.RGB24, 32: PixelFormat.RGB32 }[depth];
        // BI_RGB, or BI_BITFIELDS of 16 or 32 bits read as their usual masks.
        if (!format || width <= 0 || height === 0 || (compression !== 0 && compression !== 3))
        {
            return null;
        }
        const rows = Math.abs(height);
        const stride = Math.ceil(width * depth / 32) * 4;
        let palette;
        if (isIndexed(format))
        {
            const used = guest.u32(info + 32) || 1 << depth;
            if (used > 1 << depth)
            {
                return null;
            }
            const table = info + guest.u32(info);
            const entries = new Array(used);
            for (let i = 0; i < used; i++)
            {
                entries[i] = (guest.u32(table + i * 4) | 0xff000000) >>> 0;
            }
            palette = { flags: 0, entries };
        }
        const image = makeBitmap(width, rows, format, stride, adopt ? bits : 0, palette);
        if (!image)
        {
            return null;
        }
        if (adopt)
        {
            image.owned = true;
            return image;
        }
        for (let y = 0; y < rows; y++)
        {
            const from = height > 0 ? rows - 1 - y : y;
            guest.copy(rowAt(image, y), bits + from * stride, rowLength(image));
        }
        return image;
    };

    /**
     * The pixels of a GDI bitmap, read through GetDIBits at its own depth.
     *
     * @param {number} hbm
     * @returns {Bitmap | null}
     */
    const fromHbitmap = hbm=>{
        const gdi32 = host.gdi32;
        if (!gdi32)
        {
            return null;
        }
        const layout = BITMAP_LAYOUT.at(pointer);
        const scratch = allocate(40 + 256 * 4 + layout.SIZE);
        if (scratch === 0)
        {
            return null;
        }
        let bits = 0;
        try
        {
            const object = scratch + 40 + 256 * 4;
            if (gdi32('GetObjectW', [hbm, layout.SIZE, object]) === 0)
            {
                return null;
            }
            const width = guest.i32(object + layout.bmWidth);
            const height = guest.i32(object + layout.bmHeight);
            const depth = Math.max(1, guest.u16(object + layout.bmBitsPixel));
            const target = depth === 16 ? 24 : depth;
            if (width <= 0 || height <= 0)
            {
                return null;
            }
            guest.set32s(scratch, [40, width, -height]);
            guest.set16(scratch + 12, 1);
            guest.set16(scratch + 14, target);
            bits = allocate(Math.ceil(width * target / 32) * 4 * height);
            if (bits === 0)
            {
                return null;
            }
            const dc = gdi32('CreateCompatibleDC', [0]);
            try
            {
                if (gdi32('GetDIBits', [dc, hbm, 0, height, bits, scratch, 0]) === 0)
                {
                    return null;
                }
            }
            finally
            {
                gdi32('DeleteDC', [dc]);
            }
            const adopt = guest.i32(scratch + 4) === width && guest.i32(scratch + 8) === -height
                && guest.u16(scratch + 14) === target;
            const image = fromDib(scratch, bits, adopt);
            if (adopt && image)
            {
                bits = 0;
            }
            return image;
        }
        finally
        {
            if (bits)
            {
                host.free(bits);
            }
            host.free(scratch);
        }
    };

    /**
     * A 32-bit top-down DIB section of `width` by `height` on `dc`, and where
     * its pixels lie; null where GDI made none.
     *
     * @param {number} dc @param {number} width @param {number} height
     * @returns {{ section: number, bits: number } | null}
     */
    const dibSection = (dc, width, height)=>{
        // BITMAPINFOHEADER, then the out CreateDIBSection answers the pixels' pointer in.
        const info = host.gdi32 ? allocate(40 + pointer) : 0;
        if (info === 0)
        {
            return null;
        }
        try
        {
            guest.set32s(info, [40, width, -height]);
            guest.set16(info + 12, 1);
            guest.set16(info + 14, 32);
            const section = host.gdi32?.('CreateDIBSection', [dc, info, 0, info + 40, 0, 0]) ?? 0;
            return section === 0 ? null : { section, bits: guest.ptr(info + 40) };
        }
        finally
        {
            host.free(info);
        }
    };

    /**
     * A 32-bit top-down DIB section of the image's pixels, each laid over
     * `background` by its alpha as GDI+ hands one to GDI - or keeping its
     * alpha, as an icon's colour does, with none; 0 for none made.
     *
     * @param {Bitmap} image @param {number | null} background
     */
    const toHbitmap = (image, background)=>{
        const made = dibSection(0, image.width, image.height);
        if (!made)
        {
            return 0;
        }
        const work = new ByteRange(guest.run);
        try
        {
            const stride = image.width * 4;
            if (background === null && image.format === PixelFormat.ARGB32
                && image.stride === stride)
            {
                guest.copy(made.bits, image.scan0, stride * image.height);
                return made.section;
            }
            const sample = sampler(image, undefined, 0, 0, image.width, image.height, work);
            for (let y = 0; y < image.height; y++)
            {
                const dest = made.bits + y * stride;
                for (let x = 0; x < image.width; x++)
                {
                    const colour = sample(x, y);
                    let pixel = colour;
                    if (background !== null)
                    {
                        const alpha = colour >>> 24;
                        pixel = 0xff000000;
                        for (let shift = 0; shift < 24; shift += 8)
                        {
                            const back = background >>> shift & 255;
                            const channel = colour >>> shift & 255;
                            pixel |= Math.round((channel * alpha + back * (255 - alpha))
                                / 255) << shift;
                        }
                    }
                    guest.set32(dest + x * 4, pixel);
                }
            }
            return made.section;
        }
        catch (e){
            host.gdi32?.('DeleteObject', [made.section]);
            throw e;
        }
        finally
        {
            work.dispose();
        }
    };

    /**
     * The image as a file of an encoder's container.
     *
     * @param {Bitmap} image @param {string} clsid
     * @returns {import('./codecs.js').Encoding | null}
     */
    const encode = (image, clsid)=>{
        const codec = encoders().find(c=>c.clsid === clsid);
        if (!codec)
        {
            return null;
        }
        const indexed = isIndexed(image.format);
        const bits = bitsOf(image.format);
        const keep = indexed || bits === 24 || bits === 32;
        const bpp = keep ? bits : 32;
        const alpha = hasAlpha(image.format) || !keep;
        const native = indexed || image.format === PixelFormat.RGB24
            || image.format === PixelFormat.RGB32 || image.format === PixelFormat.ARGB32;
        const rows = native
            ? (/** @type {number} */ y)=>guestFields(guest, rowAt(image, y), rowLength(image))
            : bgraRows(image, 0, image.width);
        const encodable = { width: image.width, height: image.height, bpp, rows,
            palette: image.palette.entries, alpha };
        return codec.name === 'Bmp' ? bmpEncoding(encodable) : pngEncoding(encodable);
    };

    /**
     * @param {(image: Bitmap, args: number[]) => number | Promise<number>} body
     * @returns {(args: number[]) => number | Promise<number>}
     */
    const onImage = body=>([at, ...rest])=>{
        const image = get(at);
        return image ? body(image, rest) : InvalidParameter;
    };

    /** @param {Bitmap} image @param {number} x @param {number} y */
    const inside = (image, x, y)=>x >= 0 && y >= 0 && x < image.width && y < image.height;

    /**
     * A PropertyItem, then its value, at `at`.
     *
     * @param {number} at @param {number} id @param {{ type: number, value: Uint8Array }} item
     * @param {number} valueAt
     */
    const putProperty = (at, id, item, valueAt)=>{
        guest.set32(at, id);
        guest.set32(at + 4, item.value.length);
        guest.set32(at + 8, item.type);
        guest.setPtr(at + (pointer === 8 ? 16 : 12), valueAt);
        guest.setBytes(valueAt, item.value);
    };
    const propertyHeader = pointer === 8 ? 24 : 16;

    /** @param {Bitmap['properties']} properties */
    const propertySize = properties=>{
        if (!properties)
        {
            return 0;
        }
        let bytes = properties.size * propertyHeader;
        for (const item of properties.values())
        {
            bytes += item.value.length;
        }
        return bytes;
    };

    /** The GUID at an address, in its canonical form. @param {number} at */
    const clsidAt = at=>guest.guid(at);

    /**
     * Loads an image from a file and publishes it, decoded where the file
     * was read into the process: the decoder keeps nothing of its input.
     *
     * @param {number} name @param {number} out @param {number} missing
     */
    const loadFile = async(name, out, missing)=>{
        guest.setPtr(out, 0);
        const made = host.withFile ? await host.withFile(guest.wstr(name, NAME_BYTES), decode)
            : null;
        if (made === null)
        {
            return missing;
        }
        if (made === NO_ROOM)
        {
            return OutOfMemory;
        }
        return typeof made === 'number' ? made : publish(made, out);
    };

    /**
     * Loads an image from a stream, decoded where the stream's bytes were read
     * in guest memory: the decoder keeps nothing of its input.
     *
     * @param {number} stream @param {number} out
     */
    const loadStream = async(stream, out)=>{
        let made;
        try
        {
            made = host.streams ? await host.streams.read(stream, decode) : null;
        }
        catch (e){
            guest.setPtr(out, 0);
            return imageFailure(e);
        }
        guest.setPtr(out, 0);
        if (made === null)
        {
            return InvalidParameter;
        }
        return typeof made === 'number' ? made : publish(made, out);
    };

    /**
     * Rotate into the final guest allocation by bands of complete output rows.
     * Each source row is borrowed just for its part of this band.
     *
     * @param {Bitmap} image @param {number} place @param {number} stride
     * @param {number} bits @param {boolean} clockwise @param {boolean} flip
     */
    const quarterTurn = (image, place, stride, bits, clockwise, flip)=>{
        const { width, height } = image;
        stageRecords(guest, place, stride * width, (chunk, offset)=>{
            chunk.fill(0);
            const first = offset / stride;
            const count = chunk.length / stride;
            const begin = clockwise ? first : width - first - count;
            const start = Math.floor(begin * bits / 8);
            const length = Math.ceil((begin + count) * bits / 8) - start;
            for (let y = 0; y < height; y++)
            {
                const row = guestFields(guest, rowAt(image, y) + start, length);
                const x = clockwise !== flip ? height - 1 - y : y;
                for (let i = 0; i < count; i++)
                {
                    const line = clockwise ? i : count - 1 - i;
                    movePixel(row, (begin + i) * bits - start * 8, chunk,
                        line * stride * 8 + x * bits, bits);
                }
            }
        }, stride);
    };

    /**
     * Flips keep the original stride and ownership. Only overlapping rows
     * need an independent destination, released after copying them back.
     *
     * @param {Bitmap} image @param {boolean} across @param {boolean} down
     */
    const flipRows = (image, across, down)=>{
        const { width, height } = image;
        const bits = bitsOf(image.format);
        const row = rowLength(image);
        const overlap = height > 1 && Math.abs(image.stride) < row;
        const temp = overlap ? host.allocate(row * height) : 0;
        if (overlap && !temp)
        {
            return OutOfMemory;
        }
        try
        {
            for (let y = 0; y < height; y++)
            {
                guest.assertRange?.(rowAt(image, y), row, 'read');
                guest.assertRange?.(rowAt(image, y), row, 'write');
            }
            if (down && !overlap)
            {
                for (let y = 0; y < Math.floor(height / 2); y++)
                {
                    const top = rowAt(image, y);
                    const bottom = rowAt(image, height - 1 - y);
                    let i = 0;
                    for (; i + 4 <= row; i += 4)
                    {
                        const word = guest.u32(top + i);
                        guest.set32(top + i, guest.u32(bottom + i));
                        guest.set32(bottom + i, word);
                    }
                    for (; i < row; i++)
                    {
                        const byte = guest.u8(top + i);
                        guest.set8(top + i, guest.u8(bottom + i));
                        guest.set8(bottom + i, byte);
                    }
                }
            }
            // Make whole rows even for a pitch with padding or a negative sign.
            // A row wider than the port scratch is allocated once for the image.
            const tail = width * bits % 8;
            if (across)
            {
                const line = new ByteRange(guest.run);
                try
                {
                    line.reserve(row);
                    for (let y = 0; y < height; y++)
                    {
                        const source = rowAt(image, overlap && down ? height - 1 - y : y);
                        const input = guestFields(guest, source, row);
                        const out = line.bytes;
                        if (bits < 8)
                        {
                            out.fill(0);
                        }
                        for (let x = 0; x < width; x++)
                        {
                            movePixel(input, x * bits, out, (width - 1 - x) * bits, bits);
                        }
                        guest.setBytes(overlap ? temp + y * row : rowAt(image, y), out);
                    }
                }
                finally
                {
                    line.dispose();
                }
            }
            else if (overlap || tail)
            {
                for (let y = 0; y < height; y++)
                {
                    const target = overlap ? temp + y * row : rowAt(image, y);
                    if (overlap)
                    {
                        guest.copy(target, rowAt(image, down ? height - 1 - y : y), row);
                    }
                    if (tail)
                    {
                        const last = target + row - 1;
                        guest.set8(last, guest.u8(last) & (0xff << (8 - tail)));
                    }
                }
            }
            if (overlap)
            {
                for (let y = 0; y < height; y++)
                {
                    guest.copy(rowAt(image, y), temp + y * row, row);
                }
            }
            return Ok;
        }
        finally
        {
            if (temp)
            {
                host.free(temp);
            }
        }
    };

    /** @param {Bitmap} image @param {number} type */
    const rotateFlip = (image, type)=>{
        const bits = bitsOf(image.format);
        const { width, height } = image;
        const quarter = type & 3;
        const flip = (type & 4) !== 0;
        if ((quarter & 1) === 0)
        {
            return flipRows(image, (quarter === 2) !== flip, quarter === 2);
        }
        const stride = Math.ceil(height * bits / 32) * 4;
        const place = host.allocate(stride * width);
        if (!place)
        {
            return OutOfMemory;
        }
        try
        {
            quarterTurn(image, place, stride, bits, quarter === 1, flip);
        }
        catch (e){
            host.free(place);
            throw e;
        }
        if (image.owned)
        {
            host.free(image.scan0);
        }
        image.scan0 = place;
        image.owned = true;
        image.stride = stride;
        [image.dpiX, image.dpiY] = [image.dpiY, image.dpiX];
        image.width = height;
        image.height = width;
        return Ok;
    };

    const functions = {
        /**
         * Status GdipCreateBitmapFromScan0(INT width, INT height, INT stride,
         *   PixelFormat format, BYTE *scan0, GpBitmap **bitmap)
         *
         * Over the caller's pixels, which the bitmap keeps using - its stride a
         * nonzero multiple of four, negative for rows bottom-up - or zeroed
         * pixels of its own when there are none.
         */
        GdipCreateBitmapFromScan0: signed(
            'Status GdipCreateBitmapFromScan0(INT width, '
                + 'INT height, INT stride, PixelFormat format, BYTE *scan0, GpBitmap **bitmap)',
            fn(24, ([width, height, stride, format, scan0, out])=>{
                if (!out || (scan0 !== 0 && (stride | 0) === 0))
                {
                    return InvalidParameter;
                }
                if ((width | 0) <= 0 || (height | 0) <= 0 || !WIC_NAME.has(format >>> 0)
                || (scan0 !== 0 && (stride | 0) % 4 !== 0))
                {
                    guest.setPtr(out, 0);
                    return InvalidParameter;
                }
                const image = makeBitmap(width | 0, height | 0, format >>> 0, stride, scan0);
                return image ? publish(image, out) : OutOfMemory;
            })),
        /**
         * Status GdipCreateBitmapFromFile(const WCHAR *filename, GpBitmap **bitmap)
         *
         * The file's first image, decoded by the codec its first bytes name. A
         * file not there is InvalidParameter, as GDI+ answers it; one no codec
         * reads, UnknownImageFormat.
         */
        GdipCreateBitmapFromFile: signed(
            'Status GdipCreateBitmapFromFile(const WCHAR *filename, '
                + 'GpBitmap **bitmap)',
            fn(8, async([name, out])=>{
                if (!name || !out)
                {
                    return InvalidParameter;
                }
                return loadFile(name, out, InvalidParameter);
            })),
        /** Status GdipCreateBitmapFromFileICM(const WCHAR *filename, GpBitmap **bitmap) */
        GdipCreateBitmapFromFileICM: signed(
            'Status GdipCreateBitmapFromFileICM(const WCHAR *filename, '
                + 'GpBitmap **bitmap)',
            fn(8, ([name, out])=>
                functions.GdipCreateBitmapFromFile.handler([name, out]))),
        /**
         * Status GdipLoadImageFromFile(const WCHAR *filename, GpImage **image): a
         * file not there is OutOfMemory, as GDI+ answers it.
         */
        GdipLoadImageFromFile: signed(
            'Status GdipLoadImageFromFile(const WCHAR *filename, '
                + 'GpImage **image)',
            fn(8, async([name, out])=>{
                if (!name || !out)
                {
                    return InvalidParameter;
                }
                return loadFile(name, out, OutOfMemory);
            })),
        /** Status GdipLoadImageFromFileICM(const WCHAR *filename, GpImage **image) */
        GdipLoadImageFromFileICM: signed(
            'Status GdipLoadImageFromFileICM(const WCHAR *filename, '
                + 'GpImage **image)',
            fn(8, ([name, out])=>
                functions.GdipLoadImageFromFile.handler([name, out]))),
        /**
         * Status GdipCreateBitmapFromStream(IStream *stream, GpBitmap **bitmap)
         *
         * The image from where the stream stands to its end.
         */
        GdipCreateBitmapFromStream: signed(
            'Status GdipCreateBitmapFromStream(IStream *stream, '
                + 'GpBitmap **bitmap)',
            fn(8, async([stream, out])=>{
                if (!stream || !out)
                {
                    return InvalidParameter;
                }
                return loadStream(stream, out);
            })),
        /** Status GdipCreateBitmapFromStreamICM(IStream *stream, GpBitmap **bitmap) */
        GdipCreateBitmapFromStreamICM: signed(
            'Status GdipCreateBitmapFromStreamICM(IStream *stream, '
                + 'GpBitmap **bitmap)',
            fn(8, ([stream, out])=>
                functions.GdipCreateBitmapFromStream.handler([stream, out]))),
        /** Status GdipLoadImageFromStream(IStream *stream, GpImage **image) */
        GdipLoadImageFromStream: signed(
            'Status GdipLoadImageFromStream(IStream *stream, '
                + 'GpImage **image)',
            fn(8, ([stream, out])=>
                functions.GdipCreateBitmapFromStream.handler([stream, out]))),
        /** Status GdipLoadImageFromStreamICM(IStream *stream, GpImage **image) */
        GdipLoadImageFromStreamICM: signed(
            'Status GdipLoadImageFromStreamICM(IStream *stream, '
                + 'GpImage **image)',
            fn(8, ([stream, out])=>
                functions.GdipCreateBitmapFromStream.handler([stream, out]))),
        /**
         * Status GdipCreateBitmapFromGdiDib(const BITMAPINFO *info, void *bits,
         *   GpBitmap **bitmap)
         */
        GdipCreateBitmapFromGdiDib: signed(
            'Status GdipCreateBitmapFromGdiDib(const BITMAPINFO *info, '
                + 'void *bits, GpBitmap **bitmap)',
            fn(12, ([info, bits, out])=>{
                if (!info || !bits || !out)
                {
                    return InvalidParameter;
                }
                const image = fromDib(info, bits);
                return image ? publish(image, out) : InvalidParameter;
            })),
        /**
         * Status GdipCreateBitmapFromHBITMAP(HBITMAP hbm, HPALETTE hpal, GpBitmap **bitmap)
         *
         * A copy of the GDI bitmap's pixels at its depth: 16 bits as 24, its
         * colour table the palette of an indexed one.
         */
        GdipCreateBitmapFromHBITMAP: signed(
            'Status GdipCreateBitmapFromHBITMAP(HBITMAP hbm, '
                + 'HPALETTE hpal, GpBitmap **bitmap)',
            fn(12, ([hbm, , out])=>{
                if (!hbm || !out)
                {
                    return InvalidParameter;
                }
                const image = fromHbitmap(hbm);
                return image ? publish(image, out) : InvalidParameter;
            })),
        /**
         * Status GdipCreateBitmapFromHICON(HICON icon, GpBitmap **bitmap)
         *
         * The icon's colour as 32bpp ARGB: its own alpha where it has any,
         * else opaque where its mask is clear.
         */
        GdipCreateBitmapFromHICON: signed(
            'Status GdipCreateBitmapFromHICON(HICON icon, '
                + 'GpBitmap **bitmap)',
            fn(8, ([icon, out])=>{
                if (!icon || !out || !host.user32 || !host.gdi32)
                {
                    return InvalidParameter;
                }
                const info = allocate(iconLayout.SIZE);
                if (info === 0)
                {
                    return OutOfMemory;
                }
                const pixelsWork = new ByteRange(guest.run);
                const maskWork = new ByteRange(guest.run);
                let maskBitmap = 0;
                let colourBitmap = 0;
                /** @type {Bitmap | null} */
                let mask = null;
                /** @type {Bitmap | null} */
                let colour = null;
                /** @type {Bitmap | null} */
                let image = null;
                try
                {
                    if (host.user32('GetIconInfo', [icon, info]) === 0)
                    {
                        return InvalidParameter;
                    }
                    maskBitmap = guest.iptr(info + iconLayout.hbmMask);
                    colourBitmap = guest.iptr(info + iconLayout.hbmColor);
                    mask = fromHbitmap(maskBitmap);
                    colour = colourBitmap ? fromHbitmap(colourBitmap) : null;
                    if (!mask || (colourBitmap && !colour))
                    {
                        return InvalidParameter;
                    }
                    const width = mask.width;
                    const height = colour ? colour.height : Math.floor(mask.height / 2);
                    if (!height || height > mask.height || (colour && colour.width < width))
                    {
                        return InvalidParameter;
                    }
                    // A private 32-bit colour block already has the desired
                    // layout. Keep its alpha if any pixel supplies one.
                    const reuse = colour?.format === PixelFormat.RGB32 && colour.width === width;
                    if (reuse && colour)
                    {
                        image = colour;
                        image.format = PixelFormat.ARGB32;
                        colour = null;
                    }
                    else
                    {
                        image = makeBitmap(width, height, PixelFormat.ARGB32);
                    }
                    if (!image)
                    {
                        return OutOfMemory;
                    }
                    const pixels = colour ?? (reuse ? image : mask);
                    const raw = pixels.format === PixelFormat.RGB32 || reuse;
                    let ownAlpha = false;
                    if (raw)
                    {
                        for (let y = 0; !ownAlpha && y < height; y++)
                        {
                            ownAlpha = guest.foldBytes(rowAt(pixels, y), width * 4,
                                alphaPresent, false);
                        }
                    }
                    if (!reuse || !ownAlpha)
                    {
                        const read = raw ? null
                            : sampler(pixels, undefined, 0, 0, width, height, pixelsWork);
                        const and = ownAlpha ? null
                            : sampler(mask, undefined, 0, 0, width, height, maskWork);
                        for (let y = 0; y < height; y++)
                        {
                            const dest = rowAt(image, y);
                            const source = rowAt(pixels, y);
                            for (let x = 0; x < width; x++)
                            {
                                const at = dest + x * 4;
                                const alpha = and && (and(x, y) & 255) === 0 ? 255 : 0;
                                if (reuse)
                                {
                                    guest.set8(at + 3, alpha);
                                    continue;
                                }
                                const pixel = read ? read(x, pixels === mask ? height + y : y)
                                    : guest.u32(source + x * 4);
                                guest.set32(at, and ? (pixel & 0xffffff) | alpha << 24 : pixel);
                            }
                        }
                    }
                    const result = image;
                    image = null;
                    return publish(result, out);
                }
                finally
                {
                    if (image)
                    {
                        dispose(image);
                    }
                    if (mask)
                    {
                        dispose(mask);
                    }
                    if (colour)
                    {
                        dispose(colour);
                    }
                    pixelsWork.dispose();
                    maskWork.dispose();
                    if (maskBitmap)
                    {
                        host.gdi32('DeleteObject', [maskBitmap]);
                    }
                    if (colourBitmap)
                    {
                        host.gdi32('DeleteObject', [colourBitmap]);
                    }
                    host.free(info);
                }
            })),
        /**
         * Status GdipCreateHBITMAPFromBitmap(GpBitmap *bitmap, HBITMAP *hbm, ARGB background)
         */
        GdipCreateHBITMAPFromBitmap: signed(
            'Status GdipCreateHBITMAPFromBitmap(GpBitmap *bitmap, '
                + 'HBITMAP *hbm, ARGB background)',
            fn(12, onImage((image, [out, background])=>{
                if (!out || !host.gdi32)
                {
                    return InvalidParameter;
                }
                const section = toHbitmap(image, background);
                if (section === 0)
                {
                    return GenericError;
                }
                guest.setPtr(out, section);
                return Ok;
            }))),
        /**
         * Status GdipCreateHICONFromBitmap(GpBitmap *bitmap, HICON *icon)
         *
         * An icon of the bitmap's pixels with their alpha, its mask clear.
         */
        GdipCreateHICONFromBitmap: signed(
            'Status GdipCreateHICONFromBitmap(GpBitmap *bitmap, '
                + 'HICON *icon)',
            fn(8, onImage((image, [out])=>{
                if (!out || !host.gdi32 || !host.user32)
                {
                    return InvalidParameter;
                }
                const info = allocate(iconLayout.SIZE);
                let colour = 0;
                let mask = 0;
                if (info === 0)
                {
                    return OutOfMemory;
                }
                try
                {
                    colour = toHbitmap(image, null);
                    if (colour === 0)
                    {
                        return GenericError;
                    }
                    mask = host.gdi32('CreateBitmap', [image.width, image.height, 1, 1, 0]);
                    if (mask === 0)
                    {
                        return GenericError;
                    }
                    guest.set32(info + iconLayout.fIcon, 1);
                    guest.setIptr(info + iconLayout.hbmMask, mask);
                    guest.setIptr(info + iconLayout.hbmColor, colour);
                    const icon = host.user32('CreateIconIndirect', [info]);
                    if (icon === 0)
                    {
                        return GenericError;
                    }
                    guest.setIptr(out, icon);
                    return Ok;
                }
                finally
                {
                    if (colour)
                    {
                        host.gdi32('DeleteObject', [colour]);
                    }
                    if (mask)
                    {
                        host.gdi32('DeleteObject', [mask]);
                    }
                    host.free(info);
                }
            }))),
        /** Status GdipCloneImage(GpImage *image, GpImage **clone): its pixels in its own memory. */
        GdipCloneImage: signed(
            'Status GdipCloneImage(GpImage *image, GpImage **clone)',
            fn(8, onImage((image, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                const copy = copyArea(image, 0, 0, image.width, image.height, image.format);
                if (!copy)
                {
                    return OutOfMemory;
                }
                copy.raw = image.raw;
                copy.flags = image.flags;
                copy.decoded = image.decoded && { ...image.decoded };
                copy.decoded?.storage?.retain();
                copy.properties = image.properties && new Map(image.properties);
                return publish(copy, out);
            }))),
        /**
         * Status GdipCloneBitmapArea(REAL x, REAL y, REAL width, REAL height,
         *   PixelFormat format, GpBitmap *source, GpBitmap **bitmap)
         */
        GdipCloneBitmapArea: signed(
            'Status GdipCloneBitmapArea(REAL x, REAL y, REAL width, '
                + 'REAL height, PixelFormat format, GpBitmap *source, GpBitmap **bitmap)',
            fn(28, ([x, y, width, height, format, source, out])=>
                functions.GdipCloneBitmapAreaI.handler([kit.real(x), kit.real(y), kit.real(width),
                    kit.real(height)].map(v=>Math.round(v)).concat([format, source, out])),
            { floats: { 0: 'f32', 1: 'f32', 2: 'f32', 3: 'f32' } })),
        /**
         * Status GdipCloneBitmapAreaI(INT x, INT y, INT width, INT height,
         *   PixelFormat format, GpBitmap *source, GpBitmap **bitmap)
         */
        GdipCloneBitmapAreaI: signed(
            'Status GdipCloneBitmapAreaI(INT x, INT y, INT width, '
                + 'INT height, PixelFormat format, GpBitmap *source, GpBitmap **bitmap)',
            fn(28, ([x, y, width, height, format, source, out])=>{
                const image = get(source);
                const rect = [x, y, width, height].map(v=>v | 0);
                if (!image || !out || rect[0] < 0 || rect[1] < 0 || rect[2] <= 0
                || rect[3] <= 0 || rect[0] + rect[2] > image.width
                || rect[1] + rect[3] > image.height || !WIC_NAME.has(format >>> 0))
                {
                    return InvalidParameter;
                }
                const copy = copyArea(image, rect[0], rect[1], rect[2], rect[3], format >>> 0);
                return copy ? publish(copy, out) : OutOfMemory;
            })),
        /** Status GdipDisposeImage(GpImage *image) */
        GdipDisposeImage: signed(
            'Status GdipDisposeImage(GpImage *image)',
            fn(4, ([at])=>{
                const image = get(at);
                if (!image)
                {
                    return InvalidParameter;
                }
                dispose(image);
                kit.remove(at, 'image');
                return Ok;
            })),
        /** Status GdipGetImageWidth(GpImage *image, UINT *width) */
        GdipGetImageWidth: signed(
            'Status GdipGetImageWidth(GpImage *image, UINT *width)',
            fn(8, onImage((image, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.set32(out, image.width);
                return Ok;
            }))),
        /** Status GdipGetImageHeight(GpImage *image, UINT *height) */
        GdipGetImageHeight: signed(
            'Status GdipGetImageHeight(GpImage *image, UINT *height)',
            fn(8, onImage((image, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.set32(out, image.height);
                return Ok;
            }))),
        /** Status GdipGetImageDimension(GpImage *image, REAL *width, REAL *height) */
        GdipGetImageDimension: signed(
            'Status GdipGetImageDimension(GpImage *image, '
                + 'REAL *width, REAL *height)',
            fn(12, onImage((image, [width, height])=>{
                if (!width || !height)
                {
                    return InvalidParameter;
                }
                guest.setF32(width, image.width);
                guest.setF32(height, image.height);
                return Ok;
            }))),
        /** Status GdipGetImageBounds(GpImage *image, GpRectF *rect, GpUnit *unit): in pixels. */
        GdipGetImageBounds: signed(
            'Status GdipGetImageBounds(GpImage *image, '
                + 'GpRectF *rect, GpUnit *unit)',
            fn(12, onImage((image, [rect, unit])=>{
                if (!rect || !unit)
                {
                    return InvalidParameter;
                }
                kit.putF32s(rect, [0, 0, image.width, image.height]);
                guest.set32(unit, UnitPixel);
                return Ok;
            }))),
        /** Status GdipGetImageType(GpImage *image, ImageType *type): a bitmap. */
        GdipGetImageType: signed(
            'Status GdipGetImageType(GpImage *image, ImageType *type)',
            fn(8, onImage((_image, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.set32(out, 1);
                return Ok;
            }))),
        /** Status GdipGetImagePixelFormat(GpImage *image, PixelFormat *format) */
        GdipGetImagePixelFormat: signed(
            'Status GdipGetImagePixelFormat(GpImage *image, '
                + 'PixelFormat *format)',
            fn(8, onImage((image, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.set32(out, image.format);
                return Ok;
            }))),
        /** Status GdipGetImageRawFormat(GpImage *image, GUID *format) */
        GdipGetImageRawFormat: signed(
            'Status GdipGetImageRawFormat(GpImage *image, '
                + 'GUID *format)',
            fn(8, onImage((image, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.setGuid(out, image.raw);
                return Ok;
            }))),
        /** Status GdipGetImageFlags(GpImage *image, UINT *flags) */
        GdipGetImageFlags: signed(
            'Status GdipGetImageFlags(GpImage *image, UINT *flags)',
            fn(8, onImage((image, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.set32(out, image.flags | (hasAlpha(image.format) ? ImageFlagsHasAlpha : 0));
                return Ok;
            }))),
        /** Status GdipGetImageHorizontalResolution(GpImage *image, REAL *resolution) */
        GdipGetImageHorizontalResolution: signed(
            'Status GdipGetImageHorizontalResolution(GpImage *image, '
                + 'REAL *resolution)',
            fn(8, onImage((image, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.setF32(out, image.dpiX);
                return Ok;
            }))),
        /** Status GdipGetImageVerticalResolution(GpImage *image, REAL *resolution) */
        GdipGetImageVerticalResolution: signed(
            'Status GdipGetImageVerticalResolution(GpImage *image, '
                + 'REAL *resolution)',
            fn(8, onImage((image, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.setF32(out, image.dpiY);
                return Ok;
            }))),
        /** Status GdipBitmapSetResolution(GpBitmap *bitmap, REAL x, REAL y) */
        GdipBitmapSetResolution: signed(
            'Status GdipBitmapSetResolution(GpBitmap *bitmap, '
                + 'REAL x, REAL y)',
            fn(12, onImage((image, [x, y])=>{
                const [dpiX, dpiY] = [kit.real(x), kit.real(y)];
                if (!(dpiX > 0) || !(dpiY > 0))
                {
                    return InvalidParameter;
                }
                image.dpiX = dpiX;
                image.dpiY = dpiY;
                return Ok;
            }), { floats: { 1: 'f32', 2: 'f32' } })),
        /**
         * Status GdipGetImagePaletteSize(GpImage *image, INT *size)
         *
         * A ColorPalette's bytes: its header and its entries, room for one
         * at least, as GDI+ answers for an image with none.
         */
        GdipGetImagePaletteSize: signed(
            'Status GdipGetImagePaletteSize(GpImage *image, '
                + 'INT *size)',
            fn(8, onImage((image, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.set32(out, 8 + 4 * Math.max(1, image.palette.entries.length));
                return Ok;
            }))),
        /** Status GdipGetImagePalette(GpImage *image, ColorPalette *palette, INT size) */
        GdipGetImagePalette: signed(
            'Status GdipGetImagePalette(GpImage *image, '
                + 'ColorPalette *palette, INT size)',
            fn(12, onImage((image, [out, size])=>{
                const { flags, entries } = image.palette;
                if (!out || (size | 0) < 8 + 4 * entries.length)
                {
                    return InvalidParameter;
                }
                guest.set32(out, flags);
                guest.set32(out + 4, entries.length);
                guest.set32s(out + 8, entries);
                return Ok;
            }))),
        /** Status GdipSetImagePalette(GpImage *image, const ColorPalette *palette) */
        GdipSetImagePalette: signed(
            'Status GdipSetImagePalette(GpImage *image, '
                + 'const ColorPalette *palette)',
            fn(8, onImage((image, [palette])=>{
                if (!palette)
                {
                    return InvalidParameter;
                }
                const count = guest.u32(palette + 4);
                if (count > 256)
                {
                    return InvalidParameter;
                }
                image.palette = { flags: guest.u32(palette),
                    entries: paletteEntries(palette, count) };
                return Ok;
            }))),
        /**
         * Status GdipInitializePalette(ColorPalette *palette, PaletteType type,
         *   INT optimalColors, BOOL useTransparentColor, GpBitmap *bitmap)
         *
         * A fixed palette is WIC's of the same type, its flags the type in the
         * second byte; an optimal one the bitmap's median cut, in a palette
         * with room for it.
         */
        GdipInitializePalette: signed(
            'Status GdipInitializePalette(ColorPalette *palette, PaletteType type, '
                + 'INT optimalColors, BOOL useTransparentColor, GpBitmap *bitmap)',
            fn(20, ([palette, type, optimal, transparent, bitmap])=>{
                if (!palette)
                {
                    return InvalidParameter;
                }
                if ((type | 0) === 0)
                {
                    return Ok;
                }
                if ((type | 0) === 1)
                {
                    const image = get(bitmap);
                    if (!image)
                    {
                        return InvalidParameter;
                    }
                    if (guest.u32(palette + 4) < (optimal >>> 0) || (optimal | 0) <= 0)
                    {
                        return GenericError;
                    }
                    const colours = medianCut(readBgra(image, 0, 0, image.width, image.height),
                        optimal | 0, transparent !== 0, true);
                    guest.set32(palette, 0);
                    guest.set32(palette + 4, colours.length);
                    guest.set32s(palette + 8, colours);
                    return Ok;
                }
                const colours = predefinedPalette(type | 0, transparent !== 0);
                if (!colours || (type | 0) > 9)
                {
                    return InvalidParameter;
                }
                guest.set32(palette, (type | 0) << 8);
                guest.set32(palette + 4, colours.length);
                guest.set32s(palette + 8, colours);
                return Ok;
            })),
        /** Status GdipBitmapGetPixel(GpBitmap *bitmap, INT x, INT y, ARGB *color) */
        GdipBitmapGetPixel: signed(
            'Status GdipBitmapGetPixel(GpBitmap *bitmap, INT x, '
                + 'INT y, ARGB *color)',
            fn(16, onImage((image, [x, y, out])=>{
                if (!out || !inside(image, x | 0, y | 0))
                {
                    return InvalidParameter;
                }
                if (image.lock)
                {
                    return WrongState;
                }
                if (image.format === PixelFormat.ARGB32)
                {
                    guest.set32(out, guest.u32(rowAt(image, y | 0) + (x | 0) * 4));
                    return Ok;
                }
                const row = bgraRows(image, x | 0, 1)(y | 0);
                guest.set32(out, rowFields(row).getUint32(0, true));
                return Ok;
            }))),
        /**
         * Status GdipBitmapSetPixel(GpBitmap *bitmap, INT x, INT y, ARGB color)
         *
         * An indexed bitmap takes its palette's nearest colour.
         */
        GdipBitmapSetPixel: signed(
            'Status GdipBitmapSetPixel(GpBitmap *bitmap, INT x, '
                + 'INT y, ARGB color)',
            fn(16, onImage((image, [x, y, colour])=>{
                if (!inside(image, x | 0, y | 0))
                {
                    return InvalidParameter;
                }
                if (image.lock)
                {
                    return WrongState;
                }
                if (image.format === PixelFormat.ARGB32)
                {
                    guest.set32(rowAt(image, y | 0) + (x | 0) * 4, colour);
                    return Ok;
                }
                writeBgra(image, x | 0, y | 0, 1, 1, Uint8Array.of(colour & 0xff,
                    colour >>> 8 & 0xff,
                    colour >>> 16 & 0xff, colour >>> 24));
                return Ok;
            }))),
        /**
         * Status GdipBitmapLockBits(GpBitmap *bitmap, const GpRect *rect, UINT flags,
         *   PixelFormat format, BitmapData *data)
         *
         * A rectangle (all of it with none): the bitmap's own pixels in place
         * when the format is its own, else converted into a buffer - the
         * caller's with ImageLockModeUserInputBuf - read in when the lock
         * reads, written back on unlock when it writes.
         */
        GdipBitmapLockBits: signed(
            'Status GdipBitmapLockBits(GpBitmap *bitmap, '
                + 'const GpRect *rect, UINT flags, PixelFormat format, BitmapData *data)',
            fn(20, onImage((image, [rect, flags, format, data])=>{
                if (!data || !WIC_NAME.has(format >>> 0)
                || (flags & (ImageLockModeRead | ImageLockModeWrite)) === 0)
                {
                    return InvalidParameter;
                }
                if (image.lock)
                {
                    return WrongState;
                }
                let [x, y, width, height] = [0, 0, image.width, image.height];
                if (rect !== 0)
                {
                    [x, y, width, height] = kit.i32s(rect, 4);
                }
                if (x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > image.width
                || y + height > image.height)
                {
                    return InvalidParameter;
                }
                // A conversion into an indexed format from one that is not has no palette to reach.
                if (isIndexed(format >>> 0) && format >>> 0 !== image.format)
                {
                    return InvalidParameter;
                }
                const bits = bitsOf(format >>> 0);
                const user = (flags & ImageLockModeUserInputBuf) !== 0;
                const inPlace = !user && (format >>> 0) === image.format && (x * bits) % 8 === 0;
                let buffer = rowAt(image, y) + x * bits / 8;
                let stride = image.stride;
                if (user)
                {
                    stride = guest.i32(data + 8);
                    buffer = guest.ptr(data + 16);
                }
                else if (!inPlace)
                {
                    stride = Math.ceil(width * bits / 32) * 4;
                    buffer = allocate(stride * height);
                    if (buffer === 0)
                    {
                        return OutOfMemory;
                    }
                }
                const owned = !inPlace && !user;
                try
                {
                    if (!inPlace && (flags & ImageLockModeRead) !== 0)
                    {
                        const dest = { format: format >>> 0, stride, scan0: buffer,
                            palette: image.palette };
                        if (!copyPixels(image, x, y, dest, 0, 0, width, height))
                        {
                            return OutOfMemory;
                        }
                    }
                    guest.set32s(data, [width, height, stride, format]);
                    guest.setPtr(data + 16, buffer);
                    guest.setPtr(data + 16 + pointer, 0);
                    image.lock = { x, y, width, height, flags, format: format >>> 0, buffer, stride,
                        inPlace, owned };
                }
                finally
                {
                    if (owned && !image.lock)
                    {
                        host.free(buffer);
                    }
                }
                return Ok;
            }))),
        /** Status GdipBitmapUnlockBits(GpBitmap *bitmap, BitmapData *data) */
        GdipBitmapUnlockBits: signed(
            'Status GdipBitmapUnlockBits(GpBitmap *bitmap, '
                + 'BitmapData *data)',
            fn(8, onImage((image, [data])=>{
                const lock = image.lock;
                if (!data)
                {
                    return InvalidParameter;
                }
                if (!lock)
                {
                    return WrongState;
                }
                if (!lock.inPlace && (lock.flags & ImageLockModeWrite) !== 0)
                {
                    const source = { scan0: lock.buffer, stride: lock.stride,
                        format: lock.format, palette: image.palette };
                    if (!copyPixels(source, 0, 0, image, lock.x, lock.y, lock.width, lock.height))
                    {
                        return OutOfMemory;
                    }
                }
                if (lock.owned)
                {
                    host.free(lock.buffer);
                }
                image.lock = null;
                return Ok;
            }))),
        /** Status GdipImageRotateFlip(GpImage *image, RotateFlipType type) */
        GdipImageRotateFlip: signed(
            'Status GdipImageRotateFlip(GpImage *image, '
                + 'RotateFlipType type)',
            fn(8, onImage((image, [type])=>{
                if ((type >>> 0) > 7)
                {
                    return InvalidParameter;
                }
                if (image.lock)
                {
                    return WrongState;
                }
                return rotateFlip(image, type >>> 0);
            }))),
        /**
         * Status GdipGetImageThumbnail(GpImage *image, UINT width, UINT height,
         *   GpImage **thumb, GetThumbnailImageAbort callback, void *data)
         *
         * The image scaled to the size (120 by 120 for none), nearest pixel,
         * as 32bpp PARGB.
         */
        GdipGetImageThumbnail: signed(
            'Status GdipGetImageThumbnail(GpImage *image, '
                + 'UINT width, UINT height, GpImage **thumb, GetThumbnailImageAbort callback, '
                + 'void *data)',
            fn(24, onImage((image, [width, height, out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                const w = (width >>> 0) || 120;
                const h = (height >>> 0) || 120;
                const thumb = makeBitmap(w, h, PixelFormat.PARGB32);
                if (!thumb)
                {
                    return OutOfMemory;
                }
                const work = new ByteRange(guest.run);
                try
                {
                    const sample = sampler(image, undefined, 0, 0,
                        image.width, image.height, work);
                    for (let y = 0; y < h; y++)
                    {
                        const sy = Math.min(image.height - 1,
                            Math.floor((y + 0.5) * image.height / h));
                        for (let x = 0; x < w; x++)
                        {
                            const sx = Math.min(image.width - 1,
                                Math.floor((x + 0.5) * image.width / w));
                            guest.set32(thumb.scan0 + (y * w + x) * 4,
                                premultiplyBgra(sample(sx, sy)));
                        }
                    }
                }
                catch (e){
                    dispose(thumb);
                    throw e;
                }
                finally
                {
                    work.dispose();
                }
                return publish(thumb, out);
            }))),
        /** Status GdipImageGetFrameDimensionsCount(GpImage *image, UINT *count): one. */
        GdipImageGetFrameDimensionsCount: signed(
            'Status GdipImageGetFrameDimensionsCount(GpImage *image, '
                + 'UINT *count)',
            fn(8, onImage((_image, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.set32(out, 1);
                return Ok;
            }))),
        /**
         * Status GdipImageGetFrameDimensionsList(GpImage *image, GUID *dimensions, UINT count)
         *
         * Time for a GIF, Page for any other image.
         */
        GdipImageGetFrameDimensionsList: signed(
            'Status GdipImageGetFrameDimensionsList(GpImage *image, '
                + 'GUID *dimensions, UINT count)',
            fn(12, onImage((image, [out, count])=>{
                if (!out || (count >>> 0) !== 1)
                {
                    return InvalidParameter;
                }
                guest.setGuid(out, image.decoded?.dimension ?? FrameDimensionPage);
                return Ok;
            }))),
        /** Status GdipImageGetFrameCount(GpImage *image, const GUID *dimension, UINT *count) */
        GdipImageGetFrameCount: signed(
            'Status GdipImageGetFrameCount(GpImage *image, '
                + 'const GUID *dimension, UINT *count)',
            fn(12, onImage((image, [dimension, out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                const own = image.decoded?.dimension ?? FrameDimensionPage;
                if (dimension !== 0 && clsidAt(dimension) !== own)
                {
                    return InvalidParameter;
                }
                guest.set32(out, image.decoded?.frames.length ?? 1);
                return Ok;
            }))),
        /**
         * Status GdipImageSelectActiveFrame(GpImage *image, const GUID *dimension, UINT index)
         *
         * The frame's pixels into the image, its size and format kept.
         */
        GdipImageSelectActiveFrame: signed(
            'Status GdipImageSelectActiveFrame(GpImage *image, '
                + 'const GUID *dimension, UINT index)',
            fn(12, onImage((image, [dimension, index])=>{
                const own = image.decoded?.dimension ?? FrameDimensionPage;
                if (dimension !== 0 && clsidAt(dimension) !== own)
                {
                    return InvalidParameter;
                }
                const frames = image.decoded?.frames;
                if (!frames)
                {
                    return !index ? Ok : InvalidParameter;
                }
                const frame = frames[index >>> 0];
                if (!frame)
                {
                    return Win32Error;
                }
                if (image.lock)
                {
                    return WrongState;
                }
                try
                {
                    fillFromFrame(image, frame);
                }
                catch (e){
                    return imageFailure(e);
                }
                /** @type {NonNullable<Bitmap['decoded']>} */ (image.decoded).active = index >>> 0;
                return Ok;
            }))),
        /** Status GdipGetPropertyCount(GpImage *image, UINT *count) */
        GdipGetPropertyCount: signed(
            'Status GdipGetPropertyCount(GpImage *image, '
                + 'UINT *count)',
            fn(8, onImage((image, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.set32(out, image.properties?.size ?? 0);
                return Ok;
            }))),
        /** Status GdipGetPropertyIdList(GpImage *image, UINT count, PROPID *list) */
        GdipGetPropertyIdList: signed(
            'Status GdipGetPropertyIdList(GpImage *image, '
                + 'UINT count, PROPID *list)',
            fn(12, onImage((image, [count, out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                if ((count >>> 0) !== (image.properties?.size ?? 0))
                {
                    return InvalidParameter;
                }
                if (image.properties)
                {
                    for (const id of image.properties.keys())
                    {
                        guest.set32(out, id);
                        out += 4;
                    }
                }
                return Ok;
            }))),
        /** Status GdipGetPropertyItemSize(GpImage *image, PROPID id, UINT *size) */
        GdipGetPropertyItemSize: signed(
            'Status GdipGetPropertyItemSize(GpImage *image, '
                + 'PROPID id, UINT *size)',
            fn(12, onImage((image, [id, out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                const item = image.properties?.get(id >>> 0);
                if (!item)
                {
                    return PropertyNotFound;
                }
                guest.set32(out, propertyHeader + item.value.length);
                return Ok;
            }))),
        /** Status GdipGetPropertyItem(GpImage *image, PROPID id, UINT size, PropertyItem *item) */
        GdipGetPropertyItem: signed(
            'Status GdipGetPropertyItem(GpImage *image, PROPID id, '
                + 'UINT size, PropertyItem *item)',
            fn(16, onImage((image, [id, size, out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                const item = image.properties?.get(id >>> 0);
                if (!item)
                {
                    return PropertyNotFound;
                }
                if ((size >>> 0) !== propertyHeader + item.value.length)
                {
                    return InvalidParameter;
                }
                putProperty(out, id >>> 0, item, out + propertyHeader);
                return Ok;
            }))),
        /** Status GdipGetPropertySize(GpImage *image, UINT *totalSize, UINT *count) */
        GdipGetPropertySize: signed(
            'Status GdipGetPropertySize(GpImage *image, '
                + 'UINT *totalSize, UINT *count)',
            fn(12, onImage((image, [total, count])=>{
                if (!total || !count)
                {
                    return InvalidParameter;
                }
                guest.set32(total, propertySize(image.properties));
                guest.set32(count, image.properties?.size ?? 0);
                return Ok;
            }))),
        /**
         * Status GdipGetAllPropertyItems(GpImage *image, UINT totalSize, UINT count,
         *   PropertyItem *items)
         *
         * The items, then their values after the last of them.
         */
        GdipGetAllPropertyItems: signed(
            'Status GdipGetAllPropertyItems(GpImage *image, '
                + 'UINT totalSize, UINT count, PropertyItem *items)',
            fn(16, onImage((image, [total, count, out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                const items = image.properties;
                if ((count >>> 0) !== (items?.size ?? 0) || (total >>> 0) !== propertySize(items))
                {
                    return InvalidParameter;
                }
                if (items)
                {
                    let valueAt = out + propertyHeader * items.size;
                    for (const [id, item] of items)
                    {
                        putProperty(out, id, item, valueAt);
                        out += propertyHeader;
                        valueAt += item.value.length;
                    }
                }
                return Ok;
            }))),
        /** Status GdipSetPropertyItem(GpImage *image, const PropertyItem *item) */
        GdipSetPropertyItem: signed(
            'Status GdipSetPropertyItem(GpImage *image, '
                + 'const PropertyItem *item)',
            fn(8, onImage((image, [item])=>{
                if (!item)
                {
                    return InvalidParameter;
                }
                const length = guest.u32(item + 4);
                const value = guest.ptr(item + (pointer === 8 ? 16 : 12));
                // A copy: the image keeps its property past the call.
                const properties = image.properties ??= new Map();
                properties.set(guest.u32(item), { type: guest.u16(item + 8),
                    value: length === 0 ? new Uint8Array(0) : guest.snapshot(value, length) });
                return Ok;
            }))),
        /** Status GdipRemovePropertyItem(GpImage *image, PROPID id) */
        GdipRemovePropertyItem: signed(
            'Status GdipRemovePropertyItem(GpImage *image, '
                + 'PROPID id)',
            fn(8, onImage((image, [id])=>{
                if (!image.properties?.delete(id >>> 0))
                {
                    return PropertyNotFound;
                }
                if (!image.properties.size)
                {
                    image.properties = null;
                }
                return Ok;
            }))),
        /** Status GdipGetImageDecodersSize(UINT *count, UINT *size) */
        GdipGetImageDecodersSize: signed(
            'Status GdipGetImageDecodersSize(UINT *count, '
                + 'UINT *size)',
            fn(8, ([count, size])=>{
                if (!count || !size)
                {
                    return InvalidParameter;
                }
                guest.set32(count, decoders().length);
                guest.set32(size, codecInfoBytes(decoders(), pointer));
                return Ok;
            })),
        /** Status GdipGetImageDecoders(UINT count, UINT size, ImageCodecInfo *codecs) */
        GdipGetImageDecoders: signed(
            'Status GdipGetImageDecoders(UINT count, UINT size, '
                + 'ImageCodecInfo *codecs)',
            fn(12, ([count, size, out])=>listCodecs(decoders(), count, size,
                out))),
        /** Status GdipGetImageEncodersSize(UINT *count, UINT *size) */
        GdipGetImageEncodersSize: signed(
            'Status GdipGetImageEncodersSize(UINT *count, '
                + 'UINT *size)',
            fn(8, ([count, size])=>{
                if (!count || !size)
                {
                    return InvalidParameter;
                }
                guest.set32(count, encoders().length);
                guest.set32(size, codecInfoBytes(encoders(), pointer));
                return Ok;
            })),
        /** Status GdipGetImageEncoders(UINT count, UINT size, ImageCodecInfo *codecs) */
        GdipGetImageEncoders: signed(
            'Status GdipGetImageEncoders(UINT count, UINT size, '
                + 'ImageCodecInfo *codecs)',
            fn(12, ([count, size, out])=>listCodecs(encoders(), count, size,
                out))),
        /**
         * Status GdipGetEncoderParameterListSize(GpImage *image, const CLSID *encoder,
         *   UINT *size)
         *
         * BMP and PNG take no parameters: GDI+ has no list for them.
         */
        GdipGetEncoderParameterListSize: signed(
            'Status GdipGetEncoderParameterListSize(GpImage *image, '
                + 'const CLSID *encoder, UINT *size)',
            fn(12, ([at, encoder, out])=>{
                if (!get(at) || !encoder || !out)
                {
                    return InvalidParameter;
                }
                return encoders().some(c=>c.clsid === clsidAt(encoder)) ? NotImplemented
                    : FileNotFound;
            })),
        /**
         * Status GdipSaveImageToFile(GpImage *image, const WCHAR *filename,
         *   const CLSID *encoder, const EncoderParameters *params)
         */
        GdipSaveImageToFile: signed(
            'Status GdipSaveImageToFile(GpImage *image, '
                + 'const WCHAR *filename, const CLSID *encoder, const EncoderParameters *params)',
            fn(16, onImage((image, [name, encoder])=>{
                if (!name || !encoder || !host.writeFile)
                {
                    return InvalidParameter;
                }
                const file = encode(image, clsidAt(encoder));
                if (!file)
                {
                    return UnknownImageFormat;
                }
                return host.writeFile(guest.wstr(name, NAME_BYTES), encodedFile(file))
                    ? Ok : Win32Error;
            }))),
        /**
         * Status GdipSaveImageToStream(GpImage *image, IStream *stream,
         *   const CLSID *encoder, const EncoderParameters *params)
         */
        GdipSaveImageToStream: signed(
            'Status GdipSaveImageToStream(GpImage *image, '
                + 'IStream *stream, const CLSID *encoder, const EncoderParameters *params)',
            fn(16, onImage(async(image, [stream, encoder])=>{
                if (!stream || !encoder || !host.streams)
                {
                    return InvalidParameter;
                }
                const file = encode(image, clsidAt(encoder));
                if (!file)
                {
                    return UnknownImageFormat;
                }
                return await host.streams.write(stream, file) < 0 ? Win32Error : Ok;
            }))),
        /** Status GdipImageForceValidation(GpImage *image): decoded already. */
        GdipImageForceValidation: signed(
            'Status GdipImageForceValidation(GpImage *image)',
            fn(4, onImage(()=>Ok))),
        /** Status GdipImageSetAbort(GpImage *image, GdiplusAbort *abort): nothing runs long. */
        GdipImageSetAbort: signed(
            'Status GdipImageSetAbort(GpImage *image, '
                + 'GdiplusAbort *abort)',
            fn(8, onImage(()=>Ok))),
        /**
         * Status GdipBitmapConvertFormat(GpBitmap *bitmap, PixelFormat format,
         *   DitherType dither, PaletteType paletteType, ColorPalette *palette,
         *   REAL alphaThreshold)
         *
         * The pixels in another format, in memory of their own; an indexed
         * one takes the palette given, else the predefined palette of its type.
         */
        GdipBitmapConvertFormat: signed(
            'Status GdipBitmapConvertFormat(GpBitmap *bitmap, '
                + 'PixelFormat format, DitherType dither, PaletteType paletteType, '
                + 'ColorPalette *palette, REAL alphaThreshold)',
            fn(24, onImage((image, [format, , paletteType, palette])=>{
                if (!WIC_NAME.has(format >>> 0))
                {
                    return InvalidParameter;
                }
                if (image.lock)
                {
                    return WrongState;
                }
                let target;
                if (isIndexed(format >>> 0))
                {
                    const count = palette ? guest.u32(palette + 4) : 0;
                    if (count > 1 << bitsOf(format))
                    {
                        return InvalidParameter;
                    }
                    const entries = palette ? paletteEntries(palette, count)
                        : predefinedPalette(paletteType | 0, false)
                            ?? defaultPalette(format >>> 0).entries;
                    target = { flags: 0, entries };
                }
                const copy = copyArea(image, 0, 0, image.width, image.height, format >>> 0, target);
                if (!copy)
                {
                    return OutOfMemory;
                }
                if (image.owned)
                {
                    host.free(image.scan0);
                }
                Object.assign(image, { format: copy.format, scan0: copy.scan0, stride: copy.stride,
                    owned: true, palette: copy.palette });
                return Ok;
            }))),
        /**
         * Status GdipCreateBitmapFromResource(HINSTANCE instance, const WCHAR *name,
         *   GpBitmap **bitmap): the module's bitmap resource, through LoadBitmap.
         */
        GdipCreateBitmapFromResource: signed(
            'Status GdipCreateBitmapFromResource(HINSTANCE instance, '
                + 'const WCHAR *name, GpBitmap **bitmap)',
            fn(12, ([instance, name, out])=>{
                if (!name || !out || !host.user32 || !host.gdi32)
                {
                    return InvalidParameter;
                }
                const hbm = host.user32('LoadBitmapW', [instance, name]) >>> 0;
                if (hbm === 0)
                {
                    return InvalidParameter;
                }
                const image = fromHbitmap(hbm);
                host.gdi32('DeleteObject', [hbm]);
                return image ? publish(image, out) : InvalidParameter;
            })),
        /** Status GdipBitmapGetHistogramSize(HistogramFormat format, UINT *entries): 256. */
        GdipBitmapGetHistogramSize: signed(
            'Status GdipBitmapGetHistogramSize(HistogramFormat format, '
                + 'UINT *entries)',
            fn(8, ([, out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.set32(out, 256);
                return Ok;
            })),
        /**
         * Status GdipBitmapGetHistogram(GpBitmap *bitmap, HistogramFormat format,
         *   UINT entries, UINT *ch0, UINT *ch1, UINT *ch2, UINT *ch3)
         *
         * A count of each value of each channel the format names: A, R, G, B
         * (premultiplied for PARGB), R, G, B, grey, or one of them alone.
         */
        GdipBitmapGetHistogram: signed(
            'Status GdipBitmapGetHistogram(GpBitmap *bitmap, HistogramFormat format, '
                + 'UINT entries, UINT *ch0, UINT *ch1, UINT *ch2, UINT *ch3)',
            fn(28, onImage((image, [format, entries, ...channels])=>{
                const kind = format >>> 0;
                const needs = [4, 4, 3, 1, 1, 1, 1, 1][kind];
                if (needs === undefined || (entries >>> 0) !== 256
                || channels.slice(0, needs).some(c=>!c)
                || channels.slice(needs).some(c=>c !== 0))
                {
                    return InvalidParameter;
                }
                const counts = Array.from({ length: needs }, ()=>new Uint32Array(256));
                const read = bgraRows(image, 0, image.width);
                for (let y = 0; y < image.height; y++)
                {
                    const row = rowFields(read(y));
                    for (let i = 0; i < row.byteLength; i += 4)
                    {
                        if (kind >= 4)
                        {
                            counts[0][row.getUint8(i + kind - 4)]++;
                            continue;
                        }
                        const b = row.getUint8(i);
                        const g = row.getUint8(i + 1);
                        const r = row.getUint8(i + 2);
                        const a = row.getUint8(i + 3);
                        if (kind === 3)
                        {
                            counts[0][Math.round(0.299 * r + 0.587 * g + 0.114 * b)]++;
                            continue;
                        }
                        const first = kind === 2 ? 0 : 1;
                        if (first)
                        {
                            counts[0][a]++;
                        }
                        counts[first][kind === 1 ? Math.round(r * a / 255) : r]++;
                        counts[first + 1][kind === 1 ? Math.round(g * a / 255) : g]++;
                        counts[first + 2][kind === 1 ? Math.round(b * a / 255) : b]++;
                    }
                }
                counts.forEach((count, c)=>guest.setBytes(channels[c],
                    new Uint8Array(count.buffer)));
                return Ok;
            }))),
    };

    /**
     * The codecs into the caller's buffer: its count and size exactly those
     * the matching Size call answered, else GenericError.
     *
     * @param {import('./codecs.js').Codec[]} codecs @param {number} count
     * @param {number} size @param {number} out
     */
    function listCodecs(codecs, count, size, out){
        if (!out || (count >>> 0) !== codecs.length
            || (size >>> 0) !== codecInfoBytes(codecs, pointer))
        {
            return GenericError;
        }
        writeCodecInfos(codecs, out, guest);
        return Ok;
    }

    return {
        functions,
        get,
        readBgra,
        sampler,
        writeBgra,
        editBgra,
        dibSection,
        /**
         * A new bitmap of `format`, its handle; 0 when no memory was left.
         *
         * @param {number} width @param {number} height @param {number} format
         * @param {number} [dpiX] @param {number} [dpiY]
         */
        create: (width, height, format, dpiX = 96, dpiY = 96)=>{
            const image = makeBitmap(width, height, format);
            if (!image)
            {
                return 0;
            }
            image.dpiX = dpiX;
            image.dpiY = dpiY;
            return kit.add('image', image);
        },
        /** A copy of an image in memory of its own, its handle; 0 for none. @param {number} at */
        clone: at=>{
            const image = get(at);
            const copy = image && copyArea(image, 0, 0, image.width, image.height, image.format);
            return copy ? kit.add('image', copy) : 0;
        },
        /** @param {number} at */
        size: at=>{
            const image = get(at);
            return image ? { width: image.width, height: image.height } : null;
        },
    };
}
