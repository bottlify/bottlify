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

/** Which argument counts what a draw the ring has none of draws. @type {Record<string, number>} */
const COUNTED = { glDrawRangeElements: 3 };

/** What is told of: the draws there is a routine for, and those by another name. */
export const isDraw = (/** @type {string} */ name)=>name in COUNTED
    || Boolean(GL_COMMANDS.COMMANDS[name]?.arrays || GL_COMMANDS.COMMANDS[name]?.elements);

/**
 * @param {string} name @param {readonly number[]} args
 * @param {((word: number) => number) | null} word  of the context's block; null without a ring
 * @returns {string}
 */
export function whyLeft(name, args, word){
    if (word === null || word(SHADOW.COMMANDS) === 0)
    {
        return 'no ring';
    }
    const entry = GL_COMMANDS.COMMANDS[name];
    if (!entry)
    {
        return 'no routine';
    }
    const arrays = word(GL_BLOCK.ARRAYS);
    if ((arrays & word(GL_BLOCK.CLIENT_ARRAYS)) !== 0)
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
        if (word(GL_BLOCK.ELEMENT_BUFFER) === 0)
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
    return word(SHADOW.COMMAND_HEAD) + record > word(SHADOW.COMMAND_BYTES) ? 'the ring full'
        : 'not known';
}

/** Counts them, by the call and the reason, with how many vertices or indices they had. */
export function createDrawsLeft(){
    /** @type {Record<string, { calls: number, elements: number }>} */
    const left = {};
    return {
        /**
         * @param {string} name @param {readonly number[]} args
         * @param {((word: number) => number) | null} word
         */
        note(name, args, word){
            const entry = GL_COMMANDS.COMMANDS[name];
            const count = entry?.elements?.count ?? COUNTED[name] ?? 2;
            const one = left[`${name}: ${whyLeft(name, args, word)}`] ??= { calls: 0, elements: 0 };
            one.calls++;
            one.elements += Math.max(0, args[count] | 0);
        },
        report: ()=>structuredClone(left),
    };
}
