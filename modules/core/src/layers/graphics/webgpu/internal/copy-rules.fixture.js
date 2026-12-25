/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * WebGPU's rules on copies and writes, as a device checks them: a copy it refuses loses the whole
 * submit it is in, which a fake device that takes everything leaves to a person's black screen.
 * After the specification's "validating texture buffer copy", "validating linear texture data",
 * "validating texture copy range", `copyTextureToTexture`, `copyBufferToBuffer` and `writeBuffer`.
 * Each answers why, or null; what is allowed makes no object, as a still device's frame may not.
 */

import { blockInfo } from './textures.js';

const TEXTURE_FROM = 1;
const TEXTURE_TO = 2;
const BUFFER_FROM = 4;
const BUFFER_TO = 8;
/** A row in a buffer begins at a multiple of it. */
const ROW_ALIGN = 256;
const TEXEL = Object.freeze({ blockWidth: 1, blockHeight: 1, bytesPerBlock: 0 });

/** @param {any} size @param {0 | 1 | 2} at  its width, height or layers */
const sizeAt = (size, at)=>(Array.isArray(size) ? size[at]
    : at === 0 ? size?.width : at === 1 ? size?.height : size?.depthOrArrayLayers) ?? 1;
/** @param {any} side @param {0 | 1 | 2} at */
const originAt = ({ origin }, at)=>(Array.isArray(origin) ? origin[at]
    : at === 0 ? origin?.x : at === 1 ? origin?.y : origin?.z) ?? 0;

const isDepth = (/** @type {string} */ format)=>format.startsWith('depth')
    || format.startsWith('stencil');

/**
 * The bytes a texel of the copied aspect has in a buffer, 0 for one no buffer takes or gives.
 *
 * @param {string} format @param {string} aspect @param {boolean} into  the texture is written
 */
function depthBytes(format, aspect, into){
    const stencil = format.includes('stencil8');
    const depth = format.startsWith('depth');
    if (aspect === 'stencil-only' || aspect === 'all' && !depth)
    {
        return stencil ? 1 : 0;
    }
    if (aspect === 'all' && stencil)
    {
        return 0;
    }
    return format === 'depth16unorm' ? 2 : format.startsWith('depth32float') && !into ? 4 : 0;
}

/** @param {any} side @param {any} size @param {string} why */
const placed = (side, size, why)=>`${why}: ${sizeAt(size, 0)}x${sizeAt(size, 1)}x${sizeAt(size, 2)}`
    + ` at ${originAt(side, 0)},${originAt(side, 1)},${originAt(side, 2)} of level ${
        side.mipLevel ?? 0} of "${side.texture.descriptor.label ?? ''}" (${
        side.texture.descriptor.format} ${sizeAt(side.texture.descriptor.size, 0)}x${
        sizeAt(side.texture.descriptor.size, 1)}x${sizeAt(side.texture.descriptor.size, 2)})`;

/** @param {any} side @param {any} size @param {number} usage @returns {string | null} */
function textureRefusal(side, size, usage){
    const { descriptor } = side.texture;
    const { format } = descriptor;
    const level = side.mipLevel ?? 0;
    if (((descriptor.usage ?? 0) & usage) === 0)
    {
        return placed(side, size, usage === TEXTURE_FROM ? 'not made to be copied from'
            : 'not made to be copied to');
    }
    if (level >= (descriptor.mipLevelCount ?? 1))
    {
        return placed(side, size, 'no such level');
    }
    const { blockWidth, blockHeight } = isDepth(format) ? TEXEL : blockInfo(format);
    const width = sizeAt(size, 0);
    const height = sizeAt(size, 1);
    const x = originAt(side, 0);
    const y = originAt(side, 1);
    if (x % blockWidth !== 0 || y % blockHeight !== 0 || width % blockWidth !== 0
        || height % blockHeight !== 0)
    {
        return placed(side, size, 'not in whole blocks');
    }
    // A level's physical size: a compressed one's is its whole blocks.
    const wide = Math.ceil(Math.max(1, sizeAt(descriptor.size, 0) >> level) / blockWidth)
        * blockWidth;
    const high = Math.ceil(Math.max(1, sizeAt(descriptor.size, 1) >> level) / blockHeight)
        * blockHeight;
    const layers = sizeAt(descriptor.size, 2);
    const deep = descriptor.dimension === '3d' ? Math.max(1, layers >> level) : layers;
    if (x + width > wide || y + height > high || originAt(side, 2) + sizeAt(size, 2) > deep)
    {
        return placed(side, size, 'past the level');
    }
    if ((isDepth(format) || (descriptor.sampleCount ?? 1) > 1)
        && (x !== 0 || y !== 0 || width !== wide || height !== high))
    {
        return placed(side, size, 'depth and samples are copied whole');
    }
    return null;
}

/**
 * The bytes of a copy: a buffer's, or those handed to `writeTexture`, which need no alignment.
 *
 * @param {any} side  `buffer`, or `bytes` for as many handed over, with the layout
 * @param {any} texture  the other side @param {any} size @param {boolean} into  a texture
 * @returns {string | null}
 */
function bytesRefusal(side, texture, size, into){
    const { format } = texture.texture.descriptor;
    const depth = isDepth(format);
    const info = depth ? TEXEL : blockInfo(format);
    const unit = depth ? depthBytes(format, texture.aspect ?? 'all', into) : info.bytesPerBlock;
    if (unit === 0)
    {
        return placed(texture, size, 'an aspect no buffer takes or gives so');
    }
    const offset = side.offset ?? 0;
    const { bytesPerRow, rowsPerImage, buffer } = side;
    if (buffer !== undefined)
    {
        if ((buffer.descriptor.usage & (into ? BUFFER_FROM : BUFFER_TO)) === 0)
        {
            return `"${buffer.descriptor.label ?? ''}" was not made to be copied ${
                into ? 'from' : 'to'}`;
        }
        if (bytesPerRow !== undefined && bytesPerRow % ROW_ALIGN !== 0)
        {
            return `bytesPerRow ${bytesPerRow} is not a multiple of ${ROW_ALIGN}`;
        }
        if (offset % (depth ? 4 : unit) !== 0)
        {
            return `offset ${offset} is not a multiple of ${depth ? 4 : unit} for ${format}`;
        }
    }
    const row = Math.ceil(sizeAt(size, 0) / info.blockWidth) * unit;
    const rows = Math.ceil(sizeAt(size, 1) / info.blockHeight);
    const layers = sizeAt(size, 2);
    if (bytesPerRow === undefined ? rows > 1 || layers > 1 : bytesPerRow < row)
    {
        return placed(texture, size, `bytesPerRow ${bytesPerRow} for rows of ${row}`);
    }
    if (rowsPerImage === undefined ? layers > 1 : rowsPerImage < rows)
    {
        return placed(texture, size, `rowsPerImage ${rowsPerImage} for ${rows} rows`);
    }
    const needed = layers === 0 ? 0 : (layers - 1) * (bytesPerRow ?? 0) * (rowsPerImage ?? 0)
        + (rows === 0 ? 0 : (rows - 1) * (bytesPerRow ?? 0) + row);
    const held = buffer === undefined ? side.bytes : buffer.descriptor.size;
    return offset + needed > held
        ? placed(texture, size, `${offset + needed} bytes asked of ${held}`) : null;
}

/** Formats that differ in `-srgb` alone are copied to one another. @param {string} format */
const linear = format=>(format.endsWith('-srgb') ? format.slice(0, -5) : format);

/** @param {any} from @param {any} to @param {any} size @returns {string | null} */
function pairRefusal(from, to, size){
    const one = from.texture.descriptor;
    const other = to.texture.descriptor;
    if (one.format !== other.format && linear(one.format) !== linear(other.format)
        || (one.sampleCount ?? 1) !== (other.sampleCount ?? 1))
    {
        return `${placed(from, size, 'not copied to another kind')} to ${other.format}`;
    }
    const layers = sizeAt(size, 2);
    const at = originAt(from, 2);
    const into = originAt(to, 2);
    return from.texture === to.texture && (from.mipLevel ?? 0) === (to.mipLevel ?? 0)
        && (one.dimension === '3d' || at < into + layers && into < at + layers)
        ? placed(from, size, 'one subresource on both sides') : null;
}

/**
 * A copy between a texture and a texture, a buffer or bytes.
 *
 * @param {any} from @param {any} to @param {any} size @returns {string | null}
 */
export function copyRefusal(from, to, size){
    // The canvas's own picture has no descriptor of ours, and its rules are the browser's.
    const why = from.texture?.descriptor ? textureRefusal(from, size, TEXTURE_FROM) : null;
    const other = to.texture?.descriptor ? textureRefusal(to, size, TEXTURE_TO) : null;
    if (why !== null || other !== null)
    {
        return why ?? other;
    }
    if (from.texture && to.texture)
    {
        return from.texture.descriptor && to.texture.descriptor
            ? pairRefusal(from, to, size) : null;
    }
    const texture = from.texture ? from : to;
    return texture.texture.descriptor
        ? bytesRefusal(from.texture ? to : from, texture, size, texture === to) : null;
}

/**
 * @param {any} from @param {number} at @param {any} to @param {number} into
 * @param {number} size @returns {string | null}
 */
export function bufferCopyRefusal(from, at, to, into, size){
    if (from === to)
    {
        return `copyBufferToBuffer: "${from.descriptor.label ?? ''}" on both sides`;
    }
    if ((from.descriptor.usage & BUFFER_FROM) === 0 || (to.descriptor.usage & BUFFER_TO) === 0)
    {
        return `copyBufferToBuffer: "${from.descriptor.label ?? ''}" to "${
            to.descriptor.label ?? ''}", not both made for it`;
    }
    if (at % 4 !== 0 || into % 4 !== 0 || size % 4 !== 0)
    {
        return `copyBufferToBuffer: ${size} bytes from ${at} to ${into}, not multiples of 4`;
    }
    return at + size > from.descriptor.size || into + size > to.descriptor.size
        ? `copyBufferToBuffer: ${size} bytes from ${at} of ${from.descriptor.size} to ${into} of ${
            to.descriptor.size}` : null;
}

/**
 * Stricter than WebGPU, which looks at a buffer as its commands are submitted: Safari refused
 * whole submits whose copies were encoded out of a buffer mapped still.
 *
 * @param {any} one  a side of a command @param {string} what @returns {string | null}
 */
export const mappedRefusal = (one, what)=>(one?.mapped
    ? `${what}: encoded over a buffer mapped still` : null);

/** @param {any} buffer @param {number} at @param {number} bytes @returns {string | null} */
export function writeRefusal(buffer, at, bytes){
    const { label, size, usage } = buffer.descriptor;
    if (buffer.destroyed)
    {
        return 'writeBuffer: a destroyed buffer';
    }
    if (buffer.mapped)
    {
        return `writeBuffer: "${label ?? ''}" is mapped`;
    }
    if ((usage & BUFFER_TO) === 0)
    {
        return `writeBuffer: "${label ?? ''}" was not made to be written`;
    }
    return at % 4 !== 0 || bytes % 4 !== 0 || at + bytes > size
        ? `writeBuffer: ${bytes} bytes at ${at} of the ${size} of "${label ?? ''}"` : null;
}
