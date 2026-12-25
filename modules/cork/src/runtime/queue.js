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
 * (`misses`, `exitTargets`), the candidates already in a batch out
 * (`inFlight`) and the page watch that lets a write pass over pages holding
 * none of them. The run loop's `noteHot` and `missAt` feed it; forming takes
 * from it.
 */

import { createHotWaits } from './hot-waits.js';
import { Candidates, bucketOf } from './candidates.js';
import { ANY_TOP } from './entries.js';

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 */
export function createQueue(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { settings } = /** @type {import('./state.js').Base} */ (state);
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
    /** Adds a candidate at its heat, evicting the coldest when the queue is full.
     * @param {number} eip @param {number} top @param {number} hotness */
    const enqueue = (eip, top, hotness)=>{
        if (candidates.queued >= settings.maxQueued)
        {
            candidates.evict();
            counts.queueEvictions++;
        }
        noteWay(eip, 'queued');
        rt.madeLog?.asked(eip);
        candidates.enqueue(eip, top, bucketOf(hotness));
    };
    /** Whether a candidate at this address is barren for this top.
     * @param {number} eip @param {number} top */
    const barrenHas = (eip, top)=>candidates.barrenWhy(eip, top & 7) !== null;
    /** @param {number} eip @param {number} top @param {string} why */
    const barrenAdd = (eip, top, why)=>{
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
    /** @type {Map<number, number>} untranslated exits by target and top: a
     * count per key(eip, top), so misses at one top never stand in for
     * another's threshold. Keyed to the address for the histogram. */
    const misses = new Map();
    // The untranslated exits by target address over the whole run, for the
    // diagnostics' histogram: the misses are forgotten when they become
    // candidates, but what the translator never reached is exactly what this
    // is read for. Bounded like `misses`; the coldest target makes room. With
    // the count, the tops its exits were at, a bit each.
    /** @type {Map<number, { count: number, held: number, tops: number, first: number,
     *     last: number, back: boolean, way?: Record<string, number> }>} */
    const exitTargets = new Map();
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
        const target = exitTargets.get(address);
        if (settings.timings === true && target !== undefined)
        {
            target.way ??= {};
            target.way[step] ??= value;
        }
    };
    const EXIT_TARGETS_CAP = 4096;
    /**
     * How often the machine stood at an address that has a region for another
     * top (or a block with no entry of its own), per key(eip, top): the heat a
     * variant is noted with, so one the machine keeps arriving at climbs the
     * queue rather than waiting in its bottom bucket behind a loader's cold
     * starts while its code runs interpreted. Halved past a cap.
     * @type {Map<number, number>}
     */
    const variantHeat = new Map();
    // How many addresses the untranslated-exit count holds at once. A real
    // program leaves for millions of addresses and the map filled in seconds;
    // the old rule stopped recording new ones once it did, so no address
    // reached after the fill could ever climb to the threshold and a
    // straight-line loader never became a candidate. The oldest is evicted
    // instead, and the counts halve every cap insertions so an address hit
    // once does not hold a slot against one hit often.
    const MISSES_CAP = 4096;
    /** Every count halved, one of a single visit gone. @param {Map<number, number>} seen */
    const decay = seen=>{
        for (const [key, count] of seen)
        {
            if (count <= 1)
            {
                seen.delete(key);
            }
            else
            {
                seen.set(key, count >> 1);
            }
        }
    };
    const decayMisses = ()=>decay(misses);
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
        watch,
        unwatch,
        watched,
        WATCH_REGIONS,
        barrenHas,
        barrenAdd,
        barrenAt,
        misses,
        exitTargets,
        bornAt,
        noteWay,
        hotWaits,
        EXIT_TARGETS_CAP,
        variantHeat,
        decay,
        MISSES_CAP,
        decayMisses,
        overdue,
    };
}
