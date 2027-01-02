/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the GPU keeps of a surface whose format it has not: said once a format by the device that
 * makes the surface, whichever renderer draws it. Both keep the same.
 */

import { D3DFMT, D3DPOOL, FORMAT_INFO } from '../d3d9/constants.js';
import { ASTC_BLOCKS } from '../webgpu/internal/astc.js';

/** What a wide format is kept in, by its channels there.
 * @type {Readonly<Record<number, string>>} */
export const HALF_FORMAT = Object.freeze({ 1: 'r16float', 2: 'rg16float', 4: 'rgba16float' });
/** @param {import('../d3d9/constants.js').WideFormat} wide @returns {number} channels on the GPU */
export const keptChannels = wide=>(wide.luminance ? 4 : wide.channels);

/** Whether a 32-bit float surface is filtered and blended, as a half float is everywhere: it keeps
 * its 32 bits only there.
 * @param {{ hasFeature?: (name: string) => boolean } | undefined} backend */
export const keepsFloat32 = backend=>backend?.hasFeature?.('float32-filterable') === true
    && backend.hasFeature('float32-blendable') === true;

/** A format's name, as a report has it. @param {number} format */
const nameOf = format=>{
    for (const name in D3DFMT)
    {
        if (D3DFMT[/** @type {keyof typeof D3DFMT} */ (name)] === format)
        {
            return name;
        }
    }
    return `format ${format}`;
};

/**
 * What a surface of `format` loses on the GPU, or null for nothing.
 *
 * @param {number} format @param {boolean} float32  as `keepsFloat32` says
 */
export function lostOf(format, float32){
    if (format === D3DFMT.A2R10G10B10)
    {
        return 'a surface of A2R10G10B10 is kept at eight bits a colour channel: two of every ten'
            + ' are lost';
    }
    const wide = FORMAT_INFO[format]?.wide;
    if (!wide || wide.stored === 'half' || (float32 && wide.stored === 'float'))
    {
        return null;
    }
    const name = nameOf(format);
    const kept = HALF_FORMAT[keptChannels(wide)];
    return wide.stored === 'float' ? `a surface of ${name} is kept at half precision (${kept})`
        : `a surface of ${name} is kept as half floats (${kept}): eleven significant bits rather`
            + ' than sixteen, and a draw\'s values outside 0..1 are kept until a read-back clamps'
            + ' them';
}

/**
 * Says it of each surface a device makes that the GPU is to keep: one of the program's own memory
 * alone loses nothing.
 *
 * @param {{ divergence?: ((api: string, detail: string) => void) | null, keepsFloat32?: boolean,
 *     backend?: any }} services
 * @returns {(format: number, pool: number) => void}
 */
export function saysLost({ divergence, keepsFloat32: kept, backend }){
    /** @type {Set<number>} */
    const said = new Set();
    const float32 = kept ?? keepsFloat32(backend);
    return (format, pool)=>{
        if (!divergence || said.has(format) || pool === D3DPOOL.SYSTEMMEM
            || pool === D3DPOOL.SCRATCH)
        {
            return;
        }
        said.add(format);
        const lost = lostOf(format, float32);
        lost && divergence('Direct3D', lost);
    };
}

/** The WebGPU format every uncompressed colour target and texture is. */
export const COLOR_FORMAT = 'bgra8unorm';
/** What a signed format is sampled from: its channels come back -1..1. */
const SIGNED_FORMAT = 'rgba8snorm';
/*
 * A wide format is kept in half floats (`HALF_FORMAT`), which every WebGPU device renders, filters
 * and blends, as a program of the era does with its HDR targets. Of 32-bit floats only a device
 * with two optional features does so, and keeps them whole. A shadow map in R32F needs that: eleven
 * significant bits step by 0.0005 near 0.7, ten times the bias its depth is compared with.
 */
/** @type {Readonly<Record<number, string>>} */
const FLOAT_FORMAT = Object.freeze({ 1: 'r32float', 2: 'rg32float', 4: 'rgba32float' });

/**
 * The block-compressed formats, by the D3DFMT they arrive as.
 *
 * These are uploaded as they lie rather than expanded: the blocks are what the
 * program has, the GPU samples them directly, and decompressing on the way
 * through would throw away both the memory saving and the work the program
 * already did to keep them compressed.
 *
 * DXT2 and DXT4 carry colour already multiplied by alpha. The block layout is
 * identical to DXT3 and DXT5 and WebGPU has no separate format for them, so
 * they sample as their unmultiplied siblings; a program that uses them gets a
 * picture whose blending is wrong where alpha is not one, and is told so.
 *
 * @type {Readonly<Record<number, string>>}
 */
const COMPRESSED_FORMAT = Object.freeze({
    [D3DFMT.DXT1]: 'bc1-rgba-unorm',
    [D3DFMT.DXT2]: 'bc2-rgba-unorm',
    [D3DFMT.DXT3]: 'bc2-rgba-unorm',
    [D3DFMT.DXT4]: 'bc3-rgba-unorm',
    [D3DFMT.DXT5]: 'bc3-rgba-unorm',
});

/** @type {Readonly<Record<number, string>>} */
const DEPTH_FORMAT = Object.freeze({
    [D3DFMT.D16]: 'depth16unorm',
    [D3DFMT.D24X8]: 'depth24plus',
    [D3DFMT.D24S8]: 'depth24plus-stencil8',
    [D3DFMT.INTZ]: 'depth24plus-stencil8',
});

/**
 * Whether a compressed surface of this base size can be created as a BC
 * texture. WebGPU validates a compressed texture's own (base level) size
 * against the block size -- unlike a copy's tail mip, the base level itself
 * does not round up -- so a base narrower or shorter than one block (legal in
 * Direct3D, whose data is one block wide) must decode instead.
 *
 * @param {number} width @param {number} height
 */
const blockAligned = (width, height)=>width % 4 === 0 && height % 4 === 0;

/**
 * The sRGB twin a colour surface of a GPU format is also viewed through, for
 * a stage that reads it as sRGB (D3DSAMP_SRGBTEXTURE): the eight-bit and BC
 * formats, the ones Direct3D 9 decodes; none for the rest.
 *
 * @param {string} format
 * @returns {string[]}
 */
export const srgbViewFormats = format=>(
    /^(rgba8unorm|bgra8unorm|bc[1237]-rgba-unorm|astc-4x4-unorm)$/.test(format)
        ? [`${format}-srgb`] : []);

/**
 * @param {number} format  D3DFMT
 * @param {number} width @param {number} height  the surface's base level
 * @param {boolean | 'astc'} compressedTextures  whether the device keeps BC blocks, or ASTC's made
 *           of them; off, every level decodes to `COLOR_FORMAT` regardless of alignment
 * @param {boolean} [float32]  whether the device keeps 32-bit floats whole
 * @returns {string} the WebGPU format a surface of it is created as
 */
export function gpuFormatOf(format, width, height, compressedTextures, float32 = false){
    const info = FORMAT_INFO[format];
    if (!info)
    {
        throw new Error(`Surface format ${format} has no backend counterpart`);
    }
    if (info.signed)
    {
        return SIGNED_FORMAT;
    }
    if (info.wide)
    {
        return (float32 && info.wide.stored === 'float' ? FLOAT_FORMAT : HALF_FORMAT)[
            keptChannels(info.wide)];
    }
    if (!info.depth)
    {
        const compressed = COMPRESSED_FORMAT[format];
        return compressed && compressedTextures && blockAligned(width, height)
            ? compressedTextures === 'astc' ? ASTC_BLOCKS : compressed
            : COLOR_FORMAT;
    }
    const depth = DEPTH_FORMAT[format];
    if (!depth)
    {
        throw new Error(`Depth format ${format} has no backend counterpart`);
    }
    return depth;
}
