/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Programs of GLSL drawn by the renderer in Rust on a page's GPU (`gl-program-draw.mjs`), and what
 * was said of them. A page loads this file (`gl-values-gate.mjs`, `gl-reference-gate.mjs`).
 */

import { gpuFeaturesOf, gpuLimitsOf } from '/src/layers/graphics/webgpu/features.js';
import { openGl } from '/sandbox/gl-depth-draw.mjs';
import { drawn, prepare } from '/sandbox/gl-program-draw.mjs';

/** Programs a context draws: the page's memory is given back with it. */
const A_CONTEXT = 400;

/** @typedef {import('./gl-program-draw.mjs').Program} Program */
/** @typedef {import('./gl-program-draw.mjs').Drawn & { said: string[] }} Said */

async function begin(){
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter)
    {
        throw new Error('no adapter');
    }
    const device = await adapter.requestDevice({ requiredFeatures: gpuFeaturesOf(adapter),
        requiredLimits: gpuLimitsOf(adapter) });
    const gl = await openGl(device, 16, true);
    await prepare({ ...gl, call: async(name, ...args)=>{
        const value = await gl.call(name, ...args);
        const error = await gl.call('glGetError');
        if (error)
        {
            throw new Error(`${name}(${JSON.stringify(args).slice(1, 90)}: 0x${
                error.toString(16)}`);
        }
        return value;
    } });
    return { device, gl };
}

/** @type {Awaited<ReturnType<typeof begin>> | null} */
let opened = null;
let count = 0;

/** @param {Program[]} programs @returns {Promise<Said[]>} */
export async function values(programs){
    const all = [];
    for (const one of programs)
    {
        if (!opened || count++ % A_CONTEXT === 0)
        {
            opened?.device.destroy();
            opened = await begin();
        }
        const { device, gl } = opened;
        gl.said.length = 0;
        device.pushErrorScope('validation');
        let found;
        try
        {
            found = await drawn(gl, one);
        }
        catch (e){
            found = { numbers: [], refused: `it threw: ${e}` };
            count = 0;
        }
        const wrong = await device.popErrorScope();
        all.push({ ...found, said: [...gl.said, wrong?.message].filter(Boolean) });
    }
    return all;
}
