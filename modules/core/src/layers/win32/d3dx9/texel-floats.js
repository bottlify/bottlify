/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The texels of a Direct3D 9 format as numbers, whole: each channel by where its bits lie,
 * for what needs more than the eight bits a channel of the working form `formats.js` names.
 */

/** @typedef {'unorm' | 'snorm' | 'half' | 'float'} Stored */
/**
 * @typedef {Pick<DataView, 'getUint8' | 'getFloat32'>} TexelBytes
 */
/**
 * @typedef {Object} TexelReader
 * @property {number} bytes
 * @property {(view: TexelBytes, at: number) => number[]} read  Red, green, blue and alpha: a
 *     colour the format lacks is 0, an alpha 1, and a luminance all three colours.
 */

/**
 * A half float's value as D3DX reads one: an exponent of 31 is one like the others, no
 * infinity and no NaN (D3DXFloat16To32Array).
 *
 * @param {number} h
 */
function halfValue(h){
    const exponent = h >> 10 & 31;
    const fraction = h & 0x3ff;
    const size = exponent === 0 ? fraction * 2 ** -24
        : (1 + fraction / 1024) * 2 ** (exponent - 15);
    return h & 0x8000 ? -size : size;
}

/**
 * Bits `from` to `from + count` - 1 of a texel, lowest first.
 *
 * @param {TexelBytes} view @param {number} at @param {number} from @param {number} count
 */
function bitsAt(view, at, from, count){
    let value = 0;
    for (let taken = 0; taken < count;)
    {
        const bit = from + taken;
        const some = Math.min(count - taken, 8 - bit % 8);
        value += (view.getUint8(at + (bit >> 3)) >> bit % 8 & (1 << some) - 1) * 2 ** taken;
        taken += some;
    }
    return value;
}

/**
 * @param {number} bytes @param {Stored} stored
 * @param {Record<string, [from: number, count: number]>} channels  r, g, b, a, or l: one in all.
 * @returns {TexelReader}
 */
function reader(bytes, stored, channels){
    /** @param {TexelBytes} view @param {number} at @param {[number, number]} bits */
    const channel = (view, at, [from, count])=>{
        const value = bitsAt(view, at, from, count);
        if (stored === 'unorm')
        {
            return value / (2 ** count - 1);
        }
        if (stored === 'snorm')
        {
            const signed = value >= 2 ** (count - 1) ? value - 2 ** count : value;
            return Math.max(-1, signed / (2 ** (count - 1) - 1));
        }
        return stored === 'half' ? halfValue(value) : view.getFloat32(at + from / 8, true);
    };
    const { r, g, b, a, l } = channels;
    return { bytes, read: (view, at)=>{
        const grey = l ? channel(view, at, l) : 0;
        return [...[r, g, b].map(bits=>(bits ? channel(view, at, bits) : grey)),
            a ? channel(view, at, a) : 1];
    } };
}

/** By D3DFORMAT. @type {Map<number, TexelReader>} */
const READERS = new Map(/** @type {[number, TexelReader][]} */ ([
    [20, reader(3, 'unorm', { r: [16, 8], g: [8, 8], b: [0, 8] })],
    [21, reader(4, 'unorm', { r: [16, 8], g: [8, 8], b: [0, 8], a: [24, 8] })],
    [22, reader(4, 'unorm', { r: [16, 8], g: [8, 8], b: [0, 8] })],
    [23, reader(2, 'unorm', { r: [11, 5], g: [5, 6], b: [0, 5] })],
    [24, reader(2, 'unorm', { r: [10, 5], g: [5, 5], b: [0, 5] })],
    [25, reader(2, 'unorm', { r: [10, 5], g: [5, 5], b: [0, 5], a: [15, 1] })],
    [26, reader(2, 'unorm', { r: [8, 4], g: [4, 4], b: [0, 4], a: [12, 4] })],
    [27, reader(1, 'unorm', { r: [5, 3], g: [2, 3], b: [0, 2] })],
    [28, reader(1, 'unorm', { a: [0, 8] })],
    [29, reader(2, 'unorm', { r: [5, 3], g: [2, 3], b: [0, 2], a: [8, 8] })],
    [30, reader(2, 'unorm', { r: [8, 4], g: [4, 4], b: [0, 4] })],
    [31, reader(4, 'unorm', { r: [0, 10], g: [10, 10], b: [20, 10], a: [30, 2] })],
    [32, reader(4, 'unorm', { r: [0, 8], g: [8, 8], b: [16, 8], a: [24, 8] })],
    [33, reader(4, 'unorm', { r: [0, 8], g: [8, 8], b: [16, 8] })],
    [34, reader(4, 'unorm', { r: [0, 16], g: [16, 16] })],
    [35, reader(4, 'unorm', { r: [20, 10], g: [10, 10], b: [0, 10], a: [30, 2] })],
    [36, reader(8, 'unorm', { r: [0, 16], g: [16, 16], b: [32, 16], a: [48, 16] })],
    [50, reader(1, 'unorm', { l: [0, 8] })],
    [51, reader(2, 'unorm', { l: [0, 8], a: [8, 8] })],
    [52, reader(1, 'unorm', { l: [0, 4], a: [4, 4] })],
    [81, reader(2, 'unorm', { l: [0, 16] })],
    [60, reader(2, 'snorm', { r: [0, 8], g: [8, 8] })],
    [63, reader(4, 'snorm', { r: [0, 8], g: [8, 8], b: [16, 8], a: [24, 8] })],
    [64, reader(4, 'snorm', { r: [0, 16], g: [16, 16] })],
    [110, reader(8, 'snorm', { r: [0, 16], g: [16, 16], b: [32, 16], a: [48, 16] })],
    [111, reader(2, 'half', { r: [0, 16] })],
    [112, reader(4, 'half', { r: [0, 16], g: [16, 16] })],
    [113, reader(8, 'half', { r: [0, 16], g: [16, 16], b: [32, 16], a: [48, 16] })],
    [114, reader(4, 'float', { r: [0, 32] })],
    [115, reader(8, 'float', { r: [0, 32], g: [32, 32] })],
    [116, reader(16, 'float', { r: [0, 32], g: [32, 32], b: [64, 32], a: [96, 32] })],
]));

/** The reader of a format's texels, or null for one it does not know. @param {number} format */
export const texelReader = format=>READERS.get(format) ?? null;
