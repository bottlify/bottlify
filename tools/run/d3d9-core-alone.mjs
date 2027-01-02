/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { DRAW_WORDS } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';

/**
 * The Direct3D core over a GPU of a test's own, with no adapter between. What of a draw comes
 * as words is given to the test's `draw` with the rest: key, stride, vertex, index, format, count,
 * uniform, the viewport's six, the scissor's four, high, vs, ps, bindings, pixel uniform, vb, ib,
 * first, base.
 *
 * @param {WebAssembly.Module} wasm @param {any} gpu  its imports
 * @returns {WebAssembly.Instance}
 */
export function coreAlone(wasm, gpu){
    /** @type {any} */
    let core;
    const draw = (/** @type {number[]} */ ...[ptr, stride, vertex, index, format, count, uniform,
        high, ...rest])=>{
        const words = new Int32Array(core.memory.buffer, ptr);
        const depths = new Float32Array(core.memory.buffer, ptr);
        const { key, view, scissor } = DRAW_WORDS;
        return gpu.draw(words[key], stride, vertex, index, format, count, uniform,
            ...words.subarray(view, view + 4), ...depths.subarray(view + 4, view + 6),
            ...words.subarray(scissor, scissor + 4), high, ...rest);
    };
    const instance = new WebAssembly.Instance(wasm, { gpu: { ...gpu, draw } });
    core = instance.exports;
    return instance;
}
