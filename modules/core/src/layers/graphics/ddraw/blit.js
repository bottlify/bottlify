/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Blt and BltFast over surfaces that live in guest memory.
 *
 * A DirectDraw surface is bytes at an address with a pitch, and nothing here
 * assumes more: two surfaces may share an allocation or not, and a surface may
 * be blitted onto itself with the rectangles overlapping. The source rectangle
 * is therefore read in full before a single destination pixel is written,
 * which is the one traversal that is right whatever the overlap and whatever
 * the stretch -- a direction-chosen copy cannot cope with one source pixel
 * feeding several destination pixels.
 *
 * Stretching samples by flooring, `src + floor(index * srcExtent / destExtent)`,
 * the rule `graphics/gdi` uses; the two blitters must not disagree about which
 * texel a magnified pixel shows. A copy between two RGB formats re-encodes
 * every channel, and a DXTn source is decompressed into the destination's RGB
 * format, as the runtime does for a compressed picture copied into a texture
 * the device can sample; any other pair of formats is refused rather than
 * guessed at.
 */

import {
    DDBLTFAST_DESTCOLORKEY, DDBLTFAST_SRCCOLORKEY, DDBLTFX_MIRRORLEFTRIGHT, DDBLTFX_MIRRORUPDOWN,
    DDBLT_COLORFILL, DDBLT_DDFX, DDBLT_DEPTHFILL, DDBLT_KEYDEST, DDBLT_KEYDESTOVERRIDE,
    DDBLT_KEYSRC, DDBLT_KEYSRCOVERRIDE, DDBLT_ROP, DDERR_INVALIDPARAMS, DDERR_INVALIDRECT,
    DDERR_NORASTEROPHW, DDERR_UNSUPPORTED, DD_OK, ROP,
} from './constants.js';
import { compressedBytes, decodeS3tc, encodeS3tc } from '../../media/internal/s3tc.js';

/**
 * @typedef {Object} BlitSurface
 * @property {number} buffer          Guest address of row zero.
 * @property {number} pitch           Bytes per row.
 * @property {number} width
 * @property {number} height
 * @property {number} bytesPerPixel   1, 2, 3 or 4; three only as the source of a
 *     copy that converts the format.
 * @property {number} [keyMask]       The bits a colour key compares; the whole pixel if absent.
 * @property {boolean} [depth]        A depth buffer, which holds no colour to fill.
 * @property {number} [depthMask]     A depth buffer's depth bits; the whole pixel if absent.
 * @property {import('../../media/internal/s3tc.js').S3tcKind} [compressed]
 *     A DXTn surface's block kind: its bytes are blocks from `buffer` on, not rows.
 * @property {{ red: number, green: number, blue: number, alpha: number }} [channels]
 *     An RGB surface's channel masks (`alpha` 0 where it has none): what a
 *     copy between two formats converts by. Absent for any other format.
 */

/**
 * @typedef {Object} Rect
 * @property {number} left
 * @property {number} top
 * @property {number} right
 * @property {number} bottom
 */

/**
 * @typedef {Object} ColorKey
 * @property {number} low
 * @property {number} high
 */

/**
 * @typedef {Object} BlitMemory
 * @property {(address: number, length: number) => Uint8Array} readMemory
 * @property {(address: number, bytes: Uint8Array) => void} writeMemory
 * @property {(address: number, length: number) => Uint8Array} windowMemory
 *     The bytes themselves rather than a copy, valid until the guest runs:
 *     what a blit reads its rectangles through. Required: a copy in its place
 *     was a fallback no run took and every blit would pay.
 */

/** @param {BlitSurface} surface */
const pixelMask = surface=>(surface.bytesPerPixel === 4
    ? 0xffffffff
    : (1 << (surface.bytesPerPixel * 8)) - 1);

/** @param {Rect | null | undefined} rect @param {BlitSurface} surface @returns {Rect} */
const wholeOf = (rect, surface)=>rect
    ?? { left: 0, top: 0, right: surface.width, bottom: surface.height };

/** @param {Rect} rect @param {BlitSurface} surface */
const rectFits = (rect, surface)=>rect.left >= 0 && rect.top >= 0
    && rect.right <= surface.width && rect.bottom <= surface.height
    && rect.left < rect.right && rect.top < rect.bottom;

/**
 * @param {number} value @param {ColorKey | undefined} key
 * @param {BlitSurface} surface the one whose pixel the value is
 */
const keyed = (value, key, surface)=>{
    if (key === undefined)
    {
        return false;
    }
    const mask = surface.keyMask ?? 0xffffffff;
    const bits = (value & mask) >>> 0;
    return bits >= ((key.low & mask) >>> 0) && bits <= ((key.high & mask) >>> 0);
};

/** @param {Rect[] | undefined} clipList @param {number} x @param {number} y */
const clippedOut = (clipList, x, y)=>{
    if (clipList === undefined || clipList.length === 0)
    {
        return false;
    }
    for (let index = 0; index < clipList.length; index++)
    {
        const rect = clipList[index];
        if (x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom)
        {
            return false;
        }
    }
    return true;
};

/**
 * A rectangle's rows of a surface, from the first byte of its top row to the
 * last of its bottom one, through a window where the memory has one.
 *
 * @param {BlitMemory} memory @param {BlitSurface} surface @param {Rect} rect
 */
const spanOf = (memory, surface, rect)=>{
    const bpp = surface.bytesPerPixel;
    const address = surface.buffer + rect.top * surface.pitch + rect.left * bpp;
    const length = (rect.bottom - rect.top - 1) * surface.pitch + (rect.right - rect.left) * bpp;
    return memory.windowMemory(address, length);
};

/**
 * The pixel of `bpp` little-endian bytes at `at`.
 *
 * @param {Uint8Array} bytes @param {number} at @param {number} bpp
 */
const pixelAt = (bytes, at, bpp)=>{
    if (bpp === 4)
    {
        return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24))
            >>> 0;
    }
    return bpp === 2 ? bytes[at] | (bytes[at + 1] << 8) : bytes[at];
};

/**
 * Where a blit works between reading and writing, kept from call to call in
 * the run's cache (`cache/scratch.js`), so a blit costs no allocation - a
 * program blits its whole screen every frame, a sprite is dozens of rows and
 * a screen hundreds: the source rectangle (`snapshot`), it re-encoded into the
 * destination's format (`converted`), a DXTn source's texels (`decoded`) and
 * the destination row being built (`row`). Four scratches, since one call
 * holds all four at once.
 *
 * @typedef {{ snapshot: Scratch, converted: Scratch, decoded: Scratch, row: Scratch }} BlitRooms
 * @typedef {import('../../cache/scratch.js').Scratch} Scratch
 */

/**
 * A blitter's rooms, its scratches taken from `scratch`: one set a DirectDraw
 * seam, which blits one call at a time.
 *
 * @param {(name: string) => Scratch} scratch
 * @returns {BlitRooms}
 */
export const blitRooms = scratch=>({ snapshot: scratch('blit/snapshot'),
    converted: scratch('blit/converted'), decoded: scratch('blit/decoded'),
    row: scratch('blit/row') });

/**
 * The rooms a blit works in: the run's, which every caller hands.
 *
 * @param {BlitRooms | undefined} rooms
 * @returns {BlitRooms}
 */
const roomsOf = rooms=>{
    if (!rooms)
    {
        throw new TypeError('a blit is handed its rooms (blitRooms) from the run cache');
    }
    return rooms;
};

/**
 * @param {BlitMemory} memory
 * @param {BlitSurface} surface
 * @param {number} y
 * @param {number} x
 * @param {number} count
 * @returns {Uint32Array} the pixel values, little-endian words of the surface's width
 */
function readRow(memory, surface, y, x, count){
    const bpp = surface.bytesPerPixel;
    const bytes = memory.readMemory(surface.buffer + y * surface.pitch + x * bpp, count * bpp);
    const out = new Uint32Array(count);
    for (let index = 0; index < count; index++)
    {
        let value = 0;
        for (let byte = bpp - 1; byte >= 0; byte--)
        {
            value = (value << 8) | bytes[index * bpp + byte];
        }
        out[index] = value >>> 0;
    }
    return out;
}

/**
 * @param {BlitMemory} memory
 * @param {BlitSurface} surface
 * @param {number} y
 * @param {number} x
 * @param {Uint32Array} values
 */
function writeRow(memory, surface, y, x, values){
    const bpp = surface.bytesPerPixel;
    const bytes = new Uint8Array(values.length * bpp);
    for (let index = 0; index < values.length; index++)
    {
        for (let byte = 0; byte < bpp; byte++)
        {
            bytes[index * bpp + byte] = (values[index] >>> (byte * 8)) & 0xff;
        }
    }
    memory.writeMemory(surface.buffer + y * surface.pitch + x * bpp, bytes);
}

/** @param {BlitMemory} memory @param {BlitSurface} surface @param {number} x @param {number} y */
export function readPixel(memory, surface, x, y){
    return readRow(memory, surface, y, x, 1)[0];
}

/**
 * @param {BlitMemory} memory @param {BlitSurface} surface
 * @param {number} x @param {number} y @param {number} value
 */
export function writePixel(memory, surface, x, y, value){
    writeRow(memory, surface, y, x, Uint32Array.of((value & pixelMask(surface)) >>> 0));
}

/**
 * The one loop every blit is: for each destination row, a source of pixels
 * (a row of the snapshot, or a constant), and the keys and clip deciding
 * which land. Each row is built whole -- a pixel that does not land keeps what
 * the destination held -- and written back in one piece.
 *
 * @param {Object} job
 * @param {BlitMemory} job.memory
 * @param {BlitSurface} job.dest
 * @param {Rect} job.destRect
 * @param {number} job.fill   The constant, where `src` is absent.
 * @param {BlitSurface} [job.src]  Whose pixels the snapshot holds, for the source key.
 * @param {Rect} [job.srcRect]     The snapshot's extent, which a stretch samples by.
 * @param {ColorKey} [job.srcColorKey]
 * @param {ColorKey} [job.destColorKey]
 * @param {Rect[]} [job.clipList]
 * @param {number} [job.mirror]  DDBLTFX_MIRRORLEFTRIGHT and DDBLTFX_MIRRORUPDOWN, of the source
 * @param {Uint8Array} [job.held]  The source rectangle's pixels, row after row (`snapshot`).
 * @param {BlitRooms} job.rooms
 */
function transfer(job){
    const { memory, dest, destRect, src, srcColorKey, destColorKey, clipList } = job;
    const mirror = job.mirror ?? 0;
    if (destColorKey === undefined && (clipList === undefined || clipList.length === 0)
        && mirror === 0 && transferWhole(job))
    {
        return;
    }
    const bpp = dest.bytesPerPixel;
    const width = destRect.right - destRect.left;
    const height = destRect.bottom - destRect.top;
    const mask = pixelMask(dest);
    const current = spanOf(memory, dest, destRect);
    const row = job.rooms.row.bytes(width * bpp);
    const srcRect = job.srcRect;
    const srcWidth = srcRect ? srcRect.right - srcRect.left : width;
    const srcHeight = srcRect ? srcRect.bottom - srcRect.top : height;
    const held = /** @type {Uint8Array} */ (job.held);
    for (let r = 0; r < height; r++)
    {
        const y = destRect.top + r;
        const from = r * dest.pitch;
        const across = srcHeight === height ? r : Math.floor((r * srcHeight) / height);
        const sampledRow = (mirror & DDBLTFX_MIRRORUPDOWN) !== 0 ? srcHeight - 1 - across : across;
        for (let column = 0; column < width; column++)
        {
            const at = from + column * bpp;
            let value = job.fill;
            if (src)
            {
                const along = srcWidth === width ? column : Math.floor((column * srcWidth) / width);
                const sampledColumn = (mirror & DDBLTFX_MIRRORLEFTRIGHT) !== 0
                    ? srcWidth - 1 - along : along;
                value = pixelAt(held, (sampledRow * srcWidth + sampledColumn) * bpp, bpp);
            }
            value = (value & mask) >>> 0;
            const out = column * bpp;
            if ((src && keyed(value, srcColorKey, src))
                || (destColorKey !== undefined
                    && !keyed(pixelAt(current, at, bpp), destColorKey, dest))
                || clippedOut(clipList, destRect.left + column, y))
            {
                for (let byte = 0; byte < bpp; byte++)
                {
                    row[out + byte] = current[at + byte];
                }
                continue;
            }
            for (let byte = 0; byte < bpp; byte++)
            {
                row[out + byte] = (value >>> (byte * 8)) & 0xff;
            }
        }
        memory.writeMemory(dest.buffer + y * dest.pitch + destRect.left * bpp, row);
    }
}

/**
 * `transfer` where every pixel of the rectangle is the destination's to
 * write -- no destination key, no clipper -- and nothing is stretched: a
 * fill, a copy, and a copy under a source key, a row at a time rather than a
 * byte at a time. The same bytes land as the general loop's, and a blit it
 * does not cover (three bytes a pixel, a stretch) is left to that loop.
 *
 * @param {Parameters<typeof transfer>[0]} job
 * @returns {boolean} whether it was done here
 */
function transferWhole(job){
    const { memory, dest, destRect, src, srcColorKey } = job;
    const bpp = dest.bytesPerPixel;
    const width = destRect.right - destRect.left;
    const height = destRect.bottom - destRect.top;
    const srcRect = job.srcRect;
    if (bpp === 3 || (src && srcRect && (srcRect.right - srcRect.left !== width
        || srcRect.bottom - srcRect.top !== height)))
    {
        return false;
    }
    const rowLength = width * bpp;
    const at = (/** @type {number} */ y)=>dest.buffer + y * dest.pitch + destRect.left * bpp;
    const row = job.rooms.row.bytes(rowLength);
    if (!src)
    {
        const fill = (job.fill & pixelMask(dest)) >>> 0;
        for (let column = 0; column < rowLength; column += bpp)
        {
            for (let byte = 0; byte < bpp; byte++)
            {
                row[column + byte] = (fill >>> (byte * 8)) & 0xff;
            }
        }
        for (let y = destRect.top; y < destRect.bottom; y++)
        {
            memory.writeMemory(at(y), row);
        }
        return true;
    }
    const held = /** @type {Uint8Array} */ (job.held);
    if (srcColorKey === undefined && dest.pitch === rowLength)
    {
        memory.writeMemory(at(destRect.top), held);
        return true;
    }
    if (srcColorKey === undefined)
    {
        for (let r = 0; r < height; r++)
        {
            memory.writeMemory(at(destRect.top + r),
                held.subarray(r * rowLength, (r + 1) * rowLength));
        }
        return true;
    }
    // A pixel of the source key keeps what the destination held; the rest
    // of the row is the source's.
    const keyMask = src.keyMask ?? 0xffffffff;
    const low = (srcColorKey.low & keyMask) >>> 0;
    const high = (srcColorKey.high & keyMask) >>> 0;
    const current = spanOf(memory, dest, destRect);
    const words = bpp === 4 ? new Uint32Array(held.buffer, held.byteOffset, held.length >>> 2)
        : bpp === 2 ? new Uint16Array(held.buffer, held.byteOffset, held.length >>> 1) : held;
    const into = bpp === 4 ? new Uint32Array(row.buffer, row.byteOffset, width)
        : bpp === 2 ? new Uint16Array(row.buffer, row.byteOffset, width) : row;
    for (let r = 0; r < height; r++)
    {
        const from = r * dest.pitch;
        row.set(current.subarray(from, from + rowLength));
        const first = r * width;
        for (let column = 0; column < width; column++)
        {
            const value = words[first + column];
            const bits = (value & keyMask) >>> 0;
            if (bits < low || bits > high)
            {
                into[column] = value;
            }
        }
        memory.writeMemory(at(destRect.top + r), row);
    }
    return true;
}

/**
 * The source rectangle, read into the snapshot before anything is written,
 * row after row with no pitch between them. The snapshot is what makes a
 * self-overlapping blit and a stretched one the same loop.
 *
 * @param {BlitMemory} memory @param {BlitSurface} src @param {Rect} rect
 * @param {BlitRooms} rooms
 * @returns {Uint8Array} the snapshot
 */
function snapshot(memory, src, rect, rooms){
    const bpp = src.bytesPerPixel;
    const rowLength = (rect.right - rect.left) * bpp;
    const rows = rect.bottom - rect.top;
    const into = rooms.snapshot.bytes(rowLength * rows);
    const span = spanOf(memory, src, rect);
    if (src.pitch === rowLength)
    {
        // Rows with nothing between them: one copy, not a view a row.
        into.set(span);
        return into;
    }
    for (let row = 0; row < rows; row++)
    {
        const from = row * src.pitch;
        into.set(span.subarray(from, from + rowLength), row * rowLength);
    }
    return into;
}

/**
 * Whether a copy from `src` to `dest` moves pixels between two RGB formats:
 * the bytes are not each other's, and every channel has to be re-encoded.
 *
 * @param {BlitSurface} src @param {BlitSurface} dest
 */
const converts = (src, dest)=>{
    const from = src.channels;
    const to = dest.channels;
    // The same colours with no alpha on the source side are copied as they
    // are: the bits the source leaves unused land in the destination's alpha
    // (Wine's test_surface_format_conversion_alpha: X1R5G5B5 into A1R5G5B5
    // keeps the clear top bit).
    return from !== undefined && to !== undefined && (src.bytesPerPixel !== dest.bytesPerPixel
        || from.red !== to.red || from.green !== to.green || from.blue !== to.blue
        || (from.alpha !== to.alpha && from.alpha !== 0));
};

/** @param {number} mask @returns {{ shift: number, bits: number, max: number }} */
const fieldOf = mask=>{
    if (mask === 0)
    {
        return { shift: 0, bits: 0, max: 0 };
    }
    // A channel's mask is one run of bits: from its lowest to its highest.
    const shift = 31 - Math.clz32(mask & -mask);
    const bits = 32 - Math.clz32(mask) - shift;
    return { shift, bits, max: 2 ** bits - 1 };
};

/**
 * The snapshot, re-encoded from the source's RGB format into the
 * destination's, channel by channel and scaled to the destination's width
 * of each: the bytes the copy then writes as they are. A channel the source
 * lacks is full where the destination has it -- an opaque picture copied
 * into a format with alpha stays opaque -- and one the destination lacks is
 * dropped. Direct3D drivers convert so on a copy into a texture, and the
 * texture loaders of the era copy a picture of one format into a surface of
 * the format the device enumerated.
 *
 * @param {Uint8Array} held  the snapshot
 * @param {BlitSurface} src @param {BlitSurface} dest @param {number} pixels
 * @param {BlitRooms} rooms
 * @returns {Uint8Array} the snapshot in the destination's format
 */
function convertSnapshot(held, src, dest, pixels, rooms){
    const from = /** @type {NonNullable<BlitSurface['channels']>} */ (src.channels);
    const to = /** @type {NonNullable<BlitSurface['channels']>} */ (dest.channels);
    const inBpp = src.bytesPerPixel;
    const outBpp = dest.bytesPerPixel;
    const pairs = /** @type {const} */ (['red', 'green', 'blue', 'alpha']).map(name=>({
        in: fieldOf(from[name]), out: fieldOf(to[name]),
    })).filter(pair=>pair.out.bits > 0);
    const out = rooms.converted.bytes(pixels * outBpp);
    for (let pixel = 0; pixel < pixels; pixel++)
    {
        const at = pixel * inBpp;
        let value = 0;
        for (let byte = 0; byte < inBpp; byte++)
        {
            value += held[at + byte] * 2 ** (byte * 8);
        }
        let encoded = 0;
        for (const pair of pairs)
        {
            const level = pair.in.bits === 0
                ? pair.out.max
                : Math.round((Math.floor(value / 2 ** pair.in.shift) % 2 ** pair.in.bits)
                    * pair.out.max / pair.in.max);
            encoded += level * 2 ** pair.out.shift;
        }
        for (let byte = 0; byte < outBpp; byte++)
        {
            out[pixel * outBpp + byte] = Math.floor(encoded / 2 ** (byte * 8)) & 0xff;
        }
    }
    return out;
}

/** The byte order `decodeS3tc` writes, red first, as one 32-bit pixel. */
const DECODED = Object.freeze({
    buffer: 0, pitch: 0, width: 0, height: 0, bytesPerPixel: 4,
    channels: { red: 0xff, green: 0xff00, blue: 0xff0000, alpha: 0xff000000 },
});

/**
 * A DXTn source's rectangle into the snapshot, in the destination's format:
 * the blocks decoded whole, the rectangle cut from them and re-encoded.
 *
 * @param {BlitMemory} memory @param {BlitSurface} src @param {Rect} rect
 * @param {BlitSurface} dest @param {BlitRooms} rooms
 * @returns {Uint8Array | null} the snapshot, or null when the surface's bytes are too few
 *     for its blocks
 */
function snapshotCompressed(memory, src, rect, dest, rooms){
    const kind = /** @type {import('../../media/internal/s3tc.js').S3tcKind} */ (src.compressed);
    const blocks = Math.ceil(src.width / 4) * Math.ceil(src.height / 4)
        * (kind === 'dxt1' ? 8 : 16);
    const bytes = memory.windowMemory(src.buffer, blocks);
    const texels = decodeS3tc(bytes, kind, src.width, src.height,
        rooms.decoded.bytes(src.width * src.height * 4));
    if (!texels)
    {
        return null;
    }
    const width = rect.right - rect.left;
    const rows = rect.bottom - rect.top;
    const held = rooms.snapshot.bytes(width * rows * 4);
    for (let row = 0; row < rows; row++)
    {
        const from = ((rect.top + row) * src.width + rect.left) * 4;
        held.set(texels.subarray(from, from + width * 4), row * width * 4);
    }
    // Bits a destination without alpha leaves unused take the texels'
    // alpha, opaque for most: X8R8G8B8 decoded has 0xff above its colours
    // (Wine's test_surface_format_conversion_alpha, DXT1 into RGBX).
    const to = /** @type {NonNullable<BlitSurface['channels']>} */ (dest.channels);
    const whole = dest.bytesPerPixel >= 4 ? 0xffffffff : (1 << (dest.bytesPerPixel * 8)) - 1;
    const unused = (whole & ~(to.red | to.green | to.blue)) >>> 0;
    const run = unused >>> ctz(unused);
    const contiguous = unused !== 0 && (run & (run + 1)) === 0;
    return convertSnapshot(held, DECODED, to.alpha === 0 && contiguous
        ? { ...dest, channels: { ...to, alpha: unused } } : dest, width * rows, rooms);
}

/** @param {number} mask a non-zero mask @returns {number} its lowest set bit's index */
const ctz = mask=>31 - Math.clz32(mask & -mask);

/**
 * A depth buffer's depth bits, set to one value over a rectangle; the stencil
 * bits beside them keep what they held.
 *
 * @param {BlitMemory} memory @param {BlitSurface} dest @param {Rect} rect
 * @param {number} value @param {Rect[] | undefined} clipList @param {BlitRooms} rooms
 * @returns {number} HRESULT
 */
function depthFill(memory, dest, rect, value, clipList, rooms){
    const mask = (dest.depthMask ?? pixelMask(dest)) >>> 0;
    const bpp = dest.bytesPerPixel;
    const width = rect.right - rect.left;
    const current = spanOf(memory, dest, rect);
    const row = rooms.row.bytes(width * bpp);
    for (let y = rect.top; y < rect.bottom; y++)
    {
        const from = (y - rect.top) * dest.pitch;
        for (let column = 0; column < width; column++)
        {
            const at = from + column * bpp;
            let pixel = pixelAt(current, at, bpp);
            if (!clippedOut(clipList, rect.left + column, y))
            {
                pixel = ((pixel & ~mask) | (value & mask)) >>> 0;
            }
            for (let byte = 0; byte < bpp; byte++)
            {
                row[column * bpp + byte] = (pixel >>> (byte * 8)) & 0xff;
            }
        }
        memory.writeMemory(dest.buffer + y * dest.pitch + rect.left * bpp, row);
    }
    return DD_OK;
}

/** Where a decoded DXTn destination lives: past every guest address. */
const DECODED_AT = 2 ** 32;

/**
 * A blit into DXTn blocks: the destination decoded, the blit made into the
 * texels as into any surface, and the blocks it touched encoded again; the
 * others keep their bytes (Wine's test_compressed_surface_stretch).
 *
 * @param {Parameters<typeof blt>[0]} request
 * @returns {number} HRESULT
 */
function bltIntoBlocks(request){
    const { memory, dest } = request;
    const kind = /** @type {import('../../media/internal/s3tc.js').S3tcKind} */ (dest.compressed);
    // Decoded at once into texels of their own, keeping none of the blocks: in place.
    const blocks = memory.windowMemory(dest.buffer,
        compressedBytes(kind, dest.width, dest.height));
    const texels = decodeS3tc(blocks, kind, dest.width, dest.height);
    if (!texels)
    {
        return DDERR_INVALIDPARAMS;
    }
    /** @type {BlitMemory} */
    const both = {
        readMemory: (at, length)=>(at >= DECODED_AT
            ? texels.slice(at - DECODED_AT, at - DECODED_AT + length)
            : memory.readMemory(at, length)),
        windowMemory: (at, length)=>(at >= DECODED_AT
            ? texels.subarray(at - DECODED_AT, at - DECODED_AT + length)
            : memory.windowMemory(at, length)),
        writeMemory: (at, bytes)=>(at >= DECODED_AT
            ? texels.set(bytes, at - DECODED_AT)
            : memory.writeMemory(at, bytes)),
    };
    const decoded = { ...DECODED, buffer: DECODED_AT, pitch: dest.width * 4, width: dest.width,
        height: dest.height };
    const hr = blt({ ...request, memory: both, dest: decoded });
    if (hr !== DD_OK)
    {
        return hr;
    }
    const rect = wholeOf(request.destRect, dest);
    encodeS3tc(texels, kind, dest.width, dest.height, blocks, {
        left: Math.max(0, Math.floor(rect.left / 4)),
        top: Math.max(0, Math.floor(rect.top / 4)),
        right: Math.min(Math.ceil(dest.width / 4), Math.ceil(rect.right / 4)),
        bottom: Math.min(Math.ceil(dest.height / 4), Math.ceil(rect.bottom / 4)),
    });
    memory.writeMemory(dest.buffer, blocks);
    return DD_OK;
}

/**
 * IDirectDrawSurface::Blt.
 *
 * @param {Object} request
 * @param {BlitMemory} request.memory
 * @param {BlitSurface} request.dest
 * @param {Rect | null} [request.destRect]
 * @param {BlitSurface | null} [request.src]
 * @param {Rect | null} [request.srcRect]
 * @param {number} request.flags   DDBLT
 * @param {{ fillColor?: number, fillDepth?: number, srcColorKey?: ColorKey,
 *            destColorKey?: ColorKey, rop?: number, ddfx?: number }} [request.fx]
 * @param {Rect[]} [request.clipList]
 * @param {boolean} [request.fxGiven]  Whether the program passed a DDBLTFX at all.
 * @param {BlitRooms} [request.rooms]  Where it works (`blitRooms`), required.
 * @returns {number} HRESULT
 */
export function blt(request){
    const { memory, dest } = request;
    const rooms = roomsOf(request.rooms);
    if (dest.bytesPerPixel === 3)
    {
        return DDERR_UNSUPPORTED;
    }
    const flags = request.flags >>> 0;
    const fx = request.fx ?? {};
    // The arguments before the rectangles: a fill or raster operation reads
    // its DDBLTFX, a fill takes no source, and a colour fill is no raster
    // operation (Wine's test_color_fill).
    const fills = flags & (DDBLT_COLORFILL | DDBLT_DEPTHFILL);
    if (((fills !== 0 || (flags & DDBLT_ROP) !== 0) && request.fxGiven === false)
        || (fills !== 0 && request.src)
        || ((flags & DDBLT_COLORFILL) !== 0 && (flags & DDBLT_ROP) !== 0)
        // A copy needs its source, before its rectangles (Wine's test_blt).
        || (fills === 0 && (flags & DDBLT_ROP) === 0 && !request.src))
    {
        return DDERR_INVALIDPARAMS;
    }
    if (dest.compressed !== undefined)
    {
        return bltIntoBlocks(request);
    }
    const asked = wholeOf(request.destRect, dest);
    // A rectangle past the surface is refused, unless a clipper is there to
    // cut it: then the part on the surface is drawn, and the source's part
    // that maps onto it (`clipped`).
    const clipped = rectFits(asked, dest) ? null : request.clipList ? {
        left: Math.max(0, asked.left), top: Math.max(0, asked.top),
        right: Math.min(dest.width, asked.right), bottom: Math.min(dest.height, asked.bottom),
    } : undefined;
    if (clipped === undefined || (asked.left > asked.right || asked.top > asked.bottom))
    {
        return DDERR_INVALIDRECT;
    }
    if (clipped && (clipped.left >= clipped.right || clipped.top >= clipped.bottom))
    {
        return DD_OK;
    }
    const destRect = clipped ?? asked;
    /**
     * The part of a source rectangle that lands on the destination once the
     * clipper has cut it, in the source's own scale.
     *
     * @param {Rect} whole
     * @returns {Rect}
     */
    const cutSource = whole=>{
        if (!clipped)
        {
            return whole;
        }
        const sx = (whole.right - whole.left) / (asked.right - asked.left);
        const sy = (whole.bottom - whole.top) / (asked.bottom - asked.top);
        return {
            left: whole.left + Math.floor((clipped.left - asked.left) * sx),
            top: whole.top + Math.floor((clipped.top - asked.top) * sy),
            right: whole.right - Math.floor((asked.right - clipped.right) * sx),
            bottom: whole.bottom - Math.floor((asked.bottom - clipped.bottom) * sy),
        };
    };
    const srcColorKey = (flags & (DDBLT_KEYSRC | DDBLT_KEYSRCOVERRIDE)) !== 0
        ? fx.srcColorKey
        : undefined;
    const destColorKey = (flags & (DDBLT_KEYDEST | DDBLT_KEYDESTOVERRIDE)) !== 0
        ? fx.destColorKey
        : undefined;
    const common = { memory, dest, destRect, destColorKey, clipList: request.clipList, rooms };

    // A raster operation: the two fills it names need no source, a copy is
    // the copy below, and any other is one this device does not make.
    if ((flags & DDBLT_ROP) !== 0 && (flags & (DDBLT_COLORFILL | DDBLT_DEPTHFILL)) === 0)
    {
        const rop = (fx.rop ?? ROP.SRCCOPY) >>> 0;
        if (rop === ROP.BLACKNESS || rop === ROP.WHITENESS)
        {
            // A source it does not read is still a source, and its rectangle
            // is checked; a depth buffer is filled like any other surface.
            if (request.src && !rectFits(wholeOf(request.srcRect, request.src), request.src))
            {
                return DDERR_INVALIDRECT;
            }
            transfer({ ...common, fill: rop === ROP.BLACKNESS ? 0 : 0xffffffff });
            return DD_OK;
        }
        if (rop !== ROP.SRCCOPY)
        {
            return DDERR_NORASTEROPHW;
        }
    }
    // The effects: mirroring, which the copy below makes; any other is not made.
    const ddfx = (flags & DDBLT_DDFX) !== 0 ? (fx.ddfx ?? 0) >>> 0 : 0;
    if ((ddfx & ~(DDBLTFX_MIRRORLEFTRIGHT | DDBLTFX_MIRRORUPDOWN)) !== 0)
    {
        return DDERR_UNSUPPORTED;
    }

    // Asked for both, the colour fill is the one made.
    if ((flags & DDBLT_COLORFILL) !== 0)
    {
        if (dest.depth)
        {
            return DDERR_INVALIDPARAMS;
        }
        transfer({ ...common, fill: (fx.fillColor ?? 0) >>> 0 });
        return DD_OK;
    }
    if ((flags & DDBLT_DEPTHFILL) !== 0)
    {
        return dest.depth
            ? depthFill(memory, dest, destRect, fx.fillDepth ?? 0, request.clipList, rooms)
            : DDERR_INVALIDPARAMS;
    }

    const src = request.src ?? null;
    if (!src)
    {
        return DDERR_INVALIDPARAMS;
    }
    if (src.compressed !== undefined)
    {
        const whole = cutSource(wholeOf(request.srcRect, src));
        if (dest.channels === undefined || srcColorKey !== undefined)
        {
            return DDERR_UNSUPPORTED;
        }
        if (!rectFits(whole, src))
        {
            return DDERR_INVALIDRECT;
        }
        const held = snapshotCompressed(memory, src, whole, dest, rooms);
        if (!held)
        {
            return DDERR_INVALIDPARAMS;
        }
        transfer({ ...common, fill: 0, src, srcRect: whole, mirror: ddfx, held });
        return DD_OK;
    }
    const conversion = converts(src, dest);
    // A source key is a value of the source's format, which a converted
    // snapshot no longer holds.
    if ((src.bytesPerPixel !== dest.bytesPerPixel && !conversion)
        || (src.bytesPerPixel === 3 && !conversion)
        || (conversion && srcColorKey !== undefined))
    {
        return DDERR_UNSUPPORTED;
    }
    const srcRect = cutSource(wholeOf(request.srcRect, src));
    if (!rectFits(srcRect, src))
    {
        return DDERR_INVALIDRECT;
    }
    const taken = snapshot(memory, src, srcRect, rooms);
    const held = conversion ? convertSnapshot(taken, src, dest,
        (srcRect.right - srcRect.left) * (srcRect.bottom - srcRect.top), rooms) : taken;
    transfer({ ...common, fill: 0, src, srcRect, srcColorKey, mirror: ddfx, held });
    return DD_OK;
}

/**
 * IDirectDrawSurface::BltFast: a copy at an offset, no stretch, no clipper.
 *
 * @param {Object} request
 * @param {BlitMemory} request.memory
 * @param {BlitSurface} request.dest
 * @param {number} request.x
 * @param {number} request.y
 * @param {BlitSurface | null} [request.src]
 * @param {Rect | null} [request.srcRect]
 * @param {number} request.flags   DDBLTFAST
 * @param {ColorKey} [request.srcColorKey]
 * @param {ColorKey} [request.destColorKey]
 * @param {BlitRooms} [request.rooms]  Where it works (`blitRooms`), required.
 * @returns {number} HRESULT
 */
export function bltFast(request){
    const { memory, dest } = request;
    const rooms = roomsOf(request.rooms);
    const src = request.src ?? null;
    if (!src)
    {
        return DDERR_INVALIDPARAMS;
    }
    const flags = request.flags >>> 0;
    const conversion = converts(src, dest);
    if ((src.bytesPerPixel !== dest.bytesPerPixel && !conversion)
        || (src.bytesPerPixel === 3 && !conversion) || dest.bytesPerPixel === 3
        || (conversion && (flags & DDBLTFAST_SRCCOLORKEY) !== 0))
    {
        return DDERR_UNSUPPORTED;
    }
    const srcRect = wholeOf(request.srcRect, src);
    const destRect = {
        left: request.x,
        top: request.y,
        right: request.x + (srcRect.right - srcRect.left),
        bottom: request.y + (srcRect.bottom - srcRect.top),
    };
    if (!rectFits(srcRect, src) || !rectFits(destRect, dest))
    {
        return DDERR_INVALIDRECT;
    }
    const taken = snapshot(memory, src, srcRect, rooms);
    const held = conversion ? convertSnapshot(taken, src, dest,
        (srcRect.right - srcRect.left) * (srcRect.bottom - srcRect.top), rooms) : taken;
    transfer({
        memory,
        rooms,
        held,
        dest,
        destRect,
        fill: 0,
        src,
        srcRect,
        srcColorKey: (flags & DDBLTFAST_SRCCOLORKEY) !== 0 ? request.srcColorKey : undefined,
        destColorKey: (flags & DDBLTFAST_DESTCOLORKEY) !== 0 ? request.destColorKey : undefined,
    });
    return DD_OK;
}
