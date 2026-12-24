/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * When the held regions were last entered. A region marks its byte as it is entered
 * (`usedAt`), and once a window (`enteredMs`) every byte moves its marks a bit up: a byte
 * says in which of the last windows its region ran, and that it ran at all. The bytes and the
 * windows are an executor's own, so code it no longer runs is told whatever the others run;
 * that a region ran at all is told the others as a window ends (`shared`), for the store.
 */

import { ENTERED_EVER, ENTERED_NOW, Tables, usedAt, usedSlot } from './layout.js';

/** The windows a byte tells apart, the one not over yet first; past them `older`. */
const WINDOWS = 7;
/** A word's four bytes moved a window on: what falls off the last window, and who ran. */
const KEPT = 0x3f3f3f3f, EVER = ENTERED_EVER * 0x01010101, NOW = ENTERED_NOW * 0x01010101;
const EVER_SHIFT = Math.log2(ENTERED_EVER / ENTERED_NOW);

/** @returns {Record<string, number>} */
const perAge = ()=>Object.fromEntries([...Array(WINDOWS).keys(), 'older', 'never']
    .map(age=>[age, 0]));

/** The windows over a region was entered in lately for its function to be compiled ahead: at the
 * most half a minute, what a relink moves being compiled anew. */
export const AHEAD_WINDOWS = 2;

/** How many windows ago a byte's region was last entered. @param {number} marks */
const ageOf = marks=>{
    const recent = marks & ~ENTERED_EVER;
    return recent !== 0 ? String(31 - Math.clz32(recent & -recent))
        : marks !== 0 ? 'older' : 'never';
};

/**
 * @param {{ layout: import('../../../core/src/layers/cpu/engine.js').StateLayout,
 *     buffer: () => ArrayBufferLike, everyMs: number, due: () => boolean,
 *     heldModules: Map<unknown, import('./state.js').Held>,
 *     spansOf: (record: import('./state.js').RegionRecord) => Iterable<[number, number]>,
 *     shared?: ReturnType<typeof import('./shared-code.js').createSharedCode> | null }} env
 *     buffer: the memory the bytes lie in; due: whether a window is over;
 *     shared: what the process's executors know together, where there are several
 */
export function createEntered({ layout, buffer, everyMs, due, heldModules, spansOf,
    shared = null })
{
    const at = usedAt(layout);
    /** Entries that came back, by the windows without one before them. */
    const returned = perAge();
    let windows = 0;

    const endWindow = ()=>{
        const words = new Int32Array(buffer(), at, Tables.USED_SIZE / 4);
        windows++;
        for (let k = 0; k < words.length; k++)
        {
            let marks = words[k];
            if (marks === 0)
            {
                continue;
            }
            // A mark set meanwhile is kept: the word is read again.
            for (let seen; (seen = Atomics.compareExchange(words, k, marks, (marks & KEPT) << 1
                | marks & EVER | (marks & NOW) << EVER_SHIFT)) !== marks;)
            {
                marks = seen;
            }
            for (let bucket = k * 4; marks !== 0; marks >>>= 8, bucket++)
            {
                if ((marks & (ENTERED_NOW | ENTERED_EVER)) === ENTERED_NOW)
                {
                    shared?.noteEntered(bucket);
                }
                const before = marks & 0xff & ~ENTERED_NOW;
                if ((marks & ENTERED_NOW) !== 0 && before !== 0 && (before & 2) === 0)
                {
                    const age = ageOf(before);
                    returned[age === 'older' ? age : Number(age) - 1]++;
                }
            }
        }
    };
    /** @param {number} entry */
    const marksOf = entry=>new Uint8Array(buffer(), at + usedSlot(entry), 1)[0];
    return {
        /** Ends the window that is over, where one is, and says so: between slices. */
        step(){
            const over = everyMs > 0 && due();
            if (over)
            {
                endWindow();
            }
            return over;
        },
        /** Whether the region at `entry` was ever entered, by any executor of the process as
         * far as its last window over. @param {number} entry */
        ever: entry=>marksOf(entry) !== 0 || shared?.everEntered(usedSlot(entry)) === true,
        /**
         * Whether it was entered in this window, just begun as a rule, or in the last few over.
         * With no windows, whether it ever was.
         * @param {number} entry @param {number} [over]  how many of those over
         */
        lately: (entry, over = 1)=>(marksOf(entry)
            & (everyMs > 0 ? (2 << over) - 1 : 0xff)) !== 0,
        /**
         * The held regions and their wasm bytes by the windows since they were last entered,
         * each module's bytes shared out by the guest code its regions hold, what no region
         * has any more apart (`dead`); and the largest modules so.
         */
        report(){
            const regions = perAge();
            const held = perAge();
            let dead = 0;
            const modules = [];
            for (const { bytes: size, functions, records } of heldModules.values())
            {
                const live = functions > 0 ? size * Math.min(1, records.size / functions) : size;
                dead += size - live;
                const own = perAge();
                const weights = new Map();
                let total = 0;
                for (const record of records)
                {
                    let weight = 1;
                    for (const [start, end] of spansOf(record))
                    {
                        weight += end - start;
                    }
                    weights.set(record, weight);
                    total += weight;
                }
                for (const [record, weight] of weights)
                {
                    const age = ageOf(marksOf(record.entry));
                    regions[age]++;
                    own[age] += live * weight / total;
                }
                for (const age of Object.keys(own))
                {
                    held[age] += own[age];
                    own[age] = Math.round(own[age]);
                }
                modules.push({ bytes: size, regions: records.size, functions, byAge: own });
            }
            modules.sort((a, b)=>b.bytes - a.bytes);
            for (const age of Object.keys(held))
            {
                held[age] = Math.round(held[age]);
            }
            return { windowMs: everyMs, windows, regions, bytes: held, dead: Math.round(dead),
                returned: { ...returned }, modules: modules.slice(0, 16) };
        },
    };
}
