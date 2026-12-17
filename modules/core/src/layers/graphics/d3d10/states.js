/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The four immutable state objects: blend, depth stencil, rasterizer, sampler.
 *
 * This is where Direct3D 10 differs most from everything before it. There are
 * no individually settable render states any more; a program describes a whole
 * stage once, gets an object back, and binds that object as a unit. Three
 * consequences, all of them observable and all of them easy to get wrong:
 *
 * - **A description is normalised, not stored.** Fields the description does
 *   not actually use are replaced by the API's own defaults before the object
 *   exists, so `GetDesc` hands back something that differs from what was
 *   passed. Blend factors with blending disabled read back as one-and-zero-add;
 *   a depth-stencil description with the depth test off reads back with the
 *   *default* write mask and function rather than the ones supplied; a sampler
 *   that is not anisotropic reports a maximum anisotropy of zero, one that is
 *   not a comparison sampler reports a comparison function of never, and one
 *   whose addressing never reaches the border reports a border colour of black.
 *   A layer that stores what it was handed reports all four of those wrongly.
 * - **Two identical descriptions are one object.** Creation returns the same
 *   pointer with an added reference, which is what makes the objects safe to
 *   treat as values. Because the description is normalised first, two
 *   descriptions that differ only in fields normalisation erases are identical
 *   for this purpose -- which is the only sensible reading, and is what the
 *   cache key being the normalised form encodes.
 * - **Creating one takes a reference on the device**, and `GetDevice` takes
 *   another. Binding one takes none at all; that rule lives in `device.js`
 *   because it is the whole pipeline's, not just these objects'.
 */

import { ValueMap, sameValue } from '../../../system/value-key.js';
import { createPrivateData } from './com.js';
import {
    D3D10_BLEND, D3D10_BLEND_OP, D3D10_COLOR_WRITE_ENABLE, D3D10_COMPARISON, D3D10_CULL_MODE,
    D3D10_DEFAULTS, D3D10_DEPTH_WRITE_MASK, D3D10_FILL_MODE, D3D10_FILTER,
    D3D10_FILTER_ANISOTROPIC_BIT, D3D10_FILTER_COMPARISON_BIT, D3D10_LIMITS, D3D10_STENCIL_OP,
    D3D10_TEXTURE_ADDRESS, E_INVALIDARG, S_OK,
} from './constants.js';

export const STATE_KIND = Object.freeze({
    BLEND: 'blend',
    // Direct3D 10.1's blend description, one set of factors per target.
    BLEND1: 'blend1',
    DEPTH_STENCIL: 'depthstencil',
    RASTERIZER: 'rasterizer',
    SAMPLER: 'sampler',
});

/** @param {Record<string, number>} table @param {number} value */
function isMember(table, value){
    return Object.values(table).includes(value);
}

/** @param {number} value @param {number} bits */
function bitsOf(value, bits){
    return (value & bits) === bits;
}

/**
 * @param {any} desc
 * @returns {any | null} the description as the object will report it
 */
function normaliseBlendDesc(desc){
    if (!desc)
    {
        return null;
    }
    const count = D3D10_LIMITS.SIMULTANEOUS_RENDER_TARGETS;
    const blendEnable = [];
    const writeMask = [];
    for (let index = 0; index < count; index++)
    {
        blendEnable.push(!!(desc.BlendEnable ?? [])[index]);
        const mask = (desc.RenderTargetWriteMask ?? [])[index] ?? 0;
        if ((mask & ~D3D10_COLOR_WRITE_ENABLE.ALL) !== 0)
        {
            return null;
        }
        writeMask.push(mask);
    }

    // With blending off on every target the factors are not consulted at all,
    // so they are replaced by the API's own defaults rather than validated --
    // which is why a description of nothing but zeros is accepted here and
    // reads back as one, zero and add.
    const blending = blendEnable.some(enabled=>enabled);
    /** @type {number[]} */
    const factors = blending
        ? [desc.SrcBlend, desc.DestBlend, desc.SrcBlendAlpha, desc.DestBlendAlpha]
        : [D3D10_BLEND.ONE, D3D10_BLEND.ZERO, D3D10_BLEND.ONE, D3D10_BLEND.ZERO];
    /** @type {number[]} */
    const operations = blending
        ? [desc.BlendOp, desc.BlendOpAlpha]
        : [D3D10_BLEND_OP.ADD, D3D10_BLEND_OP.ADD];

    if (factors.some(factor=>!isMember(D3D10_BLEND, factor))
        || operations.some(operation=>!isMember(D3D10_BLEND_OP, operation)))
    {
        return null;
    }

    return Object.freeze({
        AlphaToCoverageEnable: !!desc.AlphaToCoverageEnable,
        BlendEnable: Object.freeze(blendEnable),
        SrcBlend: factors[0],
        DestBlend: factors[1],
        BlendOp: operations[0],
        SrcBlendAlpha: factors[2],
        DestBlendAlpha: factors[3],
        BlendOpAlpha: operations[1],
        RenderTargetWriteMask: Object.freeze(writeMask),
    });
}

/**
 * One target of D3D10_BLEND_DESC1, normalised as a whole description is: a
 * target that does not blend reports the default factors.
 *
 * @param {any} target
 * @returns {any | null}
 */
function normaliseTargetBlend(target){
    const mask = target?.RenderTargetWriteMask ?? 0;
    if ((mask & ~D3D10_COLOR_WRITE_ENABLE.ALL) !== 0)
    {
        return null;
    }
    const enabled = !!target?.BlendEnable;
    const factors = enabled
        ? [target.SrcBlend, target.DestBlend, target.SrcBlendAlpha, target.DestBlendAlpha]
        : [D3D10_BLEND.ONE, D3D10_BLEND.ZERO, D3D10_BLEND.ONE, D3D10_BLEND.ZERO];
    const operations = enabled
        ? [target.BlendOp, target.BlendOpAlpha]
        : [D3D10_BLEND_OP.ADD, D3D10_BLEND_OP.ADD];
    if (factors.some(factor=>!isMember(D3D10_BLEND, factor))
        || operations.some(operation=>!isMember(D3D10_BLEND_OP, operation)))
    {
        return null;
    }
    return Object.freeze({
        BlendEnable: enabled,
        SrcBlend: factors[0],
        DestBlend: factors[1],
        BlendOp: operations[0],
        SrcBlendAlpha: factors[2],
        DestBlendAlpha: factors[3],
        BlendOpAlpha: operations[1],
        RenderTargetWriteMask: mask,
    });
}

/**
 * D3D10_BLEND_DESC1: without independent blending every target is the
 * first, whatever the rest of the array holds.
 *
 * @param {any} desc
 * @returns {any | null}
 */
function normaliseBlendDesc1(desc){
    if (!desc)
    {
        return null;
    }
    const targets = [];
    for (let index = 0; index < D3D10_LIMITS.SIMULTANEOUS_RENDER_TARGETS; index++)
    {
        const target = normaliseTargetBlend(
            (desc.RenderTarget ?? [])[desc.IndependentBlendEnable ? index : 0]);
        if (!target)
        {
            return null;
        }
        targets.push(target);
    }
    return Object.freeze({
        AlphaToCoverageEnable: !!desc.AlphaToCoverageEnable,
        IndependentBlendEnable: !!desc.IndependentBlendEnable,
        RenderTarget: Object.freeze(targets),
    });
}

/**
 * The Direct3D 10.0 description of a 10.1 one: each target's enable and
 * write mask, and the first target's factors, which are the only ones the
 * older description has room for.
 *
 * @param {any} desc1
 */
function blendDescOf(desc1){
    const [first] = desc1.RenderTarget;
    return Object.freeze({
        AlphaToCoverageEnable: desc1.AlphaToCoverageEnable,
        BlendEnable: Object.freeze(desc1.RenderTarget.map((/** @type {any} */ target)=>
            target.BlendEnable)),
        SrcBlend: first.SrcBlend,
        DestBlend: first.DestBlend,
        BlendOp: first.BlendOp,
        SrcBlendAlpha: first.SrcBlendAlpha,
        DestBlendAlpha: first.DestBlendAlpha,
        BlendOpAlpha: first.BlendOpAlpha,
        RenderTargetWriteMask: Object.freeze(desc1.RenderTarget.map((/** @type {any} */ target)=>
            target.RenderTargetWriteMask)),
    });
}

/**
 * The Direct3D 10.1 description of a 10.0 one: its factors on every target
 * that blends, independent when the targets differ.
 *
 * @param {any} desc
 */
function blendDesc1Of(desc){
    const targets = desc.BlendEnable.map((/** @type {boolean} */ enabled,
        /** @type {number} */ index)=>normaliseTargetBlend({
        ...desc, BlendEnable: enabled, RenderTargetWriteMask: desc.RenderTargetWriteMask[index],
    }));
    return Object.freeze({
        AlphaToCoverageEnable: desc.AlphaToCoverageEnable,
        IndependentBlendEnable: targets.some((/** @type {any} */ target)=>
            !sameValue(target, targets[0])),
        RenderTarget: Object.freeze(targets),
    });
}

/** The face description a disabled stencil test reports, whatever was asked. */
const DEFAULT_STENCIL_FACE = Object.freeze({
    StencilFailOp: D3D10_STENCIL_OP.KEEP,
    StencilDepthFailOp: D3D10_STENCIL_OP.KEEP,
    StencilPassOp: D3D10_STENCIL_OP.KEEP,
    StencilFunc: D3D10_COMPARISON.ALWAYS,
});

/**
 * @param {any} face
 * @returns {any | null}
 */
function normaliseStencilFace(face){
    if (!face)
    {
        return null;
    }
    for (const name of ['StencilFailOp', 'StencilDepthFailOp', 'StencilPassOp'])
    {
        if (!isMember(D3D10_STENCIL_OP, face[name]))
        {
            return null;
        }
    }
    if (!isMember(D3D10_COMPARISON, face.StencilFunc))
    {
        return null;
    }
    return Object.freeze({
        StencilFailOp: face.StencilFailOp,
        StencilDepthFailOp: face.StencilDepthFailOp,
        StencilPassOp: face.StencilPassOp,
        StencilFunc: face.StencilFunc,
    });
}

/**
 * @param {any} desc
 * @returns {any | null}
 */
function normaliseDepthStencilDesc(desc){
    if (!desc)
    {
        return null;
    }
    const depthEnable = !!desc.DepthEnable;
    const stencilEnable = !!desc.StencilEnable;

    const depth = depthEnable
        ? { DepthWriteMask: desc.DepthWriteMask, DepthFunc: desc.DepthFunc }
        : { DepthWriteMask: D3D10_DEPTH_WRITE_MASK.ALL, DepthFunc: D3D10_COMPARISON.LESS };
    if (!isMember(D3D10_DEPTH_WRITE_MASK, depth.DepthWriteMask)
        || !isMember(D3D10_COMPARISON, depth.DepthFunc))
    {
        return null;
    }

    if (!stencilEnable)
    {
        return Object.freeze({
            DepthEnable: depthEnable,
            ...depth,
            StencilEnable: false,
            StencilReadMask: D3D10_DEFAULTS.STENCIL_READ_MASK,
            StencilWriteMask: D3D10_DEFAULTS.STENCIL_WRITE_MASK,
            FrontFace: DEFAULT_STENCIL_FACE,
            BackFace: DEFAULT_STENCIL_FACE,
        });
    }

    const front = normaliseStencilFace(desc.FrontFace);
    const back = normaliseStencilFace(desc.BackFace);
    if (!front || !back)
    {
        return null;
    }
    // The masks are single bytes in the structure the guest wrote; anything
    // wider means the caller filled a DWORD it thought was one.
    if ((desc.StencilReadMask & ~0xff) !== 0 || (desc.StencilWriteMask & ~0xff) !== 0)
    {
        return null;
    }
    return Object.freeze({
        DepthEnable: depthEnable,
        ...depth,
        StencilEnable: true,
        StencilReadMask: desc.StencilReadMask,
        StencilWriteMask: desc.StencilWriteMask,
        FrontFace: front,
        BackFace: back,
    });
}

/**
 * @param {any} desc
 * @returns {any | null}
 */
function normaliseRasterizerDesc(desc){
    if (!desc)
    {
        return null;
    }
    if (!isMember(D3D10_FILL_MODE, desc.FillMode) || !isMember(D3D10_CULL_MODE, desc.CullMode))
    {
        return null;
    }
    return Object.freeze({
        FillMode: desc.FillMode,
        CullMode: desc.CullMode,
        FrontCounterClockwise: !!desc.FrontCounterClockwise,
        DepthBias: desc.DepthBias | 0,
        DepthBiasClamp: desc.DepthBiasClamp ?? 0,
        SlopeScaledDepthBias: desc.SlopeScaledDepthBias ?? 0,
        DepthClipEnable: !!desc.DepthClipEnable,
        ScissorEnable: !!desc.ScissorEnable,
        MultisampleEnable: !!desc.MultisampleEnable,
        AntialiasedLineEnable: !!desc.AntialiasedLineEnable,
    });
}

/**
 * @param {any} desc
 * @returns {any | null}
 */
function normaliseSamplerDesc(desc){
    if (!desc || !isMember(D3D10_FILTER, desc.Filter))
    {
        return null;
    }
    const addresses = [desc.AddressU, desc.AddressV, desc.AddressW];
    if (addresses.some(mode=>!isMember(D3D10_TEXTURE_ADDRESS, mode)))
    {
        return null;
    }

    const anisotropic = bitsOf(desc.Filter, D3D10_FILTER_ANISOTROPIC_BIT);
    const comparison = bitsOf(desc.Filter, D3D10_FILTER_COMPARISON_BIT);
    const bordered = addresses.includes(D3D10_TEXTURE_ADDRESS.BORDER);
    if (comparison && !isMember(D3D10_COMPARISON, desc.ComparisonFunc))
    {
        return null;
    }
    const borderColor = bordered
        ? [0, 1, 2, 3].map(index=>(desc.BorderColor ?? [])[index] ?? 0)
        : [0, 0, 0, 0];

    return Object.freeze({
        Filter: desc.Filter,
        AddressU: desc.AddressU,
        AddressV: desc.AddressV,
        AddressW: desc.AddressW,
        MipLODBias: desc.MipLODBias ?? 0,
        MaxAnisotropy: anisotropic ? (desc.MaxAnisotropy ?? 0) : 0,
        ComparisonFunc: comparison ? desc.ComparisonFunc : D3D10_COMPARISON.NEVER,
        BorderColor: Object.freeze(borderColor),
        MinLOD: desc.MinLOD ?? 0,
        MaxLOD: desc.MaxLOD ?? 0,
    });
}

/** @type {Readonly<Record<string, (desc: any) => any | null>>} */
const NORMALISERS = Object.freeze({
    [STATE_KIND.BLEND]: normaliseBlendDesc,
    [STATE_KIND.BLEND1]: normaliseBlendDesc1,
    [STATE_KIND.DEPTH_STENCIL]: normaliseDepthStencilDesc,
    [STATE_KIND.RASTERIZER]: normaliseRasterizerDesc,
    [STATE_KIND.SAMPLER]: normaliseSamplerDesc,
});

/**
 * What a state is found by in the device's store: its kind and normalised
 * description, compared by content (`ValueMap`).
 *
 * @param {string} kind
 * @param {any} normalised
 * @returns {any}
 */
function cacheKey(kind, normalised){
    if (kind === STATE_KIND.BLEND || kind === STATE_KIND.BLEND1)
    {
        // One blend state, whichever description made it: Direct3D 10's and
        // 10.1's of the same blending, as Direct3D 11 asks for it through
        // the same device, are one object (test_create_blend_state), and
        // independent blending is whether the targets differ.
        const desc1 = kind === STATE_KIND.BLEND ? blendDesc1Of(normalised) : normalised;
        return Object.freeze({ kind: 'blend', desc: Object.freeze({ ...desc1,
            IndependentBlendEnable: desc1.RenderTarget.some((/** @type {any} */ target)=>
                !sameValue(target, desc1.RenderTarget[0])) }) });
    }
    return Object.freeze({ kind, desc: normalised });
}

/**
 * @typedef {Object} StateStoreOptions
 * @property {() => void} retainDevice   Called when a state object first exists.
 * @property {() => void} releaseDevice  Called when its last reference goes.
 * @property {() => any} device          The object `GetDevice` answers with.
 */

/**
 * The device's store of state objects: one per distinct normalised
 * description, for as long as anybody holds a reference to it.
 *
 * @param {StateStoreOptions} options
 */
export function createStateStore(options){
    /** By kind and description, as the string of both was before (`ValueMap`). @type {ValueMap<any>} */
    const live = new ValueMap();

    /**
     * @param {string} kind
     * @param {any} desc
     * @param {{ state?: any }} out
     * @returns {number} S_OK or E_INVALIDARG
     */
    const create = (kind, desc, out)=>{
        const normalised = NORMALISERS[kind](desc);
        if (!normalised)
        {
            return E_INVALIDARG;
        }
        const key = cacheKey(kind, normalised);
        const existing = live.get(key);
        if (existing)
        {
            existing.addRef();
            out.state = existing;
            return S_OK;
        }

        let count = 1;
        options.retainDevice();
        const privateData = createPrivateData();
        const forget = ()=>{
            if (count === 0 && !(state.bound > 0) && live.get(key) === state)
            {
                live.delete(key);
                privateData.clear();
            }
        };
        /** @type {any} */
        const state = {
            kind,
            ...privateData,
            get refCount(){
                return count;
            },
            addRef(){
                // Handed out again by a getter while bound with no count of
                // its own (Direct3D 11's context keeps it alive).
                if (count === 0)
                {
                    options.retainDevice();
                }
                count++;
                return count;
            },
            release(){
                if (count === 0)
                {
                    return 0;
                }
                count--;
                if (count === 0)
                {
                    options.releaseDevice();
                    forget();
                }
                return count;
            },
            /** Its last binding let go: with no count either, it is gone. */
            unbound: forget,
            /** @returns {boolean} gone at no count, unless a context still keeps it bound */
            get destroyed(){
                return count === 0 && !(state.bound > 0);
            },
            /** Whether a pointer to it may still be called: while it is bound. */
            reachable(){
                return state.bound > 0;
            },

            /** @param {{ desc?: any }} target */
            GetDesc(target){
                target.desc = kind === STATE_KIND.BLEND1 ? blendDescOf(normalised) : normalised;
                return S_OK;
            },

            /**
             * A blend state's description in Direct3D 10.1's form, whichever
             * form it was made from.
             *
             * @param {{ desc?: any }} target
             */
            GetDesc1(target){
                target.desc = kind === STATE_KIND.BLEND ? blendDesc1Of(normalised) : normalised;
                return S_OK;
            },

            /** @param {{ device?: any }} target */
            GetDevice(target){
                options.retainDevice();
                target.device = options.device();
                return S_OK;
            },
        };
        live.set(key, state);
        out.state = state;
        return S_OK;
    };

    return {
        create,
        /** @returns {number} how many distinct state objects are alive */
        size(){
            return live.size;
        },
    };
}
