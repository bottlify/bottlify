/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The account of libraries loaded as data (LoadLibraryEx with LOAD_LIBRARY_AS_DATAFILE or one
 * of its kin), whose files are mapped for their resources alone: how many, of how many bytes,
 * the most at once, and the largest with how long each was held.
 */

/** How many of the largest are named. */
const NAMED = 16;

/**
 * @typedef {{ loaded: number, bytes: number, held: number, mostHeld: number,
 *     largest: { name: string, bytes: number, ms: number | null }[] }} DataFigures
 *     `held` and `mostHeld` in bytes; `ms` null for one held still
 */

/** @param {() => number} now  in milliseconds */
export function createDataLibraries(now){
    const totals = { loaded: 0, bytes: 0, held: 0, mostHeld: 0 };
    /** @type {{ name: string, bytes: number, ms: number | null }[]} */
    let largest = [];
    return {
        /**
         * One mapped; what is answered is called as it is let go of.
         *
         * @param {string} name @param {number} bytes  what it takes of the guest's memory
         */
        mapped(name, bytes){
            const from = now();
            const one = { name, bytes, ms: /** @type {number | null} */ (null) };
            totals.loaded++;
            totals.bytes += bytes;
            totals.held += bytes;
            totals.mostHeld = Math.max(totals.mostHeld, totals.held);
            largest = [...largest, one].sort((a, b)=>b.bytes - a.bytes).slice(0, NAMED);
            return ()=>{
                totals.held -= bytes;
                one.ms = Math.round(now() - from);
            };
        },
        /** @returns {DataFigures} */
        figures: ()=>({ ...totals, largest: largest.map(one=>({ ...one })) }),
    };
}
