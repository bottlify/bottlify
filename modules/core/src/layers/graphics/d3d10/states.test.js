/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The device's store of state objects finds one by its normalised
 * description: descriptions the same are one object, different ones two -
 * as the JSON string of the description keyed it before.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STATE_KIND, createStateStore } from './states.js';
import {
    D3D10_BLEND, D3D10_BLEND_OP, D3D10_COMPARISON, D3D10_FILTER, D3D10_TEXTURE_ADDRESS, S_OK,
} from './constants.js';

const store = ()=>createStateStore({ retainDevice(){}, releaseDevice(){}, device: ()=>null });

/** @param {ReturnType<typeof store>} states @param {string} kind @param {any} desc */
const create = (states, kind, desc)=>{
    /** @type {{ state?: any }} */
    const out = {};
    assert.equal(states.create(kind, desc, out), S_OK);
    return out.state;
};

/** @param {Partial<Record<string, any>>} change */
const sampler = change=>({
    Filter: D3D10_FILTER.MIN_MAG_MIP_LINEAR, AddressU: D3D10_TEXTURE_ADDRESS.BORDER,
    AddressV: D3D10_TEXTURE_ADDRESS.BORDER, AddressW: D3D10_TEXTURE_ADDRESS.BORDER,
    MipLODBias: 0, MaxAnisotropy: 1, ComparisonFunc: D3D10_COMPARISON.NEVER,
    BorderColor: [0, 0, 0, 1], MinLOD: 0, MaxLOD: 3.4e38, ...change,
});

const blending = Object.freeze({
    BlendEnable: true, SrcBlend: D3D10_BLEND.SRC_ALPHA, DestBlend: D3D10_BLEND.INV_SRC_ALPHA,
    BlendOp: D3D10_BLEND_OP.ADD, SrcBlendAlpha: D3D10_BLEND.ONE, DestBlendAlpha: D3D10_BLEND.ZERO,
    BlendOpAlpha: D3D10_BLEND_OP.ADD, RenderTargetWriteMask: 0xf,
});

test('two sampler descriptions the same are one state; a field apart makes two', ()=>{
    const states = store();
    const first = create(states, STATE_KIND.SAMPLER, sampler({}));
    // -0 and 0 are one bias, as their JSON was; a field the normaliser ignores
    // (the anisotropy of a filter that is not anisotropic) does not part them.
    assert.equal(create(states, STATE_KIND.SAMPLER, sampler({ MipLODBias: -0, MaxAnisotropy: 8 })),
        first);
    assert.equal(states.size(), 1);
    const other = create(states, STATE_KIND.SAMPLER, sampler({ BorderColor: [0, 0, 1, 1] }));
    assert.notEqual(other, first);
    assert.notEqual(create(states, STATE_KIND.SAMPLER, sampler({ MaxLOD: 3 })), first);
    assert.notEqual(create(states, STATE_KIND.RASTERIZER, { FillMode: 3, CullMode: 3 }), first);
    assert.equal(states.size(), 4);
});

test('one blend state whichever description made it, independent only where targets differ', ()=>{
    const states = store();
    const desc1 = { AlphaToCoverageEnable: false, IndependentBlendEnable: false,
        RenderTarget: [blending] };
    const shared = create(states, STATE_KIND.BLEND1, desc1);
    // The same blending on every target, asked independently, is the same state.
    assert.equal(create(states, STATE_KIND.BLEND1, { ...desc1, IndependentBlendEnable: true,
        RenderTarget: Array(8).fill(blending) }), shared);
    // Direct3D 10.0's description of it too.
    const desc = { AlphaToCoverageEnable: false, BlendEnable: Array(8).fill(true),
        SrcBlend: blending.SrcBlend, DestBlend: blending.DestBlend, BlendOp: blending.BlendOp,
        SrcBlendAlpha: blending.SrcBlendAlpha, DestBlendAlpha: blending.DestBlendAlpha,
        BlendOpAlpha: blending.BlendOpAlpha, RenderTargetWriteMask: Array(8).fill(0xf) };
    assert.equal(create(states, STATE_KIND.BLEND, desc), shared);
    assert.equal(states.size(), 1);

    const apart = create(states, STATE_KIND.BLEND, { ...desc,
        BlendEnable: [true, false, true, true, true, true, true, true] });
    assert.notEqual(apart, shared);
    /** @type {{ desc?: any }} */
    const read = {};
    apart.GetDesc1(read);
    assert.equal(read.desc.IndependentBlendEnable, true);
    shared.GetDesc1(read);
    assert.equal(read.desc.IndependentBlendEnable, false);
});

test('a state let go leaves the store, and the same description then makes a new one', ()=>{
    const states = store();
    const first = create(states, STATE_KIND.SAMPLER, sampler({}));
    first.release();
    assert.equal(states.size(), 0);
    assert.notEqual(create(states, STATE_KIND.SAMPLER, sampler({})), first);
});
