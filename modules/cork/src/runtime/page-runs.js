/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * page-runs - pages kept as runs of them: the threads' stacks, named as ranges, some tens of
 * runs where the pages are thousands. Sent to a translator with each batch, they are looked
 * through there as they came, with nothing built of them.
 */

/**
 * The place in `bounds` of the first run that ends past `page`, their length where none does.
 * @param {readonly number[]} bounds  each run's first page and the one past its last, ascending
 * @param {number} page
 */
function runPast(bounds, page){
    let low = 0;
    let high = bounds.length / 2;
    while (low < high)
    {
        const middle = low + high >>> 1;
        if (bounds[2 * middle + 1] > page)
        {
            high = middle;
        }
        else
        {
            low = middle + 1;
        }
    }
    return 2 * low;
}

/** Whether a page is in one of the runs (`PageRuns.bounds`).
 * @param {readonly number[]} bounds @param {number} page */
export function inRuns(bounds, page){
    const at = runPast(bounds, page);
    return at < bounds.length && bounds[at] <= page;
}

export class PageRuns {
    /** Each run's first page and the one past its last, ascending; no two runs touch.
     * @type {number[]} */
    bounds = [];

    /** @param {number} page */
    has(page){
        return inRuns(this.bounds, page);
    }

    /** The first page from `page` to `last` in a run, or `last + 1`.
     * @param {number} page @param {number} last */
    from(page, last){
        const at = runPast(this.bounds, page);
        return at === this.bounds.length ? last + 1
            : Math.min(Math.max(page, this.bounds[at]), last + 1);
    }

    /** Adds pages `first` to `last`, one run with those they meet or touch.
     * @param {number} first @param {number} last */
    add(first, last){
        const { bounds } = this;
        // A run that ends where this one begins touches it: it ends past the page before.
        const at = runPast(bounds, first - 1);
        let from = first;
        let past = last + 1;
        let end = at;
        for (; end < bounds.length && bounds[end] <= past; end += 2)
        {
            from = Math.min(from, bounds[end]);
            past = Math.max(past, bounds[end + 1]);
        }
        bounds.splice(at, end - at, from, past);
    }
}
