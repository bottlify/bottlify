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
export function eachKey({ summary, entryTop, x87 }, each){
    const top = x87 ? entryTop : ANY_TOP;
    for (let i = 0; i < summary[BLOCKS]; i++)
    {
        each(keyOf(summary[SUMMARY_PARTS + WIDTHS[BLOCKS] * i], top));
    }
}

/**
 * The regions of `jobs` and the callees they bring, in order; and of those formed, the jobs a
 * batch emits them by (`from`: which of `firsts` each is) and the pages it reads.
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
        return formAll(request, claims, progress);
    }
    finally
    {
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

/** @param {Parameters<typeof formBatch>[0]} request
 * @param {ReturnType<typeof createClaims> | null} claims
 * @param {((index: number) => void) | undefined} progress
 * @returns {ReturnType<typeof formBatch>} */
function formAll({ jobs, ram, form, around, maps = null }, claims, progress){
    const live = createLiveBytes(ram, null, RUNS);
    const { stable } = live;
    /** @type {Set<number>} */
    const alone = new Set();
    const bytes = new Uint8Array(ram.buffer);
    const flags = pageFlagsAt(ram) + ram.codeBase / GUEST_PAGE;
    const { held, seen, stacks, fresh, most, switchOnce } = around;
    const running = held === null ? null : { ...createHeldReader(held), switchOnce };
    STUBS.clear();
    around.stubs.forEach(page=>STUBS.add(page));
    const marks = seen === null ? null : new Uint8Array(around.buffer, seen.at, seen.mask + 1);
    const ran = marks === null || seen === null ? null
        : (/** @type {number} */ address)=>marks[address >>> 2 & seen.mask] > 0;
    const runs = stacks !== null && 'runs' in stacks ? stacks.runs : null;
    const words = stacks !== null && 'at' in stacks
        ? new Int32Array(around.buffer, stacks.at, LOW_PAGES / 32) : null;
    /** @param {number} page */
    const onStack = page=>page < LOW_PAGES && (runs !== null ? inRuns(runs, page)
        : words !== null && (words[page >>> 5] & 1 << (page & 31)) !== 0);
    /** @param {number} address */
    const open = address=>(bytes[flags + (address >>> 12)] & SHUT) === 0;
    /** Whether code run at `entry` may bring in code at `address` (`bringsIn`, variants.js).
     * @param {number} entry @param {number} address */
    const brings = (entry, address)=>!onStack(address >>> 12) || onStack(entry >>> 12);
    const { claimed } = around;
    const ticket = claimed?.ticket ?? 0;
    const shared = formShared();
    /** What the regions so far will have entries at. */
    const covered = COVERED;
    covered.clear();
    const asked = ASKED;
    asked.clear();
    for (const { entry, entryTop } of jobs)
    {
        asked.add(keyOf(entry, entryTop));
    }
    /** @type {First[]} */
    const firsts = [];
    /** @type {import('./emit-built.js').RelinkJob[]} */
    const made = [];
    /** @type {number[]} */
    const from = [];
    /** @type {number[]} */
    const pages = [];
    PAGES.clear();
    const stops = { unrun: 0, held: 0, byMap: { stops: 0, stopped: 0 } };
    /**
     * What `use` answers of the map of the image at an address, null where there is none.
     * @template T @param {number} entry @param {(known: import('./by-function.js').Known
     *     | null) => T} use @returns {T}
     */
    const known = (entry, use)=>{
        if (maps === null)
        {
            return use(null);
        }
        const address = entry + ram.codeBase;
        const image = (around.images ?? []).find(({ from: first, end })=>address >= first
            && address < end);
        /** @type {{ made: T } | undefined} */
        const answer = image?.place === undefined ? undefined
            : withCodeMap(maps, image.place, map=>({
                made: use(knownBy(map, image.from, image.changed, ram.codeBase,
                    around.stopBytes ?? 0)) }));
        return answer === undefined ? use(null) : answer.made;
    };
    const all = [...jobs];
    /**
     * A region the batch makes: what is told of it, the job it is emitted by and its pages.
     * @param {number} index  its job's @param {import('../region.js').Region} region
     * @param {import('./summary.js').RegionSummary} summary
     * @param {Missed} [missed]
     */
    const keep = (index, region, summary, missed = undefined)=>{
        const job = all[index];
        const { entry, entryTop } = job;
        const x87 = usesX87(region);
        const { hash, stops: given, bases, refused } = region;
        const reads = /** @type {import('../page-set.js').PageSet} */ (region.reads);
        const formable = /** @type {import('../page-set.js').PageSet} */ (region.formable);
        for (let i = 0; i < reads.size; i++)
        {
            PAGES.add(reads.at(i)) && pages.push(reads.at(i));
        }
        /** @type {First} */
        const first = { entry, entryTop, hash, x87, summary,
            refused: refused.size === 0 ? NO_REFUSED : [...refused] };
        /** @type {import('./emit-built.js').RelinkJob} */
        const emitted = { entry, entryTop, hash, copies: job.copies === true,
            formable: formable.toArray(), ...compiledAs(job, x87) };
        if (given !== undefined)
        {
            first.stops = emitted.stops = given;
        }
        if (bases !== undefined)
        {
            first.bases = emitted.bases = bases;
        }
        if (missed !== undefined)
        {
            first.missed = missed;
        }
        if (job.again !== undefined)
        {
            emitted.targets = job.again.targets;
        }
        firsts.push(first);
        from.push(index);
        made.push(emitted);
        releaseBlocks(region);
    };
    // The place being formed, for what follows: made once, not for each.
    /** @type {typeof all[number]} */
    let job;
    let entry = 0;
    let onStubs = false;
    const taken = (/** @type {number} */ key)=>covered.has(key)
        || claims !== null && claims.taken(key, ticket);
    /** @param {number} reg */
    const registerNow = reg=>job.registers?.[reg] ?? null;
    /** @type {NonNullable<Parameters<typeof formRegion>[2]>} */
    const options = { ...form, records: false, once: true, translatable: address=>(onStubs
        ? address >>> 12 === entry >>> 12 && open(address)
        : !STUBS.has(address >>> 12) && open(address) && brings(entry, address)) };
    /** @param {Parameters<typeof import('../region.js').formedWith>[0]} told @param {boolean} [first] */
    const formed = (told, first = false)=>{
        const { targets, bases } = told;
        options.shared = onStubs ? undefined : shared;
        options.callTargets = targets === undefined ? undefined : new Map(targets);
        options.stops = told.stops;
        options.ran = told.ran;
        options.baseOf = bases !== undefined ? basesBy(bases)
            : first && job.registers !== undefined ? registerNow : undefined;
        return formRegion(stable, entry, options);
    };
    /** @type {Parameters<typeof formFirst>[0]} */
    const surroundings = { form: formed, seen: ran, running, known: null };
    /** @param {import('./by-function.js').Known | null} functions */
    const firstOf = functions=>{
        surroundings.known = functions;
        const first = formFirst(surroundings, job.entryTop, job.seam);
        noteStops(stops.byMap, functions);
        return first;
    };
    /** @param {number} callee */
    const askedOrHeld = callee=>{
        for (let top = 0; top < 8; top++)
        {
            if (asked.has(keyOf(callee, top))
                || running !== null && running.holderAt(callee, top) !== NO_FACTS)
            {
                return true;
            }
        }
        return false;
    };
    /** @param {number} callee @param {number} top */
    const addCallee = (callee, top)=>{
        const key = keyOf(callee, top);
        // At one top alone, as the engine's thread batches it (`formOn`).
        if (all.length < most && (ran === null || ran(callee))
            && !askedOrHeld(callee) && open(callee) && brings(entry, callee))
        {
            asked.add(key);
            all.push({ ...fresh, entry: callee, entryTop: top });
        }
    };
    for (let index = 0; index < all.length; index++)
    {
        progress?.(index);
        job = all[index];
        ({ entry } = job);
        const { entryTop, again } = job;
        // One formed again runs, and takes the place of itself alone.
        if (again === undefined && (taken(keyOf(entry, ANY_TOP)) || taken(keyOf(entry, entryTop))))
        {
            firsts.push({ entry, entryTop, none: 'covered' });
            continue;
        }
        onStubs = STUBS.has(entry >>> 12);
        onStubs && alone.add(entry);
        if (again !== undefined)
        {
            const { region, missed } = formAgain(formed, again);
            if (region === null)
            {
                firsts.push({ entry, entryTop, none: 'unformed', missed });
                continue;
            }
            keep(index, region, summaryOf(region, entryTop), missed);
            continue;
        }
        const { region, unrun, held: stopped } = known(entry, firstOf);
        stops.unrun += unrun.length;
        stops.held += stopped.length;
        if (!startsWithCode(region))
        {
            firsts.push({ entry, entryTop, none: 'nothing' });
            releaseBlocks(region);
            continue;
        }
        const summary = summaryOf(region, entryTop);
        const x87 = usesX87(region);
        eachCall(summary, entryTop, addCallee);
        const { entries } = region;
        for (let i = 0; i < entries.length; i++)
        {
            const key = keyOf(entries[i], x87 ? entryTop : ANY_TOP);
            covered.add(key);
            claims?.claim(key, ticket);
        }
        keep(index, region, summary);
    }
    if (claims !== null && claimed !== null && claimed.before.length > 0)
    {
        claims.await(claimed.before);
        for (let i = made.length - 1; i >= 0; i--)
        {
            const { entry: at, entryTop } = made[i];
            const first = firsts[from[i]];
            if ('none' in first || all[from[i]].again !== undefined
                || !claims.taken(keyOf(at, ANY_TOP), ticket)
                && !claims.taken(keyOf(at, entryTop), ticket))
            {
                continue;
            }
            // A region of a batch before this one has the address: that one answers for it.
            eachKey(first, key=>claims.release(key, ticket));
            firsts[from[i]] = { entry: at, entryTop, none: 'covered' };
            made.splice(i, 1);
            from.splice(i, 1);
        }
    }
    return { firsts, jobs: made, from, pages, stops, over: { live, shared, alone } };
}
