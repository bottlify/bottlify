/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The regions let go to the store and those that came back: how often each was let go, by
 * which one asked for again is kept longer (`cold-regions.js`, `EVICT_HOLD`), and after how
 * long they were asked for, which says whether they were let go too soon.
 */

import { keyOf } from './entries.js';

/** @typedef {{ entry: number, entryTop: number }} Let */

/** The most regions remembered. */
const REMEMBERED = 1 << 16;
/** The upper ends of the ages counted apart, in seconds. */
const AGES = [10, 30, 60, 120, 300];

/** @param {() => number} nowMs @param {number} [most] */
export function createGoneRegions(nowMs, most = REMEMBERED){
    /** By key(entry, top): how often it was let go, and when last where it is still gone.
     * @type {Map<number, { times: number, at: number }>} */
    const by = new Map();
    const HERE = -1;
    /** @type {Record<string, number>} */
    const afterSeconds = Object.fromEntries([...AGES, 'more'].map(age=>[age, 0]));
    /** @type {Record<string, number>} */
    const byTime = { 1: 0, 2: 0, 3: 0, more: 0 };
    let regions = 0;
    return {
        /** @param {Iterable<Let>} records */
        note(records){
            const now = nowMs();
            for (const { entry, entryTop } of records)
            {
                const key = keyOf(entry, entryTop), one = by.get(key);
                if (one !== undefined)
                {
                    one.times++;
                    one.at = now;
                    continue;
                }
                if (by.size >= most)
                {
                    by.clear();
                }
                by.set(key, { times: 1, at: now });
            }
        },
        /** How often it was let go. @param {Let} record */
        times: ({ entry, entryTop })=>by.get(keyOf(entry, entryTop))?.times ?? 0,
        /** A region is published: whether it was gone till now, counted if so.
         * @param {Let} record */
        cameBack({ entry, entryTop }){
            const one = by.get(keyOf(entry, entryTop));
            if (one === undefined || one.at === HERE)
            {
                return false;
            }
            const gone = (nowMs() - one.at) / 1000;
            afterSeconds[AGES.find(age=>gone < age) ?? 'more']++;
            byTime[one.times > 3 ? 'more' : one.times]++;
            regions++;
            one.at = HERE;
            return true;
        },
        /** Those that came back: how many, by the seconds they were gone (up to each), and by
         * the time it was that they had been let go. */
        report: ()=>({ regions, afterSeconds: { ...afterSeconds }, byTime: { ...byTime } }),
    };
}
