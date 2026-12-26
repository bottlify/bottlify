/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The translator's candidates: the queue of addresses to form a region at,
 * in buckets by heat (the hottest formed first, the coldest evicted past
 * `maxQueued`), the addresses a region formed nothing at (`barren`), the
 * untranslated exits counted per address until one is a candidate of its own
 * (`met`, `exitTargets`), the candidates already in a batch out
 * (`inFlight`) and the page watch that lets a write pass over pages holding
 * none of them. The run loop's `noteHot` and `missAt` feed it; forming takes
 * from it.
 */

import { createHotWaits } from './hot-waits.js';
import { Candidates, bucketOf } from './candidates.js';
import { ANY_TOP } from './entries.js';
import { COUNT, MetRows } from './met-rows.js';
import { PageFlag } from './pages.js';

/** The counts of `met`, and the words of `exitTargets` past its count. */
export const MISSES = COUNT, HEATS = COUNT + 1, AGAINS = COUNT + 2;
export const EXIT_HELD = COUNT + 1, EXIT_TOPS = COUNT + 2, EXIT_FIRST = COUNT + 3,
    EXIT_LAST = COUNT + 4;
/** Among an exit target's tops: left for a thousand times with its region there. */
export const EXIT_BACK = 1 << 8;
/** A time of an exit, -1 before there is one. @param {number} word */
export const exitTime = word=>word - 1;

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 */
export function createQueue(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { codePages, settings } = /** @type {import('./state.js').Base} */ (state);
    const { counts } = rt;
    // Most host writes meet no page with a region or a key. Keep one bit per page for each to
    // skip them.
    const marks = new Uint8Array((1 << 20) / 4);
    /** @param {number} page @param {number} flag */
    const watch = (page, flag)=>{ marks[page >>> 2] |= flag << ((page & 3) * 2); };
    /** @param {number} page @param {number} flag */
    const unwatch = (page, flag)=>{ marks[page >>> 2] &= ~(flag << ((page & 3) * 2)); };
    /** @param {number} page */
    const watched = page=>(marks[page >>> 2] & (3 << ((page & 3) * 2))) !== 0;
    // Named for a run whose buffers are listed (core's `system/buffers.js`),
    // which puts its helpers under this key while it watches.
    /** @type {any} */ (globalThis)[Symbol.for('bottlify.buffers')]?.note(
        { layer: 'cork', purpose: 'page watch table' }, marks.buffer);
    const WATCH_REGIONS = 1;
    const WATCH_KEYS = 2;
    /**
     * The candidates by heat (the interpreter's visit count under cork, 0 from the sampler), each
     * bucket in arrival order. A batch takes the hottest first, so a loader's run-twice code
     * waits behind the loop it ran a thousand times, and the queue is capped: past `maxQueued`
     * the coldest, oldest candidate is evicted - the interpreter keeps counting it and notes it
     * again should it get hot. Barren is per top: a region that formed nothing at one top says
     * nothing about a region for another.
     */
    const candidates = new Candidates(settings.run,
        (page, noted)=>(noted ? watch : unwatch)(page, WATCH_KEYS));
    /** The bucket from which a waiting candidate is hot (met eight times or more while it waits). */
    const HOT_BUCKET = 3;
    /** When the queue last began to fill (`gatherMs`). */
    const gathering = Float64Array.of(0);
    /** Adds a candidate at its heat, evicting the coldest when the queue is full.
     * @param {number} eip @param {number} top @param {number} hotness */
    const enqueue = (eip, top, hotness)=>{
        if (candidates.queued >= settings.maxQueued)
        {
            candidates.evict();
            counts.queueEvictions++;
        }
        if (settings.gatherMs > 0 && candidates.queued === 0)
        {
            gathering[0] = performance.now();
        }
        noteWay(eip, 'queued');
        rt.madeLog?.asked(eip);
        candidates.enqueue(eip, top, bucketOf(hotness));
    };
    /** Whether a candidate at this address is barren for this top.
     * @param {number} eip @param {number} top */
    const barrenHas = (eip, top)=>candidates.barrenWhy(eip, top & 7) !== null;
    /** Not of an address whose page is shut now, held for a reader or closed: that says nothing
     * of its code, and nobody writes the page as it is opened, which alone has it asked for again.
     * @param {number} eip @param {number} top @param {string} why */
    const barrenAdd = (eip, top, why)=>{
        if ((codePages.get(eip >>> 12) & (PageFlag.INACCESSIBLE | PageFlag.NO_EXECUTE)) !== 0)
        {
            return;
        }
        if (top === ANY_TOP)
        {
            // A region indifferent to the stack is empty for every top.
            for (let t = 0; t < 8; t++)
            {
                candidates.setBarren(eip, t, why);
            }
            return;
        }
        candidates.setBarren(eip, top & 7, why);
    };
    /** Why a top at this address is barren, or null where none is: for the
     * diagnostics. @param {number} eip */
    const barrenAt = eip=>{
        for (let top = 0; top < 8; top++)
        {
            const why = candidates.barrenWhy(eip, top);
            if (why !== null)
            {
                return why;
            }
        }
        return null;
    };
    /**
     * What was met at an address and top (`MISSES`, `HEATS`, `AGAINS`): the untranslated exits
     * to it, so misses at one top never stand in for another's threshold; how often the machine
     * stood at one that has a region for another top, or a block with no entry of its own, the
     * heat a variant is noted with; and how often in a row a region taken into a batch did not
     * come of it. Bounded, and fading: a program leaves for millions of addresses, and one met
     * once must not hold a place against one met often.
     */
    const met = new MetRows(settings.run, { rows: 4096, words: 8, counts: 3, fades: true });
    /** The untranslated exits by target address over the whole run, for the diagnostics'
     * histogram: the misses are forgotten when they become candidates, but what the translator
     * never reached is exactly what this is read for. Beside the count, how many were left on
     * purpose, the tops they were at, a bit each, with `EXIT_BACK`, and when (`exitTime`). */
    const exitTargets = new MetRows(settings.run, { rows: 4096, words: 8 });
    /** The steps of a target's wait (`noteWay`). @type {Map<number, Record<string, number>>} */
    const exitWays = new Map();
    /** How long what was asked for ran interpreted (`timings`). */
    const hotWaits = createHotWaits(()=>performance.now());
    /** When the runtime was made, for the exits' times. */
    const bornAt = performance.now();
    /**
     * Where a target that exits waited for its translation (`way`, with
     * `timings`): the first time it was queued, taken into a batch (and the
     * batch's size), sent to a worker, answered, and published - so a stall on
     * cold code says whether the queue, the worker or the publishing held it.
     * @param {number} address @param {string} step @param {number} [value]
     */
    const noteWay = (address, step, value = Math.round(performance.now() - bornAt))=>{
        if (settings.timings === true && step === 'queued')
        {
            hotWaits.asked(address);
        }
        else if (settings.timings === true && step === 'published')
        {
            hotWaits.ready(address);
        }
        if (settings.timings === true && exitTargets.find(address, 0) >= 0)
        {
            const way = exitWays.get(address) ?? {};
            way[step] ??= value;
            exitWays.set(address, way);
        }
    };
    /** When the host's event loop last came round, the two latest a tick armed here saw. */
    let turns = [0, 0];
    let tickArmed = false;
    const armTick = ()=>{
        if (tickArmed)
        {
            return;
        }
        tickArmed = true;
        setTimeout(()=>{
            tickArmed = false;
            turns = [turns[1], performance.now()];
        }, 0);
    };
    /**
     * Whether what went to the worker at `since` is overdue: past `inFlightMs`
     * by the clock, and the event loop come round twice since, in which an
     * answer already waiting would have been delivered. The clock alone gave
     * up answers that a long hold of the engine thread -- a slice, a shader's
     * compile -- had only kept in the queue, and threw their work away.
     * @param {number} since
     */
    const overdue = since=>{
        if (performance.now() - since < settings.inFlightMs)
        {
            return false;
        }
        if (turns[0] > since + settings.inFlightMs)
        {
            return true;
        }
        armTick();
        return false;
    };
    return {
        candidates,
        HOT_BUCKET,
        enqueue,
        gathering,
        watch,
        unwatch,
        watched,
        WATCH_REGIONS,
        barrenHas,
        barrenAdd,
        barrenAt,
        met,
        exitTargets,
        exitWays,
        bornAt,
        noteWay,
        hotWaits,
        overdue,
    };
}
