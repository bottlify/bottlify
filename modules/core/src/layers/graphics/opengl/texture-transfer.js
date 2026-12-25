/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Pixel transfer for the sized formats (`formats.js`), both ways, as OpenGL
 * 4.6 sections 8.4.4 (unpacking), 8.5 (into the internal format) and 18.2.8
 * (packing) describe it.
 *
 * A program's pixels become four values a texel -- red, green, blue and alpha,
 * or depth and stencil -- in the specification's own terms: a normalised type
 * read as its fraction (an unsigned one c / (2^b - 1), a signed one
 * max(c / (2^(b-1) - 1), -1)), a float as it is, the components of an
 * integer format as the integers they are; the components the format lacks are
 * zero, and alpha one. Those values are then written in the internal format's
 * bytes: a normalised format clamps and rounds, a float format keeps the value
 * (a half float rounds to the nearest), an integer format clamps to its range.
 * Reading back is the same two steps the other way round.
 *
 * A layout that is the internal format's own -- RED/UNSIGNED_BYTE into R8,
 * RGBA/FLOAT into RGBA32F -- is copied row by row; nothing about the values
 * changes on the way.
 */

import { GL } from './constants.js';
import { INTEGER_CLIENT_FORMATS, TEX, isIntegerFormat, modelTexelBytes } from './formats.js';
import { GuestSpan, putRows, sourceFields } from '../internal/guest-span.js';
import { bitsFloat, fromHalf, toHalf } from '../../../system/floats.js';

/**
 * The pixel store state of one direction (OpenGL 4.6 table 8.1), 3D included.
 *
 * @typedef {Object} TransferState
 * @property {number} alignment
 * @property {number} rowLength
 * @property {number} skipRows
 * @property {number} skipPixels
 * @property {number} [imageHeight]
 * @property {number} [skipImages]
 * @property {boolean} swapBytes
 */

/**
 * Which of the four values each client component is, by format: red, green,
 * blue and alpha 0 to 3; for depth and stencil, depth 0 and stencil 1. `L` is
 * luminance, which becomes red (8.4.4.4), `I` intensity, the same.
 *
 * @type {ReadonlyMap<number, readonly number[]>}
 */
const SLOTS = new Map([
    [GL.RED, [0]], [GL.GREEN, [1]], [GL.BLUE, [2]], [GL.ALPHA, [3]], [TEX.RG, [0, 1]],
    [GL.RGB, [0, 1, 2]], [GL.BGR, [2, 1, 0]], [GL.RGBA, [0, 1, 2, 3]], [GL.BGRA, [2, 1, 0, 3]],
    [GL.LUMINANCE, [0]], [GL.LUMINANCE_ALPHA, [0, 3]],
    [GL.DEPTH_COMPONENT, [0]], [GL.STENCIL_INDEX, [1]], [GL.DEPTH_STENCIL, [0, 1]],
]);

/**
 * The unpacked types: bytes a component, and how one is read.
 *
 * @type {ReadonlyMap<number, { bytes: number, signed: boolean, float: boolean }>}
 */
const COMPONENT_TYPES = new Map([
    [GL.UNSIGNED_BYTE, { bytes: 1, signed: false, float: false }],
    [GL.BYTE, { bytes: 1, signed: true, float: false }],
    [GL.UNSIGNED_SHORT, { bytes: 2, signed: false, float: false }],
    [GL.SHORT, { bytes: 2, signed: true, float: false }],
    [GL.UNSIGNED_INT, { bytes: 4, signed: false, float: false }],
    [GL.INT, { bytes: 4, signed: true, float: false }],
    [TEX.HALF_FLOAT, { bytes: 2, signed: true, float: true }],
    [GL.FLOAT, { bytes: 4, signed: true, float: true }],
]);

/**
 * @typedef {{ bytes: number, formats: readonly number[],
 *     fields: readonly (readonly [number, number])[], encoding?: string }} PackedType
 */

/**
 * The packed types (table 8.5): a pixel's bytes, the formats it can carry,
 * and each component's field as [lowest bit, bits] in the order the format
 * lists its components. A field of special encoding says so.
 *
 * @type {ReadonlyMap<number, PackedType>}
 */
const PACKED = new Map([
    [GL.UNSIGNED_BYTE_3_3_2, { bytes: 1, formats: [GL.RGB], fields: [[5, 3], [2, 3], [0, 2]] }],
    [TEX.UNSIGNED_BYTE_2_3_3_REV, { bytes: 1, formats: [GL.RGB],
        fields: [[0, 3], [3, 3], [6, 2]] }],
    [GL.UNSIGNED_SHORT_5_6_5, { bytes: 2, formats: [GL.RGB],
        fields: [[11, 5], [5, 6], [0, 5]] }],
    [GL.UNSIGNED_SHORT_5_6_5_REV, { bytes: 2, formats: [GL.RGB],
        fields: [[0, 5], [5, 6], [11, 5]] }],
    [GL.UNSIGNED_SHORT_4_4_4_4, { bytes: 2, formats: [GL.RGBA, GL.BGRA],
        fields: [[12, 4], [8, 4], [4, 4], [0, 4]] }],
    [GL.UNSIGNED_SHORT_4_4_4_4_REV, { bytes: 2, formats: [GL.RGBA, GL.BGRA],
        fields: [[0, 4], [4, 4], [8, 4], [12, 4]] }],
    [GL.UNSIGNED_SHORT_5_5_5_1, { bytes: 2, formats: [GL.RGBA, GL.BGRA],
        fields: [[11, 5], [6, 5], [1, 5], [0, 1]] }],
    [GL.UNSIGNED_SHORT_1_5_5_5_REV, { bytes: 2, formats: [GL.RGBA, GL.BGRA],
        fields: [[0, 5], [5, 5], [10, 5], [15, 1]] }],
    [GL.UNSIGNED_INT_8_8_8_8, { bytes: 4, formats: [GL.RGBA, GL.BGRA],
        fields: [[24, 8], [16, 8], [8, 8], [0, 8]] }],
    [GL.UNSIGNED_INT_8_8_8_8_REV, { bytes: 4, formats: [GL.RGBA, GL.BGRA],
        fields: [[0, 8], [8, 8], [16, 8], [24, 8]] }],
    [GL.UNSIGNED_INT_10_10_10_2, { bytes: 4, formats: [GL.RGBA, GL.BGRA],
        fields: [[22, 10], [12, 10], [2, 10], [0, 2]] }],
    [GL.UNSIGNED_INT_2_10_10_10_REV, { bytes: 4, formats: [GL.RGBA, GL.BGRA],
        fields: [[0, 10], [10, 10], [20, 10], [30, 2]] }],
    [TEX.UNSIGNED_INT_10F_11F_11F_REV, { bytes: 4, formats: [GL.RGB],
        fields: [[0, 11], [11, 11], [22, 10]], encoding: 'float' }],
    [TEX.UNSIGNED_INT_5_9_9_9_REV, { bytes: 4, formats: [GL.RGB],
        fields: [[0, 9], [9, 9], [18, 9]], encoding: 'shared' }],
    [GL.UNSIGNED_INT_24_8, { bytes: 4, formats: [GL.DEPTH_STENCIL],
        fields: [[8, 24], [0, 8]] }],
    [TEX.FLOAT_32_UNSIGNED_INT_24_8_REV, { bytes: 8, formats: [GL.DEPTH_STENCIL],
        fields: [[0, 32], [32, 8]], encoding: 'float-depth' }],
]);

/** The client types of float values, which an integer format refuses. */
/** @type {ReadonlySet<number>} */
const FLOAT_TYPES = new Set([GL.FLOAT, TEX.HALF_FLOAT, TEX.UNSIGNED_INT_10F_11F_11F_REV,
    TEX.UNSIGNED_INT_5_9_9_9_REV]);

/** @type {ReadonlySet<number>} */
const DEPTH_FORMATS = new Set([GL.DEPTH_COMPONENT, GL.DEPTH_STENCIL]);

/**
 * The colour format an integer client format is the twin of, or the format
 * itself.
 *
 * @param {number} format
 */
const colourOf = format=>INTEGER_CLIENT_FORMATS.get(format) ?? format;

/**
 * The error a transfer between a sized format and a client layout raises
 * (8.4.4 and 8.5, for TexImage and GetTexImage alike), or zero.
 *
 * @param {import('./formats.js').SizedFormat} sized
 * @param {number} format @param {number} type
 * @returns {number}
 */
export function transferError(sized, format, type){
    const slots = SLOTS.get(colourOf(format));
    const packed = PACKED.get(type);
    if (!slots || (!packed && !COMPONENT_TYPES.has(type)))
    {
        return GL.INVALID_ENUM;
    }
    const integer = INTEGER_CLIENT_FORMATS.has(format);
    if (packed && !packed.formats.includes(colourOf(format)))
    {
        return GL.INVALID_OPERATION;
    }
    if (format === GL.DEPTH_STENCIL && !packed)
    {
        return GL.INVALID_OPERATION;
    }
    if (integer && FLOAT_TYPES.has(type))
    {
        return GL.INVALID_OPERATION;
    }
    if (integer !== isIntegerFormat(sized))
    {
        return GL.INVALID_OPERATION;
    }
    const depthInternal = sized.base === GL.DEPTH_COMPONENT || sized.base === GL.DEPTH_STENCIL;
    if (depthInternal !== DEPTH_FORMATS.has(format))
    {
        return GL.INVALID_OPERATION;
    }
    if ((sized.base === GL.STENCIL_INDEX) !== (format === GL.STENCIL_INDEX))
    {
        return GL.INVALID_OPERATION;
    }
    return 0;
}

/**
 * Where the rows and images of a client image lie.
 *
 * @param {number} width @param {number} height @param {number} format
 * @param {number} type @param {TransferState} state
 * @returns {{ pixelBytes: number, rowStride: number, imageStride: number,
 *     first: number } | null}
 */
export function clientLayout(width, height, format, type, state){
    const slots = SLOTS.get(colourOf(format));
    if (!slots)
    {
        return null;
    }
    const packed = PACKED.get(type);
    const component = COMPONENT_TYPES.get(type);
    if (!packed && !component)
    {
        return null;
    }
    const pixelBytes = packed ? packed.bytes
        : /** @type {{ bytes: number }} */ (component).bytes * slots.length;
    const groups = state.rowLength > 0 ? state.rowLength : width;
    const alignment = Math.max(1, state.alignment);
    const unaligned = groups * pixelBytes;
    // Section 8.4.4.1 pads a row only for an element narrower than the
    // alignment; both are powers of two, so the padding below is that rule.
    const rowStride = Math.ceil(unaligned / alignment) * alignment;
    const rows = (state.imageHeight ?? 0) > 0 ? /** @type {number} */ (state.imageHeight) : height;
    const imageStride = rowStride * rows;
    const first = (state.skipImages ?? 0) * imageStride + state.skipRows * rowStride
        + state.skipPixels * pixelBytes;
    return { pixelBytes, rowStride, imageStride, first };
}

/**
 * The bytes a client image spans from its pointer, skips included.
 *
 * @param {number} width @param {number} height @param {number} depth
 * @param {number} format @param {number} type @param {TransferState} state
 * @returns {number} zero for a layout that is none
 */
export function clientBytes(width, height, depth, format, type, state){
    const layout = clientLayout(width, height, format, type, state);
    if (!layout || width === 0 || height === 0 || depth === 0)
    {
        return 0;
    }
    return layout.first + (depth - 1) * layout.imageStride + (height - 1) * layout.rowStride
        + width * layout.pixelBytes;
}

// --- the small floats of the packed formats ---

/**
 * An unsigned float of `mantissa` bits and five of exponent, as R11F_G11F_B10F
 * keeps one (no sign; a negative is zero).
 *
 * @param {number} value @param {number} mantissaBits
 * @returns {number}
 */
function toSmallFloat(value, mantissaBits){
    if (!(value > 0))
    {
        return Number.isNaN(value) ? (0x1f << mantissaBits) | 1 : 0;
    }
    if (value === Infinity)
    {
        return 0x1f << mantissaBits;
    }
    // Rounded once, from the value itself: through a half float first a tie
    // could round twice. Too large a finite value is the largest finite one
    // (OpenGL 4.6 section 2.3.4.3).
    const max = (0x1e << mantissaBits) | ((1 << mantissaBits) - 1);
    const steps = 2 ** mantissaBits;
    if (value < 2 ** -14)
    {
        return Math.min(max, roundEven(value * 2 ** 14 * steps));
    }
    let exponent = Math.floor(Math.log2(value));
    // log2 can land a hair off for a value just under a power of two.
    if (2 ** exponent > value)
    {
        exponent--;
    }
    else if (2 ** (exponent + 1) <= value)
    {
        exponent++;
    }
    let mantissa = roundEven((value / 2 ** exponent - 1) * steps);
    if (mantissa === steps)
    {
        mantissa = 0;
        exponent++;
    }
    if (exponent > 15)
    {
        return max;
    }
    return ((exponent + 15) << mantissaBits) | mantissa;
}

/** @param {number} value @returns {number} the nearest integer, a tie to the even one */
function roundEven(value){
    const floor = Math.floor(value);
    const rest = value - floor;
    return rest > 0.5 || (rest === 0.5 && floor % 2 !== 0) ? floor + 1 : floor;
}

/** @param {number} bits @param {number} mantissaBits @returns {number} */
function fromSmallFloat(bits, mantissaBits){
    const exponent = bits >>> mantissaBits;
    const mantissa = bits & ((1 << mantissaBits) - 1);
    if (exponent === 0x1f)
    {
        return mantissa === 0 ? Infinity : NaN;
    }
    if (exponent === 0)
    {
        return mantissa / (1 << mantissaBits) * 2 ** -14;
    }
    return (1 + mantissa / (1 << mantissaBits)) * 2 ** (exponent - 15);
}

/**
 * RGB9_E5's encoding of the three values from `at` (section 8.5.2).
 *
 * @param {Float64Array} values @param {number} at
 * @returns {number} its bits as a signed word, which V8 keeps without an object
 */
function toSharedExponent(values, at){
    const max = (511 / 512) * 2 ** 16;
    const clamp = (/** @type {number} */ c)=>(c > 0 ? Math.min(c, max) : 0);
    const cr = clamp(values[at]);
    const cg = clamp(values[at + 1]);
    const cb = clamp(values[at + 2]);
    const largest = Math.max(cr, cg, cb);
    const floor = largest === 0 ? -16 : Math.floor(Math.log2(largest));
    let exponent = Math.max(-16, floor) + 1 + 15;
    let scale = 2 ** (exponent - 15 - 9);
    if (Math.floor(largest / scale + 0.5) === 512)
    {
        exponent++;
        scale *= 2;
    }
    return Math.floor(cr / scale + 0.5) | (Math.floor(cg / scale + 0.5) << 9)
        | (Math.floor(cb / scale + 0.5) << 18) | (exponent << 27);
}

/** RGB9_E5's value `k` of three. @param {number} word @param {number} k @returns {number} */
const fromSharedExponent = (word, k)=>
    ((word >>> 9 * k) & 0x1ff) * 2 ** ((word >>> 27) - 15 - 9);

// --- client pixels in and out ---

/** @typedef {import('../internal/guest-span.js').ByteSource} ByteSource */
/** @typedef {import('../../../system/port.js').GuestFields} Fields */

/** @param {Fields} view @param {number} at @param {boolean} little */
function wordOf(view, at, little){
    const value = view.getUint16(at, true);
    return little ? value : (value & 255) << 8 | value >>> 8;
}

/** @param {Fields} view @param {number} at @param {boolean} little */
function dwordOf(view, at, little){
    const value = view.getUint32(at, true);
    return little ? value
        : (value << 24 | (value & 0xff00) << 8 | value >>> 8 & 0xff00 | value >>> 24) >>> 0;
}

/** @param {Fields} view @param {number} at @param {boolean} little */
const floatOf = (view, at, little)=>little ? view.getFloat32(at, true)
    : bitsFloat(dwordOf(view, at, false));

/**
 * A component of an unpacked type as the value the specification converts
 * it to: a normalised fraction, or the integer as it is.
 *
 * @param {Fields} view @param {number} at @param {number} type
 * @param {boolean} little @param {boolean} integer
 * @returns {number}
 */
function readValue(view, at, type, little, integer){
    switch (type)
    {
        case GL.UNSIGNED_BYTE: {
            const c = view.getUint8(at);
            return integer ? c : c / 255;
        }
        case GL.BYTE: {
            const c = view.getInt8(at);
            return integer ? c : Math.max(c / 127, -1);
        }
        case GL.UNSIGNED_SHORT: {
            const c = wordOf(view, at, little);
            return integer ? c : c / 65535;
        }
        case GL.SHORT: {
            const c = wordOf(view, at, little) << 16 >> 16;
            return integer ? c : Math.max(c / 32767, -1);
        }
        case GL.UNSIGNED_INT: {
            const c = dwordOf(view, at, little);
            return integer ? c : c / 4294967295;
        }
        case GL.INT: {
            const c = dwordOf(view, at, little) | 0;
            return integer ? c : Math.max(c / 2147483647, -1);
        }
        case TEX.HALF_FLOAT:
            return fromHalf(wordOf(view, at, little));
        default:
            return floatOf(view, at, little);
    }
}

/**
 * `values[from]` as a component of an unsigned type: an integer, or a fraction of `max`; what is
 * no number is 0. Read here: V8 makes an object of a fraction handed to a function.
 *
 * @param {Float64Array} values @param {number} from @param {number} max @param {boolean} integer
 */
function unsignedOf(values, from, max, integer){
    const v = values[from];
    return Number.isNaN(v) ? 0 : integer ? Math.min(max, Math.max(0, Math.trunc(v)))
        : Math.round(Math.min(1, Math.max(0, v)) * max);
}

/** The same of a signed type.
 * @param {Float64Array} values @param {number} from @param {number} max @param {boolean} integer */
function signedOf(values, from, max, integer){
    const v = values[from];
    return Number.isNaN(v) ? 0 : integer ? Math.min(max, Math.max(-max - 1, Math.trunc(v)))
        : Math.round(Math.min(1, Math.max(-1, v)) * max);
}

/**
 * A value written as a component of an unpacked type: a normalised one
 * clamped and rounded (18.2.8), an integer one clamped to the type.
 *
 * @param {DataView} view @param {number} at @param {number} type
 * @param {Float64Array} values @param {number} from
 * @param {boolean} little @param {boolean} integer
 */
function writeValue(view, at, type, values, from, little, integer){
    switch (type)
    {
        case GL.UNSIGNED_BYTE:
            view.setUint8(at, unsignedOf(values, from, 255, integer));
            return;
        case GL.BYTE:
            view.setInt8(at, signedOf(values, from, 127, integer));
            return;
        case GL.UNSIGNED_SHORT:
            view.setUint16(at, unsignedOf(values, from, 65535, integer), little);
            return;
        case GL.SHORT:
            view.setInt16(at, signedOf(values, from, 32767, integer), little);
            return;
        case GL.UNSIGNED_INT:
            view.setUint32(at, unsignedOf(values, from, 4294967295, integer), little);
            return;
        case GL.INT:
            view.setInt32(at, signedOf(values, from, 2147483647, integer), little);
            return;
        case TEX.HALF_FLOAT:
            view.setUint16(at, toHalf(values[from]), little);
            return;
        default:
            view.setFloat32(at, values[from], little);
    }
}

/**
 * RGBA or depth and stencil (8.4.4). Missing channels are zero, alpha one.
 * @param {ByteSource} bytes  from the pointer on
 * @param {number} width @param {number} height @param {number} depth
 * @param {number} format @param {number} type @param {TransferState} state
 * @param {(values: Float64Array, row: number) => void} [emit]  consume a reusable row
 * @returns {Float64Array | null} the values (last row with emit), null for bytes too few
 */
export function decodeClient(bytes, width, height, depth, format, type, state, emit){
    const layout = clientLayout(width, height, format, type, state);
    const slots = SLOTS.get(colourOf(format));
    if (!layout || !slots
        || bytes.length < clientBytes(width, height, depth, format, type, state))
    {
        return null;
    }
    const integer = INTEGER_CLIENT_FORMATS.has(format) || format === GL.STENCIL_INDEX;
    const little = !state.swapBytes;
    // The pixels alone are read, a row at a time where others lie between: what a side reads is
    // what the one that draws is lent, and a small part of a large image is not all of it.
    const rowBytes = width * layout.pixelBytes;
    const together = layout.rowStride === rowBytes
        && (depth === 1 || layout.imageStride === rowBytes * height);
    let view = sourceFields(bytes.subarray(layout.first,
        layout.first + (together ? rowBytes * height * depth : rowBytes)));
    const out = new Float64Array((emit ? width : width * height * depth) * 4);
    const depthFormat = DEPTH_FORMATS.has(format) || format === GL.STENCIL_INDEX;
    if (!depthFormat)
    {
        for (let at = 3; at < out.length; at += 4)
        {
            out[at] = 1;
        }
    }
    const packed = PACKED.get(type);
    const component = COMPONENT_TYPES.get(type);
    const luminance = format === GL.LUMINANCE || format === GL.LUMINANCE_ALPHA;
    let texel = 0;
    for (let z = 0; z < depth; z++)
    {
        for (let y = 0; y < height; y++)
        {
            let at = together ? (z * height + y) * rowBytes : 0;
            if (!together && y + z > 0)
            {
                const from = layout.first + z * layout.imageStride + y * layout.rowStride;
                view = sourceFields(bytes.subarray(from, from + rowBytes));
            }
            for (let x = 0; x < width; x++, texel += 4, at += layout.pixelBytes)
            {
                if (packed)
                {
                    readPacked(view, at, packed, little, integer, slots, out, texel);
                    continue;
                }
                const size = /** @type {{ bytes: number }} */ (component).bytes;
                for (let k = 0; k < slots.length; k++)
                {
                    out[texel + slots[k]] = readValue(view, at + k * size, type, little,
                        integer || slots[k] === 1 && depthFormat);
                }
            }
            if (luminance)
            {
                for (let i = texel - width * 4; i < texel; i += 4)
                {
                    out[i + 1] = out[i];
                    out[i + 2] = out[i];
                }
            }
            if (emit)
            {
                emit(out, z * height + y);
                texel = 0;
            }
        }
    }
    return out;
}

/**
 * @param {Fields} view @param {number} at
 * @param {PackedType} packed
 * @param {boolean} little @param {boolean} integer @param {readonly number[]} slots
 * @param {Float64Array} out @param {number} texel
 */
function readPacked(view, at, packed, little, integer, slots, out, texel){
    if (packed.encoding === 'float-depth')
    {
        out[texel] = floatOf(view, at, little);
        out[texel + 1] = dwordOf(view, at + 4, little) & 0xff;
        return;
    }
    const word = packed.bytes === 1 ? view.getUint8(at)
        : packed.bytes === 2 ? wordOf(view, at, little) : dwordOf(view, at, little);
    if (packed.encoding === 'shared')
    {
        for (let k = 0; k < packed.fields.length; k++)
        {
            out[texel + slots[k]] = fromSharedExponent(word, k);
        }
        return;
    }
    // By index: a closure and a pair taken apart would be made at every texel.
    for (let k = 0; k < packed.fields.length; k++)
    {
        const low = packed.fields[k][0];
        const bits = packed.fields[k][1];
        const field = Math.floor(word / 2 ** low) % 2 ** bits;
        out[texel + slots[k]] = packed.encoding === 'float'
            ? fromSmallFloat(field, bits - 5)
            : integer || (slots[k] === 1 && packed.formats[0] === GL.DEPTH_STENCIL)
                ? field : field / (2 ** bits - 1);
    }
}

/**
 * A client image of four values a texel (18.2.8), the other way round from
 * `decodeClient`: luminance is red, a component the format has no place for
 * is dropped.
 *
 * @param {Float64Array} values @param {number} width @param {number} height @param {number} depth
 * @param {number} format @param {number} type @param {TransferState} state
 * @param {() => void} [refill]  puts the next texels in `values`, which holds a batch of them
 * @returns {Uint8Array | null}
 */
export function encodeClient(values, width, height, depth, format, type, state, refill){
    const layout = clientLayout(width, height, format, type, state);
    const slots = SLOTS.get(colourOf(format));
    if (!layout || !slots)
    {
        return null;
    }
    const out = new Uint8Array(clientBytes(width, height, depth, format, type, state));
    const view = new DataView(out.buffer);
    const integer = INTEGER_CLIENT_FORMATS.has(format) || format === GL.STENCIL_INDEX;
    const little = !state.swapBytes;
    const packed = PACKED.get(type);
    const size = COMPONENT_TYPES.get(type)?.bytes ?? 0;
    const depthFormat = DEPTH_FORMATS.has(format);
    let texel = 0;
    for (let z = 0; z < depth; z++)
    {
        for (let y = 0; y < height; y++)
        {
            let at = layout.first + z * layout.imageStride + y * layout.rowStride;
            for (let x = 0; x < width; x++, texel += 4, at += layout.pixelBytes)
            {
                if (refill && texel === values.length)
                {
                    refill();
                    texel = 0;
                }
                if (packed)
                {
                    writePacked(view, at, packed, little, integer, slots, values, texel);
                    continue;
                }
                for (let k = 0; k < slots.length; k++)
                {
                    writeValue(view, at + k * size, type, values, texel + slots[k], little,
                        integer || (slots[k] === 1 && depthFormat));
                }
            }
        }
    }
    return out;
}

/**
 * @param {DataView} view @param {number} at
 * @param {PackedType} packed
 * @param {boolean} little @param {boolean} integer @param {readonly number[]} slots
 * @param {Float64Array} values @param {number} texel
 */
function writePacked(view, at, packed, little, integer, slots, values, texel){
    if (packed.encoding === 'float-depth')
    {
        view.setFloat32(at, values[texel], little);
        view.setUint32(at + 4, Math.min(255, Math.max(0, values[texel + 1])), little);
        return;
    }
    let word = 0;
    if (packed.encoding === 'shared')
    {
        // Of RGB alone (`PACKED`), whose places are the first three.
        word = toSharedExponent(values, texel);
    }
    else
    {
        for (let k = 0; k < packed.fields.length; k++)
        {
            const low = packed.fields[k][0];
            const bits = packed.fields[k][1];
            const max = 2 ** bits - 1;
            const value = values[texel + slots[k]];
            const field = packed.encoding === 'float' ? toSmallFloat(value, bits - 5)
                : integer || (slots[k] === 1 && packed.formats[0] === GL.DEPTH_STENCIL)
                    ? Math.min(max, Math.max(0, Math.trunc(value)))
                    : Math.round(Math.min(1, Math.max(0, value)) * max);
            word += field * 2 ** low;
        }
    }
    if (packed.bytes === 1)
    {
        view.setUint8(at, word);
    }
    else if (packed.bytes === 2)
    {
        view.setUint16(at, word, little);
    }
    else
    {
        view.setUint32(at, word >>> 0, little);
    }
}

// --- the internal format's bytes ---

/** @param {import('./formats.js').SizedFormat} sized */
const componentsOf = sized=>(sized.base === GL.RED ? 1 : sized.base === TEX.RG ? 2 : 4);

/** The alpha a format of three components keeps, where `writeValue` reads it. */
const ONE = Float64Array.of(1);

/** @param {number} v */
const unit = v=>(Number.isNaN(v) ? 0 : Math.min(1, Math.max(0, v)));

/**
 * The internal format's bytes for four values a texel (8.5): a normalised
 * format clamps and rounds, an integer one clamps to its range, a float one
 * keeps the value; a depth of fixed point clamps to [0, 1].
 *
 * @param {Float64Array} values
 * @param {import('./formats.js').SizedFormat} sized
 * @param {Uint8Array} [into]  destination for the converted values
 * @returns {Uint8Array}
 */
export function encodeStorage(values, sized, into){
    const count = values.length / 4;
    const bytes = modelTexelBytes(sized);
    const out = into ?? new Uint8Array(count * bytes);
    const view = new DataView(out.buffer, out.byteOffset, count * bytes);
    const width = sized.bits[0];
    const components = componentsOf(sized);
    for (let i = 0; i < count; i++)
    {
        const at = i * bytes;
        const t = i * 4;
        switch (sized.packing ?? sized.kind)
        {
            case 'rgb10a2': {
                const integer = sized.kind === 'uint';
                view.setUint32(at, (unsignedOf(values, t, 1023, integer)
                    | (unsignedOf(values, t + 1, 1023, integer) << 10)
                    | (unsignedOf(values, t + 2, 1023, integer) << 20)
                    | (unsignedOf(values, t + 3, 3, integer) << 30)) >>> 0, true);
                break;
            }
            case 'r11g11b10':
                view.setUint32(at, (toSmallFloat(values[t], 6)
                    | (toSmallFloat(values[t + 1], 6) << 11)
                    | (toSmallFloat(values[t + 2], 5) << 22)) >>> 0, true);
                break;
            case 'rgb9e5':
                view.setUint32(at, toSharedExponent(values, t), true);
                break;
            case 'd24s8':
                view.setUint32(at, (Math.round(unit(values[t]) * 0xffffff)
                    | (Math.min(255, Math.max(0, values[t + 1])) << 24)) >>> 0, true);
                break;
            case 'd32fs8':
                view.setFloat32(at, sized.internal === TEX.DEPTH32F_STENCIL8 ? values[t]
                    : unit(values[t]), true);
                view.setUint32(at + 4, Math.min(255, Math.max(0, values[t + 1])), true);
                break;
            case 'depth':
                if (sized.depth === 16)
                {
                    view.setUint16(at, Math.round(unit(values[t]) * 65535), true);
                }
                else if (sized.depth === 24)
                {
                    view.setUint32(at, Math.round(unit(values[t]) * 0xffffff), true);
                }
                else
                {
                    // A float depth keeps what it is given; DEPTH_COMPONENT32
                    // is fixed point, its values clamped, kept as a float.
                    view.setFloat32(at, sized.internal === TEX.DEPTH_COMPONENT32F
                        ? values[t] : unit(values[t]), true);
                }
                break;
            case 'stencil':
                out[at] = Math.min(255, Math.max(0, values[t + 1]));
                break;
            default:
                for (let k = 0; k < components; k++)
                {
                    const opaque = sized.base === GL.RGB && k === 3;
                    writeValue(view, at + k * width / 8, storageType(sized),
                        opaque ? ONE : values, opaque ? 0 : t + k, true, isIntegerFormat(sized));
                }
        }
    }
    return out;
}

/**
 * The client type whose component is a component of this format's storage.
 *
 * @param {import('./formats.js').SizedFormat} sized
 * @returns {number}
 */
function storageType(sized){
    const width = sized.bits[0];
    if (sized.kind === 'float')
    {
        return width === 16 ? TEX.HALF_FLOAT : GL.FLOAT;
    }
    const signed = sized.kind === 'snorm' || sized.kind === 'int';
    return width === 8 ? (signed ? GL.BYTE : GL.UNSIGNED_BYTE)
        : width === 16 ? (signed ? GL.SHORT : GL.UNSIGNED_SHORT)
            : signed ? GL.INT : GL.UNSIGNED_INT;
}

/**
 * @param {DataView} view @param {number} at
 * @param {import('./formats.js').SizedFormat} sized
 */
export function storedDepth(view, at, sized){
    if (!sized.depth)
    {
        return 0;
    }
    return sized.depth === 16 ? view.getUint16(at, true) / 65535
        : sized.depth === 24 ? (view.getUint32(at, true) & 0xffffff) / 0xffffff
            : view.getFloat32(at, true);
}

/**
 * @param {DataView} view @param {number} at
 * @param {import('./formats.js').SizedFormat} sized
 */
export function storedStencil(view, at, sized){
    return sized.stencil ? view.getUint8(at + sized.depth / 8) : 0;
}

/**
 * The four values a texel of the internal format's bytes holds: the inverse
 * of `encodeStorage`, missing components zero and alpha one.
 *
 * @param {Uint8Array} bytes
 * @param {import('./formats.js').SizedFormat} sized
 * @param {Float64Array} [into]  new, or what this answered for the same format before
 * @returns {Float64Array}
 */
export function decodeStorage(bytes, sized, into){
    const texel = modelTexelBytes(sized);
    const count = Math.floor(bytes.byteLength / texel);
    const out = into ?? new Float64Array(count * 4);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = sized.bits[0];
    const components = componentsOf(sized);
    const depthLike = sized.kind === 'depth' || sized.kind === 'stencil';
    for (let i = 0; i < count; i++)
    {
        const at = i * texel;
        const t = i * 4;
        if (!depthLike)
        {
            out[t + 3] = 1;
        }
        switch (sized.packing ?? sized.kind)
        {
            case 'rgb10a2': {
                const word = view.getUint32(at, true);
                const integer = sized.kind === 'uint';
                out[t] = (word & 1023) / (integer ? 1 : 1023);
                out[t + 1] = ((word >>> 10) & 1023) / (integer ? 1 : 1023);
                out[t + 2] = ((word >>> 20) & 1023) / (integer ? 1 : 1023);
                out[t + 3] = (word >>> 30) / (integer ? 1 : 3);
                break;
            }
            case 'r11g11b10': {
                const word = view.getUint32(at, true);
                out[t] = fromSmallFloat(word & 0x7ff, 6);
                out[t + 1] = fromSmallFloat((word >>> 11) & 0x7ff, 6);
                out[t + 2] = fromSmallFloat(word >>> 22, 5);
                break;
            }
            case 'rgb9e5': {
                const word = view.getUint32(at, true);
                out[t] = fromSharedExponent(word, 0);
                out[t + 1] = fromSharedExponent(word, 1);
                out[t + 2] = fromSharedExponent(word, 2);
                break;
            }
            case 'd24s8':
            case 'd32fs8':
            case 'depth':
            case 'stencil':
                out[t] = storedDepth(view, at, sized);
                out[t + 1] = storedStencil(view, at, sized);
                break;
            default:
                for (let k = 0; k < components && k < 4; k++)
                {
                    out[t + k] = readValue(view, at + k * width / 8, storageType(sized), true,
                        isIntegerFormat(sized));
                }
                if (sized.base === GL.RGB)
                {
                    out[t + 3] = 1;
                }
        }
    }
    return out;
}

/** The texels decoded at a time: four doubles each, thirty-two times a byte's level whole. */
const BATCH = 1024;

/**
 * A level's texels decoded a batch at a time, in their order, into one room.
 *
 * @param {Uint8Array} bytes @param {import('./formats.js').SizedFormat} sized
 * @param {(values: Float64Array, texels: number, first: number) => void} work  the first
 *     `texels` of `values`, from the level's texel `first`
 */
export function eachDecoded(bytes, sized, work){
    const texel = modelTexelBytes(sized);
    const count = Math.floor(bytes.byteLength / texel);
    const values = new Float64Array(Math.min(BATCH, count) * 4);
    for (let first = 0; first < count; first += BATCH)
    {
        const texels = Math.min(BATCH, count - first);
        decodeStorage(bytes.subarray(first * texel, (first + texels) * texel), sized, values);
        work(values, texels, first);
    }
}

/**
 * One format's bytes as another's.
 *
 * @param {Uint8Array} bytes @param {import('./formats.js').SizedFormat} from
 * @param {import('./formats.js').SizedFormat} to
 * @returns {Uint8Array}
 */
export function convertStorage(bytes, from, to){
    const texel = modelTexelBytes(to);
    const out = new Uint8Array(Math.floor(bytes.byteLength / modelTexelBytes(from)) * texel);
    eachDecoded(bytes, from, (values, texels, first)=>encodeStorage(
        texels * 4 === values.length ? values : values.subarray(0, texels * 4), to,
        out.subarray(first * texel, (first + texels) * texel)));
    return out;
}

/**
 * The client layout that is the internal format's own bytes, for a copy row
 * by row: the format's components in its order, of its own type, no
 * conversion on the way. Null where the values would change.
 *
 * @param {import('./formats.js').SizedFormat} sized
 * @returns {{ format: number, type: number } | null}
 */
export function storageLayout(sized){
    if (sized.packing || sized.compressed || sized.kind === 'snorm' || sized.base === GL.RGB
        || (sized.kind === 'depth' && sized.depth !== 16
            && sized.internal !== TEX.DEPTH_COMPONENT32F)
        || sized.kind === 'stencil')
    {
        // A signed normalised byte reads -128 as -1 and writes it back as -127.
        return null;
    }
    const integer = isIntegerFormat(sized);
    const format = sized.kind === 'depth' ? GL.DEPTH_COMPONENT
        : sized.base === GL.RED ? (integer ? TEX.RED_INTEGER : GL.RED)
            : sized.base === TEX.RG ? (integer ? TEX.RG_INTEGER : TEX.RG)
                : integer ? TEX.RGBA_INTEGER : GL.RGBA;
    const type = sized.kind === 'depth' ? (sized.depth === 16 ? GL.UNSIGNED_SHORT : GL.FLOAT)
        : storageType(sized);
    return { format, type };
}

/**
 * A client image as the internal format's bytes: copied row by row where the
 * layout is the format's own and the bytes need no swap, converted otherwise.
 *
 * @param {ByteSource} bytes @param {number} width @param {number} height
 * @param {number} depth @param {number} format @param {number} type
 * @param {TransferState} state @param {import('./formats.js').SizedFormat} sized
 * @returns {Uint8Array | null}
 */
export function unpackToStorage(bytes, width, height, depth, format, type, state, sized){
    const own = storageLayout(sized);
    if (own && own.format === format && own.type === type
        && (!state.swapBytes || modelTexelBytes(sized) / componentsOf(sized) === 1))
    {
        const layout = /** @type {NonNullable<ReturnType<typeof clientLayout>>} */ (
            clientLayout(width, height, format, type, state));
        if (bytes.length < clientBytes(width, height, depth, format, type, state))
        {
            return null;
        }
        const row = width * layout.pixelBytes;
        const out = new Uint8Array(row * height * depth);
        for (let z = 0; z < depth; z++)
        {
            putRows(out, z * height * row, row, bytes, layout.first + z * layout.imageStride,
                layout.rowStride, row, height);
        }
        return out;
    }
    const fast = unpackByRows(bytes, width, height, depth, format, type, state, sized);
    if (fast !== undefined)
    {
        return fast;
    }
    // Packed and reordered pixels need four doubles of precision per texel.
    // Reuse a single row while writing the final image in its storage layout.
    if (!clientLayout(width, height, format, type, state)
        || bytes.length < clientBytes(width, height, depth, format, type, state))
    {
        return null;
    }
    const row = width * modelTexelBytes(sized);
    const out = new Uint8Array(row * height * depth);
    const values = decodeClient(bytes, width, height, depth, format, type, state, (data, y)=>{
        encodeStorage(data, sized, out.subarray(y * row, (y + 1) * row));
    });
    return values ? out : null;
}

/** The typed array each unpacked client type reads as. */
const ELEMENTS = new Map(/** @type {[number, any][]} */ ([
    [GL.UNSIGNED_BYTE, Uint8Array], [GL.BYTE, Int8Array], [GL.UNSIGNED_SHORT, Uint16Array],
    [GL.SHORT, Int16Array], [GL.UNSIGNED_INT, Uint32Array], [GL.INT, Int32Array],
    [GL.FLOAT, Float32Array], [TEX.HALF_FLOAT, Uint16Array],
]));

/**
 * What one client component is as a value: `readValue`'s conversion, for a
 * typed array's element.
 *
 * @param {number} type @param {boolean} integer
 * @returns {(raw: number) => number}
 */
function componentReader(type, integer){
    if (type === TEX.HALF_FLOAT)
    {
        return fromHalf;
    }
    if (type === GL.FLOAT || integer)
    {
        return raw=>raw;
    }
    switch (type)
    {
        case GL.UNSIGNED_BYTE:
            return raw=>raw / 255;
        case GL.BYTE:
            return raw=>Math.max(raw / 127, -1);
        case GL.UNSIGNED_SHORT:
            return raw=>raw / 65535;
        case GL.SHORT:
            return raw=>Math.max(raw / 32767, -1);
        case GL.UNSIGNED_INT:
            return raw=>raw / 4294967295;
        default:
            return raw=>Math.max(raw / 2147483647, -1);
    }
}

/**
 * How a value becomes one component of a format's storage: `writeValue`'s
 * conversion, into the typed array of the storage's components.
 *
 * @param {import('./formats.js').SizedFormat} sized
 * @returns {{ Elements: any, write: (value: number) => number }}
 */
function componentWriter(sized){
    const type = storageType(sized);
    const Elements = type === TEX.HALF_FLOAT ? Uint16Array : ELEMENTS.get(type);
    const bits = sized.bits[0];
    if (sized.kind === 'float')
    {
        return { Elements, write: bits === 16 ? toHalf : value=>value };
    }
    const integer = isIntegerFormat(sized);
    const signed = sized.kind === 'snorm' || sized.kind === 'int';
    const max = signed ? 2 ** (bits - 1) - 1 : 2 ** bits - 1;
    const min = signed ? (integer ? -max - 1 : -1) : 0;
    return {
        Elements,
        write: integer
            ? value=>(Number.isNaN(value) ? 0 : Math.min(max, Math.max(min, Math.trunc(value))))
            : value=>(Number.isNaN(value) ? 0
                : Math.round(Math.min(1, Math.max(min, value)) * max)),
    };
}

/**
 * The conversion a row at a time, through typed arrays, where the client's
 * components are the format's in its order (RED, RG, RGB, RGBA and their
 * integer twins) of an unpacked type: the same values `decodeClient` and
 * `encodeStorage` make, without four values a texel in between.
 *
 * @param {ByteSource} bytes @param {number} width @param {number} height
 * @param {number} depth @param {number} format @param {number} type
 * @param {TransferState} state @param {import('./formats.js').SizedFormat} sized
 * @returns {Uint8Array | null | undefined} undefined where this does not apply
 */
function unpackByRows(bytes, width, height, depth, format, type, state, sized){
    const Source = ELEMENTS.get(type);
    const slots = SLOTS.get(colourOf(format));
    if (!Source || !slots || sized.packing || sized.compressed || sized.kind === 'depth'
        || sized.kind === 'stencil' || format === GL.LUMINANCE || slots.some((slot, k)=>slot !== k)
        || (state.swapBytes && Source.BYTES_PER_ELEMENT > 1))
    {
        return undefined;
    }
    const layout = /** @type {NonNullable<ReturnType<typeof clientLayout>>} */ (
        clientLayout(width, height, format, type, state));
    if (bytes.length < clientBytes(width, height, depth, format, type, state))
    {
        return null;
    }
    const given = slots.length;
    const kept = componentsOf(sized);
    const integer = INTEGER_CLIENT_FORMATS.has(format);
    const read = componentReader(type, integer);
    const { Elements, write } = componentWriter(sized);
    const out = new Uint8Array(width * height * depth * modelTexelBytes(sized));
    const into = new Elements(out.buffer);
    // What a component the client gave none of holds: zero, alpha one.
    const missing = [0, 1, 2, 3].map(k=>write(k === 3 ? 1 : 0));
    const rgb = sized.base === GL.RGB;
    const rowBytes = width * layout.pixelBytes;
    let at = 0;
    for (let z = 0; z < depth; z++)
    {
        for (let y = 0; y < height; y++)
        {
            const from = layout.first + z * layout.imageStride + y * layout.rowStride;
            const row = bytes instanceof GuestSpan
                ? bytes.guest.contiguous(bytes.address + from, rowBytes)
                : bytes.subarray(from, from + rowBytes);
            if (!row || row.byteOffset % Source.BYTES_PER_ELEMENT !== 0)
            {
                const fields = sourceFields(row ?? bytes.subarray(from, from + rowBytes));
                for (let x = 0; x < width; x++)
                {
                    for (let k = 0; k < kept; k++)
                    {
                        const offset = (x * given + k) * Source.BYTES_PER_ELEMENT;
                        into[at++] = k < given && !(rgb && k === 3)
                            ? write(readValue(fields, offset, type, true, integer)) : missing[k];
                    }
                }
                continue;
            }
            const source = new Source(row.buffer, row.byteOffset, width * given);
            for (let x = 0; x < width; x++)
            {
                for (let k = 0; k < kept; k++)
                {
                    into[at++] = k < given && !(rgb && k === 3)
                        ? write(read(source[x * given + k])) : missing[k];
                }
            }
        }
    }
    return out;
}

/**
 * The internal format's bytes as a client image (glGetTexImage).
 *
 * @param {Uint8Array} stored @param {number} width @param {number} height
 * @param {number} depth @param {number} format @param {number} type
 * @param {TransferState} state @param {import('./formats.js').SizedFormat} sized
 * @returns {Uint8Array | null}
 */
export function packFromStorage(stored, width, height, depth, format, type, state, sized){
    const texel = modelTexelBytes(sized);
    const values = new Float64Array(Math.min(BATCH, width * height * depth) * 4);
    let first = 0;
    const next = ()=>{
        decodeStorage(stored.subarray(first * texel, (first + BATCH) * texel), sized, values);
        first += BATCH;
    };
    next();
    return encodeClient(values, width, height, depth, format, type, state, next);
}
