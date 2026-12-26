/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * paged-words - a table of 32-bit words that grows a page at a time and never moves, though the
 * views of its pages are made anew at times (`pages` read each time, no page of it kept): each
 * page a spare one of the run's memory, or an array of its own where none is to spare.
 */

import { bufferReaching } from '@bottlify/cellar';
import { placeOf, placeSpare, sharesPages } from './spare-pages.js';

/** The words of a page, and the shift and mask that find one. */
export const PAGE_SHIFT = 14;
export const PAGE_WORDS = 1 << PAGE_SHIFT;
export const PAGE_MASK = PAGE_WORDS - 1;
const PAGE_BYTES = PAGE_WORDS * 4;

/** @typedef {import('./spare-pages.js').WorkspaceRun} WorkspaceRun */

/** Whether a page is an array of the table's own. @param {Uint32Array} words */
const own = words=>words.buffer instanceof ArrayBuffer;

/**
 * What a thread's tables view a run's memory through. A memory that grew answers another buffer,
 * which an engine counts whole while a view of it lives: so all the tables have one, and where a
 * page lies past it every page of theirs is viewed anew.
 */
class SharedPages {
    /** @param {WorkspaceRun['memory']} memory */
    constructor(memory){
        this.memory = memory;
        /** @type {ArrayBufferLike | null} */
        this.over = null;
        /** The pages of each table with one here. @type {Set<Uint32Array[]>} */
        this.tables = new Set();
    }

    /** A view of the page at `at`, one of the table of `pages`. @param {number} at @param {Uint32Array[]} pages */
    viewOf(at, pages){
        this.tables.add(pages);
        const end = at + PAGE_BYTES;
        if (this.over === null || this.over.byteLength < end)
        {
            const over = bufferReaching(this.memory, end);
            this.over = over;
            this.tables.forEach(table=>table.forEach((words, i)=>{
                table[i] = own(words) ? words
                    : new Uint32Array(over, words.byteOffset, PAGE_WORDS);
            }));
        }
        return new Uint32Array(this.over, at, PAGE_WORDS);
    }

    /** The table of `pages` is let go of; the last one lets the buffer go. @param {Uint32Array[]} pages */
    leave(pages){
        this.tables.delete(pages);
        this.over = this.tables.size === 0 ? null : this.over;
    }
}

/** This thread's, by the memory. @type {WeakMap<object, SharedPages>} */
const sharedPages = new WeakMap();
/** @param {WorkspaceRun} run */
const sharedOf = ({ memory })=>{
    const shared = sharedPages.get(memory) ?? new SharedPages(memory);
    sharedPages.set(memory, shared);
    return shared;
};

/** @param {WorkspaceRun | null | undefined} run */
export function createPagedWords(run){
    /** @type {Uint32Array[]} */
    const pages = [];
    /** One page more, of zeros. @returns {number} its number */
    const add = ()=>{
        const at = sharesPages(run) ? placeSpare(run, PAGE_BYTES) : null;
        return pages.push(at === null ? new Uint32Array(PAGE_WORDS)
            : sharedOf(/** @type {WorkspaceRun} */ (run)).viewOf(at, pages).fill(0)) - 1;
    };
    return {
        /** By number; word i is `pages[i >>> PAGE_SHIFT][i & PAGE_MASK]`. */
        pages,
        add,
        /** Room for `words` of them. @param {number} words */
        reach(words){
            while (pages.length * PAGE_WORDS < words)
            {
                add();
            }
        },
        /**
         * Has the pages the run had no room for lie in it, moved there: another thread reads
         * the table there alone. Not a spare one: the run makes room for it where it can.
         * @returns {boolean} whether all do
         */
        home(){
            for (let i = 0; i < pages.length; i++)
            {
                // One of another length is its table's own way with what fits no page.
                if (own(pages[i]) && pages[i].length === PAGE_WORDS)
                {
                    const at = sharesPages(run) ? placeOf(run, PAGE_BYTES) : null;
                    if (at === null)
                    {
                        return false;
                    }
                    const words = pages[i];
                    pages[i] = sharedOf(/** @type {WorkspaceRun} */ (run)).viewOf(at, pages);
                    pages[i].set(words);
                }
            }
            return true;
        },
        /** Every page given back; the table is empty, and takes no page of the run again. */
        release(){
            for (const words of pages.splice(0))
            {
                if (!own(words))
                {
                    /** @type {WorkspaceRun} */ (run).give(words.byteOffset);
                }
            }
            run && sharedOf(run).leave(pages);
            run = null;
        },
        /** The bytes in the run's memory, and in arrays of their own. */
        bytes(){
            const held = { shared: 0, own: 0 };
            for (const words of pages)
            {
                held[own(words) ? 'own' : 'shared'] += words.byteLength;
            }
            return held;
        },
    };
}
