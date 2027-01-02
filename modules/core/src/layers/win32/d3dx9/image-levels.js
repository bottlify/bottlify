/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The levels of a texture made of an image: its size, count and format from what was asked and
 * what the file has, each level the file's own where it has one of that size, and made of the one
 * above by the mip filter where it has not.
 */

import { convertLevel, isWritable } from './convert-level.js';
import { RTYPE } from './device.js';
import { FMT } from './formats.js';
import { wholeLevel } from './image-source.js';
import { loadFilter, mipFilterOf } from './resample.js';

/** @typedef {import('../common/image-work.js').Work} Work */
/** @typedef {import('./images.js').Image} Image */
/** @typedef {import('./formats.js').Level & { depth: number }} Level */
/** @typedef {{ width: number, height: number, depth: number }} Size */

/**
 * What a loader is asked to make, as the Ex forms' arguments say it; `info`: where D3DXIMAGE_INFO
 * goes, or 0.
 *
 * @typedef {{ width: number, height: number, depth?: number, mips: number, usage: number,
 *     format: number, pool: number, filter: number, mipFilter: number, colorKey: number,
 *     info: number, out: number }} TextureAsk
 */

export const D3DX_DEFAULT = 0xffffffff;
const D3DX_DEFAULT_NONPOW2 = 0xfffffffe;
export const D3DX_FROM_FILE = 0xfffffffd;

/** The next power of two. @param {number} value */
export const nextPowerOfTwo = value=>2 ** Math.ceil(Math.log2(Math.max(1, value)));

/** A size argument, as D3DX reads it. @param {number} asked @param {number} file */
function sizeOf(asked, file){
    if (asked === 0 || asked === D3DX_DEFAULT_NONPOW2 || asked === D3DX_FROM_FILE)
    {
        return file;
    }
    return asked === D3DX_DEFAULT ? nextPowerOfTwo(file) : asked;
}

/** The format with an alpha beside one without: what a key's transparent texels need.
 * @type {Map<number, number>} */
const WITH_ALPHA = new Map([[FMT.X8R8G8B8, FMT.A8R8G8B8], [FMT.X1R5G5B5, FMT.A1R5G5B5],
    [FMT.X4R4G4B4, FMT.A4R4G4B4], [FMT.X8B8G8R8, FMT.A8B8G8R8], [FMT.L8, FMT.A8L8]]);

/**
 * The format a file's texels go into when the program names none: the file's own where a texture
 * is made of it, else the nearest that holds as much. A palette's entry has an alpha.
 *
 * @param {number} file @param {number} colorKey
 */
function formatFromFile(file, colorKey){
    const own = file === FMT.R8G8B8 ? FMT.X8R8G8B8 : isWritable(file) ? file : FMT.A8R8G8B8;
    return colorKey ? WITH_ALPHA.get(own) ?? own : own;
}

/** @param {Size} size @param {number} level @returns {Size} */
const levelSize = ({ width, height, depth }, level)=>({ width: Math.max(1, width >> level),
    height: Math.max(1, height >> level), depth: Math.max(1, depth >> level) });
/** @param {Size} a @param {Size} b */
const sameSize = (a, b)=>a.width === b.width && a.height === b.height && a.depth === b.depth;

/**
 * The image as if its first levels were not in the file, but for the last of them: what
 * D3DXIMAGE_INFO tells of too.
 *
 * @param {Image} image @param {number} skipped @returns {Image}
 */
function without(image, skipped){
    const passed = Math.min(skipped, image.mipLevels - 1);
    if (passed <= 0)
    {
        return image;
    }
    const size = levelSize({ ...image, depth: image.depth ?? 1 }, passed);
    return { ...image, ...size, depth: image.depth && size.depth,
        mipLevels: image.mipLevels - passed, levels: image.levels.slice(passed),
        ...(image.faces && { faces: image.faces.map(levels=>levels.slice(passed)) }),
        ...(image.volume && { volume: image.volume.slice(passed) }) };
}

/**
 * The image's levels as a texture of a type takes them, or null where it cannot: a cube map only
 * from one, a flat texture from a volume's first slices or a cube's first face.
 *
 * @param {Image} image @param {number} type @returns {Level[][] | null}
 */
function facesFor(image, type){
    if (type === RTYPE.CUBETEXTURE)
    {
        return image.faces ? image.faces.map(levels=>levels.map(level=>({ ...level, depth: 1 })))
            : null;
    }
    return [image.volume ? image.volume.map(slices=>wholeLevel(
        type === RTYPE.VOLUMETEXTURE ? slices : slices.slice(0, 1)))
        : image.levels.map(level=>({ ...level, depth: 1 }))];
}

/**
 * What a texture of what was asked is, and its levels' bytes; null for a cube of no cube map.
 *
 * @param {Work} work @param {Image} file @param {TextureAsk} ask @param {number} type
 */
export function planLevels(work, file, ask, type){
    const mips = mipFilterOf(ask.mipFilter);
    const image = without(file, mips.skipped);
    const held = facesFor(image, type);
    if (!held)
    {
        return null;
    }
    const cube = type === RTYPE.CUBETEXTURE;
    const width = sizeOf(ask.width, cube ? Math.max(image.width, image.height) : image.width);
    const size = { width, height: cube ? width : sizeOf(ask.height, image.height),
        depth: type === RTYPE.VOLUMETEXTURE ? sizeOf(ask.depth ?? 0, image.depth ?? 1) : 1 };
    const wanted = ask.format === FMT.UNKNOWN || ask.format === D3DX_FROM_FILE
        ? formatFromFile(image.format, ask.colorKey) : ask.format;
    // What is no format of a texture is the nearest one that is, as the requirements are checked.
    const target = isWritable(wanted) ? wanted : FMT.A8R8G8B8;
    const full = Math.floor(Math.log2(Math.max(size.width, size.height, size.depth))) + 1;
    const count = ask.mips === 0 || ask.mips === D3DX_DEFAULT ? full
        : ask.mips === D3DX_FROM_FILE ? Math.min(full, image.mipLevels)
            : Math.min(full, ask.mips);
    const how = { filter: loadFilter(ask.filter) ?? 0, mipFilter: mips.filter,
        colorKey: ask.colorKey };
    return { source: image, wanted, w: size.width, h: size.height,
        depth: type === RTYPE.VOLUMETEXTURE ? size.depth : 0, count, target, cube,
        faces: held.map(levels=>levelsOf(work, levels, size, count, target, how)) };
}

/**
 * The bytes of each level in the texture's format. One the file lacks is made of the texture's
 * level above, as D3DXFilterTexture makes it once D3DX has loaded what there is.
 *
 * @param {Work} work @param {Level[]} held  The file's, largest first.
 * @param {Size} size @param {number} count @param {number} target
 * @param {{ filter: number, mipFilter: number, colorKey: number }} how
 * @returns {Uint8Array[]}
 */
function levelsOf(work, held, size, count, target, { filter, mipFilter, colorKey }){
    /** @type {Uint8Array[]} */
    const out = [];
    for (let level = 0; level < count; level++)
    {
        const shape = { ...levelSize(size, level), format: target };
        const own = held[level];
        const isOwn = level === 0 || (own && sameSize(own, shape));
        const from = isOwn ? own : { ...levelSize(size, level - 1), format: target,
            data: out[level - 1] };
        out.push(convertLevel(work, from.data, from, shape, isOwn
            ? { filter, colorKey, palette: own.palette } : { filter: mipFilter }));
    }
    return out;
}
