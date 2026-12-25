/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * summary - what the runtime needs of a formed region to publish its stored
 * translation, kept in the region's record so a later run takes the
 * translation without forming the region.
 *
 * A stored translation is taken when the bytes its code was made of are as
 * they were: the region's hash says so, and the hash is taken over spans of
 * bytes a record can name (`hashPlan`). Forming the region again to learn
 * those spans decoded every instruction of it and tested every callee for a
 * leaf, half a millisecond a region, for an answer the record already had:
 * a game's warm start formed thousands of regions it then took from the
 * store whole.
 *
 * It is one list of words, written once straight from the region's blocks: it goes into the
 * record as it is, publication copies its first parts into the region's facts
 * (`region-words.js`), and a later run reads it where it needs it, with nothing to parse.
 *
 * What stands for the region then (`regionOfSummary`) answers what
 * publishing asks - its pages, its blocks' spans, the bytes it read, the
 * calls it makes, which of its entries do nothing - from the summary, and
 * forms the region the first time anything asks for an instruction of it
 * (`blocks`).
 */

import { hasX87, HEADER, OUTSIDE, X87, STACK, SOURCES, PAST, CALLS, EMPTIES, CRT, FLAGS, BYTES,
    hashOfSources, placeOf } from './summary-words.js';
import { MARK_STACK, MARK_X87, anyMarked, emptyCode, helpersOf, instructionCount, keptRecords,
    onlyRecordOf, readOf, slotsOf } from '../region.js';
import { trackRegion } from '../emit/x87-track.js';
import { PageSet } from '../page-set.js';
import { BLOCKS, FORMABLE, HELPERS, NAMED, OWN, PAGES, PAGE_BITS, READ, TABLES, WIDTHS, pagesBy,
    partAt, tableAt, wordsHashTo } from './region-words.js';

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

/** Whether a region holds x87 code: what makes it a variant of its entry's top.
 * @param {SummedRegion} region @returns {boolean} */
export const usesX87 = region=>{
    const summary = region.summary ?? region.made;
    return summary === undefined ? region.blocks.some(block=>anyMarked(block, MARK_X87))
        : hasX87(summary);
};

/** How many starts a region has. @param {SummedRegion} region @returns {number} */
export const startsOf = region=>(region.summary === undefined ? region.entries.length
    : region.summary[BLOCKS]);

/** One of them, by its number, where it lies: no list is made of a stored or translated region.
 * @param {SummedRegion} region @param {number} i @returns {number} */
export const startAt = (region, i)=>(region.summary === undefined ? region.entries[i]
    : region.summary[HEADER + WIDTHS[BLOCKS] * i]);

/**
 * The tracker over a region entered at `entryTop` (`trackRegion`), for the runtime's
 * questions, which read it and change nothing: a region's stops are asked as it is formed
 * (`stopsOf`) and its calls right after (`summaryOf`), the same tracking. The last one is
 * kept, no more.
 * @param {import('../region.js').Region} region @param {number} entryTop
 * @returns {ReturnType<typeof trackRegion>}
 */
export function trackedAt(region, entryTop){
    if (region !== tracked.region || region.forming !== tracked.forming
        || entryTop !== tracked.entryTop)
    {
        tracked.result = trackRegion(region, entryTop);
        tracked.region = region;
        tracked.forming = region.forming;
        tracked.entryTop = entryTop;
    }
    return /** @type {ReturnType<typeof trackRegion>} */ (tracked.result);
}

/** @type {{ region: import('../region.js').Region | null, forming?: number, entryTop: number,
 *     result: ReturnType<typeof trackRegion> | null }} */
const tracked = { region: null, forming: undefined, entryTop: -1, result: null };

/** Where a summary is written before it is cut to its length. */
let page = new Uint32Array(1 << 12);
let next = 0;

/** @param {number} word */
function put(word){
    if (next === page.length)
    {
        const longer = new Uint32Array(2 * next);
        longer.set(page);
        page = longer;
    }
    page[next++] = word;
}

/** Writes a span, and answers whether words can name it.
 * @param {number} start @param {number} end */
function putSpan(start, end){
    put(start);
    put(end);
    return start >= 0 && start < 2 ** 32 && end >= start && end <= 2 ** 32;
}

/** The block of `blocks`, in address order, that starts at `start`.
 * @param {import('../region.js').Block[]} blocks @param {number} start */
function blockFrom(blocks, start){
    let low = 0, high = blocks.length - 1;
    while (low <= high)
    {
        const middle = low + high >> 1;
        if (blocks[middle].start === start)
        {
            return blocks[middle];
        }
        if (blocks[middle].start < start)
        {
            low = middle + 1;
        }
        else
        {
            high = middle - 1;
        }
    }
    return undefined;
}

/**
 * A formed region's summary, entered at a top.
 *
 * Asked as the region is formed, again for its record and again as it is published: made
 * once, or once more where runtimes sharing the region enter it at tops of their own.
 *
 * @param {SummedRegion} region @param {number} entryTop @returns {RegionSummary}
 */
export function summaryOf(region, entryTop){
    if (region.summary !== undefined)
    {
        return region.summary;
    }
    if (region.made === undefined || region.madeTop !== entryTop)
    {
        region.made = summarise(region, entryTop);
        region.madeTop = entryTop;
    }
    return region.made;
}

/** @type {never[]} */
const NONE = [];
const NO_SPANS = { words: new Int32Array(0), count: 0 };

/** How many of a part's things were written since `from`.
 * @param {number} part @param {number} from @param {number} width */
function counted(part, from, width){
    page[part] = (next - from) / width;
}

/** @typedef {import('../region.js').Region['pages']} Pages */

/**
 * The pages of a set, each with the sets it is in, those of the sets before it left out: the
 * formable (`before` 0), those read (1), the region's own (2). With no iterator, an object a
 * step, for a region formed here.
 * @param {Pages} of @param {number} before @param {Pages} own @param {Pages} reads
 * @param {Pages} formable
 */
function putPages(of, before, own, reads, formable){
    if (!(of instanceof PageSet))
    {
        for (const at of of)
        {
            putPage(at, before, own, reads, formable);
        }
        return;
    }
    for (let i = 0; i < of.size; i++)
    {
        putPage(of.at(i), before, own, reads, formable);
    }
}

/** @param {number} at @param {number} before @param {Pages} own @param {Pages} reads
 * @param {Pages} formable */
function putPage(at, before, own, reads, formable){
    if (before > 0 && formable.has(at) || before > 1 && reads.has(at))
    {
        return;
    }
    put(at << PAGE_BITS | (before === 0 ? FORMABLE : 0) | (own.has(at) ? OWN : 0)
        | (reads.has(at) ? READ : 0));
}

/** @param {import('../region.js').Region} region @param {number} entryTop */
function summarise(region, entryTop){
    const { blocks, pages: own, tables = NONE, sources = NONE,
        spans = NO_SPANS } = region;
    const { reads = own, formable = own } = region;
    next = 0;
    for (let i = 0; i < HEADER; i++)
    {
        put(0);
    }
    let flags = 0;
    for (let i = 0; i < blocks.length; i++)
    {
        const block = blocks[i];
        flags |= (putSpan(block.start, block.end) ? 0 : OUTSIDE)
            | (!(flags & X87) && anyMarked(block, MARK_X87) ? X87 : 0)
            | (!(flags & STACK) && anyMarked(block, MARK_STACK) ? STACK : 0);
    }
    page[BLOCKS] = blocks.length;
    let from = next;
    // The formable first, in their own order, as a region formed again is told them.
    putPages(formable, 0, own, reads, formable);
    putPages(reads, 1, own, reads, formable);
    putPages(own, 2, own, reads, formable);
    counted(PAGES, from, WIDTHS[PAGES]);
    from = next;
    // As `hashPlan` names them: a prediction's callees, and 0 for a quiet call.
    for (let i = 0; i < blocks.length; i++)
    {
        const { exit } = blocks[i];
        for (let k = 0; exit.predicted && k < exit.targets.length; k++)
        {
            put(exit.targets[k]);
        }
        if (exit.quiet)
        {
            put(0);
        }
    }
    counted(NAMED, from, WIDTHS[NAMED]);
    from = next;
    for (let i = 0; i < tables.length; i++)
    {
        putTable(tables[i].address, tables[i].entries.length * (tables[i].entrySize ?? 4));
    }
    const slots = slotsOf(blocks);
    for (let i = 0; i < slots.length; i++)
    {
        putTable(slots[i][0], slots[i][1]);
    }
    counted(TABLES, from, WIDTHS[TABLES]);
    from = next;
    const helpers = helpersOf(blocks);
    for (let i = 0; i < helpers.length; i++)
    {
        const { address, length } = helpers[i];
        flags |= putSpan(address, address + length) ? 0 : OUTSIDE;
        page[next - 1] = length;
    }
    counted(HELPERS, from, WIDTHS[HELPERS]);
    from = next;
    for (let i = 0; i < sources.length; i++)
    {
        putTable(sources[i].start, sources[i].bytes.length);
    }
    for (let i = 0; i < spans.count; i += 2)
    {
        putTable(spans.words[i] >>> 0, spans.words[i + 1]);
    }
    counted(SOURCES, from, PAST[0]);
    from = next;
    putCalls(region, entryTop, flags & X87 ? trackedAt(region, entryTop) : null);
    counted(CALLS, from, PAST[1]);
    from = next;
    putEmpties(region);
    counted(EMPTIES, from, PAST[2]);
    from = next;
    putCrt(blocks);
    counted(CRT, from, PAST[3]);
    page[FLAGS] = flags;
    page[BYTES] = region.bytes;
    return page.slice(0, next);
}

/** @param {number} address  one below the region's base or past 4 GiB too @param {number} length */
function putTable(address, length){
    put(address);
    put(Math.floor(address / 2 ** 32));
    put(length);
}

/**
 * The direct calls out of a region, each with the x87 top it is made at: the top the tracker
 * has at the call's block where the region holds x87, the entry's otherwise.
 * @param {import('../region.js').Region} region @param {number} entryTop
 * @param {ReturnType<typeof trackedAt> | null} tracking
 */
function putCalls({ blocks }, entryTop, tracking){
    for (let i = 0; i < blocks.length; i++)
    {
        const { kind, targets } = blocks[i].exit;
        // A callee no word names is none this translates.
        if (kind === 'call' && targets[0] === targets[0] >>> 0)
        {
            put(targets[0]);
            put(tracking === null ? 0 : (tracking.ends[i]?.top ?? entryTop) + 1);
        }
    }
}

/** What `emptyCode` says of each block start of a region that does nothing.
 * @param {import('../region.js').Region} region */
function putEmpties(region){
    const { blocks } = region;
    through = region;
    for (let i = 0; i < blocks.length; i++)
    {
        const { start, exit } = blocks[i];
        // What does nothing is a return alone, or a jump alone to one.
        const code = instructionCount(blocks[i]) === 1
            && (exit.kind === 'ret' || exit.kind === 'jump')
            ? emptyCode(lookedBlock, start, lookedRecord) : 0;
        if (code !== 0)
        {
            put(start);
            put(code);
        }
    }
    through = null;
}

/** The region `putEmpties` looks through. @type {import('../region.js').Region | null} */
let through = null;
/** @param {number} at */
const lookedBlock = at=>blockFrom(/** @type {NonNullable<typeof through>} */ (through).blocks, at);
/** Decoded again, where formed without records. @param {import('../region.js').Block} block */
const lookedRecord = block=>onlyRecordOf(/** @type {NonNullable<typeof through>} */ (through), block);

/** The C runtime functions formed into a region, and how often each.
 * @param {import('../region.js').Block[]} blocks */
function putCrt(blocks){
    /** @type {Map<string, number> | null} */
    let named = null;
    for (let i = 0; i < blocks.length; i++)
    {
        const records = keptRecords(blocks[i]);
        for (let k = 0; k < records.length; k++)
        {
            const name = records[k].crt;
            if (name !== undefined)
            {
                named ??= new Map();
                named.set(name, (named.get(name) ?? 0) + 1);
            }
        }
    }
    if (named === null)
    {
        return;
    }
    for (const [name, count] of named)
    {
        put(count);
        put(name.length);
        for (let i = 0; i < name.length; i++)
        {
            put(name.charCodeAt(i));
        }
    }
}

/** None refused: what forming a stored region left out was said as it was formed.
 * @type {Map<string, number>} */
const NONE_REFUSED = new Map();

/**
 * What stands for a stored region: its summary, each list of it made as
 * it is asked for - most hits are published with no question of the pages they may form on -
 * and the region itself formed for the first that asks for an instruction.
 * @implements {SummedRegion}
 */
class StandingRegion {
    /**
     * @param {number} entry @param {string} hash @param {RegionSummary} summary
     * @param {{ start: number, bytes: Uint8Array }[] | undefined} sources  none where
     *     `looked`, the hash of all of them, tells them from others
     * @param {number | undefined} looked @param {Pick<StandsOver, 'read' | 'form'>} from
     */
    constructor(entry, hash, summary, sources, looked, { read, form }){
        this.read = sources === undefined ? read : undefined;
        this.entry = entry;
        this.hash = hash;
        this.summary = summary;
        this.sources = sources;
        this.looked = looked;
        /** @type {number[] | undefined} */
        this.stops = undefined;
        /** @type {[number, number][] | undefined} */
        this.bases = undefined;
        /** The callees its calls were formed with; whether a store's record tells of it.
         * @type {[number, number[]][] | undefined} */
        this.targets = undefined;
        this.stored = false;
        this.formWith = form;
        /** @type {import('../region.js').Region | null} */
        this.formed = null;
        /** @type {number[] | null} */
        this.starts = null;
        /** @type {Set<number> | null} */
        this.own = null;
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
 * What a summary's region is looked at over, one object for all of a runtime's: `read` what the
 * region keeps to be decoded by, `now` for this one look (`readsHere`); `copy` a span's bytes, the
 * caller's own, given where another thread may write them (`copiesCode`): what is kept as read
 * is then what was hashed; `formable` whether the region at an entry may form on an address;
 * `form` the region formed as the record says, for what the summary does not hold.
 * @typedef {{ read: (address: number) => number, now?: (address: number) => number,
 *     copy?: (start: number, end: number) => Uint8Array,
 *     formable: (address: number, entry: number) => boolean,
 *     form: (region: SummedRegion) => import('../region.js').Region }} StandsOver
 */

/**
 * The region a record's summary stands for, as the bytes are now: null when
 * a page it was formed on may no longer hold code here, a page forming read
 * is out of reach, or its bytes hash otherwise than `hash` - it is formed
 * then, as a region with no record is.
 *
 * @param {number} entry @param {string} hash @param {RegionSummary} summary
 * @param {StandsOver} from
 * @returns {SummedRegion | null}
 */
export function regionOfSummary(entry, hash, summary, from){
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
    return new StandingRegion(entry, hash, summary, sources,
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
