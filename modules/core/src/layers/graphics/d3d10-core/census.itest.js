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
import { D3D11_RESOURCE_MISC, DXGI_FORMAT, IID, S_OK } from '../d3d10/constants.js';
import { SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import {
    assemble, colouredPixelShader, colouredVertexShader, dclOutput, dclUavTyped, l, mov, o,
    passThroughVertexShader, ret, storeUavTyped, u,
} from '../d3d10/shader-fixtures.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from '../d3d10/sm4.js';
import { rustCensus, rustLive } from './rust-shaders.fixture.js';
import { inJavaScript } from './two-sides.fixture.js';

const [VERTEX, PIXEL, STREAM, CAST, VIEW, OTHER, IMAGE, COLOUR, AGAIN, FIRST]
    = Array.from({ length: 10 }, (_, at)=>at + 1);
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
    play(record('VSSetShader', VERTEX), record('PSSetShader', PIXEL),
        record('IASetPrimitiveTopology', 4),
        record('IASetVertexBuffers', 0, 1, STREAM, 32, 0),
        record('OMSetRenderTargets', 1, 0, COLOUR), record('Draw', 3, 0));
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
    ]);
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
    context.PSSetShader(made('CreatePixelShader', assemble({ kind: SHADER_KIND.PIXEL, major: 5,
        outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
        instructions: [dclUavTyped(1, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.UINT),
            dclOutput(o(0)), storeUavTyped(u(1), l(0, 0, 0, 0), l(0, 0, 0, 0)),
            mov(o(0), l(0, 0, 0, 0)), ret()] })));
    context.IASetInputLayout(made('CreateInputLayout', ELEMENTS, passThroughVertexShader()));
    // Patches, with no stage that takes them.
    context.IASetPrimitiveTopology(35);
    context.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: 16, Height: 16, MinDepth: 0,
        MaxDepth: 1 }]);
    context.OMSetRenderTargets([made('CreateRenderTargetView', image, null)], null);
    context.DrawInstancedIndirect(counts, 0);
    context.Flush();
    await device.idle();
    const told = said.filter(one=>one.startsWith('the core has not')).map(one=>one.replace(
        'the core has not, frame 0: ', ''));
    assert.deepEqual(told.filter(one=>!one.startsWith('lost')), ['a draw whose counts a buffer has',
        'a draw through the tessellator', 'a shader that writes through views']);
});

/**
 * A chain of one buffer, and a name for what is made of it. @param {any} live
 * @param {boolean} eleven
 */
function shownBy(live, eleven){
    const side = inJavaScript({ features: [], unclips: false, eleven, live });
    const { device } = side;
    const held = /** @type {any} */ ({});
    assert.equal(device.factory().CreateSwapChain(device, { bufferDesc: { width: 16, height: 16,
        refreshRate: { numerator: 60, denominator: 1 }, format: DXGI_FORMAT.R8G8B8A8_UNORM,
        scanlineOrdering: 0, scaling: 0 }, sampleDesc: { count: 1, quality: 0 },
    bufferUsage: TARGET, bufferCount: 1, outputWindow: 1, windowed: true, swapEffect: 0,
    flags: 0 }, held), S_OK);
    const buffer = ()=>{
        const out = /** @type {any} */ ({});
        assert.equal(held.swapChain.GetBuffer(0, IID.ID3D10Texture2D, out), S_OK);
        return out.buffer;
    };
    const target = (/** @type {any} */ of)=>{
        const out = /** @type {any} */ ({});
        assert.equal(device.CreateRenderTargetView(of, null, out), S_OK);
        return out.view;
    };
    return { ...side, chain: held.swapChain, buffer, target };
}

for (const [name, live] of Object.entries({ rustLive, rustCensus }))
{
    for (const eleven of [false, true])
    {
        test(`a chain's buffer given back and asked for again is there, ${name}, Direct3D ${
            eleven ? 11 : 10}`, ()=>{
            const { device, buffer, target, said, chain } = shownBy(live, eleven);
            for (let resized = 0; resized < 2; resized++)
            {
                buffer().release();
                // What is made next has the number of anything gone: a buffer, or a texture the
                // view would then be of.
                const other = /** @type {any} */ ({});
                assert.equal(resized ? device.CreateTexture2D(described(
                    DXGI_FORMAT.R8G8B8A8_UNORM, SEEN), null, other)
                    : device.CreateBuffer({ ByteWidth: 16, Usage: 0, BindFlags: 1,
                        CPUAccessFlags: 0, MiscFlags: 0 }, null, other), S_OK);
                const again = buffer();
                assert.notEqual(again.drawnAs, other.resource.drawnAs);
                const view = target(again);
                again.release();
                view.release();
                const last = buffer();
                target(last).release();
                last.release();
                assert.equal(chain.ResizeBuffers(1, 32, 32, 0, 0), S_OK);
            }
            // One the program has as its chain goes is its own until it gives that back.
            const kept = buffer();
            chain.release();
            const other = /** @type {any} */ ({});
            assert.equal(device.CreateTexture2D(described(DXGI_FORMAT.R8G8B8A8_UNORM, SEEN), null,
                other), S_OK);
            assert.notEqual(kept.drawnAs, other.resource.drawnAs);
            target(kept).release();
            kept.release();
            assert.equal(device.CreateTexture2D(described(DXGI_FORMAT.R8G8B8A8_UNORM, SEEN), null,
                other), S_OK);
            assert.equal(other.resource.drawnAs, kept.drawnAs, 'it is gone, and its number free');
            assert.deepEqual(said, []);
        });
    }
}
