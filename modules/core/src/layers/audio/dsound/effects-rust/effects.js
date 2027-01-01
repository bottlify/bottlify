/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustModule } from '../../../../system/rust-module.js';
import { EFFECTS_32, EFFECTS_64 } from './effects.bytes.js';

/** @typedef {[word: number, bytes: number]} Voice */
/** @typedef {[...Voice, stage: number]} Stage */
/** @typedef {[lo: number, hi: number, grant: number]} Span */
/**
 * @typedef {Object} Sizing
 * @property {(kind: number) => number} parameter_bytes
 * @property {(kind: number, rate: number, channels: number) => number} stage_bytes
 * @property {(...args: [rate: number, channels: number, ...Span,
 *     count: number]) => number} state_bytes
 */
/**
 * @typedef {Object} Owner
 * @property {(...args: [...Voice, rate: number, channels: number, bits: number,
 *     frames: number, ...Span, count: number, typed: number]) => number} init
 * @property {(...args: [...Voice, command: number, value: number]) => number} control
 * @property {(...args: [...Stage, value: number]) => number} bypass
 */
/**
 * @typedef {Object} Methods
 * @property {(...args: [...Stage, slot: number, ...Span]) => number} parameters
 * @property {(...args: [...Stage, slot: number, stream: number, flags: number,
 *     ...Span, waveGrant: number, pointerSize: number]) => number} set_type
 * @property {(...args: [...Stage, slot: number, stream: number, ...Span, ...Span,
 *     ...Span]) => number} media
 * @property {(...args: [...Voice, ...Span, ...Span, count: number, flags: number,
 *     distance: number, minimum: number]) => number} render
 */

/**
 * Link once per thread. The owner calls the original exports with a placed voice.
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'memory'>} run
 */
export function createEffects(run){
    const exports = rustModule(run.memory, EFFECTS_32, EFFECTS_64);
    const kernel = /** @type {WebAssembly.Exports & Sizing & Owner & Methods} */ (exports);
    /** @type {Record<string, number>} */
    const layout = {};
    for (const [name, value] of Object.entries(exports))
    {
        if (typeof value === 'function' && value.length === 0)
        {
            layout[name] = value();
        }
    }
    if (!layout.VERSION || !kernel.init || !kernel.parameters || !kernel.render)
    {
        throw new Error('Effects bytes need regeneration');
    }
    // cold: one numeric layout and the original Wasm exports for the thread.
    return { layout: Object.freeze(layout), kernel };
}
