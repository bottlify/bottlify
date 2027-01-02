/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the program let go of and something else holds yet: a texture by its view, an object by what
 * is bound, a buffer by its swap chain, and all a command list recorded. It is there, and its
 * number is no other's, till that lets go too.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DXGI_FORMAT, IID, S_OK } from '../d3d10/constants.js';
import { SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import { assemble, cb, dclConstantBuffer, dclOutput, mov, o,
    passThroughVertexShader, ret, solidPixelShader } from '../d3d10/shader-fixtures.js';
import { boundAtDraws } from '../webgpu/internal/bound-at-draws.fixture.js';
import { rustLive } from './rust-shaders.fixture.js';
import { inJavaScript } from './two-sides.fixture.js';

const [SEEN, TARGET, DEPTH] = [8, 0x20, 0x40];
const ELEMENTS = [{ SemanticName: 'POSITION', SemanticIndex: 0,
    Format: DXGI_FORMAT.R32G32B32A32_FLOAT, InputSlot: 0, AlignedByteOffset: 0, InputSlotClass: 0,
    InstanceDataStepRate: 0 }];

/** @param {number} Format @param {number} BindFlags */
const described = (Format, BindFlags)=>({ Width: 16, Height: 16, MipLevels: 1, ArraySize: 1, Format,
    SampleDesc: { Count: 1, Quality: 0 }, Usage: 0, BindFlags, CPUAccessFlags: 0, MiscFlags: 0 });

/** A device, and what makes its objects by a method's name. @param {boolean} eleven */
function deviceOf(eleven){
    const side = inJavaScript({ features: [], unclips: false, eleven, live: rustLive });
    return { ...side, context: side.context ?? side.device,
        /** @param {string} method @param {any[]} args */
        made: (method, ...args)=>{
            const held = /** @type {any} */ ({});
            assert.equal(side.device[method](...args, held), S_OK, method);
            return held.shader ?? held.view ?? held.resource ?? held.layout ?? held.context;
        } };
}
/** The number the next object made has: the last that came free, if one is. @param {any} side */
const nextOf = ({ made })=>{
    const one = made('CreateBuffer', { ByteWidth: 16, Usage: 0, BindFlags: 1, CPUAccessFlags: 0,
        MiscFlags: 0 }, null);
    const number = one.drawnAs;
    one.release();
    return number;
};

/** A program's whole drawing into a colour and a depth of its own. @param {any} side */
function drawing(side){
    const { made, context } = side;
    const code = passThroughVertexShader();
    const colour = made('CreateTexture2D', described(DXGI_FORMAT.R8G8B8A8_UNORM, TARGET), null);
    const depth = made('CreateTexture2D', described(DXGI_FORMAT.D32_FLOAT, DEPTH), null);
    const all = { colour, depth, target: made('CreateRenderTargetView', colour, null),
        over: made('CreateDepthStencilView', depth, null),
        vertex: made('CreateVertexShader', code), pixel: made('CreatePixelShader',
            solidPixelShader([1, 0, 0, 1])), layout: made('CreateInputLayout', ELEMENTS, code),
        stream: made('CreateBuffer', { ByteWidth: 96, Usage: 0, BindFlags: 1, CPUAccessFlags: 0,
            MiscFlags: 0 }, null) };
    context.VSSetShader(all.vertex);
    context.PSSetShader(all.pixel);
    context.IASetInputLayout(all.layout);
    context.IASetPrimitiveTopology(4);
    context.IASetVertexBuffers(0, [all.stream], [16], [0]);
    context.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: 16, Height: 16, MinDepth: 0,
        MaxDepth: 1 }]);
    context.OMSetRenderTargets([all.target], all.over);
    return all;
}
/** The draws that came to the GPU. @param {any} side */
const drawsOf = ({ gpu })=>gpu.count('draw');

for (const eleven of [false, true])
{
    const whose = `Direct3D ${eleven ? 11 : 10}`;
    test(`a texture let go of is its view's, ${whose}`, ()=>{
        const side = deviceOf(eleven);
        const texture = side.made('CreateTexture2D', described(DXGI_FORMAT.R8G8B8A8_UNORM,
            SEEN), null);
        const view = side.made('CreateShaderResourceView', texture, null);
        const number = texture.drawnAs;
        texture.release();
        assert.notEqual(nextOf(side), number);
        // The view gives it to the program again, and then is let go of first.
        const held = /** @type {any} */ ({});
        view.GetResource(held);
        view.release();
        assert.notEqual(nextOf(side), number);
        held.resource.release();
        const free = [side.made('CreateTexture2D', described(DXGI_FORMAT.R8G8B8A8_UNORM, SEEN),
            null), side.made('CreateTexture2D', described(DXGI_FORMAT.R8G8B8A8_UNORM, SEEN),
            null)].map(one=>one.drawnAs);
        assert.ok(free.includes(number), `${number} is free: ${free}`);
        assert.deepEqual(side.said, []);
    });

    test(`a depth view let go of as it is bound, and its texture made again, ${whose}`,
        async()=>{
            const side = deviceOf(eleven);
            const { context, made } = side;
            const all = drawing(side);
            context.Draw(3, 0);
            // The frame is not gone; then it is, and the binding is as it was.
            for (const gone of [false, true])
            {
                gone && await side.frame();
                const number = all.over.drawnAs;
                all.over.release();
                all.depth.release();
                // Direct3D 11 keeps what is bound, and Direct3D 10 takes it from there.
                eleven ? assert.notEqual(nextOf(side), number) : nextOf(side);
                all.depth = made('CreateTexture2D', described(DXGI_FORMAT.D32_FLOAT, DEPTH),
                    null);
                context.Draw(3, 0);
                all.over = made('CreateDepthStencilView', all.depth, null);
                context.OMSetRenderTargets([all.target], all.over);
                context.Draw(3, 0);
            }
            await side.frame();
            await side.frame();
            assert.equal(drawsOf(side), 5);
            assert.deepEqual(side.gpu.errors, []);
            assert.deepEqual(side.said, []);
        });
}

test(`what is bound is there though the program let go of it, the core, Direct3D 11`, async()=>{
    const side = deviceOf(true);
    const all = drawing(side);
    const numbers = Object.values(all).map(one=>one.drawnAs);
    Object.values(all).forEach(one=>one.release());
    assert.ok(!numbers.includes(nextOf(side)));
    side.context.Draw(3, 0);
    await side.frame();
    assert.equal(drawsOf(side), 1);
    side.context.ClearState();
    await side.frame();
    assert.ok(numbers.includes(nextOf(side)));
    assert.deepEqual(side.gpu.errors, []);
    assert.deepEqual(side.said, []);
});

test(`what a command list recorded is there till it is played and let go of, the core`,
    async()=>{
        const side = deviceOf(true);
        const deferred = side.made('CreateDeferredContext', 0);
        const all = drawing({ ...side, context: deferred });
        deferred.Draw(3, 0);
        const held = /** @type {any} */ ({});
        assert.equal(deferred.FinishCommandList(false, held), S_OK);
        const numbers = Object.values(all).map(one=>one.drawnAs);
        Object.values(all).forEach(one=>one.release());
        for (let times = 0; times < 2; times++)
        {
            assert.ok(!numbers.includes(nextOf(side)));
            side.context.ExecuteCommandList(held.list, false);
            await side.frame();
        }
        assert.equal(drawsOf(side), 2);
        held.list.release();
        await side.frame();
        await side.frame();
        assert.ok(numbers.includes(nextOf(side)), 'they are gone with it');
        assert.deepEqual(side.gpu.errors, []);
        assert.deepEqual(side.said, []);
    });

test('a command list of a context that kept its bindings is drawn with them and holds them',
    async()=>{
        const side = deviceOf(true);
        const deferred = side.made('CreateDeferredContext', 0);
        const all = drawing({ ...side, context: deferred });
        const held = /** @type {any} */ ({});
        assert.equal(deferred.FinishCommandList(true, held), S_OK);
        held.list.release();
        deferred.Draw(3, 0);
        assert.equal(deferred.FinishCommandList(false, held), S_OK);
        const numbers = Object.values(all).map(one=>one.drawnAs);
        const counts = Object.values(all).map(one=>one.refCount);
        for (let times = 0; times < 2; times++)
        {
            side.context.ExecuteCommandList(held.list, false);
            await side.frame();
            assert.deepEqual(Object.values(all).map(one=>one.refCount), counts);
        }
        assert.equal(drawsOf(side), 2);
        Object.values(all).forEach(one=>one.release());
        side.context.ExecuteCommandList(held.list, false);
        await side.frame();
        assert.equal(drawsOf(side), 3);
        held.list.release();
        await side.frame();
        await side.frame();
        assert.ok(numbers.includes(nextOf(side)), 'they are gone with it');
        assert.deepEqual(side.gpu.errors, []);
        assert.deepEqual(side.said, []);
    });

/**
 * A chain of one buffer, and a name for what is made of it. @param {boolean} eleven
 */
function shownBy(eleven){
    const side = deviceOf(eleven);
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

for (const eleven of [false, true])
{
    test(`a chain's buffer given back and asked for again is there, the core, Direct3D ${
        eleven ? 11 : 10}`, ()=>{
        const { device, buffer, target, said, chain } = shownBy(eleven);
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

test('a command list begun with a part of a constant buffer bound draws with that part', async()=>{
    const side = deviceOf(true);
    const deferred = side.made('CreateDeferredContext', 0);
    drawing({ ...side, context: deferred });
    deferred.PSSetShader(side.made('CreatePixelShader', assemble({ kind: SHADER_KIND.PIXEL,
        outputs: [{ name: 'SV_TARGET', register: 0, systemValue: SYSTEM_VALUE.TARGET }],
        instructions: [dclConstantBuffer(0, 1), dclOutput(o(0)), mov(o(0), cb(0, 0)), ret()] })));
    const bytes = Uint8Array.from({ length: 1024 }, (_, at)=>at >> 8);
    const constants = side.made('CreateBuffer', { ByteWidth: bytes.length, Usage: 0, BindFlags: 4,
        CPUAccessFlags: 0, MiscFlags: 0 }, { pSysMem: bytes, SysMemPitch: 0, SysMemSlicePitch: 0 });
    // Its third 256 bytes.
    deferred.PSSetConstantBuffers(0, [constants], [32], [16]);
    const held = /** @type {any} */ ({});
    assert.equal(deferred.FinishCommandList(true, held), S_OK);
    deferred.Draw(3, 0);
    assert.equal(deferred.FinishCommandList(false, held), S_OK);
    side.context.ExecuteCommandList(held.list, false);
    await side.frame();
    const [groups] = boundAtDraws(side.gpu.calls);
    const read = groups.flat().filter(({ range })=>range?.length === 16)
        .map(({ range })=>[...range]);
    assert.deepEqual(read, [new Array(16).fill(2)]);
    assert.deepEqual(side.said, []);
});
