/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustModule } from '../../../../system/rust-module.js';
import { MESSAGES_32, MESSAGES_64 } from './messages.bytes.js';

/** @typedef {{ memory: WebAssembly.Memory,
 *     place: (size: number, options: { name: string }) => number,
 *     give: (at: number) => void }} Run */
/** @typedef {{ word: number, epoch: number }} Place */
/** @typedef {(word: number, epoch: number, op: number, low: number, high: number,
 *     size: number, ready: number) => number} Step */

/** @param {WebAssembly.Memory} memory */
function instance(memory){
    const exports = rustModule(memory, MESSAGES_32, MESSAGES_64);
    const wasm = /** @type {Record<string, (...args: number[]) => number>} */ (
        /** @type {unknown} */ (exports));
    /** @type {Record<string, number>} */
    const numbers = {};
    for (const key of Object.keys(wasm))
    {
        if (/^[A-Z]/.test(key))
        {
            numbers[key] = wasm[key]();
        }
    }
    // cold: one module instance and its ABI per worker.
    return { start: wasm.start, step: /** @type {Step} */ (wasm.step),
        numbers: Object.freeze(numbers) };
}

/** @param {number} value */
const valid = value=>value > 0 && value === (value >>> 0);

/** @param {Pick<Run, 'memory'>} run @param {Place} place */
export function openMessages(run, { word, epoch }){
    if (!valid(word) || !valid(epoch))
    {
        throw new RangeError('messages: invalid placement');
    }
    const { numbers, step } = instance(run.memory);
    // cold: immutable coordinates and the raw export for the life of this attachment.
    return { numbers, step, word, epoch };
}

/**
 * Publish place once. Use a fresh epoch on reuse and join every worker before disposal.
 * @param {Run} run @param {4 | 8} width @param {number} epoch
 */
export function createMessages(run, width, epoch){
    if (!valid(epoch) || (width !== 4 && width !== 8))
    {
        throw new RangeError('messages: invalid epoch or pointer width');
    }
    const { numbers, start, step } = instance(run.memory);
    const at = run.place(numbers.STATE_BYTES, { name: 'msgque' });
    const word = at / 4;
    if (!valid(word) || start(word, numbers.STATE_BYTES, numbers.VERSION, epoch, width) !== 0)
    {
        run.give(at);
        throw new Error('messages: cannot place queue');
    }
    let live = true;
    // cold: one owner and its release handle per process.
    return {
        numbers, step, word, epoch, place: Object.freeze({ word, epoch }),
        dispose(){
            if (live)
            {
                if (step(word, epoch, 0, 0, 0, 0, 0) !== 0)
                {
                    throw new Error('messages: busy or invalid queue');
                }
                live = false;
                run.give(at);
            }
        },
    };
}
