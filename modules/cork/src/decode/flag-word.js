/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { AF, ARITH_FLAGS, CF, DF, OF, PF, SF, ZF } from './table.js';

/** The flags an instruction's masks name, in the order of their bits in its word: `popf` too
 * is told by these, the others being the host's to change. */
const NAMED = [CF, PF, AF, ZF, SF, OF, DF];
/** A byte of the word for each mask: read, written, and of those left undefined. */
const WRITTEN = 8, UNDEFINED = 16;

/** By a mask's seven bits, the mask in EFLAGS' places. */
const PLACES = new Uint16Array(1 << NAMED.length);
for (let bits = 0; bits < PLACES.length; bits++)
{
    PLACES[bits] = NAMED.reduce((mask, flag, k)=>mask | (bits >> k & 1 ? flag : 0), 0);
}

/** @param {number} mask */
function bitsOf(mask){
    if ((mask & ~(ARITH_FLAGS | DF)) !== 0)
    {
        throw new Error(`flag word: no bit for the flags 0x${mask.toString(16)}`);
    }
    return NAMED.reduce((bits, flag, k)=>bits | (mask & flag ? 1 << k : 0), 0);
}

/**
 * What an instruction does to the flags, in one word (`Instruction.flags`): a row of a table
 * holds it, where three masks of EFLAGS' bits take 36. A flag it has no bit for is an error.
 *
 * @param {import('./table.js').Flags} flags
 */
export const flagWordOf = ({ r, w, u })=>bitsOf(r) | bitsOf(w) << WRITTEN
    | bitsOf(u) << UNDEFINED;

/** @typedef {{ readonly flags: number }} Flagged */

/** The flags an instruction reads, in EFLAGS' places. @param {Flagged} instruction */
export const flagsRead = ({ flags })=>PLACES[flags & 0x7f];

/** Those it writes, to a value defined or not. @param {Flagged} instruction */
export const flagsWritten = ({ flags })=>PLACES[flags >>> WRITTEN & 0x7f];

/** Those it leaves undefined. @param {Flagged} instruction */
export const flagsUndefined = ({ flags })=>PLACES[flags >>> UNDEFINED & 0x7f];

/** Those it writes to a defined value. @param {Flagged} instruction */
export const flagsDefined = ({ flags })=>PLACES[(flags >>> WRITTEN & ~(flags >>> UNDEFINED))
    & 0x7f];

/** Those whose value before it is gone after it. @param {Flagged} instruction */
export const flagsChanged = ({ flags })=>PLACES[(flags >>> WRITTEN | flags >>> UNDEFINED)
    & 0x7f];

/** Whether it touches no flag of `mask`, read or written.
 * @param {Flagged} instruction @param {number} mask */
export const flagsApart = (instruction, mask)=>
    ((flagsRead(instruction) | flagsChanged(instruction)) & mask) === 0;
