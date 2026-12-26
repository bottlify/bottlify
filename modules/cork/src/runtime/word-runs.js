/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * word-runs - runs of 32-bit words of any length, taken and given back, in pages of paged
 * words: what a runtime keeps thousands of small lists in, without an object a list.
 */

import { PAGE_MASK, PAGE_SHIFT, PAGE_WORDS, createPagedWords } from './paged-words.js';

/** The room a run of `length` words takes: eight sizes between a power of two and the next,
 * so one given back fits those near its length. @param {number} length */
export const roomOf = length=>{
    const step = length <= 64 ? 4 : 1 << 28 - Math.clz32(length - 1);
    return length > PAGE_WORDS ? length : Math.ceil(length / step) * step;
};

const NONE = new Uint32Array(0);

/** @param {import('./spare-pages.js').WorkspaceRun | null | undefined} run */
export function createWordRuns(run){
    const table = createPagedWords(run);
    const { pages } = table;
    /** By room, one more than where the last run given back lies; its first word says the
     * one before it the same way. @type {Map<number, number>} */
    const free = new Map();
    /** The pages by number whose one long run was given back. @type {number[]} */
    const emptied = [];
    /** Where the open page's next run begins, and where that page ends. */
    let next = 0, end = 0;
    return {
        /** Run word i is `pages[at >>> PAGE_SHIFT][(at & PAGE_MASK) + i]`. */
        pages,
        home: table.home,
        /** Room for `length` words, of any content. @param {number} length @returns {number} */
        take(length){
            const room = roomOf(length);
            if (room > PAGE_WORDS)
            {
                // Longer than a page: an array of its own, a page by its number.
                const page = emptied.pop() ?? pages.length;
                pages[page] = new Uint32Array(room);
                return page << PAGE_SHIFT;
            }
            const last = free.get(room) ?? 0;
            if (last !== 0)
            {
                free.set(room, pages[last - 1 >>> PAGE_SHIFT][last - 1 & PAGE_MASK]);
                return last - 1;
            }
            if (next + room > end)
            {
                next = table.add() << PAGE_SHIFT;
                end = next + PAGE_WORDS;
            }
            next += room;
            return next - room;
        },
        /** @param {number} at @param {number} length  as it was taken */
        give(at, length){
            const room = roomOf(length);
            if (room > PAGE_WORDS)
            {
                pages[at >>> PAGE_SHIFT] = NONE;
                emptied.push(at >>> PAGE_SHIFT);
                return;
            }
            pages[at >>> PAGE_SHIFT][at & PAGE_MASK] = free.get(room) ?? 0;
            free.set(room, at + 1);
        },
        /** Every run given back at once, the runtime at its end. */
        release(){
            table.release();
            free.clear();
            emptied.length = 0;
            next = end = 0;
        },
        bytes: table.bytes,
    };
}
