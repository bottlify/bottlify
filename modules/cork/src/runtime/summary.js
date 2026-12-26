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
 * What stands for the region then is `standing-region.js`'s.
 */

import { hasX87, HEADER, OUTSIDE, X87, STACK, SOURCES, PAST, CALLS, EMPTIES, CRT, FLAGS,
    BYTES } from './summary-words.js';
import { MARK_STACK, MARK_X87, anyMarked, emptyCode, helpersOf, instructionCount, keptRecords,
    onlyRecordOf, slotsOf } from '../region.js';
import { trackRegion } from '../emit/x87-track.js';
import { PageSet } from '../page-set.js';
import { BLOCKS, FORMABLE, HELPERS, NAMED, OWN, PAGES, PAGE_BITS, READ, TABLES,
    WIDTHS } from './region-words.js';

/** @typedef {import('./standing-region.js').RegionSummary} RegionSummary */
/** @typedef {import('./standing-region.js').SummedRegion} SummedRegion */

/** Whether a region holds x87 code: what makes it a variant of its entry's top.
 * @param {SummedRegion} region @returns {boolean} */
export const usesX87 = region=>{
    const summary = region.summary ?? region.made;
    return summary === undefined ? region.blocks.some(block=>anyMarked(block, MARK_X87))
        : hasX87(summary);
};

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
