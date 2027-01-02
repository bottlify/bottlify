/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { DRAW_WORDS } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';

/** A draw's words as a test names them, those of a box or a range in a row. */
const SINGLE = /** @type {const} */ (['key', 'stride', 'vertex', 'index', 'format', 'count',
    'uniform']);
const LAST = /** @type {const} */ (['vs', 'ps', 'bindings', 'pixelUniform', 'vb', 'ib', 'first',
    'base']);

/**
 * The Direct3D core over a GPU of a test's own, with no adapter between. A draw comes as its
 * words, and the test's `draw` is given them one by one: key, stride, vertex, index, format, count,
 * uniform, the viewport's six, the scissor's four, high, vs, ps, bindings, pixel uniform, vb, ib,
 * first, base.
 *
 * @param {WebAssembly.Module} wasm @param {any} gpu  its imports
 * @returns {WebAssembly.Instance}
 */
export function coreAlone(wasm, gpu){
    /** @type {any} */
    let core;
    const draw = (/** @type {number} */ ptr)=>{
        const words = new Int32Array(core.memory.buffer, ptr);
        const depths = new Float32Array(core.memory.buffer, ptr);
        const { view, scissor } = DRAW_WORDS;
        return gpu.draw(...SINGLE.map(name=>words[DRAW_WORDS[name]]),
            ...words.subarray(view, view + 4), ...depths.subarray(view + 4, view + 6),
            ...words.subarray(scissor, scissor + 4), words[DRAW_WORDS.high],
            ...LAST.map(name=>words[DRAW_WORDS[name]]));
    };
    const instance = new WebAssembly.Instance(wasm, { gpu: { ...gpu, draw } });
    core = instance.exports;
    return instance;
}
