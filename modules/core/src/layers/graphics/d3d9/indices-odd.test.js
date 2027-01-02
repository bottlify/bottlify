/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3DFMT_INDEX, D3DPT } from '../d3d8/constants.js';
import { FVF } from '../webgpu/internal/vertexformat.js';
import { D3D_OK } from './constants.js';
import { machineHere } from '../remote/drawn-here.fixture.js';
import { PARAMETERS, RAM_BASE, machine } from './kept-draws.fixture.js';

test('indices a program hands from an odd address are the ones the GPU reads', async()=>{
    for (const api of /** @type {const} */ (['createDirect3D8', 'createDirect3D9']))
    {
        const { gpu, services } = machine({});
        /** @type {any} */
        const made = {};
        assert.equal(machineHere({ gpu, base: RAM_BASE })[api](services)
            .CreateDevice(PARAMETERS, made), D3D_OK);
        const { device } = made;
        assert.equal(api === 'createDirect3D8' ? device.SetVertexShader(FVF.XYZ)
            : device.SetFVF(FVF.XYZ), D3D_OK);
        const vertices = new Uint8Array(36);
        assert.equal(device.BeginScene(), D3D_OK);
        for (const [format, size] of [[D3DFMT_INDEX.INDEX16, 2], [D3DFMT_INDEX.INDEX32, 4]])
        {
            gpu.calls.length = 0;
            // Bytes that are other indices lie before them.
            const memory = new Uint8Array(1 + size * 3 + 8).fill(1);
            [2, 0, 1].forEach((index, k)=>memory.fill(0, 1 + k * size, 1 + (k + 1) * size)
                .fill(index, 1 + k * size, 2 + k * size));
            assert.equal(device.DrawIndexedPrimitiveUP(D3DPT.TRIANGLELIST, 0, 3, 1,
                memory.subarray(1, 1 + size * 3), format, vertices, 12), D3D_OK);
            assert.equal(device.EndScene(), D3D_OK);
            assert.equal(device.Present(), D3D_OK);
            await device.idle();
            const [bound] = gpu.of('setIndexBuffer');
            const [draw] = gpu.of('drawIndexed');
            const { bytes } = bound.buffer;
            const of = bound.format === 'uint32' ? Uint32Array : Uint16Array;
            assert.deepEqual([...new of(bytes.buffer, bytes.byteOffset + bound.offset
                + draw.args[2] * of.BYTES_PER_ELEMENT, 3)], [2, 0, 1], `${size} bytes each`);
            assert.equal(device.BeginScene(), D3D_OK);
        }
        assert.deepEqual(gpu.errors, []);
    }
});
