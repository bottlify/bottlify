/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A region holds its module from publication until removal or replacement. The
 * last region gives back the table range, the instance and its share of the
 * compiled code, even when the engine has not collected anything yet.
 */

import { Cut } from './cut-module.js';
import { TIER_SLOT, mathImports } from '../emit/region.js';
import { buildHelpersModule } from '../emit/helpers.js';
import { trimBodyBuffers } from '../wasm/encoder.js';
import { tellsCollected, whenCollected } from './collected.js';
import { createGoneRegions } from './gone-regions.js';
import { createWeakInstances } from './weak-instances.js';
import { sharedModulesOf } from './shared-modules.js';

/** @typedef {import('./state.js').RegionRecord} RegionRecord */
/** @typedef {import('./state.js').Placed} Placed */
/** @typedef {import('./state.js').Held} Held */

/**
 * How a module's age is counted: by the translated instructions its runtime ran, at
 * the virtual clock's million a millisecond, not by the wall clock - an executor left
 * idle, or whose thread ran elsewhere a while, finds its code where it left it.
 */
const WORK_INSTRUCTIONS_PER_MS = 1e6;

/** A batch's or a relink's export of each region's function (`emit-built.js`). */
const REGION_EXPORT = /^r\d+$/;

/**
 * The region functions a module exports, read from its instance or its compiled module.
 * @param {WebAssembly.Instance | WebAssembly.Module} module
 */
function regionFunctions(module){
    let count = 0;
    if (module instanceof WebAssembly.Module)
    {
        for (const { name, kind } of WebAssembly.Module.exports(module))
        {
            count += kind === 'function' && REGION_EXPORT.test(name) ? 1 : 0;
        }
        return count;
    }
    for (const name in module.exports)
    {
        count += REGION_EXPORT.test(name) ? 1 : 0;
    }
    return count;
}

/**
 * Counts a compiled module's collection among a runtime's `lives`, or an instance's.
 *
 * @param {{ instancesCollected: number, compiledCollected: number, functionsCollected: number,
 *     bytesCollected: number }} lives
 * @param {{ functions: number, bytes: number } | null} of  null for an instance
 */
function countCollected(lives, of){
    if (of === null)
    {
        lives.instancesCollected++;
        return;
    }
    lives.compiledCollected++;
    lives.functionsCollected += of.functions;
    lives.bytesCollected += of.bytes;
}

/**
 * @param {object} state  the runtime's state (`state.js`), typed inside: its type is
 *     made of what this returns
 */
export function createModules(state){
    const rt = /** @type {import('./state.js').State} */ (state);
    const { baseGlobals, clock, entries, imports, layout, leaveOut, memory, resumable,
        settings, sharedMemory, sharesStore, table
    } = /** @type {import('./state.js').Base} */ (state);
    const { counts, refused } = rt;
    /** The runtime's own work as a clock, in milliseconds (`WORK_INSTRUCTIONS_PER_MS`). */
    const workMs = ()=>rt.corkRetired / WORK_INSTRUCTIONS_PER_MS;
    // The five helper functions every region imports, defined once here and
    // instantiated over this memory when the first region is published.
    /** @type {any} */
    let helperInstance = null;
    const helperImports = ()=>{
        if (helperInstance === null)
        {
            const module = new WebAssembly.Module(
                /** @type {Uint8Array<ArrayBuffer>} */ (buildHelpersModule(layout, sharedMemory)));
            helperInstance = new WebAssembly.Instance(module,
                { env: { memory } }).exports;
        }
        return /** @type {any} */ (helperInstance);
    };
    /** @type {number[]} table indices of dropped regions, reused where modules are not
     * placed: a placed module's range is its own until its last region goes (`placeModule`) */
    const freeTable = [];
    /** The ranges of placed modules whose regions have all gone, for others to take.
     * @type {{ base: number, arms: number }[]} */
    const freeRanges = [];
    /** @type {WeakMap<WebAssembly.Instance, Placed>} */
    const placedOf = new WeakMap();
    /** The placed modules with running regions. @type {Set<Placed>} */
    const placedLive = new Set();
    /** The running region at each table index. @type {Map<number, RegionRecord>} */
    const recordAt = new Map();
    /** @type {Map<WebAssembly.Instance, Held>} */
    const heldModules = new Map();
    let heldBytes = 0;
    /** The most of them since it was last set (a relink's wave, `relinkStep`). */
    let heldMost = 0;
    /** Of `heldBytes`, the modules read from the store or another runtime (`noteTaken`). */
    let takenBytes = 0;
    /** Of the two, the modules another executor runs whole and pays for: it counts them. */
    const elsewhere = { bytes: 0, taken: 0 };
    /** @param {Held} held @param {boolean} is */
    const setElsewhere = (held, is)=>{
        if (held.elsewhere !== is)
        {
            held.elsewhere = is;
            elsewhere.bytes += is ? held.bytes : -held.bytes;
            elsewhere.taken += held.taken ? is ? held.bytes : -held.bytes : 0;
        }
    };
    /** Instances of modules this runtime did not make. @type {WeakSet<WebAssembly.Instance>} */
    const taken = new WeakSet();
    /** Each instance's wasm bytes, and the store key its batch is kept under.
     * @type {WeakMap<WebAssembly.Instance, number>} */
    const instanceBytes = new WeakMap();
    /** @type {WeakMap<WebAssembly.Instance, string>} */
    const instanceKeys = new WeakMap();
    /** A module compiled off the thread, by its bytes. @type {WeakMap<WebAssembly.Module, number>} */
    const compiledBytes = new WeakMap();
    /** The store a batch's compiled module is kept for, in this thread or another one
     * (`share`): none for a run that keeps no store or no modules. */
    const keepsModulesFor = leaveOut.size > 0 || settings.blockProfile === true
        || !(settings.sharedModuleBytes > 0) ? null : settings.store ?? null;
    /** The compiled modules of every runtime sharing the store, by store key
     * (`shared-modules.js`): none for a run that keeps no store, nor where no
     * other runtime of this thread would take them. */
    const sharedModules = keepsModulesFor === null || sharesStore === null ? null
        : sharedModulesOf(sharesStore, settings.sharedModuleBytes, settings.sharedCharge ?? null);
    // A module may leave the holder between compilation and publication.
    // Charge through it only after confirming the exact compiled object is still there.
    /** @type {WeakMap<WebAssembly.Instance, WebAssembly.Module> | null} */
    const sources = sharedModules?.paid ? new WeakMap() : null;
    /** Each instance's compiled module, for an executor it is handed to (`compiledLately`).
     * @type {WeakMap<WebAssembly.Instance, WebAssembly.Module>} */
    const compiledOf = new WeakMap();
    /** Of which batch and regions an instance is a cut.
     * @type {WeakMap<WebAssembly.Instance, { key: string, names: string[] }>} */
    const cutsOf = new WeakMap();
    /** What another executor handed over, by store key, while this one takes the program's code
     * ahead. @type {Map<string, { module: WebAssembly.Module, bytes: number }> | null} */
    let handed = null;
    let nextTable = resumable ? TIER_SLOT + 1 : 0;
    /**
     * The instances and compiled modules this runtime made, and of them those the engine
     * collected, with the compiled modules' region functions and wasm bytes: one alive and
     * no longer held (`heldModules`) is a module some reference keeps past its use - its
     * code, the engine's record of each function and its copy of the bytes with it.
     */
    const lives = { instances: 0, instancesCollected: 0, compiled: 0, compiledCollected: 0,
        functions: 0, functionsCollected: 0, bytes: 0, bytesCollected: 0 };
    /** The compiled modules counted, so one instantiated again counts once.
     * @type {WeakSet<WebAssembly.Module>} */
    const counted = new WeakSet();

    /**
     * A placed module (`finishModule`) takes a range of the table, one index
     * per job, job i's function at the range's start plus i: a range a module
     * gave back (`leaveModule`) when one is long enough, else one past the
     * rest. The range is the module's while it has regions, since its transfer
     * function reaches the functions of that range directly, whatever the
     * table holds.
     *
     * @param {WebAssembly.Instance} instance
     */
    const placeModule = instance=>{
        const exported = /** @type {any} */ (instance.exports);
        if (!table || !(exported.arms instanceof WebAssembly.Global))
        {
            return;
        }
        const arms = exported.arms.value;
        const fits = freeRanges.findIndex(range=>range.arms >= arms);
        let base = nextTable;
        if (fits >= 0)
        {
            const range = freeRanges[fits];
            base = range.base;
            range.base += arms;
            range.arms -= arms;
            if (range.arms === 0)
            {
                freeRanges.splice(fits, 1);
            }
        }
        else
        {
            nextTable += arms;
            if (nextTable > table.length)
            {
                table.grow(Math.max(256, nextTable - table.length));
            }
        }
        exported.base.value = base;
        placedOf.set(instance, { base, arms, crossings: exported.crossings,
            crossedTo: exported.crossedTo, seen: 0, records: new Set(), toward: new Map(),
            instance, baseGlobal: exported.base });
    };

    /** A record into its placed module. @param {RegionRecord} record @param {Placed} placed */
    const joinModule = (record, placed)=>{
        record.module = placed;
        placed.records.add(record);
        if (!placedLive.has(placed))
        {
            placed.seen = placed.crossings.value;
            placedLive.add(placed);
        }
    };
    /** A record out of its placed module, dropped or moved. @param {RegionRecord} record */
    const leaveModule = record=>{
        const placed = record.module;
        if (placed === undefined)
        {
            return;
        }
        placed.records.delete(record);
        record.module = undefined;
        if (placed.records.size === 0)
        {
            counts.crossingsGone += placed.crossings.value;
            placedLive.delete(placed);
            for (const other of placedLive)
            {
                other.toward.delete(placed);
            }
            // A pending publication can still use this instance. Disable its
            // direct transfers before another module takes the range.
            placed.baseGlobal.value = 0x80000000 | 0;
            placedOf.delete(placed.instance);
            // Emptied too: a function left in a cell holds its whole instance,
            // and a range no module takes again held its module for the run.
            for (let index = placed.base; index < placed.base + placed.arms; index++)
            {
                table?.set(index, null);
            }
            freeRanges.push({ base: placed.base, arms: placed.arms });
        }
    };

    /** Only after the last entry has moved or gone. @param {RegionRecord} record */
    const releaseFunction = record=>{
        const index = record.table;
        if (index < 0)
        {
            return;
        }
        table?.set(index, null);
        recordAt.delete(index);
        record.table = -1;
        if (record.module === undefined)
        {
            freeTable.push(index);
        }
        else
        {
            leaveModule(record);
        }
    };

    /**
     * A stored export can serve several tops. Each record moves independently,
     * so only one gets the placed arm and the others get ordinary cells.
     * @param {RegionRecord} record @param {WebAssembly.Instance} instance
     * @param {string} name
     */
    const bindFunction = (record, instance, name)=>{
        const fn = /** @type {import('./entries.js').Entry['fn']} */ (instance.exports[name]);
        let placed = placedOf.get(instance);
        let index = -1;
        if (table)
        {
            if (placed)
            {
                index = placed.base + Number(name.slice(1));
                if (index !== record.table && recordAt.has(index))
                {
                    placed = undefined;
                }
            }
            if (!placed)
            {
                index = record.table >= 0 && !record.module ? record.table
                    : freeTable.pop() ?? nextTable++;
                if (index >= table.length)
                {
                    table.grow(256);
                }
            }
            table.set(index, fn);
            rt.transferChecks?.bind(fn, record.entry);
        }
        for (const slot of record.slots)
        {
            entries.retable(slot, fn, index);
        }
        if (index !== record.table)
        {
            releaseFunction(record);
            record.table = index;
            recordAt.set(index, record);
            if (placed)
            {
                joinModule(record, placed);
            }
        }
        return fn;
    };

    /** The regions let go, past `cacheBytes` or for not being entered (`coldMs`), and those that
     * came back. */
    const goneRegions = createGoneRegions(rt.nowMs);
    /** Translated instructions a module brought back is kept whatever its mark, twice as
     * many each time again. */
    const EVICT_HOLD = 1 << 28;
    /** The most entries let go unrun that are remembered. */
    const UNRUN_KEPT = 1 << 16;

    /** Both the thread and the store can keep compiled code past its last instance.
     * @param {string} key */
    const retire = key=>{
        sharedModules?.retire(key);
        keepsModulesFor?.retire?.(key);
    };

    /**
     * A stored instance can join again after its last region left. Check room again then.
     * @param {RegionRecord} record @param {WebAssembly.Instance} instance
     */
    const joinHeld = (record, instance)=>{
        let held = heldModules.get(instance);
        if (held === undefined || record.held !== held)
        {
            // Only a move to a different stored module supersedes the old code: let go
            // where it is kept for this thread's runtimes and where the store keeps it.
            const previous = record.held;
            if (previous?.records.size === 1)
            {
                const from = instanceKeys.get(previous.instance);
                const to = instanceKeys.get(instance);
                if (from !== undefined && to !== undefined && from !== to)
                {
                    retire(from);
                }
            }
            leaveHeld(record);
            if (held === undefined)
            {
                const bytes = instanceBytes.get(instance) ?? 0;
                makeRoom(bytes);
                const source = sources?.get(instance);
                const key = source && instanceKeys.get(instance);
                const sharedKey = source && key !== undefined && sharedModules?.retain(key, source)
                    ? key : undefined;
                const runs = instanceKeys.get(instance);
                // One compiled code for every executor that runs the module whole: one pays.
                // Where the engine keeps no code by bytes it is not told, and each pays its own.
                const whole = runs !== undefined && settings.codeByBytes
                    ? rt.codeShared?.holdModule(runs) ?? null : null;
                const charged = sharedKey !== undefined ? 0
                    : chargeFor(whole === 'paid' ? partOf(bytes) : bytes);
                const functions = regionFunctions(instance);
                held = { instance, bytes, functions, records: new Set(), ran: rt.corkRetired,
                    ranAt: workMs(), keepUntil: 0, charged, sharedKey,
                    wholeKey: whole === null ? undefined : runs,
                    elsewhere: false,
                    taken: taken.has(instance),
                    entered: /** @type {WebAssembly.Global} */ (instance.exports.entered) };
                heldModules.set(instance, held);
                heldBytes += bytes;
                heldMost = Math.max(heldMost, heldBytes);
                takenBytes += held.taken ? bytes : 0;
                setElsewhere(held, whole === 'paid');
            }
            held.records.add(record);
            record.held = held;
        }
    };
    /**
     * Each held module marked as running now where one of its functions was entered
     * since the last look: the function sets its module's `entered` itself, so a tail
     * call from another module, which the host's loop never sees, counts as an entry
     * from the loop does.
     */
    const readMarks = ()=>{
        const retired = rt.corkRetired;
        const now = workMs();
        for (const held of heldModules.values())
        {
            if (held.entered.value !== 0)
            {
                held.entered.value = 0;
                held.ran = retired;
                held.ranAt = now;
            }
        }
    };
    /** @param {Held} held */
    const unpin = held=>{
        if (held.sharedKey !== undefined)
        {
            sharedModules?.release(held.sharedKey, rt.nowMs());
            held.sharedKey = undefined;
        }
    };
    /** A module this executor runs whole no more, for the others to know. @param {Held} held */
    const leaveWhole = held=>{
        if (held.wholeKey !== undefined)
        {
            rt.codeShared?.dropModule(held.wholeKey);
            held.wholeKey = undefined;
            setElsewhere(held, false);
        }
    };
    /** An engine ending can still have live regions on its table. */
    const releaseModules = ()=>{
        for (const held of heldModules.values())
        {
            leaveWhole(held);
        }
        if (sources)
        {
            for (const held of heldModules.values())
            {
                unpin(held);
            }
        }
    };

    /** A record out of its module, dropped or moved: the module is let go with its last.
     * @param {RegionRecord} record */
    const leaveHeld = record=>{
        const held = record.held;
        if (held === undefined)
        {
            return;
        }
        record.held = undefined;
        held.records.delete(record);
        if (held.records.size === 0)
        {
            heldModules.delete(held.instance);
            heldBytes -= held.bytes;
            const key = instanceKeys.get(held.instance);
            if (key !== undefined && batchInstances.get(key) === held.instance)
            {
                batchInstances.delete(key);
            }
            takenBytes -= held.taken ? held.bytes : 0;
            unpin(held);
            leaveWhole(held);
            if (held.charged > 0)
            {
                settings.charge?.give(held.charged);
            }
            settings.letGo?.(held.bytes);
        }
    };
    // One order for the per-runtime ceiling and account pressure. Only
    // running instances have entry marks. Idle code belongs to the store.
    const evictionOrder = ()=>{
        readMarks();
        const retired = rt.corkRetired;
        return [...heldModules.values()].sort((a, b)=>
            Number(a.keepUntil > retired) - Number(b.keepUntil > retired) || a.ran - b.ran);
    };

    /**
     * Evict until the host can pay for this module. If even the module alone
     * exceeds the bound, count the overdraw so it can still run.
     * @param {number} bytes
     * @returns {number} the bytes taken
     */
    const chargeFor = bytes=>{
        const charge = settings.charge;
        if (!charge || bytes <= 0)
        {
            return 0;
        }
        if (charge.take(bytes))
        {
            return bytes;
        }
        counts.chargeRefused++;
        trimBodyBuffers();
        // Try idle code before running code. Another runtime still using a
        // retired module keeps its charge until its own last release.
        const take = ()=>charge.take(bytes);
        const shared = sharedModules?.paid ? sharedModules : null;
        if (shared?.shrink(take))
        {
            return bytes;
        }
        for (const held of evictionOrder())
        {
            evict(held);
            if (shared ? shared.shrink(take) : take())
            {
                return bytes;
            }
        }
        charge.overdraw(bytes);
        counts.overdrawnBytes += bytes;
        return bytes;
    };
    /** What a module another executor pays for costs this one. @param {number} bytes */
    const partOf = bytes=>Math.ceil(bytes / settings.sharedModulePart);
    let chargesAt = 0;
    /**
     * The whole charge of a module taken up where the executor that paid for its code let it
     * go: at most a second later, and one of those that run it still.
     */
    const takeUpCharges = ()=>{
        const now = rt.nowMs();
        if (rt.codeShared === null || now - chargesAt < 1000)
        {
            return;
        }
        chargesAt = now;
        for (const held of [...heldModules.values()])
        {
            if (held.elsewhere && heldModules.has(held.instance)
                && rt.codeShared.payForModule(/** @type {string} */ (held.wholeKey)))
            {
                setElsewhere(held, false);
                if (held.sharedKey !== undefined)
                {
                    // The store's holder on this thread pays.
                    continue;
                }
                const rest = chargeFor(held.bytes - held.charged);
                if (heldModules.has(held.instance))
                {
                    held.charged += rest;
                }
                else
                {
                    // Room for it was made of the module itself.
                    settings.charge?.give(rest);
                }
            }
        }
    };
    /**
     * Lets modules go until `bytes` more fit under `cacheBytes`: those gone
     * longest without running first, one brought back lately only once the
     * rest have gone. A module larger than the ceiling is held alone.
     *
     * @param {number} bytes
     */
    const makeRoom = bytes=>{
        const cap = settings.cacheBytes;
        if (!(cap > 0) || heldBytes + bytes <= cap)
        {
            return;
        }
        for (const held of evictionOrder())
        {
            if (heldBytes + bytes <= cap)
            {
                break;
            }
            evict(held);
        }
    };
    /** Regions let go to the store, and remembered in case they come back.
     * @param {RegionRecord[]} records */
    const letGo = records=>{
        goneRegions.note(records);
        const from = new Set(records.map(record=>record.held));
        rt.unpublish(records);
        for (const held of from)
        {
            // Compiled code kept for others would outlive its last region here.
            const key = held?.records.size === 0 ? instanceKeys.get(held.instance) : undefined;
            if (key !== undefined)
            {
                retire(key);
            }
        }
    };
    /** The entries let go for never having run (`letGoUnrun`): the program asks for one by
     * coming to it, and until then no batch takes it along again. @type {Set<number>} */
    const unrun = new Set();
    /** Of them, those it did come to: seldom, so that none was entered translated before the next
     * relink, but none is let go so again. @type {Set<number>} */
    const cameTo = new Set();
    /** The program is at an entry, or keeps leaving for it. @param {number} entry */
    const noteComing = entry=>{
        if (unrun.delete(entry) && cameTo.size < UNRUN_KEPT)
        {
            cameTo.add(entry);
        }
    };
    /** Such regions let go: brought back beside a caller they would only be let go again.
     * @param {RegionRecord[]} records */
    const letGoUnrun = records=>{
        if (unrun.size + records.length > UNRUN_KEPT)
        {
            unrun.clear();
        }
        records.forEach(({ entry })=>unrun.add(entry));
        rt.stretches?.event(`let go never entered, ${records.length} regions`);
        letGo(records);
    };
    /**
     * A module let go: its regions leave the entry hash, the table and its
     * range of it, as a write into their code takes them (`unpublish`), and
     * nothing here holds its instance any more. Their records stay in the
     * store, and a miss at one of them brings its module back from there.
     * Only between slices, so no frame of the module is on the stack.
     *
     * @param {Held} held
     */
    const evict = held=>{
        const records = [...held.records];
        // A cache eviction must also free idle compiled code. A second runtime
        // still running it releases its own instance on its own schedule.
        const key = instanceKeys.get(held.instance);
        if (key !== undefined)
        {
            retire(key);
        }
        rt.stretches?.event(`let go, ${records.length} regions, ${held.bytes} bytes`);
        letGo(records);
        counts.evictions++;
        counts.evictedRegions += records.length;
    };

    /** Lets go every module held, as `evict` does, for a tool that weighs them: how many. */
    const letGoModules = ()=>{
        const all = [...heldModules.values()];
        all.forEach(evict);
        return all.length;
    };

    /** When the held modules were last swept (`evictCold`), on the runtime's work clock. */
    let sweptAt = -Infinity;
    /**
     * Lets go the modules none of whose functions has been entered for `coldMs` of
     * the runtime's own work (`workMs`): a program's load and menu code, which a
     * level's frames never reach again, left to the store rather than held for the
     * rest of the run. Swept a quarter of `coldMs` apart, so one goes up to a quarter
     * of `coldMs` past that age; only between slices.
     */
    const evictCold = ()=>{
        takeUpCharges();
        const after = settings.coldMs;
        const now = workMs();
        if (!(after > 0) || now - sweptAt < after / 4)
        {
            return;
        }
        sweptAt = now;
        if (settings.relinkAfter > 0)
        {
            rt.sweepHeat();
        }
        sharedModules?.sweep(rt.nowMs(), after);
        readMarks();
        for (const held of [...heldModules.values()])
        {
            if (now - held.ranAt >= after)
            {
                evict(held);
                counts.evictedCold++;
                counts.evictedColdBytes += held.bytes;
            }
        }
    };

    /** @param {Uint8Array | WebAssembly.Module} module @returns {number} its wasm bytes */
    const bytesOf = module=>(module instanceof WebAssembly.Module
        ? compiledBytes.get(module) ?? 0 : module?.length ?? 0);

    /**
     * Workers can send compiled code. A store hit or a local build may
     * still need compilation here.
     * @param {Uint8Array | WebAssembly.Module} module
     * @param {number} [bytes]  its wasm bytes, charged at first publication
     * @param {string} [shareAs]  the store key other runtimes use
     * @returns {WebAssembly.Instance | null}
     */
    const instantiate = (module, bytes = bytesOf(module), shareAs = undefined)=>{
        // Evict old entry owners before publication assigns overlapping slots.
        makeRoom(bytes);
        const instantiateAt = clock();
        try
        {
            // A compiled store hit was already selected and counted by the lookup.
            const known = module instanceof WebAssembly.Module && compiledBytes.has(module);
            const existing = shareAs === undefined || known ? undefined : sharedModule(shareAs);
            const compiled = existing ?? (module instanceof WebAssembly.Module
                ? module
                : new WebAssembly.Module(/** @type {Uint8Array<ArrayBuffer>} */ (module)));
            if (shareAs !== undefined && !existing && !known)
            {
                share(shareAs, compiled, bytes);
            }
            if (!counted.has(compiled))
            {
                counted.add(compiled);
                const functions = regionFunctions(compiled);
                lives.compiled++;
                lives.functions += functions;
                lives.bytes += bytes;
                whenCollected(compiled, countCollected, lives, { functions, bytes });
            }
            /** @type {WebAssembly.Instance} */
            const instance = new WebAssembly.Instance(compiled, {
                env: {
                    memory, trap: imports.trap,
                    rdtsc: imports.rdtsc ?? (()=>{}),
                    ...mathImports(), ...helperImports(), ...(table ? { table } : {}),
                    ...baseGlobals,
                    ...rt.transferChecks ? {
                        checkTransfer: rt.transferChecks.hook(()=>instance),
                    } : {},
                },
            });
            counts.modules++;
            lives.instances++;
            whenCollected(instance, countCollected, lives, null);
            instanceBytes.set(instance, bytes);
            compiledOf.set(instance, compiled);
            sources?.set(instance, compiled);
            placeModule(instance);
            return instance;
        }
        catch (e){
            refused.batch = (refused.batch ?? 0) + 1;
            refused[`batch: ${String(e).slice(0, 120)}`] = 1;
            return null;
        }
        finally
        {
            counts.instantiateMs += clock() - instantiateAt;
        }
    };

    // A lookup pins its instance until publication. Forget the key at
    // last release, even if a pending lookup still has the old instance.
    /** @type {ReturnType<typeof createWeakInstances<WebAssembly.Instance>>} */
    const batchInstances = createWeakInstances();
    /** @param {string} key @param {WebAssembly.Instance} instance */
    const keepBatch = (key, instance)=>{
        batchInstances.set(key, instance);
        instanceKeys.set(instance, key);
    };

    /**
     * A compiled batch module for the other runtimes sharing the store, under
     * the key its bytes are kept under.
     *
     * @param {string} key @param {WebAssembly.Module | null} module @param {number} bytes
     */
    const share = (key, module, bytes)=>{
        if (keepsModulesFor !== null && module !== null)
        {
            compiledBytes.set(module, bytes);
            sharedModules?.set(key, module, bytes, rt.nowMs());
            // Kept alive where the store is kept too, for runtimes in other
            // threads: one compiling the same bytes is handed this code,
            // tiered up as it is, by the wasm engine's own cache.
            keepsModulesFor.hold?.(key, module, bytes);
        }
    };
    /** The keys taken of `handed`: a module is counted once. @type {Set<string>} */
    const handedTaken = new Set();
    /**
     * A batch module another runtime sharing the store compiled, or another executor of the
     * process handed over (`takeCompiled`), or undefined.
     * @param {string} key
     */
    const sharedModule = key=>{
        const over = handed?.get(key);
        const one = over ?? sharedModules?.get(key, rt.nowMs());
        if (one === undefined)
        {
            return undefined;
        }
        if (over === undefined)
        {
            counts.sharedModules++;
        }
        else if (!handedTaken.has(key))
        {
            handedTaken.add(key);
            counts.handedModules++;
            counts.handedBytes += over.bytes;
        }
        compiledBytes.set(one.module, one.bytes);
        return one.module;
    };
    /**
     * The compiled modules held with a region the program entered lately, by the key they are
     * stored under: the same machine code, as far as it was optimised, for an executor that is to
     * run it. One known by no key can not be asked for.
     *
     * @returns {{ key: string, module: WebAssembly.Module, bytes: number }[]}
     */
    const compiledLately = ()=>{
        const modules = [];
        for (const { instance, bytes, records } of heldModules.values())
        {
            const module = compiledOf.get(instance);
            const key = instanceKeys.get(instance);
            const cut = key === undefined ? cutsOf.get(instance) : undefined;
            if (module !== undefined && (key !== undefined || cut !== undefined)
                && [...records].some(({ entry })=>rt.entered.lately(entry)))
            {
                modules.push({ key: key ?? /** @type {any} */ (cut).key, module, bytes,
                    names: cut?.names });
            }
        }
        return modules;
    };
    /** The cuts handed over, by the name each goes by, and that name by batch and region.
     * @type {Map<string, Cut>} */
    let cuts = new Map();
    /** @type {Map<string, string>} */
    let cutNames = new Map();
    /** Takes what `compiledLately` named, until told null: then what was not asked for goes.
     * @param {{ key: string, module: WebAssembly.Module, bytes: number, names?: string[] }[]
     *     | null} modules */
    const takeCompiled = modules=>{
        handed = modules && new Map(modules.filter(({ names })=>names === undefined)
            .map(({ key, module, bytes })=>[key, { module, bytes }]));
        cuts = new Map();
        cutNames = new Map();
        for (const [at, { key, module, bytes, names }] of (modules ?? []).entries())
        {
            if (names === undefined)
            {
                continue;
            }
            const cut = new Cut({ length: bytes, ahead: true, start: async()=>{
                counts.handedModules++;
                counts.handedBytes += bytes;
                return module;
            } });
            cut.of = { key, names };
            cuts.set(`${key}#${at}`, cut);
            names.forEach(name=>cutNames.set(`${key}/${name}`, `${key}#${at}`));
        }
    };
    return {
        /** @param {string} key @param {string} name  a region's in the batch @returns {string | undefined} */
        handedCut: (key, name)=>cutNames.get(`${key}/${name}`),
        /** @param {string} name */
        cutNamed: name=>cuts.get(name),
        /** @param {WebAssembly.Instance} instance @param {{ key: string, names: string[] }} of */
        noteCutOf(instance, of){
            cutsOf.set(instance, of);
        },
        compiledLately,
        takeCompiled,
        /** What `lives` counts, or null where the engine tells no collection. */
        moduleLives: ()=>(tellsCollected ? { ...lives } : null),
        bindFunction,
        releaseFunction,
        placedLive,
        recordAt,
        heldModules,
        /** What it holds and counts itself; `elsewhereBytes`, what another executor counts. */
        get heldBytes(){ return heldBytes - elsewhere.bytes; },
        get heldMost(){ return heldMost; },
        set heldMost(value){ heldMost = value; },
        get takenBytes(){ return takenBytes - elsewhere.taken; },
        get elsewhereBytes(){ return elsewhere.bytes; },
        /** An instance of a module read from the store or another runtime.
         * @param {WebAssembly.Instance} instance */
        noteTaken: instance=>taken.add(instance),
        compiledBytes,
        sharedModules,
        goneRegions,
        EVICT_HOLD,
        joinHeld,
        leaveHeld,
        releaseModules,
        letGoUnrun,
        unrun,
        cameTo,
        noteComing,
        letGoModules,
        readMarks,
        evictCold,
        instantiate,
        batchInstances,
        /** The store's key of an instance's module, a digest of its bytes: none for one not kept,
         * or cut out of a stored one.
         * @param {WebAssembly.Instance} instance */
        keyOfInstance: instance=>instanceKeys.get(instance),
        keepBatch,
        share,
        sharedModule,
    };
}
