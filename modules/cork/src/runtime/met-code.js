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

const PAGES = 4, PAGE_ROWS = 4096, WORDS = 4, SUMS = 4;
const [AT, RAN, TIMES, CLASS_WHEN] = [0, 1, 2, 3];
/** Of the last word: the class, and the halvings of the counts before the first and the last. */
const CLASS = 15, FIRST = 4, LAST = 18, HALVINGS = 2 ** 14 - 1;
/** So few halvings are no time to tell by: code just come to is not hot yet. */
const FEW = 2;
/** What a start was as the interpreter last ran from it (`class_of` of `hot_starts.rs`). */
const CLASSES = ['cold', 'hot once', 'asked for', 'hot, no room for more code',
    'hot once, forgotten by a halving'];
const TOLD = 24;

/** @param {import('./state.js').Runtime} rt */
export function createMetCode(rt){
    const { settings } = rt;
    const words = createPagedWords(settings.run);
    let since = -1;
    /** Has the interpreter write no more. @type {(() => void) | null} */
    let off = null;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let later;
    /** Why a start the counts call cold is: what it was come to would have made it hot were they
     * never halved, or it is come to seldom for long, or it is new. @param {number} times
     * @param {number} over  halvings it was met across */
    const coldBy = (times, over)=>{
        const needs = settings.hotThreshold ?? 64;
        return times >= needs ? 'cold: come to often enough, the count halved before'
            : over > FEW ? 'cold: seldom, for long' : 'cold: not often enough yet';
    };
    /** What keeps a start from running translated, as things stand. @param {number} at
     * @param {number} met  its class @param {number} times @param {number} over */
    const why = (at, met, times, over)=>{
        const { entries, candidates, pages } = rt;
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
            : met === 2 ? 'asked for and none made' : met === 0 ? coldBy(times, over) : CLASSES[met];
    };
    return {
        /** Counted from now on, or from so long after the runtime was made.
         * @param {(...pages: number[]) => void} configure  `configureMet` of interp-wasm.js */
        begin(configure){
            if (settings.interpretedBy === false)
            {
                return;
            }
            const start = ()=>{
                words.reach(PAGES * PAGE_ROWS * WORDS);
                if (words.pages.some(({ buffer })=>buffer instanceof ArrayBuffer))
                {
                    // The run had no room: none is in reach of the interpreter.
                    return;
                }
                since = performance.now() - rt.bornAt;
                off = ()=>configure(0, 0, 0, 0);
                configure(...words.pages.map(({ byteOffset })=>byteOffset));
            };
            later = setTimeout(start, Math.max(0, settings.interpretedBy));
            /** @type {any} */ (later).unref?.();
        },
        /** What came of it: null while nothing is counted. */
        report(){
            if (since < 0)
            {
                return null;
            }
            const sums = new Float64Array(words.pages[0].buffer, words.pages[0].byteOffset,
                2 * CLASSES.length + 1);
            /** @type {Record<string, { ran: number, times: number, starts: number }>} */
            const byWhy = {};
            const all = [];
            for (let row = SUMS; row < PAGES * PAGE_ROWS; row++)
            {
                const page = words.pages[Math.floor(row / PAGE_ROWS)];
                const at = row % PAGE_ROWS * WORDS;
                if (page[at + TIMES] === 0)
                {
                    continue;
                }
                const [address, ran, times, when] = page.subarray(at, at + WORDS);
                const halvings = (when >>> LAST) - (when >>> FIRST & HALVINGS);
                const one = { address, ran, times, halvings,
                    why: why(address, when & CLASS, times, halvings) };
                const sum = byWhy[one.why] ??= { ran: 0, times: 0, starts: 0 };
                sum.ran += one.ran;
                sum.times += one.times;
                sum.starts++;
                all.push(one);
            }
            const of = (/** @type {number} */ k)=>CLASSES.reduce((all, _, at)=>
                all + sums[2 * at + k], 0);
            const ran = of(0);
            return { sinceMs: Math.round(since), forMs: Math.round(performance.now() - rt.bornAt
                - since), ran, stretches: of(1), leftOut: sums[2 * CLASSES.length],
            asItRan: Object.fromEntries(CLASSES.map((name, k)=>[name, sums[2 * k]])), byWhy,
            // By how often a start was come to: what runs once a frame is never hot by a rate.
            often: [1, 10, 100, 1000, Infinity].map((most, k, list)=>{
                const these = all.filter(({ times })=>times <= most && times > (list[k - 1] ?? 0));
                return { most, starts: these.length,
                    ran: these.reduce((sum, one)=>sum + one.ran, 0) };
            }), top: all.sort((a, b)=>b.ran - a.ran).slice(0, TOLD) };
        },
        release(){
            clearTimeout(later);
            off?.();
            since = -1;
            words.release();
        },
    };
}
