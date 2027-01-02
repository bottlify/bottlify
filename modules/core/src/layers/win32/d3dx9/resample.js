/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * D3DX's filters over texels of four floats, in every version of it from 9 to 11: a level made
 * another size, and colours to and from sRGB.
 */

import { isCompressed } from './formats.js';

/** D3DX10_FILTER_FLAG (D3DX11's are the same numbers). */
export const FILTER = Object.freeze({ NONE: 1, POINT: 2, LINEAR: 3, TRIANGLE: 4, BOX: 5,
    MIRROR_U: 0x10000, MIRROR_V: 0x20000, MIRROR_W: 0x40000, DITHER: 0x80000,
    DITHER_DIFFUSION: 0x100000, SRGB_IN: 0x200000, SRGB_OUT: 0x400000 });

/** Whether a filter is one D3DX takes: a kind from NONE to BOX, and only its flags. @param {number} filter */
export const validFilter = filter=>(filter & ~0x7f0007) === 0 && (filter & 7) >= FILTER.NONE
    && (filter & 7) <= FILTER.BOX;

/** D3DX_DEFAULT where a filter is asked for. */
const DEFAULT_FILTER = 0xffffffff;

/**
 * The filter a load is asked for, its default named; null for one D3DX refuses.
 *
 * @param {number} asked
 */
export function loadFilter(asked){
    const filter = asked >>> 0 === DEFAULT_FILTER ? FILTER.TRIANGLE | FILTER.DITHER : asked;
    return validFilter(filter) ? filter : null;
}

/**
 * The key that counts for a source: the 32-bit D3DX cuts nothing out of blocks, the 64-bit does.
 *
 * @param {number} colorKey @param {number} format  The source's. @param {number} pointerSize
 */
export const keyFor = (colorKey, format, pointerSize)=>(pointerSize === 4 && isCompressed(format)
    ? 0 : colorKey);

/** D3DX_SKIP_DDS_MIP_LEVELS: how many of a file's levels are passed over lies above the filter. */
const SKIPPED_AT = 26;

/**
 * What a MipFilter asks: the filter of the levels the file lacks, a box by default and where it
 * is none there is, and how many of the file's first levels are passed over.
 *
 * @param {number} asked
 */
export function mipFilterOf(asked){
    const isDefault = asked >>> 0 === DEFAULT_FILTER;
    const filter = asked & (1 << SKIPPED_AT) - 1;
    return { filter: !isDefault && validFilter(filter) ? filter : FILTER.BOX,
        skipped: isDefault ? 0 : asked >>> SKIPPED_AT & 31 };
}

/**
 * Colours between linear and sRGB as D3DX converts them: red, green and blue
 * to the power 2.2 (or 1/2.2), alpha as it is, a value outside 0 to 1 held to
 * it.
 *
 * @param {Float32Array} rgba @param {boolean} toLinear
 */
export function convertGamma(rgba, toLinear){
    const power = toLinear ? 2.2 : 1 / 2.2;
    for (let i = 0; i < rgba.length; i++)
    {
        if ((i & 3) !== 3)
        {
            rgba[i] = Math.min(1, Math.max(0, rgba[i])) ** power;
        }
    }
}

/**
 * Where an axis's index falls past an edge: wrapped, or mirrored.
 *
 * @param {number} i @param {number} size @param {boolean} mirror
 */
const edge = (i, size, mirror)=>{
    if (!mirror)
    {
        return ((i % size) + size) % size;
    }
    const period = ((i % (2 * size)) + 2 * size) % (2 * size);
    return period < size ? period : 2 * size - 1 - period;
};

/**
 * The taps of each destination texel along one axis: [source index, weight].
 *
 * @typedef {[number, number][][]} Taps
 */

/** NONE: each texel as it is, and nothing past the last. @param {number} from @param {number} to @returns {Taps} */
const cornerTaps = (from, to)=>Array.from({ length: to }, (_, x)=>(x < from ? [[x, 1]] : []));

/** POINT: a 16.16 fixed-point step, truncated. @param {number} from @param {number} to @returns {Taps} */
const pointTaps = (from, to)=>{
    const step = Math.floor(from * 65536 / to);
    return Array.from({ length: to }, (_, x)=>[[Math.min(from - 1, Math.floor(x * step / 65536)),
        1]]);
};

/** LINEAR: the two texels around the centre. @param {number} from @param {number} to @param {boolean} mirror @returns {Taps} */
const linearTaps = (from, to, mirror)=>Array.from({ length: to }, (_, x)=>{
    const p = (x + 0.5) * from / to - 0.5;
    const i = Math.floor(p);
    const w = p - i;
    return w === 0 ? [[edge(i, from, mirror), 1]]
        : [[edge(i, from, mirror), 1 - w], [edge(i + 1, from, mirror), w]];
});

/** How much of a tent from -1 to 1 lies before a point. @param {number} at */
const tentBefore = at=>(at <= -1 ? 0 : at <= 0 ? (at + 1) ** 2 / 2 : at < 1 ? 1 - (1 - at) ** 2 / 2
    : 1);

/**
 * TRIANGLE: the mean, over all of a texel, of what LINEAR has between the source's: every texel of
 * the source counts alike in the whole.
 *
 * @param {number} from @param {number} to @param {boolean} mirror @returns {Taps}
 */
const triangleTaps = (from, to, mirror)=>Array.from({ length: to }, (_, x)=>{
    const scale = from / to;
    const [start, end] = [x * scale, (x + 1) * scale];
    /** @type {[number, number][]} */
    const taps = [];
    for (let i = Math.floor(start) - 1; i < end + 1; i++)
    {
        const weight = (tentBefore(end - i - 0.5) - tentBefore(start - i - 0.5)) / scale;
        weight > 0 && taps.push([edge(i, from, mirror), weight]);
    }
    return taps;
});

/** BOX where a size halves exactly: the two texels it covers. @param {number} from @param {number} to @returns {Taps} */
const boxTaps = (from, to)=>Array.from({ length: to }, (_, x)=>(from === to ? [[x, 1]]
    : [[2 * x, 0.5], [2 * x + 1, 0.5]]));

/**
 * A level made another size along one axis by its taps.
 *
 * @typedef {(rgba: Float32Array, sizes: number[], axis: number, taps: Taps) => Float32Array} Along
 */

/** @param {number} n */
const powerOfTwo = n=>n > 0 && (n & (n - 1)) === 0;

/**
 * A level made another size by a filter (its kind and MIRROR flags).
 *
 * @param {Float32Array} rgba
 * @param {number} width @param {number} height @param {number} depth
 * @param {number} toWidth @param {number} toHeight @param {number} toDepth
 * @param {number} filter @param {Along} [along]
 * @returns {Float32Array}  The level itself where nothing changes.
 */
export function resize(rgba, width, height, depth, toWidth, toHeight, toDepth, filter,
    along = resizedAlong)
{
    if (width === toWidth && height === toHeight && depth === toDepth)
    {
        return rgba;
    }
    let kind = filter & 7;
    if (kind === FILTER.BOX)
    {
        const halves = [[width, toWidth], [height, toHeight], [depth, toDepth]]
            .every(([from, to])=>from === to ? to === 1 || from === 1 : from === to * 2);
        const sides = [[width, toWidth], [height, toHeight], [depth, toDepth]]
            .filter(([from, to])=>from !== to);
        kind = !halves ? FILTER.TRIANGLE
            : sides.every(([from])=>powerOfTwo(from)) ? FILTER.BOX : FILTER.LINEAR;
    }
    /** @param {number} from @param {number} to @param {number} mirrorFlag */
    const taps = (from, to, mirrorFlag)=>{
        const mirror = (filter & mirrorFlag) !== 0;
        return kind === FILTER.NONE ? cornerTaps(from, to)
            : kind === FILTER.POINT ? pointTaps(from, to)
                : kind === FILTER.BOX ? boxTaps(from, to)
                    : kind === FILTER.LINEAR ? linearTaps(from, to, mirror)
                        : triangleTaps(from, to, mirror);
    };
    const sizes = [width, height, depth];
    const wanted = [toWidth, toHeight, toDepth];
    const mirrors = [FILTER.MIRROR_U, FILTER.MIRROR_V, FILTER.MIRROR_W];
    let from = rgba;
    // An axis at a time, the one that leaves the least first.
    const axes = [0, 1, 2].filter(axis=>sizes[axis] !== wanted[axis])
        .sort((a, b)=>wanted[a] / sizes[a] - wanted[b] / sizes[b]);
    for (const axis of axes)
    {
        from = along(from, sizes, axis, taps(sizes[axis], wanted[axis], mirrors[axis]));
        sizes[axis] = wanted[axis];
    }
    return from;
}

/**
 * @param {Float32Array} rgba @param {number[]} sizes  Width, height and depth.
 * @param {number} axis @param {Taps} taps  One of the new size's each.
 * @returns {Float32Array}
 */
export function resizedAlong(rgba, sizes, axis, taps){
    const texels = (/** @type {number} */ from, /** @type {number} */ to)=>
        sizes.slice(from, to).reduce((product, size)=>product * size, 1);
    // A run of texels that go together, and how many such runs of each of the axis's there are.
    const run = texels(0, axis) * 4;
    const runs = texels(axis + 1, 3);
    const out = new Float32Array(run * taps.length * runs);
    for (let above = 0; above < runs; above++)
    {
        for (let to = 0; to < taps.length; to++)
        {
            const at = (above * taps.length + to) * run;
            for (const [index, weight] of taps[to])
            {
                const source = (above * sizes[axis] + index) * run;
                for (let i = 0; i < run; i++)
                {
                    out[at + i] += rgba[source + i] * weight;
                }
            }
        }
    }
    return out;
}
