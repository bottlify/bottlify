/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Texture images: how guest pixels become texels, how a texel is looked up,
 * and how a looked-up texel combines with the fragment.
 *
 * Every image is kept as RGBA, one byte per component, whatever it arrived
 * as. The internal format a program asked for still matters -- it decides
 * which components survive the upload and which the texture environment
 * reads -- so it is remembered as a base format beside the texels rather than
 * as a storage layout.
 *
 * Three decisions here are contract rather than convenience:
 *
 * - **Unpacking honours the pixel store state.** The alignment, the row
 *   length and the skips are the difference between a texture and a sheared
 *   one, and GL_UNPACK_ALIGNMENT starts at four.
 * - **A sample is taken at the centre of the texel.** Nearest filtering
 *   picks the texel under `s * width`; linear filtering blends the two texels
 *   whose centres bracket it. A half-texel slip in either is a visible seam
 *   on every tiled surface.
 * - **The texture environment is evaluated as the specification writes it**,
 *   per base format. A program that uploads a luminance texture and modulates
 *   expects its alpha untouched, and one that uploads alpha and modulates
 *   expects its colour untouched.
 *
 * ponytail: a mipmapped minification filter samples the base level. Level
 * selection needs the texture coordinate derivatives, which this rasteriser
 * does not compute; a picture with too much detail at a distance is the
 * ceiling, and the upgrade is a per-triangle level from the coordinate span.
 */

import { GL } from './constants.js';
import { visitRecordRanges, visitRecords } from '../internal/guest-records.js';
import { GuestSpan, putBytes, sourceAt } from '../internal/guest-span.js';
import {
    compressedBytes as s3tcCompressedBytes, createS3tcDecoder, decodeS3tc as decodeS3tcOf,
    encodeS3tc as encodeS3tcOf,
} from '../../media/internal/s3tc.js';

/**
 * @typedef {Object} UnpackState
 * @property {number} alignment
 * @property {number} rowLength
 * @property {number} skipRows
 * @property {number} skipPixels
 * @property {boolean} swapBytes
 */

/**
 * @typedef {Object} TexelImage
 * @property {number} width
 * @property {number} height
 * @property {Uint8Array} texels  RGBA, four bytes per texel, row zero first
 */

/**
 * The components a format carries, in the order they are stored.
 *
 * @type {Map<number, number>}
 */
const FORMAT_COMPONENTS = new Map([
    [GL.RGBA, 4], [GL.BGRA, 4], [GL.RGB, 3], [GL.BGR, 3], [GL.LUMINANCE_ALPHA, 2],
    [GL.LUMINANCE, 1], [GL.ALPHA, 1], [GL.RED, 1], [GL.GREEN, 1], [GL.BLUE, 1],
    // Intensity is one component that is both: a glow or a flare is uploaded
    // this way, and a format missing from this table has no layout at all, so
    // the upload is refused and the stage samples the default texel -- an
    // opaque black quad where the light should be.
    [GL.INTENSITY, 1], [GL.DEPTH_COMPONENT, 1],
]);

/**
 * How many bytes one component takes, for the unpacked types.
 *
 * @type {Map<number, number>}
 */
const TYPE_BYTES = new Map([
    [GL.UNSIGNED_BYTE, 1], [GL.BYTE, 1], [GL.UNSIGNED_SHORT, 2], [GL.SHORT, 2],
    [GL.UNSIGNED_INT, 4], [GL.INT, 4], [GL.FLOAT, 4],
]);

/**
 * The packed types: how many bytes a whole pixel takes, and the bit widths of
 * its components from the most significant end down. A `_REV` type lists the
 * same widths from the least significant end.
 *
 * @type {Map<number, { bytes: number, widths: number[], reversed: boolean }>}
 */
const PACKED_TYPES = new Map([
    [GL.UNSIGNED_BYTE_3_3_2, { bytes: 1, widths: [3, 3, 2], reversed: false }],
    [GL.UNSIGNED_SHORT_5_6_5, { bytes: 2, widths: [5, 6, 5], reversed: false }],
    [GL.UNSIGNED_SHORT_5_6_5_REV, { bytes: 2, widths: [5, 6, 5], reversed: true }],
    [GL.UNSIGNED_SHORT_4_4_4_4, { bytes: 2, widths: [4, 4, 4, 4], reversed: false }],
    [GL.UNSIGNED_SHORT_4_4_4_4_REV, { bytes: 2, widths: [4, 4, 4, 4], reversed: true }],
    [GL.UNSIGNED_SHORT_5_5_5_1, { bytes: 2, widths: [5, 5, 5, 1], reversed: false }],
    [GL.UNSIGNED_SHORT_1_5_5_5_REV, { bytes: 2, widths: [1, 5, 5, 5], reversed: true }],
    [GL.UNSIGNED_INT_8_8_8_8, { bytes: 4, widths: [8, 8, 8, 8], reversed: false }],
    [GL.UNSIGNED_INT_8_8_8_8_REV, { bytes: 4, widths: [8, 8, 8, 8], reversed: true }],
    [GL.UNSIGNED_INT_10_10_10_2, { bytes: 4, widths: [10, 10, 10, 2], reversed: false }],
    [GL.UNSIGNED_INT_2_10_10_10_REV, { bytes: 4, widths: [2, 10, 10, 10], reversed: true }],
]);

/** @typedef {{ stride: number, pixelBytes: number, componentBytes: number }} RowLayout */

/**
 * Bytes from the start of one row to the start of the next, as the pixel
 * store state defines it.
 *
 * @param {number} width
 * @param {number} format
 * @param {number} type
 * @param {UnpackState} unpack
 * @param {RowLayout} [into]  filled and answered, for a caller that keeps no answer
 * @returns {RowLayout | null}
 *          null when the format and type do not describe pixels this reads
 */
export function rowLayout(width, format, type, unpack,
    into = { stride: 0, pixelBytes: 0, componentBytes: 0 })
{
    const components = FORMAT_COMPONENTS.get(format);
    if (components === undefined)
    {
        return null;
    }
    const packed = PACKED_TYPES.get(type);
    /** @type {number} */
    let pixelBytes;
    /** @type {number} */
    let componentBytes;
    if (packed)
    {
        if (packed.widths.length !== components)
        {
            return null;
        }
        pixelBytes = packed.bytes;
        componentBytes = packed.bytes;
    }
    else
    {
        const size = TYPE_BYTES.get(type);
        if (size === undefined)
        {
            return null;
        }
        pixelBytes = size * components;
        componentBytes = size;
    }
    const groups = unpack.rowLength > 0 ? unpack.rowLength : width;
    const unaligned = groups * pixelBytes;
    const alignment = Math.max(1, unpack.alignment);
    into.stride = componentBytes >= alignment
        ? unaligned
        : Math.ceil(unaligned / alignment) * alignment;
    into.pixelBytes = pixelBytes;
    into.componentBytes = componentBytes;
    return into;
}

/** The layout `imageBytes` reads, filled again by each. @type {RowLayout} */
const measured = { stride: 0, pixelBytes: 0, componentBytes: 0 };

/**
 * How many bytes an image of this shape occupies in the guest, skips
 * included: what has to be read to unpack it.
 *
 * @param {number} width
 * @param {number} height
 * @param {number} format
 * @param {number} type
 * @param {UnpackState} unpack
 * @returns {number} zero for a layout this cannot read
 */
export function imageBytes(width, height, format, type, unpack){
    const layout = rowLayout(width, format, type, unpack, measured);
    if (!layout || width === 0 || height === 0)
    {
        return 0;
    }
    return (unpack.skipRows + height - 1) * layout.stride
        + (unpack.skipPixels + width) * layout.pixelBytes;
}

/**
 * A component read as a byte: the type's range mapped onto 0..255 the way the
 * specification maps it onto 0..1, then scaled.
 *
 * @param {DataView} view
 * @param {number} at
 * @param {number} type
 * @param {boolean} swap
 * @returns {number}
 */
function readComponent(view, at, type, swap){
    switch (type)
    {
        case GL.UNSIGNED_BYTE:
            return view.getUint8(at);
        case GL.BYTE:
            return Math.max(0, 2 * view.getInt8(at) + 1);
        case GL.UNSIGNED_SHORT:
            return Math.round(view.getUint16(at, !swap) / 65535 * 255);
        case GL.SHORT:
            return Math.max(0, Math.round((2 * view.getInt16(at, !swap) + 1) / 65535 * 255));
        case GL.UNSIGNED_INT:
            return Math.round(view.getUint32(at, !swap) / 4294967295 * 255);
        case GL.INT:
            return Math.max(0, Math.round((2 * view.getInt32(at, !swap) + 1) / 4294967295 * 255));
        case GL.FLOAT:
        {
            const value = view.getFloat32(at, !swap);
            return Math.round(Math.min(1, Math.max(0, value)) * 255);
        }
        default:
            return 0;
    }
}

/**
 * The components of one packed pixel into `fields`, as bytes, most significant field first.
 *
 * @param {number} word
 * @param {{ bytes: number, widths: number[], reversed: boolean }} packed
 */
function unpackWord(word, packed){
    const { widths } = packed;
    let shift = packed.bytes * 8;
    for (let k = 0; k < widths.length; k++)
    {
        shift -= widths[k];
        const max = (1 << widths[k]) - 1;
        // A reversed type stores the first component in the low bits, so the
        // fields come out in the opposite order from the format's.
        fields[packed.reversed ? widths.length - 1 - k : k]
            = Math.round(((word >>> shift) & max) / max * 255);
    }
}

/**
 * The components of `fields` a format carries, as the r, g, b, a of the texel at `at`.
 *
 * @param {number} format @param {Uint8Array} into @param {number} at
 */
function expand(format, into, at){
    const c0 = fields[0];
    const c1 = fields[1];
    const c2 = fields[2];
    const c3 = fields[3];
    switch (format)
    {
        case GL.RGBA:
            put4(into, at, c0, c1, c2, c3);
            return;
        case GL.BGRA:
            put4(into, at, c2, c1, c0, c3);
            return;
        case GL.RGB:
            put4(into, at, c0, c1, c2, 255);
            return;
        case GL.BGR:
            put4(into, at, c2, c1, c0, 255);
            return;
        case GL.LUMINANCE_ALPHA:
            put4(into, at, c0, c0, c0, c1);
            return;
        // Intensity is the one component read as all four: the colour and the
        // alpha are the same channel, which is what makes an additive glow
        // fade the way its texel says.
        case GL.INTENSITY:
            put4(into, at, c0, c0, c0, c0);
            return;
        case GL.ALPHA:
            put4(into, at, 0, 0, 0, c0);
            return;
        case GL.RED:
            put4(into, at, c0, 0, 0, 255);
            return;
        case GL.GREEN:
            put4(into, at, 0, c0, 0, 255);
            return;
        case GL.BLUE:
            put4(into, at, 0, 0, c0, 255);
            return;
        default:
            put4(into, at, c0, c0, c0, 255);
    }
}

/**
 * @param {Uint8Array} into @param {number} at
 * @param {number} r @param {number} g @param {number} b @param {number} a
 */
function put4(into, at, r, g, b, a){
    into[at] = r;
    into[at + 1] = g;
    into[at + 2] = b;
    into[at + 3] = a;
}

/** @typedef {import('../internal/guest-span.js').ByteSource} ByteSource */
/** @typedef {ByteSource | ((offset: number, length: number) => ByteSource)} ImageSource */

/** Held by no image: what one read into is let go of with it. */
const NO_TEXELS = new Uint8Array(0);

/** A guest image's rows, each read where it lies: `count` from `from` (`imageRows`). */
class ImageRows {
    source = /** @type {ImageSource} */ (new Uint8Array(0));
    layout = { stride: 0, pixelBytes: 0, componentBytes: 0 };
    count = 0;
    from = 0;
    rowBytes = 0;

    /** @param {number} y @returns {ByteSource} */
    rowOf(y){
        const { source, rowBytes } = this;
        const at = this.from + y * this.layout.stride;
        return typeof source === 'function' ? source(at, rowBytes)
            : source instanceof GuestSpan ? sourceAt(source.guest, source.address + at, rowBytes)
                : source.subarray(at, at + rowBytes);
    }

    /** Read: nothing of the program's is held till the next image, which may be another run's. */
    done(){
        this.source = NO_TEXELS;
    }
}

/** The one image being read: a load reads thousands, one after another. */
const imageRead = new ImageRows();

/**
 * A guest image's rows, until they are `done` with: null when the layout is not one this reads or
 * the bytes given fall short of it.
 *
 * @param {ImageSource} source
 * @param {number} width @param {number} height @param {number} format @param {number} type
 * @param {UnpackState} unpack
 * @returns {ImageRows | null}
 */
export function imageRows(source, width, height, format, type, unpack){
    const layout = rowLayout(width, format, type, unpack, imageRead.layout);
    if (!layout || (typeof source !== 'function'
        && source.length < imageBytes(width, height, format, type, unpack)))
    {
        return null;
    }
    // Adjacent rows are one range, even when it spans several guest frames.
    // A callback may only lend one row at a time.
    const together = typeof source !== 'function' && layout.stride === width * layout.pixelBytes;
    imageRead.source = source;
    imageRead.count = together && height > 0 ? 1 : height;
    imageRead.from = unpack.skipRows * layout.stride + unpack.skipPixels * layout.pixelBytes;
    imageRead.rowBytes = width * layout.pixelBytes * (together ? height : 1);
    return imageRead;
}

/**
 * The image being unpacked, where the one taker of its runs reads it. `base`: the pixel its row
 * begins at.
 */
const unpacking = { texels: /** @type {Uint8Array} */ (NO_TEXELS), base: 0, format: 0, type: 0, swap: false,
    packed: /** @type {ReturnType<typeof PACKED_TYPES.get>} */ (undefined),
    layout: imageRead.layout };
/** Past it V8 makes an object of an offset at each step of a loop: a view is one for the run. */
const SMALL_OFFSETS = 2 ** 30;
/** A pixel's components, filled again by each. @type {number[]} */
const fields = [0, 0, 0, 0];

/**
 * Whole pixels of the image where they lie: `length` bytes from `from`, the row's from `first`.
 *
 * @param {Uint8Array} bytes @param {number} from @param {number} length @param {number} first
 */
const unpackRun = (bytes, from, length, first)=>{
    const { texels, base, format, type, packed, layout, swap } = unpacking;
    const size = layout.pixelBytes;
    const end = from + length;
    // Whole again after the division `first` came of, or each step makes a number.
    let out = (base + first) * 4 | 0;
    if (type === GL.UNSIGNED_BYTE && format === GL.RGBA)
    {
        putBytes(texels, out, bytes, from, length);
        return;
    }
    if (from > SMALL_OFFSETS)
    {
        unpackRun(bytes.subarray(from, end), 0, length, first);
        return;
    }
    if (type === GL.UNSIGNED_BYTE && (format === GL.BGRA || format === GL.RGB
        || format === GL.BGR))
    {
        const red = format === GL.RGB ? 0 : 2;
        const opaque = format !== GL.BGRA;
        for (let at = from; at < end; at += size, out += 4)
        {
            texels[out] = bytes[at + red];
            texels[out + 1] = bytes[at + 1];
            texels[out + 2] = bytes[at + 2 - red];
            texels[out + 3] = opaque ? 255 : bytes[at + 3];
        }
        return;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const components = size / layout.componentBytes;
    for (let at = from; at < end; at += size, out += 4)
    {
        if (packed)
        {
            unpackWord(packed.bytes === 1 ? view.getUint8(at)
                : packed.bytes === 2 ? view.getUint16(at, !swap)
                    : view.getUint32(at, !swap), packed);
        }
        else
        {
            for (let k = 0; k < components; k++)
            {
                fields[k] = readComponent(view, at + k * layout.componentBytes, type, swap);
            }
        }
        expand(format, texels, out);
    }
};

/**
 * Reads a guest image into RGBA texels.
 *
 * @param {ImageSource} source  the
 *     guest bytes, starting where the pointer pointed, or their reader by offset: read a
 *     row at a time, so a row is a view where it lies and the image is never joined
 * @param {number} width
 * @param {number} height
 * @param {number} format
 * @param {number} type
 * @param {UnpackState} unpack
 * @param {Uint8Array} [into]  where the width * height RGBA texels go
 * @returns {Uint8Array | null} the texels, or null when the layout is not one this reads
 */
export function unpackImage(source, width, height, format, type, unpack, into){
    const rows = imageRows(source, width, height, format, type, unpack);
    if (!rows)
    {
        return null;
    }
    const { layout } = rows;
    const texels = into ?? new Uint8Array(width * height * 4);
    unpacking.texels = texels;
    unpacking.format = format;
    unpacking.type = type;
    unpacking.packed = PACKED_TYPES.get(type);
    unpacking.swap = unpack.swapBytes;
    try
    {
        for (let y = 0; y < rows.count; y++)
        {
            const row = rows.rowOf(y);
            const count = row.length / layout.pixelBytes | 0;
            unpacking.base = y * width;
            if (row instanceof GuestSpan)
            {
                visitRecordRanges(row.guest.foldRuns, row.address, count, layout.pixelBytes,
                    unpackRun);
            }
            else
            {
                unpackRun(row, 0, row.length, 0);
            }
        }
    }
    finally
    {
        unpacking.texels = NO_TEXELS;
        rows.done();
    }
    return texels;
}

/**
 * The base format an internal format reduces to: which components a texture
 * of that format keeps and which the environment reads.
 *
 * @param {number} internalFormat
 * @returns {number | null} null for one this does not know
 */
export function baseFormatOf(internalFormat){
    switch (internalFormat)
    {
        case 1:
        case GL.LUMINANCE:
        case GL.LUMINANCE4:
        case GL.LUMINANCE8:
        case GL.LUMINANCE12:
        case GL.LUMINANCE16:
        case GL.COMPRESSED_LUMINANCE:
        case GL.SLUMINANCE:
        case GL.SLUMINANCE8:
            return GL.LUMINANCE;
        case 2:
        case GL.LUMINANCE_ALPHA:
        case GL.LUMINANCE4_ALPHA4:
        case GL.LUMINANCE6_ALPHA2:
        case GL.LUMINANCE8_ALPHA8:
        case GL.LUMINANCE12_ALPHA4:
        case GL.LUMINANCE12_ALPHA12:
        case GL.LUMINANCE16_ALPHA16:
        case GL.COMPRESSED_LUMINANCE_ALPHA:
        case GL.SLUMINANCE_ALPHA:
        case GL.SLUMINANCE8_ALPHA8:
            return GL.LUMINANCE_ALPHA;
        case 3:
        case GL.RGB:
        case GL.R3_G3_B2:
        case GL.RGB4:
        case GL.RGB5:
        case GL.RGB8:
        case GL.RGB10:
        case GL.RGB12:
        case GL.RGB16:
        case GL.COMPRESSED_RGB:
        case GL.COMPRESSED_RGB_S3TC_DXT1_EXT:
            return GL.RGB;
        case 4:
        case GL.RGBA:
        case GL.RGBA2:
        case GL.RGBA4:
        case GL.RGB5_A1:
        case GL.RGBA8:
        case GL.RGB10_A2:
        case GL.RGBA12:
        case GL.RGBA16:
        case GL.COMPRESSED_RGBA:
        case GL.COMPRESSED_RGBA_S3TC_DXT1_EXT:
        case GL.COMPRESSED_RGBA_S3TC_DXT3_EXT:
        case GL.COMPRESSED_RGBA_S3TC_DXT5_EXT:
            return GL.RGBA;
        case GL.ALPHA:
        case GL.ALPHA4:
        case GL.ALPHA8:
        case GL.ALPHA12:
        case GL.ALPHA16:
        case GL.COMPRESSED_ALPHA:
            return GL.ALPHA;
        case GL.INTENSITY:
        case GL.INTENSITY4:
        case GL.INTENSITY8:
        case GL.INTENSITY12:
        case GL.INTENSITY16:
        case GL.COMPRESSED_INTENSITY:
            return GL.INTENSITY;
        case GL.DEPTH_COMPONENT:
            return GL.DEPTH_COMPONENT;
        default:
            return null;
    }
}

/**
 * Keeps only the components the base format has. An RGB texture uploaded
 * from RGBA pixels has an alpha of one, whatever the pixels said, and a
 * luminance texture uploaded from RGB pixels takes its red channel.
 *
 * @param {Uint8Array} texels
 * @param {number} baseFormat
 */
export function conformTexels(texels, baseFormat){
    for (let at = 0; at < texels.length; at += 4)
    {
        switch (baseFormat)
        {
            case GL.RGB:
                texels[at + 3] = 255;
                break;
            case GL.LUMINANCE:
                texels[at + 1] = texels[at];
                texels[at + 2] = texels[at];
                texels[at + 3] = 255;
                break;
            case GL.LUMINANCE_ALPHA:
                texels[at + 1] = texels[at];
                texels[at + 2] = texels[at];
                break;
            case GL.ALPHA:
                texels[at] = 0;
                texels[at + 1] = 0;
                texels[at + 2] = 0;
                break;
            case GL.INTENSITY:
                texels[at + 1] = texels[at];
                texels[at + 2] = texels[at];
                texels[at + 3] = texels[at];
                break;
            default:
                break;
        }
    }
}

/**
 * The GL S3TC enum, mapped to the format-neutral kind the decoder in
 * `media/internal/s3tc.js` takes: the block layout is the API-neutral part,
 * and this table is the whole of what is GL-specific about reading it.
 *
 * @type {Readonly<Record<number, import('../../media/internal/s3tc.js').S3tcKind>>}
 */
const S3TC_KIND = Object.freeze({
    [GL.COMPRESSED_RGB_S3TC_DXT1_EXT]: 'dxt1',
    [GL.COMPRESSED_RGBA_S3TC_DXT1_EXT]: 'dxt1',
    [GL.COMPRESSED_RGBA_S3TC_DXT3_EXT]: 'dxt3',
    [GL.COMPRESSED_RGBA_S3TC_DXT5_EXT]: 'dxt5',
});

/**
 * How many bytes an S3TC image of this shape takes: one block per 4x4, with
 * a partial block still a whole block.
 *
 * @param {number} format
 * @param {number} width
 * @param {number} height
 * @returns {number} zero for a format that is not S3TC
 */
export function compressedBytes(format, width, height){
    const kind = S3TC_KIND[format];
    return kind === undefined ? 0 : s3tcCompressedBytes(kind, width, height);
}

/**
 * Decodes an S3TC image into RGBA texels.
 *
 * `GL_RGB_S3TC_DXT1` has no alpha channel at all, unlike its RGBA sibling: the
 * decoder always answers DXT1's punch-through index as transparent black, so
 * every texel's alpha is forced back to opaque here for the format that never
 * had one -- the only palette entry that can differ from opaque already.
 *
 * @param {ByteSource} bytes
 * @param {number} format
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array} [into]  receives the texels where it is large enough (`decodeS3tc` in
 *     `media/internal/s3tc.js`)
 * @returns {Uint8Array | null} null when the bytes are too few, or not S3TC at all
 */
export function decodeS3tc(bytes, format, width, height, into){
    const kind = S3TC_KIND[format];
    if (kind === undefined)
    {
        return null;
    }
    let texels;
    if (bytes instanceof GuestSpan)
    {
        const length = s3tcCompressedBytes(kind, width, height);
        if (bytes.length < length)
        {
            return null;
        }
        const block = kind === 'dxt1' ? 8 : 16;
        const decoder = createS3tcDecoder(kind, width, height, into);
        visitRecords(bytes.guest.foldBytes, bytes.address, length / block, block, decoder.take);
        texels = decoder.texels;
    }
    else
    {
        texels = decodeS3tcOf(bytes, kind, width, height, into);
    }
    if (texels && format === GL.COMPRESSED_RGB_S3TC_DXT1_EXT)
    {
        for (let at = 3; at < texels.length; at += 4)
        {
            texels[at] = 255;
        }
    }
    return texels;
}

/**
 * An S3TC image of RGBA texels: the blocks the GPU makes of them (`webgpu/internal/
 * block-encoder.js`).
 *
 * @param {Uint8Array} texels @param {number} format  an S3TC one
 * @param {number} width @param {number} height
 */
export function encodeS3tc(texels, format, width, height){
    const blocks = new Uint8Array(compressedBytes(format, width, height));
    encodeS3tcOf(texels, S3TC_KIND[format], width, height, blocks);
    return blocks;
}

/**
 * A texel coordinate brought into range by the wrap mode.
 *
 * @param {number} i
 * @param {number} size
 * @param {number} wrap
 * @returns {number}
 */
function wrapTexel(i, size, wrap){
    switch (wrap)
    {
        case GL.REPEAT:
            return ((i % size) + size) % size;
        case GL.MIRRORED_REPEAT:
        {
            const period = size * 2;
            const m = ((i % period) + period) % period;
            return m < size ? m : period - 1 - m;
        }
        default:
            // GL_CLAMP is sampled as GL_CLAMP_TO_EDGE, as on the device,
            // which has no border to blend in (`roadmap/decisions.md` A244).
            return i < 0 ? 0 : i >= size ? size - 1 : i;
    }
}

/**
 * @typedef {Object} SamplerParameters
 * @property {number} magFilter
 * @property {number} minFilter
 * @property {number} wrapS
 * @property {number} wrapT
 */

/**
 * Looks a texture up at (s, t).
 *
 * @param {TexelImage} image
 * @param {SamplerParameters} parameters
 * @param {number} s
 * @param {number} t
 * @returns {number[]} r, g, b, a, 0..255, fractional after filtering
 */
export function sample2D(image, parameters, s, t){
    const { width, height, texels } = image;
    const linear = parameters.magFilter === GL.LINEAR;
    const u = s * width;
    const v = t * height;
    if (!linear)
    {
        const x = wrapTexel(Math.floor(u), width, parameters.wrapS);
        const y = wrapTexel(Math.floor(v), height, parameters.wrapT);
        const at = (y * width + x) * 4;
        return [texels[at], texels[at + 1], texels[at + 2], texels[at + 3]];
    }
    const x0 = Math.floor(u - 0.5);
    const y0 = Math.floor(v - 0.5);
    const fx = u - 0.5 - x0;
    const fy = v - 0.5 - y0;
    const xa = wrapTexel(x0, width, parameters.wrapS);
    const xb = wrapTexel(x0 + 1, width, parameters.wrapS);
    const ya = wrapTexel(y0, height, parameters.wrapT);
    const yb = wrapTexel(y0 + 1, height, parameters.wrapT);
    const out = [0, 0, 0, 0];
    const corners = [
        [(ya * width + xa) * 4, (1 - fx) * (1 - fy)],
        [(ya * width + xb) * 4, fx * (1 - fy)],
        [(yb * width + xa) * 4, (1 - fx) * fy],
        [(yb * width + xb) * 4, fx * fy],
    ];
    for (const [at, weight] of corners)
    {
        for (let k = 0; k < 4; k++)
        {
            out[k] += texels[at + k] * weight;
        }
    }
    return out;
}

/**
 * Which cube face a direction lands on, and where.
 *
 * @param {number} x
 * @param {number} y
 * @param {number} z
 * @returns {{ face: number, s: number, t: number }} face is 0..5 in the
 *          order of the GL_TEXTURE_CUBE_MAP_* targets
 */
export function cubeFaceOf(x, y, z){
    const ax = Math.abs(x);
    const ay = Math.abs(y);
    const az = Math.abs(z);
    /** @type {number} */
    let face;
    /** @type {number} */
    let sc;
    /** @type {number} */
    let tc;
    /** @type {number} */
    let ma;
    if (ax >= ay && ax >= az)
    {
        ma = ax;
        face = x >= 0 ? 0 : 1;
        sc = x >= 0 ? -z : z;
        tc = -y;
    }
    else if (ay >= az)
    {
        ma = ay;
        face = y >= 0 ? 2 : 3;
        sc = x;
        tc = y >= 0 ? z : -z;
    }
    else
    {
        ma = az;
        face = z >= 0 ? 4 : 5;
        sc = z >= 0 ? x : -x;
        tc = -y;
    }
    if (ma === 0)
    {
        return { face: 0, s: 0.5, t: 0.5 };
    }
    return { face, s: (sc / ma + 1) / 2, t: (tc / ma + 1) / 2 };
}

/**
 * @typedef {Object} CombineState
 * @property {number} rgb        GL_COMBINE_RGB
 * @property {number} alpha      GL_COMBINE_ALPHA
 * @property {number[]} sourceRgb
 * @property {number[]} sourceAlpha
 * @property {number[]} operandRgb
 * @property {number[]} operandAlpha
 * @property {number} rgbScale
 * @property {number} alphaScale
 */

/**
 * @typedef {Object} TextureEnvironment
 * @property {number} mode        GL_TEXTURE_ENV_MODE
 * @property {Float64Array} colour    GL_TEXTURE_ENV_COLOR, 0..1
 * @property {number} lodBias     GL_TEXTURE_FILTER_CONTROL's GL_TEXTURE_LOD_BIAS (1.4)
 * @property {number} coordReplace  GL_POINT_SPRITE's GL_COORD_REPLACE (2.0)
 * @property {CombineState} combine
 */

/** @returns {TextureEnvironment} the environment a fresh unit has */
export function createTextureEnvironment(){
    return {
        mode: GL.MODULATE,
        colour: new Float64Array(4),
        // GL_TEXTURE_FILTER_CONTROL's GL_TEXTURE_LOD_BIAS (1.4), the unit's.
        lodBias: 0,
        // GL_POINT_SPRITE's GL_COORD_REPLACE (2.0).
        coordReplace: GL.FALSE,
        combine: {
            rgb: GL.MODULATE,
            alpha: GL.MODULATE,
            sourceRgb: [GL.TEXTURE, GL.PREVIOUS, GL.CONSTANT],
            sourceAlpha: [GL.TEXTURE, GL.PREVIOUS, GL.CONSTANT],
            operandRgb: [GL.SRC_COLOR, GL.SRC_COLOR, GL.SRC_ALPHA],
            operandAlpha: [GL.SRC_ALPHA, GL.SRC_ALPHA, GL.SRC_ALPHA],
            rgbScale: 1,
            alphaScale: 1,
        },
    };
}

/**
 * A copy for the attribute stack. glTexEnv writes the colour and the
 * combiner's source and operand slots in place.
 *
 * @param {TextureEnvironment} env @returns {TextureEnvironment}
 */
export function copyTextureEnvironment(env){
    const c = env.combine;
    return { ...env, colour: Float64Array.of(...env.colour), combine: { ...c,
        sourceRgb: [...c.sourceRgb], sourceAlpha: [...c.sourceAlpha],
        operandRgb: [...c.operandRgb], operandAlpha: [...c.operandAlpha] } };
}

/** @param {number} value @returns {number} */
const clamp01 = value=>(value < 0 ? 0 : value > 1 ? 1 : value);

/**
 * One texture unit's contribution: the fragment colour after this unit, as
 * the specification's tables give it per base format.
 *
 * All four colours are 0..1 here. `fragment` is the colour arriving at this
 * unit -- the primary colour for the first enabled unit, the previous unit's
 * result after that.
 *
 * @param {TextureEnvironment} env
 * @param {number} baseFormat
 * @param {readonly number[]} fragment
 * @param {readonly number[]} texel
 * @param {readonly number[]} primary  the fragment's own colour, for GL_COMBINE
 * @returns {number[]}
 */
export function applyTextureEnvironment(env, baseFormat, fragment, texel, primary){
    const cf = fragment;
    const ct = texel;
    const af = fragment[3];
    const at = texel[3];
    const hasColour = baseFormat !== GL.ALPHA;
    const hasAlpha = baseFormat === GL.RGBA || baseFormat === GL.LUMINANCE_ALPHA
        || baseFormat === GL.ALPHA || baseFormat === GL.INTENSITY;
    const intensity = baseFormat === GL.INTENSITY;
    switch (env.mode)
    {
        case GL.REPLACE:
            return [
                hasColour ? ct[0] : cf[0], hasColour ? ct[1] : cf[1], hasColour ? ct[2] : cf[2],
                hasAlpha ? at : af,
            ];
        case GL.MODULATE:
            return [
                hasColour ? cf[0] * ct[0] : cf[0],
                hasColour ? cf[1] * ct[1] : cf[1],
                hasColour ? cf[2] * ct[2] : cf[2],
                hasAlpha ? af * at : af,
            ];
        case GL.DECAL:
            if (baseFormat === GL.RGB)
            {
                return [ct[0], ct[1], ct[2], af];
            }
            return [
                cf[0] * (1 - at) + ct[0] * at,
                cf[1] * (1 - at) + ct[1] * at,
                cf[2] * (1 - at) + ct[2] * at,
                af,
            ];
        case GL.BLEND:
        {
            const cc = env.colour;
            return [
                hasColour ? cf[0] * (1 - ct[0]) + cc[0] * ct[0] : cf[0],
                hasColour ? cf[1] * (1 - ct[1]) + cc[1] * ct[1] : cf[1],
                hasColour ? cf[2] * (1 - ct[2]) + cc[2] * ct[2] : cf[2],
                intensity ? af * (1 - at) + cc[3] * at : hasAlpha ? af * at : af,
            ];
        }
        case GL.ADD:
            return [
                hasColour ? clamp01(cf[0] + ct[0]) : cf[0],
                hasColour ? clamp01(cf[1] + ct[1]) : cf[1],
                hasColour ? clamp01(cf[2] + ct[2]) : cf[2],
                intensity ? clamp01(af + at) : hasAlpha ? af * at : af,
            ];
        case GL.COMBINE:
            return combine(env, fragment, texel, primary);
        default:
            return [...fragment];
    }
}

/**
 * @param {number} source
 * @param {readonly number[]} fragment
 * @param {readonly number[]} texel
 * @param {readonly number[]} primary
 * @param {ArrayLike<number>} constant
 * @returns {ArrayLike<number>}
 */
function combineSource(source, fragment, texel, primary, constant){
    switch (source)
    {
        case GL.TEXTURE:
            return texel;
        case GL.CONSTANT:
            return constant;
        case GL.PRIMARY_COLOR:
            return primary;
        default:
            return fragment;
    }
}

/**
 * @param {number} operand
 * @param {ArrayLike<number>} colour
 * @param {number} channel
 * @returns {number}
 */
function combineOperand(operand, colour, channel){
    switch (operand)
    {
        case GL.ONE_MINUS_SRC_COLOR:
            return 1 - colour[channel];
        case GL.SRC_ALPHA:
            return colour[3];
        case GL.ONE_MINUS_SRC_ALPHA:
            return 1 - colour[3];
        default:
            return colour[channel];
    }
}

/**
 * @param {number} function_
 * @param {readonly number[]} a0
 * @param {readonly number[]} a1
 * @param {readonly number[]} a2
 * @param {number} k
 * @returns {number}
 */
function combineChannel(function_, a0, a1, a2, k){
    switch (function_)
    {
        case GL.REPLACE:
            return a0[k];
        case GL.MODULATE:
            return a0[k] * a1[k];
        case GL.ADD:
            return a0[k] + a1[k];
        case GL.ADD_SIGNED:
            return a0[k] + a1[k] - 0.5;
        case GL.INTERPOLATE:
            return a0[k] * a2[k] + a1[k] * (1 - a2[k]);
        case GL.SUBTRACT:
            return a0[k] - a1[k];
        case GL.DOT3_RGB:
        case GL.DOT3_RGBA:
            return 4 * ((a0[0] - 0.5) * (a1[0] - 0.5) + (a0[1] - 0.5) * (a1[1] - 0.5)
                + (a0[2] - 0.5) * (a1[2] - 0.5));
        default:
            return a0[k];
    }
}

/**
 * GL_COMBINE, per the ARB_texture_env_combine and _dot3 tables.
 *
 * @param {TextureEnvironment} env
 * @param {readonly number[]} fragment
 * @param {readonly number[]} texel
 * @param {readonly number[]} primary
 * @returns {number[]}
 */
function combine(env, fragment, texel, primary){
    const c = env.combine;
    const args = [0, 1, 2].map(i=>{
        const rgb = combineSource(c.sourceRgb[i], fragment, texel, primary, env.colour);
        const alpha = combineSource(c.sourceAlpha[i], fragment, texel, primary, env.colour);
        return {
            rgb: [0, 1, 2].map(k=>combineOperand(c.operandRgb[i], rgb, k)),
            alpha: combineOperand(c.operandAlpha[i], alpha, 3),
        };
    });
    const rgbArgs = args.map(arg=>arg.rgb);
    const out = [0, 1, 2].map(k=>clamp01(
        combineChannel(c.rgb, rgbArgs[0], rgbArgs[1], rgbArgs[2], k) * c.rgbScale));
    const alphaArgs = args.map(arg=>[arg.alpha]);
    const alpha = c.rgb === GL.DOT3_RGBA
        ? out[0]
        : clamp01(combineChannel(c.alpha, alphaArgs[0], alphaArgs[1], alphaArgs[2], 0)
            * c.alphaScale);
    return [out[0], out[1], out[2], alpha];
}
