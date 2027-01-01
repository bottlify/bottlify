/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferReaching } from '@bottlify/cellar';
import { rustModule } from '../../../system/rust-module.js';
import { FILES_32, FILES_64 } from './files.bytes.js';

/** Reject coercions that could turn a bad span into another caller's address.
 * @param {number} value */
const isWord = value=>value === (value >>> 0);

/** @param {number} lo @param {number} hi @param {number} units @param {number} ready */
const isSpan = (lo, hi, units, ready)=>isWord(lo) && isWord(hi) && isWord(units) && isWord(ready);

/**
 * One engine thread's path state. The exported numbers and the two result words belong
 * to this build. The caller supplies counted, pinned UTF-16 ranges for the call's duration.
 *
 * @param {{ memory: WebAssembly.Memory, place: (size: number, options: { name: string }) => number,
 *     give: (at: number) => void }} run
 */
export function createFiles(run){
    const exports = rustModule(run.memory, FILES_32, FILES_64);
    const kernel = /** @type {Record<string, (...args: number[]) => number>} */ (
        /** @type {unknown} */ (exports));
    const numbers = /** @type {Record<string, number>} */ ({});
    for (const key of Object.keys(kernel))
    {
        if (/^[A-Z]/.test(key))
        {
            numbers[key] = kernel[key]();
        }
    }
    const size = kernel.bytes();
    const at = run.place(size, { name: 'files' });
    const word = at / 4;
    if (!isWord(word) || word === 0)
    {
        throw new RangeError('files: invalid placement');
    }
    const words = new Int32Array(bufferReaching(run.memory, at + size), at, size / 4);
    // Only a host capability crosses here. Rust selects and installs the case tables.
    const upper = String.fromCharCode(numbers.CASE_PROBE).toUpperCase().charCodeAt(0);
    const started = kernel.start(word, numbers.VERSION, upper);
    if (started !== 0)
    {
        run.give(at);
        throw new Error(`files: cannot open path state (${started}, case probe ${upper})`);
    }
    let released = false;
    const requireLive = ()=>{
        if (released)
        {
            throw new Error('files: released path state');
        }
    };
    return {
        word, numbers: Object.freeze(numbers),
        info(){
            requireLive();
            return words[numbers.INFO];
        },
        device(){
            requireLive();
            return words[numbers.DEVICE];
        },
        /** @param {number} op @param {number} arg
         * @param {number} a @param {number} ah @param {number} units @param {number} ready
         * @param {number} b @param {number} bh @param {number} more @param {number} present
         * @param {number} out @param {number} high @param {number} capacity @param {number} room */
        path(op, arg, a, ah, units, ready, b, bh, more, present, out, high, capacity, room){
            requireLive();
            if (!isWord(op) || !isWord(arg) || !isSpan(a, ah, units, ready)
                || !isSpan(b, bh, more, present) || !isSpan(out, high, capacity, room))
            {
                return numbers.BAD_RANGE;
            }
            const result = kernel.path(word, op, arg, a, ah, units, ready, b, bh, more, present,
                out, high, capacity, room);
            if (result === numbers.UNSUPPORTED)
            {
                throw new Error(`files: unsupported path operation ${op} (${units}, ${more})`);
            }
            return result;
        },
        dispose(){
            if (!released)
            {
                released = true;
                run.give(at);
            }
        },
    };
}
