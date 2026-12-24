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

import { formRegion, formShared, formedWith, instructionCount, releaseBlocks } from '../region.js';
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
import { GUEST_PAGE, PageFlag } from './pages.js';
import { SUMMARY_PARTS, eachCall, summaryOf, usesX87 } from './summary.js';
import { spansOf } from './region-words.js';

/** A page code is never formed on. */
const SHUT = PageFlag.VOLATILE | PageFlag.INACCESSIBLE | PageFlag.NO_EXECUTE;
const LOW_PAGES = 2 ** 32 / GUEST_PAGE;

const TOPS = [0, 1, 2, 3, 4, 5, 6, 7];

/**
 * Where the program's marks lie, each null where none are kept: `seen` a byte per four of code,
 * wrapping, not zero where the interpreters jumped there; `stacks` the threads' stacks' pages, a
 * bit each or by number; `claimed` the entries formed and not published (`claims.js`), with this
 * batch's ticket and those of the batches out before it.
 * @typedef {{ buffer: ArrayBufferLike, seen: { at: number, mask: number } | null,
 *     stacks: { at: number } | { pages: number[] } | null,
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
    for (const [start] of spansOf(summary, 0, SUMMARY_PARTS))
    {
        each(keyOf(start, x87 ? entryTop : ANY_TOP));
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
 * What the regions of a batch will have entries at, what it was asked for and the pages it read,
 * and the runs of bytes it observed: a thread forms one batch at a time, and each takes the last
 * one's room.
 */
const COVERED = new KeySet(), ASKED = new KeySet(), PAGES = new KeySet();
/** @type {Int16Array[]} */
const RUNS = [];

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
    const stubs = new Set(around.stubs);
    const marks = seen === null ? null : new Uint8Array(around.buffer, seen.at, seen.mask + 1);
    const ran = marks === null || seen === null ? null
        : (/** @type {number} */ address)=>marks[address >>> 2 & seen.mask] > 0;
    const listed = stacks !== null && 'pages' in stacks ? new Set(stacks.pages) : null;
    const words = stacks !== null && 'at' in stacks
        ? new Int32Array(around.buffer, stacks.at, LOW_PAGES / 32) : null;
    /** @param {number} page */
    const onStack = page=>page < LOW_PAGES && (listed !== null ? listed.has(page)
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
        const address = entry + ram.codeBase;
        const image = (around.images ?? []).find(({ from: first, end })=>address >= first
            && address < end);
        /** @type {{ made: T } | undefined} */
        const answer = maps === null || image?.place === undefined ? undefined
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
     * @param {{ missed?: Missed }} [told]
     */
    const keep = (index, region, summary, told = {})=>{
        const job = all[index];
        const { entry, entryTop } = job;
        const x87 = usesX87(region);
        const { hash, stops: given, bases, refused } = region;
        for (const page of region.reads ?? region.pages)
        {
            PAGES.add(page) && pages.push(page);
        }
        const formedBy = { ...given === undefined ? {} : { stops: given },
            ...bases === undefined ? {} : { bases } };
        firsts.push({ entry, entryTop, hash, x87, summary: summary.slice(),
            ...formedBy, refused: [...refused], ...told });
        from.push(index);
        made.push({ entry, entryTop, hash, ...compiledAs(job, x87), copies: job.copies === true,
            ...job.again === undefined ? {} : { targets: job.again.targets },
            ...formedBy, formable: [...region.formable ?? region.pages] });
        releaseBlocks(region);
    };
    for (let index = 0; index < all.length; index++)
    {
        progress?.(index);
        const job = all[index];
        const { entry, entryTop, registers } = job;
        const { again } = job;
        const keys = [keyOf(entry, ANY_TOP), keyOf(entry, entryTop)];
        // One formed again runs, and takes the place of itself alone.
        if (again === undefined && keys.some(key=>covered.has(key) || claims?.taken(key, ticket)))
        {
            firsts.push({ entry, entryTop, none: 'covered' });
            continue;
        }
        const home = entry >>> 12;
        const onStubs = stubs.has(home);
        onStubs && alone.add(entry);
        const translatable = onStubs
            ? (/** @type {number} */ address)=>address >>> 12 === home && open(address)
            : (/** @type {number} */ address)=>!stubs.has(address >>> 12) && open(address)
                && brings(entry, address);
        /** @param {Parameters<typeof formedWith>[0]} told @param {boolean} [first] */
        const formed = (told, first = false)=>formRegion(stable, entry, { ...form,
            records: false, translatable, shared: onStubs ? undefined : shared,
            ...first && registers !== undefined
                ? { baseOf: reg=>registers[reg] ?? null } : {}, ...formedWith(told) });
        if (again !== undefined)
        {
            const { region, missed } = formAgain(formed, again);
            if (region === null)
            {
                firsts.push({ entry, entryTop, none: 'unformed', missed });
                continue;
            }
            keep(index, region, summaryOf(region, entryTop), { missed });
            continue;
        }
        const { region, unrun, held: stopped } = known(entry, functions=>{
            const first = formFirst({ form: formed, seen: ran, running, known: functions },
                entryTop, job.seam);
            noteStops(stops.byMap, functions);
            return first;
        });
        stops.unrun += unrun.length;
        stops.held += stopped.length;
        const own = region.blocks.find(block=>block.start === entry);
        if (own === undefined || instructionCount(own) === 0)
        {
            firsts.push({ entry, entryTop, none: 'nothing' });
            releaseBlocks(region);
            continue;
        }
        const summary = summaryOf(region, entryTop);
        const x87 = usesX87(region);
        eachCall(summary, entryTop, (callee, top)=>{
            const key = keyOf(callee, top);
            // At one top alone, as the engine's thread batches it (`formOn`).
            if (all.length < most && (ran === null || ran(callee))
                && !TOPS.some(other=>asked.has(keyOf(callee, other))
                    || running !== null && running.holderAt(callee, other) !== NO_FACTS)
                && open(callee) && brings(entry, callee))
            {
                asked.add(key);
                all.push({ ...fresh, entry: callee, entryTop: top });
            }
        });
        for (const start of region.entries)
        {
            const key = keyOf(start, x87 ? entryTop : ANY_TOP);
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
            const { entry, entryTop } = made[i];
            const first = firsts[from[i]];
            if ('none' in first || all[from[i]].again !== undefined
                || !claims.taken(keyOf(entry, ANY_TOP), ticket)
                && !claims.taken(keyOf(entry, entryTop), ticket))
            {
                continue;
            }
            // A region of a batch before this one has the address: that one answers for it.
            eachKey(first, key=>claims.release(key, ticket));
            firsts[from[i]] = { entry, entryTop, none: 'covered' };
            made.splice(i, 1);
            from.splice(i, 1);
        }
    }
    return { firsts, jobs: made, from, pages, stops, over: { live, shared, alone } };
}
