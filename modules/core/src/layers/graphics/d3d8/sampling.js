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
import { HashedStates } from './statehash.js';
import { TRANSFORM_PROJECTED } from '../webgpu/internal/stage-words.js';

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
        + (variant.compared ? '/z' : '') + (variant.depthValue ? '/d' : '')
    : '')).join(',');

/** What `addressVariantOf` answers for a stage that addresses as a WebGPU sampler can. */
export const NO_ADDRESS_VARIANT = Object.freeze({});

/** The variant of a sampler a shadow map is bound to (`SamplerVariant.compared`). */
const COMPARED_VARIANT = Object.freeze({ compared: true });

/**
 * The address modes of a sampler that no WebGPU sampler has, by axis (1 u,
 * 2 v, 4 w): mirror-once, and border with the colour it reads. A cube map's
 * faces are not addressed, and a flat texture has no w.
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
    putLodBias(ONE_BIAS, 0, dword);
    return ONE_BIAS[0];
}
const ONE_BIAS = new Float32Array(1);
/** A float and its bits. */
const BIAS = new Float32Array(1);
const BIAS_BITS = new Uint32Array(BIAS.buffer);

/**
 * `lodBiasOf` where a block keeps it. Put there and not answered: a fraction answered is an
 * object made, sixteen a draw's constants.
 *
 * @param {Float32Array} into @param {number} at @param {number} dword
 */
export function putLodBias(into, at, dword){
    BIAS_BITS[0] = dword;
    const bias = BIAS[0];
    // No number and an infinity are the two whose difference with themselves is none.
    into[at] = bias - bias === 0
        ? Math.min(LOD_BIAS_LIMIT, Math.max(-LOD_BIAS_LIMIT, bias)) + 0 : 0;
}

/** The code of each dimension in a draw's facts, 0 for no texture. @type {Record<string, number>} */
const DIMENSION_CODE = Object.freeze({ '2d': 1, cube: 2, '3d': 3 });
const COMPARED = 4;
const BIASED = 8;
/** Where a sampler's channels read as one begin in its fact, and its axes' address modes. */
const ONES_SHIFT = 4;
const AXES_SHIFT = 8;
const DEPTH_READ = 1 << 14;
/** Samplings kept a pixel shader: a program goes back and forth between a few. */
const KEPT = 16;

/** Whether a D3DSAMP_MIPMAPLODBIAS is one (`lodBiasOf`), by its bits. @param {number} dword */
const biases = dword=>(dword & 0x7fffffff) !== 0 && (dword & 0x7f800000) !== 0x7f800000;

/**
 * What a stage's states say of its reads, worked out once for as long as they stand: the map it
 * was read of, and its count of changes then. One a stage, written over by the next.
 */
class StageFacts {
    /** @type {HashedStates | null} */
    states = null;
    changes = 0;
    /** The part of a sampler's fact its states make (`BIASED`, the axes' modes). */
    fact = 0;
    /** The colour of its border, 0 where no axis reads one. */
    border = 0;
    /** Whether D3DTTFF_PROJECTED is on. */
    projected = 0;

    /** @param {Map<number, number>} states */
    read(states){
        this.fact = biases(states.get(D3DTSS.MIPMAPLODBIAS) ?? 0) ? BIASED : 0;
        let bordered = false;
        for (let axis = 0; axis < ADDRESS_STATES.length; axis++)
        {
            const mode = states.get(ADDRESS_STATES[axis]);
            this.fact |= (mode === D3DTADDRESS.MIRRORONCE ? 1 : mode === D3DTADDRESS.BORDER ? 2 : 0)
                << AXES_SHIFT + axis * 2;
            bordered ||= mode === D3DTADDRESS.BORDER;
        }
        this.border = bordered ? states.get(D3DTSS.BORDERCOLOR) ?? 0 : 0;
        this.projected = ((states.get(D3DTSS.TEXTURETRANSFORMFLAGS) ?? 0)
            & TRANSFORM_PROJECTED) === 0 ? 0 : 1;
    }
}

/**
 * What a texture is sampled as: the channels its GPU texture lacks, read as one; whether it is a
 * shadow map; whether it is a depth buffer read as it is.
 *
 * @typedef {{ ones: number, compared: boolean, depthRead: boolean }} SampledAs
 */

/**
 * @param {Object} textures
 * @param {(texture: any) => SampledAs} textures.sampledAsOf  of none, nothing
 * @param {boolean} [textures.keeps]  false, the stages' facts are read at every draw: a gate's
 *     second path
 */
export function createSamplings({ sampledAsOf, keeps = true }){
    /**
     * What `samplingOf` answers for a shader of model 2 or later whose
     * textures all sample as they are kept.
     */
    const PLAIN_SAMPLING = Object.freeze({ key: '', pixelKey: '' });

    /**
     * The channels each bound texture samples as one that the GPU's lacks, by
     * sampler number; null for none. A texture of another dimension than the
     * sampler declares is not bound (`samplerBindingsOf`).
     *
     * @param {SampledState} model @param {import('../d3d9/shader.js').ShaderFacts | null} facts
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
            const missing = bound ? sampledAsOf(texture).ones : 0;
            if (missing !== 0)
            {
                ones ??= [];
                ones[index] = missing;
            }
        }
        return ones;
    };

    /**
     * What each sampler asks of its reads that the GPU's cannot do
     * (`SamplerVariant`), by sampler number; null when none asks. A 1.x stage
     * declares no dimension: it is addressed as the texture bound there is.
     *
     * @param {SampledState} model @param {import('../d3d9/shader.js').ShaderFacts | null} facts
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
            const { compared, depthRead: value } = sampledAsOf(texture);
            if (compared && (dimension === null || dimension === '2d'))
            {
                variants ??= [];
                variants[index] = COMPARED_VARIANT;
                continue;
            }
            const addressing = addressVariantOf(variantState,
                crossed ?? dimension ?? bound ?? '2d');
            if (lodBias !== 0 || addressing !== NO_ADDRESS_VARIANT || crossed || value)
            {
                variants ??= [];
                variants[index] = { ...(lodBias === 0 ? {} : { lodBias }), ...addressing,
                    ...(crossed ? { dimension: crossed } : {}),
                    ...(value ? { depthValue: true } : {}) };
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
     * What a shader's reads depend on beyond the shader (`onesAt`, `variantsAt`);
     * for a 1.x pixel shader also the dimension of the texture at each stage and,
     * below 1.4, the component D3DTTFF_PROJECTED divides its coordinates by.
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
    let seen = new Int32Array(0);
    let count = 0;
    /** By stage, a vertex sampler's too. @type {Map<number, StageFacts>} */
    const stages = new Map();
    /** @param {SampledState} model @param {number} stage */
    const factsAt = (model, stage)=>{
        const states = model.stageStates(stage);
        let facts = stages.get(stage);
        if (facts === undefined)
        {
            facts = new StageFacts();
            stages.set(stage, facts);
        }
        // Another map is a device reset, or another device's.
        if (facts.states !== states || facts.changes !== facts.states.changes)
        {
            facts.read(states);
            facts.states = keeps && states instanceof HashedStates ? states : null;
            facts.changes = facts.states?.changes ?? 0;
        }
        return facts;
    };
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
        for (let at = 0; at < list.length; at++)
        {
            const stage = first + list[at].index;
            const texture = model.textures.get(stage);
            const said = factsAt(model, stage);
            let fact = said.fact;
            if (texture)
            {
                const as = sampledAsOf(texture);
                fact |= DIMENSION_CODE[textureDimensionOf(texture)] | (as.compared ? COMPARED : 0)
                    | (as.depthRead ? DEPTH_READ : 0) | as.ones << ONES_SHIFT;
            }
            seen[count++] = fact;
            seen[count++] = said.border;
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
        // Two facts a sampler, and one for the stages.
        const room = (pixel.samplers.length + (vertex?.samplers.length ?? 0)) * 2 + 1;
        if (room > seen.length)
        {
            seen = new Int32Array(room);
        }
        count = 0;
        note(model, pixel, 0);
        note(model, vertex, D3DVERTEXTEXTURESAMPLER0);
        if (pixel.version.major < 2 && pixel.version.minor < 4)
        {
            let projected = 0;
            for (let stage = 0; stage < LEGACY_STAGES; stage++)
            {
                projected |= factsAt(model, stage).projected << stage;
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
        // The next draw writes its facts in a list of its own.
        list.push({ vertex, seen, sampling });
        seen = new Int32Array(0);
        return sampling;
    };

    return { samplingOf, samplingMade };
}

/**
 * What the last shader draw sampled, for the draws after it that sample the same. Its sampling
 * stands (`stands`) while no state (`stateVersionBesideTextures`), no texture bound
 * (`textureVersion`) and neither shader is another; the list of what it bound (`boundBy`) while
 * besides its plan is the same and no texture, whose own part no version tells, has texels
 * waiting or another level of detail. A bound texture keeps its GPU copy.
 */
export class LastSampled {
    /** @param {boolean} keeps  false, nothing stands: a gate's second path */
    constructor(keeps){
        this.keeps = keeps;
        this.state = -1;
        this.textures = -1;
        /** @type {object | null} */
        this.pixel = null;
        /** @type {object | null} */
        this.vertex = null;
        /** @type {Sampling | null} */
        this.sampling = null;
        /** @type {any[] | null} */
        this.list = null;
        /** The list's set, once a draw asked for it (`setOf`). @type {any} */
        this.set = null;
        /** The plan the list is of. @type {any[] | null} */
        this.plan = null;
        /** Whether its views were made with sRGB reads done (`srgbHonoured`). */
        this.srgb = true;
        /** @type {number[]} */
        this.lods = [];
    }

    /**
     * Whether the last draw's sampling is this one's; where it is not, what is asked is what
     * `keepSampling` is of.
     *
     * @param {{ stateVersionBesideTextures?: number, textureVersion?: number }} model
     * @param {Shaders} program
     */
    stands(model, program){
        const { stateVersionBesideTextures: state, textureVersion: textures } = model;
        if (this.sampling !== null && state === this.state && textures === this.textures
            && program.pixel === this.pixel && program.vertex === this.vertex)
        {
            return true;
        }
        this.sampling = null;
        this.list = null;
        this.state = state ?? -1;
        this.textures = textures ?? -1;
        this.pixel = program.pixel;
        this.vertex = program.vertex;
        return false;
    }

    /** @param {Sampling} sampling */
    keepSampling(sampling){
        // A device that says no version is asked at every draw.
        this.sampling = this.keeps && this.state >= 0 && this.textures >= 0 ? sampling : null;
    }

    /**
     * The list the last draw bound where it is this one's too, else null. After `stands`, which
     * lets go of a list of another state.
     *
     * @param {any[]} plan @param {boolean} srgb @param {(texture: any) => number} lodOf
     */
    boundBy(plan, srgb, lodOf){
        const { list } = this;
        if (list === null || plan !== this.plan || srgb !== this.srgb)
        {
            return null;
        }
        for (let index = 0; index < list.length; index++)
        {
            const { record, texture } = list[index];
            if (record !== null
                && (record.dirtyLevels.size > 0 || lodOf(texture) !== this.lods[index]))
            {
                return null;
            }
        }
        return list;
    }

    /**
     * What `make` makes of a list a draw binds, made once while it is the one kept here.
     *
     * @template T @param {readonly any[]} list @param {(list: readonly any[]) => T} make
     * @returns {T}
     */
    setOf(list, make){
        return list === this.list ? this.set ??= make(list) : make(list);
    }

    /**
     * @param {any[]} list @param {any[]} plan @param {boolean} srgb
     * @param {(texture: any) => number} lodOf
     */
    keepList(list, plan, srgb, lodOf){
        if (this.sampling === null)
        {
            return;
        }
        this.list = list;
        this.set = null;
        this.plan = plan;
        this.srgb = srgb;
        for (let index = 0; index < list.length; index++)
        {
            this.lods[index] = lodOf(list[index].texture);
        }
    }
}
