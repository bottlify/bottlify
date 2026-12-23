/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Seeded programs of short instructions that branch, call and return among themselves. */

/** Seeded 32-bit words. @param {number} seed */
export const wordsOf = seed=>()=>{
    seed = Math.imul(seed ^ seed >>> 15, seed | 1);
    seed ^= seed + Math.imul(seed ^ seed >>> 7, seed | 61);
    return (seed ^ seed >>> 14) >>> 0;
};

/** add eax, ecx; dec ecx; xor edx, eax; add ebx, 3; sub esi, ecx. */
const PLAIN = [[0x01, 0xc8], [0x83, 0xe9, 0x01], [0x31, 0xc2], [0x83, 0xc3, 0x03], [0x29, 0xce]];

/**
 * @param {number} base @param {() => number} next @param {number} count  its instructions
 */
export function branchingProgram(base, next, count){
    /** @type {{ at: number, bytes: number[], to?: number }[]} */
    const all = [];
    let at = base;
    for (let i = 0; i < count; i++)
    {
        const pick = next() % 12;
        const bytes = pick < 5 ? PLAIN[next() % PLAIN.length] : pick < 9 ? [0x0f, 0x84, 0, 0, 0, 0]
            : pick === 9 ? [0xe9, 0, 0, 0, 0] : pick === 10 ? [0xe8, 0, 0, 0, 0] : [0xc3];
        all.push({ at, bytes, ...pick < 5 || pick > 10 ? {} : { to: next() % count } });
        at += bytes.length;
    }
    const code = new Uint8Array(at - base + 16).fill(0xc3);
    for (const { at: from, bytes, to } of all)
    {
        code.set(bytes, from - base);
        if (to !== undefined)
        {
            new DataView(code.buffer).setInt32(from - base + bytes.length - 4,
                all[to].at - (from + bytes.length), true);
        }
    }
    return { code, starts: all.map(one=>one.at),
        read: (/** @type {number} */ address)=>code[address - base] ?? 0xc3 };
}
