/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a shader draw's texture reads depend on beyond its shaders: the textures bound at its
 * samplers and those samplers' state, as the shaders' translation takes them (`samplingOf`).
 * Asked at every shader draw, and nearly always the answer of a draw before.
 */

import { D3DTADDRESS, D3DTSS } from './constants.js';
import { LEGACY_STAGES } from '../d3d9/shader.js';
import { D3DVERTEXTEXTURESAMPLER0 } from '../d3d9/samplerstates.js';
import { TRANSFORM_PROJECTED } from '../webgpu/internal/fixedfunction.js';
import { bitsFloat } from '../../../system/floats.js';

/**
 * What of a device's state a draw's reads depend on.
 * @typedef {{ textures: { get: (stage: number) => any },
 *     stageStates: (stage: number) => Map<number, number> }} SampledState
 */
/** @typedef {{ pixel: import('../d3d9/shader.js').ShaderFacts | null,
 *     vertex: import('../d3d9/shader.js').ShaderFacts | null }} Shaders */
/**
 * @typedef {{ key: string, pixelKey: string, stageDimensions?: string[],
 *     projectedBy?: string[], pixelOnes?: number[], vertexOnes?: number[],
 *     pixelVariants?: import('../d3d9/wgsl.js').SamplerVariant[],
 *     vertexVariants?: import('../d3d9/wgsl.js').SamplerVariant[] }} Sampling
 *     `key` is empty for a draw that reads nothing beyond its shaders, and
 *     `pixelKey` the part of it the pixel shader's translation reads.
 */

/**
 * What a texture is sampled as: a cube map, a volume, or two-dimensional.
 *
 * @param {any} texture
 * @returns {'2d' | 'cube' | '3d'}
 */
export function textureDimensionOf(texture){
    if (texture?.cube === true)
    {
        return 'cube';
    }
    return texture?.volume === true ? '3d' : '2d';
}

/**
 * A list of `onesAt`'s, for a key: each sampler's channels, empty for none.
 * Built by hand: a shader draw sampling a texture of fewer than four channels
 * (a shadow map of one) asks for it every draw, and a mapped copy joined was
 * an array and a closure each time.
 *
 * @param {number[] | null} ones
 */
export const onesKey = ones=>{
    if (ones === null)
    {
        return '';
    }
    let key = '';
    for (let index = 0; index < ones.length; index++)
    {
        key += index === 0 ? `${ones[index] ?? 0}` : `,${ones[index] ?? 0}`;
    }
    return key;
};

/**
 * A list of `variantsAt`'s, for a key: each sampler's variant, empty for none.
 *
 * @param {(import('../d3d9/wgsl.js').SamplerVariant | undefined)[]} variants
 */
export const variantsKey = variants=>Array.from(variants, variant=>(variant
    // Whether a sampler biases its level, not by how much: the draw fills the
    // value in (`biasRegister`), and one module serves every value.
    ? `${variant.lodBias ? 'b' : 0}/${variant.mirrorOnce ?? 0}`
        + `/${variant.border ? `${variant.border.mask}:${variant.border.colour}` : ''}`
        + (variant.dimension ? `/${variant.dimension}` : '')
        + (variant.compared ? '/z' : '')
    : '')).join(',');

/** What `addressVariantOf` answers for a stage that addresses as a WebGPU sampler can. */
export const NO_ADDRESS_VARIANT = Object.freeze({});

/** The variant of a sampler a shadow map is bound to (`SamplerVariant.compared`). */
const COMPARED_VARIANT = Object.freeze({ compared: true });

/**
 * The address modes of a sampler that no WebGPU sampler has, by axis (1 u,
 * 2 v, 4 w): D3DTADDRESS_MIRRORONCE, and D3DTADDRESS_BORDER with the border
 * colour it reads. A cube map's faces are not addressed, a flat texture has
 * no w, and a sampler with neither mode answers `NO_ADDRESS_VARIANT`.
 *
 * @param {(state: number) => number} get  The stage's or sampler's states.
 * @param {string | null} dimension  '2d', 'cube' or '3d'; null for not known,
 *     which counts every axis.
 * @returns {{ mirrorOnce?: number, border?: { mask: number, colour: number } }}
 */
export function addressVariantOf(get, dimension){
    if (dimension === 'cube')
    {
        return NO_ADDRESS_VARIANT;
    }
    // Read at every shader draw for each sampler: no list made for it.
    const axes = dimension === '2d' ? 2 : 3;
    let mirrorOnce = 0;
    let border = 0;
    for (let axis = 0; axis < axes; axis++)
    {
        const mode = get(ADDRESS_STATES[axis]);
        mirrorOnce |= mode === D3DTADDRESS.MIRRORONCE ? 1 << axis : 0;
        border |= mode === D3DTADDRESS.BORDER ? 1 << axis : 0;
    }
    if (mirrorOnce === 0 && border === 0)
    {
        return NO_ADDRESS_VARIANT;
    }
    const colour = get(D3DTSS.BORDERCOLOR) >>> 0;
    return {
        ...(mirrorOnce === 0 ? {} : { mirrorOnce }),
        ...(border === 0 ? {} : { border: { mask: border, colour } }),
    };
}

/** The address states of the U, V and W axes, in that order. */
const ADDRESS_STATES = Object.freeze([D3DTSS.ADDRESSU, D3DTSS.ADDRESSV, D3DTSS.ADDRESSW]);

/** The furthest a level-of-detail bias moves a sample, either way, as hardware holds it. */
const LOD_BIAS_LIMIT = 16;

/**
 * D3DSAMP_MIPMAPLODBIAS (D3DTSS_ in Direct3D 8), a DWORD holding a float, as
 * the bias a sample adds to its level of detail: zero for one that is no
 * number, held to what hardware reaches.
 *
 * @param {number} dword
 * @returns {number}
 */
export function lodBiasOf(dword){
    const bias = bitsFloat(dword);
    return Number.isFinite(bias)
        ? Math.min(LOD_BIAS_LIMIT, Math.max(-LOD_BIAS_LIMIT, bias)) + 0 : 0;
}

/** The code of each dimension in a draw's facts, 0 for no texture. @type {Record<string, number>} */
const DIMENSION_CODE = Object.freeze({ '2d': 1, cube: 2, '3d': 3 });
const COMPARED = 4;
const BIASED = 8;
/** Where a sampler's channels read as one begin in its fact, and its axes' address modes. */
const ONES_SHIFT = 4;
const AXES_SHIFT = 8;
/** Two facts each of sixteen pixel and four vertex samplers, and the stages'; more if asked. */
const FIRST_ROOM = 48;
/** Samplings kept a pixel shader: a program goes back and forth between a few. */
const KEPT = 16;

/** Whether a D3DSAMP_MIPMAPLODBIAS is one (`lodBiasOf`), by its bits. @param {number} dword */
const biases = dword=>(dword & 0x7fffffff) !== 0 && (dword & 0x7f800000) !== 0x7f800000;

/**
 * @param {Object} textures
 * @param {(texture: any) => number} textures.onesOf  the channels it samples as one
 * @param {(texture: any) => boolean} textures.compared  a shadow map
 */
export function createSamplings({ onesOf, compared }){
    /**
     * What `samplingOf` answers for a shader of model 2 or later whose
     * textures all sample as they are kept.
     */
    const PLAIN_SAMPLING = Object.freeze({ key: '', pixelKey: '' });

    /**
     * The channels the texture bound at each of a shader's samplers samples as
     * one that the GPU's texture lacks, by sampler number; null when there are
     * none, which is every draw of four-channel textures. A texture of another
     * dimension than the sampler declares is not bound (`samplerBindingsOf`)
     * and has nothing filled.
     *
     * @param {SampledState} model
     * @param {import('../d3d9/shader.js').ShaderFacts | null} facts
     * @param {number} first  The stage the shader's s0 is: 0, or D3DVERTEXTEXTURESAMPLER0.
     * @returns {number[] | null}
     */
    const onesAt = (model, facts, first)=>{
        if (!facts)
        {
            return null;
        }
        /** @type {number[] | null} */
        let ones = null;
        for (const { index, dimension } of facts.samplers)
        {
            const texture = model.textures.get(first + index);
            const bound = texture
                && (dimension === null || dimension === textureDimensionOf(texture));
            const missing = bound ? onesOf(texture) : 0;
            if (missing !== 0)
            {
                ones ??= [];
                ones[index] = missing;
            }
        }
        return ones;
    };

    /**
     * What each of a shader's samplers asks of its reads that its GPU sampler
     * cannot do (`SamplerVariant` in the translator), by sampler number; null
     * when none asks, which is every draw whose samplers hold no level bias
     * and address no axis mirror-once or by a border. A 1.x stage, which
     * declares no dimension, is addressed as the texture bound there is.
     *
     * @param {SampledState} model
     * @param {import('../d3d9/shader.js').ShaderFacts | null} facts
     * @param {number} first  The stage the shader's s0 is: 0, or D3DVERTEXTEXTURESAMPLER0.
     * @returns {import('../d3d9/wgsl.js').SamplerVariant[] | null}
     */
    const variantsAt = (model, facts, first)=>{
        if (!facts)
        {
            return null;
        }
        /** @type {import('../d3d9/wgsl.js').SamplerVariant[] | null} */
        let variants = null;
        for (const { index, dimension } of facts.samplers)
        {
            variantStates = model.stageStates(first + index);
            const lodBias = lodBiasOf(variantState(D3DTSS.MIPMAPLODBIAS));
            const texture = model.textures.get(first + index);
            const bound = texture ? textureDimensionOf(texture) : null;
            // A volume under a sampler declared two-dimensional, or the other
            // way round: read as the texture is, with the coordinate's
            // components it takes (Wine's d3d9 test_mismatched_sample_types).
            const crossed = dimension !== null && bound !== null && dimension !== bound
                && dimension !== 'cube' && bound !== 'cube' ? bound : null;
            // A shadow map under a sampler of two dimensions (or a 1.x
            // stage's) is compared: its comparison sampler filters and
            // addresses it.
            if (compared(texture) && (dimension === null || dimension === '2d'))
            {
                variants ??= [];
                variants[index] = COMPARED_VARIANT;
                continue;
            }
            const addressing = addressVariantOf(variantState,
                crossed ?? dimension ?? bound ?? '2d');
            if (lodBias !== 0 || addressing !== NO_ADDRESS_VARIANT || crossed)
            {
                variants ??= [];
                variants[index] = { ...(lodBias === 0 ? {} : { lodBias }), ...addressing,
                    ...(crossed ? { dimension: crossed } : {}) };
            }
        }
        variantStates = null;
        return variants;
    };
    /**
     * The sampler `variantsAt` reads, and one reader of it for every draw: a
     * reader made for each sampler of each shader draw was a closure a
     * sampler a draw on the heap.
     *
     * @type {Map<number, number> | null}
     */
    let variantStates = null;
    /** @param {number} state */
    const variantState = state=>variantStates?.get(state) ?? 0;

    /**
     * What a shader's reads depend on beyond the shader: the channels each
     * texture it samples lacks and reads as one (`onesAt`) and what its
     * samplers' state asks of the reads (`variantsAt`), for its pixel and
     * its vertex samplers; and for a 1.x pixel shader, the dimension of the
     * texture bound at each stage and, below 1.4, the component
     * D3DTTFF_PROJECTED divides each stage's coordinates by.
     *
     * @param {SampledState} model @param {Shaders} program
     * @returns {Sampling}
     */
    const samplingMade = (model, program)=>{
        const pixelOnes = onesAt(model, program.pixel, 0);
        const vertexOnes = onesAt(model, program.vertex, D3DVERTEXTEXTURESAMPLER0);
        const pixelVariants = variantsAt(model, program.pixel, 0);
        const vertexVariants = variantsAt(model, program.vertex, D3DVERTEXTEXTURESAMPLER0);
        const version = program.pixel?.version;
        if (pixelOnes === null && vertexOnes === null && pixelVariants === null
            && vertexVariants === null && (!version || version.major >= 2))
        {
            // What nearly every draw of a shader-model-2 program is: nothing
            // made for it.
            return PLAIN_SAMPLING;
        }
        const pixelPart = (pixelOnes === null ? '' : `|o${onesKey(pixelOnes)}`)
            + (pixelVariants === null ? '' : `|s${variantsKey(pixelVariants)}`);
        const ones = pixelPart + (vertexOnes === null ? '' : `|v${onesKey(vertexOnes)}`)
            + (vertexVariants === null ? '' : `|t${variantsKey(vertexVariants)}`);
        const filled = {
            ...(pixelOnes === null ? {} : { pixelOnes }),
            ...(vertexOnes === null ? {} : { vertexOnes }),
            ...(pixelVariants === null ? {} : { pixelVariants }),
            ...(vertexVariants === null ? {} : { vertexVariants }),
        };
        if (!version || version.major >= 2)
        {
            return ones === '' ? PLAIN_SAMPLING
                : { key: ones, pixelKey: pixelPart, ...filled };
        }
        /** @type {string[]} */
        const stageDimensions = [];
        /** @type {string[]} */
        const projectedBy = [];
        for (let stage = 0; stage < LEGACY_STAGES; stage++)
        {
            stageDimensions.push(textureDimensionOf(model.textures.get(stage)));
            const flags = version.minor >= 4
                ? 0
                : model.stageStates(stage).get(D3DTSS.TEXTURETRANSFORMFLAGS) ?? 0;
            // By w whatever the count: the fixed vertex stage puts the
            // count's last component there, and a vertex shader's w is its
            // own (decisions.md A44, Wine's d3d9 test_texture_transform_flags).
            projectedBy.push((flags & TRANSFORM_PROJECTED) === 0 ? '' : 'w');
        }
        const stages = `${stageDimensions.join(',')}|${projectedBy.join(',')}`;
        return {
            key: `${stages}${ones}`, pixelKey: `${stages}${pixelPart}`,
            stageDimensions, projectedBy, ...filled,
        };
    };

    /**
     * What `samplingMade` answers by, of the draw being looked at: whole numbers written in
     * place, so that a draw like one before is told without anything made for it.
     */
    let seen = new Int32Array(FIRST_ROOM);
    let count = 0;
    /**
     * @param {SampledState} model @param {import('../d3d9/shader.js').ShaderFacts | null} facts
     * @param {number} first
     */
    const note = (model, facts, first)=>{
        if (!facts)
        {
            return;
        }
        const list = facts.samplers;
        if (count + list.length * 2 >= seen.length)
        {
            const more = new Int32Array((count + list.length * 2) * 2);
            more.set(seen);
            seen = more;
        }
        for (let at = 0; at < list.length; at++)
        {
            const stage = first + list[at].index;
            const texture = model.textures.get(stage);
            const states = model.stageStates(stage);
            let fact = texture ? DIMENSION_CODE[textureDimensionOf(texture)]
                | (compared(texture) ? COMPARED : 0) | onesOf(texture) << ONES_SHIFT : 0;
            fact |= biases(states.get(D3DTSS.MIPMAPLODBIAS) ?? 0) ? BIASED : 0;
            let bordered = false;
            for (let axis = 0; axis < ADDRESS_STATES.length; axis++)
            {
                const mode = states.get(ADDRESS_STATES[axis]);
                fact |= (mode === D3DTADDRESS.MIRRORONCE ? 1 : mode === D3DTADDRESS.BORDER ? 2 : 0)
                    << AXES_SHIFT + axis * 2;
                bordered ||= mode === D3DTADDRESS.BORDER;
            }
            seen[count++] = fact;
            seen[count++] = bordered ? states.get(D3DTSS.BORDERCOLOR) ?? 0 : 0;
        }
    };
    /**
     * By pixel shader, the samplings its draws have had, each with the facts it was made by.
     * @type {WeakMap<object, { vertex: object | null, seen: Int32Array, sampling: Sampling }[]>}
     */
    const kept = new WeakMap();

    /**
     * `samplingMade`'s answer, made once for the draws of a kind. How far a sampler biases is no
     * part of it, only that it does: the draw fills the amount in (`variantsKey`).
     *
     * @param {SampledState} model @param {Shaders} program @returns {Sampling}
     */
    const samplingOf = (model, program)=>{
        const { pixel, vertex } = program;
        if (!pixel)
        {
            return samplingMade(model, program);
        }
        count = 0;
        note(model, pixel, 0);
        note(model, vertex, D3DVERTEXTEXTURESAMPLER0);
        if (pixel.version.major < 2 && pixel.version.minor < 4)
        {
            let projected = 0;
            for (let stage = 0; stage < LEGACY_STAGES; stage++)
            {
                projected |= ((model.stageStates(stage).get(D3DTSS.TEXTURETRANSFORMFLAGS) ?? 0)
                    & TRANSFORM_PROJECTED) === 0 ? 0 : 1 << stage;
            }
            seen[count++] = projected;
        }
        let list = kept.get(pixel);
        if (list === undefined)
        {
            list = [];
            kept.set(pixel, list);
        }
        for (let at = 0; at < list.length; at++)
        {
            const one = list[at];
            if (one.vertex !== vertex)
            {
                continue;
            }
            let same = 0;
            while (same < count && one.seen[same] === seen[same])
            {
                same++;
            }
            if (same === count)
            {
                return one.sampling;
            }
        }
        const sampling = samplingMade(model, program);
        if (list.length === KEPT)
        {
            list.shift();
        }
        list.push({ vertex, seen: seen.slice(0, count), sampling });
        return sampling;
    };

    return { samplingOf, samplingMade };
}
