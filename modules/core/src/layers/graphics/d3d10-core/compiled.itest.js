/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of drawing by shaders as a compiler writes them: HLSL made at random from a seed, its
 * values packed several to a register, of many names and indices, by constant arrays read at a
 * computed place, and fetched from streams of every format and step - drawn on the device in
 * JavaScript and on the core in Rust.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { D3D10_APPEND_ALIGNED_ELEMENT, DXGI_FORMAT } from '../d3d10/constants.js';
import { compileShader4 } from '../d3dcompiler/compile.js';
import { clearsAsSeen } from './drawn.fixture.js';
import { diceOf } from './random-shaders.fixture.js';
import { bits, inJavaScript, inRust, record } from './two-sides.fixture.js';

const ROUNDS = 150;
const SIDE = 16;
const F = DXGI_FORMAT;
/** Formats of so many components, as vertices have them. @type {Record<number, number[]>} */
const FETCHED = {
    1: [F.R32_FLOAT, F.R16_FLOAT, F.R8_UNORM],
    2: [F.R32G32_FLOAT, F.R16G16_FLOAT, F.R16G16_SNORM, F.R16G16_UNORM, F.R8G8_UNORM],
    3: [F.R32G32B32_FLOAT, F.R11G11B10_FLOAT, F.R16G16B16A16_FLOAT, F.R8G8B8A8_SNORM],
    4: [F.R32G32B32A32_FLOAT, F.R16G16B16A16_FLOAT, F.R16G16B16A16_SNORM, F.R8G8B8A8_UNORM,
        F.B8G8R8A8_UNORM, F.R10G10B10A2_UNORM],
};
const NAMES = ['POSITION', 'NORMAL', 'TANGENT', 'BINORMAL', 'BLENDWEIGHT', 'COLOR', 'TEXCOORD'];
const TYPE = ['', 'float', 'float2', 'float3', 'float4'];

/** @param {ReturnType<typeof diceOf>} dice */
function sourceOf({ roll, once, pick }){
    /** What the vertex shader takes. */
    const inputs = [{ name: 'POSITION', index: 0, width: 3 + roll(2) }];
    for (let count = 2 + roll(6); count > 0; count--)
    {
        const name = pick(NAMES);
        const index = inputs.filter(one=>one.name === name).length;
        inputs.push({ name, index, width: 1 + roll(4) });
    }
    /** What it hands on, in the order of its structure. */
    const between = Array.from({ length: 2 + roll(7) }, (_, at)=>({ at, width: 1 + roll(4),
        flat: once(8) }));
    const ids = once(3);
    const wide = (/** @type {string} */ name, /** @type {number} */ from, /** @type {number} */ to)=>(
        from >= to ? `${name}.${'xyzw'.slice(0, to)}` : `float${to}(${name}${
            from === 1 ? '' : `.${'xyzw'.slice(0, from)}`}${', 1'.repeat(to - from)})`);
    const some = (/** @type {number} */ width)=>{
        const one = pick(inputs);
        const value = one.width === 1 && width === 1 ? `i.a${inputs.indexOf(one)}`
            : wide(`i.a${inputs.indexOf(one)}`, one.width, width);
        const more = pick([`C[${roll(4)}]`, 'D[(int)i.a0.x % 4]', 'mul(float4(i.a0.xyz, 1), M)',
            'E']);
        return `${value} * (${more}).${'xyzw'.slice(0, width)}`;
    };
    const COUNTED = 'uint id : SV_VertexID; uint n : SV_InstanceID;';
    const PLACE = 'float4 p : SV_Position; ';
    const struct = (/** @type {boolean} */ first)=>`struct V { ${first ? PLACE : ''}${
        between.map(one=>`${one.flat ? 'nointerpolation ' : ''}${TYPE[one.width]} b${one.at
        } : TEXCOORD${one.at};`).join(' ')} ${first ? '' : PLACE}};`;
    const shape = struct(once(2));
    const constants = 'cbuffer A : register(b0) { float4x4 M; float4 C[4]; }'
        + ' cbuffer B : register(b1) { float4 D[4]; float3 pad; float4 E; }';
    return { inputs,
        vertex: `${constants} struct I { ${inputs.map((one, at)=>`${TYPE[one.width]} a${at} : ${
            one.name}${one.index};`).join(' ')} ${ids ? COUNTED
            : ''} }; ${shape} V main(I i) { V o; o.p = mul(float4(i.a0.xyz, 1), M)${
            ids ? ' + float4(i.id, i.n, 0, 0)' : ''}; ${between.map(one=>
            `o.b${one.at} = ${some(one.width)};`).join(' ')} return o; }`,
        pixel: `cbuffer P : register(b2) { float4 T; } Texture2D X : register(t0); SamplerState S
            : register(s0); ${shape} float4 main(V i) : SV_Target { float4 c = T; ${
    between.map(one=>(one.width === 2 ? `c += X.Sample(S, i.b${one.at});`
        : `c.${'xyzw'.slice(0, one.width)} += i.b${one.at};`)).join(' ')} return c; }` };
}
/** @param {string} source @param {string} profile */
async function compiled(source, profile){
    const made = await compileShader4(source, { profile });
    assert.ok(made.ok, `${made.messages}\n${source}`);
    return /** @type {Uint8Array} */ (made.bytes);
}

test('shaders a compiler wrote are drawn alike on both', async()=>{
    let drew = 0;
    for (let seed = 1; seed <= ROUNDS; seed++)
    {
        const dice = diceOf(seed);
        const { roll, once, pick } = dice;
        const can = { features: [], unclips: false, eleven: once(2) };
        const sides = [inJavaScript(can), inRust(can)];
        const seen = sides.map(()=>clearsAsSeen());
        const { inputs, vertex, pixel } = sourceOf(dice);
        const [VERTEX, PIXEL, LAYOUT, IMAGE, TARGET, TEXTURE, VIEW, SAMPLER, INDICES]
            = [1, 2, 3, 4, 5, 6, 7, 8, 9];
        const [STREAMS, CONSTANTS] = [[10, 11, 12, 13], [20, 21, 22]];
        const codes = [await compiled(vertex, 'vs_4_0'), await compiled(pixel, 'ps_4_0')];
        const steps = STREAMS.map(()=>(once(3) ? roll(3) : null));
        const elements = inputs.map(one=>{
            const InputSlot = roll(STREAMS.length);
            const rate = steps[InputSlot];
            return { SemanticName: once(2) ? one.name : one.name.toLowerCase(),
                SemanticIndex: one.index, Format: pick(FETCHED[one.width]), InputSlot,
                AlignedByteOffset: once(4) ? 4 * roll(6) : D3D10_APPEND_ALIGNED_ELEMENT,
                InputSlotClass: rate === null ? 0 : 1, InstanceDataStepRate: rate ?? 0 };
        });
        const some = (/** @type {number} */ length)=>Uint8Array.from({ length }, ()=>roll(256));
        const streams = STREAMS.map(()=>some(2048));
        const constants = CONSTANTS.map(()=>some(128));
        const order = new Uint8Array(Uint16Array.from({ length: 64 }, ()=>roll(12)).buffer);
        const described = { Width: SIDE, Height: SIDE, MipLevels: 1, ArraySize: 1,
            Format: F.R8G8B8A8_UNORM, SampleDesc: { Count: 1, Quality: 0 }, Usage: 0,
            BindFlags: 0x28, CPUAccessFlags: 0, MiscFlags: 0 };
        for (const side of sides)
        {
            side.shader(VERTEX, codes[0], false);
            side.shader(PIXEL, codes[1], true);
            side.layout(LAYOUT, elements, codes[0]);
            side.texture(IMAGE, 'image', described);
            side.target(TARGET, { of: IMAGE, depth: false, desc: null, whole: described });
            side.texture(TEXTURE, 'read', described);
            side.view(VIEW, { of: TEXTURE, desc: null, whole: described });
            side.sampler(SAMPLER, { Filter: 0x15, AddressU: 1, AddressV: 1, AddressW: 1,
                MipLODBias: 0, MaxAnisotropy: 1, ComparisonFunc: 8, BorderColor: [0, 0, 0, 0],
                MinLOD: 0, MaxLOD: 1000 });
            STREAMS.forEach((number, at)=>side.buffer(number, streams[at], 1));
            CONSTANTS.forEach((number, at)=>side.buffer(number, constants[at], 4));
            side.buffer(INDICES, order, 2);
        }
        const play = (/** @type {number[][]} */ ...all)=>sides.forEach(side=>
            side.play(Uint32Array.from(all.flat())));
        play(record('VSSetShader', VERTEX), record('PSSetShader', PIXEL),
            record('IASetInputLayout', LAYOUT), record('IASetPrimitiveTopology', 4),
            record('OMSetRenderTargets', 1, 0, TARGET), record('PSSetShaderResources', 0, 1, VIEW),
            record('PSSetSamplers', 0, 1, SAMPLER), record('VSSetConstantBuffers', 0, 2,
                ...CONSTANTS.slice(0, 2)), record('PSSetConstantBuffers', 2, 1, CONSTANTS[2]),
            record('IASetIndexBuffer', INDICES, F.R16_UINT, 2 * roll(8)),
            record('RSSetViewports', 1, 0, 0, SIDE, SIDE, bits(0), bits(1)));
        for (let times = 0; times < 6; times++)
        {
            play(record('IASetVertexBuffers', 0, 4, ...STREAMS, ...STREAMS.map(()=>
                (once(10) ? 0 : 4 * (4 + roll(12)))), ...STREAMS.map(()=>4 * roll(9))),
            pick([()=>record('Draw', 3, roll(4)), ()=>record('DrawIndexed', 6, roll(4), roll(3)),
                ()=>record('DrawInstanced', 3, 1 + roll(4), roll(3), roll(4)),
                ()=>record('DrawIndexedInstanced', 6, 1 + roll(4), roll(4), roll(3), roll(4))])());
        }
        const [asked, drawn] = [seen[0](await sides[0].frame()), seen[1](await sides[1].frame())];
        assert.deepEqual(drawn, asked, `seed ${seed}: ${vertex}\n${pixel}`);
        drew += drawn.filter(one=>one.draw).length;
        const [lines, own] = sides.map(({ said })=>[...new Set(said)].sort());
        assert.deepEqual(own, lines, `seed ${seed}: what is said`);
        sides.forEach(side=>assert.deepEqual(side.gpu.errors, [], `seed ${seed}`));
    }
    assert.ok(drew > ROUNDS * 3, `${drew} draws`);
});
