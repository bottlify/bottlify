/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Why a draw came to the host and not into the ring: the checks of its routine
 * (`seam/routines/command.js`) made again on the words it read, before the ring is played. Each
 * costs the program a crossing and ends the run, so the report says which of them do.
 */

import { COMMAND, GL_BLOCK, SHADOW } from '../seam/block.js';
import { GL_COMMANDS } from './commands.js';
import { GL } from './constants.js';

/** The bytes of an index, by its type. @type {Record<number, number>} */
const INDEX_BYTES = { [GL.UNSIGNED_BYTE]: 1, [GL.UNSIGNED_SHORT]: 2, [GL.UNSIGNED_INT]: 4 };

/** What is told of: the draws there is a routine for. */
export const isDraw = (/** @type {string} */ name)=>{
    const entry = GL_COMMANDS.COMMANDS[name];
    return Boolean(entry && (entry.arrays || entry.elements));
};

/**
 * @param {string} name @param {readonly number[]} args
 * @param {{ u32: (address: number) => number }} guest
 * @param {number} block  the context's; zero with no ring
 * @returns {string}
 */
export function whyLeft(name, args, guest, block){
    if (block === 0 || guest.u32(block + SHADOW.COMMANDS) === 0)
    {
        return 'no ring';
    }
    const entry = GL_COMMANDS.COMMANDS[name];
    const arrays = guest.u32(block + GL_BLOCK.ARRAYS);
    if ((arrays & guest.u32(block + GL_BLOCK.CLIENT_ARRAYS)) !== 0)
    {
        return 'an array in the program\'s memory';
    }
    let bytes = 0;
    if (entry.elements)
    {
        const { count, type, indices, most } = entry.elements;
        if ((arrays & 1) === 0)
        {
            return 'no vertex array';
        }
        if (guest.u32(block + GL_BLOCK.ELEMENT_BUFFER) === 0)
        {
            const width = INDEX_BYTES[args[type] >>> 0];
            if (args[indices] === 0 || (args[count] | 0) <= 0 || width === undefined)
            {
                return 'no indices, or of no type';
            }
            bytes = args[count] * width;
            if (bytes > most)
            {
                return 'more indices than a record takes';
            }
        }
    }
    const record = COMMAND.ARGS + 4 * entry.args + (bytes + 3 & ~3);
    const room = guest.u32(block + SHADOW.COMMAND_BYTES) - guest.u32(block + SHADOW.COMMAND_HEAD);
    return record > room ? 'the ring full' : 'not known';
}

/** Counts them, by the call and the reason, with how many vertices or indices they had. */
export function createDrawsLeft(){
    /** @type {Record<string, { calls: number, elements: number }>} */
    const left = {};
    return {
        /**
         * @param {string} name @param {readonly number[]} args
         * @param {{ u32: (address: number) => number }} guest @param {number} block
         */
        note(name, args, guest, block){
            const entry = GL_COMMANDS.COMMANDS[name];
            const count = entry.elements?.count ?? 2;
            const why = `${name}: ${whyLeft(name, args, guest, block)}`;
            const one = left[why] ??= { calls: 0, elements: 0 };
            one.calls++;
            one.elements += Math.max(0, args[count] | 0);
        },
        report: ()=>Object.fromEntries(Object.entries(left).map(([why, { calls, elements }])=>
            [why, { calls, elements }])),
    };
}
