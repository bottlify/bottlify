/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * code-granules - where in its page a store into code fell, and where that page's code was: a
 * page has one range of code, so a store between two functions leaves translated code as one
 * into them does. Each executor counts its own stores and the code it drops, and the run's
 * report puts them together (`storesOnCode`), as a store's writer does not know whose code it
 * met. A diagnostics build's.
 */

import { Tables } from './layout.js';

/** The pages followed, the first met: a run writes a few hundred. */
const PAGES_MOST = 512;
const GRANULES = 4096 >>> Tables.CODE_GRANULE_SHIFT;

/** @typedef {{ stores: [number, [number, number][]][], code: [number, number[]][],
 *     unplaced: number, long: number }} CodeGranules
 *     by page, the stores that began in each granule, and the granules code lay in; stores on
 *     pages past `PAGES_MOST`; stores longer than a granule, or a span of several */

export function createCodeGranules(){
    /** @type {Map<number, Uint32Array>} */
    const stores = new Map();
    /** @type {Map<number, Uint8Array>} */
    const code = new Map();
    let unplaced = 0, long = 0;
    return {
        /** A store at an offset of the code block. @param {number} offset @param {number} size */
        store(offset, size){
            const page = Math.floor(offset / 4096);
            let at = stores.get(page);
            if (at === undefined)
            {
                if (stores.size === PAGES_MOST)
                {
                    unplaced++;
                    return;
                }
                stores.set(page, at = new Uint32Array(GRANULES));
            }
            at[offset % 4096 >>> Tables.CODE_GRANULE_SHIFT]++;
            long += size > 1 << Tables.CODE_GRANULE_SHIFT ? 1 : 0;
        },
        /** Code on a page, `[from, to)` of its granules, dropped for a store there.
         * @param {number} page @param {number} from @param {number} to */
        code(page, from, to){
            let at = code.get(page);
            if (at === undefined && code.size < PAGES_MOST)
            {
                code.set(page, at = new Uint8Array(GRANULES));
            }
            at?.fill(1, from, to);
        },
        /** @returns {CodeGranules} */
        report: ()=>({ unplaced, long,
            stores: [...stores].map(([page, at])=>[page, [...at.entries()]
                .filter(([, count])=>count > 0)]),
            code: [...code].map(([page, at])=>[page, [...at.keys()].filter(i=>at[i] === 1)]) }),
    };
}

/**
 * Of the stores every executor told the others, how many began in a granule some executor had
 * code in, beside all code of the page, and on a page no executor dropped code of.
 * @param {CodeGranules[]} all  each executor's
 */
export function storesOnCode(all){
    /** @type {Map<number, Set<number>>} */
    const coded = new Map();
    for (const [page, granules] of all.flatMap(({ code })=>code))
    {
        const known = coded.get(page) ?? new Set();
        granules.forEach(granule=>known.add(granule));
        coded.set(page, known);
    }
    const sum = { on: 0, beside: 0, unknown: 0, unplaced: 0, long: 0 };
    /** @type {Map<number, { page: number, stores: number, beside: number, granules: number }>} */
    const pages = new Map();
    for (const one of all)
    {
        sum.unplaced += one.unplaced;
        sum.long += one.long;
        for (const [page, granules] of one.stores)
        {
            const known = coded.get(page);
            const row = pages.get(page) ?? { page, stores: 0, beside: 0,
                granules: known?.size ?? 0 };
            pages.set(page, row);
            for (const [granule, count] of granules)
            {
                const where = known === undefined ? 'unknown'
                    : known.has(granule) ? 'on' : 'beside';
                sum[where] += count;
                row.stores += count;
                row.beside += where === 'beside' ? count : 0;
            }
        }
    }
    return { ...sum, pages: [...pages.values()].sort((a, b)=>b.stores - a.stores) };
}
