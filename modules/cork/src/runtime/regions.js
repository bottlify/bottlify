/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The region table: every published region's record (`RegionRecord`), by its
 * entry and top and by each page it spans, the blocks closed in its loops,
 * the code granules it covers on each page, and `unpublish`, which takes
 * regions out - their entries, their function-table slots and their pages'
 * code marks. What publishes a region fills it; a store into code, an
 * eviction or a variant's switch empties it.
 */

import { PageFlag } from './pages.js';
import { Tables } from './layout.js';
import { createHolders } from './holders.js';
import { createEntryTable } from './entry-table.js';

/** @typedef {import('./state.js').RegionRecord} RegionRecord */

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 */
export function createRegions(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { codePages, entries, layout, view
    } = /** @type {import('./state.js').Base} */ (state);
    const { WATCH_REGIONS, counts, leaveHeld, releaseFunction, unwatch } = rt;
    /** @type {Set<RegionRecord>} */
    const regions = new Set();
    /**
     * By C runtime operation (`emit/crt.js`), the calls formed as it in the
     * regions published, each publication of a region counted.
     * @type {Record<string, number>}
     */
    const crtFormed = {};
    /** By an entry's index, the region that made it. */
    const recordOf = /** @type {ReturnType<typeof createEntryTable<RegionRecord>>} */ (
        createEntryTable());
    /**
     * Blocks of a region that left held at their own start, entered there with nothing
     * run, by eip * 16 + the entry's top (`heldOnEntry`): no entry of their region's
     * from then on, but a region of their own.
     * @type {Set<number>}
     */
    const heldStarts = new Set();
    /**
     * An inner entry can inherit a window its caller never uses. Give it its
     * own region. A region's own entry may need a split at a frame seam.
     * @param {number} index  the entry run
     */
    const heldOnEntry = index=>{
        const record = recordOf.get(index);
        const eip = view().getUint32(layout.eip, true);
        if (record === undefined || eip !== entries.eipOf(index))
        {
            return;
        }
        if (record.entry === eip)
        {
            return rt.heldWindow(record);
        }
        heldStarts.add(eip * 16 + entries.topOf(index));
        entries.remove(index);
        recordOf.delete(index);
        // By no closure over `index`: it would cost an object at every leave held above.
        const slot = record.slots.indexOf(index);
        slot >= 0 && record.slots.splice(slot, 1);
        entries.noteStart(eip);
        counts.heldEntries++;
    };
    /** By the start of a block inside a structured region's loop that has no entry, the
     * regions holding it so. */
    const closedIn = /** @type {ReturnType<typeof createHolders<RegionRecord>>} */ (
        createHolders());
    /** By page, the closed starts on it: those pages carry `PageFlag.CLOSED`, and the
     * interpreter tier in wasm runs no miss of the hash there, which the host must count
     * (`missAt`) for the copies. @type {Map<number, number>} */
    const closedPages = new Map();
    /** @param {number} start @param {RegionRecord} record */
    const forgetClosed = (start, record)=>{
        if (closedIn.delete(start, record))
        {
            const page = start >>> 12;
            const left = (closedPages.get(page) ?? 1) - 1;
            if (left > 0)
            {
                closedPages.set(page, left);
            }
            else
            {
                closedPages.delete(page);
                codePages.clear(page, PageFlag.CLOSED);
            }
        }
    };
    /** The regions to form again with copies of those blocks. @type {Set<RegionRecord>} */
    const copiesWanted = new Set();
    /** @type {Map<number, Set<RegionRecord>>} page -> regions on it */
    const byPage = new Map();
    const GRANULES = 1 << (12 - Tables.CODE_GRANULE_SHIFT);
    /**
     * By code page, how many pieces of regions' code there start at each granule and
     * end at each: the page's code range is the first start and the last end,
     * so a region that goes takes its own out rather than the range being made
     * again from every region left -- a page of small functions formed into
     * their callers holds nearly every region there is, and making its range
     * again was a pass over all of them each time one went.
     * @type {Map<number, Uint32Array>}  granule g's starts at g, its ends at GRANULES + 1 + g
     */
    const pageExtents = new Map();
    /** What a piece adds to the extents: 1 of a region that comes, -1 of one that goes. */
    let extentSign = 1;
    /** @param {number} page @param {number} from @param {number} to */
    const countExtent = (page, from, to)=>{
        let tally = pageExtents.get(page);
        if (tally === undefined)
        {
            tally = new Uint32Array(2 * GRANULES + 2);
            pageExtents.set(page, tally);
        }
        tally[from] += extentSign;
        tally[GRANULES + 1 + to] += extentSign;
    };
    /** @param {RegionRecord} record @param {1 | -1} sign */
    const countExtents = (record, sign)=>{
        extentSign = sign;
        rt.facts.granules(record.facts, countExtent);
    };

    /**
     * Takes regions out: their entries, their function-table slots, and the
     * code marks of their pages, which keep the range of the regions still on
     * each.
     *
     * @param {RegionRecord[]} records
     * @param {import('./made-log.js').Death} why  for a run under observation
     */
    const unpublish = (records, why)=>{
        counts.regionsGone[why] = (counts.regionsGone[why] ?? 0) + records.length;
        // The pages the dropped regions lay on.
        /** @type {Set<number>} */
        const touched = new Set();
        for (const record of records)
        {
            for (const slot of record.slots)
            {
                entries.remove(slot);
                recordOf.delete(slot);
            }
            releaseFunction(record);
            rt.madeLog?.died(record, why);
            leaveHeld(record);
            for (const p of rt.facts.pages(record.facts))
            {
                touched.add(p);
                byPage.get(p)?.delete(record);
            }
            countExtents(record, -1);
            for (const start of rt.facts.closed(record.facts))
            {
                forgetClosed(start, record);
            }
            copiesWanted.delete(record);
            regions.delete(record);
            rt.facts.drop(record);
        }
        rt.regionsMoved?.();
        for (const p of touched)
        {
            const left = byPage.get(p);
            if (!left?.size)
            {
                codePages.clearCode(p);
                unwatch(p, WATCH_REGIONS);
                pageExtents.delete(p);
                continue;
            }
            // The page's range from the extents of the regions still on it.
            const tally = pageExtents.get(p);
            if (tally === undefined)
            {
                codePages.clearCode(p);
                continue;
            }
            let from = 0;
            while (from < GRANULES && tally[from] === 0)
            {
                from++;
            }
            let to = GRANULES;
            while (to > from && tally[GRANULES + 1 + to] === 0)
            {
                to--;
            }
            codePages.clearCode(p, from, to);
        }
    };
    return {
        regions,
        crtFormed,
        recordOf,
        heldStarts,
        heldOnEntry,
        closedIn,
        closedPages,
        forgetClosed,
        copiesWanted,
        byPage,
        countExtents,
        unpublish,
    };
}
