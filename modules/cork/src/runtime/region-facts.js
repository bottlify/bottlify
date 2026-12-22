/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * region-facts - what a running region was formed of, in one run of words: its blocks'
 * spans, its labels and closed starts, the pages it lies on, read and was allowed, and the
 * rest of what its hash is taken over. The record holds where they lie (`facts`), from its
 * publication until it is taken out.
 */

import { hashOfPlan } from '../region.js';
import { Tables } from './layout.js';
import { PAGE_MASK, PAGE_SHIFT } from './paged-words.js';
import { createWordRuns } from './word-runs.js';

/** The header, how many of each part: BLOCKS, a start and an end each, in address order;
 * LABELS, a block start and its label; CLOSED starts; PAGES, a number and what it is to the
 * region (`OWN`...); then the hash's plan: NAMED callees, TABLES, an address of two words and
 * a length, and HELPERS, an address and a length. */
const BLOCKS = 0, LABELS = 1, CLOSED = 2, PAGES = 3, NAMED = 4, TABLES = 5, HELPERS = 6;
const HEADER = 7;
/** The words one of a part takes, by its place in the header. */
const WIDTHS = [2, 2, 1, 1, 1, 3, 2];

/** What a page is to a region: its code or a table of it lies there; forming read it; forming
 * was told it may form code on it. */
const OWN = 1, READ = 2, FORMABLE = 4;
const PAGE_BITS = 3;

/** What `drop` leaves in a record: none. */
export const NO_FACTS = -1;

/**
 * @typedef {{ pages: Set<number>, reads?: Set<number>, formable?: Set<number>,
 *     labels: [number, number][], closed: number[],
 *     plan: import('../region.js').HashPlan }} Facts
 */

/** @param {Uint32Array} words @param {number} at @param {[number, number][]} pairs
 * @returns {number} past them */
function putPairs(words, at, pairs){
    for (let i = 0; i < pairs.length; i++)
    {
        words[at++] = pairs[i][0];
        words[at++] = pairs[i][1];
    }
    return at;
}

/** The granules of `[start, end)`, page by page.
 * @param {number} start @param {number} end
 * @param {(page: number, from: number, to: number) => void} each */
function granulesOf(start, end, each){
    if (end === start)
    {
        return;
    }
    const first = start >>> 12, last = end - 1 >>> 12;
    for (let page = first; page <= last; page++)
    {
        each(page, page === first ? (start & 0xfff) >>> Tables.CODE_GRANULE_SHIFT : 0,
            page === last ? ((end - 1 & 0xfff) >>> Tables.CODE_GRANULE_SHIFT) + 1
                : 1 << 12 - Tables.CODE_GRANULE_SHIFT);
    }
}

/** @param {import('./spare-pages.js').WorkspaceRun | null} [run]  whose spare pages they lie in */
export function createRegionFacts(run){
    const runs = createWordRuns(run);
    const { pages } = runs;
    let ended = false;
    /** The page of words a region's facts lie in. @param {number} facts */
    const wordsAt = facts=>{
        if (facts < 0 || ended)
        {
            throw new Error('cork: the facts of a region taken out');
        }
        return pages[facts >>> PAGE_SHIFT];
    };
    /** Where a part begins; HEADER: how long the whole is, past where it begins.
     * @param {Uint32Array} words @param {number} at @param {number} part */
    const partAt = (words, at, part)=>{
        let place = at + HEADER;
        for (let before = 0; before < part; before++)
        {
            place += words[at + before] * WIDTHS[before];
        }
        return place;
    };
    /** A part's words, each made something of. @template T @param {number} facts
     * @param {number} part @param {(words: Uint32Array, at: number) => T} make @returns {T[]} */
    const partOf = (facts, part, make)=>{
        const words = wordsAt(facts);
        const at = facts & PAGE_MASK;
        const made = new Array(words[at + part]);
        for (let i = 0, place = partAt(words, at, part); i < made.length;
            i++, place += WIDTHS[part])
        {
            made[i] = make(words, place);
        }
        return made;
    };
    /** @param {Uint32Array} words @param {number} at @returns {number} */
    const one = (words, at)=>words[at];
    /** @param {Uint32Array} words @param {number} at @returns {[number, number]} */
    const pair = (words, at)=>[words[at], words[at + 1]];
    // End is exclusive. A block starting above zero can end at 4 GiB, which is zero in a
    // word. [0, 0) remains the empty cut at zero.
    /** @param {Uint32Array} words @param {number} at */
    const endAt = (words, at)=>words[at + 1] || (words[at] ? 2 ** 32 : 0);
    /** @param {number} facts @param {number} bit */
    const pagesBy = (facts, bit)=>partOf(facts, PAGES, one)
        .filter(page=>(page & bit) !== 0).map(page=>page >>> PAGE_BITS);
    /** @param {number} facts @returns {[number, number][]} */
    const spans = facts=>partOf(facts, BLOCKS, (words, at)=>[words[at], endAt(words, at)]);
    /** @param {number} facts @returns {[number, number][]} */
    const helpers = facts=>partOf(facts, HELPERS, pair);

    return {
        /** Written straight into the words: a list made on the way was garbage a region.
         * @param {Facts} of @returns {number} where they lie */
        put({ pages: own, reads = own, formable = own, labels, closed, plan }){
            const { spans: blocks, named, tables, helpers: formedIn } = plan;
            let known = formable.size;
            for (const page of reads)
            {
                known += formable.has(page) ? 0 : 1;
            }
            for (const page of own)
            {
                known += reads.has(page) || formable.has(page) ? 0 : 1;
            }
            const facts = runs.take(HEADER + 2 * blocks.length + 2 * labels.length + closed.length
                + known + named.length + 3 * tables.length + 2 * formedIn.length);
            const words = pages[facts >>> PAGE_SHIFT];
            const at = facts & PAGE_MASK;
            words[at + BLOCKS] = blocks.length;
            words[at + LABELS] = labels.length;
            words[at + CLOSED] = closed.length;
            words[at + PAGES] = known;
            words[at + NAMED] = named.length;
            words[at + TABLES] = tables.length;
            words[at + HELPERS] = formedIn.length;
            let next = putPairs(words, putPairs(words, at + HEADER, blocks), labels);
            for (let i = 0; i < closed.length; i++)
            {
                words[next++] = closed[i];
            }
            // The formable first, in their own order: a kept function is found by that list.
            for (const page of formable)
            {
                words[next++] = page << PAGE_BITS | FORMABLE | (own.has(page) ? OWN : 0)
                    | (reads.has(page) ? READ : 0);
            }
            for (const page of reads)
            {
                if (!formable.has(page))
                {
                    words[next++] = page << PAGE_BITS | READ | (own.has(page) ? OWN : 0);
                }
            }
            for (const page of own)
            {
                if (!reads.has(page) && !formable.has(page))
                {
                    words[next++] = page << PAGE_BITS | OWN;
                }
            }
            for (let i = 0; i < named.length; i++)
            {
                words[next++] = named[i];
            }
            for (let i = 0; i < tables.length; i++)
            {
                words[next++] = tables[i][0];
                words[next++] = Math.floor(tables[i][0] / 2 ** 32);
                words[next++] = tables[i][1];
            }
            putPairs(words, next, formedIn);
            return facts;
        },
        /** Gives a record's facts back. @param {{ facts: number }} record */
        drop(record){
            const words = wordsAt(record.facts);
            const at = record.facts & PAGE_MASK;
            runs.give(record.facts, partAt(words, at, HEADER) - at);
            record.facts = NO_FACTS;
        },
        /** The pages its code and its tables lie on. @param {number} facts */
        pages: facts=>pagesBy(facts, OWN),
        /** Every page forming read. @param {number} facts */
        reads: facts=>pagesBy(facts, READ),
        /** Every page forming was told it may form code on, in its order. @param {number} facts */
        formable: facts=>pagesBy(facts, FORMABLE),
        /** The starts of its blocks with no entry, inside its loops. @param {number} facts */
        closed: facts=>partOf(facts, CLOSED, one),
        spans,
        /** @param {number} facts */
        blocks: facts=>wordsAt(facts)[(facts & PAGE_MASK) + BLOCKS],
        /**
         * Whether an address lies in a block of the region: a binary search, as its blocks
         * are in address order.
         * @param {number} facts @param {number} address
         */
        holds(facts, address){
            const words = wordsAt(facts);
            const at = facts & PAGE_MASK;
            const first = at + HEADER;
            // A small integer for the engine: a word read can be past one, and the search
            // was in doubles.
            const blocks = words[at + BLOCKS] | 0;
            let low = 0, high = blocks;
            while (low < high)
            {
                const middle = low + high >> 1;
                if (endAt(words, first + 2 * middle) <= address)
                {
                    low = middle + 1;
                }
                else
                {
                    high = middle;
                }
            }
            return low < blocks && words[first + 2 * low] <= address;
        },
        /** Whether its labels are these, in this order. @param {number} facts
         * @param {[number, number][]} labels */
        labelled(facts, labels){
            const words = wordsAt(facts);
            const at = facts & PAGE_MASK;
            const first = partAt(words, at, LABELS);
            return labels.length === words[at + LABELS] && labels.every(([start, label], i)=>
                words[first + 2 * i] === start && words[first + 2 * i + 1] === label);
        },
        /**
         * The code granules each piece of its code covers, page by page, `[from, to)`: as
         * `markCode` takes them, blocks and helpers alike.
         * @param {number} facts
         * @param {(page: number, from: number, to: number) => void} each
         */
        granules(facts, each){
            const words = wordsAt(facts);
            const at = facts & PAGE_MASK;
            for (let i = 0, place = at + HEADER; i < words[at + BLOCKS]; i++, place += 2)
            {
                granulesOf(words[place], endAt(words, place), each);
            }
            for (let i = 0, place = partAt(words, at, HELPERS); i < words[at + HELPERS];
                i++, place += 2)
            {
                granulesOf(words[place], words[place] + words[place + 1], each);
            }
        },
        /** The hash of the bytes it was formed of, as they are now.
         * @param {number} facts @param {(address: number) => number} read */
        hash: (facts, read)=>hashOfPlan(read, { spans: spans(facts),
            named: partOf(facts, NAMED, one),
            tables: partOf(facts, TABLES, (words, at)=>/** @type {[number, number]} */ (
                [words[at] + (words[at + 1] | 0) * 2 ** 32, words[at + 2]])),
            helpers: helpers(facts) }),
        /** The runtime ends: every region's facts are gone. */
        release(){
            ended = true;
            runs.release();
        },
        /** Whether it ended, after which no region's can be asked. */
        ended: ()=>ended,
        bytes: runs.bytes,
    };
}
