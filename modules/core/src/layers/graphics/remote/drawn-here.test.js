/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { FVF } from '../webgpu/internal/vertexformat.js';
import { D3DFMT, D3DPOOL, D3DSWAPEFFECT, D3D_OK } from '../d3d9/constants.js';
import { D3DPT } from '../d3d8/constants.js';
import { machineHere } from './drawn-here.fixture.js';

const BASE = 0x40000000;

/** @param {'createDirect3D8' | 'createDirect3D9'} api */
function device(api){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    const here = machineHere({ gpu, base: BASE });
    let next = BASE;
    /** @type {any} */
    const made = {};
    assert.equal(here[api]({ backend, allocate: (/** @type {number} */ bytes)=>{
        const at = next;
        next += bytes + 0x100;
        return at;
    } }).CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: 8, backBufferHeight: 8, backBufferFormat: D3DFMT.X8R8G8B8 }, made),
    D3D_OK);
    return { gpu, here, device: made.device };
}

/** The bytes the first vertex buffer bound last had as the draw was made. @param {any} gpu */
const vertexRead = gpu=>{
    const { buffer, offset } = gpu.of('setVertexBuffer').at(-1);
    return new Float32Array(buffer.bytes.slice(offset, offset + 36).buffer);
};

for (const api of /** @type {const} */ (['createDirect3D8', 'createDirect3D9']))
{
    test(`${api}: what a program writes in a lock is what the core in Rust draws`, async()=>{
        const { gpu, here, device: d3d } = device(api);
        const out = /** @type {any} */ ({});
        assert.equal(d3d.CreateVertexBuffer(36, 0, FVF.XYZ, D3DPOOL.MANAGED, out), D3D_OK);
        const buffer = out.buffer;
        const eight = api === 'createDirect3D8';
        for (const value of [0.25, 0.5])
        {
            gpu.calls.length = 0;
            const lock = /** @type {any} */ ({});
            assert.equal(buffer.Lock(0, 36, lock, 0), D3D_OK);
            here.ram.set(new Uint8Array(new Float32Array(9).fill(value).buffer),
                lock.pBits - BASE);
            here.writing(lock.pBits, 36);
            assert.equal(buffer.Unlock(), D3D_OK);
            assert.equal(eight ? d3d.SetVertexShader(FVF.XYZ) : d3d.SetFVF(FVF.XYZ), D3D_OK);
            assert.equal(eight ? d3d.SetStreamSource(0, buffer, 12)
                : d3d.SetStreamSource(0, buffer, 0, 12), D3D_OK);
            d3d.BeginScene();
            assert.equal(d3d.DrawPrimitive(D3DPT.TRIANGLELIST, 0, 1), D3D_OK);
            d3d.EndScene();
            assert.equal(d3d.Present(), D3D_OK);
            await d3d.idle();
            assert.equal(gpu.of('draw').length + gpu.of('drawIndexed').length, 1);
            assert.deepEqual(vertexRead(gpu), new Float32Array(9).fill(value));
        }
        assert.deepEqual(gpu.errors, []);
    });
}

test('createDirect3D10: what the core in Rust has of a buffer comes back to the program', async()=>{
    const gpu = createFakeDevice();
    const here = machineHere({ gpu, base: BASE });
    const root = here.createDirect3D10({ backend: createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 }) });
    /** @type {any} */
    const out = { wantDevice: true, wantContext: true };
    assert.equal(root.CreateDevice11(null, 1, null, 0, [0xb000], out), D3D_OK);
    const { device: d3d, context } = out;
    /** @param {object} of @param {any} data */
    const buffer = (of, data)=>{
        const made = /** @type {any} */ ({});
        assert.equal(d3d.CreateBuffer({ ByteWidth: 16, Usage: 0, BindFlags: 1, CPUAccessFlags: 0,
            MiscFlags: 0, StructureByteStride: 0, ...of }, data, made), D3D_OK);
        return made.resource ?? made.buffer;
    };
    const filled = buffer({}, { pSysMem: new Uint8Array(16).fill(7) });
    const read = buffer({ Usage: 3, BindFlags: 0, CPUAccessFlags: 0x20000 }, null);
    context.CopyResource(read, filled);
    const mapped = /** @type {any} */ ({});
    assert.equal(await read.Map(0, 1, 0, mapped), D3D_OK);
    const at = (mapped.mapped ?? mapped).pData - BASE;
    assert.deepEqual([...here.ram.subarray(at, at + 16)], Array(16).fill(7));
    assert.ok(gpu.of('copyBufferToBuffer').length > 0, 'the GPU copied it');
    assert.deepEqual(gpu.errors, []);
});
