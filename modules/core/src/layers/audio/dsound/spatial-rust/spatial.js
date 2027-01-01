/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustModule } from '../../../../system/rust-module.js';
import { SPATIAL_32, SPATIAL_64 } from './spatial.bytes.js';

/** @typedef {[word: number, bytes: number, device: number]} Device */
/** @typedef {[...Device, voice: number]} Voice */
/** @typedef {[lo: number, hi: number, grant: number]} Span */
/** @typedef {[slot: number, a: number, b: number, c: number, d: number,
 *     e: number, f: number, apply: number]} Method */
/**
 * @typedef {Object} Owner
 * @property {(devices: number, voices: number) => number} state_bytes
 * @property {(word: number, bytes: number, devices: number, voices: number) => number} init
 * @property {(...args: Device) => number} reset_device
 * @property {(...args: [...Voice, hz: number, channels: number, code: number,
 *     frames: number, flags: number]) => number} open_voice
 * @property {(...args: Voice) => number} close_voice
 */
/**
 * @typedef {Object} Calls
 * @property {(...args: [...Device, ...Method]) => number} listener
 * @property {(...args: [...Voice, ...Method]) => number} buffer
 * @property {(...args: [...Voice, slot: number, ...Span]) => number} control
 * @property {(...args: [...Voice, ...Span]) => number} project
 * @property {(...args: [...Voice, frame: number]) => number} seek
 * @property {(...args: [...Voice, ...Span, ...Span, count: number,
 *     outputRate: number, looping: number]) => number} render
 */

/**
 * Link once per thread. The engine owns the placement and calls the Wasm exports directly.
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'memory'>} run
 */
export function createSpatial(run){
    const exports = rustModule(run.memory, SPATIAL_32, SPATIAL_64);
    const kernel = /** @type {WebAssembly.Exports & Owner & Calls} */ (exports);
    /** @type {Record<string, number>} */
    const layout = {};
    for (const [name, value] of Object.entries(exports))
    {
        if (typeof value === 'function' && value.length === 0)
        {
            layout[name] = value();
        }
    }
    if (!layout.VERSION || !kernel.init || !kernel.project || !kernel.render)
    {
        throw new Error('Spatial bytes need regeneration');
    }
    // cold: one layout and the original Wasm exports per instance.
    return { layout: Object.freeze(layout), kernel };
}
