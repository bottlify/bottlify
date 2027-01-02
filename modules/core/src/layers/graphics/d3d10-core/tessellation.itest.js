/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of draws through the tessellator: seeded random programs of patches by every domain,
 * indexed, of instances and by counts the GPU has, drawn or through a geometry shader or streamed
 * out, down the JavaScript renderer and down the core in Rust. What each pass is, is given and is
 * told, and what is drawn of it, is alike.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { D3D11_RESOURCE_MISC, DXGI_FORMAT } from '../d3d10/constants.js';
import { SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import {
    add, assemble, cb, colouredPixelShader, colouredVertexShader, dclConstantBuffer,
    dclHsForkPhaseInstanceCount, dclInput, dclInputControlPointCount, dclOutput,
    dclOutputControlPointCount, dclOutputSiv, dclResource, dclTemps, dclTessDomain,
    dclTessOutputPrimitive, dclTessPartitioning, forkPhaseHullShader, hsDecls, hsForkPhase,
    indexedBy, ld, lerpQuadDomainShader, lu, mad, mov, mul, o, passQuadHullShader, quadDomainShader,
    quadHullShader, r, ret, t, vDomain, vForkInstanceID, solidPixelShader, vicp,
} from '../d3d10/shader-fixtures.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from '../d3d10/sm4.js';
import { clearsAsSeen } from './drawn.fixture.js';
import { handsOn } from './handing.fixture.js';
import { diceOf } from './random-shaders.fixture.js';
import { rustLive } from './rust-shaders.fixture.js';
import { bits, inJavaScript, inRust, record } from './two-sides.fixture.js';

const ROUNDS = 120;
const SIDE = 8;
const F = DXGI_FORMAT;
const ARGUMENTS = { MiscFlags11: D3D11_RESOURCE_MISC.DRAWINDIRECT_ARGS, StructureByteStride: 0 };
/** D3D11_BIND_UNORDERED_ACCESS. */
const UNORDERED = 0x80;

const POSITION = { name: 'SV_Position', systemValue: SYSTEM_VALUE.POSITION, register: 0 };
const COLOR = { name: 'COLOR', register: 1 };
const TEXTURE = dclResource(0, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.FLOAT);
/** @param {readonly [string, number, number][]} all  a name, its index and its value */
const factors = all=>all.map(([name, index, systemValue], register)=>({ name, index, systemValue,
    register, mask: 1 }));
const TRIANGLE = factors([0, 1, 2].map(at=>/** @type {[string, number, number]} */ (
    ['SV_TessFactor', at, SYSTEM_VALUE.TRI_EDGE_TESSFACTOR])).concat([['SV_InsideTessFactor', 0,
    SYSTEM_VALUE.TRI_INSIDE_TESSFACTOR]]));
const LINES = factors([['SV_TessFactor', 0, SYSTEM_VALUE.LINE_DENSITY_TESSFACTOR],
    ['SV_TessFactor', 1, SYSTEM_VALUE.LINE_DETAIL_TESSFACTOR]]);

/** A hull shader that hands its points on, its factors out of a constant and a texture; and the
 * domain shader of its points, moved by a constant and painted by a texture.
 * @param {number} domain  1 of lines, 2 of triangles @param {number} points
 * @param {any[]} patchConstants @param {number} output @param {number} partitioning */
const handing = (domain, points, patchConstants, output, partitioning)=>({ points,
    hull: assemble({ kind: SHADER_KIND.HULL, major: 5, inputs: [POSITION, COLOR],
        outputs: [POSITION, COLOR], patchConstants, instructions: [hsDecls(),
            dclConstantBuffer(0, 1), TEXTURE, dclInputControlPointCount(points),
            dclOutputControlPointCount(points), dclTessDomain(domain),
            dclTessPartitioning(partitioning), dclTessOutputPrimitive(output), hsForkPhase(),
            dclHsForkPhaseInstanceCount(patchConstants.length), dclTemps(2),
            mov(r(0, 'x'), vForkInstanceID('x')), mov(r(1), lu(0, 0, 0, 0)), ld(r(1), r(1), t(0)),
            add(r(1, 'x'), r(1, 'xxxx'), cb(0, 0, 'xxxx')),
            mov(indexedBy(o(0, 'x'), r(0, 'x')), r(1, 'xxxx')), ret()] }),
    domain: assemble({ kind: SHADER_KIND.DOMAIN, major: 5, inputs: [POSITION, COLOR],
        patchConstants, outputs: [{ ...POSITION, name: 'SV_POSITION' }, COLOR],
        instructions: [dclConstantBuffer(1, 2), TEXTURE, dclTessDomain(domain),
            dclInput(vDomain('xy')), dclOutputSiv(o(0), SYSTEM_VALUE.POSITION),
            dclOutput(o(1)), dclTemps(2), mul(r(0), vicp(0, 0), vDomain('xxxx')),
            mad(r(0), vicp(1, 0), vDomain('yyyy'), r(0)), add(o(0), r(0), cb(1, 1)),
            mov(r(1), lu(0, 0, 0, 0)), ld(r(1), r(1), t(0)),
            mad(o(1), vicp(1, 1), vDomain('xxxx'), r(1)), ret()] }) });

const STAGES = /** @type {const} */ (['HS', 'DS']);
/** Each of several hull shaders, which hand it other registers. */
const [QUAD, LERPED] = [quadDomainShader(), lerpQuadDomainShader()];
/** Hull and domain shaders, and the points of a patch. */
const PAIRS = [
    { points: 1, hull: quadHullShader({ factor: 3, output: 3 }), domain: QUAD },
    { points: 1, hull: quadHullShader({ factor: 2.5, partitioning: 3, output: 4 }),
        domain: LERPED },
    { points: 1, hull: quadHullShader({ factor: 4, partitioning: 2, output: 1 }),
        domain: QUAD },
    { points: 1, hull: forkPhaseHullShader(), domain: QUAD },
    { points: 4, hull: passQuadHullShader({ factors: [1, 2, 3, 4, 5, 6], output: 3 }),
        domain: LERPED },
    handing(2, 3, TRIANGLE, 3, 4), handing(1, 2, LINES, 2, 1), handing(2, 3, TRIANGLE, 1, 1),
];
const ELEMENTS = ['POSITION', 'COLOR'].map((SemanticName, at)=>({ SemanticName, SemanticIndex: 0,
    Format: F.R32G32B32A32_FLOAT, InputSlot: at, AlignedByteOffset: 0, InputSlotClass: at,
    InstanceDataStepRate: at }));
/** A vertex's position, streamed out. */
const STREAMED = { drawn: 0, strides: [16], entries: [{ Stream: 0, SemanticName: 'SV_POSITION',
    SemanticIndex: 0, StartComponent: 0, ComponentCount: 4, OutputSlot: 0 }] };

const came = { divided: 0, through: 0, streamed: 0, indirect: 0, refused: 0 };

/** @param {(make: (side: any, number: number) => void) => number} both
 * @param {ReturnType<typeof diceOf>} dice */
function worldOf(both, dice){
    const { roll } = dice;
    const bytes = (/** @type {number} */ length)=>Uint8Array.from({ length }, ()=>roll(256));
    const floats = (/** @type {number} */ length)=>new Uint8Array(Float32Array.from({ length },
        ()=>roll(40) / 10).buffer);
    const words = (/** @type {number} */ length, /** @type {number} */ most)=>new Uint8Array(
        Uint32Array.from({ length }, ()=>roll(most)).buffer);
    const [vertices, numbers, constants, known, unknown] = [floats(256), new Uint8Array(
        Uint16Array.from({ length: 64 }, ()=>roll(20)).buffer), floats(16), words(16, 13),
    words(16, 13)];
    const IMAGE = { Width: 4, Height: 4, MipLevels: 1, ArraySize: 1, Format: F.R8G8B8A8_UNORM,
        SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags: 8, CPUAccessFlags: 0,
        MiscFlags: 0 };
    const [texels, TARGET] = [bytes(64), { ...IMAGE, Width: SIDE, Height: SIDE, BindFlags: 0x20 }];
    const image = both((side, at)=>side.texture(at, 'read', IMAGE, [{ bytes: texels, pitch: 16 }]));
    const target = both((side, at)=>side.texture(at, 'colour', TARGET));
    const domains = new Map([...new Set(PAIRS.map(({ domain })=>domain))].map(code=>[code,
        both((side, at)=>side.domainShader(at, code))]));
    return {
        vertices: both((side, at)=>side.buffer(at, vertices, 1)),
        indices: both((side, at)=>side.buffer(at, numbers, 2)),
        constants: both((side, at)=>side.buffer(at, constants, 4)),
        known: both((side, at)=>side.buffer(at, known, 0, ARGUMENTS)),
        unknown: both((side, at)=>side.buffer(at, unknown, UNORDERED, ARGUMENTS)),
        into: both((side, at)=>side.buffer(at, new Uint8Array(4096), 0x11)),
        view: both((side, at)=>side.view(at, { of: image, desc: null, whole: IMAGE })),
        target: both((side, at)=>side.target(at, { of: target, desc: null, whole: TARGET })),
        vertex: both((side, at)=>side.shader(at, colouredVertexShader(), false)),
        layout: both((side, at)=>side.layout(at, ELEMENTS, colouredVertexShader())),
        pixel: [colouredPixelShader(), solidPixelShader([1, 0, 0, 1])].map(code=>both((side, at)=>
            side.shader(at, code, true))),
        pairs: PAIRS.map(({ points, hull, domain })=>({ points,
            hull: both((side, at)=>side.hullShader(at, hull)),
            domain: domains.get(domain) ?? 0,
            streamed: both((side, at)=>side.geometry(at, domain, STREAMED)) })),
        through: [1, 2, 3].map(taken=>both((side, at)=>side.geometry(at, handsOn(taken)))),
    };
}

test('patches are divided, drawn and handed on alike on both', async()=>{
    for (let seed = 1; seed <= ROUNDS; seed++)
    {
        const dice = diceOf(seed);
        const { roll, once, pick } = dice;
        const can = { features: [], unclips: false, eleven: true };
        // By the core itself, or as it stands in a device (`live.mjs`).
        const own = seed % 2 === 0 ? inRust(can) : null;
        const sides = [inJavaScript(can), own ?? inJavaScript({ ...can, live: rustLive })];
        const seen = sides.map(()=>clearsAsSeen());
        let last = 0;
        const world = worldOf(make=>{
            const number = own ? own.drawing.name() : ++last;
            sides.forEach(side=>make(side, number));
            return number;
        }, dice);
        const play = (/** @type {number[][]} */ ...records)=>sides.forEach(side=>
            side.play(Uint32Array.from(records.flat())));
        play(record('VSSetShader', world.vertex), record('IASetInputLayout', world.layout),
            record('RSSetViewports', 1, 0, 0, SIDE, SIDE, bits(0), bits(1)),
            record('IASetIndexBuffer', world.indices, F.R16_UINT, 0));
        sides.forEach(side=>STAGES.forEach(stage=>{
            side.setStage(stage, 'ConstantBuffers', 0, [world.constants, world.constants]);
            side.setStage(stage, 'ShaderResources', 0, [world.view]);
        }));
        // After what it has, each time.
        sides.forEach(side=>side.streamTo([world.into], [-1]));
        for (let frame = 0; frame < 2; frame++)
        {
            for (let draw = 0; draw < 8; draw++)
            {
                const at = roll(PAIRS.length);
                const { points, hull, domain, streamed } = world.pairs[at];
                // Of other patches than the hull shader takes, or with one of the two missing.
                const odd = roll(12);
                const bound = [odd === 1 ? 0 : hull, odd === 2 ? 0 : domain];
                sides.forEach(side=>STAGES.forEach((stage, which)=>
                    side.setStage(stage, 'Shader', 0, [bound[which]])));
                const how = roll(5);
                const taken = [3, 3, 1, 3, 3, 3, 2, 1][at];
                const geometry = how === 0 ? world.through[taken - 1] : how === 1 ? streamed : 0;
                play(record('OMSetRenderTargets', 1, 0, world.target),
                    record('PSSetShader', pick(world.pixel)), record('GSSetShader', geometry),
                    record('IASetPrimitiveTopology', 32 + points + (odd === 0 ? 1 : 0)),
                    record('IASetVertexBuffers', 0, 2, world.vertices, world.vertices, 16,
                        once(2) ? 16 : 32, 0, 16 * roll(3)));
                const [count, first, instances] = [roll(14), roll(5), roll(4)];
                const draws = [()=>play(record('Draw', count, first)),
                    ()=>play(record('DrawInstanced', count, instances, first, roll(3))),
                    ()=>play(record('DrawIndexed', count, first, roll(3))),
                    ()=>play(record('DrawIndexedInstanced', count, instances, first, 2, 1)),
                    ()=>{
                        const [indexed, from, place] = [once(2), pick([world.known,
                            world.unknown]), 4 * roll(8)];
                        sides.forEach(side=>side.drawIndirect(indexed, from, place));
                        came.indirect++;
                    }];
                pick(draws)();
                came.refused += odd < 3 ? 1 : 0;
                came.through += how === 0 ? 1 : 0;
                came.streamed += how === 1 ? 1 : 0;
            }
            const [asked, drawn] = [seen[0](await sides[0].frame()),
                seen[1](await sides[1].frame())];
            const when = `seed ${seed}, frame ${frame}`;
            drawn.forEach((one, at)=>assert.deepEqual(one, asked[at],
                `${when}, ${at} of ${asked.length}`));
            assert.equal(drawn.length, asked.length, when);
            came.divided += drawn.filter(one=>one.draw).length;
        }
        const [lines, told] = sides.map(({ said })=>[...new Set(said.map(
            (/** @type {string} */ one)=>one.replace(/^lost: /, '')))].sort());
        sides.forEach(side=>assert.deepEqual(side.gpu.errors, [], `seed ${seed}`));
        assert.deepEqual(told, lines, `seed ${seed}: what is said`);
    }
});

test('the programs divided patches, in every way there is', ()=>{
    for (const [what, times] of Object.entries(came))
    {
        assert.ok(times > ROUNDS / 2, `${what}: ${times}`);
    }
});
