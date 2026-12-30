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

/**
 * Why a gate counts them of this device: it writes its indices to the queue at the submit, after
 * the draws of them are encoded, over which Safari 26 loses the frame's draws. The count goes, and
 * the allowance with it, once a submit's uploads come before its passes (`roadmap/gpu-buffers.md`).
 */
export const LATE_INDICES = 'the indices written late go with their allowance';

/** A draw's triangles, each from its least vertex on: a fan's are listed another way by each. */
const triangles = (/** @type {string[]} */ vertices)=>{
    const turned = [];
    for (let at = 0; at < vertices.length; at += 3)
    {
        const one = vertices.slice(at, at + 3);
        const least = one.indexOf([...one].sort()[0]);
        turned.push(...one.slice(least), ...one.slice(0, least));
    }
    return turned;
};

/**
 * What each draw of two renderers reads (`gpuReads`), as far as both must agree: the vertices in
 * order and the texels. Their shaders and uniforms are their own, a texture this device leaves
 * bound where the other binds none is not read, and the numbers of the indices follow the base.
 *
 * @param {string[]} rust @param {string[]} other @returns {[string[], string[]]}
 */
export function bytesDrawn(rust, other){
    const [mine, theirs] = [rust, other].map(reads=>reads.filter(line=>!line.startsWith('clear'))
        .map(line=>{
            const [, draw, vertices, texels] = /** @type {RegExpExecArray} */ (
                / (draw(?:Indexed)?) (.*?) uniforms.* texels (.*)$/.exec(line));
            const read = vertices.split(' ').map(vertex=>vertex.replace(/^\d+:/, ''));
            return { read: (draw === 'drawIndexed' && read.length % 3 === 0 ? triangles(read)
                : read).join(' '), texels };
        }));
    return [mine.map(({ read, texels }, at)=>
        `${read} texels ${theirs[at]?.texels === '' ? '' : texels}`),
    theirs.map(({ read, texels })=>`${read} texels ${texels}`)];
}
