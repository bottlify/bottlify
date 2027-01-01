/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The tables of texture formats the OpenGL renderer in Rust is built with: what each sized format
 * of OpenGL is kept in and how the texels of each lie.
 */

import { gpuStorageOf } from '../src/layers/graphics/opengl/formats.js';
import { NAMES } from '../src/layers/graphics/gpu-core/names.mjs';

/** What the GPU keeps the renderer's images in, by the number its core names each by. */
export const FORMATS = Object.freeze(['rgba8unorm', 'bc1-rgba-unorm', 'bc2-rgba-unorm',
    'bc3-rgba-unorm', 'depth24plus-stencil8', 'r32float', 'rg32float', 'rgba32float', 'r16float',
    'rg16float', 'rgba16float', 'rg11b10ufloat', 'rgb9e5ufloat', 'r8unorm', 'rg8unorm', 'r8snorm',
    'rg8snorm', 'rgba8snorm', 'rgba8unorm-srgb', 'r8uint', 'rg8uint', 'rgba8uint', 'r8sint',
    'rg8sint', 'rgba8sint', 'r16uint', 'rg16uint', 'rgba16uint', 'r16sint', 'rg16sint',
    'rgba16sint', 'r32uint', 'rg32uint', 'rgba32uint', 'r32sint', 'rg32sint', 'rgba32sint',
    'rgb10a2uint',
    // Blocks of arrays, which are read where they lie or not at all.
    'bc4-r-unorm', 'bc4-r-snorm', 'bc5-rg-unorm', 'bc5-rg-snorm', 'bc7-rgba-unorm',
    'bc7-rgba-unorm-srgb', 'bc6h-rgb-float', 'bc6h-rgb-ufloat', 'bc1-rgba-unorm-srgb',
    'bc1-rgba-unorm-srgb', 'bc2-rgba-unorm-srgb', 'bc3-rgba-unorm-srgb']);

/** The place of each among the names every core in Rust gives the page. */
export const NAMED = FORMATS.map(name=>NAMES.format.indexOf(name));

/** A device of the features every one has. */
const NO_MORE = { formatsTier1: false };

/** Of a texel's numbers, as `texels.rs` has them. */
const KINDS = ['unorm', 'snorm', 'float', 'uint', 'sint', 'rgb10a2', 'rgb9e5', 'rg11b10'];
/** What an image in a format may be, a bit each: filtered, drawn into, blended, of sRGB. */
const FILTERED = 1, DRAWN = 2, BLENDED = 4, CURVED = 8;

/** The number of what a sized format is kept in: blocks apart. @param {any} format */
export function storedAs(format){
    const gpu = gpuStorageOf(format, NO_MORE)?.format ?? '';
    const at = FORMATS.indexOf(gpu);
    if (at < 0 && !format.compressed && format.kind !== 'depth' && format.kind !== 'stencil')
    {
        throw new Error(`${format.name} is kept in ${gpu}, which FORMATS does not list`);
    }
    return Math.max(at, 0);
}

/**
 * A row for each of `FORMATS`: channels, bits a channel, bytes a texel, kind and what it may be.
 * Zeros for one of blocks or a depth.
 *
 * @param {any[]} sized  every sized format
 */
export function texelRows(sized){
    return FORMATS.map((name, at)=>{
        const plain = /^(rgba|rg|r)(8|16|32)(unorm|snorm|float|uint|sint)(-srgb)?$/.exec(name);
        const packed = { rgb10a2uint: 'rgb10a2', rgb9e5ufloat: 'rgb9e5',
            rg11b10ufloat: 'rg11b10' };
        const pack = /** @type {Record<string, string>} */ (packed)[name];
        if (!plain && !pack)
        {
            return [0, 0, 0, 0, 0];
        }
        const channels = plain ? plain[1].length : 4;
        const bits = plain ? Number(plain[2]) : 0;
        const kept = at && gpuStorageOf(sized.find(one=>storedAs(one) === at), NO_MORE);
        const blends = !/uint|sint|32float/.test(name);
        const flags = at === 0 ? FILTERED | DRAWN | BLENDED : (kept.filterable ? FILTERED : 0)
            | (kept.renderable ? DRAWN : 0) | (kept.renderable && blends ? BLENDED : 0)
            | (plain?.[4] ? CURVED : 0);
        return [channels, bits, plain ? channels * bits / 8 : 4, KINDS.indexOf(pack ?? plain?.[3]),
            flags];
    });
}
