/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * held-reader - which code the running regions hold, read by a translator in the tables its
 * engine's thread keeps in the run's memory (`entries.js`, `region-facts.js`), with nothing
 * locked. What it reads may change under it, and pages of the tables may be another's by
 * then: an answer is a guess that costs or saves a copy of some code, as a region may end
 * anywhere. No answer is one it can go wrong by, or never come back from.
 */

import { PAGE_MASK, PAGE_SHIFT, PAGE_WORDS } from './paged-words.js';
import { ANY_TOP, factsIn, rowIn } from './entries.js';
import { HEADER, NO_FACTS } from './region-facts.js';
import { BLOCKS, holdsIn } from './region-words.js';

/**
 * Where the tables lie: the memory, and each page's place in it, -1 for one of the engine's own.
 * @typedef {{ buffer: ArrayBufferLike, keyMask: number, keys: number[], rows: number[],
 *     facts: number[] }} HeldTables
 */

/** @param {Uint32Array[]} pages */
const placesOf = pages=>pages.map(words=>(words.buffer instanceof ArrayBuffer
    || words.length !== PAGE_WORDS ? -1 : words.byteOffset));

/**
 * @param {ReturnType<typeof import('./entries.js').createEntries>} entries
 * @param {ReturnType<typeof import('./region-facts.js').createRegionFacts>} facts
 * @param {ArrayBufferLike} buffer  the run's memory
 * @returns {HeldTables}
 */
export function heldTables(entries, facts, buffer){
    const { keyMask, keys, rows } = entries.tables();
    return { buffer, keyMask, keys: placesOf(keys), rows: placesOf(rows),
        facts: placesOf(facts.wordPages) };
}

/** @param {HeldTables} tables */
export function createHeldReader({ buffer, keyMask, keys, rows, facts }){
    const none = new Uint32Array(PAGE_WORDS);
    const viewsOf = (/** @type {number[]} */ places)=>places.map(at=>(at < 0 ? none
        : new Uint32Array(buffer, at, PAGE_WORDS)));
    const [keyPages, rowPages, factPages] = [keys, rows, facts].map(viewsOf);
    const whole = keyPages.length * PAGE_WORDS > keyMask;
    return {
        /** The facts of the region with an entry at an address and top, or `NO_FACTS`.
         * @param {number} address @param {number} top */
        holderAt(address, top){
            const row = whole ? rowIn(keyPages, rowPages, keyMask, address, top, ANY_TOP) : -1;
            const at = row < 0 ? -1 : factsIn(rowPages, row);
            return at < 0 || at >>> PAGE_SHIFT >= factPages.length ? NO_FACTS : at;
        },
        /** Whether that region holds the code at an address.
         * @param {number} at @param {number} address */
        holds(at, address){
            const words = factPages[at >>> PAGE_SHIFT];
            const first = (at & PAGE_MASK) + HEADER;
            const blocks = words[(at & PAGE_MASK) + BLOCKS];
            return blocks <= (PAGE_WORDS - first) / 2 && holdsIn(words, first, blocks, address);
        },
    };
}
