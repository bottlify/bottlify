/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What the gates of a run played by the crate share: seeded picks, and a table of pointers. */

import assert from 'node:assert/strict';
import { random as sequence } from '../../../../../cork/src/testing/sequences.js';

export const POINTER_BITS = 13;
/** The words of a table of pointers and the numbers behind them. */
export const TABLE_WORDS = 2 << POINTER_BITS;

/** @param {number} seed */
export const random = seed=>{
    const next = sequence(seed);
    return { int: (/** @type {number} */ most)=>Math.floor(next() * most),
        chance: (/** @type {number} */ part)=>next() < part,
        u32: ()=>Math.floor(next() * 2 ** 32) >>> 0,
        /** @template T @param {readonly T[]} list @returns {T} */
        pick: list=>list[Math.floor(next() * list.length)] };
};
const AS_FLOAT = new Float32Array(1);
const AS_WORD = new Uint32Array(AS_FLOAT.buffer);
/** @param {number} value */
export const bitsOf = value=>{
    AS_FLOAT[0] = value;
    return AS_WORD[0];
};
/** Every number of a structure, in its fields' order, as a float's bits. @param {any} value
 * @returns {number[]} */
export const floatsOf = value=>(typeof value === 'number' ? [bitsOf(value)]
    : Object.values(value).flatMap(floatsOf));

/**
 * The objects a run names, by the pointers it names them by, in the table `play` looks them up in.
 *
 * @param {Uint32Array} words @param {number} at  the table's first word among them
 */
export function namesIn(words, at){
    /** @type {Map<number, { ref: any, number: number, kind: string }>} */
    const byPointer = new Map();
    let pointer = 0x10000;
    return {
        byPointer,
        /** @param {any} ref @param {string} kind @param {number} number */
        named(ref, kind, number){
            pointer += 176;
            byPointer.set(pointer, { ref, number, kind });
            const from = Math.imul(pointer, 0x9e3779b1) >>> 32 - POINTER_BITS;
            for (let probe = 0; ; probe++)
            {
                assert.ok(probe < 8, 'a place for it');
                const spot = at + (from + probe & (1 << POINTER_BITS) - 1);
                if (words[spot] === 0)
                {
                    words[spot] = pointer;
                    words[spot + (1 << POINTER_BITS)] = number;
                    return pointer;
                }
            }
        },
        /** A pointer to some object of a kind, or none. @param {string} kind
         * @param {ReturnType<typeof random>} rng */
        one: (kind, rng)=>(rng.chance(0.15) ? 0
            : rng.pick([...byPointer].filter(([, { kind: of }])=>of === kind)
                .map(([place])=>place)) ?? 0),
    };
}
