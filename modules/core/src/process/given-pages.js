/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

const PAGE_BYTES = 65536;

/** How many more pages are given out before those who hold them are counted again: 8 MiB. */
const STEP = 128;

/**
 * How much of the run's memory was ever given out, and who held it as that last grew: a page the
 * engine holds is one the program has not, whether or not a byte of it is written. The tab pays
 * for the written alone, so this is the most it can be; what of a place now held was written,
 * `run-places.js` reads from its bytes, for a look that is asked for.
 *
 * @param {Pick<import('@bottlify/cellar').Pages, 'figures' | 'holderOf' | 'first' | 'count'>} pages
 */
export function givenPages(pages){
    const most = { atBytes: 0, frames: 0, cache: 0, placed: 0, taken: 0, free: 0 };
    let seen = 0;
    /** @param {number} step */
    const keep = step=>{
        const { touched, touchedFree } = pages.figures();
        if (touched < seen + step)
        {
            return { touched, touchedFree };
        }
        seen = touched;
        Object.assign(most, { atBytes: touched * PAGE_BYTES, frames: 0, cache: 0, placed: 0,
            taken: 0, free: touchedFree * PAGE_BYTES });
        for (let page = pages.first; page < pages.first + pages.count; page++)
        {
            const { by } = pages.holderOf(page);
            if (by !== 'free')
            {
                most[by] += PAGE_BYTES;
            }
        }
        return { touched, touchedFree };
    };
    return {
        /** On the timer: a walk of the pages only as so many more were given. */
        sweep: ()=>void keep(STEP),
        /** Asked for: exact where any page was given since. */
        look(){
            const { touched, touchedFree } = keep(1);
            return { bytes: touched * PAGE_BYTES, freeBytes: touchedFree * PAGE_BYTES,
                most: { ...most } };
        },
    };
}
