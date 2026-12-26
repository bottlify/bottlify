/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The regions let go to the store and those that came back: how often each was let go, by
 * which one asked for again is kept longer (`EVICT_HOLD`), and after how
 * long they were asked for, which says whether they were let go too soon.
 */

import { keyOf } from './entries.js';

/** @typedef {{ entry: number, entryTop: number }} Let */

/** The most regions remembered. */
const REMEMBERED = 1 << 16;
/** What is kept of a region is one small integer, which a map holds with no object of its own:
 * how often it was let go, as far as its users tell it apart, under the tenth of a second it
 * went, 0 where it is back. */
const TIMES_BITS = 3, TIMES_MOST = (1 << TIMES_BITS) - 1;
/** The upper ends of the ages counted apart, in seconds. */
const AGES = [10, 30, 60, 120, 300];

/** @param {() => number} nowMs @param {number} [most] */
export function createGoneRegions(nowMs, most = REMEMBERED){
    /** By key(entry, top). @type {Map<number, number>} */
    const by = new Map();
    const startedMs = nowMs();
    const tenths = ()=>1 + Math.floor((nowMs() - startedMs) / 100);
    /** @type {Record<string, number>} */
    const afterSeconds = Object.fromEntries([...AGES, 'more'].map(age=>[age, 0]));
    /** @type {Record<string, number>} */
    const byTime = { 1: 0, 2: 0, 3: 0, more: 0 };
    /** What they came back in (`cameBack`). */
    const from = { instance: 0, module: 0, cut: 0, formed: 0 };
    let regions = 0;
    /** Apart from `cameBack`, which every region published asks: what an inner function takes of
     * its caller is an object made at each call, whether it comes to it or not.
     * @param {number} gone  seconds @param {number} times @param {keyof typeof from} as */
    const countBack = (gone, times, as)=>{
        afterSeconds[AGES.find(age=>gone < age) ?? 'more']++;
        byTime[times > 3 ? 'more' : times]++;
        regions++;
        from[as]++;
    };
    return {
        /** @param {Iterable<Let>} records */
        note(records){
            const at = tenths() << TIMES_BITS;
            for (const { entry, entryTop } of records)
            {
                const key = keyOf(entry, entryTop), times = (by.get(key) ?? 0) & TIMES_MOST;
                if (times === 0 && by.size >= most)
                {
                    by.clear();
                }
                by.set(key, at | Math.min(times + 1, TIMES_MOST));
            }
        },
        /** How often it was let go, `TIMES_MOST` at the most. @param {Let} record */
        times: ({ entry, entryTop })=>(by.get(keyOf(entry, entryTop)) ?? 0) & TIMES_MOST,
        /** A region is published: whether it was gone till now, counted if so.
         * @param {Let} record
         * @param {keyof typeof from} [as]  in an instance still here, in its stored module whole,
         *     cut out of it into one of its own, or formed again */
        cameBack({ entry, entryTop }, as = 'formed'){
            const key = keyOf(entry, entryTop), one = by.get(key) ?? 0;
            const at = one >> TIMES_BITS, times = one & TIMES_MOST;
            if (at === 0)
            {
                return false;
            }
            countBack((tenths() - at) / 10, times, as);
            by.set(key, times);
            return true;
        },
        /** Those that came back: how many, by the seconds they were gone (up to each), and by
         * the time it was that they had been let go, and by what they came back in. */
        report: ()=>({ regions, afterSeconds: { ...afterSeconds }, byTime: { ...byTime },
            from: { ...from } }),
    };
}
