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

/** The bytes of an index, by its type. @param {number} type */
const indexBytes = type=>(type === GL.UNSIGNED_BYTE ? 1 : type === GL.UNSIGNED_SHORT ? 2
    : type === GL.UNSIGNED_INT ? 4 : 0);

/** Why one is left, each a place in the counts: a draw counted makes no words. */
const REASONS = ['no ring', 'an array in the program\'s memory', 'no vertex array',
    'no indices, or of no type', 'more indices than a record takes', 'the ring full', 'not known'];
const [NO_RING, CLIENT_ARRAY, NO_VERTICES, NO_INDICES, TOO_MANY, FULL, UNKNOWN] = REASONS.keys();

/** What is told of: the draws there is a routine for, by their place in the counts. */
const DRAWS = Object.keys(GL_COMMANDS.COMMANDS).filter(name=>
    GL_COMMANDS.COMMANDS[name].arrays || GL_COMMANDS.COMMANDS[name].elements);
export const isDraw = (/** @type {string} */ name)=>DRAWS.includes(name);

/**
 * Words are read signed: past 2 GB one is a number V8 makes an object of.
 *
 * @param {import('../d3d8/commands.js').CommandEntry} entry @param {readonly number[]} args
 * @param {{ i32: (address: number) => number }} guest
 * @param {number} block  the context's; zero with no ring
 * @returns {number}  a place in `REASONS`
 */
function reasonOf(entry, args, guest, block){
    if (block === 0 || guest.i32(block + SHADOW.COMMANDS) === 0)
    {
        return NO_RING;
    }
    const arrays = guest.i32(block + GL_BLOCK.ARRAYS);
    if ((arrays & guest.i32(block + GL_BLOCK.CLIENT_ARRAYS)) !== 0)
    {
        return CLIENT_ARRAY;
    }
    let bytes = 0;
    if (entry.elements)
    {
        const { count, type, indices, most } = entry.elements;
        if ((arrays & 1) === 0)
        {
            return NO_VERTICES;
        }
        if (guest.i32(block + GL_BLOCK.ELEMENT_BUFFER) === 0)
        {
            const width = indexBytes(args[type]);
            const named = args[count] | 0;
            if (args[indices] === 0 || named <= 0 || width === 0)
            {
                return NO_INDICES;
            }
            if (named > most / width)
            {
                return TOO_MANY;
            }
            bytes = named * width;
        }
    }
    const record = COMMAND.ARGS + 4 * entry.args + (bytes + 3 & ~3);
    const room = guest.i32(block + SHADOW.COMMAND_BYTES) - guest.i32(block + SHADOW.COMMAND_HEAD)
        | 0;
    return record > room ? FULL : UNKNOWN;
}

/**
 * @param {string} name @param {readonly number[]} args
 * @param {{ i32: (address: number) => number }} guest @param {number} block
 */
export const whyLeft = (name, args, guest, block)=>
    REASONS[reasonOf(GL_COMMANDS.COMMANDS[name], args, guest, block)];

/** Counts them, by the call and the reason, with how many vertices or indices they had. */
export function createDrawsLeft(){
    const calls = new Float64Array(DRAWS.length * REASONS.length);
    const elements = new Float64Array(calls.length);
    return {
        /**
         * What counts the draws of one call.
         *
         * @param {string} name
         * @returns {(args: readonly number[], guest: { i32: (address: number) => number },
         *     block: number) => void}
         */
        counter(name){
            const entry = GL_COMMANDS.COMMANDS[name];
            const from = DRAWS.indexOf(name) * REASONS.length;
            const count = entry.elements?.count ?? 2;
            return (args, guest, block)=>{
                let reason = reasonOf(entry, args, guest, block);
                if (reason === UNKNOWN && guest.i32(block + SHADOW.COMMAND_HEAD) === 0)
                {
                    // Played since the routine left it: only a full ring starts over.
                    reason = FULL;
                }
                const at = from + reason;
                calls[at]++;
                elements[at] += Math.max(0, args[count] | 0);
            };
        },
        /** @returns {Record<string, { calls: number, elements: number }>} */
        report: ()=>Object.fromEntries([...calls.entries()].filter(([, made])=>made > 0)
            .map(([at, made])=>[`${DRAWS[Math.floor(at / REASONS.length)]}: ${
                REASONS[at % REASONS.length]}`, { calls: made, elements: elements[at] }])),
    };
}
