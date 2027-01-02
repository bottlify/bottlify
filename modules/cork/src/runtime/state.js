/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The runtime's state: one object every part of the runtime is made over
 * (`createCorkRuntime` builds it part by part, each part's factory taking it
 * and adding what it returns), in place of the closure the parts once shared.
 * This file holds its base: what the host hands the runtime and what follows
 * from it alone - the settings, the features translated code is made for,
 * the page table, the function table, the entries and the views of guest
 * memory. Nothing here changes after the start.
 */

import { TIER_SLOT } from '../emit/module.js';
import { features as probeFeatures } from '../wasm/features.js';
import { needSimd } from '../wasm/need-simd.js';
import { Body, ModuleBuilder, RANGE_IMPORT } from '../wasm/encoder.js';
import { ValType } from '../wasm/types.js';
import { widthOf } from '../emit/width.js';
import { SHARED_MAX_PAGES, SHARED_MAX_PAGES_64 } from '../wasm/shared-import.js';
import { createEntries } from './entries.js';
import { createEntriesInRust } from './entries-rust.js';
import { sharesPages } from './spare-pages.js';
import { createRegionFacts } from './region-facts.js';
import { GUEST_PAGE, codeBlockPages, createPageTable, readableFrameOffset } from './pages.js';
import { createSharedCode } from './shared-code.js';
import { Tables, basesOf, closeFramesPastRam, placedLayout, tablesSize } from './layout.js';
import { CACHE_VERSION } from './cache.js';
import { formOptionsOf, formingKey } from './form-options.js';
import { refuseWithoutJavaScript, runtimeSettings } from './settings.js';
import { sharedStoreOf } from './shared-modules.js';
import { CallStack } from './state-places.js';

/** @typedef {import('../../../core/src/layers/cpu/engine.js').EngineEnv} EngineEnv */

/** @type {Function | null} */
let noTier = null;
/**
 * What the table's `TIER_SLOT` holds until the host puts the interpreter tier's
 * entry there (`interpretWith`): a function answering 0, which a miss of the
 * hash takes as no tier and leaves as before. One a process.
 */
function noTierEntry(){
    if (noTier === null)
    {
        const m = new ModuleBuilder();
        const type = m.type({ params: [ValType.i32], results: [ValType.i32] });
        m.function(type, [], new Body().i32const(0), { exportAs: 'none' });
        const bytes = /** @type {Uint8Array<ArrayBuffer>} */ (m.toBytes());
        noTier = /** @type {Function} */ (
            new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports.none);
    }
    return noTier;
}


/**
 * What the host hands the runtime, and what follows from it alone.
 *
 * @param {EngineEnv & { features?: ReturnType<typeof probeFeatures> }} env
 */
export function baseState({ memory, layout, sharedLayout = undefined, config = {},
    read, imports, features, onHashFull, now: nowMs = ()=>performance.now() })
{
    const ramOf = memory;
    // A code block's (`codeBase`): the translator's addresses are offsets in it, the host's,
    // its bytes' and the page table's the space's.
    const codeBase = layout.codeBase ?? 0;
    if (codeBase !== 0)
    {
        const byte = read;
        read = byte && (address=>byte(address + codeBase));
    }
    const settings = runtimeSettings(config);
    refuseWithoutJavaScript(settings);
    // The version translations are kept under: the translator's own, or a higher one
    // the host asks for, which empties every store of a lower version. Never lower
    // than the emitter's -- a record of an older emitter is code that is wrong now.
    const cacheVersion = Math.max(CACHE_VERSION, config.cacheVersion ?? 0);
    /** The host clock for a diagnostic timing, or zero when timings are off. */
    const clock = import.meta.BOTTLIFY_DIAGNOSTICS !== false && settings.timings === true
        ? ()=>performance.now() : ()=>0;
    const formOptions = formOptionsOf(settings, layout);
    const formedAs = formingKey(formOptions, layout);
    /** The same on this thread, which emits only what it forms again with records
     * (`withRecords`), so it forms without them. */
    const formHere = { ...formOptions, records: false };
    /** @type {Set<string>} instruction classes left to the other executor */
    const leaveOut = new Set(settings.leaveOut ?? []);
    if (layout.tables + tablesSize(layout) > memory.buffer.byteLength)
    {
        throw new Error(`cork: the memory ends at ${memory.buffer.byteLength}, before the tables`
            + ` at ${layout.tables} + ${tablesSize(layout)}`);
    }
    closeFramesPastRam(memory, layout);
    // The calls this thread's stack holds, in its own state where translated code reads it.
    new DataView(memory.buffer).setInt32(layout.regs + CallStack.SHORT, CallStack.LIMIT
        - Math.max(1, Math.min(CallStack.LIMIT, Math.trunc(settings.callDepth))), true);
    const probed = features ?? probeFeatures();
    // Here, where the host hears it: of a batch refused it hears a count.
    needSimd(probed);
    // An arm64 host is known by its default NaN, whatever NaN the emitter makes for it.
    const found = probed.defaultNaNNegative || settings.exactNaN === true ? probed
        : { ...probed, defaultNaNNegative: true, armHost: true };
    // The layout translations are made for: the process's shared one where it
    // has several executors, whose bytes every executor instantiates over its
    // own state block and tables, given as the instance's bases -- so a
    // translation's key is the same on every executor; this executor's own otherwise.
    // Whatever reads or writes the state from here, the helpers included, keeps to the
    // executor's own (`layout`). Made for the process's range at 0 where it names one
    // (`placedLayout`), the range's place given to each instance (`RANGE_IMPORT`): the same
    // translation, key and compiled module wherever the run put the process.
    const emitLayout = placedLayout(sharedLayout ?? layout);
    const rangeAt = (sharedLayout ?? layout).place ?? 0;
    /** Where the range lies, handed to a region as its last parameter where its width
     * carries it there (`Width.range`): a global read at every entry cost calls 10 %. */
    // A memory64's range is an i64, past 4 GiB as may be, and the code's addresses offsets
    // from it (`Body.memory64`): the bases too.
    const wide = layout.address === 'i64';
    const emitWidth = widthOf(emitLayout);
    const rangeParam = emitWidth.range === undefined ? undefined
        : wide ? BigInt(rangeAt) : rangeAt;
    /** @param {number} at */
    const constant = at=>new WebAssembly.Global({ value: 'i32', mutable: false }, at);
    /** The globals an instance is given: where the process's range lies, and under the
     * shared layout where this executor's state and tables are. */
    const baseGlobals = {
        ...emitLayout.placed === true ? { [RANGE_IMPORT.field]: wide
            ? new WebAssembly.Global({ value: 'i64', mutable: false }, BigInt(rangeAt))
            : constant(rangeAt) } : {},
        ...emitLayout.shared === true ? Object.fromEntries(
            Object.entries(basesOf(layout)).map(([name, at])=>[name,
                constant(wide && emitLayout.placed === true ? at - rangeAt : at)])) : {},
    };
    // A shared memory links only to modules whose import says so, with a
    // maximum: every module emitted here, and the helpers, declare it.
    const sharedMemory = typeof SharedArrayBuffer === 'function'
        && memory.buffer instanceof SharedArrayBuffer
        ? { shared: true, maxPages: wide ? SHARED_MAX_PAGES_64 : SHARED_MAX_PAGES }
        : undefined;
    const codeShared = settings.sharedCode
        ? createSharedCode(memory, settings.sharedCode.at, settings.sharedCode.index,
            codeBase) : null;
    const pages = createPageTable(memory, layout, codeShared);
    const codePages = codeBlockPages(pages, codeBase);
    // With tail calls, every region function goes into one table shared by
    // every module, and every entry into the hash translated code probes:
    // a return or an indirect jump into translated code then transfers
    // without leaving wasm. Without them, the slice loop is the only way
    // between regions.
    const table = found.tailCalls
        ? new WebAssembly.Table({ element: 'anyfunc', initial: 256 })
        : null;
    // A miss of the hash may run the interpreter tier in wasm through the
    // table (`interpretWith`); its slot is no region's.
    const resumable = table !== null;
    if (resumable)
    {
        table.set(TIER_SLOT, noTierEntry());
    }
    // Past three quarters of the entry hash's slots live, a block start is kept
    // in the host's map alone (`createEntries`' own share).
    const asked = { run: settings.run, wide: layout.address === 'i64',
        ...table ? { memory, hashBase: layout.tables + Tables.HASH,
            shift: layout.hashShift ?? 16, zeroed: settings.tablesZeroed === true,
            full: onHashFull } : {} };
    // The interpreter reaches the run's pages where the program's memory is the run's.
    const entries = settings.mapIn !== null && settings.run?.memory === memory
        && sharesPages(settings.run)
        ? createEntriesInRust(settings.mapIn,
            /** @type {Parameters<typeof createEntriesInRust>[1]} */ (asked))
        : createEntries(asked);
    const facts = createRegionFacts(settings.run);
    /** @type {DataView | null} */
    let cachedView = null;
    // One view, taken again only when the memory grew (which detaches the
    // buffer it was on): a view per region run was a fifth of a call's cost.
    const view = ()=>{
        // A grown memory detaches the old buffer, whose length then reads 0:
        // asked of the view's own buffer, not of `memory.buffer`, whose getter
        // is a crossing into the engine on every run.
        if (cachedView === null || cachedView.buffer.byteLength === 0)
        {
            cachedView = new DataView(memory.buffer);
        }
        return cachedView;
    };
    /** @type {Uint8Array | null} */
    let cachedBytes = null;
    /** Its end, held: a length past 2^31 is a number made at each ask. */
    let cachedEnd = 0;
    /** Where the guest's bytes `[address, end)` begin in `cachedBytes`, or -1 where a byte is past
     * RAM and only `read` answers it. @param {number} address @param {number} end */
    const placeOfBytes = (address, end)=>{
        if (typeof layout.ramSize !== 'number' || address < 0
            || codeBase + end > layout.ramSize
            // Past a frame's end the next frame may lie anywhere: `read` answers it.
            || Math.floor((codeBase + address) / 0x10000)
                !== Math.floor((codeBase + end - 1) / 0x10000))
        {
            return -1;
        }
        const physical = readableFrameOffset(view(), layout, codeBase + address, end - address);
        if (physical === null)
        {
            return -1;
        }
        const start = layout.ramBase + physical;
        const stop = start + (end - address);
        // A shared memory that grew keeps its old buffer whole, only shorter
        // than the memory now is: taken again once a range reaches past it.
        if (cachedBytes === null || cachedBytes.buffer.byteLength === 0
            || cachedEnd < stop)
        {
            cachedBytes = new Uint8Array(ramOf.buffer);
            cachedEnd = cachedBytes.byteLength;
        }
        return cachedEnd < stop ? -1 : start;
    };
    /**
     * The guest's bytes `[address, end)` where they lie in the memory, or null
     * where a byte is past RAM and only `read` answers it: what compares a
     * store's range with a copy byte by byte, which through `read` was a call
     * a byte -- tens of microseconds for half a page.
     *
     * @param {number} address @param {number} end
     */
    const guestBytes = (address, end)=>{
        const start = placeOfBytes(address, end);
        return start < 0 ? null
            : /** @type {Uint8Array} */ (cachedBytes).subarray(start, start + end - address);
    };
    /** Where the guest's page `readHere` answers from begins, and where in `cachedBytes`. A byte's
     * place is told by a subtraction: a quotient or a table of floats was a number made a byte
     * until the engine optimised it. */
    let pageRead = -GUEST_PAGE;
    let readFrom = 0;
    /** @param {number} address */
    const readHere = address=>{
        let within = address - pageRead;
        if (within < 0 || within >= GUEST_PAGE)
        {
            within = address % GUEST_PAGE;
            const from = placeOfBytes(address - within, address - within + GUEST_PAGE);
            if (from < 0)
            {
                return read(address);
            }
            pageRead = address - within;
            readFrom = from;
        }
        return /** @type {Uint8Array} */ (cachedBytes)[readFrom + within];
    };
    /** `read` for one look over many bytes, a page's place found once and nothing copied: not
     * kept past the look, as a page can move. */
    const readsHere = ()=>{
        pageRead = -GUEST_PAGE;
        return readHere;
    };
    /** A copy of the guest's bytes `[start, end)`. @param {number} start @param {number} end */
    const bytesAt = (start, end)=>{
        const from = placeOfBytes(start, end);
        if (from >= 0)
        {
            return /** @type {Uint8Array} */ (cachedBytes).slice(from, from + end - start);
        }
        const bytes = new Uint8Array(end - start);
        for (let i = 0; i < bytes.length; i++)
        {
            bytes[i] = read(start + i);
        }
        return bytes;
    };
    /** `bytesAt` where another executor may write the code between a look at it and its
     * publishing, so that a region keeps what was hashed; undefined where none can. */
    const copiesCode = codeShared === null ? undefined : bytesAt;
    const counterWord = ()=>view().getUint32(layout.counter, true);
    /** Whether every block counts its executions (`blockProfile`). */
    const profiling = import.meta.BOTTLIFY_DIAGNOSTICS !== false && settings.blockProfile === true;
    /** Whether translated code counts its transfers through the hash (`countTransfers`). */
    const transfersCounted = import.meta.BOTTLIFY_DIAGNOSTICS !== false
        && settings.countTransfers === true;
    /** The store this runtime keeps formed regions and compiled modules beside for
     * the other runtimes of its thread handed it, or null where none would take
     * them (`sharedStoreOf`). */
    const sharesStore = sharedStoreOf(settings.store ?? null);
    return { memory, layout, sharedLayout, config, imports, features, nowMs, ramOf, codeBase,
        read, settings, cacheVersion, clock, formOptions, formedAs, formHere, leaveOut, found,
        emitLayout, emitWidth, rangeParam, baseGlobals, sharedMemory, codeShared, pages, codePages,
        table, resumable, entries, facts, view, guestBytes, readsHere, bytesAt, copiesCode,
        counterWord, profiling,
        transfersCounted, sharesStore };
}

/**
 * A module placed in the table (`placeModule`): its range's start and
 * length, its counts of what left it through the table, and its running
 * regions.
 *
 * @typedef {{ base: number, arms: number, crossings: WebAssembly.Global,
 *     crossedTo: WebAssembly.Global, seen: number, records: Set<RegionRecord>,
 *     toward: Map<Placed, number>, instance: WebAssembly.Instance,
 *     baseGlobal: WebAssembly.Global }} Placed
 *   seen: `crossings` when last read; toward: crossings into each other module
 */

/**
 * A module some running region's function is in (`cacheBytes`): its wasm
 * bytes, those regions, the translated instructions (`corkRetired`) and the
 * time (`ranAt`) when one of its functions was last seen entered (its
 * `entered`, read by `readMarks`), `since` when it is held, and until when one brought back after
 * an eviction is kept whatever that says; `wentTimes`, the most times one of its regions had been
 * let go as it came; `charged`, its bytes taken from the
 * host's bound (`charge`); `functions`, the region functions it exports; `taken`, whether
 * it was read from the store or another runtime (`noteTaken`); `thinned`, whether what runs of it
 * was sent to be gathered anew (`thinStep`).
 *
 * @typedef {{ instance: WebAssembly.Instance, bytes: number, functions: number,
 *     records: Set<RegionRecord>, ran: number, ranAt: number,
 *     keepUntil: number, wentTimes: number, since: number, thinned?: boolean,
 *     charged: number, sharedKey?: string, wholeKey?: string,
 *     elsewhere: boolean,
 *     taken: boolean,
 *     entered: WebAssembly.Global }} Held
 */

/**
 * @typedef {Object} RegionRecord
 * @property {number} entry
 * @property {number} facts   where its blocks, labels and pages lie (`region-facts.js`),
 *     `NO_FACTS` once it is taken out
 * @property {number[]} slots   entry indices
 * @property {number} table     the function's index in the table, or -1
 * @property {import('./summary.js').RegionSummary} [summary]  what forming found, where no
 *     store keeps it: else it is read from the region's record there (`summaryKept`)
 * @property {{ start: number, bytes: Uint8Array }[]} [sources]  every byte forming read,
 *     as it read them, kept where a store into code reached one of its pages before: a
 *     later store there drops it only when it changes one of them (`storedInto`)
 * @property {number} entryTop  the x87 top it was formed for
 * @property {string} hash      of its bytes, which a relink forms it from again
 * @property {boolean} [linked]  its function is in a relinked module already
 * @property {string} [moduleKey]  the stored module its function is in: a relink takes it there
 * @property {boolean} [wide]  an x87 region compiled for the wide precision controls
 * @property {boolean} [narrow]  an x87 region compiled for single precision
 * @property {boolean} [floats]  of those, one computing on floats in f32 (`floatSingles`)
 * @property {boolean} [loose]  compiled with its stores through esp untested (`looseStacks`)
 * @property {boolean} [anyTop]  no x87 in it: kept in the store at any top (`regionKey`)
 * @property {boolean} [byHash]  kept in the store under its bytes' hash too (`storeKey`)
 * @property {boolean} [wrapped]  compiled with its reads wrapped into RAM, untested
 * @property {boolean} [flat]  compiled with guest memory addressed flat, no frame's entry read
 * @property {boolean} blocksSent  its blocks are in the store's map, sent by this runtime
 * @property {number} madeAt  the instructions translated code had run as it was published
 * @property {boolean} [checked]  an x87 region whose entries test nothing of the stack's shape
 * @property {boolean} [copies]  its blocks inside its loops are entered through copies
 *     (`emitRegion`); without, they have no entry (`facts.closed`)
 * @property {number} [blocks]  how many blocks it has: a label from twice as many is a copy's
 * @property {Placed} [module]  the placed module its table index is in (`placeModule`)
 * @property {Held} [held]  the module its function is in (`cacheBytes`)
 * @property {number} [heat]  entries and sampled crossings in the last sweep interval
 * @property {number} [crossed]  crossings into it read since the last reading
 * @property {boolean} [staysPut]  made again for a relink it was refused: not moved any more
 * @property {boolean} [movedAlone]  a merge took it alone into the module calling it
 * @property {number} [merged]  the merges that built it again (`MERGES_A_REGION`)
 * @property {number} [frameFallback]  Disabled MMU assumptions (stack or fixed frames).
 * @property {boolean} [ownWindows]  each access a window of its own (`heldMissed`)
 * @property {number} [entryMisses]  held before the first instruction
 * @property {number} [heldMisses]  the times it left held in the span of instructions below
 * @property {number} [heldSpan]  the span it last left held in (`HELD_SPAN` in variants.js)
 * @property {number} [runMisses]  accesses it left for that its space's run does not have
 * @property {number} [floatMisses]  its float results that were not the processor's
 * @property {number} [shapeMisses]  its entries' tests that failed
 * @property {[number, number[]][]} [targets]  by indirect call, the callees formed into it
 * @property {number[]} [stops]  the code other regions held, which forming did not take in
 * @property {[number, number][]} [bases]  the switch table bases forming took from the
 *     registers (`Region.bases`), which forming it again is told
 * @property {Map<number, number[]>} [unformed]  by indirect call, the callees forming it
 *     again did not take in (the region full): not asked of it again
 * @property {boolean} [reformed]  whether it was formed again for its calls
 * @property {Map<number, number>} [reforms]  by indirect call, times it was formed again
 *     for that call: a site's own budget, which its region's other sites do not spend
 */

/**
 * A batch replacing running regions goes alone so a competing publication
 * cannot claim their entries. A new job advances the silence clock.
 * @typedef {{ id: number, metas?: any[], relink?: RegionRecord[], store: any,
 *     at: number, alone: boolean, ahead?: string[], covers?: number[], heard?: number,
 *     doing?: number, room?: Uint8Array[] | null, first?: FirstAsk }} Pending
 *     first: the last of `metas` are formed by the translator, and callees with them;
 *     room: what the run's memory lends it (`batch-rooms.js`)
 */
/** @typedef {{ fresh: any, request: { jobs: Uint32Array, count: number }
 *     & Pick<Parameters<typeof import('./first-batch.js').formBatchBy>[1], 'ram' | 'around'>
 *     }} FirstAsk
 *     fresh: how a region the translator adds is compiled; jobs: `first-rows.js` */

/**
 * A translation worker: loaded once it has answered its first message (`ready`), with at most one
 * batch out (`pending`); one asked to go (`leaving`) takes no batch, and goes once that is back.
 * @typedef {{ adapter: import('./translator.js').WorkerAdapter, own: boolean, ready: boolean,
 *     workspace: number | null, words?: import('./batch-record.js').RecordWords,
 *     progress?: Int32Array, rust: { at: number, bytes: number } | null,
 *     stretch: import('./batch-rooms.js').Stretch,
 *     asked: Map<number, (answer: any) => void>, stored?: object, pending: Pending | null,
 *     leaving: boolean }} Translator
 */

/**
 * A store hit's module to compile off the runtime's thread, read where the store keeps
 * it when the compile starts (`compileOn`): its wasm bytes, and the start, which fails
 * where the engine refuses it or the store let it go meanwhile.
 * `length` is known once it is.
 * @typedef {{ length: number, start: () => Promise<WebAssembly.Module> }} Compiling
 */
/**
 * A store hit's batch module as a lookup took it: compiled, being compiled, or bytes of
 * the runtime's own to compile.
 * @typedef {Uint8Array | WebAssembly.Module | Compiling} StoredModule
 */

/**
 * A region a batch publishes later (`publishOn`): it, its translation, which begins at `at` of
 * `words` (`record-words.js`), and its module's instance,
 * or null for a store hit of a module to compile first, by its `source` (`instanceFor`). With
 * `relink`, `one` runs and moves to the instance; `keep`, one made anew goes to the store.
 * @typedef {{ one: any, words: Uint32Array, at: number, instance: WebAssembly.Instance | null,
 *     source?: string | object, bytes?: StoredModule,
 *     relink?: { store: any, key: string | undefined, options?: string },
 *     keep?: { store: any, key: string | undefined, options?: string } }} Waiting
 */

/**
 * The batches waiting to be published, in order: a translator's answer,
 * or a batch's store hits and whether their modules are compiled. Until
 * they are all published no new batch goes, as while a batch's lookups are
 * out, and they are published before a batch half formed goes on. A
 * batch's store hits wait for their modules: `compile` holds those not
 * started yet (`compileOn`), `started` the compiles under way, `compiled`
 * those done, and `instances` those instantiated as their first region is
 * published.
 * @typedef {{ waiting: Waiting[], next: number, ready: boolean,
 *     compile: { source: string | object, bytes: Uint8Array | Compiling, ahead: string[] }[],
 *     started: Promise<void>[],
 *     compiled: Map<string | object, WebAssembly.Module | null>,
 *     instances: Map<string | object, WebAssembly.Instance | null>,
 *     covers: number[], alone: boolean }} Publishing
 *     alone: some of them take the place of regions that run, or move them
 */

/**
 * The batch being formed, from one call to the next while forming it whole
 * would hold the engine thread past `holdMs`: its candidates, the next to
 * form, and what is formed so far. Nothing else is formed or sent until it
 * is whole, so it goes out as the one batch it would have been. `covered`
 * holds where the regions it formed will have entries once published
 * (`coverKeys`): a candidate among them is already translated by one (a
 * loop's head and its cases were all hot at once, and each formed the
 * whole loop again). It is noted again should its block get no entry
 * after all. `forTranslator`: a translator was free when it was taken,
 * or one was loading where the work here is bounded, so it goes to one --
 * emitted here only should none be left at all.
 * `lookup`: the store's answers so far (`lookUpOn`), null once the store
 * cannot answer at once. `known`: what the store answered for the batch's
 * keys before they were formed (`recordBefore`). `firsts`: those no store holds, which the
 * translator is to form (`first-asked.js`), null where they are formed here. `stored`: only
 * what the store holds goes, and so many of the batch were asked for (`takeStored`). `absent`:
 * whether it said it holds none of the last looked for (`recordBefore`). Decoding
 * replaces an owned record with its metadata. A borrowed record only ever contributes metadata.
 * @typedef {Uint8Array | import('./cache.js').StoredRegion | null} Candidate
 * @typedef {{ fetched: boolean,
 *     cached: (import('./cache.js').StoredRegion | null)[], wanted: string[] | null,
 *     modules: Map<string, Uint8Array | WebAssembly.Module | null>, done: boolean,
 *     keys?: string[] }} Lookup
 * @typedef {{ batch: number[], next: number, formed: any[],
 *     ceiling: number, takenAt: number,
 *     forTranslator: boolean, lookup?: Lookup | null,
 *     known?: Map<string, Candidate> | null, asked?: number[], askedMode?: number,
 *     asking?: boolean, firsts?: any[] | null, stored?: number,
 *     absent?: boolean }} Forming
 */

/**
 * The state the runtime's parts are made over: the base and every part's
 * members, and what runtime.js lends the parts of its own (`Lent`): the
 * instructions translated code retired and all there were, which its run loop counts.
 *
 * @typedef {{ readonly corkRetired: number, allRetired: () => number,
 *     turnsMade: () => number }} Lent
 * @typedef {ReturnType<typeof baseState>} Base  the base alone: what a part takes of it is
 *     typed by this, which no part's own return is in
 * @typedef {ReturnType<typeof baseState>
 *     & { emitter: import('./runtime.js').OwnEmitter,
 *         former: ReturnType<typeof import('./own-forming.js').createOwnForming> | null,
 *         usesX87: typeof import('./summary.js').usesX87,
 *         summaryOf: typeof import('./summary.js').summaryOf }
 *     & ReturnType<typeof import('./diagnostics.js').createDiagnostics>
 *     & ReturnType<typeof import('./variants.js').createVariants>
 *     & ReturnType<typeof import('./queue.js').createQueue>
 *     & ReturnType<typeof import('./regions.js').createRegions>
 *     & ReturnType<typeof import('./code-writes.js').createCodeWrites>
 *     & ReturnType<typeof import('./modules.js').createModules>
 *     & { entered: ReturnType<typeof import('./entered.js').createEntered> }
 *     & { madeLog: ReturnType<typeof import('./made-log.js').createMadeLog> | null }
 *     & ReturnType<typeof import('./translators.js').createTranslators>
 *     & ReturnType<typeof import('./store.js').createStore>
 *     & ReturnType<typeof import('./publish.js').createPublish>
 *     & ReturnType<typeof import('./table-room.js').createTableRoom>
 *     & { translateSoon: () => void }
 *     & ReturnType<typeof import('./relink.js').createRelink>
 *     & { foldExits: () => void, takeEnds: () => void }
 *     & { knownCode: ReturnType<typeof import('./known-code.js').createKnownCode> }
 *     & { metCode: ReturnType<typeof import('./met-code.js').countMetCode> | null }
 *     & ReturnType<typeof import('./first-asked.js').createFirstAsked>
 *     & ReturnType<typeof import('./forming.js').createForming>
 *     & Lent} State
 */

/**
 * Adds a part's members to the state, accessors as accessors: a part's
 * mutable value is read and written through the part that owns it.
 *
 * @template {object} S
 * @template {object} P
 * @param {S} rt @param {P} part
 * @returns {S & P}
 */
export const join = (rt, part)=>/** @type {S & P} */ (
    Object.defineProperties(rt, Object.getOwnPropertyDescriptors(part)));
