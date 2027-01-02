/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The runtime: what the core's cpu layer composes into its host.
 *
 * Candidates arrive from the host's interpreter (`noteHot`); `translatePending`
 * forms a region at each, emits them into one wasm module of up to
 * `batchRegions` functions sharing the memory import and the helpers,
 * instantiates it asynchronously and publishes every block start as an
 * entry. The host asks `entryOf(eip)` before each turn and `run`s the entry
 * with the slice's remaining budget; the region adds what it retired to the
 * layout's counter word, so the layer's instruction count needs nothing new.
 *
 * A store into a page holding translated code leaves `stale`; the page's
 * regions are dropped, and a page dropped too often is marked volatile and
 * never translated again. A region is stamped with its pages' generation at
 * formation and dropped at publication when an invalidation moved one of
 * them in between; one the guest ran past before its publication (its store
 * lookups out, its batch on the worker) is hashed again as well, since a page
 * with no code published on it moves no generation. So a batch never
 * publishes code for bytes that changed while it was being compiled.
 */

import { enteredLately } from './lately.js';
import { Exit, MARK_SHIFT, TIER_SLOT, enterRegion } from '../emit/module.js';
import { FrameFallback } from '../emit/module-options.js';
import { RANGE, SHAPE } from '../emit/exit-vectors.js';
import {
    FAR, HELD, MADE, PRECISION, RARE, STACK_FRAME_MISS, FIXED_FRAME_MISS,
} from '../emit/exit-vectors.js';
import { trimBodyBuffers } from '../wasm/encoder.js';
import { leaveWorkspace, placeWorkspaceIn } from '../emit/workspace.js';
import { runReach } from './layout.js';
import { PageFlag } from './pages.js';
import { resetBlockCounts } from './block-profile.js';
import { baseState, join } from './state.js';
import { seedRecords } from './cache.js';
import { createDiagnostics } from './diagnostics.js';
import { createEntered } from './entered.js';
import { countMetCode } from './met-code.js';
import { createKnownCode } from './known-code.js';
import { createMadeLog } from './made-log.js';
import { createVariants } from './variants.js';
import { COUNT } from './met-rows.js';
import { EXIT_BACK, EXIT_FIRST, EXIT_HELD, EXIT_LAST, EXIT_TOPS, HEATS, MISSES, createQueue }
    from './queue.js';
import { bucketOf } from './candidates.js';
import { createRegions } from './regions.js';
import { createCodeWrites } from './code-writes.js';
import { WORK_INSTRUCTIONS_PER_MS, createModules } from './modules.js';
import { createTranslators } from './translators.js';
import { createStore } from './store.js';
import { createPublish } from './publish.js';
import { createTableRoom } from './table-room.js';
import { createRelink } from './relink.js';
import { createFirstAsked } from './first-asked.js';
import { hasX87 } from './summary-words.js';
import { createForming } from './forming.js';
import { CallStack } from './state-places.js';
import { Rounds, Turn } from '../interp-wasm.js';

// The translation worker's file, which a host opens for a pool of its own.
export { translatorWorkerUrl } from './translators.js';

/** Exit codes by number, as the region functions answer them. */
const KINDS = /** @type {ExitKind[]} */ (
    ['untranslated', 'budget', 'trap', 'halt', 'fault', 'stale', 'interpreted',
        // `RETURNED` goes to a region's own wasm call, never to the host; were it
        // to arrive, the state block is whole and the run goes on at its EIP.
        'untranslated', 'watch']);

/** @typedef {import('../../../core/src/layers/cpu/engine.js').Runtime} Runtime */
/** @typedef {import('../../../core/src/layers/cpu/engine.js').ExitKind} ExitKind */
/** @typedef {import('../emit/region.js').X87Precision} X87Precision */
/** @typedef {import('./state.js').RegionRecord} RegionRecord */
/** @typedef {import('./state.js').Placed} Placed */
/** @typedef {import('./state.js').Held} Held */
/** @typedef {import('./state.js').Pending} Pending */
/** @typedef {import('./state.js').Translator} Translator */
/** @typedef {import('./state.js').Waiting} Waiting */
/** @typedef {import('./state.js').Publishing} Publishing */
/** @typedef {import('./state.js').Lookup} Lookup */
/** @typedef {import('./state.js').Forming} Forming */
/** @typedef {import('./standing-region.js').SummedRegion} SummedRegion */

/** An address no program has code at: a page Windows keeps. */
const NOWHERE = 0xffffffff;
/** The steps of the translator an address is given to have its entry (`translateAt`): a relink's
 * or another region's may come before its own. */
const FIRST_STEPS = 64;
/** The modules made for it after which it is taken to have none until its page is written. */
const FIRST_MODULES = 4;

/**
 * What forms and emits on this thread (`emit-built.js`), null where nothing does: that is the
 * translators' alone then, and what is asked for with none free waits for one.
 * @typedef {typeof import('./emit-built.js') | null} OwnEmitter
 */

/** Asked of a region where none is formed: what its summary says. @param {SummedRegion} region */
const toldSummary = region=>/** @type {import('./standing-region.js').RegionSummary} */ (
    region.summary);
/** @param {SummedRegion} region */
const toldX87 = region=>hasX87(toldSummary(region));

/**
 * @param {OwnEmitter} emitter
 * @param {Parameters<typeof baseState>[0]} env
 * @returns {Runtime & { pages: import('./pages.js').PageTable }}
 */
export function createRuntimeBy(emitter, env){
    const rt = /** @type {import('./state.js').State} */ (baseState(env));
    join(rt, { emitter, usesX87: emitter?.usesX87 ?? toldX87,
        summaryOf: emitter?.summaryOf ?? toldSummary });
    if (emitter === null && rt.settings.translateFirst)
    {
        throw new Error('cork: translateFirst emits on the thread that runs the code, which has'
            + ' no emitter here');
    }
    const { layout, settings, codeShared, pages, table, resumable, entries, view,
        counterWord, profiling, rangeParam } = rt;
    if (settings.watchWrites?.length)
    {
        if (!env.writeWatch)
        {
            throw new Error('cork: watchWrites needs a host that records stores');
        }
        for (const { address, length } of settings.watchWrites)
        {
            pages.markRange(address, length, PageFlag.WATCH | PageFlag.WRITTEN);
        }
    }
    let workspaceOf = settings.run;
    if (workspaceOf !== undefined)
    {
        placeWorkspaceIn(workspaceOf);
    }
    // A field can hold a double in place once the total outgrows a small integer.
    const translated = { retired: 0, all: 0, last: counterWord() };
    /** All the counter word counted, translated or not. At each run, not as a report asks: the
     * word begins again every 2^32 instructions, a few seconds of a program.
     * @param {number} word */
    const countAll = word=>{
        translated.all += (word - translated.last) >>> 0;
        translated.last = word;
    };
    /** The turns in wasm (`run_turn.rs`), which count what they retire themselves, once the tier
     * has them. @type {import('../../../core/src/layers/cpu/engine.js').RegionTurns | null} */
    let turns = null;
    /** A word of theirs. @param {number} word  of `Turn` */
    const turnWord = word=>view().getUint32((turns?.at ?? 0) + word, true);
    /** @param {number} word */
    const turnSum = word=>(turns === null ? 0 : view().getFloat64(turns.at + word, true));
    /** The same as the translator was last asked: read anew it is a number on the heap, and who
     * looks each time whether its turn has come asks a hundred times a frame. */
    let retiredThen = 0;
    const countRetired = ()=>{
        retiredThen = translated.retired + turnSum(Turn.TRANSLATED);
    };
    join(rt, { get corkRetired(){ return translated.retired + turnSum(Turn.TRANSLATED); },
        get retiredThen(){ return retiredThen; },
        /** How many turns were made in wasm. */
        turnsMade: ()=>(turns === null ? 0 : turnWord(Turn.TURNS)),
        allRetired(){
            if (turns !== null)
            {
                return translated.all + turnSum(Turn.ALL)
                    + ((counterWord() - turnWord(Turn.LAST)) >>> 0);
            }
            countAll(counterWord());
            return translated.all;
        } });
    // The parts, each made over what the base and the parts before it hold (a part reads
    // what a later one makes through the state, when it runs).
    const { noteStall, stretches, exits, untranslatedBy, interpretedAt, forcedStep, refusedFirst,
        counters, counts, figures, diagnostics
    } = join(rt, createDiagnostics(rt));
    const { candidates, enqueue, barrenHas, met, exitTargets, exitWays, bornAt,
        overdue
    } = join(rt, createQueue(rt));
    join(rt, createTableRoom(rt, env.onNoTables));
    join(rt, createModules(rt));
    let windowBegan = rt.nowMs();
    join(rt, { madeLog: settings.madeLog
        ? createMadeLog(rt.nowMs, entry=>rt.entered.ever(entry), settings.madeLog === 'rows')
        : null });
    join(rt, { entered: createEntered({ layout, buffer: ()=>rt.memory.buffer,
        everyMs: settings.enteredMs, heldModules: rt.heldModules,
        spansOf: record=>rt.facts.spans(record.facts),
        due: ()=>{
            if (codeShared !== null)
            {
                return codeShared.endWindow(settings.enteredMs);
            }
            const over = rt.nowMs() - windowBegan >= settings.enteredMs;
            windowBegan = over ? rt.nowMs() : windowBegan;
            return over;
        } }) });
    const { heldOnEntry, closedIn, copiesWanted } = join(rt, createRegions(rt));
    const { readsFaulted, precisionMissed, floatMissed, heldMissed, shapeMissed, stackCodeSeen,
        frameMissed, watchable, untestedFrom
    } = join(rt, createVariants(rt, env.onStackChecks, env.onFramesMapped, env.settled));
    const { liftVolatile, invalidatePage, storeIntoBlock, translatable, stored,
        codeWritten, tellOthers, pageAsked,
        takeWrites, markWritten, takeCodeWrites, pageClosed, codeWaits, codeWaitsAt, switchesTaken,
        noteStack } = join(rt, createCodeWrites(rt));
    const { openTranslator, coveredOut, attachTranslator, detachTranslator,
        closeTranslators
    } = join(rt, createTranslators(rt));
    join(rt, { former: emitter === null ? null : emitter.createOwnForming(rt) });
    const { flushStore, endStore, seenWith } = join(rt, createStore(rt));
    join(rt, createPublish(rt, env.onPublished));
    join(rt, createRelink(rt));
    const knownCode = createKnownCode(rt);
    join(rt, { knownCode, metCode: null });
    for (let n = 0; n < settings.translators; n++)
    {
        openTranslator();
    }
    join(rt, createFirstAsked(rt));
    const { translateNow } = join(rt, createForming(rt));

    /**
     * How many of its bytes the space's run holds now (`inRun`): a read past them leaves for
     * the interpreter. It only rises, and nothing is translated again for it.
     *
     * @param {number} bytes
     */
    const runTop = bytes=>view().setUint32(/** @type {number} */ (layout.runTop),
        runReach(bytes), true);
    if (layout.runTop !== undefined)
    {
        runTop(/** @type {number} */ (layout.runSize));
    }

    // The run loop's own: what the tier has retired in place of misses, all told, once it
    // is installed (not the translator's share); the misses noted since the last decay;
    // the untranslated exits' vectors by name; the one exit record every run rewrites;
    // and when the block profile starts over.
    /** @type {(() => number) | null} */
    let tierEntered = null;
    // Where the last run left held, -1 for none, and the stores into code told of by then.
    let heldAt = -1;
    /** The mark of the flat region the last run left by at an access (`regionMark`), or 0. */
    let missedBy = 0;
    /** The same of the run that left held at `heldAt`. */
    let heldBy = 0;
    let heldStores = 0;
    /** The count of instructions as it left: another by the next run, and what it left for is
     * past. */
    let heldCount = 0;
    /** `heldAt` as the rounds began, where the next region's leaving is to be held to it. */
    let heldBefore = -1;
    /** The region the last run's budget ended in, null where it left otherwise.
     * @type {import('./state.js').RegionRecord | null} */
    let endedIn = null;
    /** @type {Record<number, keyof typeof untranslatedBy>} */
    const VECTOR_NAMES = { 0: 'bare', [HELD]: 'held', [PRECISION]: 'precision', [SHAPE]: 'shape',
        [RANGE]: 'range', [MADE]: 'made', [RARE]: 'rare', [STACK_FRAME_MISS]: 'stackFrame',
        [FIXED_FRAME_MISS]: 'fixedFrame' };
    /** Whether the layout is a space's past 4 GiB, whose blocks a run may leave between (`FAR`). */
    const wide = layout.space !== undefined;
    /** @type {import('../../../core/src/layers/cpu/engine.js').ExitRecord} */
    const exit = { retired: 0, kind: 'untranslated', vector: 0, staleAt: 0, staleSize: 0 };
    let profileResetAt = import.meta.BOTTLIFY_DIAGNOSTICS !== false && profiling
        && settings.blockProfileFrom > 0
        ? performance.now() + settings.blockProfileFrom * 1000 : null;
    const emptyBatch = Promise.resolve(0);
    /** Gives back a shared relink, after pending publications have had their turn. */
    const relinkEnds = ()=>rt.relinkEnded();
    /** What `translatePending` does, for this thread's own asks, which wait for no answer.
     * @returns {number} regions published */
    const translateOnce = ()=>{
        try
        {
            countRetired();
            liftVolatile();
            if (rt.entered.step())
            {
                // Which modules ran in it, for the order they go in where memory is short.
                rt.readMarks();
            }
            rt.askFlat();
            rt.evictCold();
            const count = translateNow();
            (count > 0 || rt.relinkPending()) && queueMicrotask(relinkEnds);
            return count;
        }
        catch (e){
            rt.relinkEnded();
            throw e;
        }
    };
    /** A step of it for this thread's own asks. One that throws is asked for again by the next. */
    rt.translateSoon = ()=>{
        if (rt.runtimeApi !== null)
        {
            try
            {
                translateOnce();
            }
            catch {
                // As `translatePending`'s callers here passed it over.
            }
        }
    };
    const depthAt = layout.regs + CallStack.DEPTH;
    /**
     * Enters a region above the guest calls that wait now: a handler of the program's trap may
     * run more of it while some do (`trapDepth`). None of those is this one's to answer, so an
     * address no code lies at stands over them. What leaves for the host through calls that wait
     * leaves their places on the stack, which go here.
     *
     * @param {import('./entries.js').EntryFunction} fn @param {number} label
     * @param {number} budget @param {number} index  its place in the function table, or -1
     * @returns {number} the exit code
     */
    const enterAbove = (fn, label, budget, index)=>{
        const waiting = view().getInt32(depthAt, true);
        if (turns !== null)
        {
            try
            {
                return turns.enter(label, budget, index) >>> 0;
            }
            catch (e){
                view().setInt32(depthAt, waiting, true);
                throw e;
            }
        }
        if (waiting > 0)
        {
            view().setUint32(layout.regs + CallStack.STACK + waiting * 4, NOWHERE, true);
            view().setInt32(depthAt, waiting + 1, true);
        }
        try
        {
            const code = enterRegion(fn, label, budget, view(), layout, rangeParam,
                rt.doorstep(), index) >>> 0;
            if (code !== Exit.RETURNED)
            {
                return code;
            }
            // It went there itself: answered as a call is, it leaves as code that is not
            // translated does (`writeCarried`).
            const data = view();
            const origin = /** @type {number} */ (layout.origin);
            const left = data.getInt32(layout.regs + CallStack.BUDGET, true);
            data.setInt32(layout.counter, data.getInt32(layout.counter, true)
                + data.getInt32(origin, true) - left, true);
            data.setInt32(origin, left, true);
            data.setUint32(layout.eip, NOWHERE, true);
            return Exit.UNTRANSLATED;
        }
        finally
        {
            view().setInt32(depthAt, waiting, true);
        }
    };
    /** By how much more a block inside a region is met at a further top before it has a region
     * of its own there: the function it is in is met as often, first, and holds it. */
    const INNER = 2;
    /** How often the interpreter meets any code before it is asked for: a count of a byte tells it
     * twice over (`INNER`), and never `missThreshold`, which is of the exits of translated code. */
    const ARRIVALS = Math.min(64, settings.missThreshold);
    /**
     * How often an address is met at a top it has no entry for before a region is asked for:
     * once where none runs at any top, and as often as any code where one does, as a program
     * calls a function at every depth of its stack now and then. A block of the function in
     * reach first would have a region beside the function's.
     * @param {number} eip
     */
    const arrivalsAt = eip=>{
        const held = entries.heldAtSomeTop(eip);
        return held < 0 ? 1 : ARRIVALS
            * (rt.recordOf.get(held)?.entry === eip && !entries.isBlocked(eip) ? 1 : INNER);
    };
    /**
     * Has the regions that hold the block in a loop with no way in formed again with copies of
     * it to enter. One entered only in the middle of a block, where a run once left and no jump
     * goes, held its loop for the interpreter to run to the end.
     * @param {number} start
     */
    const waysInWanted = start=>closedIn.of(start).forEach(record=>copiesWanted.add(record));
    /** @param {number} eip @param {number} top @param {number} hotness */
    const note = (eip, top, hotness)=>{
        if (!settings.translate)
        {
            return;
        }
        rt.noteComing(eip);
        if (candidates.flying(eip, top & 7))
        {
            if (!overdue(candidates.flyingSince(eip, top & 7)))
            {
                return;
            }
            candidates.land(eip, top & 7);
        }
        if (candidates.heatOf(eip, top & 7) >= 0)
        {
            // Noted again while it waits: the layer saw it run more, so
            // it moves up a bucket.
            candidates.enqueue(eip, top & 7, bucketOf(hotness));
            return;
        }
        if (hotness >= ARRIVALS && closedIn.has(eip)
            && entries.entryOf(eip, top & 7) < 0)
        {
            waysInWanted(eip);
        }
        // A block closed in a live region's loop is that region's, formed
        // again with copies should translated code keep leaving for it, or the
        // interpreter keep running it (`waysInWanted`). A
        // block of a region formed and not yet published has its entry
        // once it is: queued, a batch took it, found it covered and dropped
        // it, and the interpreter noted it again - a .NET runtime's load
        // spent a seventh of the engine thread over a window so.
        if (entries.entryOf(eip, top & 7) >= 0 || barrenHas(eip, top & 7)
            || !translatable(eip) || closedIn.has(eip)
            || coveredOut(eip, top & 7))
        {
            return;
        }
        enqueue(eip, top & 7, hotness);
    };
    /**
     * What a region left for, answered: what it retired of its budget, whether anything ran
     * between the one before and it, the count as it left, and where the one before left held
     * (`heldAt`), -1 for nowhere.
     *
     * @param {number} entry @param {number} code @param {number} budget
     * @param {number} retired @param {boolean} moved @param {number} after
     * @param {number} leftHeld
     */
    const regionLeft = (entry, code, budget, retired, moved, after, leftHeld)=>{
        const leftBy = heldBy;
        heldAt = -1;
        const left = KINDS[code & 0xff] ?? 'untranslated';
        // An untranslated exit's vector past every other is a far exit's (`FAR`), kept
        // where a store into code made it `stale`; a fault's vector is its own. Only a
        // space past 4 GiB has one.
        const far = wide && code >>> 8 >= FAR && (left === 'untranslated' || left === 'stale');
        if (far)
        {
            // Left for another code block of a space: the high half
            // the region's RIP could not say is the vector's (`FAR`).
            view().setUint32(layout.eip + 4, (code >>> 8) - FAR, true);
            if (layout.previousIp >= 0)
            {
                view().setUint32(layout.previousIp + 4, (code >>> 8) - FAR, true);
            }
        }
        // A call the spent budget kept from being made leaves as a call out of
        // translated code does, at its target (`callAndReturn`): the slice's
        // end, not a target with nothing translated. It was counted as that,
        // and a hot function met at every slice's end led the list of misses.
        const kind = left === 'untranslated' && code >>> 8 === 0 && retired >= budget
            && retired > 0 && entries.entryOf(view().getUint32(layout.eip, true),
            view().getUint8(layout.x87Top)) >= 0 ? 'budget' : left;
        exits[kind]++;
        endedIn = null;
        kind === 'budget' && noteEnded();
        if (leftHeld >= 0 && !moved && retired === 0 && kind === 'untranslated')
        {
            // Nothing run since: the host's own interpreter takes the instruction. By the
            // count, as two blocks of a loop that each leave at their start retire nothing.
            heldAt = leftHeld;
        }
        else if (leftHeld >= 0 && kind !== 'fault' && kind !== 'stale'
            && pages.staleSize() === 0)
        {
            for (const record of heldMissed(leftHeld, leftBy))
            {
                api.noteHot(record.entry, record.entryTop, 256);
            }
        }
        if (kind === 'untranslated')
        {
            untranslatedBy[far ? 'far' : VECTOR_NAMES[code >>> 8] ?? 'other']++;
        }
        if (kind === 'untranslated' && code >>> 8 === PRECISION)
        {
            precisionMissed(view().getUint32(layout.eip, true));
        }
        else if (kind === 'untranslated' && code >>> 8 === RANGE)
        {
            floatMissed(view().getUint32(layout.eip, true));
        }
        else if (kind === 'untranslated' && code >>> 8 === SHAPE)
        {
            const record = shapeMissed(view().getUint32(layout.eip, true),
                view().getUint8(layout.x87Top));
            if (record !== null)
            {
                // Its code is hot: formed again, checked, with the next batch.
                api.noteHot(record.entry, record.entryTop, 256);
            }
        }
        else if (kind === 'untranslated'
            && (code >>> 8 === STACK_FRAME_MISS || code >>> 8 === FIXED_FRAME_MISS))
        {
            const mask = code >>> 8 === STACK_FRAME_MISS ? 1 : 2;
            for (const record of frameMissed(view().getUint32(layout.eip, true), mask))
            {
                api.noteHot(record.entry, record.entryTop, 256);
            }
        }
        else if (kind === 'untranslated' && !far)
        {
            if (code >>> 8 === HELD && retired === 0)
            {
                const split = heldOnEntry(entry);
                if (split)
                {
                    api.noteHot(split.entry, split.entryTop, 256);
                }
            }
            if (code >>> 8 === HELD)
            {
                heldAt = view().getUint32(layout.eip, true);
                heldBy = missedBy;
                heldStores = counts.codeStores;
                heldCount = after;
            }
            // A rare case is no candidate either: the block it left has its entry.
            api.missAt(view().getUint32(layout.eip, true), view().getUint8(layout.x87Top),
                code >>> 8 === HELD || code >>> 8 === RARE);
        }
        // Looked at whatever the run left by: a rep that stored into code and
        // ran out of budget on a later page in bulk leaves by the budget, and
        // the run that finishes it stores no code of its own.
        if (wide)
        {
            exit.staleSize = 0;
        }
        if (kind === 'stale' || pages.staleSize() !== 0)
        {
            // Every page the run's stores into code reached, from the
            // lowest of them to the highest, in the window: this block's
            // code goes here, another block's runtime is told by the host.
            const address = pages.staleAddress();
            const size = pages.staleSize();
            pages.clearStale();
            storeIntoBlock(address, size);
            tellOthers(address, size);
            if (wide)
            {
                exit.staleAt = address;
                exit.staleSize = size;
            }
        }
        exit.retired = retired;
        exit.kind = kind;
        exit.vector = code >>> 8;
        return exit;
    };
    /** Where a table's rows lie, for the rounds: a page of an array of its own is not theirs.
     * @param {Int32Array} words @param {number} at @param {import('./met-rows.js').MetRows} rows */
    const placeRows = (words, at, { table: { pages: of } })=>{
        for (let k = 0; k < 2; k++)
        {
            words[at + k] = of.length > k && !(of[k].buffer instanceof ArrayBuffer)
                ? of[k].byteOffset : 0;
        }
    };
    /** The region a slice's budget ended in: for who times slices (`notePace`), and counted. */
    const noteEnded = ()=>{
        endedAt(entries.entryOf(view().getUint32(layout.eip, true),
            view().getUint8(layout.x87Top)));
    };
    /** @param {number} entry  the region's, none's as no region has it */
    const endedAt = entry=>{
        endedIn = rt.recordOf.get(entry) ?? null;
        if (endedIn !== null)
        {
            counts.sliceEnds[rt.mapped || (endedIn.frameFallback ?? 0) & FrameFallback.TABLE
                ? 'table' : 'flat']++;
            if (endedIn.anyTop !== true)
            {
                counts.x87Ends[endedIn.floats ? 'floats' : endedIn.narrow ? 'single'
                    : endedIn.wide ? 'wide' : 'tested']++;
            }
        }
    };
    /** Rounds ended, whoever called for them. */
    const roundsOver = ()=>{
        missedBy = /** @type {NonNullable<typeof turns>} */ (turns).words[Rounds.MARK];
        endedIn = null;
    };
    /** What the rounds answered in wasm, counted with the other exits: before these are read. */
    const foldExits = ()=>{
        const words = turns?.words;
        if (words === undefined)
        {
            return;
        }
        exits.untranslated += words[Rounds.BARE] >>> 0;
        untranslatedBy.bare += words[Rounds.BARE] >>> 0;
        exits.budget += words[Rounds.SPENT] >>> 0;
        exits.interpreted += words[Rounds.WENT] >>> 0;
        words[Rounds.WENT] = 0;
        words[Rounds.BARE] = 0;
        words[Rounds.SPENT] = 0;
    };
    /** One of a slice whole in wasm, counted as the host counts its own.
     * @param {number} entry @param {number} ran @param {number} interpreted @param {number} took */
    const sliceEnded = (entry, ran, interpreted, took)=>{
        entry >= 0 && endedAt(entry);
        if (took > 0)
        {
            wholeTook[0] = took;
            rt.regionPace?.slice(entry >= 0 ? endedIn : null, wholeTook, ran, interpreted, 0);
        }
        endedIn = null;
    };
    const wholeTook = new Float64Array(2);
    const takeEnds = ()=>turns?.ends.take(sliceEnded);
    join(rt, { foldExits, takeEnds, callsRead: ()=>turns?.calls ?? null });
    /** @type {Runtime & { pages: import('./pages.js').PageTable }} */
    const api = {
        pages,
        /** The record of the region an entry is in, for a reader: what it keeps while it runs.
         * @param {number} entry */
        recordOf: entry=>rt.recordOf.get(entry),
        entryOf(eip, top = 0){
            if (wide && rt.loose && view().getUint32(layout.regs + 4 * 8 + 4, true) !== 0)
            {
                // A stack past 4 GiB in a space: moved there by the host or the
                // interpreter, or by translated code, which left at once. Before the entry is
                // found: the regions that test no stack go, the one at `eip` among them.
                stackCodeSeen('stackFar', 'a stack past 4 GiB');
            }
            const entry = entries.entryOf(eip, top);
            if (entry < 0 && entries.elsewhere(eip))
            {
                // A region exists here for another top, or holds a block here
                // it cannot enter itself (an x87 block with no known state, or
                // one cut for a second top): one for this top is a candidate, as hot
                // as the machine keeps standing here (`arrivalsAt`).
                const heat = met.add(eip, top & 7, HEATS);
                if (heat >= arrivalsAt(eip) * rt.heatWanted())
                {
                    note(eip, top, heat);
                }
            }
            return entry;
        },
        run(entry, budget){
            // Counted there: the heat a relink weighs by.
            const { fn, label, table: index } = entries.enter(entry);
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && profileResetAt !== null
                && performance.now() >= profileResetAt)
            {
                profileResetAt = null;
                resetBlockCounts(view(), layout);
                // The exits are counted over the same window as the blocks.
                foldExits();
                for (const name of /** @type {(keyof typeof exits)[]} */ (Object.keys(exits)))
                {
                    exits[name] = 0;
                }
                for (const name of /** @type {(keyof typeof untranslatedBy)[]} */ (
                    Object.keys(untranslatedBy)))
                {
                    untranslatedBy[name] = 0;
                }
                exitTargets.clear();
                exitWays.clear();
            }
            // One record, rewritten per run: a call-heavy program leaves
            // and re-enters per call, and an object per leave was the
            // collector's share of the cost.
            // As it is entered: a trap on the way may bring the tier, and its turns with it.
            const inWasm = turns !== null;
            const before = inWasm ? 0 : counterWord();
            const tierBefore = inWasm || tierEntered === null ? 0 : tierEntered();
            // A region left held before this run, and what was run since stored into
            // no code: the window it left for was one it did not reach (`heldMissed`),
            // unless this run ends in the fault it was left for.
            const leftHeld = heldAt >= 0 && counts.codeStores === heldStores ? heldAt : -1;
            const answer = enterAbove(fn, label, budget, index);
            missedBy = answer >>> MARK_SHIFT;
            const after = inWasm ? 0 : counterWord();
            const retired = inWasm ? turnWord(Turn.RETIRED) : (after - before) >>> 0;
            const moved = inWasm ? turnWord(Turn.MOVED) !== 0 : before !== heldCount;
            if (!inWasm)
            {
                turns === null && countAll(after);
                translated.retired += tierEntered === null ? retired
                    : retired - ((tierEntered() - tierBefore) >>> 0);
            }
            return regionLeft(entry, answer & (1 << MARK_SHIFT) - 1, budget, retired, moved, after,
                leftHeld);
        },
        /**
         * What the next rounds made in wasm (`run_slice.rs`) go by. `stacks`: esp is to lie on its
         * thread's stack; `until`, `most`: how much may be interpreted, and in how many
         * stretches; `noted`, `due`: something waits to be translated, once so much more is.
         * @param {boolean} stacks @param {number} until @param {number} most
         * @param {boolean} noted @param {number} due */
        readyRounds(stacks, until, most, noted, due){
            const words = /** @type {Int32Array} */ (turns?.words);
            words[Rounds.MAP] = entries.mapAt();
            words[Rounds.LOOKED] = 0;
            words[Rounds.STACKS] = stacks ? 1 : 0;
            words[Rounds.TOLD] = heldAt >= 0 ? 1 : 0;
            words[Rounds.UNTIL] = until;
            words[Rounds.MARK] = missedBy;
            words[Rounds.STRETCHES] = most;
            words[Rounds.NOTED] = noted ? 1 : 0;
            words[Rounds.DUE] = due;
            words[Rounds.MISSES] = Math.min(settings.missThreshold * rt.heatWanted(), 2 ** 31 - 1);
            placeRows(words, Rounds.TARGETS, exitTargets);
            placeRows(words, Rounds.MET, met);
            heldBefore = heldAt >= 0 && counts.codeStores === heldStores ? heldAt : -1;
        },
        /**
         * Rounds of a slice made in wasm, null where they are not: a `Round`, and what they told
         * in `roundWords`. `left`: of the budget; `work`: the work word as last read; `putOff`:
         * another executor's ask, to the next exit.
         * @param {number} left @param {boolean} jumped @param {number} work
         * @param {boolean} putOff */
        rounds(left, jumped, work, putOff){
            const words = /** @type {Int32Array} */ (turns?.words);
            words[Rounds.LEFT] = left;
            words[Rounds.JUMPED] = jumped ? 1 : 0;
            words[Rounds.WORK] = work;
            words[Rounds.PUT_OFF] = putOff ? 1 : 0;
            const waiting = view().getInt32(depthAt, true);
            try
            {
                const why = /** @type {NonNullable<typeof turns>} */ (turns).rounds();
                roundsOver();
                return why;
            }
            catch (e){
                view().setInt32(depthAt, waiting, true);
                throw e;
            }
        },
        roundsOver,
        /** How many calls of translated code wait in wasm, and that put back as an error left them.
         * @param {number} [waiting] */
        callsWaiting(waiting){
            waiting === undefined || view().setInt32(depthAt, waiting, true);
            return view().getInt32(depthAt, true);
        },
        /** What a loop that runs slices itself and the host tell each other, null without one. */
        sliceWords: ()=>(profiling ? null : turns?.slices ?? null),
        /** The rounds' region spent the slice's budget. */
        roundEnded: noteEnded,
        /** What the rounds tell, null where there are none. */
        roundWords: ()=>(profiling ? null : turns?.words ?? null),
        /** The region the rounds stopped at, answered as `run` answers one. */
        roundLeft(){
            const words = /** @type {Int32Array} */ (turns?.words);
            const retired = words[Rounds.LAST] >>> 0;
            return regionLeft(words[Rounds.ENTRY], words[Rounds.ANSWER],
                words[Rounds.LEFT] + retired, retired, turnWord(Turn.MOVED) !== 0, 0, heldBefore);
        },
        /** Records one untranslated exit to `address` at `top`: the address
         * becomes a candidate of the translator's own once `missThreshold` of
         * them land there at that top. The count is per top, so a flood of
         * misses at a top that is already served never withholds the one that
         * is not; it is bounded and the coldest key makes room.
         * @param {number} address @param {number} [top]
         * @param {boolean} [held]  a region left it to the host on purpose (`HELD`)
         */
        missAt(address, top = 0, held = false){
            const at = top & 7;
            // One record a target, changed in place: a call into a page left
            // to the interpreter exits once a call, and a map read and write
            // for each of two counts was a tenth of the crossing.
            const target = exitTargets.rowFor(address, 0);
            const count = exitTargets.get(target, COUNT) + 1;
            exitTargets.set(target, COUNT, count);
            let tops = exitTargets.get(target, EXIT_TOPS) | 1 << at;
            // When: a loading phase's wait for a translation, or one that play
            // still pays. A whole millisecond is enough, and a clock read a
            // thousandth of the exits.
            if ((count & 1023) === 1)
            {
                const now = Math.round(performance.now() - bornAt) + 1;
                if (count === 1)
                {
                    exitTargets.set(target, EXIT_FIRST, now);
                }
                exitTargets.set(target, EXIT_LAST, now);
                // Left for a thousand times and translated: the host goes in there each time.
                tops = count > 1 && entries.entryOf(address, at) >= 0 ? tops | EXIT_BACK
                    : tops & ~EXIT_BACK;
            }
            exitTargets.set(target, EXIT_TOPS, tops);
            if (held)
            {
                exitTargets.set(target, EXIT_HELD, exitTargets.get(target, EXIT_HELD) + 1);
            }
            if (held)
            {
                // A window its accesses would fault on or a store into code: a
                // region formed there, or one formed again with copies, tests
                // the same and leaves the same way, so it is no candidate --
                // counted, a hot one had every region holding it closed formed
                // again (a hundred and more for one small function formed into
                // its callers) and each such copy left there again.
                return;
            }
            const seen = met.add(address, at, MISSES);
            if (seen >= settings.missThreshold * rt.heatWanted() && seen >= arrivalsAt(address))
            {
                met.forget(address, at, MISSES);
                if (closedIn.has(address))
                {
                    // A block closed in the loop of a region translated code
                    // keeps leaving for (a jump back to it that is no loop's,
                    // another region's exit): that region, formed again with
                    // copies, takes it rather than a region formed here.
                    waysInWanted(address);
                    return;
                }
                // Noted with the exits this target has taken as its heat, and
                // again at every further threshold, so a target translated
                // code leaves for millions of times is formed before a start
                // the interpreter met twice -- a candidate noted cold sat in the
                // queue's bottom bucket behind a loader's thousands while
                // twelve million exits went to it.
                note(address, at, count);
            }
        },
        /**
         * The program faulted on a page it cannot reach: reads are tested
         * from now on (`checkReads` left unset).
         */
        readsFaulted,
        /**
         * The host's interpreter met a closed page: the window a region just left held for
         * was reached, and without it the same access would leave too (`heldMissed`).
         */
        closedReached(){
            heldAt = -1;
        },
        /** Nothing of the space's run is away, nor will be before `readsFaulted`: a read is
         * compared with the run's ends and tests no page. */
        runWhole: ()=>rt.runWhole(),
        /** A page of the run may be away: a read tests its page until `runWhole` is said again. */
        runHoled: ()=>rt.runHoled(),
        /** Whether accesses through esp go untested, as they do until a stack is told of that
         * they must not (`stackOff`). */
        stacksLoose: ()=>rt.loose,
        /** esp points into memory that is not its thread's stack: accesses through it are tested
         * from now on, and a region that works there misses as any other does.
         * @param {string} said  where, for the report */
        stackOff: said=>stackCodeSeen('stackLeft', said),
        /** A stack of the program's does not lie at its place in the space's run, or is not held
         * there: accesses through esp are tested whenever a page of the run is away.
         * @param {string} said  which, for the report */
        stackAstray: said=>rt.stackAstray(said),
        /** The host's space left its run (`inRun`): regions read the frame table from now on. */
        runLeft: ()=>rt.framesMapped(),
        /** The host's interpreter made the access a region left before at `at`, which its run
         * does not have: a region that keeps missing reads the frame table (`runMissed`). */
        runMissed(at){
            if (missedBy === 0)
            {
                return;
            }
            // A miss the host told of: no window that was a false alarm.
            heldAt = -1;
            for (const record of rt.runMissed(at, missedBy))
            {
                this.noteHot(record.entry, record.entryTop, 256);
            }
            missedBy = 0;
        },
        runTop,
        /** Whether the program ever had memory past the run's reach, on any executor. */
        pastRun: ()=>rt.pastRun,
        /** Whether translated reads test their pages now. */
        readsChecked: ()=>rt.readsChecked,
        /**
         * The host wrote the frame table's entries of frames [from, to), as it tells page
         * flags: regions read the table from the first entry flat addressing does not
         * reproduce (`framesWritten` in variants.js).
         */
        framesWritten: rt.framesWritten,
        noteHot(eip, top = 0, hotness = 0){
            // The host has counted an address since it had an entry (`onPublished`): what is met
            // interpreted from then on is met at another top. 256 is the runtime's own word
            // for code it dropped.
            const arrivals = hotness > 255 ? 1 : arrivalsAt(eip);
            if (hotness >= arrivals || arrivals === 1
                || met.countOf(eip, top & 7, HEATS) >= arrivals)
            {
                note(eip, top, hotness);
            }
        },
        /**
         * The entry at an address and top, its code formed, compiled and published here where it
         * has none (`translateFirst`); -1 where the translator makes none of it.
         * @param {number} eip @param {number} top @returns {number}
         */
        translateAt(eip, top){
            const made = counts.modules;
            for (let steps = 0; steps < FIRST_STEPS; steps++)
            {
                const entry = this.entryOf(eip, top);
                if (entry >= 0)
                {
                    return entry;
                }
                if (counts.modules - made >= FIRST_MODULES)
                {
                    // Asked for again each time it is made, as one hot is: not at every visit.
                    rt.barrenAdd(eip, top & 7, 'made, and no entry of it stood');
                    return -1;
                }
                if (closedIn.has(eip))
                {
                    // Its region, formed again with a copy of it to enter.
                    closedIn.of(eip).forEach(record=>copiesWanted.add(record));
                }
                else
                {
                    note(eip, top, 256);
                    if (candidates.heatOf(eip, top & 7) < 0)
                    {
                        return -1;
                    }
                }
                translateNow();
            }
            return this.entryOf(eip, top);
        },
        /** Where the program ran lately (`lately.js`). */
        enteredLately: ()=>enteredLately(rt),
        /**
         * Asks for the region at `eip` as for the hottest code, and says how that stands: it is
         * here, it is not to be had, or it is still asked for (null).
         *
         * @param {number} eip @param {number} top @returns {boolean | null}
         */
        warm(eip, top){
            if (entries.entryOf(eip, top) >= 0)
            {
                return true;
            }
            if (coveredOut(eip, top & 7))
            {
                // Formed, and here once its batch is published.
                rt.refillCredit();
                return null;
            }
            if (!settings.translate || barrenHas(eip, top) || !translatable(eip)
                || closedIn.has(eip))
            {
                return false;
            }
            rt.refillCredit();
            this.noteHot(eip, top, 256);
            return null;
        },
        seedRecords,
        attachTranslator,
        translatedHere: rt.translatorDemand,
        detachTranslator,
        /** Executor `index`'s worker ended: it runs none of its modules. @param {number} index */
        executorGone: index=>codeShared?.executorGone(index),
        /** Between slices only. */
        letGoModules: rt.letGoModules,
        /**
         * The runtime's end: nothing of it runs after, and what it shared is given back. What its
         * translators or a compile still owe is dropped: its tables may be another's by then.
         */
        releaseModules(){
            closeTranslators();
            codeShared?.releaseRelink();
            endStore();
            rt.releaseModules();
            entries.release();
            candidates.release();
            met.release();
            exitTargets.release();
            knownCode.release();
            rt.metCode?.release();
            rt.metCode = null;
            rt.facts.release();
            rt.releaseClaims();
            if (workspaceOf !== undefined)
            {
                leaveWorkspace(workspaceOf);
                workspaceOf = undefined;
            }
        },
        /** The store's records named on disk (`flushStore`), then the workers ended. */
        async flush(){
            try
            {
                rt.keepWaiting();
                await flushStore();
            }
            finally
            {
                trimBodyBuffers();
                closeTranslators();
                // A relink it had is the others' to take up.
                codeShared?.releaseRelink();
            }
        },

        /** @type {() => Promise<number>} */
        translatePending(){
            try
            {
                const count = translateOnce();
                return count === 0 ? emptyBatch : Promise.resolve(count);
            }
            catch (e){
                return Promise.reject(e);
            }
        },
        invalidatePage,
        /** The program closed the page an address of code lies on: nothing made of it runs again.
         * @param {number} at */
        codeClosed(at){
            pageClosed(at >>> 12);
        },
        stored,
        codeWritten,
        takeWrites,
        markWritten,
        takeCodeWrites,
        codeWaits, codeWaitsAt, switchesTaken,
        /** The table every region is in; null without tail calls. */
        functionTable: ()=>table,
        interpretWith(entry, entered, turnsOf, interrupt, runsFrom){
            if (!resumable)
            {
                return false;
            }
            /** @type {WebAssembly.Table} */ (table).set(TIER_SLOT, entry);
            tierEntered = entered;
            if (settings.wasmRuntime && typeof rangeParam !== 'bigint' && turns === null
                && entries.kept === 'Rust')
            {
                countAll(counterWord());
                turns = turnsOf?.(rangeParam, interrupt, runsFrom) ?? null;
            }
            return true;
        },
        /** The work charged to turns past what retired (`CallStack.WORK`), wrapping. */
        work: ()=>view().getInt32(layout.regs + CallStack.WORK, true),
        /** As much more of it, an interpreter's. @param {number} units */
        addWork: units=>view().setInt32(layout.regs + CallStack.WORK,
            view().getInt32(layout.regs + CallStack.WORK, true) + units | 0, true),
        noteStall,
        noteSlice: stretches?.slice,
        /** What the next run may translate before it is asked for (`known-code.js`). */
        knownCode,
        /** What is interpreted is counted for a report with `interpretedBy` (`met-code.js`). */
        countInterpreted(configure, tell){
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && settings.interpretedBy !== false)
            {
                rt.metCode = countMetCode(rt, settings.interpretedBy, configure, tell);
            }
        },
        codeRoom: ()=>settings.codeRoom,
        workMs(){
            countRetired();
            return Math.floor(retiredThen / WORK_INSTRUCTIONS_PER_MS);
        },
        /** Whether something it waits for comes by a turn of the event loop (`forming.js`). */
        awaitsTurn: ()=>rt.awaitsTurn(),
        /** Whether each slice is looked at by who counts or times them. */
        slicesSeen: ()=>rt.metCode !== null,
        /** Whether slices whole in wasm are to be timed, what those before told taken where no
         * more finds room. */
        readyEnds(){
            turns?.ends.full() === true && takeEnds();
            return rt.regionPace?.wanted() === true;
        },
        slicePaced(){
            rt.metCode?.slice();
            return rt.regionPace?.wanted() === true;
        },
        paceOver(){
            takeEnds();
            return rt.regionPace?.over() ?? null;
        },
        notePace(took, ran, interpreted, crossings, inCall){
            rt.regionPace?.slice(endedIn, took, ran, interpreted, crossings, inCall);
            rt.metCode?.passed();
            // Not the next slice's too, where that one ends in another block's runtime.
            endedIn = null;
        },
        seenWith,
        pageAsked,
        /** @param {number} page */
        holdsPage: page=>(pages.get(page) & PageFlag.HAS_CODE) !== 0,
        /**
         * Whether every store into the page tests its flags: not a thread's stack
         * while stores through esp go untested (`looseStacks`), so a page closed
         * there would not stop them.
         *
         * @param {number} page
         */
        storesTested: watchable,
        untestedFrom,
        checkStackStores: stackCodeSeen,
        noteStack,
        interpretedAt,
        forcedStep,
        refusedFirst,
        counters,
        figures,
        /** Wasm bytes made of code that had none: a relink's and a merge's make old code again. */
        newCodeBytes: ()=>counts.moduleBytes - counts.relinkBytes,
        diagnostics: env.writeWatch ? kindOf=>({ ...diagnostics(kindOf),
            writeWatch: env.writeWatch?.() }) : diagnostics,
    };
    // A trapped executor may close before the host can collect its diagnostics.
    if (rt.transferChecks)
    {
        const { run } = api;
        const { report } = rt.transferChecks;
        api.run = (entry, budget)=>{
            try
            {
                return run.call(api, entry, budget);
            }
            catch (e){
                const checks = report();
                if (e instanceof WebAssembly.RuntimeError && checks.mismatches)
                {
                    e.message += '\ntransfer checks: ' + JSON.stringify(checks);
                }
                throw e;
            }
        };
    }
    rt.runtimeApi = api;
    return api;
}
