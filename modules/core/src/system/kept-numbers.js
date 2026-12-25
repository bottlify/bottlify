/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** How many are kept, a power of two: a frame's colours and floats as dwords are some dozens. */
const KEPT = 1024;
/** From here on V8 holds a number as an object of its own: a small integer has 31 bits. */
const WIDE = 0x40000000;

/**
 * A reader of dwords handed on as numbers: one met before is the same object again, where the
 * engine makes one at every call it passes a number of 32 bits to - a colour, a float's bits.
 *
 * @returns {(words: Uint32Array, at: number) => number}
 */
export function createKeptNumbers(){
    const words = new Uint32Array(KEPT);
    // Of anything, so that the list holds the objects and not the numbers in them.
    const numbers = /** @type {any[]} */ (new Array(KEPT).fill(null));
    return (from, at)=>{
        const word = from[at];
        if (word < WIDE)
        {
            return word;
        }
        const slot = Math.imul(word, 0x9e3779b1) >>> 22;
        if (words[slot] !== word)
        {
            words[slot] = word;
            numbers[slot] = word;
        }
        return numbers[slot];
    };
}

/** The one a thread's readers of records share. */
export const keptNumber = createKeptNumbers();

/** A dword as a number, unsigned: one that is so already is handed on as it is. @param {number} value */
export const unsignedOf = value=>(value < 0 ? value >>> 0 : value);
