/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the pipelines in Rust: states, input layouts, targets and passes made at random from
 * a seed, over shaders of the shaders' gate, described by `d3d10/pipeline-description.js` and by
 * the core, and held equal: both modules, every field of the pipeline, what is drawn otherwise
 * than asked and why one is refused.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    D3D10_APPEND_ALIGNED_ELEMENT, D3D10_BLEND, D3D10_BLEND_OP, DXGI_FORMAT,
} from '../d3d10/constants.js';
import { SHADER_KIND, parseDxbc } from '../d3d10/dxbc.js';
import { PULLED_VERTEX_FORMAT, VERTEX_FORMAT } from '../d3d10/gpuformats.js';
import { describePipeline } from '../d3d10/pipeline-description.js';
import { colouredPixelShader, colouredVertexShader } from '../d3d10/shader-fixtures.js';
import * as reference from '../d3d10/wgsl.js';
import { diceOf, randomShader } from './random-shaders.fixture.js';
import { rustShaders as rust } from './rust-shaders.fixture.js';
import { same } from './same.fixture.js';

/** @typedef {import('./random-shaders.fixture.js').Dice} Dice */
/** @typedef {import('../d3d10/pipeline-description.js').PipelineAsked} Asked */
/** @typedef {Parameters<typeof reference.translateShader>[0]} Container */

const ROUNDS = 1500;
const FETCHED = [...Object.keys(VERTEX_FORMAT), ...Object.keys(PULLED_VERTEX_FORMAT)].map(Number);
const TARGETS = ['rgba8unorm', 'rgba8unorm', 'bgra8unorm', 'rgba16float', 'r32float', 'rgba32float',
    'r32uint', 'rgba8sint', 'rg11b10ufloat'];
const DEPTHS = [null, 'depth16unorm', 'depth24plus', 'depth24plus-stencil8', 'depth32float',
    'depth32float-stencil8'];
const TOPOLOGIES = ['point-list', 'line-list', 'line-strip', 'triangle-list', 'triangle-strip'];
const FACTORS = Object.values(D3D10_BLEND);
const OPERATIONS = Object.values(D3D10_BLEND_OP);

/** An input layout that feeds most of what a shader reads, out of order and with more beside.
 * @param {Dice} dice @param {Container} vs */
function layoutOf({ roll, once, pick }, vs){
    const names = vs.inputs.filter(({ systemValue })=>systemValue === 0 && !once(12))
        .map(({ name, index })=>({ SemanticName: once(3) ? name.toLowerCase() : name,
            SemanticIndex: index }));
    if (once(3))
    {
        names.splice(roll(names.length + 1), 0, { SemanticName: 'UNREAD', SemanticIndex: 0 });
    }
    // Most layouts are the kind WebGPU fetches; some step a stream as it does not.
    const odd = once(3);
    return { elements: names.map(name=>({ ...name, InputSlot: roll(3),
        Format: once(60) ? DXGI_FORMAT.BC1_UNORM : odd ? pick(FETCHED) : pick([2, 6, 16, 28, 41]),
        AlignedByteOffset: once(3) ? 4 * roll(5) + (odd ? roll(4) : 0)
            : D3D10_APPEND_ALIGNED_ELEMENT,
        InputSlotClass: once(5) ? 1 : 0, InstanceDataStepRate: odd ? roll(3) : roll(2) })) };
}

/** @param {Dice} dice @returns {Omit<Asked, 'vs' | 'ps' | 'inputLayout'>} */
function stateOf({ roll, once, pick }){
    const targetFormats = Array.from({ length: roll(4) }, ()=>(once(5) ? null : pick(TARGETS)));
    const face = ()=>({ StencilFunc: 1 + roll(8), StencilFailOp: 1 + roll(8),
        StencilDepthFailOp: 1 + roll(8), StencilPassOp: 1 + roll(8) });
    const factors = once(3) ? FACTORS : FACTORS.filter(factor=>factor < 16);
    const pass = ()=>(once(4) ? `${roll(3)}/3` : '');
    return {
        fetches: true, strides: [0, 1, 2].slice(0, 1 + roll(3)).map(()=>4 * roll(12)
            + (once(5) ? 1 + roll(3) : 0)),
        indirect: once(5), topology: pick(TOPOLOGIES),
        indexFormat: pick([null, 'uint16', 'uint32']),
        targetFormats, targetWriteMasks: targetFormats.map(()=>pick([15, 15, 7, 1])),
        depthFormat: pick(DEPTHS), depthReadOnly: once(3) ? roll(4) : 0,
        sampleMask: once(3) ? -1 : roll(16), sampleCount: pick([1, 1, 4]), layerPass: pass(),
        viewportPass: pass(), earlyDepth: once(6) ? pick(['<', '>=:ms']) : '',
        rasterizer: { FillMode: once(6) ? 2 : 3, CullMode: 1 + roll(3),
            FrontCounterClockwise: once(2), DepthBias: pick([0, 0, 16, -100000]),
            DepthBiasClamp: pick([0, 0.5, -0.25]), SlopeScaledDepthBias: pick([0, 1.5]),
            DepthClipEnable: !once(3), ScissorEnable: false },
        depthStencil: { DepthEnable: !once(3), DepthWriteMask: roll(2), DepthFunc: 1 + roll(8),
            StencilEnable: once(2), StencilReadMask: roll(256), StencilWriteMask: roll(256),
            FrontFace: face(), BackFace: face() },
        blend: { alphaToCoverage: once(4), targets: Array.from({ length: 8 }, ()=>({
            BlendEnable: once(2), SrcBlend: pick(factors), DestBlend: pick(factors),
            BlendOp: pick(OPERATIONS), SrcBlendAlpha: pick(factors),
            DestBlendAlpha: pick(factors), BlendOpAlpha: pick(OPERATIONS),
            RenderTargetWriteMask: roll(16) })) },
        device: { dualSource: once(2), clips: once(2), float32Blending: once(2),
            unclips: once(2), numbers: once(2) },
    };
}

const PAIR = /** @type {Container[]} */ ([colouredVertexShader(), colouredPixelShader()]
    .map(bytes=>parseDxbc(bytes)));
/** What came of the rounds, for the gate to know what it compared. */
const came = { made: 0, pulled: 0, blended: 0, stencil: 0, biased: 0, said: 0,
    refused: /** @type {Set<string>} */ (new Set()) };

test('a pipeline is described alike, whatever its states, its streams and its targets', ()=>{
    for (let seed = 1; seed <= ROUNDS; seed++)
    {
        const dice = diceOf(seed);
        // A pair a compiler made, and, once in four, one of random shaders.
        const [vs, ps] = dice.once(4) ? [randomShader(dice, SHADER_KIND.VERTEX).parsed,
            randomShader(dice, SHADER_KIND.PIXEL).parsed] : PAIR;
        const state = { ...stateOf(dice), inputLayout: layoutOf(dice, vs) };
        const depthAlone = dice.once(10);
        const none = reference.NO_PIXEL_SHADER;
        const own = { ...state, vs: reference.translateShader(vs),
            ps: depthAlone ? none : reference.translateShader(ps) };
        const made = describePipeline(own, linking=>reference.linkProgram(own.vs, own.ps, linking));
        same(`seed ${seed}`, made, rust.describePipeline?.({ ...state, vs: rust.translateShader(vs),
            ps: depthAlone ? none : rust.translateShader(ps) }));
        came.said += made.said.length;
        if (made.refused !== null)
        {
            came.refused.add(made.refused.replace(/\d+|:.*/g, ''));
            continue;
        }
        came.made++;
        came.pulled += Number(made.vertex.includes('vsPullAt0'));
        came.blended += Number(made.targets.some(target=>target?.blend));
        came.stencil += Number(!!made.depthStencil?.stencilFront);
        came.biased += Number(made.fragment.includes('biasedDepth'));
    }
});

test('the rounds met every way a pipeline goes, and most of them made one', ()=>{
    assert.ok(came.made > ROUNDS / 3, `${came.made} of ${ROUNDS} made`);
    for (const way of /** @type {const} */ (['pulled', 'blended', 'stencil', 'biased', 'said']))
    {
        assert.ok(came[way] > ROUNDS / 50, `${way}: ${came[way]}`);
    }
    for (const why of [/cannot be translated/, /has no vertex spelling/, /has no element for/,
        /without dual-source-blending/])
    {
        assert.ok([...came.refused].some(one=>why.test(one)), `none refused as ${why}`);
    }
});
