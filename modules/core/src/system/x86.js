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
    for (let settled = false; !settled;)
    {
        settled = true;
        let at = 0;
        for (const part of parts)
        {
            if ('label' in part)
            {
                labels.set(part.label, at);
            }
            at += sizeOf(part);
        }
        at = 0;
        for (const part of parts)
        {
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
    /** @type {number[]} */
    const out = [];
    /** @type {Routine['jumps']} */
    const jumps = [];
    for (const part of parts)
    {
        if (Array.isArray(part))
        {
            out.push(...part);
        }
        else if ('jcc' in part)
        {
            const target = labels.get(part.to);
            if (target === undefined)
            {
                throw new Error(`no label ${part.to}`);
            }
            const rel = target - (out.length + sizeOf(part));
            if (sizeOf(part) === 2)
            {
                out.push(part.jcc, rel & 0xff);
                continue;
            }
            const opcode = part.jcc === 0xeb ? [0xe9] : [0x0f, part.jcc + 0x10];
            out.push(...opcode, ...imm32(rel | 0));
        }
        else if (!('label' in part))
        {
            const calls = 'call' in part;
            jumps.push({ at: out.length + 1, trap: calls ? part.call : part.jmp });
            out.push(calls ? 0xe8 : 0xe9, 0, 0, 0, 0);
        }
    }
    return { code: new Uint8Array(out), jumps };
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
