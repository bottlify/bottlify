/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A level of a surface or a volume made another: its format, its size by one of D3DX's filters,
 * a colour key cut out of it. Formats of eight bits a channel at one size, and a side halved, are
 * the crate's work (`images-rust`); everything else goes through floats.
 */

import { texelsOf } from '../images-rust/texels.js';
import { FMT, isCompressed, isIndexed, isPaired, layoutOf } from './formats.js';
import {
    alongOf, changeRange, planeOf, readBlocks, readTexels, writeTexels,
} from './levels.js';
import { readPairs } from './pair-floats.js';
import { FILTER, convertGamma, resize } from './resample.js';
import { sameTexel, texelForm } from './texel-floats.js';

/** @typedef {import('../common/image-work.js').Work} Work */
/** @typedef {{ format: number, width: number, height: number, depth?: number }} Shape */
/**
 * @typedef {Object} How
 * @property {number} [filter]    D3DX_FILTER_*, checked; NONE when it is left out.
 * @property {number} [colorKey]  ARGB, 0 for none.
 * @property {Uint8Array | null} [palette]  256 PALETTEENTRYs, for indexed texels.
 */

/** Formats the crate reads and writes with nothing lost: eight bits a channel or fewer.
 * @type {Set<number>} */
export const EIGHT_BIT = new Set([FMT.R8G8B8, FMT.A8R8G8B8, FMT.X8R8G8B8, FMT.R5G6B5, FMT.X1R5G5B5,
    FMT.A1R5G5B5, FMT.A4R4G4B4, FMT.X4R4G4B4, FMT.A8, FMT.L8, FMT.A8L8, FMT.A8B8G8R8,
    FMT.X8B8G8R8, FMT.DXT1, FMT.DXT3, FMT.DXT5]);
/**
 * Whether the crate converts between them as the floats do: it goes by eight bits a channel, so a
 * luminance made of colours or a block's colour made one of fewer bits would be rounded twice.
 *
 * @param {number} from @param {number} to
 */
export const crateConverts = (from, to)=>EIGHT_BIT.has(from) && EIGHT_BIT.has(to)
    && (isGrey(from) || !isGrey(to))
    && (!isCompressed(from) || isCompressed(to) || texelForm(to)?.channels.every(field=>
        !field || field.count === 8) === true);
/** @param {number} format */
const isGrey = format=>format === FMT.L8 || format === FMT.A8L8;

/** Whether the colours are held already multiplied by the alpha. @param {number} format */
const isPremultiplied = format=>format === FMT.DXT2 || format === FMT.DXT4;
/** The format the floats of a level are read in: what a block or an index stands for.
 * @param {number} format */
const plainOf = format=>(isCompressed(format) || isIndexed(format) || isPaired(format)
    ? FMT.A8R8G8B8 : format);

/** Whether a level of this format is read. @param {number} format */
export const isReadable = format=>texelForm(plainOf(format)) !== null;
/** Whether one is written. @param {number} format */
export const isWritable = format=>isReadable(format) && !isIndexed(format) && !isPaired(format);

/** @param {Shape} shape */
const texelsIn = ({ width, height, depth = 1 })=>width * height * depth;
/** @param {Shape} shape */
export const bytesOf = ({ format, width, height, depth = 1 })=>{
    const { rowBytes, rows } = layoutOf(format, width, height);
    return rowBytes * rows * depth;
};
/**
 * A level made another, its rows packed and its slices one after another as the source's are.
 * The source itself is answered where nothing changes.
 *
 * @param {Work} work @param {Uint8Array} source @param {Shape} from @param {Shape} to
 * @param {How} [how]
 * @returns {Uint8Array}
 */
export function convertLevel(work, source, from, to, how = {}){
    const { filter = FILTER.NONE, colorKey = 0 } = how;
    const same = from.width === to.width && from.height === to.height
        && (from.depth ?? 1) === (to.depth ?? 1);
    const gamma = gammaOf(filter);
    if (colorKey || gamma !== null || !crateConverts(from.format, to.format)
        || (filter & FILTER.DITHER && losesBits(from.format, to.format)))
    {
        return same && from.format === to.format && !colorKey && gamma === null ? source
            : throughFloats(work, source, from, to, how);
    }
    if (same)
    {
        return from.format === to.format ? source : slicesConverted(work, source, from, to);
    }
    const halves = (filter & 7) === FILTER.BOX && (from.depth ?? 1) === 1 && (to.depth ?? 1) === 1
        && [[from.width, to.width], [from.height, to.height]].every(([had, wanted])=>
            powerOfTwo(had) && wanted === Math.max(1, had >> 1));
    return halves ? halved(work, source, from, to) : throughFloats(work, source, from, to, how);
}

/** Whether a channel has fewer bits there, which is where a dither shows. @param {number} from
 * @param {number} to */
const losesBits = (from, to)=>!isCompressed(to) && (texelForm(to)?.channels ?? []).some(
    (field, i)=>field && field.count < (texelForm(plainOf(from))?.channels[i]?.count ?? 0));

/** @param {number} n */
const powerOfTwo = n=>n > 0 && (n & n - 1) === 0;

/** Whether the filter turns sRGB into linear colours, or them into it; null for neither, which
 * both flags are. @param {number} filter */
const gammaOf = filter=>{
    const flags = filter & (FILTER.SRGB_IN | FILTER.SRGB_OUT);
    return flags === FILTER.SRGB_IN ? true : flags === FILTER.SRGB_OUT ? false : null;
};

/** @param {Work} work @param {Uint8Array} source @param {Shape} from @param {Shape} to */
function slicesConverted(work, source, from, to){
    const texels = texelsOf(work.run);
    const { width, height, depth = 1 } = from;
    const taken = bytesOf({ ...from, depth: 1 });
    const given = bytesOf({ ...to, depth: 1 });
    const out = work.allocate(given * depth);
    const mark = work.head;
    const between = from.format !== FMT.A8R8G8B8 && to.format !== FMT.A8R8G8B8
        ? work.allocate(width * height * 4) : null;
    for (let z = 0; z < depth; z++)
    {
        const slice = source.subarray(z * taken, (z + 1) * taken);
        const into = out.subarray(z * given, (z + 1) * given);
        const plane = from.format === FMT.A8R8G8B8 ? slice
            : texels.decode(from.format, slice, width, height, between ?? into);
        to.format !== FMT.A8R8G8B8 && texels.encode(to.format, plane, width, height, into);
    }
    work.rewind(mark);
    return out;
}

/** @param {Work} work @param {Uint8Array} source @param {Shape} from @param {Shape} to */
function halved(work, source, from, to){
    const texels = texelsOf(work.run);
    const out = work.allocate(bytesOf(to));
    const mark = work.head;
    const plain = from.format === FMT.A8R8G8B8 ? source
        : texels.decode(from.format, source, from.width, from.height, work);
    if (to.format === FMT.A8R8G8B8)
    {
        texels.halve(plain, from.width, from.height, out);
    }
    else
    {
        texels.encode(to.format, texels.halve(plain, from.width, from.height, work), to.width,
            to.height, out);
    }
    work.rewind(mark);
    return out;
}

/**
 * The way every conversion can go, and what the crate's are compared with.
 *
 * @param {Work} work @param {Uint8Array} source @param {Shape} from @param {Shape} to
 * @param {How} [how]
 */
export function throughFloats(work, source, from, to, { filter = FILTER.NONE, colorKey = 0,
    palette = null } = {})
{
    const out = work.allocate(bytesOf(to));
    const mark = work.head;
    const gamma = gammaOf(filter);
    const rgba = read(work, source, from, colorKey, palette);
    if (gamma !== null && gamma)
    {
        convertGamma(rgba, true);
    }
    const sized = resize(rgba, from.width, from.height, from.depth ?? 1, to.width, to.height,
        to.depth ?? 1, filter, alongOf(work));
    changeRange(work, sized, plainOf(from.format), plainOf(to.format));
    if (gamma === false)
    {
        convertGamma(sized, false);
    }
    write(work, sized, to, out, (filter & FILTER.DITHER) !== 0);
    work.rewind(mark);
    return out;
}

/**
 * A level as floats, what the key names made transparent black.
 *
 * @param {Work} work @param {Uint8Array} source @param {Shape} from @param {number} colorKey
 * @param {Uint8Array | null} palette
 */
function read(work, source, from, colorKey, palette){
    const { format, width, height } = from;
    const rgba = planeOf(work, texelsIn(from) * 4);
    const plain = isIndexed(format) ? lookedUp(work, source, from, palette) : source;
    if (isCompressed(format) || isPaired(format))
    {
        const given = bytesOf({ ...from, depth: 1 });
        const taken = width * height * 4;
        for (let z = 0; z < (from.depth ?? 1); z++)
        {
            const slice = source.subarray(z * given, (z + 1) * given);
            const into = rgba.subarray(z * taken, (z + 1) * taken);
            isCompressed(format) ? readBlocks(work, format, slice, width, height, into)
                : readPairs(format, slice, width, height, into);
        }
    }
    else
    {
        readTexels(work, plainOf(format), plain, rgba);
    }
    if (isPremultiplied(format))
    {
        for (let i = 0; i < rgba.length; i += 4)
        {
            // Of a colour with no alpha nothing is left to divide out of.
            const share = rgba[i + 3] && 1 / rgba[i + 3];
            for (let c = i; c < i + 3; c++)
            {
                rgba[c] = Math.min(1, rgba[c] * share);
            }
        }
    }
    if (colorKey)
    {
        isCompressed(format) || isPaired(format) ? cutColor(rgba, colorKey)
            : cutTexels(work, rgba, plainOf(format), plain, colorKey);
    }
    return rgba;
}

/**
 * Indices as the colours they name: an entry is red, green, blue and alpha, and A8P8 has the
 * alpha of its own.
 *
 * @param {Work} work @param {Uint8Array} source @param {Shape} from
 * @param {Uint8Array | null} palette
 */
function lookedUp(work, source, from, palette){
    const entries = palette ?? new Uint8Array(1024);
    const count = texelsIn(from);
    const out = work.allocate(count * 4);
    const size = from.format === FMT.P8 ? 1 : 2;
    for (let i = 0; i < count; i++)
    {
        const entry = source[i * size] * 4;
        out[i * 4] = entries[entry + 2];
        out[i * 4 + 1] = entries[entry + 1];
        out[i * 4 + 2] = entries[entry];
        out[i * 4 + 3] = size === 1 ? entries[entry + 3] : source[i * 2 + 1];
    }
    return out;
}

/**
 * The key is a colour of the source's format: brought into it, it cuts every texel it cannot be
 * told from there.
 *
 * @param {Work} work @param {Float32Array} rgba @param {number} format
 * @param {Uint8Array} texels @param {number} colorKey
 */
function cutTexels(work, rgba, format, texels, colorKey){
    const of = /** @type {import('./texel-floats.js').TexelForm} */ (texelForm(format));
    const key = planeOf(work, 4);
    key.set([16, 8, 0, 24].map(shift=>(colorKey >>> shift & 255) / 255));
    const wanted = work.allocate(of.bytes);
    changeRange(work, key, FMT.A8R8G8B8, format);
    writeTexels(work, format, key, wanted);
    const view = new DataView(texels.buffer, texels.byteOffset, texels.byteLength);
    const named = new DataView(wanted.buffer, wanted.byteOffset, wanted.length);
    for (let i = 0; i < rgba.length; i += 4)
    {
        sameTexel(of, view, i / 4 * of.bytes, named) && rgba.fill(0, i, i + 4);
    }
}

/** A block's colours are of R5G6B5, and the key is told from them as such.
 * @param {Float32Array} rgba @param {number} colorKey */
function cutColor(rgba, colorKey){
    const steps = [31, 63, 31, 255];
    const key = [16, 8, 0, 24].map((shift, i)=>Math.round((colorKey >>> shift & 255) / 255
        * steps[i]));
    for (let i = 0; i < rgba.length; i += 4)
    {
        key.every((value, c)=>Math.round(rgba[i + c] * steps[c]) === value)
            && rgba.fill(0, i, i + 4);
    }
}

/** @param {Work} work @param {Float32Array} rgba @param {Shape} to @param {Uint8Array} out
 * @param {boolean} dithered */
function write(work, rgba, to, out, dithered){
    if (!isCompressed(to.format))
    {
        writeTexels(work, to.format, rgba, out, dithered ? to : null);
        return;
    }
    if (isPremultiplied(to.format))
    {
        for (let i = 0; i < rgba.length; i++)
        {
            rgba[i] *= (i & 3) === 3 ? 1 : Math.min(1, Math.max(0, rgba[i | 3]));
        }
    }
    const { width, height, depth = 1 } = to;
    const plane = width * height * 4;
    const plain = work.allocate(plane * depth);
    writeTexels(work, FMT.A8R8G8B8, rgba, plain);
    const given = out.length / depth;
    for (let z = 0; z < depth; z++)
    {
        texelsOf(work.run).encode(isPremultiplied(to.format) ? to.format + 0x1000000 : to.format,
            plain.subarray(z * plane, (z + 1) * plane), width, height,
            out.subarray(z * given, (z + 1) * given));
    }
}
