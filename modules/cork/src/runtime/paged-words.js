/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * paged-words - a table of 32-bit words that grows a page at a time and never moves: each
 * page a spare one of the run's memory, or an array of its own where none is to spare.
 */

import { bufferReaching } from '@bottlify/cellar';
import { giveSpare, sharesPages, spareCount, takeSpare } from './spare-pages.js';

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
    /** One page more, of zeros. @returns {number} its number */
    const add = ()=>{
        const at = sharesPages(run) && spareCount(run.pages) > 0 ? takeSpare(run, 1) : null;
        return pages.push(at === null ? new Uint32Array(PAGE_WORDS)
            : new Uint32Array(bufferReaching(/** @type {WorkspaceRun} */ (run).memory,
                at + PAGE_BYTES), at, PAGE_WORDS).fill(0)) - 1;
    };
    /** @param {Uint32Array} words */
    const own = words=>words.buffer instanceof ArrayBuffer;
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
                    giveSpare(/** @type {WorkspaceRun} */ (run), words.byteOffset, PAGE_BYTES);
                }
            }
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
