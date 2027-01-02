/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { machineHere } from '../remote/drawn-here.fixture.js';
import { createDirectDraw } from '../ddraw/table.fixture.js';
import { DDSCAPS_3DDEVICE, DDSCAPS_OFFSCREENPLAIN, DDSCL_NORMAL, DDSD_CAPS, DDSD_HEIGHT,
    DDSD_WIDTH } from '../ddraw/constants.js';
import { D3D_OK, DEVICE_IDS } from './constants.js';
import { createLegacyDirect3D, createTextureHandles } from './legacy.js';

export const BASE = 0x40000000;
export const SIDE = 8;

/** A device of a version of Direct3D, recording for the core, its target `SIDE` a side.
 * @param {1 | 2 | 3 | 7} version */
export function recordedDevice(version){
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
    // By which the older versions name a texture.
    const handles = createTextureHandles();
    const made = version === 7 ? seven.createDevice(DEVICE_IDS.HAL, surface)
        : createLegacyDirect3D(seven, handles).createDevice(DEVICE_IDS.HAL,
            surface, version);
    assert.equal(made.hr, D3D_OK);
    return { gpu, here, draw, handles, seven, surface, device: made.device };
}
