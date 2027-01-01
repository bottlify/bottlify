/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread followed an instruction at a time from a host call that gave it an address in one place
 * of its own stack, until it lets go of it: whether it ever has that address. While no register
 * holds one of the range, none was stored elsewhere, added to or handed on, so no other thread
 * has it either. What moves memory to memory, or through registers not looked at, is taken for
 * having it, before it runs.
 */

/** One-byte instructions that move memory with no general register: POP to memory, MOVS, and the
 * x87's. */
const UNSEEN = new Set([0x8f, 0xa4, 0xa5, 0xd8, 0xd9, 0xda, 0xdb, 0xdc, 0xdd, 0xde, 0xdf]);
/** Two-byte ones (0F xx) that leave nothing outside the general registers, as first and last. */
const SEEN = /** @type {const} */ ([[0x05, 0x05], [0x0b, 0x0b], [0x18, 0x1f], [0x31, 0x31],
    [0x40, 0x4f], [0x80, 0x9f], [0xa2, 0xa5], [0xab, 0xad], [0xaf, 0xb1], [0xb3, 0xb3],
    [0xb6, 0xb7], [0xba, 0xbf], [0xc0, 0xc1], [0xc7, 0xcf]]);
/** The prefixes an instruction may have before its opcode, a REX among them in long mode. */
const PREFIXES = new Set([0x26, 0x2e, 0x36, 0x3e, 0x64, 0x65, 0x66, 0x67, 0xf0, 0xf2, 0xf3]);
const LONGEST = 15;
/** @param {number} one @param {boolean} long */
const isPrefix = (one, long)=>PREFIXES.has(one) || long && (one & 0xf0) === 0x40;

/**
 * Whether an instruction moves what its memory holds where no general register shows it.
 *
 * @param {(index: number) => number} byte  of the instruction, by its place in it: an address
 *     handed over is an object made where the engine keeps no more than 30 bits without one
 * @param {boolean} long
 */
export function movesUnseen(byte, long){
    let next = 0;
    while (next < LONGEST && isPrefix(byte(next), long))
    {
        next++;
    }
    const opcode = byte(next);
    if (opcode !== 0x0f)
    {
        // C4, C5 and 62 are VEX and EVEX in long mode, and with a register form at 32 bits.
        return UNSEEN.has(opcode) || opcode === 0xc4 || opcode === 0xc5 || opcode === 0x62;
    }
    const second = byte(next + 1);
    for (let k = 0; k < SEEN.length; k++)
    {
        if (second >= SEEN[k][0] && second <= SEEN[k][1])
        {
            return false;
        }
    }
    return true;
}

/**
 * @typedef {{ from: number, to: number, stackFrom: number, stackTo: number, left: number,
 *     has: () => void }} Watched  the range; the thread's stack; the instructions it is followed
 *     for; and what is called once it may have an address of the range, before it goes on
 */
