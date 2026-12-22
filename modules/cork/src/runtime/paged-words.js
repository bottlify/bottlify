/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * paged-words - a table of 32-bit words that grows a page at a time and never moves: each
 * page a spare one of the run's memory, or an array of its own where none is to spare.
 */

import { giveSpare, sharesPages, spareCount, takeSpare } from './spare-pages.js';

/** The words of a page, and the shift and mask that find one. */
export const PAGE_SHIFT = 14;
export const PAGE_WORDS = 1 << PAGE_SHIFT;
export const PAGE_MASK = PAGE_WORDS - 1;
const PAGE_BYTES = PAGE_WORDS * 4;

/** @param {import('./spare-pages.js').WorkspaceRun | null | undefined} run */
export function createPagedWords(run){
    /** @type {Uint32Array[]} */
    const pages = [];
    let shared = 0;
    /** @returns {Uint32Array} zeros */
    const page = ()=>{
        if (sharesPages(run) && spareCount(run.pages) > 0)
        {
            const at = takeSpare(run, 1);
            if (at !== null)
            {
                shared++;
                return new Uint32Array(run.memory.buffer, at, PAGE_WORDS).fill(0);
            }
        }
        return new Uint32Array(PAGE_WORDS);
    };
    return {
        /** By number; word i is `pages[i >>> PAGE_SHIFT][i & PAGE_MASK]`. */
        pages,
        /** Room for `words` of them. @param {number} words */
        reach(words){
            while (pages.length * PAGE_WORDS < words)
            {
                pages.push(page());
            }
        },
        /** Every page given back; the table is empty, and takes no page of the run again. */
        release(){
            for (const words of pages.splice(0))
            {
                if (words.buffer instanceof ArrayBuffer)
                {
                    continue;
                }
                giveSpare(/** @type {import('./spare-pages.js').WorkspaceRun} */ (run),
                    words.byteOffset, PAGE_BYTES);
                shared--;
            }
            run = null;
        },
        /** The bytes in the run's memory, and in arrays of their own. */
        bytes: ()=>({ shared: shared * PAGE_BYTES, own: (pages.length - shared) * PAGE_BYTES }),
    };
}
