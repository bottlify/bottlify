/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A test's memory read as the memory layer hands it out (`FoldRuns` in system/port.js): in
 * pieces that end wherever a multiple of `piece` lies, as frames apart in the RAM do.
 *
 * @param {(address: number, length: number) => Uint8Array} read
 * @param {number} [piece]  none by default: every range is one piece
 * @returns {import('../../../../system/port.js').FoldRuns}
 */
export const foldOver = (read, piece = Infinity)=>(address, length, take, seed)=>{
    let state = seed;
    for (let at = 0; at < length;)
    {
        const next = piece === Infinity ? length
            : Math.min(length, piece - (address + at) % piece + at);
        state = take(state, at, read(address + at, next - at));
        at = next;
    }
    return state;
};

/**
 * The same over bytes read where they lie, each piece told as a place in them.
 *
 * @param {Uint8Array} ram @param {number} [piece]
 * @returns {import('../../../../system/port.js').FoldRuns}
 */
export const runsIn = (ram, piece)=>(address, length, take, seed)=>
    foldOver((at, size)=>ram.subarray(at, at + size), piece)(address, length,
        (state, offset, bytes)=>take(state, offset, ram, address + offset, bytes.length), seed);
