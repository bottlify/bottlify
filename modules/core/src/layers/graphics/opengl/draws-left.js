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
import { glDrawArrays } from '../seam/gl-inguest.js';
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
 * The context's block as its ring's reader has it in place: read by its address, an address past
 * 2 GB is a number V8 makes an object of at every call it is handed to.
 *
 * @typedef {{ words: Int32Array | Uint32Array, at: number }} BlockWords
 */

/** The block a draw is judged by, in place, and how many bytes of vertices it would copy. */
const JUDGED = { words: /** @type {Int32Array | Uint32Array} */ (new Int32Array(0)), at: 0,
    bytes: 0 };
/** Where the judged block and its ring lie, and where its record's word of the bytes is. */
const BLOCK = 0x1000;
const RING = 0x100000;
const RECORD_BYTES = RING + COMMAND.ARGS + 16;
/** Memory with nothing in it but the block, of a ring with room: the routine writes nowhere. */
const JUDGE = /** @type {any} */ ({
    pointerBytes: 4,
    teb: ()=>0,
    u8: ()=>0,
    u32: (/** @type {number} */ address)=>(address < BLOCK ? BLOCK
        : address === BLOCK + SHADOW.COMMANDS ? RING
            : address === BLOCK + SHADOW.COMMAND_BYTES ? RING
                : address === BLOCK + SHADOW.COMMAND_HEAD ? 0
                    : JUDGED.words[JUDGED.at + (address - BLOCK >> 2)] >>> 0),
    setU32: (/** @type {number} */ address, /** @type {number} */ value)=>{
        if (address === RECORD_BYTES)
        {
            JUDGED.bytes = value;
        }
    },
    copyUp: ()=>{},
    compareExchange: (/** @type {number} */ _, /** @type {number} */ expected)=>expected,
    host: ()=>{
        JUDGED.bytes = -1;
    },
});
/**
 * The bytes of the program's vertices glDrawArrays' routine copies, by its own source; -1 where
 * it leaves the draw.
 *
 * @param {readonly number[]} args @param {BlockWords} block
 */
const verticesCopied = (args, block)=>{
    JUDGED.words = block.words;
    JUDGED.at = block.at;
    JUDGED.bytes = -1;
    glDrawArrays(JUDGE, args[0] >>> 0, args[1] >>> 0, args[2] >>> 0);
    return JUDGED.bytes;
};

/**
 * @param {import('../d3d8/commands.js').CommandEntry} entry @param {readonly number[]} args
 * @param {BlockWords | null} block  null with no ring
 * @returns {number}  a place in `REASONS`
 */
function reasonOf(entry, args, block){
    if (block === null)
    {
        return NO_RING;
    }
    const { words, at } = block;
    if (words[at + (SHADOW.COMMANDS >> 2)] === 0)
    {
        return NO_RING;
    }
    const arrays = words[at + (GL_BLOCK.ARRAYS >> 2)];
    let bytes = 0;
    if ((arrays & words[at + (GL_BLOCK.CLIENT_ARRAYS >> 2)]) !== 0)
    {
        bytes = entry.elements ? -1 : verticesCopied(args, block);
        if (bytes < 0)
        {
            return CLIENT_ARRAY;
        }
    }
    if (entry.elements)
    {
        const { count, type, indices, most } = entry.elements;
        if ((arrays & 1) === 0)
        {
            return NO_VERTICES;
        }
        if (words[at + (GL_BLOCK.ELEMENT_BUFFER >> 2)] === 0)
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
    const room = words[at + (SHADOW.COMMAND_BYTES >> 2)] - words[at + (SHADOW.COMMAND_HEAD >> 2)]
        | 0;
    return record > room ? FULL : UNKNOWN;
}

/** @param {string} name @param {readonly number[]} args @param {BlockWords | null} block */
export const whyLeft = (name, args, block)=>
    REASONS[reasonOf(GL_COMMANDS.COMMANDS[name], args, block)];

/** Counts them, by the call and the reason, with how many vertices or indices they had. */
export function createDrawsLeft(){
    const calls = new Float64Array(DRAWS.length * REASONS.length);
    const elements = new Float64Array(calls.length);
    return {
        /**
         * What counts the draws of one call.
         *
         * @param {string} name
         * @returns {(args: readonly number[], block: BlockWords | null) => void}
         */
        counter(name){
            const entry = GL_COMMANDS.COMMANDS[name];
            const from = DRAWS.indexOf(name) * REASONS.length;
            const count = entry.elements?.count ?? 2;
            return (args, block)=>{
                let reason = reasonOf(entry, args, block);
                if (reason === UNKNOWN && block !== null
                    && block.words[block.at + (SHADOW.COMMAND_HEAD >> 2)] === 0)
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
