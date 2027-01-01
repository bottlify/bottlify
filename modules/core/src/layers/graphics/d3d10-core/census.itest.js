/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the core has not, counted beside a device in JavaScript (`census.mjs`): each kind is said
 * with its numbers, those after it are met all the same, and the GPU is asked for nothing more.
 * That a program's own answers and draws stay as they were is held by
 * `remote/d3d10-played.itest.js` and `d3d11-played.itest.js`, its count in a report by
 * `graphics-told.itest.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3D10_COMMANDS } from '../d3d10/commands.js';
import { DXGI_FORMAT } from '../d3d10/constants.js';
import {
    colouredPixelShader, colouredVertexShader, triangleGeometryShader,
} from '../d3d10/shader-fixtures.js';
import { rustCensus } from './rust-shaders.fixture.js';
import { inJavaScript } from './two-sides.fixture.js';

const [VERTEX, PIXEL, GEOMETRY, STREAM, CAST, VIEW, OTHER, IMAGE, COLOUR, AGAIN]
    = Array.from({ length: 10 }, (_, at)=>at + 1);
const [SEEN, TARGET] = [8, 0x20];

/** @param {number} Format @param {number} BindFlags */
const described = (Format, BindFlags)=>({ Width: 16, Height: 16, MipLevels: 1, ArraySize: 1, Format,
    SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags, CPUAccessFlags: 0, MiscFlags: 0 });
/** @param {string} name @param {...number} words */
const record = (name, ...words)=>[D3D10_COMMANDS.commandSlot(name), (words.length + 2) * 4,
    ...words];

/** The same calls on a device drawn in JavaScript. @param {any} [live] */
async function played(live){
    const side = inJavaScript({ features: [], unclips: false, live });
    const play = (/** @type {number[][]} */ ...all)=>side.play(Uint32Array.from(all.flat()));
    const F = DXGI_FORMAT;
    const [cast, colour] = [described(F.R32_TYPELESS, SEEN), described(F.R8G8B8A8_UNORM, TARGET)];
    side.texture(CAST, 'cast', cast);
    for (const number of [VIEW, AGAIN])
    {
        side.view(number, { of: CAST, whole: cast, desc: { Format: F.R32_UINT, ViewDimension: 4,
            MostDetailedMip: 0, MipLevels: 1 } });
    }
    side.buffer(STREAM, new Uint8Array(96), 1);
    side.buffer(OTHER, new Uint8Array(96), 1);
    side.copy(OTHER, 0, [0, 0, 0], STREAM, 0,
        { left: 2, top: 0, front: 0, right: 6, bottom: 1, back: 1 });
    side.texture(IMAGE, 'image', colour);
    side.target(COLOUR, { of: IMAGE, depth: false, desc: null, whole: colour });
    side.shader(VERTEX, colouredVertexShader(), false);
    side.shader(PIXEL, colouredPixelShader(), true);
    side.geometry(GEOMETRY, triangleGeometryShader());
    play(record('VSSetShader', VERTEX), record('PSSetShader', PIXEL),
        record('GSSetShader', GEOMETRY), record('IASetPrimitiveTopology', 4),
        record('IASetVertexBuffers', 0, 1, STREAM, 32, 0),
        record('OMSetRenderTargets', 1, 0, COLOUR), record('Draw', 3, 0), record('Draw', 3, 0),
        record('GSSetShader', 0), record('Draw', 3, 0));
    await side.frame();
    return side;
}

test('each thing the core has not is said once with its numbers, and the next is met', async()=>{
    const [own, counted] = [await played(), await played(rustCensus)];
    const told = counted.said.filter(one=>one.startsWith('the core has not'));
    assert.deepEqual(told.map(one=>one.replace('the core has not, frame 0: ', '')), [
        'a view as DXGI format 42 of a texture of DXGI format 39 kept in r32float, bound as 0x8, '
            + 'samples 1; 16x16x1, levels 1',
        'a copy between buffers that begins or ends inside a word; 4 bytes at 2 of 96 to 0 of 96',
        'a draw through a geometry shader']);
    assert.deepEqual(counted.said.filter(one=>!told.includes(one)), own.said);
    const asked = (/** @type {typeof own} */ { gpu })=>gpu.calls.map((/** @type {any} */ { op })=>op);
    assert.deepEqual(asked(counted), asked(own));
});
