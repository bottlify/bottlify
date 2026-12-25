/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the pipeline's two keys: over seeded random states, two are one by their words
 * exactly when they are one by the text the pipelines are kept under.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { createDrawState, createPipelineKeys, keptState } from './pipeline-key.js';

/** @param {number} seed @returns {(below: number) => number} */
function random(seed){
    let state = seed;
    return below=>{
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 8) % below;
    };
}

const OBJECTS = Array.from({ length: 3 }, ()=>({}));
const FORMATS = [null, 'rgba8unorm', 'bgra8unorm'];

/** What a step may change of a state, each field on its own. @param {(n: number) => number} next */
const changes = next=>{
    const object = ()=>(next(4) === 0 ? null : OBJECTS[next(3)]);
    return /** @type {Record<string, (state: any) => void>} */ ({
        ...Object.fromEntries(['vertexShader', 'pixelShader', 'inputLayout', 'blendState',
            'depthStencilState', 'rasterizerState', 'hullShader'].map(name=>[name,
            (/** @type {any} */ state)=>{
                state[name] = object();
            }])),
        topology: state=>{
            state.topology = ['triangle-list', 'line-list', 'triangle-strip'][next(3)];
        },
        targets: state=>{
            const count = next(4);
            state.targetFormats.length = state.targetWriteMasks.length = count;
            for (let slot = 0; slot < count; slot++)
            {
                state.targetFormats[slot] = FORMATS[next(3)];
                state.targetWriteMasks[slot] = [0, 15][next(2)];
            }
        },
        depth: state=>{
            state.depthFormat = [null, 'depth32float', 'depth24plus-stencil8'][next(3)];
            state.depthReadOnly = next(4);
        },
        samples: state=>{
            state.sampleMask = [0xffffffff, 1, 0x80000000][next(3)];
            state.sampleCount = [1, 4][next(2)];
        },
        strides: state=>{
            state.strides = Array.from({ length: [0, 3, 32][next(3)] }, ()=>[0, 16][next(2)]);
        },
        index: state=>{
            state.indexFormat = [null, 'uint16', 'uint32'][next(3)];
            state.indirect = next(2) === 0;
        },
        passes: state=>{
            state.layerPass = ['', '0/6', '1/6'][next(3)];
            state.viewportPass = ['', '0/2', '1/2'][next(3)];
        },
        geometry: state=>{
            state.geometry = next(2) === 0 ? null : { shader: OBJECTS[next(3)], stream: next(3) };
        },
        variants: state=>{
            state.vsVariant = ['', '0|||||'][next(2)];
            state.psVariant = ['', '0|||||', '|3||||'][next(3)];
            state.earlyDepth = ['', '<:1', '<:ms'][next(3)];
        },
    });
};

test('states are one by their words exactly when they are by their text', ()=>{
    const keys = createPipelineKeys();
    /** @type {Map<string, any>} */
    const byText = new Map();
    let again = 0;
    for (let seed = 1; seed <= 30; seed++)
    {
        const next = random(seed);
        const state = createDrawState();
        const change = Object.values(changes(next));
        for (let step = 0; step < 20; step++)
        {
            change[next(change.length)](state);
            // What draws without a pixel's tessellation or geometry says one or the other.
            if (state.hullShader)
            {
                state.geometry = null;
            }
            const key = keys.of(state);
            const text = keys.textOf(state);
            assert.equal(key.text, text);
            assert.equal(byText.get(text) ?? key, key, 'one key for one text');
            again += byText.has(text) ? 1 : 0;
            byText.set(text, key);
        }
    }
    assert.ok(again > 50 && byText.size > 300, `${again} met again of ${byText.size}`);
});

test('each part of a state makes another key', ()=>{
    const next = random(7);
    for (const [name, change] of Object.entries(changes(next)))
    {
        const keys = createPipelineKeys();
        const state = createDrawState();
        const seen = new Map();
        for (let step = 0; step < 40; step++)
        {
            change(state);
            seen.set(keys.textOf(state), keys.of(state));
        }
        assert.ok(seen.size > 1, name);
        assert.equal(new Set(seen.values()).size, seen.size, name);
    }
});

test('a full table forgets and finds the same text again', ()=>{
    const keys = createPipelineKeys();
    const state = createDrawState();
    state.vertexShader = OBJECTS[0];
    const { text } = keys.of(state);
    for (let mask = 0; mask < 3000; mask++)
    {
        state.sampleMask = mask;
        keys.of(state);
    }
    state.sampleMask = 0;
    assert.equal(keys.of(state).text, text);
});

test('a state met before makes nothing, and a kept one is not written over', async()=>{
    const keys = createPipelineKeys();
    const state = createDrawState();
    state.targetFormats.push('rgba8unorm');
    state.targetWriteMasks.push(15);
    state.strides = new Array(32).fill(16);
    assert.ok(await bytesPerCall(()=>{
        keys.of(state);
    }) < 8);
    const kept = keptState(state);
    const text = keys.textOf(kept);
    state.targetFormats[0] = null;
    state.targetWriteMasks.length = 0;
    state.strides[0] = 0;
    state.topology = 'line-list';
    assert.equal(keys.textOf(kept), text);
});
