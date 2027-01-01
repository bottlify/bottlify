/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the gate of ordinary drawing (`drawing.itest.js`) meets by no chance: objects that come and
 * go, a frame that waits for its pipelines, a frame drawn for long, and every stop at what the core
 * cannot draw yet.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { D3D10_COMMANDS } from '../d3d10/commands.js';
import { DXGI_FORMAT } from '../d3d10/constants.js';
import {
    add, assemble, cb, colouredPixelShader, colouredVertexShader, dclConstantBuffer, dclInput,
    dclOutput, dclOutputSiv, o, passThroughVertexShader, ret, solidPixelShader,
    triangleGeometryShader, v,
} from '../d3d10/shader-fixtures.js';
import { SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import { bits, inJavaScript, inRust, record } from './two-sides.fixture.js';

/** @typedef {import('./two-sides.fixture.js').Side} Side */

const PLAIN = { features: [], unclips: false };
const SIDE = 8;
const [VERTEX, PIXEL, LAYOUT, STREAM, COLOUR, DEPTH, TESTS, OTHER] = [1, 2, 3, 4, 5, 6, 7, 8];
const ELEMENTS = ['POSITION', 'COLOR'].map((SemanticName, at)=>({ SemanticName, SemanticIndex: 0,
    Format: DXGI_FORMAT.R32G32B32A32_FLOAT, InputSlot: 0, AlignedByteOffset: at * 16,
    InputSlotClass: 0, InstanceDataStepRate: 0 }));
/** @param {number} Format @param {number} BindFlags @param {number} [width]
 * @param {number} [ArraySize] */
const described = (Format, BindFlags, width = SIDE, ArraySize = 1)=>({ Width: width, Height: width,
    MipLevels: 1, ArraySize, Format, SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags,
    CPUAccessFlags: 0, MiscFlags: 0 });
const FACE = { StencilFailOp: 1, StencilDepthFailOp: 1, StencilPassOp: 1, StencilFunc: 8 };
/** @param {number} value */
const vertices = value=>new Uint8Array(new Float32Array(24).fill(value).buffer);
const TRIANGLE = record('Draw', 3, 0);

/** One that reads a constant. */
const constantVertexShader = ()=>assemble({ kind: SHADER_KIND.VERTEX,
    inputs: [{ name: 'POSITION', register: 0 }, { name: 'COLOR', register: 1 }],
    outputs: [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 },
        { name: 'COLOR', register: 1 }],
    instructions: [dclConstantBuffer(0, 1), dclInput(v(0)), dclInput(v(1)),
        dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)), add(o(0), v(0), cb(0, 0)),
        add(o(1), v(1), cb(0, 0)), ret()] });

/** A coloured triangle over one target, all of it bound. @param {Side} side */
function scene(side){
    side.texture({ name: 'colour', desc: described(DXGI_FORMAT.R8G8B8A8_UNORM, 32),
        format: 'rgba8unorm', usage: 0x1f });
    side.texture({ name: 'depth', desc: described(DXGI_FORMAT.D32_FLOAT, 64, 16),
        format: 'depth32float', usage: 0x1f });
    side.shader(VERTEX, colouredVertexShader(), false);
    side.shader(PIXEL, colouredPixelShader(), true);
    side.layout(LAYOUT, ELEMENTS, colouredVertexShader());
    side.buffer(STREAM, vertices(0.5), 1);
    side.target(COLOUR, { of: 'colour', depth: false, desc: null, format: 'rgba8unorm' });
    side.target(DEPTH, { of: 'depth', depth: true, desc: null, format: 'depth32float' });
    side.depth(TESTS, { DepthEnable: false, DepthWriteMask: 1, DepthFunc: 2, StencilEnable: false,
        StencilReadMask: 255, StencilWriteMask: 255, FrontFace: FACE, BackFace: FACE });
    play(side, record('VSSetShader', VERTEX), record('PSSetShader', PIXEL),
        record('IASetInputLayout', LAYOUT), record('IASetPrimitiveTopology', 4),
        record('IASetVertexBuffers', 0, 1, STREAM, 32, 0),
        record('OMSetRenderTargets', 1, 0, COLOUR),
        record('RSSetViewports', 1, 0, 0, SIDE, SIDE, bits(0), bits(1)));
}
/** @param {Side} side @param {...number[]} records */
const play = (side, ...records)=>side.play(Uint32Array.from(records.flat()));
/** @param {{ floors?: boolean, delay?: number }} [more] */
function ready(more){
    const side = inRust({ ...PLAIN, ...more });
    scene(side);
    return side;
}

test('every call of the ring is one the core has', ()=>{
    for (const name of Object.keys(D3D10_COMMANDS.COMMANDS))
    {
        const side = inRust(PLAIN);
        const given = ()=>play(side, record(name, 0, 0, 0, 0, 0, 0, 0));
        // A dynamic buffer's storage is in the guest's memory, which the core does not read yet.
        name === 'Buffer.Unmap' ? assert.throws(given, /cannot draw this yet/) : given();
    }
    assert.throws(()=>play(inRust(PLAIN), [97, 8]), /could not have written/);
    assert.throws(()=>play(inRust(PLAIN), [D3D10_COMMANDS.commandSlot('Draw'), 400]),
        /could not have written/);
});

test('an object made under the number of one let go of is the one drawn with', async()=>{
    const side = ready();
    const { drawing, gpu } = side;
    play(side, TRIANGLE);
    const [before] = await side.frame();
    play(side, TRIANGLE);
    // Of the frame that is being made as well: its draws still name what goes.
    for (const number of [STREAM, VERTEX, PIXEL, LAYOUT])
    {
        drawing.letGo(number);
    }
    side.buffer(STREAM, vertices(0.25), 1);
    side.shader(VERTEX, passThroughVertexShader(), false);
    side.shader(PIXEL, solidPixelShader([1, 0, 0, 1]), true);
    side.layout(LAYOUT, ELEMENTS.slice(0, 1), passThroughVertexShader());
    play(side, TRIANGLE);
    const [same, other] = await side.frame();
    assert.deepEqual(same, before);
    assert.notEqual(other.pipeline.vertex, before.pipeline.vertex);
    assert.notDeepEqual(other.streams, before.streams);
    assert.deepEqual(gpu.errors, []);
    assert.equal(gpu.count('destroy'), 1, 'the buffer let go of is destroyed once');
});

test('a frame goes as the last pipeline it waits for is there, and nothing is played meanwhile',
    async()=>{
        const side = ready({ delay: 20 });
        play(side, TRIANGLE);
        const going = side.frame();
        assert.equal(side.gpu.count('submit'), 0);
        assert.throws(()=>play(side, TRIANGLE), /while a frame waits/);
        assert.equal((await going).length, 1);
        assert.equal(side.gpu.count('submit'), 1);
        play(side, TRIANGLE);
        assert.equal(side.drawing.finish(0), undefined, 'one that is there is not waited for');
    });

test('a frame drawn again and again makes nothing and takes no more memory', async()=>{
    const side = ready();
    const constants = new Uint8Array(64).fill(7);
    side.buffer(OTHER, constants, 4);
    const frame = async(/** @type {number} */ at)=>{
        for (let draw = 0; draw < 20; draw++)
        {
            constants[0] = at + draw;
            side.update(OTHER, 0, constants);
            side.update(STREAM, 0, vertices(at + draw));
            side.update(STREAM, 32, vertices(draw).subarray(0, 32));
            play(side, record('VSSetConstantBuffers', 0, 1, OTHER), TRIANGLE);
        }
        assert.equal((await side.frame()).length, 20);
    };
    for (let at = 0; at < 5; at++)
    {
        await frame(at);
    }
    const made = ()=>side.gpu.calls.filter(({ op })=>/^create(?!CommandEncoder)/.test(op)).length;
    const [before, memory] = [made(), side.drawing.memory()];
    for (let at = 0; at < 100; at++)
    {
        await frame(at);
    }
    assert.deepEqual([made(), side.drawing.memory()], [before, memory]);
});

test('a depth image of another size than the targets is left out where nothing tests it',
    async()=>{
        const sides = [inJavaScript(PLAIN), inRust(PLAIN)];
        const drawn = [];
        for (const side of sides)
        {
            scene(side);
            play(side, record('OMSetRenderTargets', 1, DEPTH, COLOUR),
                record('OMSetDepthStencilState', TESTS, 0), TRIANGLE);
            drawn.push(await side.frame());
        }
        assert.deepEqual(drawn[1], drawn[0]);
        assert.equal(drawn[1][0].depth, null);
    });

test('a viewport of Direct3D 11 is of floats, its corner past the edge a whole pixel', async()=>{
    const side = ready({ floors: true });
    play(side, record('Context.RSSetViewports', 1,
        ...[-1.5, 0.25, 4.5, 6, 0, 1].map(bits)), TRIANGLE);
    const [{ viewport, scissor }] = await side.frame();
    assert.deepEqual([viewport, scissor], [[-2, 0.25, 4.5, 6, 0, 1], [0, 0, 3, 7]]);
});

test('what the core cannot draw stops it, by name', ()=>{
    /** @type {[RegExp, (side: Side) => void][]} */
    const stops = [
        [/geometry shader/, side=>{
            side.shader(OTHER, triangleGeometryShader(), false);
            play(side, record('GSSetShader', OTHER), TRIANGLE);
        }],
        [/tessellator/, side=>play(side, record('IASetPrimitiveTopology', 35), TRIANGLE)],
        [/depth buffer of another size/, side=>play(side,
            record('OMSetRenderTargets', 1, DEPTH, COLOUR), TRIANGLE)],
        [/inside a word/, side=>side.update(STREAM, 2, new Uint8Array(4))],
        [/inside a word/, side=>side.update(STREAM, 0, new Uint8Array(3))],
        [/made for something else/, side=>play(side,
            record('VSSetConstantBuffers', 0, 1, STREAM), record('VSSetShader', OTHER), TRIANGLE)],
    ];
    for (const [why, what] of stops)
    {
        const side = ready();
        why.source.startsWith('made') && side.shader(OTHER, constantVertexShader(), false);
        assert.throws(()=>what(side), why);
    }
});
