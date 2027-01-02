/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What GDI draws into a texture is in the texture, and what the GPU drew is what GDI is handed
 * (test_surface_getdc): of a device recorded and played, by the core in Rust and by the JavaScript.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { rustLive } from '../d3d10-core/rust-shaders.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { playedAtOnce } from '../remote/direct3d.js';
import { playedDirect3D10, recordedDirect3D10 } from '../remote/d3d10.js';
import { WIDTHS, guestMemory } from '../remote/played-fixtures.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { DXGI_ERROR_INVALID_CALL, DXGI_FORMAT, S_OK } from './constants.js';
import { createDirect3D10 } from './root.js';
import { NOWHERE, closeSurface, openSurface } from './surface-dc.js';

const GDI_COMPATIBLE = 0x20;
const [RED, GREEN] = [[0, 0, 255, 255], [0, 255, 0, 255]];

/** @param {32 | 64} bits @param {boolean} eleven @param {boolean} rust */
async function rig(bits, eleven, rust){
    const gpu = createFakeDevice({});
    const guest = await guestMemory(bits);
    /** @type {string[]} */
    const said = [];
    const drawing = { ...deviceRooms(), backend: createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 }),
    createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
    gpuDevice: gpu.device, ...rust ? { live: rustLive } : {},
    divergence: (/** @type {string} */ _, /** @type {string} */ detail)=>said.push(detail) };
    const root = recordedDirect3D10(createDirect3D10, { ...deviceRooms(), guest: guest.storage,
        holdPages: guest.shared.holdPages },
    playedAtOnce(playedDirect3D10(createDirect3D10, { ...drawing,
        borrower: guest.shared.borrower, writeBack: guest.shared.raw.setBytes }), guest.shared));
    /** @type {any} */
    const out = { wantDevice: true, wantContext: true, wantSwapChain: false };
    assert.equal(eleven ? root.CreateDeviceAndSwapChain11(null, 1, null, 0, null, null, out)
        : root.CreateDevice(null, 0, null, 0, 29, out), S_OK);
    const { device } = out;
    const context = out.context ?? device;
    const texture = (MiscFlags = GDI_COMPATIBLE)=>{
        /** @type {any} */
        const made = {};
        assert.equal(device.CreateTexture2D({ Width: 4, Height: 2, MipLevels: 1, ArraySize: 1,
            Format: DXGI_FORMAT.B8G8R8A8_UNORM, SampleDesc: { Count: 1, Quality: 0 }, Usage: 0,
            BindFlags: 0x20, CPUAccessFlags: 0, MiscFlags }, null, made), S_OK);
        return made.resource;
    };
    const painted = (/** @type {any} */ of, /** @type {number[]} */ colour)=>{
        /** @type {any} */
        const made = {};
        assert.equal(device.CreateRenderTargetView(of, null, made), S_OK);
        context.ClearRenderTargetView(made.view, colour);
        made.view.release();
    };
    const pixels = (/** @type {any} */ opened)=>Array.from({ length: 8 }, (_, at)=>{
        const bytes = new Uint8Array(4);
        guest.shared.raw.snapshot(opened.address + (at >> 2) * opened.rowPitch + (at & 3) * 4, 4,
            bytes);
        return [...bytes];
    });
    return { device, context, texture, painted, pixels, said, gpu,
        draws: (/** @type {any} */ opened, /** @type {number} */ x, /** @type {number} */ y,
            /** @type {number[]} */ colour)=>guest.store(
            opened.address + y * opened.rowPitch + x * 4, Uint8Array.from(colour)) };
}

for (const bits of WIDTHS)
{
    for (const eleven of [false, true])
    {
        for (const rust of [true, false])
        {
            const by = `Direct3D ${eleven ? 11 : 10}, ${bits} bits, by ${rust ? 'the core'
                : 'JavaScript'}`;
            test(`${by}: GDI is handed what the GPU drew, and the GPU what GDI drew`, async()=>{
                const { texture, painted, pixels, draws, said } = await rig(bits, eleven, rust);
                const one = texture();
                painted(one, [1, 0, 0, 1]);
                const opened = await openSurface(one, false);
                assert.equal(opened.hr, S_OK);
                assert.deepEqual(pixels(opened), Array(8).fill(RED));
                assert.equal((await openSurface(one, false)).hr, DXGI_ERROR_INVALID_CALL);
                draws(opened, 1, 1, GREEN);
                assert.equal(closeSurface(one), S_OK);
                assert.equal(closeSurface(one), DXGI_ERROR_INVALID_CALL, 'closed already');
                // Out of the GPU's texture again: what GDI drew went there.
                const again = await openSurface(one, false);
                assert.deepEqual(pixels(again), Array.from({ length: 8 },
                    (_, at)=>(at === 5 ? GREEN : RED)));
                assert.equal(closeSurface(one), S_OK);
                assert.equal((await openSurface(one, true)).hr, S_OK, 'and what it held given up');
                assert.equal(closeSurface(one), S_OK);
                assert.equal(one.release(), 0, 'nothing of it is kept');
                assert.deepEqual(said, []);
            });
        }
    }
}

test('a texture not made for GDI is not opened', async()=>{
    const { texture } = await rig(32, false, true);
    assert.equal((await openSurface(texture(0), false)).hr, DXGI_ERROR_INVALID_CALL);
});

for (const rust of [true, false])
{
    test(`only the rectangle a program says it drew into is taken, by ${rust ? 'the core'
        : 'JavaScript'}`, async()=>{
        const { texture, painted, pixels, draws, said } = await rig(32, false, rust);
        const one = texture();
        painted(one, [1, 0, 0, 1]);
        const all = (/** @type {any} */ opened)=>{
            for (let at = 0; at < 8; at++)
            {
                draws(opened, at & 3, at >> 2, GREEN);
            }
        };
        /** What is in the texture after GDI drew all of it and said so much of that.
         * @param {any} dirty */
        const after = async dirty=>{
            all(await openSurface(one, false));
            assert.equal(closeSurface(one, dirty), S_OK);
            const seen = await openSurface(one, false);
            const green = pixels(seen).map(([, value])=>+(value === 255)).join('');
            closeSurface(one, NOWHERE);
            return green;
        };
        assert.equal(await after(NOWHERE), '00000000');
        assert.equal(await after({ left: 1, top: 0, right: 3, bottom: 1 }), '01100000');
        assert.equal(await after({ left: -5, top: 1, right: 1, bottom: 9 }), '01101000', 'clipped');
        assert.equal(await after({ left: 3, top: 1, right: 2, bottom: 2 }), '01101000', 'none');
        assert.equal(await after(null), '11111111');
        assert.deepEqual(said, []);
    });
}

test('what a program gives up is not read back from the GPU', async()=>{
    const { texture, painted, context, gpu } = await rig(32, false, true);
    const one = texture();
    painted(one, [1, 0, 0, 1]);
    context.Flush();
    assert.equal((await openSurface(one, true)).hr, S_OK);
    assert.equal(closeSurface(one), S_OK);
    context.Flush();
    assert.equal(gpu.count('copyTextureToBuffer'), 0);
});
