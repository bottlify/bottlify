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
import { glDrawArrays, glDrawElements } from '../seam/gl-inguest.js';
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

/** The block a draw is judged by, in place, the program's memory where its indices are read, and
 * how many bytes its record would take. */
const NO_BLOCK = new Int32Array(0);
const JUDGED = { words: /** @type {Int32Array | Uint32Array} */ (NO_BLOCK), at: 0,
    bytes: 0, guest: /** @type {import('../../../system/port.js').Port | null} */ (null) };
/** Where the judged block and its ring lie: past what a 32-bit program's indices are in. */
const BLOCK = 0xfff00000;
const RING = 0xfff80000;
/** A word of the judged block, its ring empty. @param {number} at */
const blockWord = at=>(at === SHADOW.COMMANDS || at === SHADOW.COMMAND_BYTES ? RING
    : at === SHADOW.COMMAND_HEAD ? 0 : JUDGED.words[JUDGED.at + (at >> 2)] >>> 0);
/** Memory with nothing in it but the block, of a ring with room, and indices: the routine writes
 * nowhere. */
const JUDGE = /** @type {any} */ ({
    pointerBytes: 4,
    teb: ()=>0,
    u8: (/** @type {number} */ address)=>JUDGED.guest?.u8(address) ?? 0,
    u16: (/** @type {number} */ address)=>JUDGED.guest?.u16(address) ?? 0,
    u32: (/** @type {number} */ address)=>(address < 0x10000 ? BLOCK
        : address < BLOCK ? JUDGED.guest?.u32(address) ?? 0 : blockWord(address - BLOCK)),
    setU32: ()=>{},
    copyUp: ()=>{},
    compareExchange: (/** @type {number} */ address, /** @type {number} */ expected,
        /** @type {number} */ next)=>
    {
        if (address === BLOCK + SHADOW.COMMAND_HEAD)
        {
            JUDGED.bytes = next - expected;
        }
        return expected;
    },
    host: ()=>{
        JUDGED.bytes = -1;
    },
});
/**
 * The bytes of the record a draw from the program's memory makes, by its routine's own source;
 * -1 where that leaves the draw.
 *
 * @param {boolean} indexed @param {readonly number[]} args @param {BlockWords} block
 * @param {import('../../../system/port.js').Port | null} guest
 */
const recordOf = (indexed, args, block, guest)=>{
    JUDGED.words = block.words;
    JUDGED.at = block.at;
    JUDGED.bytes = -1;
    JUDGED.guest = guest;
    try
    {
        indexed ? glDrawElements(JUDGE, args[0] >>> 0, args[1] >>> 0, args[2] >>> 0, args[3] >>> 0)
            : glDrawArrays(JUDGE, args[0] >>> 0, args[1] >>> 0, args[2] >>> 0);
    }
    catch {
        // Indices that are not there are the host's to fault on.
        JUDGED.bytes = -1;
    }
    JUDGED.guest = null;
    JUDGED.words = NO_BLOCK;
    return JUDGED.bytes;
};

/**
 * @param {import('../d3d8/commands.js').CommandEntry} entry @param {readonly number[]} args
 * @param {BlockWords | null} block  null with no ring
 * @param {import('../../../system/port.js').Port | null} guest
 * @returns {number}  a place in `REASONS`
 */
function reasonOf(entry, args, block, guest){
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
    const room = words[at + (SHADOW.COMMAND_BYTES >> 2)] - words[at + (SHADOW.COMMAND_HEAD >> 2)]
        | 0;
    let bytes = 0;
    if ((arrays & words[at + (GL_BLOCK.CLIENT_ARRAYS >> 2)]) !== 0)
    {
        const record = entry.copies === undefined ? -1
            : recordOf(entry.copies === 'elements', args, block, guest);
        return record < 0 ? CLIENT_ARRAY : record > room ? FULL : UNKNOWN;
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
    return record > room ? FULL : UNKNOWN;
}

/**
 * @param {string} name @param {readonly number[]} args @param {BlockWords | null} block
 * @param {import('../../../system/port.js').Port | null} [guest]  where its indices are
 */
export const whyLeft = (name, args, block, guest = null)=>
    REASONS[reasonOf(GL_COMMANDS.COMMANDS[name], args, block, guest)];

/** Counts them, by the call and the reason, with how many vertices or indices they had. */
/** @param {import('../../../system/port.js').Port | null} [guest]  the program's memory */
export function createDrawsLeft(guest = null){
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
                let reason = reasonOf(entry, args, block, guest);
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
