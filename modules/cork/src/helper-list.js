/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The runtime functions a call is formed as (`helpers.js`), as what each is told by and made as:
 * apart from what forms them, which needs the decoder, for the translator that has none.
 */

import { CRT_DICTIONARY } from './crt-dictionary.js';

/** @typedef {import('./helpers.js').RuntimeHelper} RuntimeHelper */

/**
 * MSVC 7.1 and 8's `_ftol2`. Its 117 bytes are its signature whole, no byte
 * masked; the quick key of its first sixteen (taken from a copy a program
 * links) lets `helperAt` turn every other call away without hashing all 117.
 *
 * @type {RuntimeHelper}
 */
export const FTOL2 = Object.freeze({
    name: '_ftol2',
    length: 117,
    hash: '9e06322641c7a9f8',
    spans: Object.freeze([Object.freeze([0, 117])]),
    quick: 'ad4c6c0c8c36fade',
    body: Object.freeze([
        0xdd, 0x4c, 0x24, 0xf8,             // fisttp qword [esp-8]
        0x8b, 0x44, 0x24, 0xf8,             // mov eax, [esp-8]
        0x8b, 0x54, 0x24, 0xfc,             // mov edx, [esp-4]
    ]),
});

/**
 * What a call is formed as, by what it does and the bytes around it: every 32-bit helper is of
 * one, known by `kindOfRoutine`. The Rust emitter's table is made of these.
 * @param {readonly RuntimeHelper[]} helpers
 * @returns {Map<string, RuntimeHelper>}
 */
export const routineKinds = helpers=>{
    const kinds = new Map();
    for (const helper of helpers)
    {
        const key = kindOfRoutine(helper.does ?? helper.name, helper.precise);
        if ((helper.bits ?? 32) === 32 && !kinds.has(key))
        {
            kinds.set(key, helper);
        }
    }
    return kinds;
};

/** @param {string} does  what it does, or its name where it is a body alone
 * @param {boolean} [precise] */
export const kindOfRoutine = (does, precise = false)=>(precise ? `${does}, precise` : does);

/**
 * Every helper a call is looked up against: the compiler's own, and the C
 * runtime's functions of the dictionary (`crt-dictionary.js`).
 * @type {readonly RuntimeHelper[]}
 */
export const RUNTIME_HELPERS = Object.freeze([FTOL2, ...CRT_DICTIONARY]);

/**
 * Where a helper's bytes lie from its entry: `[first, end)` as offsets.
 *
 * @param {RuntimeHelper} helper
 * @returns {[number, number]}
 */
export function helperExtent(helper){
    const { spans } = helper;
    if (spans === undefined)
    {
        return [0, helper.length];
    }
    return [Math.min(...spans.map(([offset])=>offset)),
        Math.max(...spans.map(([offset, length])=>offset + length))];
}
