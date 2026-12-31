/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

const PAGE_BYTES = 65536;

/** How many more pages are given out before those who hold them are counted again: 8 MiB. */
const STEP = 128;

/** The pages of a list by holder, together. @param {Map<number, number>} counts */
const together = counts=>{
    let pages = 0;
    for (const count of counts.values())
    {
        pages += count;
    }
    return pages;
};

/**
 * How much of the run's memory was ever given out, and who held it as that last grew: a page the
 * engine holds is one the program has not, whether or not a byte of it is written. The tab pays
 * for the written alone, so this is the most it can be; what of a place now held was written,
 * `run-places.js` reads from its bytes, for a look that is asked for.
 *
 * @param {Pick<import('@bottlify/cellar').Pages, 'figures' | 'holders' | 'holderOf' | 'first'
 *     | 'count'>} pages
 */
export function givenPages(pages){
    const most = { atBytes: 0, frames: 0, cache: 0, placed: 0, taken: 0, free: 0 };
    let seen = 0;
    /** The mark the cache's pages are placed with, once one was seen; 0 before. */
    let cacheMark = 0;
    /** It, looked for page by page: a page's own word is a record, so asked for till it is known. */
    const markOfCache = ()=>{
        for (let page = pages.first; cacheMark === 0 && page < pages.first + pages.count; page++)
        {
            const { by, id } = pages.holderOf(page);
            cacheMark = by === 'cache' ? -id : 0;
        }
        return cacheMark;
    };
    /** @param {number} step */
    const keep = step=>{
        const { touched, touchedFree } = pages.figures();
        if (touched < seen + step)
        {
            return { touched, touchedFree };
        }
        seen = touched;
        const { frames, placed, marks, taken } = pages.holders();
        // The frames' pages are among those placed with no mark, the cache's among the marked.
        const marked = together(marks);
        const cache = marked > 0 ? marks.get(markOfCache()) ?? 0 : 0;
        most.atBytes = touched * PAGE_BYTES;
        most.frames = frames * PAGE_BYTES;
        most.cache = cache * PAGE_BYTES;
        most.placed = (placed - frames + marked - cache) * PAGE_BYTES;
        most.taken = together(taken) * PAGE_BYTES;
        most.free = touchedFree * PAGE_BYTES;
        return { touched, touchedFree };
    };
    return {
        /** On the timer: a walk of the pages only as so many more were given. */
        sweep: ()=>void keep(STEP),
        /** Asked for: exact where any page was given since. */
        look(){
            const { touched, touchedFree } = keep(1);
            const { heldBack, letOut } = pages.figures();
            return { bytes: touched * PAGE_BYTES, freeBytes: touchedFree * PAGE_BYTES,
                heldBackBytes: heldBack * PAGE_BYTES, letOut, most: { ...most } };
        },
    };
}
