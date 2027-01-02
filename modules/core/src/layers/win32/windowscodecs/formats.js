/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * WIC's pixel formats: how many bits a pixel takes, what its channels are, and a row of them moved
 * whole. What turns one into another is `images-rust/rows.js`.
 */

import { writeRange } from '../../../system/port.js';
import { GUID } from './layout.js';

/** @typedef {Uint8Array | import('../../../system/port.js').GuestFields} PixelRow */

/** @param {PixelRow} row */
export function rowFields(row){
    return row instanceof Uint8Array
        ? new DataView(row.buffer, row.byteOffset, row.byteLength) : row;
}

/** @param {PixelRow} row @param {number} at */
export function rowByte(row, at){
    return row instanceof Uint8Array ? row[at] : row.getUint8(at);
}

/**
 * Copy directly into already reserved output. A packed row spanning frames
 * can be consumed without borrowing any contiguous input.
 * @param {Uint8Array} out @param {number} offset @param {PixelRow} row @param {number} [length]
 */
export function putRow(out, offset, row, length = row.byteLength){
    length = Math.min(length, row.byteLength);
    if (row instanceof Uint8Array)
    {
        writeRange(out, offset, length === row.length ? row : row.subarray(0, length));
    }
    else if (row instanceof DataView)
    {
        writeRange(out, offset, new Uint8Array(row.buffer, row.byteOffset, length));
    }
    else
    {
        row.copyInto(out, offset, length);
    }
}

/** @param {boolean} found @param {number} offset @param {Uint8Array} bytes */
export function alphaPresent(found, offset, bytes){
    if (!found)
    {
        for (let i = 3 - (offset & 3); i < bytes.length; i += 4)
        {
            if (bytes[i])
            {
                return true;
            }
        }
    }
    return found;
}

/**
 * @typedef {Object} PixelFormat
 * @property {string} guid
 * @property {string} name   wincodec.h's, without GUID_WICPixelFormat
 * @property {number} bpp
 * @property {number} channels
 * @property {boolean} indexed
 * @property {boolean} alpha
 * @property {boolean} linear  its colours are linear, not sRGB
 * @property {boolean} codec  whether its pixels are read and written here
 */

/**
 * @param {string} name @param {number} bpp @param {number} channels
 * @param {{ indexed?: boolean, alpha?: boolean, linear?: boolean, named?: boolean }} [flags]
 *     named: known by its name alone, no pixel of it read
 * @returns {PixelFormat}
 */
const format = (name, bpp, channels, flags = {})=>Object.freeze({
    guid: /** @type {Record<string, string>} */ (GUID)[`PixelFormat${name}`], name, bpp, channels,
    indexed: Boolean(flags.indexed), alpha: Boolean(flags.alpha), linear: Boolean(flags.linear),
    codec: !flags.named,
});

/** Every pixel format WIC names. */
export const FORMATS = [
    format('1bppIndexed', 1, 1, { indexed: true }),
    format('2bppIndexed', 2, 1, { indexed: true }),
    format('4bppIndexed', 4, 1, { indexed: true }),
    format('8bppIndexed', 8, 1, { indexed: true }),
    format('BlackWhite', 1, 1),
    format('2bppGray', 2, 1),
    format('4bppGray', 4, 1),
    format('8bppGray', 8, 1),
    format('16bppGray', 16, 1),
    format('8bppAlpha', 8, 1, { alpha: true }),
    format('16bppBGR555', 16, 3),
    format('16bppBGR565', 16, 3),
    format('16bppBGRA5551', 16, 4, { alpha: true }),
    format('24bppBGR', 24, 3),
    format('24bppRGB', 24, 3),
    format('32bppBGR', 32, 3),
    format('32bppBGRA', 32, 4, { alpha: true }),
    format('32bppPBGRA', 32, 4, { alpha: true }),
    format('32bppRGB', 32, 3),
    format('32bppRGBA', 32, 4, { alpha: true }),
    format('32bppPRGBA', 32, 4, { alpha: true }),
    format('48bppRGB', 48, 3),
    format('48bppBGR', 48, 3),
    format('64bppRGB', 64, 3),
    format('64bppRGBA', 64, 4, { alpha: true }),
    format('64bppBGRA', 64, 4, { alpha: true }),
    format('64bppPRGBA', 64, 4, { alpha: true }),
    format('64bppPBGRA', 64, 4, { alpha: true }),
    format('32bppGrayFloat', 32, 1, { linear: true }),
    format('16bppGrayHalf', 16, 1, { linear: true }),
    format('96bppRGBFloat', 96, 3, { linear: true }),
    format('128bppRGBFloat', 128, 4, { linear: true }),
    format('128bppRGBAFloat', 128, 4, { alpha: true, linear: true }),
    format('128bppPRGBAFloat', 128, 4, { alpha: true, linear: true }),
    format('48bppRGBHalf', 48, 3, { linear: true }),
    format('64bppRGBHalf', 64, 4, { linear: true }),
    format('64bppRGBAHalf', 64, 4, { alpha: true, linear: true }),
    format('64bppPRGBAHalf', 64, 4, { alpha: true, linear: true }),
    format('32bppCMYK', 32, 4),
    format('64bppCMYK', 64, 4, { named: true }),
    format('40bppCMYKAlpha', 40, 5, { alpha: true, named: true }),
    format('80bppCMYKAlpha', 80, 5, { alpha: true, named: true }),
    format('32bppBGR101010', 32, 3),
    format('32bppRGBE', 32, 4, { linear: true, named: true }),
    format('48bppRGBFixedPoint', 48, 3, { linear: true, named: true }),
    format('64bppRGBAFixedPoint', 64, 4, { alpha: true, linear: true, named: true }),
    format('128bppRGBAFixedPoint', 128, 4, { alpha: true, linear: true, named: true }),
    format('16bppGrayFixedPoint', 16, 1, { linear: true, named: true }),
    format('32bppGrayFixedPoint', 32, 1, { linear: true, named: true }),
].filter(f=>f.guid !== undefined);

/** @type {Map<string, PixelFormat>} */
const BY_GUID = new Map(FORMATS.map(f=>[f.guid, f]));

/** A format by its GUID (braced, either case), or null. @param {string} guid */
export const formatOf = guid=>BY_GUID.get(guid.toUpperCase()) ?? null;

/** A row's bytes, packed. @param {PixelFormat} f @param {number} width */
export const rowBytes = (f, width)=>Math.ceil(width * f.bpp / 8);

/** Whether one format is converted into another here. @param {PixelFormat} from @param {PixelFormat} to */
export const converts = (from, to)=>from === to || (from.codec && to.codec);

/**
 * The formats the default format converter names, both ways, when asked
 * CanConvert - Wine's converter test records Windows answering yes for every
 * pair of these and no for the rest (the half, fixed-point, CMYK and
 * n-channel formats), whatever another path could convert.
 */
const DEFAULT_CONVERTER = new Set(['1bppIndexed', '2bppIndexed', '4bppIndexed', '8bppIndexed',
    'BlackWhite', '2bppGray', '4bppGray', '8bppGray', '16bppGray', '8bppAlpha', '16bppBGR555',
    '16bppBGR565', '16bppBGRA5551', '24bppBGR', '24bppRGB', '32bppBGR', '32bppBGRA',
    '32bppPBGRA', '32bppRGB', '32bppRGBA', '32bppPRGBA', '32bppGrayFloat', '48bppRGB',
    '48bppBGR', '64bppRGB', '64bppRGBA', '64bppBGRA', '64bppPRGBA', '64bppPBGRA',
    '32bppBGR101010', '96bppRGBFloat', '128bppRGBAFloat', '128bppPRGBAFloat', '128bppRGBFloat']);

/**
 * CanConvert's answer: both formats the default converter's, and converted here.
 *
 * @param {PixelFormat | null} from @param {PixelFormat | null} to
 */
export const defaultConverts = (from, to)=>from !== null && to !== null
    && DEFAULT_CONVERTER.has(from.name) && DEFAULT_CONVERTER.has(to.name) && converts(from, to);

/** BGRA stored little-endian, rounded once per channel. @param {number} pixel */
export function premultiplyBgra(pixel){
    const alpha = pixel >>> 24;
    return (alpha << 24 | Math.round((pixel >>> 16 & 255) * alpha / 255) << 16
        | Math.round((pixel >>> 8 & 255) * alpha / 255) << 8
        | Math.round((pixel & 255) * alpha / 255)) >>> 0;
}
