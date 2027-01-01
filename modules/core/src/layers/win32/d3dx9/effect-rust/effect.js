/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustModule } from '../../../../system/rust-module.js';
import { EFFECT9_32, EFFECT9_64 } from './effect.bytes.js';

/** @typedef {Pick<import('@bottlify/cellar').MemoryHandle, 'place' | 'give' | 'memory'>} Run */
/** @typedef {[lo: number, hi: number, bytes: number]} Span */
/** @typedef {[...Span, asked: number, units: number, ...Span]} Expression */
/** @typedef {{
 *     bytes: (room: number) => number,
 *     init: (w: number, bytes: number, width: number) => number,
 *     pool: (w: number) => number,
 *     close: (w: number) => number, extend: (w: number, bytes: number) => number,
 *     clone_effect: (w: number, e: number, dl: number, dh: number) => number,
 *     open: (w: number, pool: number, flags: number, dl: number, dh: number,
 *         lo: number, hi: number, grant: number, asked: number, measure: number) => number,
 *     control: (w: number, e: number, op: number, a: number, c: number) => number
 * }} Lifetime */
/** @typedef {{
 *     lookup: (w: number, e: number, parent: number, role: number, mode: number, index: number,
 *         ...name: Span) => number,
 *     describe: (w: number, e: number, id: number, role: number, ...out: Span) => number,
 *     values: (w: number, e: number, id: number, write: number, format: number,
 *         start: number, count: number, ...data: Span) => number,
 *     block: (w: number, e: number, op: number, id: number) => number
 * }} Parameters */
/** @typedef {{
 *     expression: (w: number, e: number, ...spans: Expression) => number,
 *     shader: (w: number, e: number, id: number, op: number, ...arg: Span) => number,
 *     draw: (w: number, e: number, op: number, arg: number, blockLo: number, blockHi: number,
 *         lo: number, hi: number, bytes: number, measure: number) => number
 * }} Passes */
/** @typedef {Lifetime & Parameters & Passes} Kernel */

/** @param {Run} run */
export function createEffects(run){
    // cold: one instance per engine thread. All operations are direct numeric Wasm exports.
    const exports = rustModule(run.memory, EFFECT9_32, EFFECT9_64);
    return /** @type {Kernel} */ (/** @type {unknown} */ (exports));
}

/** @param {Run} run @param {Kernel} api @param {4 | 8} width @param {number} room */
export function placeEffects(run, api, width, room){
    const bytes = api.bytes(room);
    if (!bytes || room !== (room >>> 0) || (width !== 4 && width !== 8))
    {
        throw new RangeError('effect9: invalid arena');
    }
    const at = run.place(bytes, { name: 'effect' });
    const word = at / 4;
    if (!word || word !== (word >>> 0) || api.init(word, bytes, width) !== 0)
    {
        if (at)
        {
            run.give(at);
        }
        throw new RangeError('effect9: invalid placement');
    }
    // cold: the owner returns the whole arena after its last effect and outstanding record.
    return { word, bytes };
}
