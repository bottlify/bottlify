/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which instructions the wasm interpreter left to the JavaScript one, counted by their opcode:
 * each costs a crossing and its garbage, so one met often belongs in the first. Named by the
 * bytes, `lock 0f b1`, as a decoder's name would hide a group's member (`ff /1`). In 32-bit code
 * the rest of the straight run goes with the one left, uncounted. And how much the JavaScript one
 * ran in all, by why it was given it.
 */

/** The prefixes a name keeps; the segments and the address size are passed over. */
const NAMED = new Map([[0xf0, 'lock'], [0xf2, 'f2'], [0xf3, 'f3'], [0x66, '66']]);
const PASSED = new Set([0x26, 0x2e, 0x36, 0x3e, 0x64, 0x65, 0x67]);
/** The one-byte opcodes whose reg field is part of the opcode. */
const GROUPS = new Set([0x80, 0x81, 0x83, 0x8f, 0xc0, 0xc1, 0xc6, 0xc7, 0xd0, 0xd1, 0xd2, 0xd3,
    0xf6, 0xf7, 0xfe, 0xff]);
const LONGEST = 15;

/** @param {(address: number) => number} byteAt @param {boolean} long  64-bit code */
export function createLeftInstructions(byteAt, long){
    /** @type {Map<string, number>} */
    const counts = new Map();
    /** @type {Record<string, { runs: number, instructions: number }>} */
    const ran = {};
    const hex = (/** @type {number} */ byte)=>byte.toString(16).padStart(2, '0');
    /** @param {number} address */
    const nameOf = address=>{
        /** @type {string[]} */
        const parts = [];
        let at = 0;
        let byte = byteAt(address);
        while (at < LONGEST && (NAMED.has(byte) || PASSED.has(byte)))
        {
            const prefix = NAMED.get(byte);
            prefix !== undefined && !parts.includes(prefix) && parts.push(prefix);
            byte = byteAt(address + ++at);
        }
        if (long && (byte & 0xf0) === 0x40)
        {
            (byte & 8) !== 0 && parts.push('rex.w');
            byte = byteAt(address + ++at);
        }
        const first = byte;
        parts.push(hex(byte));
        if (first === 0x0f)
        {
            const second = byteAt(address + ++at);
            parts.push(hex(second));
            (second === 0x38 || second === 0x3a) && parts.push(hex(byteAt(address + ++at)));
            byte = second;
        }
        if (first === 0x0f ? byte === 0xba || byte === 0xc7 || byte === 0xae : GROUPS.has(byte))
        {
            parts.push(`/${byteAt(address + at + 1) >>> 3 & 7}`);
        }
        return parts.join(' ');
    };
    return {
        /** The instruction at `address` was left. @param {number} address */
        note(address){
            const name = nameOf(address);
            counts.set(name, (counts.get(name) ?? 0) + 1);
        },
        /** The JavaScript interpreter ran `instructions`. @param {string} why
         * @param {number} instructions */
        ran(why, instructions){
            const row = ran[why] ??= { runs: 0, instructions: 0 };
            row.runs++;
            row.instructions += instructions;
        },
        /** By why it was given them. */
        ranBy: ()=>ran,
        /** The `most` met most, each with its count. @param {number} [most] */
        report: (most = 24)=>[...counts].sort((a, b)=>b[1] - a[1]).slice(0, most)
            .map(([name, count])=>`${name}: ${count}`),
    };
}
