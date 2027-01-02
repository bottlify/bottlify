/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Forming: what `translatePending` runs. A batch is the hottest candidates
 * formed into regions on the engine thread, looked up in the store, and
 * emitted on a worker or here (`translateStep`, `formOn`); between batches
 * the steps that form running code again take their turn. The engine thread's
 * time for it is bounded where frames pace the run (`holdMs`): a credit
 * refilled at `HOLD_SHARE` of the time that passes, a batch formed in parts
 * across calls once it is spent, and a call armed to resume it
 * (`armResume`). Nothing else is formed or sent while a batch is half formed,
 * its lookups are out or its publication waits, so batches publish in order.
 */

import { ANY_TOP, keyOf } from './entries.js';
import { KeySet } from './key-set.js';
import { startAt, startsOf } from './standing-region.js';
import { eachCall } from './summary-words.js';
import { reachesOf } from './block-profile.js';

/**
 * The share of the engine thread's time over a while the translator's work may
 * take (`holdMs` refills at it): what a frame gives up to new code.
 */
const HOLD_SHARE = 0.5;

/** How soon what was left to another executor is asked for again, and as how hot: a thread may
 * be interpreting it meanwhile. */
const ASK_AGAIN_MS = 25, HOTTEST = 255;

/** The batches formed that may wait to be published, their modules compiled meanwhile. */
const PUBLISH_AHEAD = 2;

/** @typedef {import('./state.js').Pending} Pending */
/** @typedef {import('./state.js').Forming} Forming */

/** What a turn of translation on the engine's thread is made of, by the counts that time it. */
const PHASES = /** @type {const} */ (['formingMs', 'lookupMs', 'emitMs', 'encodeMs', 'storeMs',
    'instantiateMs', 'publishMs']);
const PHASE_NAMES = PHASES.map(phase=>phase.slice(0, -2));

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 */
export function createForming(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { clock, codeShared, entries, leaveOut, profiling, settings
    } = /** @type {import('./state.js').Base} */ (state);
    const { HOT_BUCKET, barrenAdd, batchesOut, bringsIn,
        againDue, againStep, candidates, checkedAt, closedIn, compileOn,
        counts, coveredOut, finishBatch, dropTranslator, freeTranslator, lookUpLater, lookUpOn,
        noteWay, overdue, precisionFlags, askBefore, enqueue, prefetch, profileAt, publishOn,
        readModules, recordBefore, recordMissing, reformStep, refused, refusedWhy, regionOfRecord,
        relinkStep, sampleCalls, stampOf, storeHere, storedOwner, toPublish,
        translatable, translatorComes, translatorLoading, translatorReady, translators,
        noteHeld, waitedFor, workerUrl } = rt;
    /** A profiling run's entries batched as some region's callee, not met running: what a
     * block profile tells apart from code that ran (`regionBytes` in the diagnostics). */
    const calleesBatched = new Set();
    /** A profiling run's blocks of the regions formed first, by start: how forming reached
     * each, whether the interpreters had jumped to it by then (`seenWith`), its guest bytes
     * and whether its region was a batched callee (`reachRows`, block-profile.js).
     * @type {Map<number, [number, boolean, number, boolean]>} */
    const formedReach = new Map();
    /** A profiling run's regions formed first, by where their entry lies: at a stop of
     * code that never ran another region made (`unrunHulls`), in the code past such a stop
     * (`pastStops`), elsewhere inside that region's own function, or outside every such
     * function - their count, blocks and guest bytes.
     * @type {Record<'stop' | 'past' | 'hull' | 'outside', { regions: number,
     *     blocks: number, bytes: number }>} */
    const formedPast = { stop: { regions: 0, blocks: 0, bytes: 0 },
        past: { regions: 0, blocks: 0, bytes: 0 }, hull: { regions: 0, blocks: 0, bytes: 0 },
        outside: { regions: 0, blocks: 0, bytes: 0 } };
    /** When `translateNow` last looked, for `behindMs`. */
    let lookedAt = 0;
    /** Set while a step that takes over running regions (`Pending.alone`) posts. */
    let postingAlone = false;
    // A batch's store lookups are in flight: its bytes come back between
    // frames, and until then no new batch is formed, so the batches publish in
    // order and the waiting is never the slice's.
    let storePending = false;
    /** The runtime itself, once made: what a batch's answer calls to send the next. */
    /** @type {{ translatePending: () => Promise<number>,
     *     noteHot: (address: number, top?: number, heat?: number) => void } | null} */
    let runtimeApi = null;
    /**
     * The host's asks for a batch that found one out. The host asks when the
     * interpreter notes a new start, and a start already queued is not noted
     * again: an ask that found a batch with the worker or the store was spent,
     * and what queued meanwhile waited for some other start to be noted,
     * running interpreted. Each is kept and answered as a batch comes back --
     * a batch an ask, as inline, not the whole queue, whose cold starts stay
     * cold.
     */
    let owed = 0;
    /**
     * Whether a batch may go now: no store lookups out, nothing out that must
     * be alone, and a translator free - or none ready, the batch then emitted here as
     * without a worker, or one asked for where this thread emits nothing. A few may
     * wait to be published, their modules compiled elsewhere: an answer comes between two
     * frames, and one batch a frame was a second of frames for a scene's code. They are
     * published in order all the same.
     */
    const batchMayGo = ()=>{
        if (storePending || toPublish.length >= PUBLISH_AHEAD)
        {
            return false;
        }
        for (let i = 0; i < translators.length; i++)
        {
            if (translators[i].pending?.alone === true)
            {
                return false;
            }
        }
        return freeTranslator() !== null || !translatorReady();
    };
    /** Whether some candidate was not looked for yet in a store that answers at once. Its hits
     * need no translator: they go though every one is busy, a relink's chunk out or not. */
    const storedMayGo = ()=>candidates.unlooked > 0 && !storePending
        && toPublish.length < PUBLISH_AHEAD && settings.summaries !== false
        && typeof storeHere()?.getNow === 'function';
    const hasHot = ()=>candidates.anyFrom(HOT_BUCKET);
    /** @type {Forming | null} */
    let forming = null;
    /** When a translator was last given new code, and whether a call is set for when it may be
     * again. */
    let gaveAt = -Infinity;
    let gathering = false;
    const gathered = ()=>{
        gathering = false;
        // cold: once a batch that waited
        rt.workerClosed || runtimeApi?.translatePending().catch(()=>{});
    };
    /**
     * Whether new code waits for more to go with it: less than a whole batch, sooner after the
     * last than `gatherMs`. A quick translator is free several times a frame, and code comes a
     * few regions at a time.
     */
    const gathers = ()=>{
        const wait = gaveAt + settings.gatherMs - performance.now();
        if (candidates.queued >= settings.maxBatchRegions || !(wait > 0))
        {
            gaveAt = performance.now();
            return false;
        }
        if (!gathering)
        {
            gathering = true;
            setTimeout(gathered, wait);
        }
        // Whoever takes a batch's answer asks too (`sendNext`): a timer waits for a worker's
        // messages to be through on one engine, and a program may come to no more new code.
        owed = Math.max(owed, 1);
        return true;
    };
    /**
     * Whether the translator's work here is bounded (`holdMs`): only where a
     * worker is wanted, which is where frames pace the run -- a run with none
     * emits here, and has no frames to keep.
     */
    const holding = ()=>settings.holdMs > 0 && workerUrl !== null;
    /** The engine thread's time forming may take now (`holdMs`), refilled at
     * `HOLD_SHARE` of the time that passes, and when it was last brought up to date. Numbers in
     * place: a variable the functions share is given a new one at each write. */
    const credit = Float64Array.of(settings.holdMs, performance.now());
    const creditNow = ()=>{
        const now = performance.now();
        credit[0] = Math.min(settings.holdMs, credit[0] + (now - credit[1]) * HOLD_SHARE);
        credit[1] = now;
        return credit[0];
    };
    const hasCompile = ()=>{
        for (let i = 0; i < toPublish.length; i++)
        {
            if (toPublish[i].compile.length > 0)
            {
                return true;
            }
        }
        return false;
    };
    const sendNext = ()=>{
        if (toPublish[0]?.ready === true || hasCompile() || forming !== null
            || owed > 0 && candidates.queued > 0 && (storedMayGo() || batchMayGo()))
        {
            rt.translateSoon();
        }
    };
    /**
     * Whether a call is wanted once the credit has come back to half of
     * `holdMs` -- for a batch left half formed, or an ask the spent credit
     * refused -- and whether one is set: the host asks again when the
     * interpreter notes a new start, which a program running the code it has
     * may not do for a while.
     */
    let resumeWanted = false;
    let resumeArmed = false;
    /** What was left to another executor, by key: asked for again until it has come, or that
     * one's mark is old. A thread may stand in it, and its start is told as hot but once.
     * @type {Map<number, number>} */
    const leftElsewhere = new Map();
    /** @param {number} key @param {number} eip */
    const askLater = (key, eip)=>{
        if (leftElsewhere.size === 0)
        {
            setTimeout(askElsewhere, ASK_AGAIN_MS);
        }
        leftElsewhere.set(key, eip);
    };
    const askElsewhere = ()=>{
        if (rt.workerClosed)
        {
            return;
        }
        for (const [key, eip] of leftElsewhere)
        {
            if (entries.entryOf(eip, key % 16) < 0
                && !candidates.flying(eip, key % 16)
                && candidates.heatOf(eip, key % 16) < 0)
            {
                enqueue(eip, key % 16, HOTTEST);
            }
        }
        leftElsewhere.clear();
        rt.translateSoon();
    };
    /**
     * Whether something of the translator's comes by a turn of this thread's event loop: a batch
     * from a translator, a module compiled, a record of the store, the time of a credit spent. A
     * thread that runs slices on end turns only for it.
     */
    const awaitsTurn = ()=>batchesOut() || toPublish.length > 0 || forming !== null || storePending
        || resumeArmed || resumeWanted || leftElsewhere.size > 0
        || owed > 0 && candidates.queued > 0 || rt.relinkPending();
    const armResume = ()=>{
        if (!resumeWanted || resumeArmed)
        {
            return;
        }
        resumeWanted = false;
        resumeArmed = true;
        setTimeout(()=>{
            resumeArmed = false;
            if (!rt.workerClosed)
            {
                sendNext();
            }
        }, Math.max(1, (settings.holdMs / 2 - creditNow()) / HOLD_SHARE));
    };

    // Lend the snapshot only for a synchronous turn. A nested translation gets its own.
    /** @type {Float64Array | null} */
    let spare = null;
    const phasesNow = ()=>{
        const before = spare ?? new Float64Array(PHASES.length);
        spare = null;
        for (let k = 0; k < PHASES.length; k++)
        {
            before[k] = counts[PHASES[k]];
        }
        return before;
    };
    /** @param {Float64Array} before @param {number} startedAt */
    const notePhases = (before, startedAt)=>{
        let longest = -Infinity;
        let winner = 0;
        for (let k = 0; k < PHASES.length; k++)
        {
            const ms = counts[PHASES[k]] - before[k];
            if (ms > longest)
            {
                longest = ms;
                winner = k;
            }
        }
        spare = before;
        noteHeld(PHASE_NAMES[winner], startedAt);
    };
    /**
     * One batch: formed here, and emitted here too while no worker takes it.
     * What `translatePending` runs, synchronously throughout; the time it
     * takes is charged to the credit (`holdMs`).
     *
     * @returns {number}
     */
    const translateNow = ()=>{
        if (!holding())
        {
            return translateStep();
        }
        const startedAt = performance.now();
        const before = settings.timings === true ? phasesNow() : null;
        try
        {
            return translateStep();
        }
        finally
        {
            creditNow();
            credit[0] -= performance.now() - startedAt;
            armResume();
            if (before !== null)
            {
                notePhases(before, startedAt);
            }
        }
    };

    /** @returns {number} */
    const translateStep = ()=>{
        if (profileAt >= 0)
        {
            sampleCalls();
        }
        readModules();
        if (settings.timings === true)
        {
            const now = performance.now();
            if (lookedAt !== 0 && batchesOut() && freeTranslator() === null
                && candidates.queued > 0)
            {
                counts.behindMs += now - lookedAt;
            }
            lookedAt = now;
            counts.queueMax = Math.max(counts.queueMax, candidates.queued);
        }
        // A batch is with the worker: its answer is published when it
        // comes back, so the engine never waits for it. Candidates
        // formed in the meantime stay queued for the next call. A
        // batch's store lookups are likewise in flight: the next batch
        // waits for them, so the pending ones publish in order.
        // A batch the worker has held past the in-flight limit is given
        // up: its answer, should it come, no longer matches, and the
        // candidates it held are free to be taken again.
        for (let i = 0; i < translators.length; i++)
        {
            const translator = translators[i];
            const { pending } = translator;
            // The loan counts jobs from one. Only a change proves the worker advanced.
            if (pending && translator.progress)
            {
                const job = Atomics.load(translator.progress, 0) - 1;
                if (job >= 0 && job !== pending.doing)
                {
                    pending.doing = job;
                    pending.heard = performance.now();
                }
            }
            if (pending !== null && overdue(pending.heard ?? pending.at))
            {
                refused['worker: no answer'] = (refused['worker: no answer'] ?? 0) + 1;
                // Which batch, and the region the worker never came back from: that
                // one is not asked for again, and the worker, which answers no
                // more, goes - its other regions are free to be taken.
                const { metas, relink, doing } = pending;
                const entriesOf = (/** @type {{ entry: number }[]} */ list)=>
                    `${list.length} at ${list.slice(0, 48).map(one=>(one.entry >>> 0).toString(16))
                        .join(' ')}`;
                const at = doing === undefined || doing < 0 ? undefined
                    : relink ? relink[doing]?.entry : metas?.[doing]?.region.entry;
                const stuck = relink || doing === undefined ? undefined : metas?.[doing];
                const what = `worker: no answer to ${relink
                    ? `a relink of ${entriesOf(relink)}`
                    : `a batch of ${entriesOf((metas ?? []).map(one=>one.region))}`}${
                    at === undefined ? '' : `, silent at ${(at >>> 0).toString(16)}`}`;
                refusedWhy[what] = (refusedWhy[what] ?? 0) + 1;
                if (stuck !== undefined)
                {
                    barrenAdd(stuck.region.entry, stuck.entryTop,
                        'emit: the worker never answered');
                }
                dropTranslator(translator);
                i--; // The next worker moved into this slot.
                rt.openTranslator();
            }
        }
        if (toPublish[0]?.ready === true)
        {
            return publishOn();
        }
        if (toPublish.length > 0 && hasCompile())
        {
            return compileOn();
        }
        if (forming !== null)
        {
            return formOn();
        }
        // What goes next, by heat each: hits, which need no translator; then new work; and a
        // relink's chunk only where nothing hot waits.
        if (settings.translate && storedMayGo())
        {
            // The ask stands for what the store has none of.
            if (holding() && creditNow() <= 0)
            {
                owed = Math.max(owed, 1);
                counts.heldBack++;
                resumeWanted = true;
                return 0;
            }
            const published = takeStored();
            if (published > 0 || forming !== null || storePending)
            {
                owed = Math.max(owed, 1);
                return published;
            }
        }
        // Every translator busy, or one holding a batch nothing may be beside:
        // the ask is owed until an answer frees one. With none ready the batch
        // is emitted here, as without a worker.
        if (!batchMayGo())
        {
            owed++;
            return 0;
        }
        if (holding() && creditNow() <= 0)
        {
            // Forming has had its share: the ask waits until it is back.
            owed = Math.max(owed, 1);
            counts.heldBack++;
            resumeWanted = true;
            return 0;
        }
        owed = Math.max(0, owed - 1);
        if (!settings.translate)
        {
            return 0;
        }
        // A relink only while nothing hot waits: a chunk holds the worker for
        // seconds, and code the interpreter keeps meeting runs interpreted
        // until its own batch comes back. A title's queue is never empty --
        // the cold starts met twice stay -- so the test is the heat, not the
        // length.
        const keeps = leaveOut.size > 0 || profiling
            ? null : (settings.store ?? null);
        // The steps that take over running regions go one at a time, whose regions may be the
        // same. A batch of new code may be out beside them: none of its regions runs yet, and
        // one that takes in a region a step has out takes it from the run, which drops it there
        // (`relinkOne`). What they take over runs meanwhile, so they wait for a translator that
        // may come.
        const quiet = !rt.takingOver();
        if (quiet && freeTranslator() === null && (translatorComes() || rt.emitter === null))
        {
            if (!hasHot() && rt.takeRelinked(keeps))
            {
                return 0;
            }
            if (againDue() || rt.reformDue() || rt.relinkDue())
            {
                rt.wantTranslator();
            }
        }
        else if (quiet)
        {
            postingAlone = true;
            try
            {
                if (againDue() && againStep(keeps))
                {
                    return 0;
                }
                if (!hasHot()
                    && (profileAt >= 0 && reformStep(keeps) || relinkStep(keeps)))
                {
                    return 0;
                }
            }
            finally
            {
                postingAlone = false;
            }
        }
        // Before a program asks for it, and after all it asked for.
        candidates.queued < settings.batchRegions
            && rt.knownCode.feed(settings.batchRegions - candidates.queued, rt.nowMs());
        if (candidates.queued === 0)
        {
            return 0;
        }
        if (rt.emitter === null && !translatorReady())
        {
            // This thread emits nothing: the ask is owed to the translator that comes, and the
            // host's pool, which takes one back in quiet play, hears that one is wanted.
            owed++;
            rt.wantTranslator();
            return 0;
        }
        if (rt.former === null && !mayAsk())
        {
            return 0;
        }
        // A batch can wait for a loading translator. With none coming, bound inline work.
        const inline = !translatorReady();
        if (!inline && holding() && gathers())
        {
            return 0;
        }
        const loading = translatorLoading();
        const ceiling = inline && holding() && !loading ? 1 : settings.maxBatchRegions;
        // A translator takes the whole queue: a part of it was a module of its own each time, and
        // each was built again by the next relink. Here a quarter of a deep one, as the thread
        // waits for it, a short tail folded into the last.
        const batchSize = settings.batchRegions;
        const wanted = Math.min(ceiling, !inline || candidates.queued < 2 * batchSize
            ? candidates.queued : Math.max(batchSize, candidates.queued >> 2));
        covered.clear();
        forming = { batch: candidates.hottest(wanted),
            next: 0, formed: [], ceiling,
            takenAt: performance.now(),
            forTranslator: freeTranslator() !== null || holding() && loading,
            firsts: rt.asksFirst() ? [] : null };
        return formOn();
    };

    /**
     * A batch of what the store holds alone, of the hottest candidates not looked for there yet:
     * each is looked for once while it waits, and one with no record that serves keeps its place.
     *
     * @returns {number} regions published
     */
    const takeStored = ()=>{
        const batch = candidates.hottest(settings.maxBatchRegions, true);
        covered.clear();
        forming = { batch, next: 0, formed: [],
            ceiling: settings.maxBatchRegions, takenAt: performance.now(),
            forTranslator: false, firsts: null, stored: batch.length };
        return formOn();
    };

    /**
     * What a batch of the store's own came to: the hits go, and one whose record was refused is
     * new work: with them where a batch may go now and a translator takes it, or work here has no
     * bound; else a candidate as before, as hundreds emitted here in one call are a long frame.
     *
     * @param {any[]} formed @param {any} store @returns {number} regions published
     */
    const finishStored = (formed, store)=>{
        const goes = [];
        const beside = !batchMayGo() || holding() && freeTranslator() === null;
        for (const one of formed)
        {
            if (one.cached === null && (beside || one.noTables === true))
            {
                rt.former?.releaseBlocks(one.region);
                continue;
            }
            const { entry } = one.region;
            const eip = Math.floor(one.candidate / 16);
            const top = one.candidate % 16;
            if (keyOf(entry, one.entryTop) !== one.candidate)
            {
                storedOwner(eip, top, true);
                counts.toStoredRegion++;
            }
            candidates.unqueue(eip, top);
            candidates.fly(entry, one.entryTop, performance.now());
            noteWay(entry, 'taken');
            goes.push(one);
        }
        counts.takenBeside += beside ? goes.length : 0;
        return goes.length === 0 ? 0 : finishBatch(goes, store);
    };

    /** What the regions formed so far of the batch `forming` will have entries at. */
    const covered = new KeySet();
    /** @param {any} region @param {number} entryTop */
    const coverWith = (region, entryTop)=>{
        const top = rt.usesX87(region) ? entryTop : ANY_TOP;
        for (let i = startsOf(region) - 1; i >= 0; i--)
        {
            covered.add(keyOf(startAt(region, i), top));
        }
    };
    /** Whether a batch has a candidate at an address. @param {number[]} batch @param {number} eip */
    const batchHas = (batch, eip)=>{
        for (let i = 0; i < batch.length; i++)
        {
            if (Math.floor(batch[i] / 16) === eip)
            {
                return true;
            }
        }
        return false;
    };
    /** Where the region was formed whose callees are being brought (`bringCallee`). */
    const caller = Uint32Array.of(0);
    /**
     * A callee joins the batch `forming`. One that never ran is no more than a stop's code
     * (`first-form.js`), and one held for another top is asked for at this once met here often
     * enough. One function for all: a closure for each region formed was garbage.
     * @param {number} callee @param {number} top
     */
    const bringCallee = (callee, top)=>{
        const { batch, ceiling } = /** @type {NonNullable<typeof forming>} */ (forming);
        const { seen } = rt;
        if (batch.length < ceiling && (seen === null || seen(callee))
            && !rt.unrun.has(callee)
            && entries.entryOf(callee, top) < 0 && entries.heldAtSomeTop(callee) < 0
            && translatable(callee) && bringsIn(caller[0], callee)
            && !batchHas(batch, callee))
        {
            batch.push(keyOf(callee, top));
            if (profiling)
            {
                calleesBatched.add(callee);
            }
        }
    };
    /** @param {number} times @param {string} opcode */
    const noteRefused = (times, opcode)=>{
        refused[opcode] = (refused[opcode] ?? 0) + times;
    };

    /** The forming on this thread, where a region is formed here. */
    const own = ()=>/** @type {NonNullable<typeof rt.former>} */ (rt.former);
    /** Whether the translator free now forms what the store has none of, asked where this thread
     * forms nothing; that none ever will is said once. */
    const mayAsk = ()=>{
        const asks = rt.asksFirst();
        if (!asks && freeTranslator() !== null && !rt.tablesAway() && !saidUnasked)
        {
            saidUnasked = true;
            settings.onLoss?.('the program is left to the interpreter: this run\'s settings or its'
                + ' memory keep its code from being formed on a translator, and this thread forms'
                + ' none');
        }
        return asks;
    };
    let saidUnasked = false;
    /** A candidate whose record is of other bytes, or that has none and was not asked for yet,
     * goes with those a translator forms. @param {Forming} step @param {number} key */
    const askOther = (step, key)=>{
        const eip = Math.floor(key / 16);
        if (!step.firsts)
        {
            candidates.land(eip, key % 16);
            askLater(key, eip);
            return;
        }
        step.firsts.push(rt.firstOf(eip, key % 16));
        covered.add(key);
    };

    /** The run's modes a store's keys say, as the candidates that wait were looked for. */
    let lookedModes = 0;
    /** @param {any} record @param {number} eip @param {number} entryTop
     * @param {ReturnType<NonNullable<typeof rt.former>['formTogether']>} together */
    const formedHere = (record, eip, entryTop, together)=>{
        const made = record === null ? own().formNew(eip, entryTop, together)
            : own().formAt(eip, record.shape, together);
        // Its summary is made here too, by tables of its own; kept, it is asked again.
        rt.summaryOf(made, entryTop);
        return made;
    };
    const noRegion = ()=>null;
    /** For a run that profiles: a region formed here with no record, and how much of it ran.
     * @param {any} region @param {number} eip @param {(address: number) => boolean} seen */
    const noteFormedHere = (region, eip, seen)=>{
        const callee = calleesBatched.has(eip);
        const hulls = own().unrunHulls.filter(one=>one.entry !== eip
            && eip >= one.from && eip < one.to);
        const past = formedPast[hulls.some(one=>one.stops.has(eip)) ? 'stop'
            : own().pastStops.has(eip) ? 'past' : hulls.length > 0 ? 'hull' : 'outside'];
        past.regions++;
        past.blocks += region.blocks.length;
        past.bytes += region.blocks.reduce((/** @type {number} */ sum, /** @type {any} */ one)=>sum + one.end - one.start, 0);
        for (const [at, reach] of reachesOf(region))
        {
            if (!formedReach.has(at))
            {
                const block = blockAt(region, at);
                formedReach.set(at, [reach, seen(at), block === undefined ? 0
                    : block.end - block.start, callee]);
            }
        }
        for (const block of region.blocks)
        {
            if (!formedReach.has(block.start))
            {
                formedReach.set(block.start, [-1, seen(block.start),
                    block.end - block.start, callee]);
            }
        }
    };
    /** @param {any} region @param {number} start */
    const blockAt = (region, start)=>region.blocks.find((/** @type {any} */ block)=>
        block.start === start);

    /** Read anew at each look: a region formed meanwhile may ask for its callees.
     * @param {Forming} step */
    const isAsking = step=>step.asking === true;
    /**
     * Forms the batch `forming` holds from where it stopped, until it is whole
     * or the call has taken the credit, and then sends it on. A candidate is
     * taken from the queue as it is formed, so one the batch did not reach
     * yet is a candidate as any other while the guest runs.
     *
     * @returns {number} regions published
     */
    const formOn = ()=>{
        const step = /** @type {NonNullable<typeof forming>} */ (forming);
        const { batch, formed, takenAt } = step;
        const left = holding() ? creditNow() : Infinity;
        if (left <= 0)
        {
            counts.heldBack++;
            resumeWanted = true;
            return 0;
        }
        const until = performance.now() + left;
        const first = step.next;
        const formedAt = clock();
        // A diagnostic run with classes left out keeps no translations.
        const store = storeHere();
        // A store that answers a turn later is asked for the candidates' records
        // before they are formed, and the step goes on when they are back.
        const asks = store !== null && settings.summaries !== false
            && typeof store.getManyNow !== 'function' && typeof store.getNow !== 'function';
        if (isAsking(step))
        {
            return 0;
        }
        if (step.known === undefined)
        {
            step.known = null;
            if (store !== null)
            {
                step.known = new Map();
                typeof store.getManyNow === 'function' && prefetch(step, store);
            }
        }
        if (asks && askBefore(step, store, step.next, sendNext))
        {
            return 0;
        }
        const modes = (rt.loose ? 1 : 0) | (rt.readsChecked ? 2 : 0) | (rt.mapped ? 4 : 0);
        if (modes !== lookedModes)
        {
            candidates.relook();
            lookedModes = modes;
        }
        // Nothing runs while this call forms, so its regions share what
        // decoding finds; the guest runs between two calls, which may write
        // the code over. Made with the first of them: most are a translator's.
        /** @type {ReturnType<NonNullable<typeof rt.former>['formTogether']> | null} */
        let together = null;
        for (; step.next < batch.length; step.next++)
        {
            if (step.next > first && (performance.now() >= until || waitedFor())
                || isAsking(step))
            {
                break;
            }
            const candidate = batch[step.next];
            const stays = step.stored !== undefined;
            // Of the store's own what is asked for waits on until it is a hit, and is looked
            // for this once; a callee brought was not asked for.
            if (stays && step.next < /** @type {number} */ (step.stored)
                && candidates.heatOf(Math.floor(candidate / 16), candidate % 16) < 0)
            {
                continue;
            }
            let key = candidate;
            let eip = Math.floor(key / 16);
            // The store said it has none as this waited: asked again, that was a
            // key and a file's name made to hear the same. Not beside other executors, whose
            // record may have come since.
            const none = !stays && codeShared === null
                && candidates.isNotStored(eip, key % 16);
            stays ? candidates.looked(eip, key % 16) : candidates.unqueue(eip, key % 16);
            // A block of a region the store holds: that region is formed, which the
            // store answers, and has an entry here once published.
            const owner = storedOwner(eip, key % 16, !stays);
            if (owner >= 0)
            {
                key = owner;
                eip = Math.floor(owner / 16);
                counts.toStoredRegion += stays ? 0 : 1;
            }
            const entryTop = key % 16;
            if (!stays)
            {
                candidates.fly(eip, entryTop, takenAt);
                noteWay(eip, 'taken');
                noteWay(eip, 'batch', batch.length);
            }
            // A candidate that has an entry by now -- a block of a region
            // published while it waited, the return address of a call the
            // interpreter met before its caller's region came back -- would
            // be formed again as a region of its own.
            if (covered.has(keyOf(eip, ANY_TOP)) || covered.has(key)
                || coveredOut(eip, entryTop)
                || closedIn.has(eip) || owner < 0 && entries.entryOf(eip, entryTop) >= 0)
            {
                if (!stays)
                {
                    candidates.land(eip, entryTop);
                    rt.hotWaits.left(eip, 'another region\'s');
                    owner >= 0 && rt.notSent(candidate);
                }
                continue;
            }
            // One the store holds is formed as its record says (`recordBefore`).
            const record = none && owner < 0 ? null : recordBefore(step, store, eip, entryTop);
            if (stays && record === null)
            {
                if (step.absent === true && owner < 0)
                {
                    candidates.notStored(eip, entryTop);
                }
                continue;
            }
            if (record === null && store !== null && codeShared !== null
                && settings.formingMarkMs > 0)
            {
                // Another executor forms it now: its record is waited for, the code
                // interpreted meanwhile, rather than a second module of it made here.
                if (codeShared.formingElsewhere(key, settings.formingMarkMs))
                {
                    counts.formingElsewhere++;
                    candidates.land(eip, key % 16);
                    askLater(key, eip);
                    continue;
                }
                codeShared.markForming(key);
            }
            record === null && rt.madeLog?.missed(eip);
            if (record === null && step.firsts && (none && owner < 0
                || step.absent === true || recordMissing(step, store, eip, entryTop)))
            {
                rt.missedInStore(store);
                step.firsts.push(rt.firstOf(eip, entryTop));
                covered.add(key);
                continue;
            }
            let region = regionOfRecord(record, eip);
            if (region === null && rt.former === null)
            {
                if (record !== null)
                {
                    // Of other bytes: what a translator forms here now is kept in its place, for
                    // a record beside it is found by the hash of a region formed first.
                    counts.missChanged++;
                    counts.missBytes++;
                }
                stays ? candidates.notStored(eip, entryTop)
                    : askOther(step, key);
                continue;
            }
            if (region === null)
            {
                together ??= own().formTogether();
                region = rt.withTables(formedHere, noRegion, record, eip, entryTop, together);
            }
            else if (rt.withTables(rt.summaryOf, noRegion, region, entryTop) === null)
            {
                region = null;
            }
            if (region === null)
            {
                stays || rt.askWithRoom(eip, entryTop);
                continue;
            }
            import.meta.BOTTLIFY_DIAGNOSTICS !== false && profiling && record === null
                && rt.seen !== null && noteFormedHere(region, eip, rt.seen);
            // What the region calls directly lands in the same batch, so
            // the call and the return transfer without a miss -- each
            // callee at the top the call site has, which the tracker
            // knows wherever it reached the block: batching it at the
            // entry's top compiled a callee nobody calls for a region
            // whose own x87 moved the stack before the call. Up to the
            // batch's ceiling, not its usual size: a loader's function
            // calls dozens, each of which the interpreter otherwise ran
            // and whose loop, hot first, became a region of its own
            // headed there rather than at the function's start.
            const asked = batch.length;
            caller[0] = eip;
            eachCall(rt.summaryOf(region, entryTop), entryTop, bringCallee);
            if (batch.length > asked && store !== null && typeof store.getManyNow === 'function')
            {
                prefetch(step, store, asked);
            }
            else if (batch.length > asked && asks)
            {
                // The callees it added are asked for; the step waits at the next.
                askBefore(step, store, asked, sendNext);
            }
            region.refused.forEach(noteRefused);
            // The entry's own block decides whether nothing was formed:
            // the first in address order is another block wherever the
            // region reaches code below the entry.
            // One a record stands for was stored with an entry that runs.
            const entryBlock = /** @type {import('./summary.js').SummedRegion} */ (region)
                .summary !== undefined ? null : blockAt(region, eip);
            if (entryBlock !== null
                && (entryBlock === undefined || own().instructionCount(entryBlock) === 0))
            {
                // Barren, and not in flight: nothing will publish it, and the
                // address may be asked for again once its page is written.
                barrenAdd(eip, entryTop, 'formed nothing');
                candidates.land(eip, key % 16);
                stays && candidates.unqueue(Math.floor(candidate / 16), candidate % 16);
                continue;
            }
            /** @type {any} */
            const one = { region, entryTop, candidate, stamp: stampOf(region), cached: null,
                loose: rt.loose, wrapped: !rt.readsChecked, flat: !rt.mapped,
                checked: checkedAt(region, entryTop),
                unstored: none && owner < 0 };
            precisionFlags(region, entryTop, one);
            if (record !== null)
            {
                // Formed with the record's callees, and translated with them should
                // the record be refused: the translator forms the region again from
                // what it is sent, and refuses it when it hashes otherwise.
                one.formedAs = record.key;
                one.formedRegion = region;
                if (record.shape.targets !== undefined)
                {
                    one.targets = record.shape.targets;
                }
            }
            formed.push(one);
            coverWith(region, entryTop);
        }
        counts.formingMs += clock() - formedAt;
        if (step.next < batch.length)
        {
            // The guest runs before the rest is formed: what is formed so far
            // is read again when it is published.
            for (const one of formed)
            {
                one.waited = true;
            }
            counts.formedInPart++;
            resumeWanted = true;
            return 0;
        }
        if (step.stored !== undefined && formed.length === 0)
        {
            forming = null;
            return 0;
        }
        /** @type {'done' | 'part' | 'later' | null} */
        let looked = null;
        if (store !== null && step.lookup !== null)
        {
            const lookupAt = clock();
            looked = lookUpOn(step, store, until, step.next > first);
            counts.lookupMs += clock() - lookupAt;
            if (looked === 'part')
            {
                // The guest runs before the rest is answered: what is formed
                // is read again when it is published.
                for (const one of formed)
                {
                    one.waited = true;
                }
                counts.lookedUpInPart++;
                resumeWanted = true;
                return 0;
            }
            if (looked === 'later')
            {
                step.lookup = null;
            }
        }
        if (step.forTranslator && freeTranslator() === null
            && (translators.some(one=>!one.leaving) || rt.awaitingLend || rt.emitter === null))
        {
            // Whole, it waits for a translator: one was free when it was taken,
            // or loading, and while it formed a pool took that one back as
            // idle, or the run's pool had its workers between processes --
            // emitted here instead, a batch of hundreds of regions held the
            // thread for a third of a second. An answer, or a translator
            // ready, calls back.
            for (const one of formed)
            {
                one.waited = true;
            }
            counts.formedWaiting++;
            return 0;
        }
        forming = null;
        // A region formed by an earlier call was formed from bytes the guest
        // may have written since: one that reads otherwise now goes, and is
        // asked for again. Sent on, the translator
        // would form it again from the bytes there now, refuse it as changed,
        // and leave its address barren until its page was written once more.
        for (let at = formed.length - 1; at >= 0; at--)
        {
            const { region, waited } = formed[at];
            if (waited === true && rt.regionWritten(region))
            {
                counts.dropped++;
                rt.askAgain(formed[at]);
                formed.splice(at, 1);
            }
        }
        // Those formed with the answer go in the same batch, past the store's lookups.
        const { firsts, stored } = step;
        const finish = stored === undefined ? finishBatch : finishStored;
        // Mostly one of the two: spread together, each was an object more.
        const whole = !firsts?.length ? formed : formed.length === 0 ? firsts
            : [...formed, ...firsts];
        if (store === null)
        {
            return finishBatch(whole, null);
        }
        const lookupAt = clock();
        if (looked === 'done')
        {
            counts.lookedUpNow++;
            const published = finish(whole, store);
            // A batch the store answered whole has no answer to come back
            // with, which is what sends the next one for the asks still owed:
            // the next goes after this turn, as it would after the worker's.
            queueMicrotask(sendNext);
            return published;
        }
        // A store that cannot answer at once answers off the slice path:
        // the batch's records are requested here and the slice goes on. The
        // batch is published when the bytes are back -- between frames, as
        // instantiation already is -- and a region not back is not
        // published this frame. `lookupMs` is the engine thread's own time
        // to start them.
        storePending = true;
        counts.lookedUpLater++;
        // The guest runs on while the store answers.
        lookUpLater(formed, store, ()=>{
            storePending = false;
            for (const one of formed)
            {
                one.waited = true;
            }
            finish(whole, store);
            sendNext();
        }, step.known ?? undefined);
        counts.lookupMs += clock() - lookupAt;
        return 0;
    };
    return {
        get postingAlone(){ return postingAlone; },
        get runtimeApi(){ return runtimeApi; },
        set runtimeApi(value){ runtimeApi = value; },
        holding,
        creditNow,
        /** Nothing runs on this thread meanwhile: forming has all of it (`holdMs`). */
        refillCredit(){
            credit[0] = settings.holdMs;
        },
        sendNext,
        awaitsTurn,
        get resumeWanted(){ return resumeWanted; },
        set resumeWanted(value){ resumeWanted = value; },
        translateNow,
        calleesBatched,
        formedReach,
        formedPast,
    };
}
