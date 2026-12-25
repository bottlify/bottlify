/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The bytes of an x86 instruction's 32-bit immediate or displacement, as the
 * routines the engine writes into the guest put them together: little-endian,
 * the value's low dword whatever its sign.
 *
 * @param {number} value
 * @returns {number[]}
 */
export const imm32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff,
    value >>> 24 & 0xff];

/** `imm32` written into a routine's bytes. @param {Uint8Array} code @param {number} at @param {number} value */
export function setImm32(code, at, value){
    code[at] = value;
    code[at + 1] = value >>> 8;
    code[at + 2] = value >>> 16;
    code[at + 3] = value >>> 24;
}

/**
 * A routine's parts: bytes, a label, a branch `{ jcc, to }` to one, or a `call`
 * or `jmp` of what is outside it, by a name its caller knows it by.
 *
 * @typedef {number[] | { label: string } | { jcc: number, to: string, near?: boolean }
 *     | { call: string } | { jmp: string }} Part
 * @typedef {{ code: Uint8Array, jumps: { at: number, trap: string }[] }} Routine
 *     `jumps`: where each rel32 to something outside lies, zero until it is placed
 */

/**
 * Lays out a routine whose branches name their targets, so that no
 * displacement is counted by hand: a branch becomes two bytes once every label
 * has a position -- or five or six, `jmp`/`jcc rel32`, when it says `near` or
 * its target is past a byte's reach: one source is laid out for two widths, and
 * what is near in the i386 need not be in a 64-bit process's longer instructions.
 *
 * @param {Part[]} parts
 * @returns {Routine}
 */
export function layOut(parts){
    /** The branches a byte does not reach, found by laying the routine out again. */
    const far = new Set();
    /** @param {Part} part */
    const sizeOf = part=>(Array.isArray(part) ? part.length : 'label' in part ? 0
        : !('jcc' in part) ? 5 : !part.near && !far.has(part) ? 2 : part.jcc === 0xeb ? 5 : 6);
    /** @type {Map<string, number>} */
    const labels = new Map();
    let size = 0;
    for (let settled = false; !settled;)
    {
        settled = true;
        size = 0;
        for (let i = 0; i < parts.length; i++)
        {
            const part = parts[i];
            if ('label' in part)
            {
                labels.set(part.label, size);
            }
            size += sizeOf(part);
        }
        for (let i = 0, at = 0; i < parts.length; i++)
        {
            const part = parts[i];
            at += sizeOf(part);
            if (!('jcc' in part) || sizeOf(part) !== 2)
            {
                continue;
            }
            const rel = (labels.get(part.to) ?? at) - at;
            if (rel < -128 || rel > 127)
            {
                if (part.jcc !== 0xeb && (part.jcc & 0xf0) !== 0x70)
                {
                    throw new Error(`branch to ${part.to} does not fit a byte`);
                }
                far.add(part);
                settled = false;
            }
        }
    }
    // Written where it stays: a library places hundreds of routines at a start.
    const code = new Uint8Array(size);
    /** @type {Routine['jumps']} */
    const jumps = [];
    let at = 0;
    for (let i = 0; i < parts.length; i++)
    {
        const part = parts[i];
        if (Array.isArray(part))
        {
            code.set(part, at);
            at += part.length;
        }
        else if ('jcc' in part)
        {
            const target = labels.get(part.to);
            if (target === undefined)
            {
                throw new Error(`no label ${part.to}`);
            }
            const length = sizeOf(part);
            const rel = target - (at + length);
            if (length === 2)
            {
                code[at] = part.jcc;
                code[at + 1] = rel;
            }
            else
            {
                if (length === 5)
                {
                    code[at] = 0xe9;
                }
                else
                {
                    code[at] = 0x0f;
                    code[at + 1] = part.jcc + 0x10;
                }
                setImm32(code, at + length - 4, rel);
            }
            at += length;
        }
        else if (!('label' in part))
        {
            const calls = 'call' in part;
            jumps.push({ at: at + 1, trap: calls ? part.call : part.jmp });
            code[at] = calls ? 0xe8 : 0xe9;
            at += 5;
        }
    }
    return { code, jumps };
}

/** A routine that calls nothing outside itself. @param {Part[]} parts */
export const assemble = parts=>layOut(parts).code;

/**
 * A routine's own bytes made those it has at `at`, each call of what is outside it
 * reaching the address `targets` gives for its name.
 *
 * @param {Routine} routine @param {number} at @param {Record<string, number>} targets
 */
export function linkedAt({ code, jumps }, at, targets){
    for (const { at: from, trap } of jumps)
    {
        code.set(imm32(targets[trap] - (at + from + 4)), from);
    }
    return code;
}
