/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FVF } from '../webgpu/internal/vertexformat.js';
import { drawsSeen } from '../webgpu/internal/draws-seen.fixture.js';
import { D3DPT } from '../d3d8/constants.js';
import { D3D_OK } from './constants.js';
import { BASE, recordedDevice } from './recorded.fixture.js';

const WHOLE = { X: 0, Y: 0, Width: 8, Height: 8, MinZ: 0, MaxZ: 1 };

// Wine's ddraw4 draws none of a buffer's vertices, which Windows takes and draws nothing of.
for (const count of [0, 1, 2])
{
    test(`${count} vertices of a strip draw nothing, and what is drawn after them is`, async()=>{
        const { gpu, here, seven, device } = recordedDevice(7);
        assert.equal(device.SetViewport(WHOLE), D3D_OK);
        const { buffer } = seven.createVertexBuffer({ caps: 0, fvf: FVF.XYZ, numVertices: 4 });
        const bytes = new Uint8Array(new Float32Array(12).buffer);
        const indices = new Uint8Array(new Uint16Array([0, 1, 2, 3]).buffer);
        // By pointer, as the program has them.
        const at = BASE + 0x8000;
        here.guest.setBytes(at, indices);
        const draws = (/** @type {number} */ n)=>[
            device.DrawPrimitive(D3DPT.TRIANGLESTRIP, FVF.XYZ, bytes, n),
            device.DrawIndexedPrimitive(D3DPT.TRIANGLESTRIP, FVF.XYZ, bytes, 4, indices, n),
            device.DrawPrimitiveVB(D3DPT.TRIANGLESTRIP, buffer, 0, n),
            device.DrawIndexedPrimitiveVB(D3DPT.TRIANGLESTRIP, buffer, 0, 4, at, n)];
        device.BeginScene();
        const few = draws(count);
        assert.ok(few.every(hr=>(hr === D3D_OK) === (count === 0)), `${few}`);
        assert.deepEqual(draws(4), [D3D_OK, D3D_OK, D3D_OK, D3D_OK]);
        device.EndScene();
        await device.idle();
        assert.equal(drawsSeen(gpu).length, 4);
        assert.deepEqual(gpu.errors, []);
    });
}
