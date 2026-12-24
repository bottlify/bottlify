/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The runtime: what the core's cpu layer composes into its host.
 *
 * Candidates arrive from the layer's sampler (`noteHot`); `translatePending`
 * forms a region at each, emits them into one wasm module of up to
 * `batchRegions` functions sharing the memory import and the helpers,
 * instantiates it asynchronously and publishes every block start as an
 * entry. The host asks `entryOf(eip)` before each turn and `run`s the entry
 * with the slice's remaining budget; the region adds what it retired to the
 * layout's counter word, so the layer's instruction count and sampler need
 * nothing new.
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

import { CallStack } from '../emit/calls.js';
import { Exit, MARK_SHIFT, TIER_SLOT, enterRegion } from '../emit/region.js';
import { RANGE, SHAPE } from '../emit/x87.js';
import { FAR, HELD, MADE, PRECISION, RARE, STACK_FRAME_MISS, FIXED_FRAME_MISS } from '../emit/memory.js';
import { trimBodyBuffers } from '../wasm/encoder.js';
import { leaveWorkspace, placeWorkspaceIn } from '../emit/workspace.js';
import { keyOf } from './entries.js';
import { runReach } from './layout.js';
import { PageFlag } from './pages.js';
import { resetBlockCounts } from './block-profile.js';
import { baseState, join } from './state.js';
import { seedRecords } from './cache.js';
import { createDiagnostics } from './diagnostics.js';
import { createEntered } from './entered.js';
import { createMadeLog } from './made-log.js';
import { createVariants } from './variants.js';
import { createQueue } from './queue.js';
import { createRegions } from './regions.js';
import { createCodeWrites } from './code-writes.js';
import { createModules } from './modules.js';
import { createTranslators } from './translators.js';
import { createStore } from './store.js';
import { createPublish } from './publish.js';
import { createRelink } from './relink.js';
import { createFirstAsked } from './first-asked.js';
import { createByFunction } from './by-function.js';
import { createForming } from './forming.js';

// The translation worker's file, which a host opens for a pool of its own.
export { translatorWorkerUrl } from './translators.js';

/** The heat of code another executor runs already (`takeAhead`): past every sampled start's. */
const TAKEN_HEAT = 256;

/** A region's share of the wasm of the module it is in, in whole bytes, which sum alike in any
 * order. @param {RegionRecord} record */
const wasmShare = ({ held })=>(held && held.functions > 0
    ? Math.round(held.bytes / held.functions) : 0);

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

/** An address no program has code at: a page Windows keeps. */
const NOWHERE = 0xffffffff;

/**
 * @param {Parameters<typeof baseState>[0]} env
 * @returns {Runtime & { pages: import('./pages.js').PageTable }}
 */
export function createCorkRuntime(env){
    const rt = /** @type {import('./state.js').State} */ (baseState(env));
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
    join(rt, { get corkRetired(){ return translated.retired; },
        allRetired(){
            countAll(counterWord());
            return translated.all;
        } });
    // The parts, each made over what the base and the parts before it hold (a part reads
    // what a later one makes through the state, when it runs).
    const { noteStall, exits, untranslatedBy, interpretedAt, forcedStep, counters, counts,
        figures, diagnostics
    } = join(rt, createDiagnostics(rt));
    const { queue, buckets, heatOf, bucketOf, enqueue, barrenHas, misses, exitTargets, bornAt,
        EXIT_TARGETS_CAP, variantHeat, MISSES_CAP, decay, decayMisses, inFlight, overdue
    } = join(rt, createQueue(rt));
    join(rt, createModules(rt));
    let windowBegan = rt.nowMs();
    join(rt, { madeLog: settings.madeLog ? createMadeLog(rt.nowMs) : null });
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
    } = join(rt, createVariants(rt, env.onStackChecks, env.onFramesMapped));
    const { liftVolatile, invalidatePage, storeIntoBlock, translatable, stored,
        codeWritten, tellOthers,
        takeWrites, markWritten, takeCodeWrites, noteStack } = join(rt, createCodeWrites(rt));
    const { openTranslator, coveredOut, coveredIn, attachTranslator, detachTranslator,
        closeTranslators
    } = join(rt, createTranslators(rt));
    const { flushStore, endStore, seenWith } = join(rt, createStore(rt));
    join(rt, createPublish(rt, env.onPublished));
    join(rt, createRelink(rt));
    for (let n = 0; n < settings.translators; n++)
    {
        openTranslator();
    }
    join(rt, createFirstAsked(rt));
    join(rt, createByFunction(rt));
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
    let missesInserted = 0;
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
    /** Give back a shared relink after pending publications have had their turn.
     * @param {number} count */
    const published = async count=>{
        await 0;
        rt.relinkEnded();
        return count;
    };
    const depthAt = layout.regs + CallStack.DEPTH;
    /**
     * Enters a region above the guest calls that wait now: a handler of the program's trap may
     * run more of it while some do (`trapDepth`). None of those is this one's to answer, so an
     * address no code lies at stands over them. What leaves for the host through calls that wait
     * leaves their places on the stack, which go here.
     *
     * @param {import('./entries.js').EntryFunction} fn @param {number} label
     * @param {number} budget @returns {number} the exit code
     */
    const enterAbove = (fn, label, budget)=>{
        const waiting = view().getInt32(depthAt, true);
        if (waiting > 0)
        {
            view().setUint32(layout.regs + CallStack.STACK + waiting * 4, NOWHERE, true);
            view().setInt32(depthAt, waiting + 1, true);
        }
        try
        {
            const code = enterRegion(fn, label, budget, view(), layout, rangeParam) >>> 0;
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
    /**
     * How often an address is met at a top it has no entry for before a region is asked for:
     * once where none runs at any top, and as often as any code where one does, as a program
     * calls a function at every depth of its stack now and then. A block of the function in
     * reach first would have a region beside the function's.
     * @param {number} eip
     */
    const arrivalsAt = eip=>{
        const held = entries.heldAtSomeTop(eip);
        return held < 0 ? 1 : settings.missThreshold
            * (rt.recordOf.get(held)?.entry === eip && !entries.isBlocked(eip) ? 1 : INNER);
    };
    /** @param {number} eip @param {number} top @param {number} hotness */
    const note = (eip, top, hotness)=>{
        if (!settings.translate)
        {
            return;
        }
        const key = keyOf(eip, top & 7);
        const since = inFlight.get(key);
        if (since !== undefined)
        {
            if (!overdue(since))
            {
                return;
            }
            inFlight.delete(key);
        }
        if (queue.has(key))
        {
            // Noted again while it waits: the layer saw it run more, so
            // it moves up a bucket.
            const b = bucketOf(hotness);
            const was = heatOf.get(key) ?? 0;
            if (b > was)
            {
                buckets[was].delete(key);
                buckets[b].set(key, eip);
                heatOf.set(key, b);
            }
            return;
        }
        // A block closed in a live region's loop is that region's, formed
        // again with copies should translated code keep leaving for it. A
        // block of a region formed and not yet published has its entry
        // once it is: queued, a batch took it, found it covered and dropped
        // it, and the interpreter noted it again - a .NET runtime's load
        // spent a seventh of the engine thread over a window so.
        if (entries.entryOf(eip, top & 7) >= 0 || barrenHas(eip, top & 7)
            || !translatable(eip) || closedIn.has(eip)
            || coveredIn(coveredOut, eip, top & 7))
        {
            return;
        }
        enqueue(key, eip, hotness);
    };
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
            if (entry < 0 && (entries.isSpecialised(eip) || entries.isBlocked(eip)))
            {
                // A region exists here for another top, or holds a block here
                // it cannot enter itself (an x87 block with no known state, or
                // one cut for a second top): one for this top is a candidate, as hot
                // as the machine keeps standing here (`arrivalsAt`).
                const key = keyOf(eip, top & 7);
                const heat = (variantHeat.get(key) ?? 0) + 1;
                if (variantHeat.size >= MISSES_CAP)
                {
                    decay(variantHeat);
                }
                variantHeat.set(key, heat);
                if (heat >= arrivalsAt(eip))
                {
                    note(eip, top, heat);
                }
            }
            return entry;
        },
        run(entry, budget){
            // Counted there: the heat a relink weighs by.
            const { fn, label } = entries.enter(entry);
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && profileResetAt !== null
                && performance.now() >= profileResetAt)
            {
                profileResetAt = null;
                resetBlockCounts(view(), layout);
                // The exits are counted over the same window as the blocks.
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
            }
            // One record, rewritten per run: a call-heavy program leaves
            // and re-enters per call, and an object per leave was the
            // collector's share of the cost.
            const before = counterWord();
            const tierBefore = tierEntered === null ? 0 : tierEntered();
            // A region left held before this run, and what was run since stored into
            // no code: the window it left for was one it did not reach (`heldMissed`),
            // unless this run ends in the fault it was left for.
            const leftHeld = heldAt >= 0 && counts.codeStores === heldStores ? heldAt : -1;
            const leftBy = heldBy;
            heldAt = -1;
            const answer = enterAbove(fn, label, budget);
            missedBy = answer >>> MARK_SHIFT;
            const code = answer & (1 << MARK_SHIFT) - 1;
            const after = counterWord();
            const retired = (after - before) >>> 0;
            countAll(after);
            translated.retired += tierEntered === null ? retired
                : retired - ((tierEntered() - tierBefore) >>> 0);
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
            if (leftHeld >= 0 && retired === 0 && kind === 'untranslated')
            {
                // Nothing run yet: the host's own interpreter takes the instruction.
                heldAt = leftHeld;
            }
            else if (leftHeld >= 0 && kind !== 'fault' && kind !== 'stale'
                && pages.staleSize() === 0)
            {
                for (const record of heldMissed(leftHeld, leftBy))
                {
                    this.noteHot(record.entry, record.entryTop, 256);
                }
            }
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && kind === 'untranslated')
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
                    this.noteHot(record.entry, record.entryTop, 256);
                }
            }
            else if (kind === 'untranslated'
                && (code >>> 8 === STACK_FRAME_MISS || code >>> 8 === FIXED_FRAME_MISS))
            {
                const mask = code >>> 8 === STACK_FRAME_MISS ? 1 : 2;
                for (const record of frameMissed(view().getUint32(layout.eip, true), mask))
                {
                    this.noteHot(record.entry, record.entryTop, 256);
                }
            }
            else if (kind === 'untranslated' && !far)
            {
                if (code >>> 8 === HELD && retired === 0)
                {
                    const split = heldOnEntry(entry);
                    if (split)
                    {
                        this.noteHot(split.entry, split.entryTop, 256);
                    }
                }
                if (code >>> 8 === HELD)
                {
                    heldAt = view().getUint32(layout.eip, true);
                    heldBy = missedBy;
                    heldStores = counts.codeStores;
                }
                // A rare case is no candidate either: the block it left has its entry.
                this.missAt(view().getUint32(layout.eip, true), view().getUint8(layout.x87Top),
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
            let target = exitTargets.get(address);
            if (target === undefined)
            {
                target = { count: 0, held: 0, tops: 0, first: -1, last: -1, back: false };
                exitTargets.set(address, target);
            }
            target.count++;
            // When: a loading phase's wait for a translation, or one that play
            // still pays. A whole millisecond is enough, and a clock read a
            // thousandth of the exits.
            if ((target.count & 1023) === 1)
            {
                const now = Math.round(performance.now() - bornAt);
                target.first = target.first < 0 ? now : target.first;
                target.last = now;
                // Left for a thousand times and translated: the host goes in there each time.
                target.back = target.count > 1 && entries.entryOf(address, at) >= 0;
            }
            if (held)
            {
                target.held++;
            }
            target.tops |= 1 << at;
            if (exitTargets.size > EXIT_TARGETS_CAP)
            {
                // The colder half goes at once: one pass for half the cap's
                // insertions, where a scan for the single coldest on every
                // insertion past the cap was a third of a loading phase.
                const heats = [...exitTargets.values()].map(one=>one.count).sort((a, b)=>a - b);
                const cold = heats[heats.length >> 1];
                for (const [addr, one] of exitTargets)
                {
                    if (one.count <= cold && exitTargets.size > EXIT_TARGETS_CAP >> 1)
                    {
                        exitTargets.delete(addr);
                    }
                }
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
            const key = keyOf(address, at);
            const seen = (misses.get(key) ?? 0) + 1;
            if (seen >= settings.missThreshold && seen >= arrivalsAt(address))
            {
                misses.delete(key);
                if (closedIn.has(address))
                {
                    // A block closed in the loop of a region translated code
                    // keeps leaving for (a jump back to it that is no loop's,
                    // another region's exit): that region, formed again with
                    // copies, takes it rather than a region formed here.
                    for (const record of closedIn.of(address))
                    {
                        copiesWanted.add(record);
                    }
                    return;
                }
                // Noted with the exits this target has taken as its heat, and
                // again at every further threshold, so a target translated
                // code leaves for millions of times is formed before a start
                // the interpreter met twice -- a candidate noted cold sat in the
                // queue's bottom bucket behind a loader's thousands while
                // twelve million exits went to it.
                note(address, at, target.count);
                return;
            }
            // A count is never below one, so a first sight is a new key.
            if (seen === 1 && misses.size >= MISSES_CAP)
            {
                const oldest = misses.keys().next().value;
                if (oldest !== undefined)
                {
                    misses.delete(oldest);
                }
                if (++missesInserted >= MISSES_CAP)
                {
                    missesInserted = 0;
                    decayMisses();
                }
            }
            misses.set(key, seen);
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
         * they must not (`stackOffRun`). */
        stacksLoose: ()=>rt.loose,
        /** A stack lies where the space's run does not reach: accesses through esp are tested
         * from now on, and a region that works on that stack misses as any other does. */
        stackOffRun: ()=>stackCodeSeen('stackFar', 'a stack its run does not reach'),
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
                || (variantHeat.get(keyOf(eip, top & 7)) ?? 0) >= arrivals)
            {
                note(eip, top, hotness);
            }
        },
        seedRecords,
        attachTranslator,
        /** An image is mapped from its file, which a translator may scan (`image-scans.js`). */
        imageMapped: rt.imageScans.mapped,
        translatedHere: rt.translatorDemand,
        detachTranslator,
        /** Executor `index`'s worker ended: it runs none of its modules. @param {number} index */
        executorGone: index=>codeShared?.forgetModules(index),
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
                liftVolatile();
                if (rt.entered.step())
                {
                    // Which modules ran in it, for the order they go in where memory is short.
                    rt.readMarks();
                }
                rt.evictCold();
                const count = translateNow();
                return count === 0 && !rt.relinkPending() ? emptyBatch : published(count);
            }
            catch (e){
                rt.relinkEnded();
                return Promise.reject(e);
            }
        },
        invalidatePage,
        stored,
        /**
         * The regions entered lately: what another executor needs to run what this one runs
         * (`takeAhead`). Walked a stretch at a time, as a game has tens of thousands: `more`
         * goes on for about `ms` and says whether any are left. `taken` picks of them, those
         * entered in both windows first and each kind from the last published, as many as weigh
         * `most` bytes of wasm, a region its share of its module.
         *
         * @returns {{ more: (ms: number) => boolean, taken: (most: number) =>
         *     { keys: number[], bytes: number, of: number, ofBytes: number } }}
         */
        enteredLately(){
            /** @type {[RegionRecord[], RegionRecord[]]} */
            const kinds = [[], []];
            const each = rt.regions.values();
            let ofBytes = 0;
            return { more(ms){
                const until = performance.now() + ms;
                for (let looked = 1; ; looked++)
                {
                    const { value, done } = each.next();
                    if (done)
                    {
                        return false;
                    }
                    if (rt.entered.lately(value.entry))
                    {
                        kinds[rt.entered.steadily(value.entry) ? 0 : 1].push(value);
                        ofBytes += wasmShare(value);
                    }
                    if (looked % 64 === 0 && performance.now() >= until)
                    {
                        return true;
                    }
                }
            }, taken(most){
                /** @type {number[]} */
                const keys = [];
                let bytes = 0;
                for (const records of kinds)
                {
                    for (let at = records.length - 1; at >= 0; at--)
                    {
                        const share = wasmShare(records[at]);
                        // One too large for the room left takes none of the others' place.
                        if (bytes + share > most)
                        {
                            continue;
                        }
                        bytes += share;
                        keys.push(keyOf(records[at].entry, records[at].entryTop));
                    }
                }
                return { keys, bytes, of: kinds[0].length + kinds[1].length, ofBytes };
            } };
        },
        /**
         * Asks for regions another executor runs already (`enteredLately`), before this one has
         * a thread. Until `end`, a batch's functions are compiled by the translator that makes
         * it: called first by a thread that comes to all of them at once, they were one frame's.
         * What it answers is said with the contract (engine.js).
         *
         * @param {number[]} keys
         */
        takeAhead(keys){
            rt.takingAhead = true;
            for (const key of keys)
            {
                api.noteHot(Math.floor(key / 16), key % 16, TAKEN_HEAT);
            }
            const asked = new Set(keys);
            return {
                settled: ()=>queue.size === 0 && inFlight.size === 0 && !rt.formingNow(),
                end(){
                    rt.takingAhead = false;
                },
                entered(){
                    const seen = { regions: 0, bytes: 0, entered: 0, enteredBytes: 0 };
                    for (const record of rt.regions)
                    {
                        if (asked.has(keyOf(record.entry, record.entryTop)))
                        {
                            const share = wasmShare(record);
                            seen.regions++;
                            seen.bytes += share;
                            if (rt.entered.ever(record.entry))
                            {
                                seen.entered++;
                                seen.enteredBytes += share;
                            }
                        }
                    }
                    return seen;
                },
            };
        },
        codeWritten,
        takeWrites,
        markWritten,
        takeCodeWrites,
        interpretWith(entry, entered){
            if (!resumable)
            {
                return false;
            }
            /** @type {WebAssembly.Table} */ (table).set(TIER_SLOT, entry);
            tierEntered = entered;
            return true;
        },
        noteStall,
        seenWith,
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
        counters,
        figures,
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
