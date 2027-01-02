/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * For the sweeps of Direct3D 10, 11 and DXGI (`wide.fixture.js`): the seam in a process, and
 * the objects of the device made there.
 */

import { createDirect3D10Seam } from './d3d10.js';
import { createDirect3D10 } from '../d3d10/root.js';
import { testScratch } from '../../cache/testing.fixture.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { after, made, placed, room } from './wide.fixture.js';

/** @typedef {import('./wide.fixture.js').WideProcess} WideProcess */

/** The seam over a process's memory. @param {WideProcess} process */
export function seamIn({ memory, publisher, allocate }){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    return createDirect3D10Seam({ publisher, memory, allocate, floatResult: ()=>{},
        sharedHandles: { open: key=>key, resolve: handle=>handle },
        gdi: { createSurfaceDc: ()=>0x7700, deleteSurfaceDc: ()=>{} },
        events: { create: ()=>0x7800, set: ()=>{} },
        pointerSize: /** @type {4 | 8} */ (memory.guest.pointerSize),
        root: factoryOptions=>createDirect3D10({ ...deviceRooms(), factoryOptions, backend,
            createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
            guest: { allocate, free: ()=>{}, memory: memory.guest } }) });
}

/**
 * Objects made by a device's methods, of the one device a process has.
 *
 * @param {readonly (readonly [string, number, string?])[]} slots
 * @param {(process: WideProcess) => number} deviceOf
 * @returns {(name: string, ...args: (number | number[] | ((process: WideProcess) => number))[])
 *     => (process: WideProcess) => number}  an array of `args` is the words its address leads to
 */
export const objectsOf = (slots, deviceOf)=>(name, ...args)=>process=>
    made(process, slots, deviceOf(process), name, ...args.map(one=>(typeof one === 'function'
        ? one(process) : Array.isArray(one) ? placed(process, one) : one)));

/**
 * Four bytes kept under a GUID of zeros, and room to read them back: these interfaces' data
 * comes after its size.
 *
 * @param {readonly (readonly [string, number, string?])[]} slots
 * @returns {NonNullable<import('./wide.fixture.js').WideInterface['before']>}
 */
export const privateOf = slots=>({
    GetPrivateData(process, pointer, part){
        after(slots, 'SetPrivateData', ()=>[part(0), 4, placed(process, [1])])(process, pointer,
            part);
        room(1)(process, pointer, part);
    },
});
