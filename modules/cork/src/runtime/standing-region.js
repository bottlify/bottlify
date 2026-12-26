/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * standing-region - what stands for a region whose summary is known (`summary.js`), stored or
 * formed on a translator: it answers what publishing asks - its pages, its blocks' spans, the
 * calls it makes - from the summary, and is formed the first time an instruction of it is asked
 * for (`blocks`), where this thread forms.
 */

import { hashOfSources, placeOf, HEADER, SOURCES, PAST, BYTES } from './summary-words.js';
import { BLOCKS, FORMABLE, OWN, PAGES, PAGE_BITS, READ, WIDTHS, pagesBy, partAt, tableAt,
    wordsHashTo } from './region-words.js';

/** What publishing asks of a region (`region-words.js`, the places above).
 * @typedef {Uint32Array} RegionSummary */

/**
 * A region that answers from its summary, and forms itself when asked for its blocks; or one
 * formed, with the summary last made of it (`made`) and the top that was for. `looked`: the hash
 * of all forming it read (`hashOfSources`).
 * @typedef {import('../region.js').Region & { summary?: RegionSummary, made?: RegionSummary,
 *     madeTop?: number, looked?: number, targets?: [number, number[]][],
 *     stored?: boolean }} SummedRegion
 */

/** How many starts a region has. @param {SummedRegion} region @returns {number} */
export const startsOf = region=>(region.summary === undefined ? region.entries.length
    : region.summary[BLOCKS]);

/** One of them, by its number, where it lies: no list is made of a stored or translated region.
 * @param {SummedRegion} region @param {number} i @returns {number} */
export const startAt = (region, i)=>(region.summary === undefined ? region.entries[i]
    : region.summary[HEADER + WIDTHS[BLOCKS] * i]);

/**
 * The bytes a region read (`sources`), as `read` answers: zeros past them.
 * @param {{ start: number, bytes: Uint8Array }[]} sources
 * @param {(address: number) => number} [past]
 */
export function readOf(sources, past = undefined){
    let [last] = sources;
    return (/** @type {number} */ address)=>{
        if (last === undefined || address < last.start || address >= last.start + last.bytes.length)
        {
            // A loop, not `find`: a callback each was an object a span crossed.
            let k = 0;
            while (k < sources.length && !(address >= sources[k].start
                && address < sources[k].start + sources[k].bytes.length))
            {
                k++;
            }
            if (k === sources.length)
            {
                return past === undefined ? 0 : past(address);
            }
            last = sources[k];
        }
        return last.bytes[address - last.start];
    };
}

/** None refused: what forming a stored region left out was said as it was formed.
 * @type {Map<string, number>} */
const NONE_REFUSED = new Map();

/** Of one given back. @type {RegionSummary} */
const NO_SUMMARY = new Uint32Array(HEADER);
/** @type {Pick<StandsOver, 'read' | 'form'>} */
const NO_READS = { read: ()=>0, form: ()=>{
    throw new Error('cork: a region that was given back is formed');
} };

/**
 * What stands for a stored region: its summary, each list of it made as
 * it is asked for - most hits are published with no question of the pages they may form on -
 * and the region itself formed for the first that asks for an instruction.
 * @implements {SummedRegion}
 */
class StandingRegion {
    constructor(){
        /** @type {((address: number) => number) | undefined} */
        this.read = undefined;
        this.entry = 0;
        this.hash = '';
        this.summary = NO_SUMMARY;
        /** None where `looked`, the hash of all of them, tells them from others.
         * @type {{ start: number, bytes: Uint8Array }[] | undefined} */
        this.sources = undefined;
        /** @type {number | undefined} */
        this.looked = undefined;
        /** @type {number[] | undefined} */
        this.stops = undefined;
        /** @type {[number, number][] | undefined} */
        this.bases = undefined;
        /** The callees its calls were formed with; whether a store's record tells of it.
         * @type {[number, number[]][] | undefined} */
        this.targets = undefined;
        this.stored = false;
        this.formWith = NO_READS.form;
        /** @type {import('../region.js').Region | null} */
        this.formed = null;
        /** @type {number[] | null} */
        this.starts = null;
        /** @type {Set<number> | null} */
        this.own = null;
    }

    /** Is this region from here on.
     * @param {number} entry @param {string} hash @param {RegionSummary} summary
     * @param {{ start: number, bytes: Uint8Array }[] | undefined} sources
     * @param {number | undefined} looked @param {Pick<StandsOver, 'read' | 'form'>} from */
    stand(entry, hash, summary, sources, looked, { read, form }){
        this.read = sources === undefined ? read : undefined;
        this.entry = entry;
        this.hash = hash;
        this.summary = summary;
        this.sources = sources;
        this.looked = looked;
        this.stops = this.bases = this.targets = undefined;
        this.stored = false;
        this.formWith = form;
        this.formed = this.starts = this.own = null;
        return this;
    }

    /** Holds nothing till it is written over. */
    clear(){
        this.stand(0, '', NO_SUMMARY, undefined, undefined, NO_READS);
    }

    get bytes(){
        return this.summary[BYTES];
    }

    get refused(){
        return NONE_REFUSED;
    }

    /** Asked for what it covers, twice where its batch waits. */
    get entries(){
        if (this.starts === null)
        {
            this.starts = new Array(this.summary[BLOCKS]);
            for (let i = 0; i < this.starts.length; i++)
            {
                this.starts[i] = this.summary[HEADER + WIDTHS[BLOCKS] * i];
            }
        }
        return this.starts;
    }

    /** Asked at every step of its publication. */
    get pages(){
        return this.own ??= new Set(pagesBy(this.summary, 0, HEADER, OWN));
    }

    get reads(){
        return new Set(pagesBy(this.summary, 0, HEADER, READ));
    }

    get formable(){
        return new Set(pagesBy(this.summary, 0, HEADER, FORMABLE));
    }

    /** @returns {import('../region.js').Region} */
    whole(){
        return this.formed ??= this.formWith(/** @type {any} */ (this));
    }

    get blocks(){
        return this.whole().blocks;
    }

    get tables(){
        return this.whole().tables;
    }

    /** With `blocks`, whose records are decoded in it. */
    get mode(){
        return this.whole().mode;
    }
}

/**
 * What a summary's region is looked at over: `read` what it keeps to be decoded by, `now` for this
 * look; `copy` a span's bytes, given where another thread may write them, so that what is kept is
 * what was hashed; `formable` whether one entered there may form on an address; `form` the region
 * formed as its record says.
 * @typedef {{ read: (address: number) => number, now?: (address: number) => number,
 *     copy?: (start: number, end: number) => Uint8Array,
 *     formable: (address: number, entry: number) => boolean,
 *     form: (region: SummedRegion) => import('../region.js').Region }} StandsOver */

/**
 * The region a record's summary stands for, as the bytes are now: null when
 * a page it was formed on may no longer hold code here, a page forming read
 * is out of reach, or its bytes hash otherwise than `hash` - it is formed
 * then, as a region with no record is.
 *
 * @param {number} entry @param {string} hash @param {RegionSummary} summary
 * @param {StandsOver} from
 * @param {StandingRegion} [into]  one nothing names any more, written over
 * @returns {SummedRegion | null}
 */
export function regionOfSummary(entry, hash, summary, from, into = undefined){
    const { read, now = read, copy } = from;
    const pages = partAt(summary, 0, HEADER, PAGES);
    for (let i = pages; i < pages + summary[PAGES]; i++)
    {
        if ((summary[i] & FORMABLE) !== 0
            && !from.formable((summary[i] >>> PAGE_BITS) * 4096, entry))
        {
            return null;
        }
    }
    const sources = copy === undefined ? undefined : sourcesOf(summary, copy);
    const looks = sources === undefined ? now : readOf(sources, read);
    if (!wordsHashTo(looks, summary, 0, HEADER, hash))
    {
        return null;
    }
    return (into ?? new StandingRegion()).stand(entry, hash, summary, sources,
        sources === undefined ? hashOfSources(now, summary) : undefined, from);
}

/**
 * What forming read of the guest, as it is now: kept of a region whose page is written, for the
 * next store there to be judged by.
 *
 * @param {RegionSummary} summary
 * @param {(start: number, end: number) => Uint8Array} bytesOf  a span's bytes, the caller's own
 * @returns {{ start: number, bytes: Uint8Array }[]}
 */
export function sourcesOf(summary, bytesOf){
    const from = placeOf(summary, SOURCES);
    return Array.from({ length: summary[SOURCES] }, (_, i)=>{
        const [start, length] = tableAt(summary, from + PAST[0] * i);
        return { start, bytes: bytesOf(start, start + length) };
    });
}
