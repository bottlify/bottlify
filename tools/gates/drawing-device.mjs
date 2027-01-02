/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The engine's own Direct3D 11 device on the page's GPU, as the gates that draw through it make
 * it. A page loads this file: what the engine takes is imported from where the page is served
 * it (`tools/jsconfig.json` maps `/src/`, so the types hold here too).
 */

import { D3D11CreateDevice } from '/src/layers/graphics/d3d10/device.js';
import { createBackend } from '/src/layers/graphics/webgpu/backend.js';
import { deviceRooms } from '/src/layers/graphics/device-rooms.fixture.js';

/**
 * A device and its immediate context, its rooms and holds in a real cache as a run's are.
 * Validation errors are gathered from here to `failure()`.
 *
 * @param {any} gpu  a GPUDevice
 */
export function openDrawingDevice(gpu){
    /** @type {string[]} */
    const said = [];
    gpu.pushErrorScope('validation');
    const { scratches, holds, direct3d10Renderer, direct3d10Bindings } = deviceRooms();
    // An object, not `any`: the device's options then ask for the holds beside it.
    const backend = /** @type {object} */ (createBackend({ scratches, device: gpu,
        queue: gpu.queue, presentTo: ()=>{} }));
    /** @type {any} */
    const out = { wantDevice: true, wantContext: true };
    const check = (/** @type {string} */ what, /** @type {number} */ answer)=>{
        if (answer !== 0)
        {
            throw new Error(`${what} answered ${answer >>> 0}`);
        }
    };
    check('D3D11CreateDevice', D3D11CreateDevice(null, 1, null, 0, [0xb000], out, {
        backend, holds, direct3d10Renderer, direct3d10Bindings,
        createSampler: (/** @type {any} */ descriptor)=>gpu.createSampler(descriptor),
        divergence: (/** @type {string} */ _api, /** @type {string} */ detail)=>said.push(detail),
    }));
    const d3d = out.device;
    const context = out.context;
    /**
     * A target's words, read back as a program does: copied to a staging texture and mapped.
     *
     * @param {any} target @param {number} width @param {number} height
     * @param {number} format  its DXGI format @param {number} words  a texel's
     * @returns {Promise<number[]>} row by row, no padding between
     */
    const texelsOf = async(target, width, height, format, words)=>{
        /** @type {any} */
        const made = {};
        check('staging', d3d.CreateTexture2D({ Width: width, Height: height, MipLevels: 1,
            ArraySize: 1, Format: format, SampleDesc: { Count: 1, Quality: 0 }, Usage: 3,
            BindFlags: 0, CPUAccessFlags: 0x20000, MiscFlags: 0 }, null, made));
        context.CopyResource(made.resource, target);
        context.Flush();
        await d3d.idle();
        /** @type {any} */
        const mapped = {};
        check('Map', await made.resource.Map(0, 1, 0, mapped));
        const all = new Uint32Array(mapped.data.slice().buffer);
        return Array.from({ length: height }, (_, y)=>[...all.subarray(
            y * mapped.rowPitch / 4, y * mapped.rowPitch / 4 + width * words)]).flat();
    };
    return { d3d, context, said, check, texelsOf,
        /** What the GPU refused since, or null. @returns {Promise<string | null>} */
        failure: async()=>(await gpu.popErrorScope())?.message ?? null };
}
