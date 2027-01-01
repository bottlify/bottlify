/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ring-walk - the walk of a command ring in Rust (`walk-rust/lib.rs`), linked to a run's memory,
 * and a room there for what it works in.
 */

import { bufferReaching } from '@bottlify/cellar';
import { WALK_32, WALK_64 } from './walk.bytes.js';

/** The room's head, by word (`lib.rs`). */
export const ROOM = Object.freeze({ FIT: 0, TAKEN: 1, PASSED: 2, OWING: 3, MARKS: 4, VALUES: 5,
    SLOTS: 6, TURN: 7, MASK: 8, RUN: 9, KEPT: 10, OBJECTS: 11, BOUND: 12, TABLE: 13, PLACES: 14,
    BOUND_MORE: 15,
    /** The draws that were made, by why (`walk-rust/lib.rs`). */
    CHANGED: 16, READ: 17, UNKNOWN: 18, WAITING: 19,
    /** Of those passed over, the draws of a buffer known for a run alone. */
    PASSED_BRIEF: 20, WORDS: 21 });
/** What a report tells of the walks, by the word of a room it is in. */
const TOLD = Object.freeze([[ROOM.CHANGED, 'after what changes one'], [ROOM.READ,
    'of a kind or layout the processor may read'], [ROOM.UNKNOWN, 'over a buffer not known'],
[ROOM.WAITING, 'with bytes to send']]);
/** The places a program binds at, and the words of one. */
export const PLACE = Object.freeze({ STREAMS: 16, INDICES: 16, DECLARATION: 17, VERTEX_SHADER: 18,
    PIXEL_SHADER: 19, TEXTURES: 20, COUNT: 36, OWED: 0, POINTER: 1, ONE: 2, TWO: 3, WORDS: 4,
    /** What is owed at the declaration's is a vertex format. */
    FORMAT: -1 });
/** The table of what is known by a pointer: an entry's words, how many there are, and how many
 * are looked through from a pointer's own. */
export const ENTRY = Object.freeze({ KEY: 0, STAMP: 1, LOW: 2, HIGH: 3, MAY: 4, WORDS: 8, BITS: 9,
    PROBES: 8 });
/** An area's words. */
export const AREA = Object.freeze({ FIRST: 0, SECOND: 1, WORDS: 2, FROM: 3, UNIT: 4, LOW: 5,
    HIGH: 6, LENGTH: 8 });
/** How a command is taken, in the low byte of its slot's word. */
export const HOW = Object.freeze({ PLAYED: 0, STATE: 1, PAIR: 2, TRANSFORM: 3, CONSTANTS: 4,
    BESIDE: 5, DRAW: 6, INDEXED: 7, UNFIT: 8, STREAM: 9, INDICES: 10, TEXTURE: 11, BIND: 12,
    FORMAT: 13, MOVED: 14 });
/** A mark of a state: owed, or one never laid, the last with no change to what a draw reads. */
export const MARK = Object.freeze({ OWED: 1, AT_ONCE: 2, AT_ONCE_BESIDE: 3 });

/** @typedef {(room: number, at: number, end: number) => number} Next */
/**
 * A device's room: its words, the number of its first in the run's memory, and the walk.
 *
 * @typedef {{ words: Int32Array, at: number, next: Next }} WalkRoom
 */

/** @type {WeakMap<WebAssembly.Memory, Next>} */
const walks = new WeakMap();

/** Null where the memory is of the other width: a module says which it takes.
 * @param {Uint8Array} bytes @param {WebAssembly.Memory} memory @param {any} zero */
function linked(bytes, memory, zero){
    try
    {
        const { exports } = new WebAssembly.Instance(new WebAssembly.Module(
            /** @type {BufferSource} */ (bytes)), { env: { memory, __memory_base: zero,
            __table_base: zero } });
        return /** @type {Next} */ (exports.next);
    }
    catch (e){
        if (e instanceof WebAssembly.LinkError || e instanceof WebAssembly.CompileError)
        {
            return null;
        }
        throw e;
    }
}

/** @param {WebAssembly.Memory} memory  shared, of either width */
function walkOf(memory){
    let next = walks.get(memory);
    if (next === undefined)
    {
        const made = linked(WALK_32, memory, 0) ?? linked(WALK_64, memory, 0n);
        if (made === null)
        {
            throw new Error('graphics: the ring\'s walk takes no memory of the run\'s kind');
        }
        walks.set(memory, next = made);
    }
    return next;
}

/**
 * The walks of a thread's roots: the rooms of each in the run's memory, given back together as it
 * ends, and what all of them came to, which a root that ended stays in.
 *
 * @param {{ memory: WebAssembly.Memory, place: (bytes: number, options?: { name?: string })
 *     => number, give: (at: number) => void }} run
 */
export function ringWalks(run){
    /** @type {Set<{ at: number, words: Int32Array }>} */
    const places = new Set();
    /** What the rooms given back came to, by the word. */
    const over = new Float64Array(ROOM.WORDS);
    /** @param {number} word */
    const sum = word=>{
        let all = over[word];
        // cold: for a report.
        for (const { words } of places)
        {
            all += words[word] >>> 0;
        }
        return all;
    };
    // cold: once a thread.
    return {
        root(){
            /** @type {{ at: number, words: Int32Array }[]} */
            const own = [];
            // cold: once a root.
            return {
                /** @param {number} words @returns {WalkRoom} */
                room(words){
                    const at = run.place(words * 4, { name: 'calls' });
                    // cold: once a device.
                    const room = new Int32Array(bufferReaching(run.memory, at + words * 4), at,
                        words);
                    room.fill(0);
                    // cold: once a device.
                    const place = { at, words: room };
                    own.push(place);
                    places.add(place);
                    // cold: once a device.
                    return { words: room, at: at / 4, next: walkOf(run.memory) };
                },
                close(){
                    for (const place of own.splice(0))
                    {
                        for (let word = 0; word < over.length; word++)
                        {
                            over[word] += place.words[word] >>> 0;
                        }
                        // cold: once a device, as its root ends.
                        places.delete(place);
                        run.give(place.at);
                    }
                },
            };
        },
        /** The records the engine's device was not given, the draws of them, and why it was given
         * the others. */
        // cold: for a report.
        told: ()=>`${sum(ROOM.TAKEN)} records taken, ${sum(ROOM.PASSED)} draws of them passed over;`
            // cold: for a report.
            + ` draws made: ${TOLD.map(([word, why])=>`${sum(Number(word))} ${why}`).join(', ')}`,
    };
}
