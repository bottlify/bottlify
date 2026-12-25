/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a recording device's hottest calls leave for the collector: a program binds a
 * stream and its indices and draws hundreds of times a frame, and the device that records
 * them (`remote/direct3d.js`) is given `drawsFrom`, so every draw reports what it reads
 * of a dynamic buffer. Direct3D 8 and 9 alike, each on its own device.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { deviceRooms } from '../../cache/testing.fixture.js';
import { sharedGuest } from '../remote/lending.fixture.js';
import { D3DFMT_INDEX, D3DPT } from './constants.js';
import { createDirect3D8 } from './device.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3DUSAGE, D3D_OK } from '../d3d9/constants.js';
import { FVF } from '../webgpu/internal/vertexformat.js';

/** A few bytes a call of noise the sampler's estimate carries; a record or a closure is more. */
const MOST = 8;

/**
 * A device of `version` with no renderer, as a recording's is, over guest memory with the
 * engine's write watch, its draws reported to `drawsFrom`.
 * @param {8 | 9} version
 */
async function recordingDevice(version){
    const shared = await sharedGuest({ ramBytes: 1 << 20 });
    let next = 0x10000;
    let reported = 0;
    const services = { ...deviceRooms(), guest: shared.guest, watchWrites: shared.watchWrites,
        lastWrite: shared.lastWrite,
        allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += (bytes + 0xfff) & ~0xfff;
            return at;
        },
        free: ()=>{},
        drawsFrom: ()=>{
            reported++;
        } };
    const d3d = version === 8 ? createDirect3D8(services) : createDirect3D9(services);
    /** @type {{ device?: any }} */
    const out = {};
    assert.equal(d3d.CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 64, backBufferHeight: 64, backBufferFormat: D3DFMT.X8R8G8B8 }, out),
    D3D_OK);
    const device = out.device;
    const fvf = FVF.XYZ | FVF.DIFFUSE;
    /** @param {number} usage */
    const vertices = usage=>{
        /** @type {{ buffer?: any }} */
        const made = {};
        assert.equal(device.CreateVertexBuffer(4096 * 16, usage, fvf, D3DPOOL.DEFAULT, made),
            D3D_OK);
        return made.buffer;
    };
    /** @type {{ buffer?: any }} */
    const indices = {};
    assert.equal(device.CreateIndexBuffer(600, D3DUSAGE.WRITEONLY, D3DFMT_INDEX.INDEX16,
        D3DPOOL.DEFAULT, indices), D3D_OK);
    // Indices naming a few vertices of a large declared range: the draw reads them, then
    // finds them in the kept ranges, the indices not written since.
    shared.writing(indices.buffer.base, 600);
    new Uint16Array(shared.ram.buffer, shared.ram.byteOffset + indices.buffer.base, 300)
        .forEach((_, k, all)=>{
            all[k] = 100 + (k % 30);
        });
    assert.equal(device.SetFVF?.(fvf) ?? device.SetVertexShader(fvf), D3D_OK);
    assert.equal(device.BeginScene(), D3D_OK);
    return { device, buffers: [vertices(D3DUSAGE.DYNAMIC | D3DUSAGE.WRITEONLY),
        vertices(D3DUSAGE.WRITEONLY)], indices: indices.buffer, reported: ()=>reported };
}

for (const version of /** @type {const} */ ([8, 9]))
{
    test(`Direct3D ${version}: a recording device binds a stream and indices and draws from a`
        + ' dynamic buffer with nothing allocated a call', async()=>{
        const { device, buffers, indices, reported } = await recordingDevice(version);
        let k = 0;
        const bindAndDraw = ()=>{
            const buffer = buffers[k++ & 1];
            if (version === 8)
            {
                device.SetStreamSource(0, buffer, 16);
                device.SetIndices(indices, 0);
                device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, 0, 4096, 0, 100);
            }
            else
            {
                device.SetStreamSource(0, buffer, 0, 16);
                device.SetIndices(k & 2 ? indices : null);
                device.SetIndices(indices);
                device.DrawIndexedPrimitive(D3DPT.TRIANGLELIST, 0, 0, 4096, 0, 100);
            }
        };
        bindAndDraw();
        bindAndDraw();
        assert.ok(reported() > 0, 'the dynamic buffer\'s draw was reported');
        const bytes = await bytesPerCall(bindAndDraw);
        assert.ok(bytes <= MOST, `${bytes.toFixed(1)} bytes a binding and draw, ${MOST} at most`);
    });
}
