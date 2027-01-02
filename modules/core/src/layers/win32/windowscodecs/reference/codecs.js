/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The codecs in JavaScript: what the crate (`images-rust`) is compared with, in no package.
 *
 * WIC's pixel formats: how many bits a pixel takes, and how a row of them is
 * read into red, green, blue and alpha and written back.
 *
 * A row is read into values of 0 to 1 (a float format's values as they are),
 * straight alpha, and told whether its colours are linear: the integer
 * formats hold sRGB colours, the float, half and fixed-point formats linear
 * (scRGB) ones, and a conversion between the two goes through the sRGB curve,
 * as Wine's converter test records Windows converting (125 of 255 is
 * 0.205079 in 128bppRGBAFloat). Grey is made of the linear colour's
 * luminance and written in the target's own curve. Between
 * two integer formats nothing passes through the curve, so 8-bit channels
 * move unchanged.
 */

import { putRow, rowBytes, rowByte, rowFields } from '../formats.js';
import { fromHalf, toHalf } from '../../../../system/floats.js';

/** @typedef {import('../formats.js').PixelRow} PixelRow */
/** @typedef {import('../formats.js').PixelFormat} PixelFormat */
/**
 * @typedef {Object} Codec
 * @property {(data: PixelRow, width: number, palette: number[] | null, into?: Float64Array)
 *     => Float64Array} read  a row into RGBA values
 * @property {(rgba: Float64Array, width: number, linear: boolean, palette: number[] | null,
 *     into?: Uint8Array) => Uint8Array} write
 *     RGBA values (linear or sRGB as `linear` says) into a row
 */

/** sRGB to linear, and back, on values of 0 to 1. @param {number} v */
const toLinear = v=>(v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
/** @param {number} v */
const toSrgb = v=>(v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);

/** @param {number} v */
const clamp = v=>(Number.isNaN(v) ? 0 : Math.min(1, Math.max(0, v)));
/** A value of 0 to 1 as an integer of `max`, rounded. @param {number} v @param {number} max */
const quantise = (v, max)=>Math.floor(clamp(v) * max + 0.5);

/**
 * The luminance of linear red, green and blue, by the weights Windows' grey
 * conversions answer with (SMPTE 240M's, not BT.709's 0.2126, 0.7152, 0.0722:
 * those give 229 where Wine's converter test records 230 for cyan).
 *
 * @param {number} r @param {number} g @param {number} b
 */
const luminance = (r, g, b)=>0.2125 * r + 0.7154 * g + 0.0721 * b;

/**
 * A grey of each texel in the target's own curve.
 *
 * @param {Float64Array} rgba @param {number} i  the texel's first value
 * @param {boolean} linear  whether `rgba` is linear @param {boolean} wantLinear
 */
const greyOf = (rgba, i, linear, wantLinear)=>{
    const [r, g, b] = linear ? [rgba[i], rgba[i + 1], rgba[i + 2]]
        : [toLinear(clamp(rgba[i])), toLinear(clamp(rgba[i + 1])), toLinear(clamp(rgba[i + 2]))];
    const y = luminance(r, g, b);
    return wantLinear ? y : toSrgb(clamp(y));
};

/**
 * The value of channel `c` in the curve `want`, from values in the curve
 * `have` (alpha is never curved).
 *
 * @param {Float64Array} rgba @param {number} i @param {number} c
 * @param {boolean} have @param {boolean} want
 */
const curved = (rgba, i, c, have, want)=>{
    const v = rgba[i + c];
    if (c === 3 || have === want)
    {
        return v;
    }
    return want ? toLinear(clamp(v)) : toSrgb(clamp(v));
};

/**
 * A palette colour (0xAARRGGBB) nearest a texel, by squared distance.
 *
 * @param {number[]} palette @param {number} r @param {number} g @param {number} b @param {number} a
 *     each 0 to 255
 */
function nearest(palette, r, g, b, a){
    let best = 0;
    let bestDistance = Infinity;
    for (let index = 0; index < palette.length; index++)
    {
        const colour = palette[index];
        const dr = (colour >>> 16 & 0xff) - r;
        const dg = (colour >>> 8 & 0xff) - g;
        const db = (colour & 0xff) - b;
        const da = (colour >>> 24) - a;
        const distance = dr * dr + dg * dg + db * db + da * da;
        if (distance < bestDistance)
        {
            bestDistance = distance;
            best = index;
            if (distance === 0)
            {
                break;
            }
        }
    }
    return best;
}

/**
 * An indexed format of `bits` a texel: indices through the palette.
 *
 * @param {number} bits
 * @returns {Codec}
 */
const indexedCodec = bits=>({
    read: (data, width, palette, into)=>{
        const out = into ?? new Float64Array(width * 4);
        const colours = palette ?? [];
        for (let x = 0; x < width; x++)
        {
            const bit = x * bits;
            const index = rowByte(data, bit >> 3) >> (8 - bits - (bit & 7)) & ((1 << bits) - 1);
            const colour = colours[index] ?? 0xff000000;
            out[x * 4] = (colour >>> 16 & 0xff) / 255;
            out[x * 4 + 1] = (colour >>> 8 & 0xff) / 255;
            out[x * 4 + 2] = (colour & 0xff) / 255;
            out[x * 4 + 3] = (colour >>> 24) / 255;
        }
        return out;
    },
    write: (rgba, width, linear, palette, into)=>{
        const out = into?.fill(0) ?? new Uint8Array(Math.ceil(width * bits / 8));
        const colours = palette ?? [];
        for (let x = 0; x < width; x++)
        {
            const i = x * 4;
            const index = colours.length === 0 ? 0 : nearest(colours,
                quantise(curved(rgba, i, 0, linear, false), 255),
                quantise(curved(rgba, i, 1, linear, false), 255),
                quantise(curved(rgba, i, 2, linear, false), 255), quantise(rgba[i + 3], 255));
            const bit = x * bits;
            out[bit >> 3] |= index << (8 - bits - (bit & 7));
        }
        return out;
    },
});

/**
 * A grey format of `bits` integer bits a texel (black and white is 1).
 *
 * @param {number} bits
 * @returns {Codec}
 */
const greyCodec = bits=>({
    read: (data, width, _, into)=>{
        const out = into ?? new Float64Array(width * 4);
        const max = 2 ** bits - 1;
        const view = rowFields(data);
        for (let x = 0; x < width; x++)
        {
            let value;
            if (bits === 16)
            {
                value = view.getUint16(x * 2, true);
            }
            else
            {
                const bit = x * bits;
                value = view.getUint8(bit >> 3) >> (8 - bits - (bit & 7)) & max;
            }
            out.fill(value / max, x * 4, x * 4 + 3);
            out[x * 4 + 3] = 1;
        }
        return out;
    },
    write: (rgba, width, linear, _, into)=>{
        const out = into?.fill(0) ?? new Uint8Array(Math.ceil(width * bits / 8));
        const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
        const max = 2 ** bits - 1;
        for (let x = 0; x < width; x++)
        {
            const value = quantise(greyOf(rgba, x * 4, linear, false), max);
            if (bits === 16)
            {
                view.setUint16(x * 2, value, true);
            }
            else
            {
                const bit = x * bits;
                out[bit >> 3] |= value << (8 - bits - (bit & 7));
            }
        }
        return out;
    },
});

/**
 * A format of whole channels: each `kind` ('u' unsigned normalised, 'f'
 * float, 'h' half), `size` bytes, in `order` (0 to 3 red to alpha, -1 a byte
 * kept and not read, written 255 or 1), premultiplied or not.
 *
 * @param {'u' | 'f' | 'h'} kind @param {number} size @param {number[]} order
 * @param {boolean} [premultiplied]
 * @returns {Codec}
 */
const channelCodec = (kind, size, order, premultiplied = false)=>{
    const max = 2 ** (size * 8) - 1;
    const hasAlpha = order.includes(3);
    const linear = kind !== 'u';
    return {
        read: (data, width, _, into)=>{
            const out = into ?? new Float64Array(width * 4);
            const view = rowFields(data);
            if (into && order.length === 1)
            {
                // 8bppAlpha carries no RGB, even on a reused row.
                out.fill(0);
            }
            for (let x = 0; x < width; x++)
            {
                const o = x * 4;
                out[o + 3] = 1;
                for (let k = 0; k < order.length; k++)
                {
                    const c = order[k];
                    if (c < 0)
                    {
                        continue;
                    }
                    const at = (x * order.length + k) * size;
                    out[o + c] = kind === 'f' ? view.getFloat32(at, true)
                        : kind === 'h' ? fromHalf(view.getUint16(at, true))
                            : (size === 1 ? view.getUint8(at) : view.getUint16(at, true)) / max;
                }
                if (premultiplied && out[o + 3] > 0)
                {
                    for (let c = 0; c < 3; c++)
                    {
                        out[o + c] /= out[o + 3];
                    }
                }
            }
            return out;
        },
        write: (rgba, width, from, _, into)=>{
            const out = into ?? new Uint8Array(width * order.length * size);
            const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
            for (let x = 0; x < width; x++)
            {
                const i = x * 4;
                const alpha = hasAlpha ? rgba[i + 3] : 1;
                for (let k = 0; k < order.length; k++)
                {
                    const c = order[k];
                    const at = (x * order.length + k) * size;
                    let value = c < 0 ? 1 : curved(rgba, i, c, from, linear);
                    if (premultiplied && c >= 0 && c < 3)
                    {
                        value *= alpha;
                    }
                    if (kind === 'f')
                    {
                        view.setFloat32(at, value, true);
                    }
                    else if (kind === 'h')
                    {
                        view.setUint16(at, toHalf(value), true);
                    }
                    else if (size === 1)
                    {
                        out[at] = quantise(value, max);
                    }
                    else
                    {
                        view.setUint16(at, quantise(value, max), true);
                    }
                }
            }
            return out;
        },
    };
};

/**
 * A format packed in a 16- or 32-bit word: fields [channel, bits] from bit 0
 * up, the word as wide as the fields.
 *
 * @param {[number, number][]} fields
 * @returns {Codec}
 */
const packedCodec = fields=>{
    const size = fields.reduce((sum, [, bits])=>sum + bits, 0) > 16 ? 4 : 2;
    return {
        read: (data, width, _, into)=>{
            const out = into ?? new Float64Array(width * 4);
            const view = rowFields(data);
            for (let x = 0; x < width; x++)
            {
                const word = size === 2 ? view.getUint16(x * 2, true) : view.getUint32(x * 4, true);
                out[x * 4 + 3] = 1;
                let at = 0;
                for (const [c, bits] of fields)
                {
                    out[x * 4 + c] = (word >>> at & ((1 << bits) - 1)) / ((1 << bits) - 1);
                    at += bits;
                }
            }
            return out;
        },
        write: (rgba, width, linear, _, into)=>{
            const out = into ?? new Uint8Array(width * size);
            const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
            for (let x = 0; x < width; x++)
            {
                let word = 0;
                let at = 0;
                for (const [c, bits] of fields)
                {
                    const value = curved(rgba, x * 4, c, linear, false);
                    // A field of 8 bits or fewer takes the 8-bit value's top
                    // bits, as WIC packs a colour; a wider one is quantised.
                    const field = bits <= 8 ? quantise(value, 255) >> (8 - bits)
                        : quantise(value, (1 << bits) - 1);
                    word = (word | field << at) >>> 0;
                    at += bits;
                }
                if (size === 2)
                {
                    view.setUint16(x * 2, word, true);
                }
                else
                {
                    view.setUint32(x * 4, word, true);
                }
            }
            return out;
        },
    };
};

/**
 * 32bppCMYK: cyan, magenta, yellow and black ink, a byte each, the colour
 * the inks leave of white (no colour management).
 *
 * @type {Codec}
 */
const CMYK_CODEC = {
    read: (data, width, _, into)=>{
        const out = into ?? new Float64Array(width * 4);
        for (let x = 0; x < width; x++)
        {
            const k = 1 - rowByte(data, x * 4 + 3) / 255;
            for (let c = 0; c < 3; c++)
            {
                out[x * 4 + c] = (1 - rowByte(data, x * 4 + c) / 255) * k;
            }
            out[x * 4 + 3] = 1;
        }
        return out;
    },
    write: (rgba, width, linear, _, into)=>{
        const out = into ?? new Uint8Array(width * 4);
        for (let x = 0; x < width; x++)
        {
            const rgb = [0, 1, 2].map(c=>clamp(curved(rgba, x * 4, c, linear, false)));
            const k = 1 - Math.max(...rgb);
            for (let c = 0; c < 3; c++)
            {
                out[x * 4 + c] = k >= 1 ? 0 : quantise((1 - rgb[c] - k) / (1 - k), 255);
            }
            out[x * 4 + 3] = quantise(k, 255);
        }
        return out;
    },
};

/**
 * A float grey format: one linear value.
 *
 * @param {'f' | 'h'} kind
 * @returns {Codec}
 */
const floatGreyCodec = kind=>({
    read: (data, width, _, into)=>{
        const out = into ?? new Float64Array(width * 4);
        const view = rowFields(data);
        for (let x = 0; x < width; x++)
        {
            const value = kind === 'f' ? view.getFloat32(x * 4, true)
                : fromHalf(view.getUint16(x * 2, true));
            out.fill(value, x * 4, x * 4 + 3);
            out[x * 4 + 3] = 1;
        }
        return out;
    },
    write: (rgba, width, linear, _, into)=>{
        const out = into ?? new Uint8Array(width * (kind === 'f' ? 4 : 2));
        const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
        for (let x = 0; x < width; x++)
        {
            const value = greyOf(rgba, x * 4, linear, true);
            if (kind === 'f')
            {
                view.setFloat32(x * 4, value, true);
            }
            else
            {
                view.setUint16(x * 2, toHalf(value), true);
            }
        }
        return out;
    },
});


const BGRA = [2, 1, 0, 3];
const RGBA = [0, 1, 2, 3];

/** Each format's, by its name. @type {Map<string, Codec>} */
const CODECS = new Map(/** @type {[string, Codec][]} */ ([
    ['1bppIndexed', indexedCodec(1)],
    ['2bppIndexed', indexedCodec(2)],
    ['4bppIndexed', indexedCodec(4)],
    ['8bppIndexed', indexedCodec(8)],
    ['BlackWhite', greyCodec(1)],
    ['2bppGray', greyCodec(2)],
    ['4bppGray', greyCodec(4)],
    ['8bppGray', greyCodec(8)],
    ['16bppGray', greyCodec(16)],
    ['8bppAlpha', channelCodec('u', 1, [3])],
    ['16bppBGR555', packedCodec([[2, 5], [1, 5], [0, 5]])],
    ['16bppBGR565', packedCodec([[2, 5], [1, 6], [0, 5]])],
    ['16bppBGRA5551', packedCodec([[2, 5], [1, 5], [0, 5], [3, 1]])],
    ['24bppBGR', channelCodec('u', 1, [2, 1, 0])],
    ['24bppRGB', channelCodec('u', 1, [0, 1, 2])],
    ['32bppBGR', channelCodec('u', 1, [2, 1, 0, -1])],
    ['32bppBGRA', channelCodec('u', 1, BGRA)],
    ['32bppPBGRA', channelCodec('u', 1, BGRA, true)],
    ['32bppRGB', channelCodec('u', 1, [0, 1, 2, -1])],
    ['32bppRGBA', channelCodec('u', 1, RGBA)],
    ['32bppPRGBA', channelCodec('u', 1, RGBA, true)],
    ['48bppRGB', channelCodec('u', 2, [0, 1, 2])],
    ['48bppBGR', channelCodec('u', 2, [2, 1, 0])],
    ['64bppRGB', channelCodec('u', 2, [0, 1, 2, -1])],
    ['64bppRGBA', channelCodec('u', 2, RGBA)],
    ['64bppBGRA', channelCodec('u', 2, BGRA)],
    ['64bppPRGBA', channelCodec('u', 2, RGBA, true)],
    ['64bppPBGRA', channelCodec('u', 2, BGRA, true)],
    ['32bppGrayFloat', floatGreyCodec('f')],
    ['16bppGrayHalf', floatGreyCodec('h')],
    ['96bppRGBFloat', channelCodec('f', 4, [0, 1, 2])],
    ['128bppRGBFloat', channelCodec('f', 4, [0, 1, 2, -1])],
    ['128bppRGBAFloat', channelCodec('f', 4, RGBA)],
    ['128bppPRGBAFloat', channelCodec('f', 4, RGBA, true)],
    ['48bppRGBHalf', channelCodec('h', 2, [0, 1, 2])],
    ['64bppRGBHalf', channelCodec('h', 2, [0, 1, 2, -1])],
    ['64bppRGBAHalf', channelCodec('h', 2, RGBA)],
    ['64bppPRGBAHalf', channelCodec('h', 2, RGBA, true)],
    ['32bppCMYK', CMYK_CODEC],
    ['32bppBGR101010', packedCodec([[2, 10], [1, 10], [0, 10]])],
]));

/** @param {PixelFormat} format */
export const codecOf = format=>/** @type {Codec} */ (CODECS.get(format.name));

/**
 * A row of one format in another.
 *
 * @param {PixelFormat} from @param {PixelFormat} to @param {PixelRow} row
 * @param {number} width @param {number[] | null} fromPalette @param {number[] | null} toPalette
 * @param {Float64Array} [scratch] @param {Uint8Array} [into]
 * @returns {Uint8Array}
 */
export function convertRow(from, to, row, width, fromPalette, toPalette, scratch, into){
    if (from === to)
    {
        const length = rowBytes(to, width);
        // The guest paths supply their destination. Standalone conversions
        // without one promise an independent result to their caller.
        const out = into ?? new Uint8Array(length);
        putRow(out, 0, row, length);
        return out;
    }
    const { read } = codecOf(from);
    const { write } = codecOf(to);
    const rgba = read(row, width, fromPalette, scratch);
    return write(rgba, width, from.linear, toPalette, into);
}
