/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The store: where formed regions and their batches' modules are kept across
 * runs and between the runtimes sharing it. A region's key (`regionKey`) holds
 * everything its code depends on - the translator's version, the features,
 * the layout, the variant and the modes it was formed in - and a record names
 * its batch's module; `accepted` takes a record only where the bytes it was
 * formed from are the bytes now. Lookups happen before forming where the store
 * answers at once (`recordBefore`, `prefetch`), a credit's worth a call after
 * it (`lookUpOn`), or a turn later; each formed region is then settled as a
 * hit or a miss (`settle`). The map of blocks to their regions (`storedBlocks`)
 * lets a candidate inside a stored region be formed as that region; what this run adds to
 * it is appended to its record a few seconds after it is formed (`sendBlocks`), so a run its
 * page's going away ends leaves it all the same.
 */

import { NO_FACTS } from './region-facts.js';
import { formRegion, formShared, formationOf, formedWith } from '../region.js';
import { observedBytes } from './live-bytes.js';
import { stopKinds } from './block-profile.js';
import { formFirst } from './first-form.js';
import { ownSpan } from './translated-once.js';
import { ANY_TOP, keyOf } from './entries.js';
import { turning } from '@bottlify/cellar/advanced';
import { Cut, cutWorth } from './cut-module.js';
import { TRANSFER_CHECKS_VARIANT, cacheKeys, moduleKey, packRegion, same,
    unpackRegion } from './cache.js';
import { pieceKeys } from './record-frame.js';
import { regionOfSummary, summaryOf } from './summary.js';
import { usesX87 } from './variants.js';
import { WordPage } from './record-words.js';
import { StoredBlocks } from './stored-blocks.js';

/** @typedef {import('./state.js').Lookup} Lookup */
/** Null: none to be had. @typedef {import('./summary.js').RegionSummary | null} MaybeSummary */
/** @typedef {import('./state.js').Forming} Forming */

/**
 * The milliseconds between two appends of this run's new blocks to the store's map
 * (`sendBlocks`): a few kilobytes each, written by the store's writer, not this thread.
 */
const BLOCKS_EVERY_MS = 3000;

/** No bytes of a module's own: a record's that names its batch's. */
const NO_MODULE = new Uint8Array(0);

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 */
export function createStore(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { cacheVersion, emitLayout, entries, formHere, formedAs, found, leaveOut, profiling,
        copiesCode, readsHere, layout, read, settings, sharedMemory, view
    } = /** @type {import('./state.js').Base} */ (state);
    /**
     * The regions this run took from the store, by store key: their entries with their tops
     * (`keyOf`). The entry's byte (`Tables.USED`) says at the run's end whether any executor
     * entered it.
     * @type {Map<string, number>}
     */
    const takenHere = new Map();
    const { batchInstances, checkedAt, counts, formableAt, formableFrom, precisionAt,
        precisionFlags,
        precisionOf, refused, regions, sharedModule, stampOf, stubPage, trace,
        translatable } = rt;
    // The store is opened (a directory store reads its index) while the host
    // is still starting, so it can answer the first batch's lookups at once.
    if (leaveOut.size === 0 && !profiling)
    {
        settings.store?.prepare?.()?.catch(()=>{});
    }
    // The settings that change emitted code but not a region's bytes, in the
    // store's keys: precise, the transfer count, the modules' placing and the
    // call profile, the trap port -- each as the emitter reads it. 'S' heads every
    // variant: the records stores hold were put under it. The entry hash and the
    // tier's resume follow from the features and the layout, which the key names
    // beside these. 'W'
    // marks reads wrapped into a RAM that is not a power of two, which a store
    // made before they were (each read tested) holds under the same layout.
    const variant = 'S'
        + (rt.transferChecks ? TRANSFER_CHECKS_VARIANT : '')
        + ((emitLayout.ramSize & emitLayout.ramSize - 1) !== 0 ? 'W' : '')
        + (settings.precise === true ? 'P' : '') + (settings.countTransfers ? 'T' : '')
        + (settings.dispatch === true ? 'D' : '') + (settings.callTargets === true ? 'C' : '')
        + (settings.callReturn === true ? 'R' : '') + (sharedMemory ? 'M' : '')
        // 'X' was the same with tail calls left that could go into another instance.
        + (settings.crossTailCalls === false ? 'Y' : '')
        // Cut otherwise, the same code would be taken for the other's.
        + (settings.switchOnce === true ? 'c' : '')
        + (settings.watchWrites?.length ? 'V' : '')
        + (settings.atomic === true ? 'A' : '')
        // The same code cut otherwise: right for each other, but not what is asked for.
        + formedAs
        + `p${(settings.trapPort ?? 0).toString(16)}`;
    const namespace = { version: cacheVersion, features: found, variant,
        layoutId: emitLayout.id, bundleId: settings.bundleId ?? 'unknown' };
    const keyAt = cacheKeys(namespace);
    /** Of a region formed by its image's functions, by which rules. One formed as its image's
     * map was not there yet is any run's without them, and is kept as that: the next start,
     * its map ready, forms by it rather than take what was cut without. */
    const cutByMap = `-m${settings.functionStarts === true ? 'B' : ''}`
        + (settings.functionStops === true ? `E${settings.functionStopBytes || ''}` : '');
    /** @param {number} entry @param {number} top @param {boolean} any
     * @param {boolean} [loose] @param {boolean} [wrapped] @param {boolean} [flat]
     * @param {boolean} [byMap] */
    const keyFor = (entry, top, any, loose, wrapped, flat, byMap)=>{
        const at = (any ? 16 : top) * 16 + (loose ? 1 : 0) + (wrapped === false ? 2 : 0)
            + (flat ? 4 : 0) + (byMap ? 8 : 0);
        const place = (entry ^ entry >>> 9 ^ at * 3) & KEYS_KEPT - 1;
        if (keptEntry[place] !== entry || keptAs[place] !== at + 1)
        {
            keptEntry[place] = entry;
            keptAs[place] = at + 1;
            keptKeys[place] = keyAt(entry, madeFor[at] ??= `${any ? 'x' : top}${loose ? '-s' : ''}${
                wrapped === false ? '-q' : ''}${flat ? '-f' : ''}${byMap ? cutByMap : ''}`);
        }
        return keptKeys[place];
    };
    /** The keys last made, by a hash of the entry and the end: a region's is asked before it is
     * formed, as it is looked up and as it is stored. */
    const KEYS_KEPT = 1024;
    const keptEntry = new Uint32Array(KEYS_KEPT), keptAs = new Uint16Array(KEYS_KEPT);
    /** @type {string[]} */
    const keptKeys = new Array(KEYS_KEPT).fill('');
    /** The end of a key by the top and the modes it says: a few of them, and five strings were
     * made for each at every ask. @type {string[]} */
    const madeFor = new Array(17 * 16);
    /**
     * The store key of one formed region: its entry, its top, and the run's modes its
     * code is made for -- what a run knows before it forms the region. The region stored
     * there stands for it, and one a lookup found of other bytes than that record's goes
     * beside it (`storeKey`); what forming made of it is in its record (`shapeOf`).
     * A region with no x87 in it is the same code at every top, and is kept at any
     * (`anyTop`): of a warm Far Cry run's 2 072 misses, 362 were at another top.
     * @param {{ region: { entry: number, blocks?: import('../region.js').Block[] },
     *     entryTop: number, loose?: boolean, wrapped?: boolean, flat?: boolean,
     *     byMap?: boolean, anyTop?: boolean }} one */
    const regionKey = one=>{
        // A candidate not formed yet is named by its entry alone, and asked at both.
        one.anyTop ??= ('summary' in one.region || one.region.blocks !== undefined)
            && !usesX87(/** @type {import('../region.js').Region} */ (one.region));
        return keyFor(one.region.entry, one.entryTop, one.anyTop, one.loose, one.wrapped, one.flat,
            one.byMap);
    };
    /**
     * Where a region's record is put: under its key, or beside the record there under its
     * own bytes' hash too, where that record is of other bytes (`byHash`, which a region
     * formed again inherits from the one it replaces). An entry whose code reaches a stub
     * the program patches as it runs - a .NET runtime's call to its prestub, made a jump
     * to the method once that is prepared - is formed in two versions every run, and one
     * record under its key had the later version overwrite the earlier: the next run met
     * the earlier first and missed, and so on every start (The Swapper: 8 400 regions,
     * 4 128 of them in mscorlib's native image). Kept apart, each version is a hit.
     * @param {Parameters<typeof regionKey>[0] & { region: { hash: string },
     *     byHash?: boolean, replaces?: { byHash?: boolean } }} one */
    const storeKey = one=>regionKey(one)
        + ((one.byHash ?? one.replaces?.byHash) === true ? `/${one.region.hash}` : '');
    /** `storeKey` of a running region (`storedOf`), asked for each a relink takes: with nothing
     * made of it. @param {import('./state.js').RegionRecord} record */
    const keyOfRunning = ({ entry, entryTop, anyTop, loose, wrapped, flat, byMap, byHash, hash })=>
        keyFor(entry, entryTop, anyTop === true, loose, wrapped, flat, byMap)
            + (byHash === true ? `/${hash}` : '');
    /**
     * The key to ask for a formed region's own version (`storeKey`) where the record under
     * its key is of other bytes, or null.
     * @param {{ region: { hash: string } }} one @param {string} key  its `regionKey`
     * @param {import('./cache.js').StoredRegion | null | undefined} cached  the record there
     */
    const besideKey = (one, key, cached)=>(cached?.shape !== undefined
        && cached.shape.hash !== one.region.hash ? `${key}/${one.region.hash}` : null);
    /**
     * What forming made of a region and what it is compiled as, for its record.
     * @param {{ region: { entry: number, hash: string, stops?: number[],
     *     bases?: [number, number][] }, entryTop: number,
     *     targets?: [number, number[]][],
     *     wide?: boolean, narrow?: boolean, floats?: boolean, checked?: boolean,
     *     frameFallback?: number, ownWindows?: boolean,
     *     copies?: boolean, summary?: import('./summary.js').RegionSummary | null }} one
     * @returns {import('./cache.js').RegionShape}
     */
    const shapeOf = one=>{
        const { region } = one;
        storedShape.hash = region.hash;
        storedShape.moved = (precisionAt.get(region.entry)?.misses ?? 0) > 0;
        storedShape.targets = one.targets;
        storedShape.stops = region.stops;
        storedShape.bases = region.bases;
        for (let i = 0; i < CODE_FLAGS.length; i++)
        {
            storedShape[CODE_FLAGS[i]] = one[CODE_FLAGS[i]] === true;
        }
        storedShape.frameFallback = one.frameFallback;
        storedShape.summary = settings.summaries === false || one.summary === null ? undefined
            : one.summary ?? summaryOf(/** @type {any} */ (region), one.entryTop);
        return storedShape;
    };
    /** The one shape `shapeOf` answers with, read into a record at once.
     * @type {import('./cache.js').RegionShape} */
    const storedShape = { hash: '' };
    /** What a region's code is compiled as, past its bytes and what forming made of it: not
     * where its entry's precision moved. */
    const CODE_FLAGS = /** @type {const} */ (['wide', 'narrow', 'floats', 'checked', 'ownWindows',
        'copies']);
    /**
     * A relink stores the running record's summary verbatim.
     * @param {import('./state.js').RegionRecord} record
     */
    const storedOf = record=>({
        region: { entry: record.entry, hash: record.hash, stops: record.stops,
            bases: record.bases },
        summary: record.summary,
        entryTop: record.entryTop, wide: record.wide, narrow: record.narrow,
        floats: record.floats, checked: record.checked, copies: record.copies,
        frameFallback: record.frameFallback, ownWindows: record.ownWindows,
        loose: record.loose, wrapped: record.wrapped, flat: record.flat, byMap: record.byMap,
        targets: record.targets, anyTop: record.anyTop, byHash: record.byHash });
    /** Whether a running region's summary is read from its record in the store, which every
     * executor reads in place, rather than kept beside it on the heap. */
    const summaryStored = ()=>typeof storeHere()?.readCurrent === 'function';
    /**
     * A running region's summary: its own, else its record's. Null where the store has no
     * record of the region now, or one of other bytes; a promise where it is fetched.
     *
     * @param {ReturnType<typeof storedOf>} one
     * @returns {MaybeSummary | Promise<MaybeSummary>}
     */
    const summaryKept = one=>one.summary ?? storeHere()?.readCurrent?.(storeKey(one),
        (/** @type {Uint8Array} */ bytes)=>{
            const shape = unpackRegion(bytes, cacheVersion)?.shape;
            return shape?.hash === one.region.hash ? shape.summary ?? null : null;
        }) ?? null;
    /**
     * Whether a record's shape is of the code a running region is: its bytes and what it
     * was formed and compiled with.
     * @param {import('./cache.js').RegionShape} theirs @param {ReturnType<typeof storedOf>} one
     */
    const sameCode = (theirs, one)=>{
        for (let i = 0; i < CODE_FLAGS.length; i++)
        {
            if ((theirs[CODE_FLAGS[i]] === true) !== (one[CODE_FLAGS[i]] === true))
            {
                return false;
            }
        }
        return theirs.hash === one.region.hash
            && (theirs.frameFallback ?? 0) === (one.frameFallback ?? 0)
            && same(theirs.targets, one.targets) && same(theirs.stops, one.region.stops)
            && same(theirs.bases, one.region.bases);
    };
    /**
     * Of each running region, its record where another executor relinked the same code, else
     * null.
     * @param {import('./state.js').RegionRecord[]} records @param {any} store
     */
    const linkedRecords = (records, store)=>Promise.all(records.map(record=>{
        const one = storedOf(record);
        return Promise.resolve(fetchCandidate(store, storeKey(one))).then(decoded)
            .then(cached=>(cached?.linked === true && cached.moduleKey !== undefined
                && cached.shape !== undefined && sameCode(cached.shape, one)
                ? cached : null), ()=>null);
    }));
    /** The module another executor relinked each region into, for those one did: what
     * `relinkedElsewhere` takes them from, a portion at a time.
     * @param {import('./state.js').RegionRecord[]} records @param {any} store
     * @returns {Promise<Map<import('./state.js').RegionRecord, string>>} */
    const modulesElsewhere = async(records, store)=>{
        const linked = await linkedRecords(records, store);
        /** @type {Map<import('./state.js').RegionRecord, string>} */
        const modules = new Map();
        records.forEach((record, i)=>{
            const key = linked[i]?.moduleKey;
            key !== undefined && modules.set(record, key);
        });
        return modules;
    };
    /**
     * The running regions whose records name a module another executor relinked of the
     * same code, to move there as a store hit takes its module (`takeModule`), and the
     * rest: the executors then hold one copy of the bytes, one compiled module in V8.
     *
     * @param {import('./state.js').RegionRecord[]} records  running, none relinked here
     * @param {any} store
     * @returns {Promise<{ waiting: import('./state.js').Waiting[],
     *     left: import('./state.js').RegionRecord[] }>}
     */
    const relinkedElsewhere = async(records, store)=>{
        const linked = await linkedRecords(records, store);
        /** @type {Map<string, { record: import('./state.js').RegionRecord,
         *     cached: import('./cache.js').StoredRegion }[]>} */
        const byModule = new Map();
        const left = [];
        for (const [i, record] of records.entries())
        {
            const cached = linked[i];
            if (cached === null)
            {
                left.push(record);
                continue;
            }
            const key = /** @type {string} */ (cached.moduleKey);
            const ones = byModule.get(key) ?? [];
            ones.push({ record, cached });
            byModule.set(key, ones);
        }
        /** @type {import('./state.js').Waiting[]} */
        const waiting = [];
        for (const [key, ones] of byModule)
        {
            const instance = batchInstances.get(key) ?? null;
            const taken = instance !== null ? undefined : await Promise.resolve(storedModule(
                store, key, ones.map(({ cached })=>cached))).catch(()=>null) ?? null;
            if (taken === null)
            {
                left.push(...ones.map(({ record })=>record));
                continue;
            }
            for (const { record, cached } of ones)
            {
                waiting.push({ one: record, words: cached.words, at: 0, instance,
                    source: taken instanceof Cut ? taken : key,
                    bytes: taken instanceof Cut ? taken.bytes : taken,
                    relink: { store: null, key } });
            }
        }
        return { waiting, left };
    };
    /** The runs a batch's bytes are observed in. @type {Int16Array[]} */
    const batchRuns = [];
    /** Those of a region formed alone, which may be while a batch is. @type {Int16Array[]} */
    const loneRuns = [];
    /** What the regions of one batch are formed over: the bytes as first read, and what forming
     * found in them. @param {Int16Array[]} [runs] */
    const formTogether = (runs = batchRuns)=>({ bytes: observedBytes(read, runs),
        shared: formShared() });
    /**
     * The one way a region is formed on this thread, as a record, job or shape says it was:
     * over bytes read once, as another executor may write them meanwhile.
     * @param {number} eip @param {Parameters<typeof formedWith>[0]} told
     * @param {ReturnType<typeof formTogether>} [together]  with the batch's others
     * @param {(reg: number) => number | null} [baseOf]  where told no bases, the registers'
     * @returns {import('../region.js').Region}
     */
    const formAt = (eip, told, together = formTogether(loneRuns), baseOf = undefined)=>{
        const formable = formableFrom(eip);
        // What forming finds shared between the regions of a call is found under their
        // own pages: a region entered on a page of stubs may form on less than the others.
        const sharing = stubPage(eip >>> 12) ? undefined : together.shared;
        return formRegion(together.bytes.stable, eip, { ...formHere, translatable: formable,
            shared: sharing, ...baseOf === undefined ? {} : { baseOf }, ...formedWith(told) });
    };
    /** What a summary's region is looked at over (`regionOfSummary`), and formed by when asked.
     * @type {import('./summary.js').StandsOver} */
    const standsOver = { read, now: read, copy: copiesCode, formable: formableAt, form: region=>{
        counts.storedFormed += region.stored === true ? 1 : 0;
        return formAt(region.entry, region);
    } };
    /** The region a summary stands for, as the bytes are now; null where they are others.
     * @param {number} entry @param {string} hash
     * @param {import('./summary.js').RegionSummary} summary @param {number[] | undefined} stops
     * @param {[number, number][] | undefined} bases
     * @param {[number, number[]][] | undefined} targets */
    const standing = (entry, hash, summary, stops, bases, targets)=>{
        standsOver.now = readsHere();
        const region = regionOfSummary(entry, hash, summary, standsOver);
        if (region !== null)
        {
            region.stops = stops;
            region.bases = bases;
            region.targets = targets;
        }
        return region;
    };
    /**
     * A long-mode register's value as the guest holds it now, below 4 GiB, else null: the
     * base of a switch's table set before the loop the region is entered in, which the
     * region does not see (an interpreter's dispatch); a guess the dispatch checks, its case
     * taken only where the jump goes there. Asked only of a region formed for the first time
     * here, where its code runs; its record keeps what it found (`Region.bases`).
     * @param {number} reg
     */
    const registerBase = reg=>{
        const at = layout.regs + reg * 8;
        return view().getUint32(at + 4, true) === 0 ? view().getUint32(at, true) : null;
    };
    const liveBase = formHere.mode?.bits === 64 ? registerBase : undefined;
    /** Whether the interpreters have jumped to an address (`seenWith`); null where no host
     * says, and then every address counts as run. @type {((address: number) => boolean)
     * | null} */
    let seen = null;
    /** @type {{ at: number, mask: number } | null} */
    let seenPlace = null;
    /** A profiling run's regions formed with stops of code that never ran: the span of
     * their own function (`ownSpan`), and those stops (`formedPast` in forming.js), what lies
     * past each and which lie in the function's span before it was stopped (`stopRows`).
     * @type {{ entry: number, from: number, to: number, stops: Map<number, string>,
     *     own: Set<number> }[]} */
    const unrunHulls = [];
    /** A profiling run's block starts past those stops, as forming at each reaches them
     * before the region that stopped (`formedPast`). @type {Set<number>} */
    const pastStops = new Set();
    /**
     * A region formed for the first time: stopped where other regions hold its code, unless
     * `translateOnce` is off, and where its code never ran (`first-form.js`).
     *
     * @param {number} eip @param {number} entryTop
     * @param {ReturnType<typeof formTogether>} [together]
     * @returns {import('../region.js').Region}
     */
    const formNew = (eip, entryTop, together)=>{
        /** @type {ReturnType<typeof stopKinds> | null} */
        let stoppedAt = null;
        let whole = [0, 0];
        const seam = rt.seamStops.get(keyOf(eip, entryTop));
        const { region: stopped, unrun, held } = rt.stoppedBy(eip, known=>formFirst({
            known,
            form: (told, first)=>formAt(eip, told, together, first ? liveBase : undefined),
            seen,
            running: settings.translateOnce === false ? null
                : { holderAt: entries.holderAt, holds: rt.facts.holds,
                    switchOnce: settings.switchOnce === true },
            note(region, stops){
                counts.formedBlocks += region.blocks.length;
                for (const block of region.blocks)
                {
                    if (block.start !== eip
                        && entries.holderAt(block.start, entryTop) !== NO_FACTS)
                    {
                        counts.formedHeld++;
                    }
                }
                if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && profiling && stops.length > 0)
                {
                    // What lies past them is seen in the region formed without them alone.
                    const everything = formAt(eip, { stops: seam === undefined ? [] : [seam] },
                        together, liveBase);
                    stoppedAt = stopKinds(everything, stops);
                    whole = ownSpan(everything);
                }
            },
        }, entryTop, seam));
        counts.onceStops += held.length;
        counts.unrunStops += unrun.length;
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && stoppedAt !== null)
        {
            const [from, to] = ownSpan(stopped);
            unrunHulls.push({ entry: eip, from, to, stops: stoppedAt,
                own: new Set(unrun.filter(at=>at >= whole[0] && at < whole[1])) });
            // The code each stop leads to before it comes back into the region: what a
            // region formed there would hold.
            for (const stop of unrun)
            {
                for (const at of formAt(stop, { stops: stopped.entries }).entries)
                {
                    if (at !== stop)
                    {
                        pastStops.add(at);
                    }
                }
            }
        }
        return stopped;
    };

    /**
     * The stored region for a formed one, or null. Formed here beside other
     * regions than the run that stored it had, or before the callees it was
     * formed with were known, a region is formed again as its record says
     * first; it is taken when its bytes hash as they did, compiled for the
     * precision this run gives its entry, with floats only where this run
     * keeps them and with the shape tests unless this run checks its stack.
     * An entry whose precision control this run has not moved yet takes the
     * one the record was compiled for where the run that stored it moved it
     * (`moved`, `precisionAt`): it learned what the entry runs under. A record
     * compiled for the control its run first met there is no such lesson, and
     * is taken only for that control -- a region compiled for another leaves
     * at its first rounding instruction. Taken, the formed region is the one
     * the record was made of. A record of other bytes is passed over for the one kept
     * beside it under the formed region's hash (`beside`, `storeKey`).
     *
     * @param {any} one @param {import('./cache.js').StoredRegion | null} cached
     * @param {import('./cache.js').StoredRegion | null} [beside]  the record at `besideKey`
     * @returns {import('./cache.js').StoredRegion | null}
     */
    const accepted = (one, cached, beside = null)=>rt.withTables(
        ()=>acceptedNow(one, cached, beside), ()=>{
            one.noTables = true;
            return null;
        });
    /** @type {(one: any, cached: import('./cache.js').StoredRegion | null,
     *     beside: import('./cache.js').StoredRegion | null)
     *     => import('./cache.js').StoredRegion | null} */
    const acceptedNow = (one, cached, beside)=>{
        const stood = one.region.summary === undefined ? null : one.region;
        for (let i = 0; i < REFUSALS.length; i++)
        {
            refusedBefore[i] = counts[REFUSALS[i]];
        }
        const taken = acceptedAs(one, cached, beside);
        if (taken !== null || stood === null)
        {
            return taken;
        }
        // Refused as its record stands for it: the region is formed, and translated
        // as one formed in the first place.
        const region = formAt(stood.entry, formationOf(stood, one.targets));
        if (one.formedRegion === stood)
        {
            one.formedRegion = region;
        }
        one.region = region;
        one.stamp = stampOf(region);
        Object.assign(one, precisionFlags(region, one.entryTop),
            { checked: checkedAt(region, one.entryTop) });
        if (region.hash === stood.hash)
        {
            // The same region: what refused the one that stood for it refuses it.
            return null;
        }
        // Formed otherwise than its record says: judged again, and counted once.
        REFUSALS.forEach((name, at)=>{
            counts[name] = refusedBefore[at];
        });
        return acceptedAs(one, cached, beside);
    };
    /** What `acceptedAs` counts a refusal under. */
    const REFUSALS = /** @type {const} */ (['missChanged', 'missBytes', 'missFormedOther',
        'missModes', 'missPrecision', 'missFloats', 'hitsFormedAgain']);
    const refusedBefore = new Float64Array(REFUSALS.length);
    /**
     * The region a candidate's record stands for, taken without forming it where
     * the record says what publishing asks (`summary.js`) and the bytes are as it
     * hashed them; null for a record with no summary, or of other bytes.
     *
     * @param {{ key: string, shape: import('./cache.js').RegionShape } | null} record
     * @param {number} eip
     * @returns {import('./summary.js').SummedRegion | null}
     */
    const regionOfRecord = (record, eip)=>{
        const summary = settings.summaries === false || record === null ? undefined
            : record.shape.summary;
        if (record === null || summary === undefined)
        {
            return null;
        }
        const { hash, stops, bases, targets } = record.shape;
        const region = standing(eip, hash, summary, stops, bases, targets);
        if (region !== null)
        {
            counts.takenUnformed++;
            region.stored = true;
        }
        return region;
    };
    /** @type {typeof accepted} */
    const acceptedAs = (one, cached, beside = null)=>{
        let shape = cached?.shape;
        if (cached === null || shape === undefined)
        {
            return null;
        }
        let region = one.region;
        if (region.hash !== shape.hash && beside !== null && beside.shape !== undefined
            && beside.shape.hash === region.hash)
        {
            cached = beside;
            shape = beside.shape;
            one.byHash = true;
        }
        if (rt.spansSeam(region.entry, one.entryTop, shape.stops))
        {
            counts.missChanged++;
            one.storedOther = true;
            one.byHash = true;
            return null;
        }
        if (region.hash !== shape.hash && one.formedAs !== undefined
            && one.formedAs === regionKey(one))
        {
            // Formed as this record says already (`recordBefore`): other bytes.
            counts.missChanged++;
            counts.missBytes++;
            one.storedOther = true;
            one.byHash = true;
            return null;
        }
        if (region.hash !== shape.hash)
        {
            region = formAt(region.entry, shape);
            if (region.hash !== shape.hash)
            {
                counts.missChanged++;
                counts.missFormedOther++;
                one.storedOther = true;
                one.byHash = true;
                return null;
            }
            counts.hitsFormedAgain++;
        }
        precisionOf(region);
        const known = precisionAt.get(region.entry);
        if (known !== undefined && known.misses === 0 && shape.moved === true)
        {
            known.precision = shape.wide === true ? 'wide' : shape.narrow === true ? 'narrow'
                : 'mixed';
        }
        const flags = precisionFlags(region, one.entryTop);
        const otherPrecision = flags.wide !== (shape.wide === true)
            || flags.narrow !== (shape.narrow === true);
        const otherFloats = shape.floats === true && !flags.floats;
        if (otherPrecision || otherFloats
            || (((shape.frameFallback ?? 0) & flags.frameFallback) !== flags.frameFallback)
            || (shape.ownWindows !== true && flags.ownWindows)
            || (shape.checked !== true && checkedAt(region, one.entryTop)))
        {
            counts.missChanged++;
            counts.missModes++;
            counts.missPrecision += otherPrecision ? 1 : 0;
            counts.missFloats += !otherPrecision && otherFloats ? 1 : 0;
            one.storedOther = true;
            return null;
        }
        if (region !== one.region)
        {
            one.region = region;
            one.stamp = stampOf(region);
        }
        one.wide = shape.wide === true;
        one.narrow = shape.narrow === true;
        one.floats = shape.floats === true;
        one.checked = shape.checked === true;
        one.frameFallback = shape.frameFallback;
        one.ownWindows = shape.ownWindows === true;
        one.copies = shape.copies === true;
        if (shape.targets !== undefined)
        {
            one.targets = shape.targets;
        }
        if (one.formedAs !== undefined && region === one.formedRegion)
        {
            counts.formedAsRecorded++;
        }
        return cached;
    };
    /**
     * Where the stored regions have entries: by `keyOf` of a block and the top its
     * entry is keyed at (`ANY_TOP` for a region with no x87 in it), the region's own
     * entry and top as `keyOf` packs them. A run that meets a block of a stored region
     * before the region's entry -- a call's return, a loop entered from outside --
     * forms the region it belongs to, which the store answers, rather than another
     * there: of a warm Far Cry run's 2 072 misses, 803 were such blocks. Read from the
     * store as the runtime starts, written back with this run's regions when it
     * flushes. null until read.
     * @type {StoredBlocks | null}
     */
    let storedBlocks = null;
    const blocksKey = ()=>keyAt(0, 'blocks');
    /**
     * The store this runtime keeps its translations in: none for a diagnostic run
     * with classes left out or a block profile.
     * @returns {any}
     */
    const storeHere = ()=>(leaveOut.size > 0 || profiling
        ? null : (settings.store ?? null));
    /** @type {ReturnType<typeof setInterval> | null} */
    let sending = null;
    /** Set at the runtime's end, after which nothing starts the interval. */
    let ended = false;
    const stopSending = ()=>{
        if (sending !== null)
        {
            clearInterval(sending);
            sending = null;
        }
    };
    /** A record's bytes, the caller's own, null for none: at once where the store answers so.
     * @param {any} store @param {string} key
     * @returns {Uint8Array | null | Promise<Uint8Array | null>} */
    const partOf = (store, key)=>{
        const now = store.readCurrent?.(key, (/** @type {Uint8Array} */ bytes)=>bytes.slice());
        const later = ()=>(typeof store.get === 'function' ? store.get(key) : null);
        return now instanceof Promise ? now.then(got=>(got === undefined ? later() : got))
            : now === undefined ? later() : now;
    };
    /** The read of `storedBlocks`, which a flush waits for before it writes them back. */
    const blocksRead = (async()=>{
        const store = storeHere();
        try
        {
            let length = 0;
            // Before the record they were added to: laid into it meanwhile, they are read twice,
            // and the other way round they were read in neither.
            const asked = typeof store?.append !== 'function' ? []
                : pieceKeys(blocksKey()).map(key=>partOf(store, key));
            const pieces = (asked.some(part=>part instanceof Promise) ? await Promise.all(asked)
                : /** @type {(Uint8Array | null)[]} */ (asked)).filter(part=>part !== null);
            /** @param {Uint8Array} bytes @param {boolean} lent */
            const table = (bytes, lent)=>{
                length = pieces.reduce((sum, piece)=>sum + piece.length, bytes.length);
                if (pieces.length === 0)
                {
                    return StoredBlocks.fromBytes(bytes, !lent);
                }
                const whole = new Uint8Array(length);
                let at = 0;
                for (const part of [bytes, ...pieces])
                {
                    whole.set(part, at);
                    at += part.length;
                }
                return StoredBlocks.fromBytes(whole, true);
            };
            const reading = store?.readCurrent?.(blocksKey(), table);
            const current = reading instanceof Promise ? await reading : reading;
            if (current === undefined)
            {
                const bytes = typeof store?.get === 'function'
                    ? await store.get(blocksKey()) : null;
                storedBlocks = table(bytes ?? NO_MODULE, false);
            }
            else
            {
                storedBlocks = current ?? table(NO_MODULE, false);
            }
            // The map grows by appends, a block met again in another run appended again:
            // past half of it such repeats, it is put whole once more, as it reads. An append
            // another process makes between this read and the put is lost - a block left for
            // the run that forms it again.
            if (storedBlocks && length && typeof store.append === 'function'
                && storedBlocks.size * 2 * StoredBlocks.BYTES < length)
            {
                store.put(blocksKey(), storedBlocks.bytes().slice())?.catch(()=>{});
            }
        }
        catch {
            storedBlocks = StoredBlocks.empty();
        }
        startSending(store);
    })();
    /** The blocks of a send, as they are gathered. */
    const blockRows = new WordPage();
    const NOTHING_SENT = Promise.resolve();
    /** The regions of a send, as they are gathered. @type {import('./state.js').RegionRecord[]} */
    const unsent = [];
    /** @param {import('./state.js').RegionRecord} record */
    const noteUnsent = record=>{
        if (!record.blocksSent)
        {
            unsent.push(record);
        }
    };
    /**
     * Appends to the store's map the blocks of the regions published since the last call,
     * those it does not name with the same region already (a region the store gave this
     * run is there). The work here is this run's new regions alone; the map's own bytes
     * are neither read nor written whole.
     * @param {any} store
     */
    const sendBlocks = store=>{
        unsent.length = 0;
        regions.forEach(noteUnsent);
        // Every few seconds for as long as a program runs, and most often there are none.
        return unsent.length === 0 ? NOTHING_SENT : sendUnsent(store);
    };
    /** @param {any} store */
    const sendUnsent = store=>{
        blockRows.next = 0;
        const sent = unsent.splice(0);
        for (const record of sent)
        {
            const owner = keyOf(record.entry, record.entryTop);
            for (let i = 0; i < record.slots.length; i++)
            {
                const eip = entries.eipOf(record.slots[i]);
                const top = entries.topOf(record.slots[i]);
                if (storedBlocks?.get(keyOf(eip, top)) !== owner)
                {
                    StoredBlocks.putRow(blockRows, eip, top, record.entry, record.entryTop);
                }
            }
        }
        // Marked sent once the store took them: a failed append sends them again next time.
        const marked = ()=>{
            for (const record of sent)
            {
                record.blocksSent = true;
            }
        };
        if (blockRows.next === 0)
        {
            marked();
            return Promise.resolve();
        }
        // Rows in any order: they are sorted with the map as it is read.
        return store.append(blocksKey(), blockRows.bytes.slice(0, blockRows.next * 4))
            .then(marked, ()=>{});
    };
    /**
     * `sendBlocks` every `BLOCKS_EVERY_MS`, where the store appends; on the virtual clock
     * at the flush alone: what a timer put in a full cache, another body went for.
     * ponytail: walks every published region each time (a look apiece); a list of
     * the regions published since, if a run of hundreds of thousands shows it.
     * @param {any} store
     */
    function startSending(store){
        if (store === null || typeof store.append !== 'function' || sending !== null || ended
            || settings.clock === 'virtual')
        {
            return;
        }
        sending = setInterval(()=>{
            sendBlocks(store);
        }, BLOCKS_EVERY_MS);
        /** @type {any} */ (sending).unref?.();
    }
    /**
     * The candidates sent on to the stored region holding them (`storedOwner`), by
     * key: once each. A region the store names that this run cannot publish - its
     * entry formed nothing over the bytes now there, its record refused - gives the
     * block no entry, and sent to it at every batch the block was never translated
     * though left for all run long.
     * @type {Set<number>}
     */
    const sentToOwner = new Set();
    const SENT_CAP = 1 << 16;
    /** The times a block is sent to an owner that is refused; then it is formed for itself. */
    const OWNER_ASKS = 8;
    /**
     * The region a candidate is a block of in the store, where that region is
     * neither published nor on its way: its entry and top as `keyOf` packs them, or
     * -1. `taking` notes the candidate as sent there: asked again, it is its own.
     * @param {number} eip @param {number} top @param {boolean} [taking]
     */
    const storedOwner = (eip, top, taking = false)=>{
        const owner = storedBlocks?.get(keyOf(eip, top)) ?? storedBlocks?.get(keyOf(eip, ANY_TOP));
        if (owner === undefined || Math.floor(owner / 16) === eip)
        {
            return -1;
        }
        const at = Math.floor(owner / 16);
        // Its start may be a block of another region that lacks this one.
        if (rt.recordOf.get(entries.entryOf(at, owner % 16))?.entry === at
            || rt.candidates.flying(Math.floor(owner / 16), owner % 16) || !translatable(at)
            || sentToOwner.has(keyOf(eip, top)))
        {
            return -1;
        }
        if (taking)
        {
            if (sentToOwner.size >= SENT_CAP)
            {
                sentToOwner.clear();
            }
            sentToOwner.add(keyOf(eip, top));
        }
        return owner;
    };
    /** How often a block's owner was refused. @type {Map<number, number>} */
    const refusedOwner = new Map();
    /** The owner was not taken after all, another region on its way or in a loop having its
     * start: a block may be sent to it again, but not without end.
     * @param {number} key  the block's */
    const notSent = key=>{
        const times = (refusedOwner.get(key) ?? 0) + 1;
        if (times <= OWNER_ASKS && refusedOwner.size < SENT_CAP)
        {
            refusedOwner.set(key, times);
            sentToOwner.delete(key);
        }
    };

    /** What asks a translator to digest and pack the module it answers with, where it is to be
     * stored, and to frame it for the run's store. @param {any} store */
    const storeVersionFor = store=>(store === null ? {}
        : { storeVersion: cacheVersion, frames: store.lent === true });

    /**
     * Puts a batch's module in the store, as the translation worker digested, packed
     * and framed it where it did, and answers the key it is kept under. One
     * made here, a relink's too, is packed in the room before it, not copied.
     * The store reads it where it was made (`batch-rooms.js`).
     *
     * @param {any} store @param {import('./emit-built.js').BuiltBatch} batch
     * @returns {string}
     */
    const storeModule = (store, batch)=>{
        const key = moduleKey(namespace, batch.module, batch.digest);
        const { module, packed, framed } = batch;
        const put = store.put(key, packed ?? packRegion({ module, labels: [], cut: [], entryTop: 0,
            instructions: 0 }, cacheVersion, true), framed ? { framed } : undefined)?.catch(()=>{});
        if (put !== undefined)
        {
            rt.batchRooms.readUntil(module, put);
            // Often in another range than the module.
            framed && rt.batchRooms.readUntil(framed, put);
        }
        return key;
    };

    /**
     * Takes a formed region's record as the store answered it: none, one
     * whose batch module this run has an instance of (`moduleBytes`
     * undefined), or one with its batch module's bytes -- a miss when those
     * are gone.
     *
     * @param {any} one  a formed region
     * @param {import('./cache.js').StoredRegion | null} cached
     * @param {import('./state.js').StoredModule | Cut | null} [moduleBytes]  compiled
     *     already where a runtime sharing the store compiled it
     */
    const settle = (one, cached, moduleBytes)=>{
        one.cached = cached;
        if (cached === null)
        {
            if (one.storedOther !== true)
            {
                counts.missNoRecord++;
            }
        }
        else if (moduleBytes instanceof Cut)
        {
            one.cut = moduleBytes;
        }
        else if (moduleBytes !== undefined)
        {
            one.moduleBytes = moduleBytes;
            if (moduleBytes === null)
            {
                counts.missNoModule++;
                one.cached = null;
            }
        }
        else if (cached.moduleKey !== undefined)
        {
            // Its batch's instance, held until the region is published. The
            // module is not read for it, and counts as used all the same.
            one.batchInstance = batchInstances.get(cached.moduleKey);
            if (one.batchInstance === undefined)
            {
                counts.missNoModule++;
                one.cached = null;
            }
            else
            {
                settings.store?.touch?.(cached.moduleKey);
            }
        }
        if (one.cached !== null)
        {
            takenHere.set(storeKey(one), keyOf(one.region.entry, one.entryTop));
            one.came = moduleBytes instanceof Cut ? 'cut'
                : moduleBytes === undefined ? 'instance' : 'module';
            counts.cacheHits++;
            trace('hit', one);
        }
        else
        {
            counts.cacheMisses++;
            trace('missed', one);
        }
    };

    /**
     * Whether another executor waits for this thread's answer (`awaited`):
     * forming and looking up stop at the next region, as when the credit runs
     * out. Every region formed here is an answer that thread waited out --
     * thousands a second from a render thread, a third of a millisecond each.
     */
    const waitedFor = ()=>{
        if (settings.awaited?.() !== true)
        {
            return false;
        }
        counts.answeredFirst++;
        return true;
    };

    /**
     * What was cut out of each stored batch, by its module's key: the cuts and their regions,
     * what they cost the process, the batch's wasm, and whether it was taken whole since.
     * @type {Map<string, { cuts: number, regions: number, spent: number, bytes: number,
     *     whole: boolean }>}
     */
    const cutFrom = new Map();
    /** Those batches together. */
    const cutBatches = ()=>{
        const said = { batches: 0, bytes: 0, cuts: 0, regions: 0, spent: 0, whole: 0 };
        for (const one of cutFrom.values())
        {
            said.batches++;
            said.bytes += one.bytes;
            said.cuts += one.cuts;
            said.regions += one.regions;
            said.spent += one.spent;
            said.whole += one.whole ? 1 : 0;
        }
        return said;
    };

    /**
     * The batch module a store hit still needs read, by its key: none for a region
     * with a module of its own or a batch this run has an instance of. What
     * `lookUpOn` and `lookUpLater` both settle a hit by.
     *
     * @param {import('./cache.js').StoredRegion | null | undefined} cached
     * @returns {string | undefined}
     */
    const moduleWanted = cached=>{
        const key = cached?.moduleKey;
        return key !== undefined && !batchInstances.has(key) ? key : undefined;
    };
    /** A batch module's record as the store answered it: its module's bytes, or none.
     * @param {Uint8Array | null} bytes */
    const moduleIn = bytes=>(bytes === null
        ? null : unpackRegion(bytes, cacheVersion)?.module ?? null);
    /** What the cuts of a batch have cost with one more module (`cutWorth`). @param {string} key */
    const costOn = key=>(cutFrom.get(key)?.spent ?? 0) + settings.moduleBytes;
    /** The same for the choice between a cut and the whole: one another executor of the process
     * runs whole is had whole for next to nothing, so a cut of it is never worth it, up to the
     * size a thread may walk at a time (`sharedWholeBytes`). @param {string} key */
    const spentOn = key=>(settings.cutStored === false ? Infinity
        : rt.codeShared?.moduleElsewhere(key) === true
            ? Math.max(costOn(key), settings.sharedWholeBytes) : costOn(key));
    /** A cut of so many regions was taken, or the batch whole (`cut` null).
     * @param {string} key @param {number} count @param {number | null} cut  its bytes
     * @param {number} bytes  the batch's */
    const noteCut = (key, count, cut, bytes)=>{
        const before = cutFrom.get(key);
        if (cut !== null)
        {
            cutFrom.set(key, { cuts: (before?.cuts ?? 0) + 1,
                regions: (before?.regions ?? 0) + count, spent: costOn(key) + cut,
                bytes, whole: false });
        }
        else if (before !== undefined)
        {
            before.whole = true;
        }
    };
    /**
     * What a step takes of a stored batch no instance of which runs here: its regions cut out
     * (`cutWorth`), or all of it.
     * @template {Uint8Array | WebAssembly.Module} M
     * @param {any} store @param {string} key
     * @param {M | null} module  compiled: on this thread already, and taken
     * @param {(import('./cache.js').StoredRegion | null)[]} wanted  the step's hits in it
     * @param {(module: M) => import('./state.js').StoredModule | null} [keep]
     * @returns {import('./state.js').StoredModule | Cut | null}  null for no module
     */
    const takeModule = (store, key, module, wanted, keep = kept=>kept)=>{
        if (module === null || module instanceof WebAssembly.Module)
        {
            return module && keep(module);
        }
        const names = namesOf(wanted);
        let cut;
        try
        {
            cut = cutWorth(module, names, spentOn(key));
        }
        catch (e){
            spoiled(store, key, e);
            return null;
        }
        noteCut(key, names.size, cut?.length ?? null, module.length);
        return cut === null ? keep(module) : new Cut(cut, key);
    };
    /**
     * A stored module whose bytes are none goes: it is a miss as one not there is, its regions
     * are made again, and it would be met at every run. Said as a loss, by its name.
     * @param {any} store @param {string} key @param {unknown} why
     */
    const spoiled = (store, key, why)=>{
        if (spoiledKeys.has(key))
        {
            return;
        }
        spoiledKeys.add(key);
        settings.onLoss?.(`the stored translation ${key} does not read, it is made again: ${why}`);
        // Past the read it was found in.
        forgetSoon(store, key);
    };
    /** @param {any} store @param {string} key */
    const forgetSoon = async(store, key)=>{
        await null;
        store.forget?.(key);
    };
    /** The modules a translator was to make and the store had no more, till next asked for.
     * @type {Set<string>} */
    const absent = new Set();
    /** Those let go so, each said once. @type {Set<string>} */
    const spoiledKeys = new Set();
    /** @param {(import('./cache.js').StoredRegion | null)[]} wanted */
    const namesOf = wanted=>new Set(wanted.map(one=>one?.exportName ?? 'r0'));
    /**
     * A stored batch's regions made a module by a translator, which reads the store itself: on
     * this thread inflating a module and cutting it was a third of a stored region's cost. The
     * record is brought into memory first where it is on the disk; what a translator cannot do
     * is done here as without one (`storedModule`).
     *
     * @param {any} store @param {string} key
     * @param {(import('./cache.js').StoredRegion | null)[]} wanted
     */
    const madeApart = (store, key, wanted)=>{
        const names = namesOf(wanted);
        const ask = ()=>rt.makeStored(store, { name: store.nameOf(key), names: [...names],
            spent: spentOn(key) });
        /** @type {import('./state.js').Compiling} */
        const making = { length: 0, start: async()=>{
            let made = await ask();
            if (made === null && await store.warm(key))
            {
                made = await ask();
            }
            if (made === null)
            {
                const here = await store.withRecord(key, (/** @type {Uint8Array} */ record)=>
                    takeModule(store, key, moduleIn(record), wanted, bytes=>bytes.slice()));
                if (here === null)
                {
                    absent.add(key);
                    throw new Error('the store let the module go before it was compiled');
                }
                cut.key = here instanceof Cut ? undefined : key;
                const bytes = here instanceof Cut ? here.bytes : here;
                making.length = bytes.length;
                return turning(WebAssembly.compile(
                    /** @type {Uint8Array<ArrayBuffer>} */ (bytes)));
            }
            store.touch?.(key);
            noteCut(key, names.size, made.cut ? made.length : null, made.bytes);
            cut.key = made.cut ? undefined : key;
            making.length = made.length;
            return made.module;
        } };
        const cut = new Cut(making, key);
        return cut;
    };
    /**
     * A batch module compiled from its record inside the store's read (`withRecord`),
     * as the bytes are not the runtime's past it; off this thread where the work here
     * is bounded (`compileOn`). Null where the engine refuses it.
     *
     * @param {any} store @param {string} key @param {Uint8Array} module
     * @returns {WebAssembly.Module | import('./state.js').Compiling | null}
     */
    const compileStored = (store, key, module)=>{
        if (rt.holding())
        {
            return { length: module.length, start: async()=>{
                const compiling = await store.withRecord(key, (/** @type {Uint8Array} */ record)=>{
                    const bytes = moduleIn(record);
                    return bytes === null ? null
                        : turning(WebAssembly.compile(
                            /** @type {Uint8Array<ArrayBuffer>} */ (bytes)));
                });
                if (compiling === null)
                {
                    throw new Error('the store let the module go before it was compiled');
                }
                return compiling;
            } };
        }
        try
        {
            const compiled = new WebAssembly.Module(/** @type {Uint8Array<ArrayBuffer>} */ (module));
            rt.compiledBytes.set(compiled, module.length);
            rt.share(key, compiled, module.length);
            return compiled;
        }
        catch (e){
            spoiled(store, key, e);
            refused.batch = (refused.batch ?? 0) + 1;
            refused[`batch: ${String(e).slice(0, 120)}`] = 1;
            return null;
        }
    };
    /**
     * A batch module the store holds, as a step takes it (`takeModule`): compiled in the
     * read (`withRecord`), or from the copy `bytes` hands. Undefined or a promise: later.
     *
     * @param {any} store @param {string} key
     * @param {(import('./cache.js').StoredRegion | null)[]} wanted  the step's hits in it
     * @param {(key: string) => Uint8Array | null | undefined | Promise<Uint8Array | null>}
     *     [bytes]
     * @returns {import('./state.js').StoredModule | Cut | null | undefined
     *     | Promise<import('./state.js').StoredModule | Cut | null>}
     */
    const storedModule = (store, key, wanted, bytes = name=>store.get(name))=>{
        const compiled = sharedModule(key);
        if (compiled !== undefined)
        {
            return takeModule(store, key, compiled, wanted);
        }
        // One found gone is looked for first: a hit without its module is a miss.
        if (rt.holding() && rt.makesStored(store) && !absent.delete(key))
        {
            return madeApart(store, key, wanted);
        }
        if (typeof store.withRecord === 'function')
        {
            return store.withRecord(key, (/** @type {Uint8Array} */ record)=>takeModule(
                store, key, moduleIn(record), wanted, module=>compileStored(store, key, module)));
        }
        const answer = bytes(key);
        return answer instanceof Promise
            ? answer.then(got=>takeModule(store, key, moduleIn(got), wanted))
            : answer === undefined ? undefined
                : takeModule(store, key, moduleIn(answer), wanted);
    };
    // Current region records name their modules by key. Decode them inside
    // the Cellar read. An older record with inline wasm needs an owned read
    // if its bytes are lent, since publication may wait for another turn.
    const inline = Symbol('inline wasm');
    /** @param {Uint8Array} bytes @param {boolean} lent */
    const candidate = (bytes, lent)=>{
        const cached = unpackRegion(bytes, cacheVersion);
        if (cached)
        {
            if (cached.module.length && cached.moduleKey === undefined)
            {
                return lent ? inline : cached;
            }
            cached.module = NO_MODULE;
        }
        return cached;
    };
    /** @param {import('./state.js').Candidate} answer */
    const decoded = answer=>{
        if (!(answer instanceof Uint8Array))
        {
            return answer;
        }
        const cached = unpackRegion(answer, cacheVersion);
        if (cached && !cached.module.length)
        {
            cached.module = NO_MODULE;
        }
        return cached;
    };
    /**
     * @param {Map<string, import('./state.js').Candidate>} known
     * @param {any} store @param {string} key
     * @param {(name: string) => Uint8Array | null | undefined} [take]
     */
    const recordNow = (known, store, key, take)=>{
        const prior = known.get(key);
        if (prior !== undefined && !(prior instanceof Uint8Array))
        {
            return prior;
        }
        let answer = prior ?? store.readCurrent?.(key, candidate);
        if (answer === undefined || answer === inline)
        {
            answer = take ? take(key) : store.getNow(key);
        }
        if (answer === undefined)
        {
            return answer;
        }
        // None is an answer too: asked again by the next look of the same batch, it was the
        // half of what an empty store was asked.
        const cached = decoded(answer);
        known.set(key, cached);
        return cached;
    };
    /** The record under a key: at once where the store answers so.
     * @param {any} store @param {string} key */
    const fetchCandidate = (store, key)=>{
        const current = store.readCurrent ? store.readCurrent(key, candidate) : undefined;
        if (current instanceof Promise)
        {
            return fetchedLater(store, key, current);
        }
        return current === undefined || current === inline ? store.get(key) : current;
    };
    /** @param {any} store @param {string} key @param {Promise<any>} reading */
    const fetchedLater = async(store, key, reading)=>{
        const current = await reading;
        return current === undefined || current === inline ? store.get(key) : current;
    };

    /** A candidate's store key at the top it is entered at, or at any top.
     * @param {number} eip @param {number} entryTop @param {boolean} anyTop */
    const candidateKey = (eip, entryTop, anyTop)=>keyFor(eip, entryTop, anyTop,
        rt.loose, !rt.readsChecked, !rt.mapped, rt.formsByMap(eip));
    /**
     * The keys of the batch's candidates from `from` on, both of each (its top's and
     * any top's), that the step has no answer for yet.
     *
     * @param {Forming} step @param {number} from
     * @param {number[]} [asked]  both answers are guaranteed before an async step resumes
     */
    const keysFrom = (step, from, asked)=>{
        if (asked)
        {
            const mode = (rt.loose ? 1 : 0) | (rt.readsChecked ? 2 : 0) | (rt.mapped ? 4 : 0);
            if (step.askedMode !== mode)
            {
                asked.length = 0;
                step.askedMode = mode;
            }
        }
        /** @type {string[] | null} */
        let keys = null;
        for (let at = from; at < step.batch.length; at++)
        {
            const key = step.batch[at];
            const eip = Math.floor(key / 16);
            const owner = storedOwner(eip, key % 16);
            const entry = owner >= 0 ? Math.floor(owner / 16) : eip;
            if (asked)
            {
                // Between turns the owner can change, the run's modes, and an image's map come.
                const request = 2 * (owner >= 0 ? owner : key) + (rt.formsByMap(entry) ? 1 : 0);
                if (asked[at] === request)
                {
                    continue;
                }
                asked[at] = request;
            }
            const top = owner >= 0 ? owner % 16 : key % 16;
            for (let choice = 0; choice < 2; choice++)
            {
                const one = candidateKey(entry, top, choice === 1);
                if (step.known?.has(one) !== true)
                {
                    (keys ??= []).push(one);
                }
            }
        }
        return keys;
    };
    /**
     * Wait for both keys before forming, so an async hit can stand for
     * the region. A miss or a failed read also counts as an answer.
     * @param {Forming} step @param {any} store @param {number} from
     * @param {() => void} answered
     */
    const askBefore = (step, store, from, answered)=>{
        const keys = keysFrom(step, from, step.asked ??= []);
        const waiting = keys === null ? null : answeredNow(step, store, keys);
        if (waiting === null)
        {
            return false;
        }
        requestRecords(step, store, waiting, answered);
        return true;
    };
    /**
     * Notes the records the store answers in this turn, as it does most: a miss told from the
     * run's cache by this thread. The keys left, with what is under way for each, or null.
     *
     * @param {Forming} step @param {any} store @param {string[]} keys
     * @returns {{ key: string, pending: Promise<any> }[] | null}
     */
    const answeredNow = (step, store, keys)=>{
        /** @type {{ key: string, pending: Promise<any> }[] | null} */
        let left = null;
        for (let at = 0; at < keys.length; at++)
        {
            const key = keys[at];
            let answer;
            try
            {
                answer = fetchCandidate(store, key);
            }
            catch {
                answer = null;
            }
            if (answer instanceof Promise)
            {
                (left ??= []).push({ key, pending: answer });
            }
            else
            {
                step.known?.set(key, answer ?? null);
            }
        }
        return left;
    };
    /** @param {Forming} step @param {any} store
     * @param {{ key: string, pending: Promise<any> }[]} asked
     * @param {() => void} answered */
    const requestRecords = (step, store, asked, answered)=>{
        step.asking = true;
        counts.askedBefore++;
        Promise.all(asked.map(({ pending })=>pending.catch(()=>null)))
            .then(answers=>{
                for (let at = 0; at < asked.length; at++)
                {
                    step.known?.set(asked[at].key, answers[at] ?? null);
                }
                step.asking = false;
                answered();
            });
    };
    /**
     * Ask for new callees together so a remote store costs one wait per caller.
     * @param {Forming} step @param {any} store
     * @param {number} [from]  first new candidate
     */
    const prefetch = (step, store, from = step.next)=>{
        if (store.readCurrent)
        {
            return;
        }
        const keys = keysFrom(step, from);
        if (keys === null)
        {
            return;
        }
        try
        {
            /** @type {(Uint8Array | null | undefined)[] | undefined} */
            const answers = store.getManyNow(keys);
            for (let at = 0; at < (answers?.length ?? 0); at++)
            {
                const bytes = answers?.[at];
                if (bytes !== undefined)
                {
                    step.known?.set(keys[at], bytes);
                }
            }
        }
        catch {
            // Asked again after forming, as without this.
        }
    };
    /**
     * A candidate's record before it is formed, where the store answers at
     * once: at the top it is entered at, then at any top. A region the store
     * holds is then formed once, as its record says (`accepted`), where it was
     * formed first as this run's regions and callees had it and then again
     * as the record says: on eight executors, each forming what it reaches
     * beside regions of its own, two of three hits were formed twice. A store
     * across a link was asked as the batch began, and for a region's callees
     * as they joined it (`prefetch`).
     *
     * @param {Forming} step @param {any} store @param {number} eip @param {number} entryTop
     * @returns {{ key: string, shape: import('./cache.js').RegionShape } | null}
     */
    const recordBefore = (step, store, eip, entryTop)=>{
        const known = step.known;
        step.absent = false;
        if (store === null || known === undefined)
        {
            return null;
        }
        let none = 0;
        for (let choice = 0; choice < 2; choice++)
        {
            const key = candidateKey(eip, entryTop, choice === 1);
            if (typeof store.getNow !== 'function' && !known.has(key))
            {
                continue;
            }
            let shape;
            try
            {
                if (known.has(key) || store.readCurrent || typeof store.getManyNow !== 'function')
                {
                    const cached = recordNow(known, store, key);
                    none += cached === null ? 1 : 0;
                    shape = cached?.shape;
                }
            }
            catch {
                // A failed early read can be tried again once the region is formed.
            }
            if (shape !== undefined && !rt.spansSeam(eip, entryTop, shape.stops))
            {
                return { key, shape };
            }
        }
        step.absent = none === 2;
        return null;
    };

    /** A region made that no record was found of, where there is a store. @param {any} store */
    const missedInStore = store=>{
        if (store !== null)
        {
            counts.missNoRecord++;
            counts.cacheMisses++;
        }
    };
    /** Whether the store says at once that it holds a record of a region at an address, at its
     * top or any. @param {any} store @param {number} eip @param {number} entryTop */
    const recordThere = (store, eip, entryTop)=>typeof store?.getNow === 'function'
        && (!!store.getNow(candidateKey(eip, entryTop, false))
            || !!store.getNow(candidateKey(eip, entryTop, true)));
    /** Whether the store has said it holds no record of a candidate, at its top or any: one it
     * has not in memory it may hold. @param {Forming} step @param {any} store
     * @param {number} eip @param {number} entryTop */
    const recordMissing = (step, store, eip, entryTop)=>{
        if (store === null)
        {
            return true;
        }
        const missing = (/** @type {boolean} */ anyTop)=>{
            const key = candidateKey(eip, entryTop, anyTop);
            const answer = step.known?.get(key);
            return (answer !== undefined || typeof store.getNow !== 'function' ? answer
                : store.getNow(key)) === null;
        };
        return missing(false) && missing(true);
    };

    /**
     * A batch's lookups answered at once, where the store can answer without
     * a turn of the event loop (`getNow`: a directory store in a worker reads
     * its records file through a synchronous handle). The batch is then
     * published as soon as it is answered, as without a store, where a turn
     * later -- with no batch formed meanwhile -- a first run went on
     * interpreted, formed other regions and emitted more than the store
     * saved. Answered a credit's worth a call, the guest running between, a
     * record or a module at a time: a batch's hundreds of records read and
     * unpacked at once held the thread for ten milliseconds. Each region is
     * settled once all are answered. 'later', with nothing settled, when a
     * lookup cannot be answered so.
     *
     * @param {Forming} step @param {any} store
     * @param {number} until  when the call's share is spent
     * @param {boolean} any  whether the call has done work already, so it may stop at once
     * @returns {'done' | 'part' | 'later'}
     */
    const lookUpOn = (step, store, until, any)=>{
        if (typeof store.getNow !== 'function')
        {
            return 'later';
        }
        const { formed } = step;
        const known = step.known ??= new Map();
        /** @type {Lookup} */
        const lookup = step.lookup ?? { fetched: false, cached: [], wanted: null,
            modules: new Map(), done: false };
        step.lookup = lookup;
        if (lookup.done)
        {
            return 'done';
        }
        const keys = lookup.keys ??= formed.map(regionKey);
        // A store across a link answers the batch's names in one wait - each
        // region's key and its own version's beside it (`storeKey`); any other
        // is asked a name at a time. A name answered before its region was
        // formed (`recordBefore`) is not asked again.
        const linked = !store.readCurrent && typeof store.getManyNow === 'function';
        /** @type {(key: string) => Uint8Array | null | undefined} */
        const one = linked ? key=>store.getManyNow([key])?.[0] : key=>store.getNow(key);
        /** @param {string} key */
        const answer = key=>recordNow(known, store, key, one);
        try
        {
            if (linked && !lookup.fetched)
            {
                const asked = [...keys, ...keys.map((key, at)=>`${key}/${formed[at].region.hash}`)]
                    .filter((key, at)=>formed[at % formed.length].unstored !== true
                        && !known.has(key));
                const answers = asked.length === 0 ? [] : store.getManyNow(asked) ?? null;
                if (answers === null || answers.some((/** @type {any} */ bytes)=>
                    bytes === undefined))
                {
                    return 'later';
                }
                asked.forEach((key, at)=>known.set(key, answers[at]));
                lookup.fetched = true;
            }
            while (lookup.cached.length < formed.length)
            {
                if (any && (performance.now() >= until || waitedFor()))
                {
                    return 'part';
                }
                any = true;
                const at = lookup.cached.length;
                const cached = formed[at].unstored === true ? null : answer(keys[at]);
                if (cached === undefined)
                {
                    return 'later';
                }
                const other = besideKey(formed[at], keys[at], cached);
                const beside = other === null ? null : answer(other);
                if (beside === undefined)
                {
                    return 'later';
                }
                lookup.cached.push(accepted(formed[at], cached, beside));
            }
            /** A batch module's bytes are read once for every record naming it. */
            lookup.wanted ??= [...new Set(lookup.cached.map(moduleWanted)
                .filter(/** @returns {key is string} */ key=>key !== undefined))];
            while (lookup.modules.size < lookup.wanted.length)
            {
                if (any && (performance.now() >= until || waitedFor()))
                {
                    return 'part';
                }
                any = true;
                const key = lookup.wanted[lookup.modules.size];
                const module = storedModule(store, key,
                    lookup.cached.filter(cached=>cached?.moduleKey === key), one);
                if (module === undefined || module instanceof Promise)
                {
                    return 'later';
                }
                lookup.modules.set(key, module);
            }
        }
        catch {
            return 'later';
        }
        formed.forEach((region, at)=>{
            const cached = lookup.cached[at];
            const batchKey = moduleWanted(cached);
            settle(region, cached, batchKey !== undefined
                ? lookup.modules.get(batchKey) ?? null : undefined);
        });
        lookup.done = true;
        return 'done';
    };
    /** Writes whatever the store keeps aside from its records, so the
     * names of this run's regions are on disk before the run ends and the
     * next run's index can find them. The store stays open: it is its
     * opener's to close, and a run hands one store to the machine of every
     * process it starts, so a machine that goes would otherwise take it
     * from the processes still running. */
    const flushStore = async()=>{
        const store = storeHere();
        // The regions this run took from the store and never entered, though
        // ready before the code was met, are kept no longer: no run needs them.
        // One made this run and not entered stays a run - the interpreter met
        // its code while it was being translated, and the next run, finding
        // it ready, may enter it (a third of a game's cold run is such code,
        // and forgotten at once it was translated again at every start).
        if (store !== null && typeof store.forget === 'function')
        {
            for (const [key, at] of takenHere)
            {
                const entry = Math.floor(at / 16);
                if (rt.entered.ever(entry))
                {
                    continue;
                }
                store.forget(key);
                counts.forgotten++;
                const record = rt.recordOf.get(entries.entryOf(entry, at % 16));
                if (record?.entry === entry)
                {
                    rt.forgotten(record, store);
                }
            }
        }
        takenHere.clear();
        // The map's read starts the interval when it ends: stopped after it, not before.
        await blocksRead;
        stopSending();
        // This run's blocks not yet in the map, and every process of the run appends its own:
        // a tool's runtime started before the program's appends no map it read.
        if (store !== null && typeof store.append === 'function')
        {
            await sendBlocks(store);
        }
        await settings.store?.flush?.();
    };
    /**
     * A batch's lookups where the store cannot answer at once (`lookUpOn` said
     * 'later'): every region's record, the record beside it and its batch's
     * module are asked, the slice goes on, and `answered` is called once every
     * region is settled - between frames, as instantiation already is.
     *
     * @param {any[]} formed @param {any} store @param {() => void} answered
     * @param {Map<string, import('./state.js').Candidate>} [known]  records already read
     */
    const lookUpLater = (formed, store, answered, known)=>{
        // A batch module is read once for every record naming it.
        /** @type {Map<string, Promise<import('./state.js').StoredModule | Cut | null>>} */
        const modules = new Map();
        /** @param {string} key @param {(import('./cache.js').StoredRegion | null)[]} wanted */
        const moduleOf = (key, wanted)=>{
            let pending = modules.get(key);
            if (pending === undefined)
            {
                pending = Promise.resolve(storedModule(store, key, wanted))
                    .then(module=>module ?? null);
                modules.set(key, pending);
            }
            return pending;
        };
        /** @param {any} one */
        const recordOf = async one=>{
            const key = regionKey(one);
            // Asked before it was formed (`askBefore`): not asked again.
            const got = async(/** @type {string} */ name)=>{
                const prior = known?.get(name);
                if (prior !== undefined)
                {
                    return decoded(prior);
                }
                return decoded(await fetchCandidate(store, name));
            };
            const record = one.unstored === true ? null : await got(key);
            const other = besideKey(one, key, record);
            return accepted(one, record, other === null ? null : await got(other));
        };
        Promise.all(formed.map(one=>recordOf(one).catch(()=>null))).then(records=>{
            return Promise.all(formed.map(async(one, at)=>{
                try
                {
                    const cached = records[at];
                    const batchKey = moduleWanted(cached);
                    // Its batch's module, unless this run instantiated it already.
                    settle(one, cached, batchKey === undefined ? undefined
                        : await moduleOf(batchKey,
                            records.filter(record=>record?.moduleKey === batchKey)));
                }
                catch {
                    settle(one, null);
                }
            }));
        }).then(answered, answered);
    };
    return {
        spoiled,
        regionKey,
        storeKey,
        besideKey,
        shapeOf,
        storedOf,
        keyOfRunning,
        summaryKept,
        summaryStored,
        cutBatches,
        relinkedElsewhere,
        modulesElsewhere,
        formAt,
        standing,
        formNew,
        formTogether,
        unrunHulls,
        pastStops,
        get seen(){ return seen; },
        get seenPlace(){ return seenPlace; },
        /** @param {(address: number) => boolean} at  whether the interpreters jumped there
         * @param {{ at: number, mask: number } | null} [place]  the marks it reads, where they
         *     lie in the run's memory (`Around.seen`) */
        seenWith(at, place = null){
            seen = at;
            seenPlace = place;
        },
        accepted,
        storeHere,
        storedOwner,
        notSent,
        storeVersionFor,
        storeModule,
        settle,
        waitedFor,
        prefetch,
        askBefore,
        recordBefore,
        recordMissing,
        recordThere,
        missedInStore,
        regionOfRecord,
        lookUpOn,
        lookUpLater,
        flushStore,
        /** The runtime ends, flushed or not: it sends no more blocks. */
        endStore(){
            ended = true;
            stopSending();
        },
    };
}
