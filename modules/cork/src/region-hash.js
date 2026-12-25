/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * region-hash - a region's hash as the two words it is. Its text is the name a store knows the
 * region by: a translator, which only compares it and passes it on, makes none.
 */

/** @param {number} word */
const digits = word=>(word >>> 0).toString(16).padStart(8, '0');

/** @param {number} high @param {number} low */
export const hashText = (high, low)=>digits(high) + digits(low);

/** The word eight digits of a text are, from `from` on. @param {string} text
 * @param {number} from */
export function hexWord(text, from){
    let word = 0;
    for (let i = from; i < from + 8 && i < text.length; i++)
    {
        const code = text.charCodeAt(i) | 0x20;
        word = word << 4 | (code > 0x39 ? code - 0x57 : code - 0x30);
    }
    return word;
}

/** What names its hash: by its words where it has them, as a region of a thread's own record
 * does, whose text would be made for the asking.
 * @typedef {{ readonly hash: string, hashHigh?: number, hashLow?: number }} Hashed */

/** @param {Hashed} one */
export const highOf = one=>one.hashHigh ?? hexWord(one.hash, 0);

/** @param {Hashed} one */
export const lowOf = one=>one.hashLow ?? hexWord(one.hash, 8);

/** @param {Hashed} a @param {Hashed} b */
export const sameHash = (a, b)=>highOf(a) === highOf(b) && lowOf(a) === lowOf(b);
