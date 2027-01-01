/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustModule } from '../../../../../system/rust-module.js';
import { GL_STAGES_32, GL_STAGES_64 } from './stages.bytes.js';

/** @typedef {[lo: number, hi: number, bytes: number]} Span */
/**
 * @typedef {Object} Stages
 * @property {(rows: number) => number} work_bytes
 * @property {(...args: [...Span, ...Span, ...Span]) => number} stages
 */

/**
 * Link once per graphics thread. The caller owns all three placements.
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'memory'>} run
 */
export function createGlStages(run){
    const exports = rustModule(run.memory, GL_STAGES_32, GL_STAGES_64);
    const kernel = /** @type {WebAssembly.Exports & Stages} */ (exports);
    /** @type {Record<string, number>} */
    const layout = {};
    for (const [name, value] of Object.entries(exports))
    {
        if (typeof value === 'function' && value.length === 0)
        {
            layout[name] = value();
        }
    }
    if (!kernel.stages || !kernel.work_bytes || layout.VERSION !== 1)
    {
        throw new Error('GLSL stages bytes need regeneration');
    }
    // cold: hand out the actual Wasm exports and their numeric layout once at setup.
    return { kernel, layout: Object.freeze(layout) };
}
