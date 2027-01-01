/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustModule } from '../../../../system/rust-module.js';
import { HLSL_32, HLSL_64 } from './hlsl.bytes.js';

/** @typedef {[lo: number, hi: number, bytes: number]} Span */
/**
 * @typedef {Object} Hlsl
 * @property {(length: number) => number} work_bytes
 * @property {(...args: [...Span, length: number, ...Span, ...Span, flags: number,
 *     ...Span, ...Span]) => number} compile
 */

/**
 * Link once per thread. The engine owns every placement.
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'memory'>} run
 */
export function createHlsl(run){
    const exports = rustModule(run.memory, HLSL_32, HLSL_64);
    const kernel = /** @type {WebAssembly.Exports & Hlsl} */ (exports);
    /** @type {Record<string, number>} */
    const layout = {};
    for (const [name, value] of Object.entries(exports))
    {
        if (typeof value === 'function' && value.length === 0)
        {
            layout[name] = value();
        }
    }
    if (layout.VERSION !== 1 || !kernel.compile || !kernel.work_bytes)
    {
        throw new Error('D3DX9 HLSL bytes need regeneration');
    }
    // cold: one numeric layout and the actual Wasm exports at thread setup.
    return { kernel, layout: Object.freeze(layout) };
}
