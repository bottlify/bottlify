/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * summary-words - a region's summary read (`summary.js` writes it from a region, the Rust its own):
 * its calls, pages, blocks that do nothing, and whether the bytes it was made of are there still.
 */

import { partAt, SHARED, PAGES, OWN, PAGE_BITS, hashOfWords } from './region-words.js';
import { startLanes, mixBytes, lanesNumber } from '../region-hash.js';

/** @typedef {import('./summary.js').RegionSummary} RegionSummary */

/** The header past the shared parts' places, how many of each: SOURCES, the bytes
 * forming read, as a table is named; CALLS, each direct call out of the region, the callee and
 * the x87 top it is made at plus one, 0 for the entry's own in a region with no x87; EMPTIES,
 * each block start that does nothing with what `emptyCode` says of it; CRT, the words of the C
 * runtime functions formed in, of each how often, its name's length and its name's characters.
 * Then FLAGS (`X87`...) and BYTES, the region's code bytes. */
export const SOURCES = 5, CALLS = 6, EMPTIES = 7, CRT = 8, FLAGS = 9, BYTES = 10;
export const HEADER = 11;

/** The words one of a part past the shared ones takes. */
export const PAST = [3, 2, 2, 1];

/** It holds x87 code; it reaches memory through esp alone; code of it lies outside the 4 GiB
 * translated code is addressed in, which no word names. */
export const X87 = 1, STACK = 2, OUTSIDE = 4;

/** @param {RegionSummary} summary */
export const hasX87 = summary=>(summary[FLAGS] & X87) !== 0;

/**
 * Whether a region's code reaches memory through esp alone (a push, a call,
 * an operand off esp with no index): the accesses a loose region leaves
 * untested.
 * @param {RegionSummary} summary
 */
export const throughStack = summary=>(summary[FLAGS] & STACK) !== 0;

/** Whether code of it lies where translated code cannot. @param {RegionSummary} summary */
export const outside = summary=>(summary[FLAGS] & OUTSIDE) !== 0;

/** Where a part past the shared ones begins; FLAGS: where all end.
 * @param {Uint32Array} summary @param {number} part
 * @param {number} [at]  where it begins in a record's words */
export function placeOf(summary, part, at = 0){
    let place = partAt(summary, at, at + HEADER, SHARED);
    for (let before = SOURCES; before < part; before++)
    {
        place += summary[at + before] * PAST[before - SOURCES];
    }
    return place;
}

/** How many words a summary is: it may lie in a longer array. @param {Uint32Array} summary */
export const wordsIn = summary=>placeOf(summary, FLAGS);

/** Whether a record's words from `at` on are a whole summary. @param {Uint32Array} words
 * @param {number} at */
export const wholeSummary = (words, at)=>words.length >= at + HEADER
    && placeOf(words, FLAGS, at) === words.length;

/** Where the parts a region's facts share begin. */
export const SUMMARY_PARTS = HEADER;

/** Each direct call out of a region entered at a top, and the top it is made at.
 * @param {RegionSummary} summary @param {number} entryTop
 * @param {(callee: number, top: number) => void} each */
export function eachCall(summary, entryTop, each){
    const from = placeOf(summary, CALLS);
    for (let i = from; i < from + 2 * summary[CALLS]; i += 2)
    {
        // A region with no x87 in it calls at the top it was entered at, whichever.
        each(summary[i], summary[i + 1] === 0 ? entryTop : summary[i + 1] - 1);
    }
}

/** Where a summary's pages begin in it, `summary[PAGES]` of them (`ownPageAt`): walked where they
 * lie, as a set of them made for each region met was garbage. @param {RegionSummary} summary */
export const pagesFrom = summary=>partAt(summary, 0, HEADER, PAGES);

/** The page at a place of those, or -1 for one the region has no code on.
 * @param {RegionSummary} summary @param {number} i @returns {number} */
export const ownPageAt = (summary, i)=>((summary[i] & OWN) !== 0 ? summary[i] >>> PAGE_BITS : -1);

/** What `emptyCode` says of a block start: 0 for one that does something.
 * @param {RegionSummary} summary @param {number} start */
export function emptyAt(summary, start){
    const from = placeOf(summary, EMPTIES);
    for (let i = from; i < from + 2 * summary[EMPTIES]; i += 2)
    {
        if (summary[i] === start)
        {
            return summary[i + 1];
        }
    }
    return 0;
}

/** @type {[string, number][]} */
const NO_CRT = [];

/** The C runtime functions formed into a region, and how often each.
 * @param {RegionSummary} summary @returns {[string, number][]} */
export function crtOf(summary){
    if (summary[CRT] === 0)
    {
        return NO_CRT;
    }
    /** @type {[string, number][]} */
    const crt = [];
    const end = placeOf(summary, CRT) + summary[CRT];
    for (let at = end - summary[CRT]; at < end; at += 2 + summary[at + 1])
    {
        crt.push([String.fromCharCode(...summary.subarray(at + 2, at + 2 + summary[at + 1])),
            summary[at]]);
    }
    return crt;
}

/** The hash of the bytes a summary's region was formed of, as they are now.
 * @param {(address: number) => number} read @param {RegionSummary} summary */
export const hashOfSummary = (read, summary)=>hashOfWords(read, summary, 0, HEADER);

/**
 * The hash of all forming read, as it is now: past a region's blocks too, by which it chose what
 * they are - a callee that is no leaf, where a table ends. What no other thread writes is told
 * by it, with nothing copied.
 *
 * @param {(address: number) => number} read @param {RegionSummary} summary @returns {number}
 */
export function hashOfSources(read, summary){
    const from = placeOf(summary, SOURCES);
    startLanes();
    for (let i = 0; i < summary[SOURCES]; i++)
    {
        const at = from + PAST[0] * i;
        const start = summary[at] + (summary[at + 1] | 0) * 2 ** 32;
        mixBytes(read, start, start + summary[at + 2]);
    }
    return lanesNumber();
}
