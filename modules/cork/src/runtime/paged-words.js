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
import { placeSpare, sharesPages } from './spare-pages.js';

/** The words of a page, and the shift and mask that find one. */
export const PAGE_SHIFT = 14;
export const PAGE_WORDS = 1 << PAGE_SHIFT;
export const PAGE_MASK = PAGE_WORDS - 1;
const PAGE_BYTES = PAGE_WORDS * 4;

/** @typedef {import('./spare-pages.js').WorkspaceRun} WorkspaceRun */

/** @param {WorkspaceRun | null | undefined} run */
export function createPagedWords(run){
    /** @type {Uint32Array[]} */
    const pages = [];
    /** @param {Uint32Array} words */
    const own = words=>words.buffer instanceof ArrayBuffer;
    /** Where the furthest of the pages in the run's memory ends. */
    let end = 0;
    /** The buffer they are all viewed through. @type {ArrayBufferLike | null} */
    let over = null;
    /**
     * A view of the page at `at`. A memory that grew answers another buffer, which an engine
     * counts whole while a view of it lives, so every page is viewed through one: where this
     * one lies past it, the others are viewed anew.
     *
     * @param {number} at
     */
    const viewOf = at=>{
        end = Math.max(end, at + PAGE_BYTES);
        const buffer = over !== null && over.byteLength >= end ? over
            : bufferReaching(/** @type {WorkspaceRun} */ (run).memory, end);
        if (buffer !== over)
        {
            over = buffer;
            for (let i = 0; i < pages.length; i++)
            {
                pages[i] = own(pages[i]) ? pages[i]
                    : new Uint32Array(buffer, pages[i].byteOffset, PAGE_WORDS);
            }
        }
        return new Uint32Array(buffer, at, PAGE_WORDS);
    };
    /** One page more, of zeros. @returns {number} its number */
    const add = ()=>{
        const at = sharesPages(run) ? placeSpare(run, PAGE_BYTES) : null;
        return pages.push(at === null ? new Uint32Array(PAGE_WORDS) : viewOf(at).fill(0)) - 1;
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
        /** Every page given back; the table is empty, and takes no page of the run again. */
        release(){
            for (const words of pages.splice(0))
            {
                if (!own(words))
                {
                    /** @type {WorkspaceRun} */ (run).give(words.byteOffset);
                }
            }
            run = null;
            over = null;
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
