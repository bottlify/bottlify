/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Chains of x87 arithmetic on singles as a compiler makes them - loads, products, sums of them,
 * exchanges and stores - and the numbers that try what a float cannot hold: products about its
 * smallest normal, sums about the bounds a chain is tested at (`Owes` in emit/x87.js), zeros,
 * denormals, overflows, infinities and NaNs.
 */

import { random } from './seeded-pieces.js';

/** Floats a program reads, at ebp, and where what it stores begins, eight bytes each. */
export const INPUTS = 24, OUTPUTS = 0x100;

/** A sum, a difference and one the other way round: the opcodes of ST0 with STi, of STi with ST0
 * (popping it too), and the middle field of one with memory. */
const SUMS = [[0xc0, 0xc0, 0], [0xe0, 0xe8, 4], [0xe8, 0xe0, 5]];

/**
 * The bytes of a seed's chain, without an end, and how many numbers it stores.
 * @param {number} seed
 */
export function chainOf(seed){
    const next = random(seed);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    /** @type {number[]} */
    const code = [];
    let depth = 0;
    let stored = 0;
    const memory = (/** @type {number} */ op, /** @type {number} */ middle,
        /** @type {number} */ at)=>code.push(op, 0x85 | middle << 3, at & 255, at >> 8, 0, 0);
    const input = ()=>4 * pick(INPUTS);
    const output = ()=>OUTPUTS + 8 * stored++;
    for (let many = 10 + pick(30); many > 0; many--)
    {
        const kind = pick(20);
        const two = depth > 1;
        const other = two ? 1 + pick(depth - 1) : 0;
        if (depth === 0 || kind < 4 && depth < 6)
        {
            // fld dword [m], and most often fmul dword [m]
            memory(0xd9, 0, input());
            depth++;
            pick(3) > 0 && memory(0xd8, 1, input());
        }
        else if (kind < 6)
        {
            memory(0xd8, 1, input());
        }
        else if (kind < 8)
        {
            memory(0xd8, SUMS[pick(3)][2], input());
        }
        else if (kind < 12 && two)
        {
            const [top, register] = SUMS[pick(3)];
            const how = pick(6);
            code.push(...how < 4 ? [0xde, register + other]
                : how === 4 ? [0xd8, top + other] : [0xdc, register + other]);
            depth -= how < 4 ? 1 : 0;
        }
        else if (kind === 12 && two)
        {
            const how = pick(3);
            code.push([0xd8, 0xdc, 0xde][how], 0xc8 + other);
            depth -= how === 2 ? 1 : 0;
        }
        else if (kind === 13)
        {
            memory(0xd8, 6, input());
        }
        else if (kind < 16 && two)
        {
            code.push(0xd9, 0xc8 + other);
        }
        else if (kind === 16 && depth < 6)
        {
            code.push(0xd9, 0xc0 + pick(depth));
            depth++;
        }
        else if (kind === 17)
        {
            code.push(0xd9, pick(2) > 0 ? 0xe0 : 0xe1);
        }
        else if (kind === 18)
        {
            const pops = pick(2);
            memory(pick(2) > 0 ? 0xd9 : 0xdd, 2 + pops, output());
            depth -= pops;
        }
        else if (kind === 19 && two)
        {
            code.push(0xd8, 0xc0 + pick(depth));
        }
    }
    for (; depth > 0; depth--)
    {
        // As doubles, which tell more than the float: an exponent below it, or past it.
        memory(0xdd, 3, output());
    }
    return { code, stored };
}

/** By mode, from which exponent on and how many of them the numbers are of: two kinds by turns. */
const EXPONENTS = [[[120, 14]], [[60, 12]], [[56, 20], [110, 20]], [[1, 60], [100, 60]],
    [[180, 70]], [[1, 250]]];

/** The bits of one run's numbers. @param {() => number} next */
export function numbersOf(next){
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    const mode = pick(EXPONENTS.length);
    return Uint32Array.from({ length: INPUTS }, ()=>{
        const sign = pick(2) * 2 ** 31;
        const rare = pick(40);
        if (rare === 0)
        {
            return sign;
        }
        if (rare === 1 && mode > 2)
        {
            return sign + pick(2 ** 23);
        }
        if (rare < 4 && mode === 5)
        {
            // An infinity, or a NaN.
            return sign + 0x7f800000 + (rare === 2 ? 0 : 1 + pick(0x7ffffe));
        }
        const [from, many] = EXPONENTS[mode][pick(EXPONENTS[mode].length)];
        const fraction = pick(4) === 0 ? 0 : pick(3) === 0 ? 0x7fffff - pick(4) : pick(2 ** 23);
        return sign + (from + pick(many)) * 2 ** 23 + fraction;
    });
}
