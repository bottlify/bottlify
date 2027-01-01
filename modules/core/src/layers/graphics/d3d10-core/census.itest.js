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
import { D3D11_RESOURCE_MISC, DXGI_FORMAT, S_OK } from '../d3d10/constants.js';
import { SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import {
    assemble, colouredPixelShader, colouredVertexShader, dclOutput, dclUavTyped, l, mov, o,
    passThroughVertexShader, ret, storeUavTyped, triangleGeometryShader, u,
} from '../d3d10/shader-fixtures.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from '../d3d10/sm4.js';
import { rustCensus } from './rust-shaders.fixture.js';
import { inJavaScript } from './two-sides.fixture.js';

const [VERTEX, PIXEL, GEOMETRY, STREAM, CAST, VIEW, OTHER, IMAGE, COLOUR, AGAIN, FIRST]
    = Array.from({ length: 11 }, (_, at)=>at + 1);
const [SEEN, TARGET] = [8, 0x20];
const ELEMENTS = [{ SemanticName: 'POSITION', SemanticIndex: 0,
    Format: DXGI_FORMAT.R32G32B32A32_FLOAT, InputSlot: 0, AlignedByteOffset: 0, InputSlotClass: 0,
    InstanceDataStepRate: 0 }];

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
    const colour = described(F.R8G8B8A8_UNORM, TARGET);
    const cast = { ...described(F.R32_TYPELESS, SEEN | TARGET),
        SampleDesc: { Count: 4, Quality: 0 } };
    side.texture(CAST, 'cast', cast);
    // As it is kept, and twice as another format, which no samples are carried into.
    for (const [number, Format] of [[FIRST, F.R32_FLOAT], [VIEW, F.R32_UINT], [AGAIN, F.R32_UINT]])
    {
        side.view(number, { of: CAST, whole: cast, desc: { Format, ViewDimension: 6 } });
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
        'a view as DXGI format 42 of a texture of DXGI format 39 kept in r32float, bound as 0x28, '
            + 'samples 4; 16x16x1, levels 1',
        'a copy between buffers that begins or ends inside a word; 4 bytes at 2 of 96 to 0 of 96',
        'a draw through a geometry shader']);
    assert.deepEqual(counted.said.filter(one=>!told.includes(one)), own.said);
    const asked = (/** @type {typeof own} */ { gpu })=>gpu.calls.map((/** @type {any} */ { op })=>op);
    assert.deepEqual(asked(counted), asked(own));
});

test('what else a draw asks for is said beside what it is refused for first', async()=>{
    const { said, device, context } = inJavaScript({ features: [], unclips: false, eleven: true,
        live: rustCensus });
    /** @param {string} method @param {any[]} args */
    const made = (method, ...args)=>{
        const held = /** @type {any} */ ({});
        assert.equal(device[method](...args, held), S_OK, method);
        return held.shader ?? held.view ?? held.resource ?? held.layout;
    };
    const image = made('CreateTexture2D', described(DXGI_FORMAT.R8G8B8A8_UNORM, TARGET), null);
    const counts = made('CreateBuffer', { ByteWidth: 16, Usage: 0, BindFlags: 1, CPUAccessFlags: 0,
        MiscFlags: 0, MiscFlags11: D3D11_RESOURCE_MISC.DRAWINDIRECT_ARGS },
    [{ pSysMem: new Uint8Array(Uint32Array.of(3, 1, 0, 0).buffer) }]);
    context.VSSetShader(made('CreateVertexShader', passThroughVertexShader()));
    context.GSSetShader(made('CreateGeometryShader', triangleGeometryShader()));
    context.PSSetShader(made('CreatePixelShader', assemble({ kind: SHADER_KIND.PIXEL, major: 5,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [dclUavTyped(1, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.UINT),
            dclOutput(o(0)), storeUavTyped(u(1), l(0, 0, 0, 0), l(0, 0, 0, 0)),
            mov(o(0), l(0, 0, 0, 0)), ret()] })));
    context.IASetInputLayout(made('CreateInputLayout', ELEMENTS, passThroughVertexShader()));
    context.IASetPrimitiveTopology(4);
    context.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: 16, Height: 16, MinDepth: 0,
        MaxDepth: 1 }]);
    context.OMSetRenderTargets([made('CreateRenderTargetView', image, null)], null);
    context.DrawInstancedIndirect(counts, 0);
    context.Flush();
    await device.idle();
    const told = said.filter(one=>one.startsWith('the core has not')).map(one=>one.replace(
        'the core has not, frame 0: ', ''));
    assert.deepEqual(told.filter(one=>!one.startsWith('lost')), ['a draw whose counts a buffer has',
        'a draw through a geometry shader', 'a shader that writes through views']);
});
