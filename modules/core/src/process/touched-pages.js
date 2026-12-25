/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

const PAGE_BYTES = 65536;

/** How many more pages are touched before those who hold them are counted again: 8 MiB. */
const STEP = 128;

/**
 * What of the run's memory was ever touched, and who held it as it last grew. A wasm memory
 * gives no page back, so the tab pays for all of it to the run's end, whoever holds it by then.
 * By the pages' own account, so it costs a run in play nothing; what of a place now held was
 * written, `run-places.js` reads from its bytes, for a look that is asked for.
 *
 * @param {Pick<import('@bottlify/cellar').Pages, 'figures' | 'holderOf' | 'first' | 'count'>} pages
 */
export function touchedPages(pages){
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
        /** On the timer: a walk of the pages only as many more were touched. */
        sweep: ()=>void keep(STEP),
        /** Asked for: exact where any page was touched since. */
        look(){
            const { touched, touchedFree } = keep(1);
            return { bytes: touched * PAGE_BYTES, freeBytes: touchedFree * PAGE_BYTES,
                most: { ...most } };
        },
    };
}
