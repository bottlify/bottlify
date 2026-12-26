/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * used-again - objects of one shape a region needs on its way to publication and never after:
 * taken, given back once nothing names them, and taken again, so that a region leaves none
 * behind. One not given back is only garbage as before.
 */

/** Kept at most: a few batches' worth. */
const MOST = 1024;

/**
 * @template T
 * @param {() => T} make  one more, where none is kept
 * @param {(one: T) => void} clear  has one name nothing, as it is given back
 */
export function usedAgain(make, clear){
    /** @type {T[]} */
    const kept = [];
    return {
        /** @returns {T} */
        take: ()=>kept.pop() ?? make(),
        /** @param {T} one */
        give(one){
            clear(one);
            kept.length < MOST && kept.push(one);
        },
    };
}
