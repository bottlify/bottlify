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
import { knownBy, noteStops } from './by-function.js';
import { createClaims } from './claims.js';
import { withCodeMap } from './code-maps.js';
import { NO_FACTS } from './region-facts.js';
import { KeySet } from './key-set.js';
import { keyOf, ANY_TOP } from './entries.js';
import { formAgain, formFirst } from './first-form.js';
import { createHeldReader } from './held-reader.js';
import { createLiveBytes } from './live-bytes.js';
import { pageFlagsAt } from './layout.js';
import { inRuns } from './page-runs.js';
import { GUEST_PAGE, PageFlag } from './pages.js';
import { SUMMARY_PARTS, eachCall, hasX87, summaryOf } from './summary.js';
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
 * @typedef {Pick<import('./emit-jobs.js').RelinkJob, 'checked' | 'precision' | 'floats'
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
 * What came of one: the region's summary, or why there is none, `covered` by another of the
 * batch, or of another not published yet, `nothing` to translate there, or `unformed` where
 * no callee it was to be formed again with could be.
 * @typedef {{ entry: number, entryTop: number, hash: string, x87: boolean, missed?: Missed,
 *     summary: import('./summary.js').RegionSummary, stops?: number[],
 *     bases?: [number, number][], refused: [string, number][] }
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
export const eachKey = ({ summary, entryTop, x87 }, each)=>
    eachStart(summary, x87 ? entryTop : ANY_TOP, each);

/** @param {import('./summary.js').RegionSummary} summary @param {number} top
 * @param {(key: number) => void} each */
function eachStart(summary, top, each){
    for (let i = 0; i < summary[BLOCKS]; i++)
    {
        each(keyOf(summary[SUMMARY_PARTS + WIDTHS[BLOCKS] * i], top));
    }
}

/** `maps`: reads the images'; `former`: the forming in Rust, asked first.
 * @typedef {{ maps?: import('@bottlify/cellar').Reader | null,
 *     former?: import('../emit-rust-former.js').RustFormer | null }} Helped */
/**
 * The regions of `jobs` and the callees they bring, in order; and of those formed, the jobs a
 * batch emits them by (`from`: which of `firsts` each is) and the pages it reads.
 * @param {{ jobs: FirstJob[], ram: import('./emit-jobs.js').RelinkPages,
 *     form: Parameters<typeof formRegion>[2], around: Around } & Helped} request
 * @param {(index: number) => void} [progress]
 * @returns {Formed & { jobs: import('./emit-jobs.js').RelinkJob[], from: number[],
 *     pages: number[], over: import('./emit-jobs.js').FormedOver }}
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
 * @typedef {Extract<First, { hash: string }> & import('./emit-jobs.js').RelinkJob
 *     & { formable: number[] }} Made */
/** @returns {Made} */
const newRecord = ()=>({ entry: 0, entryTop: 0, hash: '', x87: false, summary: NO_SUMMARY,
    refused: NO_REFUSED, copies: false, checked: false, formable: [], frameFallback: undefined,
    ownWindows: undefined, precision: undefined, floats: undefined, stops: undefined,
    bases: undefined, missed: undefined, targets: undefined });
const NO_SUMMARY = new Uint32Array(0);
/** @type {Made[]} */
const RECORDS = [];

/** Pages in a row, a `PageSet` or as the Rust has them.
 * @typedef {{ size: number, at(i: number): number }} Pages */
const NO_BYTES = new Uint8Array(0);

/** The stops a batch's regions were given, none yet (`Formed`). */
const noStops = ()=>({ unrun: 0, held: 0, byMap: { stops: 0, stopped: 0 } });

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
    /** The jobs asked for, and the callees they bring. @type {FirstJob[]} */
    all = [];
    /** What came of each. @type {First[]} */
    firsts = [];
    /** The jobs a batch emits those formed by, and which of `firsts` each is.
     * @type {import('./emit-jobs.js').RelinkJob[]} */
    made = [];
    /** @type {number[]} */
    from = [];
    /** @type {number[]} */
    pages = [];
    stops = noStops();
    shared = formShared();
    /** @type {ReturnType<typeof createLiveBytes> | null} */
    live = null;
    /** @type {FormOptions} */
    options = {};
    // The place being formed.
    /** @type {FirstJob | null} */
    job = null;
    entry = 0;
    onStubs = false;
    apart = false;
    /** Of each job made, where the Rust holds its region and the bytes of its code: 0 where it is
     * to form it again, nothing where it did not form it. The last batch's stay
     * till the next. @type {number[]} */
    held = [];
    /** Asked before the JavaScript, null where it does not form as this batch asks.
     * @type {NonNullable<Helped['former']> | null} */
    former = null;

    /** @param {Request} request @param {Claims | null} claims */
    begin(request, claims){
        const { jobs, ram, form, around } = request;
        const { held, seen, stacks, switchOnce } = around;
        this.request = request;
        this.claims = claims;
        // A map of functions says more of where to stop: that is the JavaScript's.
        this.former = (around.images?.length ?? 0) === 0
            && request.former?.beginFirst(ram, form, around) ? request.former : null;
        this.ticket = around.claimed?.ticket ?? 0;
        this.live = createLiveBytes(ram, null, RUNS);
        this.bytes = new Uint8Array(ram.buffer);
        this.flags = pageFlagsAt(ram) + ram.codeBase / GUEST_PAGE;
        this.marks = seen === null ? null
            : new Uint8Array(around.buffer, seen.at, seen.mask + 1);
        this.marksMask = seen?.mask ?? 0;
        this.runs = stacks !== null && 'runs' in stacks ? stacks.runs : null;
        this.words = stacks !== null && 'at' in stacks
            ? new Int32Array(around.buffer, stacks.at, LOW_PAGES / 32) : null;
        this.running = held === null ? null : { ...createHeldReader(held), switchOnce };
        this.shared.clear();
        this.options = { ...form, records: false, once: true, translatable: this.translatable };
        this.surroundings.seen = this.marks === null ? null : this.ran;
        this.surroundings.running = this.running;
        this.all = [...jobs];
        this.firsts = [];
        this.made = [];
        this.from = [];
        this.pages = [];
        this.held.length = 0;
        this.stops = noStops();
        COVERED.clear();
        ASKED.clear();
        PAGES.clear();
        STUBS.clear();
        for (const page of around.stubs)
        {
            STUBS.add(page);
        }
        for (const { entry, entryTop } of jobs)
        {
            ASKED.add(keyOf(entry, entryTop));
        }
    }

    /** Lets go of the batch: a memory it read would live for as long as the thread is idle. */
    end(){
        this.request = this.claims = this.marks = this.words = this.runs = this.live = null;
        this.former = null;
        this.running = this.job = this.surroundings.running = this.surroundings.known = null;
        this.bytes = NO_BYTES;
        this.options = {};
        this.all = [];
        this.firsts = [];
        this.made = [];
        this.from = [];
        this.pages = [];
        this.stops = noStops();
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
        options.shared = this.apart ? undefined : this.shared;
        options.callTargets = targets === undefined ? undefined : new Map(targets);
        options.stops = told.stops;
        options.ran = told.ran;
        options.baseOf = bases !== undefined ? basesBy(bases)
            : first && this.job?.registers !== undefined ? this.registerNow : undefined;
        return formRegion(/** @type {NonNullable<Batch['live']>} */ (this.live).stable, this.entry,
            options);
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
        const { fresh, most } = /** @type {Request} */ (this.request).around;
        // At one top alone, as the engine's thread batches it (`formOn`).
        if (this.all.length < most && (this.marks === null || this.ran(callee))
            && !this.askedOrHeld(callee) && this.open(callee) && this.brings(callee))
        {
            ASKED.add(keyOf(callee, top));
            this.all.push({ ...fresh, entry: callee, entryTop: top });
        }
    };

    /**
     * A region the batch makes: what is told of it, the job it is emitted by and its pages.
     * @param {number} index  its job's
     * @param {Pick<import('../region.js').Region, 'hash' | 'stops' | 'bases'>
     *     & { refused?: Map<string, number> }} region
     * @param {Pages} reads @param {Pages} formable
     * @param {import('./summary.js').RegionSummary} summary
     * @param {Missed} [missed]
     */
    keep(index, region, reads, formable, summary, missed = undefined){
        const { hash, stops: given, bases, refused } = region;
        const job = this.all[index];
        const { entry, entryTop } = job;
        const x87 = hasX87(summary);
        for (let i = 0; i < reads.size; i++)
        {
            PAGES.add(reads.at(i)) && this.pages.push(reads.at(i));
        }
        const one = RECORDS[this.made.length] ??= newRecord();
        one.entry = entry;
        one.entryTop = entryTop;
        one.hash = hash;
        one.x87 = x87;
        one.summary = summary;
        one.refused = refused === undefined || refused.size === 0 ? NO_REFUSED : [...refused];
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
        one.formable.length = formable.size;
        for (let i = 0; i < formable.size; i++)
        {
            one.formable[i] = formable.at(i);
        }
        this.firsts.push(one);
        this.from.push(index);
        this.made.push(one);
    }

    /** `keep` of a region the JavaScript formed, its blocks given back.
     * @param {number} index @param {import('../region.js').Region} region
     * @param {import('./summary.js').RegionSummary} summary @param {Missed} [missed] */
    keepFormed(index, region, summary, missed = undefined){
        this.keep(index, region, /** @type {import('../page-set.js').PageSet} */ (region.reads),
            /** @type {import('../page-set.js').PageSet} */ (region.formable), summary, missed);
        releaseBlocks(region);
    }

    /** What is had by a region's summary: its calls' callees are asked for, its places its own.
     * @param {number} entryTop @param {import('./summary.js').RegionSummary} summary */
    covers(entryTop, summary){
        eachCall(summary, entryTop, this.addCallee);
        eachStart(summary, hasX87(summary) ? entryTop : ANY_TOP, this.cover);
    }

    /** @param {number} key */
    cover = key=>{
        COVERED.add(key);
        this.claims?.claim(key, this.ticket);
    };

    /** The region at the place being formed, by the Rust: false where it is the JavaScript's.
     * @param {number} index */
    byFormer(index){
        const { former, stops } = this;
        const { entry, entryTop, seam } = /** @type {FirstJob} */ (this.job);
        if (former === null || !former.first(entry, entryTop, seam))
        {
            return false;
        }
        const { region } = former;
        stops.unrun += region.unrun;
        stops.held += region.held;
        if (region.empty)
        {
            this.firsts.push({ entry, entryTop, none: 'nothing' });
            return true;
        }
        const summary = former.summary();
        this.covers(entryTop, summary);
        this.keep(index, region, region.reads, region.formable, summary);
        this.held[2 * this.made.length - 1] = region.bytes;
        this.held[2 * this.made.length - 2] = former.hold();
        return true;
    }

    /** @param {((index: number) => void) | undefined} progress
     * @returns {ReturnType<typeof formBatch>} */
    form(progress){
        const { all, firsts, claims, stops, shared } = this;
        /** @type {Set<number>} */
        const alone = new Set();
        for (let index = 0; index < all.length; index++)
        {
            progress?.(index);
            const job = this.job = all[index];
            const { entry, entryTop, again } = job;
            this.entry = entry;
            // One formed again runs, and takes the place of itself alone.
            if (again === undefined
                && (this.taken(keyOf(entry, ANY_TOP)) || this.taken(keyOf(entry, entryTop))))
            {
                firsts.push({ entry, entryTop, none: 'covered' });
                continue;
            }
            this.onStubs = STUBS.has(entry >>> 12);
            // One on a stub's page or a stack's may bring in other pages than the rest: what was
            // found of a callee for them is not so for it.
            this.apart = this.onStubs || this.onStack(entry >>> 12);
            this.apart && alone.add(entry);
            if (again !== undefined)
            {
                const { region, missed } = formAgain(this.formed, again);
                if (region === null)
                {
                    firsts.push({ entry, entryTop, none: 'unformed', missed });
                    continue;
                }
                this.keepFormed(index, region, summaryOf(region, entryTop), missed);
                this.held[2 * this.made.length - 2] = 0;
                continue;
            }
            if (this.byFormer(index))
            {
                continue;
            }
            const { region, unrun, held: stopped } = this.firstByMap();
            stops.unrun += unrun.length;
            stops.held += stopped.length;
            if (!startsWithCode(region))
            {
                firsts.push({ entry, entryTop, none: 'nothing' });
                releaseBlocks(region);
                continue;
            }
            const summary = summaryOf(region, entryTop);
            this.covers(entryTop, summary);
            this.keepFormed(index, region, summary);
        }
        const before = this.request?.around.claimed?.before ?? [];
        if (claims !== null && before.length > 0)
        {
            this.giveWay(claims, before);
        }
        return { firsts, jobs: this.made, from: this.from, pages: this.pages, stops,
            over: { live: /** @type {NonNullable<Batch['live']>} */ (this.live), shared, alone,
                held: this.former === null ? undefined : this.held } };
    }

    /** Leaves out the regions whose address a batch before this one has: that one answers for it.
     * @param {Claims} claims @param {number[]} before  the tickets of those batches */
    giveWay(claims, before){
        const { all, made, from, firsts, ticket, held } = this;
        claims.await(before);
        for (let i = made.length - 1; i >= 0; i--)
        {
            const { entry, entryTop } = made[i];
            const first = firsts[from[i]];
            if ('none' in first || all[from[i]].again !== undefined
                || !claims.taken(keyOf(entry, ANY_TOP), ticket)
                && !claims.taken(keyOf(entry, entryTop), ticket))
            {
                continue;
            }
            eachKey(first, key=>claims.release(key, ticket));
            firsts[from[i]] = { entry, entryTop, none: 'covered' };
            made.splice(i, 1);
            held.length > 0 && held.splice(2 * i, 2);
            from.splice(i, 1);
        }
    }
}

const BATCH = new Batch();
