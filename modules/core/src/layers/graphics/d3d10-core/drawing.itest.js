/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of ordinary drawing: programs made at random from a seed - objects of every kind, state
 * set in any order, writes into buffers between draws, clears and draws - played on the device in
 * JavaScript and on the core in Rust, and everything each draw reads on the GPU held equal
 * (`drawn.fixture.js`), with what is said of it.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    D3D11_RESOURCE_MISC, D3D10_APPEND_ALIGNED_ELEMENT, D3D10_BLEND, D3D10_FILTER,
    D3D10_SRV_DIMENSION, DXGI_FORMAT,
} from '../d3d10/constants.js';
import { COMPONENT_TYPE, SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import {
    add, assemble, cb, colouredPixelShader, colouredVertexShader, cut, dclConstantBuffer,
    dclGsInputPrimitive, dclGsOutputTopology, dclInput, dclInputPs, dclInputSiv,
    dclMaxOutputVertexCount, dclOutput, dclOutputSiv, dclResource, dclResourceRaw,
    dclResourceStructured, dclSampler, dclTemps, emit, indexedBy, l, ld, ldRaw, ldStructured, lu,
    mov, o, oDepth, passThroughVertexShader, r, ret, s, sample, sampleCLz, solidPixelShader, t,
    utof, v, vgs,
} from '../d3d10/shader-fixtures.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from '../d3d10/sm4.js';
import { PULLED_VERTEX_FORMAT, VERTEX_FORMAT } from '../d3d10/gpuformats.js';
import { clearsAsSeen, hash } from './drawn.fixture.js';
import { diceOf } from './random-shaders.fixture.js';
import { bits, inJavaScript, inRust, placeOf, record } from './two-sides.fixture.js';

/** @typedef {import('./random-shaders.fixture.js').Dice} Dice */
/** @typedef {import('./two-sides.fixture.js').Side} Side */

const ROUNDS = 300;
const [SAMPLED, TARGET, DEPTH] = [8, 32, 64];
const SIDE = 16;

const POSITION = { name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 };
const COLOUR = { name: 'COLOR', register: 1 };
const OUT = { name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 };

/** An entry of what is streamed out. @param {string | null} SemanticName @param {number} at
 * @param {number} count @param {number} [slot] */
const streamed = (SemanticName, at, count, slot = 0)=>({ Stream: 0, SemanticName, SemanticIndex: 0,
    StartComponent: at, ComponentCount: count, OutputSlot: slot });
/** Geometry shaders, by the primitive each takes: triangles handed on by a constant and a texture,
 * points each made a strip of four, lines; what they stream out, and a vertex shader's vertices.
 * @type {{ code: Uint8Array, out?: import('./two-sides.fixture.js').Streamed }[]} */
const GEOMETRY = [
    { code: assemble({ kind: SHADER_KIND.GEOMETRY, inputs: [POSITION, COLOUR],
        outputs: [POSITION, COLOUR], instructions: [dclConstantBuffer(1, 2),
            dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT),
            dclGsInputPrimitive(3), dclGsOutputTopology(5), dclMaxOutputVertexCount(3),
            dclInputSiv(vgs(3, 0), SYSTEM_VALUE.POSITION), dclInput(vgs(3, 1)),
            dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)), dclTemps(1),
            mov(r(0), lu(0, 0, 0, 0)), ld(r(0), r(0), t(0)),
            ...[0, 1, 2].flatMap(at=>[add(o(0), vgs(at, 0), cb(1, 1)),
                add(o(1), vgs(at, 1), r(0)), emit()]), cut(), ret()] }) },
    { code: assemble({ kind: SHADER_KIND.GEOMETRY, inputs: [POSITION, COLOUR],
        // Its colour is in another register than the triangles' above.
        outputs: [POSITION, { ...COLOUR, register: 2 }], instructions: [dclGsInputPrimitive(1),
            dclGsOutputTopology(5), dclMaxOutputVertexCount(4),
            dclInputSiv(vgs(1, 0), SYSTEM_VALUE.POSITION), dclInput(vgs(1, 1)),
            dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(2)),
            ...[[0, 0], [1, 0], [0, 1], [1, 1]].flatMap(([x, y])=>[
                add(o(0), vgs(0, 0), l(x, y, 0, 0)), mov(o(2), vgs(0, 1)), emit()]),
            cut(), ret()] }),
    out: { entries: [streamed('SV_POSITION', 0, 3), streamed(null, 0, 1),
        streamed('COLOR', 1, 2)], strides: [28], drawn: 0 } },
    { code: assemble({ kind: SHADER_KIND.GEOMETRY, inputs: [POSITION, COLOUR],
        outputs: [POSITION, COLOUR], instructions: [dclGsInputPrimitive(2),
            dclGsOutputTopology(3), dclMaxOutputVertexCount(2),
            dclInputSiv(vgs(2, 0), SYSTEM_VALUE.POSITION), dclInput(vgs(2, 1)),
            dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)),
            ...[1, 0].flatMap(at=>[mov(o(0), vgs(at, 0)), mov(o(1), vgs(at, 1)), emit()]),
            ret()] }) },
    { code: colouredVertexShader(),
        out: { entries: [streamed('COLOR', 0, 4)], strides: [20], drawn: 0 } },
];
/** The same, that nothing is drawn by, into two buffers: of Direct3D 11. */
const GEOMETRY11 = [{ code: GEOMETRY[0].code, out: { drawn: 0xffffffff, strides: null,
    entries: [streamed('SV_POSITION', 0, 4), streamed('COLOR', 0, 4, 1)] } }];
/** D3D10_BIND_STREAM_OUTPUT, and a stream. */
const STREAMED_INTO = 0x10 | 1;

/** Vertex shaders: of buffers' elements, of constants, and of what the GPU counts. */
const VERTEX = [
    passThroughVertexShader(),
    colouredVertexShader(),
    assemble({ kind: SHADER_KIND.VERTEX, inputs: [{ name: 'POSITION', register: 0 }, COLOUR],
        outputs: [POSITION, COLOUR], instructions: [dclConstantBuffer(0, 2),
            dclConstantBuffer(3, 5), dclInput(v(0)), dclInput(v(1)),
            dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)),
            add(o(0), v(0), cb(0, 1)), add(o(1), v(1), cb(3, 4)), ret()] }),
    assemble({ kind: SHADER_KIND.VERTEX, inputs: [
        { name: 'SV_VertexID', systemValue: SYSTEM_VALUE.VERTEX_ID, register: 0,
            componentType: COMPONENT_TYPE.UINT },
        { name: 'SV_InstanceID', systemValue: SYSTEM_VALUE.INSTANCE_ID, register: 1,
            componentType: COMPONENT_TYPE.UINT },
        { name: 'POSITION', register: 2 }], outputs: [POSITION, COLOUR], instructions: [
        dclInputSiv(v(0, 'x'), SYSTEM_VALUE.VERTEX_ID),
        dclInputSiv(v(1, 'x'), SYSTEM_VALUE.INSTANCE_ID), dclInput(v(2)),
        dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)), dclTemps(1),
        utof(r(0), v(0, 'xxxx')), add(o(0), r(0), v(2)), utof(o(1), v(1, 'xxxx')), ret()] }),
    assemble({ kind: SHADER_KIND.VERTEX, inputs: [{ name: 'POSITION', register: 0 }],
        outputs: [POSITION, COLOUR], instructions: [
            dclResource(2, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT), dclInput(v(0)),
            dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)), mov(o(0), v(0)),
            ld(o(1), lu(0, 0, 0, 0), t(2)), ret()] }),
    assemble({ kind: SHADER_KIND.VERTEX, inputs: [{ name: 'POSITION', register: 0 }],
        outputs: [POSITION, COLOUR], instructions: [
            dclResource(1, RESOURCE_DIMENSION.BUFFER, RETURN_TYPE.FLOAT), dclInput(v(0)),
            dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)), mov(o(0), v(0)),
            ld(o(1), lu(2, 2, 2, 2), t(1)), ret()] }),
    // One that sends its primitives to a layer and a viewport.
    assemble({ kind: SHADER_KIND.VERTEX, inputs: [{ name: 'POSITION', register: 0 }],
        outputs: [POSITION, COLOUR, { name: 'SV_RenderTargetArrayIndex', register: 2, mask: 1,
            systemValue: SYSTEM_VALUE.RENDER_TARGET_ARRAY_INDEX,
            componentType: COMPONENT_TYPE.UINT },
        { name: 'SV_ViewportArrayIndex', register: 3, mask: 1,
            systemValue: SYSTEM_VALUE.VIEWPORT_ARRAY_INDEX, componentType: COMPONENT_TYPE.UINT }],
        instructions: [dclInput(v(0)), dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)),
            dclOutputSiv(o(2, 'x'), SYSTEM_VALUE.RENDER_TARGET_ARRAY_INDEX),
            dclOutputSiv(o(3, 'x'), SYSTEM_VALUE.VIEWPORT_ARRAY_INDEX), mov(o(0), v(0)),
            mov(o(1), v(0)), mov(o(2, 'x'), lu(1)), mov(o(3, 'x'), lu(1)), ret()] }),
];

/** A pixel shader of `instructions`, its colour come from the vertex shader.
 * @param {any[]} instructions @param {any[]} [outputs] */
const pixel = (instructions, outputs = [OUT], major = 4)=>assemble({ kind: SHADER_KIND.PIXEL, major,
    inputs: [POSITION, COLOUR], outputs,
    instructions: [dclInputPs(v(1)), ...outputs.filter(({ register })=>register >= 0)
        .map(({ register })=>dclOutput(o(register))), ...instructions, ret()] });
/** Pixel shaders: of constants, and of textures of every shape and kind. */
const PIXEL = [
    solidPixelShader([1, 0.5, 0, 1]),
    colouredPixelShader(),
    pixel([dclConstantBuffer(0, 1), dclConstantBuffer(1, 3), dclConstantBuffer(2, 1),
        dclConstantBuffer(4, 2), dclConstantBuffer(5, 1), dclConstantBuffer(9, 2), dclTemps(1),
        add(r(0), cb(0, 0), cb(1, 2)), add(r(0), r(0), cb(2, 0)), add(r(0), r(0), cb(4, 1)),
        add(r(0), r(0), cb(5, 0)), add(o(0), r(0), cb(9, 1))]),
    pixel([dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT), dclSampler(0),
        sample(o(0), v(1, 'xy'), t(0), s(0))]),
    pixel([dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT), dclSampler(0),
        dclResource(3, RESOURCE_DIMENSION.TEXTURECUBE, RETURN_TYPE.FLOAT), dclSampler(2),
        dclResource(1, RESOURCE_DIMENSION.TEXTURE2DARRAY, RETURN_TYPE.FLOAT),
        dclConstantBuffer(1, 1), dclTemps(2), sample(r(0), v(1, 'xy'), t(0), s(0)),
        sample(r(1), v(1, 'xyz'), t(3), s(2)), add(r(0), r(0), r(1)),
        sample(r(1), v(1, 'xyz'), t(1), s(0)), add(r(0), r(0), r(1)),
        add(o(0), r(0), cb(1, 0))]),
    pixel([dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.UINT), dclTemps(1),
        ld(r(0), lu(0, 0, 0, 0), t(0)), utof(o(0), r(0))]),
    pixel([dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT), dclSampler(0, 1),
        dclTemps(1), sampleCLz(r(0), v(1, 'xy'), t(0), s(0), v(1, 'z')), mov(o(0), r(0))]),
    pixel([mov(o(0), v(1)), mov(o(1), l(0, 1, 0, 1))],
        [OUT, { ...OUT, register: 1, index: 1 }]),
    pixel([mov(o(0), v(1)), mov(oDepth(), l(0.5))],
        [OUT, { name: 'SV_DEPTH', systemValue: SYSTEM_VALUE.DEPTH, register: -1 }]),
    pixel([dclConstantBuffer(0, 1), dclTemps(1), mov(r(0), lu(0, 0, 0, 0)),
        mov(o(0), indexedBy(cb(0, 0), r(0, 'x')))]),
    pixel([dclResource(0, RESOURCE_DIMENSION.BUFFER, RETURN_TYPE.FLOAT),
        dclResource(3, RESOURCE_DIMENSION.BUFFER, RETURN_TYPE.FLOAT), dclTemps(2),
        ld(r(0), lu(1, 1, 1, 1), t(0)), ld(r(1), lu(0, 0, 0, 0), t(3)), add(o(0), r(0), r(1))]),
];
/** Of Direct3D 11: a buffer read by structures, and one by bytes. */
const PIXEL11 = [[dclResourceStructured(0, 32), dclTemps(1),
    ldStructured(r(0), lu(2), lu(16), t(0)), mov(o(0), r(0))], [dclResourceRaw(1), dclTemps(1),
    ldRaw(r(0), lu(8), t(1)), utof(o(0), r(0))]].map(instructions=>pixel(instructions, [OUT], 5));

/** @param {number} Format @param {number} BindFlags @param {any} [more] */
const described = (Format, BindFlags, more = {})=>({ Width: SIDE, Height: SIDE, MipLevels: 1,
    ArraySize: 1, Format, SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags,
    CPUAccessFlags: 0, MiscFlags: 0, ...more });
const { R8G8B8A8_UNORM: RGBA, R8G8B8A8_UINT: INTEGER, R32_FLOAT: FLOAT } = DXGI_FORMAT;
const FOUR = { SampleDesc: { Count: 4, Quality: 0 } };
/** D3D10_RESOURCE_MISC_GENERATE_MIPS. */
const GENERATE_MIPS = 1;
/** The textures of every program: what is sampled, drawn into, or both. */
const TEXTURES = [
    { name: 'plain', desc: described(RGBA, SAMPLED, { Width: 4, Height: 4, MipLevels: 3 }) },
    { name: 'integer', desc: described(INTEGER, SAMPLED) },
    { name: 'float', desc: described(FLOAT, SAMPLED) },
    { name: 'layers', desc: described(RGBA, SAMPLED | TARGET, { ArraySize: 3 }) },
    { name: 'cube', desc: described(RGBA, SAMPLED, { ArraySize: 6, MiscFlags: 4 }) },
    { name: 'colour', desc: described(RGBA, SAMPLED | TARGET) },
    { name: 'second', desc: described(FLOAT, SAMPLED | TARGET) },
    { name: 'large', desc: described(RGBA, TARGET, { Width: 32, Height: 8 }) },
    { name: 'whole', desc: described(INTEGER, TARGET) },
    { name: 'four', desc: described(RGBA, TARGET, FOUR) },
    { name: 'shadow', desc: described(DXGI_FORMAT.R24G8_TYPELESS, SAMPLED | DEPTH) },
    { name: 'depth', desc: described(DXGI_FORMAT.D32_FLOAT, DEPTH) },
    { name: 'depth four', desc: described(DXGI_FORMAT.D24_UNORM_S8_UINT, DEPTH, FOUR) },
    { name: 'blocks', desc: described(DXGI_FORMAT.BC1_UNORM, SAMPLED, { MipLevels: 5 }) },
    { name: 'large blocks', desc: described(DXGI_FORMAT.BC3_TYPELESS, SAMPLED) },
    { name: 'cast', desc: described(DXGI_FORMAT.R8G8B8A8_TYPELESS, SAMPLED | TARGET) },
    { name: 'half', desc: described(DXGI_FORMAT.R16G16B16A16_FLOAT, SAMPLED | TARGET) },
    { name: 'made levels', desc: described(RGBA, SAMPLED | TARGET, { MipLevels: 3, ArraySize: 2,
        MiscFlags: GENERATE_MIPS }) },
];

/** @param {number} Format @param {number} [MipLevels] */
const flat = (Format, MipLevels = 1)=>({ Format, ViewDimension: D3D10_SRV_DIMENSION.TEXTURE2D,
    MostDetailedMip: 0, MipLevels });
const VIEWS = [
    { of: 'plain', desc: null }, { of: 'plain', desc: { ...flat(RGBA), MostDetailedMip: 1 } },
    { of: 'integer', desc: null }, { of: 'float', desc: null }, { of: 'layers', desc: null },
    { of: 'layers', desc: { Format: RGBA, ViewDimension: D3D10_SRV_DIMENSION.TEXTURE2DARRAY,
        MostDetailedMip: 0, MipLevels: 1, FirstArraySlice: 1, ArraySize: 2 } },
    { of: 'cube', desc: null }, { of: 'colour', desc: null }, { of: 'second', desc: null },
    { of: 'shadow', desc: flat(DXGI_FORMAT.R24_UNORM_X8_TYPELESS) },
    { of: 'shadow', desc: flat(DXGI_FORMAT.X24_TYPELESS_G8_UINT) },
    { of: 'blocks', desc: null }, { of: 'large blocks', desc: flat(DXGI_FORMAT.BC3_UNORM_SRGB) },
    { of: 'cast', desc: flat(RGBA) }, { of: 'cast', desc: flat(DXGI_FORMAT.R8G8B8A8_UNORM_SRGB) },
    { of: 'half', desc: null },
    // All the levels from one on.
    { of: 'blocks', desc: { ...flat(DXGI_FORMAT.BC1_UNORM, 0xffffffff), MostDetailedMip: 2 } },
    { of: 'made levels', desc: null },
    { of: 'made levels', desc: { Format: RGBA, ViewDimension: D3D10_SRV_DIMENSION.TEXTURE2DARRAY,
        MostDetailedMip: 1, MipLevels: 2, FirstArraySlice: 1, ArraySize: 1 } },
];
/** The copies a program makes, by families whose texels a GPU copies as they are. */
const COPIED = [['plain', 'layers', 'cube', 'colour', 'cast', 'made levels'], ['blocks', 'blocks'],
    ['half', 'half'], ['second', 'float']];
/** What the program maps and nothing draws with: a texel's bytes, and what it is copied with. */
const STAGED = [{ desc: described(RGBA, 0), bytes: 4, of: COPIED[0] },
    { desc: described(DXGI_FORMAT.R8G8B8A8_TYPELESS, 0, { Width: 9, Height: 5, MipLevels: 3,
        ArraySize: 2 }), bytes: 4, of: ['colour', 'cast', 'large'] },
    { desc: described(DXGI_FORMAT.BC1_UNORM, 0, { MipLevels: 5 }), bytes: 8, edge: 4,
        of: ['blocks'] },
    { desc: described(DXGI_FORMAT.R16G16B16A16_FLOAT, 0), bytes: 8, of: ['half'] }];
/** The bytes of a buffer it maps so. */
const STAGED_BYTES = 200;
/** What is written into as a program goes, each with the bytes of its texel or of its block. */
const WRITTEN = [{ of: 'plain', bytes: 4 }, { of: 'layers', bytes: 4 }, { of: 'colour', bytes: 4 },
    { of: 'blocks', bytes: 8, edge: 4 }, { of: 'large blocks', bytes: 16, edge: 4 },
    { of: 'cast', bytes: 4 }, { of: 'half', bytes: 8 }];
/** D3D10_MAP's two the guest makes itself. */
const WRITE_DISCARD = 4, WRITE_NO_OVERWRITE = 5;
/** @typedef {{ length: number, bind: number, storages: number[] }} Mapped  where its bytes may
 *     lie, and where they do first */
/** What the program maps: vertices over two pages, indices, constants, and what a view reads. */
const MAPPED = [{ length: 6000, bind: 1 }, { length: 256, bind: 2 }, { length: 80, bind: 4 },
    { length: 512, bind: 8 }];
const BUFFER_VIEWS = [
    { of: 3, format: DXGI_FORMAT.R32G32B32A32_FLOAT, first: 0, count: 32, bytes: 16 },
    { of: 3, format: RGBA, first: 5, count: 40, bytes: 4 },
    { of: 3, format: DXGI_FORMAT.R8G8B8A8_UNORM_SRGB, first: 0, count: 8, bytes: 4 },
];
/** What Direct3D 11 reads by structures of 32 bytes, and by bytes. */
const ELEVEN = [{ MiscFlags11: D3D11_RESOURCE_MISC.BUFFER_STRUCTURED, StructureByteStride: 32,
    format: 0, first: 1, count: 6, bytes: 32 }, { MiscFlags11:
    D3D11_RESOURCE_MISC.BUFFER_ALLOW_RAW_VIEWS, StructureByteStride: 0, raw: true,
format: DXGI_FORMAT.R32_TYPELESS, first: 4, count: 50, bytes: 4 }];
const COLOURS = [{ of: 'colour', desc: null }, { of: 'second', desc: null },
    { of: 'large', desc: null }, { of: 'whole', desc: null }, { of: 'four', desc: null },
    { of: 'cast', desc: { Format: DXGI_FORMAT.R8G8B8A8_UNORM_SRGB, ViewDimension: 4,
        MipSlice: 0 } }, { of: 'half', desc: null },
    { of: 'layers', desc: { Format: RGBA, ViewDimension: 5, MipSlice: 0, FirstArraySlice: 0,
        ArraySize: 3 } }, { of: 'made levels', desc: { Format: RGBA, ViewDimension: 5, MipSlice: 1,
        FirstArraySlice: 1, ArraySize: 1 } }];
const DEPTHS = [{ of: 'shadow', desc: { Format: DXGI_FORMAT.D24_UNORM_S8_UINT, ViewDimension: 3,
    MipSlice: 0 } }, { of: 'depth', desc: null }, { of: 'depth four', desc: null }];
const SIZES = [16, 32, 48, 80, 96, 256];

/** @param {Dice} dice */
const blendOf = ({ once, pick, roll })=>({ AlphaToCoverageEnable: once(6),
    IndependentBlendEnable: once(2), RenderTarget: Array.from({ length: 8 }, ()=>({
        BlendEnable: once(2), SrcBlend: pick(FACTORS), DestBlend: pick(FACTORS),
        BlendOp: 1 + roll(5), SrcBlendAlpha: pick(ALPHAS), DestBlendAlpha: pick(ALPHAS),
        BlendOpAlpha: 1 + roll(5), RenderTargetWriteMask: pick([15, 15, 7, 0]) })) });
const FACTORS = Object.values(D3D10_BLEND);
const ALPHAS = [D3D10_BLEND.ZERO, D3D10_BLEND.ONE, D3D10_BLEND.SRC_ALPHA,
    D3D10_BLEND.INV_DEST_ALPHA, D3D10_BLEND.BLEND_FACTOR, D3D10_BLEND.SRC1_ALPHA];
/** @param {Dice} dice */
const depthOf = ({ once, roll })=>{
    const face = ()=>({ StencilFailOp: 1 + roll(8), StencilDepthFailOp: 1 + roll(8),
        StencilPassOp: 1 + roll(8), StencilFunc: 1 + roll(8) });
    return { DepthEnable: !once(3), DepthWriteMask: roll(2), DepthFunc: 1 + roll(8),
        StencilEnable: once(2), StencilReadMask: roll(256), StencilWriteMask: roll(256),
        FrontFace: face(), BackFace: face() };
};
/** @param {Dice} dice */
const rasterOf = ({ once, pick, roll })=>({ FillMode: once(6) ? 2 : 3, CullMode: 1 + roll(3),
    FrontCounterClockwise: once(2), DepthBias: pick([0, 0, 16, -100]),
    DepthBiasClamp: pick([0, 0.5]), SlopeScaledDepthBias: pick([0, 1.5]),
    DepthClipEnable: !once(4), ScissorEnable: once(2), MultisampleEnable: false,
    AntialiasedLineEnable: false });
/** @param {Dice} dice */
const samplerOf = ({ once, pick, roll })=>({ Filter: pick(Object.values(D3D10_FILTER)
    .filter(one=>one >= 0)), AddressU: 1 + roll(5), AddressV: 1 + roll(5), AddressW: 1 + roll(5),
MipLODBias: once(4) ? 0.75 : 0, MaxAnisotropy: roll(17), ComparisonFunc: 1 + roll(8),
BorderColor: [0, 0, 0, 0], MinLOD: pick([0, 1, -3, 40]), MaxLOD: pick([0, 8, 3.4e38]) });
/** Every format a shader fetches as floats, and the bytes of each. */
const FETCHED = Object.entries(DXGI_FORMAT).flatMap(([name, format])=>{
    const size = /^((?:[RGBA]\d+)+)_(?:FLOAT|[US]NORM)$/.exec(name)?.[1].match(/\d+/g)
        ?.reduce((all, one)=>all + Number(one), 0) ?? 0;
    return size > 0 && (VERTEX_FORMAT[format] || PULLED_VERTEX_FORMAT[format])
        ? [{ format, bytes: size / 8 }] : [];
});
/** @param {Dice} dice @param {string} SemanticName */
const elementOf = ({ once, pick, roll }, SemanticName)=>{
    const { format, bytes } = pick(FETCHED);
    // Where a channel of it may begin.
    const grain = Math.min(4, bytes % 4 || 4);
    return { SemanticName, SemanticIndex: 0, Format: format, InputSlot: roll(3),
        AlignedByteOffset: once(2) ? grain * roll(12 / grain) : D3D10_APPEND_ALIGNED_ELEMENT };
};

/**
 * Rows of texels or of blocks over an area, a pitch apart that is theirs or a little more.
 *
 * @param {Dice} dice @param {{ bytes: number, edge?: number }} of @param {number} width
 * @param {number} height
 */
const imageOf = ({ once, roll }, { bytes, edge = 1 }, width, height)=>{
    const row = Math.ceil(width / edge) * bytes;
    const pitch = row + (once(2) ? 4 * roll(5) : 0);
    return { pitch, bytes: Uint8Array.from({ length: pitch * Math.ceil(height / edge) },
        ()=>roll(256)) };
};

/**
 * The objects of a program, made alike on both sides, each kind's numbers.
 *
 * @param {Dice} dice @param {readonly Side[]} sides @param {boolean} eleven
 */
function worldOf(dice, sides, eleven){
    let last = 0;
    /** @param {number} count @param {(side: Side, number: number, at: number) => void} make */
    const several = (count, make)=>Array.from({ length: count }, (_, at)=>{
        last++;
        sides.forEach(side=>make(side, last, at));
        return last;
    });
    /** @template T @param {number} count @param {() => T} of */
    const some = (count, of)=>Array.from({ length: count }, of);
    const textures = new Map(TEXTURES.map(({ name, desc })=>{
        const written = WRITTEN.find(({ of })=>of === name);
        // Most have their first bytes; the others are zeros.
        const images = written && !dice.once(3) ? some(desc.MipLevels * desc.ArraySize,
            ()=>imageOf(dice, written, desc.Width, desc.Height)) : null;
        const [number] = several(1, (side, at)=>side.texture(at, name, desc, images));
        return [name, { number, desc }];
    }));
    /** @param {{ of: string, desc: any }} spec */
    const viewed = ({ of, desc })=>{
        const { number, desc: whole } = /** @type {any} */ (textures.get(of));
        return { of: number, desc, whole };
    };
    const [blends, depths, rasters, samplers] = [some(3, ()=>blendOf(dice)),
        some(3, ()=>depthOf(dice)), some(3, ()=>rasterOf(dice)), some(4, ()=>samplerOf(dice))];
    const layouts = some(4, ()=>{
        // A slot's elements step alike, or Direct3D makes no layout of them.
        const rates = some(3, ()=>(dice.once(4) ? dice.roll(3) : null));
        return ['position', 'COLOR', 'UNREAD'].slice(0, dice.once(4) ? 2 : 3).map(name=>{
            const element = elementOf(dice, name);
            const rate = rates[element.InputSlot];
            return { ...element, InputSlotClass: rate === null ? 0 : 1,
                InstanceDataStepRate: rate ?? 0 };
        });
    });
    const bytes = (/** @type {number} */ size)=>Uint8Array.from({ length: size },
        ()=>dice.roll(256));
    const vertices = some(4, ()=>bytes(1024));
    const indices = some(2, ()=>new Uint8Array(Uint16Array.from({ length: 128 },
        (_, at)=>(at % 2 === 1 ? 0 : dice.roll(8))).buffer));
    const constants = some(6, ()=>bytes(dice.pick(SIZES)));
    /** What the program maps, by its number. @type {Map<number, Mapped>} */
    const maps = new Map();
    const mapped = MAPPED.map(({ length, bind })=>several(1, (side, number)=>{
        const storages = [...side.mapped(number, length, bind, maps.get(number)?.storages)];
        maps.set(number, { length, bind, storages });
    })[0]);
    const pixels = eleven ? [...PIXEL, ...PIXEL11] : PIXEL;
    const throughs = eleven ? [...GEOMETRY, ...GEOMETRY11] : GEOMETRY;
    const outs = some(3, ()=>bytes(512));
    const words = (eleven ? ELEVEN : []).map(({ MiscFlags11, StructureByteStride })=>{
        const held = bytes(256);
        return several(1, (side, number)=>side.buffer(number, held, 8,
            { MiscFlags11, StructureByteStride }))[0];
    });
    const inWords = several(words.length, (side, number, at)=>side.bufferView(number,
        { ...ELEVEN[at], of: words[at] }));
    /** @param {any} desc @param {string} [name] */
    const placed = (desc, name)=>{
        let place = 0;
        const [number] = several(1, (side, at)=>{
            place = side.placed(at, desc, name, place);
        });
        return { number, place };
    };
    const dynamic = { ...placed(described(RGBA, SAMPLED), 'dynamic'), desc: described(RGBA, 0) };
    textures.set('dynamic', dynamic);
    return {
        maps,
        dynamic,
        staged: STAGED.map(one=>({ ...one, ...placed(one.desc) })),
        stagedBytes: { ...placed({ ByteWidth: STAGED_BYTES, BindFlags: 0 }) },
        vertex: several(VERTEX.length, (side, number, at)=>
            side.shader(number, VERTEX[at], false)),
        pixel: several(pixels.length, (side, number, at)=>side.shader(number, pixels[at], true)),
        geometry: several(throughs.length, (side, number, at)=>
            side.geometry(number, throughs[at].code, throughs[at].out)),
        outs: several(3, (side, number, at)=>side.buffer(number, outs[at], STREAMED_INTO)),
        layouts: several(4, (side, number, at)=>side.layout(number, layouts[at], VERTEX[1])),
        blends: several(3, (side, number, at)=>side.blend(number, blends[at])),
        depths: several(3, (side, number, at)=>side.depth(number, depths[at])),
        rasters: several(3, (side, number, at)=>side.raster(number, rasters[at])),
        samplers: several(4, (side, number, at)=>side.sampler(number, samplers[at])),
        views: [...several(VIEWS.length, (side, number, at)=>side.view(number, viewed(VIEWS[at]))),
            // Twice: a buffer is read by few of the shaders.
            ...several(BUFFER_VIEWS.length * 2, (side, number, at)=>{
                const view = BUFFER_VIEWS[at % BUFFER_VIEWS.length];
                side.bufferView(number, { ...view, of: mapped[view.of] });
            }),
            ...several(2, (side, number)=>side.view(number, { of: dynamic.number, desc: null,
                whole: dynamic.desc })), ...inWords],
        colours: several(COLOURS.length, (side, number, at)=>
            side.target(number, { ...viewed(COLOURS[at]), depth: false })),
        depthViews: several(DEPTHS.length, (side, number, at)=>
            side.target(number, { ...viewed(DEPTHS[at]), depth: true })),
        queries: several(2, (side, number)=>side.query(number)),
        imageOf: (/** @type {string} */ name)=>/** @type {{ number: number, desc: any }} */
            (textures.get(name)),
        written: WRITTEN.map(one=>({ ...one, .../** @type {any} */ (textures.get(one.of)) })),
        vertices: [...several(4, (side, number, at)=>side.buffer(number, vertices[at], 1)),
            ...mapped.filter((_, at)=>MAPPED[at].bind & 1)],
        indices: [...several(2, (side, number, at)=>side.buffer(number, indices[at], 2)),
            ...mapped.filter((_, at)=>MAPPED[at].bind & 2)],
        constants: [...several(6, (side, number, at)=>side.buffer(number, constants[at], 4)),
            ...mapped.filter((_, at)=>MAPPED[at].bind & 4)],
        /** @type {Map<number, number>} */
        sizes: new Map(),
        inWords,
        /** The queries that count, and those that have. @type {Set<number>} */
        open: new Set(),
        /** @type {Set<number>} */
        ended: new Set(),
        bytes,
        sizeOf: (/** @type {number} */ at)=>constants[at].length,
    };
}

/** Every call of ordinary drawing, as often as a program makes it. @param {Dice} dice
 * @param {ReturnType<typeof worldOf> & { blocks: boolean }} world  `blocks`: whether the GPU has
 *     them
 * @param {(at: number, offset: number,
 *     bytes: Uint8Array) => void} update @param {(address: number, bytes: Uint8Array) => void}
 *     store
 * @param {(make: (side: Side) => any) => Promise<never[]>} both
 * @returns {(() => number[] | Promise<number[]>)[]} */
function callsOf(dice, world, update, store, both){
    const { roll, once, pick } = dice;
    /** @param {readonly number[]} all */
    const maybe = all=>(once(6) ? 0 : pick(all));
    // The one of several layers thrice: few shaders are drawn into the others of it.
    const flatColours = [...world.colours.filter((_, at)=>at !== 4), world.colours[7],
        world.colours[7]];
    /** @param {number} count @param {() => number} of */
    const some = (count, of)=>Array.from({ length: count }, of);
    /** @param {string} name @param {readonly number[]} all @param {number} most */
    const slots = (name, all, most)=>()=>{
        const count = 1 + roll(3);
        return record(name, roll(most - count + 1), count, ...some(count, ()=>maybe(all)));
    };
    /** A map, a store and the unmap the guest's routine records: all of it anew, or a part beside
     * what was drawn with. */
    const map = ()=>{
        const [number, held] = pick([...world.maps]);
        // Indices stay within the vertices there are.
        const written = (/** @type {number} */ size)=>(held.bind & 2
            ? new Uint8Array(Uint16Array.from({ length: size / 2 }, ()=>roll(8)).buffer)
            : world.bytes(size));
        came.mapped++;
        const discards = (held.bind & 4) !== 0 || once(2);
        discards && held.storages.reverse();
        const [place] = held.storages;
        // A part written anew leaves the rest as it was, whichever place it is in.
        discards && once(2) ? store(place, written(held.length))
            : store(place + 4 * roll(held.length / 4 - 16), written(4 * (1 + roll(16))));
        return record('Buffer.Unmap', number, place,
            discards ? WRITE_DISCARD : WRITE_NO_OVERWRITE);
    };
    /** A subresource written, whole or a part of it. */
    const writeTexels = ()=>{
        const one = pick(world.written);
        const { Width, Height, MipLevels, ArraySize } = one.desc;
        const [level, edge] = [roll(MipLevels), one.edge ?? 1];
        const [width, height] = [Width, Height].map(side=>Math.max(1, side >> level));
        const columns = Math.ceil(width / edge);
        const rows = Math.ceil(height / edge);
        const [left, top] = [roll(columns), roll(rows)];
        const box = once(2) ? null : { left: left * edge, top: top * edge, front: 0, back: 1,
            right: Math.min(width, (left + 1 + roll(columns - left)) * edge),
            bottom: Math.min(height, (top + 1 + roll(rows - top)) * edge) };
        const image = imageOf(dice, one, box ? box.right - box.left : width,
            box ? box.bottom - box.top : height);
        const at = level + roll(ArraySize) * MipLevels;
        return both(side=>side.updateTexture(one.number, at, box, image));
    };
    /** A subresource of a texture, and its sides. @param {string} name */
    const somewhere = name=>{
        return placeIn(world.imageOf(name));
    };
    /** @param {{ number: number, desc: any }} one */
    const placeIn = ({ number, desc })=>{
        const level = roll(desc.MipLevels);
        return { number, at: level + roll(desc.ArraySize) * desc.MipLevels,
            sides: [desc.Width, desc.Height].map(side=>Math.max(1, side >> level)) };
    };
    /** @param {{ sides: number[] }} from @param {number} edge @param {number} [most] */
    const someBox = ({ sides }, edge, most = 8)=>{
        const [left, top] = sides.map(side=>roll(Math.ceil(side / edge)) * edge);
        return once(2) ? null : { left, top, front: 0, back: 1,
            right: Math.min(sides[0], left + (1 + roll(most)) * edge),
            bottom: Math.min(sides[1], top + (1 + roll(most)) * edge) };
    };
    /** A texture the program maps written in its own memory, all of it or a part. */
    const mapTexture = ()=>{
        const { number, place } = world.dynamic;
        const from = once(2) ? 0 : 4 * roll(200);
        const bytes = world.bytes(from ? 4 * (1 + roll(56)) : SIDE * SIDE * 4);
        return both(side=>side.rewritten(number, place, from, bytes));
    };
    /** Texels into what the program maps, out of it, or from one such into another. */
    const stage = ()=>{
        const staged = pick(world.staged);
        const edge = staged.edge ?? 1;
        const there = placeIn(staged);
        const one = once(4) ? placeIn(staged) : somewhere(pick(staged.of));
        // Blocks kept as texels are never made blocks again.
        const inward = one.number === staged.number || (once(2) && (edge === 1 || world.blocks));
        const [from, to] = inward ? [one, there] : [there, one];
        if (from.number === to.number && from.at === to.at)
        {
            return [];
        }
        const at = to.sides.map(side=>roll(Math.ceil(side / edge)) * edge);
        const box = someBox(from, edge);
        came[inward ? 'brought' : 'sent']++;
        return both(side=>side.copy(to.number, to.at, [...at, 0], from.number, from.at, box));
    };
    /** The same of a buffer's bytes: into it any of them, and out of it whole words. */
    const stageBytes = ()=>{
        const { stagedBytes: staged } = world;
        const inward = once(2);
        const [vertices, grain] = [world.vertices[roll(4)], pick([1, 4])];
        const start = grain * roll(160 / grain);
        const box = { left: start, right: start + grain * (1 + roll(40 / grain)), top: 0,
            bottom: 1, front: 0, back: 1 };
        const at = grain * roll(160 / grain);
        return both(side=>(inward ? side.copy(staged.number, 0, [at, 0, 0], vertices, 0, box)
            : side.copy(vertices, 0, [at, 0, 0], staged.number, 0, box)));
    };
    const copyTexels = ()=>{
        came.copied++;
        const family = pick(COPIED);
        const [from, to] = [somewhere(pick(family)), somewhere(pick(family))];
        if (from.number === to.number && from.at === to.at)
        {
            return [];
        }
        const edge = family[0] === 'blocks' ? 4 : 1;
        // Kept as texels, a block of a level smaller than one has no others to give (below).
        if (edge > 1 && !world.blocks && from.sides[0] < Math.min(edge, to.sides[0]))
        {
            return [];
        }
        const at = to.sides.map(side=>roll(Math.ceil(side / edge)) * edge);
        const [left, top] = from.sides.map(side=>roll(Math.ceil(side / edge)) * edge);
        const box = once(2) ? null : { left, top, front: 0, back: 1,
            right: Math.min(from.sides[0], left + (1 + roll(8)) * edge),
            bottom: Math.min(from.sides[1], top + (1 + roll(8)) * edge) };
        return both(side=>side.copy(to.number, to.at, [...at, 0], from.number, from.at, box));
    };
    /** A buffer's bytes, levels made or samples made one: what the GPU works out. */
    const filter = ()=>{
        const [colour, four] = [world.imageOf('colour'), world.imageOf('four')];
        const [from, to] = [roll(4), roll(4)];
        // Any bytes, or whole words; and to the end of one alone.
        const grain = pick([1, 4]);
        const [start, length] = [grain * roll(800 / grain), once(4) ? 1024
            : grain * (1 + roll(200 / grain))];
        const view = world.views[VIEWS.findIndex(({ of })=>of === 'made levels') + roll(2)];
        const offset = grain * roll(36 / grain);
        const box = { left: start, right: start + length, top: 0, bottom: 1, front: 0, back: 1 };
        /** @type {((side: Side) => void)[]} */
        const ways = [side=>side.mips(view),
            side=>side.resolve(colour.number, 0, four.number, 0, RGBA),
            side=>side.copyAll(world.imageOf('cast').number, colour.number)];
        if (from !== to)
        {
            ways.push(side=>side.copy(world.vertices[to], 0, [offset, 0, 0],
                world.vertices[from], 0, box));
        }
        return both(pick(ways));
    };
    /** A shader of Direct3D 11's own, and what it reads by structures or by bytes. */
    const readWords = ()=>[...record('PSSetShader', pick(world.pixel.slice(PIXEL.length))),
        ...record('PSSetShaderResources', 0, 2, ...world.inWords)];
    /** A geometry shader, and the primitives it takes. */
    const throughGeometry = ()=>{
        const at = roll(world.geometry.length);
        return [...record('GSSetShader', world.geometry[at]), ...record('IASetPrimitiveTopology',
            pick([[4, 5], [1, 1], [2, 3], [1, 2, 4], [4, 5]][at])), ...pick(draws)(),
        ...pick(draws)()];
    };
    /** Buffers to stream into, and where: some after what they have. */
    const streamTo = ()=>{
        const [count, first] = [roll(3), roll(3)];
        const buffers = [0, 1].slice(0, count).map(at=>world.outs[(first + at) % 3]);
        const offsets = buffers.map(()=>pick([0, 0, 16, 0xffffffff]));
        // As the ring has it, and as the host tells it.
        return once(2) ? record('SOSetTargets', count, ...buffers, ...offsets)
            : both(side=>side.streamTo(buffers, offsets));
    };
    /** A texture written, drawn with and written again, while the frames before may yet stand. */
    const rewritten = async()=>{
        for (let step = 0; step < 3; step++)
        {
            await writeTexels();
            const [records, ends] = [Uint32Array.from(pick(draws)()), once(3)];
            await both(side=>{
                side.play(records);
                ends && side.flush();
            });
        }
        return [];
    };
    /** Samples counted from here, or up to here. */
    const counting = ()=>{
        const number = pick(world.queries);
        const open = world.open.delete(number);
        open || world.open.add(number);
        open ? world.ended.add(number) : world.ended.delete(number);
        return both(side=>(open ? side.end(number) : side.begin(number)));
    };
    const draws = [
        ()=>record('Draw', 3 + roll(6), roll(3)),
        ()=>record('DrawIndexed', 3 + roll(6), roll(4), roll(3)),
        ()=>record('DrawInstanced', 3 + roll(4), 1 + roll(3), roll(3), roll(3)),
        ()=>record('DrawIndexedInstanced', 3 + roll(4), 1 + roll(3), roll(4), roll(3), roll(3)),
    ];
    return [
        ...draws, ...draws,
        ()=>record('VSSetShader', pick(world.vertex)),
        ()=>record('PSSetShader', maybe(world.pixel)),
        ()=>record('PSSetShader', maybe(world.pixel)),
        // Most draws have none, or what every other call makes of them is seen in few.
        ()=>record('GSSetShader', once(3) ? pick(world.geometry) : 0), throughGeometry,
        slots('GSSetConstantBuffers', world.constants, 3),
        slots('GSSetShaderResources', world.views, 3), slots('GSSetSamplers', world.samplers, 2),
        streamTo, ()=>both(side=>side.drawAuto()),
        ()=>record('IASetInputLayout', maybe(world.layouts)),
        ()=>record('RSSetState', maybe(world.rasters)),
        ()=>record('OMSetDepthStencilState', maybe(world.depths), roll(256)),
        ()=>record('OMSetBlendState', maybe(world.blends), pick([0xffffffff, 3]), once(2) ? 1 : 0,
            ...some(4, ()=>bits(roll(5) / 4))),
        ()=>record('IASetPrimitiveTopology', 1 + roll(5)),
        slots('VSSetConstantBuffers', world.constants, 5),
        slots('PSSetConstantBuffers', world.constants, 10),
        slots('VSSetShaderResources', world.views, 4),
        slots('PSSetShaderResources', world.views, 5),
        slots('PSSetSamplers', world.samplers, 4),
        ()=>{
            const count = 1 + roll(3);
            return record('IASetVertexBuffers', roll(4 - count), count,
                ...some(count, ()=>maybe(world.vertices)),
                ...some(count, ()=>(once(6) ? 18 : 4 * (4 + roll(5)))),
                ...some(count, ()=>4 * roll(9)));
        },
        ()=>record('IASetIndexBuffer', pick(world.indices), DXGI_FORMAT.R16_UINT, 2 * roll(8)),
        ()=>{
            const four = once(6);
            const colours = some(four ? 1 : roll(4), ()=>(four ? world.colours[4]
                : maybe(flatColours)));
            return record('OMSetRenderTargets', colours.length, maybe(four
                ? [world.depthViews[2]] : world.depthViews.slice(0, 2)), ...colours);
        },
        ()=>{
            const count = 1 + roll(2);
            return record('RSSetViewports', count, ...Array.from({ length: count }, ()=>[
                roll(6) - 3, roll(4), 1 + roll(20), 1 + roll(20), bits(0),
                bits(pick([1, 0.5, 2]))]).flat());
        },
        ()=>record('RSSetScissorRects', 1, roll(6), roll(6), 6 + roll(20), 6 + roll(20)),
        ()=>record('ClearRenderTargetView', pick(world.colours), ...some(4, ()=>bits(roll(5) / 4))),
        ()=>record('ClearDepthStencilView', pick(world.depthViews), 1 + roll(3), bits(roll(3) / 2),
            roll(256)),
        ()=>{
            const at = roll(6);
            const bytes = world.bytes(world.sizeOf(at));
            return record('UpdateSubresource', world.constants[at], 0, 0, bytes.length,
                ...new Uint32Array(bytes.buffer));
        },
        ()=>{
            const size = once(3) ? 1024 : 4 * (1 + roll(32));
            size === 1024 || once(2) ? update(world.vertices[roll(4)], size === 1024 ? 0
                : 4 * roll(128), world.bytes(size))
                : update(world.vertices[roll(4)], roll(880), world.bytes(1 + roll(140)));
            return [];
        },
        ()=>{
            const order = new Uint8Array(Uint16Array.from({ length: 16 }, ()=>roll(8)).buffer);
            update(world.indices[roll(2)], 4 * roll(16), order);
            return [];
        },
        ...[map, map, map, rewritten],
        ...[writeTexels, writeTexels],
        ...world.inWords.length > 0 ? [readWords, readWords] : [],
        ...[copyTexels, copyTexels, counting, counting, filter],
        ...[stage, stage, stageBytes, mapTexture],
        ()=>both(side=>side.flush()),
    ];
}

/** What is said of a texture or a sampler as it is bound. */
const OF_BINDING = /read as (?:an empty texture|zeros)|sampler/;
/** What came of the rounds, for the gate to know what it compared. */
const came = { draws: 0, clears: 0, lost: 0, said: new Set(), textures: 0, blended: 0,
    stencil: 0, indexed: 0, pulled: 0, mapped: 0, elements: 0,
    brought: 0, sent: 0, found: 0,
    made: 0, passes: 0, streamed: 0, auto: 0,
    words: 0, copied: 0, counted: 0, layers: 0, standIns: 0, filtered: 0 };

test('a program draws alike on both, whatever it sets, writes and clears', async()=>{
    for (let seed = 1; seed <= ROUNDS; seed++)
    {
        const dice = diceOf(seed);
        const can = { features: dice.once(2) ? ['dual-source-blending', 'float32-blendable'] : [],
            unclips: dice.once(2), samples: dice.pick([0, 1, 7]), eleven: dice.once(2),
            // Frames that stand behind one another, some of them.
            delay: seed % 3 === 0 ? 1 : undefined,
            // On every fourth GPU none of blocks: both keep them as texels.
            blocks: seed % 4 !== 0 };
        can.blocks && can.features.push('texture-compression-bc');
        const sides = [inJavaScript(can), inRust(can)];
        const seen = sides.map(()=>clearsAsSeen(false));
        const world = { ...worldOf(dice, sides, can.eleven), blocks: can.blocks };
        /** @type {number[]} */
        let records = [];
        const play = ()=>{
            sides.forEach(side=>side.play(Uint32Array.from(records)));
            records = [];
        };
        const calls = callsOf(dice, world, (at, offset, bytes)=>{
            play();
            sides.forEach(side=>side.update(at, offset, bytes));
        }, (address, bytes)=>{
            // The records before are played with the memory as they left it.
            play();
            sides.forEach(side=>side.store(address, bytes));
        }, async make=>{
            play();
            for (const side of sides)
            {
                await make(side);
            }
            return [];
        });
        // A program sets everything once; what follows is in any order.
        for (const call of calls.slice(8))
        {
            records.push(...await call());
        }
        records.push(...record('VSSetShader', dice.pick(world.vertex)),
            ...record('IASetInputLayout', dice.pick(world.layouts)),
            ...record('OMSetRenderTargets', 1, world.depthViews[0], world.colours[0]),
            ...record('RSSetViewports', 1, 0, 0, SIDE, SIDE, bits(0), bits(1)));
        for (let frame = 0; frame < 3; frame++)
        {
            for (let at = 0; at < 48; at++)
            {
                records.push(...await dice.pick(calls)());
            }
            play();
            const [asked, drawn] = [seen[0](await sides[0].frame()),
                seen[1](await sides[1].frame())];
            drawn.forEach((one, at)=>assert.deepEqual(one, asked[at],
                `seed ${seed}, frame ${frame}, ${at} of ${asked.length}`));
            assert.equal(drawn.length, asked.length, `seed ${seed}, frame ${frame}`);
            tally(drawn);
            await compareStaged(dice, sides, world, `seed ${seed}, frame ${frame}`);
            for (const number of world.ended)
            {
                const [count, own] = sides.map(side=>side.counted(number));
                assert.ok(count !== null);
                assert.equal(own, count, `seed ${seed}, frame ${frame}: query ${number}`);
                came.counted += count > 0 ? 1 : 0;
            }
        }
        // A query still open when the program ends has its answers said some tasks later.
        for (let turn = 0; turn < 5; turn++)
        {
            await new Promise(resolve=>setTimeout(resolve));
        }
        sides.forEach(side=>assert.deepEqual(side.gpu.errors, [], `seed ${seed}`));
        const [lines, own] = sides.map(({ said })=>[...new Set(said)].sort());
        // The device in JavaScript says how a draw binds before it knows that the draw is lost.
        const lost = lines.some(line=>line.startsWith('lost:'));
        assert.deepEqual(own, lines.filter(line=>own.includes(line) || !lost
            || !OF_BINDING.test(line)), `seed ${seed}: what is said`);
        own.forEach(line=>came.said.add(line.replace(/\d+|:.*/g, '')));
    }
});

test('blocks kept as texels: a copy out of a level smaller than a block says what it lacks', ()=>{
    const side = inRust({ features: [], unclips: false });
    side.texture(0, 'blocks', described(DXGI_FORMAT.BC1_UNORM, SAMPLED, { MipLevels: 5 }));
    const lost = ()=>side.said.filter(line=>line.includes('smaller than one')).length;
    side.copy(0, 3, [0, 0, 0], 0, 1, { left: 4, top: 4, front: 0, back: 1, right: 8, bottom: 8 });
    side.copy(0, 4, [0, 0, 0], 0, 3, null);
    assert.equal(lost(), 0, 'into a smaller level, all it has room for');
    side.copy(0, 0, [4, 12, 0], 0, 3, null);
    assert.equal(lost(), 1);
});

/**
 * What the program finds in all it maps and nothing draws with, alike on both sides; and some of it
 * written for what follows.
 *
 * @param {Dice} dice @param {readonly Side[]} sides @param {ReturnType<typeof worldOf>} world
 * @param {string} when
 */
async function compareStaged(dice, sides, world, when){
    const bytes = { ...world.stagedBytes, desc: { Width: STAGED_BYTES, Height: 1, MipLevels: 1,
        ArraySize: 1 }, bytes: 1 };
    for (const one of [...world.staged, bytes])
    {
        for (let at = 0; at < one.desc.MipLevels * one.desc.ArraySize; at++)
        {
            const { at: from, length } = placeOf(one.desc, at, one);
            const place = one.place + from;
            const asked = await sides[0].found(one.number, at, place, length);
            const own = await sides[1].found(one.number, at, place, length);
            assert.deepEqual(own, asked, `${when}: subresource ${at} of ${one.number}`);
            came.found += asked.some(Boolean) ? 1 : 0;
            if (dice.once(3))
            {
                const first = dice.roll(length);
                const stored = world.bytes(1 + dice.roll(length - first));
                await sides[0].written(one.number, at, place, first, stored);
                await sides[1].written(one.number, at, place, first, stored);
            }
        }
    }
}

/** What is said of the elements of Direct3D 11's two views. */
const WORDS = new Set(ELEVEN.map(({ format, first, count, bytes })=>hash(new Uint8Array(
    Uint32Array.of(format, first, count, bytes).buffer))));
/** @param {any[]} drawn */
function tally(drawn){
    for (const one of drawn)
    {
        came.clears += one.clear ? 1 : 0;
        came.passes += one.dispatch ? 1 : 0;
        // Into a buffer that held something: an unbound slot's says nothing.
        came.streamed += one.dispatch && ['5', '6'].some(binding=>/^[0-9a-f]{12}$/.test(
            one.groups[0][binding] ?? '')) ? 1 : 0;
        if (one.draw)
        {
            came.draws++;
            // By counts of the GPU's own, an indexed draw and one that is not.
            came.made += one.draw.length === 2 && one.groups.length === 3 ? 1 : 0;
            came.auto += one.draw.length === 2 && one.groups.length === 2 ? 1 : 0;
            came.layers += one.targets.some((/** @type {string} */ name)=>
                /^layers.*:[12]:1:all$/.test(name)) ? 1 : 0;
            came.standIns += one.targets.some((/** @type {string} */ name)=>
                name.startsWith('own')) ? 1 : 0;
            // By structures, or by bytes: a view of no format or of words, over what it is of.
            came.words += WORDS.has(one.groups[1]?.['160']) || WORDS.has(one.groups[1]?.['161'])
                ? 1 : 0;
            came.filtered += one.groups.length === 1 ? 1 : 0;
            came.textures += JSON.stringify(one.groups).includes(':') ? 1 : 0;
            came.blended += one.pipeline.targets.some((/** @type {any} */ target)=>target?.[2])
                ? 1 : 0;
            came.stencil += one.pipeline.depth?.[6] ? 1 : 0;
            came.indexed += one.draw.length > 4 ? 1 : 0;
            came.pulled += one.groups[0]?.['512'] ? 1 : 0;
            // What a view says of a buffer's elements, where there is a view.
            came.elements += ['160', '161', '163'].some(binding=>one.groups.some(
                (/** @type {any} */ group)=>(group[binding] ?? 'zeros') !== 'zeros')) ? 1 : 0;
        }
    }
}

test('the programs drew, and met every way a draw goes', ()=>{
    assert.ok(came.draws > ROUNDS * 5, `${came.draws} draws`);
    for (const way of /** @type {const} */ (['clears', 'textures', 'blended', 'stencil', 'indexed',
        'pulled', 'mapped', 'brought', 'sent', 'found', 'elements', 'words', 'copied', 'counted',
        'layers', 'standIns', 'filtered', 'made', 'passes', 'streamed', 'auto']))
    {
        assert.ok(came[way] > ROUNDS / 3, `${way}: ${came[way]}`);
    }
    assert.ok(came.said.size > 5, [...came.said].join('\n'));
});
