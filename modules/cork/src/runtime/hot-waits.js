/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How long hot code waited for its translation (`timings`): from an address's first being
 * asked for to a published region having an entry there, run by the interpreter meanwhile.
 */

/** Addresses waited for at once, the oldest forgotten past them. */
const WAITING_MOST = 1 << 16;
/** Waits are told apart to a twelfth: eight steps from one power of two to the next. */
const STEPS = 8;
const LONGEST = 24;

/** @param {() => number} now  milliseconds */
export function createHotWaits(now){
    /** @type {Map<number, number>} */
    const since = new Map();
    /** By `STEPS` a power of two, how many waited so many microseconds. */
    const counts = new Uint32Array(LONGEST * STEPS);
    let waited = 0;
    let longest = 0;
    /** The wait below which `share` of them lie, in milliseconds. @param {number} share */
    const below = share=>{
        let left = waited * share;
        const step = counts.findIndex(count=>(left -= count) <= 0);
        return Math.min(longest, 2 ** ((step + 1) / STEPS) / 1000);
    };
    return {
        /** @param {number} address */
        asked(address){
            if (since.has(address))
            {
                return;
            }
            if (since.size >= WAITING_MOST)
            {
                since.delete(/** @type {number} */ (since.keys().next().value));
            }
            since.set(address, now());
        },
        /** @param {number} address */
        ready(address){
            const at = since.get(address);
            if (at === undefined)
            {
                return;
            }
            since.delete(address);
            const wait = now() - at;
            counts[Math.min(counts.length - 1,
                Math.floor(Math.log2(Math.max(1, wait * 1000)) * STEPS))]++;
            waited++;
            longest = Math.max(longest, wait);
        },
        /** `waiting`: asked for and not translated yet, or never to be. */
        figures: ()=>({ waited, waiting: since.size, ...waited === 0 ? {}
            : { medianMs: below(0.5), tenthMs: below(0.9), longestMs: longest } }),
    };
}
