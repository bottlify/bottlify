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
import { ANY_TOP, keyOf } from './entries.js';
import { PageFlag } from './pages.js';

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 */
export function createQueue(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { codePages, settings } = /** @type {import('./state.js').Base} */ (state);
    const { counts } = rt;
    /** @type {Map<number, number>} candidates not yet formed: key(eip, top) -> eip */
    const queue = new Map();
    /** The candidates by heat: bucket b holds the ones whose heat (the
     * interpreter's visit count under cork, 0 from the sampler) is in
     * [2^b, 2^(b+1)), the last bucket everything from 256 up; each in arrival
     * order. A batch takes the hottest first, so a loader's run-twice code
     * waits behind the loop it ran a thousand times, and the queue is capped:
     * past `maxQueued` the coldest, oldest candidate is evicted -- the
     * interpreter keeps counting it and notes it again should it get hot.
     * @type {Map<number, number>[]} */
    const buckets = Array.from({ length: 9 }, ()=>new Map());
    /** The bucket from which a waiting candidate is hot (met eight times or more while it waits). */
    const HOT_BUCKET = 3;
    /** @type {Map<number, number>} key -> its bucket */
    const heatOf = new Map();
    /** @param {number} hotness */
    const bucketOf = hotness=>{
        let b = 0;
        let h = hotness >>> 1;
        while (h > 0 && b < 8)
        {
            b++;
            h >>>= 1;
        }
        return b;
    };
    /** Removes a candidate from the queue and its bucket. @param {number} key */
    const unqueue = key=>{
        queue.delete(key);
        const b = heatOf.get(key);
        if (b !== undefined)
        {
            buckets[b].delete(key);
            heatOf.delete(key);
        }
    };
    /** Adds a candidate at its heat, evicting the coldest when the queue is full.
     * @param {number} key @param {number} eip @param {number} hotness */
    const enqueue = (key, eip, hotness)=>{
        if (queue.size >= settings.maxQueued)
        {
            for (const bucket of buckets)
            {
                if (bucket.size > 0)
                {
                    const [oldest] = bucket.keys();
                    unqueue(oldest);
                    dropKey(oldest);
                    counts.queueEvictions++;
                    break;
                }
            }
        }
        const b = bucketOf(hotness);
        noteWay(eip, 'queued');
        rt.madeLog?.asked(eip);
        queue.set(key, eip);
        buckets[b].set(key, eip);
        heatOf.set(key, b);
        noteKey(key);
    };
    /** @type {Map<number, number>} key(eip, top) -> eip of a candidate a region
     * formed nothing at, until its page moves. Per top: a region that formed
     * nothing at one top says nothing about a region for another -- the entry
     * block a top compiles empty is emptiness for that top alone. */
    const barren = new Map();
    /** @type {Map<number, Set<number>>} page -> the queue/barren keys on it.
     * A host write invalidates its page every time, and copying two whole maps
     * per write (a loading run's writes are thousands a second) was the cost;
     * this clears a page's own keys instead. */
    const pageKeys = new Map();
    // Most host writes miss both maps. Keep one bit per map and page to skip them.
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
    /** @param {number} key */
    // A key is eip * 16 + top, past 2^32 for an address above 256 MB, so its
    // page is a division rather than a shift, which would wrap there.
    const pageOfKey = key=>Math.floor(key / 65536);
    /** @param {number} key */
    const noteKey = key=>{
        const page = pageOfKey(key);
        let keys = pageKeys.get(page);
        if (!keys)
        {
            keys = new Set();
            pageKeys.set(page, keys);
            watch(page, WATCH_KEYS);
        }
        keys.add(key);
    };
    /** @param {number} key */
    const dropKey = key=>{
        const page = pageOfKey(key);
        const keys = pageKeys.get(page);
        if (keys)
        {
            keys.delete(key);
            if (keys.size === 0)
            {
                pageKeys.delete(page);
                unwatch(page, WATCH_KEYS);
            }
        }
    };
    /** Whether a candidate at this address is barren for this top.
     * @param {number} eip @param {number} top */
    const barrenHas = (eip, top)=>barren.has(keyOf(eip, top & 7));
    /** Why each barren key is: read by the diagnostics alone.
     * @type {Map<number, string>} */
    const barrenWhy = new Map();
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
                const key = keyOf(eip, t);
                barren.set(key, eip);
                barrenWhy.set(key, why);
                noteKey(key);
            }
            return;
        }
        const key = keyOf(eip, top & 7);
        barren.set(key, eip);
        barrenWhy.set(key, why);
        noteKey(key);
    };
    /** Why a top at this address is barren, or null where none is: for the
     * diagnostics. @param {number} eip */
    const barrenAt = eip=>{
        for (let top = 0; top < 8; top++)
        {
            if (barren.has(keyOf(eip, top)))
            {
                return barrenWhy.get(keyOf(eip, top)) ?? 'not said';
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
    /** Candidates taken into a batch that has not published yet, by when: noted
     * again meanwhile they are not queued a second time (the interpreter keeps
     * meeting them while the batch is with the worker). A batch that never
     * comes back frees them once it is overdue.
     * @type {Map<number, number>} */
    const inFlight = new Map();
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
        queue,
        buckets,
        HOT_BUCKET,
        heatOf,
        barrenWhy,
        bucketOf,
        unqueue,
        enqueue,
        barren,
        pageKeys,
        watch,
        unwatch,
        watched,
        WATCH_REGIONS,
        WATCH_KEYS,
        dropKey,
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
        inFlight,
        overdue,
    };
}
