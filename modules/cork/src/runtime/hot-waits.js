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
    /** @type {Map<number, { at: number, asks: number, left: string }>} */
    const since = new Map();
    /** By `STEPS` a power of two, how many waited so many microseconds. */
    const counts = new Uint32Array(LONGEST * STEPS);
    let waited = 0;
    let longest = 0;
    /** The longest one's address, and how often it was asked for: once and then waited its turn,
     * or each time turned away. */
    let slowest = { address: 0, asks: 0 };
    /** The wait below which `share` of them lie, in milliseconds. @param {number} share */
    const below = share=>{
        let left = waited * share;
        const step = counts.findIndex(count=>(left -= count) <= 0);
        return Math.min(longest, 2 ** ((step + 1) / STEPS) / 1000);
    };
    return {
        /** @param {number} address */
        asked(address){
            const waiting = since.get(address);
            if (waiting !== undefined)
            {
                waiting.asks++;
                waiting.left = '';
                return;
            }
            if (since.size >= WAITING_MOST)
            {
                since.delete(/** @type {number} */ (since.keys().next().value));
            }
            since.set(address, { at: now(), asks: 1, left: '' });
        },
        /** It waits no more and has no code: why, until it is asked for again.
         * @param {number} address @param {string} why */
        left(address, why){
            const waiting = since.get(address);
            if (waiting !== undefined)
            {
                waiting.left = why;
            }
        },
        /** The same of every one on a page that was not left for another reason.
         * @param {number} page @param {string} why */
        leftOn(page, why){
            for (const [address, waiting] of since)
            {
                if (address >>> 12 === page && waiting.left === '')
                {
                    waiting.left = why;
                }
            }
        },
        /** @param {number} address */
        ready(address){
            const waiting = since.get(address);
            if (waiting === undefined)
            {
                return;
            }
            since.delete(address);
            const wait = now() - waiting.at;
            counts[Math.min(counts.length - 1,
                Math.floor(Math.log2(Math.max(1, wait * 1000)) * STEPS))]++;
            waited++;
            if (wait > longest)
            {
                longest = wait;
                slowest = { address, asks: waiting.asks };
            }
        },
        /**
         * `waiting`: asked for and not translated yet, or never to be, by what `standing` says
         * of each, which is told why it was `left`.
         * @param {(address: number, left: string) => string} standing
         */
        figures(standing){
            /** @type {Record<string, number>} */
            const by = {};
            for (const [address, { left }] of since)
            {
                const why = standing(address, left);
                by[why] = (by[why] ?? 0) + 1;
            }
            return { waited, waiting: since.size, by, ...waited === 0 ? {}
                : { medianMs: below(0.5), tenthMs: below(0.9), longestMs: longest, slowest } };
        },
    };
}
