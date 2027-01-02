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
import { FVF, decodeFvf } from '../webgpu/internal/vertexformat.js';
import { machineHere } from '../remote/drawn-here.fixture.js';
import { createDirectDraw } from '../ddraw/table.fixture.js';
import { DDSCAPS_3DDEVICE, DDSCAPS_OFFSCREENPLAIN, DDSCL_NORMAL, DDSD_CAPS, DDSD_HEIGHT,
    DDSD_WIDTH } from '../ddraw/constants.js';
import { D3DTS } from '../d3d8/constants.js';
import { D3D_OK, DEVICE_IDS } from './constants.js';
import { createLegacyDirect3D, createTextureHandles } from './legacy.js';
import { D3DVOP, processVertices } from './process.js';

const BASE = 0x40000000;
const SIDE = 8;

/** A device of a version of Direct3D, recording for the core, its target `SIDE` a side.
 * @param {1 | 2 | 3 | 7} version */
function device(version){
    const gpu = createFakeDevice();
    const here = machineHere({ gpu, base: BASE });
    let next = BASE;
    const draw = createDirectDraw({ version: version === 7 ? 7 : 4, screenWidth: SIDE,
        screenHeight: SIDE, allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += bytes + 0x100;
            return at;
        } });
    draw.setCooperativeLevel(0x10044, DDSCL_NORMAL);
    const { surface } = draw.createSurface({ flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT,
        caps: DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN, width: SIDE, height: SIDE });
    const seven = here.createDirect3D7(draw, { backend: createBackend({ scratches: testScratch,
        device: gpu.device, queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 }) });
    const made = version === 7 ? seven.createDevice(DEVICE_IDS.HAL, surface)
        : createLegacyDirect3D(seven, createTextureHandles()).createDevice(DEVICE_IDS.HAL,
            surface, version);
    assert.equal(made.hr, D3D_OK);
    return { here, device: made.device };
}

// A program of DirectX 5 or 6 has its vertices processed by a device that records for the graphics
// worker: what of its state they are processed by is asked of the recording.
for (const version of /** @type {const} */ ([1, 2, 3, 7]))
{
    test(`version ${version}: vertices are processed by the state of a device that records`, ()=>{
        const { here, device: d3d } = device(version);
        const scale = [2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
        if (version === 7)
        {
            assert.equal(d3d.SetTransform(D3DTS.PROJECTION, scale), D3D_OK);
            assert.equal(d3d.SetViewport({ X: 0, Y: 0, Width: SIDE, Height: SIDE, MinZ: 0,
                MaxZ: 1 }), D3D_OK);
        }
        const [from, to] = [0x8000, 0x9000].map(at=>BASE + at);
        here.guest.setBytes(from, new Uint8Array(new Float32Array([0.25, 0.25, 0.5]).buffer));
        const layout = decodeFvf(FVF.XYZ);
        assert.equal(processVertices({ memory: { from: here.guest, into: here.guest },
            vertexOp: D3DVOP.TRANSFORM, destIndex: 0, count: 1, flags: 0,
            dest: { base: to, fvf: FVF.XYZRHW, numVertices: 4, stride: 16 },
            source: { fvf: FVF.XYZ, addressOf: (/** @type {string} */ name)=>{
                const found = layout.attributes.find(one=>one.name === name);
                return found ? from + found.offset : null;
            } }, state: d3d.processingState() }), D3D_OK);
        const [x, y, z, rhw] = new Float32Array(here.ram.slice(to - BASE, to - BASE + 16).buffer);
        assert.deepEqual([z, rhw], [0.5, 1]);
        version === 7 && assert.deepEqual([x, y], [6, 2]);
    });
}
