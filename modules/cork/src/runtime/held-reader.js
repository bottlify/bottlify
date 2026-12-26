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

import { atWorkspaceEnd } from '../emit/workspace.js';
import { PAGE_MASK, PAGE_SHIFT, PAGE_WORDS } from './paged-words.js';
import { ANY_TOP, factsIn, rowIn } from './entries.js';
import { HEADER, NO_FACTS } from './region-facts.js';
import { BLOCKS, holdsIn } from './region-words.js';

/**
 * Where the tables lie: the memory, and each page's place in it, -1 for one of the engine's own.
 * @typedef {{ buffer: ArrayBufferLike, keyMask: number, keys: number[], rows: number[],
 *     facts: number[] }} HeldTables
 */

/** Where each lies: -1 for one the run had no room for, -2 for what is longer than a page, one
 * region's facts, which to a reader holds nothing. @param {Uint32Array[]} pages */
const placesOf = pages=>pages.map(words=>(words.length !== PAGE_WORDS ? -2
    : words.buffer instanceof ArrayBuffer ? -1 : words.byteOffset));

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

/** Whether the tables lie where they were told to: a page of one never moves, and one is
 * replaced only by a longer. @param {HeldTables} held
 * @param {ReturnType<typeof import('./entries.js').createEntries>} entries
 * @param {ReturnType<typeof import('./region-facts.js').createRegionFacts>} facts */
export function sameTables(held, entries, facts){
    const { keyMask, keys, rows } = entries.tables();
    return held.keyMask === keyMask && held.keys.length === keys.length
        && held.rows.length === rows.length && held.facts.length === facts.wordPages.length;
}

/** A page a reader cannot see: it holds nothing. */
const NONE = new Uint32Array(PAGE_WORDS);
/** The last reader's views, by page: the tables grow and seldom move, and a batch that made a
 * view of each page anew left some hundred of them. @type {Uint32Array[][]} */
const views = [[], [], []];
atWorkspaceEnd(()=>views.forEach(kept=>{ kept.length = 0; }));

/** @param {ArrayBufferLike} buffer @param {number[]} places @param {Uint32Array[]} kept */
function viewsAt(buffer, places, kept){
    kept.length = places.length;
    for (let page = 0; page < places.length; page++)
    {
        const at = places[page];
        const view = kept[page];
        if (at < 0)
        {
            kept[page] = NONE;
        }
        else if (view === undefined || view.byteOffset !== at || view.buffer !== buffer)
        {
            kept[page] = new Uint32Array(buffer, at, PAGE_WORDS);
        }
    }
    return kept;
}

/** One a thread; what it answers by is asked for apart from it (`stopsOf`). */
class HeldReader {
    /** @type {Uint32Array[]} */
    keys = [];
    /** @type {Uint32Array[]} */
    rows = [];
    /** @type {Uint32Array[]} */
    facts = [];
    mask = 0;
    whole = false;
    /** What forming asks beside (`Running`). @type {boolean | undefined} */
    switchOnce = undefined;

    /** The facts of the region with an entry at an address and top, or `NO_FACTS`.
     * @param {number} address @param {number} top */
    holderAt = (address, top)=>{
        const { rows, facts } = this;
        const row = this.whole ? rowIn(this.keys, rows, this.mask, address, top, ANY_TOP) : -1;
        const at = row < 0 ? -1 : factsIn(rows, row);
        return at < 0 || at >>> PAGE_SHIFT >= facts.length ? NO_FACTS : at;
    };

    /** Whether that region holds the code at an address.
     * @param {number} at @param {number} address */
    holds = (at, address)=>{
        const words = this.facts[at >>> PAGE_SHIFT];
        const first = (at & PAGE_MASK) + HEADER;
        const blocks = words[(at & PAGE_MASK) + BLOCKS];
        return blocks <= (PAGE_WORDS - first) / 2 && holdsIn(words, first, blocks, address);
    };
}

const READER = new HeldReader();

/** Good until the next is made: a thread forms one batch at a time. @param {HeldTables} tables
 * @param {boolean} [switchOnce] */
export function createHeldReader({ buffer, keyMask, keys, rows, facts }, switchOnce = undefined){
    READER.keys = viewsAt(buffer, keys, views[0]);
    READER.rows = viewsAt(buffer, rows, views[1]);
    READER.facts = viewsAt(buffer, facts, views[2]);
    READER.mask = keyMask;
    READER.whole = keys.length * PAGE_WORDS > keyMask;
    READER.switchOnce = switchOnce;
    return READER;
}
