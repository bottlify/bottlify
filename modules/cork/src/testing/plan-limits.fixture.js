/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Programs at a region's own limits: its access plan's rows, its stack's proofs
 * (`plan-limits.test.js`). */

/** Loads, stores, pushes and branches, `count` of them, a branch every `every`.
 * @param {number} seed @param {number} count @param {number} every */
export function longProgram(seed, count, every){
    let state = seed;
    const pick = (/** @type {number} */ n)=>
        (state = Math.imul(state, 1103515245) + 12345 >>> 0) % n;
    const code = [];
    for (let i = 0; i < count; i++)
    {
        const kind = i % every === every - 1 ? 9 : pick(9);
        const base = [0, 1, 2, 3, 6, 7][pick(6)];
        code.push(...kind === 9 ? [0x75, pick(2) * 2, 0x90, 0x90]
            : kind < 5 ? [pick(2) === 0 ? 0x89 : 0x8b, 0x80 | pick(8) << 3 | base, pick(256),
                pick(16), 0, 0]
                : kind < 6 ? [0x50 | pick(4)] : kind < 7 ? [0x58 | pick(4)]
                    : kind < 8 ? [0x83, 0xc0 | base, pick(100)] : [0x01, 0xc0 | pick(4)]);
    }
    return [...code, 0xc3];
}

/** `count` calls out of the region, a branch after each to one tail of forty blocks: esp is proved
 * anew at every return, and the tail is reached from each of them. @param {number} count */
export function calls(count){
    const code = [];
    for (let i = 0; i < count; i++)
    {
        const past = 11 * (count - i - 1);
        // call far away; jz to the tail.
        code.push(0xe8, 0, 0, 0x10, 0, 0x0f, 0x84, past & 0xff, past >> 8, 0, 0);
    }
    return [...code, ...Array(39).fill([0x74, 0]).flat(), 0xc3];
}

/** Blocks that each copy one register to the others: a plan's rows are spent on what the registers
 * have in common. @param {number} count */
export const copying = count=>[...Array(count).fill([0x89, 0xc1, 0x89, 0xc2, 0x89, 0xc3, 0x89, 0xc6,
    0x89, 0xc7, 0x89, 0xc5, 0x8b, 0x46, 0x04, 0x8b, 0x00, 0x8b, 0x00, 0x8b, 0x00, 0x74,
    0]).flat(), 0xc3];

/** mov [eax], edx; mov eax, [eax]: a window of its own at each pair. @param {number} count */
export const pairs = count=>[...Array(count).fill([0x89, 0x10, 0x8b, 0]).flat(), 0xc3];
