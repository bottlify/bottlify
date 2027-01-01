/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustModule } from '../../../../system/rust-module.js';
import { PLAYER_32, PLAYER_64 } from './player.bytes.js';

/** @typedef {[lo: number, hi: number, bytes: number]} Span */
/**
 * @typedef {Object} Player
 * @property {(voices: number, items: number) => number} state_bytes
 * @property {(volume: number) => number} volume_to_gain
 * @property {(...args: [...Span, observer: number]) => number} init
 * @property {(...args: [...Span, select: number, target: number, skip: number]) => number} voice
 */
/**
 * @typedef {Object} Calls
 * @property {(...args: [...Span, id: number, state: number, segment: number, listener: number,
 *     at: number, delay: number, plays: number, volume: number, prepare: number, length: number,
 *     ...Span, count: number, retain: number, ...Span]) => number} start
 * @property {(...args: [...Span, action: number, select: number, target: number,
 *     mixer: number, now: number, ...Span]) => number} run
 * @property {(...args: [...Span, token: number, kind: number, result: number,
 *     x: number, y: number, now: number, ...Span]) => number} reply
 */

/**
 * Link once per thread. The engine owns the placements and calls Wasm directly.
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'memory'>} run
 */
export function createPlayerKernel(run){
    const exports = rustModule(run.memory, PLAYER_32, PLAYER_64);
    const kernel = /** @type {WebAssembly.Exports & Player & Calls} */ (exports);
    /** @type {Record<string, number>} */
    const layout = {};
    for (const [name, value] of Object.entries(exports))
    {
        if (typeof value === 'function' && value.length === 0)
        {
            layout[name] = value();
        }
    }
    if (!layout.VERSION || !kernel.init || !kernel.start || !kernel.run || !kernel.reply)
    {
        throw new Error('DirectMusic player bytes need regeneration');
    }
    // cold: one numeric layout and the original Wasm exports at thread setup.
    return { kernel, layout: Object.freeze(layout) };
}
