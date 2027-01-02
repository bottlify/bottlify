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

import { Tables } from './layout.js';
import { PAGE_MASK, PAGE_SHIFT } from './paged-words.js';
import { CLOSED as RECORD_CLOSED, LABELS as RECORD_LABELS, countOf, placeOf }
    from './record-words.js';
import { BLOCKS, FORMABLE, OWN, READ, SHARED, eachPiece, endAt, hashOfWords, holdsIn, listOf, one,
    pagesBy, partAt, spansOf } from './region-words.js';
import { SUMMARY_PARTS } from './summary-words.js';
import { createWordRuns } from './word-runs.js';

/** The header past the shared parts' places (`region-words.js`), how many of each: LABELS, a
 * block start and its label; CLOSED starts. */
const LABELS = SHARED, CLOSED = SHARED + 1;
export const HEADER = SHARED + 2;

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

function untold(){}
/** Who is told of the granules now: `granulesOf` of each piece with no function made for it.
 * @type {(page: number, from: number, to: number) => void} */
let granule = untold;
/** @param {number} start @param {number} end */
const pieceGranules = (start, end)=>granulesOf(start, end, granule);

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
         * @param {import('./summary.js').RegionSummary} summary
         * @param {Uint32Array} built  the words of its translation (`record-words.js`)
         * @param {number} from  where they begin @returns {number} where the facts lie */
        put(summary, built, from){
            const shared = partAt(summary, 0, 0, SHARED);
            const labels = countOf(built, from, RECORD_LABELS);
            const closed = countOf(built, from, RECORD_CLOSED);
            const facts = runs.take(HEADER + shared + 2 * labels + closed);
            const words = pages[facts >>> PAGE_SHIFT];
            let at = facts & PAGE_MASK;
            for (let part = 0; part < SHARED; part++)
            {
                words[at++] = summary[part];
            }
            words[at++] = labels;
            words[at++] = closed;
            for (let i = SUMMARY_PARTS; i < SUMMARY_PARTS + shared; i++)
            {
                words[at++] = summary[i];
            }
            const first = placeOf(built, from, RECORD_LABELS);
            for (let i = 0; i < 2 * labels; i++)
            {
                words[at++] = built[first + i];
            }
            const start = placeOf(built, from, RECORD_CLOSED);
            for (let i = 0; i < closed; i++)
            {
                words[at++] = built[start + i];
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
        /** Its closed starts and then its blocks, each a start and an end as it is kept (`endAt`),
         * written to `into` from `to` on: where they end. The blocks are the last `2 * blocks`.
         * @param {number} facts @param {Uint32Array} into @param {number} to */
        copyParts(facts, into, to){
            const words = wordsAt(facts);
            const at = facts & PAGE_MASK;
            const closed = labelsAt(words, at) + 2 * words[at + LABELS];
            for (let i = 0; i < words[at + CLOSED]; i++)
            {
                into[to++] = words[closed + i];
            }
            for (let i = 0; i < 2 * words[at + BLOCKS]; i++)
            {
                into[to++] = words[at + HEADER + i];
            }
            return to;
        },
        /** How many of its blocks have no entry. @param {number} facts */
        closedCount: facts=>wordsAt(facts)[(facts & PAGE_MASK) + CLOSED],
        /** The guest bytes in its blocks, those in two of them twice. @param {number} facts */
        guestBytes(facts){
            const words = wordsAt(facts);
            const at = facts & PAGE_MASK;
            let bytes = 0;
            for (let k = at + HEADER, end = k + 2 * words[at + BLOCKS]; k < end; k += 2)
            {
                bytes += endAt(words, k) - words[k];
            }
            return bytes;
        },
        /** @param {number} facts */
        blocks: facts=>wordsAt(facts)[(facts & PAGE_MASK) + BLOCKS],
        /** Whether an address lies in a block of the region.
         * @param {number} facts @param {number} address */
        holds(facts, address){
            const words = wordsAt(facts);
            const at = facts & PAGE_MASK;
            // A small integer for the engine: a word read can be past one, and the search
            // was in doubles.
            return holdsIn(words, at + HEADER, words[at + BLOCKS] | 0, address);
        },
        /** Whether its labels are those of a translation, in their order. @param {number} facts
         * @param {Uint32Array} built @param {number} from  where its words begin */
        labelled(facts, built, from){
            const words = wordsAt(facts);
            const at = facts & PAGE_MASK;
            const first = labelsAt(words, at);
            const count = countOf(built, from, RECORD_LABELS);
            const labels = placeOf(built, from, RECORD_LABELS);
            let same = count === words[at + LABELS];
            for (let i = 0; same && i < 2 * count; i++)
            {
                same = words[first + i] === built[labels + i];
            }
            return same;
        },
        /**
         * The code granules each piece of its code covers, page by page, `[from, to)`: as
         * `markCode` takes them, blocks and helpers alike.
         * @param {number} facts
         * @param {(page: number, from: number, to: number) => void} each
         */
        granules(facts, each){
            const at = facts & PAGE_MASK;
            granule = each;
            eachPiece(wordsAt(facts), at, at + HEADER, pieceGranules);
            // Whoever it was is of a runtime, which may go.
            granule = untold;
        },
        /** The hash of the bytes it was formed of, as they are now.
         * @param {number} facts @param {(address: number) => number} read */
        hash(facts, read){
            const at = facts & PAGE_MASK;
            return hashOfWords(read, wordsAt(facts), at, at + HEADER);
        },
        /** The runtime ends: every region's facts are gone. */
        release(){
            ended = true;
            runs.release();
        },
        /** Whether it ended, after which no region's can be asked. */
        ended: ()=>ended,
        bytes: runs.bytes,
        /** The pages of words the facts lie in (`held-reader.js`). */
        wordPages: pages,
        /** Whether they all lie in the run now (`home` of `paged-words.js`). */
        wordsHome: runs.home,
    };
}
