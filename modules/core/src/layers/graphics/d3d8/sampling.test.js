/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { D3DVERTEXTEXTURESAMPLER0 } from '../d3d9/samplerstates.js';
import { SHADER_KIND } from '../d3d9/shader.js';
import { floatBits } from '../../../system/floats.js';
import { D3DTADDRESS, D3DTSS } from './constants.js';
import { HashedStates } from './statehash.js';
import { createSamplings } from './sampling.js';

/**
 * @param {string} kind @param {number} major @param {number} minor
 * @param {(string | null)[]} of
 */
const shader = (kind, major, minor, of)=>/** @type {any} */ ({ version: { kind, major, minor },
    writesFog: false, samplers: of.map((dimension, index)=>({ index, dimension })) });
const STAGES = new Array(6).fill(null);

const PIXEL = [shader(SHADER_KIND.PIXEL, 3, 0, ['2d', 'cube', '3d']),
    shader(SHADER_KIND.PIXEL, 2, 0, ['2d']),
    shader(SHADER_KIND.PIXEL, 1, 1, STAGES), shader(SHADER_KIND.PIXEL, 1, 4, STAGES)];
const VERTEX = [null, shader(SHADER_KIND.VERTEX, 3, 0, ['2d', '3d']),
    shader(SHADER_KIND.VERTEX, 3, 0, ['3d', '2d']), shader(SHADER_KIND.VERTEX, 2, 0, [])];
/** @param {number} ones @param {object} [shape] @param {'compared' | 'depthRead'} [how] */
const texture = (ones, shape = {}, how = undefined)=>({ ...shape,
    as: { ones, compared: how === 'compared', depthRead: how === 'depthRead' } });
const TEXTURES = [undefined, texture(0), texture(8), texture(14, { cube: true }),
    texture(0, { volume: true }), texture(0, {}, 'compared'),
    texture(0, {}, 'depthRead')];

/** A model whose stages and textures are set in place. */
function machine(){
    /** @type {Map<number, any>} */
    const textures = new Map();
    /** @type {Map<number, HashedStates>} */
    const stages = new Map();
    const stageStates = (/** @type {number} */ stage)=>{
        const states = stages.get(stage) ?? new HashedStates();
        stages.set(stage, states);
        return states;
    };
    return { model: /** @type {any} */ ({ textures, stageStates }), textures, stages, stageStates };
}

const NOTHING = { ones: 0, compared: false, depthRead: false };
const create = ()=>createSamplings({ sampledAsOf: one=>one?.as ?? NOTHING });

/** What a translation takes of a sampling: how far a sampler biases is the draw's own. */
const taken = (/** @type {any} */ sampling)=>JSON.stringify(sampling, (key, value)=>(
    key === 'lodBias' ? true : value));

test('a sampling kept is the one made anew, over seeded textures and sampler states', ()=>{
    let seed = 7;
    const next = (/** @type {number} */ below)=>{
        seed = Math.imul(seed, 1664525) + 1013904223 | 0;
        return (seed >>> 16) % below;
    };
    const { model, textures, stageStates } = machine();
    const kept = create();
    const states = [D3DTSS.ADDRESSU, D3DTSS.ADDRESSV, D3DTSS.ADDRESSW];
    const modes = [D3DTADDRESS.WRAP, D3DTADDRESS.CLAMP, D3DTADDRESS.BORDER,
        D3DTADDRESS.MIRRORONCE];
    const biases = [0, -0, 1.5, -2, 40, NaN, Infinity].map(floatBits);
    const kinds = new Set();
    for (let draw = 0; draw < 20_000; draw++)
    {
        const stage = next(4) === 0 ? D3DVERTEXTEXTURESAMPLER0 + next(2) : next(6);
        switch (next(5))
        {
            case 0:
                textures.set(stage, TEXTURES[next(TEXTURES.length)]);
                break;
            case 1:
                stageStates(stage).set(states[next(3)], modes[next(4)]);
                break;
            case 2:
                stageStates(stage).set(D3DTSS.BORDERCOLOR, next(3) * 0x7f7f7f7f);
                break;
            case 3:
                stageStates(stage).set(D3DTSS.MIPMAPLODBIAS, biases[next(biases.length)]);
                break;
            default:
                stageStates(stage).set(D3DTSS.TEXTURETRANSFORMFLAGS, next(2) * 0x100 + next(3));
        }
        const program = { pixel: PIXEL[next(PIXEL.length)], vertex: VERTEX[next(VERTEX.length)] };
        const answer = kept.samplingOf(model, program);
        assert.equal(taken(answer), taken(kept.samplingMade(model, program)), `draw ${draw}`);
        assert.equal(kept.samplingOf(model, program), answer, 'the same record again');
        kinds.add(answer.key);
    }
    assert.ok(kinds.size > 200, `${kinds.size} kinds met`);
});

test('a program going between two states of its samplers makes nothing a draw', async()=>{
    const { model, textures, stages } = machine();
    const { samplingOf } = create();
    textures.set(0, TEXTURES[2]);
    const program = { pixel: PIXEL[0], vertex: VERTEX[1] };
    const between = [[-0.5, D3DTADDRESS.WRAP], [-1.25, D3DTADDRESS.WRAP],
        [-0.5, D3DTADDRESS.BORDER], [0, D3DTADDRESS.BORDER]].map(([bias, mode])=>
        new HashedStates().set(D3DTSS.MIPMAPLODBIAS, floatBits(bias))
            .set(D3DTSS.ADDRESSU, mode).set(D3DTSS.BORDERCOLOR, 0xff336699));
    let draw = 0;
    const made = await bytesPerCall(()=>{
        stages.set(0, between[draw++ & 3]);
        samplingOf(model, program);
    });
    assert.ok(made < 8, `${made} bytes a draw`);
});
