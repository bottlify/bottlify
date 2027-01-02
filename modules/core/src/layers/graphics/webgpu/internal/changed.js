/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { Spans } from '../../../../system/byte-spans.js';
import { atRunsEnd } from '../../../../system/run-scratch.js';

/**
 * Where two runs of bytes differ, as spans: what a buffer the program writes
 * outside its locks holds now against what was last sent of it.
 *
 * It runs for every draw from such a buffer, so it compares four bytes at a
 * time, eight words to a test, where both runs lie on four-byte boundaries (a buffer's base and a
 * vertex's stride nearly always do) and stops looking inside a span only
 * after `gap` equal bytes, so a model rewritten vertex by vertex is one span
 * rather than a span a vertex.
 *
 * @param {Uint8Array} now  what the bytes are
 * @param {Uint8Array} was  what was sent, as long as `now` or longer
 * @param {number} [gap]  equal bytes that end a span
 * @param {number[]} [spans]  Reused output, cleared on every comparison.
 * @returns {number[]}  start and end (exclusive) of each span, flat
 */
export function changedSpans(now, was, gap = 64, spans = []){
    spans.length = 0;
    const length = Math.min(now.length, was.length);
    // Two runs off a four-byte boundary by the same amount -- a draw's
    // sixteen-bit indices from an odd first one -- are compared a byte at a
    // time to the boundary and by words after it, not a byte at a time
    // throughout, which is eight times as slow.
    const skew = now.byteOffset & 3;
    if (skew !== 0 && (was.byteOffset & 3) === skew && length > 8)
    {
        const head = 4 - skew;
        changedSpans(now.subarray(0, head), was.subarray(0, head), gap, spans);
        const rest = changedSpans(now.subarray(head, length), was.subarray(head, length), gap);
        for (let index = 0; index < rest.length; index += 2)
        {
            const start = rest[index] + head;
            const end = rest[index + 1] + head;
            const last = spans.length - 1;
            if (last > 0 && start - spans[last] <= gap)
            {
                spans[last] = end;
            }
            else
            {
                spans.push(start, end);
            }
        }
        return spans;
    }
    let start = -1;
    let lastChanged = -1;
    let at = 0;
    if (((now.byteOffset | was.byteOffset) & 3) === 0 && length >= 4)
    {
        const words = length >>> 2;
        const a = new Int32Array(now.buffer, now.byteOffset, words);
        const b = new Int32Array(was.buffer, was.byteOffset, words);
        const gapWords = Math.max(1, gap >>> 2);
        const blocks = words & ~7;
        for (let word = 0; word < words; word++)
        {
            // Eight words at once, folded into one test: most of what a draw
            // reads is unchanged, and this goes four times as fast as a word
            // at a time. An equal run ends a span as the words one by one
            // would, since the gap only grows along it.
            if ((word & 7) === 0 && word < blocks)
            {
                const differ = (a[word] ^ b[word]) | (a[word + 1] ^ b[word + 1])
                    | (a[word + 2] ^ b[word + 2]) | (a[word + 3] ^ b[word + 3])
                    | (a[word + 4] ^ b[word + 4]) | (a[word + 5] ^ b[word + 5])
                    | (a[word + 6] ^ b[word + 6]) | (a[word + 7] ^ b[word + 7]);
                if (differ === 0)
                {
                    word += 7;
                    if (start >= 0 && word - lastChanged > gapWords)
                    {
                        spans.push(start << 2, (lastChanged + 1) << 2);
                        start = -1;
                    }
                    continue;
                }
                // Inside a span that no equal run in the block could end --
                // a model rewritten whole -- only its last change matters.
                if (start >= 0 && word + 7 - lastChanged <= gapWords)
                {
                    let last = word + 7;
                    while (a[last] === b[last])
                    {
                        last--;
                    }
                    lastChanged = last;
                    word += 7;
                    continue;
                }
            }
            if (a[word] === b[word])
            {
                if (start >= 0 && word - lastChanged > gapWords)
                {
                    spans.push(start << 2, (lastChanged + 1) << 2);
                    start = -1;
                }
                continue;
            }
            if (start < 0)
            {
                start = word;
            }
            lastChanged = word;
        }
        if (start >= 0)
        {
            spans.push(start << 2, (lastChanged + 1) << 2);
            start = -1;
        }
        at = words << 2;
    }
    for (; at < length; at++)
    {
        if (now[at] === was[at])
        {
            if (start >= 0 && at - lastChanged > gap)
            {
                spans.push(start, lastChanged + 1);
                start = -1;
            }
            continue;
        }
        if (start < 0)
        {
            // A byte tail after the words joins the words' last span when it
            // touches it.
            const previous = spans.length;
            if (previous > 0 && at - spans[previous - 1] <= gap)
            {
                start = spans[previous - 2];
                spans.length = previous - 2;
            }
            else
            {
                start = at;
            }
        }
        lastChanged = at;
    }
    if (start >= 0)
    {
        spans.push(start, lastChanged + 1);
    }
    return spans;
}

/** What `writtenSpans` found, start and end (exclusive) of each span, flat, in the buffer: the
 * list of its watch's sets, filled again by the next call, so a caller reads it before it asks
 * again. @type {Int32Array} */
export let WRITTEN_SPANS = new Int32Array(2);
atRunsEnd(()=>{
    WRITTEN_SPANS = new Int32Array(2);
});

/**
 * What of a buffer was written and not sent yet, by the byte. Its watch says a write by the 4 KiB
 * page, and all of the page is unsent then; what is sent of it may end anywhere.
 */
export class Unsent extends Spans {
    /** @param {import('../../../../system/byte-spans.js').SpanSets} sets
     * @param {number} base @param {number} length @param {boolean} all  every byte of it */
    constructor(sets, base, length, all){
        super(sets);
        /** The page it begins in, and where there: small numbers both, where its address past
         * 1 GiB is an object made at each call it is handed to. */
        this.first = Math.floor(base / 4096);
        this.offset = base - this.first * 4096;
        this.length = length;
        all && this.reset(0, length);
    }

    /** All of it, or none. @param {boolean} all */
    whole(all){
        this.reset(0, all ? this.length : 0);
    }

    /** How many pages it spans. */
    get pages(){
        return this.length > 0 ? (this.offset + this.length - 1 >>> 12) + 1 : 0;
    }

    /** Its pages written, in order, numbers of the program's memory. @param {number[]} pages */
    wrote(pages){
        for (let k = 0; k < pages.length; k++)
        {
            const from = pages[k] - this.first;
            while (k + 1 < pages.length && pages[k + 1] === pages[k] + 1)
            {
                k++;
            }
            this.add(Math.max(0, (from << 12) - this.offset),
                Math.min(this.length, (pages[k] - this.first + 1 << 12) - this.offset));
        }
    }

    /** What is in it of the pages `[from, to)` lies on moved to `into`, the same buffer's.
     * @param {Unsent} into @param {number} from @param {number} to */
    giveAround(into, from, to){
        to > from && this.give(into, Math.max(0, (this.offset + from >>> 12 << 12) - this.offset),
            Math.min(this.length, ((this.offset + to - 1 >>> 12) + 1 << 12) - this.offset));
    }
}

/** @typedef {import('../../../../system/byte-spans.js').WriteLook} Watch */

/**
 * The bytes of a buffer at `base` of `length` under `watch`, none of them unsent, or all.
 *
 * @param {Watch} watch @param {number} base @param {number} length @param {boolean} [all]
 */
export const unsentOf = (watch, base, length, all = false)=>
    new Unsent(watch.sets, base, length, all);

/** The pages of a buffer `watch` was asked of already: none as it is made, its first 0.
 * @param {Watch} watch */
export const pagesAsked = watch=>new Spans(watch.sets);

/**
 * A buffer whose writes are watched: what `writtenSpans` and `sentFrom` look at.
 *
 * @typedef {{ watch: Watch, dirty: Unsent }} Tracked
 */

/**
 * The watch asked of the pages from `first` to `last` (exclusive) not in `asked`, which then are.
 *
 * @param {Tracked} tracked @param {number} first @param {number} last @param {Spans} asked
 */
const askUnasked = ({ watch, dirty }, first, last, asked)=>{
    for (let page = asked.find(first, last, false); page < last;
        page = asked.find(page, last, false))
    {
        const end = asked.find(page, last, true);
        dirty.wrote(watch.take((dirty.first + page) * 4096, (end - page) * 4096));
        asked.add(page, end);
    }
};

/** How many pages past a draw's first byte are looked at for what was sent: a program that
 * appends draws what comes next. */
const AHEAD = 16;
/** Past a buffer's beginning and its end: words, as a number past them is an object each time. */
export const BEFORE_ALL = -0x80000000, AFTER_ALL = 0x7fffffff;
/** What `sentFrom` found: of no more than one buffer, read before the next. */
export const SENT = { low: 0, high: 0 };

/**
 * The bytes from about `at` on of which none was written and not sent, into `SENT`: from `low` up
 * to `high`, the same where that byte waits; past the buffer's ends where they reach them, since a
 * draw that names more is cut there. With `at` below 0 it is the whole buffer or none of it.
 *
 * @param {Tracked} tracked @param {number} at @param {Spans} asked  as `writtenSpans` has it
 */
export function sentFrom(tracked, at, asked){
    const { dirty } = tracked;
    const { offset, length, pages } = dirty;
    SENT.low = SENT.high = 0;
    if (at < 0 || dirty.size === 0)
    {
        // Nothing waits that is known of: the rest is asked about, once a run.
        dirty.size === 0 && askUnasked(tracked, 0, pages, asked);
        if (dirty.size === 0)
        {
            SENT.low = BEFORE_ALL;
            SENT.high = AFTER_ALL;
            return;
        }
        if (at < 0)
        {
            return;
        }
    }
    if (at >= length)
    {
        return;
    }
    const here = offset + at >>> 12;
    const past = Math.min(pages, here + AHEAD + 1);
    askUnasked(tracked, here, past, asked);
    // No further than was asked: what was written past that is not known.
    const low = Math.max(dirty.clearFrom(at), (here << 12) - offset);
    const high = dirty.find(at, (past << 12) - offset, true);
    SENT.low = low <= 0 ? BEFORE_ALL : low;
    SENT.high = high >= length ? AFTER_ALL : high;
}

/**
 * The parts of a buffer's `[from, to)` on pages its write watch says were written since they were
 * last taken: what is sent or uploaded of them as it is, with no comparison, since a write the
 * watch saw is all a comparison could have found. Sent once: a range that reaches a page sent in
 * part sends only the rest, and a write the watch says of it makes all of it unsent again.
 *
 * @param {Tracked} tracked
 * @param {number} from @param {number} reach  what a draw names of it, which may run past
 *     its end (MinIndex and NumVertices as the program gave them): cut there, since
 *     the buffer's last page is often the next data's too
 * @param {Spans | null} [asked]  the buffer's pages the watch was asked of already, whose
 *     answer still stands: only the others are asked, and marked here
 * @returns {number}  how many numbers it wrote into `WRITTEN_SPANS`, two a span
 */
export function writtenSpans(tracked, from, reach, asked = null){
    const { watch, dirty } = tracked;
    const { first, offset } = dirty;
    // Places in a buffer held whole (`| 0`): V8 takes what comes of a float for one, and boxes it
    // at each call it is handed to.
    const to = Math.min(reach, dirty.length) | 0;
    if (to <= from)
    {
        return 0;
    }
    if (asked === null)
    {
        dirty.wrote(watch.take(first * 4096 + offset + from, to - from));
    }
    else
    {
        askUnasked(tracked, offset + from >>> 12, (offset + to - 1 >>> 12) + 1, asked);
    }
    if (dirty.size === 0)
    {
        return 0;
    }
    const count = dirty.take(from, to);
    WRITTEN_SPANS = dirty.sets.found;
    return count;
}
