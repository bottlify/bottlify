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
import { BLOCKS, FORMABLE, OWN, READ, SHARED, eachPiece, endAt, listOf, one, pagesBy, partAt,
    planOf, spansOf } from './region-words.js';
import { SUMMARY_PARTS } from './summary.js';
import { createWordRuns } from './word-runs.js';

/** The header past the shared parts' places (`region-words.js`), how many of each: LABELS, a
 * block start and its label; CLOSED starts. */
const LABELS = SHARED, CLOSED = SHARED + 1;
const HEADER = SHARED + 2;

/** What `drop` leaves in a record: none. */
export const NO_FACTS = -1;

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
    /** Where its labels begin, the closed starts after them. @param {Uint32Array} words
     * @param {number} at */
    const labelsAt = (words, at)=>partAt(words, at, at + HEADER, SHARED);
    /** @param {number} facts @param {number} bit */
    const pagesOf = (facts, bit)=>{
        const at = facts & PAGE_MASK;
        return pagesBy(wordsAt(facts), at, at + HEADER, bit);
    };

    return {
        /** A region published: its summary's shared parts copied, and what translating it made.
         * @param {import('./summary.js').RegionSummary} summary @param {[number, number][]} labels
         * @param {number[]} closed @returns {number} where they lie */
        put(summary, labels, closed){
            const shared = partAt(summary, 0, 0, SHARED);
            const facts = runs.take(HEADER + shared + 2 * labels.length + closed.length);
            const words = pages[facts >>> PAGE_SHIFT];
            let at = facts & PAGE_MASK;
            for (let part = 0; part < SHARED; part++)
            {
                words[at++] = summary[part];
            }
            words[at++] = labels.length;
            words[at++] = closed.length;
            for (let i = SUMMARY_PARTS; i < SUMMARY_PARTS + shared; i++)
            {
                words[at++] = summary[i];
            }
            for (let i = 0; i < labels.length; i++)
            {
                words[at++] = labels[i][0];
                words[at++] = labels[i][1];
            }
            for (let i = 0; i < closed.length; i++)
            {
                words[at++] = closed[i];
            }
            return facts;
        },
        /** Gives a record's facts back. @param {{ facts: number }} record */
        drop(record){
            const words = wordsAt(record.facts);
            const at = record.facts & PAGE_MASK;
            runs.give(record.facts, labelsAt(words, at) + 2 * words[at + LABELS]
                + words[at + CLOSED] - at);
            record.facts = NO_FACTS;
        },
        /** The pages its code and its tables lie on. @param {number} facts */
        pages: facts=>pagesOf(facts, OWN),
        /** Every page forming read. @param {number} facts */
        reads: facts=>pagesOf(facts, READ),
        /** Every page forming was told it may form code on, in its order. @param {number} facts */
        formable: facts=>pagesOf(facts, FORMABLE),
        /** The starts of its blocks with no entry, inside its loops. @param {number} facts */
        closed(facts){
            const words = wordsAt(facts);
            const at = facts & PAGE_MASK;
            return listOf(words, labelsAt(words, at) + 2 * words[at + LABELS],
                words[at + CLOSED], 1, one);
        },
        /** Its blocks as `[start, end)`. @param {number} facts */
        spans(facts){
            const at = facts & PAGE_MASK;
            return spansOf(wordsAt(facts), at, at + HEADER);
        },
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
            const first = labelsAt(words, at);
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
            const at = facts & PAGE_MASK;
            eachPiece(wordsAt(facts), at, at + HEADER, (start, end)=>
                granulesOf(start, end, each));
        },
        /** The hash of the bytes it was formed of, as they are now.
         * @param {number} facts @param {(address: number) => number} read */
        hash(facts, read){
            const at = facts & PAGE_MASK;
            return hashOfPlan(read, planOf(wordsAt(facts), at, at + HEADER));
        },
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
