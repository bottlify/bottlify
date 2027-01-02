/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The Direct3D 9 formats D3DX loads into: which there are, and how a level of each lies in memory.
 * The texels themselves are `images-rust/texels.js`.
 */

/**
 * @typedef {Object} Level
 * @property {number} width
 * @property {number} height
 * @property {number} format   The D3DFORMAT `data` is in.
 * @property {Uint8Array} data  Rows packed, as layoutOf gives them.
 */

/**
 * @typedef {Object} Image
 * @property {number} fileFormat   IFF.
 * @property {number} width @property {number} height
 * @property {number} format @property {number} mipLevels  As the file holds them.
 * @property {Level[]} levels      Largest first; uncompressed ones already in the working form.
 * @property {Level[][]} [faces]   A cube map's, +X, -X, +Y, -Y, +Z, -Z; `levels` is the first's.
 * @property {number} [depth]      A volume's slices; `levels` is then empty.
 * @property {Level[][]} [volume]  Its levels, each its slices in the file's format, front first.
 */

/** D3DXIMAGE_FILEFORMAT. */
export const IFF = Object.freeze({ BMP: 0, JPG: 1, TGA: 2, PNG: 3, DDS: 4, PPM: 5, DIB: 6, HDR: 7,
    PFM: 8 });

/** D3DFORMAT values. */
export const FMT = Object.freeze({
    UNKNOWN: 0, R8G8B8: 20, A8R8G8B8: 21, X8R8G8B8: 22, R5G6B5: 23, X1R5G5B5: 24,
    A1R5G5B5: 25, A4R4G4B4: 26, A8: 28, X4R4G4B4: 30, A8B8G8R8: 32, X8B8G8R8: 33,
    G16R16: 34, A16B16G16R16: 36, P8: 41, L8: 50, A8L8: 51, V8U8: 60, Q8W8V8U8: 63,
    V16U16: 64, L16: 81,
    R3G3B2: 27, A8R3G3B2: 29, A2B10G10R10: 31, A2R10G10B10: 35, A8P8: 40, A4L4: 52, L6V5U5: 61,
    X8L8V8U8: 62, A2W10V10U10: 67,
    UYVY: 0x59565955, YUY2: 0x32595559, R8G8_B8G8: 0x47424752, G8R8_G8B8: 0x42475247,
    DXT1: 0x31545844, DXT2: 0x32545844, DXT3: 0x33545844, DXT4: 0x34545844,
    DXT5: 0x35545844,
});

/** @param {number} format */
export const isCompressed = format=>format === FMT.DXT1 || format === FMT.DXT2
    || format === FMT.DXT3 || format === FMT.DXT4 || format === FMT.DXT5;

/** Whether the texels are indices of a palette. @param {number} format */
export const isIndexed = format=>format === FMT.P8 || format === FMT.A8P8;

/**
 * Whether a file's level is held in its own format rather than the working
 * form: a compressed one, and one with more than eight bits a channel, which
 * the working form would cut, or signed ones, which it holds offset by half
 * the range. A texture of that same format takes it as it is.
 *
 * @param {number} format
 */
export const keptAsIs = format=>isCompressed(format) || DEEP_OR_SIGNED.has(format);

/** Bytes a texel takes, for the formats read and written uncompressed.
 * @type {Map<number, number>} */
export const TEXEL_BYTES = new Map([[FMT.R8G8B8, 3], [FMT.A8R8G8B8, 4], [FMT.X8R8G8B8, 4],
    [FMT.R5G6B5, 2], [FMT.X1R5G5B5, 2], [FMT.A1R5G5B5, 2], [FMT.A4R4G4B4, 2],
    [FMT.X4R4G4B4, 2], [FMT.A8, 1], [FMT.L8, 1], [FMT.A8L8, 2], [FMT.A8B8G8R8, 4],
    [FMT.X8B8G8R8, 4], [FMT.L16, 2], [FMT.G16R16, 4], [FMT.A16B16G16R16, 8], [FMT.V8U8, 2],
    [FMT.Q8W8V8U8, 4], [FMT.V16U16, 4]]);

/**
 * The formats a file's level is held in as it is (`keptAsIs`), beside the compressed ones.
 *
 * @type {Set<number>}
 */
const DEEP_OR_SIGNED = new Set([FMT.L16, FMT.G16R16, FMT.A16B16G16R16, FMT.V8U8, FMT.Q8W8V8U8,
    FMT.V16U16]);

/** @param {number} format */
export const isSupported = format=>TEXEL_BYTES.has(format) || isCompressed(format);

/**
 * Formats there is no codec for, by the bytes a texel takes: a level of one is copied row by
 * row into a surface of the same format and size, as D3DX copies it, and goes no other way.
 * After the named ones Q16W16V16U16, R16F, G16R16F, A16B16G16R16F, R32F, G32R32F,
 * A32B32G32R32F and CxV8U8.
 *
 * @type {Map<number, number>}
 */
const COPIED_BYTES = new Map([[FMT.R3G3B2, 1], [FMT.A8R3G3B2, 2], [FMT.A2B10G10R10, 4],
    [FMT.A2R10G10B10, 4], [FMT.P8, 1], [FMT.A8P8, 2], [FMT.A4L4, 1], [FMT.L6V5U5, 2],
    [FMT.X8L8V8U8, 4], [FMT.A2W10V10U10, 4], [110, 8], [111, 2], [112, 4], [113, 8], [114, 4],
    [115, 8], [116, 16], [117, 2]]);

/** The formats that hold two texels side by side in four bytes. @type {Set<number>} */
const PAIRED = new Set([FMT.UYVY, FMT.YUY2, FMT.R8G8_B8G8, FMT.G8R8_G8B8]);

/**
 * Whether a level of this format can be copied into a surface of the same
 * format and size.
 *
 * @param {number} format
 */
export const isCopyable = format=>isSupported(format) || COPIED_BYTES.has(format)
    || PAIRED.has(format);

/** @param {number} format */
export const blockBytes = format=>(format === FMT.DXT1 ? 8 : 16);

/**
 * A row's bytes as the format packs it -- a row of 4x4 blocks for a compressed
 * one -- and how many such rows a level of that height has.
 *
 * @param {number} format @param {number} width @param {number} height
 */
export function layoutOf(format, width, height){
    if (isCompressed(format))
    {
        return { rowBytes: Math.max(1, Math.ceil(width / 4)) * blockBytes(format),
            rows: Math.max(1, Math.ceil(height / 4)) };
    }
    if (PAIRED.has(format))
    {
        return { rowBytes: Math.ceil(width / 2) * 4, rows: height };
    }
    return { rowBytes: width * /** @type {number} */ (TEXEL_BYTES.get(format)
        ?? COPIED_BYTES.get(format)), rows: height };
}
