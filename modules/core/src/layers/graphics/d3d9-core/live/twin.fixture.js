/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { readFileSync } from 'node:fs';

import { createProbeSync } from '../adapter.mjs';
import { playRust } from './root.mjs';

// The browser's own, which node has none of.
Object.assign(globalThis, {
    GPUBufferUsage: { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32,
        UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 },
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8,
        RENDER_ATTACHMENT: 16 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
    GPUMapMode: { READ: 1, WRITE: 2 },
});

const compiled = new WebAssembly.Module(readFileSync(new URL('../d3d9.wasm', import.meta.url)));

/**
 * The Rust device as the twin that draws what a program's recording lends it
 * (`seam/guest-machine.itest.js` `plays`). What it says of itself with an error is thrown.
 *
 * @param {any} services
 */
export const rustTwin = services=>playRust(services, createHere, told);
/**
 * The module on a recording GPU's device, with what a browser's has and that leaves out.
 *
 * @param {any} gpu @param {number} width @param {number} height @param {any} options
 */
export const createHere = (gpu, width, height, options)=>{
    gpu.queue.onSubmittedWorkDone ??= async()=>{};
    gpu.createSampler ??= (/** @type {any} */ descriptor)=>({ kind: 'sampler',
        id: `sampler-${JSON.stringify(descriptor)}`, descriptor });
    return createProbeSync(gpu, compiled, width, height, options);
};
/** @param {any} status */
const told = status=>{
    if (status.error !== undefined || status.refusedDraw)
    {
        throw new Error(`the Rust device: ${status.error
            ?? `a draw refused ${JSON.stringify(status.refusedDraw)}`}`);
    }
};
