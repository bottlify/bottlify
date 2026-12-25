/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * first-batch - regions formed for the first time on a translator, their callees with them
 * (`first-form.js`), and made the jobs of a batch it then emits as any other (`relinkBatch`).
 *
 * What it asks of the runtime it reads in the run's memory with nothing locked, as the program
 * runs and the engine's thread publishes: the code's bytes and its pages' flags, the marks of
 * code that ran, the pages of the threads' stacks, and what the running regions hold
 * (`held-reader.js`). Any of them may change as it reads: the engine takes a region only of
 * the bytes there when the answer comes, and the rest chooses how much one region holds.
 */

import { formRegion, formShared, basesBy, instructionCount, releaseBlocks } from '../region.js';
import { hashText, highOf, lowOf } from '../region-hash.js';
import { knownBy, noteStops } from './by-function.js';
import { createClaims } from './claims.js';
import { withCodeMap } from './code-maps.js';
import { NO_FACTS } from './region-facts.js';
import { KeySet } from './key-set.js';
import { atWorkspaceEnd } from '../emit/workspace.js';
import { KeptList, ListsByLength } from '../kept-list.js';
import { keyOf, ANY_TOP } from './entries.js';
import { formAgain, formFirst } from './first-form.js';
import { createHeldReader } from './held-reader.js';
import { createLiveBytes } from './live-bytes.js';
import { pageFlagsAt } from './layout.js';
import { inRuns } from './page-runs.js';
import { GUEST_PAGE, PageFlag } from './pages.js';
import { SUMMARY_PARTS, eachCall, summaryOf, usesX87 } from './summary.js';
import { BLOCKS, WIDTHS } from './region-words.js';

/** A page code is never formed on. */
const SHUT = PageFlag.VOLATILE | PageFlag.INACCESSIBLE | PageFlag.NO_EXECUTE;
const LOW_PAGES = 2 ** 32 / GUEST_PAGE;

/**
 * Where the program's marks lie, each null where none are kept: `seen` a byte per four of code,
 * wrapping, not zero where the interpreters jumped there; `stacks` the threads' stacks' pages, a
 * bit each or as runs (`page-runs.js`); `claimed` the entries formed and not published
 * (`claims.js`), with this batch's ticket and those of the batches out before it.
 * @typedef {{ buffer: ArrayBufferLike, seen: { at: number, mask: number } | null,
 *     stacks: { at: number } | { runs: readonly number[] } | null,
 *     claimed: { buffer: ArrayBufferLike, at: number, length: number, ticket: number,
 *         before: number[] } | null }} Marks
 */
/**
 * What of the runtime a translator forms by: `held` null where code may be translated more than
 * once; `stubs` the pages on which only what is entered there forms; `fresh` how a callee added
 * here is compiled; `most` the regions a batch may hold; `images` those a map may be kept of,
 * `stopBytes` the setting (`functionStopBytes`).
 * @typedef {Marks & { held: import('./held-reader.js').HeldTables | null, stubs: number[],
 *     fresh: CompiledAs, most: number, images?: KnownImage[], stopBytes?: number,
 *     switchOnce?: boolean }} Around
 */
/** @typedef {{ from: number, end: number, changed: Int32Array,
 *     place?: import('./code-maps.js').BodiesPlace }} KnownImage */
/**
 * How a region is compiled; its x87 parts are for a region that has some.
 * @typedef {Pick<import('./emit-built.js').RelinkJob, 'checked' | 'precision' | 'floats'
 *     | 'frameFallback' | 'ownWindows'>} CompiledAs
 */
/**
 * An address to form a region at. `registers`: the program's own, by number, null past 4 GiB;
 * `again`: of a region that runs, what it is formed again for, `copies` as it has them.
 * @typedef {CompiledAs & { entry: number, entryTop: number, seam?: number,
 *     registers?: (number | null)[], again?: import('./first-form.js').Again,
 *     copies?: boolean }} FirstJob
 */
/** By call, the callees a region formed again could not take, with why (`formAgain`).
 * @typedef {[number, number[], string][]} Missed */
/**
 * What came of one: the region's summary, or why there is none: `covered` by another of this
 * batch or one before it, `nothing` to translate there, `unformed` with no callee it was for.
 * @typedef {import('../region-hash.js').Hashed & { entry: number, entryTop: number,
 *     x87: boolean, missed?: Missed, summary: import('./summary.js').RegionSummary,
 *     stops?: number[], bases?: [number, number][], refused: [string, number][] }
 *     | { entry: number, entryTop: number, missed?: Missed,
 *         none: 'covered' | 'nothing' | 'unformed' }} First
 */
/** What the engine's thread is told of a batch: each region, and how many stops they were given
 * at code that never ran, and at code others hold.
 * @typedef {{ firsts: First[], stops: { unrun: number, held: number,
 *     byMap: { stops: number, stopped: number } } }} Formed */

/** @param {CompiledAs} as @param {boolean} x87 @returns {CompiledAs} */
export const compiledAs = ({ checked, precision, floats, frameFallback, ownWindows }, x87)=>({
    checked: x87 && checked === true, frameFallback, ownWindows,
    ...x87 ? { precision, floats } : {} });

/** The keys a region formed has entries at.
 * @param {{ summary: import('./summary.js').RegionSummary, entryTop: number, x87: boolean }}
 *     first @param {(key: number) => void} each */
export function eachKey({ summary, entryTop, x87 }, each){
    const top = x87 ? entryTop : ANY_TOP;
    for (let i = 0; i < summary[BLOCKS]; i++)
    {
        each(keyOf(summary[SUMMARY_PARTS + WIDTHS[BLOCKS] * i], top));
    }
}

/**
 * The regions of `jobs` and the callees they bring, in order; of those formed, the jobs that
 * emit them (`from`: which of `firsts` each is) and the pages read. All the next batch's too.
 * @param {{ jobs: FirstJob[], ram: import('./emit-built.js').RelinkPages,
 *     form: Parameters<typeof formRegion>[2], around: Around,
 *     maps?: import('@bottlify/cellar').Reader | null }} request  `maps`: reads the images'
 * @param {(index: number) => void} [progress]
 * @returns {Formed & { jobs: import('./emit-built.js').RelinkJob[], from: number[],
 *     pages: number[], over: import('./emit-built.js').FormedOver }}
 */
export function formBatch(request, progress = undefined){
    const { claimed } = request.around;
    const claims = claimed === null ? null
        : createClaims(new Int32Array(claimed.buffer, claimed.at, claimed.length));
    try
    {
        BATCH.begin(request, claims);
        return BATCH.form(progress);
    }
    finally
    {
        BATCH.end();
        claims?.formed(/** @type {NonNullable<typeof claimed>} */ (claimed).ticket);
    }
}

/**
 * What the regions of a batch will have entries at, what it was asked for, the pages it read and
 * those of stubs, and the runs of bytes it observed: a thread forms one batch at a time, and each
 * takes the last one's room.
 */
const COVERED = new KeySet(), ASKED = new KeySet(), PAGES = new KeySet(),
    STUBS = new KeySet();
/** @type {Int16Array[]} */
const RUNS = [];
/** @type {[string, number][]} */
const NO_REFUSED = [];

/** What is told of a region made and the job it is emitted by, in one: a batch's are the next
 * one's too, as a translator writes the first out and emits by the second before it.
 * @typedef {Extract<First, { hash: string }> & import('./emit-built.js').RelinkJob
 *     & { formable: number[], pages: ListsByLength<number>, hashHigh: number,
 *         hashLow: number }} Made */
/** @returns {Made} */
const newRecord = ()=>({ entry: 0, entryTop: 0, hashHigh: 0, hashLow: 0,
    get hash(){ return hashText(this.hashHigh, this.hashLow); }, x87: false, summary: NO_SUMMARY,
    refused: NO_REFUSED, copies: false, checked: false, formable: [],
    pages: new ListsByLength(), frameFallback: undefined,
    ownWindows: undefined, precision: undefined, floats: undefined, stops: undefined,
    bases: undefined, missed: undefined, targets: undefined });
const NO_SUMMARY = new Uint32Array(0);
/** @type {Made[]} */
const RECORDS = [];

const NO_BYTES = new Uint8Array(0);

/** @template T A list of records written again for each batch, made as they are first needed. */
class Records {
    /** @type {T[]} */
    made = [];
    count = 0;

    /** @param {() => T} make */
    constructor(make){
        this.make = make;
    }

    next(){
        const at = this.count++;
        return this.made[at] ??= this.make();
    }
}

/** What of a batch had no region, and the callees added to it. */
const WITHOUT = new Records(()=>({ entry: 0, entryTop: 0,
    none: /** @type {'covered' | 'nothing' | 'unformed'} */ ('covered'),
    missed: /** @type {Missed | undefined} */ (undefined) }));
const CALLEES = new Records(()=>/** @type {FirstJob} */ ({ entry: 0, entryTop: 0,
    checked: undefined, precision: undefined, floats: undefined, frameFallback: undefined,
    ownWindows: undefined, registers: undefined, seam: undefined, again: undefined,
    copies: undefined }));

/** @param {number} entry @param {number} entryTop
 * @param {'covered' | 'nothing' | 'unformed'} none @param {Missed} [missed] */
function without(entry, entryTop, none, missed = undefined){
    const one = WITHOUT.next();
    one.entry = entry;
    one.entryTop = entryTop;
    one.none = none;
    one.missed = missed;
    return one;
}

/** A batch's list as an array of its length, the next batch's of that length.
 * @template T @param {KeptList<T>} list @param {ListsByLength<T>} lists */
function arrayOf(list, lists){
    lists.clear();
    const array = lists.of(list.length);
    for (let i = 0; i < array.length; i++)
    {
        array[i] = list.items[i];
    }
    return array;
}

/** @param {KnownImage[]} images @param {number} address */
const imageAt = (images, address)=>images.find(({ from, end })=>address >= from && address < end);

/** Whether there is an instruction where a region is entered.
 * @param {import('../region.js').Region} region */
function startsWithCode({ entry, blocks }){
    for (let i = 0; i < blocks.length; i++)
    {
        if (blocks[i].start === entry)
        {
            return instructionCount(blocks[i]) > 0;
        }
    }
    return false;
}

/** @typedef {Parameters<typeof formBatch>[0]} Request */
/** @typedef {NonNullable<Parameters<typeof formRegion>[2]>} FormOptions */
/** @typedef {ReturnType<typeof createClaims>} Claims */

/**
 * The batch a thread forms now: one at a time, so what forming asks (`open`, `translatable`) is
 * made once a thread, not as closures of every batch, which JavaScriptCore compiles anew too.
 * Between batches it holds nothing of the run's memory (`end`).
 */
class Batch {
    /** @type {Request | null} */
    request = null;
    /** @type {Claims | null} */
    claims = null;
    ticket = 0;
    /** The run's memory, and where the flags of the code's pages begin in it.
     * @type {Uint8Array} */
    bytes = NO_BYTES;
    flags = 0;
    /** The marks of code that ran, null where none are kept (`Marks`). @type {Uint8Array | null} */
    marks = null;
    marksMask = 0;
    /** The stacks' pages, as runs or as bits (`Marks`). @type {readonly number[] | null} */
    runs = null;
    /** @type {Int32Array | null} */
    words = null;
    /** @type {import('./first-form.js').Running | null} */
    running = null;
    /** The jobs asked for, and the callees they bring. @type {KeptList<FirstJob>} */
    all = new KeptList();
    /** What came of each. @type {KeptList<First>} */
    firsts = new KeptList();
    /** The jobs a batch emits those formed by, and which of `firsts` each is.
     * @type {KeptList<import('./emit-built.js').RelinkJob>} */
    made = new KeptList();
    /** @type {KeptList<number>} */
    from = new KeptList();
    /** @type {KeptList<number>} */
    pages = new KeptList();
    /** The arrays its answer gives them as. */
    lists = { firsts: /** @type {ListsByLength<First>} */ (new ListsByLength()),
        made: /** @type {ListsByLength<import('./emit-built.js').RelinkJob>} */ (
            new ListsByLength()),
        from: /** @type {ListsByLength<number>} */ (new ListsByLength()),
        pages: /** @type {ListsByLength<number>} */ (new ListsByLength()) };
    stops = { unrun: 0, held: 0, byMap: { stops: 0, stopped: 0 } };
    shared = formShared();
    live = createLiveBytes(RUNS);
    /** The entries formed with no part in what the others share. @type {Set<number>} */
    alone = new Set();
    /** What is formed by, of the last batch's `form` while that is this one's too.
     * @type {FormOptions} */
    options = {};
    /** @type {FormOptions | undefined} */
    given = undefined;
    /** @type {ReturnType<typeof formBatch>} */
    answer = { firsts: [], jobs: [], from: [], pages: [], stops: this.stops,
        over: { live: this.live, shared: this.shared, alone: this.alone } };
    // The place being formed.
    /** @type {FirstJob | null} */
    job = null;
    entry = 0;
    onStubs = false;

    /** @param {Request} request @param {Claims | null} claims */
    begin(request, claims){
        const { jobs, ram, form, around } = request;
        const { held, seen, stacks, switchOnce } = around;
        this.request = request;
        this.claims = claims;
        this.ticket = around.claimed?.ticket ?? 0;
        this.bytes = this.live.attach(ram, null);
        this.flags = pageFlagsAt(ram) + ram.codeBase / GUEST_PAGE;
        this.marks = seen === null ? null
            : new Uint8Array(around.buffer, seen.at, seen.mask + 1);
        this.marksMask = seen?.mask ?? 0;
        this.runs = stacks !== null && 'runs' in stacks ? stacks.runs : null;
        this.words = stacks !== null && 'at' in stacks
            ? new Int32Array(around.buffer, stacks.at, LOW_PAGES / 32) : null;
        this.running = held === null ? null : { ...createHeldReader(held), switchOnce };
        this.shared.clear();
        if (this.given !== form)
        {
            this.given = form;
            this.options = { ...form, records: false, once: true,
                translatable: this.translatable };
        }
        this.surroundings.seen = this.marks === null ? null : this.ran;
        this.surroundings.running = this.running;
        for (let i = 0; i < jobs.length; i++)
        {
            this.all.push(jobs[i]);
        }
        this.stops.unrun = this.stops.held = 0;
        this.stops.byMap.stops = this.stops.byMap.stopped = 0;
        WITHOUT.count = CALLEES.count = 0;
        this.alone.size > 0 && this.alone.clear();
        COVERED.clear();
        ASKED.clear();
        PAGES.clear();
        STUBS.clear();
        for (let i = 0; i < around.stubs.length; i++)
        {
            STUBS.add(around.stubs[i]);
        }
        for (let i = 0; i < jobs.length; i++)
        {
            ASKED.add(keyOf(jobs[i].entry, jobs[i].entryTop));
        }
    }

    /** Lets go of the batch: a memory it read would live for as long as the thread is idle. */
    end(){
        this.request = this.claims = this.marks = this.words = this.runs = null;
        this.running = this.job = this.surroundings.running = this.surroundings.known = null;
        this.bytes = NO_BYTES;
        const { options } = this;
        options.shared = options.callTargets = options.stops = options.ran = options.baseOf
            = undefined;
        this.all.clear();
        this.firsts.clear();
        this.made.clear();
        this.from.clear();
        this.pages.clear();
    }

    /** Whether the program jumped there, asked where marks are kept. @param {number} address */
    ran = address=>/** @type {Uint8Array} */ (this.marks)[address >>> 2 & this.marksMask] > 0;

    /** @param {number} page */
    onStack(page){
        const { runs, words } = this;
        return page < LOW_PAGES && (runs !== null ? inRuns(runs, page)
            : words !== null && (words[page >>> 5] & 1 << (page & 31)) !== 0);
    }

    /** Whether code is formed on the page there at all. @param {number} address */
    open(address){
        return (this.bytes[this.flags + (address >>> 12)] & SHUT) === 0;
    }

    /** Whether code run at the entry being formed may bring in code at `address` (`bringsIn`,
     * variants.js). @param {number} address */
    brings(address){
        return !this.onStack(address >>> 12) || this.onStack(this.entry >>> 12);
    }

    /** @type {NonNullable<FormOptions['translatable']>} */
    translatable = address=>(this.onStubs
        ? address >>> 12 === this.entry >>> 12 && this.open(address)
        : !STUBS.has(address >>> 12) && this.open(address) && this.brings(address));

    /** @param {number} reg */
    registerNow = reg=>this.job?.registers?.[reg] ?? null;

    /** @param {Parameters<typeof import('../region.js').formedWith>[0]} told
     * @param {boolean} [first] */
    formed = (told, first = false)=>{
        const { options } = this;
        const { targets, bases } = told;
        options.shared = this.onStubs ? undefined : this.shared;
        options.callTargets = targets === undefined ? undefined : new Map(targets);
        options.stops = told.stops;
        options.ran = told.ran;
        options.baseOf = bases !== undefined ? basesBy(bases)
            : first && this.job?.registers !== undefined ? this.registerNow : undefined;
        return formRegion(this.live.stable, this.entry, options);
    };

    /** @type {Parameters<typeof formFirst>[0]} */
    surroundings = { form: this.formed, seen: null, running: null, known: null };

    /** The region at the place being formed, with what a map knows of its image.
     * @param {import('./by-function.js').Known | null} functions */
    firstOf = functions=>{
        const { entryTop, seam } = /** @type {FirstJob} */ (this.job);
        this.surroundings.known = functions;
        const first = formFirst(this.surroundings, entryTop, seam);
        noteStops(this.stops.byMap, functions);
        return first;
    };

    /** `firstOf` with the map of the image the place is in, where there is one. */
    firstByMap(){
        const { ram, around, maps = null } = /** @type {Request} */ (this.request);
        const image = maps === null ? undefined
            : imageAt(around.images ?? [], this.entry + ram.codeBase);
        return (maps === null || image?.place === undefined ? null
            : this.firstIn(maps, image, image.place)) ?? this.firstOf(null);
    }

    /** @param {import('@bottlify/cellar').Reader} maps @param {KnownImage} image
     * @param {import('./code-maps.js').BodiesPlace} place */
    firstIn(maps, image, place){
        const { ram, around } = /** @type {Request} */ (this.request);
        return withCodeMap(maps, place, map=>this.firstOf(knownBy(map, image.from, image.changed,
            ram.codeBase, around.stopBytes ?? 0)));
    }

    /** @param {number} key */
    taken(key){
        return COVERED.has(key) || this.claims !== null && this.claims.taken(key, this.ticket);
    }

    /** @param {number} callee */
    askedOrHeld(callee){
        const { running } = this;
        for (let top = 0; top < 8; top++)
        {
            if (ASKED.has(keyOf(callee, top))
                || running !== null && running.holderAt(callee, top) !== NO_FACTS)
            {
                return true;
            }
        }
        return false;
    }

    /** @param {number} callee @param {number} top */
    addCallee = (callee, top)=>{
        const { around: { fresh, most } } = /** @type {Request} */ (this.request);
        // At one top alone, as the engine's thread batches it (`formOn`).
        if (this.all.length < most && (this.marks === null || this.ran(callee))
            && !this.askedOrHeld(callee) && this.open(callee) && this.brings(callee))
        {
            ASKED.add(keyOf(callee, top));
            const job = CALLEES.next();
            job.entry = callee;
            job.entryTop = top;
            job.checked = fresh.checked;
            job.precision = fresh.precision;
            job.floats = fresh.floats;
            job.frameFallback = fresh.frameFallback;
            job.ownWindows = fresh.ownWindows;
            this.all.push(job);
        }
    };

    /**
     * A region the batch makes: what is told of it, the job it is emitted by and its pages.
     * @param {number} index  its job's @param {import('../region.js').Region} region
     * @param {import('./summary.js').RegionSummary} summary
     * @param {Missed} [missed]
     */
    keep(index, region, summary, missed = undefined){
        const job = this.all.items[index];
        const { entry, entryTop } = job;
        const x87 = usesX87(region);
        const { stops: given, bases, refused } = region;
        const reads = /** @type {import('../page-set.js').PageSet} */ (region.reads);
        const formable = /** @type {import('../page-set.js').PageSet} */ (region.formable);
        for (let i = 0; i < reads.size; i++)
        {
            PAGES.add(reads.at(i)) && this.pages.push(reads.at(i));
        }
        const one = RECORDS[this.made.length] ??= newRecord();
        one.entry = entry;
        one.entryTop = entryTop;
        one.hashHigh = highOf(region);
        one.hashLow = lowOf(region);
        one.x87 = x87;
        one.summary = summary;
        one.refused = refused.size === 0 ? NO_REFUSED : [...refused];
        one.copies = job.copies === true;
        one.checked = x87 && job.checked === true;
        one.frameFallback = job.frameFallback;
        one.ownWindows = job.ownWindows;
        one.precision = x87 ? job.precision : undefined;
        one.floats = x87 ? job.floats : undefined;
        one.stops = given;
        one.bases = bases;
        one.missed = missed;
        one.targets = job.again?.targets;
        one.formable = one.pages.of(formable.size);
        for (let i = 0; i < formable.size; i++)
        {
            one.formable[i] = formable.at(i);
        }
        this.firsts.push(one);
        this.from.push(index);
        this.made.push(one);
        releaseBlocks(region);
    }

    /** @param {((index: number) => void) | undefined} progress
     * @returns {ReturnType<typeof formBatch>} */
    form(progress){
        const { all, firsts, claims, ticket, stops, alone } = this;
        for (let index = 0; index < all.length; index++)
        {
            progress?.(index);
            const job = this.job = all.items[index];
            const { entry, entryTop, again } = job;
            this.entry = entry;
            // One formed again runs, and takes the place of itself alone.
            if (again === undefined
                && (this.taken(keyOf(entry, ANY_TOP)) || this.taken(keyOf(entry, entryTop))))
            {
                firsts.push(without(entry, entryTop, 'covered'));
                continue;
            }
            this.onStubs = STUBS.has(entry >>> 12);
            this.onStubs && alone.add(entry);
            if (again !== undefined)
            {
                const { region, missed } = formAgain(this.formed, again);
                if (region === null)
                {
                    firsts.push(without(entry, entryTop, 'unformed', missed));
                    continue;
                }
                this.keep(index, region, summaryOf(region, entryTop), missed);
                continue;
            }
            const { region, unrun, held: stopped } = this.firstByMap();
            stops.unrun += unrun.length;
            stops.held += stopped.length;
            if (!startsWithCode(region))
            {
                firsts.push(without(entry, entryTop, 'nothing'));
                releaseBlocks(region);
                continue;
            }
            const summary = summaryOf(region, entryTop);
            const x87 = usesX87(region);
            eachCall(summary, entryTop, this.addCallee);
            const { entries } = region;
            for (let i = 0; i < entries.length; i++)
            {
                const key = keyOf(entries[i], x87 ? entryTop : ANY_TOP);
                COVERED.add(key);
                claims?.claim(key, ticket);
            }
            this.keep(index, region, summary);
        }
        const before = this.request?.around.claimed?.before ?? NO_TICKETS;
        if (claims !== null && before.length > 0)
        {
            this.giveWay(claims, before);
        }
        const { answer, lists } = this;
        answer.firsts = arrayOf(firsts, lists.firsts);
        answer.jobs = arrayOf(this.made, lists.made);
        answer.from = arrayOf(this.from, lists.from);
        answer.pages = arrayOf(this.pages, lists.pages);
        return answer;
    }

    /** Leaves out the regions whose address a batch before this one has: that one answers for it.
     * @param {Claims} claims @param {number[]} before  the tickets of those batches */
    giveWay(claims, before){
        const { all, made, from, firsts, ticket } = this;
        claims.await(before);
        let left = 0;
        for (let i = 0; i < made.length; i++)
        {
            const { entry, entryTop } = made.items[i];
            const at = from.items[i];
            const first = firsts.items[at];
            if ('none' in first || all.items[at].again !== undefined
                || !claims.taken(keyOf(entry, ANY_TOP), ticket)
                && !claims.taken(keyOf(entry, entryTop), ticket))
            {
                made.items[left] = made.items[i];
                from.items[left++] = at;
                continue;
            }
            eachKey(first, key=>claims.release(key, ticket));
            firsts.items[at] = without(entry, entryTop, 'covered');
        }
        made.length = from.length = left;
    }
}

/** @type {number[]} */
const NO_TICKETS = [];
const BATCH = new Batch();
atWorkspaceEnd(()=>BATCH.live.release());
