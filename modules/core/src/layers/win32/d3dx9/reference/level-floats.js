/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The loops of `levels-rust` in JavaScript: what the gate compares them with, in no package.
 */

import { toHalf } from '../../../../system/floats.js';
import { FMT, blockBytes } from '../formats.js';
import { lacking, rangeBetween, texelForm, valueAt } from '../texel-floats.js';

/** @typedef {import('../texel-floats.js').Field} Field */
/** @typedef {import('../texel-floats.js').TexelForm} TexelForm */

/** What a luminance takes of red, green and blue. */
const LUMINANCE = [0.2125, 0.7154, 0.0721];

/** Puts a field's bits into a texel of zeros. @param {DataView} view @param {number} at
 * @param {Field} field @param {number} value */
function putBits(view, at, { from, count }, value){
    for (let taken = 0; taken < count;)
    {
        const bit = from + taken;
        const some = Math.min(count - taken, 8 - bit % 8);
        const byte = at + (bit >> 3);
        view.setUint8(byte, view.getUint8(byte)
            | (Math.floor(value / 2 ** taken) & (1 << some) - 1) << bit % 8);
        taken += some;
    }
}

/** @param {DataView} view @param {number} at @param {Field} field @param {number} value
 * @param {number} [nudge]  What a dither adds, in steps of the channel. */
function putValue(view, at, field, value, nudge = 0){
    const { from, count, stored } = field;
    if (stored === 'float')
    {
        view.setFloat32(at + from / 8, value, true);
    }
    else if (stored === 'half')
    {
        putBits(view, at, field, toHalf(value));
    }
    else if (stored === 'unorm')
    {
        putBits(view, at, field, Math.floor(held(value, 0) * (2 ** count - 1) + 0.5 + nudge));
    }
    else
    {
        // Rounded as D3DX does it: half added, then cut towards zero on either side.
        const steps = Math.trunc(held(value, -1) * (2 ** (count - 1) - 1) + 0.5);
        putBits(view, at, field, steps < 0 ? steps + 2 ** count : steps);
    }
}

/** A value held to what a normalized channel has; no number is one. @param {number} value
 * @param {number} least */
const held = (value, least)=>(value < least ? least : value <= 1 ? value : 1);

/** @param {Uint8Array} bytes */
const viewOf = bytes=>new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/**
 * Packed texels as floats, in the range each channel is held in.
 *
 * @param {number} format @param {Uint8Array} bytes @param {Float32Array} out  rgba
 */
export function readTexels(format, bytes, out){
    const { bytes: size, channels } = /** @type {TexelForm} */ (texelForm(format));
    const view = viewOf(bytes);
    for (let i = 0; i < out.length; i++)
    {
        const field = channels[i & 3];
        out[i] = field ? valueAt(view, (i >> 2) * size, field) : lacking(format, i & 3);
    }
}

/** An ordered dither over four by four texels, in steps of a channel, each less than half of one. */
const DITHER = [[15, -1, 11, -5], [-9, 7, -13, 3], [9, -7, 13, -3], [-15, 1, -11, 5]]
    .map(row=>row.map(value=>value / 32));

/** @param {number} texel @param {{ width: number, height: number }} slice */
function nudgeAt(texel, { width, height }){
    const line = Math.floor(texel / width);
    return DITHER[line % height & 3][(texel % width & 3) + (Math.floor(line / height) & 3) & 3];
}

/**
 * Floats packed as a format's texels: each channel in the range the format holds it in.
 *
 * @param {number} format @param {Float32Array} rgba @param {Uint8Array} out
 * @param {{ width: number, height: number } | null} [dither]  A slice's size, to dither it.
 */
export function writeTexels(format, rgba, out, dither = null){
    const { bytes: size, channels, grey, spare } = /** @type {TexelForm} */ (texelForm(format));
    const view = viewOf(out);
    out.fill(0);
    for (let i = 0; i < rgba.length; i += 4)
    {
        const texel = i / 4;
        const at = texel * size;
        const nudge = dither ? nudgeAt(texel, dither) : 0;
        for (let channel = grey ? 2 : 0; channel < 4; channel++)
        {
            const field = channels[channel];
            field && putValue(view, at, field, grey && channel === 2
                ? LUMINANCE.reduce((sum, part, of)=>sum + part * held(rgba[i + of], 0), 0)
                : rgba[i + channel], nudge);
        }
        spare && putValue(view, at, spare, 1);
    }
}

/** @param {Float32Array} rgba @param {number} from @param {number} to */
export function changeRange(rgba, from, to){
    for (let channel = 0; channel < 4; channel++)
    {
        const [scale, offset] = rangeBetween(from, to, channel);
        for (let i = channel; i < rgba.length; i += 4)
        {
            rgba[i] = rgba[i] * scale + offset;
        }
    }
}

/** A colour of R5G6B5. @param {number} value @returns {number[]} */
const colourOf = value=>[(value >> 11) / 31, (value >> 5 & 63) / 63, (value & 31) / 31];

/**
 * The four colours a block's texels are chosen from.
 *
 * @param {DataView} view @param {number} at @param {boolean} opaque
 *     Whether it is of a format with an alpha beside, whose blocks have no clear texel.
 * @returns {number[][]}  Red, green, blue and alpha.
 */
function coloursOf(view, at, opaque){
    const [first, second] = [view.getUint16(at, true), view.getUint16(at + 2, true)];
    const [a, b] = [colourOf(first), colourOf(second)];
    /** @param {number} share */
    const between = share=>[...a.map((value, i)=>value * (1 - share) + b[i] * share), 1];
    return [[...a, 1], [...b, 1], ...(opaque || first > second ? [between(1 / 3), between(2 / 3)]
        : [between(1 / 2), [0, 0, 0, 0]])];
}

/** The alphas a DXT4 or DXT5 block's texels are chosen from. @param {number} a @param {number} b */
const alphasOf = (a, b)=>[a, b, ...(a > b
    ? [1, 2, 3, 4, 5, 6].map(i=>(a * (7 - i) + b * i) / 7)
    : [...[1, 2, 3, 4].map(i=>(a * (5 - i) + b * i) / 5), 0, 255])].map(value=>value / 255);

/**
 * @param {number} format @param {Uint8Array} blocks @param {number} width @param {number} height
 * @param {Float32Array} out  rgba
 */
export function readBlocks(format, blocks, width, height, out){
    const view = new DataView(blocks.buffer, blocks.byteOffset, blocks.byteLength);
    const size = blockBytes(format);
    const plain = format === FMT.DXT1;
    const stepped = format === FMT.DXT4 || format === FMT.DXT5;
    const across = Math.max(1, Math.ceil(width / 4));
    for (let block = 0; block * size < blocks.length; block++)
    {
        const at = block * size;
        const [left, top] = [block % across * 4, Math.floor(block / across) * 4];
        const colours = coloursOf(view, at + size - 8, !plain);
        const chosen = view.getUint32(at + size - 4, true);
        const alphas = stepped ? alphasOf(blocks[at], blocks[at + 1]) : null;
        for (let i = 0; i < 16; i++)
        {
            const [x, y] = [left + i % 4, top + (i >> 2)];
            if (x >= width || y >= height)
            {
                continue;
            }
            const to = (y * width + x) * 4;
            out.set(colours[chosen >>> 2 * i & 3], to);
            if (alphas)
            {
                // Three bits each from the third byte on, across the bytes' ends.
                const bit = i * 3;
                const pair = view.getUint16(at + 2 + Math.min(4, bit >> 3), true);
                const chosen = pair >> bit - 8 * Math.min(4, bit >> 3) & 7;
                out.set(alphas.slice(chosen, chosen + 1), to + 3);
            }
            else if (!plain)
            {
                out[to + 3] = (blocks[at + (i >> 1)] >> 4 * (i & 1) & 15) / 15;
            }
        }
    }
}
