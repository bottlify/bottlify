/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The texels of a Direct3D 9 format as numbers, whole: each channel by where its bits lie, for
 * what needs more than the eight bits a channel of the working form `formats.js` names.
 */

import { FMT } from './formats.js';

/** @typedef {'unorm' | 'snorm' | 'half' | 'float'} Stored */
/** @typedef {{ from: number, count: number, stored: Stored }} Field  Bits of a texel. */
/** @typedef {Pick<DataView, 'getUint8' | 'getFloat32'>} TexelBytes */
/**
 * @typedef {Object} TexelForm
 * @property {number} bytes
 * @property {(Field | null)[]} channels  Red, green, blue and alpha; null for one it lacks.
 * @property {boolean} grey  One luminance for the three colours.
 * @property {Field | null} spare  Bits that mean nothing, written as ones.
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

/** A field's bits, lowest first. @param {TexelBytes} view @param {number} at @param {Field} field */
export function bitsAt(view, at, { from, count }){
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

/** @param {TexelBytes} view @param {number} at @param {Field} field */
export function valueAt(view, at, field){
    const { from, count, stored } = field;
    if (stored === 'float')
    {
        return view.getFloat32(at + from / 8, true);
    }
    const value = bitsAt(view, at, field);
    if (stored === 'unorm')
    {
        return value / (2 ** count - 1);
    }
    if (stored === 'snorm')
    {
        const signed = value >= 2 ** (count - 1) ? value - 2 ** count : value;
        return Math.max(-1, signed / (2 ** (count - 1) - 1));
    }
    return halfValue(value);
}

/**
 * @param {number} bytes @param {Stored} stored
 * @param {Partial<Record<'r' | 'g' | 'b' | 'a' | 'l' | 'x', [from: number, count: number,
 *     stored?: Stored]>>} fields  l: one for all the colours; x: bits that mean nothing.
 * @returns {TexelForm}
 */
function form(bytes, stored, { r, g, b, a, l, x }){
    const [spare, ...channels] = [x, l ?? r, l ?? g, l ?? b, a].map(field=>(field
        ? { from: field[0], count: field[1], stored: field[2] ?? stored } : null));
    return { bytes, grey: Boolean(l), channels, spare };
}

/** @type {Map<number, TexelForm>} */
const FORMS = new Map(/** @type {[number, TexelForm][]} */ ([
    [20, form(3, 'unorm', { r: [16, 8], g: [8, 8], b: [0, 8] })],
    [21, form(4, 'unorm', { r: [16, 8], g: [8, 8], b: [0, 8], a: [24, 8] })],
    [22, form(4, 'unorm', { r: [16, 8], g: [8, 8], b: [0, 8], x: [24, 8] })],
    [23, form(2, 'unorm', { r: [11, 5], g: [5, 6], b: [0, 5] })],
    [24, form(2, 'unorm', { r: [10, 5], g: [5, 5], b: [0, 5], x: [15, 1] })],
    [25, form(2, 'unorm', { r: [10, 5], g: [5, 5], b: [0, 5], a: [15, 1] })],
    [26, form(2, 'unorm', { r: [8, 4], g: [4, 4], b: [0, 4], a: [12, 4] })],
    [27, form(1, 'unorm', { r: [5, 3], g: [2, 3], b: [0, 2] })],
    [28, form(1, 'unorm', { a: [0, 8] })],
    [29, form(2, 'unorm', { r: [5, 3], g: [2, 3], b: [0, 2], a: [8, 8] })],
    [30, form(2, 'unorm', { r: [8, 4], g: [4, 4], b: [0, 4], x: [12, 4] })],
    [31, form(4, 'unorm', { r: [0, 10], g: [10, 10], b: [20, 10], a: [30, 2] })],
    [32, form(4, 'unorm', { r: [0, 8], g: [8, 8], b: [16, 8], a: [24, 8] })],
    [33, form(4, 'unorm', { r: [0, 8], g: [8, 8], b: [16, 8], x: [24, 8] })],
    [34, form(4, 'unorm', { r: [0, 16], g: [16, 16] })],
    [35, form(4, 'unorm', { r: [20, 10], g: [10, 10], b: [0, 10], a: [30, 2] })],
    [36, form(8, 'unorm', { r: [0, 16], g: [16, 16], b: [32, 16], a: [48, 16] })],
    [50, form(1, 'unorm', { l: [0, 8] })],
    [51, form(2, 'unorm', { l: [0, 8], a: [8, 8] })],
    [52, form(1, 'unorm', { l: [0, 4], a: [4, 4] })],
    [81, form(2, 'unorm', { l: [0, 16] })],
    [60, form(2, 'snorm', { r: [0, 8], g: [8, 8] })],
    [61, form(2, 'snorm', { r: [0, 5], g: [5, 5], a: [10, 6, 'unorm'] })],
    // D3DX keeps the luminance of a bump map in the alpha.
    [62, form(4, 'snorm', { r: [0, 8], g: [8, 8], a: [16, 8, 'unorm'] })],
    [63, form(4, 'snorm', { r: [0, 8], g: [8, 8], b: [16, 8], a: [24, 8] })],
    [64, form(4, 'snorm', { r: [0, 16], g: [16, 16] })],
    [67, form(4, 'snorm', { r: [0, 10], g: [10, 10], b: [20, 10], a: [30, 2, 'unorm'] })],
    [110, form(8, 'snorm', { r: [0, 16], g: [16, 16], b: [32, 16], a: [48, 16] })],
    [111, form(2, 'half', { r: [0, 16] })],
    [112, form(4, 'half', { r: [0, 16], g: [16, 16] })],
    [113, form(8, 'half', { r: [0, 16], g: [16, 16], b: [32, 16], a: [48, 16] })],
    [114, form(4, 'float', { r: [0, 32] })],
    [115, form(8, 'float', { r: [0, 32], g: [32, 32] })],
    [116, form(16, 'float', { r: [0, 32], g: [32, 32], b: [64, 32], a: [96, 32] })],
    [117, form(2, 'snorm', { r: [0, 8], g: [8, 8] })],
]));

/** D3DFMT_CxV8U8: its third channel is what the two held leave of a unit vector. */
export const CXV8U8 = 117;

/** How a format's texels lie, or null for one this does not know. @param {number} format */
export const texelForm = format=>FORMS.get(format) ?? null;

/**
 * The reader of a format's texels for a sum over them: red, green, blue and alpha, a colour the
 * format lacks 0 and an alpha 1. Null for a format it does not know.
 *
 * @param {number} format
 * @returns {{ bytes: number, read: (view: TexelBytes, at: number) => number[] } | null}
 */
export function texelReader(format){
    const known = texelForm(format);
    return known && { bytes: known.bytes, read: (view, at)=>known.channels.map((field, i)=>(field
        ? valueAt(view, at, field) : i === 3 ? 1 : 0)) };
}

/** What a channel a format lacks is when its texels are converted: one, but black for A8's.
 * @param {number} format @param {number} channel */
export const lacking = (format, channel)=>(format === FMT.A8 && channel < 3 ? 0 : 1);

/**
 * What takes a channel from the range one format holds it in to another's, a factor and what is
 * added: a signed channel's -1 to 1 is an unsigned one's 0 to 1, and a float stays what it is.
 *
 * @param {number} from @param {number} to @param {number} channel @returns {[number, number]}
 */
export function rangeBetween(from, to, channel){
    const had = texelForm(from)?.channels[channel]?.stored
        ?? (from === CXV8U8 && channel === 2 ? 'snorm' : null);
    const wants = texelForm(to)?.channels[channel]?.stored;
    return had === 'snorm' && wants === 'unorm' ? [0.5, 0.5]
        : had === 'unorm' && wants === 'snorm' ? [2, -1] : [1, 0];
}

/**
 * Whether two texels of a format are the same where it keeps anything: bits it does not use are
 * no difference.
 *
 * @param {TexelForm} of @param {DataView} a @param {number} at @param {DataView} b
 */
export const sameTexel = (of, a, at, b)=>of.channels.every(field=>!field
    || bitsAt(a, at, field) === bitsAt(b, 0, field));
