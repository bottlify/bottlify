/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * seam - where a region is to stop so that each side of a frame's seam runs translated: a window
 * needs one frame delta, and one over a seam leaves held at every entry.
 */

import { RegisterValues, effect, freshValues } from '../emit/register-values.js';

const FOLLOWED = new RegisterValues();
/** The instructions that reach the stack below its pointer as they start, and at it. */
const PUSHES = new Set(['push', 'call', 'enter', 'pushf']), POPS = new Set(['pop', 'ret', 'popf']);

/**
 * The first instruction of a block whose access, by the registers the block's first instruction
 * goes by, lies past a seam from that one's: its address, or -1. By others it is no matter: the
 * window that left the region held at its entry is one tested there. An access that lies on the
 * seam itself needs both frames wherever the region stops, and ends the look for its registers.
 *
 * @param {import('../region.js').Block} block  its instructions read
 * @param {{ word: 4 | 8, reg: (register: number) => number,
 *     seam: (frame: number) => boolean }} at
 *     reg: what a register holds as the block is entered; seam: whether a frame's end is one
 * @returns {number}
 */
export function seamStop({ instructions }, { word, reg, seam }){
    const count = word === 8 ? 16 : 8;
    const values = freshValues(FOLLOWED.of(count));
    let at = 0;
    /** By the registers of an address, the frame the first instruction's lies in, -1 past a look.
     * @type {Map<string, number>} */
    const frames = new Map();
    /** @param {number} base @param {number} index @param {number} scale @param {number} disp
     * @param {number} size */
    const crosses = (base, index, scale, disp, size)=>{
        const { sym, delta } = values;
        const from = base < 0 ? -1 : sym[base], by = index < 0 ? -1 : sym[index];
        // By what the block was entered with alone: a value made since is not known here.
        if (from >= count || by >= count || from < 0 && by < 0)
        {
            return false;
        }
        const sum = (from < 0 ? 0 : reg(from) + delta[base])
            + (by < 0 ? 0 : (reg(by) + delta[index]) * scale) + disp;
        const start = word === 8 ? sum : sum >>> 0;
        const frame = Math.floor(start / 65536);
        const key = `${from} ${by} ${by < 0 ? 0 : scale}`;
        const first = frames.get(key);
        if ((first !== undefined || at === 0)
            && Math.floor((start + size - 1) / 65536) !== frame)
        {
            frames.set(key, -1);
            return false;
        }
        if (first === undefined && at === 0)
        {
            frames.set(key, frame);
        }
        return first !== undefined && first >= 0 && Math.abs(first - frame) === 1
            && seam(Math.min(first, frame));
    };
    for (; at < instructions.length; at++)
    {
        const one = instructions[at];
        const { op, operands, prefixes } = one;
        for (let k = 0; k < operands.length; k++)
        {
            const { kind, base = -1, index = -1, scale = 1, disp = 0, size, segment, rip }
                = operands[k];
            if (kind === 'mem' && op !== 'lea' && !prefixes.address && rip !== true
                && segment !== 4 && segment !== 5
                && crosses(base, index, scale, disp, Math.max(size, 1)) && at > 0)
            {
                return one.eip;
            }
        }
        if ((PUSHES.has(op) && crosses(4, -1, 1, -word, word)
            || POPS.has(op) && crosses(4, -1, 1, 0, word)) && at > 0)
        {
            return one.eip;
        }
        effect(one, values, false, word);
    }
    return -1;
}
