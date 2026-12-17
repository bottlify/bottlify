/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A GIF decoder (87a and 89a): every image of a file with its colour indices
 * and table, as WIC's decoder hands frames out, and the first one as texels,
 * as an imaging codec hands a still picture over. Its own colour table or the
 * file's, its interlaced rows put back in order, the graphic control
 * extension's transparent index made alpha 0. A frame is its own size: the
 * logical screen around it is an animation's, not a texture's.
 */

import { encodedImage, PixelPlane } from './encoded-image.js';

/**
 * The colour table an image with none, in a file with none, is read with:
 * black, white, then black, as many entries as the screen descriptor's size
 * bits name though its table flag is clear - what Windows' GIF decoder gives
 * such a file (Wine's gifformat test).
 *
 * @param {number} entries
 */
const defaultTable = entries=>Uint8Array.from({ length: entries * 3 },
    (_, i)=>(i >= 3 && i < 6 ? 255 : 0));

/** A GIF this decoder cannot read, with the reason. */
export class GifError extends Error {}

/**
 * @typedef {Object} DecodedGif
 * @property {number} width
 * @property {number} height
 * @property {Uint8Array} rgba  width * height texels, top-down
 */

/** @param {Uint8Array} bytes */
export const isGif = bytes=>bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49
    && bytes[2] === 0x46 && bytes[3] === 0x38 && (bytes[4] === 0x37 || bytes[4] === 0x39)
    && bytes[5] === 0x61;

/** Each string is a chain of codes. A file's frames can reuse these tables. */
const lzwTable = ()=>({ prefix: new Int16Array(4096), suffix: new Uint8Array(4096),
    first: new Uint8Array(4096), lengths: new Uint16Array(4096) });

/**
 * Decode LZW sub-blocks into the final rows. A short stream leaves zeroes.
 * @param {Uint8Array} data @param {number} start  first sub-block's length
 * @param {number} minimum  the code size the image names, 2 to 8
 * @param {number} count
 * @param {Uint8Array | null} out  Null validates codes without materializing pixels.
 * @param {ReturnType<typeof lzwTable>} table
 * @param {number} [stride] Width for the four interlaced passes, zero for linear output.
 */
function decodeLzw(data, start, minimum, count, out, table, stride = 0){
    const height = stride ? count / stride : 0;
    const pass2 = Math.ceil(height / 8);
    const pass3 = Math.ceil(height / 4);
    const pass4 = Math.ceil(height / 2);
    const clear = 1 << minimum;
    const end = clear + 1;
    const { prefix, suffix, first, lengths } = table;
    for (let i = 0; i < clear; i++)
    {
        prefix[i] = -1;
        suffix[i] = i;
        first[i] = i;
        lengths[i] = 1;
    }
    let size = minimum + 1;
    let next = end + 1;
    let previous = -1;
    let written = 0;
    let cursor = start;
    let left = 0;
    let word = 0;
    let available = 0;
    /** @param {number} code */
    const put = code=>{
        const length = lengths[code];
        if (!out)
        {
            written += length;
            return;
        }
        let at = written + length - 1;
        for (let c = code; c >= 0 && at >= written; c = prefix[c], at--)
        {
            if (at < count)
            {
                if (!stride)
                {
                    out[at] = suffix[c];
                    continue;
                }
                // A code can cross rows and even passes. Place each index
                // directly instead of materializing a second whole image.
                const row = Math.floor(at / stride);
                const y = row < pass2 ? row * 8 : row < pass3 ? 4 + (row - pass2) * 8
                    : row < pass4 ? 2 + (row - pass3) * 4 : 1 + (row - pass4) * 2;
                out[y * stride + at % stride] = suffix[c];
            }
        }
        written += length;
    };
    for (;;)
    {
        if (written >= count)
        {
            break;
        }
        // A code can straddle two sub-blocks. Keep only the pending bits.
        while (available < size)
        {
            if (left === 0)
            {
                left = data[cursor++] ?? 0;
                if (left === 0)
                {
                    return;
                }
            }
            word |= data[cursor++] << available;
            available += 8;
            left--;
        }
        const code = word & ((1 << size) - 1);
        word >>>= size;
        available -= size;
        if (code === clear)
        {
            size = minimum + 1;
            next = end + 1;
            previous = -1;
            continue;
        }
        if (code === end)
        {
            break;
        }
        if (previous < 0)
        {
            if (code >= clear)
            {
                throw new GifError('a GIF whose first code is no colour');
            }
            put(code);
            previous = code;
            continue;
        }
        if (code > next || (code === next && next >= 4096))
        {
            throw new GifError(`a GIF code ${code} past the table's ${next}`);
        }
        if (next < 4096)
        {
            // The new string is the previous one and the first index of this
            // one, or, for the code being made, of the previous one.
            prefix[next] = previous;
            suffix[next] = code === next ? first[previous] : first[code];
            first[next] = first[previous];
            lengths[next] = lengths[previous] + 1;
            next++;
            if (next === 1 << size && size < 12)
            {
                size++;
            }
        }
        put(code);
        previous = code;
    }
}

/**
 * Own only this image's sub-blocks. The file, its borrowed palettes and the
 * validation dictionary must all be free to disappear before a later read.
 *
 * @param {Uint8Array} data @param {number} minimum @param {number} width
 * @param {number} height @param {boolean} interlaced
 */
function packedImage(data, minimum, width, height, interlaced){
    const count = width * height;
    /** @param {Uint8Array} [into] */
    const load = into=>{
        if (into && into.length !== count)
        {
            throw new RangeError('wrong size for a decoded plane');
        }
        const indices = into ? into.fill(0) : new Uint8Array(count);
        decodeLzw(data, 0, minimum, count, indices, lzwTable(), interlaced ? width : 0);
        return indices;
    };
    return { size: data.length, load };
}

/**
 * One image of a GIF file: where it sits on the logical screen, its colour
 * indices row by row (interlaced rows put in order), the colour table it
 * uses (its own or the file's, RGB triplets), its transparent index (-1 for
 * none).
 *
 * @typedef {Object} IndexedFrame
 * @property {number} left
 * @property {number} top
 * @property {number} width
 * @property {number} height
 * @property {Uint8Array} indices
 * @property {{size: number, load: (into?: Uint8Array) => Uint8Array}} [packed]
 * @property {Uint8Array} table
 * @property {boolean} local     whether the table is the frame's own
 * @property {number} transparent
 * @typedef {IndexedFrame & {rgba: Uint8Array}} GifFrame
 */

/**
 * Read the images, logical screen and colour tables. A missing trailer
 * ends the file at its last whole image.
 *
 * @param {Uint8Array} bytes
 * @param {boolean} [firstOnly] Validate later frames without retaining their indices.
 * @param {boolean} [compact] Keep large animation frames encoded when smaller.
 * @param {import('./encoded-image.js').ImageSink} [storage]
 * @returns {{ width: number, height: number, global: Uint8Array | null,
 *     fallback: Uint8Array, background: number, aspect: number, frames: IndexedFrame[] }}
 */
export function decodeGifIndexed(bytes, firstOnly = false, compact = false, storage){
    if (!isGif(bytes) || bytes.length < 13)
    {
        throw new GifError('not a GIF file');
    }
    /** @param {number} at */
    const le16 = at=>{
        if (at + 2 > bytes.length)
        {
            throw new GifError('a GIF file cut short');
        }
        return bytes[at] | bytes[at + 1] << 8;
    };
    const packed = bytes[10];
    let at = 13;
    /** @type {Uint8Array | null} */
    let global = null;
    if (packed & 0x80)
    {
        const size = 3 << ((packed & 7) + 1);
        global = bytes.subarray(at, at + size);
        at += size;
    }
    const fallback = defaultTable(2 << (packed & 7));
    let transparent = -1;
    /** @type {IndexedFrame[]} */
    const frames = [];
    /** @type {Uint8Array | undefined} */
    let encoded;
    let dictionary;
    // Skip data in place. Only the four bytes of a graphic control extension
    // are needed here. Image data is read directly from its first sub-block.
    const skipBlocks = (control = false)=>{
        let offset = 0;
        let flags = 0;
        let index = 0;
        while (at < bytes.length && bytes[at] !== 0)
        {
            const length = bytes[at++];
            if (control)
            {
                if (offset === 0)
                {
                    flags = bytes[at];
                }
                if (offset <= 3 && offset + length > 3)
                {
                    index = bytes[at + 3 - offset] ?? 0;
                }
                offset += length;
            }
            at += length;
        }
        at++;
        if (offset >= 4)
        {
            transparent = (flags & 1) ? index : -1;
        }
    };
    while (at < bytes.length)
    {
        const kind = bytes[at++];
        if (kind === 0x3b)
        {
            break;
        }
        if (kind === 0x21)
        {
            skipBlocks(bytes[at++] === 0xf9);
            continue;
        }
        if (kind !== 0x2c)
        {
            throw new GifError(`a GIF block of kind 0x${kind.toString(16)}`);
        }
        if (at + 9 > bytes.length)
        {
            break;
        }
        const left = le16(at);
        const top = le16(at + 2);
        const width = le16(at + 4);
        const height = le16(at + 6);
        const flags = bytes[at + 8];
        at += 9;
        let table = global ?? fallback;
        if (flags & 0x80)
        {
            const size = 3 << ((flags & 7) + 1);
            table = bytes.subarray(at, at + size);
            at += size;
        }
        const minimum = bytes[at++];
        if (minimum < 2 || minimum > 8)
        {
            throw new GifError(`a GIF code size of ${minimum}`);
        }
        const count = width * height;
        const start = at;
        skipBlocks();
        dictionary ??= lzwTable();
        if (firstOnly && frames.length > 0)
        {
            decodeLzw(bytes, start, minimum, count, null, dictionary);
            continue;
        }
        const local = (flags & 0x80) !== 0;
        const interlaced = !!(flags & 0x40);
        const more = frames.length > 0 || (at < bytes.length && bytes[at] !== 0x3b);
        if (compact && more && count >= 1024 && (at - start) * 2 <= count)
        {
            decodeLzw(bytes, start, minimum, count, null, dictionary);
            encoded = encodedImage(bytes.subarray(start, at), encoded, storage);
            const body = packedImage(encoded, minimum, width, height, interlaced);
            frames.push({ left, top, width, height, table, local, transparent, packed: body,
                get indices(){
                    return body.load();
                } });
        }
        else
        {
            const indices = storage?.probe ? null
                : storage?.allocate(count) ?? new Uint8Array(count);
            decodeLzw(bytes, start, minimum, count, indices, dictionary, interlaced ? width : 0);
            frames.push({ left, top, width, height, table, local, transparent,
                indices: indices ?? new Uint8Array(0) });
        }
        transparent = -1;
    }
    if (frames.length === 0)
    {
        throw new GifError('a GIF file with no image');
    }
    return { width: le16(6), height: le16(8), global, fallback, background: bytes[11],
        aspect: bytes[12], frames };
}

/** @param {IndexedFrame} frame @param {Uint8Array} [rgba] */
function texelsOf({ indices, table, transparent }, rgba = new Uint8Array(indices.length * 4)){
    const colours = table.length / 3;
    for (let i = 0; i < indices.length; i++)
    {
        const index = indices[i];
        if (index !== transparent && index < colours)
        {
            rgba[i * 4] = table[index * 3];
            rgba[i * 4 + 1] = table[index * 3 + 1];
            rgba[i * 4 + 2] = table[index * 3 + 2];
            rgba[i * 4 + 3] = 255;
        }
        else
        {
            rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = rgba[i * 4 + 3] = 0;
        }
    }
    return rgba;
}

/** All frames with both indices and texels. @param {Uint8Array} bytes */
export function decodeGifFrames(bytes){
    const gif = decodeGifIndexed(bytes);
    return { ...gif, frames: gif.frames.map(frame=>({ ...frame, rgba: texelsOf(frame) })) };
}

/**
 * The first frame of a GIF file.
 *
 * @param {Uint8Array} bytes
 * @param {import('./encoded-image.js').PixelTarget} [target]
 * @returns {DecodedGif}
 */
export function decodeGif(bytes, target){
    const plane = new PixelPlane(target);
    const [first] = decodeGifIndexed(bytes, true, false, {
        allocate(count){
            const indices = plane.input(count, count * 4);
            // A short stream leaves the missing indices at palette entry zero.
            return target ? indices.fill(0) : indices;
        },
    }).frames;
    return { width: first.width, height: first.height, rgba: texelsOf(first, plane.pixels) };
}
