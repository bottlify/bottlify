/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a target drawn elsewhere has in the program's memory before it is drawn into: a program
 * that makes four of them a frame had its thread clear 22 MB a frame which nobody reads. One
 * the program can read is zeros there, whatever the heap's block held.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3DUSAGE, D3D_OK } from '../d3d9/constants.js';
import { createDirect3D8 } from '../d3d8/device.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { playedAtOnce, playedDirect3D, recordedDirect3D } from './direct3d.js';
import { sharedGuest } from './lending.fixture.js';

const { A8R8G8B8 } = D3DFMT;
const SIDE = 32;
const BYTES = SIDE * SIDE * 4;

for (const [version, create] of /** @type {const} */ ([[8, createDirect3D8],
    [9, createDirect3D9]]))
{
    test(`Direct3D ${version}: a target drawn elsewhere that no lock reaches is not cleared here,`
        + ' and one the program reads is zeros', async()=>{
        const shared = await sharedGuest({ ramBytes: 4 << 20 });
        const { ram } = shared;
        // The heap's blocks were others' before.
        ram.fill(0xee);
        let next = 0x10000;
        let cleared = 0;
        const gpu = createFakeDevice();
        const root = recordedDirect3D(create, { ...deviceRooms(), guest: shared.guest,
            // As `allocateCleared` (process-layout.js) takes it.
            allocate: (/** @type {number} */ bytes, /** @type {boolean | undefined} */ clear)=>{
                const at = next;
                next += (bytes + 0xfff) & ~0xfff;
                if (clear !== false)
                {
                    cleared += bytes;
                    ram.fill(0, at, at + bytes);
                }
                return at;
            },
            free: ()=>{}, holdPages: shared.holdPages, watchWrites: null },
        playedAtOnce(playedDirect3D(create, { ...deviceRooms(), guest: shared.guest,
            createSampler: ()=>({ kind: 'sampler' }), borrower: shared.borrower,
            backend: createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
                presentTo: ()=>{}, now: ()=>0 }), writeBack: shared.raw.setBytes }), shared));
        /** @type {any} */
        const out = {};
        assert.equal(root.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
            backBufferWidth: SIDE, backBufferHeight: SIDE,
            backBufferFormat: D3DFMT.X8R8G8B8, windowed: true }, out), D3D_OK);
        const { device } = out;
        /** @param {() => number} make  @returns {number} what the program's thread cleared for it */
        const clearedBy = make=>{
            const before = cleared;
            assert.equal(make(), D3D_OK);
            return cleared - before;
        };
        /** @param {any} surface */
        const reads = async surface=>{
            /** @type {any} */
            const rect = {};
            assert.equal(await surface.LockRect(rect, null, 0), D3D_OK);
            const bytes = ram.slice(rect.pBits, rect.pBits + BYTES);
            assert.equal(surface.UnlockRect(), D3D_OK);
            return bytes;
        };
        assert.equal(clearedBy(()=>device.CreateTexture(SIDE, SIDE, 1, D3DUSAGE.RENDERTARGET,
            A8R8G8B8, D3DPOOL.DEFAULT, out)), 0, 'a texture drawn into');
        assert.equal(clearedBy(()=>device.CreateRenderTarget(SIDE, SIDE, A8R8G8B8, false, out)), 0,
            'a target that cannot be locked');
        const unlockable = out.surface;
        assert.equal(clearedBy(()=>device.CreateTexture(SIDE, SIDE, 1, 0, A8R8G8B8,
            D3DPOOL.MANAGED, out)), BYTES, 'a texture the program fills');
        assert.equal(clearedBy(()=>device.CreateRenderTarget(SIDE, SIDE, A8R8G8B8, true, out)),
            BYTES, 'a target it can lock');
        assert.deepEqual(await reads(out.surface), new Uint8Array(BYTES), 'locked undrawn');
        // Copied out before anything drew into it.
        assert.equal(version === 8 ? device.CreateImageSurface(SIDE, SIDE, A8R8G8B8, out)
            : device.CreateOffscreenPlainSurface(SIDE, SIDE, A8R8G8B8, D3DPOOL.SYSTEMMEM, out),
        D3D_OK);
        if (version === 8)
        {
            /** @type {{ moves?: any[] }} */
            const held = {};
            assert.equal(await device.CopyRects(unlockable, null, 0, out.surface, null, held),
                D3D_OK);
        }
        else
        {
            assert.equal(await device.GetRenderTargetData(unlockable, out.surface), D3D_OK);
        }
        assert.deepEqual(await reads(out.surface), new Uint8Array(BYTES), 'copied undrawn');
    });
}
