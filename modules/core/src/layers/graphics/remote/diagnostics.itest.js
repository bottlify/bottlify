/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { D3DCLEAR, D3DRS } from '../d3d8/constants.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3D_OK } from '../d3d9/constants.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { D3D10_DRIVER_TYPE, D3D10_SDK_VERSION, S_OK } from '../d3d10/constants.js';
import { defaultSwapChainDesc } from '../d3d10/dxgi.js';
import { createDirect3D10 } from '../d3d10/root.js';
import { GL } from '../opengl/constants.js';
import { createGpuRenderer } from '../opengl/gpu.js';
import { createOpenglRoot } from '../opengl/root.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { SAID_STRINGS, createReceiver, createSender } from './channel.js';
import { playedDirect3D10, recordedDirect3D10 } from './d3d10.js';
import { playedDirect3D, recordedDirect3D } from './direct3d.js';
import { playedOpengl, recordedOpengl } from './opengl.js';
import { guestMemory } from './played-fixtures.js';
import { SAMPLE_WORDS, placeRings } from './ring.js';

/**
 * @param {string} api @param {Awaited<ReturnType<typeof guestMemory>>} memory
 * @param {ReturnType<typeof createSender>} sender @param {number} textures
 */
function program(api, { shared, storage }, sender, textures){
    const { borrower, guest, holdPages } = shared;
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    const drawing = { ...deviceRooms(), backend, borrower, writeBack: shared.raw.setBytes,
        createSampler: (/** @type {object} */ descriptor)=>({ kind: 'sampler', descriptor }) };
    if (api === 'OpenGL')
    {
        const played = playedOpengl(createOpenglRoot, { ...drawing, run: shared.borrowing,
            backend: ()=>backend, createRenderer: createGpuRenderer });
        const device = recordedOpengl(createOpenglRoot, { ...deviceRooms(), run: shared.run,
            guest }, sender, holdPages);
        const context = device.CreateContext({});
        context.attach({ width: 8, height: 8 });
        return { played, device, present(){
            context.glClear(GL.COLOR_BUFFER_BIT);
            device.Swap(context);
            return device.Present();
        } };
    }
    if (api === 'D3D10' || api === 'D3D11')
    {
        const played = playedDirect3D10(createDirect3D10, drawing);
        const root = recordedDirect3D10(createDirect3D10, { ...deviceRooms(), guest: storage,
            holdPages }, sender);
        const desc = defaultSwapChainDesc();
        desc.bufferDesc.width = desc.bufferDesc.height = 8;
        desc.outputWindow = 1;
        if (api === 'D3D11')
        {
            /** @type {any} */
            const made = { wantDevice: true, wantContext: true, wantSwapChain: true };
            assert.equal(root.CreateDeviceAndSwapChain11(null, 1, null, 0, null, desc, made), S_OK);
            return { played, device: made.device, present: ()=>made.swapChain.Present(0, 0) };
        }
        /** @type {{ device?: any }} */
        const made = {};
        /** @type {{ swapChain?: any }} */
        const chain = {};
        assert.equal(root.CreateDeviceAndSwapChain(null, D3D10_DRIVER_TYPE.HARDWARE, null,
            0, D3D10_SDK_VERSION, desc, chain, made), S_OK);
        return { played, device: made.device, present: ()=>chain.swapChain.Present(0, 0) };
    }
    const factory = api === 'D3D9' ? createDirect3D9 : createDirect3D8;
    const played = playedDirect3D(factory, drawing);
    const root = recordedDirect3D(factory, { ...deviceRooms(), guest, holdPages,
        watchWrites: null, allocate: storage.allocate }, sender);
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(root.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, out), D3D_OK);
    const device = out.device;
    for (let index = 0; index < textures; index++)
    {
        assert.equal(device.CreateTexture(4, 4, 1, 0, D3DFMT.A8R8G8B8, D3DPOOL.MANAGED, {}),
            D3D_OK);
    }
    return { played, device, present(){
        for (let index = 0; index < 1000; index++)
        {
            device.SetRenderState(D3DRS.LIGHTING, index & 1);
        }
        device.Clear(0, null, D3DCLEAR.TARGET, 0, 1, 0);
        return device.Present();
    } };
}

for (const api of ['D3D9', 'D3D8', 'D3D10', 'D3D11', 'OpenGL'])
{
    for (const large of [true, false])
    {
        const size = large ? 'multipart' : 'single-part';
        test(`${api} ${size} diagnostics keep new and repeated shapes across presents`,
            t=>reports(t, api, large));
    }
}

/**
 * @param {import('node:test').TestContext} t @param {string} api @param {boolean} large
 */
async function reports(t, api, large){
    const memory = await guestMemory();
    const { run, borrowing, lent } = memory.shared;
    const rings = placeRings(run, { calls: 64 << 10, replies: large ? 8 << 10 : 16 << 10 });
    let gathered = 0;
    const sender = createSender({ rings, lending: lent, framesAhead: 0, later: ()=>{},
        whileFull: ()=>receiver.take(), run: { ...run, place(size){
            gathered = size;
            return run.place(size);
        } } });
    assert.equal(gathered, 8 * SAMPLE_WORDS, 'only the figures at open');
    gathered = 0;
    const textures = large ? 64 : 0;
    const { played, device, present } = program(api, memory, sender, textures);
    /** @type {any} */
    let expected = null;
    /** @type {{ purpose: string, bytes: number, site?: string }[] | undefined} */
    let buffers;
    const receiver = createReceiver({ rings, run: borrowing, serve: false,
        played: { ...played, play(call){
            const answer = played.play(call);
            if (call.m === 'diagnostics')
            {
                if (buffers)
                {
                    answer.buffers = buffers;
                }
                // Replay fills in the time later, after this answer has left.
                expected = structuredClone(answer);
            }
            return answer;
        } } });
    t.after(async()=>{
        sender.close();
        await new Promise(resolve=>receiver.close(()=>resolve(undefined)));
        borrowing.close();
        run.close();
    });
    const ask = async(show = true)=>{
        const shown = show ? present() : undefined;
        assert.deepEqual(device.diagnostics(), expected);
        sender.flush();
        await receiver.playedThrough();
        await sender.answered();
        await shown;
    };
    await ask();
    await ask();
    if (api === 'D3D9' || api === 'D3D8')
    {
        assert.equal(expected.textureRecords.length, textures);
        assert.equal(typeof expected.recentFrames[0].replayMs, 'number');
    }
    // The optional buffer list outgrows the ring and the table of numbered strings.
    buffers = Array.from({ length: large ? SAID_STRINGS + 1 : 1 },
        (_, n)=>({ purpose: `texture ${n}`, bytes: n }));
    await ask(false);
    await ask();
    buffers[buffers.length - 1].site = 'renderer';
    await ask();
    buffers = undefined;
    await ask();
    const report = device.diagnostics();
    assert.deepEqual(report, expected);
    assert.equal(report.frames, 5);
    assert.equal(sender.received().diagnostics, 6);
    assert.equal(sender.received().presented, 5);
    assert.ok(large ? gathered > rings.replies.data.length : gathered === 0);
}
