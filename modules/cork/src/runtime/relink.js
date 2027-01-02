/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Forming again what runs: the steps that take over regions already
 * published. A relink gathers the running regions' functions into fewer,
 * larger modules, in chunks a worker forms and emits again
 * (`relinkStep`); a merge moves a region into the module that calls it most
 * (`mergeStep`, where modules are placed in the table); indirect calls are
 * sampled and a region is formed again with the callees that take its calls
 * (`sampleCalls`, `reformStep`); and a region whose closed loop blocks
 * translated code keeps leaving for is formed again with copies
 * (`againStep`). Each goes alone: it replaces regions that are running.
 */

import { bufferNow } from './buffer-now.js';
import { CallSamples } from './call-samples.js';
import { storedIn } from './stored-functions.js';
import { placesInto, relinkPages } from './emit-jobs.js';
import { relinkJob } from './relink-job.js';
import { readableFrameOffset } from './pages.js';
import { CallProfile } from './state-places.js';
import { holds } from './translators.js';

/** @typedef {import('./state.js').RegionRecord} RegionRecord */
/** @typedef {import('./state.js').Placed} Placed */
/** @typedef {import('./state.js').Held} Held */

/**
 * What a call formed into its region is taken to save, counted in the compares
 * a call makes to find its callee among those formed in. A wasm call between
 * regions and its return are about a hundred and forty machine instructions
 * (the state written and read back on both sides, the entry hash, the call
 * itself) and a compare with its branch two, which would say seventy; half of
 * that leaves room for what a larger region costs besides - its compile, the
 * registers V8 spills in a longer function.
 */
const CALL_IN_COMPARES = 32;
/** The least share of a call's samples its callees formed in take together:
 * below it the region is not worth forming again. */
const WORTH_SHARE = 8;
/** How long a relink's chunk waits with none more of its records back from the run's disk, in ms
 * of the host's clock: past it, the regions of the rest are emitted again. */
const STORED_BACK_MS = 250;

/**
 * The callees of an indirect call worth forming into its region, by the
 * samples of where it went (`targets`: a callee and how many of the `total`
 * went to it): the most sampled first, as many of them as leave the call
 * cheapest. A callee formed in saves its own calls the wasm call
 * (`CALL_IN_COMPARES`) and costs every call that goes past it a compare, so
 * the two dozen methods a virtual call is spread evenly over all pay, and of a
 * call spread over hundreds none does: no share of it pays for the compares
 * the rest would make. A callee's count is taken down by `doubt` first - of a
 * call spread evenly over five hundred, a hundred samples show a few callees
 * three times, which says nothing of them - and callees that together take
 * under an eighth of the samples (`WORTH_SHARE`) are left: a few such, a little
 * above the rest by chance, would have the region formed again for nothing.
 *
 * They are given by address, not by their samples: which of two methods had
 * more is when the samples were read - a reading holds the last calls of a
 * slice, so of two methods one called twice as often as the other, the rarer
 * was five deviations above it in one run's samples and below it in
 * another's. The order decides which are formed in when not all fit, and the
 * same callees named two ways were two records of one region; the call
 * itself finds its target among them by address (`predictCall`), so its code
 * is the same however they were sampled (`prediction-order.itest.js`).
 *
 * @param {Uint32Array} targets  its callees in the order they were met, `seen` of them; the
 *     ones worth it come first after, by address
 * @param {Uint32Array} counts  how often each was, moved with them
 * @param {number} seen @param {number} total
 * @param {number} most  how many a call may have formed in
 * @param {number} [doubt]
 * @returns {number}  how many are worth it
 */
export function calleesWorth(targets, counts, seen, total, most, doubt = 1){
    let best = 0;
    let saved = 0;
    let taken = 0;
    let covered = 0;
    let walked = 0;
    for (let k = 1; k <= Math.min(most, seen); k++)
    {
        const count = nextRanked(targets, counts, seen, k - 1);
        const share = Math.max(0, count - doubt) / total;
        if (share === 0)
        {
            break;
        }
        covered += share;
        // A call to the k-th makes k compares, one that goes past them all k too.
        walked += share * k;
        const net = CALL_IN_COMPARES * covered - walked - (1 - covered) * k;
        if (net > saved)
        {
            saved = net;
            best = k;
            taken = covered;
        }
    }
    if (taken * WORTH_SHARE < 1)
    {
        return 0;
    }
    byAddress(targets, best);
    return best;
}

/**
 * Brings the callee met most often from `at` on to it, the first met of equals, those it passes
 * keeping their order. @param {Uint32Array} targets @param {Uint32Array} counts
 * @param {number} seen @param {number} at @returns {number} how often it was met
 */
function nextRanked(targets, counts, seen, at){
    let most = at;
    for (let i = at + 1; i < seen; i++)
    {
        most = counts[i] > counts[most] ? i : most;
    }
    const target = targets[most], count = counts[most];
    targets.copyWithin(at + 1, at, most);
    counts.copyWithin(at + 1, at, most);
    targets[at] = target;
    counts[at] = count;
    return count;
}

/** Sorts the first `length` addresses. @param {Uint32Array} addresses @param {number} length */
function byAddress(addresses, length){
    for (let i = 1; i < length; i++)
    {
        const address = addresses[i];
        let at = i;
        for (; at > 0 && addresses[at - 1] > address; at--)
        {
            addresses[at] = addresses[at - 1];
        }
        addresses[at] = address;
    }
}

/** What a call has formed in where it has nothing. @type {number[]} */
const NO_CALLEES = [];

/** Whether the address at `at` is in a list: handed over by itself, it would be a number on the
 * heap. @param {number[]} list @param {Uint32Array} addresses @param {number} at */
function isAmong(list, addresses, at){
    for (let i = 0; i < list.length; i++)
    {
        if (list[i] === addresses[at])
        {
            return true;
        }
    }
    return false;
}

/** @param {ArrayBufferLike} buffer */
const isShared = buffer=>typeof SharedArrayBuffer !== 'undefined'
    && buffer instanceof SharedArrayBuffer;

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 */
export function createRelink(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { clock, codeBase, codeShared, emitLayout, entries, formOptions, found,
        layout, ramOf, settings, table, view } = /** @type {import('./state.js').Base} */ (state);
    const { CALL_SITES_CAP, applyRelink, byPage, copiesWanted, counts, emitOptions,
        finishBatch, forgetClosed, freeTranslator, logOf, placedLive,
        precisionFlags, precisionJob, recordAt, regions, stampOf, translatorReady
    } = rt;
    /** The chunks of running regions a relink still has to gather, or null between
     * relinks. @type {RegionRecord[][] | null} */
    let relinkQueue = null;
    /** A relink's lookups of what other executors relinked (`relinkedElsewhere`), while
     * they are out. @type {Promise<void> | null} */
    let adopting = null;
    /** What `relinkQueue` is while it holds regions to take from another executor's modules:
     * those not found there so far, how many moved, and who is told both at its end.
     * @type {{ left: RegionRecord[], moved: number,
     *     then?: (left: RegionRecord[], moved: number) => void } | null} */
    let taking = null;
    /** The stored functions as this thread reads them, for a relink with no worker.
     * @type {ReturnType<typeof storedIn> | undefined} */
    let storedHere;
    /** Whether this runtime has the process's relink (`claimRelink`). */
    let claimed = false;
    /** The relinks of the process in the store when this runtime last took them up. */
    let storedSeen = 0;
    /**
     * Whether another executor relinked since this one last did: it found the program
     * quiet, which is the process's, so this one's own relink due waits for no quiet of
     * its own. An executor meeting new code all the time never had one, and held every
     * batch it made: Doom 3's second held 482 modules where the first held 29.
     */
    let quietElsewhere = false;
    // A partial adoption leaves batches holding functions that moved. A later lookup
    // can miss while we wait for the claim, but those batches still need a relink.
    let adoptionLeft = false;
    /** Whether a region published goes to a module relinked here: one another runtime relinked is
     * known by its key and stored nowhere. @param {{ store: any, key?: string } | undefined} to */
    const ownRelink = to=>to !== undefined && (to.store !== null || to.key === undefined);
    const isRelink = (/** @type {{ relink?: unknown }} */ one)=>one.relink !== undefined;
    const isStoredRelink = (/** @type {{ relink?: { store: any } }} */ one)=>
        (one.relink?.store ?? null) !== null;
    /** Whether a region of a relink is with a translator, or back and not published: asked at
     * every batch published. */
    const relinkOut = ()=>{
        for (let i = 0; i < rt.translators.length; i++)
        {
            if (rt.translators[i].pending?.relink !== undefined)
            {
                return true;
            }
        }
        for (let i = 0; i < rt.toPublish.length; i++)
        {
            const { waiting } = rt.toPublish[i];
            for (let k = 0; k < waiting.length; k++)
            {
                if (ownRelink(waiting[k].relink))
                {
                    return true;
                }
            }
        }
        return rt.compiling.size > 0 && holds(rt.compiling, isRelink)
            || rt.uncompiled.size > 0 && holds(rt.uncompiled, isStoredRelink);
    };
    /** Whether the relink this runtime has is all published. */
    const relinkDone = ()=>relinkQueue === null && adopting === null && !relinkOut();
    /** Whether `relinkEnded` has anything to do. Asked at every turn, a relink taking minutes. */
    const relinkPending = ()=>(claimed ? relinkDone() : rt.relinkPuts.length > 0);
    /**
     * The process's relink given back once this runtime's chunks are all published, and the
     * others told once their records are in the store. Not once every batch is in: an
     * executor that keeps translating has one out at nearly every look, and held it for good.
     */
    const relinkEnded = ()=>{
        if (!claimed)
        {
            // A merge's records: no relink of the process to tell the others of.
            rt.relinkPuts.length = 0;
            return;
        }
        if (relinkDone())
        {
            claimed = false;
            const shared = /** @type {NonNullable<typeof codeShared>} */ (codeShared);
            shared.releaseRelink();
            Promise.all(rt.relinkPuts.splice(0)).then(()=>{
                // Its own relink is nothing to take up.
                const now = shared.relinkStored();
                storedSeen = storedSeen === now - 1 ? now : storedSeen;
            });
        }
    };
    /**
     * Moves the running regions not relinked here to the modules another executor relinked
     * of the same code (`relinkedElsewhere`), the rest left for a relink: false where nothing
     * goes out. What waits for them (`adopting`) goes on once they are back.
     * @param {RegionRecord[]} waiting @param {any} store
     * @param {(left: RegionRecord[], moved: number) => void} [then]  told the rest, and how
     *     many moved (none where the lookup failed)
     */
    const adopt = (waiting, store, then)=>{
        if (store === null || codeShared === null)
        {
            return false;
        }
        adopting = rt.modulesElsewhere(waiting, store).then(modules=>{
            const there = waiting.filter(record=>modules.has(record));
            taking = { left: waiting.filter(record=>!modules.has(record)), moved: 0, then };
            relinkQueue = portionsOf(there, record=>modules.get(record));
        }, ()=>{
            taking = { left: waiting, moved: 0, then };
            relinkQueue = [];
        }).finally(()=>{
            adopting = null;
            taken();
            // The first portion goes at once, where none was let in just before.
            taking !== null && nextPortion(store);
        });
        return true;
    };

    /** A portion of the regions another executor relinked goes to its modules, fetched now:
     * all of a wave's held at once were tens of megabytes. @param {RegionRecord[]} chunk
     * @param {any} store */
    const takeChunk = (chunk, store)=>{
        const of = /** @type {NonNullable<typeof taking>} */ (taking);
        adopting = rt.relinkedElsewhere(chunk, store).then(({ waiting: moved, left })=>{
            of.left.push(...left);
            of.moved += moved.length;
            if (moved.length > 0)
            {
                rt.publishLater(moved);
                relinkApplied();
            }
        }, ()=>{
            of.left.push(...chunk);
        }).finally(()=>{
            adopting = null;
            taken();
        });
        return true;
    };
    /** All portions taken, what waits for the rest of them goes on. */
    const taken = ()=>{
        if (taking === null || relinkQueue !== null && relinkQueue.length > 0)
        {
            return;
        }
        const { left, moved, then } = taking;
        rt.stretches?.event(`${moved} regions to modules another executor relinked`);
        taking = null;
        relinkQueue = null;
        then?.(left, moved);
    };

    /**
     * A copy of every page the regions span, for the worker to form them
     * from: a few kilobytes a page, where posting the formed regions cloned
     * every decoded instruction (a seventh of a cold start's engine time).
     *
     * @param {Iterable<Iterable<number>>} pageSets
     * @returns {Map<number, Uint8Array>}
     */
    const copyPages = pageSets=>{
        /** @type {Map<number, Uint8Array>} */
        const copies = new Map();
        for (const set of pageSets)
        {
            for (const page of set)
            {
                if (!copies.has(page))
                {
                    const physical = readableFrameOffset(new Uint8Array(ramOf.buffer), layout,
                        codeBase + page * 4096, 4096);
                    const at = physical === null ? -1 : layout.ramBase + physical;
                    // A copy of its own: a slice of a shared memory's buffer is
                    // shared too, and cannot be transferred to the translator.
                    // A page forming read past the memory -- an import slot that
                    // names nowhere -- read as zeros there, and is zeros here.
                    copies.set(page, at >= 0 && at + 4096 <= ramOf.buffer.byteLength
                        ? new Uint8Array(ramOf.buffer, at, 4096).slice() : new Uint8Array(4096));
                }
            }
        }
        return copies;
    };

    /**
     * The pages a batch or a relink is formed over: where they lie when the
     * translator reads the guest's memory too (it is shared, or the forming is
     * here), a copy of each, given over, only to a worker it cannot be shared
     * with. A region the guest wrote under while it was formed fails its hash.
     *
     * @param {Iterable<Iterable<number>>} pageSets @param {boolean} [here]  formed on this thread
     * @returns {{ given: any, transfer: ArrayBuffer[] }}
     */
    const pagesFor = (pageSets, here = false)=>{
        if (here || isShared(ramOf.buffer))
        {
            if (Array.isArray(pageSets) && pageSets.length === 0)
            {
                // A batch of firsts alone, which say where the memory is themselves (`askOf`).
                noneGiven ??= { given: { ram: relinkPages(ramOf.buffer, layout, []) },
                    transfer: [] };
                placesInto(noneGiven.given.ram, ramOf.buffer, layout);
                return noneGiven;
            }
            const pages = new Set();
            for (const set of pageSets)
            {
                for (const page of set)
                {
                    pages.add(page);
                }
            }
            return { given: { ram: relinkPages(bufferNow(ramOf), layout, [...pages]) },
                transfer: [] };
        }
        const copies = copyPages(pageSets);
        return { given: { pages: [...copies] },
            transfer: [...copies.values()].map(bytes=>/** @type {ArrayBuffer} */ (bytes.buffer)) };
    };

    /** What is given where nothing was formed here, written over by each such batch.
     * @type {ReturnType<typeof pagesFor> | null} */
    let noneGiven = null;

    /** Where a running region's function is stored, for a relink to take it from; none where
     * no worker could read it there. @param {RegionRecord} record @param {any} store
     * @returns {import('./stored-functions.js').StoredAt | undefined} */
    const storedAt = (record, store)=>{
        const key = record.moduleKey;
        return key === undefined || !store?.recordIndex || !store.nameOf ? undefined
            : { record: store.nameOf(rt.keyOfRunning(record)), key,
                module: store.nameOf(key) };
    };
    /**
     * A chunk whose stored records are asked back from the run's disk, how many answers are
     * out, and when the last came.
     * @type {{ chunk: RegionRecord[], out: number, away: number, at: number,
     *     since: number } | null}
     */
    let coming = null;
    /** Asks the store for a chunk's records and modules to be in memory, once.
     * @param {RegionRecord[] | undefined} chunk @param {any} store */
    const bringBack = (chunk, store)=>{
        if (chunk === undefined || coming?.chunk === chunk || !store?.recordIndex || !store.warm)
        {
            return;
        }
        const now = rt.nowMs();
        const asked = coming = { chunk, out: 0, away: 0, at: now, since: now };
        /** Those asked for: a module is named by many of the chunk. @type {Set<string> | null} */
        let keys = null;
        // The regions of a module mostly come together.
        let last = '';
        for (let i = 0; i < chunk.length; i++)
        {
            const { moduleKey } = chunk[i];
            if (moduleKey === undefined)
            {
                continue;
            }
            const key = rt.keyOfRunning(chunk[i]);
            store.hot?.(key) === true || (keys ??= new Set()).add(key);
            if (moduleKey !== last)
            {
                last = moduleKey;
                store.hot?.(moduleKey) === true || (keys ??= new Set()).add(moduleKey);
            }
        }
        keys?.forEach(key=>{
            asked.out++;
            Promise.resolve(store.warm(key)).catch(()=>false).then(there=>{
                asked.out--;
                asked.away += there ? 0 : 1;
                asked.at = rt.nowMs();
            });
        });
    };
    /** Whether the next chunk waits for its records: while they come, and no longer than
     * `STORED_BACK_MS` without one more. @param {RegionRecord[] | undefined} chunk
     * @param {any} store */
    const waitsStored = (chunk, store)=>{
        bringBack(chunk, store);
        if (coming === null || coming.chunk !== chunk)
        {
            return false;
        }
        const now = rt.nowMs();
        if (coming.out > 0 && now - coming.at <= STORED_BACK_MS)
        {
            return true;
        }
        const waits = counts.relinkWaits;
        waits.chunks++;
        waits.away += coming.away;
        waits.notBack += coming.out;
        waits.ms += now - coming.since;
        waits.longestMs = Math.max(waits.longestMs, now - coming.since);
        coming = null;
        return false;
    };
    /**
     * Regions by the stored module they are in, the hottest modules first.
     * @param {RegionRecord[]} records
     * @param {(record: RegionRecord) => string | undefined} moduleOf
     * @returns {RegionRecord[][]}
     */
    const byModule = (records, moduleOf)=>{
        /** @type {Map<string | undefined, { heat: number, records: RegionRecord[] }>} */
        const modules = new Map();
        for (const record of records)
        {
            const module = modules.get(moduleOf(record)) ?? { heat: 0, records: [] };
            modules.set(moduleOf(record), module);
            module.heat += record.heat ?? 0;
            module.records.push(record);
        }
        return [...modules.values()].sort((a, b)=>b.heat - a.heat).map(one=>one.records);
    };

    /** Whether enough regions have gathered to relink. */
    const relinkGathered = ()=>settings.relinkAfter > 0
        && (rt.regionsGathered >= settings.relinkAfter || adoptionLeft);
    /** Whether none has come for a while, here or as another executor found. */
    const relinkQuiet = ()=>quietElsewhere
        || rt.retiredThen - rt.modulePublishedAt >= settings.relinkQuiet;
    /** What was retired as enough had gathered for the relink to come, -1 before. */
    let gatheredAt = -1;
    /** Whether a relink that has enough begins: at a quiet moment, or without one once it
     * waited long. Call of Duty 4 met new code for two minutes and more, played on its small
     * modules all the while, and had all 6 000 regions moved at once in the end. */
    const relinkMayBegin = ()=>{
        if (gatheredAt < 0)
        {
            gatheredAt = rt.corkRetired;
        }
        return relinkQuiet() || rt.retiredThen - gatheredAt >= settings.relinkWait;
    };
    /** When a relink's last module was let in (`relinkApplied`). */
    let portionAt = -Infinity;
    /** Whether it is too soon for another the program runs: only where frames pace the run. */
    const pausing = ()=>rt.holding() && rt.nowMs() - portionAt < settings.relinkPauseMs;
    const relinkDue = ()=>(relinkQueue !== null ? !pausing()
        : relinkGathered() && relinkMayBegin() || thinDue());
    /** Whether a region waits to be formed again with its calls' callees, and need not wait
     * longer. */
    const reformDue = ()=>callSamples.due > 0
        || reformsWanted.size > 0 && rt.retiredThen >= reformsRipe && rt.mayRemake();

    /**
     * Where another executor's relink is in the store, what it covers here moves to it now,
     * whether or not this one would relink - else each held its own copy - and with no
     * translator: the modules are made.
     *
     * @param {any} store @returns {boolean} whether it looks for them now
     */
    const takeRelinked = store=>{
        const stored = codeShared?.relinksStored() ?? storedSeen;
        if (taking !== null && adopting === null)
        {
            return nextPortion(store);
        }
        if (adopting !== null || relinkQueue !== null || stored === storedSeen)
        {
            return adopting !== null;
        }
        storedSeen = stored;
        quietElsewhere = true;
        if (store === null)
        {
            // Its modules are kept nowhere to be taken: only that the program is quiet is known.
            return false;
        }
        const waiting = [...regions].filter(record=>!record.linked);
        if (waiting.length === 0)
        {
            adoptionLeft = false;
            return false;
        }
        if (!adopt(waiting, store, (left, moved)=>{
            adoptionLeft = left.length > 0 && (adoptionLeft || moved > 0);
        }))
        {
            return false;
        }
        counts.adoptions++;
        return true;
    };

    /** The relink under way as it began (`relinkWave`), null with none. @type {{ from: number,
     *     regions: number, modules: number, mixed: number } | null} */
    let wave = null;
    /** A relink begins: what is held, how many old modules its regions leave, and how many of
     * those have hot and cold both. @param {RegionRecord[]} hot @param {RegionRecord[]} cold */
    const waveBegins = (hot, cold)=>{
        const hotIn = new Set(hot.map(record=>record.held));
        const coldIn = new Set(cold.map(record=>record.held));
        rt.stretches?.event(`relink begins, ${hot.length + cold.length} regions`);
        rt.heldMost = rt.heldBytes;
        wave = { from: rt.heldBytes, regions: hot.length + cold.length,
            modules: new Set([...hotIn, ...coldIn]).size,
            mixed: [...hotIn].filter(module=>coldIn.has(module)).length };
        const took = counts.relinkTook;
        for (const module of new Set([...hotIn, ...coldIn]))
        {
            const ran = module === undefined ? 0
                : [...module.records].filter(({ entry })=>rt.entered.lately(entry)).length;
            const held = module?.records.size ?? 0;
            const bytes = module?.bytes ?? 0;
            took.modules++;
            took.regions += held;
            took.bytes += bytes;
            took.idleRegions += held - ran;
            took.idleModules += ran === 0 ? 1 : 0;
            took.idleBytes += ran === 0 ? bytes : 0;
        }
    };
    /** The relink over, its last chunk applied: said where none grew more. */
    const waveOver = ()=>{
        if (wave === null)
        {
            return;
        }
        const { from, most } = counts.relinkWave;
        if (rt.heldMost - wave.from >= most - from)
        {
            Object.assign(counts.relinkWave, wave, { most: rt.heldMost, after: rt.heldBytes });
        }
        wave = null;
    };

    /**
     * The running regions queued, in chunks, to be relinked. Apart from `relinkStep`, which every
     * turn asks: its closures would have the engine make their scope at each.
     * @param {any} store
     * @returns {boolean} whether there is a queue: not where another's modules are taken first
     */
    const relinkBegins = store=>{
        if (!settings.relinkUnrun)
        {
            // Not one the program had no time to come to: a relink may begin among new code.
            const since = rt.corkRetired - settings.relinkQuiet;
            rt.knownCode.holdNearest();
            const unentered = [...regions].filter(record=>!record.linked
                && record.madeAt <= since && !rt.entered.ever(record.entry)
                && !rt.cameTo.has(record.entry) && !rt.knownCode.awaits(record));
            rt.letGoUnrun(unentered);
            counts.unrunLetGo += unentered.length;
        }
        // A single visit during load should not pin code to a busy loop.
        const waiting = [...regions].filter(record=>!record.linked && record.staysPut !== true
            && !rt.knownCode.awaits(record));
        foldHeat(waiting, false);
        const hot = waiting.filter(record=>(record.heat ?? 0) > 1);
        const cold = waiting.filter(record=>(record.heat ?? 0) <= 1);
        waveBegins(hot, cold);
        rt.regionsGathered = 0;
        gatheredAt = -1;
        quietElsewhere = false;
        adoptionLeft = false;
        counts.relinks++;
        // Two executors running the same code held two relinked copies of it, of
        // different bytes: what another relinked is taken as it made it.
        if (adopt(waiting, store, left=>{
            const rest = new Set(left);
            relinkQueue = portionsOf(waiting.filter(record=>rest.has(record)));
            bringBack(relinkQueue[0], store);
        }))
        {
            return false;
        }
        relinkQueue = portionsOf(waiting);
        return true;
    };

    /**
     * One step of a relink, when the translator is otherwise idle: once enough
     * batch modules have gathered and none has come for `relinkQuiet` instructions
     * of translated code, the running regions go in chunks of `relinkRegions` to be
     * formed again and emitted into one module each -- on the worker if there is one.
     * One executor of a process relinks at a time (`claimRelink`), each first taking
     * what the others relinked (`relinkedElsewhere`), where a store keeps it.
     *
     * @param {any} store @returns {boolean} whether a chunk was taken this call
     */
    const relinkStep = store=>{
        if (adopting !== null)
        {
            return false;
        }
        if (relinkQueue === null)
        {
            waveOver();
            thinOver();
            if (mergeStep(store))
            {
                return true;
            }
            if (takeRelinked(store))
            {
                return false;
            }
            if (thinDue() && thinStep(store))
            {
                return true;
            }
            if (!relinkGathered())
            {
                return lightenStep(store);
            }
            // Rather not while the program is still reaching new code: every region is
            // emitted and compiled a second time, and runs in the engine's baseline
            // code again until that is done - a process that ends soon after pays
            // it and gets nothing back.
            if (!relinkMayBegin())
            {
                counts.relinkNotQuiet++;
                return false;
            }
            // shortcut: an executor whose thread went while relinking keeps the claim, and
            // the others relink no more, though a pool lends each a translator for it now and
            // then (`relinkDue`); a claim with an age, if a run shows it.
            if (codeShared !== null)
            {
                if (!codeShared.claimRelink())
                {
                    counts.relinkElsewhere++;
                    return false;
                }
                claimed = true;
            }
            if (!relinkBegins(store))
            {
                return false;
            }
        }
        return nextPortion(store);
    };

    /** Whether a region runs in the program's frames, as far as is known. @param {RegionRecord} one */
    const runs = one=>(one.heat ?? 0) > 1 || rt.entered.lately(one.entry);
    /** Whether a chunk holds a region a program runs. @param {RegionRecord[]} chunk */
    const anyRuns = chunk=>{
        for (let i = 0; i < chunk.length; i++)
        {
            if (regions.has(chunk[i]) && runs(chunk[i]))
            {
                return true;
            }
        }
        return false;
    };
    /** Of a chunk, the regions there still that run. @param {RegionRecord[]} chunk */
    const liveOf = chunk=>chunk.filter(record=>regions.has(record) && runs(record));
    /** A chunk without those gone, and without those that run past the most of a portion.
     * @param {RegionRecord[]} chunk @param {RegionRecord[]} live  as `liveOf` says */
    const portionOf = (chunk, live)=>{
        const over = new Set(live.slice(settings.relinkLive));
        return chunk.filter(record=>regions.has(record) && !over.has(record));
    };
    /**
     * The next of `relinkQueue`, where its time has come. New code is slow until the engine has
     * optimised it: 2 786 regions of Doom 3 moved in four seconds were frames of 95 to 211 ms,
     * 44 left no mark. So of those the program runs a few go at a time, the last let in a while
     * ago, their old modules serving till then; how many is asked as they go, as what was idle
     * when the relink began may run by now.
     *
     * @param {any} store @returns {boolean} whether one was taken this call
     */
    const nextPortion = store=>{
        if (freeTranslator() === null && !rt.mayHaveTables())
        {
            return false;
        }
        const queue = /** @type {RegionRecord[][]} */ (relinkQueue);
        if (queue.length === 0)
        {
            relinkQueue = null;
            return false;
        }
        // Looked at every turn of a pause: no list of them is made for it.
        if (pausing() && anyRuns(queue[0]))
        {
            return false;
        }
        const live = liveOf(queue[0]);
        // Each chunk waits for its functions on the run's disk, else emitted again.
        if (taking === null && waitsStored(queue[0], store))
        {
            return false;
        }
        const chunk = portionOf(queue.shift() ?? [], live);
        if (live.length > settings.relinkLive)
        {
            queue.unshift(...chunksOf(live.slice(settings.relinkLive), settings.relinkLive));
        }
        if (queue.length === 0)
        {
            relinkQueue = null;
        }
        if (taking !== null)
        {
            return takeChunk(chunk, store);
        }
        // The next chunk's functions come back while this one is relinked.
        bringBack(relinkQueue?.[0], store);
        const went = relinkChunk(chunk, store);
        if (!went && chunk.length > 0)
        {
            // No room for its tables: it is the next one still.
            (relinkQueue ??= []).unshift(chunk);
        }
        return went;
    };
    /** A relink's answer is let in: the next portion waits from now. */
    const relinkApplied = ()=>{
        portionAt = rt.nowMs();
    };

    /**
     * Regions as modules to be made of them, each of one kind: the busy; those entered lately
     * and seldom, which kept a load's code with them; and the idle. A few that run in each
     * (`relinkLive`). Old module by old module, the hottest first, so that one whose regions
     * were of all kinds is let go of soon and not with the wave's end.
     *
     * @param {RegionRecord[]} records
     * @param {(record: RegionRecord) => string | undefined} [moduleOf]  which module holds each
     * @returns {RegionRecord[][]}
     */
    const portionsOf = (records, moduleOf = ({ moduleKey })=>moduleKey)=>{
        const live = Math.min(settings.relinkLive, settings.relinkRegions);
        const most = [live, live, Math.min(settings.relinkCold, settings.relinkRegions)];
        /** @type {RegionRecord[][]} */
        const kinds = [[], [], []];
        /** @type {RegionRecord[][]} */
        const portions = [];
        for (const module of byModule(records, moduleOf))
        {
            for (const record of module)
            {
                const kind = (record.heat ?? 0) > 1 ? 0 : rt.entered.lately(record.entry) ? 1 : 2;
                if (kinds[kind].push(record) === most[kind])
                {
                    portions.push(kinds[kind]);
                    kinds[kind] = [];
                }
            }
        }
        return [...portions, ...kinds.filter(({ length })=>length > 0)];
    };

    /** @param {RegionRecord[]} records @param {number} size @returns {RegionRecord[][]} */
    const chunksOf = (records, size)=>{
        /** @type {RegionRecord[][]} */
        const chunks = [];
        for (let at = 0; at < records.length; at += Math.max(1, size))
        {
            chunks.push(records.slice(at, at + Math.max(1, size)));
        }
        return chunks;
    };

    /**
     * Keep the last full sweep interval as well as the current one so a
     * relink just after a sweep still sees what ran. Older load traffic
     * would keep a region hot until its first relink.
     * @param {RegionRecord[] | Set<RegionRecord>} records @param {boolean} sweep
     */
    const foldHeat = (records, sweep)=>{
        records.forEach(sweep ? heatAnew : heatMore);
    };
    /** @param {RegionRecord} record */
    const freshHeat = record=>{
        const fresh = (record.crossed ?? 0) + entries.takeHeat(record.slots);
        record.crossed = 0;
        return fresh;
    };
    /** @param {RegionRecord} record */
    const heatAnew = record=>{
        if (!record.linked)
        {
            record.heat = freshHeat(record);
        }
    };
    /** @param {RegionRecord} record */
    const heatMore = record=>{
        if (!record.linked)
        {
            record.heat = (record.heat ?? 0) + freshHeat(record);
        }
    };

    /** Translated instructions between two readings of the modules' crossings. */
    const MERGE_SAMPLE = 1 << 20;
    let sampledAt = 0;
    // At most one merge in this many: its module is instantiated on the
    // engine thread, 23 ms for a whole chunk of `relinkRegions`.
    const MERGE_EVERY = 1 << 23;
    // And past that, this many for each region the last one built: a merge
    // builds both modules whole again, and with the worker no longer the one
    // that paced them, a module of hundreds gathering a few new regions at a
    // time would have the engine thread instantiate it over and over.
    const MERGE_PER_REGION = 1 << 19;
    let mergedAt = -MERGE_EVERY;
    let mergeWait = MERGE_EVERY;
    // The merges a region is built again by at most. A merge builds both
    // modules whole, and a module that merged once is crossed into by the
    // next new one: without a bound, every module of new code calling into a
    // hot one could have it built again, for as long as new code arrives.
    const MERGES_A_REGION = 2;
    /** Readings of the modules' crossings, and the one the merges last weighed. */
    let modulesRead = 0;
    let mergeRead = 0;
    /**
     * Reads each placed module's count of transfers out of it, every so many
     * translated instructions, not every call: a loading phase has hundreds
     * of modules and calls here between slices. The region a module's last
     * crossing went into was entered, and the merges learn where each module
     * crossed to.
     */
    const readModules = ()=>{
        if (placedLive.size === 0 || rt.retiredThen - sampledAt < MERGE_SAMPLE)
        {
            return;
        }
        sampledAt = rt.corkRetired;
        modulesRead++;
        for (const placed of placedLive)
        {
            const now = placed.crossings.value;
            const crossed = (now - placed.seen) >>> 0;
            placed.seen = now;
            if (crossed === 0)
            {
                continue;
            }
            const target = recordAt.get(placed.crossedTo.value >>> 0);
            if (target === undefined)
            {
                continue;
            }
            target.crossed = (target.crossed ?? 0) + crossed;
            const into = target.module;
            if (settings.mergeAfter > 0 && into !== undefined && into !== placed)
            {
                placed.toward.set(into, (placed.toward.get(into) ?? 0) + crossed);
            }
        }
    };

    /**
     * What a merge of `from` into `into` would build: both whole when they fit
     * in `relinkRegions`, else the region `from` crossed into last, alone, into
     * `from`'s module -- or null when there is no such merge to take.
     *
     * @param {Placed} from @param {Placed} into
     * @returns {{ chunk: RegionRecord[], alone: RegionRecord | null } | null}
     */
    const mergeChunk = (from, into)=>{
        /** @type {RegionRecord[]} */
        let chunk = [...from.records, ...into.records];
        /** @type {RegionRecord | null} */
        let alone = null;
        if (chunk.length > settings.relinkRegions)
        {
            // A region moved alone goes nowhere again: two callers in two
            // full modules would otherwise take it from each other for good.
            const target = recordAt.get(from.crossedTo.value >>> 0);
            if (target === undefined || target.module !== into || target.movedAlone
                || from.records.size >= settings.relinkRegions)
            {
                return null;
            }
            alone = target;
            chunk = [...from.records, target];
        }
        if (chunk.some(record=>(record.merged ?? 0) >= MERGES_A_REGION))
        {
            return null;
        }
        return { chunk, alone };
    };
    /**
     * Two placed modules one of which transfers into the other, gathered into
     * one module on the worker once it has crossed `mergeAfter` times for every
     * region the merge builds: a transfer between them is then a direct tail
     * call, and a merge builds every region of both again -- the worker emits
     * them, the engine thread instantiates the module and compiles each
     * function at its first call, and the code runs on the engine's baseline
     * tier until its optimising compile catches up -- so the crossings it saves
     * must be many for each region it builds. The pair crossed most of those
     * that qualify; each module's count of transfers out of it is read here,
     * and its last one's index names where they went.
     *
     * @param {any} store
     * @returns {boolean} whether a merge was taken this call
     */
    const mergeStep = store=>{
        // Only on the worker: a merge is a relink after the warm-up, which on
        // the engine thread would be a slice's toll; weighed once a reading.
        // The feed already sampled the modules before it looked for work.
        if (settings.mergeAfter <= 0 || modulesRead === mergeRead || !translatorReady())
        {
            return false;
        }
        mergeRead = modulesRead;
        if (rt.corkRetired - mergedAt < mergeWait)
        {
            return false;
        }
        /** @type {{ from: Placed, into: Placed, chunk: RegionRecord[],
         *     alone: RegionRecord | null } | null} */
        let best = null;
        let most = 0;
        for (const from of placedLive)
        {
            for (const [into, weight] of from.toward)
            {
                if (weight <= most || weight < settings.mergeAfter * 2)
                {
                    continue;
                }
                const merge = mergeChunk(from, into);
                if (merge !== null && weight >= settings.mergeAfter * merge.chunk.length)
                {
                    best = { from, into, ...merge };
                    most = weight;
                }
            }
        }
        if (best === null)
        {
            return false;
        }
        const { from, into, chunk, alone } = best;
        from.toward.delete(into);
        into.toward.delete(from);
        if (alone !== null)
        {
            alone.movedAlone = true;
        }
        for (const record of chunk)
        {
            record.merged = (record.merged ?? 0) + 1;
        }
        counts.merges++;
        counts.merged += chunk.length;
        mergedAt = rt.corkRetired;
        mergeWait = Math.max(MERGE_EVERY, chunk.length * MERGE_PER_REGION);
        return relinkChunk(chunk, store);
    };

    /** The fewest dead functions gathered modules are built again for. */
    const DEAD_LEAST = 16;
    /** Translated instructions between two looks for them, and what was retired at the last. */
    const DEAD_EVERY = 1 << 26;
    let deadAt = 0;
    /** The modules `lightenStep` takes, how many regions they hold and how many functions
     * nothing holds. Looked for a few times a second for as long as a program runs, and most
     * often there is too little: a list of each module's regions was made to find it.
     * @type {{ modules: Held[], regions: number, dead: number }} */
    const lighten = { modules: [], regions: 0, dead: 0 };
    let allLinked = true;
    /** @param {RegionRecord} record */
    const noteLinked = record=>{
        allLinked &&= record.linked === true;
    };
    /** @param {Held} held */
    const noteDead = held=>{
        const { functions, records } = held;
        const gone = functions - records.size;
        if (gone < settings.deadShare * functions
            || lighten.regions + records.size > settings.relinkRegions)
        {
            return;
        }
        allLinked = true;
        records.forEach(noteLinked);
        if (allLinked)
        {
            lighten.modules.push(held);
            lighten.regions += records.size;
            lighten.dead += gone;
        }
    };
    /**
     * The regions of gathered modules with many functions no region has any more, gathered into
     * one without them: each module is built again only for as much as was let go of in it.
     * With one executor: several run one module, and what one built anew would be held beside it.
     *
     * @param {any} store @returns {boolean} whether a chunk was taken this call
     */
    const lightenStep = store=>{
        if (!(settings.deadShare > 0) || codeShared !== null
            || rt.corkRetired - deadAt < DEAD_EVERY || !translatorReady() || !relinkQuiet())
        {
            return false;
        }
        deadAt = rt.corkRetired;
        lighten.regions = lighten.dead = 0;
        rt.heldModules.forEach(noteDead);
        if (lighten.dead < DEAD_LEAST)
        {
            lighten.modules.length = 0;
            return false;
        }
        const chunk = lighten.modules.flatMap(({ records })=>[...records]);
        lighten.modules.length = 0;
        counts.lightened.steps++;
        counts.lightened.regions += chunk.length;
        counts.lightened.dead += lighten.dead;
        relinkQueue = portionsOf(chunk);
        return nextPortion(store);
    };

    /** The windows without an entry after which a region is cold: a minute. */
    const COLD_WINDOWS = 3;
    let weighedAt = rt.nowMs?.() ?? 0;
    /** The modules of which little ran, as last weighed. @type {Held[]} */
    const thin = [];
    /** Whether a region of a module goes with it. One that came back once would again.
     * @param {RegionRecord} record */
    const isCold = record=>rt.entered.coldFor(record.entry, COLD_WINDOWS)
        && rt.goneRegions.times(record) === 0;
    /** The guest code of a module's regions as it is summed, and of those that run; -Infinity in
     * all where one is not to be moved. */
    const guestIn = { all: 0, hot: 0 };
    /** @param {RegionRecord} record */
    const addGuest = record=>{
        if (record.linked !== true || record.staysPut === true)
        {
            guestIn.all = -Infinity;
            return;
        }
        const bytes = rt.facts.guestBytes(record.facts);
        guestIn.all += bytes;
        guestIn.hot += isCold(record) ? 0 : bytes;
    };
    /** The share of a module's code that is cold or no region's, by the guest code of its regions;
     * 0 where it may not be gathered anew. @param {Held} held */
    const goneShare = held=>{
        if (held.thinned === true || rt.nowMs() - held.since < COLD_WINDOWS * settings.enteredMs)
        {
            return 0;
        }
        guestIn.all = guestIn.hot = 0;
        held.records.forEach(addGuest);
        const { all, hot } = guestIn;
        // With nothing that runs it goes by itself (`evictCold`), and one not gathered not at all.
        return hot === 0 || all < 0 ? 0
            : 1 - hot / all * Math.min(1, held.records.size / held.functions);
    };
    /** What was held as the last of them began, -1 where its answer was looked at. */
    let thinFrom = -1;
    /** By how much more was held while the last one's old modules and its new one were. */
    const noteMost = ()=>{
        if (thinFrom >= 0)
        {
            counts.thinned.most = Math.max(counts.thinned.most, rt.heldMost - thinFrom);
        }
    };
    /** The counts, the last one's with them, which no next step may look at. */
    const thinTold = ()=>{
        noteMost();
        return counts.thinned;
    };
    /** The last one is in. */
    const thinOver = ()=>{
        noteMost();
        thinFrom = -1;
    };
    /** @param {Held} held */
    const noteThin = held=>{
        if (goneShare(held) >= settings.coldShare)
        {
            thin.push(held);
        }
    };
    /** Whether a module is to be thinned now. They are weighed once a window. */
    const thinDue = ()=>{
        if (!(settings.coldShare > 0 && settings.enteredMs > 0))
        {
            return false;
        }
        if (rt.nowMs() - weighedAt >= settings.enteredMs)
        {
            weighedAt = rt.nowMs();
            thin.length = 0;
            rt.heldModules.forEach(noteThin);
        }
        return thin.length > 0 && !pausing();
    };
    /**
     * What runs of a few modules most of which is cold, gathered into one, and the cold let go: a
     * module goes whole, and one region of it held the rest for as long as it ran. No more at once
     * than a relink's portion, and the next once this one is in.
     *
     * @param {any} store @returns {boolean} whether a chunk was taken this call
     */
    const thinStep = store=>{
        /** @type {RegionRecord[]} */
        const moved = [];
        /** @type {RegionRecord[]} */
        const cold = [];
        /** @type {Held[]} */
        const from = [];
        while (thin.length > 0)
        {
            const held = thin[thin.length - 1];
            // Weighed again: it may have run since, or be gone.
            if (held.records.size === 0 || goneShare(held) < settings.coldShare)
            {
                thin.pop();
                continue;
            }
            const first = moved.length, firstCold = cold.length;
            // cold: once for a module
            for (const record of held.records)
            {
                (isCold(record) ? cold : moved).push(record);
            }
            if (from.length > 0 && moved.length > settings.relinkLive)
            {
                // The next one's.
                moved.length = first;
                cold.length = firstCold;
                break;
            }
            thin.pop();
            from.push(held);
        }
        if (!relinkChunk(moved, store))
        {
            // No room for it: looked at again with the next window, not at every turn.
            thin.length = 0;
            return false;
        }
        thinFrom = rt.heldMost = rt.heldBytes;
        const { thinned } = counts;
        thinned.steps++;
        thinned.modules += from.length;
        thinned.moved += moved.length;
        thinned.letGo += cold.length;
        for (const held of from)
        {
            held.thinned = true;
            thinned.bytes += held.bytes;
        }
        rt.letGo(cold, 'cold');
        return true;
    };

    // Samples of one call before its callees are looked at: sixteen come in
    // a reading at most, the last calls of a slice.
    const PREDICT_AFTER = settings.predictAfter;
    // The callees a call may have formed in, at most (`calleesWorth` says which):
    // a call compares its target with each in turn. At eight, each an eighth of
    // the samples or more, a virtual call over two dozen classes had none formed
    // in and every call of it was a wasm call (the PE bench's entities: 7.39
    // machine instructions a guest one, 3.82 with them).
    const PREDICT_CALLEES = 32;
    // Samples for each callee seen before a call's callees are looked at -
    // at four, one callee in eleven had a sample or none and was left for a
    // second forming of the region; at eight, one in three hundred - and
    // what a callee's count is doubted by (`calleesWorth`): none of either
    // where a test looks after a sample or two.
    const SAMPLES_A_CALLEE = Math.min(8, PREDICT_AFTER);
    const PREDICT_DOUBT = Math.min(1, PREDICT_AFTER - 1);
    // Times a region is formed again for one of its indirect calls. Counted by call, not by
    // region: three other sites of a region coming due first had spent a region's whole
    // budget, and a callee a site's first samples missed (a phase of the program) was never
    // taken in - every call of it left the region (vcall: 569 k transfers in place of 74,
    // by the order the workloads ran in).
    const REFORMS = 3;
    /** The blocks up to which a region is formed again only for a call to be sampled no more: an
     * eighth of the most one may have, and no fewer than a loop round one call with room beside. */
    const QUIET_BLOCKS = Math.max(8, settings.maxRegionBlocks / 8);
    // Readings a call's samples are kept for unless it is due by then: a
    // region formed again is built, compiled and run on the baseline tier
    // again, which only a call hot now pays back, not one that gathers its
    // samples a few at a time over a long run.
    const CALL_WINDOW = settings.callWindow;
    /** By the address of an indirect call in translated code, its targets sampled and how
     * often; those sampled `PREDICT_AFTER` times are due, their callees looked at next. */
    const callSamples = new CallSamples({ cap: CALL_SITES_CAP, after: PREDICT_AFTER,
        each: SAMPLES_A_CALLEE, most: PREDICT_CALLEES });
    let readings = 0;
    /**
     * The calls a look at gave nothing to: by page and place in it, until when their samples are
     * passed over (`corkRetired`) and how long that was. Looked at again each forty-eight
     * samples, those of a scene that stands were work and garbage for as long as it stood. A
     * region published on the page wakes them (`wakeCalls`).
     * @type {Map<number, Map<number, { until: number, wait: number }>>}
     */
    const resting = new Map();
    /** @param {number} site */
    const restCall = site=>{
        if (settings.reformWait === 0)
        {
            return;
        }
        const page = site >>> 12;
        const calls = resting.get(page) ?? new Map();
        resting.set(page, calls);
        const one = calls.get(site & 0xfff) ?? { until: 0, wait: settings.reformWait / 4 };
        one.wait *= 4;
        one.until = rt.corkRetired + one.wait;
        calls.set(site & 0xfff, one);
    };
    /** @param {number} page */
    const wakeCalls = page=>{
        resting.delete(page);
    };
    const profileAt = settings.callTargets === true && table !== null
        ? layout.callProfile ?? -1 : -1;
    /**
     * Reads the indirect calls translated code noted since the last reading
     * and turns the profile on or off: on for one call here in two, so the
     * sixteen pairs are the last calls of a stretch of the run. Nothing is
     * noted with the profile off but its flag's load.
     */
    const sampleCalls = ()=>{
        const words = view(), there = rt.callsRead?.() ?? null;
        if (there !== null)
        {
            // Between slices made in wasm they are read there, each millisecond.
            there.read();
            readingsPast(there.told[1]);
            for (let i = 0; i < there.told[0]; i++)
            {
                noteCall(words, there.at + i * 8);
            }
            there.told[0] = there.told[1] = 0;
            return;
        }
        if (words.getUint32(profileAt + CallProfile.ASKED, true) === 0)
        {
            // The count runs on from the reading before: begun again here, the
            // hash kept the same calls of every stretch that began at the same
            // place in the program - an iteration, a frame - and a few dozen of a
            // call's four thousand callees, sampled eight times each, looked like
            // all of them (prediction-order.itest.js).
            // The pairs a reading takes are the ones written since: the
            // calls kept are picked by a hash, not every n-th, so how many
            // there are is not the count's to say.
            for (let i = 0; i < 16; i++)
            {
                words.setUint32(profileAt + CallProfile.SITE + i * 8, 0, true);
            }
            words.setUint32(profileAt + CallProfile.ASKED, 1, true);
            return;
        }
        words.setUint32(profileAt + CallProfile.ASKED, 0, true);
        readingsPast(1);
        for (let i = 0; i < 16; i++)
        {
            noteCall(words, profileAt + CallProfile.SITE + i * 8);
        }
    };
    /** So many readings more: what was sampled is let go every `CALL_WINDOW`. @param {number} n */
    const readingsPast = n=>{
        readings += n;
        if (readings >= CALL_WINDOW)
        {
            readings %= CALL_WINDOW;
            callSamples.sweep();
        }
    };
    /** A call noted, by where its pair lies: none where its address is 0.
     * @param {DataView} words @param {number} at */
    const noteCall = (words, at)=>{
        const site = words.getUint32(at, true);
        const one = site === 0 ? undefined : resting.get(site >>> 12)?.get(site & 0xfff);
        if (site === 0 || one !== undefined && rt.retiredThen < one.until)
        {
            return;
        }
        callSamples.add(words, at);
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
        {
            const log = logOf(site);
            if (log)
            {
                log.samples++;
            }
        }
    };

    /**
     * Each region `reformStep` is to form again: its calls' callees, by call
     * the ones new to it, and the calls it is to stop sampling -- kept from one
     * step to the next while forming them all in one would hold the thread past
     * `holdMs`.
     * @typedef {{ targets: Map<number, number[]>, added: Map<number, number[]>,
     *     quiet: Set<number> }} Wanted
     */
    /** @type {Map<RegionRecord, Wanted>} */
    const reformsWanted = new Map();
    /** When the first of them may be formed (`reformWait`), by what was retired. */
    let reformsRipe = 0;
    /** Whether a region is formed again for what it wants: never for a call to be quiet alone,
     * unless it is small - every other forming again of Doom 3's was for no more than that.
     * @param {RegionRecord} record */
    const gainsBy = record=>settings.reformWait === 0 || (record.blocks ?? 0) <= QUIET_BLOCKS
        || (reformsWanted.get(record)?.added.size ?? 0) > 0;
    /** Once, when its calls have shown where they go: they come due one by one for as long as the
     * program runs, and a region with many was made eight times over.
     * @param {RegionRecord} record */
    const ripeAt = record=>(settings.reformWait === 0 ? 0
        : gainsBy(record) && record.reformed !== true ? record.madeAt + settings.reformWait
            : Infinity);
    /** @param {RegionRecord} record */
    const ripe = record=>rt.retiredThen >= ripeAt(record);
    /** Those to form again now, as `findRipe` left them. @type {RegionRecord[]} */
    const ripeNow = [];
    /** @param {Wanted} _wanted @param {RegionRecord} record */
    const noteRipe = (_wanted, record)=>{
        if (!regions.has(record))
        {
            reformsWanted.delete(record);
        }
        else if (ripe(record))
        {
            ripeNow.push(record);
        }
        else
        {
            reformsRipe = Math.min(reformsRipe, ripeAt(record));
        }
    };
    /** Which of `reformsWanted` are due, and when the next of the rest is. By a call each:
     * hundreds wait through a load, and taken from the Map in pairs each made 230 bytes a step. */
    const findRipe = ()=>{
        ripeNow.length = 0;
        reformsRipe = Infinity;
        reformsWanted.forEach(noteRipe);
    };

    /**
     * The callees a region could not take, by call, with why: kept by it and the one that
     * replaces it, so a full region is not formed again for the same ones at every due.
     *
     * @param {RegionRecord} record @param {[number, number[], string][]} missed
     */
    const noteUnformed = (record, missed)=>{
        for (const [site, callees, apart] of missed)
        {
            record.unformed ??= new Map();
            record.unformed.set(site, [...record.unformed.get(site) ?? [], ...callees]);
            const log = import.meta.BOTTLIFY_DIAGNOSTICS !== false ? logOf(site) : undefined;
            if (log)
            {
                log.notFormed++;
                log.unformedIn = record.entry;
                log.apart = apart;
            }
        }
    };

    /**
     * A running region formed again, for a batch that takes its place: by the translator free
     * now where one can (`first-batch.js`), as some are of five hundred blocks and each took the
     * engine's thread milliseconds; else here, null where nothing was gained by it and undefined
     * where there was no room for its tables: it is wanted still.
     *
     * @param {RegionRecord} record @param {import('./first-form.js').Again} again
     * @param {{ copies: boolean, copying?: boolean, sites?: number[], quiet?: number }} of
     * @param {boolean} apart  whether a translator can (`asksFirst`)
     */
    const formedAnew = (record, again, of, apart)=>{
        const { entry, entryTop } = record;
        const as = { ...of, replaces: record, targets: again.targets };
        if (apart)
        {
            return Object.assign(rt.firstOf(entry, entryTop), { again }, as);
        }
        const formedAt = clock();
        const { former } = rt;
        const made = former === null ? null
            : rt.withTables(former.anew, ()=>null, entry, again);
        counts.formingMs += clock() - formedAt;
        if (made === null)
        {
            return undefined;
        }
        const { region, missed } = made;
        noteUnformed(record, missed);
        if (region === null)
        {
            counts.predictNotFormed++;
            return null;
        }
        noteFormedAnew(as);
        return { region, entryTop, stamp: stampOf(region), cached: null,
            ...precisionFlags(region, entryTop), loose: rt.loose, wrapped: !rt.readsChecked,
            flat: !rt.mapped, checked: record.checked === true,
            ...as };
    };
    /** One formed again is counted, for its calls or with copies.
     * @param {{ copying?: boolean, quiet?: number }} of */
    const noteFormedAnew = ({ copying, quiet = 0 })=>{
        counts[copying === true ? 'copied' : 'reforms']++;
        counts.predictQuiet += quiet;
    };

    /** The call `lookAt` is at, its callees worth forming in (`worth` of `sampled`), and what the
     * regions holding it made of them: how many there are, whether one took any, is formed
     * again for it (`gains`), was as often as it may be (`out`), or samples it no more, and
     * how many became ripe. */
    const due = { site: 0, worth: 0, spanning: 0, placed: false, gains: false, out: false,
        quieted: false, ripened: 0 };
    let sampled = new Uint32Array(256), sampledCounts = new Uint32Array(256);
    /** The callees a region wants the call for, as it has them itself where nothing is wanted.
     * @param {RegionRecord} record @param {Wanted | undefined} one @param {number} site */
    const calleesIn = (record, one, site)=>{
        if (one !== undefined)
        {
            return one.targets.get(site);
        }
        for (let i = (record.targets?.length ?? 0) - 1; i >= 0; i--)
        {
            const [at, callees] = /** @type {[number, number[]][]} */ (record.targets)[i];
            if (at === site)
            {
                return callees;
            }
        }
        return undefined;
    };
    /** Has a region formed again with the first `fresh` of the call's callees it is without.
     * @param {Wanted} one @param {number[]} had @param {number[]} unformed
     * @param {number} fresh */
    const addCallees = (one, had, unformed, fresh)=>{
        const added = Array.from(sampled.subarray(0, due.worth))
            .filter(target=>!had.includes(target) && !unformed.includes(target)).slice(0, fresh);
        // By address with the ones the region has, as `calleesWorth`
        // gives them: which were sampled first is the readings'.
        one.targets.set(due.site, [...had, ...added].sort((a, b)=>a - b));
        one.added.set(due.site, added);
        one.quiet.delete(due.site);
    };
    /** Gives a region holding the call the callees it has not, or has it sample the call no
     * more. Asked by what that region has: one formed after the call's first due, or formed
     * again without it, takes its callees as the first did. Most have them all, and nothing
     * is made to find that. @param {RegionRecord} record */
    const giveCallees = record=>{
        const { site, worth } = due;
        if (!rt.facts.holds(record.facts, site))
        {
            return;
        }
        due.spanning++;
        const before = reformsWanted.get(record);
        const has = calleesIn(record, before, site);
        const had = has ?? NO_CALLEES;
        const unformed = record.unformed?.get(site) ?? NO_CALLEES;
        let fresh = 0;
        for (let i = 0; i < worth && fresh < PREDICT_CALLEES - had.length; i++)
        {
            fresh += isAmong(had, sampled, i) || isAmong(unformed, sampled, i) ? 0 : 1;
        }
        // A call named with no callees is quiet here already; one with a
        // callee formed in samples only the calls that still leave.
        let quiet = fresh === 0 && has?.length !== 0;
        for (let i = 0; quiet && i < had.length; i++)
        {
            quiet = unformed.includes(had[i]);
        }
        if (fresh === 0 && !quiet)
        {
            return;
        }
        if ((record.reforms?.get(site) ?? 0) >= REFORMS
            || record.reformed === true && settings.reformWait > 0)
        {
            counts.predictReformsOut++;
            due.out = true;
            return;
        }
        const wasRipe = before !== undefined && ripe(record);
        const one = before ?? { targets: new Map(record.targets ?? []), added: new Map(),
            quiet: new Set() };
        if (quiet)
        {
            one.targets.set(site, []);
            one.quiet.add(site);
            due.quieted = true;
        }
        else
        {
            addCallees(one, had, unformed, fresh);
        }
        reformsWanted.set(record, one);
        due.ripened += !wasRipe && ripe(record) ? 1 : 0;
        due.placed = true;
        due.gains ||= gainsBy(record);
    };
    /** @param {NonNullable<ReturnType<typeof logOf>>} log @param {number} seen
     * @param {number} total */
    const logLook = (log, seen, total)=>{
        const ranked = Array.from(sampled.subarray(0, seen), (target, i)=>
            [target, sampledCounts[i]]).sort((a, b)=>b[1] - a[1]);
        const spanning = [...byPage.get(due.site >>> 12) ?? []]
            .filter(record=>rt.facts.holds(record.facts, due.site));
        log.dues++;
        log.top = ranked.slice(0, 4).map(([target])=>target);
        log.share = ranked[0][1] / total;
        log.spanning = spanning.length;
        log.held = spanning.filter(record=>record.targets?.some(([at])=>at === due.site)).length;
    };
    /** Looks at a call due and lets go of its samples. @param {number} call
     * @returns {number} how many regions became ripe to be formed again */
    const lookAt = call=>{
        const { site: sites, total: totals, kinds } = callSamples.calls.of;
        const site = sites[call], total = totals[call], seen = kinds[call];
        if (seen > sampled.length)
        {
            sampled = new Uint32Array(2 * seen);
            sampledCounts = new Uint32Array(2 * seen);
        }
        callSamples.read(call, sampled, sampledCounts);
        callSamples.drop(call);
        counts.predictDue++;
        due.site = site;
        due.worth = 0;
        due.spanning = due.ripened = 0;
        due.placed = due.gains = due.out = due.quieted = false;
        const log = import.meta.BOTTLIFY_DIAGNOSTICS !== false ? logOf(site) : undefined;
        if (log)
        {
            logLook(log, seen, total);
        }
        due.worth = calleesWorth(sampled, sampledCounts, seen, total, PREDICT_CALLEES,
            PREDICT_DOUBT);
        if (due.worth === 0)
        {
            counts.predictNoShare++;
        }
        byPage.get(site >>> 12)?.forEach(giveCallees);
        if (!due.gains)
        {
            restCall(site);
        }
        let why = due.quieted ? 'quiet' : 'fresh';
        if (!due.placed)
        {
            // Every region holding it has its callees or cannot take them, or
            // none holds it yet: its region not yet published, or dropped since.
            why = due.spanning === 0 ? 'no region' : due.out ? 'reforms out' : 'held';
            counts.predictNoRegion += due.spanning === 0 ? 1 : 0;
            counts.predictHeld += why === 'held' ? 1 : 0;
        }
        if (log)
        {
            log.last = why;
        }
        return due.ripened;
    };

    /**
     * The indirect calls sampled `PREDICT_AFTER` times whose callees are not
     * yet in the regions holding them: each such region formed again with the
     * callees that took a share of its calls' samples (`callTargets`), all in
     * one batch of up to `batchRegions`, and published over the one it
     * replaces when it comes back -- only when one of them was formed in, a
     * small leaf; the others' regions are left as they are, keeping the
     * callees they could not take (`unformed`) so as not to be formed again for
     * them. A call that has nothing more to form into a region, and none of
     * its callees formed in there, is named in it with no callees and the
     * region formed again without the profile at it (`quiet`): its samples
     * would never be used, and every call paid for them, `spread` 3.5% in
     * Node (roadmap/negative-results.md). Each region holding a call is asked
     * by what it has itself, not by what the call's other regions were given.
     * One batch rather than one a call: each is a module the engine thread
     * instantiates, and a round trip through the worker that new code waits
     * behind.
     *
     * @param {any} store
     * @returns {boolean} whether a batch was taken this call
     */
    const reformStep = store=>{
        // A part left from the last batch is due even without new samples.
        if (!reformDue() || (rt.former === null || !rt.mayHaveTables()) && !rt.asksFirst())
        {
            return false;
        }
        const wanted = reformsWanted;
        findRipe();
        let ready = ripeNow.length;
        while (callSamples.due > 0 && ready < settings.batchRegions)
        {
            ready += lookAt(callSamples.nextDue());
        }
        if (reformsWanted.size === 0)
        {
            reformsRipe = Infinity;
            return false;
        }
        const formed = [];
        const apart = rt.asksFirst();
        // Else as a batch's forming is (`holdMs`): those not reached are formed at the next
        // step. Formed in one call, a batch of them held the thread for thirty milliseconds.
        const until = !apart && rt.holding() ? performance.now() + rt.creditNow() : Infinity;
        let tried = 0;
        findRipe();
        for (let i = 0; i < ripeNow.length; i++)
        {
            const record = ripeNow[i];
            if (tried > 0 && performance.now() >= until)
            {
                reformsRipe = Math.min(reformsRipe, ripeAt(record));
                continue;
            }
            const of = wanted.get(record);
            wanted.delete(record);
            if (of === undefined || !regions.has(record))
            {
                // Gone as one before it was formed.
                continue;
            }
            const { targets, added, quiet } = of;
            tried++;
            const one = formedAnew(record, { targets: [...targets], added: [...added],
                worth: quiet.size > 0, stops: record.stops, bases: record.bases },
            { copies: record.copies === true, sites: [...added.keys(), ...quiet],
                quiet: quiet.size }, apart);
            if (one === undefined)
            {
                wanted.set(record, of);
                reformsRipe = Math.min(reformsRipe, ripeAt(record));
                break;
            }
            if (one !== null)
            {
                formed.push(one);
            }
        }
        if (formed.length === 0)
        {
            return false;
        }
        finishBatch(formed, store);
        return true;
    };

    /** Whether a running region waits to be formed again in another way (`againStep`). */
    const againDue = ()=>(copiesWanted.size > 0 || rt.flatWanted.size > 0) && rt.mayRemake();
    /**
     * The regions whose closed blocks translated code keeps leaving for (`missAt`),
     * formed again with copies of the blocks inside their loops (`emitRegion`), and those by
     * the frame table to be tried flat (`askFlat`), published over the ones they replace when
     * they come back.
     *
     * @param {any} store
     * @returns {boolean} whether a batch was taken this call
     */
    const againStep = store=>{
        const formed = [];
        const apart = rt.asksFirst();
        if (!apart && (rt.former === null || !rt.mayHaveTables()))
        {
            return false;
        }
        // As a batch's forming is (`holdMs`): those not reached wait for the next step.
        const until = !apart && rt.holding() ? performance.now() + rt.creditNow() : Infinity;
        for (const record of new Set([...copiesWanted, ...rt.flatWanted]))
        {
            if (formed.length > 0 && performance.now() >= until)
            {
                break;
            }
            const copies = copiesWanted.delete(record) && record.copies !== true;
            const flat = rt.flatWanted.delete(record);
            if (!regions.has(record) || !copies && !flat)
            {
                continue;
            }
            if (flat)
            {
                rt.flatAgain(record);
            }
            // Asked once: its closed blocks are then the runtime's as any
            // block with no entry is, and the region is formed from the code
            // as it is now, whether or not that is what it was formed from.
            for (const start of copies ? rt.facts.closed(record.facts) : [])
            {
                forgetClosed(start, record);
            }
            const one = formedAnew(record, { targets: record.targets, added: [], worth: true,
                stops: record.stops, bases: record.bases },
            { copies: copies || record.copies === true, copying: true }, apart);
            if (one === undefined)
            {
                (copies ? copiesWanted : rt.flatWanted).add(record);
                break;
            }
            if (one !== null)
            {
                formed.push(one);
            }
            if (formed.length >= settings.batchRegions)
            {
                break;
            }
        }
        if (formed.length === 0)
        {
            return false;
        }
        finishBatch(formed, store);
        return true;
    };

    /**
     * Running regions formed again from a copy of their pages and emitted
     * into one module -- on the worker if there is one -- which takes their
     * table indices and entries over when it comes back (`applyRelink`).
     *
     * @param {RegionRecord[]} chunk @param {any} store
     * @returns {boolean} whether the chunk was taken
     */
    const relinkChunk = (chunk, store)=>{
        if (chunk.length === 0)
        {
            return false;
        }
        const translator = freeTranslator();
        if (translator === null && rt.emitter === null)
        {
            return false;
        }
        // A region gone from the run before the relink is applied is dropped (`relinkOne`).
        const { given, transfer } = pagesFor(chunk.map(record=>rt.facts.reads(record.facts)),
            translator === null);
        const relink = {
            jobs: chunk.map(record=>relinkJob({ entry: record.entry, hash: record.hash,
                stops: record.stops, bases: record.bases,
                formable: rt.facts.formable(record.facts) }, record, precisionJob(record))),
            from: chunk.map(record=>storedAt(record, store)),
            ...given,
            form: formOptions,
        };
        if (translator !== null)
        {
            const pending = { id: ++rt.workerRequest, relink: chunk, store, at: performance.now(),
                alone: true,
                // What a program runs now is compiled there; the rest as it is next called.
                ahead: chunk.flatMap(({ entry }, at)=>(rt.entered.lately(entry) ? [`r${at}`]
                    : [])) };
            rt.postBatch(translator, pending, relink, transfer);
            rt.stretches?.event(`chunk out, ${chunk.length} regions`);
            return true;
        }
        const relinkedAt = performance.now();
        storedHere ??= store?.recordIndex ? storedIn(store.recordIndex) : undefined;
        const batch = rt.withTables(()=>/** @type {NonNullable<typeof rt.emitter>} */ (rt.emitter)
            .relinkBatch(relink, emitLayout, found, emitOptions(), storedHere), ()=>null);
        if (batch === null)
        {
            return false;
        }
        rt.emittedHereMs += performance.now() - relinkedAt;
        counts.emitMs += batch.emitMs;
        counts.encodeMs += batch.encodeMs;
        applyRelink(chunk, batch, null, store);
        return true;
    };
    return {
        wakeCalls,
        pagesFor,
        sweepHeat: ()=>foldHeat(regions, true),
        relinkStep,
        relinkEnded,
        relinkApplied,
        relinkPending,
        thinTold,
        readModules,
        profileAt,
        sampleCalls,
        reformStep,
        reformDue,
        relinkDue,
        takeRelinked,
        noteUnformed,
        noteFormedAnew,
        againDue,
        againStep,
    };
}
