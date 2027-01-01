/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustModule } from '../../../../system/rust-module.js';
import { EFFECT10_32, EFFECT10_64 } from './effect.bytes.js';

/** @typedef {Pick<import('@bottlify/cellar').MemoryHandle, 'place' | 'memory' | 'give'>} Run */
/** @typedef {[lo: number, hi: number, bytes: number]} Span */
/** @typedef {[...Span, ...Span]} Pair */
/** @typedef {[device: number, pooled: number, pool: number, ...Span, asked: number]} Source */
/** @typedef {{
 *     required: (...src: Source) => number,
 *     open: (w: number, bytes: number, ...src: Source) => number,
 *     release_bytes: (w: number) => number,
 *     release: (w: number, ...out: Span) => number,
 *     image: (w: number, ...out: Span) => number,
 *     pending: (w: number, after: number) => number,
 *     creation: (w: number, id: number, ...out: Span) => number
 * }} Lifetime */
/** @typedef {{
 *     lookup: (w: number, id: number, role: number, mode: number, index: number,
 *         ...name: Span) => number,
 *     property: (w: number, id: number, op: number, arg: number) => number,
 *     describe: (w: number, id: number, op: number, index: number, element: number,
 *         ...out: Span) => number,
 *     values: (w: number, id: number, write: number, format: number, start: number,
 *         count: number, ...data: Span) => number
 * }} Reflection */
/** @typedef {{
 *     expression: (w: number, ...ranges: Pair) => number,
 *     bindings: (w: number, id: number, op: number, start: number, count: number,
 *         expected: number, ...ranges: Pair) => number,
 *     apply_bytes: (w: number, pass: number) => number,
 *     apply: (w: number, pass: number, flags: number, ...out: Span) => number,
 *     mask: (w: number, id: number, ...out: Span) => number
 * }} Commands */
/** @typedef {Lifetime & Reflection & Commands} Kernel */

/** @param {Run} run */
export function createEffects(run){
    // cold: one instance per engine thread. All live entries are direct Wasm exports.
    const exports = rustModule(run.memory, EFFECT10_32, EFFECT10_64);
    return /** @type {Kernel} */ (/** @type {unknown} */ (exports));
}

/** @param {Run} run @param {number} bytes Exact successful required() result. */
export function placeEffect(run, bytes){
    if (bytes <= 4 || bytes !== (bytes >>> 0) || bytes % 4)
    {
        throw new RangeError('effect10: invalid reservation');
    }
    const at = run.place(bytes, { name: 'effect' });
    const word = at / 4;
    if (!word || word !== (word >>> 0))
    {
        if (at)
        {
            run.give(at);
        }
        throw new RangeError('effect10: invalid placement');
    }
    // cold: the caller gives this reservation back after the final Release and its commands.
    return { word, bytes };
}
