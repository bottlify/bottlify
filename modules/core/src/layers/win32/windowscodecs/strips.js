/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A picture's data compressed a strip at a time: a strip is all of it that is ever kept, in the
 * run's memory, and only while it is made.
 */

import { bufferReaching } from '@bottlify/cellar';
import { rustModule } from '../../../system/rust-module.js';

/** @typedef {import('../images-rust/commands.js').Run} Run */

/**
 * What links a compressor to a run's memory, once for each.
 *
 * @template T
 * @param {Uint8Array} bytes32  the module for a memory of 32-bit addresses
 * @param {Uint8Array} bytes64  and of 64-bit ones
 * @returns {(run: Run | undefined) => T}
 */
export function linkedOnce(bytes32, bytes64){
    /** @type {WeakMap<object, T>} */
    const linked = new WeakMap();
    return run=>{
        if (!run)
        {
            throw new Error('a picture is compressed in the run\'s memory, and there is no run');
        }
        const known = linked.get(run.memory) ?? /** @type {T} */ (/** @type {unknown} */ (
            rustModule(run.memory, bytes32, bytes64)));
        linked.set(run.memory, known);
        return known;
    };
}

/**
 * @param {Run} run @param {number} room  bytes of the place it is made in
 * @param {(place: Uint8Array, at: number, give: (strip: Uint8Array) => void) => void} make
 *     with the place, all zeros, and its number in words
 * @returns {(give: (strip: Uint8Array) => void) => void} what gives the strips, each time anew
 */
export function inStrips(run, room, make){
    return give=>{
        const start = run.place(room, { name: 'encode' });
        try
        {
            make(new Uint8Array(bufferReaching(run.memory, start + room), start, room).fill(0),
                start / 4, give);
        }
        finally
        {
            run.give(start);
        }
    };
}

/**
 * A file, or a part of one, whose data's size is said in it or cannot be bounded: the data is made
 * twice, for its size and then to be written.
 *
 * @param {Uint8Array[]} before @param {(give: (strip: Uint8Array) => void) => void} data
 * @param {Uint8Array[]} after
 * @returns {import('./encode.js').Encoding}
 */
export function measured(before, data, after){
    let size = [...before, ...after].reduce((sum, { length })=>sum + length, 0);
    data(strip=>{
        size += strip.length;
    });
    return { size, write: put=>{
        const pass = (/** @type {Uint8Array} */ bytes)=>
            bytes.length > 0 && put(bytes.length, part=>part.set(bytes));
        before.forEach(pass);
        data(pass);
        after.forEach(pass);
    } };
}
