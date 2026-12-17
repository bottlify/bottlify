/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * WIC's palettes: the predefined ones (WICBitmapPaletteType) and one made of
 * an image's own colours. A colour is a WICColor, 0xAARRGGBB.
 *
 * The predefined palettes are as Wine's palette test records Windows giving
 * them: the halftone cubes in blue-fastest order, the eight Windows system
 * colours after the cubes that leave room for them, and a transparent entry
 * appended when asked for (the last one replaced where a palette already has
 * 256). The black-and-white and grey palettes take no transparent entry.
 */

/** WICBitmapPaletteType. */
export const PALETTE_TYPE = Object.freeze({ CUSTOM: 0, MEDIAN_CUT: 1, FIXED_BW: 2,
    FIXED_HALFTONE8: 3, FIXED_HALFTONE27: 4, FIXED_HALFTONE64: 5, FIXED_HALFTONE125: 6,
    FIXED_HALFTONE216: 7, FIXED_HALFTONE252: 8, FIXED_HALFTONE256: 9, FIXED_GRAY4: 10,
    FIXED_GRAY16: 11, FIXED_GRAY256: 12 });

/** The eight colours after a halftone cube that leaves room for them. */
const SYSTEM_EIGHT = [0xc0c0c0, 0x808080, 0x800000, 0x008000, 0x000080, 0x808000, 0x800080,
    0x008080];

/**
 * A cube of blue, green and red levels, blue fastest.
 *
 * @param {number[]} blue @param {number[]} green @param {number[]} red
 */
const cube = (blue, green, red)=>{
    /** @type {number[]} */
    const out = [];
    for (const r of red)
    {
        for (const g of green)
        {
            for (const b of blue)
            {
                out.push((0xff000000 | r << 16 | g << 8 | b) >>> 0);
            }
        }
    }
    return out;
};

/** @param {number[]} colours */
const opaque = colours=>colours.map(c=>(0xff000000 | c) >>> 0);

/**
 * A predefined palette's colours, or null for a type that names none.
 *
 * @param {number} type @param {boolean} addTransparent
 * @returns {number[] | null}
 */
export function predefinedPalette(type, addTransparent){
    /** @type {number[]} */
    let colours;
    switch (type)
    {
        case PALETTE_TYPE.FIXED_BW:
            return [0xff000000, 0xffffffff];
        case PALETTE_TYPE.FIXED_GRAY4:
            return [0, 0x55, 0xaa, 0xff].map(v=>(0xff000000 | v * 0x010101) >>> 0);
        case PALETTE_TYPE.FIXED_GRAY16:
            return Array.from({ length: 16 }, (_, i)=>(0xff000000 | i * 0x111111) >>> 0);
        case PALETTE_TYPE.FIXED_GRAY256:
            return Array.from({ length: 256 }, (_, i)=>(0xff000000 | i * 0x010101) >>> 0);
        case PALETTE_TYPE.FIXED_HALFTONE8:
            colours = [...Array.from({ length: 8 }, (_, i)=>(0xff000000 | (i & 4 ? 0xff0000 : 0)
                | (i & 2 ? 0xff00 : 0) | (i & 1 ? 0xff : 0)) >>> 0), ...opaque(SYSTEM_EIGHT)];
            break;
        case PALETTE_TYPE.FIXED_HALFTONE27:
            colours = [...cube([0, 0x80, 0xff], [0, 0x80, 0xff], [0, 0x80, 0xff]), 0xffc0c0c0];
            break;
        case PALETTE_TYPE.FIXED_HALFTONE64:
        {
            const levels = [0, 0x55, 0xaa, 0xff];
            colours = [...cube(levels, levels, levels), ...opaque(SYSTEM_EIGHT)];
            break;
        }
        case PALETTE_TYPE.FIXED_HALFTONE125:
        {
            const levels = [0, 0x40, 0x80, 0xbf, 0xff];
            colours = [...cube(levels, levels, levels), 0xffc0c0c0];
            break;
        }
        case PALETTE_TYPE.FIXED_HALFTONE216:
        {
            const levels = [0, 0x33, 0x66, 0x99, 0xcc, 0xff];
            colours = [...cube(levels, levels, levels), ...opaque(SYSTEM_EIGHT)];
            break;
        }
        case PALETTE_TYPE.FIXED_HALFTONE252:
        {
            const rb = [0, 0x33, 0x66, 0x99, 0xcc, 0xff];
            colours = cube(rb, [0, 0x2b, 0x55, 0x80, 0xaa, 0xd5, 0xff], rb);
            break;
        }
        case PALETTE_TYPE.FIXED_HALFTONE256:
        {
            const gr = [0, 0x24, 0x49, 0x6d, 0x92, 0xb6, 0xdb, 0xff];
            colours = cube([0, 0x55, 0xaa, 0xff], gr, gr);
            if (addTransparent)
            {
                colours[255] = 0;
            }
            return colours;
        }
        default:
            return null;
    }
    return addTransparent ? [...colours, 0] : colours;
}

/** @typedef {import('../../media/internal/encoded-image.js').ImageSink} ImageSink */

/** @param {number} count @param {ImageSink} [storage] */
function words(count, storage){
    if (!storage)
    {
        return new Uint32Array(count);
    }
    const bytes = storage.allocate(count * 4);
    return new Uint32Array(bytes.buffer, bytes.byteOffset, count);
}

/**
 * Split the widest colour channel at its median, then average each box.
 * Optionally reserve one transparent entry for alpha below half.
 * @param {Uint8Array} bgra @param {number} count @param {boolean} alpha
 * @param {boolean} [consume] May reorder a private, disposable block of BGRA pixels.
 * @param {ImageSink} [storage]
 * @returns {number[]}
 */
export function medianCut(bgra, count, alpha, consume = false, storage){
    const aligned = bgra.byteOffset % 4 === 0 && bgra.length % 4 === 0;
    // The high byte never enters a channel average. Without alpha filtering
    // the first pass can read even a borrowed image in place.
    const direct = aligned && (consume || !alpha);
    const texels = direct ? new Uint32Array(bgra.buffer, bgra.byteOffset, bgra.length / 4)
        : words(Math.ceil(bgra.length / 4), storage);
    let used = texels.length;
    let transparent = false;
    if (!direct || alpha)
    {
        used = 0;
        for (let i = 0; i < bgra.length; i += 4)
        {
            if (alpha && bgra[i + 3] < 128)
            {
                transparent = true;
                continue;
            }
            texels[used++] = bgra[i + 2] << 16 | bgra[i + 1] << 8 | bgra[i];
        }
    }
    if (!used)
    {
        return transparent ? [0] : [];
    }
    const room = Math.max(1, count - (transparent ? 1 : 0));
    // Cache the range and average once for each box. The first channel in
    // RGB order wins ties, as does the first box in the current order.
    /** @param {Uint32Array} source @param {number} start @param {number} end */
    const describe = (source, start, end)=>{
        let shift = 0;
        let spread = 0;
        let colour = 0xff000000;
        for (let c = 16; c >= 0; c -= 8)
        {
            let low = 255;
            let high = 0;
            let sum = 0;
            for (let i = start; i < end; i++)
            {
                const value = source[i] >>> c & 255;
                low = Math.min(low, value);
                high = Math.max(high, value);
                sum += value;
            }
            colour |= Math.round(sum / (end - start)) << c;
            if (high - low > spread)
            {
                spread = high - low;
                shift = c;
            }
        }
        return { source, start, end, spread, shift, colour: colour >>> 0 };
    };
    const boxes = [describe(texels, 0, used)];
    if (room > 1 && boxes[0].spread)
    {
        // Stable counting sort preserves the order of identical channel
        // values when the median falls inside a group.
        const offsets = words(256, storage);
        // Each live box owns disjoint indices. Split into the same range
        // on the other side, leaving its siblings untouched.
        const sorted = words(used, storage);
        let other = direct && !consume ? null : texels;
        while (boxes.length < room)
        {
            let widest = 0;
            for (let i = 1; i < boxes.length; i++)
            {
                if (boxes[i].spread > boxes[widest].spread)
                {
                    widest = i;
                }
            }
            const { source, start, end, shift, spread } = boxes[widest];
            if (!spread)
            {
                break;
            }
            offsets.fill(0);
            for (let i = start; i < end; i++)
            {
                offsets[source[i] >>> shift & 255]++;
            }
            let at = start;
            for (let i = 0; i < offsets.length; i++)
            {
                const size = offsets[i];
                offsets[i] = at;
                at += size;
            }
            const target = source === sorted ? (other ??= words(used, storage)) : sorted;
            for (let i = start; i < end; i++)
            {
                const value = source[i];
                target[offsets[value >>> shift & 255]++] = value;
            }
            const half = start + Math.floor((end - start) / 2);
            boxes.splice(widest, 1, describe(target, start, half), describe(target, half, end));
        }
    }
    const colours = boxes.map(box=>box.colour);
    if (transparent)
    {
        colours.push(0);
    }
    return colours;
}
