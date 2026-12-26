/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Publication: a formed or stored region made an entry of the run. A region
 * is stamped with its pages' generations, read again where the guest ran past
 * its forming, and published from the instance of its module
 * (`applyBuilt`); a relinked one is moved to its function in the new module
 * (`relinkOne`). A batch the store held is instantiated here; one it did not
 * is emitted on a worker or here and stored (`finishBatch`, `publishBatch`).
 * Where the work here is bounded (`holdMs`), what is ready waits in
 * `toPublish` and goes a credit's worth a call (`publishOn`), its store hits'
 * modules compiled off the thread first (`compileOn`).
 */

import { turning } from '@bottlify/cellar/advanced';
import { changedIn, functionIn, soundPart } from './refused-module.js';
import { Cut } from './cut-module.js';
import { tellFormation } from '../region-told.js';
import { addFirstCalls, firstCallsOf } from './compiled-ahead.js';
import { NO_STRETCH, lacksRoom } from './emitters.js';
import { relinkJob } from './relink-job.js';
import { ANY_TOP, keyOf } from './entries.js';
import { formOf } from './held-rows.js';
import { PageFlag } from './pages.js';
import { RELAXED_READS, REFUSALS, UNSUPPORTED, addCounted, anyOk, relaxedX87Reads, rowAt,
    okCount, refuseRow, rowMessage, rowOk } from './batch-rows.js';
import { UNREADABLE, moduleDigest, packWords } from './cache.js';
import { usedAgain } from './used-again.js';
import { NamedModules } from './named-modules.js';
import { CLOSED, CUT, ENTRY_TOP, FLAGS, LABELS, LINKED, exportNameOf, exportOf, listHas, placeOf }
    from './record-words.js';
import { SUMMARY_PARTS, crtOf, emptyAt, outside, ownPageAt, pagesFrom, throughStack }
    from './summary-words.js';
import { PAGES, eachPiece } from './region-words.js';

/** @typedef {import('./state.js').RegionRecord} RegionRecord */
/** @typedef {import('./state.js').Pending} Pending */
/** @typedef {import('./state.js').Waiting} Waiting */
/** @typedef {import('./state.js').Publishing} Publishing */

/** No list of any kind: never written. @type {any[]} */
const NONE = [];
/** Nor any module of a batch that has none to compile. @type {Map<any, any>} */
const NO_MODULES = new Map();
/** Whether a region that waits to be published takes the place of one that runs, or moves it.
 * @param {Waiting} waiting */
export const takesOver = ({ one, relink })=>relink !== undefined || one.replaces !== undefined;
/** A record the store did not take is made again by the next run: the store says so itself. */
const notKept = ()=>{};
const NO_MODULE = new Uint8Array(0), NO_WORDS = new Uint32Array(0);
/** What a row says whose function the engine refused, before its reason. */
const REFUSED = 'the wasm engine refused it: ';

/** @param {Record<string, number>} counted @param {string} label */
const tally = (counted, label)=>{
    counted[label] = (counted[label] ?? 0) + 1;
};

/** @param {Record<string, number>} counted @param {[string, number][]} pairs */
function addCounts(counted, pairs){
    for (let i = 0; i < pairs.length; i++)
    {
        const pair = pairs[i];
        counted[pair[0]] = (counted[pair[0]] ?? 0) + pair[1];
    }
}

/** Whether a region formed again got callees, or its calls are only sampled no more: `sites`
 * names the calls of both. @param {{ sites?: number[], quiet?: number }} one */
const namesCallees = ({ sites, quiet = 0 })=>(sites?.length ?? 0) > quiet;

/** A list without one of its numbers. @param {number[]} list @param {number} one */
const without = (list, one)=>list.filter(other=>other !== one);

/** The first start on a page of those a region's words name, each before its label; the page's own
 * where none is. Not of its blocks, which one a translator formed has not.
 * @param {Uint32Array} words @param {number} from @param {number} to @param {number} page */
function startOn(words, from, to, page){
    for (let i = from; i < to; i += 2)
    {
        if (words[i] >>> 12 === page)
        {
            return words[i];
        }
    }
    return page * 4096;
}

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 * @param {(words: Uint32Array, from: number, to: number) => void} [onPublished]  told the
 *     block starts of a region that has entries from now on, each before its label
 */
export function createPublish(state, onPublished){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { cacheVersion, clock, codeBase, codePages, codeShared, emitLayout, entries,
        formOptions, found, settings } = /** @type {import('./state.js').Base} */ (state);
    const { EVICT_HOLD, WATCH_REGIONS, barrenAdd, batchInstances, bindFunction, byPage,
        askAgain, cameOf, checkedAt, closedIn, closedPages, compiledBytes, countExtents, counts,
        cover, coverKeys, crtFormed, dropped, emitOptions, goneRegions, freeTranslator, heldStarts,
        candidates, instantiate, joinHeld, noteTaken, keepBatch, noteWay, ownKeys,
        precisionFlags, precisionJob, precisionOf, recordOf, refused, refusedWhy,
        regions, relaxedFlagReads, roundedKeys, shapeOf, share, stackCodeSeen,
        stackPages, stampOf, storeKey, storedOf, storeModule, trace,
        uncoverKeys, unpublish, watch } = rt;
    // The milliseconds emitted on this thread, read on every build: what a
    // host's pool takes as a want for a worker (`translatedHere`). The
    // translator's phase timings are a diagnostic and read 0 in a shipped
    // build, and a pool going by them never lent a process its worker again
    // once it had given it back.
    let emittedHereMs = 0;
    /** @type {Publishing[]} */
    const toPublish = [];
    /** Regions with a function too large to be compiled at its first call, each until a
     * translator has (`publishCompiled`). @type {Set<Waiting>} */
    const uncompiled = new Set();
    let workerRequest = 0;

    /** Folds what the emitter left out of a row's region into the run's refusal maps, the reads
     * of flags the fast default leaves undefined into theirs, and the x87 status-word
     * reads it let see what it relaxed into their count.
     * @param {import('./batch-rows.js').BatchRows} rows @param {number} row */
    const foldTranslation = (rows, row)=>{
        counts.x87RelaxedReads += relaxedX87Reads(rows, row);
        addCounted(rows, row, RELAXED_READS, relaxedFlagReads);
        addCounted(rows, row, UNSUPPORTED, refused);
        addCounted(rows, row, REFUSALS, refusedWhy);
    };
    /** Regions published since the last relink began that the next one is for. */
    let regionsGathered = 0;
    /** The records of this relink's regions on their way to the store, for the other
     * executors to take once there (`relinksStored`). @type {Promise<void>[]} */
    const relinkPuts = [];
    const namedModules = new NamedModules();
    // What the translated code had retired when the last new module was made live: a
    // relink waits until none has come for a while (`relinkQuiet`).
    let modulePublishedAt = 0;

    /** Whether a write dropped code on a page of a region before.
     * @param {import('./summary.js').RegionSummary} summary */
    const touched = summary=>{
        if (dropped.size === 0)
        {
            return false;
        }
        for (let i = pagesFrom(summary), end = i + summary[PAGES]; i < end; i++)
        {
            if (dropped.has(ownPageAt(summary, i)))
            {
                return true;
            }
        }
        return false;
    };

    /** @param {number} start @param {number} end */
    const markPiece = (start, end)=>codePages.markCode(start, end - start);
    /** @param {import('./summary.js').RegionSummary} summary */
    const markCode = summary=>eachPiece(summary, 0, SUMMARY_PARTS, markPiece);

    /** The entries of the region being published, as they are made. @type {number[]} */
    const slotsNow = [];
    /**
     * Stamps a built or stored region and publishes every block start as an
     * entry: its function out of the instance of the module that holds it.
     * The whole of the publish half of the old batch loop, so a worker's
     * answer and an inline emission take the same path.
     *
     * @param {{ region: import('./summary.js').SummedRegion, entryTop: number, stamp: number,
     *     wide?: boolean, narrow?: boolean, floats?: boolean, checked?: boolean,
     *     frameFallback?: number, ownWindows?: boolean, copies?: boolean,
     *     loose?: boolean, wrapped?: boolean, flat?: boolean, anyTop?: boolean,
     *     byHash?: boolean,
     *     replaces?: RegionRecord, targets?: [number, number[]][], copying?: boolean,
     *     sites?: number[], waited?: boolean, moduleKey?: string,
     *     came?: 'instance' | 'module' | 'cut' }} one
     *     came: what a store's hit was found in (`gone-regions.js`);
     *     moduleKey: the stored module its function is in;
     *     replaces: the region it is formed again from, with
     *     the callees of its indirect calls (`targets`), or with copies of the blocks inside
     *     its loops (`copying`); sites: the indirect calls it was formed again for, each
     *     spending one of its own reforms;
     *     waited: the guest ran between its forming and now
     * @param {Uint32Array} words  its translation (`record-words.js`), a row's or a record's
     * @param {number} at  where that begins
     * @param {WebAssembly.Instance} instance
     * @returns {number} 1 when a region was published, 0 when it was dropped
     */
    const applyBuilt = (one, words, at, instance)=>{
        const { region } = one;
        candidates.land(region.entry, one.entryTop);
        const eip = region.entry;
        const publishAt = clock();
        // A store before publication need not move a generation. Recheck
        // regions the guest ran past and keep sources on previously dropped pages.
        const known = region.sources !== undefined || region.summary !== undefined;
        // Kept for the record a relink stores this region under again too.
        const summary = rt.summaryOf(region, one.entryTop);
        const keepsSources = known && touched(summary);
        const moved = one.stamp !== stampOf(region) || one.waited === true || keepsSources;
        if ((moved && (!known && one.stamp !== stampOf(region) || rt.regionWritten(region)))
            || ((one.wide === true || one.narrow === true)
                && precisionOf(region) !== (one.wide === true ? 'wide' : 'narrow'))
            || (one.floats === true && roundedKeys.has(keyOf(region.entry, one.entryTop)))
            || (one.loose && !rt.loose)
            || (one.wrapped && rt.readsChecked)
            || (one.flat && rt.mapped)
            || rt.spansSeam(region.entry, one.entryTop, region.stops)
            || (one.checked !== true && checkedAt(region, one.entryTop))
            || (((one.frameFallback ?? 0)
                & (rt.frameFallbacks.get(keyOf(region.entry, one.entryTop)) ?? 0))
                !== (rt.frameFallbacks.get(keyOf(region.entry, one.entryTop)) ?? 0))
            || (one.ownWindows !== true && ownKeys.has(keyOf(region.entry, one.entryTop))))
        {
            // A page of it was written while the batch was built, or code is made otherwise by
            // now: asked for again, as its start has been counted hot already.
            counts.publishMs += clock() - publishAt;
            counts.dropped++;
            askAgain(one);
            return 0;
        }
        const anyCut = words[at + CUT] > 0;
        const closed = placeOf(words, at, CLOSED);
        const closedEnd = closed + words[at + CLOSED];
        // Entries for every block start but the cut ones; a region with x87
        // in it is keyed by the top it was compiled for. A block closed in a
        // loop is no x87 matter.
        // One with none is the same code at every top: where a block that is no
        // entry keys it by one all the same, that is the top it was asked at, not
        // the one its record was stored under - a store's hit entered at the
        // stored top left the asked one with no entry, and the exit came again.
        const withX87 = rt.usesX87(region);
        const labels = placeOf(words, at, LABELS);
        const blocks = words[at + LABELS];
        const labelsEnd = labels + 2 * blocks;
        let entered = blocks;
        let openCut = false;
        for (let i = anyCut ? labels : labelsEnd; i < labelsEnd; i += 2)
        {
            if (listHas(words, at, CUT, words[i + 1]))
            {
                entered--;
                openCut ||= !listHas(words, at, CLOSED, words[i]);
            }
        }
        const top = withX87 ? words[at + ENTRY_TOP]
            : openCut ? one.entryTop : ANY_TOP;
        if (entered === 0)
        {
            // Every block leaves at once (an instruction the other executor's
            // first): nothing to enter, nothing to keep.
            counts.publishMs += clock() - publishAt;
            if (region.bytes === 0)
            {
                // Formed while its page was shut, open by now.
                askAgain(one);
                return 0;
            }
            barrenAdd(eip, top, 'every block cut');
            return 0;
        }
        if (outside(summary))
        {
            // No entry, page or holder has been published at this point.
            counts.publishMs += clock() - publishAt;
            barrenAdd(eip, top, 'code outside the translation block');
            return 0;
        }
        /** @type {RegionRecord} */
        const record = {
            entry: region.entry, slots: NONE, table: -1, blocksSent: false, madeAt: rt.corkRetired,
            facts: rt.facts.put(summary, words, at),
            entryTop: one.entryTop, hash: region.hash,
            linked: (words[at + FLAGS] & LINKED) !== 0,
            wide: one.wide === true, loose: one.loose === true,
            wrapped: one.wrapped === true, flat: one.flat === true,
            narrow: one.narrow === true, floats: one.floats === true,
            frameFallback: one.frameFallback, checked: one.checked === true,
            ownWindows: one.ownWindows === true,
            moduleKey: one.moduleKey,
            copies: one.copies === true, blocks,
            anyTop: one.anyTop ?? !withX87,
        };
        // What few regions have, and an object spread in for each was made for all.
        if (settings.summaries !== false && !rt.summaryStored())
        {
            record.summary = summary;
        }
        if ((one.byHash ?? one.replaces?.byHash) === true)
        {
            record.byHash = true;
        }
        tellFormation(record, region, one.targets);
        if (keepsSources && codeShared === null)
        {
            // A store into code met this page before: what forming read is kept,
            // so the next store there is judged by what it changes (`storedInto`).
            record.sources = rt.sourcesNow(region);
        }
        if (one.replaces !== undefined)
        {
            // Formed again with its indirect calls' callees, or with copies:
            // the old region's entries give way to this one's.
            record.targets = one.targets;
            record.unformed = one.replaces.unformed;
            record.reforms = new Map(one.replaces.reforms ?? []);
            for (const site of one.copying === true ? [] : one.sites ?? [])
            {
                record.reforms.set(site, (record.reforms.get(site) ?? 0) + 1);
            }
            // Each time it waits four times as long: calls come due one by one for as long as the
            // program runs, and a region with many was formed again for each.
            record.reformed = (one.replaces.reformed ?? 0) + (one.copying === true ? 0 : 1);
            record.reformAfter = one.copying === true ? one.replaces.reformAfter
                : rt.corkRetired + settings.reformWait * 4 ** (record.reformed - 1);
            // The same code for the merges' bounds: formed again, it would
            // otherwise start over at none.
            record.merged = one.replaces.merged;
            record.movedAlone = one.replaces.movedAlone;
            if (regions.has(one.replaces))
            {
                unpublish([one.replaces], one.copying ? 'copies'
                    : namesCallees(one) ? 'calls' : 'quieted');
            }
        }
        if (settings.absorb)
        {
            const whole = heldWhole(record, words, at, top);
            if (whole.length > 0)
            {
                unpublish(whole, 'absorbed');
                counts.absorbed += whole.length;
            }
        }
        const fn = bindFunction(record, instance, exportOf(words, at));
        let kept = 0;
        for (let i = labels; i < labelsEnd; i += 2)
        {
            const start = words[i];
            const label = words[i + 1];
            if (anyCut && listHas(words, at, CUT, label))
            {
                continue;
            }
            // A block that left held when entered at its start (`heldOnEntry`) is
            // no entry of a region that formed it in, published again or relinked.
            if (start !== region.entry && heldStarts.has(start * 16 + top))
            {
                entries.noteStart(start);
                continue;
            }
            // An address another region's entry already holds stays that
            // region's: the record keeps only the entries it made, or a relink
            // of it would put its function under the other's label (and a drop
            // of it would take the other's entry away) -- unless there it is
            // a copy of a block inside a loop (a label past twice its blocks,
            // `emitCopies`) and here it is not: a run entered there goes on in
            // this region's loops rather than in a flat dispatch.
            const empty = settings.emptyCalls !== false ? emptyAt(summary, start) : 0;
            noteWay(start, 'published');
            let slot = entries.add(start, fn, label, top, record.table, empty);
            const holder = recordOf.get(slot);
            if (entries.fnOf(slot) !== fn && holder !== undefined && entries.topOf(slot) === top
                && entries.labelOf(slot) >= 2 * (holder.blocks ?? Infinity)
                && label < 2 * blocks)
            {
                entries.remove(slot);
                recordOf.delete(slot);
                holder.slots = without(holder.slots, slot);
                slot = entries.add(start, fn, label, top, record.table, empty);
            }
            // The same function there already -- this region published again
            // from an instance a running record of it holds -- stays that
            // record's: an entry two records list is taken away by the first
            // dropped (`evict`) and named still by the other.
            const owner = recordOf.get(slot);
            if (entries.fnOf(slot) === fn && (owner === undefined || !regions.has(owner)))
            {
                slotsNow[kept++] = slot;
                recordOf.set(slot, record);
                entries.hold(slot, record.facts);
            }
        }
        // At its length: an array grown by a push has room for seventeen.
        record.slots = slotsNow.slice(0, kept);
        onPublished?.(words, labels, labelsEnd);
        // A cut block start has no entry here: an address the runtime must
        // answer for with a region of its own at the machine's top, so a miss
        // there is a candidate, not an unknown address. A block closed in a
        // loop is this region's to answer for, formed again with copies once
        // translated code keeps leaving for it (`missAt`); the interpreter
        // runs through it to the loop's head, which has an entry.
        for (let i = anyCut ? labels : labelsEnd; i < labelsEnd; i += 2)
        {
            if (listHas(words, at, CUT, words[i + 1]) && !listHas(words, at, CLOSED, words[i]))
            {
                entries.noteStart(words[i]);
                if (words[i] === eip)
                {
                    // Its own start, an instruction left to the interpreter: made again it would
                    // be cut again, and it was at every feed, a module each time.
                    barrenAdd(eip, top, 'its first block cut');
                }
            }
        }
        for (let i = closed; i < closedEnd; i++)
        {
            const start = words[i];
            if (closedIn.add(start, record))
            {
                const page = start >>> 12;
                closedPages.set(page, (closedPages.get(page) ?? 0) + 1);
                codePages.set(page, PageFlag.CLOSED);
            }
        }
        markCode(summary);
        // Only a low code page can coincide with an unchecked stack store.
        if (codeBase === 0 && rt.loose && (stackPages.bounds.length > 0 || codeShared !== null))
        {
            for (let i = pagesFrom(summary), end = i + summary[PAGES]; i < end; i++)
            {
                const page = ownPageAt(summary, i);
                if (page >= 0 && !rt.watchable(page))
                {
                    stackCodeSeen('stackCode', `code at 0x${
                        startOn(words, labels, labelsEnd, page).toString(16)}`
                        + ` on a stack, in the region at 0x${region.entry.toString(16)}`);
                    // Dropping loose neighbours can clear pages this region just marked.
                    markCode(summary);
                    break;
                }
            }
        }
        for (let i = pagesFrom(summary), end = i + summary[PAGES]; i < end; i++)
        {
            const page = ownPageAt(summary, i);
            if (page < 0)
            {
                continue;
            }
            let set = byPage.get(page);
            if (!set)
            {
                set = new Set();
                byPage.set(page, set);
            }
            set.add(record);
            rt.wakeCalls(page);
            watch(page, WATCH_REGIONS);
        }
        countExtents(record, 1);
        regions.add(record);
        addCounts(crtFormed, crtOf(summary));
        if (record.loose && !rt.loose && throughStack(summary))
        {
            // Its own code lies on a stack (`stackCodeSeen` above, which ran before
            // it was among the regions): its stores through esp, untested, could
            // write it. Asked for again, it is formed tested.
            unpublish([record], 'form');
            counts.dropped++;
            askAgain(one);
            counts.publishMs += clock() - publishAt;
            return 0;
        }
        // With other executors, the bytes are read again now that the pages say
        // there is code on them: a store another executor made before its check
        // could see that is caught here, one after it by the check. Its own
        // slices do not tell this one (`waited`), and the store moved no
        // generation while the pages held no code.
        if (codeShared !== null && rt.regionWritten(region))
        {
            unpublish([record], 'written');
            counts.dropped++;
            askAgain(one);
            counts.publishMs += clock() - publishAt;
            return 0;
        }
        // It stands: what is asked for again from here on is asked anew.
        cameOf(eip, one.entryTop);
        const returned = goneRegions.cameBack(record, one.came);
        if (!record.linked
            && !(returned && (one.came !== undefined || rt.cameTo.has(record.entry))))
        {
            // A step toward the next relink. Not one this run let go of that the store gave back,
            // or that had never been entered: each return of what a relink let go of asked for
            // another.
            regionsGathered++;
        }
        const spans = rt.madeLog === null ? [] : rt.facts.spans(record.facts);
        rt.madeLog?.published({ entry: eip, spans, entryTop: record.anyTop ? ANY_TOP : one.entryTop,
            hash: region.hash, form: formOf(record), again: one.replaces !== undefined,
            copying: one.copying, calls: namesCallees(one), returned,
            guest: spans.reduce((sum, [from, to])=>sum + to - from, 0),
            stored: one.came !== undefined });
        rt.transferChecks?.publish(record, summary, words, at);
        joinHeld(record, instance);
        if (returned && record.held !== undefined)
        {
            // Let go and asked for again: what the program runs does not fit
            // under the ceiling, so its module stays a while, longer each time,
            // and the return counts as a visit at relink.
            record.heat = (record.heat ?? 0) + 1;
            record.held.keepUntil = Math.max(record.held.keepUntil,
                rt.corkRetired + EVICT_HOLD * 2 ** Math.min(goneRegions.times(record) - 1, 6));
        }
        counts.publishMs += clock() - publishAt;
        return 1;
    };

    /**
     * Where the store keeps a batch's module, the time it took counted as the
     * store's (`storeMs`) whichever path publishes it.
     *
     * @param {any} store @param {import('./emit-jobs.js').BuiltBatch} batch
     * @returns {string | undefined}
     */
    const moduleKey = (store, batch)=>{
        if (store === null)
        {
            return undefined;
        }
        const storeAt = clock();
        const key = storeModule(store, batch);
        counts.storeMs += clock() - storeAt;
        return key;
    };

    /**
     * A module's instance made live, the one account of it for a fresh batch,
     * a store hit and a relinked chunk: kept under its key, and, when it is
     * new translation (`counted`), the moment a relink's quiet is measured from. A
     * relinked chunk is not.
     *
     * @param {WebAssembly.Instance | null} instance @param {string | undefined} key
     * @param {boolean} counted
     */
    const moduleLive = (instance, key, counted)=>{
        if (instance !== null && key !== undefined)
        {
            keepBatch(key, instance);
        }
        if (counted)
        {
            modulePublishedAt = rt.corkRetired;
        }
    };

    /**
     * A formed region as this thread emits it, with its records (`withRecords`); null,
     * answered `changed` as a worker answers it, where its code was written as it formed.
     * @param {any} one
     */
    const emitJob = one=>{
        const region = /** @type {NonNullable<typeof rt.former>} */ (rt.former)
            .withRecords(one.region, formOptions, one.targets);
        return region === null ? null : { region, entryTop: one.entryTop,
            checked: one.checked, copies: one.copies === true, ...precisionJob(one) };
    };

    /**
     * Whether a region's code is another by now than it was formed from. The pages' stamps say
     * so of a write this executor was told of; of another's, while no code of this one's lay
     * there, only the bytes do.
     *
     * @param {any} one
     */
    const writtenSince = ({ stamp: formed, region })=>formed !== stampOf(region)
        || (region.sources !== undefined || region.summary !== undefined)
            && rt.regionWritten(region);

    /**
     * The running regions every entry of which a new one has at the same top: they give way
     * to it, as an entry stays with who made it first and both would run on. Not one with
     * callees its calls were seen to go to that the new one goes out for.
     * @param {RegionRecord} record  the new one
     * @param {Uint32Array} words  its translation @param {number} at @param {number} top
     */
    const heldWhole = (record, words, at, top)=>{
        /** Of each region met, its entries the new one has.
         * @type {Map<RegionRecord, number> | null} */
        let met = null;
        const labels = placeOf(words, at, LABELS);
        for (let i = labels; i < labels + 2 * words[at + LABELS]; i += 2)
        {
            const start = words[i];
            const slot = entries.entryOf(start, top);
            const old = slot < 0 ? undefined : recordOf.get(slot);
            if (old !== undefined && entries.topOf(slot) === top
                && !listHas(words, at, CUT, words[i + 1])
                && (start === record.entry || !heldStarts.has(start * 16 + top)))
            {
                met ??= new Map();
                met.set(old, (met.get(old) ?? 0) + 1);
            }
        }
        return met === null ? NONE : wholeOf(met, record);
    };
    /** Whether `targets` name every call `those` do.
     * @param {RegionRecord['targets']} targets @param {RegionRecord['targets']} those */
    const namesSites = (targets, those)=>{
        for (let i = 0; i < (those?.length ?? 0); i++)
        {
            const [site] = /** @type {NonNullable<typeof those>} */ (those)[i];
            let k = (targets?.length ?? 0) - 1;
            while (k >= 0 && /** @type {NonNullable<typeof targets>} */ (targets)[k][0] !== site)
            {
                k--;
            }
            if (k < 0)
            {
                return false;
            }
        }
        return true;
    };
    /** Apart from `heldWhole`: what an inner function takes of its caller is an object made at each
     * call, and few regions meet another.
     * @param {Map<RegionRecord, number>} met @param {RegionRecord} record */
    const wholeOf = (met, record)=>{
        /** @type {RegionRecord[]} */
        const whole = [];
        for (const [old, count] of met)
        {
            if (count === old.slots.length && namesSites(record.targets, old.targets))
            {
                whole.push(old);
            }
        }
        return whole;
    };

    const waitingUsed = usedAgain(()=>/** @type {Waiting} */ ({ one: null, words: NO_WORDS, at: 0,
        instance: null, source: undefined, bytes: undefined, relink: undefined, keep: undefined }),
    entry=>{
        entry.one = entry.instance = null;
        entry.words = NO_WORDS;
        entry.source = entry.bytes = entry.relink = entry.keep = undefined;
    });
    /** @param {any} one @param {Uint32Array} words @param {number} at
     * @param {WebAssembly.Instance | null} instance @param {Waiting['relink']} relink
     * @param {Waiting['keep']} keep */
    const waitingOf = (one, words, at, instance, relink, keep)=>{
        const entry = waitingUsed.take();
        entry.one = one;
        entry.words = words;
        entry.at = at;
        entry.instance = instance;
        entry.relink = relink;
        entry.keep = keep;
        return entry;
    };

    /**
     * An emitted batch: its module instantiated once, kept under its own key
     * with a record per region naming it, and every region published from it.
     *
     * @param {any[]} metas  the formed regions, in the batch's order
     * @param {import('./emit-jobs.js').BuiltBatch} batch
     * @param {WebAssembly.Module | null} compiled  the module, when the worker compiled it
     * @param {any} store
     * @param {boolean} [later]  the regions published a credit's worth a call
     *     (`publishOn`) rather than in this one
     * @param {number[]} [covers]  what the regions cover until they are published
     *     (`coveredOut`)
     * @param {string[]} [large]  the exports of regions to publish once they are compiled
     * @returns {number} regions published
     */
    const publishBatch = (metas, batch, compiled, store, later = false, covers = [],
        large = [])=>
    {
        ({ batch, compiled } = compiledHere(batch, compiled, metas));
        const { rows } = batch;
        if (batch.bodies !== undefined)
        {
            // Emitted here, it is compiled here too.
            addFirstCalls(counts.firstCalls, firstCallsOf(batch.bodies, [], Infinity).firstCalls);
        }
        /** @type {any[]} */
        let apart = NONE;
        /** @type {import('./emit-jobs.js').EmitJob[]} */
        let apartJobs = NONE;
        for (let i = 0; i < metas.length; i++)
        {
            if (rowOk(rows, i))
            {
                continue;
            }
            const message = rowMessage(rows, i);
            const changed = message === 'changed';
            const unwritten = changed && !writtenSince(metas[i]);
            if (unwritten && rt.emitter === null)
            {
                // Asked for as one a translator forms itself: what it forms is then what runs.
                counts.formedApart++;
                askAgain(metas[i]);
                continue;
            }
            const job = unwritten ? rt.withTables(emitJob, madeWithRoom, metas[i]) : null;
            if (job === undefined)
            {
                continue;
            }
            if (job !== null)
            {
                // The worker formed it otherwise though nobody wrote its bytes: the
                // region formed here is the one that runs, emitted here. Barren, it
                // would never be translated, its bytes never written (CLR's
                // hottest functions, `relinkBatch`).
                refused[`formed apart at ${metas[i].region.entry.toString(16)}`] = 1;
                counts.formedApart++;
                if (apart === NONE)
                {
                    apart = [];
                    apartJobs = [];
                }
                apart.push(metas[i]);
                apartJobs.push(job);
            }
            else if (message === NO_STRETCH && askAgain(metas[i]))
            {
                counts.emitters.again++;
            }
            else if (lacksRoom(message))
            {
                // The run had no range more to lend it (`lendMore`), or was long in saying so.
                counts.emitters.again++;
                counts.noTables++;
                madeWithRoom(metas[i]);
            }
            else if (writtenSince(metas[i]))
            {
                // Written since it was formed: the code is another now, asked for as such.
                // Barren until a write that has been already, it was interpreted for good.
                counts.dropped++;
                askAgain(metas[i]);
            }
            else if (message.startsWith(REFUSED)
                && refusedNow(metas[i], refusedAs.get(i) ?? null))
            {
                askAgain(metas[i]);
            }
            else
            {
                // Nobody wrote its code, and its own copy forms another region: a record that
                // does not say all the region was formed with.
                if (unwritten && counts.formedOther++ === 0)
                {
                    settings.onLoss?.(`the code at 0x${metas[i].region.entry.toString(16)} is left`
                        + ' to the interpreter: its own record forms another region');
                }
                if (settings.emitRust === 'alone' && !message.startsWith(REFUSED))
                {
                    settings.onLoss?.(`the code at 0x${metas[i].region.entry.toString(16)} is left`
                        + ` to the interpreter: ${message}`);
                }
                refused[`emit at ${metas[i].region.entry.toString(16)}: ${message}`] = 1;
                // Done with, as a region the emitter took is: left in flight,
                // a candidate the emitter failed on was sent again once overdue
                // and failed again, and translated code left for it all the while.
                // Barren until its page is written, which forms it again.
                candidates.land(metas[i].region.entry, metas[i].entryTop);
                barrenAdd(metas[i].region.entry, metas[i].entryTop, `emit: ${message}`);
                counts.emitFailures++;
            }
        }
        const own = apart.length === 0 ? null
            : rt.withTables(emittedHere, allWithRoom, apartJobs, apart);
        const here = own === null ? 0 : publishBatch(apart, own, null, store);
        if (!anyOk(rows))
        {
            uncoverKeys(covers);
            return here;
        }
        counts.moduleBytes += batch.module.length;
        const key = moduleKey(store, batch);
        const instance = instantiate(compiled ?? batch.module, batch.module.length, key);
        if (instance === null)
        {
            notTaken('no instance of it');
            for (let i = 0; i < metas.length; i++)
            {
                rowOk(rows, i) && askAgain(metas[i]);
            }
            uncoverKeys(covers);
            return here;
        }
        moduleLive(instance, key, true);
        key !== undefined && namedModules.made(key, okCount(rows));
        let published = 0;
        /** @type {Waiting[] | null} */
        const waiting = later ? new Array(okCount(rows)) : null;
        let waits = 0;
        const { words } = rows;
        const keep = store === null ? undefined : { store, key, options: batch.options };
        for (let i = 0; i < metas.length; i++)
        {
            if (!rowOk(rows, i))
            {
                continue;
            }
            foldTranslation(rows, i);
            const at = rowAt(rows, i);
            refusedOnce.size > 0 && takenAgain(metas[i], batch.module, exportOf(rows.words, at));
            if (waiting !== null)
            {
                waiting[waits++] = waitingOf(metas[i], words, at, instance, undefined, keep);
                continue;
            }
            keepBuilt(metas[i], words, at, keep);
            published += place(metas[i], words, at, instance);
        }
        if (waiting !== null && waiting.length > 0)
        {
            publishLater(compiledFirst(waiting, compiled, large), covers);
        }
        else
        {
            uncoverKeys(covers);
        }
        return published + here;
    };

    /** The regions a module was refused for once, till they are taken: no emitter makes such bytes
     * of the code its tests know, so they may have been changed on the way, and are made again.
     * Refused twice, they are what the emitter makes. Each with its function as it was refused.
     * @type {Map<number, { bytes: Uint8Array, lay: number } | null>} */
    const refusedOnce = new Map();
    /** Whether a region is refused for the first time. @param {any} one
     * @param {{ bytes: Uint8Array, lay: number } | null} as */
    const refusedNow = ({ region: { entry }, entryTop }, as)=>{
        const key = keyOf(entry, entryTop);
        return !refusedOnce.has(key) && refusedOnce.set(key, as).size > 0;
    };
    /** Says of one made again that the engine took it, and what was wrong with the first: the
     * bytes and where they lay are whose write it was. @param {any} one @param {Uint8Array} module
     * @param {string} name  its export */
    const takenAgain = ({ region: { entry }, entryTop }, module, name)=>{
        const key = keyOf(entry, entryTop), was = refusedOnce.get(key);
        if (was === undefined)
        {
            return;
        }
        refusedOnce.delete(key);
        const now = functionIn(module, name);
        const differs = was === null || now === null ? null : changedIn(was.bytes, now.bytes);
        settings.onLoss?.(`the code at 0x${entry.toString(16)} is taken as it is made again: the`
            + ` bytes refused were changed after they were made${was === null || differs === null
                ? '' : `, ${differs.count} of ${was.bytes.length}, the first at 0x${
                    (was.lay + differs.first).toString(16)}: ${differs.before}, made as ${
                    differs.after}`}`);
    };
    /** The functions of the last module refused, by their regions' rows: read before its room goes.
     * @type {Map<number, { bytes: Uint8Array, lay: number } | null>} */
    let refusedAs = new Map();
    /** Whether it was said that good bytes were not taken: once a run, as it is of all of it. */
    let saidNotTaken = false;
    /** The engine takes the module's bytes and made nothing of them, short of memory or of code
     * space: the regions wait to be asked for again. @param {unknown} why */
    const notTaken = why=>{
        if (!saidNotTaken)
        {
            saidNotTaken = true;
            settings.onLoss?.(`the engine would not take a module of translated code: ${why}`);
        }
    };
    /**
     * A batch whose module the engine refused, without the regions it was refused for: their rows
     * say so, and are left to the interpreter as what the emitter fails on is.
     *
     * @param {import('./emit-jobs.js').BuiltBatch} batch @param {unknown} why
     * @param {any[]} ones  its regions, formed or running, a row each
     * @returns {import('./emit-jobs.js').BuiltBatch | null}  null where the bytes are not at fault
     */
    const withoutRefused = (batch, why, ones)=>{
        const { rows } = batch;
        /** @type {Map<string, number>} */
        const rowOf = new Map();
        for (let i = 0; i < rows.count; i++)
        {
            rowOk(rows, i) && rowOf.set(exportOf(rows.words, rowAt(rows, i)), i);
        }
        const part = soundPart(batch.module, [...rowOf.keys()]);
        if (part === null)
        {
            notTaken(why);
            return null;
        }
        const said = `${REFUSED}${String(why).slice(0, 120)}`;
        refusedAs = new Map();
        const { module, digest } = batch, shared = !(module.buffer instanceof ArrayBuffer);
        for (let k = 0; k < part.refused.length; k++)
        {
            const row = /** @type {number} */ (rowOf.get(part.refused[k]));
            const one = functionIn(module, part.refused[k]);
            refusedAs.set(row, one && { bytes: one.bytes,
                lay: one.at + (shared ? module.byteOffset : 0) });
            refuseRow(rows, row, said);
        }
        counts.refusedModules++;
        counts.refusedRegions += part.refused.length;
        const one = ones[/** @type {number} */ (rowOf.get(part.refused[0]))];
        settings.onLoss?.(`${part.refused.length} regions of ${rowOf.size} are left as they were,`
            + ` the first at 0x${(one.region ?? one).entry.toString(16)}: ${said}; its bytes ${
                digest === undefined ? 'are not known to be' : moduleDigest(module) === digest
                    ? 'are' : 'are NOT'} as they were made, ${module.length} ${shared
                ? `at 0x${module.byteOffset.toString(16)} of the run's memory` : 'of their own'}`);
        return { ...batch, module: part.module ?? NO_MODULE, digest: undefined, packed: undefined,
            framed: undefined, bodies: undefined };
    };
    /**
     * A batch with its module compiled here where no engine has yet, without what is refused.
     * @param {import('./emit-jobs.js').BuiltBatch} batch
     * @param {WebAssembly.Module | null} compiled @param {any[]} ones
     * @returns {{ batch: import('./emit-jobs.js').BuiltBatch,
     *     compiled: WebAssembly.Module | null }}
     */
    const compiledHere = (batch, compiled, ones)=>{
        if (compiled !== null || !anyOk(batch.rows))
        {
            return { batch, compiled };
        }
        const at = clock();
        try
        {
            return { batch, compiled: new WebAssembly.Module(
                /** @type {Uint8Array<ArrayBuffer>} */ (batch.module)) };
        }
        catch (e){
            const part = withoutRefused(batch, e, ones);
            return part === null ? { batch, compiled } : compiledHere(part, null, ones);
        }
        finally
        {
            counts.instantiateMs += clock() - at;
        }
    };

    /**
     * How many regions the module a running region's record names has, 0 where that is not
     * known: one cut to some of its regions says nothing of the stored one's.
     * @param {RegionRecord} record
     */
    const regionsBeside = ({ moduleKey: from, held })=>(from === undefined || held === undefined
        || rt.keyOfInstance(held.instance) !== from ? 0 : held.functions);
    /** A stored record names a module no more, which goes with the last that did.
     * @param {string | undefined} from @param {number} regionsIn  as `regionsBeside` says
     * @param {any} store */
    const nameGone = (from, regionsIn, store)=>{
        if (from !== undefined && regionsIn > 0 && namedModules.left(from, regionsIn))
        {
            counts.modulesDropped++;
            store?.dropModule?.(from);
        }
    };
    /** The record of a running region is forgotten (`flushStore`).
     * @param {RegionRecord} record @param {any} store */
    const forgotten = (record, store)=>nameGone(record.moduleKey, regionsBeside(record), store);

    /**
     * A region made here or on a worker goes to the store: with its publication, as a batch of
     * two hundred written in one go held the engine's thread for ten milliseconds.
     *
     * @param {any} one @param {Uint32Array} words  its translation @param {number} at
     * @param {Waiting['keep']} keep  where, none without a store
     */
    const keepBuilt = (one, words, at, keep)=>{
        if (keep === undefined)
        {
            return;
        }
        const { store, key, options } = keep;
        one.moduleKey = key;
        const storeAt = clock();
        trace('put', one);
        store.put(storeKey(one), packWords(words, at,
            { moduleKey: key, options, shape: shapeOf(one) }, cacheVersion),
        key === undefined ? undefined : { needs: key })?.catch(notKept);
        counts.storeMs += clock() - storeAt;
    };

    /** The run ends: what waits to be published goes to the store before its last write. */
    const keepWaiting = ()=>{
        for (const { waiting, next } of toPublish)
        {
            for (const entry of waiting.slice(next))
            {
                keepBuilt(entry.one, entry.words, entry.at, entry.keep);
                entry.keep = undefined;
            }
        }
    };

    /**
     * A relinked chunk: its module instantiated once, and every region of it
     * still running switched to its function there with the same labels.
     * The old batch modules go when no region uses them any more -- in the
     * store as well: each region's record names the relinked module from then
     * on, and a batch module no record names is dead there. A later run takes
     * the relinked regions as they are and relinks only what it adds.
     *
     * @param {RegionRecord[]} records  the chunk, in the order its jobs went
     * @param {import('./emit-jobs.js').BuiltBatch} batch
     * @param {WebAssembly.Module | null} compiled
     * @param {any} store
     * @param {boolean} [later]  the regions moved a credit's worth a call
     *     (`publishOn`) rather than in this one
     * @param {string[]} [large]  the exports of regions to move once they are compiled
     */
    const applyRelink = (records, batch, compiled, store, later = false, large = [])=>{
        // Absent from a module another runtime relinked, taken from the store.
        for (let i = 0; i < records.length && batch.how !== undefined; i++)
        {
            tally(counts.relinkHow, batch.how[i]);
            const { moduleKey: from } = records[i];
            if (batch.how[i].endsWith(UNREADABLE) && from !== undefined && store)
            {
                rt.spoiled(store, from, 'a relink could take no function of it');
            }
        }
        ({ batch, compiled } = compiledHere(batch, compiled, records));
        const { rows } = batch;
        for (let i = 0; i < records.length; i++)
        {
            if (!rowOk(rows, i) && rowMessage(rows, i).startsWith(REFUSED))
            {
                // It runs on where it is: made for another module, it would be refused again.
                records[i].staysPut = true;
            }
        }
        if (!anyOk(rows))
        {
            return;
        }
        counts.moduleBytes += batch.module.length;
        counts.relinkBytes += batch.module.length;
        rt.relinkApplied();
        const key = moduleKey(store, batch);
        const instance = instantiate(compiled ?? batch.module, batch.module.length, key);
        if (instance === null)
        {
            notTaken('no instance of it');
            return;
        }
        moduleLive(instance, key, false);
        key !== undefined && namedModules.made(key, okCount(rows));
        const relink = { store, key, options: batch.options };
        // A region left on its old module until it is moved runs the same
        // code there: each moves on its own.
        /** @type {Waiting[] | null} */
        const waiting = later ? new Array(okCount(rows)) : null;
        let waits = 0;
        for (let i = 0; i < records.length; i++)
        {
            if (!rowOk(rows, i))
            {
                continue;
            }
            if (waiting !== null)
            {
                waiting[waits++] = waitingOf(records[i], rows.words, rowAt(rows, i), instance,
                    relink, undefined);
                continue;
            }
            place(records[i], rows.words, rowAt(rows, i), instance, relink);
        }
        if (waiting !== null && waiting.length > 0)
        {
            publishLater(compiledFirst(waiting, compiled, large));
        }
    };

    /** @param {Waiting[]} waiting @param {string[]} large @returns {Waiting[]} */
    const largeOf = (waiting, large)=>{
        const those = new Set(large);
        return waiting.filter(({ words, at })=>those.has(exportOf(words, at)));
    };

    /**
     * Of a module's regions those to publish now: one with a large function waits, alone, for
     * a translator to compile it (`publishCompiled`). The rest do not wait for it, nor does
     * the next batch: the functions go one by one, each to a translator free by then.
     *
     * @param {Waiting[]} waiting @param {WebAssembly.Module | null} compiled
     * @param {string[]} large
     */
    const compiledFirst = (waiting, compiled, large)=>{
        const held = compiled === null || large.length === 0 ? NONE : largeOf(waiting, large);
        if (compiled === null || held.length === 0)
        {
            return waiting;
        }
        for (const entry of held)
        {
            uncompiled.add(entry);
            // They are few, and another executor that wants one need not wait as well.
            keepBuilt(entry.one, entry.words, entry.at, entry.keep);
            entry.keep = undefined;
        }
        counts.waitedCompiled += held.length;
        publishCompiled(held, compiled).catch(()=>{});
        return stillWaiting(waiting);
    };
    /** @param {Waiting[]} waiting */
    const stillWaiting = waiting=>waiting.filter(one=>!uncompiled.has(one));

    /** @param {Waiting[]} held @param {WebAssembly.Module} module */
    const publishCompiled = async(held, module)=>{
        // One made anew answers for its addresses meanwhile; a running one does already.
        const covers = held.map(({ one, relink })=>(relink === undefined
            ? cover(coverKeys([one])) : []));
        for (let i = 0; i < held.length; i++)
        {
            await rt.compiledAhead(module, [exportOf(held[i].words, held[i].at)]);
            uncompiled.delete(held[i]);
            publishLater([held[i]], covers[i]);
        }
    };

    /**
     * Moves a running region to its function in a relinked module, should it
     * still run the code the relink formed again, and stores it as that.
     *
     * @param {RegionRecord} record @param {Uint32Array} words  its translation @param {number} at
     * @param {WebAssembly.Instance} instance
     * @param {NonNullable<Waiting['relink']>} relink  where the store keeps the module
     */
    const relinkOne = (record, words, at, instance, { store, key, options })=>{
        if (!regions.has(record) || !rt.facts.labelled(record.facts, words, at))
        {
            return;
        }
        const from = record.moduleKey;
        const regionsIn = from === key ? 0 : regionsBeside(record);
        const left = ()=>nameGone(from, regionsIn, store ?? rt.storeHere());
        bindFunction(record, instance, exportOf(words, at));
        rt.transferChecks?.relink(record, words, at);
        joinHeld(record, instance);
        record.linked = true;
        record.moduleKey = key;
        counts.relinked++;
        rt.madeLog?.relinked(record.entry, 0);
        // Moved to a module another runtime relinked (`relinkedElsewhere`): nothing to store.
        if (store === null && key !== undefined)
        {
            counts.adopted++;
            left();
        }
        if (store !== null)
        {
            const one = storedOf(record);
            /** @param {import('./summary.js').RegionSummary | null} kept */
            const again = kept=>store.put(storeKey(one), packWords(words, at,
                { moduleKey: key, options, linked: true,
                    shape: shapeOf({ ...one, summary: kept }) },
                cacheVersion), key === undefined ? undefined : { needs: key });
            // Read before the record is put over.
            const summary = rt.summaryKept(one);
            const put = (summary instanceof Promise ? summary.then(again)
                : Promise.resolve(again(summary))).then(left, notKept);
            if (codeShared !== null)
            {
                relinkPuts.push(put);
            }
        }
    };
    /**
     * Publishes one region whose module is instantiated, at once or when its
     * turn comes (`publishOn`): a relinked one moves to its function there
     * (`relinkOne`), any other is published from it (`applyBuilt`). A batch
     * emitted here or on a worker, a relink and a store hit all end here.
     *
     * @param {any} one @param {Uint32Array} words  its translation @param {number} at
     * @param {WebAssembly.Instance} instance
     * @param {Waiting['relink']} [relink]  where the store keeps a relinked module
     * @returns {number} 1 when a region was published, 0 otherwise
     */
    const place = (one, words, at, instance, relink)=>{
        if (relink !== undefined)
        {
            relinkOne(one, words, at, instance, relink);
            return 0;
        }
        const published = applyBuilt(one, words, at, instance);
        rt.former?.releaseBlocks(one.region);
        return published;
    };

    /**
     * A batch's regions to publish a credit's worth a call (`publishOn`). A
     * store hit whose module this run has not instantiated waits for it to be
     * compiled off this thread (`compileOn`), once for every hit naming it --
     * by its batch's key, or by itself for a module of its own.
     *
     * @param {Waiting[]} waiting
     * @param {number[]} [covers]  what the regions cover until they are published
     *     (`coveredOut`)
     */
    const publishLater = (waiting, covers = [])=>{
        // A translator's answer has its instance: nothing is to compile, and nothing kept of it.
        /** @type {Publishing['compile']} */
        let compile = NONE;
        /** Each module's exports to compile ahead. @type {Map<string | object, string[]>} */
        let named = NO_MODULES;
        /** @type {Publishing['compiled']} */
        let compiled = NO_MODULES;
        let alone = false;
        for (let i = 0; i < waiting.length; i++)
        {
            const { one, words, at, instance, source, bytes, relink } = waiting[i];
            alone ||= takesOver(waiting[i]);
            if (instance !== null || source === undefined || bytes === undefined)
            {
                continue;
            }
            if (named === NO_MODULES)
            {
                named = new Map();
                compiled = new Map();
            }
            let ahead = named.get(source);
            if (ahead === undefined)
            {
                named.set(source, ahead = []);
                // Compiled already by a runtime sharing the store.
                if (bytes instanceof WebAssembly.Module)
                {
                    compiled.set(source, bytes);
                }
                else
                {
                    (compile = compile === NONE ? [] : compile).push({ source, bytes, ahead });
                }
            }
            // One the program asked for, or one it runs that another executor relinked.
            if (relink === undefined || rt.entered.lately(one.entry))
            {
                ahead.push(exportOf(words, at));
            }
        }
        toPublish.push({ waiting, next: 0, ready: compile.length === 0, compile,
            started: compile === NONE ? NONE : [], compiled,
            instances: compiled === NO_MODULES ? NO_MODULES : new Map(), covers, alone });
        queueMicrotask(rt.sendNext);
    };

    /**
     * Starts compiling the modules of the first batch with any not started, a
     * credit's worth a call: `WebAssembly.compile` copies and hashes a module's
     * bytes on this thread before it lets go, a dozen milliseconds for a
     * batch's modules started at once. The batch is ready once every one of
     * them is compiled.
     *
     * @returns {number} regions published: none
     */
    const compileOn = ()=>{
        const batch = /** @type {Publishing} */ (toPublish.find(one=>one.compile.length > 0));
        if (rt.workerClosed)
        {
            batch.compile.length = 0;
            batch.ready = true;
            return 0;
        }
        const left = rt.holding() ? rt.creditNow() : Infinity;
        if (left <= 0)
        {
            counts.heldBack++;
            rt.resumeWanted = true;
            return 0;
        }
        const until = performance.now() + left;
        while (batch.compile.length > 0)
        {
            const { source, bytes, ahead } = /** @type {Publishing['compile'][number]} */ (
                batch.compile.shift());
            counts.compiledApart++;
            // A module the store reads in place is read again and compiled inside that read.
            batch.started.push((bytes instanceof Uint8Array
                ? turning(WebAssembly.compile(
                    /** @type {Uint8Array<ArrayBuffer>} */ (bytes)))
                : bytes.start())
                .then(module=>rt.compiledAhead(module, ahead))
                .then(module=>{
                    compiledBytes.set(module, bytes.length);
                    batch.compiled.set(source, module);
                    const key = source instanceof Cut ? source.key : source;
                    if (typeof key === 'string')
                    {
                        share(key, module, bytes.length);
                    }
                }, (/** @type {unknown} */ e)=>{
                    const key = source instanceof Cut ? source.from : source;
                    const store = rt.storeHere();
                    if (e instanceof WebAssembly.CompileError && typeof key === 'string'
                        && store !== null)
                    {
                        rt.spoiled(store, key, e);
                    }
                    refused.batch = (refused.batch ?? 0) + 1;
                    refused[`batch: ${String(e).slice(0, 120)}`] = 1;
                    batch.compiled.set(source, null);
                }));
            if (performance.now() >= until)
            {
                break;
            }
        }
        if (batch.compile.length > 0)
        {
            rt.resumeWanted = true;
            return 0;
        }
        Promise.all(batch.started).then(()=>{
            batch.ready = true;
            rt.sendNext();
        });
        return 0;
    };

    /**
     * The instance of a store hit's module, made as the first region naming it
     * is published: made as each was compiled, a batch's modules were all
     * instantiated in the turn the last compile came back.
     *
     * @param {Publishing} batch @param {string | object | undefined} source
     * @param {boolean} relinked  another executor's relink: no new translation
     * @returns {WebAssembly.Instance | null}
     */
    const instanceFor = (batch, source, relinked)=>{
        if (source === undefined)
        {
            return null;
        }
        let made = batch.instances.get(source);
        if (made === undefined)
        {
            const module = batch.compiled.get(source) ?? null;
            made = module === null ? null : instantiate(module);
            batch.instances.set(source, made);
            if (made !== null)
            {
                noteTaken(made);
            }
            if (made !== null && (typeof source === 'string' || source instanceof Cut))
            {
                moduleLive(made, source instanceof Cut ? source.key : source, !relinked);
            }
        }
        return made;
    };

    /**
     * Publishes the batches `toPublish` holds from where it stopped, while
     * the first is ready, until they are all published or the call has taken
     * the credit; then the next batch may go.
     *
     * @returns {number} regions published
     */
    const publishOn = ()=>{
        const left = rt.holding() ? rt.creditNow() : Infinity;
        if (left <= 0 && !rt.workerClosed)
        {
            counts.heldBack++;
            rt.resumeWanted = true;
            return 0;
        }
        const until = performance.now() + left;
        let published = 0;
        let any = false;
        while (toPublish[0]?.ready === true)
        {
            const batch = toPublish[0];
            // The machine gone, nothing is published.
            const end = rt.workerClosed ? batch.next : batch.waiting.length;
            for (; batch.next < end; batch.next++)
            {
                if (any && performance.now() >= until)
                {
                    counts.publishedInPart++;
                    rt.resumeWanted = true;
                    return published;
                }
                any = true;
                const entry = batch.waiting[batch.next];
                const { one, words, at, relink, keep } = entry;
                keepBuilt(one, words, at, keep);
                const instance = entry.instance
                    ?? instanceFor(batch, entry.source,
                        (words[at + FLAGS] & LINKED) !== 0);
                const stands = instance === null ? 0 : place(one, words, at, instance, relink);
                published += stands;
                if (instance === null && relink === undefined)
                {
                    // Its module was none, or the engine would not take it: made without.
                    askAgain(one);
                }
                // One that does not stand waits to be asked for again (`askAgain`).
                stands > 0 && rt.firstDone(one);
            }
            uncoverKeys(batch.covers);
            // Together: until then a relink's are looked at to know that it is out (`relinkOut`).
            batch.waiting.forEach(waitingUsed.give);
            toPublish.shift();
        }
        // The asks owed while they waited: as after a batch the store answered
        // whole, the next goes after this turn.
        queueMicrotask(rt.sendNext);
        return published;
    };

    /** One of a batch had no room for its tables: a candidate is asked for again, a region that
     * runs goes on as it is and is wanted still. @param {any} one @returns {undefined} */
    const madeWithRoom = one=>{
        const { replaces } = one;
        if (replaces === undefined)
        {
            rt.askWithRoom(one.region.entry, one.entryTop);
        }
        else if (one.copying === true)
        {
            (one.copies === true && replaces.copies !== true ? rt.copiesWanted
                : rt.flatWanted).add(replaces);
        }
    };
    /** @param {unknown} _ @param {any[]} ones @returns {null} */
    const allWithRoom = (_, ones)=>{
        ones.forEach(madeWithRoom);
        return null;
    };
    /** @param {any} one */
    const readsOf = one=>one.region.reads ?? one.region.pages;
    /** @param {any} one */
    const jobAgain = one=>relinkJob(one.region, one, precisionJob(one));
    /** The first exports of a module, as many. @param {number} count */
    const exportsOf = count=>Array.from({ length: count }, (_, at)=>exportNameOf(at));
    /** @param {import('./emit-jobs.js').EmitJob[]} jobs */
    const emittedHere = jobs=>/** @type {NonNullable<typeof rt.emitter>} */ (rt.emitter)
        .emitBatch(jobs, emitLayout, found, emitOptions());
    /** @param {any[]} ones */
    const formedAndEmitted = ones=>emittedHere(/** @type {any[]} */ (ones.map(emitJob)));
    /** A batch without those there was no room to judge the record of (`accepted`).
     * @param {any[]} formed */
    const roomed = formed=>{
        let left = false;
        for (let i = 0; i < formed.length; i++)
        {
            if (formed[i].noTables === true)
            {
                madeWithRoom(formed[i]);
                left = true;
            }
        }
        return left ? formed.filter(one=>one.noTables !== true) : formed;
    };
    /** Whether a translator forms every one of a batch, as it does most batches.
     * @param {any[]} formed */
    const allFirst = formed=>{
        for (let i = 0; i < formed.length; i++)
        {
            if (formed[i].first !== true)
            {
                return false;
            }
        }
        return formed.length > 0;
    };
    /**
     * The publish half of a batch, when its store lookups are back (or at
     * once, without a store or with one that answers at once): the regions
     * the store held are instantiated and published, and the rest are
     * emitted -- on the worker if there is one, inline otherwise -- stored and
     * published.
     *
     * @param {any[]} formed
     * @param {any} store
     * @returns {number} regions published
     */
    const finishBatch = (formed, store)=>{
        formed = roomed(formed);
        if (rt.workerClosed)
        {
            // The machine went away while the store's bytes were in flight.
            return 0;
        }
        let published = 0;
        // Where the work here is bounded (`holding`), the hits wait for `publishOn`:
        // their modules compiled off this thread, then published a credit's
        // worth a call. A module compiled here held the thread for its whole
        // size, ten milliseconds for one of five megabytes.
        /** @type {Waiting[] | null} */
        const waiting = rt.holding() ? [] : null;
        for (let i = 0; i < formed.length; i++)
        {
            const one = formed[i];
            if (one.cached === null)
            {
                continue;
            }
            // A stored region is a function of its batch's module, instantiated
            // once for every region of it; a record with a module of its own
            // is that module alone.
            const { cut } = one;
            one.moduleKey = one.cached.moduleKey;
            // A cut is known by itself: its batch's key names a module with every region.
            const key = cut ? undefined : one.cached.moduleKey;
            const bytes = cut ? cut.bytes : key === undefined ? one.cached.module
                : one.moduleBytes;
            let instance = cut ? cut.instance ?? undefined : key === undefined ? undefined
                : one.batchInstance ?? batchInstances.get(key);
            one.batchInstance = undefined;
            if (waiting !== null)
            {
                // The guest runs before it is published; the entry holds the
                // instance found until then, as `batchInstance` did.
                one.waited = true;
                const entry = waitingOf(one, one.cached.words, 0, instance ?? null, undefined,
                    undefined);
                entry.source = cut ?? key ?? one;
                entry.bytes = bytes;
                waiting.push(entry);
                continue;
            }
            if (instance === undefined)
            {
                instance = instantiate(bytes, undefined, key) ?? undefined;
                if (instance !== undefined)
                {
                    noteTaken(instance);
                }
                if (instance !== undefined && cut)
                {
                    cut.instance = instance;
                }
                if (instance !== undefined && (cut || key !== undefined))
                {
                    // Another executor's relink taken up is no new code reached here.
                    moduleLive(instance, key, one.cached.linked !== true);
                }
            }
            if (instance !== undefined)
            {
                published += place(one, one.cached.words, 0, instance);
            }
        }
        if (waiting !== null && waiting.length > 0)
        {
            publishLater(waiting, cover(coverKeys(formed, 'stored')));
        }
        /** Those to be made; those a translator forms first, past them. @type {any[]} */
        const unbuilt = [];
        /** @type {any[]} */
        let firsts = allFirst(formed) ? formed : NONE;
        for (let i = 0; i < formed.length && firsts !== formed; i++)
        {
            const one = formed[i];
            if (one.first === true)
            {
                (firsts = firsts === NONE ? [] : firsts).push(one);
            }
            else if (one.cached === null)
            {
                // Built as the region's precision and the shape tests now say, whatever
                // they said when formed.
                Object.assign(one, precisionFlags(one.region, one.entryTop));
                one.loose = rt.loose;
                one.wrapped = !rt.readsChecked;
                one.flat = !rt.mapped;
                one.checked = checkedAt(one.region, one.entryTop);
                unbuilt.push(one);
            }
        }
        const translator = unbuilt.length + firsts.length > 0 ? freeTranslator() : null;
        if (firsts.length > 0 && translator?.words === undefined)
        {
            // The one they were kept for has gone. A region to form again runs on as it is.
            firsts.filter(one=>one.replaces === undefined).forEach(askAgain);
            return finishBatch(unbuilt, store) + published;
        }
        if (translator !== null)
        {
            const metas = firsts.length === 0 ? unbuilt
                : unbuilt.length === 0 ? firsts : [...unbuilt, ...firsts];
            // Keep the entries covered until publication, even while the worker is busy.
            /** @type {Pending} */
            const pending = { id: ++workerRequest, metas, store,
                at: performance.now(), first: firsts.length > 0 ? rt.askOf(firsts) : undefined,
                alone: rt.postingAlone,
                // Made anew while the program runs it.
                ahead: rt.postingAlone ? exportsOf(metas.length) : undefined,
                covers: cover(coverKeys(metas)) };
            for (const one of unbuilt)
            {
                one.waited = true;
                // Publication reads the summary. Only a retry needs blocks, replayed from
                // the original sources so writes during the wait still invalidate the job.
                const region = one.region;
                const summary = rt.summaryOf(region, one.entryTop);
                const { entry, hash, entries: starts, pages, reads, formable, sources, stops,
                    bases, bytes, read, looked } = region;
                one.region = { entry, hash, entries: starts, pages, reads, formable, sources,
                    stops, bases, bytes, summary, read, looked };
                one.formedRegion = undefined;
                rt.former?.releaseBlocks(region);
                // By its block starts: a region a record stands for answers them unformed.
                for (let i = 0; i < starts.length; i++)
                {
                    noteWay(starts[i], 'sent');
                }
            }
            const { given, transfer } = rt.pagesFor(unbuilt.length === 0 ? NONE
                : unbuilt.map(readsOf));
            rt.postBatch(translator, pending, {
                jobs: unbuilt.length === 0 ? NONE : unbuilt.map(jobAgain),
                ...given, form: formOptions,
            }, transfer);
            return published;
        }
        if (rt.emitter === null)
        {
            // The one they were formed for has gone: asked for again, as the firsts above.
            unbuilt.filter(one=>one.replaces === undefined).forEach(askAgain);
            return published;
        }
        if (unbuilt.length > 0)
        {
            // The batch in one module, as the worker would have made it; a
            // region the emitter fails on is named in the report and the
            // program runs on without it.
            const emittedAt = performance.now();
            const batch = rt.withTables(formedAndEmitted, allWithRoom, unbuilt, unbuilt);
            emittedHereMs += performance.now() - emittedAt;
            if (batch === null)
            {
                return published;
            }
            counts.emitMs += batch.emitMs;
            counts.encodeMs += batch.encodeMs;
            published += publishBatch(unbuilt, batch, null, store);
        }
        return published;
    };
    return {
        get emittedHereMs(){ return emittedHereMs; },
        set emittedHereMs(value){ emittedHereMs = value; },
        toPublish,
        uncompiled,
        keepWaiting,
        get workerRequest(){ return workerRequest; },
        set workerRequest(value){ workerRequest = value; },
        get regionsGathered(){ return regionsGathered; },
        set regionsGathered(value){ regionsGathered = value; },
        get modulePublishedAt(){ return modulePublishedAt; },
        publishBatch,
        applyRelink,
        withoutRefused,
        publishLater,
        relinkPuts,
        compileOn,
        publishOn,
        finishBatch,
        forgotten,
    };
}
