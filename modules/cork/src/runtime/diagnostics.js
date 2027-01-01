/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The runtime's diagnostics: the counters every part adds to (`counts`, the
 * exits by kind, what was refused), the journals kept for a hunt (stalls of
 * the engine thread, forced steps, interpreted starts, call sites, the store's
 * keys), and the two reports made of them - `counters`, cheap enough for a
 * slice, and `diagnostics`, the whole snapshot. Apart so the parts that
 * translate hold only the counting, not the reporting; a shipped build reads
 * none of the journals.
 */

import { heldDigests, heldRows } from './held-rows.js';
import { createTransferChecks } from './transfer-checks.js';
import { noEmitters } from './emitters.js';
import { ANY_TOP } from './entries.js';
import { COUNT } from './met-rows.js';
import { EXIT_BACK, EXIT_FIRST, EXIT_HELD, EXIT_LAST, EXIT_TOPS, exitTime } from './queue.js';
import { createRegionPace } from './region-pace.js';
import { createStretches } from './untranslated-stretches.js';
import { PageFlag } from './pages.js';
import { Tables, frameRuns, hashSlotsOf } from './layout.js';
import { blockCounts, mechanismCounts, reachRows, stopRows, topBlocks, transferTargets }
    from './block-profile.js';
import { profileForms } from './profile-forms.js';
import { NanRecord } from './nan-record.js';

/** @typedef {import('../../../core/src/layers/cpu/engine.js').Runtime} Runtime */
/** @typedef {import('../../../core/src/layers/cpu/engine.js').ExitKind} ExitKind */
/** @typedef {import('./state.js').RegionRecord} RegionRecord */

/** A profiling run's hot forms (`hotForms`): the regions emitted again for them at most, the
 * share of the counted executions they stop at, and how long an answer stands. */
const FORMS_REGIONS = 300;
const FORMS_SHARE = 0.95;
const FORMS_EVERY_MS = 30_000;
/** How many addresses forced steps are counted for (`forcedAt`): the first met, which in a
 * loop that forces are the ones that go on forcing. */
const FORCED_KEPT = 256;

/**
 * The JS heap a runtime's state takes, by thing kept: weighed from 100 000
 * of each, collected heaps on V8 14.6 (Node without compressed pointers;
 * Chrome's are smaller), so what `stateBytesOf` answers is an estimate from
 * counts, not a measure. A region's record with its list of entries and its
 * hash; a number in an array; a kept typed array
 * beside its bytes; an entry's function, past its row (`entries.js`); an address
 * queued or met has its row.
 */
const STATE_BYTES = Object.freeze({
    record: 290, number: 14, bytesBeside: 260, entry: 8,
});

/**
 * What a runtime's state holds of the JS heap, estimated by kind from what it counts
 * (`STATE_BYTES`): its regions' records with those of their facts (`factBytes`) that lie in no
 * page of the run's, the code bytes some of them keep (`sources`, counted whole), their
 * summaries, the entries with those of their rows (`entryBytes`) that lie in no page of the
 * run's, likewise those of the candidates and of what was met (`queueBytes`),
 * and the code pages it keeps copies of (counted
 * whole).
 *
 * @param {{ regions: Iterable<RegionRecord>, entries: number, entryBytes: number,
 *     factBytes: number, queueBytes: number,
 *     pageBytes: Map<number, Uint8Array> }} kept
 * @returns {{ regions: number, sources: number, summaries: number, entries: number,
 *     queue: number, codePages: number, total: number }}
 */
export function stateBytesOf(kept){
    const { regions, entries, entryBytes, factBytes, queueBytes, pageBytes } = kept;
    const B = STATE_BYTES;
    let records = factBytes;
    let sources = 0;
    let summaries = 0;
    for (const record of regions)
    {
        records += B.record + record.slots.length * B.number;
        for (const source of record.sources ?? [])
        {
            sources += B.bytesBeside + source.bytes.length;
        }
        summaries += record.summary === undefined ? 0
            : B.bytesBeside + record.summary.byteLength;
    }
    let codePages = 0;
    for (const bytes of pageBytes.values())
    {
        codePages += B.bytesBeside + bytes.length;
    }
    const counted = { regions: records, sources, summaries, entries: entryBytes + entries * B.entry,
        queue: queueBytes, codePages };
    return { ...counted, total: Object.values(counted).reduce((sum, one)=>sum + one, 0) };
}


/**
 * Under `precise`, a NaN hunt's record (`layout.nanFirst`): the first x87 NaN
 * translated code made from numbers, from what, and how many; the first stack
 * fault; the first arithmetic with a NaN result; the first NaN read from memory
 * and the first stored there.
 *
 * @param {DataView} view
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 */
function nanFirst(view, layout){
    const at = layout.nanFirst ?? -1;
    if (at < 0)
    {
        return {};
    }
    const word = (/** @type {number} */ offset)=>view.getUint32(at + offset, true);
    const hex = (/** @type {number} */ offset)=>`0x${word(offset).toString(16)}`;
    /** @param {number} slot */
    const first = slot=>({ eip: hex(slot), count: word(slot + 4),
        order: word(NanRecord.orderOf[slot]) });
    /** @type {Record<string, any>} */
    const out = {};
    if (word(NanRecord.MADE + 4) > 0)
    {
        out.nanFirst = { ...first(NanRecord.MADE), a: view.getFloat64(at + NanRecord.MADE_A, true),
            c: view.getFloat64(at + NanRecord.MADE_C, true) };
    }
    if (word(NanRecord.FAULT + 4) > 0)
    {
        // A register read empty or a push onto a held one: the indefinite, a NaN, follows.
        const r = NanRecord.FAULT_REGION;
        out.stackFaultFirst = { ...first(NanRecord.FAULT), region: hex(r), entryTop: word(r + 4),
            empty: hex(r + 8), top: word(r + 12) };
    }
    if (word(NanRecord.RESULT + 4) > 0)
    {
        // Any arithmetic whose result was a NaN, made or carried from an operand.
        out.nanResultFirst = first(NanRecord.RESULT);
    }
    if (word(NanRecord.LOAD + 4) > 0)
    {
        out.nanLoadFirst = { ...first(NanRecord.LOAD), from: hex(NanRecord.LOAD + 8) };
    }
    if (word(NanRecord.STORE + 4) > 0)
    {
        out.nanStoreFirst = { ...first(NanRecord.STORE), to: hex(NanRecord.STORE + 8) };
    }
    return out;
}

/** The most a turn of the engine's thread is to spend on translation: a fifth of a frame. */
const HELD_MS = 3;

/** The top a region was compiled for and how, for `copiesOf`.
 * @param {import('./state.js').RegionRecord} record */
const formOf = record=>({ top: record.entryTop,
    form: /** @type {const} */ (['wide', 'narrow', 'floats', 'loose', 'wrapped', 'flat', 'checked',
        'copies', 'ownWindows']).filter(name=>record[name]).join('+') });

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 */
export function createDiagnostics(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    /** The code the running regions hold more than once, and why.
     * @param {NonNullable<typeof rt.former>} former @param {number[][]} blocks */
    const copiesNow = (former, blocks)=>former.copiesOf([...rt.regions].map(
        ({ entry, targets, stops, bases })=>former.formAt(entry, { targets, stops, bases })),
    new Map(blocks.map(([start, count])=>[start, count])), [...rt.regions].map(formOf));
    const { codePages, emitLayout, entries, found, layout, memory, pages,
        profiling, read, settings, table, transfersCounted, view
    } = /** @type {import('./state.js').Base} */ (state);
    const transferChecks = import.meta.BOTTLIFY_DIAGNOSTICS !== false && settings.checkTransfers
        && table ? createTransferChecks(state) : undefined;
    /**
     * With `timings`: the instructions interpreted from each address the host
     * began interpreting at (a chunk's first), and the first and last time -
     * which code a frame spent interpreted, and when. Bounded: past the cap a
     * new address is not counted.
     * @type {Map<number, { count: number, first: number, last: number }>}
     */
    const interpretedFrom = new Map();
    /**
     * A diagnostic: each sampled call site's samples over the run, its dues,
     * how its last due ended and the callees it named then -- what tells a
     * site the sampling never reaches from one whose callees did not form in.
     *
     * At its last due, too, how many of the regions spanning it were formed with its
     * callees (`held`, of `spanning`), and how often a region formed again for it did not
     * take them in (`notFormed`) -- the last such region's entry and why (`apart`, the
     * reason forming gave, or `full`).
     *
     * @type {Map<number, { samples: number, dues: number, last: string, top: number[],
     *     share: number, held: number, spanning: number, notFormed: number,
     *     unformedIn: number, apart: string }>}
     */
    const siteLog = new Map();
    /** @param {number} site */
    const logOf = site=>{
        let one = siteLog.get(site);
        if (one === undefined && siteLog.size < 16384)
        {
            one = { samples: 0, dues: 0, last: '', top: [], share: 0, held: 0, spanning: 0,
                notFormed: 0, unformedIn: 0, apart: '' };
            siteLog.set(site, one);
        }
        return one;
    };
    // Indirect call sites tried with predicted callees, kept for the diagnostics.
    const CALL_SITES_CAP = 16384;
    const counts = {
        modules: 0, invalidations: 0, formChanges: 0, volatilePages: 0, dropped: 0, moduleBytes: 0,
        // Stores into code that changed none of the bytes a region on the page was made from.
        storesKept: 0,
        // Indirect call sites whose samples came due (`callTargets`), and why
        // each was left as it was: no callee took a share of its samples, or
        // only ones tried already; its regions formed again as often as they
        // may be; formed again with none of its new callees in; no region
        // holding it to form again. And the calls a region was formed again
        // without sampling (`quiet`).
        predictDue: 0, predictNoShare: 0, predictReformsOut: 0, predictNotFormed: 0,
        predictNoRegion: 0, predictHeld: 0, predictQuiet: 0,
        // Translations this thread did not make for want of a page for their tables.
        noTables: 0,
        queueDrops: 0, queueEvictions: 0, emitFailures: 0,
        // Modules the wasm engine refused, and the regions they were refused for.
        refusedModules: 0, refusedRegions: 0,
        // Regions the worker formed otherwise from bytes nobody wrote, emitted here instead
        // (`publishBatch`): a forming the worker does not repeat, which is a bug to find.
        formedApart: 0, formedOther: 0, absorbed: 0,
        // Regions a translator formed first (`first-asked.js`), and those of them not taken:
        // written since, or their address answered for by another by then.
        firstsApart: 0, firstsGone: 0, reformsApart: 0,
        onceStops: 0,
        unrunStops: 0,
        formedBlocks: 0,
        formedHeld: 0,
        // A changed record by why (`accepted`): formed as it says with other
        // bytes, formed again by it with other bytes, or other modes (x87
        // precision, floats, the stack shape's tests).
        cacheHits: 0, cacheMisses: 0, missNoRecord: 0, formingElsewhere: 0, missNoModule: 0,
        missChanged: 0,
        missBytes: 0, missFormedOther: 0, missModes: 0, missPrecision: 0, missFloats: 0,
        hitsFormedAgain: 0, formedAsRecorded: 0,
        takenUnformed: 0, storedFormed: 0, sharedModules: 0,
        toStoredRegion: 0, precisionSwitches: 0,
        readSwitches: 0,
        readSwitchesBy: { faulted: { switched: 0, returned: 0 },
            holed: { switched: 0, returned: 0 } },
        mapSwitches: 0,
        stackCode: 0,
        // Stacks tested from a stack found past 4 GiB in far chunks (`stackCodeSeen`).
        stackFar: 0,
        stackLeft: 0,
        // Whether a stack lay elsewhere than at its place in the run (`stackAstray`).
        stackAstray: 0,
        // Inner entries that left held at their start, nothing run (`heldOnEntry`).
        heldEntries: 0,
        // Batches the store answered in the call that formed them, and a turn later.
        lookedUpNow: 0, lookedUpLater: 0, lookedUpInPart: 0,
        // Regions taken from the store with no translator free (`takeStored`).
        takenBeside: 0,
        // Asks of a store that answers a turn later for records not yet formed (`askBefore`).
        askedBefore: 0,
        // Calls that formed part of a batch and left the rest to a later one
        // (`holdMs`), that published part of a batch's store hits, and asks
        // the spent credit put off; the hits' modules compiled off this thread.
        formedInPart: 0, publishedInPart: 0, heldBack: 0, compiledAhead: 0, madeApart: 0,
        // Functions this thread compiles should it call them (`compiled-ahead.js`), and those
        // no translator was there to compile; regions that waited for theirs to be compiled.
        firstCalls: { functions: 0, bytes: 0, largest: 0 }, leftToCall: 0, waitedCompiled: 0,
        compiledApart: 0, answeredFirst: 0,
        // Calls that found a batch whole and every translator busy (`holdMs`).
        formedWaiting: 0,
        shapeMisses: 0, shapeChecked: 0, x87RelaxedReads: 0, floatMisses: 0, floatsRounded: 0,
        windowsOwn: 0,
        framesClosed: 0,
        runMisses: 0,
        tabled: 0,
        // Of those, tried flat again (`askFlat`); and the slices that ended in translated code, by
        // how the region there finds memory: a sample of its time.
        flatAgain: 0,
        sliceEnds: { flat: 0, table: 0 },
        // And of those in a region with x87 code, by the precision it is compiled for: single in
        // floats, single rounded from doubles, double and extended, any of them tested for.
        x87Ends: { floats: 0, single: 0, wide: 0, tested: 0 },
        // Stores into pages of code the runtime was told of (`storedInto`).
        codeStores: 0,
        // The milliseconds of translating, by the part of a batch they are:
        // `translateMs` is their sum, so a frame's own figure and the split
        // always agree.
        relinks: 0, relinked: 0, modulesDropped: 0,
        adopted: 0, adoptions: 0, relinkNotQuiet: 0, relinkElsewhere: 0,
        relinkBytes: 0, unrunLetGo: 0, unrunCameBack: 0,
        lightened: { steps: 0, regions: 0, dead: 0 },
        thinned: { steps: 0, modules: 0, bytes: 0, moved: 0, letGo: 0, most: 0 },
        merges: 0, merged: 0, reforms: 0, copied: 0,
        // Whence a relink's or merge's functions came: taken from the store's modules, or why
        // emitted again (`BuiltBatch.how`).
        /** @type {Record<string, number>} */ relinkHow: {},
        // The relinks held back for records on the run's disk: the chunks, their records not
        // there and still out when each went, and how long it was held.
        relinkWaits: { chunks: 0, away: 0, notBack: 0, ms: 0, longestMs: 0 },
        relinkTook: { modules: 0, regions: 0, bytes: 0, idleRegions: 0, idleModules: 0,
            idleBytes: 0 },
        relinkWave: { from: 0, most: 0, after: 0, regions: 0, modules: 0, mixed: 0 },
        // Modules let go past `cacheBytes`, their regions, and the regions of
        // them published again; the crossings counted by modules no longer placed.
        evictions: 0, evictedCold: 0, evictedColdBytes: 0,
        evictedRegions: 0, crossingsGone: 0,
        // Regions that left their module, by why (`made-log.js`'s `Death`).
        /** @type {Record<string, number>} */
        regionsGone: {},
        // Block starts with no entry, the run having no page for it.
        entriesUnkept: 0,
        // The regions taken from the store this run and forgotten at its end, never entered.
        forgotten: 0,
        chargeRefused: 0, overdrawnBytes: 0,
        formingMs: 0, lookupMs: 0, emitMs: 0, encodeMs: 0, storeMs: 0, instantiateMs: 0,
        publishMs: 0,
        // Emitting and encoding the worker did: reported apart from
        // `translateMs`, which is the engine thread's own, so the two threads'
        // costs stay legible.
        workerMs: 0,
        // With `timings`: all the worker was held for (forming a relink and
        // compiling too), how long a batch was out, and how long work stood
        // queued behind the one out -- what a second worker, or a second
        // batch out, would have taken -- and the longest the queue grew.
        workerBusyMs: 0, inFlightMs: 0, behindMs: 0, queueMax: 0,
        // With `timings`: the worker's busy time by part - emitting, encoding,
        // compiling its modules, and hashing and packing them for the store.
        workerEmitMs: 0, workerEncodeMs: 0, compileMs: 0, workerPackMs: 0,
        // With `emitRust`: what each emitter took on the workers, and why the Rust left the rest.
        emitters: noEmitters(),
        // With `checkEmitter`: how many regions both emitters made, and where they differ.
        emitterChecked: /** @type {any} */ (undefined),
        // Work that waited for a translator to be there, none lent or none loaded.
        noTranslator: { ms: 0, longestMs: 0, times: 0 },
    };
    /**
     * The engine thread's long holds, host milliseconds: what a guest thread
     * waiting on a timer (a sound mixer) sat through. The last 64 over 5 ms.
     * @type {{ at: number, ms: number, what: string }[]}
     */
    const stalls = [];
    const stretches = import.meta.BOTTLIFY_DIAGNOSTICS !== false && settings.timings === true
        ? createStretches() : null;
    const regionPace = createRegionPace(undefined, settings.timings === true);
    /** What was timed since the last look, and more from here on. */
    const lookAtPace = ()=>{
        const said = regionPace.report(20, paceOf);
        regionPace.ask();
        return said;
    };
    const madeFrom = rt.nowMs();
    /** @param {import('./state.js').RegionRecord} record */
    // cold: for a report
    const paceOf = record=>({ entry: record.entry, top: record.entryTop,
        // Null once it was let go of.
        madeMs: record.held === undefined ? null : Math.round(record.held.since - madeFrom),
        wasm: record.held === undefined ? null : record.held.bytes });
    /** Of translation alone, and from `HELD_MS` on: by what it was, how often and the longest.
     * @type {Record<string, { times: number, longestMs: number }>} */
    const heldBy = {};
    /** Where an address asked for and not translated stands (`hotWaits`): the first that fits.
     * @param {number} address @param {string} left  why it waits no more (`hotWaits.left`) */
    const standingOf = (address, left)=>{
        const tops = Array.from({ length: 8 }, (_, top)=>top);
        const heat = Math.max(...tops.map(top=>rt.candidates.heatOf(address, top)));
        const barren = rt.barrenAt(address);
        return heat >= 0 ? `queued at heat ${heat}`
            : tops.some(top=>rt.candidates.flying(address, top)) ? 'with a translator'
                : barren !== null ? `barren: ${barren}`
                    : rt.closedIn.has(address) ? 'closed in a loop'
                        : tops.some(top=>rt.entries.entryOf(address, top) >= 0)
                            ? 'has an entry of another\'s'
                            : rt.entries.isBlocked(address) ? 'a region\'s block with no entry'
                                : `not asked for since it was ${left || 'let go'}`;
    };
    /** @param {string} what @param {number} since @param {number} [floorMs] */
    const noteStall = (what, since, floorMs = 5)=>{
        if (import.meta.BOTTLIFY_DIAGNOSTICS === false || settings.timings !== true)
        {
            return;
        }
        const ms = performance.now() - since;
        if (ms < floorMs)
        {
            return;
        }
        if (stalls.length === 64)
        {
            stalls.shift();
        }
        stalls.push({ at: Math.round(since), ms: Math.round(ms), what });
    };
    /** The translator had the engine's thread since then. @param {string} what
     * @param {number} since */
    const noteHeld = (what, since)=>{
        noteStall(what, since);
        const ms = settings.timings === true ? performance.now() - since : 0;
        if (ms >= HELD_MS)
        {
            const of = heldBy[what] ??= { times: 0, longestMs: 0 };
            of.times++;
            of.longestMs = Math.max(of.longestMs, ms);
        }
    };
    /** @type {Record<ExitKind, number>} */
    const exits = { untranslated: 0, budget: 0, trap: 0, halt: 0, fault: 0, stale: 0,
        interpreted: 0, watch: 0 };
    // The untranslated exits by what left: a bare one (nothing at the target
    // in the region), or one a region made to the host on purpose -- a window
    // its accesses would fault on or a store into code (HELD), the x87
    // precision it was not formed for (PRECISION), a stack shape it was not
    // checked for (SHAPE). One count read alone mixes them, and the held ones
    // land on addresses that are translated, which reads as a link not made.
    const untranslatedBy = { bare: 0, held: 0, precision: 0, shape: 0, range: 0, made: 0,
        rare: 0, stackFrame: 0, fixedFrame: 0, far: 0, other: 0 };
    /** @type {Record<string, number>} */
    const refused = {};
    /** @type {Record<string, number>} why an instruction was left out, with its block */
    const refusedWhy = {};
    /** By opcode, translated instructions that read a flag the fast default left undefined.
     * @type {Record<string, number>} */
    const relaxedFlagReads = {};
    // Turns the host retired nothing in and forced one interpreted
    // instruction through, so a slice always moves (the progress guarantee).
    let forcedSteps = 0;
    /** Forced steps by address, for the first `FORCED_KEPT` addresses met.
     * @type {Map<number, { count: number, top: number, why: string, registers: string }>} */
    const forcedAt = new Map();
    /** Of all instructions retired here, the part translated code did; 0 before any. */
    const translatedShare = ()=>{
        const all = rt.allRetired();
        return all > 0 ? rt.corkRetired / all : 0;
    };

    /** The targets of untranslated exits, those left for most first. @param {number} most */
    const hottestExits = most=>{
        /** @type {{ address: number, at: number, count: number }[]} */
        const targets = [];
        const { exitTargets } = rt;
        exitTargets.each((address, _top, at)=>
            targets.push({ address, at, count: exitTargets.get(at, COUNT) }));
        return targets.sort((a, b)=>b.count - a.count || a.address - b.address)
            .slice(0, most).map(
                ({ address, at, count })=>{
                    const held = exitTargets.get(at, EXIT_HELD);
                    return { address, count, held, first: exitTime(exitTargets.get(at, EXIT_FIRST)),
                        last: exitTime(exitTargets.get(at, EXIT_LAST)),
                        way: rt.exitWays.get(address),
                        reason: held === count ? 'held' : missReason(address) };
                });
    };

    /**
     * Why the translator has no entry at an untranslated exit's target, the
     * histogram's second column: the page is volatile (or beyond RAM), the
     * address formed nothing (`barren`), it is queued and not yet formed, an
     * entry stands at another x87 top, or the decoder refuses its first
     * instruction (`cpuid`, `rdtsc`, `int n`, the `fs:`-forms -- plan 4.2's
     * list). Anything else is not known.
     *
     * @param {number} address
     * @returns {string}
     */
    const missReason = address=>{
        if (codePages.get(address >>> 12) & PageFlag.VOLATILE)
        {
            return 'volatile';
        }
        if (!rt.translatable(address))
        {
            return 'inaccessible';
        }
        const barren = rt.barrenAt(address);
        if (barren !== null)
        {
            return `barren (${barren})`;
        }
        for (let top = 0; top < 8; top++)
        {
            if (rt.candidates.heatOf(address, top) >= 0)
            {
                return 'queued';
            }
        }
        for (let top = 0; top < 8; top++)
        {
            if (entries.entryOf(address, top) >= 0)
            {
                // Every top it was left at has its region now: those exits
                // were the wait for the translation, not a gap still open.
                const tops = rt.exitTargets.countOf(address, 0, EXIT_TOPS);
                for (let t = 0; t < 8; t++)
                {
                    if ((tops >>> t & 1) !== 0 && entries.entryOf(address, t) < 0)
                    {
                        return 'other-top';
                    }
                }
                // Still left for with its region there: no wait for one.
                return (rt.exitTargets.countOf(address, 0, EXIT_TOPS) & EXIT_BACK) !== 0
                    ? 'translated, entered by the host: a thread come back, no caller waiting'
                    : 'translated since';
            }
        }
        if (typeof read === 'function' && rt.former !== null
            && 'refused' in rt.former.decode(byte=>read(byte), address))
        {
            return 'refused';
        }
        // Closed in a region's loop: it is that region's to give an entry by
        // forming again with copies, and no candidate of its own until then.
        if (rt.closedIn.has(address))
        {
            return rt.closedIn.of(address).every(record=>record.copies === true)
                ? 'closed, copied' : 'closed';
        }
        return 'unknown';
    };

    /** With `translateFirst`, the instructions left to the interpreter, by why.
     * @type {Record<string, number>} */
    const interpretedFirst = {};
    /** @param {number} address @param {number} count
     * @param {string} [why]  where a region stands there and left */
    const refusedFirst = (address, count, why = missReason(address))=>{
        interpretedFirst[why] = (interpretedFirst[why] ?? 0) + count;
    };

    /** The last `hotForms` answer and when it was taken. @type {{ at: number, forms: any } | null} */
    let formsTaken = null;

    /**
     * The hot code's forms in a profiling run (`profileForms`): the regions its
     * counted blocks lie in, the most executed first, until they hold
     * `FORMS_SHARE` of the counted executions or `FORMS_REGIONS` of them --
     * formed again as their records were and emitted with the run's options
     * but no counts, in this thread. Emitting hundreds of regions is no cost
     * to take on every look at the diagnostics, so the answer stands for
     * `FORMS_EVERY_MS`.
     *
     * Null where this thread has no emitter: not measured.
     *
     * @param {[number, number, number, number][]} blocks  `blockCounts`
     */
    const hotForms = blocks=>{
        const { emitter, former } = rt;
        if (emitter === null || former === null)
        {
            return null;
        }
        const now = performance.now();
        if (formsTaken !== null && now - formsTaken.at < FORMS_EVERY_MS)
        {
            return formsTaken.forms;
        }
        /** @type {Map<number, number>} */
        const executions = new Map();
        /** @type {Map<number, number>} */
        const byEntry = new Map();
        let total = 0;
        for (const [address, count, , entry] of blocks)
        {
            executions.set(address, count);
            total += count;
            if (entry >= 0)
            {
                byEntry.set(entry, (byEntry.get(entry) ?? 0) + count);
            }
        }
        /** @type {Map<number, RegionRecord>} */
        const hottestAt = new Map();
        for (const record of rt.regions)
        {
            if (!hottestAt.has(record.entry))
            {
                hottestAt.set(record.entry, record);
            }
        }
        /** @type {{ region: import('../region.js').Region, entryTop: number, checked: boolean,
         *     copies: boolean }[]} */
        const jobs = [];
        let held = 0;
        for (const [entry, count] of [...byEntry].sort((a, b)=>b[1] - a[1]))
        {
            const record = hottestAt.get(entry);
            if (record === undefined)
            {
                continue;
            }
            if (jobs.length >= FORMS_REGIONS || held >= total * FORMS_SHARE)
            {
                break;
            }
            held += count;
            jobs.push({ region: former.formedNow(record, true),
                entryTop: record.entryTop, checked: record.checked === true,
                copies: record.copies === true, ...rt.precisionJob(record) });
        }
        const forms = { ...profileForms(jobs.map(job=>job.region), executions,
            note=>emitter.emitBatch(jobs, emitLayout, found, { ...rt.emitOptions(),
                blockProfile: false, countTransfers: false, timings: false, expansion: note })),
        held: total > 0 ? held / total : 0 };
        // Asked before anything ran, the answer costs nothing and is not one to keep.
        formsTaken = total > 0 ? { at: now, forms } : null;
        return forms;
    };

    /** @type {{ put: string[], missed: string[], hit: string[] }} */
    const storeTrace = { put: [], missed: [], hit: [] };
    // The other parts name the list rather than hold it: a property they read keeps
    // its name in a production bundle, which drops the instrument only from here.
    /** @param {'put' | 'missed' | 'hit'} list
     * @param {{ region: { entry: number, hash: string, blocks?: { start: number, end: number }[] },
     *     entryTop: number }} one */
    const trace = (list, one)=>{
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && settings.traceStore)
        {
            const spans = one.region.blocks
                ?.map(block=>`${block.start.toString(16)}-${block.end.toString(16)}`);
            storeTrace[list].push(
                `${one.region.entry.toString(16)}:${one.region.hash}:${one.entryTop}`
                + (spans ? `:${spans.join(',')}` : ''));
        }
    };

    /** Instructions interpreted from `at` on (`interpretedFrom`), with `timings`.
     * @param {number} at @param {number} instructions */
    const interpretedAt = (at, instructions)=>{
        rt.madeLog?.interpreted(at, instructions);
        if (settings.timings !== true || instructions === 0)
        {
            return;
        }
        const now = Math.round(performance.now() - rt.bornAt);
        const one = interpretedFrom.get(at);
        if (one !== undefined)
        {
            one.count += instructions;
            one.last = now;
        }
        else if (interpretedFrom.size < rt.exitTargets.rows)
        {
            interpretedFrom.set(at, { count: instructions, first: now, last: now });
        }
    };
    /**
     * What is kept of the first forced step at an address: the registers before it, the flags of
     * the page each points at, which tell with the instruction what window a region found closed
     * (a `held` leave), and the region the entry is a block of with the modes it was made in.
     *
     * @param {number} at @param {number} top @param {string} why
     * @param {(() => number[]) | undefined} registers @param {number | undefined} vector
     */
    const firstForced = (at, top, why, registers, vector)=>{
        const owner = rt.recordOf.get(entries.entryOf(at, top & 7));
        const met = (registers?.() ?? []).map(value=>`${(value >>> 0).toString(16)}`
            + `/${(pages.get(value >>> 12) ?? 0).toString(16)}`).join(' ');
        return { count: 1, top,
            why: vector === undefined ? why : `region ran nothing (${why} ${vector})`,
            registers: met + (owner === undefined ? '' : ` in 0x${owner.entry.toString(16)}`
                + `@${owner.entryTop}${owner.loose ? ' loose' : ''}`
                + `${owner.wrapped ? ' wrapped' : ''}${owner.flat ? ' flat' : ''}`
                + `${owner.checked ? ' checked' : ''}`
                + ` ${rt.facts.blocks(owner.facts)} blocks`) };
    };
    /** One turn the host forced an interpreted instruction through, for
     * the progress guarantee's diagnostics: where, at what x87 top, and why,
     * kept for the busiest addresses (`forcedAt`). It comes hundreds of times a second in a
     * game's play, so its text is written for an address's first alone: `why` is a region's kind
     * of exit where it has a `vector`, else the reason itself.
     * @param {number} [at] @param {number} [top] @param {string} [why]
     * @param {() => number[]} [registers] @param {number} [vector] */
    const forcedStep = (at, top = -1, why = '', registers, vector)=>{
        forcedSteps++;
        if (at === undefined)
        {
            return;
        }
        const met = forcedAt.get(at);
        if (met !== undefined)
        {
            met.count++;
        }
        else if (forcedAt.size < FORCED_KEPT)
        {
            forcedAt.set(at, firstForced(at, top, why, registers, vector));
        }
    };
    /** The milliseconds of every part of translating, together, as last summed. */
    const translatedMs = new Float64Array(1);
    const sumTranslated = ()=>{
        translatedMs[0] = counts.formingMs + counts.lookupMs + counts.emitMs + counts.encodeMs
            + counts.storeMs + counts.instantiateMs + counts.publishMs;
    };
    // The numbers a slice's counters want, and nothing that costs more
    // than reading them: the frame counters ask every slice, and the
    // whole snapshot below sorts the exit targets and names each one's
    // reason across the candidate queue -- a third of a loading phase's
    // engine time when it was asked that often.
    // One record, each figure worked out as it is read: the loop asks for the modules
    // twice a turn, and the milliseconds and shares nobody read there were numbers boxed.
    /** @type {ReturnType<Runtime['counters']>} */
    const sliceCounters = {
        get regions(){ return rt.regions.size; },
        get modules(){ return counts.modules; },
        get invalidations(){ return counts.invalidations; },
        get translatedShare(){ return translatedShare(); },
        get retired(){ return rt.corkRetired; },
        // Whether the milliseconds below were measured (`timings`): 0 otherwise.
        get timed(){
            return import.meta.BOTTLIFY_DIAGNOSTICS !== false && settings.timings === true;
        },
        get translateMs(){
            sumTranslated();
            return translatedMs[0];
        },
        // The same in whole microseconds, wrapping: an executor asks at each slice, and a fraction
        // answered was an object each time.
        get translateUs(){
            sumTranslated();
            return translatedMs[0] * 1000 | 0;
        },
        get exits(){
            rt.foldExits();
            return exits;
        },
        ...transferChecks ? { transferChecks: transferChecks.counts } : {} };
    /** @type {Runtime['counters']} */
    const counters = ()=>sliceCounters;
    /**
     * What the runtime counts, as it stands: no region, module or entry is looked at, so a reader
     * may ask while the program plays (`diagnostics` has the rest).
     */
    const figures = ()=>{
        rt.foldExits();
        return {
            regions: rt.regions.size,
            // Addresses that wait for a translation.
            waiting: rt.candidates.queued,
            crtFormed: { ...rt.crtFormed },
            // Counted only by a run that asked (`countTransfers`); absent otherwise,
            // where a 0 would read as none made.
            ...(transfersCounted
                ? { transfers: view().getUint32(layout.tables + Tables.TRANSFERS, true) }
                : {}),
            relinks: counts.relinks,
            relinked: counts.relinked,
            // Of `relinked`, the regions moved to a module another runtime relinked
            // (`relinkedElsewhere`).
            adopted: counts.adopted,
            // The stored modules no record named any more, let go of.
            modulesDropped: counts.modulesDropped,
            // Takings up of another's relink between relinks of its own, and the looks at a
            // relink due by its count that waited: for a stretch of no new code
            // (`relinkQuiet`), or for another executor's relink (`claimRelink`).
            adoptions: counts.adoptions,
            relinkNotQuiet: counts.relinkNotQuiet,
            relinkElsewhere: counts.relinkElsewhere,
            // Of `moduleBytes`, the modules relinks and merges built again.
            relinkBytes: counts.relinkBytes,
            relinkHow: { ...counts.relinkHow },
            relinkWaits: { ...counts.relinkWaits },
            // The old modules every relink took regions of, those regions and their wasm bytes;
            // and what a move gains no speed for: regions not entered lately, and the modules
            // with none that was.
            relinkTook: { ...counts.relinkTook },
            // The relink whose modules grew the most over what was held as it began: the bytes
            // held then, at the most with old and new side by side, and once it was over; and
            // the old modules its regions left, those with hot and cold both among them.
            relinkWave: counts.relinks > 0 ? { ...counts.relinkWave } : null,
            // Where batches' bytes were made (`batch-rooms.js`).
            batchRooms: rt.batchRooms.figures(),
            // Regions no entry ever reached, let go as a relink began.
            unrunLetGo: counts.unrunLetGo,
            // Of those, how many the program came to after, each counted once.
            unrunCameBack: counts.unrunCameBack,
            // Gathered modules built again without their dead functions (`lightenStep`).
            lightened: { ...counts.lightened },
            // Those of which little ran: how many and their bytes, their regions gathered anew and
            // those let go, and the most held besides while a new one came (`thinStep`).
            thinned: counts.thinned,
            merges: counts.merges,
            // The regions those merges built again, of `relinked`.
            merged: counts.merged,
            reforms: counts.reforms,
            copied: counts.copied,
            // The wasm bytes of the modules some running region's function is
            // in, and how many: what the translated code holds now, against
            // `moduleBytes`, all made in the run. Modules let go (`evictions`):
            // past `cacheBytes` those gone longest without running, and those
            // not entered for `coldMs`; their regions are brought back from the
            // store when asked for again.
            // A module several executors run whole is one compiled code, counted by the one that
            // pays for it, so a sum over executors has it once: `heldElsewhereBytes` are those
            // it runs too and another counts.
            heldBytes: rt.heldBytes,
            heldElsewhereBytes: rt.elsewhereBytes,
            // Of `heldBytes`, the modules read from the store (another executor's, an earlier
            // run's, or its own let go); the rest it made and holds itself.
            adoptedBytes: rt.takenBytes,
            heldModules: rt.heldModules.size,
            cacheBytes: settings.cacheBytes,
            evictions: counts.evictions,
            // Of them, those not entered for `coldMs` (0: none let go so), with their
            // wasm bytes.
            coldMs: settings.coldMs,
            evictedCold: counts.evictedCold,
            evictedColdBytes: counts.evictedColdBytes,
            evictedRegions: counts.evictedRegions,
            // Where the host bounds the modules (`charge`): the times it had no
            // room for one, and the bytes taken past it where nothing was left
            // to let go (`overdraw`).
            chargeRefused: counts.chargeRefused,
            overdrawnBytes: counts.overdrawnBytes,
            broughtBack: rt.goneRegions.report().regions,
            // Those by the seconds they were gone, up to each, and by the time it was.
            returns: rt.goneRegions.report(),
            // The id of the layout translations are made for: the process's shared one
            // on every executor of a process of several.
            emitLayout: emitLayout.id,
            // The function table's length: what the regions' indices span.
            tableSize: table ? table.length : 0,
            entries: table ? entries.hashed() : entries.count(),
            // Every entry, hashed or not: past the hash's room the rest are
            // reached from translated code only through the host.
            entriesAll: entries.count(),
            entriesKept: entries.kept,
            knownCode: rt.knownCode.figures(),
            metCode: rt.metCode?.report() ?? null,
            // What the hash has room for, three quarters of it live at the most.
            hashSlots: table ? hashSlotsOf(layout) : 0,
            translateMs: counts.formingMs + counts.lookupMs + counts.emitMs
                + counts.encodeMs + counts.storeMs + counts.instantiateMs + counts.publishMs,
            formingMs: counts.formingMs,
            lookupMs: counts.lookupMs,
            emitMs: counts.emitMs,
            encodeMs: counts.encodeMs,
            storeMs: counts.storeMs,
            forgotten: counts.forgotten,
            instantiateMs: counts.instantiateMs,
            publishMs: counts.publishMs,
            workerMs: counts.workerMs,
            workerBusyMs: counts.workerBusyMs,
            workerEmitMs: counts.workerEmitMs,
            workerEncodeMs: counts.workerEncodeMs,
            // From a translator's answer until the engine had its module, waits and all.
            compileMs: counts.compileMs,
            workerPackMs: counts.workerPackMs,
            // Said as zeroes too: none taken yet is not the same as not asked for.
            emitterChecked: counts.emitterChecked,
            ...settings.emitRust === false ? {} : { emitters: counts.emitters,
                // By worker, the bytes of the program's memory its emitter lies in.
                rustRooms: rt.translators.map(({ rust })=>rust?.bytes ?? 0) },
            noTranslator: rt.translatorWaits(),
            inFlightMs: counts.inFlightMs,
            behindMs: counts.behindMs,
            queueMax: counts.queueMax,
            // Every module's bytes made in the run, relinks included -- not
            // what is held; `batchModulesHeld` is the stored batches' instances
            // still reachable.
            moduleBytes: counts.moduleBytes,
            modules: counts.modules,
            translatedShare: translatedShare(),
            ...settings.translateFirst ? { interpretedFirst: { ...interpretedFirst } } : {},
            retired: rt.corkRetired,
            // All there were here, the interpreter's too.
            allRetired: rt.allRetired(),
            cacheHits: counts.cacheHits,
            cacheMisses: counts.cacheMisses,
            missNoRecord: counts.missNoRecord,
            // Candidates with no record left to another executor forming them (`markForming`).
            formingElsewhere: counts.formingElsewhere,
            missChanged: counts.missChanged,
            missBytes: counts.missBytes,
            missFormedOther: counts.missFormedOther,
            missModes: counts.missModes,
            missPrecision: counts.missPrecision,
            missFloats: counts.missFloats,
            hitsFormedAgain: counts.hitsFormedAgain,
            formedAsRecorded: counts.formedAsRecorded,
            takenUnformed: counts.takenUnformed,
            storedFormed: counts.storedFormed,
            toStoredRegion: counts.toStoredRegion,
            missNoModule: counts.missNoModule,
            // The stored batches this one cut regions out of rather than take whole.
            cutBatches: rt.cutBatches(),
            // Store hits whose batch module a runtime sharing the store had
            // compiled already, and what the shared modules hold.
            sharedModules: counts.sharedModules,
            lookedUpNow: counts.lookedUpNow,
            takenBeside: counts.takenBeside,
            lookedUpLater: counts.lookedUpLater,
            lookedUpInPart: counts.lookedUpInPart,
            askedBefore: counts.askedBefore,
            formedInPart: counts.formedInPart,
            // Forming or a lookup cut short for another executor's ask (`awaited`).
            answeredFirst: counts.answeredFirst,
            publishedInPart: counts.publishedInPart,
            heldBack: counts.heldBack,
            // Regions' functions a translator compiled before the program came to them.
            compiledAhead: counts.compiledAhead,
            aheadWorkers: rt.aheadWorkers(),
            firstCalls: { ...counts.firstCalls, left: counts.leftToCall },
            waitedCompiled: counts.waitedCompiled,
            // Stored modules a translator read, cut and compiled (`makeStored`).
            madeApart: counts.madeApart,
            compiledApart: counts.compiledApart,
            formedWaiting: counts.formedWaiting,
            // Times an x87 entry moved to the other precision control or to a
            // test at every rounding instruction (`precisionAt`).
            precisionSwitches: counts.precisionSwitches,
            // Reads tested since the program's first fault on a page it
            // cannot reach (1), or not (0).
            readSwitches: counts.readSwitches,
            // Of them, for a page the program cannot reach (`readsFaulted`) and for one of the
            // space's run gone away (`runHoled`), and how often it went back (`runWhole`).
            readSwitchesBy: counts.readSwitchesBy,
            // Switches from flat addressing to the frame table (`framesWritten`), and whether
            // regions read it now.
            mapSwitches: counts.mapSwitches,
            framesMapped: rt.mapped,
            // The first frame flat addressing did not find, and the instructions retired then.
            framesMappedAt: rt.mappedAt,
            // Whether stores through esp go untested (`looseStacks`), and how
            // often code on a stack switched that off (once at most).
            looseStacks: rt.loose,
            // What switched it off, in words.
            stacksTestedFor: rt.stacksTestedFor,
            stackCode: counts.stackCode,
            stackFar: counts.stackFar,
            stackLeft: counts.stackLeft,
            stackAstrayFor: rt.stackAstrayFor,
            heldEntries: counts.heldEntries,
            // The x87 entries by the precision control they are compiled for.
            precision: rt.precisionCounts(),
            // Entries that found the x87 stack in another shape than their
            // block's, and the regions translated checked for it.
            shapeMisses: counts.shapeMisses,
            shapeChecked: counts.shapeChecked,
            // Single-precision operations on floats that left for the host because
            // the float result was not the processor's, and the regions that kept
            // leaving and went back to rounding from doubles (`floatSingles`).
            floatMisses: counts.floatMisses,
            floatsRounded: counts.floatsRounded,
            // Regions translated again with each access a window of its own after
            // they kept leaving held (`heldMissed`).
            windowsOwn: counts.windowsOwn,
            // And those formed again asking which pages of a frame are closed.
            framesClosed: counts.framesClosed,
            // Accesses flat regions left that lie out of the space's run, and the regions made
            // again reading the frame table for them (`runMissed`).
            runMisses: counts.runMisses,
            tabled: counts.tabled,
            flatAgain: counts.flatAgain,
            /** Turns the interpreter's module made (`wasmRuntime`). */
            turnsInWasm: rt.turnsMade(),
            sliceEnds: counts.sliceEnds,
            x87Ends: counts.x87Ends,
            // Translated x87 status-word reads that may see what `precise`
            // alone keeps: where a strange result is worth a run with it.
            x87RelaxedReads: counts.x87RelaxedReads,
            ...nanFirst(view(), layout),
            stalls: [...stalls],
            ...stretches === null ? {} : { stretches: stretches.report() },
            ...settings.timings === true
                ? { heldOver: HELD_MS, held: Object.fromEntries(
                    Object.entries(heldBy).map(([what, one])=>[what, { ...one }])) } : {},
            invalidations: counts.invalidations,
            // Regions let go of as code is made otherwise from then on (`variants.js`).
            formChanges: counts.formChanges,
            dropped: counts.dropped,
            queued: rt.candidates.queued,
            barren: rt.candidates.barren,
            // The entries' rows, in the run's spare pages and in arrays of their own.
            entryBytes: entries.bytes(),
            // What the regions were formed of (`region-facts.js`), the same way.
            factBytes: rt.facts.bytes(),
            noTables: counts.noTables,
            queueDrops: counts.queueDrops,
            emitFailures: counts.emitFailures,
            refusedModules: counts.refusedModules,
            refusedRegions: counts.refusedRegions,
            formedApart: counts.formedApart,
            formedOther: counts.formedOther,
            // Regions that gave way to a larger one with all of their entries.
            absorbed: counts.absorbed,
            firstsApart: counts.firstsApart,
            firstsGone: counts.firstsGone,
            // Of the regions formed again for their calls, by a translator.
            reformsApart: counts.reformsApart,
            // Code new regions did not take in because another region held it
            // (`translated-once.js`), and how much of the live regions' code is held twice.
            onceStops: counts.onceStops,
            // Code new regions did not take in because it never ran (`first-form.js`).
            unrunStops: counts.unrunStops,
            formedHeld: { blocks: counts.formedBlocks, held: counts.formedHeld },
            queueEvictions: counts.queueEvictions,
            // Times a page was left to the other executor, and the pages left now.
            volatilePages: counts.volatilePages,
            volatileNow: rt.volatileUntil.size,
            storesKept: counts.storesKept,
            // Pages whose bytes are kept to judge a store into none of their
            // regions by: pages code was on when the store came.
            codePageCopies: rt.pageBytes.size,
            exits: { ...exits },
            untranslatedBy: { ...untranslatedBy },
            refused: { ...refused },
            refusedWhy: { ...refusedWhy },
            // Where a program reads what `precise: false` leaves: a title that
            // misbehaves only without `precise` is looked for here first.
            relaxedFlagReads: { ...relaxedFlagReads },
            forcedSteps,
            worker: /** @type {'ready' | 'loading' | 'none'} */ (rt.translatorReady() ? 'ready'
                : rt.translatorLoading() ? 'loading' : 'none'),
            translators: rt.translators.length,
            translatorsReady: rt.translators.filter(one=>one.ready).length,
            batchesOut: rt.translators.filter(one=>one.pending !== null).length,
            // Batches back and not yet published, regions whose large function is compiled now.
            publishing: rt.compiling.size + rt.toPublish.length + rt.uncompiled.size,
            prediction: { due: counts.predictDue, noShare: counts.predictNoShare,
                reformsOut: counts.predictReformsOut, notFormed: counts.predictNotFormed,
                noRegion: counts.predictNoRegion, held: counts.predictHeld,
                quiet: counts.predictQuiet, reforms: counts.reforms },
        };
    };
    /**
     * The whole snapshot, for a report: with what is found by walking the regions, the modules,
     * the store and the frame table, which takes the longer the more of them there are.
     *
     * @param {import('@bottlify/cellar').Frames['kindOf']} [kindOf]
     */
    const diagnostics = kindOf=>{
        const counted = figures();
        // None once the runtime ended, its regions' facts gone.
        const spanned = rt.facts.ended() ? null : [...rt.regions].map(({ entry, facts })=>
            ({ entry, spans: rt.facts.spans(facts) }));
        const profiled = import.meta.BOTTLIFY_DIAGNOSTICS !== false && profiling ? spanned : null;
        const blocks = profiled && blockCounts(view(), layout, profiled);
        return {
            ...counted,
            // Where the program is and how fast, by region, since the whole look before this one,
            // and when each one's module came to be held; and what modules came and went.
            regionPace: lookAtPace(),
            moduleFlow: rt.moduleFlow(),
            regionsGone: { ...counts.regionsGone },
            entriesUnkept: counts.entriesUnkept,
            ...(import.meta.BOTTLIFY_DIAGNOSTICS !== false && blocks && profiled
                ? { blockCounts: blocks, topBlocks: topBlocks(blocks, profiled),
                    // Each region's guest bytes, blocks and whether it was batched as a
                    // callee, so the counts above say how much of the translated code ran
                    // how often and why it was made (what a store keeps for what use).
                    regionBytes: profiled.map(({ entry, spans })=>[entry,
                        spans.reduce((sum, [start, end])=>sum + end - start, 0), spans,
                        rt.calleesBatched.has(entry)]),
                    mechanisms: mechanismCounts(view(), layout), forms: hotForms(blocks),
                    transferTargets: transferTargets(view(), layout),
                    ...rt.seen === null ? {} : { formedReach: reachRows(rt.formedReach,
                        new Map(blocks.map(([address, count])=>[address, count])), rt.seen),
                    formedPast: rt.formedPast,
                    stopRows: stopRows(rt.former?.unrunHulls ?? [],
                        new Map(blocks.map(([address, count])=>[address, count]))) } }
                : {}),
            // Transfers that left a placed module through the table, as it
            // counts them (running modules only).
            crossings: [...rt.placedLive].reduce((sum, placed)=>sum + placed.crossings.value, 0),
            // And all of them since the start, those of modules gone included.
            crossingsAll: counts.crossingsGone
                + [...rt.placedLive].reduce((sum, placed)=>sum + placed.crossings.value, 0),
            // The instances and compiled modules made and collected (`moduleLives`): alive
            // past `heldModules` are modules something keeps after their regions went.
            moduleLives: rt.moduleLives() ?? 'not measured: no FinalizationRegistry',
            heldKinds: heldKinds(rt.heldModules.values()),
            // What reads the regions' facts has none to read once the runtime ended.
            ...spanned && (settings.heldDigests || settings.regionRows) ? {
                heldDigests: heldDigests(rt.heldModules.values(), rt.keyOfInstance,
                    record=>rt.facts.spans(record.facts)) } : {},
            ...spanned ? { ...heldWeight(rt.heldModules.values(),
                record=>rt.facts.spans(record.facts)),
            entered: rt.entered.report(rt.madeLog?.causeOf) } : {},
            batchModulesHeld: rt.batchInstances.live(),
            sharedHeld: rt.sharedModules?.stats() ?? null,
            // Regions taken as a runtime sharing the store formed them, and
            // what the shared regions hold.
            // What the store holds and what its opening kept, where it says.
            store: settings.store?.stats?.() ?? null,
            // How long hot code waited for its translation, by the milliseconds.
            ...settings.timings === true ? { hotWaits: rt.hotWaits.figures(standingOf) } : {},
            // How the table lays the guest out: runs of frames with one delta (`frameRuns`).
            frameRuns: frameRuns(memory, layout, kindOf),
            ...transferChecks ? { transferChecks: transferChecks.report() } : {},
            // With `checkStale`, the regions still published whose bytes no
            // longer form as they did: translated code a write did not drop.
            ...(settings.checkStale ? { staleRegions: [...rt.regions]
                .filter(record=>rt.former !== null
                    && rt.former.formedNow(record).hash !== record.hash)
                .map(record=>`0x${record.entry.toString(16)}`) } : {}),
            ...(import.meta.BOTTLIFY_DIAGNOSTICS !== false && settings.traceStore
                ? { storeTrace } : {}),
            // The stores into code that went between the process's executors (`shared-code.js`).
            ...rt.codeShared === null ? {} : { codeMarks: { ...rt.codeShared.counts(),
                granules: rt.codeGranules(), drops: rt.codeDrops() } },
            // The JS heap this state takes, estimated by kind from its counts.
            stateBytes: stateBytesOf({ regions: rt.regions, entries: entries.count(),
                entryBytes: entries.bytes().own, factBytes: rt.facts.bytes().own,
                queueBytes: [rt.candidates.words, rt.met.table, rt.exitTargets.table]
                    .reduce((sum, words)=>sum + words.bytes().own, 0),
                pageBytes: rt.pageBytes }),
            ...spanned ? { overlap: overlapOf(spanned) } : {},
            ...spanned && table ? { entryLooks: entries.looks() } : {},
            ...rt.madeLog ? { madeLog: rt.madeLog.report() } : {},
            ...spanned && settings.regionRows ? { regionRows: heldRows(rt.regions,
                ({ facts })=>rt.facts.spans(facts), rt.keyOfInstance, {
                    fnOf: ({ slots })=>(slots.length > 0 ? entries.fnOf(slots[0]) : undefined),
                    ageOf: ({ entry })=>rt.entered.ageOf(entry) }) } : {},
            ...spanned && settings.copyCauses && rt.former !== null
                ? { copies: copiesNow(rt.former, blocks || []) } : {},
            // Pages of stubs: regions from elsewhere stop at them (`STUB_WRITES`).
            stubPages: [...rt.dropped.values()].filter(one=>one.costs >= rt.STUB_WRITES).length,
            // The top untranslated-exit targets over the whole run (or the
            // block profile's window), and why each has no entry: what a
            // loading phase leaves behind. One only ever left on purpose
            // (HELD) is `held` -- its address is translated and no link is
            // missing; the reason of the rest is read now, not at the exit.
            exitsByTarget: hottestExits(32),
            // The entries that met another x87 stack than theirs, busiest first:
            // `unowned` ones are counted against no region and stay interpreted.
            shapeMissesByTarget: [...rt.shapeTargets].sort((a, b)=>b[1].count - a[1].count)
                .slice(0, 32).map(([address, one])=>({ address, ...one })),
            // Where the interpreted instructions went, busiest first.
            // and why no translation took each start over: the tops it has
            // entries at (a bit each), a formed region not yet published that
            // will cover it (`coveredOut`, the regions holding it), a loop it
            // is closed in, and the miss's reason.
            interpretedFrom: [...interpretedFrom].sort((a, b)=>b[1].count - a[1].count)
                .slice(0, 24).map(([address, one])=>{
                    let tops = 0;
                    for (let top = 0; top < 8; top++)
                    {
                        tops |= entries.entryOf(address, top) >= 0 ? 1 << top : 0;
                    }
                    let pending = rt.candidates.coversOf(address, ANY_TOP);
                    for (let top = 0; top < 8; top++)
                    {
                        pending += rt.candidates.coversOf(address, top);
                    }
                    return { address, ...one, tops, coveredOut: pending,
                        closed: rt.closedIn.has(address), why: missReason(address) };
                }),
            // The addresses most forced, busiest first, as "0x401000 x5000 top 3 why".
            forcedAt: [...forcedAt].sort((a, b)=>b[1].count - a[1].count).slice(0, 10)
                .map(([at, one])=>`0x${at.toString(16)} x${one.count}`
                    + ` top ${one.top} ${one.why}`
                    + (one.registers ? ` [${one.registers}]` : '')),
            prediction: { due: counts.predictDue, noShare: counts.predictNoShare,
                reformsOut: counts.predictReformsOut, notFormed: counts.predictNotFormed,
                noRegion: counts.predictNoRegion, held: counts.predictHeld,
                quiet: counts.predictQuiet,
                // The most callees one call has formed in, among the regions published.
                callees: Math.max(0, ...[...rt.regions].flatMap(record=>
                    (record.targets ?? []).map(([site, callees])=>callees.filter(callee=>
                        record.unformed?.get(site)?.includes(callee) !== true).length))),
                // Each call with callees formed in, by region: the callees in the
                // order the call compares its target with them.
                formed: [...rt.regions].flatMap(record=>(record.targets ?? [])
                    .filter(([, callees])=>callees.length > 0)
                    .map(([site, callees])=>({ entry: record.entry, site, callees: callees
                        .filter(callee=>record.unformed?.get(site)?.includes(callee) !== true) })))
                    .sort((a, b)=>a.site - b.site || a.entry - b.entry).slice(0, 4096),
                sites: [...siteLog].sort((a, b)=>b[1].samples - a[1].samples).slice(0, 4096)
                    .map(([site, one])=>({ site, ...one })),
                reforms: counts.reforms },
        };
    };
    return {
        transferChecks,
        logOf,
        CALL_SITES_CAP,
        counts,
        noteStall,
        stretches, regionPace, paceOf,
        noteHeld,
        exits,
        untranslatedBy,
        refused,
        refusedWhy,
        relaxedFlagReads,
        trace,
        interpretedAt,
        forcedStep,
        refusedFirst,
        counters,
        figures,
        diagnostics,
    };
}

/**
 * The held modules by what made them, with the regions running in each kind: a batch's
 * (this runtime's or the store's, before any relink), a relink of this runtime's, or a
 * relink of another executor's taken from the store (`adopted`). Many batch modules of
 * few regions each are code no relink gathered.
 *
 * @param {Iterable<import('./state.js').Held>} held
 */
export function heldKinds(held){
    const kinds = { batch: { modules: 0, regions: 0 }, relinked: { modules: 0, regions: 0 },
        adopted: { modules: 0, regions: 0 } };
    for (const { records, taken } of held)
    {
        const [first] = records;
        const kind = first?.linked !== true ? kinds.batch : taken ? kinds.adopted : kinds.relinked;
        kind.modules++;
        kind.regions += records.size;
    }
    return kinds;
}

/**
 * What the held modules' wasm stands for: the guest code of their running regions
 * (`heldGuestBytes`, a region's blocks once each); the bytes of functions no region runs
 * any more - a region dropped or formed again stays in its batch while another of it runs
 * (`heldDeadBytes`, a module's bytes in the share of its functions without a region, a guess
 * where functions differ in size; `heldUncounted` modules not counted are left out); and
 * their region functions (`heldFunctions`), of each of which the wasm engine keeps a record.
 * @param {Iterable<import('./state.js').Held>} held
 * @param {(record: RegionRecord) => Iterable<[number, number]>} spansOf
 */
export function heldWeight(held, spansOf){
    let heldGuestBytes = 0;
    let heldDeadBytes = 0;
    let heldUncounted = 0;
    let heldFunctions = 0;
    for (const { bytes, functions, records } of held)
    {
        heldFunctions += functions;
        for (const record of records)
        {
            for (const [start, end] of spansOf(record))
            {
                heldGuestBytes += end - start;
            }
        }
        if (functions > 0)
        {
            heldDeadBytes += Math.round(bytes * Math.max(0, functions - records.size) / functions);
        }
        else
        {
            heldUncounted++;
        }
    }
    return { heldGuestBytes, heldDeadBytes, heldUncounted, heldFunctions };
}

/**
 * How much of the live regions' code more than one of them holds: the regions, their
 * guest code's bytes counted once a region (`bytes`) and once in all (`distinctBytes`).
 *
 * @param {Iterable<{ spans: [number, number][] }>} regions
 */
export function overlapOf(regions){
    /** @type {Map<number, number>} by block start, its length */
    const once = new Map();
    let count = 0;
    let bytes = 0;
    for (const { spans } of regions)
    {
        count++;
        for (const [start, end] of spans)
        {
            bytes += end - start;
            once.set(start, end - start);
        }
    }
    let distinctBytes = 0;
    for (const length of once.values())
    {
        distinctBytes += length;
    }
    return { regions: count, bytes, distinctBytes };
}
