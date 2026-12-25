/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The variants a region is formed in, each from its fast end: the x87
 * precision control (`precisionAt`), floats in f32 or rounded from doubles,
 * the x87 stack's shape tested at entries, reads tested (`checkReads`), stores
 * through esp untested (`looseStacks`), memory addressed flat while the frame
 * table is the identity (`flat`). What the guest ran under - an exit the run
 * loop names, a closed page, code on a stack, a frame mapped - moves the code,
 * or the whole program, to the variant that holds; the old code goes.
 */

import {
    FRAME_CHECK, FRAME_CLOSED, FRAME_OUT, FRAME_SEAM, frameBits,
} from '@bottlify/cellar';
import { planRegion, seamStop } from '../emit/memory.js';
import { FrameFallback, regionMark } from '../emit/region.js';
import { recorded } from '../region.js';
import { keyOf } from './entries.js';
import { flatAddressing, frameTableOf } from './layout.js';
import { GUEST_PAGE } from './pages.js';
import { PageRuns } from './page-runs.js';
import { SharedSwitch } from './shared-code.js';
import { usesX87 } from './summary.js';

/** @typedef {import('../emit/region.js').X87Precision} X87Precision */
/** @typedef {import('./state.js').RegionRecord} RegionRecord */

export { usesX87 };

/**
 * How often a region leaves held before it is translated again with each access
 * a window of its own (`heldMissed`): past what one page of code written
 * under it, or one fault, leaves it.
 */
const HELD_OWN = 64;
/**
 * The translated instructions those leaves must fall within, counted by spans of this many:
 * rarer, all of them cost under 1 % of the run, and a region without its windows runs up to
 * half as many instructions again for good.
 */
const HELD_SPAN = 2 ** 25;
/** The pages of the low 4 GiB, all a stack lies on. */
const LOW_PAGES = 2 ** 32 / GUEST_PAGE;
const LAST_LOW_PAGE = 0xfffff;

/** How long the space's run has been whole before what tests for its holes is made again. */
const WHOLE_FOR_MS = 1000;

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 * @param {import('../../../core/src/layers/cpu/engine.js').CheckStackStores} [onStackChecks]
 * @param {() => void} [onFramesMapped]  told once flat addressing ends, on every
 *     executor, and whether for what some executor's code left to an interpreter
 * @param {(look: () => boolean) => boolean} [settled]  runs a look with no frame moving
 */
export function createVariants(state, onStackChecks, onFramesMapped, settled){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { codeShared, entries, layout, memory, settings, view
    } = /** @type {import('./state.js').Base} */ (state);
    const { byPage, counts, recordOf, regions, unpublish } = rt;
    /**
     * The precision control each x87 region is compiled for, by its entry
     * (`X87Precision`): the one the machine has when the entry is first formed
     * -- single, as Direct3D leaves it, or a wide one -- then, once a region
     * there left because it ran under the other, that one, and after a second
     * such leave a test at every rounding instruction (`mixed`). A program
     * that runs one part of its code under single and another under double --
     * a renderer and a physics library -- keeps each part compiled for its
     * own, where one switch for the whole program put every x87 region of it
     * under the test once both were seen.
     * @type {Map<number, { precision: X87Precision, misses: number }>}
     */
    const precisionAt = new Map();
    /**
     * The precision control a formed region's x87 is compiled for (`precisionAt`),
     * the machine's for an entry not yet seen; `mixed` without `wideFirst`, and for a
     * region with no x87 in it, which tests nothing.
     *
     * @param {import('../region.js').Region} region
     * @returns {X87Precision}
     */
    const precisionOf = region=>{
        if (settings.wideFirst !== true || !usesX87(region))
        {
            return 'mixed';
        }
        let known = precisionAt.get(region.entry);
        if (known === undefined)
        {
            known = { precision: precisionSet(), misses: 0 };
            precisionAt.set(region.entry, known);
        }
        return known.precision;
    };
    /** The precision control the program has set now. @returns {X87Precision} */
    const precisionSet = ()=>((view().getUint16(layout.x87Control, true) & 0x300) === 0
        ? 'narrow' : 'wide');
    /** The x87 entries by the precision control they are compiled for. */
    const precisionCounts = ()=>{
        const counted = { wide: 0, narrow: 0, mixed: 0 };
        for (const { precision } of precisionAt.values())
        {
            counted[precision]++;
        }
        return counted;
    };
    /**
     * The entries, by `keyOf`, whose single-precision results kept leaving a float's range
     * (`RANGE`): compiled for single, they round every result from a double.
     * @type {Set<number>}
     */
    const roundedKeys = new Set();
    /**
     * key(entry, top) of the regions that kept leaving held (`heldMissed`): formed
     * again with every access a window of its own.
     * @type {Set<number>}
     */
    const ownKeys = new Set();
    /** @type {Map<number, number>} */
    const frameFallbacks = new Map();
    /**
     * A failed entry or return guard resumes at eip. Several overlapping
     * translations may reach it; discard only those still assuming this kind.
     * @param {number} eip @param {number} mask
     */
    const frameMissed = (eip, mask)=>{
        const going = [...byPage.get(eip >>> 12) ?? []].filter(record=>
            ((record.frameFallback ?? 0) & mask) === 0
            && rt.facts.holds(record.facts, eip));
        for (const record of going)
        {
            const key = keyOf(record.entry, record.entryTop);
            frameFallbacks.set(key, (frameFallbacks.get(key) ?? 0) | mask);
        }
        if (going.length)
        {
            unpublish(going, 'form');
        }
        return going;
    };
    /**
     * A formed region's precision as a job and a record carry it, and whether its
     * single-precision arithmetic runs on floats (`floatSingles`).
     *
     * @param {import('../region.js').Region} region @param {number} entryTop
     * @param {any} [into]  what is told of it, its own where none is given
     */
    const precisionFlags = (region, entryTop, into = {})=>
        flagsOf(precisionOf(region), region.entry, entryTop, into);
    /** The same for a region not formed yet, should it hold x87 code.
     * @param {number} entry @param {number} entryTop @param {any} [into] */
    const precisionNow = (entry, entryTop, into = {})=>flagsOf(settings.wideFirst !== true ? 'mixed'
        : precisionAt.get(entry)?.precision ?? precisionSet(), entry, entryTop, into);
    /** @param {X87Precision} precision @param {number} entry @param {number} entryTop
     * @param {any} into @returns {any} */
    const flagsOf = (precision, entry, entryTop, into)=>{
        const noStackRun = layout.stackHi !== undefined
            && view().getUint32(layout.stackHi, true) === 0;

        // Of few programs, and a key asked for is a number made: none asked of an empty one.
        const key = keyOf(entry, entryTop);
        into.wide = precision === 'wide';
        into.narrow = precision === 'narrow';
        into.floats = precision === 'narrow' && settings.floatSingles !== false
            && !(roundedKeys.size > 0 && roundedKeys.has(key));
        into.frameFallback = (frameFallbacks.size > 0 ? frameFallbacks.get(key) ?? 0 : 0)
            | (noStackRun ? 1 : 0);
        into.ownWindows = ownKeys.size > 0 && ownKeys.has(key);
        return into;
    };
    /**
     * What a job's emitter is told of its precision: nothing for `mixed`, the
     * emitter's default.
     *
     * @param {{ wide?: boolean, narrow?: boolean, floats?: boolean,
     *     frameFallback?: number, ownWindows?: boolean }} one
     */
    const precisionJob = one=>{
        /** @type {{ precision?: 'wide' | 'narrow', floats?: boolean, frameFallback?: number,
         *     ownWindows?: boolean }} */
        const job = {};
        if (one.wide === true || one.narrow === true)
        {
            job.precision = one.wide === true ? 'wide' : 'narrow';
        }
        if (one.wide !== true && one.narrow === true && one.floats === true)
        {
            job.floats = true;
        }
        if (one.frameFallback)
        {
            job.frameFallback = one.frameFallback;
        }
        if (one.ownWindows === true)
        {
            job.ownWindows = true;
        }
        return job;
    };
    /**
     * Whether regions test the pages they read (`checkReads`): from the
     * start when asked, or from the program's first fault on a page it cannot
     * reach.
     */
    let readsChecked = settings.checkReads === true;
    /** Whether regions are made loose (`looseStacks`): until code is translated on a stack. */
    let loose = settings.looseStacks !== false && settings.precise !== true;
    /** Low guest pages with unchecked stack stores. */
    const stackPages = new PageRuns();
    /**
     * A high image still writes to low stacks. Moving rsp past 4 GiB ends
     * loose execution before the next stack access (`stackFar`).
     * @param {number} page  absolute guest page
     */
    const watchable = page=>!loose || page >= LOW_PAGES
        || !(codeShared ? codeShared.onStack(page) : stackPages.has(page));
    /**
     * The first page from `page` to `last` whose stores go untested (`watchable`), or `last + 1`.
     * @param {number} page @param {number} last @returns {number}
     */
    const untestedFrom = (page, last)=>{
        const low = Math.min(last, LAST_LOW_PAGE);
        if (!loose || page > low)
        {
            return last + 1;
        }
        const first = codeShared ? codeShared.stackFrom(page, low) : stackPages.from(page, low);
        return first > low ? last + 1 : first;
    };
    /**
     * Whether code run at `entry` may bring in code at `address`: code on a stack only where
     * `entry` lies on one too. A block no one has run yet - a case of a table read wrong, a
     * branch never taken - would otherwise end the loose stores of the whole process
     * (`stackCodeSeen`); once it runs it is asked for by its own address.
     * @param {number} entry @param {number} address
     */
    const bringsIn = (entry, address)=>(layout.codeBase ?? 0) !== 0
        || watchable(address >>> 12) || !watchable(entry >>> 12);
    /** What ended the loose stores, in words; null while they last or where none were. */
    let stacksTestedFor = /** @type {string | null} */ (null);
    /** The first stack found not at its place in the run, in words. */
    let stackAstrayFor = /** @type {string | null} */ (null);
    /** key(entry, top) of the x87 regions whose shape test kept failing: formed checked. */
    const checkedKeys = new Set();


    /**
     * Code is translated on a page of a thread's stack: the regions that store
     * through esp untested go, and every region from now on tests them -- a
     * store through esp could write the code itself. So too where a stack lies
     * past 4 GiB in far chunks (`stackFar`): reached only through its frames,
     * which an access through rsp's low half would miss. `said`: the reason in
     * words, for the diagnostics.
     */
    const stackCodeSeen = (/** @type {'stackCode' | 'stackFar' | 'stackLeft'} */ why, /** @type {string} */ said)=>{
        if (!loose)
        {
            return;
        }
        loose = false;
        stacksTestedFor = said;
        counts[why]++;
        codeShared?.raise(SharedSwitch.STACKS_TESTED);
        // Once checked, this block will not notice a later translation on a
        // stack. Tell the image on the first switch, including a high rsp.
        onStackChecks?.(why, said);
        dropWhere(record=>record.loose === true);
    };

    /**
     * The program touched a page it cannot reach, and the tier that tested
     * the access faulted it: reads are tested from now on, and the regions
     * that wrapped theirs into RAM go -- the same instruction would read zeros
     * there where the interpreter faults. A program reaches one only on
     * purpose (a reservation it commits in its own handler), and a run
     * switches at most once.
     */
    const readsFaulted = ()=>{
        if (readsChecked || settings.checkReads === false)
        {
            return;
        }
        readsChecked = true;
        counts.readSwitches++;
        counts.readSwitchesBy.faulted.switched++;
        codeShared?.raise(SharedSwitch.READS_CHECKED);
        dropWrapped();
    };
    /** The regions that wrapped their reads into RAM go. */
    const dropWrapped = ()=>dropWhere(record=>record.wrapped === true);
    /** The regions a change of how code is made leaves behind go, and no other of their pages: no
     * byte was written. Told as writes, two changes had every page of code taken for one of stubs,
     * whose regions stay on it (`stubPage`).
     * @param {(record: import('./state.js').RegionRecord) => boolean} which */
    const dropWhere = which=>{
        const going = [...regions].filter(which);
        counts.formChanges += going.length;
        rt.dropRegions(going, 'form');
    };

    /**
     * Whether a host has written the frame table to more than flat addressing finds
     * (`flatAddressing`): regions read each frame's entry from then on, and until then are
     * made flat, with no table read. One-way: a run's table, once mapped, stays so.
     */
    let mapped = false;
    /** A frame has a closed page while code is flat: its reads are tested (`readsChecked`). */
    let closedUnderFlat = false;
    /**
     * Whether a page of the space's run may have nothing under it (`inRun`): flat code tests
     * its reads until the host says none has (`runWhole`), then compares with the run's ends.
     */
    let holed = layout.runBase !== undefined;
    /**
     * Whether a thread's stack ever lay elsewhere than at its own place in the run, or was not
     * held there (`stackAstray`). The frames of every other are pinned at theirs for as long as it
     * is a stack (decisions.md B13), so a page put out is none of them, and stores through esp go
     * untested while pages are away too.
     */
    let astray = false;
    const stacksLoose = ()=>loose && (mapped || !holed || !astray);
    /** @param {string} said  where, for the report */
    const stackAstray = said=>{
        if (astray)
        {
            return;
        }
        astray = true;
        counts.stackAstray++;
        stackAstrayFor = said;
        codeShared?.raise(SharedSwitch.STACK_ASTRAY);
        if (holed && !mapped)
        {
            dropWhere(record=>record.loose === true);
        }
    };
    /** Whether the program ever had memory past the run's reach, which has no home in it. */
    let pastRun = false;
    const flatPageClosed = ()=>{
        if (mapped || closedUnderFlat)
        {
            return;
        }
        closedUnderFlat = true;
        codeShared?.raise(SharedSwitch.CLOSED_UNDER_FLAT);
        if (!readsChecked && settings.checkReads !== false)
        {
            dropWrapped();
        }
    };
    /**
     * A host wrote frames [from, to) (`Runtime.framesWritten`), as it tells page flags. Past
     * what flat addressing finds, the flat regions go as code written over does and regions
     * read the table from then on; another executor follows at its next slice. A closed page
     * has flat code test its reads (`closedUnderFlat`), as a framed read faults there at once.
     *
     * @param {number} [from] @param {number} [to]  frames
     */
    const framesWritten = (from = 0, to = Infinity)=>{
        if (mapped)
        {
            return;
        }
        pastRun ||= layout.runSize !== undefined && to < Infinity
            && to * 0x10000 > layout.runSize;
        const { flat, closed, at } = flatAddressing(memory, layout, from, to, settled);
        if (!flat)
        {
            framesMapped(at);
        }
        else if (closed)
        {
            flatPageClosed();
        }
    };
    /** Whether a region is made as one formed now would be, reads and the stack tested or not: one
     * that tests what it need not runs on until it is replaced (`nextSlower`), and none is
     * relinked meanwhile, as a relink emits all of a module one way.
     * @param {import('./state.js').RegionRecord} record */
    const madeAsNow = record=>record.wrapped === !rt.readsChecked && record.loose === rt.loose;
    /** The running regions that test what they need not since the run is whole, to be formed again
     * each in its own place; and when they are looked for next. @type {import('./state.js')
     *     .RegionRecord[]} */
    const slower = [];
    let slowerAt = Infinity;
    /** @param {import('./state.js').RegionRecord} record */
    const noteSlower = record=>{
        if (!madeAsNow(record) && rt.entered.lately(record.entry))
        {
            slower.push(record);
        }
    };
    /** Paced as a relink's portions are: new code is slow until the engine has optimised it. */
    const slowerDue = ()=>(slower.length > 0 || slowerAt < Infinity && rt.nowMs() >= slowerAt)
        && !rt.pausing();
    /** The next of them, none where all that run are made as now: asked again a window later, as
     * others may run then. */
    const nextSlower = ()=>{
        if (slower.length === 0 && rt.nowMs() >= slowerAt)
        {
            slowerAt = rt.nowMs() + Math.max(WHOLE_FOR_MS, settings.enteredMs);
            regions.forEach(noteSlower);
        }
        return slower.pop();
    };
    /** Everything mapped in the run has its memory, and will. What tests its reads or the stack
     * for it is right all the same, and is replaced a batch at a time: let go of at once, as many
     * thousand regions as a game had met were made again, up to four times in one load. */
    const runWhole = ()=>{
        if (!holed)
        {
            return;
        }
        holed = false;
        const { holed: gone } = counts.readSwitchesBy;
        gone.returned += gone.switched > 0 ? 1 : 0;
        slowerAt = rt.nowMs() + WHOLE_FOR_MS;
    };
    /** One may be from now on, until the host says none is again. */
    const runHoled = ()=>{
        if (holed)
        {
            return;
        }
        holed = true;
        slower.length = 0;
        slowerAt = Infinity;
        if (!mapped)
        {
            counts.readSwitches++;
            counts.readSwitchesBy.holed.switched++;
            dropWhere(record=>record.wrapped === true
                || record.loose === true && !stacksLoose());
        }
    };
    /** Where and when flat addressing ended, for the report.
     * @type {{ frame: number | undefined, retired: number } | null} */
    let mappedAt = null;
    /** @param {number} [frame]  the first frame flat addressing did not find */
    const framesMapped = frame=>{
        if (mapped)
        {
            return;
        }
        mapped = true;
        mappedAt = { frame, retired: rt.corkRetired ?? 0 };
        counts.mapSwitches++;
        codeShared?.raise(SharedSwitch.FRAMES_MAPPED);
        dropWhere(record=>record.flat === true);
        onFramesMapped?.();
    };
    // What a host wrote before this runtime was made, the runtime's own frames past the RAM
    // among it (`closeFramesPastRam`).
    framesWritten();

    /**
     * A region left before a rounding instruction because the machine has
     * another precision control than it was compiled for (PRECISION): the
     * regions holding that instruction compiled for the other go, and their
     * entries are compiled from now on for the one found -- or, an entry whose
     * regions left this way once already, for a test at every rounding
     * instruction (`precisionAt`). Every other region stays as it is.
     *
     * @param {number} eip  the instruction it left before
     */
    const precisionMissed = eip=>{
        const single = (view().getUint16(layout.x87Control, true) & 0x300) === 0;
        const under = single ? 'narrow' : 'wide';
        const going = [...byPage.get(eip >>> 12) ?? []].filter(record=>
            (single ? record.wide : record.narrow) === true
            && rt.facts.holds(record.facts, eip));
        for (const record of going)
        {
            const known = precisionAt.get(record.entry);
            // A region compiled before its entry moved on goes without moving it again.
            if (known !== undefined && known.precision === (record.wide ? 'wide' : 'narrow'))
            {
                known.precision = known.misses === 0 ? under : 'mixed';
                known.misses++;
                counts.precisionSwitches++;
            }
        }
        if (going.length > 0)
        {
            unpublish(going, 'form');
        }
    };

    /** A window needs one frame delta. End the region before the first access
     * needing another, so each side can run translated.
     * @type {Map<number, number>} */
    const seamStops = new Map();
    /** A cached or pending translation may still span the whole window.
     * @param {number} entry @param {number} top @param {number[]} [stops] */
    const spansSeam = (entry, top, stops)=>{
        const stop = seamStops.get(keyOf(entry, top));
        return stop !== undefined && !stops?.includes(stop);
    };
    /** Whether a region reads frames taken to have no closed page (`settleEntry`).
     * @param {RegionRecord} record */
    const takesOpen = record=>((record.frameFallback ?? 0) & FrameFallback.CLOSED) === 0
        && (!record.flat || ((record.frameFallback ?? 0) & FrameFallback.TABLE) !== 0);
    /** Whether a frame of the process has a closed page and lies in the RAM. */
    const hasClosed = ()=>{
        const table = frameTableOf(memory, layout);
        for (let frame = 0; frame < table.length; frame++)
        {
            if ((frameBits(table, frame) & (FRAME_CHECK | FRAME_CLOSED | FRAME_OUT))
                === (FRAME_CHECK | FRAME_CLOSED))
            {
                return true;
            }
        }
        return false;
    };
    /** Has a region ask which pages of a frame are closed from now on: once, by its key.
     * @param {RegionRecord} record */
    const asksClosed = record=>{
        const key = keyOf(record.entry, record.entryTop);
        frameFallbacks.set(key, (frameFallbacks.get(key) ?? 0) | FrameFallback.CLOSED);
        counts.framesClosed++;
    };
    /**
     * A region left held at its own entry, which a page lent to the graphics thread does at
     * each store for as long as the program runs. So the count stands apart from what one
     * leave of many asks for, whose closures cost an object a call.
     * @param {RegionRecord} record
     */
    const heldWindow = record=>{
        if (record.flat && !((record.frameFallback ?? 0) & FrameFallback.TABLE)
            || (record.entryMisses = (record.entryMisses ?? 0) + 1) % HELD_OWN !== 0)
        {
            return;
        }
        // Looked for each so many leaves: the page may close after the first of them.
        if (takesOpen(record) && hasClosed())
        {
            asksClosed(record);
            unpublish([record], 'form');
            return record;
        }
        return record.entryMisses === HELD_OWN ? stopAtSeam(record) : undefined;
    };
    /** @param {RegionRecord} record */
    const stopAtSeam = record=>{
        const region = rt.formAt(record.entry, record);
        // Its entry block's records, decoded again: formed here, the region has none.
        const block = recorded(region).blocks.find(one=>one.start === record.entry);
        if (!block || region.hash !== record.hash)
        {
            return;
        }
        const long = layout.bits === 64;
        const plan = planRegion([block], { reach: false, readsTested: true, long,
            masked: record.wrapped, codeBase: layout.codeBase ?? 0 });
        const first = plan.blocks[0].get(0);
        if (!first)
        {
            return;
        }
        const table = frameTableOf(memory, layout);
        /** @param {number} index */
        const reg = index=>index < 0 ? 0 : long
            ? Number(view().getBigInt64(layout.regs + index * 8, true))
            : view().getUint32(layout.regs + index * 4, true);
        for (const group of first.checks)
        {
            const base = reg(group.base) + reg(group.index) * group.scale;
            const start = long ? base + group.lo : (base + group.lo) >>> 0;
            const frame = Math.floor(start / 65536);
            if (frame < 0 || frame >= table.length
                || !(frameBits(table, frame) & FRAME_SEAM))
            {
                continue;
            }
            const boundary = (frame + 1) * 65536 - start + group.lo;
            const i = seamStop(group, boundary);
            if (i > 0)
            {
                seamStops.set(keyOf(record.entry, record.entryTop), block.instructions[i].eip);
                unpublish([record], 'form');
                return record;
            }
        }
    };
    // Set.forEach needs no iterator. Finish the scan before removing any records.
    let heldAddress = 0;
    /** @type {RegionRecord[]} */
    let leaving = [];
    let heldSpan = 0;
    /** @param {RegionRecord} record */
    const countHeld = record=>{
        if (record.ownWindows && !takesOpen(record)
            || !rt.facts.holds(record.facts, heldAddress))
        {
            return;
        }
        record.heldMisses = record.heldSpan === heldSpan ? (record.heldMisses ?? 0) + 1 : 1;
        record.heldSpan = heldSpan;
        // The key last: it is a number past 31 bits, an object of the heap each time.
        if (record.heldMisses >= HELD_OWN && (takesOpen(record)
            || !ownKeys.has(keyOf(record.entry, record.entryTop))))
        {
            leaving.push(record);
        }
    };
    /**
     * The interpreter made an access at `eip` a flat region left, finding nothing where the
     * space's run would have it (`inRun`): a region that keeps missing goes, to be formed again
     * reading the frame table, the rest of the process flat as it was. The one that left, by
     * the mark in its code (`regionMark`): a small routine's instruction lies in each of its
     * callers' regions. Within a span, so that a miss an hour never adds up.
     *
     * @param {number} eip @param {number} mark
     * @returns {RegionRecord[]}  those that went, one a top it is entered at
     */
    const runMissed = (eip, mark)=>{
        counts.runMisses++;
        const going = [...byPage.get(eip >>> 12) ?? []].filter(record=>{
            if (!record.flat || regionMark(record.entry) !== mark
                || (record.frameFallback ?? 0) & FrameFallback.TABLE
                || !rt.facts.holds(record.facts, eip))
            {
                return false;
            }
            record.runMisses = (record.runMisses ?? 0) + 1;
            return settings.tableAfter > 0 && record.runMisses >= settings.tableAfter;
        });
        for (const record of going)
        {
            const key = keyOf(record.entry, record.entryTop);
            const times = (tabled.get(key)?.times ?? 0) + 1;
            frameFallbacks.set(key, (frameFallbacks.get(key) ?? 0) | FrameFallback.TABLE);
            tabled.set(key, { times,
                until: rt.corkRetired + settings.tableWait * 4 ** (times - 1) });
            counts.tabled++;
        }
        if (going.length > 0)
        {
            unpublish(going, 'form');
        }
        return going;
    };
    /** The regions gone to the frame table: how often each did, and when it is tried flat again.
     * @type {Map<number, { times: number, until: number }>} */
    const tabled = new Map();
    /** The running regions to be formed flat again, each in the place of the one that runs. */
    const flatWanted = new Set();
    let flatAskedAt = 0;
    /** Asks for those that run and whose time has come, the pages they missed may be home: looked
     * for a quarter of `tableWait` apart. */
    const askFlat = ()=>{
        if (tabled.size === 0 || settings.tableWait === 0 || mapped
            || rt.corkRetired - flatAskedAt < settings.tableWait / 4)
        {
            return;
        }
        flatAskedAt = rt.corkRetired;
        for (const record of regions)
        {
            if ((record.frameFallback ?? 0) & FrameFallback.TABLE && rt.entered.lately(record.entry)
                && rt.corkRetired >= (tabled.get(keyOf(record.entry, record.entryTop))?.until
                    ?? Infinity))
            {
                flatWanted.add(record);
            }
        }
    };
    /** A region is made flat from here on, until it misses again. @param {RegionRecord} record */
    const flatAgain = record=>{
        const key = keyOf(record.entry, record.entryTop);
        frameFallbacks.set(key, (frameFallbacks.get(key) ?? 0) & ~FrameFallback.TABLE);
        counts.flatAgain++;
    };
    /** A window can fail for a branch never taken, or lie over a seam of the frames that
     * none of its accesses crosses: every turn of its loop then left to the host.
     * Rebuild frequent misses with each access a window of its own - first asking the pages of
     * a frame, where the process has closed ones (`FrameFallback.CLOSED`). One of a flat region's
     * while the program has memory off the run is a miss of that first (`runMissed`): rebuilt
     * so, the region reached the frame table with none of its accesses grouped.
     * @param {number} eip @param {number} [mark]  of the flat region that left (`regionMark`)
     * @returns {RegionRecord[]}  those gone to the frame table */
    const heldMissed = (eip, mark = 0)=>{
        if (mark !== 0 && (pastRun || holed))
        {
            return runMissed(eip, mark);
        }
        heldAddress = eip;
        heldSpan = Math.floor(rt.corkRetired / HELD_SPAN);
        byPage.get(eip >>> 12)?.forEach(countHeld);
        if (leaving.length === 0)
        {
            return leaving;
        }
        const going = leaving;
        leaving = [];
        formOtherwise(going);
        return leaving;
    };
    /** The regions that kept leaving held go, each to be formed again otherwise.
     * @param {RegionRecord[]} going */
    const formOtherwise = going=>{
        const closed = going.some(takesOpen) && hasClosed();
        const again = going.filter(record=>{
            const key = keyOf(record.entry, record.entryTop);
            if (closed && takesOpen(record))
            {
                asksClosed(record);
                return true;
            }
            if (ownKeys.has(key))
            {
                // It means its exits: counted from nothing, the frames are looked over seldom.
                record.heldMisses = 0;
                return false;
            }
            ownKeys.add(key);
            counts.windowsOwn++;
            return true;
        });
        unpublish(again, 'form');
    };

    /**
     * A region computing single precision on floats left before an operation whose
     * float result is not the processor's (`RANGE`): the host ran it. One that keeps
     * leaving -- data at a float's edge, a result past it -- goes, its entry
     * translated again rounding every result from a double (`roundedKeys`).
     *
     * @param {number} eip  the operation it left before
     */
    const floatMissed = eip=>{
        counts.floatMisses++;
        const going = [...byPage.get(eip >>> 12) ?? []].filter(record=>record.floats === true
            && rt.facts.holds(record.facts, eip)
            && (record.floatMisses = (record.floatMisses ?? 0) + 1) >= settings.checkedAfter);
        for (const record of going)
        {
            roundedKeys.add(keyOf(record.entry, record.entryTop));
            counts.floatsRounded++;
        }
        if (going.length > 0)
        {
            unpublish(going, 'form');
        }
    };
    /** The shape misses by the address left at, for the diagnostics: how many, at which
     * tops, how many found no region's record at that address and top (`unowned`: the
     * miss is counted against no region, so none is ever formed again checked) and how
     * many a region already checked.
     * @type {Map<number, { count: number, tops: number, unowned: number, checked: number }>} */
    const shapeTargets = new Map();
    const SHAPE_TARGETS_CAP = 4096;
    /**
     * An entry found the machine's x87 stack in another shape than its block
     * was compiled for, and the host's interpreter runs the block. A region
     * that keeps finding it -- code that faults on purpose, or a function
     * entered with the stack in more than one shape -- is dropped, to be
     * formed again checked; answers it then.
     *
     * @param {number} eip @param {number} top
     * @returns {RegionRecord | null}
     */
    const shapeMissed = (eip, top)=>{
        counts.shapeMisses++;
        const record = recordOf.get(entries.entryOf(eip, top));
        let target = shapeTargets.get(eip);
        if (target === undefined)
        {
            if (shapeTargets.size >= SHAPE_TARGETS_CAP)
            {
                // The ones met once make room: a histogram of the hot ones.
                for (const [address, one] of shapeTargets)
                {
                    if (one.count === 1)
                    {
                        shapeTargets.delete(address);
                    }
                }
            }
            target = { count: 0, tops: 0, unowned: 0, checked: 0 };
            shapeTargets.set(eip, target);
        }
        target.count++;
        target.tops |= 1 << (top & 7);
        target.unowned += record === undefined ? 1 : 0;
        target.checked += record?.checked ? 1 : 0;
        if (record === undefined || record.checked)
        {
            return null;
        }
        record.shapeMisses = (record.shapeMisses ?? 0) + 1;
        if (record.shapeMisses < settings.checkedAfter)
        {
            return null;
        }
        checkedKeys.add(keyOf(record.entry, record.entryTop));
        counts.shapeChecked++;
        unpublish([record], 'form');
        return record;
    };
    /** Whether a formed x87 region is to be translated checked.
     * @param {import('../region.js').Region} region @param {number} entryTop */
    const checkedAt = (region, entryTop)=>usesX87(region)
        && (!settings.x87Shapes || checkedKeys.has(keyOf(region.entry, entryTop)));
    return {
        precisionAt,
        precisionOf,
        precisionCounts,
        roundedKeys,
        precisionFlags,
        precisionNow,
        checkedKeys,
        precisionJob,
        get readsChecked(){
            return readsChecked
                || (closedUnderFlat || holed) && !mapped && settings.checkReads !== false;
        },
        get mapped(){ return mapped; },
        get mappedAt(){ return mappedAt; },
        framesWritten,
        framesMapped,
        flatPageClosed,
        runWhole,
        runHoled,
        get loose(){ return stacksLoose(); },
        stackAstray,
        get stackAstrayFor(){ return stackAstrayFor; },
        madeAsNow,
        slowerDue,
        nextSlower,
        stackPages,
        watchable, untestedFrom,
        bringsIn,
        get stacksTestedFor(){ return stacksTestedFor; },
        stackCodeSeen,
        readsFaulted,
        precisionMissed,
        floatMissed,
        askFlat, flatAgain, flatWanted, heldMissed, runMissed, heldWindow, seamStops, spansSeam,
        ownKeys, frameFallbacks, frameMissed,
        shapeMissed,
        shapeTargets,
        checkedAt,
    };
}
