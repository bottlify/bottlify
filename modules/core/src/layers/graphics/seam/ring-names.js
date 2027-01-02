/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The objects a run of a Direct3D 7 to 9 command ring names, found by one pass in Rust (`names` in
 * `remote/walk-rust/lib.rs`) over a table of pointers in the run's memory: where a pointer is in
 * it is its object's number. A pointer comes in as a record first names it and goes as the
 * publisher forgets it, before another object can have it.
 */

import { placedRecords } from '../d3d8/commands.js';
import { sizedList } from '../internal/sized-list.js';
import { reachOf } from '../remote/ring-walk.js';

/** The room's words (`lib.rs`), and after the pointers one moved on (`reachOf`). */
const FOUND = 1;
const MOST_FOUND = 1023;
const POINTERS = FOUND + MOST_FOUND;
const POINTER_BITS = 13;
const NUMBERS = 1 << POINTER_BITS;
const PROBES = 8;
const TURN = POINTERS + NUMBERS;
/** And each set's commands: a bit an argument that is an object. */
const WHICH = TURN + 1;
/** The sets a process has: Direct3D 7's, 8's and 9's. */
const SETS = 3;
const SLOTS = 192;

/** @typedef {import('../d3d8/commands.js').ByteSource} ByteSource */
/** @typedef {{ commandObjects: (records: ByteSource, objectAt: (pointer: number) => any,
 *     each?: null, lists?: any[][]) => any[],
 *     namedArguments: () => Int32Array }} Commands */

/**
 * @param {{ room?: ((words: number) => import('../remote/ring-walk.js').WalkRoom) | null,
 *     publisher: { objectAt: (pointer: number) => any,
 *         onForgotten?: (told: (pointer: number) => void) => void } }} deps
 * @returns {{ of: (commands: Commands, records: ByteSource, lists: any[][]) => any[],
 *     told: () => string }}  the objects a run's records name, in their order, null for none, in a
 *     list of `lists`; and how they were found, for a report
 */
export function createRingNames({ room, publisher }){
    const { objectAt } = publisher;
    if (!room || !publisher.onForgotten)
    {
        return { told: ()=>'one by one: no run\'s memory',
            of: (commands, records, lists)=>
                commands.commandObjects(records, objectAt, null, lists) };
    }
    /** @type {import('../remote/ring-walk.js').WalkRoom | null} */
    let made = null;
    /** The object of each number. @type {any[]} */
    const objects = new Array(NUMBERS).fill(null);
    /** Of the run being read. @type {any[]} */
    const found = [];
    /** Where each set's bits begin. @type {Map<Commands, number>} */
    const sets = new Map();
    const lie = { words: new Int32Array(0), at: 0 };
    let reaches = reachOf(null, TURN);

    /** @param {number} pointer @returns {number} its number, or -1 */
    const numberOf = pointer=>{
        const { words } = /** @type {NonNullable<typeof made>} */ (made);
        const from = Math.imul(pointer, 0x9e3779b1) >>> 32 - POINTER_BITS;
        for (let probe = 0; probe < PROBES; probe++)
        {
            const number = from + probe & NUMBERS - 1;
            if (words[POINTERS + number] === (pointer | 0))
            {
                return number;
            }
        }
        return -1;
    };
    /** A free place for it, or that of the first looked at. @param {number} pointer */
    const placeFor = pointer=>{
        const { words } = /** @type {NonNullable<typeof made>} */ (made);
        const from = Math.imul(pointer, 0x9e3779b1) >>> 32 - POINTER_BITS;
        for (let probe = 0; probe < PROBES; probe++)
        {
            const number = from + probe & NUMBERS - 1;
            if (words[POINTERS + number] === 0)
            {
                return number;
            }
        }
        return from;
    };
    publisher.onForgotten(pointer=>{
        const number = made === null || pointer === 0 || pointer > 0xffffffff ? -1
            : numberOf(pointer);
        if (number >= 0)
        {
            /** @type {NonNullable<typeof made>} */ (made).words[POINTERS + number] = 0;
            objects[number] = null;
        }
    });

    /** Where a set's bits begin in the room, which is made with the first. @param {Commands} commands */
    const bitsOf = commands=>{
        if (made === null)
        {
            made = room(WHICH + SETS * SLOTS);
            reaches = reachOf(made, TURN);
        }
        const named = commands.namedArguments();
        if (sets.size === SETS || named.length > SLOTS)
        {
            throw new RangeError(`ring names: ${sets.size + 1} sets, one of ${named.length}`);
        }
        const at = WHICH + sets.size * SLOTS;
        for (let slot = 0; slot < named.length; slot++)
        {
            made.words[at + slot] = named[slot];
        }
        sets.set(commands, at);
        return at;
    };
    /**
     * The objects of the record a pass stopped at, looked up as the publisher has them, each
     * known from then on.
     *
     * @param {number} at @param {number} bits @param {number} count  found so far
     */
    const ask = (at, bits, count)=>{
        const { words } = /** @type {NonNullable<typeof made>} */ (made);
        for (let left = bits; left !== 0; left &= left - 1)
        {
            const pointer = lie.words[at + 2 + 31 - Math.clz32(left & -left)] >>> 0;
            const object = pointer === 0 ? null : objectAt(pointer);
            found[count++] = object;
            if (object !== null && numberOf(pointer) < 0)
            {
                const number = placeFor(pointer);
                words[POINTERS + number] = pointer;
                objects[number] = object;
            }
        }
        return count;
    };

    const figures = { found: 0, asked: 0, apart: 0 };
    /** @param {Commands} commands @param {ByteSource} records @param {any[][]} lists */
    const of = (commands, records, lists)=>{
        const bitsAt = sets.get(commands) ?? bitsOf(commands);
        const { words, at: roomAt, names } = /** @type {NonNullable<typeof made>} */ (made);
        if (!placedRecords(records, records.byteLength, lie) || !reaches(lie.words.buffer))
        {
            figures.apart++;
            return commands.commandObjects(records, objectAt, null, lists);
        }
        const end = lie.at + (records.byteLength >>> 2);
        let count = 0;
        for (let at = lie.at; at < end;)
        {
            at = names(roomAt, roomAt + bitsAt, SLOTS, at, end);
            for (let k = 0; k < words[0]; k++)
            {
                const number = words[FOUND + k];
                found[count++] = number === 0 ? null : objects[number - 1];
            }
            // Where it found some, it may have stopped for room alone: looked at again.
            if (at < end && words[0] === 0)
            {
                const length = lie.words[at + 1] >>> 2;
                if (length === 0)
                {
                    break;
                }
                figures.asked++;
                count = ask(at, words[bitsAt + lie.words[at]], count);
                at += length;
            }
        }
        figures.found += count;
        const list = sizedList(lists, count);
        for (let k = 0; k < count; k++)
        {
            list[k] = found[k];
            found[k] = null;
        }
        return list;
    };
    return { of, told: ()=>`${figures.found} found in runs, ${figures.asked} records looked up`
        + ` one by one, ${figures.apart} runs that do not lie together` };
}
