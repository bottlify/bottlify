/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The picture a cursor or icon handle stands for, as the page is shown it:
 * four bytes a pixel, blue, green, red and alpha, top row first.
 *
 * A cursor is two masks: AND says where the screen shows through, XOR what is
 * drawn there. Where AND keeps the screen the screen is XORed with the colour
 * -- a page cannot XOR what lies beneath a picture, so such a pixel is drawn
 * black, as opaque as the colour changes the screen: XOR white, the inversion
 * an I-beam is drawn with, opaque; the near-black a colour cursor leaves
 * under its mask, clear. A 32-bit image with any alpha in it is drawn by its
 * alpha, and its AND mask is not read.
 */

import { PngError, readPng } from '../../media/internal/png.js';

/**
 * @typedef {Object} CursorPicture
 * @property {number} width
 * @property {number} height
 * @property {{ x: number, y: number }} hotSpot
 * @property {Uint8Array} bgra
 */

/** A DIB's header, and the only compression an icon or cursor image uses here. */
const BITMAPINFOHEADER_SIZE = 40;
const BI_RGB = 0;
/** No icon or cursor image is larger than this each way. */
const MAX_SIDE = 256;
/** A group directory's header and each of its entries. */
const GROUP_HEADER_SIZE = 6;
const GROUP_ENTRY_SIZE = 14;

/**
 * Writes one pixel from the two masks' answer and the colour XOR carries.
 *
 * @param {Uint8Array} out @param {number} at @param {boolean} screen  AND's bit
 * @param {number} b @param {number} g @param {number} r
 */
function putMasked(out, at, screen, b, g, r){
    if (!screen)
    {
        out[at] = b;
        out[at + 1] = g;
        out[at + 2] = r;
        out[at + 3] = 255;
        return;
    }
    // Opaque black for every non-zero colour put a box around a colour
    // cursor whose masked pixels hold a dark grey rather than black: Windows
    // draws those as the screen XOR (4, 4, 4), which is the screen.
    // The destination is zeroed and each pixel is written once.
    out[at + 3] = Math.max(b, g, r);
}

/** @typedef {Uint8Array | import('../../../system/port.js').GuestFields} ImageBytes */

/** @param {ImageBytes} bytes */
function fieldsOf(bytes){
    return bytes instanceof Uint8Array
        ? new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength) : bytes;
}

/** @param {ImageBytes | null} pixels @param {number} at */
function pixelByte(pixels, at){
    return pixels instanceof Uint8Array ? pixels[at] : pixels?.getUint8(at) ?? 0;
}

/**
 * A cursor made from two monochrome planes, as CreateCursor takes them: rows
 * top first, each padded to a WORD.
 *
 * @param {number} width @param {number} height
 * @param {Uint8Array} and @param {ImageBytes | null} xor
 * @returns {Uint8Array}
 */
export function planesToBgra(width, height, and, xor){
    const stride = ((width + 15) >>> 4) * 2;
    const out = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++)
    {
        for (let x = 0; x < width; x++)
        {
            const at = y * stride + (x >>> 3);
            const bit = 7 - (x & 7);
            const white = ((pixelByte(xor, at) >>> bit) & 1) !== 0 ? 255 : 0;
            putMasked(out, (y * width + x) * 4, ((and[at] >>> bit) & 1) !== 0,
                white, white, white);
        }
    }
    return out;
}

/** The sixteen colours a four-bit device-dependent bitmap indexes, as r, g, b. */
const SIXTEEN_COLOURS = Object.freeze([
    [0, 0, 0], [128, 0, 0], [0, 128, 0], [128, 128, 0], [0, 0, 128], [128, 0, 128],
    [0, 128, 128], [192, 192, 192], [128, 128, 128], [255, 0, 0], [0, 255, 0], [255, 255, 0],
    [0, 0, 255], [255, 0, 255], [0, 255, 255], [255, 255, 255],
]);

/**
 * CreateIcon combines a monochrome AND plane with a device-dependent
 * XOR bitmap. Both have rows top first, padded to a WORD.
 * @param {number} width @param {number} height @param {number} depth
 * @param {Uint8Array} and @param {ImageBytes | null} xor
 * @param {Uint8Array | null} [colour] Unmasked BGRX pixels kept by the icon.
 * @returns {Uint8Array}
 */
export function ddbToBgra(width, height, depth, and, xor, colour = null){
    if (depth === 1)
    {
        return planesToBgra(width, height, and, xor);
    }
    const maskStride = ((width + 15) >>> 4) * 2;
    const stride = ((width * depth + 15) >>> 4) * 2;
    const out = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++)
    {
        const row = y * stride;
        for (let x = 0; x < width; x++)
        {
            let b;
            let g;
            let r;
            if (depth >= 24)
            {
                const at = row + x * (depth >>> 3);
                b = pixelByte(xor, at);
                g = pixelByte(xor, at + 1);
                r = pixelByte(xor, at + 2);
            }
            else if (depth === 16)
            {
                const at = row + x * 2;
                const value = pixelByte(xor, at) | pixelByte(xor, at + 1) << 8;
                b = (value & 31) << 3;
                g = (value >>> 5 & 31) << 3;
                r = (value >>> 10 & 31) << 3;
            }
            else if (depth === 4)
            {
                const byte = pixelByte(xor, row + (x >>> 1));
                [r, g, b] = SIXTEEN_COLOURS[(x & 1) === 0 ? byte >>> 4 : byte & 15];
            }
            else
            {
                // ponytail: device palette indices are approximated as grey.
                r = g = b = pixelByte(xor, row + x);
            }
            const to = (y * width + x) * 4;
            if (colour)
            {
                colour[to] = b;
                colour[to + 1] = g;
                colour[to + 2] = r;
            }
            const bit = 7 - (x & 7);
            putMasked(out, to, ((and[y * maskStride + (x >>> 3)] >>> bit) & 1) !== 0, b, g, r);
        }
    }
    return out;
}

/** The first dword of a PNG file: an entry of an icon since Windows Vista may be one. */
const PNG = 0x474e5089;

/**
 * The image of one icon or cursor entry, a PNG or a DIB with its mask; null for one this
 * cannot read.
 *
 * @param {ImageBytes} bytes
 * @returns {{ width: number, height: number, bgra: Uint8Array } | null}
 */
export function iconImage(bytes){
    const view = fieldsOf(bytes);
    if (view.byteLength < 4 || view.getUint32(0, true) !== PNG)
    {
        return dibToBgra(bytes);
    }
    try
    {
        const { width, height, bgra } = readPng(bytes instanceof Uint8Array ? bytes
            : Uint8Array.from({ length: view.byteLength }, (_, at)=>view.getUint8(at)));
        return { width, height, bgra };
    }
    catch (e){
        if (e instanceof PngError)
        {
            return null;
        }
        throw e;
    }
}

/**
 * The image of one icon or cursor entry: a BITMAPINFOHEADER whose height
 * counts both masks, a colour table for 8 bits or fewer, the XOR bitmap and
 * the AND mask, both bottom row first. Null for a form it cannot read -- a
 * compression, a depth -- which the page then shows as its own cursor.
 *
 * @param {ImageBytes} bytes
 * @returns {{ width: number, height: number, bgra: Uint8Array } | null}
 */
export function dibToBgra(bytes){
    if (bytes.byteLength < BITMAPINFOHEADER_SIZE)
    {
        return null;
    }
    const view = fieldsOf(bytes);
    const headerSize = view.getUint32(0, true);
    const width = view.getInt32(4, true);
    const height = view.getInt32(8, true) / 2;
    const depth = view.getUint16(14, true);
    if (headerSize < BITMAPINFOHEADER_SIZE || headerSize > bytes.byteLength
        || view.getUint32(16, true) !== BI_RGB || ![1, 4, 8, 24, 32].includes(depth)
        || width <= 0 || width > MAX_SIDE || height <= 0 || height > MAX_SIDE
        || !Number.isInteger(height))
    {
        return null;
    }
    const colours = depth <= 8 ? view.getUint32(32, true) || 1 << depth : 0;
    const xorAt = headerSize + colours * 4;
    const xorStride = ((width * depth + 31) >>> 5) * 4;
    const andAt = xorAt + xorStride * height;
    const andStride = ((width + 31) >>> 5) * 4;
    if (andAt > bytes.byteLength)
    {
        return null;
    }
    let alpha = false;
    if (depth === 32)
    {
        for (let at = xorAt + 3; at < andAt && !alpha; at += 4)
        {
            alpha = view.getUint8(at) !== 0;
        }
    }
    const out = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++)
    {
        const row = xorAt + (height - 1 - y) * xorStride;
        const maskRow = andAt + (height - 1 - y) * andStride;
        for (let x = 0; x < width; x++)
        {
            const to = (y * width + x) * 4;
            const bit = x * depth;
            const colour = depth >= 24
                ? row + (bit >>> 3)
                : headerSize + Math.min((view.getUint8(row + (bit >>> 3))
                    >>> (8 - depth - (bit & 7)))
                    & ((1 << depth) - 1), colours - 1) * 4;
            const b = view.getUint8(colour);
            const g = view.getUint8(colour + 1);
            const r = view.getUint8(colour + 2);
            if (alpha)
            {
                out[to] = b;
                out[to + 1] = g;
                out[to + 2] = r;
                out[to + 3] = view.getUint8(colour + 3);
                continue;
            }
            const mask = maskRow + (x >>> 3);
            const screen = mask < bytes.byteLength
                && ((view.getUint8(mask) >>> (7 - (x & 7))) & 1) !== 0;
            putMasked(out, to, screen, b, g, r);
        }
    }
    return { width, height, bgra: out };
}

/**
 * The picture of a cursor file. A .cur file is a directory of entries, each
 * a hot spot and the offset of a cursor image (the layout of an icon file,
 * where the hot spot is the colour planes and bits a pixel); of the images
 * it offers, the deepest of the size asked for, else the first. A .ani file
 * is a RIFF list of frames, each of them a .cur file: the first frame stands
 * for it, the page showing no animation. Null for a file that is neither or
 * whose image this cannot read.
 *
 * @param {Uint8Array} bytes @param {number} size  The cursor size the system asks for.
 * @returns {CursorPicture | null}
 */
export function cursorFilePicture(bytes, size){
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const tag = (/** @type {number} */ at)=>String.fromCharCode(...bytes.subarray(at, at + 4));
    if (bytes.length >= 12 && tag(0) === 'RIFF' && tag(8) === 'ACON')
    {
        const frame = firstFrame(bytes, 12, bytes.length, tag, view);
        return frame ? cursorFilePicture(frame, size) : null;
    }
    // An icon file loads as a cursor too, its entry's two words read as the
    // hot spot, as LoadImage loads one with IMAGE_CURSOR (Wine's cursoricon
    // test_LoadImage).
    return directoryPicture(bytes, size, 2) ?? directoryPicture(bytes, size, 1);
}

/**
 * The picture of an icon file, as LoadImage loads one with LR_LOADFROMFILE:
 * the directory of a .cur file with the icon's type, each entry's planes and
 * bits a pixel where a cursor's hot spot is; of its images the deepest of
 * the size asked for, else the first. Its hot spot is its middle, as an
 * icon's is. Null for a file that is no icon or whose image this cannot read.
 *
 * @param {Uint8Array} bytes @param {number} size  The icon size asked for.
 * @returns {CursorPicture | null}
 */
export function iconFilePicture(bytes, size){
    const picture = directoryPicture(bytes, size, 1);
    return picture ? { ...picture, hotSpot: { x: picture.width >> 1, y: picture.height >> 1 } }
        : null;
}

/**
 * An icon or cursor directory's chosen image (`type` 1 for an icon, 2 for a
 * cursor), the hot spot its entry gives.
 *
 * @param {Uint8Array} bytes @param {number} size @param {number} type
 * @returns {CursorPicture | null}
 */
function directoryPicture(bytes, size, type){
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ENTRY = 16;
    if (bytes.length < GROUP_HEADER_SIZE || view.getUint16(0, true) !== 0
        || view.getUint16(2, true) !== type)
    {
        return null;
    }
    const count = Math.min(view.getUint16(4, true),
        Math.floor((bytes.length - GROUP_HEADER_SIZE) / ENTRY));
    let chosen = -1;
    let chosenDepth = -1;
    for (let index = 0; index < count; index++)
    {
        const at = GROUP_HEADER_SIZE + index * ENTRY;
        const width = bytes[at] || MAX_SIDE;
        const depth = view.getUint16(at + 6, true);
        if (chosen < 0)
        {
            chosen = at;
        }
        if (width === size && depth > chosenDepth)
        {
            chosen = at;
            chosenDepth = depth;
        }
    }
    if (chosen < 0)
    {
        return null;
    }
    const length = view.getUint32(chosen + 8, true);
    const offset = view.getUint32(chosen + 12, true);
    if (offset > bytes.length || length > bytes.length - offset)
    {
        return null;
    }
    const picture = iconImage(bytes.subarray(offset, offset + length));
    return picture
        ? { ...picture, hotSpot: { x: view.getUint16(chosen + 4, true),
            y: view.getUint16(chosen + 6, true) } }
        : null;
}

/**
 * The first 'icon' chunk of a RIFF animated cursor, looked for inside the
 * LIST chunks too.
 *
 * @param {Uint8Array} bytes @param {number} from @param {number} to
 * @param {(at: number) => string} tag @param {DataView} view
 * @returns {Uint8Array | null}
 */
function firstFrame(bytes, from, to, tag, view){
    for (let at = from; at + 8 <= to;)
    {
        const length = view.getUint32(at + 4, true);
        const end = Math.min(at + 8 + length, to);
        if (tag(at) === 'icon')
        {
            return bytes.subarray(at + 8, end);
        }
        if (tag(at) === 'LIST')
        {
            const inner = firstFrame(bytes, at + 12, end, tag, view);
            if (inner)
            {
                return inner;
            }
        }
        at = end + (length & 1);
    }
    return null;
}

/**
 * The id of the image a group directory (RT_GROUP_CURSOR or RT_GROUP_ICON)
 * offers nearest the size asked for, the deepest of those; null for an empty
 * or short directory.
 *
 * @param {ImageBytes} bytes @param {boolean} cursor @param {number} size
 * @returns {number | null}
 */
export function groupImageId(bytes, cursor, size){
    if (bytes.byteLength < GROUP_HEADER_SIZE)
    {
        return null;
    }
    const view = fieldsOf(bytes);
    const count = Math.min(view.getUint16(4, true),
        Math.floor((bytes.byteLength - GROUP_HEADER_SIZE) / GROUP_ENTRY_SIZE));
    /** @type {number | null} */
    let chosen = null;
    let chosenDepth = -1;
    let away = Infinity;
    for (let index = 0; index < count; index++)
    {
        const at = GROUP_HEADER_SIZE + index * GROUP_ENTRY_SIZE;
        // A cursor's entry names its width in a WORD; an icon's in a BYTE,
        // where 0 means 256.
        const width = cursor ? view.getUint16(at, true) : view.getUint8(at) || MAX_SIDE;
        const depth = view.getUint16(at + 6, true);
        const id = view.getUint16(at + 12, true);
        const off = Math.abs(width - size);
        if (off < away || (off === away && depth > chosenDepth))
        {
            chosen = id;
            chosenDepth = depth;
            away = off;
        }
    }
    return chosen;
}
