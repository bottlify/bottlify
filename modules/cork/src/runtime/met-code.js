/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * met-code - what the interpreter ran and why none of it was translated, as its Rust counts it
 * (`met_code.rs`) with `interpretedBy`: by what each start is to the translator now.
 * cold: a run under observation has it
 */

import { createPagedWords } from './paged-words.js';
import { PageFlag } from './pages.js';

/** Pages of rows, and one of the bits of what was read (`SEEN`); the first rows are sums. */
const PAGES = 4, PAGE_ROWS = 4096, WORDS = 4, SUMS = 8;
const [AT, RAN, TIMES, CLASS_WHEN] = [0, 1, 2, 3];
/** Of the last word: the class, and the halvings of the counts before the first and the last. */
const CLASS = 15, FIRST = 4, LAST = 18, HALVINGS = 2 ** 14 - 1;
/** So few halvings are no time to tell by: code just come to is not hot yet. */
const FEW = 2;
/** What a start was as the interpreter last ran from it (`class_of` of `hot_starts.rs`). */
const CLASSES = ['cold', 'hot once', 'asked for', 'hot, no room for more code',
    'hot once, forgotten by a halving'];
/** Where the sums of what was read begin. */
const READ = 2 * CLASSES.length + 1;
const TOLD = 24;
/** Milliseconds between two tellings. */
const TELL_MS = 3000;
/** Starts are told by how often they were come to, up to each. */
const OFTEN = [1, 10, 100, 1000, Infinity];

/** @typedef {{ address: number, ran: number, times: number, halvings: number, why: string }} Start */
/** @typedef {ReturnType<typeof createPagedWords>} Words */

/** Why a start the counts call cold is: what it was come to would have made it hot were they never
 * halved, or it is come to seldom for long, or it is new. @param {number} times
 * @param {number} over  halvings it was met across @param {number} needs */
const coldBy = (times, over, needs)=>
    (times >= needs ? 'cold: come to often enough, the count halved before'
        : over > FEW ? 'cold: seldom, for long' : 'cold: not often enough yet');

/** What keeps a start from running translated, as things stand.
 * @param {import('./state.js').State} rt @param {number} at @param {number} met  its class
 * @param {number} times @param {number} over */
function whyOf({ entries, candidates, pages, settings }, at, met, times, over){
    for (let top = 0; top < 8; top++)
    {
        if (entries.entryOf(at, top) >= 0)
        {
            return 'translated by now';
        }
    }
    if (((pages.get(at >>> 12) ?? 0) & PageFlag.VOLATILE) !== 0)
    {
        return 'its page is written too often';
    }
    for (let top = 0; top < 8; top++)
    {
        if (candidates.flying(at, top))
        {
            return 'being translated';
        }
        if (candidates.heatOf(at, top) >= 0)
        {
            return 'waits for a translator';
        }
    }
    return entries.isBlocked(at) ? 'inside a region that is not entered there'
        : met === 2 ? 'asked for and none made'
            : met === 0 ? coldBy(times, over, settings.hotThreshold ?? 64) : CLASSES[met];
}

/** @param {import('./state.js').State} rt @param {Words} words @returns {Start[]} */
function startsIn(rt, words){
    /** @type {Start[]} */
    const all = [];
    for (let row = SUMS; row < PAGES * PAGE_ROWS; row++)
    {
        const at = row % PAGE_ROWS * WORDS;
        const one = words.pages[Math.floor(row / PAGE_ROWS)].subarray(at, at + WORDS);
        if (one[TIMES] > 0)
        {
            const when = one[CLASS_WHEN];
            const halvings = (when >>> LAST) - (when >>> FIRST & HALVINGS);
            all.push({ address: one[AT], ran: one[RAN], times: one[TIMES], halvings,
                why: whyOf(rt, one[AT], when & CLASS, one[TIMES], halvings) });
        }
    }
    return all.sort((a, b)=>b.ran - a.ran);
}

/** What ran from the starts come to more than `above` times and `most` at the most.
 * @param {Start[]} all @param {number} above @param {number} most */
function between(all, above, most){
    let starts = 0, ran = 0;
    for (const one of all)
    {
        const counts = one.times > above && one.times <= most;
        starts += counts ? 1 : 0;
        ran += counts ? one.ran : 0;
    }
    return { most, starts, ran };
}

/**
 * @param {import('./state.js').State} rt @param {Words} words
 * @param {number} since  ms from the runtime's birth
 */
function reportOf(rt, words, since){
    const [{ buffer, byteOffset }] = words.pages;
    const sums = new Float64Array(buffer, byteOffset, 2 * CLASSES.length + 4);
    /** @type {Record<string, { ran: number, times: number, starts: number }>} */
    const byWhy = {};
    const all = startsIn(rt, words);
    for (const one of all)
    {
        const sum = byWhy[one.why] ??= { ran: 0, times: 0, starts: 0 };
        sum.ran += one.ran;
        sum.times += one.times;
        sum.starts++;
    }
    /** @type {Record<string, number>} */
    const asItRan = {};
    let ran = 0, stretches = 0;
    for (const [k, name] of CLASSES.entries())
    {
        asItRan[name] = sums[2 * k];
        ran += sums[2 * k];
        stretches += sums[2 * k + 1];
    }
    return { sinceMs: Math.round(since), forMs: Math.round(performance.now() - rt.bornAt - since),
        ran, stretches, leftOut: sums[2 * CLASSES.length], asItRan, byWhy,
        // The instructions it had no record of (`run_record.rs`), by why.
        read: { first: sums[READ], pushedOut: sums[READ + 1], rewritten: sums[READ + 2] },
        // What runs once a frame comes to few a halving, however long the run.
        often: OFTEN.map((most, k)=>between(all, OFTEN[k - 1] ?? 0, most)),
        top: all.slice(0, TOLD) };
}

/** What a busy executor says of itself, beside what its host counts.
 * @param {import('./state.js').State} rt @param {ReturnType<typeof reportOf> | null} metCode
 * @returns {Record<string, any>} */
const briefOf = (rt, metCode)=>({ translatedShare: rt.counters().translatedShare,
    allRetired: rt.allRetired(), metCode, regionPace: rt.regionPace.report(TOLD, rt.paceOf),
    knownCode: rt.knownCode.figures() });

/** Whether a page lies outside the run. @param {Uint32Array} page */
const apart = ({ buffer })=>buffer instanceof ArrayBuffer;

/**
 * Counts from so many milliseconds after the runtime's birth on, by the clock a slice's end looks
 * at: an executor at work for seconds on end runs no timer, and answers no report asked of it.
 * @param {import('./state.js').State} rt @param {number} after
 * @param {(...pages: number[]) => void} configure  `configureMet` of interp-wasm.js
 * @param {(brief: Record<string, any>) => void} [tell]  takes the count every `TELL_MS`
 */
export function countMetCode(rt, after, configure, tell){
    const words = createPagedWords(rt.settings.run);
    let since = -1, told = 0;
    const begin = ()=>{
        since = performance.now() - rt.bornAt;
        told = performance.now();
        words.reach((PAGES + 1) * PAGE_ROWS * WORDS);
        // With no room in the run there is nothing the interpreter could write.
        words.pages.some(apart) ? words.release()
            : configure(...words.pages.map(({ byteOffset })=>byteOffset));
        // Beside what was not translated, how fast the translated went.
        rt.regionPace.keep();
    };
    const report = ()=>(words.pages.length > 0 ? reportOf(rt, words, since) : null);
    // The slices are looked at while somebody asks for their pace.
    rt.regionPace.keep();
    return {
        report,
        /** A slice begins. */
        slice(){
            since < 0 && performance.now() - rt.bornAt >= after && begin();
        },
        /** One ended. */
        passed(){
            const now = performance.now();
            if (since >= 0 && tell !== undefined && now - told > TELL_MS)
            {
                told = now;
                tell(briefOf(rt, report()));
            }
        },
        release(){
            configure(0, 0, 0, 0, 0);
            words.release();
        },
    };
}
