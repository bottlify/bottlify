/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How long a Direct3D 10 or 11 resource's GPU objects live: as long as anything
 * the program can reach is over them - the resource, a view, another device's
 * object of a share, the swap chain - and the frames that read them are not
 * submitted; then they are destroyed, not left to the collector. As in Direct3D, what the program
 * lets go of is gone with the next frame sent, by a Flush or a Present.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { D3D_FEATURE_LEVEL, DXGI_FORMAT, S_OK } from './constants.js';
import { defaultSwapChainDesc } from './dxgi.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { testScratch } from '../../cache/testing.fixture.js';
import { machineHere } from '../remote/drawn-here.fixture.js';

const TARGET = Object.freeze({ Width: 8, Height: 8, MipLevels: 1, ArraySize: 1,
    Format: DXGI_FORMAT.R8G8B8A8_UNORM, SampleDesc: { Count: 1, Quality: 0 }, Usage: 0,
    BindFlags: 0x28, CPUAccessFlags: 0, MiscFlags: 0 });

/** Devices of one root over one GPU, and that GPU's textures. */
function harness(){
    const gpu = createFakeDevice();
    const root = machineHere({ gpu }).createDirect3D10({ backend: createBackend({
        scratches: testScratch, device: gpu.device, queue: gpu.queue, presentTo: ()=>{},
        now: ()=>0 }) });
    const LEVELS = [D3D_FEATURE_LEVEL.LEVEL_11_0];
    return {
        gpu,
        device(){
            /** @type {any} */
            const out = { wantDevice: true, wantContext: true };
            assert.equal(root.CreateDevice11(null, 1, null, 0, LEVELS, out), S_OK);
            return out;
        },
        chain(){
            /** @type {any} */
            const out = { wantDevice: true, wantContext: true, wantSwapChain: true };
            const desc = defaultSwapChainDesc();
            Object.assign(desc.bufferDesc, { width: 8, height: 8 });
            desc.outputWindow = 0x1234;
            assert.equal(root.CreateDeviceAndSwapChain11(null, 1, null, 0, LEVELS, desc, out),
                S_OK);
            return out;
        },
        /** The textures alive on the GPU. */
        alive: ()=>gpu.of('createTexture').filter(call=>!call.texture.destroyed).length,
    };
}

/** @param {any} device @param {object} [desc] */
const target = (device, desc)=>{
    /** @type {any} */
    const made = {};
    assert.equal(device.CreateTexture2D({ ...TARGET, ...desc }, null, made), S_OK);
    return made.resource;
};

/** @param {any} device @param {any} resource */
const viewOf = (device, resource)=>{
    /** @type {any} */
    const made = {};
    assert.equal(device.CreateRenderTargetView(resource, null, made), S_OK);
    return made.view;
};

test('a view keeps the texture it looks at, drawn into and handed out after its last reference',
    async()=>{
        const h = harness();
        const { device, context } = h.device();
        const texture = target(device);
        const view = viewOf(device, texture);
        assert.equal(texture.release(), 0);
        for (let frame = 0; frame < 3; frame++)
        {
            context.ClearRenderTargetView(view, [1, 0, 0, 1]);
            context.Flush();
            await device.idle();
            assert.equal(h.alive(), 1);
        }
        /** @type {any} */
        const again = {};
        view.GetResource(again);
        assert.equal(view.release(), 0);
        context.Flush();
        await device.idle();
        assert.equal(h.alive(), 1, 'the resource the view handed out keeps it as well');
        assert.equal(again.resource.release(), 0);
        context.Flush();
        await device.idle();
        assert.equal(h.alive(), 0);
    });

test('a context keeps what it binds after the program lets go, until it is unbound', async()=>{
    const h = harness();
    const { device, context } = h.device();
    const texture = target(device);
    const view = viewOf(device, texture);
    context.OMSetRenderTargets([view], null);
    texture.release();
    view.release();
    context.Flush();
    await device.idle();
    assert.equal(h.alive(), 1);
    context.OMSetRenderTargets([], null);
    context.Flush();
    await device.idle();
    assert.equal(h.alive(), 0);
});

test('a texture recorded into a frame is destroyed after that frame\'s submit, not before',
    async()=>{
        const h = harness();
        const { device, context } = h.device();
        const texture = target(device);
        const view = viewOf(device, texture);
        context.ClearRenderTargetView(view, [1, 0, 0, 1]);
        view.release();
        texture.release();
        await device.idle();
        assert.equal(h.alive(), 1, 'the frame that clears it is still to be sent');
        context.Flush();
        await device.idle();
        const order = h.gpu.calls.map(call=>call.op).filter(op=>op === 'submit'
            || op === 'destroyTexture');
        assert.deepEqual(order, ['submit', 'destroyTexture']);
    });

test('a shared texture lives as long as the last device\'s object over it, whoever made it',
    async()=>{
        const h = harness();
        const maker = h.device();
        const other = h.device();
        const texture = target(maker.device, { MiscFlags: 0x2 });
        /** @type {any} */
        const handle = {};
        assert.equal(texture.GetSharedHandle(handle), S_OK);
        /** @type {any} */
        const opened = {};
        assert.equal(other.device.OpenSharedResource(handle.handle, opened), S_OK);
        texture.release();
        maker.context.release();
        assert.equal(maker.device.release(), 0);
        await maker.device.idle();
        assert.equal(h.alive(), 1, 'the device that made it is gone, and it is not');
        const view = viewOf(other.device, opened.resource);
        other.context.ClearRenderTargetView(view, [0, 1, 0, 1]);
        other.context.Flush();
        await other.device.idle();
        assert.deepEqual(h.gpu.errors, []);
        view.release();
        opened.resource.release();
        other.context.Flush();
        await other.device.idle();
        assert.equal(h.alive(), 0);
    });

test('a swap chain\'s buffers go as it is resized, one a view still names when the view does',
    async()=>{
        const h = harness();
        const { device, context, swapChain } = h.chain();
        /** @type {any} */
        const held = {};
        assert.equal(swapChain.GetBuffer(0, '{6F15AAF2-D208-4E89-9AB4-489535D34F9C}', held), S_OK);
        const view = viewOf(device, held.buffer);
        assert.equal(held.buffer.release(), 0);
        for (const side of [16, 32, 64])
        {
            assert.equal(swapChain.ResizeBuffers(1, side, side, 0, 0), S_OK);
            assert.equal(swapChain.Present(0, 0), S_OK);
            await device.idle();
            assert.equal(h.alive(), 2, `the newest at ${side}, and the viewed one`);
        }
        view.release();
        context.Flush();
        await device.idle();
        assert.equal(h.alive(), 1);
        swapChain.release();
        context.Flush();
        await device.idle();
        assert.equal(h.alive(), 0);
    });

test('a shared texture and one of the device\'s own are two targets, whatever numbered them',
    async()=>{
        const h = harness();
        const maker = h.device();
        const other = h.device();
        /** @type {any} */
        const handle = {};
        assert.equal(target(maker.device, { MiscFlags: 0x2 }).GetSharedHandle(handle), S_OK);
        /** @type {any} */
        const opened = {};
        assert.equal(other.device.OpenSharedResource(handle.handle, opened), S_OK);
        const own = target(other.device);
        other.context.ClearRenderTargetView(viewOf(other.device, opened.resource), [1, 0, 0, 1]);
        other.context.ClearRenderTargetView(viewOf(other.device, own), [0, 1, 0, 1]);
        other.context.Flush();
        await other.device.idle();
        const cleared = h.gpu.of('beginRenderPass').map(call=>call.descriptor.colorAttachments[0]);
        assert.deepEqual(cleared.map(one=>one.clearValue), [{ r: 1, g: 0, b: 0, a: 1 },
            { r: 0, g: 1, b: 0, a: 1 }]);
        assert.notEqual(cleared[0].view.texture, cleared[1].view.texture);
    });
