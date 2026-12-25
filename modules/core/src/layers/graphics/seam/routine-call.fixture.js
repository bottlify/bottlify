/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];

/** The 64-bit caller's registers by argument, `mov reg, imm32` with its upper half zero. */
const LONG_ARGUMENTS = [[0xb9], [0xba], [0x41, 0xb8], [0x41, 0xb9]];

/**
 * A program that calls a routine of ours, `this` first of its arguments, and halts: stdcall in a
 * 32-bit process, the x64 convention in a 64-bit one, each argument below 4 GiB.
 *
 * @param {32 | 64} bits @param {number} at  where the program lies
 * @param {number} target @param {number[]} given
 */
export function callOf(bits, at, target, given){
    /** @type {number[]} */
    const code = [];
    if (bits === 64)
    {
        const frame = 40 + 16 * Math.ceil(Math.max(0, given.length - 4) / 2);
        code.push(0x48, 0x83, 0xec, frame);                      // sub rsp, frame
        given.forEach((value, k)=>code.push(...k < 4 ? LONG_ARGUMENTS[k]
            // mov dword [rsp+d], value: its slot's upper half stays 0
            : [0xc7, 0x44, 0x24, 32 + 8 * (k - 4)], ...u32(value)));
    }
    else
    {
        for (const value of [...given].reverse())
        {
            code.push(0x68, ...u32(value));                      // push value
        }
    }
    code.push(0xe8, ...u32((target - (at + code.length + 5)) | 0), 0xf4); // call target; hlt
    return code;
}
