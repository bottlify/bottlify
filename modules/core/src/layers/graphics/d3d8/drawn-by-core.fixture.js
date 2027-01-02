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
import { D3DSWAPEFFECT, D3D_OK } from './constants.js';

const BASE = 0x40000000;
export const SIDE = 8;

/**
 * A device of Direct3D 8 drawn by the core, its back buffer `SIDE` a side.
 * @param {number} format
 * @param {(api: string, detail: string) => void} [divergence]
 */
export function device(format, divergence){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    let next = BASE;
    /** @type {any} */
    const made = {};
    const here = machineHere({ gpu, base: BASE });
    assert.equal(here.createDirect3D8({ backend, divergence,
        allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += bytes + 0x100;
            return at;
        } }).CreateDevice({ swapEffect: D3DSWAPEFFECT.DISCARD, backBufferCount: 1,
        backBufferWidth: SIDE, backBufferHeight: SIDE, backBufferFormat: format }, made), D3D_OK);
    return { gpu, here, device: made.device };
}
